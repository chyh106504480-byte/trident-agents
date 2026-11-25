import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { TaskRecord } from '@trident/protocol'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBridgeServer } from './bin.js'
import type { HubClient } from './client.js'
import { decisionWaitNotice, reviseSpendNotice, summarizeTask, summarizeWithCounts } from './task-summary.js'

const NOW = 1_700_000_001_000
const HOUR_MS = 60 * 60 * 1000

const task = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'tsk_123456789abc',
  title: 'Return task summaries',
  brief: 'Do not return this to the CEO',
  project: '/project',
  files: ['packages/mcp/src/bin.ts'],
  tier: 'core',
  model: 'gpt-5.6-sol',
  assignee: 'codex',
  reviewer: 'codex',
  createdBy: 'claude',
  status: 'needs_attention',
  attention: null,
  limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 3_000, stallMs: 1_000 },
  cycle: 1,
  attempt: 2,
  repairs: 1,
  reviewRound: 1,
  baseRef: 'abcdef',
  branch: 'trident/task',
  worktree: '/project/.trident/worktrees/tsk_123456789abc',
  workerSessionId: 'ses_123456789abc',
  usage: { tokens: 100, turns: 2 },
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  endedAt: null,
  ...overrides,
})

describe('summarizeTask', () => {
  it('preserves quota_wait and does not count a quota-waiting child as final', () => {
    const waiting = task({ status: 'quota_wait', attention: null })
    assert.equal(summarizeTask(waiting).status, 'quota_wait')
    const lead = summarizeTask(task({ mode: 'lead' }), [waiting, task({ status: 'accepted' })])
    assert.deepEqual(lead.subtaskCounts, { total: 2, final: 1 })
  })
  it('returns exactly the contract fields without the brief or files', () => {
    const summary = summarizeTask(task(), undefined, NOW)

    assert.deepEqual(Object.keys(summary).sort(), [
      'assignee', 'attempt', 'attention', 'createdAt', 'cycle', 'effort', 'id', 'mode', 'model',
      'parentTaskId', 'reviewer', 'status', 'tier', 'title', 'turnBudget', 'updatedAt', 'usage', 'waitNotice',
    ])
    assert.equal(summary.waitNotice, null)
    assert.equal('brief' in summary, false)
    assert.equal('files' in summary, false)
  })

  it('includes cumulative usage and the current turn budget', () => {
    const summary = summarizeTask(task({ turnAllowance: 12, usage: { tokens: 123_456, turns: 8, cachedTokens: 100_000 } }))
    assert.deepEqual(summary.usage, { tokens: 123_456, turns: 8, cachedTokens: 100_000 })
    assert.deepEqual(summary.turnBudget, { used: 8, allowance: 12 })
  })

  it('uses null for legacy cached usage and turn allowance', () => {
    const summary = summarizeTask(task())
    assert.deepEqual(summary.usage, { tokens: 100, turns: 2, cachedTokens: null })
    assert.equal(summary.turnBudget, null)
    assert.equal(summarizeTask(task({ usage: { tokens: 10, turns: 1, cachedTokens: 0 } })).usage.cachedTokens, 0)
  })

  it('defaults missing usage in fake hub records to zero without throwing', () => {
    const withoutUsage = task()
    Reflect.deleteProperty(withoutUsage, 'usage')
    assert.deepEqual(summarizeTask(withoutUsage).usage, { tokens: 0, turns: 0, cachedTokens: null })
    assert.equal(summarizeTask(withoutUsage).turnBudget, null)
    assert.deepEqual(summarizeTask({ ...withoutUsage, turnAllowance: 6 }).turnBudget, { used: 0, allowance: 6 })
  })

  it('includes explicit and legacy thinking effort', () => {
    assert.equal(summarizeTask(task({ effort: 'ultra' })).effort, 'ultra')
    assert.equal(summarizeTask(task({ effort: null })).effort, null)
    assert.equal(summarizeTask(task()).effort, null)
  })

  it('keeps a null attention and reduces an attention message to its first line', () => {
    assert.equal(summarizeTask(task()).attention, null)
    assert.deepEqual(
      summarizeTask(task({
        status: 'needs_attention',
        attention: { reason: 'gate_exhausted', message: 'The gate failed\r\nRun tests again' },
      })).attention,
      { reason: 'gate_exhausted', message: 'The gate failed' },
    )
  })

  it('defaults mode to solo and parentTaskId to null for legacy records', () => {
    const summary = summarizeTask(task())
    assert.equal(summary.mode, 'solo')
    assert.equal(summary.parentTaskId, null)
  })

  it('keeps an explicit mode and parentTaskId', () => {
    const summary = summarizeTask(task({ mode: 'lead', parentTaskId: 'tsk_0123456789ab' }))
    assert.equal(summary.mode, 'lead')
    assert.equal(summary.parentTaskId, 'tsk_0123456789ab')
    assert.equal('subtaskCounts' in summary, false)
  })

  it("counts a lead's sub-tasks by final status from its detail", () => {
    const subtasks = [
      task({ id: 'tsk_000000000001', status: 'accepted' }),
      task({ id: 'tsk_000000000002', status: 'rejected' }),
      task({ id: 'tsk_000000000003', status: 'cancelled' }),
      task({ id: 'tsk_000000000004', status: 'waiting' }),
      task({ id: 'tsk_000000000005', status: 'needs_attention' }),
    ]
    const summary = summarizeTask(task({ mode: 'lead' }), subtasks)
    assert.deepEqual(summary.subtaskCounts, { total: 5, final: 3 })
    assert.equal('subtasks' in summary, false)
  })

  it('omits subtaskCounts rather than fabricating zero without the detail', () => {
    const withoutChildren = summarizeTask(task({ mode: 'lead' }))
    assert.equal('subtaskCounts' in withoutChildren, false)
  })

  it('does not attach subtaskCounts to a solo task even when given children', () => {
    const summary = summarizeTask(task({ mode: 'solo' }), [task({ id: 'tsk_000000000001' })])
    assert.equal('subtaskCounts' in summary, false)
  })

  it('never exposes subtasks, brief or files even for a lead with children', () => {
    const summary = summarizeTask(task({ mode: 'lead' }), [task({ id: 'tsk_000000000001' })])
    assert.equal('subtasks' in summary, false)
    assert.equal('brief' in summary, false)
    assert.equal('files' in summary, false)
    assert.deepEqual(summary.subtaskCounts, { total: 1, final: 0 })
  })
})

