import type { ServerMessage } from './api.js'
import { api } from './api.js'
import { queuedPromptToSend } from './prompt-queue.js'
import { actions, getState } from './store.js'

/** Turn ends already acted on, so a repeated frame cannot send a prompt twice. */
const handled = new Set<string>()

/**
 * Send a session's parked prompt once its turn has ended normally. Called at the
 * WebSocket boundary after the store applied the message — never from the reducer.
 */
export function sendQueuedPromptAfterTurn(message: ServerMessage): void {
  const decision = queuedPromptToSend(message, getState().queuedPrompts, handled)
  if (!decision) return
  handled.add(decision.key)
  void sendQueuedPrompt(decision.sessionId, decision.text)
}

/**
 * Send a parked prompt now. If the hub refuses it, it goes back in the queue with the
 * reason — unless another prompt was parked while it was on its way, which re-parking
 * would overwrite; then the failed text goes back into the composer instead.
 */
export async function sendQueuedPrompt(sessionId: string, text: string): Promise<void> {
  actions.dropQueuedPrompt(sessionId)
  actions.setQueueError(sessionId, null)
  try {
    await api.prompt(sessionId, text)
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const current = getState()
    if (current.queuedPrompts[sessionId] === undefined) {
      actions.queuePrompt(sessionId, text)
      actions.setQueueError(sessionId, reason)
      return
    }
    const draft = current.drafts[sessionId] ?? ''
    actions.setDraft(sessionId, draft.trim() ? `${draft}\n\n${text}` : text)
    actions.setQueueError(sessionId, `${reason}（已放回输入框，新排队的那句不受影响）`)
  }
}
