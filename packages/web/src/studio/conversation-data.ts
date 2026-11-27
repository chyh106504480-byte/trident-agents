import type { ContentBlock, ImageInput, ModelOption, SessionRecord, SessionStatus, StoredEvent, ToolStatus } from '@trident/protocol'
import type { AgentRow } from '../api.js'
import { imageUnsupportedReason } from '../prompt-images.js'
import { agentProfiles, isStudioAgent, studioAgents } from './studio-data.js'
import type { StudioAgent } from './Avatar.js'

/** One tool call folded from its `tool.call` / `tool.update` events. */
export type ToolView = {
  kind: 'tool'
  key: string
  toolCallId: string
  title: string
  toolKind: string
  status: ToolStatus
  hasInput: boolean
  input?: unknown
  hasOutput: boolean
  output?: unknown
}

/** What the conversation draws, in order. */
export type TranscriptItem =
  | { kind: 'message'; key: string; role: 'user' | 'assistant'; content: ContentBlock[] }
  | { kind: 'thought'; key: string; text: string; delta: boolean }
  | { kind: 'error'; key: string; message: string }
  | ToolView

/** Flatten content blocks to plain text (for thoughts and exports of non-text blocks). */
export const contentText = (content: ContentBlock[]): string =>
  content
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'resource_link') return `${block.name}: ${block.uri}`
      return `[图片 ${block.mimeType}]`
    })
    .join('\n')

/** Pretty JSON for a tool's input/output; never throws on odd values. */
export const jsonText = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Sequence numbers of thought deltas that the live stream is still showing, so the
 * committed log does not draw the same thought twice.
 */
export const liveThoughtDeltaSeqs = (events: StoredEvent[], thought: string): Set<number> => {
  const seqs = new Set<number>()
  let remaining = thought
  if (!remaining) return seqs
  for (let index = events.length - 1; index >= 0 && remaining; index -= 1) {
    const event = events[index]
    if (
      event.kind === 'turn.start' ||
      event.kind === 'turn.end' ||
      (event.kind === 'message' && event.role === 'thought')
    ) {
      break
    }
    if (event.kind !== 'message.delta' || event.role !== 'thought') continue
    if (!remaining.endsWith(event.text)) break
    seqs.add(event.seq)
    remaining = remaining.slice(0, remaining.length - event.text.length)
  }
  return remaining ? new Set<number>() : seqs
}

/**
 * Fold the raw event log into display items (messages, thoughts, tool calls, errors).
 *
 * This is the single place that decides how events become items, together with
 * `liveThoughtDeltaSeqs`, `contentText` and the `TranscriptItem`/`ToolView` types above;
 * conversation-data.test.ts pins its behaviour.
 */
export const transcriptItems = (events: StoredEvent[], hiddenThoughtSeqs: Set<number>): TranscriptItem[] => {
  const items: TranscriptItem[] = []
  const tools = new Map<string, ToolView>()
  for (const event of events) {
    switch (event.kind) {
      case 'message':
        if (event.role === 'thought') {
          items.push({ kind: 'thought', key: `thought-${event.seq}`, text: contentText(event.content), delta: false })
        } else {
          items.push({ kind: 'message', key: `message-${event.seq}`, role: event.role, content: event.content })
        }
        break
      case 'message.delta': {
        if (event.role !== 'thought' || hiddenThoughtSeqs.has(event.seq)) break
        const previous = items.at(-1)
        if (previous?.kind === 'thought' && previous.delta) previous.text += event.text
        else items.push({ kind: 'thought', key: `delta-${event.seq}`, text: event.text, delta: true })
        break
      }
      case 'tool.call': {
        const existing = tools.get(event.toolCallId)
        if (existing) {
          existing.title = event.title
          existing.toolKind = event.toolKind
          existing.status = event.status
          if ('input' in event) {
            existing.hasInput = true
            existing.input = event.input
          }
          break
        }
        const tool: ToolView = {
          kind: 'tool',
          key: `tool-${event.toolCallId}`,
          toolCallId: event.toolCallId,
          title: event.title,
          toolKind: event.toolKind,
          status: event.status,
          hasInput: 'input' in event,
          input: event.input,
          hasOutput: false,
        }
        tools.set(event.toolCallId, tool)
        items.push(tool)
        break
      }
      case 'tool.update': {
        let tool = tools.get(event.toolCallId)
        if (!tool) {
          tool = {
            kind: 'tool',
            key: `tool-${event.toolCallId}`,
            toolCallId: event.toolCallId,
            title: event.title ?? event.toolCallId,
            toolKind: '',
            status: event.status,
            hasInput: false,
            hasOutput: false,
          }
          tools.set(event.toolCallId, tool)
          items.push(tool)
        }
        tool.status = event.status
        if (event.title) tool.title = event.title
        if ('output' in event) {
          tool.hasOutput = true
          tool.output = event.output
        } else if (event.content !== undefined) {
          tool.hasOutput = true
          tool.output = event.content
        }
        break
      }
      case 'error':
        items.push({ kind: 'error', key: `error-${event.seq}`, message: event.message })
        break
    }
  }
  return items
}

