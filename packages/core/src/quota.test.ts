import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it, mock } from 'node:test'
import zlib from 'node:zlib'
import { TridentError } from '@trident/protocol'
import type { OrgSpec, QuotaHold, QuotaUsage, ReviewVerdict, StoredEvent, TaskRecord } from '@trident/protocol'
import { formatQuotaHoldMessage, formatQuotaRecoveryTime, normalizeQuotaModel, quotaHoldForFailure } from './agents.js'
import { readCodexRateLimits } from './codex-adapter.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { mockDescriptor } from './mock-adapter.js'
import { parseOrg } from './org.js'
import type { Hub } from './registry.js'
import { repairPrompt, reviewRetryPrompt, resumePrompt, reworkPrompt, revisePrompt } from './task-prompts.js'
import { createTaskStore } from './task-store.js'
import type { TaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import {
  createTestHub,
  taskGate,
  knownAgents,
  freshTaskStore,
  workerReportReply,
  reviewReply,
  supervisorOrg,
  supervisorProject,
  fakeTaskDescriptors,
  fakeTaskHub,
  fakeWorktrees,
  createSupervisorFixture,
  assignSupervisorTask,
  leadUpdate,
  waitForTaskStatus,
  waitForTaskStep,
  waitForTestPromise,
  closeSupervisorFixture,
  controlledScheduleTimers,
  deferredTest,
  quotaRolloutLine,
  testQuotaHold,
  fixture,
} from './test-support.js'
import type { FakeTurn } from './test-support.js'

describe('provider quota holds', () => {
  it('gives recently elapsed undated quota clocks a minute before retrying', () => {
    const codex = { agent: { id: 'codex', kind: 'codex' }, message: 'Hit your usage limit. Try again at 3:00 PM.' } as const
    const claude = { agent: { id: 'claude', kind: 'claude' }, message: 'Usage limit reached. Resets 15:00 (UTC)' } as const
    const cases = [
      [codex, '15:00:00', '2026-11-25T15:01:00Z'],
      [codex, '15:00:20', '2026-11-25T15:01:20Z'],
      [claude, '15:14:00', '2026-11-25T15:15:00Z'],
      [codex, '15:15:00', '2026-11-25T15:16:00Z'],
      [codex, '15:16:00', '2026-11-26T15:00:00Z'],
      [claude, '14:55:00', '2026-11-25T15:00:00Z'],
    ] as const
    for (const [provider, time, expected] of cases) {
      const now = Date.parse(`2026-11-25T${time}Z`)
      const hold = quotaHoldForFailure({ ...provider, taskId: 'tsk_clock', localTimeZone: 'UTC', now })
      assert.equal(hold?.source, 'message', time)
      assert.equal(hold.until, Date.parse(expected), time)
    }
  })

  it('retries Gemini daily quota one minute after an exact Pacific midnight reset', () => {
    const now = Date.parse('2026-11-25T08:00:00Z')
    const hold = quotaHoldForFailure({ agent: { id: 'gemini', kind: 'gemini' }, taskId: 'tsk_clock',
      message: 'exhausted your daily quota', localTimeZone: 'UTC', now })
    assert.equal(hold?.source, 'policy')
    assert.equal(hold.until, now + 60_000)
  })

  it('preserves future occurrences on DST changes when resolving an undated quota clock', () => {
    for (const [at, clock, expected] of [
      ['2026-11-01T05:45:00Z', '1:30 AM', '2026-11-01T06:30:00Z'],
      ['2026-03-08T06:00:00Z', '2:30 AM', '2026-03-09T06:30:00Z'],
    ] as const) {
      const hold = quotaHoldForFailure({ agent: { id: 'codex', kind: 'codex' }, taskId: 'tsk_clock',
        message: `Hit your usage limit. Try again at ${clock}.`, localTimeZone: 'America/New_York', now: Date.parse(at) })
      assert.equal(hold?.until, Date.parse(expected), at)
    }
  })

  it('atomically merges quota holds and retains strike history across clearance, rollback and restart', () => {
    const { dir, store } = freshTaskStore()
    const at = Date.parse('2026-10-19T12:00:00Z')
    const hold = testQuotaHold('dsh', at, { kind: 'balance' })
    try {
      store.putQuotaHold(hold)
      assert.equal(store.putQuotaHold({ ...hold, until: at + 1 }).until, hold.until)
      assert.throws(() => store.transaction(() => {
        store.putQuotaHold({ ...hold, until: hold.until + 1_000, strikes: 2 })
        store.clearQuotaHold('dsh')
        throw new TridentError('internal', 'rollback')
      }))
      assert.deepEqual(store.quotaHolds(), [hold])
      store.close()
      const reopened = createTaskStore({ dataDir: dir })
      try {
        assert.deepEqual(reopened.quotaHolds(), [hold])
        reopened.clearQuotaHold('dsh', hold.until)
      } finally { reopened.close() }
      const history = createTaskStore({ dataDir: dir })
      try {
        assert.deepEqual(history.quotaHolds(), [])
        const previous = history.lastQuotaHold('dsh')
        assert.deepEqual(previous, hold)
        const next = quotaHoldForFailure({ agent: { id: 'dsh', kind: 'dsh' }, taskId: hold.taskId,
          message: 'Insufficient Balance', now: hold.until + 1, localTimeZone: 'UTC', previousHold: previous })!
        assert.equal(next.strikes, 2)
        assert.equal(next.until, hold.until + 1 + 60 * 60_000)
      } finally { history.close() }
    } finally { store.close() }
  })

  it('persists the observed Codex usage-limit error with rollout quota and New York budget message', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-codex-')))
    const root = join(home, 'sessions', '2026', '10', '19')
    mkdirSync(root, { recursive: true })
    const at = Date.parse('2026-10-19T12:00:00Z')
    const reset = at + 2 * 60 * 60_000
    writeFileSync(join(root, 'rollout-2026-10-19T12-00-00-thread-quota.jsonl'),
      quotaRolloutLine(at - 1_000, { primary: { used_percent: 0, window_minutes: 300, resets_at: at / 1000 } })
      + quotaRolloutLine(at, {
        primary: { used_percent: 100, window_minutes: 10080, resets_at: reset / 1000 },
        secondary: { used_percent: 100, window_minutes: 300, resets_at: (reset - 1000) / 1000 },
      }))
    const script = join(home, 'codex.cjs')
    const message = "You've hit your usage limit. To continue using Codex, upgrade to Pro (https://openai.com/chatgpt/pricing), or try again at 10:00 AM."
    writeFileSync(script, [
      "if (process.argv.includes('mcp') && process.argv.includes('list')) { process.stdout.write('[]\\n'); process.exit(0) }",
      "if (process.argv.includes('mcp')) process.exit(1)",
      "const say = event => process.stdout.write(JSON.stringify(event) + '\\n')",
      "say({ type: 'thread.started', thread_id: 'thread-quota' })",
      "say({ type: 'turn.started' })",
      `say({ type: 'turn.failed', error: { message: ${JSON.stringify(message)} } })`,
      'process.exitCode = 1',
    ].join('\n'))
    const descriptor = { ...fakeTaskDescriptors[1]!, command: process.execPath, args: [script] }
    const resources = createTestHub([descriptor, ...['claude', 'dsh'].map((id) => ({ ...mockDescriptor, id }))],
      { healthRefreshMs: 0, stallWarnMs: 0, codexHome: home })
    const project = supervisorProject(supervisorOrg({ review: false }))
    const { dir, store } = freshTaskStore()
    const supervisor = createTaskSupervisor({ hub: resources.hub, tasks: store, bus: resources.bus,
      worktrees: fakeWorktrees(project).manager, logger: resources.logger, now: () => at, codexHome: home })
    const updates: StoredEvent[] = []
    resources.bus.subscribe({ kinds: ['quota.update'] }, (event) => {
      updates.push(event)
      assert.equal(store.quotaHolds()[0]?.until, reset, 'event is published after commit')
    })
    try {
      supervisor.start()
      const task = await supervisor.assign({ project, title: '额度', brief: '检查额度', files: ['src/task.ts'], review: false, limits: { maxQuotaWaitMs: 1 } }, 'claude')
      const { task: stopped } = await supervisor.wait(task.id, { timeoutMs: 30_000 })
      assert.equal(stopped.attention?.reason, 'budget')
      assert.equal(stopped.status, 'needs_attention')
      assert.equal(stopped.treeTurns, 1)
      assert.equal(stopped.usage.turns, 1)
      assert.match(stopped.attention!.message, /2026-10-19 10:00（纽约时间）.*adapter/u)
      const errors = resources.hub.events(stopped.workerSessionId!).filter((event) => event.kind === 'error')
      assert.deepEqual(errors.at(-1)?.quota, { resetsAt: reset, window: '10080', source: 'rollout' })
      assert.equal(updates.length, 1)
      assert.equal(resources.hub.events(stopped.workerSessionId!).some((event) => event.kind === 'quota.update'), false)
      const disk = createTaskStore({ dataDir: dir })
      try { assert.deepEqual(disk.quotaHolds(), supervisor.quotaHolds()) } finally { disk.close() }
    } finally {
      await supervisor.dispose()
      await resources.hub.dispose()
      store.close()
      resources.store.close()
    }
  })

  it('skips quota-held queued work, reports the wait and dispatches other agents until expiry', async () => {
    let clock = Date.parse('2026-10-19T12:00:00Z')
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => clock, undefined, timers.setTimer)
    const hold = testQuotaHold('dsh', clock, { kind: 'balance' })
    fixture.store.putQuotaHold(hold)
    const updates: StoredEvent[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => updates.push(event))
    try {
      const held = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      const runnable = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      assert.equal((await fixture.supervisor.wait(runnable.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal(fixture.store.get(held.id)?.status, 'queued')
      assert.match((await fixture.supervisor.report(held.id)).split('\n')[0]!, /^等待 dsh 额度，预计 2026-10-19 09:00（纽约时间） 恢复$/u)
      assert.deepEqual((await fixture.supervisor.org(fixture.project, null)).quotaHolds, [hold])
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'quota expiry timer')
      assert.equal(timer.ms, hold.until - clock)
      clock = hold.until
      timer.fn()
      assert.equal((await fixture.supervisor.wait(held.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.deepEqual(fixture.fakeHub.createCalls.map((call) => call.agentId), ['codex', 'dsh'])
      assert.deepEqual(fixture.supervisor.quotaHolds(), [])
      assert.deepEqual(updates.map((event) => event.kind === 'quota.update' ? event.hold : 'bad'), [null])
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const phase of ['repair', 'peer', 'final', 'verdict retry'] as const) {
    it(`refuses a quota-held ${phase} before tree and token reservation`, async () => {
      const at = Date.parse('2026-10-19T12:00:00Z')
      const org = supervisorOrg({ review: phase !== 'repair' })
      org.members[1]!.budget = { tokensPerDay: 100 }
      if (phase === 'final') org.members[1]!.finalReviewedBy = 'codex'
      let fixture: ReturnType<typeof createSupervisorFixture>
      fixture = createSupervisorFixture(org, undefined, async () => {
        if (phase === 'repair' || phase === 'peer') fixture.store.putQuotaHold(testQuotaHold('codex', at))
        return taskGate({ passed: phase !== 'repair' })
      }, () => at)
      const day = new Date(at).setHours(0, 0, 0, 0)
      const reserve = mock.method(fixture.store, 'reserveTokens')
      try {
        if (phase === 'verdict retry' || phase === 'final') {
          fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' })
        }
        const task = await assignSupervisorTask(fixture, { limits: { maxQuotaWaitMs: 1 } })
        fixture.supervisor.start()
        if (phase === 'verdict retry' || phase === 'final') {
          await waitForTaskStep(fixture, task.id, (step) => step.kind === 'review' && step.sessionId !== null)
          await new Promise<void>((resolve) => setImmediate(resolve))
          fixture.store.putQuotaHold(testQuotaHold('codex', at))
          fixture.fakeHub.finishPending(phase === 'verdict retry' ? 'unusable' : reviewReply('approve', '通过'))
        }
        const result = await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
        assert.equal(result.task.attention?.reason, 'budget')
        const turns = phase === 'repair' || phase === 'peer' ? 1 : 2
        assert.equal(result.task.treeTurns, turns)
        assert.equal(result.task.usage.turns, turns)
        assert.equal(reserve.mock.callCount(), turns)
        assert.equal(fixture.store.reserveTokens('codex', day, 100, 0), true)
        fixture.store.finishTokens('codex', day, 0)
        assert.equal(fixture.fakeHub.prompts.length, turns)
        assert.match(result.task.attention!.message, /纽约时间/u)
      } finally { reserve.mock.restore(); await closeSupervisorFixture(fixture) }
    })
  }

  it('backs off balance failures, extends committed holds and keeps unknown errors as agent_error', async () => {
    const at = Date.parse('2026-10-19T12:00:00Z')
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => at)
    const updates: StoredEvent[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => {
      updates.push(event)
      if (event.kind === 'quota.update' && event.hold) assert.deepEqual(fixture.store.quotaHolds(), [event.hold])
    })
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: '', stopReason: 'error', error: 'Insufficient Balance\ndetail' })
      fixture.supervisor.start()
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /余额不足，需要充值/u)
      assert.equal(stopped.turnAllowance, task.turnAllowance! + 1)
      assert.equal(stopped.treeTurns, 1)
      assert.equal(fixture.supervisor.quotaHolds()[0]?.until, at + 30 * 60_000)
      assert.equal(fixture.supervisor.quotaHolds()[0]?.reason, 'Insufficient Balance')
      await fixture.supervisor.clearQuotaHold('dsh', 'codex')
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: '', stopReason: 'error', error: 'Insufficient Balance' })
      await fixture.supervisor.decide(task.id, { action: 'revise' }, 'claude')
      await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
      assert.equal(fixture.supervisor.quotaHolds()[0]?.strikes, 2)
      assert.equal(fixture.supervisor.quotaHolds()[0]?.until, at + 60 * 60_000)
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: '', stopReason: 'error', error: '429 rate limit' })
      const unknown = await assignSupervisorTask(fixture)
      assert.equal((await fixture.supervisor.wait(unknown.id, { timeoutMs: 5_000 })).task.attention?.reason, 'agent_error')
      assert.equal(updates.length, 3)
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('authorises quota clearance against the hub chart and rescans without automatically revising stopped tasks', async () => {
    const at = Date.now()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
    const hubChart = supervisorOrg({ review: false })
    hubChart.members[2]!.active = false
    const hubRoot = supervisorProject(hubChart)
    Object.defineProperty(fixture.fakeHub.hub, 'repoRoot', { value: hubRoot })
    fixture.store.putQuotaHold(testQuotaHold('codex', at))
    try {
      for (const caller of ['dsh', 'guest', 'owner']) {
        await assert.rejects(fixture.supervisor.clearQuotaHold('codex', caller), { code: 'forbidden' })
      }
      await fixture.supervisor.clearQuotaHold('codex', 'codex')
      assert.deepEqual(fixture.supervisor.quotaHolds(), [])
      fixture.store.putQuotaHold(testQuotaHold('dsh', at))
      await assert.rejects(fixture.supervisor.clearQuotaHold('dsh', 'claude'), { code: 'forbidden' })
      await assert.rejects(fixture.supervisor.clearQuotaHold('dsh', 'dsh'), { code: 'forbidden' })
      await fixture.supervisor.clearQuotaHold('dsh', null)
      assert.deepEqual(fixture.supervisor.quotaHolds(), [])
      assert.deepEqual((await fixture.supervisor.org(fixture.project, null)).quotaHolds, [])
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('restores quota holds before dispatch after supervisor and store restart', async () => {
    const at = Date.now()
    const project = supervisorProject(supervisorOrg({ review: false }))
    const { dir, store } = freshTaskStore()
    const bus = createEventBus()
    const fake = fakeTaskHub(bus, project)
    const worktrees = fakeWorktrees(project).manager
    const open = (tasks: TaskStore) => createTaskSupervisor({ hub: fake.hub, tasks, worktrees, bus,
      logger: createLogger('quota-restart', () => {}), now: () => at })
    let supervisor = open(store)
    const task = await supervisor.assign({ project, title: '恢复', brief: '恢复挂起', files: ['src/task.ts'], assignee: 'dsh', review: false }, 'claude')
    const hold = store.putQuotaHold(testQuotaHold('dsh', at, { kind: 'balance' }))
    await supervisor.dispose()
    store.close()
    const reopened = createTaskStore({ dataDir: dir })
    supervisor = open(reopened)
    try {
      supervisor.start()
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
      assert.equal(supervisor.get(task.id).status, 'queued')
      assert.deepEqual(supervisor.quotaHolds('dsh'), [hold])
      assert.equal(fake.prompts.length, 0)
      await supervisor.clearQuotaHold('dsh', null)
      assert.equal((await supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await supervisor.dispose(); reopened.close() }
  })
})

describe('provider quota adapter and recovery evidence', () => {
  it('uses only the latest Claude rejected metadata, normalises seconds and isolates turns and sessions', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-acp-')))
    const script = join(dir, 'acp.cjs')
    writeFileSync(script, [
      "const readline = require('node:readline')",
      "const say = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')",
      'let seq = 0',
      "readline.createInterface({ input: process.stdin }).on('line', line => {",
      '  const m = JSON.parse(line)',
      "  if (m.method === 'initialize') say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })",
      "  else if (m.method === 'session/new') say({ id: m.id, result: { sessionId: 'quota-session-' + (++seq) } })",
      "  else if (m.method === 'session/prompt') {",
      '    const plan = JSON.parse(m.params.prompt[0].text)',
      '    for (const meta of plan.updates) {',
      "      say({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 100, _meta: { '_claude/rateLimit': meta } } } })",
      '    }',
      "    say({ id: m.id, error: { code: -32603, message: 'Request rejected (429)' } })",
      '  }',
      '})',
    ].join('\n'))
    const descriptor = { ...fakeTaskDescriptors[0]!, command: process.execPath, args: [script] }
    const resources = createTestHub([descriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const reset = Date.parse('2026-10-19T14:00:00Z')
    try {
      const session = await resources.hub.createSession('claude', { cwd: dir })
      const other = await resources.hub.createSession('claude', { cwd: dir })
      const turn = async (id: string, updates: unknown[]) => {
        await resources.hub.promptAndWait(id, JSON.stringify({ updates }), { timeoutMs: 5_000 })
        return resources.hub.events(id).filter((event) => event.kind === 'error').at(-1)!
      }
      const rejected = { status: 'rejected', resetsAt: reset / 1000, rateLimitType: 'seven_day' }
      assert.deepEqual((await turn(session.id, [rejected])).quota,
        { resetsAt: reset, window: 'seven_day', source: 'rate_limit_meta' })
      assert.equal((await turn(other.id, [])).quota, undefined)
      assert.equal((await turn(session.id, [])).quota, undefined)
      for (const status of ['allowed', 'allowed_warning']) {
        const event = await turn(session.id, [rejected, { status }])
        assert.equal(event.quota, undefined)
        assert.equal(quotaHoldForFailure({ agent: descriptor, taskId: 'tsk_quota', message: event.message,
          quota: event.quota, now: reset - 1000, localTimeZone: 'UTC' }), null)
      }
      for (const malformed of [null, [], { resetsAt: reset }, { status: 'unknown' }]) {
        assert.equal((await turn(session.id, [rejected, malformed])).quota, undefined)
      }
      assert.deepEqual((await turn(session.id, [{ status: 'rejected' }])).quota,
        { resetsAt: null, window: null, source: 'rate_limit_meta' })
      assert.deepEqual((await turn(session.id, [{ ...rejected, resetsAt: reset }])).quota,
        { resetsAt: reset, window: 'seven_day', source: 'rate_limit_meta' })
    } finally { await resources.hub.dispose(); resources.store.close() }
  })

  it('bounds Codex rollout discovery, reads and archives without losing ordinary failure evidence', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-read-')))
    const dir = join(home, 'sessions')
    mkdirSync(dir)
    const at = Date.now()
    const file = join(dir, 'rollout-test-thread.jsonl')
    const limits = { primary: null, secondary: { window_minutes: 10080, used_percent: 100, resets_at: (at + 60_000) / 1000 },
      credits: { has_credits: false, unlimited: false, balance: null } }
    writeFileSync(file, quotaRolloutLine(at, limits))
    assert.equal((await readCodexRateLimits({ codexHome: home, threadId: 'thread' }))?.windows[0]?.window, '10080')
    const cancelled = new AbortController()
    cancelled.abort()
    assert.equal(await readCodexRateLimits({ codexHome: home, signal: cancelled.signal }), null)
    assert.equal(await readCodexRateLimits({ codexHome: home, threadId: 'missing' }), null)
    writeFileSync(file, quotaRolloutLine(at, limits) + quotaRolloutLine(at + 1, { primary: { used_percent: 'bad', window_minutes: 300 } }))
    assert.equal(await readCodexRateLimits({ codexHome: home }), null)
    writeFileSync(file, quotaRolloutLine(at, limits) + '{"payload":{"rate_limits":')
    assert.equal(await readCodexRateLimits({ codexHome: home }), null)
    const handle = fs.openSync(file, 'w')
    try { fs.ftruncateSync(handle, 65 << 20) } finally { fs.closeSync(handle) }
    assert.equal(await readCodexRateLimits({ codexHome: home }), null)
    rmSync(file)
    const archive = join(home, 'archived_sessions')
    mkdirSync(archive)
    if (typeof zlib.zstdCompressSync === 'function') {
      writeFileSync(join(archive, 'rollout-test-thread.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(quotaRolloutLine(at, limits))))
      assert.equal((await readCodexRateLimits({ codexHome: home, threadId: 'thread' }))?.windows[0]?.usedPercent, 100)
    }
  })

  it('checks Codex every fifteen minutes, clears only fresh healthy snapshots and cancels recovery wakeups on dispose', async () => {
    let clock = Date.parse('2026-10-19T12:00:00Z')
    const at = clock
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-recovery-')))
    const dir = join(home, 'sessions')
    mkdirSync(dir)
    const file = join(dir, 'rollout-old-resumed-thread.jsonl')
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined,
      () => clock, undefined, timers.setTimer, undefined, home)
    const hold = fixture.store.putQuotaHold(testQuotaHold('codex', clock, { until: clock + 3 * 60 * 60_000 }))
    fixture.store.putQuotaHold(testQuotaHold('dsh', clock, { kind: 'balance', until: hold.until }))
    const updates: StoredEvent[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => updates.push(event))
    try {
      const queued = await assignSupervisorTask(fixture)
      const stopped = await assignSupervisorTask(fixture)
      fixture.store.update({ ...stopped, status: 'needs_attention', attention: { reason: 'budget', message: '额度用完' } })
      fixture.supervisor.start()
      for (const evidence of ['missing', 'stale', 'malformed', 'exhausted', 'healthy'] as const) {
        const timer = await waitForTestPromise(timers.waitForLiveTimer(), `quota check: ${evidence}`)
        assert.equal(timer.ms, 15 * 60_000)
        timer.cancelled = true
        clock += timer.ms
        if (evidence !== 'missing') {
          writeFileSync(file, quotaRolloutLine(evidence === 'stale' ? at : clock, {
            primary: { window_minutes: 300, used_percent: evidence === 'malformed' ? '0' : 0, resets_at: hold.until / 1000 },
            secondary: { window_minutes: 10080, used_percent: evidence === 'exhausted' ? 100 : 0, resets_at: hold.until / 1000 },
          }))
        }
        const event = evidence === 'healthy' ? fixture.bus.once({ kinds: ['quota.update'] }, { timeoutMs: 5_000 }) : null
        timer.fn()
        if (event) await event
        else {
          await waitForTestPromise(timers.waitForLiveTimer(), 'next quota check')
          assert.equal(fixture.supervisor.get(queued.id).status, 'queued')
          assert.deepEqual(fixture.supervisor.quotaHolds('codex'), [hold])
        }
      }
      assert.equal((await fixture.supervisor.wait(queued.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal(fixture.supervisor.get(stopped.id).status, 'needs_attention')
      assert.equal(fixture.fakeHub.prompts.length, 1)
      assert.deepEqual(fixture.supervisor.quotaHolds().map((hold) => hold.agentId), ['dsh'])
      assert.deepEqual(updates.map((event) => event.kind === 'quota.update' ? [event.agentId, event.hold] : null), [['codex', null]])
    } finally {
      await closeSupervisorFixture(fixture)
      assert.equal(timers.timers.every((timer) => timer.cancelled), true)
    }
  })

  it('refuses a recovered final review under quota without reserving a turn or tokens', async () => {
    const at = Date.now()
    const org = supervisorOrg()
    org.members[1]!.finalReviewedBy = 'codex'
    org.members[1]!.budget = { tokensPerDay: 100 }
    const fixture = createSupervisorFixture(org, undefined, undefined, () => at)
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() },
        { kind: 'reply', reply: reviewReply('approve', '同级审查通过') }, { kind: 'deferred' })
      const task = await assignSupervisorTask(fixture, { limits: { maxQuotaWaitMs: 1 } })
      fixture.supervisor.start()
      await waitForTaskStep(fixture, task.id, (step) => step.kind === 'review' && step.stage === 'final' && step.sessionId !== null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await fixture.supervisor.dispose()
      const before = fixture.store.get(task.id)!
      assert.equal(before.status, 'reviewing')
      assert.equal(before.reviewStage, 'final')
      fixture.store.putQuotaHold(testQuotaHold('codex', at))
      const reserve = mock.method(fixture.store, 'reserveTokens')
      fixture.supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, bus: fixture.bus,
        logger: createLogger('quota-final-recovery', () => {}), worktrees: fixture.worktrees.manager, now: () => at,
        quiescence: async () => true })
      fixture.supervisor.start()
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.equal(stopped.treeTurns, before.treeTurns)
      assert.equal(stopped.usage.turns, before.usage.turns)
      assert.equal(reserve.mock.callCount(), 0)
      reserve.mock.restore()
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('preserves worker and two-stage review behaviour when there are no quota holds', async () => {
    const org = supervisorOrg()
    org.members[1]!.finalReviewedBy = 'codex'
    const fixture = createSupervisorFixture(org)
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() },
        { kind: 'reply', reply: reviewReply('approve', '同级审查通过') }, { kind: 'reply', reply: reviewReply('approve', '终审通过') })
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      const result = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(result.status, 'awaiting_acceptance')
      assert.equal(result.treeTurns, 3)
      assert.equal(result.usage.turns, 3)
      assert.equal(fixture.fakeHub.prompts.length, 3)
      assert.deepEqual((await fixture.supervisor.org(fixture.project, null)).quotaHolds, [])
      assert.equal((await fixture.supervisor.report(task.id)).split('\n')[0], `# ${task.title}`)
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('provider quota concurrency and cancellation', () => {
  it('extends a shared quota hold atomically for already-dispatched failures across projects', async () => {
    const at = Date.parse('2026-10-19T12:00:00Z')
    const org = supervisorOrg({ review: false })
    org.members[1]!.concurrency = 2
    const fixture = createSupervisorFixture(org, undefined, undefined, () => at)
    const otherProject = supervisorProject(org)
    const updates: Extract<StoredEvent, { kind: 'quota.update' }>[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => {
      if (event.kind !== 'quota.update') return
      updates.push(event)
      assert.deepEqual(fixture.store.quotaHolds(), [event.hold])
    })
    try {
      fixture.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      const first = await assignSupervisorTask(fixture, { limits: { maxQuotaWaitMs: 1 } })
      const second = await assignSupervisorTask(fixture, { project: otherProject, limits: { maxQuotaWaitMs: 1 } })
      fixture.supervisor.start()
      await waitForTaskStep(fixture, first.id, (step) => step.kind === 'implement' && step.sessionId !== null)
      await waitForTaskStep(fixture, second.id, (step) => step.kind === 'implement' && step.sessionId !== null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(fixture.fakeHub.pending.length, 2)
      const order = fixture.fakeHub.pending.map((turn) => [first, second].find((task) =>
        fixture.supervisor.get(task.id).workerSessionId === turn.sessionId)!.id)
      fixture.fakeHub.finishPending('', 'error', 'You’ve hit your usage limit.',
        { resetsAt: at + 120 * 60_000, window: '10080', source: 'rollout' })
      assert.equal((await fixture.supervisor.wait(order[0]!, { timeoutMs: 5_000 })).task.attention?.reason, 'budget')
      fixture.fakeHub.finishPending('', 'error', "You've hit your usage limit.",
        { resetsAt: at + 60 * 60_000, window: '300', source: 'rollout' })
      assert.equal((await fixture.supervisor.wait(order[1]!, { timeoutMs: 5_000 })).task.attention?.reason, 'budget')
      const hold = fixture.supervisor.quotaHolds()[0]!
      assert.equal(hold.until, at + 120 * 60_000)
      assert.equal(hold.strikes, 2)
      assert.equal(hold.taskId, order[1])
      assert.deepEqual(updates.map((event) => event.hold?.strikes), [1, 2])
      assert.equal(fixture.supervisor.get(first.id).treeTurns, 1)
      assert.equal(fixture.supervisor.get(second.id).treeTurns, 1)
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('combines quota expiry and schedule avoidance in the single scheduler timer', async () => {
    let clock = Date.parse('2026-10-05T02:00:00Z')
    const org = supervisorOrg({ review: false })
    org.members[2]!.schedule = { avoid: [{ days: ['mon'], from: '00:00', to: '04:00' }] }
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(org, undefined, undefined, () => clock, undefined, timers.setTimer)
    const hold = fixture.store.putQuotaHold(testQuotaHold('dsh', clock, { kind: 'balance' }))
    try {
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      fixture.supervisor.start()
      const expiry = await waitForTestPromise(timers.waitForLiveTimer(), 'combined quota expiry')
      assert.equal(expiry.ms, 60 * 60_000)
      assert.equal((await fixture.supervisor.report(task.id)).split('\n')[0],
        `等待 dsh 额度，预计 ${formatQuotaRecoveryTime(Date.parse('2026-10-05T04:00:00Z'))} 恢复`)
      assert.equal(fixture.store.quotaHolds()[0]?.until, hold.until)
      clock = hold.until
      expiry.cancelled = true
      expiry.fn()
      const schedule = await waitForTestPromise(timers.waitForLiveTimer(), 'combined schedule wakeup')
      assert.equal(fixture.supervisor.get(task.id).status, 'queued')
      assert.deepEqual(fixture.supervisor.quotaHolds(), [])
      assert.equal(schedule.ms, 60 * 60_000)
      clock += schedule.ms
      schedule.cancelled = true
      schedule.fn()
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('uses the most recently modified rollout even when an older thread was resumed', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-latest-')))
    const root = join(home, 'sessions')
    mkdirSync(root)
    const at = Date.now()
    const olderThread = join(root, 'rollout-2026-09-01-old.jsonl')
    const newerThread = join(root, 'rollout-2026-10-19-new.jsonl')
    writeFileSync(olderThread, quotaRolloutLine(at + 1, { primary: { window_minutes: 300, used_percent: 10, resets_at: at / 1000 } }))
    writeFileSync(newerThread, quotaRolloutLine(at, { primary: { window_minutes: 300, used_percent: 100, resets_at: at / 1000 } }))
    utimesSync(newerThread, new Date(at), new Date(at))
    utimesSync(olderThread, new Date(at + 1000), new Date(at + 1000))
    assert.equal((await readCodexRateLimits({ codexHome: home }))?.windows[0]?.usedPercent, 10)
  })

  it('cancels an in-flight Codex recovery read on disposal without publishing a late clearance', async () => {
    let clock = Date.now()
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-dispose-')))
    const root = join(home, 'sessions')
    mkdirSync(root)
    const file = join(root, 'rollout-test-thread.jsonl')
    writeFileSync(file, quotaRolloutLine(clock + 1, { primary: { window_minutes: 300, used_percent: 0, resets_at: clock / 1000 } }))
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined,
      () => clock, undefined, timers.setTimer, undefined, home)
    const hold = fixture.store.putQuotaHold(testQuotaHold('codex', clock))
    const entered = deferredTest()
    const release = deferredTest()
    const originalStat = fs.promises.stat
    const delayedStat = mock.method(fs.promises, 'stat', async (...args: Parameters<typeof fs.promises.stat>) => {
      if (args[0] === file) { entered.resolve(); await release.promise }
      return Reflect.apply(originalStat, fs.promises, args)
    })
    syncBuiltinESMExports()
    const updates: StoredEvent[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => updates.push(event))
    try {
      fixture.supervisor.start()
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'disposal quota probe')
      clock += timer.ms
      timer.cancelled = true
      timer.fn()
      await waitForTestPromise(entered.promise, 'pending rollout stat')
      await waitForTestPromise(fixture.supervisor.dispose(), 'cancelled quota reader')
      release.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(fixture.supervisor.quotaHolds(), [hold])
      assert.deepEqual(updates, [])
      assert.equal(timers.timers.every((timer) => timer.cancelled), true)
    } finally {
      release.resolve()
      delayedStat.mock.restore()
      syncBuiltinESMExports()
      await closeSupervisorFixture(fixture)
    }
  })
})

describe('provider quota ended history', () => {
  it('measures consecutive strikes from actual manual or early clearance across restart', () => {
    const at = Date.now()
    const { dir, store } = freshTaskStore()
    const hold = testQuotaHold('codex', at, { until: at + 7 * 24 * 60 * 60_000 })
    store.putQuotaHold(hold)
    const endedAt = at + 15 * 60_000
    store.clearQuotaHold('codex', endedAt)
    store.close()
    const reopened = createTaskStore({ dataDir: dir })
    try {
      const previousHold = reopened.lastQuotaHold('codex')
      assert.equal(previousHold?.until, endedAt)
      for (const [elapsed, expectedStrikes] of [[6 * 60 * 60_000 - 1, 2], [6 * 60 * 60_000, 1]] as const) {
        const next: QuotaHold = quotaHoldForFailure({ agent: { id: 'codex', kind: 'codex' }, taskId: hold.taskId,
          message: "You've hit your usage limit.", now: endedAt + elapsed, localTimeZone: 'UTC', previousHold })!
        assert.equal(next.strikes, expectedStrikes)
      }
    } finally { reopened.close() }
  })
})

describe('automatic quota continuation', () => {
  const quotaFailure: FakeTurn = { kind: 'reply', reply: '', stopReason: 'error', error: "You've hit your usage limit" }

  it('enters quota_wait, refunds only the task fuse and resumes the same worker attempt on expiry', async () => {
    let clock = Date.parse('2026-10-19T12:00:00Z')
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => clock, undefined, timers.setTimer)
    try {
      fixture.fakeHub.scripts.push(quotaFailure, { kind: 'reply', reply: workerReportReply() })
      const task = await assignSupervisorTask(fixture, { limits: { maxTaskTurns: 1 } })
      fixture.bus.subscribe({ kinds: ['task.update'] }, (event) => {
        if (event.kind === 'task.update' && event.taskId === task.id && event.task.status === 'quota_wait') {
          assert.equal(fixture.store.get(task.id)?.turnAllowance, 2, 'refund and continuation commit together')
        }
      })
      fixture.supervisor.start()
      const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.deepEqual(waiting.quotaResume, { status: 'implementing', reviewStage: null, purpose: 'first', waits: 1 })
      assert.equal(waiting.usage.turns, 1)
      assert.equal(waiting.usage.tokens, 7)
      assert.equal(waiting.treeTurns, 1)
      assert.equal(waiting.turnAllowance, 2)
      assert.equal(waiting.repairs, 0)
      assert.equal(waiting.reviewRound, 0)
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 1 })).timedOut, true)
      const hold = fixture.supervisor.quotaHolds()[0]!
      assert.equal((await fixture.supervisor.report(task.id)).split('\n')[0],
        `等额度：codex 预计 ${formatQuotaRecoveryTime(hold.until)} 恢复后自动续跑（第 1 次等待）`)
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'quota continuation expiry')
      clock = hold.until
      timer.cancelled = true
      timer.fn()
      const completed = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(completed.status, 'awaiting_acceptance')
      assert.equal(completed.quotaResume?.waits, 0)
      assert.equal(completed.usage.turns, 2)
      assert.equal(completed.treeTurns, 2)
      assert.equal(completed.attempt, waiting.attempt)
      assert.equal(completed.repairs, waiting.repairs)
      assert.equal(completed.reviewRound, waiting.reviewRound)
      assert.equal(fixture.fakeHub.createCalls.length, 1)
      assert.equal(fixture.fakeHub.prompts[0]?.sessionId, fixture.fakeHub.prompts[1]?.sessionId)
      assert.ok(completed.enqueueSeq! > waiting.enqueueSeq!)
      assert.deepEqual(completed.steps.filter((step) => step.kind === 'implement').map((step) => step.purpose), ['first', 'first'])
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const stage of ['peer', 'final'] as const) {
    it(`resumes ${stage} review in a fresh session in the same round and releases both capacities while waiting`, async () => {
      let clock = Date.parse('2026-10-19T12:00:00Z')
      const timers = controlledScheduleTimers()
      const org = supervisorOrg()
      if (stage === 'final') {
        org.members[2]!.reviewedBy = 'dsh'
        org.members[2]!.finalReviewedBy = 'codex'
      }
      const fixture = createSupervisorFixture(org, undefined, undefined, () => clock, undefined, timers.setTimer)
      try {
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
        if (stage === 'final') fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '同级审查通过') })
        fixture.fakeHub.scripts.push(quotaFailure)
        const task = await assignSupervisorTask(fixture, { assignee: 'dsh' }, null)
        fixture.supervisor.start()
        const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
        assert.equal(waiting.quotaResume?.reviewStage, stage)
        assert.equal(waiting.quotaResume?.purpose, null)
        assert.equal(waiting.reviewStage, null)
        assert.equal(waiting.reviewRound, 1)
        assert.equal(waiting.repairs, 0)
        assert.equal(waiting.turnAllowance, task.turnAllowance! + 1)
        const previousSession = fixture.store.steps(task.id).findLast((step) => step.kind === 'review')!.sessionId
        assert.match((await fixture.supervisor.report(task.id)).split('\n')[0]!, /^等额度：codex /u)
        // A held reviewer must release the assignee's ordinary reservation too.
        const other = await assignSupervisorTask(fixture, { assignee: 'dsh', review: false }, null)
        assert.equal((await fixture.supervisor.wait(other.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '恢复审查通过') })
        const hold = fixture.supervisor.quotaHolds('codex')[0]!
        const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'review quota expiry')
        clock = hold.until
        timer.cancelled = true
        timer.fn()
        const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
        assert.equal(done.status, 'awaiting_acceptance')
        assert.equal(done.quotaResume?.waits, 0)
        assert.equal(done.attempt, waiting.attempt)
        assert.equal(done.reviewRound, 1)
        const reviews = done.steps.filter((step) => step.kind === 'review' && step.stage === stage)
        assert.equal(reviews.length, 2)
        assert.notEqual(reviews[1]?.sessionId, previousSession)
        assert.ok(fixture.fakeHub.closed.includes(previousSession!))
        const prompt = fixture.fakeHub.prompts.at(-1)!.text
        assert.notEqual(prompt, reviewRetryPrompt())
        if (stage === 'final') assert.match(prompt, /同级审查通过/u)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  for (const purpose of ['repair', 'rework', 'revise', 'resume'] as const) {
    it(`regenerates the saved ${purpose} worker prompt without advancing counters`, async () => {
      const clock = Date.parse('2026-10-19T12:00:00Z')
      const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => clock)
      try {
        const task = await assignSupervisorTask(fixture, purpose === 'resume' ? { mode: 'lead' } : {})
        const info = await fixture.worktrees.manager.create({ project: fixture.project, name: task.id, baseRef: fixture.worktrees.baseRef, setup: [] })
        const session = await fixture.fakeHub.hub.createSession('codex', { cwd: info.path,
          ...(purpose === 'resume' ? { hubTools: true, leadTaskId: task.id } : {}) })
        const waiting: TaskRecord = { ...task, status: 'quota_wait', attempt: 3, repairs: 1, reviewRound: 1,
          worktree: info.path, baseRef: info.baseRef, branch: info.branch, workerSessionId: session.id,
          quotaResume: { status: 'implementing', reviewStage: null, purpose, waits: 1 } }
        fixture.store.update(waiting)
        const gate = taskGate({ passed: false, findings: [{ source: 'rule', severity: 'error', id: 'quota-test', file: 'src/task.ts', line: 1, message: 'fresh gate context' }] })
        fixture.store.appendStep(task.id, { kind: 'gate', cycle: 1, attempt: 3, agentId: null, model: null, sessionId: null,
          status: 'failed', summary: 'gate', startedAt: clock, endedAt: clock, gate })
        const verdict: ReviewVerdict = { verdict: 'request_changes', summary: 'fresh review context', issues: [] }
        fixture.store.appendStep(task.id, { kind: 'review', cycle: 1, attempt: 3, agentId: 'codex', model: null, sessionId: null,
          status: 'passed', summary: 'review', startedAt: clock, endedAt: clock, review: verdict })
        fixture.store.appendStep(task.id, { kind: 'decision', cycle: 1, attempt: 3, agentId: null, model: null, sessionId: null,
          status: 'passed', summary: 'revise', startedAt: clock, endedAt: clock,
          decision: { by: 'owner', action: 'revise', note: 'fresh decision context' } })
        const hold = fixture.store.putQuotaHold(testQuotaHold('codex', clock))
        fixture.supervisor.start()
        await waitForTestPromise(new Promise<void>((resolve) => setImmediate(resolve)), 'initial quota scan')
        await fixture.supervisor.clearQuotaHold('codex', null)
        const completed = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
        assert.equal(completed.status, 'awaiting_acceptance')
        assert.equal(completed.attempt, 3)
        assert.equal(completed.repairs, 1)
        assert.equal(completed.reviewRound, 1)
        assert.equal(completed.quotaResume?.waits, 0)
        assert.equal(fixture.fakeHub.prompts[0]?.sessionId, session.id)
        const notes = '## 本任务已生效的负责人修订（按时间排序，后面的优先级更高）\n\n### 修订 1\nfresh decision context'
        const amended = { ...waiting, brief: `${waiting.brief}\n\n${notes}` }
        const expected = purpose === 'repair' ? repairPrompt(waiting, gate)
          : purpose === 'rework' ? reworkPrompt(waiting, verdict)
            : purpose === 'revise' ? revisePrompt(waiting, supervisorOrg({ review: false }).project, 'fresh decision context', null,
              { parent: null, includeAssignment: true })
              : resumePrompt(amended, supervisorOrg({ review: false }).project,
                { subtasks: [], pendingAccepts: [], conflicts: [], allowedActions: [] },
                { parent: null, leadOrg: { project: fixture.project, file: join(fixture.project, 'trident.org.json'),
                  org: parseOrg(readFileSync(join(fixture.project, 'trident.org.json'), 'utf8'), fakeTaskDescriptors.map((descriptor) => descriptor.id)).org!,
                  problems: [], caller: { kind: 'agent', agentId: 'codex' }, role: 'director' } })
        assert.equal(fixture.fakeHub.prompts[0]?.text, expected)
        assert.equal(fixture.supervisor.quotaHolds().some((entry) => entry.agentId === hold.agentId), false)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  for (const phase of ['repair', 'peer', 'final', 'verdict retry'] as const) {
    it(`enters quota_wait from the ${phase} precheck without reserving or refunding a turn`, async () => {
      const clock = Date.parse('2026-10-19T12:00:00Z')
      const org = supervisorOrg({ review: phase !== 'repair' })
      if (phase === 'final') org.members[1]!.finalReviewedBy = 'codex'
      let fixture: ReturnType<typeof createSupervisorFixture>
      fixture = createSupervisorFixture(org, undefined, async () => {
        if (phase === 'repair' || phase === 'peer') fixture.store.putQuotaHold(testQuotaHold('codex', clock))
        return taskGate({ passed: phase !== 'repair' })
      }, () => clock)
      try {
        if (phase === 'final' || phase === 'verdict retry') fixture.fakeHub.scripts.push(
          { kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' })
        const task = await assignSupervisorTask(fixture)
        fixture.supervisor.start()
        if (phase === 'final' || phase === 'verdict retry') {
          await waitForTaskStep(fixture, task.id, (step) => step.kind === 'review' && step.sessionId !== null)
          await new Promise<void>((resolve) => setImmediate(resolve))
          fixture.store.putQuotaHold(testQuotaHold('codex', clock))
          fixture.fakeHub.finishPending(phase === 'final' ? reviewReply('approve', '通过') : 'unusable')
        }
        const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
        const turns = phase === 'repair' || phase === 'peer' ? 1 : 2
        assert.equal(waiting.treeTurns, turns)
        assert.equal(waiting.usage.turns, turns)
        assert.equal(waiting.turnAllowance, task.turnAllowance)
        assert.equal(waiting.quotaResume?.waits, 1)
        assert.equal(waiting.quotaResume?.purpose, phase === 'repair' ? 'repair' : null)
        assert.equal(waiting.quotaResume?.reviewStage, phase === 'repair' ? null : phase === 'final' ? 'final' : 'peer')
        assert.equal(waiting.repairs, phase === 'repair' ? 1 : 0)
        assert.equal(waiting.reviewRound, phase === 'repair' ? 0 : 1)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  it('falls back on a third consecutive quota encounter and refunds each dispatched failure once', async () => {
    const clock = Date.parse('2026-10-19T12:00:00Z')
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => clock)
    try {
      fixture.fakeHub.scripts.push(quotaFailure, quotaFailure, quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await fixture.supervisor.clearQuotaHold('codex', null)
      // Watch the second wait rather than returning the first wait already in the store.
      await waitForTaskStep(fixture, task.id, (step) => step.kind === 'implement' && step.seq > 2 && step.status === 'failed')
      const second = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.equal(second.quotaResume?.waits, 2)
      await fixture.supervisor.clearQuotaHold('codex', null)
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.status, 'needs_attention')
      assert.equal(stopped.attention?.reason, 'budget')
      assert.equal(stopped.turnAllowance, task.turnAllowance! + 3)
      assert.equal(stopped.usage.turns, 3)
      assert.equal(stopped.treeTurns, 3)
      assert.equal(stopped.repairs, 0)
      assert.equal(stopped.reviewRound, 0)
      assert.equal(stopped.attempt, 1)
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const legacy of [false, true]) {
    it(`uses the phase-one fallback for an excessive wait without backfilling legacy allowance (${legacy})`, async () => {
      const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
      try {
        fixture.fakeHub.scripts.push(quotaFailure)
        const task = await assignSupervisorTask(fixture, { limits: { maxQuotaWaitMs: 1 } })
        if (legacy) {
          const record = { ...task }
          delete record.turnAllowance
          fixture.store.update(record)
        }
        fixture.supervisor.start()
        const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
        assert.equal(stopped.attention?.reason, 'budget')
        assert.equal(stopped.turnAllowance, legacy ? undefined : task.turnAllowance! + 1)
        assert.equal(stopped.quotaResume, undefined)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  it('preserves quota_wait across supervisor and store restart and resumes automatically at expiry', async () => {
    let clock = Date.parse('2026-10-19T12:00:00Z')
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, () => clock, undefined, timers.setTimer)
    try {
      fixture.fakeHub.scripts.push(quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await fixture.supervisor.dispose()
      assert.deepEqual(fixture.store.get(task.id), waiting)
      fixture.store.close()
      fixture.store = createTaskStore({ dataDir: fixture.dir })
      assert.deepEqual(fixture.store.get(task.id), waiting)
      fixture.supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, bus: fixture.bus,
        worktrees: fixture.worktrees.manager, logger: createLogger('quota-restart', () => {}), now: () => clock,
        setTimer: timers.setTimer, gate: async () => taskGate({ passed: true }), quiescence: async () => true })
      fixture.supervisor.start()
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'restarted quota expiry')
      assert.equal(fixture.store.get(task.id)?.status, 'quota_wait')
      clock = fixture.supervisor.quotaHolds()[0]!.until
      timer.cancelled = true
      timer.fn()
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      assert.equal(done.quotaResume?.waits, 0)
      assert.equal(done.attempt, waiting.attempt)
      assert.equal(fixture.fakeHub.createCalls.length, 1)
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('cancels quota_wait and never resumes the cancelled task after clearance', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      fixture.fakeHub.scripts.push(quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.equal((await fixture.supervisor.decide(task.id, { action: 'cancel' }, null)).status, 'cancelled')
      await fixture.supervisor.clearQuotaHold('codex', null)
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'cancelled')
      assert.equal(fixture.fakeHub.prompts.length, 1)
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('quota continuation dispatch constraints', () => {
  const quotaFailure: FakeTurn = { kind: 'reply', reply: '', stopReason: 'error', error: "You've hit your usage limit" }
  const until = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5_000
    do {
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
      assert.ok(Date.now() < deadline, 'timed out waiting for quota dispatch readiness')
    } while (!predicate())
  }

  it('releases reviewer capacity on quota_wait before a delayed session close finishes', async () => {
    const fixture = createSupervisorFixture(supervisorOrg())
    const closing = deferredTest()
    const release = deferredTest()
    const closeSession = fixture.fakeHub.hub.closeSession.bind(fixture.fakeHub.hub)
    fixture.fakeHub.hub.closeSession = async (sessionId) => {
      if (fixture.fakeHub.hub.session(sessionId).tags.includes('reviewer')) {
        closing.resolve()
        await release.promise
      }
      await closeSession(sessionId)
    }
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, quotaFailure)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await waitForTestPromise(closing.promise, 'delayed reviewer close')
      await fixture.supervisor.clearQuotaHold('codex', null)
      const other = await assignSupervisorTask(fixture, { assignee: 'codex', review: false })
      assert.equal((await fixture.supervisor.wait(other.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal(fixture.store.get(task.id)?.status, 'quota_wait')
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '恢复审查') })
      release.resolve()
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { release.resolve(); await closeSupervisorFixture(fixture) }
  })

  it('keeps resume readiness FIFO under capacity contention and replaces it only after readiness loss', async () => {
    const clock = Date.parse('2026-10-19T12:00:00Z')
    const timers = controlledScheduleTimers()
    const org = supervisorOrg({ review: false })
    org.members[1]!.concurrency = 2
    const fixture = createSupervisorFixture(org, undefined, undefined, () => clock, undefined, timers.setTimer)
    const otherProject = supervisorProject({ ...org, members: org.members.map((member) => member.agentId === 'codex' ? { ...member, concurrency: 1 } : member) })
    const releaseReviewDiff = deferredTest()
    try {
      fixture.fakeHub.scripts.push(quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      // The reviewer of an already running task may still occupy this agent's only slot.
      const occupied = await assignSupervisorTask(fixture, { project: otherProject })
      const info = await fixture.worktrees.manager.create({ project: otherProject, name: occupied.id, baseRef: fixture.worktrees.baseRef, setup: [] })
      // Hold review preparation open while the scheduler allocates resume readiness.
      fixture.worktrees.onOperation((operation) => {
        if (operation === 'diff') return waitForTestPromise(releaseReviewDiff.promise, 'review diff release')
      })
      fixture.store.update({ ...occupied, status: 'reviewing', reviewer: 'codex', reviewStage: 'peer', reviewRound: 1,
        attempt: 1, worktree: info.path, baseRef: info.baseRef, branch: info.branch })
      fixture.fakeHub.scripts.push({ kind: 'deferred' })
      // Start/resume are held; an existing review gets the runTurn quota precheck instead.
      await fixture.supervisor.clearQuotaHold('codex', null)
      const review = await waitForTaskStep(fixture, occupied.id, (step) => step.kind === 'review' && step.sessionId !== null)
      const ready = await leadUpdate(fixture, task.id, (current) => current.enqueueSeq! > task.enqueueSeq!)
      const reviewPrompted = deferredTest()
      fixture.fakeHub.onPrompt((sessionId) => {
        if (sessionId === review.sessionId) reviewPrompted.resolve()
      })
      releaseReviewDiff.resolve()
      // The fake registers the pending turn synchronously after calling the prompt hook.
      await waitForTestPromise(reviewPrompted.promise, 'capacity-holding review prompt')
      assert.equal(fixture.fakeHub.pending.length, 1)
      const readySeq = ready.enqueueSeq!
      assert.equal(fixture.store.get(task.id)?.status, 'quota_wait')
      const later = await assignSupervisorTask(fixture)
      // An independent dispatch proves the scheduler rescanned while Codex was busy.
      const probe = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      assert.equal((await fixture.supervisor.wait(probe.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal(fixture.store.get(later.id)?.status, 'queued')
      assert.equal(fixture.store.get(task.id)?.enqueueSeq, readySeq)
      assert.ok(later.enqueueSeq! > readySeq)
      fixture.store.putQuotaHold(testQuotaHold('codex', clock))
      // Queue changes trigger a fresh global scan, including readiness loss.
      const trigger = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      assert.equal((await fixture.supervisor.wait(trigger.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      await fixture.supervisor.clearQuotaHold('codex', null)
      await leadUpdate(fixture, task.id, (current) => current.enqueueSeq! > later.enqueueSeq!)
      assert.ok(fixture.store.get(task.id)!.enqueueSeq! > later.enqueueSeq!)
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, { kind: 'reply', reply: workerReportReply() })
      fixture.fakeHub.finishPending(reviewReply('approve', '通过'))
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal((await fixture.supervisor.wait(later.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      const resumedIndex = fixture.fakeHub.prompts.findLastIndex((prompt) => prompt.sessionId === fixture.supervisor.get(task.id).workerSessionId)
      const laterIndex = fixture.fakeHub.prompts.findIndex((prompt) => prompt.sessionId === fixture.supervisor.get(later.id).workerSessionId)
      assert.ok(laterIndex < resumedIndex)
    } finally {
      releaseReviewDiff.resolve()
      await closeSupervisorFixture(fixture)
    }
  })

  it('honours the saved reviewer schedule after manual clearance with one scheduler timer', async () => {
    let clock = Date.parse('2026-10-05T02:00:00Z')
    const timers = controlledScheduleTimers()
    const org = supervisorOrg()
    // Reviews already in progress may finish in an avoided window; continuation must wait.
    org.members[1]!.schedule = { avoid: [{ days: ['mon'], from: '00:00', to: '04:00' }] }
    const fixture = createSupervisorFixture(org, undefined, undefined, () => clock, undefined, timers.setTimer)
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, quotaFailure)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh' })
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await fixture.supervisor.clearQuotaHold('codex', null)
      await until(() => timers.timers.some((entry) => !entry.cancelled && entry.ms === 2 * 60 * 60_000))
      const timer = timers.timers.findLast((entry) => !entry.cancelled)!
      assert.equal(timer.ms, 2 * 60 * 60_000)
      assert.equal(timers.timers.filter((entry) => !entry.cancelled).length, 1)
      assert.equal(fixture.fakeHub.prompts.length, 2)
      assert.equal((await fixture.supervisor.report(task.id)).split('\n')[0],
        '等额度：codex 预计 2026-10-05 00:00（纽约时间） 恢复后自动续跑（第 1 次等待）')
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '恢复审查') })
      clock += timer.ms
      timer.cancelled = true
      timer.fn()
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('automatically continues quota_wait when fresh Codex rollout evidence clears the hold early', async () => {
    let clock = Date.parse('2026-10-19T12:00:00Z')
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'trident-quota-continuation-')))
    mkdirSync(join(home, 'sessions'))
    const timers = controlledScheduleTimers()
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined,
      () => clock, undefined, timers.setTimer, undefined, home)
    try {
      fixture.fakeHub.scripts.push(quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      const until = fixture.supervisor.quotaHolds()[0]!.until
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'early quota recovery')
      assert.equal(timer.ms, 15 * 60_000)
      clock += timer.ms
      assert.ok(clock < until)
      writeFileSync(join(home, 'sessions', 'rollout-recovered.jsonl'), quotaRolloutLine(clock, {
        primary: { window_minutes: 300, used_percent: 0, resets_at: until / 1000 },
      }))
      timer.cancelled = true
      timer.fn()
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      assert.equal(done.quotaResume?.waits, 0)
      assert.deepEqual(fixture.supervisor.quotaHolds(), [])
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('resets consecutive waits after success so a later quota encounter starts at one', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), [taskGate({ passed: false }), taskGate({ passed: true })])
    try {
      fixture.fakeHub.scripts.push(quotaFailure, { kind: 'reply', reply: workerReportReply() }, quotaFailure)
      const task = await assignSupervisorTask(fixture)
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await fixture.supervisor.clearQuotaHold('codex', null)
      await waitForTaskStep(fixture, task.id, (step) => step.kind === 'implement' && step.purpose === 'repair' && step.status === 'failed')
      const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.equal(waiting.quotaResume?.waits, 1)
      assert.equal(waiting.quotaResume?.purpose, 'repair')
      assert.equal(waiting.repairs, 1)
      assert.equal(waiting.attempt, 2)
      await fixture.supervisor.clearQuotaHold('codex', null)
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('still enforces the lifetime tree budget after quota recovery', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      fixture.fakeHub.scripts.push(quotaFailure)
      const task = await assignSupervisorTask(fixture, { limits: { maxTreeTurns: 1 } })
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      await fixture.supervisor.clearQuotaHold('codex', null)
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /任务树已累计 1 轮/u)
      assert.equal(stopped.treeTurns, 1)
      assert.equal(fixture.fakeHub.prompts.length, 1)
      assert.equal(stopped.turnAllowance, task.turnAllowance! + 1)
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('peer review quota fallback', { timeout: 30_000 }, () => {
  const at = Date.parse('2026-11-17T12:00:00Z')
  const argon = 'gemini-4-argon'
  const hydrogen = 'gemini-4-hydrogen'
  const failure: FakeTurn = { kind: 'reply', reply: '', stopReason: 'error', error: 'RESOURCE_EXHAUSTED' }
  const approval: FakeTurn = { kind: 'reply', reply: reviewReply('approve', '审查通过') }
  const fallbackOrg = (): OrgSpec => {
    const org = supervisorOrg()
    org.members[2]!.reviewedBy = 'agy'
    org.members[2]!.reviewFallback = 'codex'
    org.members[1]!.efforts = { review: 'fallback-effort' }
    org.members.push({ agentId: 'agy', role: 'engineer', title: 'Antigravity', reach: 'hub', active: true,
      models: { core: argon, simple: hydrogen }, efforts: { review: 'peer-effort' } })
    return org
  }
  const fixtureFor = (org = fallbackOrg(), now = () => at) => {
    const fixture = createSupervisorFixture(org, undefined, undefined, now)
    fixture.fakeHub.hub.descriptors.push({ id: 'agy', kind: 'antigravity', label: 'Antigravity', blurb: '',
      transport: 'antigravity-exec', command: 'agy', args: [], enabled: true })
    return fixture
  }
  const parse = (org: OrgSpec) => parseOrg(JSON.stringify(org), [...knownAgents, 'agy'])

  it('rejects reviewFallback naming an unknown agent', () => {
    const org = fallbackOrg()
    assert.deepEqual(parse(org).problems, [])
    org.members[2]!.reviewFallback = 'unknown'
    assert.equal(parse(org).org, null)
    assert.ok(parse(org).problems.some((problem) => problem.startsWith('members[2].reviewFallback：不是 hub 已知的 agent')))
  })

  it('rejects reviewFallback without reviewedBy', () => {
    const org = fallbackOrg()
    delete org.members[2]!.reviewedBy
    assert.equal(parse(org).org, null)
    assert.ok(parse(org).problems.includes('members[2].reviewFallback：必须同时指定 reviewedBy'))
  })

  it('rejects reviewFallback equal to reviewedBy', () => {
    const org = fallbackOrg()
    org.members[2]!.reviewFallback = 'agy'
    assert.equal(parse(org).org, null)
    assert.ok(parse(org).problems.includes('members[2].reviewFallback：不能与 reviewedBy 相同'))
  })

  it('rejects reviewFallback targets that are inactive, external or absent from the chart', () => {
    for (const invalid of ['inactive', 'external', 'missing'] as const) {
      const org = fallbackOrg()
      if (invalid === 'inactive') org.members[1]!.active = false
      if (invalid === 'external') org.members[2]!.reviewFallback = 'claude'
      if (invalid === 'missing') {
        org.members[2]!.reviewFallback = 'absent'
      }
      const result = parseOrg(JSON.stringify(org), [...knownAgents, 'agy', 'absent'])
      assert.equal(result.org, null)
      assert.ok(result.problems.some((problem) => problem.startsWith('members[2].reviewFallback：必须是一个启用中、reach 为 hub 的成员')))
    }
  })

  for (const target of ['', 42, null]) {
    it(`rejects a malformed reviewFallback ${JSON.stringify(target)}`, () => {
      const org = fallbackOrg()
      Object.assign(org.members[2]!, { reviewFallback: target })
      assert.equal(parse(org).org, null)
      assert.ok(parse(org).problems.includes('members[2].reviewFallback：必须是非空字符串'))
    })
  }

  for (const tier of ['core', 'simple'] as const) {
    it(`selects the effective ${tier} peer under an Argon hold and records the actual session options`, async () => {
      const fixture = fixtureFor()
      try {
        fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon, until: at + 7 * 86_400_000 }))
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, approval)
        const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier, effort: 'worker-effort' })
        fixture.supervisor.start()
        const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
        assert.equal(done.status, 'awaiting_acceptance')
        assert.equal(done.reviewer, 'agy')
        assert.equal('reviewFallback' in done, false)
        const step = done.steps.find((entry) => entry.kind === 'review')!
        const call = fixture.fakeHub.createCalls.at(-1)!
        const expected = tier === 'core' ? 'codex' : 'agy'
        assert.equal(step.agentId, expected)
        assert.equal(call.agentId, expected)
        assert.equal(step.model, tier === 'core' ? 'codex-core' : hydrogen)
        assert.equal(call.opts.model, step.model)
        assert.equal(call.opts.effort, tier === 'core' ? 'fallback-effort' : 'peer-effort')
        assert.equal(call.opts.access, 'read-only')
        assert.equal(call.opts.hubTools, false)
        assert.equal(done.attempt, 1)
        assert.equal(done.reviewRound, 1)
        if (tier === 'core') {
          assert.match(step.summary, /agy额度挂起，改由 codex 审查/u)
          assert.match(await fixture.supervisor.report(task.id), /改由 codex 审查/u)
        } else assert.doesNotMatch(step.summary, /改由/u)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  it('continues a quota-failed peer immediately in a fresh fallback session without changing round or attempt', async () => {
    const fixture = fixtureFor()
    const updates: TaskRecord[] = []
    fixture.bus.subscribe({ kinds: ['task.update'] }, (event) => {
      if (event.kind === 'task.update' && event.task.status === 'quota_wait') updates.push(event.task)
    })
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, failure, approval)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core', limits: { maxTaskTurns: 2 } })
      fixture.supervisor.start()
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      const waiting = updates.find((entry) => entry.id === task.id)!
      assert.ok(waiting)
      assert.deepEqual(waiting.quotaResume, { status: 'reviewing', reviewStage: 'peer', purpose: null, waits: 1 })
      assert.equal(done.attempt, waiting.attempt)
      assert.equal(done.reviewRound, waiting.reviewRound)
      assert.equal(done.reviewRound, 1)
      assert.equal(done.repairs, waiting.repairs)
      assert.equal(done.quotaResume?.waits, 0)
      assert.equal(done.turnAllowance, 3)
      assert.equal(done.usage.turns, 3)
      assert.equal(done.treeTurns, 3)
      const reviews = done.steps.filter((step) => step.kind === 'review')
      assert.deepEqual(reviews.map((step) => [step.agentId, step.model, step.status]),
        [['agy', argon, 'failed'], ['codex', 'codex-core', 'passed']])
      assert.notEqual(reviews[0]!.sessionId, reviews[1]!.sessionId)
      assert.match(reviews[1]!.summary, /改由 codex 审查/u)
      assert.ok(fixture.supervisor.quotaHolds('agy')[0]!.until > at)
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const unavailable of ['missing', 'held'] as const) {
    it(`keeps the original quota_wait when fallback is ${unavailable}`, async () => {
      const org = fallbackOrg()
      if (unavailable === 'missing') delete org.members[2]!.reviewFallback
      const fixture = fixtureFor(org)
      try {
        if (unavailable === 'held') fixture.store.putQuotaHold(testQuotaHold('codex', at))
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, failure)
        const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core' })
        fixture.supervisor.start()
        const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
        assert.equal(waiting.quotaResume?.reviewStage, 'peer')
        assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 30 })).task.status, 'quota_wait')
        assert.deepEqual(fixture.fakeHub.createCalls.map((call) => call.agentId), ['dsh', 'agy'])
        assert.match(await fixture.supervisor.report(task.id), /等额度：agy（gemini-4-argon）/u)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  it('honours account holds and reads the assignee fallback from the current org at review time', async () => {
    const org = fallbackOrg()
    delete org.members[2]!.reviewFallback
    const fixture = fixtureFor(org)
    try {
      fixture.store.putQuotaHold(testQuotaHold('agy', at))
      fixture.fakeHub.onPrompt(() => {
        const current = fallbackOrg()
        // The saved reviewer, not a changed reviewedBy, still owns the normal peer slot.
        current.members[2]!.reviewedBy = 'dsh'
        writeFileSync(join(fixture.project, 'trident.org.json'), JSON.stringify(current))
      })
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, approval)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'simple' })
      fixture.supervisor.start()
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      assert.equal(done.reviewer, 'agy')
      assert.equal(done.steps.find((step) => step.kind === 'review')!.agentId, 'codex')
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('checks the fallback token budget before opening its review session', async () => {
    const org = fallbackOrg()
    org.members[1]!.budget = { tokensPerDay: 1 }
    const fixture = fixtureFor(org)
    try {
      fixture.fakeHub.setUsage('codex', 1)
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon }))
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core' })
      fixture.supervisor.start()
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /codex/u)
      assert.deepEqual(fixture.fakeHub.createCalls.map((call) => call.agentId), ['dsh'])
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('reserves fallback capacity when a failed peer becomes resume-ready', async () => {
    const fixture = fixtureFor()
    try {
      fixture.fakeHub.scripts.push({ kind: 'deferred' })
      const busy = await assignSupervisorTask(fixture, { assignee: 'codex', review: false })
      fixture.supervisor.start()
      await waitForTestPromise(fixture.bus.once({ kinds: ['turn.start'] }, { timeoutMs: 5_000 }), 'busy fallback turn')
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, failure, approval)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core' })
      await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 30 })).task.status, 'quota_wait')
      assert.equal(fixture.fakeHub.createCalls.filter((call) => call.agentId === 'codex').length, 1)
      fixture.fakeHub.finishPending()
      assert.equal((await fixture.supervisor.wait(busy.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      assert.equal(done.steps.findLast((step) => step.kind === 'review')!.agentId, 'codex')
      assert.ok(fixture.supervisor.quotaHolds('agy')[0]!.until > at)
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const change of ['clear', 'expire', 'org'] as const) {
    it(`keeps the reserved peer when ${change} changes selection before session creation`, async () => {
      let clock = at
      const fixture = fixtureFor(fallbackOrg(), () => clock)
      const clearDispatch = fixture.store.clearDispatch.bind(fixture.store)
      let reviewTaskId: string | null = null
      let changed = false
      const dispatch = mock.method(fixture.store, 'clearDispatch', (taskId: string) => {
        clearDispatch(taskId)
        if (taskId !== reviewTaskId || changed || fixture.store.get(taskId)?.status !== 'reviewing') return
        changed = true
        // Reviewing clears its dispatch ticket after acquiring the lease, before processTask reads the org.
        queueMicrotask(() => {
          if (change === 'clear') fixture.store.clearQuotaHold('agy', clock, argon)
          else if (change === 'expire') clock = at + 60_000
          else {
            const org = fallbackOrg()
            org.members[2]!.reviewFallback = 'dsh'
            writeFileSync(join(fixture.project, 'trident.org.json'), JSON.stringify(org))
          }
        })
      })
      try {
        fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon, until: at + 60_000 }))
        fixture.fakeHub.scripts.push({ kind: 'deferred' })
        const busy = await assignSupervisorTask(fixture, { assignee: 'agy', tier: 'simple', review: false })
        const started = fixture.bus.once({ kinds: ['turn.start'] }, { timeoutMs: 5_000 })
        fixture.supervisor.start()
        await started
        assert.equal(fixture.fakeHub.pending.length, 1)
        assert.equal(fixture.fakeHub.createCalls[0]!.opts.model, hydrogen)
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, approval)
        const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core' })
        reviewTaskId = task.id
        const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
        assert.equal(changed, true)
        assert.equal(done.status, 'awaiting_acceptance')
        assert.equal(fixture.store.get(busy.id)!.status, 'implementing')
        const review = done.steps.find((step) => step.kind === 'review')!
        assert.equal(review.agentId, 'codex')
        assert.equal(review.model, 'codex-core')
        assert.equal(fixture.fakeHub.createCalls.at(-1)!.opts.effort, 'fallback-effort')
        assert.equal(fixture.fakeHub.createCalls.filter((call) => call.agentId === 'agy').length, 1)
        assert.match(review.summary, /改由 codex 审查/u)
        fixture.fakeHub.finishPending()
        assert.equal((await fixture.supervisor.wait(busy.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      } finally { dispatch.mock.restore(); await closeSupervisorFixture(fixture) }
    })
  }

  it('never substitutes the final reviewer even after the fallback approved peer review', async () => {
    const org = fallbackOrg()
    org.members[2]!.finalReviewedBy = 'agy'
    const fixture = fixtureFor(org)
    try {
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon }))
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, approval)
      const task = await assignSupervisorTask(fixture, { assignee: 'dsh', tier: 'core' })
      fixture.supervisor.start()
      const waiting = await waitForTaskStatus(fixture, task.id, ['quota_wait'])
      assert.equal(waiting.quotaResume?.reviewStage, 'final')
      assert.equal((await fixture.supervisor.wait(task.id, { timeoutMs: 30 })).task.status, 'quota_wait')
      const reviews = fixture.store.steps(task.id).filter((step) => step.kind === 'review')
      assert.deepEqual(reviews.map((step) => [step.stage, step.agentId]), [['peer', 'codex'], ['final', 'agy']])
      assert.match(reviews[0]!.summary, /改由 codex 审查/u)
      assert.doesNotMatch(reviews[1]!.summary, /改由/u)
      fixture.fakeHub.scripts.push(approval)
      await fixture.supervisor.clearQuotaHold('agy', null)
      const done = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(done.status, 'awaiting_acceptance')
      assert.equal(done.steps.findLast((step) => step.kind === 'review')!.agentId, 'agy')
      assert.equal(done.reviewRound, 1)
      assert.equal(done.attempt, waiting.attempt)
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('Antigravity model quota isolation', () => {
  const at = Date.parse('2026-11-17T12:00:00Z')
  const individualQuotaError = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h0m5s.'
  const sonnet = 'claude-sonnet-5-5'
  const argon = 'gemini-4-argon'
  const hydrogen = 'gemini-4-hydrogen'
  const failure: FakeTurn = { kind: 'reply', reply: '', stopReason: 'error', error: 'RESOURCE_EXHAUSTED' }
  const fixtureFor = (review = false, setTimer?: Parameters<typeof createSupervisorFixture>[5], now = () => at) => {
    const org = supervisorOrg({ review })
    org.members.push({ agentId: 'agy', role: 'engineer', title: 'Antigravity', reach: 'hub', active: true,
      models: { core: argon, simple: hydrogen } })
    if (review) org.members[1]!.reviewedBy = 'agy'
    const fixture = createSupervisorFixture(org, undefined, undefined, now, undefined, setTimer)
    fixture.fakeHub.hub.descriptors.push({ id: 'agy', kind: 'antigravity', label: 'Antigravity', blurb: '',
      transport: 'antigravity-exec', command: 'agy', args: [], enabled: true })
    return fixture
  }

  it('recognises the observed Individual quota reached error and its reset only for Antigravity', () => {
    const base = { agent: { id: 'agy', kind: 'antigravity' } as const, taskId: 'tsk_individual',
      model: sonnet, message: individualQuotaError, now: at, localTimeZone: 'UTC' }
    const hold = quotaHoldForFailure(base)!
    assert.equal(hold.kind, 'wait')
    assert.equal(hold.model, sonnet)
    assert.equal(hold.source, 'message')
    assert.equal(hold.until, at + (83 * 3600 + 0 * 60 + 5) * 1000)
    assert.equal(hold.reason, individualQuotaError)
    assert.equal(quotaHoldForFailure({ ...base, message: individualQuotaError.toLowerCase() })?.until, hold.until)
    for (const kind of ['codex', 'claude', 'gemini', 'dsh'] as const) {
      assert.equal(quotaHoldForFailure({ ...base, agent: { id: kind, kind } }), null)
    }
    const quota = { resetsAt: at + 60_000, window: null, source: 'rollout' as const }
    const adapterHold = quotaHoldForFailure({ ...base, quota })!
    assert.equal(adapterHold.source, 'adapter')
    assert.equal(adapterHold.until, quota.resetsAt)
  })

  it('parses Antigravity Resets in durations and backs off on missing or invalid durations', () => {
    const base = { agent: { id: 'agy', kind: 'antigravity' } as const, taskId: 'tsk_duration',
      model: sonnet, now: at, localTimeZone: 'UTC' }
    for (const [duration, seconds] of [['45m', 2700], ['1h', 3600], ['2h30m', 9000], ['12s', 12]] as const) {
      const hold = quotaHoldForFailure({ ...base, message: `Individual quota reached. Resets in ${duration}.` })!
      assert.equal(hold.source, 'message', duration)
      assert.equal(hold.until, at + seconds * 1000, duration)
    }
    for (const duration of ['soon', '0s', '', '1m2h', '1h2h', '-1h', '1.5h', '1hsoon', '999999999999999999999999h']) {
      const hold = quotaHoldForFailure({ ...base, message: `Individual quota reached. Resets in ${duration}.` })!
      assert.equal(hold.source, 'backoff', duration)
      assert.equal(hold.until, at + 30 * 60_000, duration)
    }
    for (const message of ['Individual quota reached', 'RESOURCE_EXHAUSTED', 'quota exhausted', 'exhausted your quota', 'exhausted your daily quota']) {
      const hold = quotaHoldForFailure({ ...base, message })!
      assert.equal(hold.kind, 'wait')
      assert.equal(hold.source, 'backoff')
      assert.equal(hold.until, at + 30 * 60_000)
    }
  })

  it('stops the observed Antigravity quota failure beyond the default six-hour wait budget', async () => {
    const fixture = fixtureFor()
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: '', stopReason: 'error', error: individualQuotaError })
      const task = await assignSupervisorTask(fixture, { assignee: 'agy', model: sonnet })
      assert.equal(task.limits.maxQuotaWaitMs, 6 * 60 * 60_000)
      fixture.supervisor.start()
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.status, 'needs_attention')
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /^agy（claude-sonnet-5-5） 额度用完/u)
      const [hold] = fixture.supervisor.quotaHolds('agy')
      assert.equal(hold?.agentId, 'agy')
      assert.equal(hold.model, sonnet)
      assert.equal(hold.kind, 'wait')
      assert.equal(hold.source, 'message')
      assert.equal(hold.until, at + (83 * 3600 + 5) * 1000)
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('normalizes effort suffixes and counts strikes independently for each model and account', () => {
    for (const suffix of ['', '-low', '-medium', '-high', '-xhigh', '-max']) assert.equal(normalizeQuotaModel(argon + suffix), argon)
    assert.equal(normalizeQuotaModel(null), null)
    assert.equal(normalizeQuotaModel(undefined), null)
    assert.equal(normalizeQuotaModel('gpt-oss-120b'), 'gpt-oss-120b')
    const base = { agent: { id: 'agy', kind: 'antigravity' } as const, taskId: 'tsk_model',
      message: 'RESOURCE_EXHAUSTED', now: at, localTimeZone: 'UTC' }
    const first = quotaHoldForFailure({ ...base, model: argon + '-high' })!
    assert.equal(first.model, argon)
    assert.equal(quotaHoldForFailure({ ...base, model: argon, previousHold: first })!.strikes, 2)
    for (const model of [hydrogen, null]) {
      const hold = quotaHoldForFailure({ ...base, model, previousHold: first })!
      assert.equal(hold.model, model)
      assert.equal(hold.strikes, 1)
    }
    assert.match(formatQuotaHoldMessage(first), /^agy（gemini-4-argon） 额度用完/u)
  })

  it('persists separate model holds and histories, merges only matching keys and migrates legacy rows', () => {
    const { dir, store } = freshTaskStore()
    store.close()
    const db = new DatabaseSync(join(dir, 'trident.db'))
    const legacy = testQuotaHold('agy', at)
    const { model: _model, ...record } = legacy
    for (const table of ['quota_holds', 'quota_hold_history']) {
      db.exec(`DROP TABLE ${table}; CREATE TABLE ${table} (agent_id TEXT PRIMARY KEY, record TEXT NOT NULL)`)
      db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run('agy', JSON.stringify(record))
    }
    db.close()
    const migrated = createTaskStore({ dataDir: dir })
    const a = testQuotaHold('agy', at, { model: argon, until: at + 100_000 })
    const h = testQuotaHold('agy', at, { model: hydrogen, until: at + 50_000 })
    try {
      assert.deepEqual(migrated.quotaHolds(), [legacy])
      assert.deepEqual(migrated.lastQuotaHold('agy'), legacy)
      migrated.putQuotaHold({ ...a, model: argon + '-high' })
      assert.deepEqual(migrated.putQuotaHold(h), h)
      assert.equal(migrated.putQuotaHold({ ...a, until: at + 1 }).until, a.until)
    } finally { migrated.close() }
    const reopened = createTaskStore({ dataDir: dir })
    try {
      assert.deepEqual(reopened.quotaHolds(), [legacy, a, h])
      reopened.clearQuotaHold('agy', at + 10, argon + '-high')
      assert.deepEqual(reopened.quotaHolds(), [legacy, h])
      assert.equal(reopened.lastQuotaHold('agy', argon)?.until, at + 10)
      assert.deepEqual(reopened.lastQuotaHold('agy', hydrogen), h)
      assert.deepEqual(reopened.lastQuotaHold('agy'), legacy)
      reopened.clearQuotaHold('agy', at + 20)
      assert.deepEqual(reopened.quotaHolds(), [])
      assert.equal(reopened.lastQuotaHold('agy', hydrogen)?.until, at + 20)
    } finally { reopened.close() }
  })

  it('holds only the failed worker model, queues base/full ids and allows Hydrogen to finish', async () => {
    const fixture = fixtureFor()
    const events: Extract<StoredEvent, { kind: 'quota.update' }>[] = []
    fixture.bus.subscribe({ kinds: ['quota.update'] }, (event) => { if (event.kind === 'quota.update') events.push(event) })
    try {
      fixture.fakeHub.scripts.push(failure)
      const failed = await assignSupervisorTask(fixture, { assignee: 'agy', tier: 'core', model: argon + '-high' })
      fixture.supervisor.start()
      await waitForTaskStatus(fixture, failed.id, ['quota_wait'])
      const [hold] = fixture.supervisor.quotaHolds('agy')
      assert.equal(hold?.model, argon)
      assert.equal(events[0]?.model, argon)
      assert.equal(events[0]?.hold?.model, argon)
      const queued = await assignSupervisorTask(fixture, { assignee: 'agy', model: argon })
      const full = await assignSupervisorTask(fixture, { assignee: 'agy', model: argon + '-xhigh' })
      const other = await assignSupervisorTask(fixture, { assignee: 'agy', tier: 'simple' })
      assert.equal((await fixture.supervisor.wait(other.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      for (const task of [queued, full]) {
        assert.equal(fixture.store.get(task.id)?.status, 'queued')
        assert.match(await fixture.supervisor.report(task.id), /等待 agy（gemini-4-argon）额度/u)
      }
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: hydrogen }))
      await fixture.supervisor.clearQuotaHold('agy', null, undefined, hydrogen)
      assert.deepEqual(fixture.supervisor.quotaHolds('agy').map((h) => h.model), [argon])
      assert.equal(events.at(-1)?.model, hydrogen)
      assert.equal(events.at(-1)?.hold, null)
      await fixture.supervisor.clearQuotaHold('agy', null)
      assert.deepEqual(fixture.supervisor.quotaHolds('agy'), [])
      assert.equal((await fixture.supervisor.wait(full.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const stage of ['peer', 'final'] as const) {
    it(`uses the specified ${stage} review model for failures, prechecks and quota continuation`, async () => {
      const fixture = fixtureFor(true)
      if (stage === 'final') {
        const org = JSON.parse(readFileSync(join(fixture.project, 'trident.org.json'), 'utf8')) as OrgSpec
        org.members[1]!.reviewedBy = 'dsh'
        org.members[1]!.finalReviewedBy = 'agy'
        writeFileSync(join(fixture.project, 'trident.org.json'), JSON.stringify(org))
      }
      const scripts = (fail: boolean): void => {
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
        if (stage === 'final') fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '通过') })
        if (fail) fixture.fakeHub.scripts.push(failure)
      }
      try {
        scripts(true)
        const first = await assignSupervisorTask(fixture, { tier: 'core' })
        fixture.supervisor.start()
        await waitForTaskStatus(fixture, first.id, ['quota_wait'])
        assert.equal(fixture.supervisor.quotaHolds('agy')[0]?.model, argon)
        scripts(false)
        const blocked = await assignSupervisorTask(fixture, { tier: 'core' })
        const waiting = await waitForTaskStatus(fixture, blocked.id, ['quota_wait'])
        assert.equal(waiting.quotaResume?.reviewStage, stage)
        assert.equal(waiting.usage.turns, stage === 'final' ? 2 : 1)
        assert.match(await fixture.supervisor.report(blocked.id), /等额度：agy（gemini-4-argon）/u)
        scripts(false)
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '通过') })
        const simple = await assignSupervisorTask(fixture, { tier: 'simple' })
        assert.equal((await fixture.supervisor.wait(simple.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
        assert.equal(fixture.fakeHub.createCalls.at(-1)?.opts.model, hydrogen)
        fixture.fakeHub.scripts.push(...[0, 1].map(() => ({ kind: 'reply' as const, reply: reviewReply('approve', '恢复') })))
        await fixture.supervisor.clearQuotaHold('agy', null, undefined, argon)
        assert.equal((await fixture.supervisor.wait(blocked.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
        assert.equal((await fixture.supervisor.wait(first.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  it('uses account scope when no model was specified even if the adapter reports a model', async () => {
    const fixture = fixtureFor()
    try {
      const original = fixture.fakeHub.hub.createSession.bind(fixture.fakeHub.hub)
      fixture.fakeHub.hub.createSession = async (...args) => ({ ...await original(...args), model: argon })
      fixture.fakeHub.scripts.push(failure)
      const task = await assignSupervisorTask(fixture, { assignee: 'agy', limits: { maxQuotaWaitMs: 1 } })
      fixture.store.update({ ...task, model: null })
      fixture.supervisor.start()
      const stopped = (await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /^agy 额度用完/u)
      assert.equal(fixture.supervisor.quotaHolds('agy')[0]?.model, null)
      for (const model of [argon, hydrogen]) {
        const blocked = await assignSupervisorTask(fixture, { assignee: 'agy', model })
        assert.equal((await fixture.supervisor.wait(blocked.id, { timeoutMs: 5 })).task.status, 'queued')
      }
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('ignores model holds for an unspecified execution model and uses model names in decision stops', async () => {
    const fixture = fixtureFor()
    try {
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon }))
      const unspecified = await assignSupervisorTask(fixture, { assignee: 'agy' })
      fixture.store.update({ ...unspecified, model: null })
      fixture.supervisor.start()
      assert.equal((await fixture.supervisor.wait(unspecified.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      fixture.fakeHub.scripts.push(failure)
      const failed = await assignSupervisorTask(fixture, { assignee: 'agy', model: hydrogen, limits: { maxQuotaWaitMs: 1 } })
      const stopped = (await fixture.supervisor.wait(failed.id, { timeoutMs: 5_000 })).task
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /^agy（gemini-4-hydrogen） 额度用完/u)
      assert.deepEqual(fixture.supervisor.quotaHolds('agy').map((h) => [h.model, h.strikes]), [[argon, 1], [hydrogen, 1]])
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('enforces a migrated legacy account hold for every model after supervisor restart', async () => {
    const fixture = fixtureFor()
    const task = await assignSupervisorTask(fixture, { assignee: 'agy', model: hydrogen })
    await closeSupervisorFixture(fixture)
    const db = new DatabaseSync(join(fixture.dir, 'trident.db'))
    const { model: _model, ...legacy } = testQuotaHold('agy', at)
    for (const table of ['quota_holds', 'quota_hold_history']) {
      db.exec(`DROP TABLE ${table}; CREATE TABLE ${table} (agent_id TEXT PRIMARY KEY, record TEXT NOT NULL)`)
      db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run('agy', JSON.stringify(legacy))
    }
    db.close()
    const store = createTaskStore({ dataDir: fixture.dir })
    const supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: store, bus: fixture.bus,
      worktrees: fakeWorktrees(fixture.project).manager, logger: createLogger('quota-migration', () => {}),
      now: () => at, gate: async () => taskGate({ passed: true }) })
    try {
      supervisor.start()
      assert.equal((await supervisor.wait(task.id, { timeoutMs: 10 })).task.status, 'queued')
      assert.equal(supervisor.quotaHolds('agy')[0]?.model, null)
      assert.match(await supervisor.report(task.id), /等待 agy 额度/u)
      await supervisor.clearQuotaHold('agy', null, undefined, null)
      assert.equal((await supervisor.wait(task.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await supervisor.dispose(); store.close() }
  })

  it('keeps another model asleep when the earliest model hold expires and wakes it at its own expiry', async () => {
    let clock = at
    const timers = controlledScheduleTimers()
    const fixture = fixtureFor(false, timers.setTimer, () => clock)
    try {
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: argon, until: at + 10_000 }))
      fixture.store.putQuotaHold(testQuotaHold('agy', at, { model: hydrogen, until: at + 20_000 }))
      const first = await assignSupervisorTask(fixture, { assignee: 'agy', model: argon })
      const second = await assignSupervisorTask(fixture, { assignee: 'agy', model: hydrogen })
      fixture.supervisor.start()
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'model expiry')
      clock = at + 10_000
      timer.cancelled = true
      timer.fn()
      assert.equal((await fixture.supervisor.wait(first.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
      assert.equal(fixture.store.get(second.id)?.status, 'queued')
      assert.deepEqual(fixture.supervisor.quotaHolds('agy').map((h) => h.model), [hydrogen])
      const next = await waitForTestPromise(timers.waitForLiveTimer(), 'second model expiry')
      clock = at + 20_000
      next.cancelled = true
      next.fn()
      assert.equal((await fixture.supervisor.wait(second.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('Antigravity usage supervisor', () => {
  const at = Date.parse('2026-11-17T09:00:00Z')
  const reset = Date.parse('2026-11-20T19:56:01Z')
  const snapshotAt = (checkedAt: number): QuotaUsage => ({ agentId: 'agy', checkedAt, groups: [
    { name: 'Gemini Models', models: ['gemini-4-hydrogen', 'gemini-3.8-flash'], buckets: [
      { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8676994442939758, resetsAt: reset, disabled: false },
    ] },
    { name: 'Claude and GPT models', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b'], buckets: [
      { id: '3p-weekly', window: 'weekly', remainingFraction: 0, resetsAt: reset, disabled: false },
      { id: '3p-5h', window: '5h', remainingFraction: 1, resetsAt: null, disabled: true },
    ] },
    { name: 'Gemini 4 Argon', models: ['gemini-4-argon', 'gemini-pro-orchestrator-g1-pro'], buckets: [
      { id: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.4519237279891968, resetsAt: reset, disabled: false },
      { id: 'disabled', window: '5h', remainingFraction: 0, resetsAt: reset + 86_400_000, disabled: true },
    ] },
  ] })
  const setup = (read: (signal?: AbortSignal) => Promise<QuotaUsage | null>, now = () => at,
    timers = controlledScheduleTimers()) => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }), undefined, undefined, now, undefined, timers.setTimer)
    f.fakeHub.hub.descriptors.push({ id: 'agy', kind: 'antigravity', label: 'Antigravity', blurb: '',
      transport: 'antigravity-exec', command: 'agy', args: [], enabled: true })
    f.fakeHub.hub.adapter = () => ({ readQuotaUsage: read }) as ReturnType<Hub['adapter']>
    return f
  }

  it('sets usage holds for all exhausted pool models and clears only newer healthy model evidence', { timeout: 10_000 }, async () => {
    let clock = at
    let snapshot = snapshotAt(clock)
    const f = setup(async () => snapshot, () => clock)
    const updates: StoredEvent[] = []
    f.bus.subscribe({ kinds: ['quota.update'] }, (event) => updates.push(event))
    try {
      for (const [model, setAt] of [['gemini-4-argon', at - 1], ['gemini-pro-orchestrator-g1-pro', at + 1],
        ['unmapped', at - 1], [null, at - 1]] as const) {
        f.store.putQuotaHold(testQuotaHold('agy', setAt, { model, source: 'message', until: reset }))
      }
      await f.supervisor.quotaUsage('agy', true, AbortSignal.timeout(5_000))
      const holds = f.supervisor.quotaHolds('agy')
      assert.equal(holds.some((hold) => hold.model === 'gemini-4-argon'), false)
      assert.ok(holds.some((hold) => hold.model === 'gemini-pro-orchestrator-g1-pro'))
      assert.ok(holds.some((hold) => hold.model === null))
      assert.ok(holds.some((hold) => hold.model === 'unmapped'))
      assert.deepEqual(holds.filter((hold) => hold.source === 'usage').map((hold) => hold.model),
        ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b'])
      for (const hold of holds.filter((hold) => hold.source === 'usage')) {
        assert.equal(hold.kind, 'wait')
        assert.equal(hold.until, reset)
        assert.equal(hold.taskId, '')
        assert.equal(hold.reason, '额度池 Claude and GPT models 已用完（/usage）')
      }
      assert.equal(holds.some((hold) => hold.model === 'gemini-4-hydrogen' || hold.model === 'gemini-3.8-flash'), false)
      assert.equal(updates.length, 4)
      assert.ok(updates.some((event) => event.kind === 'quota.update' && event.model === 'gemini-4-argon' && event.hold === null))
      clock += 60_000
      snapshot = snapshotAt(clock)
      snapshot.groups[1]!.buckets[0]!.remainingFraction = 0.1
      await f.supervisor.quotaUsage('agy', true)
      assert.deepEqual(f.supervisor.quotaHolds('agy').map((hold) => hold.model), [null, 'unmapped'])
    } finally { await closeSupervisorFixture(f) }
  })

  it('ignores disabled and missing resets, uses the latest exhausted reset and merges without shortening', { timeout: 10_000 }, async () => {
    const snapshot = snapshotAt(at)
    const pool = snapshot.groups[1]!
    pool.buckets.push({ id: 'other', window: '5h', remainingFraction: -0.1, resetsAt: reset + 1000, disabled: false })
    snapshot.groups.push({ name: 'No reset', models: ['no-reset'], buckets: [
      { id: 'unknown', window: 'weekly', remainingFraction: 0, resetsAt: null, disabled: false },
    ] }, { name: 'Disabled', models: ['disabled'], buckets: [
      { id: 'off', window: 'weekly', remainingFraction: 0, resetsAt: reset, disabled: true },
    ] })
    const f = setup(async () => snapshot)
    try {
      f.store.putQuotaHold(testQuotaHold('agy', at - 1, { model: 'claude-opus-5-5', until: reset + 10_000 }))
      f.store.putQuotaHold(testQuotaHold('agy', at - 1, { model: 'disabled', until: reset }))
      await f.supervisor.quotaUsage(undefined, true)
      const holds = f.supervisor.quotaHolds('agy')
      assert.equal(holds.find((hold) => hold.model === 'claude-opus-5-5')?.until, reset + 10_000)
      assert.equal(holds.find((hold) => hold.model === 'claude-sonnet-5-5')?.until, reset + 1000)
      assert.equal(holds.some((hold) => hold.model === 'no-reset'), false)
      assert.equal(holds.find((hold) => hold.model === 'disabled')?.source, 'backoff')
    } finally { await closeSupervisorFixture(f) }
  })

  it('throttles concurrent and repeated refreshes, retains cache on failure and returns isolated snapshots', { timeout: 10_000 }, async () => {
    let clock = at
    let calls = 0
    let complete!: (value: QuotaUsage | null) => void
    const f = setup(async () => { calls++; return new Promise((resolve) => { complete = resolve }) }, () => clock)
    try {
      assert.deepEqual(await f.supervisor.quotaUsage(), [])
      const first = f.supervisor.quotaUsage('agy', true, AbortSignal.timeout(5_000))
      const second = f.supervisor.quotaUsage('agy', true, AbortSignal.timeout(5_000))
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(calls, 1)
      complete(snapshotAt(clock))
      const [left, right] = await Promise.all([first, second])
      assert.deepEqual(left, right)
      left[0]!.groups.length = 0
      assert.equal((await f.supervisor.quotaUsage('agy', true))[0]!.groups.length, 3)
      assert.equal(calls, 1)
      clock += 59_999
      await f.supervisor.quotaUsage('agy', true)
      assert.equal(calls, 1)
      clock++
      const failure = f.supervisor.quotaUsage('agy', true, AbortSignal.timeout(5_000))
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(calls, 2)
      complete(null)
      assert.deepEqual(await failure, right)
      await f.supervisor.quotaUsage('agy', true)
      assert.equal(calls, 2)
      assert.deepEqual(await f.supervisor.quotaUsage('codex', true), [])
    } finally { await closeSupervisorFixture(f) }
  })

  it('polls immediately and every ten minutes, then cancels and drains on disposal', { timeout: 10_000 }, async () => {
    let clock = at
    let calls = 0
    let stopped = false
    const timers = controlledScheduleTimers()
    const f = setup(async (signal) => {
      calls++
      if (calls === 1) return snapshotAt(clock)
      return new Promise((resolve) => {
        const abort = () => { stopped = true; resolve(null) }
        signal!.addEventListener('abort', abort, { once: true })
        if (signal!.aborted) abort()
      })
    }, () => clock, timers)
    try {
      f.supervisor.start()
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'usage poll')
      await f.supervisor.quotaUsage('agy', true, AbortSignal.timeout(5_000))
      assert.equal(calls, 1)
      assert.equal(timer.ms, 10 * 60_000)
      const next = await waitForTestPromise(timers.waitForLiveTimer(), 'next usage poll')
      next.cancelled = true
      clock += next.ms
      next.fn()
      const controller = new AbortController()
      const query = f.supervisor.quotaUsage('agy', true, controller.signal)
      const cancelledQuery = assert.rejects(query, { code: 'cancelled' })
      controller.abort()
      await cancelledQuery
      assert.equal(stopped, false)
      await waitForTestPromise(f.supervisor.dispose(), 'usage disposal')
      assert.equal(calls, 2)
      assert.equal(stopped, true)
      assert.ok(timers.timers.every((entry) => entry.cancelled))
      await f.supervisor.quotaUsage('agy', true)
      assert.equal(calls, 2)
    } finally { await closeSupervisorFixture(f) }
  })
})
