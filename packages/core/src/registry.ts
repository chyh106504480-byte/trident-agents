import { basename } from 'node:path'
import {
  TridentError,
  newPromptId,
  newSessionId,
} from '@trident/protocol'
import type {
  AdapterEvent,
  AgentDescriptor,
  AgentHealth,
  AgentId,
  ContentBlock,
  CreateSessionOptions,
  EffortOption,
  ModelOption,
  SearchHit,
  SessionRecord,
  StoredEvent,
  TridentEvent,
  UsageReport,
} from '@trident/protocol'
import { assertSessionScope } from './adapter.js'
import type { AgentAdapter } from './adapter.js'
import { assertGeminiSessionOptions, createAcpAdapter } from './acp-adapter.js'
import { defaultDescriptors, explainAuthFailure, isAuthFailure } from './agents.js'
import { createAntigravityAdapter } from './antigravity-adapter.js'
import { createCodexAdapter } from './codex-adapter.js'
import { verifyDshSandbox } from './dsh-sandbox.js'
import { createMockAdapter } from './mock-adapter.js'
import { assertSafeWorkingDirectory } from './workspace-guard.js'
import type { EventBus } from './event-bus.js'
import type { Logger } from './logger.js'
import type { SessionStore } from './session-store.js'

/** Dependencies and agent configuration used to create a Hub. */
export type HubOptions = {
  repoRoot: string
  store: SessionStore
  bus: EventBus
  logger: Logger
  descriptors?: AgentDescriptor[]
  permissionPolicy?: 'ask' | 'allow' | 'deny'
  /** Background health refresh interval. Defaults to five minutes; 0 disables it. */
  healthRefreshMs?: number
  /** Idle time before a running turn gets a stall notice. Defaults to two minutes; 0 disables it. */
  stallWarnMs?: number
  /**
   * Trident's own state directories. No session may work in one: an agent that
   * edits without asking could otherwise rewrite transcripts and the access
   * token. See `assertSafeWorkingDirectory`.
   */
  protectedPaths?: string[]
  /** Uses the same isolated Codex state as the supervisor recovery reader. */
  codexHome?: string
}

/** Unified control surface for Trident's configured agent runtimes. */
export interface Hub {
  /** The hub chart is rooted here, independently of task projects. */
  readonly repoRoot: string
  readonly descriptors: AgentDescriptor[]
  adapter(agentId: AgentId): AgentAdapter
  /** Models the adapter can advertise without opening a new session. */
  models(agentId: AgentId): ModelOption[] | null
  /** Thinking efforts the adapter can advertise without opening a new session. */
  efforts(agentId: AgentId): EffortOption[] | null
  health(agentId?: AgentId, signal?: AbortSignal): Promise<AgentHealth[]>
  createSession(
    agentId: AgentId,
    opts: CreateSessionOptions,
    signal?: AbortSignal,
  ): Promise<SessionRecord>
  /** Fire-and-forget: returns as soon as the turn is accepted. */
  prompt(sessionId: string, text: string): Promise<{ promptId: string }>
  /** Waits for `turn.end`, returns the assistant reply. */
  promptAndWait(
    sessionId: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ promptId: string; reply: string; stopReason: string; error?: string }>
  cancel(sessionId: string): Promise<void>
  closeSession(sessionId: string): Promise<void>
  /**
   * Close the session AND forget it. `closeSession` only stops the work — the
   * record stays so the transcript survives. Deleting is what the UI's × means.
   */
  deleteSession(sessionId: string): Promise<void>
  setModel(sessionId: string, model: string): Promise<void>
  setEffort(sessionId: string, effort: string): Promise<void>
  /**
   * Rename a session. The chosen title survives the first-prompt auto-title,
   * even when it happens to equal the generated default.
   */
  renameSession(sessionId: string, title: string): Promise<void>
  /** Replace the session tags after normalising them for display and storage. */
  setSessionTags(sessionId: string, tags: string[]): Promise<void>
  answerPermission(sessionId: string, requestId: string, optionId: string | null): void
  /**
   * Synchronously stop accepting work. Shutdown calls this on every subsystem
   * before it awaits any of them, so there is no window in which one is still
   * taking new jobs while another is already draining.
   */
  beginDispose(): void
  events(sessionId: string, since?: number): StoredEvent[]
  sessions(filter?: { agentId?: AgentId; status?: SessionRecord['status'] }): SessionRecord[]
  session(id: string): SessionRecord
  search(opts: { query: string; agentId?: AgentId; limit: number; offset?: number }): SearchHit[]
  usage(opts: { agentId?: AgentId; since: number }): UsageReport
  exportSession(sessionId: string): { record: SessionRecord; events: StoredEvent[] }
  dispose(): Promise<void>
}

type PermissionAnswer = {
  title: string
  resolve: (optionId: string | null) => void
  /** Which session asked, so a turn that ends can clear its own prompts. */
  sessionId: string | null
}

/**
 * How long an unanswered permission request may block an agent's turn.
 *
 * The default policy is `ask`, and the hub is frequently driven headlessly over
 * MCP with nobody watching the UI. Without a deadline the ACP `requestPermission`
 * call never returns, so the turn — and the session — hangs for good. Ten minutes
 * is long enough for a person who stepped away and short enough that an
 * unattended run fails loudly instead of silently wedging.
 */
const PERMISSION_TIMEOUT_MS = 600_000

/** Longest accepted manual session title, counted in code points. */
const MAX_SESSION_TITLE_CHARS = 200
const MAX_SESSION_TAGS = 20
const MAX_SESSION_TAG_CHARS = 40

/** Trim and validate a manual session title before it is persisted. */
export const normalizeSessionTitle = (title: string): string => {
  const trimmedTitle = title.trim()
  if (trimmedTitle.length === 0) {
    throw new TridentError('bad_request', '会话标题不能为空。')
  }
  // Count code points rather than UTF-16 units: the limit is about how long
  // the title reads, and a CJK character should cost the same as a Latin one.
  if ([...trimmedTitle].length > MAX_SESSION_TITLE_CHARS) {
    throw new TridentError(
      'bad_request',
      `会话标题不能超过 ${MAX_SESSION_TITLE_CHARS} 个字符。`,
    )
  }
  return trimmedTitle
}

/** Trim, de-duplicate, and validate session tags before they are persisted. */
export const normalizeSessionTags = (tags: string[]): string[] => {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const tag of tags) {
    const trimmedTag = tag.trim()
    if (trimmedTag.length === 0) continue
    if ([...trimmedTag].length > MAX_SESSION_TAG_CHARS) {
      throw new TridentError(
        'bad_request',
        `会话标签不能超过 ${MAX_SESSION_TAG_CHARS} 个字符。`,
      )
    }
    if (seen.has(trimmedTag)) continue
    seen.add(trimmedTag)
    normalized.push(trimmedTag)
  }
  if (normalized.length > MAX_SESSION_TAGS) {
    throw new TridentError('bad_request', `会话最多只能有 ${MAX_SESSION_TAGS} 个标签。`)
  }
  return normalized
}

const sameStrings = (left: string[], right: string[]): boolean => (
  left.length === right.length && left.every((value, index) => value === right[index])
)

const errorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : String(error)
)

const sessionCreateCancelled = (): TridentError =>
  new TridentError('cancelled', 'Session creation was cancelled')

const throwIfSessionCreateCancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw sessionCreateCancelled()
}

const waitForSessionCreateStep = <T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(sessionCreateCancelled())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(sessionCreateCancelled())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Lets a failed real call override a health probe that only found credentials. */
export function mergeObservedFailure(
  health: AgentHealth,
  observed: { detail: string; at: number } | undefined,
): AgentHealth {
  if (!observed) return health
  return {
    ...health,
    authenticated: false,
    detail: `上次实际调用失败：${observed.detail}\n${health.detail}`,
    remedy: explainAuthFailure(health.id, observed.detail),
  }
}

/** What usually causes a silent turn on this agent, given the last event the session produced. */
export function stallHint(descriptor: AgentDescriptor, last: TridentEvent | null): string | null {
  if (last?.kind === 'permission.request') {
    return `这一轮在等你批准「${last.title}」。在界面上点允许或拒绝，它才会继续。`
  }
  if (
    (last?.kind === 'tool.call' || last?.kind === 'tool.update')
    && (last.status === 'pending' || last.status === 'in_progress')
  ) {
    const title = last.kind === 'tool.update' ? last.title ?? '一个工具' : last.title
    return `正在执行「${title}」，可能只是这个命令本身耗时长。`
  }
  if (descriptor.id === 'mock') return null
  if (descriptor.envFromFile && descriptor.kind === 'claude') {
    return 'GLM 长时间没有动静，可能是 key 失效、套餐额度（每 5 小时/每周）用完或网络问题。'
  }

  switch (descriptor.kind) {
    case 'claude':
      return 'Claude Code 长时间没有动静，最常见的原因是本机 claude 命令行登录的账号不可用（被登出或被停用）。在终端跑 `claude -p hi`，看它报什么。'
    case 'codex':
      return 'Codex 长时间没有动静，可能是用量额度到了上限，或者网络有问题。可以取消这一轮，稍后再试。'
    case 'dsh':
      return 'DeepSeek 长时间没有动静，可能是 API key 失效或余额不足。到 dsh 的 Settings → Models 里检查。'
    case 'antigravity':
      return 'Antigravity 长时间没有动静，可能是 Google AI Pro 登录失效、订阅额度用完或网络问题。可以取消后在终端检查 agy 登录状态。'
    case 'gemini':
      return 'Gemini 长时间没有动静，可能是 API key 失效、额度用完或网络问题。检查 ~/.trident/gemini.key 和 Google AI Studio 的用量。'
  }
}

