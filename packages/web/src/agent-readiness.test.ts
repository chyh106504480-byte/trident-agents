import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentHealth } from '@trident/protocol'
import type { AgentRow } from './api.ts'
import { agentReadiness } from './agent-readiness.ts'

const row = (health: Partial<AgentHealth> | null): AgentRow => ({
  descriptor: { id: 'dsh', kind: 'dsh', label: 'DeepSeek Harness', blurb: '', transport: 'acp', command: 'dsh', args: [], enabled: true },
  health: health === null
    ? null
    : {
        id: 'dsh',
        installed: true,
        version: '1.0.0',
        authenticated: true,
        detail: '',
        remedy: null,
        checkedAt: 1,
        ...health,
      },
  models: null,
  efforts: null,
}) as AgentRow

test('an agent without a health reading yet counts as ready', () => {
  assert.deepEqual(agentReadiness(row(null)), { ok: true })
})

test('a missing agent row counts as ready', () => {
  assert.deepEqual(agentReadiness(null), { ok: true })
})

test('an agent that is not installed is not ready and says so', () => {
  assert.deepEqual(agentReadiness(row({ installed: false, authenticated: null })), {
    ok: false,
    reason: 'DeepSeek Harness没有安装',
  })
})

test('an agent that is not logged in is not ready and carries the health detail', () => {
  const result = agentReadiness(row({ authenticated: false, detail: '凭据已过期，请重新登录' }))
  assert.deepEqual(result, { ok: false, reason: 'DeepSeek Harness还没登录：凭据已过期，请重新登录' })
})

test('the not-logged-in detail is cut to 120 characters counted in code points', () => {
  const detail = `${'😀'.repeat(119)}甲乙`
  const result = agentReadiness(row({ authenticated: false, detail }))
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.reason, `DeepSeek Harness还没登录：${'😀'.repeat(119)}甲`)
})

test('an unknown login state counts as ready', () => {
  assert.deepEqual(agentReadiness(row({ authenticated: null })), { ok: true })
})
