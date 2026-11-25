import type { StoredEvent } from '@trident/protocol'

/**
 * Reconstructs the text of the last user prompt in a session's event log.
 *
 * Retrying a failed turn means resending exactly what the user asked, so only
 * the text blocks are kept and rejoined in order; resource links and images
 * carry nothing sendable. Returning null when there is no user message (or when
 * it has no non-whitespace text) is how the caller knows retry is impossible.
 */
export function lastUserMessageText(events: StoredEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'message' || event.role !== 'user') continue
    // Deliberately stop at the last user message: a whitespace-only prompt is
    // not retryable, and falling back to an earlier one would silently resend a
    // question the user did not ask again.
    const text = event.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
    return text.trim().length === 0 ? null : text
  }
  return null
}
