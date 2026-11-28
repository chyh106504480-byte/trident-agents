import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CLAUDE_SHARED_TAG,
  TridentError,
  newPromptId,
  newSessionId,
} from '@trident/protocol'
import type {
  AdapterEvent,
  AgentDescriptor,
  AgentHealth,
  AgentId,
  ClaudeConversation,
  ClaudeConversationHistory,
  ClaudeDesktopOpen,
  ClaudeHolder,
  ContentBlock,
  CreateSessionOptions,
  EffortOption,
  ImageInput,
  MessageFrom,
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
import { defaultDescriptors, disabledAgentRemedy, explainAuthFailure, isAuthFailure } from './agents.js'
import { createAntigravityAdapter } from './antigravity-adapter.js'
import { createCodexAdapter } from './codex-adapter.js'
import {
  conversationTitle, defaultClaudeEnvironment, describeClaudeConversations, historyEvents,
  isClaudeNativeId, readClaudeHolders, readDesktopRecords,
} from './claude-conversations.js'
import type { ClaudeEnvironment } from './claude-conversations.js'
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
  /** Wall time and periodic checks can advance independently across system sleep. */
  stallClock?: { now(): number; every(ms: number, tick: () => void): () => void }
  /**
   * Trident's own state directories. No session may work in one: an agent that
   * edits without asking could otherwise rewrite transcripts and the access
   * token. See `assertSafeWorkingDirectory`.
   */
  protectedPaths?: string[]
  /** Uses the same isolated Codex state as the supervisor recovery reader. */
  codexHome?: string
  /** Overrides native Claude services, the release wait and the parked prompt poll (5000 ms, 0 disables). */
  claude?: Partial<ClaudeEnvironment> & { releaseWaitMs?: number; parkedPollMs?: number }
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
  /** Lists native Claude conversations and their open Trident bindings. */
  claudeConversations(): Promise<ClaudeConversation[]>
  /** Reads one native transcript through the SDK. */
  claudeConversation(nativeId: string, opts?: { limit?: number }): Promise<ClaudeConversationHistory>
  /** Live processes holding one conversation right now; a registry read only, no transcript. */
  claudeHolders(nativeId: string): Promise<ClaudeHolder[]>
  /** Creates, reuses or reopens a binding without starting a Claude process. */
  adoptClaudeConversation(nativeId: string, openedBy: string | null): Promise<SessionRecord>
  /** Opens a native transcript in Claude desktop, handing off its open Trident binding first. */
  openInClaudeDesktop(nativeId: string): Promise<ClaudeDesktopOpen>
  /** Releases an eligible Trident session and hands its transcript to Claude desktop. */
  shareWithClaudeDesktop(sessionId: string): Promise<{ session: SessionRecord } & ClaudeDesktopOpen>
  /** Stores or replaces the owner's waiting message on an open shared Claude session. */
  parkPrompt(sessionId: string, text: string): Promise<SessionRecord>
  /** Takes back the parked text, including one stopped by an error or session close. */
  unparkPrompt(sessionId: string): Promise<{ text: string | null }>
  /** One pass over waiting parked prompts; the hub's own timer calls it every `parkedPollMs`. */
  sendParkedPrompts(): Promise<void>
  createSession(
    agentId: AgentId,
    opts: CreateSessionOptions,
    signal?: AbortSignal,
  ): Promise<SessionRecord>
  /** Fire-and-forget: returns as soon as the turn is accepted. */
  prompt(sessionId: string, text: string, opts?: { from?: MessageFrom; images?: ImageInput[] }): Promise<{ promptId: string }>
  /** Waits for `turn.end`, returns the assistant reply. */
  promptAndWait(
    sessionId: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal; from?: MessageFrom; images?: ImageInput[] },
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

// Check at least every 10s so a long warning threshold does not hide a sleep gap.
const WAKE_CHECK_INTERVAL_MS = 10_000
// Allow ordinary event-loop delays of a few seconds before treating a late check as a wake.
const WAKE_CHECK_SLACK_MS = 5_000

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

/** Prefix of the hub-written tag naming who opened a session: `owner`, or the calling agent's id. */
export const OPENED_BY_PREFIX = 'opened-by:'

/**
 * Drops every `opened-by:` tag the request carried and appends the hub's own, so a caller can
 * never claim another opener (an agent posing as the owner would surface in the owner's list).
 */
export const withOpener = (tags: readonly string[], opener: string | null): string[] => [
  ...tags.filter((tag) => !tag.trim().startsWith(OPENED_BY_PREFIX)),
  ...(opener ? [`${OPENED_BY_PREFIX}${opener}`] : []),
]

const withoutSharedTag = (tags: readonly string[]): string[] =>
  tags.filter(tag => tag.trim() !== CLAUDE_SHARED_TAG)

/**
 * Trim, de-duplicate and validate tags. The opener and Claude sharing tag sit outside the caller's allowance.
 */
export const normalizeSessionTags = (tags: string[]): string[] => {
  const normalized: string[] = []
  const seen = new Set<string>()
  let counted = 0
  let openerSeen = false
  for (const tag of tags) {
    const trimmedTag = tag.trim()
    if (trimmedTag.length === 0) continue
    // One opener at most is exempt; any further `opened-by:` tag is held to the ordinary limits.
    const opener = !openerSeen && trimmedTag.startsWith(OPENED_BY_PREFIX)
    if (opener) openerSeen = true
    if (!opener && [...trimmedTag].length > MAX_SESSION_TAG_CHARS) {
      throw new TridentError(
        'bad_request',
        `会话标签不能超过 ${MAX_SESSION_TAG_CHARS} 个字符。`,
      )
    }
    if (seen.has(trimmedTag)) continue
    seen.add(trimmedTag)
    normalized.push(trimmedTag)
    if (!opener && trimmedTag !== CLAUDE_SHARED_TAG) counted += 1
  }
  if (counted > MAX_SESSION_TAGS) {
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
  const claudeAgent = descriptors.find(d => d.id === 'claude' && d.kind === 'claude')
    ?? descriptors.find(d => d.kind === 'claude')
  const claude = { ...defaultClaudeEnvironment(), ...opts.claude }
  const requireClaude = (): AgentId => {
    if (!claudeAgent) throw new TridentError('agent_unavailable', '没有配置 Claude Code 成员。')
    return claudeAgent.id
  }
  const isShared = (record: SessionRecord): boolean =>
    record.agentId === claudeAgent?.id && record.tags.includes(CLAUDE_SHARED_TAG)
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
  const stallClock = opts.stallClock ?? {
    now: Date.now,
    every(ms: number, tick: () => void) {
      const timer = setInterval(tick, ms)
      timer.unref()
      return () => clearInterval(timer)
    },
  }
  let stopStallChecks: (() => void) | undefined
  let parkedTimer: ReturnType<typeof setInterval> | undefined
  /** Parked sends under way, per session: one stalled conversation must not hold up the others. */
  /** Holder reads under way, per native id, shared by concurrent callers. */
  const holderReads = new Map<string, Promise<ClaudeHolder[]>>()
  const parkedAttempts = new Map<string, Promise<void>>()
  const waitingParkedSessions = new Set<string>()
  const sendingParkedSessions = new Set<string>()
  const stalledTurns = new Map<string, {
    promptId: string
    lastProgressAt: number
    lastEvent: TridentEvent | null
    notices: number
  }>()
  const preparingPrompts = new Map<string, AbortController>()
  const currentPromptIds = new Map<string, string>()

  const publishTransient = (event: TridentEvent): StoredEvent => {
    const stored = { ...event, seq: 0, ts: Date.now() }
    opts.bus.publish(stored)
    return stored
  }

  const appendAndPublish = (sessionId: string, event: TridentEvent): StoredEvent => {
    // A late completion still wakes turn waiters after deletion, without recreating event rows.
    if ((event.kind === 'turn.end' || event.kind === 'error') && !opts.store.getSession(sessionId)) {
      return publishTransient(event)
    }
    const stored = opts.store.appendEvent(sessionId, event)
    opts.bus.publish(stored)
    return stored
  }

  const publishCreated = (record: SessionRecord): void => {
    appendAndPublish(record.id, {
      kind: 'session.created', sessionId: record.id, agentId: record.agentId, cwd: record.cwd, title: record.title,
    })
    // Subscribers need both the shared tag and the native ID to load a new binding's history.
    if (record.tags.length > 0) {
      const patch = isShared(record) ? { tags: record.tags, externalId: record.externalId } : { tags: record.tags }
      appendAndPublish(record.id, { kind: 'session.updated', sessionId: record.id, patch })
    }
  }

  const updateStallTracking = (sessionId: string, event: TridentEvent): void => {
    if (event.kind === 'turn.start') {
      stalledTurns.set(sessionId, {
        promptId: event.promptId,
        lastProgressAt: stallClock.now(),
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
    tracked.lastProgressAt = stallClock.now()
    tracked.lastEvent = event
    tracked.notices = 0
  }

  const publishSessionUpdate = (
    sessionId: string,
    patch: Partial<SessionRecord>,
  ): SessionRecord => {
    const record = opts.store.updateSession(sessionId, patch)
    if ('parkedPrompt' in patch) {
      if (record.parkedPrompt?.error === null) waitingParkedSessions.add(sessionId)
      else waitingParkedSessions.delete(sessionId)
    }
    appendAndPublish(sessionId, {
      kind: 'session.updated',
      sessionId,
      patch,
    })
    return record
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
    if (record.parkedPrompt?.error === null) waitingParkedSessions.add(record.id)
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
      throw new TridentError('agent_unavailable', disabledAgentRemedy(agentId) ?? `Agent unavailable: ${agentId}`)
    }
    return selected
  }

  const models = (agentId: AgentId): ModelOption[] | null =>
    adapter(agentId).advertisedModels?.() ?? opts.store.getAgentModels(agentId)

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
  // Each adapter has its own native ID namespace, including when two use UUIDs.
  const nativeKey = (agentId: AgentId, externalId: string): string => JSON.stringify([agentId, externalId])

  /** Whether the adapter can act on this session without resuming it first. */
  const isLive = (record: SessionRecord): boolean =>
    record.externalId !== null && liveExternalIds.has(nativeKey(record.agentId, record.externalId))

  const claudeReleases = new Map<string, Promise<void>>()
  const claudeAdmissions = new Map<string, Promise<void>>()
  const claudeTurns = new Map<string, Promise<void>>()

  // Reserve before the first await: a handoff and a prompt must never acquire the same transcript.
  const withClaudeAdmission = <T>(externalId: string, work: () => Promise<T>): Promise<T> => {
    const key = externalId.toLowerCase()
    const previous = claudeAdmissions.get(key) ?? Promise.resolve()
    const result = previous.then(() => {
      assertAccepting('a Claude session operation')
      return work()
    })
    const settled = result.then(() => {}, () => {})
    claudeAdmissions.set(key, settled)
    void settled.then(() => {
      if (claudeAdmissions.get(key) === settled) claudeAdmissions.delete(key)
    })
    return result
  }

  const withSessionAdmission = <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const record = opts.store.getSession(sessionId)
    if (!record?.externalId || record.agentId !== claudeAgent?.id) return work()
    return withClaudeAdmission(record.externalId, work)
  }

  const closeClaudeAndWait = async (record: SessionRecord, id: string, onTimeout: () => void): Promise<void> => {
    const before = await readClaudeHolders(claude, id).catch((error: unknown) => {
      opts.logger.warn('关闭 Claude 会话前读取进程登记失败', { id, error: errorMessage(error) })
      return []
    })
    const timer = setTimeout(onTimeout, 10_000)
    try {
      await sessionAdapter(record).closeSession(id)
    } finally {
      clearTimeout(timer)
    }
    liveExternalIds.delete(nativeKey(record.agentId, id))
    const pendingPids = new Set(before.map(holder => holder.pid))
    const deadline = Date.now() + (claude.releaseWaitMs ?? 5000)
    while (pendingPids.size > 0) {
      const holders = await readClaudeHolders(claude, id)
      const registered = new Set(holders.map(holder => holder.pid))
      for (const pid of pendingPids) if (!registered.has(pid)) pendingPids.delete(pid)
      if (!pendingPids.size) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        opts.logger.warn('关闭 Claude 会话后进程仍在登记', { id, pids: [...pendingPids] })
        break
      }
      await delay(Math.min(100, remaining))
    }
  }

  const releaseClaude = (record: SessionRecord): Promise<void> => {
    const id = externalIdFor(record)
    const pending = claudeReleases.get(id)
    if (pending) return pending
    if (!isLive(record)) return Promise.resolve()
    const release = new Promise<void>((resolve, reject) => {
      const onTimeout = () => reject(new TridentError('adapter_failed', '关闭 Claude 会话等待 10 秒后超时'))
      // The caller's deadline cannot cancel ACP. Keep even a timed-out release until the real close settles.
      void closeClaudeAndWait(record, id, onTimeout).finally(() => claudeReleases.delete(id)).then(resolve, reject)
    })
    claudeReleases.set(id, release)
    return release
  }

  const hasIdleClaudeHold = (record: SessionRecord): boolean =>
    isShared(record) && record.status !== 'running' && record.status !== 'closed'
    && isLive(record) && !claudeTurns.has(externalIdFor(record))

  const checkClaudeHolders = async (id: string, afterResume = false): Promise<void> => {
    const holders = await readClaudeHolders(claude, id)
    const holder = holders.find(h => !afterResume || (h.entrypoint !== null && !h.entrypoint.startsWith('sdk-')))
    if (!holder) return
    const message = holder.entrypoint === 'claude-desktop'
      ? `这条对话正被 Claude 桌面版占用（进程 ${holder.pid}）。到桌面版里继续，或在桌面版里关掉这条对话后再发。`
      : `这条对话正被另一个 Claude 进程（${holder.entrypoint ?? '未知来源'}，进程 ${holder.pid}）占用。请先在那里关闭这条对话后再发。`
    throw new TridentError('conflict', message)
  }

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
    const key = nativeKey(record.agentId, externalId)
    if (liveExternalIds.has(key)) return Promise.resolve()
    // A double-click on 发送 must not resume the same session twice.
    const inFlight = resuming.get(key)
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
        liveExternalIds.add(key)
      } catch (error) {
        if (agentAdapter.descriptor.kind === 'gemini' || agentAdapter.descriptor.transport === 'antigravity-exec') {
          await releaseIsolatedAdapter(record.id).catch(logWarn)
        }
        throw error
      }
    })().finally(() => resuming.delete(key))

    resuming.set(key, task)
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
  const ensureUsable = async (record: SessionRecord, signal?: AbortSignal): Promise<void> => {
    // Surface the opt-in remedy even if the old working directory has disappeared.
    adapter(record.agentId)
    await checkSessionDirectory(record)
    signal?.throwIfAborted()
    await ensureLive(record)
  }

  const settingsAdapter = async (record: SessionRecord): Promise<AgentAdapter | null> => {
    if (!isShared(record)) {
      await ensureUsable(record)
      return sessionAdapter(record)
    }
    const held = (): boolean => record.status !== 'closed' && isLive(record) && !claudeReleases.has(externalIdFor(record))
    if (!held()) return null
    await checkSessionDirectory(record)
    // A turn may have released the adapter during the directory check.
    return held() ? sessionAdapter(record) : null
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

  const promptContent = (text: string, images: ImageInput[] | undefined, descriptor: AgentDescriptor): ContentBlock[] => {
    if (typeof text !== 'string') throw new TridentError('bad_request', '消息文字必须是字符串。')
    if (images !== undefined && !Array.isArray(images)) throw new TridentError('bad_request', '图片列表必须是数组。')
    if (images && images.length > 6) throw new TridentError('bad_request', '第 7 张图片超出限制，每条消息最多 6 张图片。')
    const content: ContentBlock[] = text.trim() ? [{ type: 'text', text }] : []
    const maxBytes = 5_000_000
    for (const [index, image] of (images ?? []).entries()) {
      const invalid = (reason: string) => new TridentError('bad_request', `第 ${index + 1} 张图片${reason}。`)
      if (!image || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType)) {
        throw invalid('格式暂不支持，仅支持 PNG、JPEG、WebP 和 GIF')
      }
      const { data } = image
      if (typeof data !== 'string' || !data.length) throw invalid('缺少有效的 base64 数据')
      if (data.length > 4 * Math.ceil(maxBytes / 3)) throw invalid('超过 5 MB 大小限制')
      // Node's decoder also accepts whitespace, ignored characters and URL-safe input.
      const bytes = Buffer.from(data, 'base64')
      if (bytes.toString('base64') !== data) throw invalid('不是合法的 base64 数据')
      if (bytes.length > maxBytes) throw invalid('超过 5 MB 大小限制')
      content.push({ type: 'image', mimeType: image.mimeType, data })
    }
    if (!content.length) throw new TridentError('bad_request', '请填写文字或添加图片。')
    if (images?.length && descriptor.acceptsImages !== true) {
      throw new TridentError('not_supported', `${descriptor.label} 暂不收图，请发送文字。`)
    }
    return content
  }

  const sessionBusy = (id: string) => new TridentError('session_busy', `Session is busy: ${id}`)

  const cancelPreparingPrompt = (id: string): void => {
    preparingPrompts.get(id)?.abort(new TridentError('cancelled', '这一轮在开始前已取消。'))
    preparingPrompts.delete(id)
  }

  const startTurn = async (
    record: SessionRecord, text: string, promptOpts?: { from?: MessageFrom; images?: ImageInput[] }, onAccepted?: () => void,
    signal?: AbortSignal,
  ): Promise<{ promptId: string }> => {
    const sessionId = record.id
    signal?.throwIfAborted()
    if (record.status === 'running') throw sessionBusy(sessionId)
    const content = promptContent(text, promptOpts?.images, adapter(record.agentId).descriptor)
    const agentAdapter = sessionAdapter(record)
    const externalId = externalIdFor(record)
    const shared = isShared(record)
    // cancel can publish idle before its turn has actually finished.
    if (shared) await claudeTurns.get(externalId)
    // A shared session closed while its turn waited must not write; an ordinary Claude session that
    // was already closed keeps resuming on a new message, as every other agent's does.
    if (record.agentId === claudeAgent?.id && session(sessionId).status === 'closed' && (shared || record.status !== 'closed')) {
      throw new TridentError('session_not_found', shared ? '会话已关闭，请重新接入这条 Claude 对话。' : '会话在这一轮开始前被关闭了。')
    }
    if (shared) {
      await releaseClaude(record)
      await checkClaudeHolders(externalId)
      assertAccepting('a new turn')
    }
    // Before anything is written: a session whose directory is refused, or that
    // cannot be resumed, should fail here, not after its message has already
    // been appended to the transcript.
    await ensureUsable(record, signal)
    if (shared) {
      try {
        await checkClaudeHolders(externalId, true)
        signal?.throwIfAborted()
        assertAccepting('a new turn')
      } catch (error) {
        await releaseClaude(record).catch((releaseError: unknown) => {
          opts.logger.warn('恢复后放开 Claude 会话失败', { sessionId, error: errorMessage(releaseError) })
        })
        throw error
      }
    }
    signal?.throwIfAborted()
    const promptId = newPromptId()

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
      ...(promptOpts?.from && { from: promptOpts.from }),
    })
    emitSessionEvent(sessionId, { kind: 'turn.start', sessionId, promptId })
    // Consume an accepted parked draft before the adapter can receive it, including across a restart.
    onAccepted?.()

    // The turn is fire-and-forget for the caller, but shutdown must still be able
    // to wait for its completion handler — that handler is what writes `turn.end`,
    // and it must land before the store closes.
    const completion = Promise.resolve()
      .then(() => agentAdapter.prompt(externalId, content))
      .then(
        ({ stopReason }) => stopReason,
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
          return 'error'
        },
      )
      .finally(async () => {
        if (claudeTurns.get(externalId) === completion) {
          // Adoption can tag a session while its original, unshared turn is running.
          const current = opts.store.getSession(sessionId)
          if (!current || current.status === 'closed' || isShared(current)) {
            await releaseClaude(record).catch((error: unknown) => {
              opts.logger.warn('这一轮结束后释放 Claude 会话失败', { sessionId, error: errorMessage(error) })
              // This is a handoff error. Preserve the prompt's own failure and stop reason.
              appendAndPublish(sessionId, {
                kind: 'error', sessionId, code: 'adapter_failed',
                message: `这一轮已结束，但 Trident 没能放开这条 Claude 对话的进程（${errorMessage(error)}）。下一轮会重试；在那之前桌面版打不开它。`,
              })
            })
          }
          claudeTurns.delete(externalId)
        }
      })
      .then(stopReason => {
        emitSessionEvent(sessionId, { kind: 'turn.end', sessionId, promptId, stopReason })
      })
      .catch((error: unknown) => {
        opts.logger.error('Failed to record prompt completion', {
          sessionId,
          error: errorMessage(error),
        })
      })

    inFlightTurns.add(completion)
    if (record.agentId === claudeAgent?.id) claudeTurns.set(externalId, completion)
    void completion.catch(() => undefined).finally(() => inFlightTurns.delete(completion))

    return { promptId }
  }

  const prompt: Hub['prompt'] = async (sessionId, text, promptOpts) => {
    assertAccepting('a new turn')
    if (preparingPrompts.has(sessionId)) throw sessionBusy(sessionId)
    // Claim direct sends before even the Claude admission queue can yield.
    const preparation = new AbortController()
    preparingPrompts.set(sessionId, preparation)
    try {
      return await withSessionAdmission(sessionId, () =>
        startTurn(session(sessionId), text, promptOpts, undefined, preparation.signal))
    } finally {
      // A cancelled preparation can unwind after its replacement has claimed the session.
      if (preparingPrompts.get(sessionId) === preparation) preparingPrompts.delete(sessionId)
    }
  }

  const editableParkedSession = (id: string): SessionRecord => {
    assertAccepting('a parked prompt change')
    if (sendingParkedSessions.has(id)) throw new TridentError('session_busy', '这条暂存消息正在发送。')
    return session(id)
  }

  const sendParkedPrompt = async (id: string): Promise<void> => {
    const initial = opts.store.getSession(id)
    if (initial?.parkedPrompt?.error !== null) {
      waitingParkedSessions.delete(id)
      return
    }
    const parked = initial.parkedPrompt
    const sessionWithSameDraft = (): SessionRecord | null => {
      const current = opts.store.getSession(id)
      const draft = current?.parkedPrompt
      if (!current || !isShared(current) || current.externalId !== initial.externalId || draft?.error !== null
        || draft.parkedAt !== parked.parkedAt || draft.text !== parked.text) return null
      return current
    }

    // `error` only says the last turn failed (a quota stop, say); the next one may well go through.
    const sendable = (record: SessionRecord | null): record is SessionRecord =>
      record !== null && (record.status === 'idle' || record.status === 'error')
    await withSessionAdmission(id, async () => {
      const record = sessionWithSameDraft()
      if (!sendable(record)) return
      if (claudeTurns.has(externalIdFor(record))) return
      try {
        // A close still settling from an earlier attempt is the hub's own trouble, not the owner's
        // message: keep it waiting and try again on a later pass. Always asked, because a late
        // close can have cleared the live mark while its earlier timeout is still the answer.
        try {
          await releaseClaude(record)
        } catch (error) {
          opts.logger.warn('发送暂存消息前没能放开 Claude 会话', { sessionId: id, error: errorMessage(error) })
          return
        }
        await checkClaudeHolders(externalIdFor(record))
        // The owner can replace or take back the draft during either registry read.
        const latest = sessionWithSameDraft()
        if (!sendable(latest) || disposing) return
        sendingParkedSessions.add(id)
        await startTurn(latest, parked.text, undefined, () => publishSessionUpdate(id, { parkedPrompt: null }))
      } catch (error) {
        if (error instanceof TridentError && (error.code === 'conflict' || error.code === 'session_busy')) return
        if (!disposing && sessionWithSameDraft()) {
          publishSessionUpdate(id, { parkedPrompt: { ...parked, error: errorMessage(error) } })
        }
      } finally {
        sendingParkedSessions.delete(id)
      }
    })
  }

  const sendParkedPrompts = (): Promise<void> => {
    if (disposing || waitingParkedSessions.size === 0) return Promise.resolve()
    // A pass starts what is not already under way and waits only for that: an attempt stuck on one
    // conversation (a resume that never answers) holds up neither other sessions nor later passes.
    const attempts = Array.from(waitingParkedSessions)
      .filter(id => !parkedAttempts.has(id))
      .map(id => {
        const attempt = sendParkedPrompt(id).catch((error: unknown) => {
          if (!disposing) opts.logger.warn('检查暂存消息失败', { sessionId: id, error: errorMessage(error) })
        }).finally(() => parkedAttempts.delete(id))
        parkedAttempts.set(id, attempt)
        return attempt
      })
    return Promise.all(attempts).then(() => {})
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

  const parkedPollMs = claude.parkedPollMs ?? 5000
  if (parkedPollMs > 0) {
    parkedTimer = setInterval(sendParkedPrompts, parkedPollMs)
    parkedTimer.unref?.()
  }

  const stallWarnMs = opts.stallWarnMs ?? 120_000
  if (stallWarnMs > 0) {
    const interval = Math.min(WAKE_CHECK_INTERVAL_MS, Math.max(10, stallWarnMs / 4))
    let lastCheck = stallClock.now()
    stopStallChecks = stallClock.every(interval, () => {
      const now = stallClock.now()
      const woke = now - lastCheck > interval + WAKE_CHECK_SLACK_MS
      lastCheck = now
      if (woke) {
        for (const tracked of stalledTurns.values()) {
          tracked.lastProgressAt = now
          tracked.notices = 0
        }
        return
      }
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
    })
  }

  const beginDispose = (): void => {
    disposing = true
    if (healthRefreshTimer !== undefined) {
      clearInterval(healthRefreshTimer)
      healthRefreshTimer = undefined
    }
    stopStallChecks?.()
    stopStallChecks = undefined
    if (parkedTimer !== undefined) {
      clearInterval(parkedTimer)
      parkedTimer = undefined
    }
  }

  const checkNativeId = (id: string): void => {
    if (!isClaudeNativeId(id)) throw new TridentError('bad_request', 'Claude 对话 ID 必须是 UUID。')
  }

  const claudeInfo = async (nativeId: string) => {
    const info = await claude.sdk.getSessionInfo(nativeId)
    if (!info) throw new TridentError('session_not_found', `找不到 Claude 对话：${nativeId}`)
    return info
  }

  const openClaudeUrl = async (nativeId: string): Promise<ClaudeDesktopOpen> => {
    assertAccepting('a Claude desktop handoff')
    const url = `claude://resume?session=${nativeId}`
    return { url, opened: await claude.openUrl(url) }
  }

  const findClaudeBinding = (agentId: AgentId, nativeId: string): SessionRecord | undefined => {
    const key = nativeId.toLowerCase()
    const matching = opts.store.listSessions({ agentId }).filter(s => s.externalId?.toLowerCase() === key)
    return matching.find(s => s.status !== 'closed') ?? matching[0]
  }

  const checkClaudeSharingEligibility = (record: SessionRecord, action: 'adopt' | 'share'): void => {
    if (record.agentId !== claudeAgent?.id) throw new TridentError('bad_request', '只有 Claude Code 会话可以交给桌面版。')
    if (action === 'share') {
      if (record.status === 'running' || (record.externalId && claudeTurns.has(record.externalId))) {
        throw new TridentError('session_busy', '请等这一轮结束后再交给桌面版。')
      }
      if (record.status === 'closed') throw new TridentError('bad_request', '会话已关闭。')
    }
    if (record.leadTaskId || record.tags.some(tag => tag.startsWith('task:'))) {
      throw new TridentError('bad_request', '任务会话不能和桌面版共用。')
    }
  }

  const bindExisting = (binding: SessionRecord): Promise<SessionRecord> => {
    const id = externalIdFor(binding)
    return withClaudeAdmission(id, async () => {
      const initial = session(binding.id)
      checkClaudeSharingEligibility(initial, 'adopt')
      if (!await claude.sdk.getSessionInfo(id)) throw new TridentError('bad_request', '这条会话还没有对话记录。')
      await checkSessionDirectory(initial)
      // Tag edits and turn completion may have changed the record while validation was pending.
      const record = session(binding.id)
      checkClaudeSharingEligibility(record, 'adopt')
      const patch: Partial<SessionRecord> = {}
      if (record.status === 'closed') patch.status = 'idle'
      if (!isShared(record)) {
        patch.tags = [...record.tags, CLAUDE_SHARED_TAG]
        patch.externalId = id
      }
      if (Object.keys(patch).length) publishSessionUpdate(record.id, patch)
      if (record.status !== 'running' && !claudeTurns.has(id)) await releaseClaude(record)
      return session(record.id)
    })
  }

  const shareableClaudeSession = (sessionId: string): SessionRecord => {
    const record = session(sessionId)
    checkClaudeSharingEligibility(record, 'share')
    if (!record.externalId || !isClaudeNativeId(record.externalId)) throw new TridentError('bad_request', '先聊一轮再交给桌面版。')
    return record
  }

  const shareWithClaudeDesktop = async (sessionId: string): Promise<{ session: SessionRecord } & ClaudeDesktopOpen> => {
    const record = shareableClaudeSession(sessionId)
    const nativeId = externalIdFor(record)
    if (!isShared(record)) publishSessionUpdate(sessionId, { tags: [...record.tags, CLAUDE_SHARED_TAG], externalId: nativeId })
    await releaseClaude(record)
    const desktop = await readDesktopRecords(claude)
    const listed = desktop?.has(nativeId.toLowerCase())
    if (!listed) await checkClaudeHolders(nativeId)
    const current = shareableClaudeSession(sessionId)
    if (listed === false) await claude.sdk.renameSession(nativeId, current.title)
    const result = await openClaudeUrl(nativeId)
    return { session: session(sessionId), ...result }
  }

  const closeSession = async (sessionId: string): Promise<void> => {
    const record = session(sessionId)
    // Claude closes already follow the native queue, which may contain a later prompt.
    if (record.agentId !== claudeAgent?.id) cancelPreparingPrompt(sessionId)
    stalledTurns.delete(sessionId)
    currentPromptIds.delete(sessionId)
    try {
      if (isLive(record) && record.status !== 'closed') {
        if (record.agentId === claudeAgent?.id) await releaseClaude(record)
        else await sessionAdapter(record).closeSession(externalIdFor(record))
      }
    } finally {
      await releaseIsolatedAdapter(sessionId)
    }
    const parked = session(sessionId).parkedPrompt
    publishSessionUpdate(sessionId, {
      status: 'closed',
      ...(parked?.error === null ? { parkedPrompt: { ...parked, error: '会话已关闭，没有发出' } } : {}),
    })
  }

  return {
    repoRoot: opts.repoRoot,
    descriptors,
    adapter,
    models,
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
    async claudeConversations() {
      const agentId = requireClaude()
      const infos = await claude.sdk.listSessions()
      return describeClaudeConversations(claude, infos, opts.store.listSessions({ agentId }))
    },
    async claudeHolders(nativeId) {
      const agentId = requireClaude()
      checkNativeId(nativeId)
      // Concurrent reads of one conversation share one admission slot, so polls never queue up behind turns.
      const key = nativeId.toLowerCase()
      // Callers wait at most 10 s: a turn whose resume never answers must not pile up requests.
      const answer = (read: Promise<ClaudeHolder[]>): Promise<ClaudeHolder[]> => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new TridentError('timeout', '暂时查不到这条对话的占用情况，稍后再试。')), 10_000)
        timer.unref?.()
        read.then(resolve, reject).finally(() => clearTimeout(timer))
      })
      const pending = holderReads.get(key)
      if (pending) return answer(pending)
      const read = withClaudeAdmission(nativeId, async () => {
        const held = opts.store.listSessions({ agentId }).find(record =>
          record.externalId?.toLowerCase() === key && hasIdleClaudeHold(record))
        if (held) {
          await releaseClaude(held).catch((error: unknown) => {
            opts.logger.warn('查占用时放开 Claude 会话失败', { sessionId: held.id, error: errorMessage(error) })
          })
        }
        return readClaudeHolders(claude, nativeId)
      }).finally(() => holderReads.delete(key))
      holderReads.set(key, read)
      return answer(read)
    },
    async claudeConversation(nativeId, historyOpts) {
      const agentId = requireClaude()
      checkNativeId(nativeId)
      const info = await claudeInfo(nativeId)
      const [[conversation], messages] = await Promise.all([
        describeClaudeConversations(claude, [info], opts.store.listSessions({ agentId })),
        claude.sdk.getSessionMessages(nativeId, { includeSystemMessages: true }),
      ])
      return { conversation, ...historyEvents(info.sessionId, messages, historyOpts?.limit) }
    },
    async adoptClaudeConversation(nativeId, openedBy) {
      assertAccepting('a Claude conversation')
      const agentId = requireClaude()
      checkNativeId(nativeId)
      const existing = findClaudeBinding(agentId, nativeId)
      if (existing) return bindExisting(existing)
      const info = await claudeInfo(nativeId)
      if (!info.cwd) throw new TridentError('bad_request', '这条 Claude 对话没有工作目录。')
      const cwd = await checkWorkingDirectory(info.cwd)
      assertAccepting('a Claude conversation')
      // The SDK and directory checks yield; a concurrent adopter may already have published the binding.
      const concurrent = findClaudeBinding(agentId, nativeId)
      if (concurrent) return bindExisting(concurrent)
      const record = opts.store.createSession({
        id: newSessionId(), agentId, externalId: info.sessionId, cwd, title: conversationTitle(info),
        status: 'idle', model: null, effort: null, lastStopReason: null, error: null,
        tags: [...withOpener([], openedBy), CLAUDE_SHARED_TAG],
        access: 'workspace-write', hubTools: true, leadTaskId: null, resumeId: null,
      })
      publishCreated(record)
      return record
    },
    async openInClaudeDesktop(nativeId) {
      const agentId = requireClaude()
      checkNativeId(nativeId)
      assertAccepting('a Claude desktop handoff')
      return withClaudeAdmission(nativeId, async () => {
        const info = await claudeInfo(nativeId.toLowerCase())
        const binding = findClaudeBinding(agentId, info.sessionId)
        if (!binding || binding.status === 'closed') return openClaudeUrl(info.sessionId)
        const { url, opened } = await shareWithClaudeDesktop(binding.id)
        return { url, opened }
      })
    },
    async shareWithClaudeDesktop(sessionId) {
      assertAccepting('a Claude desktop handoff')
      requireClaude()
      const nativeId = externalIdFor(shareableClaudeSession(sessionId))
      return withClaudeAdmission(nativeId, async () => {
        if (!await claude.sdk.getSessionInfo(nativeId)) throw new TridentError('bad_request', '先聊一轮再交给桌面版。')
        return shareWithClaudeDesktop(sessionId)
      })
    },
    async parkPrompt(sessionId, text) {
      const record = editableParkedSession(sessionId)
      if (!isShared(record) || record.status === 'closed') {
        throw new TridentError('bad_request', '只能在尚未关闭的共享 Claude 会话里暂存消息。')
      }
      if (typeof text !== 'string' || !text.trim()) throw new TridentError('bad_request', '暂存消息不能为空。')
      return publishSessionUpdate(sessionId, { parkedPrompt: { text, parkedAt: Date.now(), error: null } })
    },
    async unparkPrompt(sessionId) {
      const record = editableParkedSession(sessionId)
      publishSessionUpdate(sessionId, { parkedPrompt: null })
      return { text: record.parkedPrompt?.text ?? null }
    },
    sendParkedPrompts,
    async createSession(agentId, createOpts, signal) {
      throwIfSessionCreateCancelled(signal)
      assertAccepting('a new session')
      const descriptor = adapter(agentId).descriptor
      assertSessionScope(createOpts)
      assertGeminiSessionOptions(descriptor, createOpts, supportsGeminiSandbox(descriptor))
      const tags = withoutSharedTag(createOpts.tags ?? [])
      const id = newSessionId()
      // Before the runtime starts or hears about the session: a refused
      // directory must never reach an agent, and nothing is recorded for it.
      // The agent is given, and the session records, the canonical path — the
      // one every later turn is checked against.
      const cwd = await waitForSessionCreateStep(checkWorkingDirectory(createOpts.cwd), signal)
      throwIfSessionCreateCancelled(signal)
      const agentAdapter = sessionAdapter({ id, cwd, agentId, tags,
        access: createOpts.access ?? 'workspace-write', hubTools: createOpts.hubTools ?? true })
      // Starting is shared by every session on an ACP adapter. The caller may
      // stop waiting, but its signal must not kill the process other callers use.
      let created: Awaited<ReturnType<AgentAdapter['createSession']>>
      try {
        await waitForSessionCreateStep(agentAdapter.start(), signal)
        throwIfSessionCreateCancelled(signal)
        created = await agentAdapter.createSession({ ...createOpts, cwd, tags }, signal)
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
      liveExternalIds.add(nativeKey(agentId, created.externalId))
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
        tags,
        access: createOpts.access ?? 'workspace-write',
        hubTools: createOpts.hubTools ?? true,
        leadTaskId: createOpts.leadTaskId ?? null,
        resumeId: null,
      })
      if (createOpts.title === undefined) pendingDefaultTitles.set(record.id, record.title)
      publishCreated(record)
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
        const started = await prompt(sessionId, text, waitOpts)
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
      const cancelledPromptId = currentPromptIds.get(sessionId)
      cancelPreparingPrompt(sessionId)
      // A session from before the restart has nothing running in this process.
      if (isLive(record) && record.status !== 'closed') await sessionAdapter(record).cancel(externalIdFor(record))
      // A replacement can start while the adapter acknowledges cancellation.
      const currentPromptId = currentPromptIds.get(sessionId)
      if (currentPromptId !== undefined && currentPromptId !== cancelledPromptId) return
      if (opts.store.getSession(sessionId)?.status !== 'closed') {
        publishSessionUpdate(sessionId, { status: 'idle' })
      }
    },
    async closeSession(sessionId) {
      await withSessionAdmission(sessionId, () => closeSession(sessionId))
    },

    async deleteSession(sessionId) {
      await withSessionAdmission(sessionId, async () => {
        // A session whose agent already died must still be removable.
        try {
          await closeSession(sessionId)
        } catch (error) {
          opts.logger.warn('删除会话前的关闭失败，继续删除记录', { sessionId, error: errorMessage(error) })
        }
        opts.store.deleteSession(sessionId)
        waitingParkedSessions.delete(sessionId)
        pendingDefaultTitles.delete(sessionId)
        stalledTurns.delete(sessionId)
        currentPromptIds.delete(sessionId)
        publishTransient({ kind: 'session.updated', sessionId, patch: { status: 'closed' } })
      })
    },
    async setModel(sessionId, model) {
      assertAccepting('a model change')
      await withSessionAdmission(sessionId, async () => {
        const record = session(sessionId)
        const agentAdapter = await settingsAdapter(record)
        if (agentAdapter) {
          await agentAdapter.setModel(externalIdFor(record), model)
          if (agentAdapter.descriptor.transport === 'antigravity-exec') return
        } else {
          const catalog = models(record.agentId)
          if (catalog && !catalog.some(option => option.value === model)) {
            throw new TridentError('bad_request', `Claude 当前的模型列表中没有「${model}」。`)
          }
        }
        const efforts = adapter(record.agentId).advertisedEfforts?.() ?? opts.store.getAgentEfforts(record.agentId)
        const selectedEffort = efforts?.find((option) => option.value === record.effort)
        const effortUnsupported = selectedEffort?.models !== undefined
          && !selectedEffort.models.includes(model)
        publishSessionUpdate(sessionId, effortUnsupported ? { model, effort: null } : { model })
      })
    },
    async setEffort(sessionId, effort) {
      assertAccepting('an effort change')
      await withSessionAdmission(sessionId, async () => {
        const record = session(sessionId)
        const agentAdapter = await settingsAdapter(record)
        if (agentAdapter) await agentAdapter.setEffort(externalIdFor(record), effort)
        publishSessionUpdate(sessionId, { effort })
      })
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
      const normalizedTags = normalizeSessionTags(withoutSharedTag(tags))
      if (record.tags.includes(CLAUDE_SHARED_TAG)) normalizedTags.push(CLAUDE_SHARED_TAG)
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
      await Promise.allSettled([...parkedAttempts.values(), ...claudeAdmissions.values(), ...claudeReleases.values()])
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
