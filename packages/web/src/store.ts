import { useCallback, useRef, useSyncExternalStore } from 'react'
import type {
  PermissionOption,
  QuotaHold,
  SessionRecord,
  StoredEvent,
  TaskRecord,
  TaskStep,
} from '@trident/protocol'
import { api } from './api'
import { quotaHoldKey } from './studio/quota-holds.js'
import type { AgentRow, ServerMessage } from './api'
import type { CompareModels } from './compare-models.js'
import { readDrafts, writeDrafts } from './draft-storage.js'
import {
  MAX_PROMPT_IMAGES,
  imageUnsupportedReason,
  isUserImageMessage,
  prepareImageFiles,
  type DraftImage,
  type FileLike,
} from './prompt-images.js'
import { clearUnread, clearVisibleUnread, markUnread, shouldMarkUnread } from './unread.js'
import { mergeStepSnapshot, shouldReplaceTask, upsertStep } from './task-board.js'

/** A permission request awaiting a user decision. */
export type PendingPermission = {
  sessionId: string
  requestId: string
  title: string
  /** The protocol's own type: the four `kind`s are a closed set, and widening
      them to `string` here only pushed the narrowing problem into the UI. */
  options: PermissionOption[]
}

/** One agent's outcome in a compare: the session it got, and any error. */
export type CompareResult = { agentId: string; sessionId: string; error?: string }

/** One follow-up sent from a compare, in the order the user sent it. */
export type CompareFollowUp = { text: string; askedAt: number }

/**
 * A completed compare, persisted to localStorage so recent asks survive a
 * reload. `askedAt` is always a number here, unlike the in-memory draft whose
 * `askedAt` is null until a question has actually been sent.
 */
export type CompareHistoryEntry = {
  question: string
  askedAt: number
  cwd: string
  agentIds: string[]
  results: CompareResult[]
  models?: CompareModels
  followUps?: CompareFollowUp[]
}

type MessageEvent = Extract<StoredEvent, { kind: 'message' }>
type RetryPosition = {
  through: number
  pendingUser: MessageEvent | null
  turn: { promptId: string; question: MessageEvent } | null
  message: MessageEvent | null
}

/** Complete client-side state derived from REST snapshots and WebSocket events. */
export type State = {
  connection: 'connecting' | 'open' | 'closed'
  version: string
  /** Hub-supplied fallback working directory for the first session ever created. */
  cwdDefault: string
  agents: AgentRow[]
  sessions: SessionRecord[]
  selectedId: string | null
  /** Sessions that answered while not in front of the user; cleared on select/visibility/delete. */
  unread: ReadonlySet<string>
  /**
   * Sessions whose REST history has been loaded and merged into `events`. A live
   * event creates a session's entry in `events` on its own, so that entry existing
   * says nothing about whether the history before it has arrived.
   */
  historyLoaded: ReadonlySet<string>
  /** Session ids currently in front of the user, as reported by the active layout. */
  visibleSessionIds: string[]
  /** Recent events plus pinned user messages needed for the transcript. */
  events: Record<string, StoredEvent[]>
  /** Retry targets are independent of transcript eviction and empty after an unfilled event gap. */
  retryPositions: Record<string, RetryPosition>
  /** Assistant/thought text currently streaming, keyed by session. */
  streaming: Record<string, { assistant: string; thought: string }>
  permissions: PendingPermission[]
  /**
   * Unsent input per session.
   *
   * It lives here rather than inside the composer because the composer is not
   * one component any more: the single-column view and each of the three panes
   * mount their own, and switching layouts unmounts one and mounts another.
   * Component-local drafts vanished on that switch — the user had typed
   * something and it was simply gone.
   */
  drafts: Record<string, string>
  /** Unsent image attachments per session, kept in memory so layout/tab/session switches never drop or mix them. */
  draftImages: Record<string, DraftImage[]>
  /** Number of in-flight image read batches per session, used to block premature submission while files decode. */
  readingImages: Record<string, number>
  /** Latest attachment or composer error per session, isolated across conversations. */
  composerErrors: Record<string, string>
  /**
   * Sessions with a retry request in flight, keyed by session id.
   *
   * It lives in the store for the same reason drafts do: switching layouts
   * unmounts the transcript that started the retry, and component-local state
   * would vanish mid-request and let the button be pressed a second time.
   */
  retrying: Record<string, boolean>
  /** The last retry failure per session, shown only until that turn starts. */
  retryErrors: Record<string, string>
  /**
   * One parked follow-up prompt per session, sent when that session's turn ends
   * normally. Page-local on purpose: a reload drops it, and the composer says so.
   */
  queuedPrompts: Record<string, string>
  /** Why sending a released queued prompt failed, per session. */
  queueErrors: Record<string, string>
  /**
   * 最近一次对照提问。放在 store 而不是组件里，是因为切换布局会卸载
   * 对照视图——状态留在组件内就等于一切走就丢。
   */
  compare: {
    question: string
    askedAt: number | null
    cwd: string
    agentIds: string[]
    results: CompareResult[]
    models?: CompareModels
    followUps?: CompareFollowUp[]
  } | null
  /** Process-level log lines (sessionId === null), capped at 500. */
  systemLog: StoredEvent[]
  /**
   * Every task this page has heard of, by id: a REST list when the page opens or
   * reconnects, then each live `task.update`. Tasks belong to no session, so
   * none of this lives in `events`.
   */
  tasks: Record<string, TaskRecord>
  /** Quota holds shared across projects, keyed by member and model. */
  quotaHolds: Record<string, QuotaHold>
  /** Each task's timeline as far as this page knows it, in seq order. */
  taskSteps: Record<string, readonly TaskStep[]>
  /** Tasks whose whole timeline has been fetched, rather than only the steps seen live. */
  taskDetailLoaded: ReadonlySet<string>
  /** Whether the first task list has arrived. */
  tasksLoaded: boolean
  /** Why the last task list request failed; null once one succeeds. */
  tasksError: string | null
  /** The task open on the board, kept here so it survives a layout switch. */
  selectedTaskId: string | null
}

/**
 * Drops drafts whose session no longer exists.
 *
 * `removeSession` already clears the draft when *this* client deletes a session,
 * but a session can also vanish because another client deleted it — then the
 * only signal is a fresh session list, and without this the draft would sit in
 * memory forever.
 */
