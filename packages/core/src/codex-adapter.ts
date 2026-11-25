import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { open, opendir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import zlib from 'node:zlib'
import { TridentError } from '@trident/protocol'
import type { AgentDescriptor, EffortOption, ModelOption, SessionAccess, TridentEvent } from '@trident/protocol'
import type { AgentAdapter, SessionResume } from './adapter.js'
import { assertSessionScope, createEmitter } from './adapter.js'
import { agentEnvironment } from './acp-adapter.js'
import { probeAgent } from './agents.js'
import { awaitGroupExit, groupAlive, signalTree, whenGroupGone } from './process-tree.js'
import type { Logger } from './logger.js'

/** Construction options for the per-turn Codex CLI adapter. */
export type CodexAdapterOptions = {
  descriptor: AgentDescriptor
  logger: Logger
  /** Codex state directory override, used by isolated callers and tests. */
  codexHome?: string
  /** `codex mcp list` probe limit; only tests shorten it. */
  mcpProbeTimeoutMs?: number
}

type CodexSession = {
  cwd: string
  model: string | null
  effort: string | null
  threadId: string | null
  access: SessionAccess
  hubTools: boolean
  leadTaskId: string | null
  preparing: AbortController | null
  child: ChildProcess | null
}

/** `codex mcp list` takes over 6 s on a loaded machine; a short limit refused every restricted turn. */
const MCP_PROBE_TIMEOUT_MS = 30_000

/**
 * The sandbox every Codex turn runs in, new thread or resumed.
 *
 * These are global flags and go before `exec`: `exec resume` rejects
 * `--sandbox` and `--ask-for-approval` as options of its own. Each setting was
 * checked on this machine — with `codex sandbox`, which applies the same policy
 * to a plain command without spending a model turn, and then with real turns —
 * rather than read off documentation:
 *
 * - `workspace-write`: a turn wrote a file in its working directory; writing to
 *   the home directory and into `.git` was denied. The system temp directories
 *   stay writable, as compilers and test runners expect.
 * - `network_access=false` is already Codex's default. It is pinned because
 *   `~/.codex/config.toml` can switch it on for everything: with the key set to
 *   true, `curl` inside the sandbox reached the internet; with false it could
 *   not resolve a host.
 * - `writable_roots=[]`, for the same reason: listing the home directory there
 *   made the home directory writable.
 * - `--ask-for-approval never`: a command that needs more than the sandbox
 *   allows fails, instead of waiting for an approval that `codex exec` has no
 *   way to route back to Trident.
 *
 * `danger-full-access` is never used.
 */
export const CODEX_SANDBOX_ARGS: readonly string[] = [
  '--sandbox', 'workspace-write',
  '--ask-for-approval', 'never',
  '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.writable_roots=[]',
]

/** Options rebuilt for every Codex turn, including resumed threads. */
export type CodexTurnOptions = {
  threadId: string | null
  cwd: string
  model: string | null
  effort?: string | null
  text: string
  access?: SessionAccess
  hubTools?: boolean
  leadTaskId?: string | null
  tridentRegistered?: boolean
  windowsRegistered?: boolean
}

/**
 * The `codex` argument vector for one turn.
 *
 * `codex exec resume` does not accept `-C/--cd`, and passing it makes the
 * command exit with a usage error. This used to be assembled inline with `-C`
 * on both branches, so every Codex session's second message failed (exit code
 * 2) and came back as an empty "refusal" — multi-turn conversations with Codex
 * had never worked. It lives in a pure function now so a test pins it instead
 * of someone rediscovering it.
 *
 * Without `-C`, a resumed turn runs in its process's working directory — not
 * the one its thread started in — and that directory is also the sandbox's
 * writable root. Measured: a resume launched from another directory wrote its
 * file there. `prompt` therefore spawns every turn inside the session directory.
 *
 * The prompt goes after `--`, so a message that starts with `-` is read as the
 * prompt rather than rejected as an unknown flag.
 *
 * T76a keeps both access controls global, before `exec`: read-only replaces
 * `workspace-write`, while `hubTools: false` adds
 * `-c mcp_servers.trident.enabled=false` only when `tridentRegistered` is true.
 * `prompt` performs that registration probe; this pure function never spawns.
 */
export function codexExecArgs(turn: CodexTurnOptions): string[] {
  assertSessionScope(turn)
  if (turn.leadTaskId && turn.tridentRegistered !== true) {
    throw new TridentError('not_supported', 'Lead 需要已确认启用的 Trident MCP 注册。')
  }
  const args = [...CODEX_SANDBOX_ARGS]
  if (turn.access === 'read-only') {
    const sandboxAt = args.indexOf('--sandbox')
    if (sandboxAt >= 0) args[sandboxAt + 1] = 'read-only'
  }
  if (turn.hubTools === false && turn.tridentRegistered) {
    args.push('-c', 'mcp_servers.trident.enabled=false')
  }
  if (turn.leadTaskId) {
    args.push('-c', `mcp_servers.trident.env.TRIDENT_LEAD_TASK=${JSON.stringify(turn.leadTaskId)}`)
    for (const tool of ['trident_org', 'trident_task_assign', 'trident_task_list', 'trident_task_status',
      'trident_task_report', 'trident_task_diff', 'trident_task_decide']) {
      args.push('-c', `mcp_servers.trident.tools.${tool}.approval_mode="approve"`)
    }
  }
  // A local read-only sandbox cannot contain side effects performed by a remote MCP server.
  if (turn.windowsRegistered && (turn.access === 'read-only' || turn.hubTools === false || turn.leadTaskId)) {
    args.push('-c', 'mcp_servers.windows.enabled=false')
  }
  if (turn.effort) args.push('-c', `model_reasoning_effort="${turn.effort}"`)
  if (turn.threadId) args.push('exec', 'resume', turn.threadId, '--json', '--skip-git-repo-check')
  else args.push('exec', '--json', '--skip-git-repo-check', '-C', turn.cwd)
  if (turn.model) args.push('-m', turn.model)
  args.push('--', turn.text)
  return args
}

const CODEX_MODELS: ModelOption[] = [
  {
    value: 'gpt-6.1-sol',
    name: 'GPT-6.1-Sol',
    group: 'GPT-6.1',
    description: '最新一代主力，适合编码和日常工作',
  },
  {
    value: 'gpt-6-astra',
    name: 'GPT-6-Astra',
    group: 'GPT-6',
    description: '最强智能，留给最费脑的任务',
  },
  {
    value: 'gpt-6-sol',
    name: 'GPT-6-Sol',
    group: 'GPT-6',
    description: '上一代主力',
  },
  {
    value: 'gpt-6-luna',
    name: 'GPT-6-Luna',
    group: 'GPT-6',
    description: '快、便宜，适合简单任务',
  },
  {
    value: 'gpt-5.6-sol',
    name: 'GPT-5.6-Sol',
    group: 'GPT-5.6',
    description: '较早一代主力',
  },
  {
    value: 'gpt-5.6-terra',
    name: 'GPT-5.6-Terra',
    group: 'GPT-5.6',
    description: '较早一代，均衡，适合常规任务',
  },
  {
    value: 'gpt-5.6-luna',
    name: 'GPT-5.6-Luna',
    group: 'GPT-5.6',
    description: '快、便宜，适合简单任务',
  },
]

/** Thinking-effort choices supported by Codex CLI. */
export const CODEX_EFFORTS: EffortOption[] = [
  { value: 'low', name: '低', description: '响应更快、更省资源' },
  { value: 'medium', name: '中', description: '速度与深度均衡' },
  { value: 'high', name: '高', description: '适合需要深入推理的任务' },
  { value: 'xhigh', name: '极高', description: '更深的推理，耗时更长' },
  { value: 'max', name: '最大', description: '最深的推理' },
  {
    value: 'ultra',
    name: '超强',
    description: '最深推理，并自动拆分委派任务',
    models: CODEX_MODELS.filter((model) => !model.value.includes('-luna')).map((model) => model.value),
  },
]

type CodexCatalog = { models: ModelOption[]; efforts: EffortOption[] }

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const knownEffort = (value: string): Pick<EffortOption, 'name' | 'description'> | null => {
  const option = CODEX_EFFORTS.find((item) => item.value === value)
  return option ? { name: option.name, description: option.description } : null
}

const modelDescription = (displayName: string, description?: string): string | undefined => {
  if (description?.startsWith('Latest')) return '最新一代主力，适合编码和日常工作'
  const series = /^GPT-[^-]+-([^-]+)$/iu.exec(displayName)?.[1]?.toLowerCase()
  if (series === 'astra') return '最强智能，留给最费脑的任务'
  if (series === 'sol') {
    return description?.startsWith('Older') ? '较早一代主力' : '上一代主力'
  }
  if (series === 'luna') return '快、便宜，适合简单任务'
  if (series === 'terra') return '较早一代，均衡，适合常规任务'
  return description
}

const parseCatalog = (value: unknown): CodexCatalog | null => {
  if (!isRecord(value) || !Array.isArray(value.models)) return null
  const entries: {
    model: ModelOption
    priority: number
    levels: { effort: string; description?: string }[]
  }[] = []
  for (const candidate of value.models) {
    if (!isRecord(candidate) || candidate.visibility !== 'list') continue
    if (typeof candidate.slug !== 'string' || typeof candidate.display_name !== 'string') continue
    const group = /^(GPT-[^-]+)-[^-]+$/iu.exec(candidate.display_name)?.[1]
    const description = typeof candidate.description === 'string' ? candidate.description : undefined
    const levels: { effort: string; description?: string }[] = []
    if (Array.isArray(candidate.supported_reasoning_levels)) {
      for (const level of candidate.supported_reasoning_levels) {
        if (!isRecord(level) || typeof level.effort !== 'string') continue
        levels.push({
          effort: level.effort,
          ...(typeof level.description === 'string' ? { description: level.description } : {}),
        })
      }
    }
    entries.push({
      model: {
        value: candidate.slug,
        name: candidate.display_name,
        ...(group ? { group } : {}),
        ...(modelDescription(candidate.display_name, description) !== undefined
          ? { description: modelDescription(candidate.display_name, description) }
          : {}),
      },
      priority: typeof candidate.priority === 'number' ? candidate.priority : Number.MAX_SAFE_INTEGER,
      levels,
    })
  }
  if (entries.length === 0) return null
  entries.sort((left, right) => left.priority - right.priority || left.model.value.localeCompare(right.model.value))
  const firstSeen = new Map<string, string | undefined>()
  for (const entry of entries) {
    for (const level of entry.levels) {
      if (!firstSeen.has(level.effort)) firstSeen.set(level.effort, level.description)
    }
  }
  const efforts = [...firstSeen.keys()].sort((left, right) => {
    const leftAt = EFFORT_ORDER.indexOf(left)
    const rightAt = EFFORT_ORDER.indexOf(right)
    if (leftAt < 0 && rightAt < 0) return 0
    if (leftAt < 0) return 1
    if (rightAt < 0) return -1
    return leftAt - rightAt
  }).map((effort): EffortOption => {
    const known = knownEffort(effort)
    const models = entries.filter((entry) => entry.levels.some((level) => level.effort === effort))
      .map((entry) => entry.model.value)
    return {
      value: effort,
      name: known?.name ?? effort,
      description: known?.description ?? firstSeen.get(effort),
      ...(models.length === entries.length ? {} : { models }),
    }
  })
  return { models: entries.map((entry) => entry.model), efforts }
}

const fallbackCatalog = (): CodexCatalog => ({
  models: CODEX_MODELS.map((model) => ({ ...model })),
  efforts: CODEX_EFFORTS.map((effort) => ({
    ...effort,
    ...(effort.models ? { models: [...effort.models] } : {}),
  })),
})

const supportsEffort = (efforts: EffortOption[], model: string | null, effort: string): boolean => {
  const option = efforts.find((candidate) => candidate.value === effort)
  if (!option) return false
  return option.models === undefined || (model !== null && option.models.includes(model))
}

/** Returns the real Codex thread id a stored session can resume, if it has one. */
export const codexResumeThreadId = (resume?: SessionResume): string | null => (
  resume?.resumeId || null
)

const leadCommand = (command: string, env: NodeJS.ProcessEnv): string => {
  const candidates = path.isAbsolute(command) ? [command]
    : command.includes('/') ? []
      : (env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))
        .map((dir) => path.join(dir, command))
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // A missing candidate must not make a workspace-local executable eligible.
    }
  }
  throw new TridentError('not_supported', '无法安全解析 Lead 的 Codex 可执行文件。')
}

const TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
])

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

const textValue = (value: unknown): string | null => {
  return typeof value === 'string' ? value : null
}

const errorMessage = (payload: unknown): string => {
  if (!isRecord(payload)) return 'Codex reported an error'
  if (typeof payload.message === 'string') return payload.message
  if (typeof payload.error === 'string') return payload.error
  if (isRecord(payload.error) && typeof payload.error.message === 'string') {
    return payload.error.message
  }
  return 'Codex reported an error'
}

type CodexTotals = { used: number; cached?: number }

const ROLLOUT_TAIL_BYTES = 1 << 20
const ROLLOUT_MAX_BYTES = 64 << 20
const ROLLOUT_MAX_COMPRESSED_BYTES = 16 << 20

const tokenNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const lastRolloutTotals = (text: string): CodexTotals | null => {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index]!.includes('token_count')) continue
    try {
      const event: unknown = JSON.parse(lines[index]!)
      if (!isRecord(event) || !isRecord(event.payload)) continue
      if (event.payload.type !== 'token_count' && event.type !== 'token_count') continue
      const info = event.payload.info
      const usage = isRecord(info) && isRecord(info.total_token_usage) ? info.total_token_usage : null
      if (!usage || !tokenNumber(usage.input_tokens) || !tokenNumber(usage.output_tokens)) return null
      return {
        used: usage.input_tokens + usage.output_tokens,
        ...(tokenNumber(usage.cached_input_tokens) ? { cached: usage.cached_input_tokens } : {}),
      }
    } catch {
      // A tail read can begin in the middle of a JSON line.
    }
  }
  return null
}

