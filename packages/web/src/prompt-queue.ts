import type { ServerMessage } from './api.js'

/**
 * When a queued follow-up prompt is sent.
 *
 * While a turn is running the composer can park one next prompt per session. It
 * is sent automatically only when that session's turn ends normally; an errored
 * or cancelled turn leaves it parked so the user decides. These decisions are
 * pure — the send itself happens at the WebSocket boundary, never in the reducer.
 */

/** Stop reasons after which a parked prompt must not be sent on its own. */
const heldStopReasons = new Set(['error', 'cancelled'])

/**
 * The parked prompt a live message should release, or null. `handled` holds the
 * keys of turn ends already acted on, so a repeated frame cannot send twice.
 */
export function queuedPromptToSend(
  message: ServerMessage,
  queued: Readonly<Record<string, string>>,
  handled: ReadonlySet<string>,
): { sessionId: string; text: string; key: string } | null {
  if (message.type !== 'event' || message.event.kind !== 'turn.end') return null
  const { sessionId, stopReason, seq } = message.event
  if (heldStopReasons.has(stopReason)) return null
  const text = queued[sessionId]
  if (text === undefined) return null
  const key = `${sessionId}:${seq}`
  if (handled.has(key)) return null
  return { sessionId, text, key }
}

/** Whether a parked prompt is waiting because the session's last turn did not end normally. */
export function queuedPromptHeld(
  status: string | undefined,
  lastStopReason: string | null | undefined,
  hasQueued: boolean,
): boolean {
  if (!hasQueued || status === 'running' || !lastStopReason) return false
  return heldStopReasons.has(lastStopReason)
}
