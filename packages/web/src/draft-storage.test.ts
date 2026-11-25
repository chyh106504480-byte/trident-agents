import assert from 'node:assert/strict'
import test from 'node:test'
import { readDrafts, writeDrafts } from './draft-storage.ts'

const storageKey = 'trident-drafts'

test('draft storage drops corrupt, wrong-shape, non-string, and empty entries', () => {
  window.localStorage.setItem(storageKey, '{not json')
  assert.deepEqual(readDrafts(), {})

  window.localStorage.setItem(storageKey, JSON.stringify(['not an object']))
  assert.deepEqual(readDrafts(), {})

  window.localStorage.setItem(storageKey, JSON.stringify({
    kept: 'draft',
    number: 7,
    empty: '',
    malformed: { text: 'missing timestamp' },
  }))
  assert.deepEqual(readDrafts(), { kept: 'draft' })
})

test('draft storage keeps the fifty most recently modified entries', () => {
  const stored = Object.fromEntries(
    Array.from({ length: 51 }, (_value, index) => [
      `session-${index}`,
      { text: `draft ${index}`, updatedAt: index },
    ]),
  )
  window.localStorage.setItem(storageKey, JSON.stringify(stored))

  const drafts = readDrafts()
  assert.equal(Object.keys(drafts).length, 50)
  assert.equal(drafts['session-0'], undefined)
  assert.equal(drafts['session-50'], 'draft 50')
})

test('draft storage truncates a draft by code point without splitting emoji', () => {
  const text = `${'a'.repeat(19_999)}😀x`
  writeDrafts({ session: text })

  const stored = readDrafts().session
  assert.equal(Array.from(stored).length, 20_000)
  assert.equal(stored.endsWith('😀'), true)
})

test('writing no drafts removes the storage key', () => {
  writeDrafts({ session: 'draft' })
  assert.notEqual(window.localStorage.getItem(storageKey), null)

  writeDrafts({})
  assert.equal(window.localStorage.getItem(storageKey), null)
})

test('blocked draft storage writes do not throw', () => {
  const storage = window.localStorage
  const blocked = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('blocked') },
    removeItem: () => { throw new Error('blocked') },
  }
  Object.defineProperty(window, 'localStorage', { value: blocked, configurable: true })
  try {
    assert.doesNotThrow(() => writeDrafts({ session: 'draft' }))
  } finally {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  }
})

test('a draft evicted by the cap does not come back ahead of drafts edited since', () => {
  window.localStorage.removeItem(storageKey)
  const ids = Array.from({ length: 51 }, (_value, index) => `session-${index}`)
  const drafts = Object.fromEntries(ids.map((id) => [id, `draft ${id}`]))
  writeDrafts(drafts, new Set(ids))
  const evicted = ids.filter((id) => readDrafts()[id] === undefined)
  assert.equal(evicted.length, 1)

  // The evicted draft is still in memory but untouched; another draft is edited.
  const edited = ids.find((id) => id !== evicted[0]) ?? ''
  writeDrafts({ ...drafts, [edited]: 'edited again' }, new Set([edited]))

  const stored = readDrafts()
  assert.equal(Object.keys(stored).length, 50)
  assert.equal(stored[evicted[0]], undefined)
  assert.equal(stored[edited], 'edited again')
})

/** What localStorage itself holds, bypassing the read-side cap and truncation. */
const rawStoredDrafts = (): Record<string, { text: string; updatedAt: number }> =>
  JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')

test('writing drafts keeps at most fifty entries in storage itself', () => {
  window.localStorage.removeItem(storageKey)
  const ids = Array.from({ length: 51 }, (_value, index) => `raw-${index}`)
  writeDrafts(Object.fromEntries(ids.map((id) => [id, `draft ${id}`])), new Set(ids))

  assert.equal(Object.keys(rawStoredDrafts()).length, 50)
})

test('writing a draft truncates it in storage itself, not only when it is read back', () => {
  window.localStorage.removeItem(storageKey)
  writeDrafts({ long: `${'a'.repeat(20_000)}tail` }, new Set(['long']))

  assert.equal(Array.from(rawStoredDrafts().long.text).length, 20_000)
})
