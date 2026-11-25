import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRecord } from '@trident/protocol'
import { readDrafts } from './draft-storage.ts'

type WindowEvents = {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
  dispatchEvent(event: Event): boolean
}

const eventListeners = new Map<string, Set<(event: Event) => void>>()
Object.assign(window as unknown as WindowEvents, {
  addEventListener: (type: string, listener: (event: Event) => void) => {
    const listeners = eventListeners.get(type) ?? new Set()
    listeners.add(listener)
    eventListeners.set(type, listeners)
  },
  removeEventListener: (type: string, listener: (event: Event) => void) => {
    eventListeners.get(type)?.delete(listener)
  },
  dispatchEvent: (event: Event) => {
    for (const listener of eventListeners.get(event.type) ?? []) listener(event)
    return true
  },
})

const { actions, createInitialState, flushDrafts, getState } = await import('./store.ts')

const storageKey = 'trident-drafts'
const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

const session = (id: string): SessionRecord => ({
  id,
  agentId: 'agent-a',
  externalId: null,
  cwd: '/work',
  title: id,
  status: 'idle',
  model: null,
  createdAt: 1,
  updatedAt: 1,
  lastStopReason: null,
  error: null,
  tags: [],
})

test('the initial store state reads persisted drafts', () => {
  window.localStorage.setItem(storageKey, JSON.stringify({
    saved: { text: '恢复的草稿', updatedAt: 1 },
  }))
  assert.deepEqual(createInitialState().drafts, { saved: '恢复的草稿' })
  window.localStorage.removeItem(storageKey)
})

test('setDraft persists a new draft after the debounce expires', async () => {
  window.localStorage.removeItem(storageKey)
  actions.setDraft('debounced', '稍后写入')
  assert.equal(readDrafts().debounced, undefined)

  await wait(350)
  assert.equal(readDrafts().debounced, '稍后写入')
})

test('pagehide immediately writes a draft still waiting for its debounce', () => {
  window.localStorage.removeItem(storageKey)
  actions.setDraft('pagehide', '马上写入')
  window.dispatchEvent(new Event('pagehide'))

  assert.equal(readDrafts().pagehide, '马上写入')
})

test('removeSession clears the persisted draft', () => {
  actions.applyMessage({
    type: 'hello',
    version: 'draft-remove',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('removed')],
  })
  actions.setDraft('removed', '要删掉')
  flushDrafts()
  assert.equal(readDrafts().removed, '要删掉')

  actions.removeSession('removed')
  assert.equal(readDrafts().removed, undefined)
})

test('hello prunes drafts for missing sessions and writes the result', () => {
  actions.applyMessage({
    type: 'hello',
    version: 'draft-hello-before',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('kept'), session('gone')],
  })
  actions.setDraft('kept', '保留')
  actions.setDraft('gone', '清理')
  flushDrafts()

  actions.applyMessage({
    type: 'hello',
    version: 'draft-hello-after',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('kept')],
  })

  assert.deepEqual(getState().drafts, { kept: '保留' })
  assert.deepEqual(readDrafts(), { kept: '保留' })
})

test('refreshSessions prunes drafts for missing sessions and writes the result', async () => {
  actions.applyMessage({
    type: 'hello',
    version: 'draft-refresh-before',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('refresh-kept'), session('refresh-gone')],
  })
  actions.setDraft('refresh-kept', '保留')
  actions.setDraft('refresh-gone', '清理')
  flushDrafts()

  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([session('refresh-kept')]))
  try {
    await actions.refreshSessions()
  } finally {
    globalThis.fetch = previousFetch
  }

  assert.deepEqual(getState().drafts, { 'refresh-kept': '保留' })
  assert.deepEqual(readDrafts(), { 'refresh-kept': '保留' })
})

test('clearing a persisted draft removes it from storage immediately', () => {
  actions.setDraft('cleared', '发出去就清掉')
  flushDrafts()
  assert.equal(readDrafts().cleared, '发出去就清掉')

  actions.setDraft('cleared', '')
  assert.equal(readDrafts().cleared, undefined)
})