const rolloutFiles = async (root: string, signal: AbortSignal): Promise<string[]> => {
  const files: string[] = []
  let remaining = 8_192
  const visit = async (dir: string, depth: number): Promise<void> => {
    signal.throwIfAborted()
    if (depth > 8) throw new TridentError('adapter_failed', 'rollout 目录深度超限')
    let entries
    try { entries = await opendir(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for await (const entry of entries) {
      signal.throwIfAborted()
      if (--remaining < 0) throw new TridentError('adapter_failed', 'rollout 文件发现超限')
      if (entry.isDirectory()) await visit(path.join(dir, entry.name), depth + 1)
      else if (entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name)) files.push(path.join(dir, entry.name))
    }
  }
  await visit(root, 0)
  return files
}

const findRollout = async (root: string, threadId: string, archived: boolean, signal: AbortSignal): Promise<string | null> => {
  const files = await rolloutFiles(root, signal)
  return files.filter((file) => file.endsWith(`-${threadId}.jsonl`)
    || (archived && file.endsWith(`-${threadId}.jsonl.zst`))).sort().at(-1) ?? null
}

const readRolloutValue = async <T>(file: string, parse: (text: string) => T | null, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted()
  const handle = await open(file, 'r')
  try {
    const size = (await handle.stat()).size
    const read = async (length: number, position: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length)
      let offset = 0
      while (offset < length) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      signal.throwIfAborted()
      return buffer.subarray(0, offset)
    }
    let totals: T | null
    if (file.endsWith('.zst')) {
      if (size > ROLLOUT_MAX_COMPRESSED_BYTES || typeof zlib.zstdDecompressSync !== 'function') {
        throw new TridentError('adapter_failed', 'rollout 压缩文件超限或当前 Node 不支持 zstd')
      }
      const compressed = await read(size, 0)
      totals = parse(zlib.zstdDecompressSync(compressed, { maxOutputLength: ROLLOUT_MAX_BYTES }).toString('utf8'))
    } else {
      const length = Math.min(size, ROLLOUT_TAIL_BYTES)
      totals = parse((await read(length, size - length)).toString('utf8'))
      if (!totals && length < size && size <= ROLLOUT_MAX_BYTES) {
        totals = parse((await read(size, 0)).toString('utf8'))
      }
    }
    if (!totals) throw new TridentError('adapter_failed', 'rollout 中没有可读取的数据或文件超限')
    return totals
  } finally {
    await handle.close()
  }
}

const readRolloutTotals = async (codexHome: string, threadId: string, signal: AbortSignal): Promise<CodexTotals> => {
  const file = await findRollout(path.join(codexHome, 'sessions'), threadId, false, signal)
    ?? await findRollout(path.join(codexHome, 'archived_sessions'), threadId, true, signal)
  if (!file) throw new TridentError('adapter_failed', '找不到线程的 rollout 文件')
  return readRolloutValue(file, lastRolloutTotals, signal)
}

