import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { ClaudeHolder } from '@trident/protocol'
import {
  conversationTitle, defaultClaudeEnvironment, historyEvents, isClaudeNativeId,
  projectOf, readClaudeHolders, readDesktopRecords,
} from './claude-conversations.js'
import type { ClaudeHistoryMessage } from './claude-conversations.js'

const id = '9f718e3e-b981-4541-af10-c047c6bfa8e5'

const tempDir = async (t: TestContext): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'trident-claude-reader-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('the holder registry reads only live numeric registrations and tolerates partial writes', async t => {
  const configDir = await tempDir(t)
  const dir = join(configDir, 'sessions')
  const env = { ...defaultClaudeEnvironment(), configDir, isAlive: (pid: number) => pid === 11 || pid === 22 }
  assert.deepEqual(await readClaudeHolders(env), new Map())
  await mkdir(dir)
  for (const [name, value] of Object.entries({
    '11.json': { pid: 11, sessionId: id, entrypoint: 'claude-desktop', status: 'idle' },
    '22.json': { sessionId: 'other' }, '33.json': { sessionId: id },
    '44.json': { pid: 11, sessionId: id }, '11.json.bak': { sessionId: id },
    'not-a-pid.json': { pid: 11, sessionId: id },
  })) await writeFile(join(dir, name), JSON.stringify(value))
  await writeFile(join(dir, '55.json'), '{')
  const holders = [{ pid: 11, entrypoint: 'claude-desktop', status: 'idle' }]
  assert.deepEqual(await readClaudeHolders(env), new Map<string, ClaudeHolder[]>([
    [id, holders], ['other', [{ pid: 22, entrypoint: null, status: null }]],
  ]))
  assert.deepEqual(await readClaudeHolders(env, id), holders)
  assert.deepEqual(await readClaudeHolders(env, id.toUpperCase()), holders)
  assert.deepEqual(await readClaudeHolders(env, 'missing'), [])
})

test('the default liveness probe counts EPERM as alive and ESRCH as gone', t => {
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(signal, 0)
    if (pid !== 1) throw Object.assign(new Error(), { code: pid === 2 ? 'EPERM' : 'ESRCH' })
    return true
  })
  const { isAlive } = defaultClaudeEnvironment()
  assert.deepEqual([1, 2, 3].map(isAlive), [true, true, false])
})

test('the native opener uses the absolute macOS command in the background and reports launch failures', async t => {
  let failure: Error | null = null
  const open = t.mock.method(childProcess, 'execFile', (_command: string, _args: string[], _opts: unknown, done: (error: Error | null) => void) => {
    done(failure)
  })
  syncBuiltinESMExports()
  try {
    const url = 'claude://resume?session=' + id
    const { openUrl } = defaultClaudeEnvironment()
    assert.equal(await openUrl(url), process.platform === 'darwin')
    if (process.platform === 'darwin') {
      assert.deepEqual(open.mock.calls[0].arguments.slice(0, 2), ['/usr/bin/open', ['-g', url]])
      failure = new Error('desktop unavailable')
      assert.equal(await openUrl(url), false)
    } else {
      assert.equal(open.mock.callCount(), 0)
    }
  } finally {
    open.mock.restore()
    syncBuiltinESMExports()
  }
})

test('the desktop sidebar indexes current and prior IDs across accounts and skips unreadable records', async t => {
  const desktopStoreDir = await tempDir(t)
  const env = { ...defaultClaudeEnvironment(), desktopStoreDir }
  const first = join(desktopStoreDir, 'account', 'org')
  const second = join(desktopStoreDir, 'another-account', 'another-org')
  await mkdir(first, { recursive: true })
  await mkdir(second, { recursive: true })
  await writeFile(join(first, 'local_one.json'), JSON.stringify({
    cliSessionId: 'current', priorCliSessionIds: ['previous', 'older', null], isArchived: true,
  }))
  await writeFile(join(second, 'local_two.json'), JSON.stringify({ cliSessionId: 'active' }))
  await writeFile(join(first, 'local_bad.json'), '{')
  await writeFile(join(first, 'settings.json'), JSON.stringify({ cliSessionId: 'ignored' }))
  await writeFile(join(desktopStoreDir, 'local_wrong_level.json'), JSON.stringify({ cliSessionId: 'ignored' }))
  assert.deepEqual(await readDesktopRecords(env), new Map([
    ['current', { listed: true, archived: true }], ['previous', { listed: true, archived: true }],
    ['older', { listed: true, archived: true }], ['active', { listed: true, archived: false }],
  ]))
  for (const missing of [null, join(first, 'absent'), join(first, 'settings.json')]) {
    assert.equal(await readDesktopRecords({ ...env, desktopStoreDir: missing }), null)
  }
})

