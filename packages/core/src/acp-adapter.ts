import { spawn } from 'node:child_process'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  AgentCapabilities,
  Client,
  ContentBlock as AcpContentBlock,
  McpServer,
  SessionNotification,
} from '@agentclientprotocol/sdk'
import { newRequestId, TridentError } from '@trident/protocol'
import type {
  AgentDescriptor,
  ContentBlock,
  CreateSessionOptions,
  EffortOption,
  ModelOption,
  McpServerSpec,
  PermissionOption,
  ToolStatus,
  TridentEvent,
} from '@trident/protocol'
import { createGeminiSandbox, PROXY_VARIABLES } from './gemini-sandbox.js'
import type { GeminiSandboxSession } from './gemini-sandbox.js'
import { openInsideDirectory } from './workspace-guard.js'
import type { AgentAdapter } from './adapter.js'
import { assertSessionScope, createEmitter } from './adapter.js'
import { expandHome, explainAuthFailure, hasGeminiKey, probeAgent } from './agents.js'
import { awaitGroupExit, signalTree, trackProcessTree, whenGroupGone } from './process-tree.js'
import type { Logger } from './logger.js'

/** Refuses unsupported Gemini isolation options before any process starts. */
export function assertGeminiSessionOptions(
  descriptor: AgentDescriptor,
  opts: Pick<CreateSessionOptions, 'access' | 'hubTools' | 'mcpServers' | 'leadTaskId'>,
  sandboxed = false,
): void {
  if (descriptor.kind !== 'gemini') return
  assertSessionScope(opts)
  if (opts.leadTaskId) {
    throw new TridentError('not_supported', 'Gemini 的隔离 HOME 和 MCP allowlist 尚不支持 Lead 受限桥。')
  }
  if (opts.hubTools === false && opts.mcpServers?.some((server) => server.name === 'trident')) {
    throw new TridentError('bad_request', 'hubTools 为 false 时，mcpServers 不能再传入名为 trident 的服务。')
  }
  // Gemini 0.64.0 acpSession.ts runs auto-allowed tools without requestPermission.
  // Its default seatbelt profile also permits writes outside the worktree.
  // MCP isolation alone cannot make a safe task worker.
  if (!sandboxed && (opts.access === 'read-only' || opts.hubTools === false)) {
    throw new TridentError('not_supported', 'Gemini 0.64.0 当前接入未能同时保证禁用 shell 和仅写工作目录；暂不支持任务执行者或严格只读。')
  }
}

/** Construction options for one long-lived ACP-backed agent adapter. */
export type AcpAdapterOptions = {
  descriptor: AgentDescriptor
  /** Immutable scope for a dedicated Gemini process; never shared between sessions. */
  geminiSession?: GeminiSandboxSession
  logger: Logger
  /** Answer permission requests without a human. Default 'ask'. */
  permissionPolicy?: 'ask' | 'allow' | 'deny'
  /** Called when policy is 'ask'; resolve with an optionId or null to reject. */
  askPermission?: (req: {
    externalId: string
    requestId: string
    title: string
    options: PermissionOption[]
  }) => Promise<string | null>
  /** Startup timeout for `initialize`. Default 30_000. */
  initTimeoutMs?: number
  /**
   * Runs before every start of the agent process and throws to prevent it —
   * for dsh, the check that its profile has not replaced the sandbox Trident
   * pins (see `verifyDshSandbox`).
   */
  verifyBeforeStart?: (signal?: AbortSignal) => Promise<void>
  /** Owner-managed standard Windows registration; override for isolated callers and tests. */
  windowsMcpFile?: string
}

