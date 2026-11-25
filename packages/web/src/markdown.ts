/**
 * A dependency-free Markdown subset parser: text -> block tree.
 *
 * It exists because agent answers are almost always Markdown, but rendering
 * them safely without adding a dependency means owning the small subset they
 * actually use. Parsing is a pure function so it can be unit-tested without a
 * DOM; the React layer in components/Markdown.tsx turns the tree into elements.
 * The subset is deliberately small and safe: no raw HTML is ever emitted, links
 * are restricted to http/https/mailto, and anything the parser does not
 * recognise is kept verbatim as text so no character of an answer can be lost.
 */

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'link'; href: string; children: InlineNode[] }

/** One list; nested lists are continuation blocks of their parent item. */
export type ListBlock = {
  type: 'list'
  ordered: boolean
  start: number
  items: ListItem[]
  source: string
}

export type ListItem = {
  children: InlineNode[]
  /** Continuation blocks after the first line, kept in their source order. */
  blocks: Block[]
  /** The item's exact input text, so the renderer can memoise each `li`. */
  source: string
}

/**
 * A parsed top-level block. `source` is the exact input text the block was
 * parsed from; the renderer memoises blocks on it so a streamed delta only
 * re-renders the block whose source actually changed.
 */
export type Block =
  | { type: 'paragraph'; children: InlineNode[]; source: string }
  | { type: 'heading'; level: number; children: InlineNode[]; source: string }
  | { type: 'code'; language: string; text: string; source: string }
  | ListBlock
  | { type: 'blockquote'; children: Block[]; source: string }
  | { type: 'thematic-break'; source: string }
  | { type: 'table'; headers: InlineNode[][]; rows: InlineNode[][][]; source: string }

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

type ListMarker = {
  indent: number
  ordered: boolean
  start: number
  content: string
}

const leadingSpaces = (line: string): number => {
  let index = 0
  while (index < line.length && line[index] === ' ') index += 1
  return index
}

/** Whether a link destination uses a protocol Trident will actually follow. */
export function isSafeLinkUrl(destination: string): boolean {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(destination)
  return match !== null && SAFE_LINK_PROTOCOLS.has(`${match[1].toLowerCase()}:`)
}

// ── inline ─────────────────────────────────────────────────────────────────

const backtickRun = (source: string, start: number): string => {
  let end = start
  while (end < source.length && source[end] === '`') end += 1
  return source.slice(start, end)
}

// The beginning and end of the input count as whitespace, matching CommonMark's
// flanking rules for delimiters at the edge of a line.
const isWhitespace = (char: string | undefined): boolean => char === undefined || /\s/.test(char)

const isPunctuation = (char: string | undefined): boolean =>
  char !== undefined && /[\p{P}\p{S}]/u.test(char)

const leftFlanking = (before: string | undefined, after: string | undefined): boolean =>
  !isWhitespace(after) &&
  (!isPunctuation(after) || isWhitespace(before) || isPunctuation(before))

const rightFlanking = (before: string | undefined, after: string | undefined): boolean =>
  !isWhitespace(before) &&
  (!isPunctuation(before) || isWhitespace(after) || isPunctuation(after))

const canOpenEmphasis = (
  mark: string,
  before: string | undefined,
  after: string | undefined,
): boolean => {
  if (mark === '*') return leftFlanking(before, after)
  // `_` must not open inside a word (snake_case stays literal), but may open
  // right after punctuation even when it is also right-flanking.
  return leftFlanking(before, after) && (!rightFlanking(before, after) || isPunctuation(before))
}

const canCloseEmphasis = (
  mark: string,
  before: string | undefined,
  after: string | undefined,
): boolean => {
  if (mark === '*') return rightFlanking(before, after)
  // Symmetric rule: `_` must not close inside a word.
  return rightFlanking(before, after) && (!leftFlanking(before, after) || isPunctuation(after))
}

const findClosingEmphasis = (
  source: string,
  from: number,
  delimiter: string,
  mark: string,
): number => {
  for (let index = from; index <= source.length - delimiter.length; index += 1) {
    if (source.slice(index, index + delimiter.length) !== delimiter) continue
    if (!canCloseEmphasis(mark, source[index - 1], source[index + delimiter.length])) continue
    return index
  }
  return -1
}

