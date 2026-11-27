import { useSyncExternalStore } from 'react'
import type { ClaudeConversation, ClaudeConversationHistory, ClaudeDesktopOpen, ClaudeHolder, SessionRecord } from '@trident/protocol'
import { claudeApi } from './api.js'

/** One conversation's history as this page last read it. */
export type NativeHistory = {
  history: ClaudeConversationHistory | null
  /** When the request that produced `history` was sent (local clock); null before the first one. */
  loadedAt: number | null
  error: string | null
  loading: boolean
}

/**
 * The machine's Claude Code conversations (contract §11). Kept apart from the main store: none of it
 * comes from the hub's event stream, and only the Studio reads it.
 */
export type NativeState = {
  conversations: ClaudeConversation[] | null
  listError: string | null
  /** The conversation open read-only in the main pane; null when a Trident session is shown instead. */
  selected: string | null
  histories: Record<string, NativeHistory>
  /** Latest holder answer per native id, from a history read or a holder poll (newest request wins). */
  holders: Record<string, HolderAnswer>
}

/** One holder answer: who holds it, or why it could not be read; `seq` orders the requests. */
export type HolderAnswer = { seq: number } & ({ holders: ClaudeHolder[]; error: null } | { holders: null; error: string })

let state: NativeState = { conversations: null, listError: null, selected: null, histories: {}, holders: {} }
/** Increases with every request that can answer who holds a conversation. */
let holderSeq = 0
const holderReads = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
let listing: Promise<void> | null = null
const historyRequests = new Map<string, Promise<void>>()

const set = (patch: Partial<NativeState>): void => {
  state = { ...state, ...patch }
  for (const listener of [...listeners]) listener()
}
// An answer only lands when no later request has answered already.
const holdersPatch = (nativeId: string, answer: HolderAnswer): Partial<NativeState> =>
  (state.holders[nativeId]?.seq ?? 0) > answer.seq ? {} : { holders: { ...state.holders, [nativeId]: answer } }
const setHistory = (nativeId: string, patch: Partial<NativeHistory>, seq?: number): void => {
  const previous = state.histories[nativeId] ?? { history: null, loadedAt: null, error: null, loading: false }
  set({
    histories: { ...state.histories, [nativeId]: { ...previous, ...patch } },
    ...(patch.history && seq !== undefined ? holdersPatch(nativeId, { seq, holders: patch.history.conversation.holders, error: null }) : {}),
  })
}

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/**
 * Run `work` every `ms` while the page is visible, and once more whenever it becomes visible again.
 * A hidden window (or a second one left open) then costs the hub nothing. Returns the cleanup.
 */
export function pollWhileVisible(work: () => void, ms: number): () => void {
  const visible = (): boolean => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  const tick = (): void => {
    if (visible()) work()
  }
  const t = setInterval(tick, ms)
  document.addEventListener('visibilitychange', tick)
  return () => {
    clearInterval(t)
    document.removeEventListener('visibilitychange', tick)
  }
}

/** Current snapshot, for event handlers. */
export const getNativeState = (): NativeState => state

/** Subscribe a component to one slice; the selector must return a value already in the state (no fresh objects). */
export function useNative<T>(select: (s: NativeState) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => select(state),
  )
}

export const nativeActions = {
  /** Refresh the list; concurrent calls share one request. */
  loadConversations(): Promise<void> {
    listing ??= claudeApi
      .conversations()
      .then(
        (conversations) => set({ conversations, listError: null }),
        (cause: unknown) => set({ listError: message(cause) }),
      )
      .finally(() => {
        listing = null
      })
    return listing
  },
  select(nativeId: string | null): void {
    if (state.selected !== nativeId) set({ selected: nativeId })
  },
  /**
   * Re-read one conversation's history; concurrent calls for the same id share one request.
   * `fresh` waits for a request already in flight and then reads again, for a change that
   * request may have been sent too early to see.
   */
  loadHistory(nativeId: string, fresh = false): Promise<void> {
    const pending = historyRequests.get(nativeId)
    if (pending) return fresh ? pending.then(() => nativeActions.loadHistory(nativeId)) : pending
    const requestedAt = Date.now()
    const seq = ++holderSeq
    setHistory(nativeId, { loading: true })
    const request = claudeApi
      .conversation(nativeId)
      .then(
        (history) => setHistory(nativeId, { history, loadedAt: requestedAt, error: null, loading: false }, seq),
        // A failed read says nothing about holders either: it is an answer of "unknown".
        (cause: unknown) => set({
          histories: { ...state.histories, [nativeId]: { ...(state.histories[nativeId] ?? { history: null, loadedAt: null }), error: message(cause), loading: false } },
          ...holdersPatch(nativeId, { seq, holders: null, error: message(cause) }),
        }),
      )
      .finally(() => historyRequests.delete(nativeId))
    historyRequests.set(nativeId, request)
    return request
  },
  /** Re-read only who holds the conversation; a failure is an answer too (with its reason). */
  readHolders(nativeId: string): Promise<void> {
    // One read at a time per conversation: a slow hub is never asked again before it answered.
    const pending = holderReads.get(nativeId)
    if (pending) return pending
    const seq = ++holderSeq
    const read = claudeApi.holders(nativeId).then(
      (holders) => set(holdersPatch(nativeId, { seq, holders, error: null })),
      (cause: unknown) => set(holdersPatch(nativeId, { seq, holders: null, error: message(cause) })),
    ).finally(() => holderReads.delete(nativeId))
    holderReads.set(nativeId, read)
    return read
  },
  /** The newest request number, so a view can tell answers it asked for from older ones. */
  holderSeq(): number {
    return holderSeq
  },
  /** Bind the conversation to a Trident session (sharing mode) and return it. */
  async adopt(nativeId: string): Promise<SessionRecord> {
    const session = await claudeApi.adopt(nativeId)
    void nativeActions.loadConversations()
    return session
  },
  open(nativeId: string): Promise<ClaudeDesktopOpen> {
    return claudeApi.open(nativeId)
  },
  /** Hand a Trident Claude session to Claude Code desktop; it stays in Trident in sharing mode. */
  async share(sessionId: string): Promise<{ session: SessionRecord } & ClaudeDesktopOpen> {
    const result = await claudeApi.share(sessionId)
    void nativeActions.loadConversations()
    return result
  },
}