describe('decisionWaitNotice', () => {
  for (const status of ['awaiting_acceptance', 'needs_attention'] as const) {
    for (const [elapsed, expected] of [
      [119 * 60 * 1000, null],
      [2 * HOUR_MS, '已等 2 小时'],
      [2 * HOUR_MS + 59 * 60 * 1000, '已等 2 小时'],
      [47 * HOUR_MS, '已等 47 小时'],
      [48 * HOUR_MS, '已等 2 天'],
      [71 * HOUR_MS, '已等 2 天'],
    ] as const) {
      it(`formats ${elapsed} ms waiting in ${status}`, () => {
        const record = task({ status, updatedAt: NOW - elapsed })
        assert.equal(decisionWaitNotice(record, NOW), expected)
        assert.equal(summarizeTask(record, undefined, NOW).waitNotice, expected)
      })
    }
  }

  it('omits notices for old final, running and quota-waiting tasks', () => {
    for (const status of ['accepted', 'rejected', 'cancelled', 'queued', 'preparing', 'implementing', 'gating', 'reviewing', 'waiting', 'quota_wait'] as const) {
      const record = task({ status, updatedAt: NOW - 100 * HOUR_MS })
      assert.equal(decisionWaitNotice(record, NOW), null)
      assert.equal(summarizeTask(record, undefined, NOW).waitNotice, null)
    }
  })

  it('omits notices when the status transition is in the future', () => {
    assert.equal(decisionWaitNotice(task({ updatedAt: NOW + HOUR_MS }), NOW), null)
  })
})

describe('reviseSpendNotice', () => {
  it('includes cycle-three spending, cached reads and remaining turns on one line', () => {
    const notice = reviseSpendNotice(task({ cycle: 3, turnAllowance: 12, usage: { tokens: 125_000, turns: 8, cachedTokens: 100_000 } }))
    assert.match(notice!, /第 3 个周期；累计 8 轮，token 12\.5万（其中缓存重读 10\.0万）/u)
    assert.match(notice!, /Codex 口径，含缓存重读，不等于额度/u)
    assert.match(notice!, /熔断还剩 4 轮/u)
    assert.match(notice!, /考虑 reject 后拆小重派/u)
    assert.doesNotMatch(notice!, /[\r\n]/u)
  })

  it('omits the notice in cycle two or when cycle is not a number', () => {
    for (const cycle of [1, 2, undefined, null, '3', NaN]) {
      assert.equal(reviseSpendNotice(task({ cycle } as never)), null)
    }
  })

  it('describes legacy tasks as exempt from the fuse and tolerates missing usage', () => {
    const legacy = task({ cycle: 3 })
    assert.match(reviseSpendNotice(legacy)!, /累计 2 轮，token 100/u)
    assert.match(reviseSpendNotice(legacy)!, /这是熔断规则之前建的任务，不受熔断限制/u)
    assert.doesNotMatch(reviseSpendNotice(legacy)!, /其中缓存重读/u)
    Reflect.deleteProperty(legacy, 'usage')
    assert.match(reviseSpendNotice(legacy)!, /累计 0 轮，token 0/u)
  })

  it('formats token boundaries and zero cached reads and clamps remaining turns to zero', () => {
    for (const [tokens, formatted] of [[9999, '9999'], [10_000, '1.0万'], [100_000_000, '1.0亿'], [125_000_000, '1.3亿']] as const) {
      const notice = reviseSpendNotice(task({ cycle: 4, turnAllowance: 1, usage: { tokens, turns: 2, cachedTokens: 0 } }))
      assert.ok(notice!.includes(`token ${formatted}（其中缓存重读 0）`))
      assert.match(notice!, /熔断还剩 0 轮/u)
    }
  })
})