/** Bounded rollout evidence shared by adapter failures and model-free recovery checks. */
export type CodexRateLimits = {
  timestamp: number | null
  windows: { window: string; usedPercent: number; resetsAt: number | null }[]
}

const lastRateLimits = (text: string): CodexRateLimits | null => {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index]!.includes('rate_limits')) continue
    let event: unknown
    try { event = JSON.parse(lines[index]!) as unknown } catch {
      if (index === 0) continue
      return null
    }
    if (!isRecord(event) || !isRecord(event.payload) || !('rate_limits' in event.payload)) continue
    const limits = event.payload.rate_limits
    if (!isRecord(limits) || Array.isArray(limits)) return null
    const windows: CodexRateLimits['windows'] = []
    for (const [key, value] of Object.entries(limits)) {
      if (value === null) continue
      if (!isRecord(value)) {
        if (key === 'primary' || key === 'secondary') return null
        continue
      }
      if (key !== 'primary' && key !== 'secondary' && !('window_minutes' in value) && !('used_percent' in value)) continue
      if (!tokenNumber(value.window_minutes) || value.window_minutes <= 0
        || !tokenNumber(value.used_percent) || value.used_percent < 0) return null
      windows.push({ window: String(value.window_minutes), usedPercent: value.used_percent,
        resetsAt: tokenNumber(value.resets_at) ? value.resets_at * 1000 : null })
    }
    if (windows.length === 0) return null
    const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
    return { timestamp: Number.isFinite(timestamp) ? timestamp : null, windows }
  }
  return null
}

/** Reads the thread's last snapshot, or the newest rollout for account recovery, without a model call. */
export async function readCodexRateLimits(opts: { codexHome?: string; threadId?: string; signal?: AbortSignal }): Promise<CodexRateLimits | null> {
  const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(5_000)])
  const home = opts.codexHome ?? process.env.CODEX_HOME ?? path.join(homedir(), '.codex')
  let abort = (): void => {}
  try {
    const read = async (): Promise<CodexRateLimits | null> => {
      const files = [...await rolloutFiles(path.join(home, 'sessions'), signal),
        ...await rolloutFiles(path.join(home, 'archived_sessions'), signal)]
      const candidates = files.filter((file) => !opts.threadId || file.endsWith(`-${opts.threadId}.jsonl`)
        || file.endsWith(`-${opts.threadId}.jsonl.zst`))
      // A resumed older thread can contain the freshest account evidence.
      if (candidates.length > 1_024) return null
      let latest: { file: string; mtime: number } | null = null
      for (const file of candidates) {
        signal.throwIfAborted()
        const mtime = (await stat(file)).mtimeMs
        if (!latest || mtime > latest.mtime || (mtime === latest.mtime && file > latest.file)) latest = { file, mtime }
      }
      return latest ? await readRolloutValue(latest.file, lastRateLimits, signal) : null
    }
    return await Promise.race([read(), new Promise<null>((resolve) => {
      abort = () => resolve(null)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } catch { return null } finally { signal.removeEventListener('abort', abort) }
}

const loadRolloutTotals = async (codexHome: string, threadId: string, signal: AbortSignal): Promise<CodexTotals> => {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  let onAbort = (): void => {}
  try {
    return await Promise.race([
      readRolloutTotals(codexHome, threadId, bounded),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new TridentError('timeout', 'rollout 读取已取消或超过 5 秒'))
        bounded.addEventListener('abort', onAbort, { once: true })
        if (bounded.aborted) onAbort()
      }),
    ])
  } finally {
    bounded.removeEventListener('abort', onAbort)
  }
}

