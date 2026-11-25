import assert from 'node:assert/strict'
import test from 'node:test'
import { markManualRename, mayAutoRename, wasManuallyRenamed } from './rename-guard.ts'

test('auto-naming needs the untouched default title and no manual rename', () => {
  const none = new Set<string>()
  assert.equal(mayAutoRename({ id: 'a', title: '新话题' }, none), true)
  assert.equal(mayAutoRename({ id: 'a', title: '我改的' }, none), false)
  assert.equal(mayAutoRename({ id: 'a', title: '新话题' }, new Set(['a'])), false)
  assert.equal(mayAutoRename({ id: 'b', title: '新话题' }, new Set(['a'])), true)
  assert.equal(mayAutoRename(undefined, none), false)
})

test('a manual rename is remembered from the moment it starts, even if the title is still the default', () => {
  assert.equal(wasManuallyRenamed('s1'), false)
  assert.equal(mayAutoRename({ id: 's1', title: '新话题' }), true)
  markManualRename('s1')
  assert.equal(wasManuallyRenamed('s1'), true)
  assert.equal(mayAutoRename({ id: 's1', title: '新话题' }), false)
})