test('project roots fold subfolders, missing paths and linked worktrees into the repository', async t => {
  const dir = await tempDir(t)
  const root = join(dir, 'main')
  const gitdir = join(root, '.git', 'worktrees', 'feature')
  const subfolder = join(root, 'node_modules', '@trident')
  const worktree = join(dir, 'feature')
  await mkdir(gitdir, { recursive: true })
  await mkdir(subfolder, { recursive: true })
  await mkdir(worktree)
  for (const target of [gitdir, relative(worktree, gitdir)]) {
    await writeFile(join(worktree, '.git'), `gitdir: ${target}\n`)
    for (const cwd of [root, subfolder, join(subfolder, 'gone', 'child'), worktree, join(worktree, 'gone')]) {
      assert.deepEqual(await projectOf(cwd), { root, name: 'main' })
    }
  }
  for (const cwd of [dir, join(dir, 'gone')]) assert.deepEqual(await projectOf(cwd), { root: cwd, name: cwd.split('/').at(-1) })
  assert.equal(await projectOf(null), null)
})

test('titles prefer custom names, collapse whitespace and clip by Unicode code point', () => {
  assert.equal(conversationTitle({ customTitle: ' My\n  title  ', summary: 'Other' }), 'My title')
  assert.equal(conversationTitle({ customTitle: '  ', summary: '\n Old\tname ' }), 'Old name')
  assert.equal(conversationTitle({ summary: ' \t' }), 'Claude 对话')
  assert.equal(conversationTitle({ summary: '🌱'.repeat(201) }), '🌱'.repeat(200))
  assert.equal(isClaudeNativeId(id), true)
  assert.equal(isClaudeNativeId(id.toUpperCase()), true)
  for (const bad of [id.slice(1), id.replace('9', 'z'), 'ses_123456789abc', id + '/other']) assert.equal(isClaudeNativeId(bad), false)
})

const message = (type: ClaudeHistoryMessage['type'], content: unknown, fields: Partial<ClaudeHistoryMessage> = {}): ClaudeHistoryMessage =>
  ({ uuid: 'message-id', type, message: { content }, ...fields })

test('history preserves visible block order, tool links, image placeholders, timestamps and compaction', () => {
  const date = '2026-11-25T01:02:03.456Z'
  const { events, compacted, omitted } = historyEvents(id, [
    message('system', 'system detail'), message('user', 'hidden', { is_meta: true }),
    message('user', 'summary', { isCompactSummary: true, is_meta: true }),
    message('user', 'Question', { timestamp: date }),
    message('assistant', [
      { type: 'thinking', thinking: 'Thought' }, { type: 'thinking', signature: 'hidden' },
      { type: 'text', text: 'Answer' }, { type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'ls\n  -a' } },
    ], { timestamp: 1700 }),
    message('user', [
      { type: 'tool_result', tool_use_id: 'tool1', is_error: true, content: [{ type: 'text', text: 'denied' }] },
      { type: 'image', source: { data: 'private-image' } },
      { type: 'tool_result', tool_use_id: 'tool2', content: 'ok' },
    ]),
  ])
  assert.equal(compacted, true)
  assert.equal(omitted, 0)
  const addressed = events.filter(e => 'sessionId' in e)
  assert.equal(addressed.length, events.length)
  assert.deepEqual(addressed.map(e => [e.sessionId, e.seq, e.ts]), [
    [id, 1, Date.parse(date)], [id, 2, 1700], [id, 3, 1700], [id, 4, 1700], [id, 5, 0], [id, 6, 0], [id, 7, 0],
  ])
  assert.deepEqual(addressed.map(({ sessionId, seq, ts, ...event }) => event), [
    { kind: 'message', role: 'user', content: [{ type: 'text', text: 'Question' }] },
    { kind: 'message', role: 'thought', content: [{ type: 'text', text: 'Thought' }] },
    { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
    { kind: 'tool.call', toolCallId: 'tool1', title: 'Bash: ls -a', toolKind: 'execute', status: 'completed', input: { command: 'ls\n  -a' } },
    { kind: 'tool.update', toolCallId: 'tool1', status: 'failed', output: 'denied' },
    { kind: 'message', role: 'user', content: [{ type: 'text', text: '[图片]' }] },
    { kind: 'tool.update', toolCallId: 'tool2', status: 'completed', output: 'ok' },
  ])
})

