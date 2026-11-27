import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRecord, StoredEvent, ToolStatus } from '@trident/protocol'
import {
  followThreshold,
  sameItem,
  isNearBottom,
  leadsRun,
  liveThoughtDeltaSeqs,
  mentionOptions,
  glmModels,
  modelChoices,
  modelDisplayName,
  modelPickerState,
  mentionQuery,
  parseMention,
  relayDisabledReason,
  retryDisabledReason,
  segmentEnd,
  stepKind,
  stepsSummary,
  switchableModels,
  threadSegments,
  toolIcon,
  toolLabel,
  toolState,
  transcriptItems,
  type TranscriptItem,
} from './conversation-data.ts'
import { findReusableEmptyTopic } from './studio-data.ts'

const ev = (value: Record<string, unknown>, seq: number): StoredEvent =>
  ({ sessionId: 's', ts: seq, seq, ...value }) as StoredEvent
const text = (t: string) => [{ type: 'text', text: t }]

test('transcriptItems folds tool updates into one tool and keeps order', () => {
  const items = transcriptItems(
    [
      ev({ kind: 'message', role: 'user', content: text('hi') }, 1),
      ev({ kind: 'tool.call', toolCallId: 't1', title: 'Read a.ts', toolKind: 'read', status: 'in_progress', input: { p: 1 } }, 2),
      ev({ kind: 'tool.update', toolCallId: 't1', status: 'completed', output: 'ok' }, 3),
      ev({ kind: 'message', role: 'assistant', content: text('done') }, 4),
      ev({ kind: 'error', message: 'boom' }, 5),
    ],
    new Set(),
  )
  assert.deepEqual(items.map((i) => i.kind), ['message', 'tool', 'message', 'error'])
  const tool = items[1]
  assert.ok(tool.kind === 'tool' && tool.status === 'completed' && tool.hasInput && tool.hasOutput && tool.output === 'ok')
})

test('thought deltas merge, and deltas still streaming live are hidden', () => {
  const events = [
    ev({ kind: 'turn.start', promptId: 'p' }, 1),
    ev({ kind: 'message.delta', role: 'thought', text: 'a' }, 2),
    ev({ kind: 'message.delta', role: 'thought', text: 'b' }, 3),
  ]
  assert.equal((transcriptItems(events, new Set()).at(0) as { text: string }).text, 'ab')
  const hidden = liveThoughtDeltaSeqs(events, 'ab')
  assert.deepEqual([...hidden].sort(), [2, 3])
  assert.equal(transcriptItems(events, hidden).length, 0)
  assert.equal(liveThoughtDeltaSeqs(events, 'zz').size, 0)
})

test('leadsRun marks the first item after the user or at the start', () => {
  const items = transcriptItems(
    [
      ev({ kind: 'message', role: 'user', content: text('q') }, 1),
      ev({ kind: 'tool.call', toolCallId: 't', title: 'x', toolKind: 'read', status: 'pending' }, 2),
      ev({ kind: 'message', role: 'assistant', content: text('a') }, 3),
    ],
    new Set(),
  )
  assert.deepEqual(leadsRun(items), [true, true, false])
})

test('threadSegments folds runs of two or more steps; messages and errors break a run', () => {
  const items = transcriptItems(
    [
      ev({ kind: 'message', role: 'user', content: text('q') }, 1),
      ev({ kind: 'tool.call', toolCallId: 'a', title: 'read_file x', toolKind: 'read_file', status: 'completed' }, 2),
      ev({ kind: 'message', role: 'thought', content: text('hmm') }, 3),
      ev({ kind: 'tool.call', toolCallId: 'b', title: 'run_command ls', toolKind: 'run_command', status: 'completed' }, 4),
      ev({ kind: 'message', role: 'assistant', content: text('mid') }, 5),
      ev({ kind: 'tool.call', toolCallId: 'c', title: 'lone', toolKind: 'read', status: 'completed' }, 6),
      ev({ kind: 'error', message: 'boom' }, 7),
    ],
    new Set(),
  )
  const segments = threadSegments(items)
  assert.deepEqual(
    segments.map((s) => (s.kind === 'item' ? s.item.key : `${s.key}×${s.items.length}`)),
    ['message-1', 'steps-tool-a×3', 'message-5', 'tool-c', 'error-7'],
  )
  assert.deepEqual(segments.map(segmentEnd), [1, 4, 5, 6, 7])
  // The key follows the first step, so a growing run keeps it.
  const growing = threadSegments(items.slice(0, 3))[1]
  assert.equal(growing.kind === 'steps' ? growing.key : null, 'steps-tool-a')
})

