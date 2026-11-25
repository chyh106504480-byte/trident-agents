import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesSessionFilter } from './session-filter.ts'

const session = (title: string, cwd: string): { title: string; cwd: string } => ({ title, cwd })

test('a blank or whitespace-only query does not filter anything', () => {
  assert.equal(matchesSessionFilter('', session('Alpha', '/work/alpha')), true)
  assert.equal(matchesSessionFilter('   ', session('Alpha', '/work/alpha')), true)
  assert.equal(matchesSessionFilter('\t\n ', session('Alpha', '/work/alpha')), true)
})

test('matching ignores case on both the title and the cwd', () => {
  assert.equal(matchesSessionFilter('ALPHA', session('Alpha', '/work/Beta')), true)
  assert.equal(matchesSessionFilter('beta', session('Alpha', '/work/Beta')), true)
  assert.equal(matchesSessionFilter('gamma', session('Alpha', '/work/Beta')), false)
})

test('every term must hit, even when the hits are split across title and cwd', () => {
  const target = session('Alpha', '/work/beta')
  // One term lives in the title, the other only in the cwd.
  assert.equal(matchesSessionFilter('alpha beta', target), true)
  assert.equal(matchesSessionFilter('alpha   beta', target), true)
  assert.equal(matchesSessionFilter('alpha gamma', target), false)
})

test('Chinese titles match', () => {
  assert.equal(matchesSessionFilter('筛选', session('筛选目标会话', '/work')), true)
  assert.equal(matchesSessionFilter('不存在的词', session('筛选目标会话', '/work')), false)
})

test('a fragment of the cwd matches', () => {
  assert.equal(matchesSessionFilter('deepseek', session('Alpha', '/Users/x/DeepSeek Harness')), true)
  assert.equal(matchesSessionFilter('harness', session('Alpha', '/Users/x/DeepSeek Harness')), true)
})