test('history limits SDK messages before conversion, even when compacted or hidden messages fall outside the window', () => {
  const messages = [
    message('user', 'summary', { isCompactSummary: true }), message('assistant', 'earlier'),
    message('system', 'skip'), message('assistant', [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]),
  ]
  const result = historyEvents(id, messages, 2)
  assert.equal(result.compacted, true)
  assert.equal(result.omitted, 2)
  assert.equal(result.events.length, 2)
  const many = Array.from({ length: 410 }, (_, i) => message('user', String(i)))
  for (const limit of [undefined, 401]) {
    const { events, omitted } = historyEvents(id, many, limit)
    assert.equal(omitted, 10)
    assert.equal(events.length, 400)
    assert.deepEqual(events[0], { kind: 'message', role: 'user', content: [{ type: 'text', text: '10' }], sessionId: id, ts: 0, seq: 1 })
  }
})

test('tool classification, one-line summaries and nested payload limits apply to historical events', () => {
  const long = 'x'.repeat(4001)
  for (const [kind, names] of Object.entries({
    execute: ['Bash'], read: ['Read'], edit: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
    search: ['Glob', 'Grep'], fetch: ['WebFetch', 'WebSearch'], think: ['Task', 'Agent'], other: ['Custom'],
  })) {
    for (const name of names) {
      const input = { command: '\n ', file_path: ' \n' + long, description: 'lower priority', nested: [{ values: ['short', true, null] }] }
      const { events } = historyEvents(id, [
        message('assistant', [{ type: 'tool_use', id: 't', name, input }]),
        message('user', [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: long }] }]),
      ])
      const [call, result] = events
      assert.ok(call.kind === 'tool.call' && result.kind === 'tool.update')
      assert.equal(call.toolKind, kind)
      assert.equal(call.title, name + ': ' + 'x'.repeat(120))
      assert.deepEqual(call.input, { ...input, file_path: input.file_path.slice(0, 4000) })
      assert.equal(result.output, 'x'.repeat(4000))
    }
  }
})

test('history cuts off unknown tool input below depth six and budgets strings separately for each call', () => {
  const deep = { next: [{ next: [{ next: [{ atSix: { deeper: 'hidden' } }] }] }] }
  const half = '🌱'.repeat(4000)
  const wide = [half, half, 'omitted']
  Object.defineProperty(wide, 3, { get() { throw new Error('read past input budget') } })
  const { events } = historyEvents(id, [message('assistant', [deep, wide, [half, half]].map((input, i) => (
    { type: 'tool_use', id: String(i), name: 'Custom', input }
  )))])
  const inputs = events.map(event => { assert.ok(event.kind === 'tool.call'); return event.input })
  assert.deepEqual(inputs[0], { next: [{ next: [{ next: [{ atSix: '…' }] }] }] })
  assert.deepEqual(inputs[1], [half, '🌱'.repeat(3999) + '…'])
  assert.deepEqual(inputs[2], [half, half])
})

test('tool result arrays stop reading blocks at 4000 characters including separators', () => {
  const content = [{ type: 'text', text: '🌱'.repeat(3997) }, { type: 'text', text: 'done' }]
  Object.defineProperty(content, 2, { get() { throw new Error('read past output budget') } })
  const { events } = historyEvents(id, [message('user', [
    { type: 'tool_result', tool_use_id: 'first', content },
    { type: 'tool_result', tool_use_id: 'second', content: 'next' },
  ])])
  assert.deepEqual(events.map(event => { assert.ok(event.kind === 'tool.update'); return event.output }), [
    '🌱'.repeat(3997) + '\ndo', 'next',
  ])
})