test('stepKind maps every runtime vocabulary onto the ACP kinds', () => {
  assert.equal(stepKind('read'), 'read')
  assert.equal(stepKind('run_command'), 'execute')
  assert.equal(stepKind('command_execution'), 'execute')
  assert.equal(stepKind('search_web'), 'fetch')
  assert.equal(stepKind('web_search'), 'fetch')
  assert.equal(stepKind('grep_search'), 'search')
  assert.equal(stepKind('remove_file'), 'delete')
  assert.equal(stepKind('file_change'), 'edit')
  assert.equal(stepKind('replace_file_content'), 'edit')
  assert.equal(stepKind('list_dir'), 'read')
  assert.equal(stepKind('mcp_tool_call'), 'other')
  assert.equal(stepKind('switch_mode'), 'other')
  assert.equal(stepKind('read_terminal'), 'read')
  assert.equal(stepKind('read_url_content'), 'fetch')
  // Known only from its updates: the title's first word is the tool name or the command.
  assert.equal(stepKind('', 'file_change'), 'edit')
  assert.equal(stepKind('', "/bin/zsh -lc 'ls'"), 'execute')
  assert.equal(stepKind('', ''), 'other')
  assert.equal(toolIcon('read_file'), '▤')
  assert.equal(toolIcon('', 'run_command ls'), '›_')
  assert.equal(toolIcon('mcp_tool_call'), '◇')
})

test('threadSegments never loops on a threshold below one', () => {
  const items = transcriptItems([ev({ kind: 'message', role: 'assistant', content: text('a') }, 1)], new Set())
  assert.equal(threadSegments(items, 0).length, 1)
})

test('stepsSummary tallies kinds, shows the unfinished tool while live, counts failures after', () => {
  const tool = (id: string, toolKind: string, status: string, title = id): TranscriptItem => ({
    kind: 'tool', key: `tool-${id}`, toolCallId: id, title, toolKind, status: status as ToolStatus, hasInput: false, hasOutput: false,
  })
  const thought: TranscriptItem = { kind: 'thought', key: 'thought-1', text: 'x', delta: false }
  const live = stepsSummary([tool('a', 'read_file', 'completed'), thought, tool('b', 'read_file', 'completed'), tool('c', 'search_web', 'in_progress', 'search_web foo\nmore')])
  assert.deepEqual(live, { count: 4, state: 'run', failed: 0, tally: '读取 2 · 思考 1 · 联网 1', latest: 'search_web foo' })
  // Parallel tools: the unfinished one is named, and a failure next to it still counts.
  const parallel = stepsSummary([tool('a', 'read', 'in_progress', 'A'), tool('b', 'read', 'failed', 'B')])
  assert.equal(parallel.state, 'run')
  assert.equal(parallel.latest, 'A')
  assert.equal(parallel.failed, 1)
  const done = stepsSummary([tool('a', 'execute', 'failed'), tool('b', 'execute', 'completed')])
  assert.equal(done.state, 'fail')
  assert.equal(done.failed, 1)
  assert.equal(done.tally, '命令 2')
  assert.equal(stepsSummary([tool('a', 'read', 'completed'), thought]).state, 'done')
})

test('tool label is one line; state maps statuses', () => {
  assert.equal(toolLabel('Read   file\nsecond line'), 'Read file')
  assert.equal(toolLabel('  '), '工具调用')
  assert.equal(toolState('completed'), 'done')
  assert.equal(toolState('failed'), 'fail')
  assert.equal(toolState('in_progress'), 'run')
})