/**
 * Which items open a run of the employee's work (right after the boss spoke, or at the
 * very start). Those get the avatar; later tool/thought lines in the run just indent.
 */
export const leadsRun = (items: readonly TranscriptItem[]): boolean[] =>
  items.map((_, index) => {
    const previous = items[index - 1]
    return previous === undefined || (previous.kind === 'message' && previous.role === 'user')
  })

const toolIcons: Record<string, string> = {
  read: '▤',
  edit: '✎',
  delete: '✕',
  move: '⇄',
  search: '⌕',
  execute: '›_',
  think: '…',
  fetch: '↓',
}

const stepNames: Record<string, string> = {
  read: '读取',
  edit: '编辑',
  delete: '删除',
  move: '移动',
  search: '搜索',
  execute: '命令',
  think: '思考',
  fetch: '联网',
  other: '其他',
}

/**
 * The ACP tool kind for any runtime's tool kind. ACP agents already send one; Antigravity sends the
 * tool's own name (run_command, search_web…) and Codex its item type (command_execution…), so
 * those are matched by the words in them. Order matters: 「search_web」 and 「read_url_content」 are
 * web, 「read_terminal」 is a read, 「remove」 is not move. A tool known only from its updates has no
 * kind; its title starts with the tool name, so that stands in.
 */
export const stepKind = (toolKind: string, title = ''): string => {
  const raw = toolKind || title.trim().split(/\s/)[0]
  if (raw in toolIcons) return raw
  const k = raw.toLowerCase()
  if (/web|url|fetch|browser|http/.test(k)) return 'fetch'
  if (/^(read|view|list)_/.test(k)) return 'read'
  if (/command|exec|shell|terminal|bash|zsh/.test(k)) return 'execute'
  if (/search|grep|find|glob/.test(k)) return 'search'
  if (/delete|remove/.test(k)) return 'delete'
  if (/move|rename/.test(k)) return 'move'
  if (/write|edit|replace|patch|change|create/.test(k)) return 'edit'
  if (/read|view|list/.test(k)) return 'read'
  if (/reason|think/.test(k)) return 'think'
  return 'other'
}

/** One-glyph icon for a tool kind; unknown kinds get a neutral mark. */
export const toolIcon = (toolKind: string, title = ''): string => toolIcons[stepKind(toolKind, title)] ?? '◇'

/** Single-line label for a tool: first line of its title, whitespace collapsed. */
export const toolLabel = (title: string): string => title.split('\n')[0].replace(/\s+/g, ' ').trim() || '工具调用'

/** How a tool line should look: done, failed, or still going. */
export const toolState = (status: ToolStatus): 'done' | 'fail' | 'run' =>
  status === 'completed' ? 'done' : status === 'failed' ? 'fail' : 'run'

/** A stretch of the thread: one item drawn on its own, or a run of working steps folded under one line. */
export type ThreadSegment =
  | { kind: 'item'; index: number; item: TranscriptItem }
  | { kind: 'steps'; key: string; index: number; items: TranscriptItem[] }

/** Tool calls and thoughts are the employee's working steps; messages and errors stand on their own. */
const isStep = (item: TranscriptItem): boolean => item.kind === 'tool' || item.kind === 'thought'

/**
 * Key of the step group that starts at the item with this key. Items are only ever appended, so a
 * step standing alone can only become the first of a group; opening it can open that group ahead of time.
 */
export const stepsKey = (firstKey: string): string => `steps-${firstKey}`

/**
 * Fold every run of at least `min` (never below 1) consecutive steps into one group; everything
 * else stays a single item. A group is keyed by its first step, so it keeps its key (and its open
 * state) while the run grows.
 */
export const threadSegments = (items: readonly TranscriptItem[], min = 2): ThreadSegment[] => {
  const least = Math.max(1, min)
  const segments: ThreadSegment[] = []
  let index = 0
  while (index < items.length) {
    let end = index
    while (end < items.length && isStep(items[end])) end += 1
    if (end - index >= least) {
      segments.push({ kind: 'steps', key: stepsKey(items[index].key), index, items: items.slice(index, end) })
      index = end
    } else {
      segments.push({ kind: 'item', index, item: items[index] })
      index += 1
    }
  }
  return segments
}

