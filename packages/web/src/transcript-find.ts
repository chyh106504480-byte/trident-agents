import type { ContentBlock } from '@trident/protocol'

/** One transcript item whose visible text can participate in in-session find. */
export type TranscriptFindItem =
  | { kind: 'message'; key: string; role: 'user' | 'assistant'; content: ContentBlock[] }
  | { kind: 'thought'; key: string; text: string }
  | { kind: 'tool'; key: string; title: string }
  | { kind: 'error'; key: string; message: string }

/** Move through a match list, returning null when there is nothing to select. */
export function advanceTranscriptMatchIndex(
  currentIndex: number | null,
  matchCount: number,
  direction: 'next' | 'previous',
): number | null {
  if (matchCount <= 0) return null
  if (currentIndex === null || currentIndex < 0 || currentIndex >= matchCount) {
    return direction === 'next' ? 0 : matchCount - 1
  }

  return direction === 'next'
    ? (currentIndex + 1) % matchCount
    : (currentIndex - 1 + matchCount) % matchCount
}

const itemText = (item: TranscriptFindItem): string | null => {
  if (item.kind === 'message') {
    return item.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
  }
  if (item.kind === 'thought') return item.text
  if (item.kind === 'tool') return item.title
  return null
}

/** Return matching item keys in their existing transcript display order. */
export function findTranscriptMatchKeys(
  items: readonly TranscriptFindItem[],
  query: string,
): string[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return []

  return items.flatMap((item) => {
    const text = itemText(item)
    return text !== null && text.toLocaleLowerCase().includes(needle) ? [item.key] : []
  })
}

/** An item's own classes plus its find state, so the match classes never run into the base ones. */
export function transcriptFindClassName(
  base: string,
  key: string,
  find: { open: boolean; matches: ReadonlySet<string>; current: string | null },
): string {
  if (!find.open || !find.matches.has(key)) return base
  return `${base} ${find.current === key ? 'transcript-find-current' : 'transcript-find-match'}`
}

/** Find keys for the thought and answer still streaming, which render after the committed items. */
export const streamingThoughtFindKey = 'streaming-thought'
export const streamingAssistantFindKey = 'streaming-assistant'

/** What find searches: the committed items, then the thought and answer still streaming, in display order. */
export function transcriptFindItems(
  items: readonly TranscriptFindItem[],
  streaming: { thought: string; assistant: string },
): TranscriptFindItem[] {
  const live: TranscriptFindItem[] = []
  if (streaming.thought) live.push({ kind: 'thought', key: streamingThoughtFindKey, text: streaming.thought })
  if (streaming.assistant) {
    live.push({
      kind: 'message',
      key: streamingAssistantFindKey,
      role: 'assistant',
      content: [{ type: 'text', text: streaming.assistant }],
    })
  }
  return [...items, ...live]
}
