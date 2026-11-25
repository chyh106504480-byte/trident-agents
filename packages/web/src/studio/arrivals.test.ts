import assert from 'node:assert/strict'
import test from 'node:test'
import { burstLimit, planArrivals } from './arrivals.ts'

const base = { ready: true, wasReady: true }

test('the first render, or history still loading, animates nothing but remembers everything', () => {
  const first = planArrivals({ seen: null, keys: ['a', 'b'], ready: true, wasReady: true })
  assert.deepEqual(first.fresh, [])
  assert.deepEqual([...first.seen], ['a', 'b'])
  assert.deepEqual(planArrivals({ seen: new Set(), keys: ['a'], ready: false, wasReady: false }).fresh, [])
})

test('the commit where history lands is not a live arrival', () => {
  const plan = planArrivals({ seen: new Set(), keys: ['a', 'b', 'c'], ready: true, wasReady: false })
  assert.deepEqual(plan.fresh, [])
  assert.equal(plan.seen.size, 3)
})

test('only keys not seen before are fresh, in display order', () => {
  const plan = planArrivals({ ...base, seen: new Set(['a']), keys: ['a', 'b', 'c'] })
  assert.deepEqual(plan.fresh, ['b', 'c'])
  assert.deepEqual([...plan.seen].sort(), ['a', 'b', 'c'])
})

test('an unchanged list, or text growing inside an existing message, animates nothing', () => {
  assert.deepEqual(planArrivals({ ...base, seen: new Set(['a', 'b']), keys: ['a', 'b'] }).fresh, [])
})

test('a burst larger than the limit is a resync, not news', () => {
  const keys = Array.from({ length: burstLimit + 1 }, (_, i) => `k${i}`)
  assert.deepEqual(planArrivals({ ...base, seen: new Set(), keys }).fresh, [])
  assert.equal(planArrivals({ ...base, seen: new Set(), keys: keys.slice(0, burstLimit) }).fresh.length, burstLimit)
})

test('quiet keys (a streamed answer committing) do not replay', () => {
  const plan = planArrivals({ ...base, seen: new Set(['streaming-assistant']), keys: ['message-9'], quiet: new Set(['message-9']) })
  assert.deepEqual(plan.fresh, [])
  assert.ok(plan.seen.has('message-9'))
})

test('keys that left the list are kept so they cannot re-animate if they return', () => {
  const plan = planArrivals({ ...base, seen: new Set(['a', 'b']), keys: ['a'] })
  assert.ok(plan.seen.has('b'))
})