/** Index just past a segment's last item. */
export const segmentEnd = (segment: ThreadSegment): number =>
  segment.kind === 'item' ? segment.index + 1 : segment.index + segment.items.length

/** What a folded run of steps says on its one line. */
export type StepsSummary = {
  count: number
  state: 'done' | 'fail' | 'run'
  failed: number
  /** Steps per kind in order of first appearance, e.g. 「读取 7 · 命令 1」. */
  tally: string
  /** What is going on now: the newest unfinished tool, else the newest step. */
  latest: string
}

/** Summarise a run of steps for its folded line. */
export const stepsSummary = (steps: readonly TranscriptItem[]): StepsSummary => {
  const counts = new Map<string, number>()
  let failed = 0
  let current: string | null = null
  for (const step of steps) {
    const name = stepNames[step.kind === 'tool' ? stepKind(step.toolKind, step.title) : 'think']
    counts.set(name, (counts.get(name) ?? 0) + 1)
    if (step.kind !== 'tool') continue
    const state = toolState(step.status)
    if (state === 'fail') failed += 1
    else if (state === 'run') current = toolLabel(step.title)
  }
  const last = steps.at(-1)
  return {
    count: steps.length,
    state: current !== null ? 'run' : failed > 0 ? 'fail' : 'done',
    failed,
    tally: [...counts].map(([name, n]) => `${name} ${n}`).join(' · '),
    latest: current ?? (last?.kind === 'tool' ? toolLabel(last.title) : '思考'),
  }
}

/** Distance from the bottom (px) within which the view keeps following new text. */
export const followThreshold = 80

/** Whether a scroller sits at (or within a hair of) its bottom, i.e. the reader is following live. */
export const isNearBottom = (m: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean =>
  m.scrollHeight - m.scrollTop - m.clientHeight <= followThreshold

/** Why 重试 is unavailable right now, or undefined when it can be pressed. */
export const retryDisabledReason = (input: {
  hasSession: boolean
  status: SessionStatus | null | undefined
  retrying: boolean
  lastPrompt: string | { text: string; images: readonly ImageInput[] } | null
  promptError?: string | null
  acceptsImages?: boolean
  agentName?: string
}): string | undefined => {
  if (!input.hasSession) return '请先选择会话'
  if (input.status === 'running') return '本轮结束后才能重试'
  if (input.status === 'closed') return '会话已关闭'
  if (input.retrying) return '正在重试'
  if (input.promptError) return input.promptError
  if (input.lastPrompt === null) return '找不到上一句提问'
  if (
    typeof input.lastPrompt === 'object' &&
    input.lastPrompt.images.length > 0 &&
    input.acceptsImages === false
  ) {
    return imageUnsupportedReason(input.agentName || '当前员工')
  }
  return undefined
}

/** A permission option's Chinese label; unknown kinds keep the agent's own wording. */
export const permissionLabel = (option: { kind: string; name: string }): string => {
  switch (option.kind) {
    case 'allow_always':
      return '总是允许'
    case 'allow_once':
      return '允许'
    case 'reject_always':
      return '总是拒绝'
    case 'reject_once':
      return '拒绝'
    default:
      return option.name
  }
}

/** Models a session can be switched to: what the agent advertises, plus the one in use. */
export const switchableModels = (
  row: AgentRow | null,
  session: Pick<SessionRecord, 'model'> | null,
): { value: string; name: string }[] => {
  const seen = new Map<string, string>()
  for (const option of row?.models ?? []) seen.set(option.value, option.name || option.value)
  if (session?.model && !seen.has(session.model)) seen.set(session.model, session.model)
  return [...seen].map(([value, name]) => ({ value, name }))
}

/** Why handing the last answer to someone else is unavailable, or undefined. */
export const relayDisabledReason = (input: {
  hasSession: boolean
  status: SessionStatus | null | undefined
  hasAssistantMessage: boolean
}): string | undefined => {
  if (!input.hasSession) return '请先选择会话'
  if (input.status === 'running') return '本轮结束后才能转交'
  if (!input.hasAssistantMessage) return '还没有可转交的回答'
  return undefined
}

/** The employees a conversation can hand over to: everyone except its own. */
export const otherEmployees = (own: string | null): StudioAgent[] => studioAgents.filter((id) => id !== own)

/**
 * The text typed after a leading 「@」 while the user is still choosing, or null when
 * the box is not in mention mode (no leading @, or a space already follows the name).
 */
export const mentionQuery = (text: string): string | null => {
  const match = /^@([^\s@]*)$/.exec(text)
  return match ? match[1] : null
}

/** Employees whose name starts with what was typed after 「@」, own agent excluded. */
export const mentionOptions = (query: string, own: string | null): StudioAgent[] => {
  const q = query.toLowerCase()
  return otherEmployees(own).filter(
    (id) => agentProfiles[id].name.toLowerCase().startsWith(q) || id.startsWith(q),
  )
}

/** 「@Codex 帮我审一下」 → who to hand over to and the instruction that goes with it. */
export const parseMention = (
  text: string,
  own: string | null,
): { agentId: StudioAgent; instruction: string } | null => {
  const match = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return null
  const token = match[1].toLowerCase()
  const agentId = otherEmployees(own).find((id) => id === token || agentProfiles[id].name.toLowerCase() === token)
  return agentId && isStudioAgent(agentId) ? { agentId, instruction: (match[2] ?? '').trim() } : null
}

/** Whether the log holds an assistant answer worth handing over. */
export const hasAssistantAnswer = (events: readonly StoredEvent[]): boolean =>
  events.some((e) => e.kind === 'message' && e.role === 'assistant')

/** Page-friendly textarea height: grow with content up to a ceiling. */
export const composerHeight = (scrollHeight: number, max = 140, min = 24): number =>
  Math.max(min, Math.min(max, scrollHeight))

/** Whether two folded items would draw the same thing; events are immutable, so identity is enough for their payloads. */
export const sameItem = (a: TranscriptItem, b: TranscriptItem): boolean => {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key) return false
  switch (a.kind) {
    case 'message':
      return b.kind === 'message' && a.role === b.role && a.content === b.content
    case 'thought':
      return b.kind === 'thought' && a.text === b.text
    case 'error':
      return b.kind === 'error' && a.message === b.message
    case 'tool':
      return (
        b.kind === 'tool' &&
        a.title === b.title &&
        a.toolKind === b.toolKind &&
        a.status === b.status &&
        a.hasInput === b.hasInput &&
        a.hasOutput === b.hasOutput &&
        a.input === b.input &&
        a.output === b.output
      )
  }
}