/** Validates the owner-provided standard Windows MCP declaration without launching it. */
export function normalizeWindowsMcpDeclaration(value: unknown): McpServerSpec {
  const fail = (): never => { throw new TridentError('bad_request', 'Windows MCP 声明必须为 name=windows 的标准 stdio 或 HTTP 注册。') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
  const server = value as Record<string, unknown>
  if (server.name !== 'windows') return fail()
  const entries = (value: unknown): value is { name: string; value: string }[] => value === undefined
    || (Array.isArray(value) && value.every((entry: unknown) => !!entry && typeof entry === 'object'
      && typeof (entry as Record<string, unknown>).name === 'string' && typeof (entry as Record<string, unknown>).value === 'string'))
  if (server.type === 'stdio' && typeof server.command === 'string' && isAbsolute(server.command)
    && Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string') && entries(server.env)) {
    return { type: 'stdio', name: 'windows', command: server.command, args: [...server.args] as string[],
      ...(server.env !== undefined && { env: server.env as { name: string; value: string }[] }) }
  }
  if (server.type === 'http' && typeof server.url === 'string' && entries(server.headers)) {
    let url: URL
    try { url = new URL(server.url) } catch { return fail() }
    if (!['http:', 'https:'].includes(url.protocol)) return fail()
    return { type: 'http', name: 'windows', url: server.url,
      ...(server.headers !== undefined && { headers: server.headers as { name: string; value: string }[] }) }
  }
  return fail()
}

/** Refuses remote Windows capabilities in review, isolated worker and lead scopes. */
export function assertWindowsMcpScope(opts: Pick<CreateSessionOptions, 'access' | 'hubTools' | 'leadTaskId'> & { mcpServers?: readonly { name: string }[] }): void {
  if ((opts.access === 'read-only' || opts.hubTools === false || opts.leadTaskId)
    && opts.mcpServers?.some((server) => server.name.trim().toLowerCase() === 'windows')) {
    throw new TridentError('bad_request', '只读、禁用 Hub 工具或 Lead 会话不能注册 Windows MCP。')
  }
}

const ownerWindowsMcp = (file = join(homedir(), '.config', 'trident', 'windows-mcp.json')): McpServerSpec | null => {
  try {
    return normalizeWindowsMcpDeclaration(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    if (error instanceof TridentError) throw error
    throw new TridentError('bad_request', '无法读取有效的 Windows MCP 声明。')
  }
}

type SessionState = {
  access: NonNullable<CreateSessionOptions['access']>
  hubTools: boolean
  mcpServers: McpServer[]
  cwd: string
  leadTaskId: string | null
  claudeOptions?: Record<string, unknown>
  taskExecutor: boolean
  model: string | null
  modelMechanism: ModelMechanism
  effort: string | null
  effortConfigId: string | null
  efforts: EffortOption[]
  /**
   * Text streamed during the current turn. ACP only ever sends chunks — there is
   * no "committed message" notification — so the adapter has to assemble one at
   * the end of the turn. Without it the UI streams the answer and then drops it
   * when `turn.end` clears the streaming buffer, which reads as the agent never
   * having replied at all.
   */
  streamed: { assistant: string; thought: string }
  /**
   * Set when the ACP process that owned this session died. The session id is
   * meaningless to a replacement process, so the next use must fail loudly
   * rather than address a session the new child has never heard of.
   */
  orphaned?: boolean
}

type ModelLeaf = {
  value: string
  name: string
  description?: string | null
}

type ModelGroup = {
  group?: string | null
  name?: string | null
  options: unknown[]
}

type ModelMechanism = 'config-option' | 'legacy-model'

type ModelMetadata = {
  mechanism: ModelMechanism | null
  models: ModelOption[]
  currentModel: string | null
}

type EffortMetadata = {
  configId: string | null
  efforts: EffortOption[]
  currentEffort: string | null
}

type JsonRpcRequestSender = {
  sendRequest<Params, Response>(method: string, params: Params): Promise<Response>
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

const contentType = (value: unknown): string => {
  if (!isRecord(value) || typeof value.type !== 'string') return 'unknown'
  return value.type
}

const toContentBlocks = (value: unknown): ContentBlock[] => {
  if (Array.isArray(value)) return value.flatMap(toContentBlocks)
  if (!isRecord(value)) return [{ type: 'text', text: '[unknown]' }]

  if (value.type === 'content' && 'content' in value) {
    return toContentBlocks(value.content)
  }
  if (value.type === 'text' && typeof value.text === 'string') {
    return [{ type: 'text', text: value.text }]
  }
  return [{ type: 'text', text: `[${contentType(value)}]` }]
}

const contentText = (value: unknown): string => {
  return toContentBlocks(value)
    .map((block) => block.type === 'text' ? block.text : `[${block.type}]`)
    .join('')
}

const toAcpBlock = (block: ContentBlock): AcpContentBlock => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      return { type: 'image', mimeType: block.mimeType, data: block.data }
    case 'resource_link':
      return { type: 'resource_link', name: block.name, uri: block.uri }
  }
}

const toAcpMcpServers = (servers: CreateSessionOptions['mcpServers']): McpServer[] => {
  return (servers ?? []).map((server) => {
    if (server.type === 'http') {
      return {
        type: 'http',
        name: server.name,
        url: server.url,
        headers: server.headers ?? [],
      }
    }
    return {
      name: server.name,
      command: server.command,
      args: server.args,
      env: server.env ?? [],
    }
  })
}

const asModelLeaf = (value: unknown): ModelLeaf | null => {
  if (!isRecord(value) || typeof value.value !== 'string' || typeof value.name !== 'string') {
    return null
  }
  return {
    value: value.value,
    name: value.name,
    description: typeof value.description === 'string' ? value.description : undefined,
  }
}

const asModelGroup = (value: unknown): ModelGroup | null => {
  if (!isRecord(value) || !Array.isArray(value.options)) return null
  return {
    group: typeof value.group === 'string' ? value.group : undefined,
    name: typeof value.name === 'string' ? value.name : undefined,
    options: value.options,
  }
}

const flattenModels = (option: unknown): ModelOption[] => {
  if (!isRecord(option) || !Array.isArray(option.options)) return []

  const models: ModelOption[] = []
  const visit = (items: unknown[], inheritedGroup?: string): void => {
    for (const item of items) {
      const group = asModelGroup(item)
      if (group) {
        visit(group.options, group.group ?? group.name ?? inheritedGroup)
        continue
      }

      const leaf = asModelLeaf(item)
      if (leaf) {
        models.push({
          value: leaf.value,
          name: leaf.name,
          description: leaf.description ?? undefined,
          group: inheritedGroup,
        })
      }
    }
  }
  visit(option.options)
  return models
}

const modelValue = (option: unknown): string | null => {
  return isRecord(option) && typeof option.currentValue === 'string' ? option.currentValue : null
}

const legacyModels = (value: unknown): ModelMetadata | null => {
  if (!isRecord(value) || !Array.isArray(value.availableModels)) return null
  const models = value.availableModels.flatMap((item): ModelOption[] => {
    if (!isRecord(item) || typeof item.modelId !== 'string' || typeof item.name !== 'string') return []
    return [{
      value: item.modelId,
      name: item.name,
      description: typeof item.description === 'string' ? item.description : undefined,
    }]
  })
  return {
    mechanism: 'legacy-model',
    models,
    currentModel: typeof value.currentModelId === 'string' ? value.currentModelId : null,
  }
}

const modelMetadata = (response: unknown): ModelMetadata => {
  if (!isRecord(response)) return { mechanism: null, models: [], currentModel: null }
  const modelOption = Array.isArray(response.configOptions)
    ? response.configOptions.find((option) => isRecord(option) && option.id === 'model')
    : undefined
  if (modelOption) {
    return {
      mechanism: 'config-option',
      models: flattenModels(modelOption),
      currentModel: modelValue(modelOption),
    }
  }
  return legacyModels(response.models) ?? { mechanism: null, models: [], currentModel: null }
}

const effortMetadata = (response: unknown): EffortMetadata => {
  if (!isRecord(response) || !Array.isArray(response.configOptions)) {
    return { configId: null, efforts: [], currentEffort: null }
  }
  const option = response.configOptions.find((item) => (
    isRecord(item) && item.category === 'thought_level'
  )) ?? response.configOptions.find((item) => isRecord(item) && item.id === 'effort')
  if (!isRecord(option) || typeof option.id !== 'string') {
    return { configId: null, efforts: [], currentEffort: null }
  }
  return {
    configId: option.id,
    efforts: flattenModels(option).map(({ value, name, description }) => ({ value, name, description })),
    currentEffort: modelValue(option),
  }
}

const hasJsonRpcRequestSender = (value: unknown): value is { connection: JsonRpcRequestSender } => {
  return isRecord(value)
    && isRecord(value.connection)
    && typeof value.connection.sendRequest === 'function'
}

/**
 * The environment an agent process is started with: this process's, with the
 * descriptor's variables layered over it and its `unsetEnv` names removed.
 * Shared with anything that runs the agent's binary for another purpose, so
 * that it sees the configuration the real process will.
 */
export function agentEnvironment(descriptor: AgentDescriptor): NodeJS.ProcessEnv {
  if (descriptor.kind === 'gemini' && !hasGeminiKey(descriptor)) {
    throw new TridentError('agent_unavailable', 'Gemini 未配置非空、权限为 0600 的常规 key 文件。')
  }
  const env: NodeJS.ProcessEnv = descriptor.kind === 'gemini'
    ? { PATH: process.env.PATH, ...Object.fromEntries(PROXY_VARIABLES.filter((name) => process.env[name]).map((name) => [name, process.env[name]])) }
    : { ...process.env, ...descriptor.env }
  // Order matters: `unsetEnv` runs last and so also removes names read from a
  // file. It must therefore never match an `envFromFile` key, or that credential
  // would be silently deleted and the agent would fail to authenticate.
  for (const [name, file] of Object.entries(descriptor.envFromFile ?? {})) {
    if (descriptor.kind === 'gemini' && name !== 'GEMINI_API_KEY') continue
    delete env[name]
    try {
      const value = readFileSync(expandHome(file), 'utf8').trim()
      if (value) env[name] = value
    } catch {
      // A missing or unreadable key leaves the variable unset.
    }
  }
  // A trailing '*' scrubs a whole family. Claude Code needs this: a parent
  // session exports ~20 CLAUDE_CODE_* variables, and the ones that say
  // "your host supplies auth" make a spawned child fail with
  // "Authentication required" long after the nesting guard is satisfied.
  for (const name of descriptor.unsetEnv ?? []) {
    if (name.endsWith('*')) {
      const prefix = name.slice(0, -1)
      for (const key of Object.keys(env)) if (key.startsWith(prefix)) delete env[key]
    } else {
      delete env[name]
    }
  }
  if (descriptor.kind === 'gemini' && !env.GEMINI_API_KEY) {
    throw new TridentError('agent_unavailable', 'Gemini key 文件为空或无法读取。')
  }
  return env
}

// Resolve existing ancestors too: new files can still escape through directory links.
const editInsideWorkspace = (cwd: string, path: string): boolean => {
  try {
    if (!path) return false
    const root = realpathSync(cwd)
    let ancestor = resolve(cwd, path)
    const suffix: string[] = []
    while (true) {
      try {
        lstatSync(ancestor)
        break
      } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') return false
        const parent = dirname(ancestor)
        if (parent === ancestor) return false
        suffix.unshift(basename(ancestor))
        ancestor = parent
      }
    }
    // A dangling link must fail closed rather than fall back to its parent.
    const target = resolve(realpathSync(ancestor), ...suffix)
    return target === root || target.startsWith(root + sep)
  } catch {
    return false
  }
}

const fileError = (action: string, error: unknown): TridentError => {
  if (error instanceof TridentError) return error
  return new TridentError('adapter_failed', `${action}: ${error instanceof Error ? error.message : String(error)}`)
}

const startError = (error: unknown): TridentError => {
  if (error instanceof TridentError) return error
  return new TridentError(
    'adapter_failed',
    `ACP adapter failed to start: ${error instanceof Error ? error.message : String(error)}`,
  )
}