/** Creates the registry that maps agent-native sessions onto Trident sessions. */
export function createHub(opts: HubOptions): Hub {
  const descriptors = opts.descriptors ?? defaultDescriptors(opts.repoRoot)
  const adapters = new Map<AgentId, AgentAdapter>()
  const supportsGeminiSandbox = (descriptor: AgentDescriptor): boolean =>
    descriptor.kind === 'gemini' && descriptor.args.length === 1 && descriptor.args[0] === '--acp'
  const isolatedAdapters = new Map<string, AgentAdapter>()
  const isolatedSubscriptions = new Map<AgentAdapter, () => void>()
  const isolatedFactories = new Map<AgentId, (record: Pick<SessionRecord, 'id' | 'cwd' | 'access' | 'hubTools' | 'tags'>) => AgentAdapter>()
  const readOnlyAdapters = new Map<AgentId, AgentAdapter>()
  const readOnlyFactories = new Map<AgentId, () => AgentAdapter>()
  const unsubscribers: (() => void)[] = []
  const pendingPermissions = new Map<string, PermissionAnswer>()
  const hubSettledPermissions = new Set<string>()
  const pendingDefaultTitles = new Map<string, string>()
  // There is intentionally no TTL: forgetting on a timer would make health
  // flicker between states nobody observed. Cleared only by a probe that says
  // the agent is authenticated — see the note where that happens.
  const observedAuthFailures = new Map<AgentId, { detail: string; at: number }>()
  /** Set by `dispose()`; the hub stops accepting work before it tears anything down. */
  let disposing = false
  let healthRefreshTimer: ReturnType<typeof setInterval> | undefined
  let healthRefreshInProgress = false
  let stallWarnTimer: ReturnType<typeof setInterval> | undefined
  const stalledTurns = new Map<string, {
    promptId: string
    lastProgressAt: number
    lastEvent: TridentEvent | null
    notices: number
  }>()
  const currentPromptIds = new Map<string, string>()

  const publishTransient = (event: TridentEvent): void => {
    opts.bus.publish({ ...event, seq: 0, ts: Date.now() })
  }

  const appendAndPublish = (sessionId: string, event: TridentEvent): StoredEvent => {
    const stored = opts.store.appendEvent(sessionId, event)
    opts.bus.publish(stored)
    return stored
  }

  const updateStallTracking = (sessionId: string, event: TridentEvent): void => {
    if (event.kind === 'turn.start') {
      stalledTurns.set(sessionId, {
        promptId: event.promptId,
        lastProgressAt: Date.now(),
        lastEvent: event,
        notices: 0,
      })
      return
    }
    if (event.kind === 'turn.end') {
      if (stalledTurns.get(sessionId)?.promptId === event.promptId) {
        stalledTurns.delete(sessionId)
      }
      return
    }
    // `usage` follows a pending permission request within the same tick; counting it
    // as progress replaced the permission hint with a misleading generic one.
    if (event.kind === 'turn.stall' || event.kind === 'session.updated' || event.kind === 'usage') return

    const tracked = stalledTurns.get(sessionId)
    if (!tracked) return
    tracked.lastProgressAt = Date.now()
    tracked.lastEvent = event
    tracked.notices = 0
  }

  const publishSessionUpdate = (
    sessionId: string,
    patch: Partial<SessionRecord>,
  ): void => {
    opts.store.updateSession(sessionId, patch)
    appendAndPublish(sessionId, {
      kind: 'session.updated',
      sessionId,
      patch,
    })
  }

  const applyEventState = (
    sessionId: string,
    event: TridentEvent,
    sourcePromptId?: string,
  ): void => {
    const current = opts.store.getSession(sessionId)
    if (!current || current.status === 'closed') return

    if (event.kind === 'turn.start') {
      currentPromptIds.set(sessionId, event.promptId)
      publishSessionUpdate(sessionId, { status: 'running' })
    } else if (event.kind === 'turn.end') {
      const currentPromptId = currentPromptIds.get(sessionId)
      // cancel deliberately releases the session before the old process has
      // necessarily stopped; its late end must not close the replacement turn.
      if (currentPromptId !== undefined && currentPromptId !== event.promptId) return
      // A prompt outlives the turn that raised it only in appearance: once the
      // turn is over — cancelled, failed, or finished — nothing is waiting for
      // the answer any more. Leaving the buttons up gives the user a decision
      // that silently does nothing, which is how cancelling a turn parked on a
      // permission request used to leave the prompt on screen for good.
      for (const [requestId, pending] of [...pendingPermissions]) {
        if (pending.sessionId !== sessionId) continue
        pendingPermissions.delete(requestId)
        pending.resolve(null)
        appendAndPublish(sessionId, {
          kind: 'permission.resolved',
          sessionId,
          requestId,
          optionId: null,
          outcome: 'cancelled',
          decidedBy: 'policy',
        })
        hubSettledPermissions.add(requestId)
      }
      // A successful turn deliberately does NOT clear the flag. The map is keyed
      // by agent, and turns overlap: a long turn that started before the failure
      // and happens to finish after it would clear a failure it says nothing
      // about, putting the dot back to green while every new call still fails.
      // Only the probe — which now asks the CLI rather than guessing from files
      // — is allowed to declare the agent healthy again.
      publishSessionUpdate(sessionId, {
        status: 'idle',
        lastStopReason: event.stopReason,
      })
      if (currentPromptId === event.promptId) currentPromptIds.delete(sessionId)
    } else if (event.kind === 'error') {
      // A cancelled turn can report its failure after a replacement turn has
      // already started. Keep the evidence, but do not let the obsolete turn
      // overwrite the replacement turn's running state.
      if (
        sourcePromptId !== undefined
        && currentPromptIds.get(sessionId) !== sourcePromptId
      ) return
      if (isAuthFailure(event.message)) {
        observedAuthFailures.set(current.agentId, { detail: event.message, at: Date.now() })
      }
      publishSessionUpdate(sessionId, {
        status: 'error',
        error: event.message,
      })
    }
  }

  const emitSessionEvent = (
    sessionId: string,
    event: TridentEvent,
    sourcePromptId?: string,
  ): StoredEvent => {
    const stored = appendAndPublish(sessionId, event)
    updateStallTracking(sessionId, event)
    applyEventState(sessionId, event, sourcePromptId)
    return stored
  }

  const onAdapterEvent = (agentId: AgentId, adapterEvent: AdapterEvent): void => {
    if (adapterEvent.event.kind === 'turn.start' || adapterEvent.event.kind === 'turn.end') {
      return
    }
    if (
      adapterEvent.event.kind === 'permission.resolved'
      && hubSettledPermissions.delete(adapterEvent.event.requestId)
    ) return

    if (adapterEvent.externalId === null) {
      publishTransient({
        ...adapterEvent.event,
        sessionId: null,
      } as TridentEvent)
      return
    }

    const session = opts.store.findByExternalId(agentId, adapterEvent.externalId)
    if (!session) {
      publishTransient({
        kind: 'log',
        sessionId: null,
        agentId,
        level: 'warn',
        text: `Ignored event for unknown external session: ${adapterEvent.externalId}`,
      })
      return
    }

    if (
      adapterEvent.event.kind === 'session.updated'
      && 'resumeId' in adapterEvent.event.patch
    ) {
      opts.store.updateSession(session.id, {
        resumeId: adapterEvent.event.patch.resumeId ?? null,
      })
    }

    // Identity belongs to the registry even in transcript patches consumed by the UI.
    const event = adapterEvent.event.kind === 'session.updated'
      ? { ...adapterEvent.event, patch: { ...adapterEvent.event.patch } }
      : adapterEvent.event
    if (event.kind === 'session.updated') {
      delete event.patch.leadTaskId
      delete event.patch.access
      delete event.patch.hubTools
      if (adapter(agentId).descriptor.transport === 'antigravity-exec' && 'model' in event.patch) {
        // agy resolves legacy ids and model-specific default efforts together.
        opts.store.updateSession(session.id, { model: event.patch.model ?? null, effort: event.patch.effort ?? null })
      }
    }
    // Antigravity also rejects its failed prompt. Completion owns that terminal
    // error because only the rejection distinguishes diagnostics from quota evidence.
    if (
      event.kind === 'error'
      && adapter(agentId).descriptor.transport === 'antigravity-exec'
      && currentPromptIds.has(session.id)
    ) return
    emitSessionEvent(session.id, {
      ...event,
      sessionId: session.id,
    } as TridentEvent)
  }

  const cacheAdvertisedCatalog = (agentAdapter: AgentAdapter): void => {
    const models = agentAdapter.advertisedModels?.()
    const efforts = agentAdapter.advertisedEfforts?.()
    if (models != null) opts.store.saveAgentModels(agentAdapter.id, models)
    if (efforts != null) opts.store.saveAgentEfforts(agentAdapter.id, efforts)
  }

  for (const descriptor of descriptors) {
    const logger = opts.logger.child(descriptor.id)
    /**
     * Parks a permission request until the UI answers it or it times out.
     *
     * Shared with the scripted agent so this path can be exercised without
     * credentials: it is the one failure mode that hard-blocks a session — an
     * unanswerable request leaves the turn hanging forever — and until the mock
     * could raise one, nothing in the gate ever rendered a permission prompt.
     */
    const askPermission = (
      { externalId, requestId, title }: { externalId: string; requestId: string; title: string },
    ): Promise<string | null> =>
      new Promise<string | null>((resolve) => {
            const timer = setTimeout(() => {
              const pending = pendingPermissions.get(requestId)
              if (!pendingPermissions.delete(requestId)) return
              const sessionId = pending?.sessionId
              if (sessionId && opts.store.getSession(sessionId)) {
                appendAndPublish(sessionId, {
                  kind: 'log',
                  sessionId,
                  agentId: descriptor.id,
                  level: 'warn',
                  text: `权限请求「${title}」在 ${PERMISSION_TIMEOUT_MS / 1000} 秒内无人回答，已自动拒绝。`,
                })
                appendAndPublish(sessionId, {
                  kind: 'permission.resolved',
                  sessionId,
                  requestId,
                  optionId: null,
                  outcome: 'cancelled',
                  decidedBy: 'policy',
                })
                hubSettledPermissions.add(requestId)
              } else {
                publishTransient({
                  kind: 'log',
                  sessionId: null,
                  agentId: descriptor.id,
                  level: 'warn',
                  text: `Permission request timed out after ${PERMISSION_TIMEOUT_MS / 1000}s and was rejected: ${title} (${externalId})`,
                })
              }
              resolve(null)
            }, PERMISSION_TIMEOUT_MS)
            timer.unref?.()
            pendingPermissions.set(requestId, {
              title,
              sessionId: opts.store.findByExternalId(descriptor.id, externalId)?.id ?? null,
              resolve: (optionId) => {
                clearTimeout(timer)
                resolve(optionId)
              },
            })
      })

    const agentAdapter = descriptor.id === 'mock'
      ? createMockAdapter({ descriptor, logger, askPermission })
      : descriptor.transport === 'acp'
      ? createAcpAdapter({
          descriptor,
          logger,
          permissionPolicy: opts.permissionPolicy,
          askPermission,
          // dsh's own profile can replace the sandbox Trident pins and
          // describes, so that is checked before each start of its process.
          ...(descriptor.kind === 'dsh'
            ? { verifyBeforeStart: (signal?: AbortSignal) => verifyDshSandbox(descriptor, signal) }
            : {}),
        })
      : descriptor.transport === 'codex-exec'
      ? createCodexAdapter({ descriptor, logger, codexHome: opts.codexHome })
      : descriptor.transport === 'antigravity-exec'
      ? createAntigravityAdapter({ descriptor, logger })
      : (() => { throw new TridentError('not_supported', `不支持的 transport：${descriptor.transport}`) })()
    if (descriptor.kind === 'dsh' && descriptor.id !== 'mock') {
      readOnlyFactories.set(descriptor.id, () => {
        const readOnlyDescriptor = {
          ...descriptor,
          env: { ...descriptor.env, DSH_PERMISSION_MODE: 'read-only' },
        }
        const sibling = createAcpAdapter({
          descriptor: readOnlyDescriptor,
          logger,
          permissionPolicy: opts.permissionPolicy,
          askPermission,
          verifyBeforeStart: (signal?: AbortSignal) => verifyDshSandbox(readOnlyDescriptor, signal),
        })
        unsubscribers.push(sibling.on((event) => onAdapterEvent(descriptor.id, event)))
        return sibling
      })
    }
    if (descriptor.kind === 'gemini') {
      isolatedFactories.set(descriptor.id, (record) => {
        const isolated = createAcpAdapter({
          descriptor, logger, permissionPolicy: opts.permissionPolicy, askPermission,
          geminiSession: { ...record, access: record.access ?? 'workspace-write', hubTools: record.hubTools ?? true },
        })
        isolatedSubscriptions.set(isolated, isolated.on((event) => onAdapterEvent(descriptor.id, event)))
        return isolated
      })
    }
    if (descriptor.transport === 'antigravity-exec') {
      isolatedFactories.set(descriptor.id, (record) => {
        const isolated = createAntigravityAdapter({ descriptor, logger, session: record })
        isolatedSubscriptions.set(isolated, isolated.on((event) => onAdapterEvent(descriptor.id, event)))
        return isolated
      })
    }
    adapters.set(descriptor.id, agentAdapter)
    unsubscribers.push(agentAdapter.on((event) => {
      // Catalog completion uses the existing log stream; start itself intentionally does not wait.
      if (!disposing && descriptor.transport === 'antigravity-exec' && event.externalId === null) {
        cacheAdvertisedCatalog(agentAdapter)
      }
      onAdapterEvent(descriptor.id, event)
    }))
    if (descriptor.enabled && descriptor.transport === 'antigravity-exec') {
      void agentAdapter.start().catch((error: unknown) => {
        logger.warn('Antigravity 后台启动失败', { error: errorMessage(error) })
      })
    }
  }

  // A permission request is answered by a promise living in the process that
  // raised it. When Trident restarts, that promise is gone but the request is
  // still the last word in the transcript, so the UI rebuilds the prompt from
  // history and shows buttons that can never resolve anything — the session
  // looks blocked on a decision nobody can make. Close them out at startup.
  for (const record of opts.store.listSessions()) {
    const unresolved = new Map<string, string>()
    const events = opts.store.listEvents(record.id)
    for (const event of events) {
      if (event.kind === 'permission.request') unresolved.set(event.requestId, event.title)
      else if (event.kind === 'permission.resolved') unresolved.delete(event.requestId)
    }
    for (const [requestId, title] of unresolved) {
      opts.logger.warn('上次退出时有权限请求没被回答，按取消处理', {
        sessionId: record.id,
        requestId,
        title,
      })
      appendAndPublish(record.id, {
        kind: 'permission.resolved',
        sessionId: record.id,
        requestId,
        optionId: null,
        outcome: 'cancelled',
        decidedBy: 'policy',
      })
    }
    if (record.status === 'running') {
      const ended = new Set(
        events.filter((event) => event.kind === 'turn.end').map((event) => event.promptId),
      )
      const unfinished = events.findLast((event) => (
        event.kind === 'turn.start' && !ended.has(event.promptId)
      ))
      if (unfinished?.kind === 'turn.start') {
        appendAndPublish(record.id, {
          kind: 'turn.end',
          sessionId: record.id,
          promptId: unfinished.promptId,
          stopReason: 'cancelled',
        })
        publishSessionUpdate(record.id, { status: 'idle', lastStopReason: 'cancelled' })
      } else {
        publishSessionUpdate(record.id, { status: 'idle' })
      }
      opts.logger.warn('上次退出时这个会话还在跑一轮，按取消处理', {
        sessionId: record.id,
        promptId: unfinished?.kind === 'turn.start' ? unfinished.promptId : null,
      })
    }
  }

  const adapter = (agentId: AgentId): AgentAdapter => {
    const selected = adapters.get(agentId)
    if (!selected) {
      throw new TridentError('agent_unavailable', `Agent unavailable: ${agentId}`)
    }
    return selected
  }

  // Persisted access is sufficient to recover the same process after a restart.
  const sessionAdapter = (record: Pick<SessionRecord, 'agentId' | 'access' | 'id' | 'cwd' | 'tags'> & { hubTools?: boolean; status?: SessionRecord['status'] }): AgentAdapter => {
    const primary = adapter(record.agentId)
    if (primary.descriptor.kind === 'gemini' || primary.descriptor.transport === 'antigravity-exec') {
      assertGeminiSessionOptions(primary.descriptor, record, supportsGeminiSandbox(primary.descriptor))
      let isolated = isolatedAdapters.get(record.id)
      if (!isolated) {
        if (record.status === 'closed') {
          throw new TridentError('session_not_found', `${primary.descriptor.label} 会话已关闭，转录仍然保留；要继续，请新建会话。`)
        }
        const factory = isolatedFactories.get(record.agentId)
        if (!factory) throw new TridentError('agent_unavailable', `${primary.descriptor.label} 沙箱不可用。`)
        isolated = factory(record)
        isolatedAdapters.set(record.id, isolated)
      }
      return isolated
    }
    assertGeminiSessionOptions(primary.descriptor, record)
    const factory = readOnlyFactories.get(record.agentId)
    if (record.access !== 'read-only' || !factory) return primary
    let sibling = readOnlyAdapters.get(record.agentId)
    if (!sibling) {
      sibling = factory()
      readOnlyAdapters.set(record.agentId, sibling)
    }
    return sibling
  }

  /** Releases a dedicated session adapter without deleting a replacement adapter. */
  const releaseIsolatedAdapter = async (sessionId: string): Promise<void> => {
    const isolated = isolatedAdapters.get(sessionId)
    if (!isolated) return
    try {
      await isolated.stop()
    } finally {
      if (isolatedAdapters.get(sessionId) === isolated) isolatedAdapters.delete(sessionId)
      isolatedSubscriptions.get(isolated)?.()
      isolatedSubscriptions.delete(isolated)
    }
  }

  const logWarn = (error: unknown): void => {
    opts.logger.warn('回收独立会话适配器失败', { error: errorMessage(error) })
  }

  const session = (id: string): SessionRecord => {
    const selected = opts.store.getSession(id)
    if (!selected) {
      throw new TridentError('session_not_found', `Session not found: ${id}`)
    }
    return selected
  }

  const externalIdFor = (record: SessionRecord): string => {
    if (record.externalId === null) {
      throw new TridentError('adapter_failed', `Session has no external id: ${record.id}`)
    }
    return record.externalId
  }

  /**
   * External ids this process created or resumed.
   *
   * Every adapter keeps its live sessions in memory, so after a restart the
   * store still lists every conversation while no adapter knows any of them.
   * Nothing used to bridge that gap — `resumeSession` was never called — so the
   * moment Trident was reopened, every earlier session failed with "Unknown
   * session" on its next message or model change. In practice that is most of
   * them: the app restarts whenever it is quit, updated or rebuilt.
   */
  const liveExternalIds = new Set<string>()
  const resuming = new Map<string, Promise<void>>()

  /** Whether the adapter can act on this session without resuming it first. */
  const isLive = (record: SessionRecord): boolean =>
    record.externalId !== null && liveExternalIds.has(record.externalId)

  /**
   * Refuses a working directory no agent should be pointed at — see
   * `assertSafeWorkingDirectory` — and returns its canonical form.
   */
  const checkWorkingDirectory = (cwd: string): Promise<string> =>
    assertSafeWorkingDirectory(cwd, { dataDirs: opts.protectedPaths })

  /**
   * Re-checks a stored session's directory. A session records the canonical
   * path it was opened on, so a directory that now resolves anywhere else was
   * swapped for a link afterwards — possibly by another session's agent, which
   * can do that wherever it may write the directory's parent (the system temp
   * directory, for one). Run before every turn and before resuming, not only at
   * creation, because the swap can happen at any time.
   */
  const checkSessionDirectory = async (record: SessionRecord): Promise<void> => {
    const kept = '这条会话的转录仍然保留；要继续，请在合适的目录新建会话。'
    let resolved: string
    try {
      resolved = await checkWorkingDirectory(record.cwd)
    } catch (error) {
      if (error instanceof TridentError && error.code === 'bad_request') {
        throw new TridentError('bad_request', `${error.message}${kept}`)
      }
      throw error
    }
    if (resolved !== record.cwd) {
      throw new TridentError(
        'bad_request',
        `工作目录「${record.cwd}」现在实际指向「${resolved}」，不是打开会话时的那个位置；出于安全考虑，不再在这里运行 agent。${kept}`,
      )
    }
  }

  /** Brings a session from before the last restart back into its adapter. */
  const ensureLive = (record: SessionRecord): Promise<void> => {
    const externalId = externalIdFor(record)
    if (liveExternalIds.has(externalId)) return Promise.resolve()
    // A double-click on 发送 must not resume the same session twice.
    const inFlight = resuming.get(externalId)
    if (inFlight) return inFlight

    const task = (async () => {
      assertSessionScope(record)
      const agentAdapter = sessionAdapter(record)
      try {
        assertGeminiSessionOptions(agentAdapter.descriptor, record, agentAdapter.descriptor.kind === 'gemini')
        await agentAdapter.start()
        let resumeId = record.resumeId ?? null
        if (!resumeId && agentAdapter.descriptor.kind === 'codex') {
          const threadLog = opts.store.listEvents(record.id).findLast((event) => (
            event.kind === 'log' && /^Codex thread started: \S+$/u.test(event.text)
          ))
          if (threadLog?.kind === 'log') {
            resumeId = threadLog.text.slice('Codex thread started: '.length)
            opts.store.updateSession(record.id, { resumeId })
          }
        }
        try {
          await agentAdapter.resumeSession(externalId, record.cwd, {
            access: record.access ?? 'workspace-write',
            hubTools: record.hubTools ?? true,
            leadTaskId: record.leadTaskId ?? null,
            resumeId,
            effort: record.effort ?? null,
          })
        } catch (error) {
          if (error instanceof TridentError && error.code === 'not_supported') {
            throw new TridentError(
              'not_supported',
              `这条会话建于上次打开 Trident 之前，而 ${agentAdapter.descriptor.label} 不支持恢复旧会话。` +
                '转录仍然保留；要继续这个话题，请新建一个会话（可以用「转交」把上下文带过去）。',
            )
          }
          throw error
        }
        if (agentAdapter.descriptor.transport === 'antigravity-exec') {
          // A resumed session can finish discovery before the primary's preload.
          cacheAdvertisedCatalog(agentAdapter)
        }
        // Resuming hands back the adapter's default model, not the one the
        // session was using — re-apply it, or a session quietly changes model
        // across a restart. Best-effort: an agent that cannot take the old model
        // back still has a usable session on its default.
        if (record.model) {
          await agentAdapter.setModel(externalId, record.model).catch((error: unknown) => {
            opts.logger.warn('恢复会话后没能把模型设回原来的值', {
              sessionId: record.id,
              model: record.model,
              error: errorMessage(error),
            })
          })
        }
        if (record.effort) {
          await agentAdapter.setEffort(externalId, record.effort).catch((error: unknown) => {
            opts.logger.warn('恢复会话后没能把思考强度设回原来的值', {
              sessionId: record.id,
              effort: record.effort,
              error: errorMessage(error),
            })
          })
        }
        liveExternalIds.add(externalId)
      } catch (error) {
        if (agentAdapter.descriptor.kind === 'gemini' || agentAdapter.descriptor.transport === 'antigravity-exec') {
          await releaseIsolatedAdapter(record.id).catch(logWarn)
        }
        throw error
      }
    })().finally(() => resuming.delete(externalId))

    resuming.set(externalId, task)
    return task
  }

  /**
   * The way into a session's agent, for every entry point that is about to use
   * it: the directory check, then resuming the session if this process does not
   * hold it. The check runs for sessions the hub counts as live too — their
   * directory can have been swapped since, and an adapter whose process died
   * resumes the session by itself inside prompt or setModel. A session stored
   * before the directory rule existed can name a folder it refuses, and resuming
   * it would put an agent that edits without asking straight back there.
   */
  const ensureUsable = async (record: SessionRecord): Promise<void> => {
    await checkSessionDirectory(record)
    await ensureLive(record)
  }

  const promptTitle = (content: ContentBlock[]): string | null => {
    const flattened = content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s*[\r\n]+\s*/gu, ' ')
      .trim()
    if (flattened.length === 0) return null
    const characters = [...flattened]
    return characters.length > 20
      ? `${characters.slice(0, 20).join('')}…`
      : flattened
  }

  /** The single admission gate every write entry point shares. */
  const assertAccepting = (what: string): void => {
    if (disposing) {
      throw new TridentError('cancelled', `Trident is shutting down; ${what} is not accepted.`)
    }
  }

  const prompt = async (sessionId: string, text: string): Promise<{ promptId: string }> => {
    assertAccepting('a new turn')
    const record = session(sessionId)
    if (record.status === 'running') {
      throw new TridentError('session_busy', `Session is busy: ${sessionId}`)
    }

    const agentAdapter = sessionAdapter(record)
    const externalId = externalIdFor(record)
    // Before anything is written: a session whose directory is refused, or that
    // cannot be resumed, should fail here, not after its message has already
    // been appended to the transcript.
    await ensureUsable(record)
    const promptId = newPromptId()
    const content: ContentBlock[] = [{ type: 'text', text }]

    const defaultTitle = pendingDefaultTitles.get(sessionId)
    pendingDefaultTitles.delete(sessionId)
    if (defaultTitle !== undefined && record.title === defaultTitle) {
      const title = promptTitle(content)
      if (title !== null) publishSessionUpdate(sessionId, { title })
    }

    appendAndPublish(sessionId, {
      kind: 'message',
      sessionId,
      role: 'user',
      content,
    })
    emitSessionEvent(sessionId, { kind: 'turn.start', sessionId, promptId })

    // The turn is fire-and-forget for the caller, but shutdown must still be able
    // to wait for its completion handler — that handler is what writes `turn.end`,
    // and it must land before the store closes.
    const completion = Promise.resolve()
      .then(() => agentAdapter.prompt(externalId, content))
      .then(
        ({ stopReason }) => {
          emitSessionEvent(sessionId, {
            kind: 'turn.end',
            sessionId,
            promptId,
            stopReason,
          })
        },
        (error: unknown) => {
          const tridentError = TridentError.from(error, 'adapter_failed')
          // Preserve agy's stderr in a log, but never feed tool diagnostics
          // into the supervisor's provider-quota recognition through the final failure.
          const diagnosticOnly = agentAdapter.descriptor.transport === 'antigravity-exec'
            && tridentError.detail !== null && typeof tridentError.detail === 'object'
            && 'antigravityDiagnosticOnly' in tridentError.detail
            && tridentError.detail.antigravityDiagnosticOnly === true
          if (diagnosticOnly) {
            emitSessionEvent(sessionId, {
              kind: 'log',
              sessionId,
              agentId: record.agentId,
              level: 'warn',
              text: tridentError.message,
            })
          }
          emitSessionEvent(sessionId, {
            kind: 'error',
            sessionId,
            message: diagnosticOnly ? 'Antigravity 进程未成功完成，详情见进程错误记录。' : tridentError.message,
            code: tridentError.code,
            ...(tridentError.detail && typeof tridentError.detail === 'object' && 'quota' in tridentError.detail
              ? { quota: tridentError.detail.quota as Extract<TridentEvent, { kind: 'error' }>['quota'] } : {}),
          }, promptId)
          emitSessionEvent(sessionId, {
            kind: 'turn.end',
            sessionId,
            promptId,
            stopReason: 'error',
          })
        },
      )
      .catch((error: unknown) => {
        opts.logger.error('Failed to record prompt completion', {
          sessionId,
          error: errorMessage(error),
        })
      })

    inFlightTurns.add(completion)
    void completion.catch(() => undefined).finally(() => inFlightTurns.delete(completion))

    return { promptId }
  }

  // Probing spawns `--version` for every agent, which costs seconds. The UI asks
  // on every page load and on every WebSocket connection, so an uncached probe
  // left the dashboard blank for the first several seconds. A short TTL keeps
  // the answer honest while making repeat reads instant; an explicit
  // `POST /api/agents/:id/probe` bypasses it.
  const HEALTH_TTL_MS = 15_000
  const healthCache = new Map<AgentId, { at: number; value: AgentHealth; gen: number }>()
  const inFlight = new Map<AgentId, { gen: number; promise: Promise<AgentHealth> }>()
  /**
   * Every probe still running, including ones a newer probe has displaced from
   * `inFlight`. The Map does de-duplication; this Set is what shutdown drains,
   * because a displaced probe still owns a live `--version` child.
   */
  const allProbes = new Set<Promise<AgentHealth>>()
  /** Completion handlers of turns already accepted, awaited during shutdown. */
  const inFlightTurns = new Set<Promise<unknown>>()
  let probeGeneration = 0

  /**
   * Lets one caller stop waiting without disturbing anyone else waiting on the
   * same shared probe. Aborting a request must never abort the reading itself:
   * `probeAgent` treats an AbortError as "binary missing", so a cancelled HTTP
   * request used to cache `installed: false` for every other caller.
   */
  const withSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise
    if (signal.aborted) return Promise.reject(new TridentError('cancelled', 'health probe cancelled'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new TridentError('cancelled', 'health probe cancelled'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  /** Starts one unsignalled probe and lets only the newest reading reach the cache. */
  const startProbe = (agentAdapter: AgentAdapter): Promise<AgentHealth> => {
    const id = agentAdapter.id
    probeGeneration += 1
    const gen = probeGeneration
    const promise = agentAdapter
      .health()
      .then((value) => {
        const current = healthCache.get(id)
        // A slow older probe finishing after a newer one must not roll the
        // cache backwards.
        if (!current || current.gen < gen) {
          healthCache.set(id, { at: Date.now(), value, gen })
          // A probe that can see the agent is authenticated is the one signal
          // trustworthy enough to retire an observed failure.
          if (value.authenticated === true) observedAuthFailures.delete(id)
          // Publish what callers of `health()` would get, not the raw reading:
          // otherwise the WebSocket says green while the REST endpoint says red.
          publishTransient({
            kind: 'agent.health',
            health: mergeObservedFailure(value, observedAuthFailures.get(id)),
          })
        }
        return value
      })
      .finally(() => {
        const entry = inFlight.get(id)
        if (entry && entry.gen === gen) inFlight.delete(id)
      })
    inFlight.set(id, { gen, promise })
    allProbes.add(promise)
    void promise.catch(() => undefined).finally(() => allProbes.delete(promise))
    return promise
  }

  /** Wait for probes already running, so their children die inside the drain. */
  const drainProbes = async (): Promise<void> => {
    await Promise.allSettled([...allProbes])
  }

  const probeOne = (
    agentAdapter: AgentAdapter,
    signal: AbortSignal | undefined,
    fresh: boolean,
  ): Promise<AgentHealth> => {
    // A probe spawns `<agent> --version`. Once shutdown starts, serve whatever is
    // cached rather than starting another child nobody will wait for.
    if (disposing) {
      const cached = healthCache.get(agentAdapter.id)
      if (cached) return Promise.resolve(cached.value)
      return Promise.reject(new TridentError('cancelled', 'Trident is shutting down.'))
    }
    if (!fresh) {
      const cached = healthCache.get(agentAdapter.id)
      if (cached && Date.now() - cached.at < HEALTH_TTL_MS) return Promise.resolve(cached.value)
      const pending = inFlight.get(agentAdapter.id)
      if (pending) return withSignal(pending.promise, signal)
    }
    return withSignal(startProbe(agentAdapter), signal)
  }

  /** Refreshes every adapter once without allowing periodic rounds to overlap. */
  const refreshHealth = async (): Promise<void> => {
    if (disposing || healthRefreshInProgress) return
    healthRefreshInProgress = true
    try {
      const selected = [...adapters.values()]
      const results = await Promise.allSettled(
        selected.map((agentAdapter) => probeOne(agentAdapter, undefined, true)),
      )
      for (let index = 0; index < results.length; index++) {
        const result = results[index]
        if (result?.status !== 'rejected') continue
        opts.logger.warn('后台健康检查失败', {
          agentId: selected[index]?.id,
          error: errorMessage(result.reason),
        })
      }
    } finally {
      healthRefreshInProgress = false
    }
  }

  const healthRefreshMs = opts.healthRefreshMs ?? 5 * 60_000
  if (healthRefreshMs > 0) {
    healthRefreshTimer = setInterval(() => {
      void refreshHealth().catch((error: unknown) => {
        opts.logger.warn('后台健康检查失败', { error: errorMessage(error) })
      })
    }, healthRefreshMs)
    healthRefreshTimer.unref?.()
  }

  const stallWarnMs = opts.stallWarnMs ?? 120_000
  if (stallWarnMs > 0) {
    stallWarnTimer = setInterval(() => {
      const now = Date.now()
      for (const [sessionId, tracked] of stalledTurns) {
        try {
          const record = opts.store.getSession(sessionId)
          if (!record || record.status !== 'running') {
            stalledTurns.delete(sessionId)
            continue
          }
          const idleMs = Math.floor(now - tracked.lastProgressAt)
          if (idleMs < stallWarnMs * (tracked.notices + 1)) continue

          const descriptor = adapter(record.agentId).descriptor
          appendAndPublish(sessionId, {
            kind: 'turn.stall',
            sessionId,
            promptId: tracked.promptId,
            idleMs,
            hint: stallHint(descriptor, tracked.lastEvent),
          })
          tracked.notices += 1
        } catch (error) {
          stalledTurns.delete(sessionId)
          opts.logger.warn('后台停滞检查失败', {
            sessionId,
            error: errorMessage(error),
          })
        }
      }
    }, Math.max(10, stallWarnMs / 4))
    stallWarnTimer.unref?.()
  }

  const beginDispose = (): void => {
    disposing = true
    if (healthRefreshTimer !== undefined) {
      clearInterval(healthRefreshTimer)
      healthRefreshTimer = undefined
    }
    if (stallWarnTimer !== undefined) {
      clearInterval(stallWarnTimer)
      stallWarnTimer = undefined
    }
  }

  return {
    repoRoot: opts.repoRoot,
    descriptors,
    adapter,
    models(agentId) {
      return adapter(agentId).advertisedModels?.() ?? opts.store.getAgentModels(agentId)
    },
    efforts(agentId) {
      return adapter(agentId).advertisedEfforts?.() ?? opts.store.getAgentEfforts(agentId)
    },
    async health(agentId, signal) {
      const selected = agentId === undefined ? [...adapters.values()] : [adapter(agentId)]
      // Naming one agent is the UI's "re-check this now" gesture, so it always
      // takes a fresh reading.
      const readings = await Promise.all(
        selected.map((a) => probeOne(a, signal, agentId !== undefined)),
      )
      return readings.map((reading) => (
        mergeObservedFailure(reading, observedAuthFailures.get(reading.id))
      ))
    },
    async createSession(agentId, createOpts, signal) {
      throwIfSessionCreateCancelled(signal)
      assertAccepting('a new session')
      assertSessionScope(createOpts)
      const descriptor = adapter(agentId).descriptor
      assertGeminiSessionOptions(descriptor, createOpts, supportsGeminiSandbox(descriptor))
      const id = newSessionId()
      // Before the runtime starts or hears about the session: a refused
      // directory must never reach an agent, and nothing is recorded for it.
      // The agent is given, and the session records, the canonical path — the
      // one every later turn is checked against.
      const cwd = await waitForSessionCreateStep(checkWorkingDirectory(createOpts.cwd), signal)
      throwIfSessionCreateCancelled(signal)
      const agentAdapter = sessionAdapter({ id, cwd, agentId, tags: createOpts.tags ?? [],
        access: createOpts.access ?? 'workspace-write', hubTools: createOpts.hubTools ?? true })
      // Starting is shared by every session on an ACP adapter. The caller may
      // stop waiting, but its signal must not kill the process other callers use.
      let created: Awaited<ReturnType<AgentAdapter['createSession']>>
      try {
        await waitForSessionCreateStep(agentAdapter.start(), signal)
        throwIfSessionCreateCancelled(signal)
        created = await agentAdapter.createSession({ ...createOpts, cwd }, signal)
      } catch (error) {
        if (descriptor.kind === 'gemini' || descriptor.transport === 'antigravity-exec') {
          // A dedicated process has no other session whose turn shutdown could interrupt.
          await releaseIsolatedAdapter(id).catch(logWarn)
        }
        throw error
      }
      if (signal?.aborted) {
        try {
          await agentAdapter.closeSession(created.externalId)
        } catch (error) {
          opts.logger.warn('取消新建会话后关闭 agent 会话失败', {
            agentId,
            externalId: created.externalId,
            error: errorMessage(error),
          })
        }
        if (descriptor.kind === 'gemini' || descriptor.transport === 'antigravity-exec') await releaseIsolatedAdapter(id).catch(logWarn)
        throw sessionCreateCancelled()
      }
      if (agentAdapter === adapter(agentId) || descriptor.kind === 'gemini' || descriptor.transport === 'antigravity-exec') {
        if (created.models.length > 0) opts.store.saveAgentModels(agentId, created.models)
        if (created.efforts.length > 0) opts.store.saveAgentEfforts(agentId, created.efforts)
      }
      liveExternalIds.add(created.externalId)
      const record = opts.store.createSession({
        id,
        agentId,
        externalId: created.externalId,
        cwd,
        title: createOpts.title ?? `${descriptor.label} · ${basename(cwd)}`,
        status: 'idle',
        model: created.model,
        effort: created.effort,
        lastStopReason: null,
        error: null,
        tags: createOpts.tags ?? [],
        access: createOpts.access ?? 'workspace-write',
        hubTools: createOpts.hubTools ?? true,
        leadTaskId: createOpts.leadTaskId ?? null,
        resumeId: null,
      })
      if (createOpts.title === undefined) pendingDefaultTitles.set(record.id, record.title)
      appendAndPublish(record.id, {
        kind: 'session.created',
        sessionId: record.id,
        agentId,
        cwd: record.cwd,
        title: record.title,
      })
      if (descriptor.transport === 'antigravity-exec') {
        // The existing model update refreshes an already-open Studio before the first turn.
        publishSessionUpdate(record.id, { model: record.model, effort: record.effort ?? null })
      }
      return record
    },
    prompt,
    async promptAndWait(sessionId, text, waitOpts) {
      // Everything at or before this seq belongs to earlier turns.
      const before = opts.store.listEvents(sessionId).at(-1)?.seq ?? 0
      let promptId: string | null = null
      const buffered = new Map<string, StoredEvent>()
      let resolveEnd = (_event: StoredEvent): void => {}
      let rejectEnd = (_error: TridentError): void => {}
      const matchingEnd = new Promise<StoredEvent>((resolve, reject) => {
        resolveEnd = resolve
        rejectEnd = reject
      })
      const unsubscribe = opts.bus.subscribe(
        { sessionIds: [sessionId], kinds: ['turn.end'] },
        (event) => {
          if (event.kind !== 'turn.end') return
          buffered.set(event.promptId, event)
          if (event.promptId === promptId) resolveEnd(event)
        },
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => rejectEnd(new TridentError('cancelled', 'Event wait cancelled'))
      let ended: StoredEvent | null = null
      try {
        const started = await prompt(sessionId, text)
        promptId = started.promptId
        const bufferedEnd = buffered.get(promptId)
        if (bufferedEnd !== undefined) {
          ended = bufferedEnd
        } else {
          timer = setTimeout(() => {
            const pending = [...pendingPermissions.values()].filter((entry) => entry.sessionId === sessionId)
            const message = pending.length > 0
              ? `这一轮停在待批权限请求上：${pending.map((entry) => `「${entry.title}」`).join('、')}。只有负责人能在 Trident 界面里批准或拒绝；hub 会在请求发出 ${PERMISSION_TIMEOUT_MS / 1000} 秒后自动拒绝；调用方可以使用 trident_cancel 取消这一轮。`
              : 'Event wait timed out'
            rejectEnd(new TridentError('timeout', message))
          }, waitOpts?.timeoutMs ?? 600_000)
          timer.unref?.()
          waitOpts?.signal?.addEventListener('abort', onAbort, { once: true })
          if (waitOpts?.signal?.aborted) onAbort()
          ended = await matchingEnd
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        waitOpts?.signal?.removeEventListener('abort', onAbort)
        unsubscribe()
      }
      if (ended === null) throw new TridentError('internal', 'Prompt ended without a turn.end event')
      if (ended.kind !== 'turn.end') {
        throw new TridentError('internal', 'Event bus returned a non-turn.end event')
      }
      // This turn's answer only. The session's last answer is the wrong thing to
      // return: a turn that failed after a successful one came back carrying the
      // previous turn's text as its reply, and the MCP tools hand `reply` straight
      // to the calling agent — which then acts on an answer to a different
      // question, with nothing to tell it the turn actually failed.
      const failed = ended.stopReason === 'error'
      const reason = failed
        ? (opts.store.getSession(sessionId)?.error?.trim()
          || '这一轮以错误结束，但 agent 没有说明原因。')
        : undefined
      return {
        promptId: promptId!,
        reply: opts.store.assistantTextSince(sessionId, before) ?? '',
        stopReason: ended.stopReason,
        ...(reason === undefined ? {} : { error: reason }),
      }
    },
    async cancel(sessionId) {
      const record = session(sessionId)
      // A session from before the restart has nothing running in this process.
      if (isLive(record) && record.status !== 'closed') await sessionAdapter(record).cancel(externalIdFor(record))
      if (opts.store.getSession(sessionId)?.status !== 'closed') {
        publishSessionUpdate(sessionId, { status: 'idle' })
      }
    },
    async closeSession(sessionId) {
      const record = session(sessionId)
      stalledTurns.delete(sessionId)
      currentPromptIds.delete(sessionId)
      // Nothing to close in the adapter for a session it never held this run.
      try {
        if (isLive(record) && record.status !== 'closed') await sessionAdapter(record).closeSession(externalIdFor(record))
      } finally {
        await releaseIsolatedAdapter(sessionId)
      }
      publishSessionUpdate(sessionId, { status: 'closed' })
    },

    async deleteSession(sessionId) {
      // Best-effort close: a session whose agent already died must still be
      // removable, or a crashed process leaves a row the user cannot get rid of.
      try {
        await this.closeSession(sessionId)
      } catch (error) {
        opts.logger.warn('删除会话前的关闭失败，继续删除记录', {
          sessionId,
          error: errorMessage(error),
        })
      }
      opts.store.deleteSession(sessionId)
      pendingDefaultTitles.delete(sessionId)
      stalledTurns.delete(sessionId)
      currentPromptIds.delete(sessionId)
      publishTransient({ kind: 'session.updated', sessionId, patch: { status: 'closed' } })
    },
    async setModel(sessionId, model) {
      assertAccepting('a model change')
      const record = session(sessionId)
      await ensureUsable(record)
      const agentAdapter = sessionAdapter(record)
      await agentAdapter.setModel(externalIdFor(record), model)
      if (agentAdapter.descriptor.transport === 'antigravity-exec') return
      const efforts = adapter(record.agentId).advertisedEfforts?.() ?? opts.store.getAgentEfforts(record.agentId)
      const selectedEffort = efforts?.find((option) => option.value === record.effort)
      const effortUnsupported = selectedEffort?.models !== undefined
        && !selectedEffort.models.includes(model)
      publishSessionUpdate(sessionId, effortUnsupported ? { model, effort: null } : { model })
    },
    async setEffort(sessionId, effort) {
      assertAccepting('an effort change')
      const record = session(sessionId)
      await ensureUsable(record)
      await sessionAdapter(record).setEffort(externalIdFor(record), effort)
      publishSessionUpdate(sessionId, { effort })
    },
    async renameSession(sessionId, title) {
      assertAccepting('a rename')
      // A closed session can still be renamed: the record is all that changes,
      // so no agent process needs to exist or be resumed.
      session(sessionId)
      const normalizedTitle = normalizeSessionTitle(title)
      publishSessionUpdate(sessionId, { title: normalizedTitle })
      // A manual name must never be replaced by the first-prompt heuristic.
      // Forgetting the pending default also covers renaming to a title that
      // happens to equal the generated default, where comparing titles alone
      // would still let the first prompt overwrite it.
      pendingDefaultTitles.delete(sessionId)
    },
    async setSessionTags(sessionId, tags) {
      assertAccepting('a tag update')
      // Tags are record-only metadata, so a closed session does not need an
      // adapter process to be started or resumed.
      const record = session(sessionId)
      const normalizedTags = normalizeSessionTags(tags)
      if (sameStrings(record.tags, normalizedTags)) return
      publishSessionUpdate(sessionId, { tags: normalizedTags })
    },
    answerPermission(_sessionId, requestId, optionId) {
      const pending = pendingPermissions.get(requestId)
      if (!pending) return
      pendingPermissions.delete(requestId)
      pending.resolve(optionId)
    },
    events(sessionId, since) {
      session(sessionId)
      return opts.store.listEvents(sessionId, { since })
    },
    sessions(filter) {
      return opts.store.listSessions(filter)
    },
    session,
    search(searchOpts) {
      return opts.store.searchEvents(searchOpts)
    },
    usage(reportOpts) {
      return opts.store.usageReport(reportOpts)
    },
    exportSession(sessionId) {
      return opts.store.exportSession(sessionId)
    },
    beginDispose,
    async dispose() {
      beginDispose()
      // Adapters are stopped below, which is what makes an in-flight turn settle;
      // wait for the resulting completion handlers so their `turn.end` writes land
      // before the store closes.
      await drainProbes()

      // Release anything blocked on a human first, or its turn can never settle.
      for (const pending of pendingPermissions.values()) pending.resolve(null)
      pendingPermissions.clear()

      // Stopping the adapters is what makes an in-flight turn reject or finish.
      const results = await Promise.allSettled(
        [...adapters.values(), ...readOnlyAdapters.values(), ...isolatedAdapters.values()].map((agentAdapter) => agentAdapter.stop()),
      )

      // Only now are the turns settling; their completion handlers still have a
      // `turn.end` to write, so wait for them BEFORE dropping the subscriptions
      // and letting the caller close the store.
      await Promise.allSettled([...inFlightTurns])
      inFlightTurns.clear()

      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
      for (const unsubscribe of isolatedSubscriptions.values()) unsubscribe()
      isolatedSubscriptions.clear()
      isolatedAdapters.clear()

      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (failure) {
        opts.logger.error('Failed to stop an agent adapter', {
          error: errorMessage(failure.reason),
        })
        throw TridentError.from(failure.reason, 'adapter_failed')
      }
    },
  }
}
