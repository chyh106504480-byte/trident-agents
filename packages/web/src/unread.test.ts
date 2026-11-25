import assert from 'node:assert/strict'
import test from 'node:test'
import { clearUnread, clearVisibleUnread, markUnread, shouldMarkUnread } from './unread.ts'

test('shouldMarkUnread flags only live, out-of-view turn ends', () => {
  assert.equal(shouldMarkUnread('completed', [], 's'), true)
  assert.equal(shouldMarkUnread('error', [], 's'), true)
  assert.equal(shouldMarkUnread('cancelled', [], 's'), false)
  assert.equal(shouldMarkUnread('completed', ['s'], 's'), false)
  assert.equal(shouldMarkUnread('completed', ['other'], 's'), true)
})

test('set helpers never mutate the input and track membership correctly', () => {
  const base: ReadonlySet<string> = new Set(['a', 'b'])

  const marked = markUnread(base, 'c')
  assert.equal(marked.has('c'), true)
  assert.equal(base.has('c'), false)

  const cleared = clearUnread(base, 'a')
  assert.equal(cleared.has('a'), false)
  assert.equal(base.has('a'), true)

  const visibleCleared = clearVisibleUnread(new Set(['a', 'b', 'c']), ['a', 'c'])
  assert.deepEqual([...visibleCleared].sort(), ['b'])
})