describe('task spending through MCP', () => {
  it('adds spendNotice only to revise summaries from cycle three and advertises the spending rules', { timeout: 10_000 }, async () => {
    let record = task({ cycle: 3, turnAllowance: 12 })
    const hub = {
      async assignTask() { return record },
      async decideTask() { return record },
      async listTasks() { return [record] },
    } as unknown as HubClient
    const server = createBridgeServer({ hub, leadTaskId: null })
    const client = new Client({ name: 'task-spending-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 })
        assert.equal(result.isError, undefined)
        const content = result.content as { type: string; text?: string }[]
        return JSON.parse(content.find((item) => item.type === 'text')!.text!)
      }
      const revised = await call('trident_task_decide', { taskId: record.id, action: 'revise', note: '再检查' })
      assert.equal(revised.spendNotice, reviseSpendNotice(record))
      assert.deepEqual(revised.turnBudget, { used: 2, allowance: 12 })
      for (const action of ['accept', 'reject', 'cancel']) {
        assert.equal('spendNotice' in await call('trident_task_decide', { taskId: record.id, action }), false)
      }
      const assigned = await call('trident_task_assign', { project: '/project', title: '测试', brief: '测试花费', files: ['src/task.ts'] })
      assert.equal('spendNotice' in assigned, false)
      const listed = await call('trident_task_list', {})
      assert.equal('spendNotice' in listed[0], false)
      record = { ...record, cycle: 2 }
      assert.equal('spendNotice' in await call('trident_task_decide', { taskId: record.id, action: 'revise', note: '再检查' }), false)
      const tools = (await client.listTools()).tools
      assert.match(tools.find((tool) => tool.name === 'trident_task_assign')!.description!, /默认 6 轮.*revise 续额/u)
      assert.match(tools.find((tool) => tool.name === 'trident_task_decide')!.description!, /第 3 个周期起会附花费提醒/u)
    } finally {
      await client.close()
      await server.close()
    }
  })
})

describe('summarizeWithCounts', () => {
  const lead = task({ mode: 'lead' })

  it('passes now through solo, lead detail and failed detail summaries', async () => {
    const now = NOW + 2 * HOUR_MS
    const solo = await summarizeWithCounts(task(), async () => {
      assert.fail('A solo summary must not read detail')
    }, undefined, now)
    const withDetail = await summarizeWithCounts(lead, async () => ({ ...lead, steps: [], subtasks: [] }), undefined, now)
    const withoutSubtasks = await summarizeWithCounts(lead, async () => ({ ...lead, steps: [] }), undefined, now)
    const failedDetail = await summarizeWithCounts(lead, async () => {
      throw new TridentError('task_not_found', 'gone')
    }, undefined, now)
    for (const summary of [solo, withDetail, withoutSubtasks, failedDetail]) {
      assert.equal(summary.waitNotice, '已等 2 小时')
    }
    const fresh = await summarizeWithCounts(lead, async () => ({ ...lead, steps: [] }), undefined, NOW)
    assert.equal(fresh.waitNotice, null)
  })

  it('omits subtaskCounts when the detail has no subtasks field', async () => {
    const summary = await summarizeWithCounts(lead, async () => ({ ...lead, steps: [] }))
    assert.equal('subtaskCounts' in summary, false)
  })

  it('omits subtaskCounts when the detail read fails', async () => {
    const summary = await summarizeWithCounts(lead, async () => {
      throw new TridentError('task_not_found', 'gone')
    })
    assert.equal('subtaskCounts' in summary, false)
  })

  it('reports zero for an explicit empty subtasks array', async () => {
    const summary = await summarizeWithCounts(lead, async () => ({ ...lead, steps: [], subtasks: [] }))
    assert.deepEqual(summary.subtaskCounts, { total: 0, final: 0 })
  })

  it('reads the detail for this task id and passes the signal through', async () => {
    const signal = new AbortController().signal
    let requested: { id: string; signal?: AbortSignal } | undefined
    const summary = await summarizeWithCounts(lead, async (id, received) => {
      requested = { id, signal: received }
      return { ...lead, steps: [], subtasks: [task({ status: 'accepted' })] }
    }, signal)
    assert.deepEqual(requested, { id: lead.id, signal })
    assert.deepEqual(summary.subtaskCounts, { total: 1, final: 1 })
  })

  it('rethrows a cancelled detail read instead of reporting it as unknown', async () => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      summarizeWithCounts(
        lead,
        async () => { throw new TridentError('cancelled', 'cancelled') },
        controller.signal,
      ),
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
  })
})
