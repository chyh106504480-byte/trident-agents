import assert from 'node:assert/strict'
import test from 'node:test'
import type { ClaudeConversation, StoredEvent } from '@trident/protocol'
import {
  claudeSharedTag,
  desktopGroups,
  holderNote,
  isClaudeShared,
  liveSeqOffset,
  sharedTranscript,
} from './claude-native.ts'

const conversation = (nativeId: string, patch: Partial<ClaudeConversation> = {}): ClaudeConversation => ({
  nativeId,
  title: nativeId,
  cwd: '/repo/a',
  project: { root: '/repo/a', name: 'a' },
  createdAt: 1,
  updatedAt: 1,
  desktop: { listed: true, archived: false },
  holders: [],
  sessionId: null,
  ...patch,
})

const ev = (seq: number, ts: number, event: Record<string, unknown>): StoredEvent =>
  ({ seq, ts, sessionId: 's', ...event }) as StoredEvent
const user = (seq: number, ts: number, text: string): StoredEvent =>
  ev(seq, ts, { kind: 'message', role: 'user', content: [{ type: 'text', text }] })
const reply = (seq: number, ts: number, text: string): StoredEvent =>
  ev(seq, ts, { kind: 'message', role: 'assistant', content: [{ type: 'text', text }] })
const start = (seq: number, ts: number): StoredEvent => ev(seq, ts, { kind: 'turn.start', promptId: `p${seq}` })
const end = (seq: number, ts: number): StoredEvent => ev(seq, ts, { kind: 'turn.end', promptId: 'p', stopReason: 'end_turn' })
const texts = (events: StoredEvent[]): string[] =>
  events.map((e) => (e.kind === 'message' ? e.content.map((c) => (c.type === 'text' ? c.text : '')).join('') : e.kind))

test('the shared tag matches the hub and marks shared sessions only', () => {
  assert.equal(claudeSharedTag, 'claude:shared')
  assert.equal(isClaudeShared({ agentId: 'claude', tags: ['opened-by:owner', 'claude:shared'] }), true)
  assert.equal(isClaudeShared({ agentId: 'claude', tags: ['opened-by:owner'] }), false)
  assert.equal(isClaudeShared({ agentId: 'codex', tags: ['claude:shared'] }), false)
})

test('holders read as the desktop app first, anything else by entrypoint and pid', () => {
  assert.equal(holderNote([]), null)
  assert.equal(holderNote([{ pid: 9, entrypoint: 'claude-desktop', status: 'idle' }]), '桌面版开着这条对话')
  assert.equal(holderNote([{ pid: 9, entrypoint: 'claude-desktop', status: 'busy' }]), '桌面版正在回答')
  assert.equal(
    holderNote([{ pid: 7, entrypoint: 'sdk-ts', status: null }, { pid: 9, entrypoint: 'claude-desktop', status: 'idle' }]),
    '桌面版开着这条对话',
  )
  assert.equal(holderNote([{ pid: 7, entrypoint: null, status: null }]), '被另一个 Claude 进程占用（未知来源，进程 7）')
})

test('the fold groups by project, hides bound and archived conversations, newest first', () => {
  const groups = desktopGroups([
    conversation('old-a', { updatedAt: 10 }),
    conversation('new-a', { updatedAt: 30 }),
    conversation('b', { updatedAt: 20, cwd: '/repo/b/sub', project: { root: '/repo/b', name: 'b' } }),
    conversation('bound', { updatedAt: 99, sessionId: 'ses_1' }),
    conversation('archived', { updatedAt: 98, desktop: { listed: true, archived: true } }),
    conversation('unknown-desktop', { updatedAt: 5, desktop: null }),
    conversation('no-cwd', { updatedAt: 4, cwd: null, project: null }),
    conversation('held', { updatedAt: 3, cwd: '/x/y', project: null, holders: [{ pid: 1, entrypoint: 'claude-desktop', status: 'idle' }] }),
  ])
  assert.deepEqual(groups.map((g) => g.name), ['a', 'b', '没有目录', 'y'])
  assert.deepEqual(groups[0].rows.map((r) => r.nativeId), ['new-a', 'old-a', 'unknown-desktop'])
  assert.equal(groups[0].updatedAt, 30)
  assert.equal(groups[1].root, '/repo/b')
  assert.equal(groups[3].rows[0].holder, '桌面版开着这条对话')
})