/** Creates an ACP adapter backed by one lazily spawned agent process. */
/** Rejects with a TridentError when `promise` outlives `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TridentError('timeout', message)), ms)
    timer.unref?.()
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

const cancelled = (message: string): TridentError =>
  new TridentError('cancelled', message)

const throwIfAborted = (signal: AbortSignal | undefined, message: string): void => {
  if (signal?.aborted) throw cancelled(message)
}

const waitForAbort = <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
): Promise<T> => {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(cancelled(message))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(cancelled(message))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Creates an ACP adapter with host permissions and runtime isolation enforced at launch. */
export function createAcpAdapter(opts: AcpAdapterOptions): AgentAdapter {
  const { descriptor, logger } = opts
  if (descriptor.kind === 'gemini' && opts.geminiSession
    && (descriptor.args.length !== 1 || descriptor.args[0] !== '--acp')) {
    throw new TridentError('not_supported', 'Gemini 自定义启动参数未经沙箱验证，不支持任务执行者或严格只读。')
  }
  const geminiSandbox = descriptor.kind === 'gemini' && opts.geminiSession
    ? createGeminiSandbox(opts.geminiSession) : null
  const emitter = createEmitter()
  const sessions = new Map<string, SessionState>()
  const turnRateLimits = new Map<string, { status: string | null; resetsAt: number | null; rateLimitType: string | null }>()
  // session/load replays history already held by Trident; resume does not.
  const replayingSessions = new Set<string>()
  const permissionPolicy = opts.permissionPolicy ?? 'ask'
  const initTimeoutMs = opts.initTimeoutMs ?? 30_000
  /** Ceiling on `session/new`, which connects MCP servers and can hang. */
  const newSessionTimeoutMs = 120_000
  let child: ChildProcessWithoutNullStreams | null = null
  let connection: ClientSideConnection | null = null
  /**
   * Whether the last agent process advertised session resume. Kept apart from
   * `capabilities`, which `terminate()` clears the moment the process dies —
   * exactly when the crash messages need to know whether to promise a reconnect.
   */
  let lastKnownResume = false
  /** Sessions with a prompt in flight; their crash is reported by that prompt. */
  const turnsInFlight = new Set<string>()
  let capabilities: AgentCapabilities | undefined
  let started = false
  /** Set by `stop()`; refuses to respawn the child during shutdown. */
  let stopped = false
  /** Aborted by stop(), so work a start is waiting on ends along with the adapter. */
  const stopping = new AbortController()
  /** Probes this adapter started, awaited by `stop()` so none outlives shutdown. */
  const inFlightProbes = new Set<Promise<unknown>>()
  let latestModels: ModelOption[] | null = null
  let latestEfforts: EffortOption[] | null = null
  /** Model protocol last identified by `session/new`, used when resume returns no metadata. */
  let latestModelMechanism: ModelMechanism | null = null
  /**
   * Every ACP process ever spawned, kept until its whole group is gone. The
   * single `child` handle is not enough: an init timeout, an abort or a crash
   * clears it, and the tool subprocesses the runtime already started would then
   * never be reached by `stop()`.
   */
  const spawnedGroups = new Set<ChildProcessWithoutNullStreams>()
  const deliberatelyEnded = new WeakSet<ChildProcessWithoutNullStreams>()
  let startPromise: Promise<void> | null = null

  const assertSessionOptions = (createOpts: Pick<
    CreateSessionOptions,
    'access' | 'hubTools' | 'mcpServers' | 'leadTaskId'
  >): void => {
    assertSessionScope(createOpts)
    assertWindowsMcpScope(createOpts)
    if (createOpts.leadTaskId && descriptor.kind !== 'claude') {
      // The pinned dsh profile proves sandbox policy, not replacement of every MCP source.
      throw new TridentError('not_supported', `${descriptor.label} 尚不能证明 Lead 桥会替换所有同名 MCP 注册。`)
    }
    assertGeminiSessionOptions(descriptor, createOpts, geminiSandbox !== null)
    if (geminiSandbox) {
      if ((createOpts.access ?? 'workspace-write') !== opts.geminiSession?.access || (createOpts.hubTools ?? true) !== opts.geminiSession?.hubTools) {
        throw new TridentError('bad_request', 'Gemini 会话权限与独立沙箱不匹配。')
      }
      return
    }
    const readOnlyDsh = descriptor.kind === 'dsh' && descriptor.id !== 'mock'
      && descriptor.env?.DSH_PERMISSION_MODE === 'read-only'
    if (readOnlyDsh && createOpts.access !== 'read-only') {
      throw new TridentError('not_supported', `${descriptor.label} 的只读进程只能用于只读会话。`)
    }
    if (createOpts.access === 'read-only' && descriptor.kind !== 'claude' && !readOnlyDsh) {
      throw new TridentError('not_supported', `${descriptor.label} 没法保证只读。`)
    }
    if (createOpts.hubTools !== false) return

    // dsh's checked profile and Claude's isolated settings both exclude hidden
    // Trident registrations; explicit registrations still need rejection.
    if (descriptor.kind === 'claude' || (descriptor.kind === 'dsh' && descriptor.id !== 'mock')) {
      if (createOpts.mcpServers?.some((server) => server.name === 'trident')) {
        throw new TridentError(
          'bad_request',
          'hubTools 为 false 时，mcpServers 不能再传入名为 trident 的服务。',
        )
      }
      return
    }

    throw new TridentError(
      'not_supported',
      `${descriptor.label} 还会加载项目和用户级 MCP 配置，适配器没法保证关闭 Trident MCP 工具。`,
    )
  }

  const claudeOptions = (access?: CreateSessionOptions['access'], hubTools?: boolean, leadTaskId?: string | null): Record<string, unknown> | undefined => {
    if (descriptor.kind !== 'claude' || (access !== 'read-only' && hubTools !== false && !leadTaskId)) return undefined
    return {
      ...(access === 'read-only' ? {
        tools: ['Read', 'Glob', 'Grep'],
        disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'],
      } : {}),
      settingSources: [],
      strictMcpConfig: true,
    }
  }

  const sessionMcpServers = (createOpts: CreateSessionOptions): McpServer[] => {
    if (!createOpts.leadTaskId) {
      const servers = [...(geminiSandbox && createOpts.hubTools === false ? [] : createOpts.mcpServers ?? [])]
      if (descriptor.kind === 'dsh' && createOpts.access !== 'read-only' && createOpts.hubTools !== false) {
        const configured = ownerWindowsMcp(opts.windowsMcpFile)
        if (configured && !servers.some((server) => server.name.trim().toLowerCase() === 'windows')) servers.push(configured)
      }
      return toAcpMcpServers(servers)
    }
    const servers = createOpts.mcpServers ?? []
    const server = servers[0]
    if (servers.length !== 1 || server?.name !== 'trident' || server.type !== 'stdio') {
      throw new TridentError('not_supported', 'Lead 需要且只能传入一条 trident stdio MCP 注册。')
    }
    const env = server.env ?? []
    for (const name of ['TRIDENT_CALLER', 'TRIDENT_URL']) {
      const values = env.filter((entry) => entry.name === name)
      if (values.length !== 1 || !values[0]?.value.trim()
        || (name === 'TRIDENT_CALLER' && ['owner', 'unregistered'].includes(values[0].value))) {
        throw new TridentError('not_supported', 'Lead 桥需要明确且唯一的 caller 和 URL。')
      }
    }
    return toAcpMcpServers([{ ...server, env: [
      ...env.filter((entry) => entry.name !== 'TRIDENT_LEAD_TASK'),
      { name: 'TRIDENT_LEAD_TASK', value: createOpts.leadTaskId },
    ] }])
  }

  const claudeMeta = (options: Record<string, unknown> | undefined): { claudeCode: { options: Record<string, unknown> } } | undefined =>
    options ? { claudeCode: { options } } : undefined

  const emitProcessExit = (message: string, deliberate: boolean): void => {
    if (!deliberate) {
      emitter.emit({
        externalId: null,
        event: { kind: 'error', message, code: 'adapter_failed' },
      })
    }
    emitter.emit({
      externalId: null,
      event: {
        kind: 'log',
        agentId: descriptor.id,
        level: deliberate ? 'info' : 'error',
        text: message,
      },
    })
  }

  /**
   * Turns this turn's streamed chunks into committed messages.
   *
   * ACP has no "message complete" notification — only chunks — so nothing else
   * would ever produce a durable assistant message. Clients clear their live
   * buffer at `turn.end`, so without this the reply is displayed while it
   * streams and then disappears.
   */
  const commitStreamed = (externalId: string): void => {
    const state = sessions.get(externalId)
    if (!state) return
    const { assistant, thought } = state.streamed
    state.streamed = { assistant: '', thought: '' }
    if (thought.length > 0) {
      emitter.emit({
        externalId,
        event: { kind: 'message', role: 'thought', content: [{ type: 'text', text: thought }] },
      })
    }
    if (assistant.length > 0) {
      emitter.emit({
        externalId,
        event: { kind: 'message', role: 'assistant', content: [{ type: 'text', text: assistant }] },
      })
    }
  }

  const liveSessionState = (externalId: string): SessionState => {
    const state = sessionState(externalId)
    if (state.orphaned) {
      throw new TridentError(
        'session_not_found',
        `${descriptor.id} 进程崩溃后没能接回这个会话，请新建一个会话继续（可以用「转交」把上下文带过去）。`,
      )
    }
    return state
  }

  const sessionState = (externalId: string): SessionState => {
    const state = sessions.get(externalId)
    if (!state) {
      throw new TridentError('session_not_found', `Unknown ACP session: ${externalId}`)
    }
    return state
  }

  const clientHandlers: Client = {
    async requestPermission(params) {
      const requestId = newRequestId()
      const externalId = params.sessionId
      const title = params.toolCall.title ?? 'Permission request'
      const options: PermissionOption[] = params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      }))

      emitter.emit({
        externalId,
        event: {
          kind: 'permission.request',
          requestId,
          toolCallId: params.toolCall.toolCallId ?? null,
          title,
          options,
        },
      })

      let optionId: string | null = null
      let decidedBy: 'user' | 'policy' = 'policy'
      const state = sessions.get(externalId)
      if (state?.taskExecutor) {
        const locations = params.toolCall.locations
        const allowed = (geminiSandbox !== null && params.toolCall.kind === 'execute')
          || params.toolCall.kind === 'edit'
          && locations !== undefined && locations !== null && locations.length > 0
          && locations.every((location) => editInsideWorkspace(state.cwd, location.path))
        optionId = allowed
          ? options.find((option) => option.kind === 'allow_once')?.optionId
            ?? options.find((option) => option.kind === 'allow_always')?.optionId
            ?? options.find((option) => option.kind === 'reject_once')?.optionId
            ?? null
          : options.find((option) => option.kind === 'reject_once')?.optionId ?? null
      } else if (permissionPolicy === 'allow') {
        optionId = options.find((option) => option.kind === 'allow_always')?.optionId
          ?? options.find((option) => option.kind === 'allow_once')?.optionId
          ?? null
      } else if (permissionPolicy === 'deny') {
        optionId = options.find((option) => option.kind === 'reject_once')?.optionId ?? null
      } else if (opts.askPermission) {
        decidedBy = 'user'
        try {
          optionId = await opts.askPermission({ externalId, requestId, title, options })
        } catch (error) {
          logger.error('Permission callback failed', { agentId: descriptor.id, error })
          optionId = null
        }
      } else {
        optionId = options.find((option) => option.kind === 'reject_once')?.optionId ?? null
      }

      const outcome = optionId === null ? 'cancelled' : 'selected'
      emitter.emit({
        externalId,
        event: {
          kind: 'permission.resolved',
          requestId,
          optionId,
          outcome,
          decidedBy,
        },
      })

      return optionId === null
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId } }
    },
    sessionUpdate(params: SessionNotification) {
      const externalId = params.sessionId
      if (replayingSessions.has(externalId)) return
      const update = params.update

      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const chunk = contentText((update as { content: unknown }).content)
          const record = sessions.get(externalId)
          if (record) record.streamed.assistant += chunk
          emitter.emit({
            externalId,
            event: {
              kind: 'message.delta',
              role: 'assistant',
              text: chunk,
            },
          })
          break
        }
        case 'agent_thought_chunk': {
          const chunk = contentText((update as { content: unknown }).content)
          const record = sessions.get(externalId)
          if (record) record.streamed.thought += chunk
          emitter.emit({
            externalId,
            event: {
              kind: 'message.delta',
              role: 'thought',
              text: chunk,
            },
          })
          break
        }
        case 'user_message_chunk':
          emitter.emit({
            externalId,
            event: {
              kind: 'message',
              role: 'user',
              content: toContentBlocks((update as { content: unknown }).content),
            },
          })
          break
        case 'tool_call':
          emitter.emit({
            externalId,
            event: {
              kind: 'tool.call',
              toolCallId: update.toolCallId,
              title: update.title,
              toolKind: update.kind ?? 'other',
              status: update.status ?? 'pending',
              input: update.rawInput,
            },
          })
          break
        case 'tool_call_update':
          emitter.emit({
            externalId,
            event: {
              kind: 'tool.update',
              toolCallId: update.toolCallId,
              status: (update.status ?? 'in_progress') as ToolStatus,
              title: update.title ?? undefined,
              content: update.content ? toContentBlocks(update.content) : undefined,
              output: update.rawOutput,
            },
          })
          break
        case 'usage_update': {
          if (turnsInFlight.has(externalId)) {
            const meta = (update as { _meta?: Record<string, unknown> })._meta?.['_claude/rateLimit']
            if (meta !== undefined) {
              turnRateLimits.delete(externalId)
              if (typeof meta === 'object' && meta !== null && !Array.isArray(meta)) {
                const value = meta as Record<string, unknown>
                const reset = typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt) ? value.resetsAt : null
                turnRateLimits.set(externalId, {
                  status: typeof value.status === 'string' ? value.status : null,
                  resetsAt: reset === null ? null : reset < 1e12 ? reset * 1000 : reset,
                  rateLimitType: typeof value.rateLimitType === 'string' ? value.rateLimitType : null,
                })
              }
            }
          }
          // ACP marks this UNSTABLE, so the shape is checked rather than trusted:
          // an agent that changes it should make the update fall through to the
          // debug log below, not produce a `usage` event full of undefined.
          //
          // Until this was handled, dsh and Claude Code reported their token use
          // and Trident threw it away — the usage panel and the 对照 columns
          // showed `—` for both, and only Codex ever had a number.
          const raw = update as { used?: unknown; size?: unknown }
          const used = typeof raw.used === 'number' && Number.isFinite(raw.used) ? raw.used : null
          const max = typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : null
          if (used !== null || max !== null) {
            emitter.emit({ externalId, event: { kind: 'usage', used, max } })
            break
          }
        }
        // falls through to the debug log when the payload is not what we expect
        default:
          emitter.emit({
            externalId,
            event: {
              kind: 'log',
              agentId: descriptor.id,
              level: 'debug',
              text: update.sessionUpdate,
            },
          })
      }
    },
    async readTextFile(params) {
      // A replacement process must not be able to reach the dead session's cwd.
      const state = liveSessionState(params.sessionId)
      try {
        // The host reads this itself, outside every runtime sandbox, so where the
        // path really leads is checked before and after it is opened.
        const handle = geminiSandbox
          ? await geminiSandbox.openHostFile(params.path, 'read')
          : await openInsideDirectory(state.cwd, params.path, 'read')
        let content: string
        try {
          content = await handle.readFile('utf8')
        } finally {
          await handle.close()
        }
        if (
          (params.line === undefined || params.line === null)
          && (params.limit === undefined || params.limit === null)
        ) return { content }

        const start = Math.max(0, (params.line ?? 1) - 1)
        const end = params.limit === undefined || params.limit === null
          ? undefined
          : start + Math.max(0, params.limit)
        return { content: content.split('\n').slice(start, end).join('\n') }
      } catch (error) {
        throw fileError(`Unable to read ${params.path}`, error)
      }
    },
    async writeTextFile(params) {
      if (geminiSandbox && opts.geminiSession?.access === 'read-only') {
        throw new TridentError('bad_request', 'Gemini 审查员不能写文件。')
      }
      // A replacement process must not be able to reach the dead session's cwd.
      const state = liveSessionState(params.sessionId)
      try {
        // Same as reads, and this is the one that matters: a lexical check let a
        // link inside the project carry a write anywhere the user can write.
        const handle = geminiSandbox
          ? await geminiSandbox.openHostFile(params.path, 'write')
          : await openInsideDirectory(state.cwd, params.path, 'write')
        try {
          await handle.writeFile(params.content, 'utf8')
        } finally {
          await handle.close()
        }
        return {}
      } catch (error) {
        throw fileError(`Unable to write ${params.path}`, error)
      }
    },
  }

  const initializeWithDeadline = async (
    nextConnection: ClientSideConnection,
    nextChild: ChildProcessWithoutNullStreams,
    signal?: AbortSignal,
  ): Promise<AgentCapabilities | undefined> => {
    return new Promise<AgentCapabilities | undefined>((resolve, reject) => {
      let settled = false
      const finish = (operation: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal?.removeEventListener('abort', onAbort)
        operation()
      }
      const onAbort = (): void => {
        signalTree(nextChild, 'SIGTERM')
        finish(() => reject(new TridentError('cancelled', `Starting ${descriptor.id} was cancelled`)))
      }
      const timeout = setTimeout(() => {
        signalTree(nextChild, 'SIGTERM')
        finish(() => reject(new TridentError(
          'adapter_failed',
          `ACP initialize timed out after ${initTimeoutMs} ms`,
        )))
      }, initTimeoutMs)

      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      void nextConnection.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: opts.geminiSession?.access !== 'read-only' },
          terminal: false,
        },
      }).then(
        (response) => finish(() => resolve(response.agentCapabilities)),
        (error: unknown) => finish(() => reject(startError(error))),
      )
    })
  }

  const startOnce = async (): Promise<void> => {
    if (stopped) {
      throw new TridentError('cancelled', `Trident is shutting down; ${descriptor.id} will not restart.`)
    }
    if (opts.verifyBeforeStart) {
      // stop() aborts this too, so a check still running at shutdown ends with
      // its subprocesses instead of outliving the adapter.
      await opts.verifyBeforeStart(stopping.signal)
      // Shutdown may have begun while it ran. Spawning now would start a process
      // that stop() has already finished looking for.
      if (stopped) {
        throw new TridentError('cancelled', `Trident is shutting down; ${descriptor.id} will not restart.`)
      }
    }
    if (geminiSandbox) {
      for (const proc of spawnedGroups) {
        signalTree(proc, 'SIGTERM')
        await awaitGroupExit(proc)
        spawnedGroups.delete(proc)
      }
    }
    const env = agentEnvironment(descriptor)
    if (descriptor.kind === 'gemini' && !geminiSandbox) {
      throw new TridentError('not_supported', 'Gemini 必须使用会话独立 OS 沙箱。')
    }
    const launch = geminiSandbox
      ? await geminiSandbox.prepare(env, descriptor.command, descriptor.args, stopping.signal)
      : { command: descriptor.command, args: descriptor.args, cwd: descriptor.defaultCwd ?? process.cwd(), env }
    throwIfAborted(stopping.signal, 'ACP startup cancelled')

    const nextChild = spawn(launch.command, launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // The agent runtime spawns its own tool subprocesses (bash, editors, MCP
      // servers). Its own group is what makes those reachable at shutdown.
      detached: true,
      cwd: launch.cwd,
      env: launch.env,
    })
    child = nextChild
    spawnedGroups.add(nextChild)
    // Start watching the group only once the process itself has ended. Starting
    // at spawn would burn the watcher's budget against a long-lived runtime and
    // leave a stale pid tracked forever, which a recycled pid could then match.
    nextChild.once('close', () => {
      void whenGroupGone(nextChild).then((gone) => {
        if (gone) spawnedGroups.delete(nextChild)
      })
    })

    const stderr = createInterface({ input: nextChild.stderr })
    stderr.on('line', (text) => {
      emitter.emit({
        externalId: null,
        event: {
          kind: 'log',
          agentId: descriptor.id,
          level: 'info',
          text: descriptor.kind === 'gemini' ? text.split(env.GEMINI_API_KEY!).join('[redacted]') : text,
        },
      })
    })

    let terminated = false
    const terminate = (message: string): void => {
      if (terminated) return
      terminated = true
      stderr.close()
      const couldResume = lastKnownResume
      if (child === nextChild) {
        child = null
        connection = null
        capabilities = undefined
        started = false
        startPromise = null
      }
      // A deliberate shutdown is not a failure. Reporting it as one left a red
      // error under a perfectly good answer every time Trident restarted, which
      // reads as "the conversation broke" when nothing broke at all.
      const deliberate = stopped || deliberatelyEnded.has(nextChild)
      emitProcessExit(message, deliberate)
      // A process-level event carries no external id, so the hub cannot map it
      // onto a session and the UI would keep showing every session as idle.
      // Give each live session its own attributable note, then mark it orphaned.
      for (const [externalId, state] of sessions) {
        state.orphaned = true
        // A session with a turn in flight gets its explanation from that turn's
        // failure (see `prompt`), which is also what reaches callers. Posting one
        // here as well printed the same crash twice in the transcript.
        if (!deliberate && turnsInFlight.has(externalId)) continue
        emitter.emit({
          externalId,
          event: deliberate
            ? {
                kind: 'log',
                agentId: descriptor.id,
                level: 'info',
                text: stopped
                  ? `${descriptor.id} 进程已随 Trident 关闭，此会话不再接受新消息。`
                  : `${descriptor.id} 本轮已停止，此会话可继续发送消息。`,
              }
            : {
                kind: 'error',
                message: couldResume
                  ? `${descriptor.id} 进程意外退出（${message}）。下一条消息会自动重新拉起进程并接回这个会话。`
                  : `${descriptor.id} 进程意外退出（${message}）。${descriptor.id} 不支持恢复会话，请新建一个。`,
                code: 'adapter_failed',
              },
        })
      }
    }
    nextChild.once('error', (error) => {
      terminate(`ACP agent ${descriptor.id} failed: ${error.message}`)
    })
    nextChild.once('exit', (code, exitSignal) => {
      terminate(
        `ACP agent ${descriptor.id} exited (code ${code ?? 'null'}, signal ${exitSignal ?? 'none'})`,
      )
    })

    if (geminiSandbox) {
      try { await trackProcessTree(nextChild) } catch (error) {
        signalTree(nextChild, 'SIGTERM')
        await awaitGroupExit(nextChild)
        throw TridentError.from(error, 'adapter_failed')
      }
    }
    const stream = ndJsonStream(
      Writable.toWeb(nextChild.stdin),
      Readable.toWeb(nextChild.stdout),
    )
    const nextConnection = new ClientSideConnection(() => clientHandlers, stream)
    connection = nextConnection

    try {
      capabilities = await initializeWithDeadline(nextConnection, nextChild, stopping.signal)
      lastKnownResume = canRestoreSession()
      if (child !== nextChild || nextChild.exitCode !== null || nextChild.killed) {
        throw new TridentError('adapter_failed', `ACP agent ${descriptor.id} exited during initialize`)
      }
      started = true
    } catch (error) {
      signalTree(nextChild, 'SIGTERM')
      if (geminiSandbox) await awaitGroupExit(nextChild)
      logger.error('ACP adapter start failed', { agentId: descriptor.id, error })
      throw startError(error)
    }
  }

  const start = (signal?: AbortSignal): Promise<void> => {
    const message = `Starting ${descriptor.id} was cancelled`
    if (signal?.aborted) return Promise.reject(cancelled(message))

    let pending = startPromise
    if (!pending) {
      if (started && child && child.exitCode === null && !child.killed && connection) {
        return Promise.resolve()
      }

      // Process startup is shared across sessions. Only stop() owns the signal
      // that may terminate it; a caller abort merely ends that caller's wait.
      pending = startOnce().catch((error: unknown) => {
        throw startError(error)
      })
      startPromise = pending
      void pending.finally(() => {
        if (startPromise === pending) startPromise = null
      }).catch(() => undefined)
    }
    return waitForAbort(pending, signal, message)
  }

  const activeConnection = (): ClientSideConnection => {
    if (!connection || !started || !child || child.exitCode !== null || child.killed) {
      throw new TridentError('agent_unavailable', `ACP agent ${descriptor.id} is not running`)
    }
    return connection
  }

  /**
   * Sends the model choice for one session to the running agent.
   *
   * ACP names the option `configId`. This used to send `optionId` through a cast
   * that silenced the type checker, so dsh — which reads `configId` — rejected
   * every model change with "Invalid params", and no ACP session could switch
   * models at all.
   */
  const applyModel = async (
    externalId: string,
    model: string,
    overrideMechanism?: ModelMechanism,
  ): Promise<void> => {
    const current = activeConnection()
    const mechanism = overrideMechanism
      ?? sessions.get(externalId)?.modelMechanism
      ?? latestModelMechanism
      ?? 'config-option'
    try {
      if (mechanism === 'config-option') {
        await current.setSessionConfigOption({ sessionId: externalId, configId: 'model', value: model })
      } else {
        // Prefer the unstable SDK API; older SDKs need the checked JSON-RPC
        // sender for the same legacy protocol used by Gemini and older Claude.
        if ('unstable_setSessionModel' in current && typeof current.unstable_setSessionModel === 'function') {
          await current.unstable_setSessionModel({ sessionId: externalId, modelId: model })
          return
        }
        const internal: unknown = current
        if (!hasJsonRpcRequestSender(internal)) {
          throw new TridentError('adapter_failed', 'ACP SDK cannot send the legacy model request')
        }
        await internal.connection.sendRequest<
          { sessionId: string; modelId: string },
          unknown
        >('session/set_model', { sessionId: externalId, modelId: model })
      }
    } catch (error) {
      throw TridentError.from(error, 'adapter_failed')
    }
  }

  const applyEffort = async (externalId: string, effort: string): Promise<void> => {
    const state = sessionState(externalId)
    if (!state.effortConfigId || state.efforts.length === 0) {
      throw new TridentError('not_supported', `${descriptor.id} 不支持选择思考强度。`)
    }
    if (!state.efforts.some((option) => option.value === effort)) {
      throw new TridentError('bad_request', `${descriptor.id} 不支持思考强度「${effort}」。`)
    }
    try {
      await activeConnection().setSessionConfigOption({
        sessionId: externalId,
        configId: state.effortConfigId,
        value: effort,
      })
    } catch (error) {
      throw TridentError.from(error, 'adapter_failed')
    }
  }

  /**
   * Best-effort teardown of a session a failed createSession left behind.
   *
   * `session/new` has already minted the session by the time a create can fail —
   * an unsupported model choice, or a model switch the agent rejected — so the
   * agent is asked to close it when it advertised `session/close`. A close that
   * also fails is only logged; it must never mask the reason the create failed.
   */
  const closeCreatedSession = async (externalId: string): Promise<void> => {
    if (geminiSandbox) {
      for (const proc of spawnedGroups) {
        signalTree(proc, 'SIGTERM')
        await awaitGroupExit(proc)
        spawnedGroups.delete(proc)
      }
      return
    }
    if (!capabilities?.sessionCapabilities?.close) return
    try {
      await activeConnection().closeSession({ sessionId: externalId })
    } catch (error) {
      logger.warn('新建会话失败后关闭会话也没成功', {
        agentId: descriptor.id,
        externalId,
        error: String(error),
      })
    }
  }

  const canRestoreSession = (): boolean => Boolean(
    capabilities?.sessionCapabilities?.resume
    || (descriptor.kind === 'gemini' && capabilities?.loadSession),
  )

  const restoreSession = async (
    externalId: string,
    cwd: string,
    options?: Record<string, unknown>,
    mcpServers: McpServer[] = [],
  ) => {
    if (capabilities?.sessionCapabilities?.resume) {
      return activeConnection().resumeSession({
        sessionId: externalId, cwd,
        ...(descriptor.kind === 'dsh' && { mcpServers }),
        ...(options && { _meta: claudeMeta(options) }),
      })
    }
    // Gemini 0.64.0 advertises loadSession, not the unstable resume capability.
    // Its ACP session manager reapplies the original CLI argv when loading.
    if (descriptor.kind === 'gemini' && capabilities?.loadSession) {
      replayingSessions.add(externalId)
      try {
        return await activeConnection().loadSession({ sessionId: externalId, cwd, mcpServers: [] })
      } catch (error) {
        replayingSessions.delete(externalId)
        throw error
      }
    }
    throw new TridentError('not_supported', `ACP agent ${descriptor.id} cannot resume sessions`)
  }

  /**
   * Brings back a session whose agent process died, when the agent can resume.
   *
   * `terminate()` already clears the connection, so the next `start()` spawns a
   * fresh process — but every session was left marked orphaned and nothing ever
   * cleared the mark. One crash therefore made each conversation unusable for
   * the rest of the app's life, even though both ACP agents Trident ships
   * advertise `sessionCapabilities.resume` and pick the conversation straight
   * back up. Failure here is deliberately quiet: the session stays orphaned and
   * `liveSessionState` raises the explanation the user actually needs.
   */
  const reviveIfOrphaned = async (externalId: string, signal?: AbortSignal): Promise<void> => {
    const state = sessions.get(externalId)
    if (!state?.orphaned) return
    if (state.leadTaskId) {
      throw new TridentError('not_supported', 'Lead 的 ACP 桥不能裸恢复；请携带完整上下文新建受限会话。')
    }
    await start(signal)
    if (!canRestoreSession()) return
    try {
      const response = await restoreSession(externalId, state.cwd, state.claudeOptions, state.mcpServers)
      const metadata = modelMetadata(response)
      const effort = effortMetadata(response)
      if (metadata.mechanism) latestModels = metadata.models
      if (effort.configId) latestEfforts = effort.efforts
      const modelMechanism = metadata.mechanism
        ?? state.modelMechanism
        ?? latestModelMechanism
        ?? 'config-option'
      sessions.set(externalId, {
        access: state.access,
        hubTools: state.hubTools,
        mcpServers: state.mcpServers,
        cwd: state.cwd,
        leadTaskId: state.leadTaskId,
        claudeOptions: state.claudeOptions,
        taskExecutor: state.taskExecutor,
        model: state.model,
        modelMechanism,
        effort: state.effort,
        effortConfigId: effort.configId ?? state.effortConfigId,
        efforts: effort.efforts.length > 0 ? effort.efforts : state.efforts,
        streamed: { assistant: '', thought: '' },
      })
    } catch (error) {
      logger.warn('进程重启后没能接回会话', { agentId: descriptor.id, externalId, error: String(error) })
      return
    }
    // A resumed session comes back on the agent's default model.
    if (state.model) {
      await applyModel(externalId, state.model).catch((error: unknown) => {
        logger.warn('接回会话后没能把模型设回去', {
          agentId: descriptor.id,
          externalId,
          error: String(error),
        })
      })
    }
    if (state.effort) {
      await applyEffort(externalId, state.effort).catch((error: unknown) => {
        logger.warn('接回会话后没能把思考强度设回去', {
          agentId: descriptor.id,
          externalId,
          error: String(error),
        })
      })
    }
  }

  return {
    id: descriptor.id,
    descriptor,
    advertisedModels: () => latestModels === null ? null : [...latestModels],
    advertisedEfforts: () => latestEfforts === null ? null : [...latestEfforts],
    start,
    async stop() {
      stopped = true
      stopping.abort()
      await Promise.allSettled([...inFlightProbes])
      inFlightProbes.clear()
      started = false
      connection = null
      capabilities = undefined
      startPromise = null
      child = null

      // Every group we ever started, not just the live handle. An init timeout,
      // an abort or a crash clears `child`, and the tool subprocesses the runtime
      // had already spawned would otherwise never be reached from here.
      const groups = [...spawnedGroups]
      if (groups.length === 0) return
      const survivors: number[] = []
      await Promise.all(
        groups.map(async (proc) => {
          signalTree(proc, 'SIGTERM')
          const outcome = await awaitGroupExit(proc)
          if (outcome === 'survived' && !geminiSandbox) {
            survivors.push(proc.pid ?? -1)
            return
          }
          spawnedGroups.delete(proc)
        }),
      )
      if (survivors.length > 0) {
        opts.logger.error(`${descriptor.id} process groups survived SIGKILL`, { pids: survivors })
        throw new TridentError(
          'adapter_failed',
          `${descriptor.id} process group(s) survived SIGKILL: ${survivors.join(', ')}`,
        )
      }
    },
    health(signal) {
      if (stopped) {
        return Promise.reject(
          new TridentError('cancelled', `Trident is shutting down; ${descriptor.id} is not probed.`),
        )
      }
      const probe = probeAgent(descriptor, signal)
      inFlightProbes.add(probe)
      void probe.catch(() => undefined).finally(() => inFlightProbes.delete(probe))
      return probe
    },
    async createSession(createOpts, signal) {
      const cancelMessage = `Creating a session on ${descriptor.id} was cancelled`
      throwIfAborted(signal, cancelMessage)
      assertSessionOptions(createOpts)
      const mcpServers = sessionMcpServers(createOpts)
      if (geminiSandbox && createOpts.cwd !== opts.geminiSession?.cwd) {
        throw new TridentError('bad_request', 'Gemini 会话工作目录与独立沙箱不匹配。')
      }
      await start(signal)
      throwIfAborted(signal, cancelMessage)
      const current = activeConnection()
      try {
        const options = claudeOptions(createOpts.access, createOpts.hubTools, createOpts.leadTaskId)
        // Bounded on purpose: `session/new` connects the agent's MCP servers and
        // can hang indefinitely. An unbounded wait here could hold the whole
        // shutdown open, because a pipeline blocked in createSession is drained
        // BEFORE the adapters that would make it fail.
        const request = current.newSession({
          cwd: createOpts.cwd,
          mcpServers,
          ...(options && { _meta: claudeMeta(options) }),
        })
        let response: Awaited<typeof request>
        try {
          response = await waitForAbort(
            withTimeout(
              request,
              newSessionTimeoutMs,
              `${descriptor.id} did not answer session/new within ${newSessionTimeoutMs} ms`,
            ),
            signal,
            cancelMessage,
          )
        } catch (error) {
          if (error instanceof TridentError && error.code === 'cancelled') {
            // JSON-RPC has no way to retract this request. If the agent answers
            // after its caller left, close the session it created out of band.
            void request.then(
              (late) => closeCreatedSession(late.sessionId),
              () => undefined,
            )
          }
          throw error
        }
        const externalId = response.sessionId
        const metadata = modelMetadata(response)
        const effortMetadataResult = effortMetadata(response)
        const { currentModel, models } = metadata
        latestModels = models
        latestEfforts = effortMetadataResult.efforts
        if (metadata.mechanism) latestModelMechanism = metadata.mechanism

        if (signal?.aborted) {
          void closeCreatedSession(externalId)
          throw cancelled(cancelMessage)
        }

        const requested = createOpts.model
        // An agent that never advertises a model selector cannot honour a model
        // choice. Fail here rather than report a model that was silently never set.
        if (requested !== undefined && requested !== null && !metadata.mechanism) {
          await closeCreatedSession(externalId)
          throw new TridentError(
            'not_supported',
            `${descriptor.id} 不支持选择模型，无法新建使用「${requested}」的会话。`,
          )
        }

        let model = currentModel
        // Only switch when the caller asked for something different from what
        // `session/new` just reported; a matching value needs no extra round-trip.
        if (requested !== undefined && requested !== null && requested !== currentModel) {
          try {
            await waitForAbort(
              applyModel(externalId, requested, metadata.mechanism ?? undefined),
              signal,
              cancelMessage,
            )
            throwIfAborted(signal, cancelMessage)
            model = requested
          } catch (error) {
            if (error instanceof TridentError && error.code === 'cancelled') {
              void closeCreatedSession(externalId)
              throw error
            }
            await closeCreatedSession(externalId)
            throw new TridentError(
              'adapter_failed',
              `${descriptor.id} 新建会话后没能把模型切到「${requested}」。`,
              error instanceof Error ? error.message : String(error),
            )
          }
        }

        if (signal?.aborted) {
          void closeCreatedSession(externalId)
          throw cancelled(cancelMessage)
        }

        let effort = effortMetadataResult.currentEffort
        sessions.set(externalId, {
          access: createOpts.access ?? 'workspace-write',
          hubTools: createOpts.hubTools ?? true,
          mcpServers,
          cwd: createOpts.cwd,
          leadTaskId: createOpts.leadTaskId ?? null,
          claudeOptions: options,
          taskExecutor: (descriptor.kind === 'claude' || geminiSandbox !== null) && createOpts.access === 'workspace-write' && createOpts.hubTools === false,
          model,
          modelMechanism: metadata.mechanism ?? 'config-option',
          effort,
          effortConfigId: effortMetadataResult.configId,
          efforts: effortMetadataResult.efforts,
          streamed: { assistant: '', thought: '' },
        })
        if (createOpts.effort !== undefined && createOpts.effort !== null) {
          if (effortMetadataResult.configId && effortMetadataResult.efforts.some(
            (option) => option.value === createOpts.effort,
          )) {
            try {
              await waitForAbort(applyEffort(externalId, createOpts.effort), signal, cancelMessage)
              effort = createOpts.effort
              sessionState(externalId).effort = effort
            } catch (error) {
              if (error instanceof TridentError && error.code === 'cancelled') throw error
              logger.warn('新建会话后没能设置思考强度', {
                agentId: descriptor.id,
                externalId,
                effort: createOpts.effort,
                error: String(error),
              })
            }
          } else if (effortMetadataResult.configId) {
            logger.warn('新建会话请求了 agent 不支持的思考强度', {
              agentId: descriptor.id,
              externalId,
              effort: createOpts.effort,
            })
          }
        }
        return {
          externalId,
          models,
          model,
          efforts: effortMetadataResult.efforts,
          effort,
        }
      } catch (error) {
        throw TridentError.from(error, 'adapter_failed')
      }
    },
    async resumeSession(externalId, cwd, resume) {
      assertSessionScope(resume ?? {})
      // SessionResume has no persisted bridge spec, so reusing the runtime id
      // cannot reconstruct a known restricted registration after a hub restart.
      if (resume?.leadTaskId || sessions.get(externalId)?.leadTaskId) {
        throw new TridentError('not_supported', 'Lead 的 ACP 恢复无法重施受限桥；请携带完整上下文新建受限会话。')
      }
      if (geminiSandbox && cwd !== opts.geminiSession?.cwd) {
        throw new TridentError('bad_request', 'Gemini 恢复目录与独立沙箱不匹配。')
      }
      const previous = sessions.get(externalId)
      const scope = {
        access: resume?.access ?? previous?.access ?? 'workspace-write',
        hubTools: resume?.hubTools ?? previous?.hubTools ?? true,
      } as const
      if ((previous?.access === 'read-only' && scope.access !== 'read-only')
        || (previous?.hubTools === false && scope.hubTools !== false)) {
        throw new TridentError('bad_request', '恢复会话不能放宽原有访问范围。')
      }
      assertSessionOptions(scope)
      await start()
      if (!canRestoreSession()) {
        throw new TridentError('not_supported', `ACP agent ${descriptor.id} cannot resume sessions`)
      }
      try {
        const options = claudeOptions(scope.access, scope.hubTools)
        const restrictedWindows = scope.access === 'read-only' || scope.hubTools === false
        // A live session owns its registrations. Re-reading owner defaults here would
        // silently replace custom servers; only a persisted session needs fresh defaults.
        const mcpServers = previous
          ? structuredClone(previous.mcpServers.filter((server) => {
            const name = server.name.trim().toLowerCase()
            return !(restrictedWindows && name === 'windows') && !(scope.hubTools === false && name === 'trident')
          }))
          : sessionMcpServers({ ...scope, cwd })
        assertWindowsMcpScope({ ...scope, mcpServers })
        const response = await restoreSession(externalId, cwd, options, mcpServers)
        const metadata = modelMetadata(response)
        const effort = effortMetadata(response)
        if (metadata.mechanism) latestModels = metadata.models
        if (effort.configId) latestEfforts = effort.efforts
        sessions.set(externalId, {
          access: scope.access,
          hubTools: scope.hubTools,
          mcpServers,
          cwd,
          leadTaskId: null,
          claudeOptions: options,
          taskExecutor: resume
            ? (descriptor.kind === 'claude' || geminiSandbox !== null) && resume.access === 'workspace-write' && resume.hubTools === false
            : previous?.taskExecutor ?? false,
          model: metadata.currentModel ?? previous?.model ?? null,
          modelMechanism: metadata.mechanism
            ?? previous?.modelMechanism
            ?? latestModelMechanism
            ?? 'config-option',
          effort: effort.currentEffort ?? previous?.effort ?? resume?.effort ?? null,
          effortConfigId: effort.configId ?? previous?.effortConfigId ?? null,
          efforts: effort.efforts.length > 0 ? effort.efforts : previous?.efforts ?? [],
          streamed: { assistant: '', thought: '' },
        })
      } catch (error) {
        throw TridentError.from(error, 'adapter_failed')
      }
    },
    async prompt(externalId, content, signal) {
      await reviveIfOrphaned(externalId, signal)
      await start(signal)
      liveSessionState(externalId)
      const current = activeConnection()
      // The process serving this turn, captured now: `terminate()` resets the
      // adapter-level `child` on exit, and the catch below has to ask about this
      // process in particular.
      const turnChild = child
      let transportClosed = false
      void current.closed.then(
        () => { transportClosed = true },
        () => { transportClosed = true },
      )
      turnRateLimits.delete(externalId)
      turnsInFlight.add(externalId)
      replayingSessions.delete(externalId)
      const result = current.prompt({
        sessionId: externalId,
        prompt: content.map(toAcpBlock),
      })
      const onAbort = (): void => {
        void current.cancel({ sessionId: externalId }).catch(() => undefined)
        if (geminiSandbox && turnChild) {
          deliberatelyEnded.add(turnChild)
          signalTree(turnChild, 'SIGTERM')
        }
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const response = geminiSandbox
          ? await waitForAbort(result, signal, 'Gemini prompt cancelled')
          : await result
        commitStreamed(externalId)
        return { stopReason: response.stopReason ?? 'end_turn' }
      } catch (error) {
        if (geminiSandbox && turnChild && deliberatelyEnded.has(turnChild)) {
          commitStreamed(externalId)
          return { stopReason: 'cancelled' }
        }
        // Commit whatever arrived before the failure; a partial answer the user
        // already watched stream in must not vanish from the transcript.
        commitStreamed(externalId)
        // A process that dies mid-turn rejects the request with the SDK's bare
        // "ACP connection closed", and that rejection is what becomes the turn's
        // error — the text broadcast, relay and the MCP tools hand the caller.
        // Whether it arrives before or after the process's own `exit` event is a
        // race: stdout closing and the exit notification are separate events.
        // Deciding on the spot read the rejection as an ordinary failure whenever
        // the stream won, which is how the transport message still reached callers
        // after the first attempt at this. So when the failure is the connection
        // closing, let the process report its exit first. Other failures — an
        // auth error from a live agent — skip the wait and add no latency.
        const closure = transportClosed
          || (error instanceof Error && /connection closed/i.test(error.message))
        const proc = turnChild
        if (closure && proc !== null && proc.exitCode === null && proc.signalCode === null) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_000)
            proc.once('exit', () => {
              clearTimeout(timer)
              resolve()
            })
          })
        }
        const processGone = sessions.get(externalId)?.orphaned === true
          || (proc !== null && (proc.exitCode !== null || proc.signalCode !== null))
        const base = processGone
          ? new TridentError('adapter_failed', lastKnownResume
            ? `${descriptor.id} 进程在这一轮进行中退出了。下一条消息会自动重新拉起进程并接回这个会话。`
            : `${descriptor.id} 进程在这一轮进行中退出了，而 ${descriptor.id} 不支持恢复会话，请新建一个。`)
          : TridentError.from(error, 'adapter_failed')
        const rateLimit = turnRateLimits.get(externalId)
        const quota: Extract<TridentEvent, { kind: 'error' }>['quota'] = rateLimit?.status === 'rejected'
          ? { resetsAt: rateLimit.resetsAt, window: rateLimit.rateLimitType, source: 'rate_limit_meta' } : undefined
        throw new TridentError(base.code, explainAuthFailure(descriptor.id, base.message),
          quota ? { quota, cause: base.detail } : base.detail)
      } finally {
        turnRateLimits.delete(externalId)
        turnsInFlight.delete(externalId)
        signal?.removeEventListener('abort', onAbort)
        if (geminiSandbox && signal?.aborted && turnChild) {
          await awaitGroupExit(turnChild)
        }
      }
    },
    async cancel(externalId) {
      if (geminiSandbox) {
        for (const proc of spawnedGroups) {
          deliberatelyEnded.add(proc)
          signalTree(proc, 'SIGTERM')
          await awaitGroupExit(proc)
          spawnedGroups.delete(proc)
        }
        return
      }
      // A session whose process died has nothing to cancel, and reporting success
      // would let the hub walk it back from `error` to `idle`.
      const state = sessions.get(externalId)
      if (state?.orphaned) {
        return Promise.reject(
          new TridentError(
            'session_not_found',
            `${descriptor.id} 进程已经退出，这个会话里没有正在进行的回合可以取消。`,
          ),
        )
      }
      if (connection && started) {
        void connection.cancel({ sessionId: externalId }).catch(() => undefined)
      }
      return Promise.resolve()
    },
    async closeSession(externalId) {
      if (geminiSandbox) {
        await this.cancel(externalId)
        replayingSessions.delete(externalId)
        sessions.delete(externalId)
        return
      }
      // Closing a session whose process died is purely local bookkeeping; it must
      // not resurrect the child only to hand it a session id it never knew.
      if (sessions.get(externalId)?.orphaned) {
        replayingSessions.delete(externalId)
        sessions.delete(externalId)
        return
      }
      await start()
      if (capabilities?.sessionCapabilities?.close) {
        try {
          await activeConnection().closeSession({ sessionId: externalId })
        } catch (error) {
          throw TridentError.from(error, 'adapter_failed')
        }
      }
      replayingSessions.delete(externalId)
      sessions.delete(externalId)
    },
    async setModel(externalId, model) {
      await reviveIfOrphaned(externalId)
      liveSessionState(externalId)
      await start()
      sessionState(externalId)
      await applyModel(externalId, model)
      const state = sessionState(externalId)
      sessions.set(externalId, { ...state, model })
    },
    async setEffort(externalId, effort) {
      await reviveIfOrphaned(externalId)
      liveSessionState(externalId)
      await start()
      await applyEffort(externalId, effort)
      sessionState(externalId).effort = effort
    },
    on: emitter.on,
  }
}