test('isNearBottom follows within the threshold only', () => {
  assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 500 }), true)
  assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 500 - followThreshold, clientHeight: 500 }), true)
  assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 400, clientHeight: 500 }), false)
})

test('retryDisabledReason covers each blocker', () => {
  const ok = { hasSession: true, status: 'error' as const, retrying: false, lastPrompt: 'x' }
  assert.equal(retryDisabledReason(ok), undefined)
  assert.ok(retryDisabledReason({ ...ok, hasSession: false }))
  assert.ok(retryDisabledReason({ ...ok, status: 'running' }))
  assert.ok(retryDisabledReason({ ...ok, status: 'closed' }))
  assert.ok(retryDisabledReason({ ...ok, retrying: true }))
  assert.ok(retryDisabledReason({ ...ok, lastPrompt: null }))
})

test('relayDisabledReason', () => {
  assert.equal(relayDisabledReason({ hasSession: true, status: 'idle', hasAssistantMessage: true }), undefined)
  assert.ok(relayDisabledReason({ hasSession: true, status: 'running', hasAssistantMessage: true }))
  assert.ok(relayDisabledReason({ hasSession: true, status: 'idle', hasAssistantMessage: false }))
})

test('mention: query only while choosing; options exclude own agent', () => {
  assert.equal(mentionQuery('@'), '')
  assert.equal(mentionQuery('@cod'), 'cod')
  assert.equal(mentionQuery('@codex 看看'), null)
  assert.equal(mentionQuery('hi @codex'), null)
  assert.deepEqual(mentionOptions('', 'claude'), ['codex', 'dsh', 'glm', 'gemini', 'agy'])
  assert.deepEqual(mentionOptions('de', 'claude'), ['dsh'])
  assert.deepEqual(mentionOptions('cl', 'claude'), [])
})

test('parseMention reads agent and instruction, rejects unknown or self', () => {
  assert.deepEqual(parseMention('@Codex 帮我审一下\n谢谢', 'claude'), { agentId: 'codex', instruction: '帮我审一下\n谢谢' })
  assert.deepEqual(parseMention('@deepseek', 'claude'), { agentId: 'dsh', instruction: '' })
  assert.equal(parseMention('@claude hi', 'claude'), null)
  assert.equal(parseMention('@nobody hi', 'claude'), null)
  assert.equal(parseMention('hello @codex', 'claude'), null)
})

test('switchableModels merges the in-use model without duplicating', () => {
  const row = { descriptor: {}, health: null, models: [{ value: 'a', name: 'Alpha' }] } as never
  assert.deepEqual(switchableModels(row, { model: 'b' }), [{ value: 'a', name: 'Alpha' }, { value: 'b', name: 'b' }])
  assert.deepEqual(switchableModels(row, { model: 'a' }), [{ value: 'a', name: 'Alpha' }])
  assert.deepEqual(switchableModels(null, { model: null }), [])
})

const session = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id, agentId: 'claude', externalId: null, cwd: '/w', title: '新话题', status: 'idle', model: null,
  createdAt: 1, updatedAt: 1, lastStopReason: null, error: null, tags: ['opened-by:owner'], ...patch,
})

test('findReusableEmptyTopic picks only untouched default topics of that employee', () => {
  assert.equal(findReusableEmptyTopic([session('a')], {}, 'claude'), 'a')
  assert.equal(findReusableEmptyTopic([session('a')], {}, 'codex'), null)
  assert.equal(findReusableEmptyTopic([session('a', { title: '修登录' })], {}, 'claude'), null)
  assert.equal(findReusableEmptyTopic([session('a', { lastStopReason: 'end_turn' })], {}, 'claude'), null)
  assert.equal(findReusableEmptyTopic([session('a', { status: 'running' })], {}, 'claude'), null)
  assert.equal(findReusableEmptyTopic([session('a')], { a: [{ kind: 'message', role: 'user' }] }, 'claude'), null)
  assert.equal(findReusableEmptyTopic([session('a', { tags: ['opened-by:owner', 'archived'] })], {}, 'claude'), null)
  // someone else's empty topic stays folded rather than being reused in front of the owner
  assert.equal(findReusableEmptyTopic([session('a', { tags: ['opened-by:codex'] })], {}, 'claude'), null)
  assert.equal(findReusableEmptyTopic([session('a', { tags: [] })], {}, 'claude'), null)
  // newest wins when several are empty
  assert.equal(findReusableEmptyTopic([session('a', { updatedAt: 1 }), session('b', { updatedAt: 5 })], {}, 'claude'), 'b')
})