const pruneDrafts = (
  drafts: Record<string, string>,
  sessions: SessionRecord[],
): Record<string, string> => {
  const keys = Object.keys(drafts)
  if (keys.length === 0) return drafts
  const live = new Set(sessions.map((session) => session.id))
  if (keys.every((id) => live.has(id))) return drafts
  return Object.fromEntries(keys.filter((id) => live.has(id)).map((id) => [id, drafts[id]]))
}

/** Keep only entries for sessions that still exist; returns the same object when nothing goes. */
const pruneBySession = <T>(
  entries: Record<string, T>,
  sessions: SessionRecord[],
): Record<string, T> => {
  const keys = Object.keys(entries)
  if (keys.length === 0) return entries
  const live = new Set(sessions.map((session) => session.id))
  if (keys.every((id) => live.has(id))) return entries
  return Object.fromEntries(keys.filter((id) => live.has(id)).map((id) => [id, entries[id]]))
}

/**
 * Drop the ids of sessions that no longer exist from a per-session set (unread
 * markers, loaded histories); returns the same set when nothing goes.
 */
const pruneSessionIds = (ids: ReadonlySet<string>, sessions: SessionRecord[]): ReadonlySet<string> => {
  if (ids.size === 0) return ids
  const live = new Set(sessions.map((session) => session.id))
  if ([...ids].every((id) => live.has(id))) return ids
  return new Set([...ids].filter((id) => live.has(id)))
}

const maxSessionEvents = 2_000
const maxSystemLog = 500
const draftWriteDelay = 300
const listeners = new Set<() => void>()
const streamRoles = ['thought', 'assistant'] as const

type StreamRole = (typeof streamRoles)[number]
type TurnMessages = Record<StreamRole, boolean>

const turnMessages = new Map<string, TurnMessages>()
let retryHistoryGeneration = 0
type ImageReadQueue = {
  tail: Promise<void>
  controller: AbortController
  errors: string[]
}
const sessionImageQueues = new Map<string, ImageReadQueue>()
/**
 * Sessions removed during this page's life. A history request already on its way
 * when its session went must not write that session back into the store.
 */
const removedSessionIds = new Set<string>()

/**
 * Session lists are numbered in the order they were asked for; a hello counts as asked
 * for when it arrives. A refresh response is dropped only when a list asked for later
 * has already been applied — a later refresh that failed, or has not answered yet, does
 * not make it stale.
 */
let sessionsRequestCount = 0
let appliedSessionsRequest = 0
/** Sessions this page adopted, keyed to the request count at adoption: older lists predate them. */
const adoptedSessions = new Map<string, number>()

// A completed newer task request wins even when it failed, so an older result cannot
// clear the error or replace the records the board is already showing.
let tasksRequestCount = 0
let appliedTasksRequest = 0

let quotaHoldsRequestCount = 0
let appliedQuotaHoldsRequest = 0
// Remember clears as well as sets, including updates that leave state unchanged.
const pendingQuotaUpdates = new Set<Set<string>>()

const updateQuotaHold = (
  holds: Record<string, QuotaHold>,
  key: string,
  hold: QuotaHold | null,
): Record<string, QuotaHold> => {
  const current = Object.hasOwn(holds, key) ? holds[key] : undefined
  if (hold === null) {
    if (current === undefined) return holds
    const { [key]: _cleared, ...rest } = holds
    return rest
  }
  if (
    current &&
    current.agentId === hold.agentId &&
    current.model === hold.model &&
    current.kind === hold.kind &&
    current.until === hold.until &&
    current.source === hold.source &&
    current.reason === hold.reason &&
    current.taskId === hold.taskId &&
    current.setAt === hold.setAt &&
    current.strikes === hold.strikes
  ) return holds
  return { ...holds, [key]: hold }
}

const rememberRemovedSessions = (previous: SessionRecord[], next: SessionRecord[]): void => {
  const live = new Set(next.map((session) => session.id))
  for (const session of previous) {
    if (!live.has(session.id)) removedSessionIds.add(session.id)
  }
}
let draftWriteTimer: ReturnType<typeof setTimeout> | null = null
const changedDraftSessionIds = new Set<string>()

/** Build a fresh store snapshot, including drafts recovered from browser storage. */
export function createInitialState(): State {
  return {
    connection: 'connecting',
    version: '',
    cwdDefault: '',
    agents: [],
    sessions: [],
    selectedId: null,
    unread: new Set<string>(),
    historyLoaded: new Set<string>(),
    visibleSessionIds: [],
    events: {},
    retryPositions: {},
    streaming: {},
    permissions: [],
    drafts: readDrafts(),
    draftImages: {},
    readingImages: {},
    composerErrors: {},
    retrying: {},
    retryErrors: {},
    queuedPrompts: {},
    queueErrors: {},
    compare: null,
    systemLog: [],
    tasks: {},
    quotaHolds: {},
    taskSteps: {},
    taskDetailLoaded: new Set<string>(),
    tasksLoaded: false,
    tasksError: null,
    selectedTaskId: null,
  }
}

let state: State = createInitialState()

const scheduleDraftWrite = (changedSessionId?: string): void => {
  if (changedSessionId) changedDraftSessionIds.add(changedSessionId)
  if (draftWriteTimer !== null) clearTimeout(draftWriteTimer)
  draftWriteTimer = setTimeout(() => {
    draftWriteTimer = null
    flushDrafts()
  }, draftWriteDelay)
}

/** Write current drafts now, including before the page is discarded. */
export function flushDrafts(): void {
  if (draftWriteTimer !== null) {
    clearTimeout(draftWriteTimer)
    draftWriteTimer = null
  }
  const changed = new Set(changedDraftSessionIds)
  changedDraftSessionIds.clear()
  writeDrafts(state.drafts, changed)
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushDrafts)
}

const replaceState = (next: State): void => {
  if (Object.is(state, next)) return
  state = next
  for (const listener of [...listeners]) listener()
}

const appendCapped = <T>(items: T[], item: T, limit: number): T[] => {
  const next = [...items, item]
  return next.length > limit ? next.slice(next.length - limit) : next
}

