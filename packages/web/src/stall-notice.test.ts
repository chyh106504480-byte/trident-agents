import assert from 'node:assert/strict'
import test from 'node:test'
import type { StoredEvent } from '@trident/protocol'
import { stallNotice, stallNoticeText } from './stall-notice.ts'

const event = (value: Record<string, unknown>): StoredEvent => ({
  sessionId: 's',
  ...value,
  seq: (value.seq as number) ?? 1,
  ts: (value.ts as number) ?? 1,
}) as StoredEvent

const start = event({ kind: 'turn.start', promptId: 'p', seq: 1, ts: 0 })
const thinking = event({ kind: 'message.delta', role: 'thought', text: '等待中…', seq: 2, ts: 10 })
const stall = (idleMs: number, ts: number, hint: string | null = '可能是额度到了上限。') =>
  event({ kind: 'turn.stall', promptId: 'p', idleMs, hint, seq: 3, ts })

test('a running session whose newest event is a stall shows how long it has been quiet, with the hint', () => {
  const notice = stallNotice([start, thinking, stall(120_000, 1_000)], 'running', 1_000)
  assert.deepEqual(notice, { promptId: 'p', idleMs: 120_000, hint: '可能是额度到了上限。' })
  assert.equal(stallNoticeText(notice!), '已经 2 分钟没有新动静')
})

test('the silence keeps counting between the hub\'s stall events', () => {
  const notice = stallNotice([start, stall(120_000, 1_000)], 'running', 1_000 + 90_000)
  assert.equal(notice?.idleMs, 210_000)
  assert.equal(stallNoticeText(notice!), '已经 3 分钟没有新动静')
})

test('any later turn event takes the notice away, but a session update does not', () => {
  const moved = event({ kind: 'message.delta', role: 'assistant', text: '好了', seq: 4, ts: 2_000 })
  assert.equal(stallNotice([start, stall(120_000, 1_000), moved], 'running', 3_000), null)
  const usage = event({ kind: 'usage', used: 1, max: 2, seq: 4, ts: 2_000 })
  assert.equal(stallNotice([start, stall(120_000, 1_000), usage], 'running', 3_000), null)
  const updated = event({ kind: 'session.updated', sessionId: 's', patch: { title: '新标题' }, seq: 4, ts: 2_000 })
  assert.deepEqual(stallNotice([start, stall(120_000, 1_000), updated], 'running', 3_000), {
    promptId: 'p',
    idleMs: 122_000,
    hint: '可能是额度到了上限。',
  })
})

test('no notice once the session is not running, or before anything has happened', () => {
  assert.equal(stallNotice([start, stall(120_000, 1_000)], 'idle', 1_000), null)
  assert.equal(stallNotice([start, stall(120_000, 1_000)], 'error', 1_000), null)
  assert.equal(stallNotice([start, stall(120_000, 1_000)], null, 1_000), null)
  assert.equal(stallNotice([], 'running', 1_000), null)
  assert.equal(stallNotice([start, thinking], 'running', 1_000), null)
})

test('a hub set to warn sooner than a minute is described in seconds, and the hint may be absent', () => {
  const notice = stallNotice([stall(30_000, 5_000, null)], 'running', 5_000)
  assert.equal(notice?.hint, null)
  assert.equal(stallNoticeText(notice!), '已经 30 秒没有新动静')
})

test('a clock that reads earlier than the stall never shortens it', () => {
  assert.equal(stallNotice([stall(120_000, 5_000)], 'running', 4_000)?.idleMs, 120_000)
})