test('sameItem: identical payloads match, any visible change does not', () => {
  const content = text('hi')
  const a = transcriptItems([ev({ kind: 'message', role: 'assistant', content }, 1)], new Set())[0]
  const again = transcriptItems([ev({ kind: 'message', role: 'assistant', content }, 1)], new Set())[0]
  assert.equal(sameItem(a, again), true)
  const other = transcriptItems([ev({ kind: 'message', role: 'assistant', content: text('hi') }, 1)], new Set())[0]
  assert.equal(sameItem(a, other), false)
  const tool = (status: string) =>
    transcriptItems([ev({ kind: 'tool.call', toolCallId: 't', title: 'x', toolKind: 'read', status }, 1)], new Set())[0]
  assert.equal(sameItem(tool('pending'), tool('pending')), true)
  assert.equal(sameItem(tool('pending'), tool('completed')), false)
})

const opts = [
  { value: '{"id":"pro"}', name: 'V4-Pro' },
  { value: '{"id":"flash"}', name: 'V4-Flash' },
]

test('modelDisplayName: session model first, then default, then first choice; never the raw value', () => {
  assert.equal(modelDisplayName(opts, '{"id":"flash"}', '{"id":"pro"}'), 'V4-Flash')
  assert.equal(modelDisplayName(opts, null, '{"id":"flash"}'), 'V4-Flash')
  assert.equal(modelDisplayName(opts, null, null), 'V4-Pro')
  assert.equal(modelDisplayName(opts, '{"id":"gone"}', null), '默认模型')
  assert.equal(modelDisplayName([], '{"id":"x"}', null), '默认模型')
  assert.equal(modelDisplayName([{ value: 'a', name: '' }], 'a', null), '默认模型')
})

test('modelChoices lists only what the agent advertises', () => {
  assert.deepEqual(modelChoices(null), [])
  assert.deepEqual(modelChoices({ models: null }), [])
  assert.equal(modelChoices({ models: opts }).length, 2)
})

test('modelPickerState explains each blocker', () => {
  assert.deepEqual(modelPickerState({ status: 'idle', choices: opts, switching: false }), { disabled: false })
  assert.ok(modelPickerState({ status: 'running', choices: opts, switching: false }).reason)
  assert.ok(modelPickerState({ status: 'closed', choices: opts, switching: false }).reason)
  assert.ok(modelPickerState({ status: 'idle', choices: [], switching: false }).reason)
  assert.equal(modelPickerState({ status: 'idle', choices: opts, switching: true }).disabled, true)
})

test('GLM model list: only GLM-named entries, one per name (sonnet alias wins), no default', () => {
  const all = [
    { value: 'default', name: 'Default (recommended)' },
    { value: 'opus', name: 'GLM-5.3' },
    { value: 'sonnet', name: 'GLM-5.3' },
    { value: 'haiku', name: 'GLM-5.3-Flash' },
    { value: 'fable', name: 'Fable 5.1' },
  ]
  assert.deepEqual(glmModels(all).map((o) => o.value), ['sonnet', 'haiku'])
  assert.deepEqual(modelChoices({ models: all, descriptor: { id: 'glm' } }).map((o) => o.value), ['sonnet', 'haiku'])
  assert.equal(modelChoices({ models: all, descriptor: { id: 'claude' } }).length, 5)
  assert.equal(modelChoices({ models: all }).length, 5)
  assert.deepEqual(glmModels([{ value: 'a', name: 'GLM-X' }, { value: 'b', name: 'GLM-X' }]).map((o) => o.value), ['a'])
})