/** Creates an adapter that runs one Codex CLI process for each prompt turn. */
export function createCodexAdapter(opts: CodexAdapterOptions): AgentAdapter {
  const { descriptor } = opts
  const emitter = createEmitter()
  const sessions = new Map<string, CodexSession>()
  const threadTotals = new Map<string, CodexTotals>()
  const cancelledChildren = new WeakSet<ChildProcess>()
  const codexHome = opts.codexHome ?? process.env.CODEX_HOME ?? path.join(homedir(), '.codex')
  const catalogFile = path.join(codexHome, 'models_cache.json')
  let catalogCache: { mtimeMs: number; size: number; catalog: CodexCatalog } | null = null
  let started = false

  const catalog = (): CodexCatalog => {
    try {
      const stat = statSync(catalogFile)
      if (
        catalogCache
        && catalogCache.mtimeMs === stat.mtimeMs
        && catalogCache.size === stat.size
      ) {
        return catalogCache.catalog
      }
      const parsed = parseCatalog(JSON.parse(readFileSync(catalogFile, 'utf8')) as unknown)
      const next = parsed ?? fallbackCatalog()
      catalogCache = { mtimeMs: stat.mtimeMs, size: stat.size, catalog: next }
      return next
    } catch {
      catalogCache = null
      return fallbackCatalog()
    }
  }

  const sessionState = (externalId: string): CodexSession => {
    const state = sessions.get(externalId)
    if (!state) {
      throw new TridentError('session_not_found', `Unknown Codex session: ${externalId}`)
    }
    return state
  }

  const emitLog = (
    externalId: string,
    level: 'debug' | 'info' | 'warn' | 'error',
    text: string,
  ): void => {
    emitter.emit({
      externalId,
      event: {
        kind: 'log',
        agentId: descriptor.id,
        level,
        text,
      },
    })
  }

  const emitError = (externalId: string, message: string): void => {
    emitter.emit({
      externalId,
      event: { kind: 'error', message, code: 'adapter_failed' },
    })
  }

  /**
   * Every child this adapter has spawned, tracked independently of `sessions`
   * so that closing a session — or evicting an old run — cannot lose the handle
   * shutdown needs in order to wait for the process to actually die.
   */
  const liveChildren = new Map<ChildProcess, Promise<void>>()
  let disposed = false
  /** Probes this adapter started, awaited by `stop()` so none outlives shutdown. */
  const inFlightProbes = new Set<Promise<unknown>>()

  /**
   * Registers a child together with the promise that settles on its `close`
   * event. The promise is created at spawn time on purpose: `exitCode` is set
   * when the process exits, but stdio may still be draining, so treating a
   * non-null exit status as "finished" returns before the last events arrive.
   */
  const trackChild = (child: ChildProcess): void => {
    liveChildren.set(
      child,
      new Promise<void>((resolve) => child.once('close', () => resolve())),
    )
  }

  const interrupt = (child: ChildProcess): void => {
    // The parent having exited says nothing about its group: `codex exec` can
    // leave a background command running. Skipping the polite signal here meant
    // waiting out the whole grace period and then going straight to SIGKILL.
    const pid = child.pid
    const groupStillThere = pid !== undefined && groupAlive(pid)
    if (!groupStillThere && (child.exitCode !== null || child.signalCode !== null)) return
    cancelledChildren.add(child)
    signalTree(child, 'SIGINT')
  }

  const cancelSession = (externalId: string): void => {
    const state = sessions.get(externalId)
    state?.preparing?.abort()
    const child = state?.child
    if (child) interrupt(child)
  }

  /** A lead requires positive proof; a tool-isolated worker disables uncertain registrations. */
  const hasTridentRegistration = (
    externalId: string,
    cwd: string,
    signal?: AbortSignal,
    lead?: { command: string; env: NodeJS.ProcessEnv },
    probeRuntime?: { command: string; env: NodeJS.ProcessEnv },
  ): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(true)
    return new Promise<boolean>((resolve, reject) => {
      const assumeRegistered = (reason: string): void => {
        // An uncertain result must fail closed: a bootstrap error is safer than
        // letting a worker run with Trident tools still reachable.
        emitLog(
          externalId,
          'warn',
          `Trident MCP 注册探测结果不确定（${reason}），为避免无保护运行，已按已注册处理。`,
        )
        resolve(true)
      }
      let child: ChildProcess
      try {
        child = spawn(lead?.command ?? probeRuntime?.command ?? descriptor.command, [...descriptor.args, 'mcp', 'get', 'trident', ...(lead ? ['--json'] : [])], {
          cwd,
          ...((lead ?? probeRuntime) ? { env: (lead ?? probeRuntime)!.env } : {}),
          stdio: lead ? ['ignore', 'pipe', 'ignore'] : 'ignore',
          detached: true,
        })
      } catch (error) {
        if (lead) reject(new TridentError('not_supported', 'Lead 的 Trident MCP 注册探测无法运行。'))
        else assumeRegistered(error instanceof Error ? error.message : String(error))
        return
      }
      trackChild(child)
      let output = ''
      let overflow = false
      child.stdout?.on('data', (chunk: Buffer) => {
        if (output.length + chunk.length > 64 * 1024) overflow = true
        else output += chunk.toString('utf8')
      })
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort = (): void => {}
      const finish = (registered: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (lead && !signal?.aborted) {
          let confirmed = false
          try {
            const registration: unknown = JSON.parse(output)
            confirmed = registered && !overflow && isRecord(registration)
              && registration.name === 'trident' && registration.enabled === true
              && (registration.disabled_reason === undefined || registration.disabled_reason === null)
          } catch {
            // Exit zero alone does not prove that the bridge is enabled.
          }
          if (!confirmed) {
            reject(new TridentError('not_supported', 'Lead 需要确认已注册且启用的 Trident MCP；探测缺失、失败或结果不明确。'))
            return
          }
        }
        resolve(registered)
      }
      onAbort = (): void => {
        signalTree(child, 'SIGKILL')
        finish(true)
      }
      timer = setTimeout(() => {
        signalTree(child, 'SIGKILL')
        if (lead) { finish(false); return }
        emitLog(
          externalId,
          'warn',
          'Trident MCP 注册探测结果不确定（30 秒超时），为避免无保护运行，已按已注册处理。',
        )
        finish(true)
      }, opts.mcpProbeTimeoutMs ?? MCP_PROBE_TIMEOUT_MS)
      timer.unref?.()
      child.once('error', (error) => {
        if (settled) return
        if (signal?.aborted) finish(true)
        else {
          if (lead) { finish(false); return }
          emitLog(
            externalId,
            'warn',
            `Trident MCP 注册探测结果不确定（${error.message}），为避免无保护运行，已按已注册处理。`,
          )
          finish(true)
        }
      })
      child.once('close', (code, exitSignal) => {
        void whenGroupGone(child).then((gone) => {
          if (gone) liveChildren.delete(child)
        })
        if (settled) return
        if (lead) { finish(code === 0 && exitSignal === null); return }
        if (code === 1) finish(false)
        else if (code === 0 || signal?.aborted) finish(true)
        else {
          emitLog(
            externalId,
            'warn',
            `Trident MCP 注册探测结果不确定（退出码 ${code ?? '无'}，信号 ${exitSignal ?? '无'}），为避免无保护运行，已按已注册处理。`,
          )
          finish(true)
        }
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  /** Probes the exact turn runtime; uncertainty refuses the restricted turn before model execution. */
  const hasWindowsRegistration = (cwd: string, runtime: { command: string; env: NodeJS.ProcessEnv }, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        child = spawn(runtime.command, [...descriptor.args, 'mcp', 'list', '--json'], {
          cwd, env: runtime.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        })
      } catch {
        reject(new TridentError('not_supported', '无法核对 Windows MCP 注册；已拒绝启动受限会话。'))
        return
      }
      trackChild(child)
      let output = ''
      let diagnostic = ''
      let overflow = false
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const fail = (): void => { reject(new TridentError('not_supported', 'Windows MCP 注册结果不明确；已拒绝启动受限会话。')) }
      const done = (code: number | null, interrupted = false): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (signal.aborted) { resolve(false); return }
        if (interrupted) { fail(); return }
        try {
          const config: unknown = JSON.parse(output)
          if (!overflow && code === 0 && Array.isArray(config) && config.every((entry) => isRecord(entry)
            && typeof entry.name === 'string' && typeof entry.enabled === 'boolean')) {
            resolve(config.some((entry) => isRecord(entry) && entry.name === 'windows'))
            return
          }
        } catch { /* A successful exit with malformed output is not proof of absence. */ }
        fail()
      }
      const append = (chunk: Buffer, stderr: boolean): void => {
        if (output.length + diagnostic.length + chunk.length > 64 * 1024) { overflow = true; return }
        if (stderr) diagnostic += chunk.toString('utf8')
        else output += chunk.toString('utf8')
      }
      const abort = (): void => { signalTree(child, 'SIGKILL'); done(null, true) }
      child.stdout?.on('data', (chunk: Buffer) => append(chunk, false))
      child.stderr?.on('data', (chunk: Buffer) => append(chunk, true))
      child.once('error', () => done(null))
      child.once('close', (code, exitSignal) => {
        void whenGroupGone(child).then((gone) => { if (gone) liveChildren.delete(child) })
        done(code, exitSignal !== null)
      })
      timer = setTimeout(abort, opts.mcpProbeTimeoutMs ?? MCP_PROBE_TIMEOUT_MS)
      timer.unref?.()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  /** The single admission gate every worker entry point shares. */
  const assertAccepting = (what: string): void => {
    if (disposed) {
      throw new TridentError('cancelled', `Trident is shutting down; ${what} is not accepted.`)
    }
  }

  return {
    id: descriptor.id,
    descriptor,
    advertisedModels: () => catalog().models,
    advertisedEfforts: () => catalog().efforts,
    async start(_signal) {
      assertAccepting('starting the Codex adapter')
      started = true
    },
    async stop() {
      started = false
      disposed = true
      for (const state of sessions.values()) state.preparing?.abort()
      await Promise.allSettled([...inFlightProbes])
      inFlightProbes.clear()
      // Each turn is a live `codex exec` writing to the working tree. Returning
      // before they are gone orphans them, and their late `turn.end` would be
      // written to an already-closed database.
      const running = [...liveChildren.entries()]
      for (const [child] of running) interrupt(child)
      const survivors: number[] = []
      await Promise.all(
        running.map(async ([child, closed]) => {
          // Wait for the process GROUP, not just this pid: a tool subprocess the
          // model started outlives `codex exec` itself.
          const outcome = await awaitGroupExit(child)
          if (outcome === 'survived') {
            survivors.push(child.pid ?? -1)
            return
          }
          // The group is gone; now let stdio finish draining so the last events
          // are emitted before the caller closes anything downstream.
          await closed
          liveChildren.delete(child)
        }),
      )
      if (survivors.length > 0) {
        opts.logger.error('Codex process groups survived SIGKILL', { pids: survivors })
        // Keep them tracked, and FAIL: reporting a clean stop while a process is
        // still editing the working tree is the worst possible outcome.
        throw new TridentError(
          'adapter_failed',
          `Codex process group(s) survived SIGKILL: ${survivors.join(', ')}`,
        )
      }
    },
    health(signal) {
      // A probe is a real `--version` child. After shutdown it would escape the
      // drain entirely, so refuse rather than spawn one nobody is waiting for.
      assertAccepting('a health probe')
      const probe = probeAgent(descriptor, signal)
      inFlightProbes.add(probe)
      void probe.catch(() => undefined).finally(() => inFlightProbes.delete(probe))
      return probe
    },
    async createSession(createOpts, signal) {
      if (signal?.aborted) {
        throw new TridentError('cancelled', 'Creating a Codex session was cancelled')
      }
      assertAccepting('a new session')
      assertSessionScope(createOpts)
      if (!started) started = true
      const externalId = `codex_${randomBytes(6).toString('hex')}`
      const model = createOpts.model ?? descriptor.defaultModel ?? null
      const currentCatalog = catalog()
      const effort = createOpts.effort && supportsEffort(currentCatalog.efforts, model, createOpts.effort)
        ? createOpts.effort
        : null
      sessions.set(externalId, {
        cwd: createOpts.cwd,
        model,
        effort,
        threadId: null,
        access: createOpts.access ?? 'workspace-write',
        hubTools: createOpts.hubTools ?? true,
        leadTaskId: createOpts.leadTaskId ?? null,
        preparing: null,
        child: null,
      })
      return {
        externalId,
        models: currentCatalog.models,
        model,
        efforts: currentCatalog.efforts,
        effort,
      }
    },
    async resumeSession(externalId, cwd, resume) {
      assertAccepting('resuming a session')
      assertSessionScope(resume ?? {})
      if (!started) started = true
      sessions.set(externalId, {
        cwd,
        model: descriptor.defaultModel ?? null,
        effort: resume?.effort ?? null,
        threadId: codexResumeThreadId(resume),
        access: resume?.access ?? 'workspace-write',
        hubTools: resume?.hubTools ?? true,
        leadTaskId: resume?.leadTaskId ?? null,
        preparing: null,
        child: null,
      })
    },
    async prompt(externalId, content, signal) {
      assertAccepting('a new Codex turn')
      if (!started) started = true
      const state = sessionState(externalId)
      if (
        state.preparing !== null
        || (
          state.child
          && state.child.exitCode === null
          && state.child.signalCode === null
        )
      ) {
        throw new TridentError('session_busy', `Codex session is busy: ${externalId}`)
      }
      const preparing = new AbortController()
      state.preparing = preparing
      const onAbort = (): void => preparing.abort()
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) preparing.abort()

      const text = content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n\n')
      let tridentRegistered: boolean | undefined
      let windowsRegistered: boolean | undefined
      let lead: { command: string; env: NodeJS.ProcessEnv } | undefined
      let runtime = { command: descriptor.command, env: { ...agentEnvironment(descriptor), ...(opts.codexHome && { CODEX_HOME: opts.codexHome }) } }
      try {
        if (state.threadId && !threadTotals.has(state.threadId)) {
          try {
            const totals = await loadRolloutTotals(codexHome, state.threadId, preparing.signal)
            if (!preparing.signal.aborted) threadTotals.set(state.threadId, totals)
          } catch (error) {
            opts.logger.warn('无法恢复 Codex 线程累计用量，本轮将按完整累计值计费', {
              threadId: state.threadId,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (state.leadTaskId) {
          const env = agentEnvironment(descriptor)
          if (opts.codexHome) env.CODEX_HOME = opts.codexHome
          lead = { command: leadCommand(descriptor.command, env), env }
          runtime = lead
        }
        tridentRegistered = lead
          ? await hasTridentRegistration(externalId, state.cwd, preparing.signal, lead)
          : state.hubTools === false
          ? await hasTridentRegistration(externalId, state.cwd, preparing.signal, undefined, runtime)
          : undefined
        if (state.access === 'read-only' || state.hubTools === false || state.leadTaskId) {
          windowsRegistered = await hasWindowsRegistration(state.cwd, runtime, preparing.signal)
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
        if (state.preparing === preparing) state.preparing = null
      }
      if (preparing.signal.aborted || sessions.get(externalId) !== state) {
        return { stopReason: 'cancelled' }
      }
      const args = codexExecArgs({
        threadId: state.threadId,
        cwd: state.cwd,
        model: state.model,
        effort: state.effort,
        text,
        access: state.access,
        hubTools: state.hubTools,
        leadTaskId: state.leadTaskId,
        tridentRegistered,
        windowsRegistered,
      })

      assertAccepting('a new Codex turn')
      let child: ChildProcess
      try {
        child = spawn(runtime.command, [...descriptor.args, ...args], {
          env: runtime.env,
          // Resume cannot be told where to run, so give the process itself the
          // session's directory; a new thread gets it through -C as well. The
          // sandbox depends on this too: a resumed turn's writable root is
          // whatever directory its process starts in.
          cwd: state.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          // `codex exec` runs the shell commands the model asks for. Its own
          // group makes those grandchildren reachable at shutdown.
          detached: true,
        })
      } catch (error) {
        emitError(
          externalId,
          `Codex 启动失败：${error instanceof Error ? error.message : String(error)}`,
        )
        return { stopReason: 'error' }
      }
      state.child = child
      trackChild(child)

      const promptId = `prm_${randomBytes(6).toString('hex')}`
      let sawTurnCompleted = false
      let emittedError = false
      let errorEmission = Promise.resolve()
      let quotaSnapshot: Promise<CodexRateLimits | null> | null = null
      // `error`, never `refusal`. Every path that sets a non-success reason here
      // is a failure — the process could not start, crashed, rejected its
      // arguments, or reported the turn failed. Labelling those refusals hid all
      // of them from everything downstream that asks "did this turn fail?",
      // which keys off `error`: broadcast and relay results, promptAndWait's
      // error field, and the error bar in the transcript.
      let stopReason: 'end_turn' | 'error' | null = null

      const stdout = createInterface({ input: child.stdout! })
      const stderr = createInterface({ input: child.stderr! })

      const parseLine = (line: string): void => {
        let parsed: unknown
        try {
          parsed = JSON.parse(line) as unknown
        } catch {
          emitLog(externalId, 'debug', line)
          return
        }

        if (!isRecord(parsed)) {
          emitLog(externalId, 'debug', line)
          return
        }
        const nested = isRecord(parsed.msg) ? parsed.msg : null
        const type = typeof parsed.type === 'string'
          ? parsed.type
          : typeof nested?.type === 'string'
            ? nested.type
            : null
        const payload: unknown = parsed.msg ?? parsed
        const body = isRecord(payload) ? payload : null

        if (type === 'thread.started') {
          const threadId = textValue(body?.thread_id)
          if (!threadId) {
            emitLog(externalId, 'debug', line)
            return
          }
          state.threadId = threadId
          emitLog(externalId, 'info', `Codex thread started: ${threadId}`)
          emitter.emit({
            externalId,
            event: { kind: 'session.updated', patch: { resumeId: threadId } },
          })
          return
        }

        if (type === 'turn.started') {
          emitter.emit({
            externalId,
            event: { kind: 'turn.start', promptId },
          })
          return
        }

        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
          const item = isRecord(body?.item) ? body.item : null
          const itemType = textValue(item?.type)
          if (item && itemType === 'reasoning' && type !== 'item.completed') {
            emitter.emit({
              externalId,
              event: {
                kind: 'message.delta',
                role: 'thought',
                text: textValue(item.text) ?? textValue(item.summary) ?? '',
              },
            })
            return
          }
          if (item && itemType === 'agent_message' && type === 'item.completed') {
            emitter.emit({
              externalId,
              event: {
                kind: 'message',
                role: 'assistant',
                content: [{ type: 'text', text: textValue(item.text) ?? '' }],
              },
            })
            return
          }
          if (item && itemType && TOOL_ITEM_TYPES.has(itemType)) {
            const toolCallId = textValue(item.id)
            if (!toolCallId) {
              emitLog(externalId, 'debug', line)
              return
            }
            const title = textValue(item.command) ?? itemType
            if (type === 'item.started') {
              emitter.emit({
                externalId,
                event: {
                  kind: 'tool.call',
                  toolCallId,
                  title,
                  toolKind: itemType,
                  status: 'in_progress',
                },
              })
            } else {
              emitter.emit({
                externalId,
                event: {
                  kind: 'tool.update',
                  toolCallId,
                  title,
                  status: type === 'item.completed' ? 'completed' : 'in_progress',
                },
              })
            }
            return
          }
        }

        if (type === 'turn.completed') {
          const usage = isRecord(body?.usage) ? body.usage : null
          const inputTokens = typeof usage?.input_tokens === 'number' ? usage.input_tokens : 0
          const outputTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : 0
          const totals: CodexTotals = {
            used: inputTokens + outputTokens,
            ...(tokenNumber(usage?.cached_input_tokens) ? { cached: usage.cached_input_tokens } : {}),
          }
          const previous = state.threadId ? threadTotals.get(state.threadId) : undefined
          const reset = !previous || totals.used < previous.used
            || (totals.cached !== undefined && previous.cached !== undefined && totals.cached < previous.cached)
          const used = Math.max(0, totals.used - (reset ? 0 : previous.used))
          const cached = totals.cached === undefined ? undefined
            : Math.max(0, totals.cached - (reset ? 0 : previous.cached ?? 0))
          if (state.threadId) threadTotals.set(state.threadId, totals)
          sawTurnCompleted = true
          stopReason = 'end_turn'
          emitter.emit({
            externalId,
            event: { kind: 'usage', used, max: null, ...(cached === undefined ? {} : { cached }) },
          })
          emitter.emit({
            externalId,
            event: { kind: 'turn.end', promptId, stopReason: 'end_turn' },
          })
          return
        }

        if (type === 'turn.failed' || type === 'error') {
          const message = errorMessage(payload)
          emittedError = true
          stopReason = 'error'
          if (/hit your usage limit/i.test(message) && state.threadId && quotaSnapshot === null) {
            quotaSnapshot = readCodexRateLimits({ codexHome, threadId: state.threadId, signal })
          }
          errorEmission = errorEmission.then(async () => {
            const snapshot = /hit your usage limit/i.test(message) ? await quotaSnapshot : null
            const exhausted = snapshot?.windows.filter((window) => window.usedPercent >= 100)
              .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0]
            const quota: Extract<TridentEvent, { kind: 'error' }>['quota'] = /hit your usage limit/i.test(message)
              ? { resetsAt: exhausted?.resetsAt ?? null, window: exhausted?.window ?? null, source: 'rollout' } : undefined
            emitter.emit({ externalId, event: { kind: 'error', message, code: 'adapter_failed', ...(quota ? { quota } : {}) } })
          })
          return
        }

        emitLog(externalId, 'debug', line)
      }

      stdout.on('line', parseLine)
      stderr.on('line', (line) => emitLog(externalId, 'warn', line))

      return new Promise<{ stopReason: string }>((resolve) => {
        let settled = false
        const finish = (reason: 'end_turn' | 'error' | 'cancelled'): void => {
          if (settled) return
          settled = true
          resolve({ stopReason: reason })
        }
        const onAbort = (): void => {
          interrupt(child)
          signal?.removeEventListener('abort', onAbort)
          finish('cancelled')
        }

        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) onAbort()
        child.once('error', (error) => {
          if (!emittedError && !cancelledChildren.has(child)) {
            emittedError = true
            emitError(externalId, `Codex process failed: ${error.message}`)
          }
        })
        child.once('close', async (code, exitSignal) => {
          await errorEmission
          stdout.close()
          stderr.close()
          signal?.removeEventListener('abort', onAbort)
          // `close` on the direct child does NOT mean its group is finished:
          // `codex exec` can leave background commands running. Stop tracking
          // only once the group is actually gone — without signalling it, since
          // this is the normal completion path.
          void whenGroupGone(child).then((gone) => {
            if (gone) liveChildren.delete(child)
          })
          if (state.child === child) state.child = null

          if (cancelledChildren.has(child)) {
            finish('cancelled')
            return
          }
          if (code !== 0 && !sawTurnCompleted) {
            if (!emittedError) {
              emitError(
                externalId,
                `Codex 进程在这一轮完成前退出了（退出码 ${code ?? '无'}，信号 ${exitSignal ?? '无'}）`,
              )
            }
            finish('error')
            return
          }
          finish(stopReason ?? (sawTurnCompleted ? 'end_turn' : 'error'))
        })
      })
    },
    cancel(externalId) {
      cancelSession(externalId)
      return Promise.resolve()
    },
    async closeSession(externalId) {
      cancelSession(externalId)
      sessions.delete(externalId)
    },
    async setModel(externalId, model) {
      assertAccepting('a model change')
      const state = sessionState(externalId)
      state.model = model
      if (state.effort && !supportsEffort(catalog().efforts, model, state.effort)) {
        state.effort = null
      }
    },
    async setEffort(externalId, effort) {
      assertAccepting('an effort change')
      const state = sessionState(externalId)
      if (!supportsEffort(catalog().efforts, state.model, effort)) {
        throw new TridentError('bad_request', `Codex 不支持思考强度「${effort}」。`)
      }
      state.effort = effort
    },
    on: emitter.on,
  }
}