/** The transcript keeps original images and the latest question visible even after a long turn. */
const capSessionEvents = (events: StoredEvent[], limit: number): StoredEvent[] => {
  if (events.length <= limit) return events
  const tailStart = events.length - limit
  const lastUserIndex = events.findLastIndex(
    (event) => event.kind === 'message' && event.role === 'user',
  )
  const pinned = events
    .slice(0, tailStart)
    .filter((event, index) => index === lastUserIndex || isUserImageMessage(event))
  return pinned.length === 0 ? events.slice(tailStart) : [...pinned, ...events.slice(tailStart)]
}

const appendSessionEvent = (
  events: StoredEvent[],
  event: StoredEvent,
  limit: number,
): StoredEvent[] => capSessionEvents([...events, event], limit)

const emptyRetryPosition: RetryPosition = { through: 0, pendingUser: null, turn: null, message: null }

const advanceRetryPosition = (previous = emptyRetryPosition, event: StoredEvent): RetryPosition => {
  if (event.seq <= previous.through) return previous
  const prior = event.seq === previous.through + 1 ? previous : emptyRetryPosition
  let { turn, message } = prior
  if (event.kind === 'turn.start') {
    // Only the immediately preceding user event is the hub's prompt. ACP also emits user chunks mid-turn.
    message = prior.pendingUser
    turn = message ? { promptId: event.promptId, question: message } : null
  } else if (event.kind === 'turn.end') {
    message = turn?.promptId === event.promptId ? turn.question : null
  }
  const pendingUser = event.kind === 'message' && event.role === 'user' ? event : null
  return { through: event.seq, pendingUser, turn, message }
}

const restoreRetryPosition = (
  previous: RetryPosition | undefined,
  loaded: StoredEvent[],
  merged: StoredEvent[],
): RetryPosition => {
  // A delayed snapshot may predate a confirmed live turn whose start has since left the transcript.
  if (previous?.message && previous.through > (loaded.at(-1)?.seq ?? 0)) return previous
  let position = emptyRetryPosition
  for (const [index, event] of merged.entries()) {
    // Synthesized transcript messages sort just before the stored turn.end with the same sequence.
    if (merged[index + 1]?.seq !== event.seq) position = advanceRetryPosition(position, event)
  }
  return position
}

const foldCommittedThoughtDeltas = (events: StoredEvent[]): StoredEvent[] => {
  const superseded = new Set<number>()
  let pending: number[] = []

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event.kind === 'turn.start' || event.kind === 'turn.end') {
      pending = []
    } else if (event.kind === 'message.delta' && event.role === 'thought') {
      pending.push(index)
    } else if (event.kind === 'message' && event.role === 'thought') {
      for (const pendingIndex of pending) superseded.add(pendingIndex)
      pending = []
    }
  }

  return superseded.size === 0
    ? events
    : events.filter((_event, index) => !superseded.has(index))
}

const foldCompletedStreams = (events: StoredEvent[]): StoredEvent[] => {
  const folded: StoredEvent[] = []
  let active = false
  let received: TurnMessages = { assistant: false, thought: false }
  let streaming = { assistant: '', thought: '' }

  const resetTurn = (): void => {
    received = { assistant: false, thought: false }
    streaming = { assistant: '', thought: '' }
  }

  for (const event of events) {
    if (event.kind === 'turn.start') {
      active = true
      resetTurn()
    } else if (event.kind === 'message.delta') {
      if (!active) {
        active = true
        resetTurn()
      }
      streaming[event.role] += event.text
    } else if (event.kind === 'message' && (event.role === 'assistant' || event.role === 'thought')) {
      if (!active) {
        active = true
        resetTurn()
      }
      received[event.role] = true
      streaming[event.role] = ''
    } else if (event.kind === 'turn.end') {
      if (active) {
        for (const role of streamRoles) {
          if (received[role] || streaming[role].length === 0) continue
          folded.push({
            kind: 'message',
            sessionId: event.sessionId,
            role,
            content: [{ type: 'text', text: streaming[role] }],
            seq: event.seq,
            ts: event.ts,
          })
        }
      }
      active = false
      resetTurn()
    }

    folded.push(event)
  }

  return foldCommittedThoughtDeltas(folded)
}

const mergeEventsBySeq = (loaded: StoredEvent[], current: StoredEvent[]): StoredEvent[] => {
  const merged = new Map<number, StoredEvent>()
  for (const event of loaded) merged.set(event.seq, event)

  const currentBySeq = new Map<number, StoredEvent[]>()
  for (const event of current) {
    currentBySeq.set(event.seq, [...(currentBySeq.get(event.seq) ?? []), event])
  }

  const synthesized: StoredEvent[] = []
  for (const [seq, events] of currentBySeq) {
    const hasTurnEnd = events.some((event) => event.kind === 'turn.end')
    const canonical = hasTurnEnd
      ? events.findLast((event) => event.kind !== 'message')
      : events.at(-1)
    if (canonical) merged.set(seq, canonical)

    // Client-synthesized messages intentionally share the closing turn's seq.
    if (hasTurnEnd) synthesized.push(...events.filter((event) => event.kind === 'message'))
  }

  const synthesizedSet = new Set(synthesized)
  return [...merged.values(), ...synthesized].sort((left, right) => {
    if (left.seq !== right.seq) return left.seq - right.seq
    if (synthesizedSet.has(left) === synthesizedSet.has(right)) return 0
    return synthesizedSet.has(left) ? -1 : 1
  })
}

const pendingPermissions = (sessionId: string, events: StoredEvent[]): PendingPermission[] => {
  const pending = new Map<string, PendingPermission>()
  for (const event of events) {
    if (event.kind === 'permission.request') {
      pending.set(event.requestId, {
        sessionId,
        requestId: event.requestId,
        title: event.title,
        options: event.options,
      })
    } else if (event.kind === 'permission.resolved') {
      pending.delete(event.requestId)
    }
  }
  return [...pending.values()]
}

