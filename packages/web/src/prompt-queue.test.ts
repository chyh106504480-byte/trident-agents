import assert from 'node:assert/strict'
import test from 'node:test'
import type { ServerMessage } from './api.ts'
import { queuedPromptHeld, queuedPromptToSend } from './prompt-queue.ts'

const turnEnd = (sessionId: string, seq: number, stopReason = 'end_turn'): ServerMessage => ({
  type: 'event',
  event: { kind: 'turn.end', sessionId, promptId: 'p', stopReason, seq, ts: seq },
}) as ServerMessage

test('a normal turn end releases the parked prompt for that session', () => {
  assert.deepEqual(queuedPromptToSend(turnEnd('a', 7), { a: '下一句' }, new Set()), {
    sessionId: 'a',
    text: '下一句',
    key: 'a:7',
  })
})

test('an errored or cancelled turn end keeps the parked prompt', () => {
  assert.equal(queuedPromptToSend(turnEnd('a', 7, 'error'), { a: '下一句' }, new Set()), null)
  assert.equal(queuedPromptToSend(turnEnd('a', 7, 'cancelled'), { a: '下一句' }, new Set()), null)
})

test('the same turn end is only acted on once', () => {
  assert.equal(queuedPromptToSend(turnEnd('a', 7), { a: '下一句' }, new Set(['a:7'])), null)
})

test('another session ending does not release this session prompt', () => {
  assert.equal(queuedPromptToSend(turnEnd('b', 7), { a: '下一句' }, new Set()), null)
})

test('messages other than a turn end release nothing', () => {
  const hello = { type: 'hello', version: 'v', agents: [], sessions: [] } as unknown as ServerMessage
  assert.equal(queuedPromptToSend(hello, { a: '下一句' }, new Set()), null)
  const start = { type: 'event', event: { kind: 'turn.start', sessionId: 'a', promptId: 'p', seq: 1, ts: 1 } } as ServerMessage
  assert.equal(queuedPromptToSend(start, { a: '下一句' }, new Set()), null)
})

test('a parked prompt is held only after a turn that did not end normally', () => {
  assert.equal(queuedPromptHeld('idle', 'error', true), true)
  assert.equal(queuedPromptHeld('idle', 'cancelled', true), true)
  assert.equal(queuedPromptHeld('idle', 'end_turn', true), false)
  assert.equal(queuedPromptHeld('running', 'error', true), false)
  assert.equal(queuedPromptHeld('idle', 'error', false), false)
  assert.equal(queuedPromptHeld('idle', null, true), false)
})
