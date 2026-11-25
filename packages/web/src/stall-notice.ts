import type { SessionStatus, StoredEvent } from '@trident/protocol'

/** What the transcript says about a turn that has gone quiet. */
export type StallNotice = {
  promptId: string
  /** Silence so far, counted on from the stall event to `now`. */
  idleMs: number
  /** The hub's guess at the cause for this agent, in the user's language. */
  hint: string | null
}

/**
 * The quiet-turn notice for one session, or null. It shows while the session is
 * running and its newest turn event is a `turn.stall`; `session.updated` only
 * changes metadata, so it does not make a quiet turn active again.
 *
 * `now` lets the silence keep counting between the hub's repeated stall events,
 * which are minutes apart; both clocks are this machine's, the hub being local.
 */
export function stallNotice(
  events: readonly StoredEvent[],
  status: SessionStatus | null | undefined,
  now: number,
): StallNotice | null {
  if (status !== 'running') return null
  const last = events.findLast((event) => event.kind !== 'session.updated')
  if (last === undefined || last.kind !== 'turn.stall') return null
  return {
    promptId: last.promptId,
    idleMs: last.idleMs + Math.max(0, now - last.ts),
    hint: last.hint,
  }
}

/** 「已经 3 分钟没有新动静」: whole minutes, or seconds for a hub set to warn sooner than that. */
export function stallNoticeText(notice: StallNotice): string {
  const minutes = Math.floor(notice.idleMs / 60_000)
  if (minutes >= 1) return `已经 ${minutes} 分钟没有新动静`
  return `已经 ${Math.max(1, Math.floor(notice.idleMs / 1_000))} 秒没有新动静`
}