const restoreTurnState = (
  sessionId: string,
  events: StoredEvent[],
): { assistant: string; thought: string } => {
  const turnStart = events.findLastIndex((event) => event.kind === 'turn.start')
  const turnEnd = events.findLastIndex((event) => event.kind === 'turn.end')
  if (turnStart <= turnEnd) {
    turnMessages.delete(sessionId)
    return { assistant: '', thought: '' }
  }

  const received: TurnMessages = { assistant: false, thought: false }
  const streaming = { assistant: '', thought: '' }
  for (const event of events.slice(turnStart + 1)) {
    if (event.kind === 'message.delta') {
      streaming[event.role] += event.text
    } else if (
      event.kind === 'message' &&
      (event.role === 'assistant' || event.role === 'thought')
    ) {
      received[event.role] = true
      streaming[event.role] = ''
    }
  }
  turnMessages.set(sessionId, received)
  return streaming
}

const upsertSession = (sessions: SessionRecord[], session: SessionRecord): SessionRecord[] => {
  const index = sessions.findIndex((candidate) => candidate.id === session.id)
  if (index === -1) return [...sessions, session]
  return sessions.map((candidate, candidateIndex) => (candidateIndex === index ? session : candidate))
}

const sameSessionIds = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

/** Return the current immutable store snapshot. */
export function getState(): State {
  return state
}

/** Subscribe to top-level state replacements. */
export function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Select a stable slice of the store with React's external-store primitive. */
export function useStore<T>(select: (s: State) => T): T {
  const selectorRef = useRef(select)
  const selectionRef = useRef<{ source: State; selected: T } | null>(null)
  selectorRef.current = select

  const getSelectedSnapshot = useCallback((): T => {
    const source = getState()
    const previous = selectionRef.current
    if (previous?.source === source) return previous.selected

    const selected = selectorRef.current(source)
    if (previous && Object.is(previous.selected, selected)) {
      previous.source = source
      return previous.selected
    }

    selectionRef.current = { source, selected }
    return selected
  }, [])

  return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot)
}