/**
 * Models offered in the picker: exactly what the agent advertises. The session's own model is
 * not merged in when unlisted — for some runtimes its value is an opaque JSON string, and
 * showing that to the boss would be worse than saying nothing.
 */
export const modelChoices = (row: (Pick<AgentRow, 'models'> & { descriptor?: { id: string } }) | null): ModelOption[] => {
  const all = (row?.models ?? []).filter((o) => o.value !== '')
  return row?.descriptor?.id === 'glm' ? glmModels(all) : all
}

/**
 * GLM runs through the Claude Code adapter, whose catalogue still lists Claude's own models and
 * the same GLM model under several aliases. Keep only the entries named GLM…, one per name
 * (preferring the sonnet alias, which is what actually routes to GLM-5.3), and never the
 * 「default」 entry.
 */
export const glmModels = (all: readonly ModelOption[]): ModelOption[] => {
  const kept: ModelOption[] = []
  for (const option of all) {
    if (option.value === 'default' || !option.name.trim().toUpperCase().startsWith('GLM')) continue
    const at = kept.findIndex((k) => k.name === option.name)
    if (at < 0) kept.push(option)
    else if (option.value.toLowerCase().includes('sonnet') && !kept[at].value.toLowerCase().includes('sonnet')) kept[at] = option
  }
  return kept
}

/**
 * What the model pill says: the session's model, else the agent's default, else the first
 * choice — always by display name, never by raw value. Not found in the list means 「默认模型」.
 */
export const modelDisplayName = (
  choices: readonly ModelOption[],
  sessionModel: string | null | undefined,
  defaultModel: string | null | undefined,
): string => {
  const wanted = sessionModel || defaultModel || choices[0]?.value
  const hit = wanted ? choices.find((o) => o.value === wanted) : undefined
  return hit ? hit.name || '默认模型' : '默认模型'
}

/** Whether the pill can open, and if not the one-sentence reason. */
export const modelPickerState = (input: {
  status: SessionStatus | null | undefined
  choices: readonly ModelOption[]
  switching: boolean
}): { disabled: boolean; reason?: string } => {
  if (input.switching) return { disabled: true, reason: '正在切换模型' }
  if (input.status === 'closed') return { disabled: true, reason: '会话已关闭' }
  if (input.status === 'running') return { disabled: true, reason: '本轮结束后才能切换模型' }
  if (input.choices.length === 0) return { disabled: true, reason: '这位员工还没有报告可选的模型（可能没安装或没登录）' }
  return { disabled: false }
}
