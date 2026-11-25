import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelOption } from '@trident/protocol'
import {
  offeredModels,
  pickNewSessionDefaults,
  readNewSessionDefaults,
  rememberNewSessionDefaults,
} from './new-session-defaults.ts'

const storageKey = 'trident-new-session-defaults'
const options = (...values: string[]): ModelOption[] => values.map((value) => ({ value, name: value }))

test('remembered defaults are kept per agent', () => {
  window.localStorage.removeItem(storageKey)
  rememberNewSessionDefaults('dsh', { cwd: '/work/a', model: 'v4-pro' })
  rememberNewSessionDefaults('codex', { cwd: '/work/b', model: 'terra' })

  const remembered = readNewSessionDefaults()
  assert.deepEqual(remembered.dsh, { cwd: '/work/a', model: 'v4-pro' })
  assert.deepEqual(remembered.codex, { cwd: '/work/b', model: 'terra' })
})

test('cwd precedence is remembered, then the most common cwd, then the hub default', () => {
  const base = { commonCwd: '/common', cwdDefault: '/hub', modelOptions: options('m'), defaultModel: 'm' }
  assert.equal(pickNewSessionDefaults({ ...base, remembered: { cwd: '/remembered', model: 'm' } }).cwd, '/remembered')
  assert.equal(pickNewSessionDefaults({ ...base, remembered: null }).cwd, '/common')
  assert.equal(pickNewSessionDefaults({ ...base, remembered: null, commonCwd: '' }).cwd, '/hub')
})

test('a remembered model is used while the agent still offers it', () => {
  const picked = pickNewSessionDefaults({
    remembered: { cwd: '/w', model: 'v4-pro' },
    commonCwd: '',
    cwdDefault: '/hub',
    modelOptions: options('v4-flash', 'v4-pro'),
    defaultModel: 'v4-flash',
  })
  assert.equal(picked.model, 'v4-pro')
})

test('a remembered model that is not in the current list falls back to the default model', () => {
  const picked = pickNewSessionDefaults({
    remembered: { cwd: '/w', model: 'retired-model' },
    commonCwd: '',
    cwdDefault: '/hub',
    modelOptions: options('v4-flash', 'v4-pro'),
    defaultModel: 'v4-flash',
  })
  assert.equal(picked.model, 'v4-flash')
  assert.equal(
    pickNewSessionDefaults({
      remembered: null,
      commonCwd: '',
      cwdDefault: '/hub',
      modelOptions: options('first', 'second'),
      defaultModel: null,
    }).model,
    'first',
  )
})

test('corrupt or wrong-shape stored data reads as nothing remembered', () => {
  window.localStorage.setItem(storageKey, '{not json')
  assert.deepEqual(readNewSessionDefaults(), {})

  // An array whose items look like valid records must still read as nothing remembered.
  window.localStorage.setItem(storageKey, JSON.stringify([{ cwd: '/ok', model: 'm' }]))
  assert.deepEqual(readNewSessionDefaults(), {})

  window.localStorage.setItem(storageKey, JSON.stringify({ dsh: { cwd: '/ok', model: 'm' }, codex: { cwd: 7 } }))
  assert.deepEqual(readNewSessionDefaults(), { dsh: { cwd: '/ok', model: 'm' } })
})

test('blocked storage never throws', () => {
  const storage = window.localStorage
  const blocked = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('blocked') },
    removeItem: () => { throw new Error('blocked') },
  }
  Object.defineProperty(window, 'localStorage', { value: blocked, configurable: true })
  try {
    assert.deepEqual(readNewSessionDefaults(), {})
    assert.doesNotThrow(() => rememberNewSessionDefaults('dsh', { cwd: '/w', model: 'm' }))
  } finally {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  }
})

test('offered models are what the agent advertises, falling back to the known list', () => {
  const advertised = options('v4-flash', 'v4-pro')
  const known = options('old-model')
  assert.deepEqual(offeredModels(advertised, known), advertised)
  assert.deepEqual(offeredModels(null, known), known)
  assert.deepEqual(offeredModels([], known), known)
})