/** Mutations and async refreshes exposed to the web UI. */
export const actions: {
  applyMessage(m: ServerMessage): void
  setConnection(s: State['connection']): void
  select(id: string | null): void
  /**
   * Records which sessions the active layout shows right now, and clears the
   * unread marker for each of them. Components own the list (single selection,
   * the three panes, or the compare result columns) and report it here.
   */
  setVisibleSessionIds(ids: string[]): void
  /**
   * Drop every trace of a deleted session. Removing only the list row would
   * leave its events, streaming buffer, pending permissions and possibly
   * `selectedId` pointing at something that no longer exists.
   */
  removeSession(id: string): void
  /**
   * Adds a record the hub just returned (e.g. from creating the session), or fills in its tags.
   * The `session.created` event carries no tags, so without this a fresh session can briefly
   * look like someone else's and land in the roster's folded list.
   */
  adoptSession(session: SessionRecord): void
  /** Records unsent input for a session; an empty string forgets it. */
  setDraft(sessionId: string, text: string): void
  /** Validate and attach files to one session sequentially so concurrent drops/pastes preserve order and cap. */
  attachDraftFiles(
    sessionId: string,
    files: readonly FileLike[],
    opts: { closed?: boolean; acceptsImages: boolean; agentName: string; readTimeoutMs?: number },
  ): Promise<void>
  /** Remove a single attached draft image by id while keeping remaining attachments in order. */
  removeDraftImage(sessionId: string, imageId: string): void
  /** Remove only the draft image ids that were sent, leaving any newer attachments intact. */
  removeDraftImages(sessionId: string, imageIds: readonly string[]): void
  /** Record, or clear with null, the latest composer/attachment error for a session. */
  setComposerError(sessionId: string, message: string | null): void
  /**
   * Mark a session's retry as in flight and clear its previous failure.
   *
   * Returns false when a retry is already running for that session, so a second
   * click that slips past the disabled button cannot send the prompt twice.
   */
  startRetry(sessionId: string): boolean
  /** Record the message a session's retry failed with. */
  setRetryError(sessionId: string, message: string): void
  /** Clear the in-flight marker once a retry request has settled. */
  finishRetry(sessionId: string): void
  /** Park a follow-up prompt for a session, replacing any prompt already parked there. */
  queuePrompt(sessionId: string, text: string): void
  /** Forget a session's parked prompt. */
  dropQueuedPrompt(sessionId: string): void
  /** Record, or clear with null, why sending a session's parked prompt failed. */
  setQueueError(sessionId: string, message: string | null): void
  /** Persist or clear the latest comparison across layout remounts. */
  setCompare(next: State['compare']): void
  loadEvents(sessionId: string): Promise<void>
  refreshAgents(): Promise<void>
  refreshSessions(): Promise<void>
  /** Fetch the task list and fold it in; a record a live event already moved past is kept. */
  refreshTasks(): Promise<void>
  /** Replace quota holds from REST while preserving updates received in flight. */
  refreshQuotaHolds(): Promise<void>
  /** Clear a member's hold and immediately remove it after the hub confirms. */
  clearQuotaHold(agentId: string, model?: string | null): Promise<void>
  /** Fetch one task's whole timeline and fold it into what live events delivered. */
  loadTask(taskId: string): Promise<void>
  /** Open a task on the board, or close it with null. */
  selectTask(taskId: string | null): void
} = {
  applyMessage: (message) => {
    if (message.type === 'pong') return
    if (message.type === 'hello') {
      appliedSessionsRequest = ++sessionsRequestCount
      rememberRemovedSessions(state.sessions, message.sessions)
      const previousDrafts = state.drafts
      const drafts = pruneDrafts(previousDrafts, message.sessions)
      replaceState({
        ...state,
        version: message.version,
        cwdDefault: message.cwdDefault ?? state.cwdDefault,
        agents: message.agents,
        sessions: message.sessions,
        drafts,
        draftImages: pruneBySession(state.draftImages, message.sessions),
        retryPositions: pruneBySession(state.retryPositions, message.sessions),
        readingImages: pruneBySession(state.readingImages, message.sessions),
        composerErrors: pruneBySession(state.composerErrors, message.sessions),
        // Another client may have deleted sessions while this one was away; their
        // retry and unread state would otherwise linger forever.
        retrying: pruneBySession(state.retrying, message.sessions),
        retryErrors: pruneBySession(state.retryErrors, message.sessions),
        queuedPrompts: pruneBySession(state.queuedPrompts, message.sessions),
        queueErrors: pruneBySession(state.queueErrors, message.sessions),
        unread: pruneSessionIds(state.unread, message.sessions),
        historyLoaded: pruneSessionIds(state.historyLoaded, message.sessions),
      })
      if (drafts !== previousDrafts) flushDrafts()
      return
    }

    const event = message.event
    if (
      event.kind === 'session.updated' &&
      !state.sessions.some((session) => session.id === event.sessionId)
    ) {
      return
    }

    let next = state
    const sessionId = 'sessionId' in event ? event.sessionId : undefined

    // `relay` and `pipeline.update` name no session at all — they are about the
    // hub, not one conversation. Treating "no sessionId key" the same as an
    // explicit null keeps them out of the floor: before this, they matched
    // neither branch and were dropped, which silently emptied the Flow view's
    // recent-actions list and its relay animation.
    // Quota snapshots live in their own table so duplicate updates remain true no-ops.
    if (event.kind !== 'quota.update' && (sessionId === null || sessionId === undefined)) {
      next = { ...next, systemLog: appendCapped(next.systemLog, event, maxSystemLog) }
    } else if (typeof sessionId === 'string') {
      next = {
        ...next,
        retryPositions: {
          ...next.retryPositions,
          [sessionId]: advanceRetryPosition(next.retryPositions[sessionId], event),
        },
        events: {
          ...next.events,
          [sessionId]: appendSessionEvent(next.events[sessionId] ?? [], event, maxSessionEvents),
        },
      }
    }

    switch (event.kind) {
      case 'quota.update': {
        for (const updated of pendingQuotaUpdates) updated.add(quotaHoldKey(event.agentId, event.model))
        const quotaHolds = updateQuotaHold(next.quotaHolds, quotaHoldKey(event.agentId, event.model), event.hold)
        if (quotaHolds !== next.quotaHolds) next = { ...next, quotaHolds }
        break
      }
      case 'turn.start':
        turnMessages.set(event.sessionId, { assistant: false, thought: false })
        break
      case 'message.delta': {
        const current = next.streaming[event.sessionId] ?? { assistant: '', thought: '' }
        next = {
          ...next,
          streaming: {
            ...next.streaming,
            [event.sessionId]: { ...current, [event.role]: current[event.role] + event.text },
          },
        }
        break
      }
      case 'message': {
        if (event.role === 'assistant' || event.role === 'thought') {
          const received = turnMessages.get(event.sessionId) ?? {
            assistant: false,
            thought: false,
          }
          turnMessages.set(event.sessionId, { ...received, [event.role]: true })
          const current = next.streaming[event.sessionId] ?? { assistant: '', thought: '' }
          next = {
            ...next,
            events: event.role === 'thought'
              ? {
                  ...next.events,
                  [event.sessionId]: foldCommittedThoughtDeltas(next.events[event.sessionId] ?? []),
                }
              : next.events,
            streaming: {
              ...next.streaming,
              [event.sessionId]: { ...current, [event.role]: '' },
            },
          }
        }
        break
      }
      case 'turn.end': {
        const current = next.streaming[event.sessionId] ?? { assistant: '', thought: '' }
        const received = turnMessages.get(event.sessionId) ?? { assistant: false, thought: false }
        const synthesized: StoredEvent[] = []
        for (const role of streamRoles) {
          if (received[role] || current[role].length === 0) continue
          synthesized.push({
            kind: 'message',
            sessionId: event.sessionId,
            role,
            content: [{ type: 'text', text: current[role] }],
            seq: event.seq,
            ts: event.ts,
          })
        }

        let events = next.events[event.sessionId] ?? []
        if (synthesized.length > 0) {
          events = capSessionEvents(
            foldCommittedThoughtDeltas([
              ...events.slice(0, -1),
              ...synthesized,
              event,
            ]),
            maxSessionEvents,
          )
        }

        turnMessages.delete(event.sessionId)
        next = {
          ...next,
          events: synthesized.length > 0
            ? { ...next.events, [event.sessionId]: events }
            : next.events,
          streaming: {
            ...next.streaming,
            [event.sessionId]: { assistant: '', thought: '' },
          },
          unread: shouldMarkUnread(event.stopReason, next.visibleSessionIds, event.sessionId)
            ? markUnread(next.unread, event.sessionId)
            : next.unread,
        }
        break
      }
      case 'permission.request':
        next = {
          ...next,
          permissions: [
            ...next.permissions.filter(
              (permission) =>
                permission.sessionId !== event.sessionId || permission.requestId !== event.requestId,
            ),
            {
              sessionId: event.sessionId,
              requestId: event.requestId,
              title: event.title,
              options: event.options,
            },
          ],
        }
        break
      case 'permission.resolved':
        next = {
          ...next,
          permissions: next.permissions.filter(
            (permission) =>
              permission.sessionId !== event.sessionId || permission.requestId !== event.requestId,
          ),
        }
        break
      case 'session.created': {
        const existing = next.sessions.find((session) => session.id === event.sessionId)
        const created: SessionRecord = existing
          ? {
              ...existing,
              agentId: event.agentId,
              cwd: event.cwd,
              title: event.title,
              updatedAt: event.ts,
            }
          : {
              id: event.sessionId,
              agentId: event.agentId,
              externalId: null,
              cwd: event.cwd,
              title: event.title,
              status: 'idle',
              model: null,
              createdAt: event.ts,
              updatedAt: event.ts,
              lastStopReason: null,
              error: null,
              tags: [],
            }
        next = { ...next, sessions: upsertSession(next.sessions, created) }
        break
      }
      case 'session.updated': {
        const existing = next.sessions.find((session) => session.id === event.sessionId)
        if (!existing) break
        const updated: SessionRecord = {
          ...existing,
          ...event.patch,
          ...(event.patch.status === 'running' ? { error: null } : {}),
          id: event.sessionId,
          updatedAt: event.patch.updatedAt ?? event.ts,
        }
        const compare = event.patch.status === 'running' && next.compare
          ? {
              ...next.compare,
              results: next.compare.results.map((result) =>
                result.sessionId === event.sessionId && result.error !== undefined
                  ? { agentId: result.agentId, sessionId: result.sessionId }
                  : result,
              ),
            }
          : next.compare
        // A running session means the retry was accepted, so its failure note is
        // stale. Other sessions' retry errors are left alone.
        let retryErrors = next.retryErrors
        if (event.patch.status === 'running' && retryErrors[event.sessionId] !== undefined) {
          const { [event.sessionId]: _started, ...rest } = retryErrors
          retryErrors = rest
        }
        next = { ...next, sessions: upsertSession(next.sessions, updated), compare, retryErrors }
        break
      }
      case 'agent.health':
        next = {
          ...next,
          agents: next.agents.map((row) =>
            row.descriptor.id === event.health.id ? { ...row, health: event.health } : row,
          ),
        }
        break
      case 'task.update':
        if (shouldReplaceTask(next.tasks[event.taskId], event.task, true)) {
          next = { ...next, tasks: { ...next.tasks, [event.taskId]: event.task } }
        }
        break
      case 'task.step': {
        const current = next.taskSteps[event.taskId] ?? []
        const steps = upsertStep(current, event.step)
        if (steps !== current) next = { ...next, taskSteps: { ...next.taskSteps, [event.taskId]: steps } }
        break
      }
    }

    replaceState(next)
  },
  setConnection: (connection) => {
    if (state.connection === connection) return
    if (connection === 'closed') {
      retryHistoryGeneration += 1
      replaceState({ ...state, connection, retryPositions: {} })
      return
    }
    replaceState({ ...state, connection })
  },
  select: (selectedId) => {
    const current = getState()
    const unread =
      selectedId !== null && current.unread.has(selectedId)
        ? clearUnread(current.unread, selectedId)
        : current.unread
    if (current.selectedId === selectedId && current.unread === unread) return
    replaceState({ ...current, selectedId, unread })
  },

  setVisibleSessionIds: (ids) => {
    const current = getState()
    if (sameSessionIds(current.visibleSessionIds, ids)) return
    replaceState({
      ...current,
      visibleSessionIds: ids,
      unread: clearVisibleUnread(current.unread, ids),
    })
  },

  adoptSession: (session) => {
    const existing = state.sessions.find((candidate) => candidate.id === session.id)
    // Live events may already have moved the record on (model, status); only fill what the event lacked.
    const adopted = existing ? { ...existing, tags: existing.tags.length > 0 ? existing.tags : session.tags } : session
    // A list asked for before this record existed would drop it, and the selection with it.
    adoptedSessions.set(session.id, ++sessionsRequestCount)
    replaceState({ ...state, sessions: upsertSession(state.sessions, adopted) })
  },
  removeSession: (id) => {
    turnMessages.delete(id)
    const imageQueue = sessionImageQueues.get(id)
    sessionImageQueues.delete(id)
    imageQueue?.controller.abort()
    removedSessionIds.add(id)
    const state = getState()
    const { [id]: _events, ...events } = state.events
    const { [id]: _retryPosition, ...retryPositions } = state.retryPositions
    const { [id]: _streaming, ...streaming } = state.streaming
    const { [id]: _draft, ...drafts } = state.drafts
    const { [id]: _draftImages, ...draftImages } = state.draftImages
    const { [id]: _readingImages, ...readingImages } = state.readingImages
    const { [id]: _composerError, ...composerErrors } = state.composerErrors
    const { [id]: _retrying, ...retrying } = state.retrying
    const { [id]: _retryError, ...retryErrors } = state.retryErrors
    const { [id]: _queued, ...queuedPrompts } = state.queuedPrompts
    const { [id]: _queueError, ...queueErrors } = state.queueErrors
    const unread = state.unread.has(id) ? clearUnread(state.unread, id) : state.unread
    const historyLoaded = state.historyLoaded.has(id)
      ? new Set([...state.historyLoaded].filter((loaded) => loaded !== id))
      : state.historyLoaded
    replaceState({
      ...state,
      sessions: state.sessions.filter((session) => session.id !== id),
      events,
      retryPositions,
      streaming,
      permissions: state.permissions.filter((permission) => permission.sessionId !== id),
      drafts,
      draftImages,
      readingImages,
      composerErrors,
      retrying,
      retryErrors,
      queuedPrompts,
      queueErrors,
      selectedId: state.selectedId === id ? null : state.selectedId,
      unread,
      historyLoaded,
    })
    if (state.drafts[id] !== undefined) flushDrafts()
  },

  setDraft: (sessionId, text) => {
    const current = getState()
    if ((current.drafts[sessionId] ?? '') === text) return
    if (text.length === 0) {
      const { [sessionId]: _gone, ...drafts } = current.drafts
      replaceState({ ...current, drafts })
      flushDrafts()
      return
    }
    replaceState({ ...current, drafts: { ...current.drafts, [sessionId]: text } })
    scheduleDraftWrite(sessionId)
  },
  attachDraftFiles: async (sessionId, files, opts) => {
    if (files.length === 0) return
    if (removedSessionIds.has(sessionId) && !state.sessions.some((session) => session.id === sessionId)) return
    if (opts.closed) {
      actions.setComposerError(sessionId, '这个会话已经关闭')
      return
    }
    if (!opts.acceptsImages) {
      actions.setComposerError(sessionId, imageUnsupportedReason(opts.agentName))
      return
    }

    const activeQueue = sessionImageQueues.get(sessionId)
    const queue: ImageReadQueue = activeQueue ?? {
      tail: Promise.resolve(),
      controller: new AbortController(),
      errors: [],
    }
    const { signal } = queue.controller
    const run = queue.tail
      .catch(() => undefined)
      .then(async () => {
        if (signal.aborted) return
        if (removedSessionIds.has(sessionId) && !state.sessions.some((session) => session.id === sessionId)) return

        const existingCount = (getState().draftImages[sessionId] ?? []).length
        const result = await prepareImageFiles(files, {
          existingCount,
          signal,
          readTimeoutMs: opts.readTimeoutMs,
        })
        if (result.status === 'cancelled' || signal.aborted) return
        const { accepted, errors } = result
        if (removedSessionIds.has(sessionId) && !state.sessions.some((session) => session.id === sessionId)) return

        const current = getState()
        const existing = current.draftImages[sessionId] ?? []
        const available = Math.max(0, MAX_PROMPT_IMAGES - existing.length)
        const kept = accepted.slice(0, available)
        const overflow = accepted
          .slice(available)
          .map((image) => `「${image.name}」超出数量限制（每条消息最多 ${MAX_PROMPT_IMAGES} 张图片）`)
        queue.errors = queue.errors.concat(errors, overflow)

        const nextDraftImages =
          kept.length > 0
            ? { ...current.draftImages, [sessionId]: [...existing, ...kept] }
            : current.draftImages
        const nextComposerErrors =
          queue.errors.length > 0
            ? { ...current.composerErrors, [sessionId]: queue.errors.join('；') }
            : current.composerErrors

        if (nextDraftImages !== current.draftImages || nextComposerErrors !== current.composerErrors) {
          replaceState({
            ...current,
            draftImages: nextDraftImages,
            composerErrors: nextComposerErrors,
          })
        }
      })
      .catch(() => {
        // Cancelled reads on session removal settle silently.
      })
      .finally(() => {
        if (sessionImageQueues.get(sessionId) !== queue) return
        const current = getState()
        const remaining = (current.readingImages[sessionId] ?? 1) - 1
        if (remaining <= 0) {
          sessionImageQueues.delete(sessionId)
          if (current.readingImages[sessionId] !== undefined) {
            const { [sessionId]: _done, ...readingImages } = current.readingImages
            replaceState({ ...current, readingImages })
          }
        } else {
          replaceState({
            ...current,
            readingImages: { ...current.readingImages, [sessionId]: remaining },
          })
        }
      })

    queue.tail = run
    sessionImageQueues.set(sessionId, queue)
    if (!activeQueue) actions.setComposerError(sessionId, null)
    const beforeQueue = getState()
    replaceState({
      ...beforeQueue,
      readingImages: {
        ...beforeQueue.readingImages,
        [sessionId]: (beforeQueue.readingImages[sessionId] ?? 0) + 1,
      },
    })
    await run
  },
  removeDraftImage: (sessionId, imageId) => {
    const current = getState()
    const existing = current.draftImages[sessionId]
    if (!existing) return
    const filtered = existing.filter((image) => image.id !== imageId)
    if (filtered.length === existing.length) return
    if (filtered.length === 0) {
      const { [sessionId]: _empty, ...draftImages } = current.draftImages
      replaceState({ ...current, draftImages })
      return
    }
    replaceState({ ...current, draftImages: { ...current.draftImages, [sessionId]: filtered } })
  },
  removeDraftImages: (sessionId, imageIds) => {
    if (imageIds.length === 0) return
    const current = getState()
    const existing = current.draftImages[sessionId]
    if (!existing) return
    const removeSet = new Set(imageIds)
    const filtered = existing.filter((image) => !removeSet.has(image.id))
    if (filtered.length === existing.length) return
    if (filtered.length === 0) {
      const { [sessionId]: _empty, ...draftImages } = current.draftImages
      replaceState({ ...current, draftImages })
      return
    }
    replaceState({ ...current, draftImages: { ...current.draftImages, [sessionId]: filtered } })
  },
  setComposerError: (sessionId, message) => {
    const current = getState()
    if (message === null) {
      if (current.composerErrors[sessionId] === undefined) return
      const { [sessionId]: _cleared, ...composerErrors } = current.composerErrors
      replaceState({ ...current, composerErrors })
      return
    }
    if (removedSessionIds.has(sessionId) && !current.sessions.some((session) => session.id === sessionId)) return
    if (current.composerErrors[sessionId] === message) return
    replaceState({
      ...current,
      composerErrors: { ...current.composerErrors, [sessionId]: message },
    })
  },
  queuePrompt: (sessionId, text) => {
    const current = getState()
    if (current.queuedPrompts[sessionId] === text) return
    replaceState({ ...current, queuedPrompts: { ...current.queuedPrompts, [sessionId]: text } })
  },
  dropQueuedPrompt: (sessionId) => {
    const current = getState()
    if (current.queuedPrompts[sessionId] === undefined) return
    const { [sessionId]: _dropped, ...queuedPrompts } = current.queuedPrompts
    replaceState({ ...current, queuedPrompts })
  },
  setQueueError: (sessionId, message) => {
    const current = getState()
    if (message === null) {
      if (current.queueErrors[sessionId] === undefined) return
      const { [sessionId]: _cleared, ...queueErrors } = current.queueErrors
      replaceState({ ...current, queueErrors })
      return
    }
    // A send that fails after its session was deleted must not write the session back.
    if (!current.sessions.some((session) => session.id === sessionId)) return
    if (current.queueErrors[sessionId] === message) return
    replaceState({ ...current, queueErrors: { ...current.queueErrors, [sessionId]: message } })
  },
  startRetry: (sessionId) => {
    const current = getState()
    if (current.retrying[sessionId]) return false
    // A new attempt makes the previous failure stale even before it settles.
    const { [sessionId]: _stale, ...retryErrors } = current.retryErrors
    replaceState({
      ...current,
      retrying: { ...current.retrying, [sessionId]: true },
      retryErrors,
    })
    return true
  },
  setRetryError: (sessionId, message) => {
    const current = getState()
    // A retry that settles after its session was deleted must not write that
    // session back into the store.
    if (!current.sessions.some((session) => session.id === sessionId)) return
    if (current.retryErrors[sessionId] === message) return
    replaceState({
      ...current,
      retryErrors: { ...current.retryErrors, [sessionId]: message },
    })
  },
  finishRetry: (sessionId) => {
    const current = getState()
    if (!current.retrying[sessionId]) return
    const { [sessionId]: _settled, ...retrying } = current.retrying
    replaceState({ ...current, retrying })
  },
  setCompare: (compare) => {
    const current = getState()
    if (Object.is(current.compare, compare)) return
    replaceState({ ...current, compare })
  },
  loadEvents: async (sessionId) => {
    const generation = retryHistoryGeneration
    // After a disconnect only a snapshot requested on the new connection can identify missed prompts.
    const canRestoreRetry = generation === 0 || state.connection === 'open'
    const loaded = await api.events(sessionId)
    // Deleted, or dropped by a newer snapshot, while this request was in flight: writing
    // its history back would resurrect a session that is gone. A session the current list
    // shows is not gone, whatever an earlier list said.
    if (removedSessionIds.has(sessionId) && !state.sessions.some((session) => session.id === sessionId)) return
    const current = state
    const ordered = mergeEventsBySeq(loaded, current.events[sessionId] ?? [])
    const merged = foldCompletedStreams(ordered)
    const rebuiltPermissions = pendingPermissions(sessionId, merged)
    const capped = capSessionEvents(merged, maxSessionEvents)
    const streaming = restoreTurnState(sessionId, merged)
    replaceState({
      ...current,
      events: { ...current.events, [sessionId]: capped },
      retryPositions: canRestoreRetry && generation === retryHistoryGeneration
        ? { ...current.retryPositions, [sessionId]: restoreRetryPosition(current.retryPositions[sessionId], loaded, ordered) }
        : current.retryPositions,
      historyLoaded: current.historyLoaded.has(sessionId)
        ? current.historyLoaded
        : new Set([...current.historyLoaded, sessionId]),
      streaming: { ...current.streaming, [sessionId]: streaming },
      permissions: [
        ...current.permissions.filter((permission) => permission.sessionId !== sessionId),
        ...rebuiltPermissions,
      ],
    })
  },
  refreshAgents: async () => {
    const agents = await api.agents()
    replaceState({ ...state, agents })
  },
  refreshSessions: async () => {
    const request = ++sessionsRequestCount
    const listed = await api.sessions()
    // A list asked for later (another refresh, or a hello) has already been applied.
    if (request < appliedSessionsRequest) return
    appliedSessionsRequest = request
    // Everything else in this list applies; a session adopted after it was asked for is kept.
    const sessions = [...listed, ...state.sessions.filter((session) =>
      (adoptedSessions.get(session.id) ?? 0) > request && !listed.some((item) => item.id === session.id))]
    for (const [id, at] of adoptedSessions) {
      if (at < request) adoptedSessions.delete(id)
    }
    rememberRemovedSessions(state.sessions, sessions)
    const previousDrafts = state.drafts
    const drafts = pruneDrafts(previousDrafts, sessions)
    replaceState({
      ...state,
      sessions,
      drafts,
      draftImages: pruneBySession(state.draftImages, sessions),
      retryPositions: pruneBySession(state.retryPositions, sessions),
      readingImages: pruneBySession(state.readingImages, sessions),
      composerErrors: pruneBySession(state.composerErrors, sessions),
      retrying: pruneBySession(state.retrying, sessions),
      retryErrors: pruneBySession(state.retryErrors, sessions),
      queuedPrompts: pruneBySession(state.queuedPrompts, sessions),
      queueErrors: pruneBySession(state.queueErrors, sessions),
      unread: pruneSessionIds(state.unread, sessions),
      historyLoaded: pruneSessionIds(state.historyLoaded, sessions),
    })
    if (drafts !== previousDrafts) flushDrafts()
  },
  refreshTasks: async () => {
    const request = ++tasksRequestCount
    let listed: TaskRecord[]
    try {
      listed = await api.listTasks({ limit: 500 })
    } catch (cause) {
      if (request < appliedTasksRequest) return
      appliedTasksRequest = request
      const message = cause instanceof Error ? cause.message : String(cause)
      if (state.tasksError !== message) replaceState({ ...state, tasksError: message })
      throw cause
    }
    if (request < appliedTasksRequest) return
    appliedTasksRequest = request
    // Read after the await: live events may have moved records on while the list was in flight.
    const current = state
    let tasks = current.tasks
    for (const task of listed) {
      if (!shouldReplaceTask(tasks[task.id], task, false)) continue
      if (tasks === current.tasks) tasks = { ...current.tasks }
      tasks[task.id] = task
    }
    replaceState({ ...current, tasks, tasksLoaded: true, tasksError: null })
  },
  refreshQuotaHolds: async () => {
    const request = ++quotaHoldsRequestCount
    const updated = new Set<string>()
    pendingQuotaUpdates.add(updated)
    try {
      const listed = await api.quotaHolds()
      if (request < appliedQuotaHoldsRequest) return
      appliedQuotaHoldsRequest = request
      const quotaHolds = Object.fromEntries(listed.filter((hold) => !updated.has(JSON.stringify([hold.agentId])))
        .map((hold) => [quotaHoldKey(hold.agentId, hold.model), hold]))
      for (const key of updated) {
        if (Object.hasOwn(state.quotaHolds, key)) quotaHolds[key] = state.quotaHolds[key]
        else delete quotaHolds[key]
      }
      replaceState({ ...state, quotaHolds })
    } catch (cause) {
      appliedQuotaHoldsRequest = Math.max(appliedQuotaHoldsRequest, request)
      throw cause
    } finally {
      pendingQuotaUpdates.delete(updated)
    }
  },
  clearQuotaHold: async (agentId, model) => {
    await api.clearQuotaHold(agentId, model)
    if (model === undefined) {
      // A member tombstone covers model keys only present in an in-flight REST snapshot.
      const keys = Object.keys(state.quotaHolds).filter((key) => state.quotaHolds[key].agentId === agentId)
      for (const updated of pendingQuotaUpdates) {
        updated.add(JSON.stringify([agentId]))
        for (const key of keys) updated.add(key)
      }
      let quotaHolds = state.quotaHolds
      for (const key of keys) quotaHolds = updateQuotaHold(quotaHolds, key, null)
      if (quotaHolds !== state.quotaHolds) replaceState({ ...state, quotaHolds })
      return
    }
    const key = quotaHoldKey(agentId, model)
    for (const updated of pendingQuotaUpdates) updated.add(key)
    const quotaHolds = updateQuotaHold(state.quotaHolds, key, null)
    if (quotaHolds !== state.quotaHolds) replaceState({ ...state, quotaHolds })
  },
  loadTask: async (taskId) => {
    const { steps, ...record } = await api.getTask(taskId)
    const current = state
    replaceState({
      ...current,
      tasks: shouldReplaceTask(current.tasks[taskId], record, false)
        ? { ...current.tasks, [taskId]: record }
        : current.tasks,
      taskSteps: { ...current.taskSteps, [taskId]: mergeStepSnapshot(current.taskSteps[taskId], steps) },
      taskDetailLoaded: current.taskDetailLoaded.has(taskId)
        ? current.taskDetailLoaded
        : new Set([...current.taskDetailLoaded, taskId]),
    })
  },
  selectTask: (selectedTaskId) => {
    if (state.selectedTaskId === selectedTaskId) return
    replaceState({ ...state, selectedTaskId })
  },
}