const findLinkParenthesis = (source: string, open: number): number => {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

const tryEmphasis = (
  source: string,
  start: number,
): { node: InlineNode; end: number } | null => {
  const mark = source[start]
  if (mark !== '*' && mark !== '_') return null
  const strong = source[start + 1] === mark
  const delimiter = strong ? mark + mark : mark
  // A delimiter followed by whitespace (or, for `_`, inside a word) cannot open.
  if (!canOpenEmphasis(mark, source[start - 1], source[start + delimiter.length])) return null
  const close = findClosingEmphasis(source, start + delimiter.length, delimiter, mark)
  if (close === -1) return null
  const children = parseInline(source.slice(start + delimiter.length, close))
  return {
    node: strong ? { type: 'strong', children } : { type: 'em', children },
    end: close + delimiter.length,
  }
}

const tryLink = (source: string, start: number): { node: InlineNode; end: number } | null => {
  const close = source.indexOf(']', start + 1)
  if (close === -1 || source[close + 1] !== '(') return null
  const end = findLinkParenthesis(source, close + 1)
  if (end === -1) return null
  const destination = source.slice(close + 2, end).trim()
  // A destination outside the whitelist (javascript:, data:, …) is deliberately
  // left as literal markdown source instead of becoming a link.
  if (destination === '' || !isSafeLinkUrl(destination)) return null
  return {
    node: {
      type: 'link',
      href: destination,
      children: parseInline(source.slice(start + 1, close)),
    },
    end: end + 1,
  }
}

const bareUrlPattern = /^https?:\/\/[^\s<]+/i

const tryBareUrl = (source: string, start: number): { href: string; end: number } | null => {
  const match = bareUrlPattern.exec(source.slice(start))
  if (match === null) return null
  const href = match[0].replace(/[.,;:!?)\]}"']+$/, '')
  if (href.length === 0) return null
  return { href, end: start + href.length }
}

function parseInline(source: string): InlineNode[] {
  const nodes: InlineNode[] = []
  let textStart = 0
  let index = 0

  const flush = (end: number): void => {
    if (end > textStart) nodes.push({ type: 'text', text: source.slice(textStart, end) })
  }

  while (index < source.length) {
    const char = source[index]

    if (char === '`') {
      const fence = backtickRun(source, index)
      const close = source.indexOf(fence, index + fence.length)
      if (close !== -1) {
        flush(index)
        nodes.push({
          type: 'code',
          text: source.slice(index + fence.length, close).replace(/\n/g, ' '),
        })
        index = close + fence.length
        textStart = index
        continue
      }
      index += 1
      continue
    }

    if (char === '[') {
      const link = tryLink(source, index)
      if (link !== null) {
        flush(index)
        nodes.push(link.node)
        index = link.end
        textStart = index
        continue
      }
      index += 1
      continue
    }

    if (char === '*' || char === '_') {
      const emphasis = tryEmphasis(source, index)
      if (emphasis !== null) {
        flush(index)
        nodes.push(emphasis.node)
        index = emphasis.end
        textStart = index
        continue
      }
      index += 1
      continue
    }

    if (char === 'h' || char === 'H') {
      const url = tryBareUrl(source, index)
      if (url !== null) {
        flush(index)
        nodes.push({ type: 'link', href: url.href, children: [{ type: 'text', text: url.href }] })
        index = url.end
        textStart = index
        continue
      }
    }

    index += 1
  }

  flush(source.length)
  return nodes
}

// ── blocks ─────────────────────────────────────────────────────────────────

