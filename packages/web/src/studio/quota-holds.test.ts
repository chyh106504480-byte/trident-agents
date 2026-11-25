import assert from 'node:assert/strict'
import test from 'node:test'
import type { QuotaHold } from '@trident/protocol'
import { activeQuotaHolds, formatNewYorkTime, nextQuotaExpiry, quotaHoldConfirm, quotaHoldKey, quotaHoldView } from './quota-holds.js'

const hold = (patch: Partial<QuotaHold> = {}): QuotaHold => ({
  agentId: 'codex',
  model: null,
  kind: 'wait',
  until: Date.parse('2026-07-01T19:30Z'),
  source: 'adapter',
  reason: '  usage limit reached\n ',
  taskId: 'task-1',
  setAt: 1,
  strikes: 1,
  ...patch,
})

test('activeQuotaHolds excludes elapsed holds including the exact expiry for arrays and records', () => {
  const holds = [hold({ until: 99 }), hold({ until: 100 }), hold({ until: 101 })]
  const before = [...holds]
  assert.deepEqual(activeQuotaHolds(holds, 100), [holds[2]])
  assert.deepEqual(activeQuotaHolds({ old: holds[0], exact: holds[1], active: holds[2] }, 100), [holds[2]])
  assert.deepEqual(holds, before)
  assert.deepEqual(activeQuotaHolds({}, 100), [])
})

test('activeQuotaHolds sorts studio agents before unknown agents without reordering the input', () => {
  const ids = ['zebra', 'gemini', 'dsh', 'alpha', 'codex', 'glm', 'claude']
  const holds = ids.map((agentId) => hold({ agentId }))
  const expected = ['claude', 'codex', 'dsh', 'glm', 'gemini', 'alpha', 'zebra']
  assert.deepEqual(activeQuotaHolds(holds, 0).map((h) => h.agentId), expected)
  assert.deepEqual(activeQuotaHolds(Object.fromEntries(holds.map((h) => [h.agentId, h])), 0).map((h) => h.agentId), expected)
  assert.deepEqual(holds.map((h) => h.agentId), ids)
})

test('nextQuotaExpiry finds the earliest active expiry and returns null without active holds', () => {
  assert.equal(nextQuotaExpiry([130, 99, 100, 120].map((until) => hold({ until })), 100), 120)
  assert.equal(nextQuotaExpiry([hold({ until: 99 }), hold({ until: 100 })], 100), null)
  assert.equal(nextQuotaExpiry([], 100), null)
})

test('formatNewYorkTime observes summer, winter and the New York midnight date', () => {
  assert.equal(formatNewYorkTime(Date.parse('2026-07-01T19:30Z')), '7月1日 15:30')
  assert.equal(formatNewYorkTime(Date.parse('2026-01-15T20:05Z')), '1月15日 15:05')
  assert.equal(formatNewYorkTime(Date.parse('2026-10-21T04:30Z')), '10月21日 00:30')
  assert.equal(formatNewYorkTime(Date.parse('2026-10-21T03:05Z')), '10月20日 23:05')
})

test('quotaHoldView uses the wait and balance copy and trims reasons', () => {
  assert.deepEqual(quotaHoldView(hold()), {
    agent: 'Codex',
    title: '额度用完',
    when: '预计 7月1日 15:30 恢复（纽约时间）',
    reason: 'usage limit reached',
  })
  assert.deepEqual(quotaHoldView(hold({ agentId: 'dsh', kind: 'balance', reason: '  Insufficient Balance  ' })), {
    agent: 'DeepSeek',
    title: '余额不足',
    when: '充值后解除；最早 7月1日 15:30 可重试（纽约时间）',
    reason: 'Insufficient Balance',
  })
})

test('quotaHoldView falls back to the unknown agent id, including inherited object names', () => {
  for (const agentId of ['custom-agent', 'constructor', 'toString']) {
    assert.equal(quotaHoldView(hold({ agentId })).agent, agentId)
  }
})

test('quotaHoldConfirm explains the prerequisite and uses the display name or unknown id', () => {
  assert.equal(quotaHoldConfirm(hold()), '只有换了账号、额度确实恢复时才需要解除。确定解除 Codex 的挂起？')
  assert.equal(quotaHoldConfirm(hold({ kind: 'balance', agentId: 'dsh' })), '只有充值之后才需要解除。确定解除 DeepSeek 的挂起？')
  assert.equal(quotaHoldConfirm(hold({ agentId: 'custom-agent' })), '只有换了账号、额度确实恢复时才需要解除。确定解除 custom-agent 的挂起？')
})

test('same-member model holds have separate keys, rows, names and confirmations', () => {
  const holds = ['gemini-4-hydrogen', 'gemini-4-argon'].map((model) => hold({ agentId: 'agy', model }))
  const keyed = Object.fromEntries(holds.map((h) => [quotaHoldKey(h.agentId, h.model), h]))
  const rows = activeQuotaHolds(keyed, 0)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((h) => h.model), ['gemini-4-argon', 'gemini-4-hydrogen'])
  for (const h of rows) {
    assert.ok(quotaHoldView(h).agent.endsWith(`（${h.model}）`))
    assert.ok(quotaHoldConfirm(h).includes(`（${h.model}）`))
  }
  assert.notEqual(quotaHoldKey('agy', null), quotaHoldKey('agy', 'null'))
})
