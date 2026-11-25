import type { ContentBlock } from '@trident/protocol'

/**
 * One renderable piece of a message. Adjacent `text` blocks are merged into a
 * single segment so Markdown spans block boundaries; non-text blocks stay
 * separate and act as separators between the text runs around them.
 */
export type ContentSegment =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; name: string; uri: string }
  | { type: 'image'; mimeType: string }

/**
 * Collapse runs of adjacent `text` blocks into one segment, preserving the
 * order of non-text blocks.
 *
 * This exists because an agent can split one Markdown answer across several
 * `text` content blocks (e.g. a fenced code block cut mid-fence); parsing each
 * block on its own would break every construct that spans the split.
 */
export function mergeTextBlocks(content: ContentBlock[]): ContentSegment[] {
  const segments: ContentSegment[] = []
  for (const block of content) {
    if (block.type === 'text') {
      const previous = segments.at(-1)
      if (previous?.type === 'text') {
        previous.text += block.text
      } else {
        segments.push({ type: 'text', text: block.text })
      }
    } else if (block.type === 'resource_link') {
      segments.push({ type: 'resource_link', name: block.name, uri: block.uri })
    } else {
      segments.push({ type: 'image', mimeType: block.mimeType })
    }
  }
  return segments
}