const fenceStartPattern = /^ {0,3}(`{3,}|~{3,})(.*)$/

const matchFenceStart = (
  line: string,
): { char: string; length: number; language: string } | null => {
  const match = fenceStartPattern.exec(line)
  if (match === null) return null
  return {
    char: match[1][0],
    length: match[1].length,
    language: match[2].trim().split(/\s+/)[0],
  }
}

const matchFenceClose = (line: string, char: string, minLength: number): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (match === null) return false
  return match[1][0] === char && match[1].length >= minLength
}

const headingPattern = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/

const matchHeading = (line: string): { level: number; text: string } | null => {
  const match = headingPattern.exec(line)
  if (match === null) return null
  return {
    level: match[1].length,
    text: (match[2] ?? '').replace(/[ \t]+#+[ \t]*$/, ''),
  }
}

const thematicBreakPatterns = [/^ {0,3}(\*[ \t]*){3,}$/, /^ {0,3}(-[ \t]*){3,}$/, /^ {0,3}(_[ \t]*){3,}$/]

const isThematicBreak = (line: string): boolean =>
  thematicBreakPatterns.some((pattern) => pattern.test(line))

const matchBlockquote = (line: string): boolean => /^ {0,3}>/.test(line)

const stripBlockquote = (line: string): string => line.replace(/^ {0,3}>[ \t]?/, '')

const splitTableRow = (line: string): string[] => {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  return body.split('|').map((cell) => cell.trim())
}

const isTableSeparator = (line: string): boolean => {
  if (!line.includes('|')) return false
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))
}

const isTableStart = (lines: string[], index: number): boolean =>
  lines[index].includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])

const matchListMarker = (line: string): ListMarker | null => {
  const indent = leadingSpaces(line)
  const match = /^([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/.exec(line.slice(indent))
  if (match === null) return null
  return {
    indent,
    ordered: /^\d/.test(match[1]),
    start: /^\d/.test(match[1]) ? Number.parseInt(match[1], 10) : 1,
    content: match[2] ?? '',
  }
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]
  if (line.trim() === '') return true
  if (matchFenceStart(line) !== null) return true
  if (matchHeading(line) !== null) return true
  if (isThematicBreak(line)) return true
  if (matchBlockquote(line)) return true
  if (isTableStart(lines, index)) return true
  if (matchListMarker(line) !== null) return true
  return false
}

function parseTable(lines: string[], index: number): { block: Block; next: number } {
  const headers = splitTableRow(lines[index]).map(parseInline)
  const rows: InlineNode[][][] = []
  let next = index + 2
  while (
    next < lines.length &&
    lines[next].trim() !== '' &&
    lines[next].includes('|') &&
    !isBlockStart(lines, next)
  ) {
    rows.push(splitTableRow(lines[next]).map(parseInline))
    next += 1
  }

  // A short row must not shift the following cells into the wrong column.
  const columns = Math.max(headers.length, ...rows.map((row) => row.length))
  const pad = (cells: InlineNode[][]): void => {
    while (cells.length < columns) cells.push([{ type: 'text', text: '' }])
  }
  pad(headers)
  for (const row of rows) pad(row)

  return {
    block: { type: 'table', headers, rows, source: lines.slice(index, next).join('\n') },
    next,
  }
}

/**
 * Parse a fenced code block that is indented under a list item.
 *
 * The fence's own indentation (`fenceIndent`) is stripped from every line, so
 * deeper code indentation is preserved, and the block ends at a closing fence
 * at the same indent or at the first line dedented back to the list level.
 */
function parseIndentedFence(
  lines: string[],
  startIndex: number,
  fenceIndent: number,
): { block: Block; next: number } | null {
  const fence = matchFenceStart(lines[startIndex].slice(fenceIndent))
  if (fence === null) return null
  const content: string[] = []
  let next = startIndex + 1
  while (next < lines.length) {
    const line = lines[next]
    if (line.trim() === '') {
      content.push('')
      next += 1
      continue
    }
    const indent = leadingSpaces(line)
    if (indent < fenceIndent) break
    const dedented = line.slice(fenceIndent)
    if (indent === fenceIndent && matchFenceClose(dedented, fence.char, fence.length)) {
      next += 1
      break
    }
    content.push(dedented)
    next += 1
  }
  return {
    block: {
      type: 'code',
      language: fence.language,
      text: content.join('\n'),
      source: lines.slice(startIndex, next).join('\n'),
    },
    next,
  }
}

function parseList(lines: string[], startIndex: number): { block: ListBlock; next: number } {
  const first = matchListMarker(lines[startIndex])
  if (first === null) {
    return {
      block: { type: 'list', ordered: false, start: 1, items: [], source: lines[startIndex] },
      next: startIndex + 1,
    }
  }
  const baseIndent = first.indent
  const ordered = first.ordered
  const start = first.start
  const items: ListItem[] = []
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === '') break
    const marker = matchListMarker(line)
    if (marker === null || marker.indent !== baseIndent || marker.ordered !== ordered) break

    const itemStart = index
    const item: ListItem = { children: parseInline(marker.content), blocks: [], source: '' }
    index += 1

    // Contiguous plain lines only stay with the marker's inline content until a
    // block has appeared. Later plain lines need their own paragraph so they
    // cannot move ahead of the code block or nested list that preceded them.
    const appendContinuation = (continuation: string[]): void => {
      if (continuation.length === 0) return
      const text = continuation.map((entry) => entry.slice(leadingSpaces(entry))).join('\n')
      if (item.blocks.length === 0) {
        item.children = [...item.children, { type: 'text', text: '\n' }, ...parseInline(text)]
        return
      }
      item.blocks.push({
        type: 'paragraph',
        children: parseInline(text),
        source: continuation.join('\n'),
      })
    }

    // Indented lines after a marker belong to that item. Structural lines make
    // blocks immediately; plain lines are collected only until the next block
    // boundary, which preserves the order in which the author wrote them.
    for (;;) {
      if (index >= lines.length || lines[index].trim() === '') break
      const nested = matchListMarker(lines[index])
      if (nested !== null && nested.indent > baseIndent) {
        const sub = parseList(lines, index)
        item.blocks.push(sub.block)
        index = sub.next
        continue
      }
      const indent = leadingSpaces(lines[index])
      if (indent > baseIndent) {
        if (matchFenceStart(lines[index].slice(indent)) !== null) {
          const code = parseIndentedFence(lines, index, indent)
          if (code !== null) {
            item.blocks.push(code.block)
            index = code.next
            continue
          }
        }
        const continuation: string[] = []
        while (
          index < lines.length &&
          lines[index].trim() !== '' &&
          leadingSpaces(lines[index]) > baseIndent
        ) {
          const nextNested = matchListMarker(lines[index])
          const nextIndent = leadingSpaces(lines[index])
          if (
            (nextNested !== null && nextNested.indent > baseIndent) ||
            matchFenceStart(lines[index].slice(nextIndent)) !== null
          ) {
            break
          }
          continuation.push(lines[index])
          index += 1
        }
        appendContinuation(continuation)
        continue
      }
      break
    }

    item.source = lines.slice(itemStart, index).join('\n')
    items.push(item)
  }

  return {
    block: {
      type: 'list',
      ordered,
      start,
      items,
      source: lines.slice(startIndex, index).join('\n'),
    },
    next: index,
  }
}

/**
 * Parse a Markdown answer into blocks.
 *
 * An unclosed fenced code block consumes everything to the end of the text as
 * code — that is what keeps a streaming answer stable: once a fence opens, the
 * trailing partial code never flips back to being a paragraph between deltas.
 */
export function parseMarkdown(source: string): Block[] {
  const text = source.replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const blocks: Block[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    if (line.trim() === '') {
      index += 1
      continue
    }

    const blockStart = index

    const fence = matchFenceStart(line)
    if (fence !== null) {
      const content: string[] = []
      index += 1
      while (index < lines.length) {
        if (matchFenceClose(lines[index], fence.char, fence.length)) {
          index += 1
          break
        }
        content.push(lines[index])
        index += 1
      }
      blocks.push({
        type: 'code',
        language: fence.language,
        text: content.join('\n'),
        source: lines.slice(blockStart, index).join('\n'),
      })
      continue
    }

    const heading = matchHeading(line)
    if (heading !== null) {
      index += 1
      blocks.push({
        type: 'heading',
        level: heading.level,
        children: parseInline(heading.text),
        source: lines.slice(blockStart, index).join('\n'),
      })
      continue
    }

    if (isThematicBreak(line)) {
      index += 1
      blocks.push({ type: 'thematic-break', source: lines.slice(blockStart, index).join('\n') })
      continue
    }

    if (matchBlockquote(line)) {
      const quoteLines: string[] = []
      while (index < lines.length && matchBlockquote(lines[index])) {
        quoteLines.push(stripBlockquote(lines[index]))
        index += 1
      }
      blocks.push({
        type: 'blockquote',
        children: parseMarkdown(quoteLines.join('\n')),
        source: lines.slice(blockStart, index).join('\n'),
      })
      continue
    }

    if (isTableStart(lines, index)) {
      const table = parseTable(lines, index)
      blocks.push(table.block)
      index = table.next
      continue
    }

    if (matchListMarker(line) !== null) {
      const list = parseList(lines, index)
      blocks.push(list.block)
      index = list.next
      continue
    }

    const paragraph: string[] = [line]
    index += 1
    while (index < lines.length && !isBlockStart(lines, index)) {
      paragraph.push(lines[index])
      index += 1
    }
    blocks.push({
      type: 'paragraph',
      children: parseInline(paragraph.join('\n')),
      source: lines.slice(blockStart, index).join('\n'),
    })
  }

  return blocks
}