test('a shared thread falls back to the live log until the history arrives', () => {
  const live = [user(1, 100, 'hi'), start(2, 100), reply(3, 200, 'yo'), end(4, 210)]
  assert.deepEqual(texts(sharedTranscript(null, live, null)), ['hi', 'turn.start', 'yo', 'turn.end'])
})

test('history read after the last turn ended stands alone, plus that turn’s errors', () => {
  const history = [user(1, 100, 'hi'), reply(2, 200, 'yo')]
  const live = [user(10, 100, 'hi'), start(11, 100), ev(12, 150, { kind: 'error', message: 'boom' }), end(13, 210)]
  const thread = sharedTranscript(history, live, 300)
  assert.deepEqual(texts(thread), ['hi', 'yo', 'error'])
  assert.equal(thread[2].seq, 12 + liveSeqOffset)
})

test('a running turn follows the history, which is cut where that turn began', () => {
  const history = [user(1, 50, 'earlier'), reply(2, 60, 'ok'), user(3, 5000, 'now')]
  const live = [user(10, 50, 'earlier'), start(11, 50), end(12, 70), user(13, 5000, 'now'), start(14, 5000), reply(15, 5100, 'partial')]
  assert.deepEqual(texts(sharedTranscript(history, live, 4000)), ['earlier', 'ok', 'now', 'turn.start', 'partial'])
})

test('a turn that ended after the history was read is still shown from the live log', () => {
  const history = [user(1, 50, 'earlier'), reply(2, 60, 'ok')]
  const live = [user(13, 5000, 'now'), start(14, 5000), reply(15, 5100, 'done'), end(16, 5200)]
  assert.deepEqual(texts(sharedTranscript(history, live, 4000)), ['earlier', 'ok', 'now', 'turn.start', 'done', 'turn.end'])
})

test('without any Trident turn the history is the whole thread', () => {
  const history = [user(1, 50, 'desktop only')]
  const live = [ev(1, 10, { kind: 'session.created', agentId: 'claude', cwd: '/r', title: 't' })]
  assert.deepEqual(texts(sharedTranscript(history, live, 20)), ['desktop only'])
})

test('the desktop app’s scratch folders fold into one group', () => {
  const scratch = (id: string, n: number) => {
    const cwd = `/Users/you/Library/Application Support/Claude/scratch-workspaces/a/b/scratch-2026-11-0${n}-abc`
    return conversation(id, { updatedAt: n, cwd, project: { root: cwd, name: `scratch-2026-11-0${n}-abc` } })
  }
  const groups = desktopGroups([scratch('s1', 1), scratch('s2', 2), conversation('a', { updatedAt: 3 })])
  assert.deepEqual(groups.map((g) => [g.name, g.rows.map((r) => r.nativeId)]), [['a', ['a']], ['桌面版草稿（没有项目）', ['s2', 's1']]])
  assert.equal(groups[1].root, null)
})

test('desktop turns between two Trident turns survive while the next one runs', () => {
  const history = [user(1, 50, 'earlier'), reply(2, 60, 'ok'), user(3, 3000, 'from desktop'), reply(4, 3100, 'desktop answer'), user(5, 5001, 'now')]
  const live = [
    user(10, 50, 'earlier'), start(11, 50), end(12, 70),
    ev(13, 71, { kind: 'session.updated', patch: { status: 'idle' } }),
    user(14, 5000, 'now'), ev(15, 5000, { kind: 'session.updated', patch: { status: 'running' } }), start(16, 5000), reply(17, 5100, 'partial'),
  ]
  assert.deepEqual(texts(sharedTranscript(history, live, 4000)), [
    'earlier', 'ok', 'from desktop', 'desktop answer', 'now', 'session.updated', 'turn.start', 'partial',
  ])
})
