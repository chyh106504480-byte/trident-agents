import type { ImageInput, StoredEvent } from '@trident/protocol'
import {
  MAX_PROMPT_IMAGES,
  isAllowedImageMimeType,
  isValidImageBase64,
} from './prompt-images.js'

/** Outcome of inspecting the last user message for retry: resendable payload or an explicit refusal. */
export type RetryPrompt =
  | { ok: true; text: string; images: ImageInput[] }
  | { ok: false; reason: string }

/**
 * Reconstructs the text of the last user prompt in a session's event log.
 *
 * Retrying a failed text turn means resending what the user asked, so only text
 * blocks are joined here. Callers that retry turns with attachments should use
 * `lastUserPrompt` so original images are preserved rather than dropped.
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

/**
 * Reconstructs the full `{ text, images }` payload of the last user message for retry.
 * Preserves attached images in order, supports image-only prompts, and explicitly refuses
 * when the last user message carries unsendable content instead of dropping attachments.
 */
export function lastUserPrompt(events: StoredEvent[]): RetryPrompt | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'message' || event.role !== 'user') continue
    // Stored events are immutable, and every streamed append re-asks while the same question stays
    // last, so the base64 scan of up to 6 images runs once per message instead of once per event.
    if (promptCache.has(event)) return promptCache.get(event) ?? null
    const prompt = promptOfUserMessage(event)
    promptCache.set(event, prompt)
    return prompt
  }
  return null
}

const promptCache = new WeakMap<StoredEvent, RetryPrompt | null>()

const promptOfUserMessage = (
  event: Extract<StoredEvent, { kind: 'message' }>,
): RetryPrompt | null => {
  const rawText = event.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
  const text = rawText.trim().length === 0 ? '' : rawText
  const imageBlocks = event.content.filter(
    (block): block is Extract<(typeof event.content)[number], { type: 'image' }> =>
      block.type === 'image',
  )

  if (imageBlocks.length > MAX_PROMPT_IMAGES) {
    return { ok: false, reason: `上一条消息包含超过 ${MAX_PROMPT_IMAGES} 张图片，无法重发` }
  }

  const images: ImageInput[] = []
  for (const block of imageBlocks) {
    if (!isAllowedImageMimeType(block.mimeType) || !isValidImageBase64(block.data)) {
      return { ok: false, reason: '上一条消息中的图片数据无效，无法重发' }
    }
    images.push({ mimeType: block.mimeType, data: block.data })
  }

  if (text.length === 0 && images.length === 0) return null
  return { ok: true, text, images }
}
