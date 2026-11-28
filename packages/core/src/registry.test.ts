import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type {
  AgentDescriptor,
  AgentHealth,
  CreateSessionOptions,
  ModelOption,
  QuotaHold,
  StoredEvent,
} from '@trident/protocol'
import type { SessionResume } from './adapter.js'
import { agentEnvironment } from './acp-adapter.js'
import {
  defaultDescriptors,
  explainAuthFailure,
  formatQuotaHoldMessage,
  formatQuotaRecoveryTime,
  isAuthFailure,
  probeAgent,
  quotaHoldForFailure,
} from './agents.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { mockDescriptor } from './mock-adapter.js'
import { createOrchestrator, turnFailure } from './orchestrator.js'
import { createHub, mergeObservedFailure, normalizeSessionTags, stallHint, withOpener } from './registry.js'
import type { Hub } from './registry.js'
import { createSessionStore } from './session-store.js'
import { FAKE_AGENT_WAIT_MS, freshStore, createTestHub, deferredTest, seedSession } from './test-support.js'

describe('prompt images', () => {
  it('rejects invalid or unsupported images before appending a turn', { timeout: FAKE_AGENT_WAIT_MS }, async () => {
    const agy = defaultDescriptors('/tmp').find((descriptor) => descriptor.id === 'agy')!
    const { hub, store } = createTestHub([mockDescriptor, agy], { healthRefreshMs: 0 })
    try {
      const record = await hub.createSession(mockDescriptor.id, { cwd: '/tmp' }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      const before = hub.events(record.id).length
      const png = { mimeType: 'image/png', data: 'AQ==' }
      const bad = (message: RegExp) => (error: unknown) =>
        error instanceof TridentError && error.code === 'bad_request' && message.test(error.message)
      await assert.rejects(hub.prompt(record.id, '  '), bad(/文字.*图片/))
      await assert.rejects(hub.prompt(record.id, '', { images: [] }), bad(/文字.*图片/))
      await assert.rejects(hub.prompt(record.id, '', { images: Array(7).fill(png) }), bad(/第 7 张.*6 张/))
      await assert.rejects(hub.prompt(record.id, '', { images: [png, { ...png, mimeType: 'image/svg+xml' }] }), bad(/第 2 张.*格式/))
      for (const data of ['', 'a?', 'AQ==\n', 'data:image/png;base64,AQ==', 'Q===']) {
        await assert.rejects(hub.prompt(record.id, '', { images: [png, { ...png, data }] }), bad(/第 2 张.*base64/))
      }
      const oversized = Buffer.alloc(5_000_001).toString('base64')
      await assert.rejects(hub.prompt(record.id, '', { images: [{ ...png, data: oversized }] }), bad(/第 1 张.*5 MB/))
      const maxSize = Buffer.alloc(5_000_000).toString('base64')
      await assert.rejects(hub.prompt(record.id, 'caption', { images: [{ ...png, data: maxSize }] }), (error: unknown) =>
        error instanceof TridentError && error.code === 'not_supported'
        && error.message.includes(mockDescriptor.label) && error.message.includes('暂不收图'))
      assert.equal(hub.events(record.id).length, before)

      const agySession = store.createSession({
        ...record, id: 'ses_agy_images', externalId: 'agy_images', agentId: agy.id,
      })
      await assert.rejects(hub.prompt(agySession.id, 'caption', { images: [png] }), { code: 'not_supported' })
      assert.deepEqual(hub.events(agySession.id), [])
    } finally {
      await hub.dispose()
      store.close()
    }
  })
})

describe('authentication failures', () => {
  it('keeps GLM key contents out of descriptors and loads only nonempty key files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trident-glm-'))
    try {
      const file = join(dir, 'key')
      const descriptor = defaultDescriptors('/tmp', { TRIDENT_GLM: '1' }).find((item) => item.id === 'glm')!
      const testDescriptor = { ...descriptor, envFromFile: { ANTHROPIC_AUTH_TOKEN: file } }
      writeFileSync(file, 'fake-test-key\n')
      assert.equal(agentEnvironment(testDescriptor).ANTHROPIC_AUTH_TOKEN, 'fake-test-key')
      assert.equal(agentEnvironment({ ...testDescriptor, envFromFile: {
        ANTHROPIC_AUTH_TOKEN: `~/${relative(homedir(), file)}`,
      } }).ANTHROPIC_AUTH_TOKEN, 'fake-test-key')
      assert.equal(JSON.stringify(testDescriptor).includes('fake-test-key'), false)
      writeFileSync(file, '  ')
      assert.equal(agentEnvironment(testDescriptor).ANTHROPIC_AUTH_TOKEN, undefined)
      unlinkSync(file)
      assert.equal(agentEnvironment(testDescriptor).ANTHROPIC_AUTH_TOKEN, undefined)
      assert.equal(descriptor.envFromFile?.ANTHROPIC_AUTH_TOKEN, '~/.trident/glm.key')
      assert.equal(descriptor.unsetEnv?.includes('ANTHROPIC_API_KEY'), true)
      assert.equal(descriptor.kind, 'claude')
      assert.equal(descriptor.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'GLM-5.3')
      assert.equal(descriptor.env?.ANTHROPIC_DEFAULT_SONNET_MODEL, 'GLM-5.3')
      assert.equal(descriptor.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'GLM-5.3-Flash')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('checks file credentials without consulting Claude login', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trident-glm-health-'))
    try {
      const file = join(dir, 'key')
      const descriptor = { ...defaultDescriptors('/tmp', { TRIDENT_GLM: '1' }).find((item) => item.id === 'glm')!,
        envFromFile: { ANTHROPIC_AUTH_TOKEN: file } }
      writeFileSync(file, 'fake-test-key')
      const valid = await probeAgent(descriptor)
      if (valid.installed) {
        assert.equal(valid.authenticated, true)
        assert.match(valid.detail, /已检测到 key 文件/)
      }
      unlinkSync(file)
      const missing = await probeAgent(descriptor)
      if (missing.installed) {
        assert.equal(missing.authenticated, false)
        assert.match(missing.detail, /未检测到 key 文件/)
        assert.match(missing.remedy ?? '', /chmod 600/)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recognises credential failures without misclassifying runtime limits', () => {
    for (const message of [
      'Authentication required',
      'OAuth session expired',
      'No API key for provider route',
      'Not logged in',
      "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted",
      'Unauthorized',
    ]) {
      assert.equal(isAuthFailure(message), true, message)
    }
    for (const message of ['ECONNREFUSED', 'usage limit reached']) {
      assert.equal(isAuthFailure(message), false, message)
    }
    assert.match(
      explainAuthFailure(
        'claude',
        "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted",
      ),
      /claude auth logout/,
    )
  })

  it('lets an observed call failure override an authenticated probe', () => {
    const health: AgentHealth = {
      id: 'claude',
      installed: true,
      version: '2.1.224',
      authenticated: true,
      detail: '凭据存在。',
      remedy: null,
      checkedAt: 1,
    }
    const merged = mergeObservedFailure(health, {
      detail: 'Authentication required',
      at: 2,
    })

    assert.equal(merged.authenticated, false)
    assert.match(merged.detail, /上次实际调用失败：Authentication required/)
    assert.match(merged.detail, /凭据存在。/)
    assert.equal(merged.remedy, explainAuthFailure('claude', 'Authentication required'))
  })
})

describe('provider quota holds', () => {
  const now = Date.parse('2026-10-19T10:00:00Z')
  const minute = 60_000
  const base = {
    agent: { id: 'codex', kind: 'codex' } as Pick<AgentDescriptor, 'id' | 'kind'>,
    taskId: 'tsk_quota', message: "You've hit your usage limit", now,
    localTimeZone: 'America/New_York',
  }
  const metadata = (resetsAt: number | null, source: 'rollout' | 'rate_limit_meta' = 'rollout') => ({
    resetsAt, window: null, source,
  })

  it('recognises only whitelisted provider quota failures', () => {
    const codexMessage = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:37 AM."
    const cases: { id: string; kind: AgentDescriptor['kind']; message: string; expected: QuotaHold['kind'] | null }[] = [
      { id: 'codex', kind: 'codex', message: codexMessage, expected: 'wait' },
      { id: 'codex', kind: 'codex', message: codexMessage.replace("You've", 'You’ve'), expected: 'wait' },
      { id: 'gemini', kind: 'gemini', message: 'You have exhausted your daily quota on this model.', expected: 'wait' },
      { id: 'dsh', kind: 'dsh', message: 'Internal error: turn failed: Insufficient Balance (request_id: …)', expected: 'balance' },
      { id: 'glm', kind: 'claude', message: 'Internal error: API Error: Request rejected (429) · [1113][余额不足或无可用资源包,请充值。][…]', expected: 'balance' },
      { id: 'claude', kind: 'claude', message: "You've hit your limit", expected: 'wait' },
      { id: 'custom-claude', kind: 'claude', message: 'Usage limit reached', expected: 'wait' },
      { id: 'dsh', kind: 'dsh', message: 'insufficient balance', expected: null },
      { id: 'dsh', kind: 'dsh', message: 'usage limit reached', expected: null },
      { id: 'dsh', kind: 'dsh', message: codexMessage, expected: null },
      { id: 'claude', kind: 'claude', message: codexMessage, expected: null },
      { id: 'codex', kind: 'codex', message: 'You have exhausted your daily quota', expected: null },
      { id: 'codex', kind: 'codex', message: 'Insufficient Balance [1113]', expected: null },
    ]
    for (const kind of ['codex', 'claude', 'dsh', 'gemini'] as const) {
      for (const message of ['rate limit exceeded', '429 Too Many Requests', 'usage limit']) {
        cases.push({ id: kind, kind, message, expected: null })
      }
    }
    for (const { id, kind, message, expected } of cases) {
      const hold = quotaHoldForFailure({ ...base, agent: { id, kind }, model: 'gemini-4-argon-high', message })
      assert.equal(hold?.kind ?? null, expected, `${id}: ${message}`)
      if (hold) {
        assert.equal(hold.model, null)
        assert.equal(hold.agentId, id)
        assert.equal(hold.taskId, base.taskId)
        assert.equal(hold.setAt, now)
        assert.equal(hold.strikes, 1)
      }
    }
  })

  it('recognises rejected status only through this error rate_limit_meta source', () => {
    for (const id of ['claude', 'glm']) {
      for (const quota of [undefined, metadata(now + minute), metadata(null, 'rate_limit_meta'), metadata(now + minute, 'rate_limit_meta')]) {
        const hold = quotaHoldForFailure({ ...base, agent: { id, kind: 'claude' }, message: 'Request rejected (429)', quota })
        if (quota?.source === 'rate_limit_meta') {
          assert.equal(hold?.kind, 'wait')
          assert.equal(hold.source, quota.resetsAt === null ? 'backoff' : 'adapter')
        } else {
          // The adapter omits quota after rejected -> allowed -> error.
          assert.equal(hold, null)
        }
      }
    }
    for (const kind of ['dsh', 'codex', 'gemini'] as const) {
      assert.equal(quotaHoldForFailure({ ...base, agent: { id: kind, kind }, message: 'Request rejected', quota: metadata(null, 'rate_limit_meta') }), null)
    }
    assert.equal(quotaHoldForFailure({ ...base, agent: { id: 'glm', kind: 'claude' }, message: 'usage limit reached' })?.kind, 'wait')
  })

  it('gives balance precedence and always backs off despite reset metadata', () => {
    for (const message of ['[1113] hit your limit resets 8pm (America/New_York)', '[1113] usage limit reached']) {
      const hold = quotaHoldForFailure({ ...base, agent: { id: 'glm', kind: 'claude' }, message, quota: metadata(now + 5 * minute, 'rate_limit_meta') })
      assert.equal(hold?.kind, 'balance')
      assert.equal(hold.source, 'backoff')
      assert.equal(hold.until, now + 30 * minute)
    }
    const hold = quotaHoldForFailure({ ...base, agent: { id: 'dsh', kind: 'dsh' }, message: 'Insufficient Balance', quota: metadata(now + minute) })
    assert.equal(hold?.source, 'backoff')
    assert.equal(hold.until, now + 30 * minute)
  })

  it('selects adapter then message then policy then backoff for usable resets', () => {
    for (const resetsAt of [now + minute, null, now, now - minute, NaN, Infinity, 9e15]) {
      const hold = quotaHoldForFailure({ ...base, message: `${base.message}. Try again at 5:37 AM.`, quota: metadata(resetsAt) })
      assert.equal(hold?.source, resetsAt === now + minute ? 'adapter' : 'message')
      assert.equal(hold.until, resetsAt === now + minute ? resetsAt : Date.parse('2026-10-20T09:37:00Z'))
    }
    for (const message of [base.message, `${base.message}. Try again at 13:00 PM.`, `${base.message}. Try again at 5:99 AM.`]) {
      const hold = quotaHoldForFailure({ ...base, message, quota: metadata(now - minute) })
      assert.equal(hold?.source, 'backoff')
      assert.equal(hold.until, now + 30 * minute)
    }
    const gemini = { ...base, agent: { id: 'gemini', kind: 'gemini' } as const, message: 'exhausted your daily quota' }
    assert.equal(quotaHoldForFailure({ ...gemini, quota: metadata(now + minute) })?.source, 'adapter')
    assert.equal(quotaHoldForFailure({ ...gemini, quota: metadata(now) })?.source, 'policy')
  })

  it('uses the next local AM or PM occurrence including midnight and DST transitions', () => {
    const cases = [
      ['2026-10-19T03:59:00Z', '12:05 AM', '2026-10-19T04:05:00Z'],
      ['2026-10-19T04:06:00Z', '12:05 AM', '2026-10-19T04:07:00Z'],
      ['2026-10-19T04:21:00Z', '12:05 AM', '2026-10-20T04:05:00Z'],
      ['2026-10-19T15:59:00Z', '12:00 PM', '2026-10-19T16:00:00Z'],
      ['2026-10-19T16:00:00Z', '12:00 PM', '2026-10-19T16:01:00Z'],
      ['2026-10-19T16:01:00Z', '11:59 PM', '2026-10-20T03:59:00Z'],
      ['2026-11-01T05:45:00Z', '1:30 AM', '2026-11-01T06:30:00Z'],
      ['2026-03-08T06:00:00Z', '2:30 AM', '2026-03-09T06:30:00Z'],
    ]
    for (const [at, time, expected] of cases) {
      const hold = quotaHoldForFailure({ ...base, now: Date.parse(at), message: `${base.message}. Try again at ${time}.` })
      assert.equal(hold?.source, 'message', `${at}: ${time}`)
      assert.equal(hold.until, Date.parse(expected), `${at}: ${time}`)
    }
    const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const hold = quotaHoldForFailure({ ...base, localTimeZone, message: `${base.message}. Try again at 5:37 AM.` })!
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: localTimeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(hold.until)
    assert.equal(parts, '05:37')
    assert.ok(hold.until > now)
  })

  it('parses Claude reset times in their IANA zone and rejects expired or invalid dates', () => {
    const cases: [string, string | null][] = [
      ['resets 5pm (America/Los_Angeles)', '2026-10-20T00:00:00Z'],
      ['resets 5:37 AM (Asia/Tokyo)', '2026-10-19T20:37:00Z'],
      ['resets 2026-10-19 06:30 (America/New_York)', '2026-10-19T10:30:00Z'],
      ['resets 2026-10-19T10:30 (UTC)', '2026-10-19T10:30:00Z'],
      ['resets 2026-10-18 5pm (America/New_York)', null],
      ['resets 2026-10-19 6am (America/New_York)', null],
      ['resets 2026-02-30 5pm (America/New_York)', null],
      ['resets 2026-13-01 5pm (America/New_York)', null],
      ['resets 25:00 (America/New_York)', null],
      ['resets 0:30 AM (America/New_York)', null],
      ['resets 5:99 PM (America/New_York)', null],
      ['resets 5pm (Invalid/Zone)', null],
      ['resets tomorrow (America/New_York)', null],
    ]
    for (const [text, expected] of cases) {
      const hold = quotaHoldForFailure({ ...base, agent: { id: 'claude', kind: 'claude' }, message: `Usage limit reached; ${text}`, quota: metadata(now - minute) })
      assert.equal(hold?.source, expected ? 'message' : 'backoff', text)
      assert.equal(hold.until, expected ? Date.parse(expected) : now + 30 * minute, text)
    }
    assert.equal(quotaHoldForFailure({ ...base, localTimeZone: 'Invalid/Zone', message: `${base.message}; try again at 5:37 AM` })?.source, 'backoff')
  })

  it('uses Pacific midnight policy across Gemini spring and fall DST days', () => {
    for (const [at, expected] of [
      ['2026-03-08T08:00:00Z', '2026-03-08T08:01:00Z'],
      ['2026-03-08T09:30:00Z', '2026-03-09T07:00:00Z'],
      ['2026-11-01T07:00:00Z', '2026-11-01T07:01:00Z'],
      ['2026-11-01T09:30:00Z', '2026-11-02T08:00:00Z'],
    ]) {
      const hold = quotaHoldForFailure({ ...base, agent: { id: 'gemini', kind: 'gemini' }, message: 'You have exhausted your daily quota on this model.', now: Date.parse(at), quota: metadata(NaN) })
      assert.equal(hold?.source, 'policy')
      assert.equal(hold.until, Date.parse(expected), at)
    }
  })

  it('doubles backoff to two hours and resets strikes at the six-hour boundary', () => {
    let previousHold: QuotaHold | null = null
    let at = now
    for (const [strikes, minutes] of [[1, 30], [2, 60], [3, 120], [4, 120]]) {
      const hold: QuotaHold = quotaHoldForFailure({ ...base, now: at, previousHold })!
      assert.equal(hold.strikes, strikes)
      assert.equal(hold.until, at + minutes * minute)
      assert.equal(hold.source, 'backoff')
      previousHold = hold
      at = hold.until + minute
    }
    const previous = previousHold!
    for (const [elapsed, expectedStrikes] of [[-minute, 5], [0, 5], [6 * 60 * minute - 1, 5], [6 * 60 * minute, 1], [7 * 60 * minute, 1]]) {
      const hold = quotaHoldForFailure({ ...base, now: previous.until + elapsed, previousHold: previous })!
      assert.equal(hold.strikes, expectedStrikes)
      assert.equal(hold.until, previous.until + elapsed + (expectedStrikes === 1 ? 30 : 120) * minute)
    }
    assert.equal(quotaHoldForFailure({ ...base, previousHold: { ...previous, agentId: 'other' } })?.strikes, 1)
  })

  it('merges the later reset without mutating input and keeps the error first line', () => {
    const previous = Object.freeze({ ...quotaHoldForFailure(base)!, until: now + 180 * minute })
    const opts = Object.freeze({ ...base, agent: Object.freeze(base.agent), quota: Object.freeze(metadata(now + minute)),
      message: `${base.message}\r\nDiagnostic detail`, previousHold: previous })
    const hold = quotaHoldForFailure(opts)!
    assert.equal(hold.until, previous.until)
    assert.equal(hold.source, 'adapter')
    assert.equal(hold.reason, base.message)
    assert.equal(hold.strikes, 2)
    assert.equal(previous.strikes, 1)
    assert.equal(quotaHoldForFailure({ ...opts, quota: metadata(now + 200 * minute) })?.until, now + 200 * minute)
  })

  it('formats dated New York recovery and reusable wait or balance messages', () => {
    for (const [at, expected] of [
      ['2026-01-02T04:30:00Z', '2026-01-01 23:30（纽约时间）'],
      ['2026-07-02T03:30:00Z', '2026-07-01 23:30（纽约时间）'],
      ['2026-03-08T07:00:00Z', '2026-03-08 03:00（纽约时间）'],
    ]) {
      assert.equal(formatQuotaRecoveryTime(Date.parse(at)), expected)
    }
    const hold = quotaHoldForFailure(base)!
    const time = formatQuotaRecoveryTime(hold.until)
    assert.equal(formatQuotaHoldMessage(hold), `codex 额度用完，预计 ${time} 恢复（依据：backoff）。到点后 revise 即可，不写 note 就是重试。`)
    assert.equal(formatQuotaHoldMessage({ ...hold, agentId: 'glm', kind: 'balance' }), `glm 余额不足，需要充值。充值后解除挂起或等到 ${time} 自动允许重试，再 revise。`)
  })
})

describe('stall notices', () => {
  it('explains the last blocking event before falling back to the agent', () => {
    const claude: AgentDescriptor = { ...mockDescriptor, id: 'claude', kind: 'claude' }
    const codex: AgentDescriptor = { ...mockDescriptor, id: 'codex', kind: 'codex' }
    const dsh: AgentDescriptor = { ...mockDescriptor, id: 'dsh', kind: 'dsh' }

    assert.equal(
      stallHint(claude, {
        kind: 'permission.request', sessionId: 'ses', requestId: 'req', toolCallId: null,
        title: '写入文件', options: [],
      }),
      '这一轮在等你批准「写入文件」。在界面上点允许或拒绝，它才会继续。',
    )
    assert.equal(
      stallHint(claude, {
        kind: 'tool.call',
        sessionId: 'ses',
        toolCallId: 'tool',
        title: '长命令',
        toolKind: 'shell',
        status: 'in_progress',
      }),
      '正在执行「长命令」，可能只是这个命令本身耗时长。',
    )
    assert.equal(stallHint(claude, {
      kind: 'tool.update', sessionId: 'ses', toolCallId: 'tool', status: 'pending',
    }), '正在执行「一个工具」，可能只是这个命令本身耗时长。')
    for (const descriptor of [claude, codex, dsh, mockDescriptor, {
      ...claude, id: 'glm', envFromFile: { ANTHROPIC_AUTH_TOKEN: '/unused/test-key' },
    }]) {
      assert.equal(stallHint(descriptor, {
        kind: 'permission.request', sessionId: 'ses', requestId: 'req', toolCallId: null,
        title: '写入文件', options: [],
      }), '这一轮在等你批准「写入文件」。在界面上点允许或拒绝，它才会继续。')
    }
    assert.match(stallHint(claude, {
      kind: 'permission.resolved', sessionId: 'ses', requestId: 'req', optionId: 'once',
      outcome: 'selected', decidedBy: 'policy',
    }) ?? '', /claude -p hi/)
    assert.match(stallHint(claude, null) ?? '', /claude -p hi/)
    assert.match(stallHint(codex, null) ?? '', /用量额度/)
    assert.match(stallHint(dsh, null) ?? '', /API key/)
    assert.equal(stallHint(mockDescriptor, null), null)
  })

  it('gives every running turn a full stall window after a missed wake check', { timeout: 5_000 }, async (t) => {
    const stallMs = 420_000
    let wall = 1_000
    let interval = 0
    let check: (() => void) | undefined
    const options = { stallWarnMs: 60_000, stallClock: {
      now: () => wall,
      every(ms: number, tick: () => void) {
        interval = ms
        check = tick
        return () => { check = undefined }
      },
    } }
    const { hub, store } = createTestHub([mockDescriptor], options)
    t.after(async () => { await hub.dispose(); store.close() })
    const sessions = await Promise.all([1, 2].map(() => hub.createSession('mock', { cwd: '/tmp' })))
    for (const session of sessions) await hub.prompt(session.id, '[stall]')
    assert.ok(check)
    assert.ok(interval > 0)
    const advanceAwake = (ms: number): void => {
      const end = wall + ms
      while (wall < end) {
        wall = Math.min(wall + interval, end)
        check!()
      }
    }
    const notices = (id: string) => hub.events(id).filter(event => event.kind === 'turn.stall').map(event => event.idleMs)
    advanceAwake(60_000)
    wall += 17 * 60_000
    check()
    for (const { id } of sessions) assert.deepEqual(notices(id), [60_000])
    advanceAwake(stallMs - 1)
    for (const { id } of sessions) assert.deepEqual(notices(id), [60_000, 60_000, 120_000, 180_000, 240_000, 300_000, 360_000])
    advanceAwake(1)
    for (const { id } of sessions) assert.equal(notices(id).at(-1), stallMs)
  })

  it('repeats notices for a silent mock turn without treating its own notices as progress', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { stallWarnMs: 40 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const notices: Extract<StoredEvent, { kind: 'turn.stall' }>[] = []
    let unsubscribe: (() => void) | undefined
    t.after(async () => {
      unsubscribe?.()
      await hub.cancel(session.id).catch(() => undefined)
      await hub.dispose()
      store.close()
    })
    let resolveSecondNotice: (() => void) | undefined
    let rejectSecondNotice: ((error: Error) => void) | undefined
    const secondNotice = new Promise<void>((resolve, reject) => {
      resolveSecondNotice = resolve
      rejectSecondNotice = reject
    })
    const timeout = setTimeout(() => {
      rejectSecondNotice?.(new Error('expected a second stall notice within 2s'))
    }, 2_000)
    timeout.unref?.()
    unsubscribe = bus.subscribe({ sessionIds: [session.id], kinds: ['turn.stall'] }, (event) => {
      if (event.kind !== 'turn.stall') return
      notices.push(event)
      if (notices.length >= 2) {
        clearTimeout(timeout)
        resolveSecondNotice?.()
      }
    })

    const { promptId } = await hub.prompt(session.id, '[stall] keep waiting')
    await secondNotice

    assert.ok(notices.length >= 2, `expected at least two stall notices, got ${notices.length}`)
    assert.ok(notices.every((notice) => notice.promptId === promptId))
    assert.ok(notices[1]!.idleMs > notices[0]!.idleMs)
    assert.equal(
      hub.events(session.id).filter((event) => event.kind === 'turn.stall').length,
      notices.length,
    )

    await hub.cancel(session.id)
    const afterCancel = notices.length
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(notices.length, afterCancel)
  })

  it('does not schedule notices when disabled', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    let notices = 0
    const unsubscribe = bus.subscribe({ sessionIds: [session.id], kinds: ['turn.stall'] }, () => { notices += 1 })
    t.after(async () => {
      unsubscribe()
      await hub.cancel(session.id).catch(() => undefined)
      await hub.dispose()
      store.close()
    })

    await hub.prompt(session.id, '[stall] keep waiting')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(notices, 0)
  })

  it('does not warn while the default mock turn keeps producing progress', async (t) => {
    const { hub, store } = createTestHub([mockDescriptor], { stallWarnMs: 200 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    t.after(async () => {
      await hub.dispose()
      store.close()
    })

    await hub.promptAndWait(session.id, 'a normal mock answer', { timeoutMs: 5_000 })
    assert.equal(hub.events(session.id).filter((event) => event.kind === 'turn.stall').length, 0)
  })

  it('keeps the newer turn tracked when an older turn ends late', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { stallWarnMs: 30 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const adapter = hub.adapter('mock')
    let completeFirst: ((result: { stopReason: string }) => void) | undefined
    let markFirstStarted: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve })
    const firstResult = new Promise<{ stopReason: string }>((resolve) => { completeFirst = resolve })
    let completeSecond: ((result: { stopReason: string }) => void) | undefined
    const secondResult = new Promise<{ stopReason: string }>((resolve) => { completeSecond = resolve })
    let calls = 0
    adapter.prompt = async () => {
      calls += 1
      if (calls === 1) {
        markFirstStarted?.()
        return firstResult
      }
      return secondResult
    }
    adapter.cancel = async () => {}
    let unsubscribe: (() => void) | undefined
    t.after(async () => {
      unsubscribe?.()
      completeFirst?.({ stopReason: 'cancelled' })
      completeSecond?.({ stopReason: 'cancelled' })
      await hub.dispose()
      store.close()
    })

    const first = await hub.prompt(session.id, 'first')
    await firstStarted
    await hub.cancel(session.id)
    const second = await hub.prompt(session.id, 'second')
    const oldTurnEnded = bus.once(
      { sessionIds: [session.id], kinds: ['turn.end'] },
      { timeoutMs: 2_000 },
    )
    completeFirst!({ stopReason: 'cancelled' })
    await oldTurnEnded

    assert.equal(store.getSession(session.id)?.status, 'running')
    const retained = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('expected a stall notice for the newer turn')), 2_000)
      timeout.unref?.()
      unsubscribe = bus.subscribe({ sessionIds: [session.id], kinds: ['turn.stall'] }, (event) => {
        if (event.kind !== 'turn.stall' || event.promptId !== second.promptId) return
        clearTimeout(timeout)
        resolve()
      })
    })
    await retained
    assert.notEqual(first.promptId, second.promptId)
  })

  it('does not let an old turn end idle the new turn or clear its permission', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const adapter = hub.adapter('mock')
    const originalPrompt = adapter.prompt.bind(adapter)
    let finishFirst: ((result: { stopReason: string }) => void) | undefined
    let markFirstStarted: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve })
    const firstResult = new Promise<{ stopReason: string }>((resolve) => { finishFirst = resolve })
    let calls = 0
    adapter.prompt = async (externalId, content, signal) => {
      calls += 1
      if (calls === 1) {
        markFirstStarted?.()
        return firstResult
      }
      return originalPrompt(externalId, content, signal)
    }
    t.after(async () => {
      finishFirst?.({ stopReason: 'cancelled' })
      await hub.cancel(session.id).catch(() => undefined)
      await hub.dispose()
      store.close()
    })

    const first = await hub.prompt(session.id, 'first')
    await firstStarted
    await hub.cancel(session.id)
    const permission = bus.once(
      { sessionIds: [session.id], kinds: ['permission.request'] },
      { timeoutMs: 30_000 },
    )
    const second = await hub.prompt(session.id, '[permission] second')
    const requested = await permission
    assert.ok(requested.kind === 'permission.request')

    const oldEnded = bus.once(
      { sessionIds: [session.id], kinds: ['turn.end'] },
      { timeoutMs: 30_000 },
    )
    finishFirst!({ stopReason: 'cancelled' })
    const oldEnd = await oldEnded
    assert.ok(oldEnd.kind === 'turn.end')
    assert.equal(oldEnd.promptId, first.promptId)
    assert.equal(store.getSession(session.id)?.status, 'running')
    assert.equal(
      store.listEvents(session.id).some((event) => (
        event.kind === 'permission.resolved' && event.requestId === requested.requestId
      )),
      false,
    )

    const currentEnded = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('timed out waiting for the current turn')), 30_000)
      timeout.unref?.()
      const unsubscribe = bus.subscribe(
        { sessionIds: [session.id], kinds: ['turn.end'] },
        (event) => {
          if (event.kind !== 'turn.end' || event.promptId !== second.promptId) return
          clearTimeout(timeout)
          unsubscribe()
          resolve()
        },
      )
    })
    hub.answerPermission(session.id, requested.requestId, 'allow')
    await currentEnded
    assert.equal(store.getSession(session.id)?.status, 'idle')
  })
})

describe('permission wait visibility', () => {
  it('reports pending permission titles and owner actions when the caller times out', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    // The hub's wait timer is unref'd, so keep the isolated test alive until it fires.
    const keepAlive = setTimeout(() => {}, 5_000)
    t.after(async () => {
      clearTimeout(keepAlive)
      await hub.cancel(session.id)
      await hub.dispose()
      store.close()
    })
    const permission = bus.once(
      { sessionIds: [session.id], kinds: ['permission.request'] },
      { timeoutMs: 5_000 },
    )
    const waiting = hub.promptAndWait(session.id, '[permission] x', { timeoutMs: 1_500 })
    const rejected = assert.rejects(waiting, (error: unknown) => {
      assert.ok(error instanceof TridentError)
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /脚本 agent 请求一次权限（自测用）/)
      assert.match(error.message, /只有负责人能在 Trident 界面里批准或拒绝/)
      assert.match(error.message, /请求发出 600 秒后自动拒绝/)
      assert.match(error.message, /trident_cancel/)
      return true
    })
    assert.equal((await permission).kind, 'permission.request')
    await rejected
  })

  it('preserves permission timeout details in each broadcast target error', async (t) => {
    const { bus, hub, store, logger } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const keepAlive = setTimeout(() => {}, 5_000)
    t.after(async () => {
      clearTimeout(keepAlive)
      for (const session of hub.sessions()) await hub.cancel(session.id)
      await orchestrator.dispose()
      await hub.dispose()
      store.close()
    })
    const permission = bus.once({ kinds: ['permission.request'] }, { timeoutMs: 5_000 })
    const broadcast = orchestrator.broadcast({
      agentIds: ['mock'], cwd: '/tmp', text: '[permission] x', wait: true, timeoutMs: 1_500,
    })
    const requested = await permission
    assert.ok(requested.kind === 'permission.request')
    const { results } = await broadcast
    assert.equal(results.length, 1)
    assert.equal(results[0]!.agentId, 'mock')
    assert.equal(results[0]!.sessionId, requested.sessionId)
    const error = results[0]!.error
    assert.ok(error)
    assert.match(error, /脚本 agent 请求一次权限（自测用）/)
    assert.match(error, /只有负责人能在 Trident 界面里批准或拒绝/)
    assert.match(error, /请求发出 600 秒后自动拒绝/)
    assert.match(error, /调用方可以使用 trident_cancel 取消这一轮。$/)
  })

  it('keeps the original timeout message when no permission is pending', async (t) => {
    const { hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const keepAlive = setTimeout(() => {}, 5_000)
    t.after(async () => {
      clearTimeout(keepAlive)
      await hub.cancel(session.id)
      await hub.dispose()
      store.close()
    })
    await assert.rejects(hub.promptAndWait(session.id, '[stall] x', { timeoutMs: 50 }), {
      code: 'timeout', message: 'Event wait timed out',
    })
  })

  it('persists automatic permission rejection once with a policy decision', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    t.after(async () => {
      t.mock.timers.reset()
      await hub.cancel(session.id)
      await hub.dispose()
      store.close()
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const permission = bus.once(
      { sessionIds: [session.id], kinds: ['permission.request'] },
      { signal: AbortSignal.timeout(5_000) },
    )
    await hub.prompt(session.id, '[permission] x')
    const requested = await permission
    assert.ok(requested.kind === 'permission.request')
    const ended = bus.once(
      { sessionIds: [session.id], kinds: ['turn.end'] },
      { signal: AbortSignal.timeout(5_000) },
    )
    t.mock.timers.tick(600_000)
    t.mock.timers.reset()
    await ended

    const events = store.listEvents(session.id)
    const logs = events.filter((event) => event.kind === 'log' && event.level === 'warn')
    assert.equal(logs.length, 1)
    const log = logs[0]!
    assert.ok(log.kind === 'log' && log.seq > 0)
    assert.match(log.text, /脚本 agent 请求一次权限（自测用）/)
    assert.match(log.text, /600 秒内无人回答，已自动拒绝/)
    const resolved = events.filter((event) => event.kind === 'permission.resolved' && event.requestId === requested.requestId)
    assert.equal(resolved.length, 1)
    assert.ok(resolved[0]?.kind === 'permission.resolved')
    assert.equal(resolved[0].decidedBy, 'policy')
    assert.equal(resolved[0].outcome, 'cancelled')
    assert.equal(resolved[0].optionId, null)
  })

  it('preserves a single user decision when the owner answers', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    t.after(async () => {
      await hub.cancel(session.id)
      await hub.dispose()
      store.close()
    })
    const permission = bus.once(
      { sessionIds: [session.id], kinds: ['permission.request'] },
      { timeoutMs: 5_000 },
    )
    await hub.prompt(session.id, '[permission] x')
    const requested = await permission
    assert.ok(requested.kind === 'permission.request')
    const ended = bus.once({ sessionIds: [session.id], kinds: ['turn.end'] }, { timeoutMs: 5_000 })
    hub.answerPermission(session.id, requested.requestId, 'allow')
    await ended

    const resolved = store.listEvents(session.id).filter((event) => event.kind === 'permission.resolved' && event.requestId === requested.requestId)
    assert.equal(resolved.length, 1)
    assert.ok(resolved[0]?.kind === 'permission.resolved')
    assert.equal(resolved[0].decidedBy, 'user')
    assert.equal(resolved[0].outcome, 'selected')
    assert.equal(resolved[0].optionId, 'allow')
  })
})

describe('background health refresh', () => {
  function countReadings(label: string) {
    const second = deferredTest()
    let count = 0
    return {
      get count() { return count },
      record() {
        count += 1
        if (count === 2) second.resolve()
      },
      async waitForTwo() {
        let timer: ReturnType<typeof setTimeout> | undefined
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new TridentError('timeout', `expected at least two ${label}, got ${count}`))
          }, 5_000)
        })
        try {
          await Promise.race([second.promise, deadline])
        } finally {
          clearTimeout(timer)
        }
      },
    }
  }

  it('publishes repeated fresh readings and stops synchronously with disposal', async (t) => {
    const { bus, hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 20 })
    const events = countReadings('health events')
    const unsubscribe = bus.subscribe({ kinds: ['agent.health'] }, events.record)
    t.after(() => {
      unsubscribe()
      store.close()
    })
    try {
      await events.waitForTwo()
    } finally {
      await hub.dispose()
    }
    const stoppedAt = events.count
    // Keep this observation window to verify that no events arrive after disposal.
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(events.count, stoppedAt)
  })

  it('clears its interval synchronously when disposal begins', async () => {
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    let createdTimer: ReturnType<typeof setInterval> | undefined
    let clearedTimer: ReturnType<typeof setInterval> | undefined
    let resources: ReturnType<typeof createTestHub> | undefined

    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = originalSetInterval(...args)
      createdTimer = timer
      return timer
    }) as typeof setInterval
    globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
      if (timer === createdTimer) clearedTimer = timer
      originalClearInterval(timer)
    }) as typeof clearInterval

    try {
      resources = createTestHub([mockDescriptor], { healthRefreshMs: 60_000 })
      assert.ok(createdTimer, 'the hub must create a background health interval')

      resources.hub.beginDispose()

      assert.equal(clearedTimer, createdTimer)
    } finally {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
      if (resources) {
        await resources.hub.dispose()
        resources.store.close()
      }
    }
  })

  it('does not overlap slow background rounds', async (t) => {
    const { hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 10 })
    t.after(() => store.close())
    const agentAdapter = hub.adapter('mock')
    let active = 0
    let maximumActive = 0
    const calls = countReadings('slow probes')
    agentAdapter.health = async () => {
      calls.record()
      active += 1
      maximumActive = Math.max(maximumActive, active)
      await new Promise((resolve) => setTimeout(resolve, 35))
      active -= 1
      return {
        id: 'mock',
        installed: true,
        version: 'slow',
        authenticated: true,
        detail: 'slow test probe',
        remedy: null,
        checkedAt: Date.now(),
      }
    }

    try {
      await calls.waitForTwo()
    } finally {
      hub.beginDispose()
      await hub.dispose()
    }
    assert.equal(maximumActive, 1)
  })

  it('does not schedule background probes when the interval is zero', async () => {
    const { hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0 })
    const agentAdapter = hub.adapter('mock')
    let calls = 0
    agentAdapter.health = async () => {
      calls += 1
      return {
        id: 'mock',
        installed: true,
        version: 'unexpected',
        authenticated: true,
        detail: 'unexpected test probe',
        remedy: null,
        checkedAt: Date.now(),
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 50))
    await hub.dispose()

    assert.equal(calls, 0)
    store.close()
  })

  it('logs a failed round and retries on the next interval', async (t) => {
    const store = freshStore()
    t.after(() => store.close())
    const bus = createEventBus()
    const lines: string[] = []
    const logger = createLogger('test', (line) => lines.push(line))
    const hub = createHub({
      repoRoot: '/tmp',
      store,
      bus,
      logger,
      descriptors: [mockDescriptor],
      healthRefreshMs: 15,
    })
    const agentAdapter = hub.adapter('mock')
    const calls = countReadings('probe calls')
    agentAdapter.health = async () => {
      calls.record()
      if (calls.count === 1) throw new TridentError('adapter_failed', 'test probe failure')
      return {
        id: 'mock',
        installed: true,
        version: 'recovered',
        authenticated: true,
        detail: 'recovered test probe',
        remedy: null,
        checkedAt: Date.now(),
      }
    }

    try {
      await calls.waitForTwo()
    } finally {
      await hub.dispose()
    }
    assert.ok(lines.some((line) => line.includes('WARN') && line.includes('test probe failure')))
  })
})

describe('hub models and session titles', () => {
  it('advertises Codex models without opening a session', async () => {
    const descriptor = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(descriptor)
    const previous = process.env.CODEX_HOME
    const codexHome = mkdtempSync(join(tmpdir(), 'trident-codex-home-'))
    process.env.CODEX_HOME = codexHome
    const { hub, store } = createTestHub([descriptor])
    try {
      const models = hub.models('codex')
      assert.ok(models && models.length > 0)
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    }

    await hub.dispose()
    store.close()
  })

  it('returns null when an adapter does not advertise models', async () => {
    const descriptor = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(descriptor)
    const { hub, store } = createTestHub([descriptor])
    delete hub.adapter('codex').advertisedModels

    assert.equal(hub.models('codex'), null)

    await hub.dispose()
    store.close()
  })

  it('uses an adapter model list ahead of the stored list', async () => {
    const descriptor = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(descriptor)
    const { hub, store } = createTestHub([descriptor])
    const stored: ModelOption[] = [{ value: 'stored', name: 'Stored' }]
    const advertised: ModelOption[] = [{ value: 'advertised', name: 'Advertised' }]
    store.saveAgentModels('codex', stored)
    hub.adapter('codex').advertisedModels = () => advertised

    assert.deepEqual(hub.models('codex'), advertised)

    await hub.dispose()
    store.close()
  })

  it('persists models across a restart before another session is created', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trident-models-restart-'))
    const store = createSessionStore({ dataDir: dir })
    const logger = createLogger('test', () => {})
    const before = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger,
      descriptors: [mockDescriptor],
    })
    before.adapter('mock').advertisedModels = () => null
    const created = await before.createSession('mock', { cwd: '/tmp' })
    const saved = store.getAgentModels('mock')
    assert.ok(saved && saved.length > 0)

    const reopened = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger,
      descriptors: [mockDescriptor],
    })
    reopened.adapter('mock').advertisedModels = () => null

    assert.deepEqual(reopened.models('mock'), saved)
    assert.equal(reopened.session(created.id).id, created.id)

    await reopened.dispose()
    await before.dispose()
    store.close()
  })

  it('treats malformed stored models as unavailable', async () => {
    for (const models of ['{bad json', '[]', '[{"foo":1}]', '[{"value":"a"}]']) {
      const dir = mkdtempSync(join(tmpdir(), 'trident-models-invalid-'))
      const store = createSessionStore({ dataDir: dir })
      store.close()
      const database = new DatabaseSync(join(dir, 'trident.db'))
      database.prepare(
        'INSERT INTO agent_models (agent_id, models, updated_at) VALUES (?, ?, ?)',
      ).run('mock', models, Date.now())
      database.close()

      const reopenedStore = createSessionStore({ dataDir: dir })
      const hub = createHub({
        repoRoot: '/tmp',
        store: reopenedStore,
        bus: createEventBus(),
        logger: createLogger('test', () => {}),
        descriptors: [mockDescriptor],
      })
      hub.adapter('mock').advertisedModels = () => null

      assert.equal(hub.models('mock'), null, models)

      await hub.dispose()
      reopenedStore.close()
    }
  })

  it('treats malformed stored efforts as unavailable', async () => {
    for (const efforts of ['{bad json', '[]', '[{"foo":1}]', '[{"value":"high"}]']) {
      const dir = mkdtempSync(join(tmpdir(), 'trident-efforts-invalid-'))
      const store = createSessionStore({ dataDir: dir })
      store.close()
      const database = new DatabaseSync(join(dir, 'trident.db'))
      database.prepare(
        'INSERT INTO agent_efforts (agent_id, efforts, updated_at) VALUES (?, ?, ?)',
      ).run('mock', efforts, Date.now())
      database.close()

      const reopenedStore = createSessionStore({ dataDir: dir })
      const hub = createHub({
        repoRoot: '/tmp',
        store: reopenedStore,
        bus: createEventBus(),
        logger: createLogger('test', () => {}),
        descriptors: [mockDescriptor],
      })
      hub.adapter('mock').advertisedEfforts = () => null
      assert.equal(hub.efforts('mock'), null, efforts)
      await hub.dispose()
      reopenedStore.close()
    }
  })

  it('tags broadcast sessions with the opener it is given, and none without one', async () => {
    const { bus, hub, logger, store } = createTestHub([mockDescriptor])
    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const opened = await orchestrator.broadcast({ text: 'hi', agentIds: ['mock'], cwd: '/tmp', wait: true }, { openedBy: 'claude' })
    const plain = await orchestrator.broadcast({ text: 'hi', agentIds: ['mock'], cwd: '/tmp', wait: true })
    assert.deepEqual(hub.session(opened.results[0]!.sessionId).tags, ['opened-by:claude'])
    assert.deepEqual(hub.session(plain.results[0]!.sessionId).tags, [])

    await orchestrator.dispose()
    await hub.dispose()
    store.close()
  })

  it('tags the session a relay opens with the opener it is given', async () => {
    const { bus, hub, logger, store } = createTestHub([mockDescriptor])
    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const source = await orchestrator.broadcast({ text: 'hi', agentIds: ['mock'], cwd: '/tmp', wait: true })
    const relayed = await orchestrator.relay(
      { fromSessionId: source.results[0]!.sessionId, toAgentId: 'mock', wait: true },
      { openedBy: 'owner' },
    )
    assert.deepEqual(hub.session(relayed.toSessionId).tags, ['opened-by:owner'])

    await orchestrator.dispose()
    await hub.dispose()
    store.close()
  })

  it('follows session.created with the tags, which that event cannot carry', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const tagged = await hub.createSession('mock', { cwd: '/tmp', tags: ['opened-by:owner'] })
    const plain = await hub.createSession('mock', { cwd: '/tmp' })
    const events = (id: string) => store.listEvents(id).map(({ seq: _seq, ts: _ts, ...event }) => event)
    assert.deepEqual(events(tagged.id).slice(0, 2).map((event) => event.kind), ['session.created', 'session.updated'])
    assert.deepEqual(events(tagged.id)[1], { kind: 'session.updated', sessionId: tagged.id, patch: { tags: ['opened-by:owner'] } })
    assert.ok(!events(plain.id).some((event) => event.kind === 'session.updated' && 'tags' in event.patch))

    await hub.dispose()
    store.close()
  })

  it('keeps the opener tag outside the caller\'s tag allowance', () => {
    const twenty = Array.from({ length: 20 }, (_, index) => `tag-${index}`)
    assert.equal(normalizeSessionTags([...twenty, 'opened-by:owner']).length, 21)
    assert.throws(() => normalizeSessionTags([...twenty, 'tag-20', 'opened-by:owner']), /最多只能有 20 个/)
    const longOpener = `opened-by:${'a'.repeat(40)}`
    assert.deepEqual(normalizeSessionTags([longOpener]), [longOpener])
    assert.throws(() => normalizeSessionTags(['x'.repeat(41)]), /不能超过 40/)
    // Only one opener is exempt: a second one counts and is held to the length cap.
    assert.throws(() => normalizeSessionTags([...twenty, 'opened-by:owner', 'opened-by:codex']), /最多只能有 20 个/)
    assert.throws(() => normalizeSessionTags(['opened-by:owner', longOpener]), /不能超过 40/)
  })

  it('withOpener replaces every claimed opener with the one the hub vouches for', () => {
    assert.deepEqual(withOpener(['a', 'opened-by:owner', ' opened-by:x '], 'codex'), ['a', 'opened-by:codex'])
    assert.deepEqual(withOpener(['opened-by:owner', 'b'], null), ['b'])
  })

  it('caps a broadcast title at its prefix, 20 characters, and an ellipsis', async () => {
    const { bus, hub, logger, store } = createTestHub([mockDescriptor])
    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const question = '问'.repeat(50)

    const result = await orchestrator.broadcast({
      text: question,
      agentIds: ['mock'],
      cwd: '/tmp',
      wait: true,
    })
    const title = hub.session(result.results[0]!.sessionId).title
    const maximum = `广播 · ${'问'.repeat(20)}…`
    assert.equal(title, maximum)
    assert.ok([...title].length <= [...maximum].length)

    await orchestrator.dispose()
    await hub.dispose()
    store.close()
  })

  it('passes only selected broadcast model overrides to their matching sessions', async () => {
    const withModel = { ...mockDescriptor, id: 'with-model', label: 'With model' }
    const defaultModel = { ...mockDescriptor, id: 'default-model', label: 'Default model' }
    const { bus, hub, logger, store } = createTestHub([withModel, defaultModel])
    const observed = new Map<string, { hasModel: boolean; model: string | null | undefined }>()

    for (const agentId of [withModel.id, defaultModel.id]) {
      const adapter = hub.adapter(agentId)
      adapter.start = async () => undefined
      adapter.createSession = async (opts) => {
        observed.set(agentId, { hasModel: Object.hasOwn(opts, 'model'), model: opts.model })
        return { externalId: `${agentId}-external`, models: [], model: opts.model ?? null, efforts: [], effort: null }
      }
      adapter.prompt = async () => ({ stopReason: 'end_turn' })
    }

    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const result = await orchestrator.broadcast({
      text: 'compare models',
      agentIds: [withModel.id, defaultModel.id],
      cwd: '/tmp',
      models: { [withModel.id]: 'mock-thinking' },
    })

    assert.deepEqual(observed.get(withModel.id), { hasModel: true, model: 'mock-thinking' })
    assert.deepEqual(observed.get(defaultModel.id), { hasModel: false, model: undefined })
    assert.ok(result.results.every((item) => item.error === undefined))

    await orchestrator.dispose()
    await hub.dispose()
    store.close()
  })

  it('keeps other broadcast results when one requested model cannot be switched', async () => {
    const succeeding = { ...mockDescriptor, id: 'succeeding-model', label: 'Succeeding model' }
    const failing = { ...mockDescriptor, id: 'failing-model', label: 'Failing model' }
    const { bus, hub, logger, store } = createTestHub([succeeding, failing])
    const closed: string[] = []

    for (const agentId of [succeeding.id, failing.id]) {
      const adapter = hub.adapter(agentId)
      adapter.start = async () => undefined
      adapter.closeSession = async (externalId) => { closed.push(externalId) }
      adapter.createSession = async (opts) => {
        const externalId = `${agentId}-external`
        if (agentId === failing.id && opts.model === 'rejected-model') {
          await adapter.closeSession(externalId)
          throw new TridentError('adapter_failed', 'agent refuses to switch model')
        }
        return { externalId, models: [], model: opts.model ?? null, efforts: [], effort: null }
      }
      adapter.prompt = async () => ({ stopReason: 'end_turn' })
    }

    const orchestrator = createOrchestrator({ hub, store, bus, logger })
    const result = await orchestrator.broadcast({
      text: 'compare models',
      agentIds: [succeeding.id, failing.id],
      cwd: '/tmp',
      models: { [failing.id]: 'rejected-model' },
    })

    assert.equal(result.results[0]?.agentId, succeeding.id)
    assert.equal(result.results[0]?.error, undefined)
    assert.equal(result.results[1]?.agentId, failing.id)
    assert.equal(result.results[1]?.sessionId, '')
    assert.match(result.results[1]?.error ?? '', /refuses to switch model/)
    assert.deepEqual(closed, [`${failing.id}-external`])

    await orchestrator.dispose()
    await hub.dispose()
    store.close()
  })

  it('uses the first prompt as the title once', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const first = '题'.repeat(25)

    await hub.promptAndWait(session.id, first)
    const firstTitle = `${'题'.repeat(20)}…`
    assert.equal(hub.session(session.id).title, firstTitle)

    await hub.promptAndWait(session.id, '这次提问不能再修改标题')
    assert.equal(hub.session(session.id).title, firstTitle)

    await hub.dispose()
    store.close()
  })

  it('preserves an explicitly supplied title after the first prompt', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp', title: '固定标题' })

    await hub.promptAndWait(session.id, '这句提问不应该覆盖固定标题')
    assert.equal(hub.session(session.id).title, '固定标题')

    await hub.dispose()
    store.close()
  })

  it('renames a session and publishes session.updated', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const titles: string[] = []
    const unsubscribe = bus.subscribe({ kinds: ['session.updated'] }, (event) => {
      if (event.kind === 'session.updated' && event.patch.title !== undefined) {
        titles.push(event.patch.title)
      }
    })

    await hub.renameSession(session.id, '  新的标题  ')

    assert.equal(hub.session(session.id).title, '新的标题')
    assert.ok(
      titles.includes('新的标题'),
      `expected session.updated to carry the new title, got ${JSON.stringify(titles)}`,
    )

    unsubscribe()
    await hub.dispose()
    store.close()
  })

  it('rejects a blank or over-long rename title and keeps the old one', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const original = hub.session(session.id).title

    await assert.rejects(
      hub.renameSession(session.id, '   '),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await assert.rejects(
      hub.renameSession(session.id, '标'.repeat(201)),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(hub.session(session.id).title, original)

    await hub.dispose()
    store.close()
  })

  it('counts the title limit in code points, not UTF-16 units', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    // 200 astral characters: 200 code points but 400 UTF-16 units, so a limit
    // measured with `.length` would reject a title that is exactly at the cap.
    const atLimit = '😀'.repeat(200)
    assert.equal([...atLimit].length, 200)
    assert.equal(atLimit.length, 400)

    await hub.renameSession(session.id, atLimit)
    assert.equal(hub.session(session.id).title, atLimit)

    await assert.rejects(
      hub.renameSession(session.id, '😀'.repeat(201)),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(hub.session(session.id).title, atLimit)

    await hub.dispose()
    store.close()
  })

  it('does not auto-title a renamed session after its first prompt', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    // Rename to exactly the generated default: its title matching the default
    // used to be how the first-prompt heuristic decided the name was untouched.
    const generatedDefault = session.title
    await hub.renameSession(session.id, generatedDefault)

    await hub.promptAndWait(session.id, '这句提问不应该覆盖手动改的名字')
    assert.equal(hub.session(session.id).title, generatedDefault)

    await hub.dispose()
    store.close()
  })

  it('renames a closed session without an agent process', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    await hub.closeSession(session.id)

    await hub.renameSession(session.id, '关掉之后改的名字')
    assert.equal(hub.session(session.id).title, '关掉之后改的名字')
    assert.equal(hub.session(session.id).status, 'closed')

    await hub.dispose()
    store.close()
  })

  it('reports an unknown session to rename as session_not_found', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    await assert.rejects(
      hub.renameSession('ses_nope00001', '标题'),
      (error: unknown) => error instanceof TridentError && error.code === 'session_not_found',
    )
    await hub.dispose()
    store.close()
  })

  it('normalises session tags by trimming, dropping blanks, and keeping first occurrences', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })

    await hub.setSessionTags(session.id, [' pinned ', '', 'archived', 'pinned', '  ', '工作'])
    assert.deepEqual(hub.session(session.id).tags, ['pinned', 'archived', '工作'])

    await hub.dispose()
    store.close()
  })

  it('rejects over-limit tags without changing the session', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    await hub.setSessionTags(session.id, ['保留'])

    await assert.rejects(
      hub.setSessionTags(session.id, Array.from({ length: 21 }, (_, index) => `tag-${index}`)),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.deepEqual(hub.session(session.id).tags, ['保留'])

    await assert.rejects(
      hub.setSessionTags(session.id, ['😀'.repeat(41)]),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.deepEqual(hub.session(session.id).tags, ['保留'])

    await hub.dispose()
    store.close()
  })

  it('reports an unknown session when changing tags', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    await assert.rejects(
      hub.setSessionTags('ses_nope00001', ['pinned']),
      (error: unknown) => error instanceof TridentError && error.code === 'session_not_found',
    )
    await hub.dispose()
    store.close()
  })

  it('does not write or publish when normalised tags are unchanged', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp', tags: ['pinned', '工作'] })
    let updates = 0
    const updateSession = store.updateSession.bind(store)
    store.updateSession = (id, patch) => {
      updates += 1
      return updateSession(id, patch)
    }
    const published: string[][] = []
    const unsubscribe = bus.subscribe({ kinds: ['session.updated'] }, (event) => {
      if (event.kind === 'session.updated' && event.patch.tags !== undefined) {
        published.push(event.patch.tags)
      }
    })

    await hub.setSessionTags(session.id, [' pinned ', '工作', 'pinned', ' '])

    assert.equal(updates, 0)
    assert.deepEqual(published, [])
    unsubscribe()
    await hub.dispose()
    store.close()
  })

  it('persists changed tags and publishes them in session.updated', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    const published: string[][] = []
    const unsubscribe = bus.subscribe({ kinds: ['session.updated'] }, (event) => {
      if (event.kind === 'session.updated' && event.patch.tags !== undefined) {
        published.push(event.patch.tags)
      }
    })

    await hub.setSessionTags(session.id, ['pinned', 'archived'])
    assert.deepEqual(published, [['pinned', 'archived']])

    const dataDir = store.dataDir
    unsubscribe()
    await hub.dispose()
    store.close()
    const reopened = createSessionStore({ dataDir })
    assert.deepEqual(reopened.getSession(session.id)?.tags, ['pinned', 'archived'])
    reopened.close()
  })

  it('changes tags on a closed session without an agent process', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp' })
    await hub.closeSession(session.id)

    await hub.setSessionTags(session.id, ['archived'])
    assert.equal(hub.session(session.id).status, 'closed')
    assert.deepEqual(hub.session(session.id).tags, ['archived'])

    await hub.dispose()
    store.close()
  })
})

describe('turn failure reporting', () => {
  it('reports nothing for a turn that ended normally', () => {
    assert.equal(turnFailure({ error: null }, 'end_turn'), null)
    assert.equal(turnFailure({ error: 'stale error from an earlier turn' }, 'end_turn'), null)
    assert.equal(turnFailure({ error: null }, 'cancelled'), null)
  })

  it('reports the session error when the turn ended in an error', () => {
    assert.equal(
      turnFailure({ error: 'Authentication required' }, 'error'),
      'Authentication required',
    )
  })

  it('never reports an empty reason, so the caller cannot mistake it for success', () => {
    // The whole point: a broadcast result with `stopReason: error` and no text
    // used to be indistinguishable from a successful turn with an empty reply.
    for (const record of [null, { error: null }, { error: '   ' }]) {
      const reason = turnFailure(record, 'error')
      assert.ok(reason !== null && reason.length > 0, `expected a reason for ${JSON.stringify(record)}`)
    }
  })
})

describe('sessions survive a restart', () => {
  it('resumes a session created by an earlier hub before prompting or switching model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trident-restart-'))
    const store = createSessionStore({ dataDir: dir })
    const logger = createLogger('test', () => {})
    const before = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger,
      descriptors: [mockDescriptor],
    })
    const created = await before.createSession('mock', {
      cwd: '/tmp',
      model: 'mock-thinking',
      effort: 'deep',
    })

    // A second hub over the same store stands in for reopening Trident: its
    // adapters start with empty session maps, exactly as they do after a
    // restart. Before resume was wired in, both calls below failed with
    // "unknown session".
    const reopened = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger,
      descriptors: [mockDescriptor],
    })
    const reopenedAdapter = reopened.adapter('mock')
    const setEffort = reopenedAdapter.setEffort.bind(reopenedAdapter)
    const restoredEfforts: string[] = []
    reopenedAdapter.setEffort = async (externalId, effort) => {
      restoredEfforts.push(effort)
      await setEffort(externalId, effort)
    }

    const turn = await reopened.promptAndWait(created.id, 'hello after restart', { timeoutMs: 20_000 })
    assert.match(turn.reply, /PONG/)
    assert.deepEqual(restoredEfforts, ['deep'])

    // Resuming hands back the adapter's default model. The session's own model
    // has to be re-applied, which for the scripted agent is observable: only
    // mock-thinking streams thought deltas.
    const events = store.listEvents(created.id)
    assert.ok(
      events.some((event) => event.kind === 'message.delta' && event.role === 'thought'),
      'the resumed session ran on the default model instead of mock-thinking',
    )

    await reopened.setModel(created.id, 'mock-fast')
    assert.equal(store.getSession(created.id)?.model, 'mock-fast')

    await reopened.dispose()
    await before.dispose()
  })

  it('recovers an old Codex resumeId from its last thread log', async () => {
    const store = freshStore()
    const record = store.createSession({
      id: 'ses_codex_old',
      agentId: 'codex',
      externalId: 'codex_local_old',
      cwd: realpathSync('/tmp'),
      title: 'old codex',
      status: 'idle',
      model: null,
      lastStopReason: null,
      error: null,
      tags: [],
      access: 'read-only',
      hubTools: false,
      leadTaskId: null, resumeId: null,
    })
    store.appendEvent(record.id, {
      kind: 'log',
      sessionId: record.id,
      agentId: 'codex',
      level: 'info',
      text: 'Codex thread started: t_old',
    })
    store.appendEvent(record.id, {
      kind: 'log',
      sessionId: record.id,
      agentId: 'codex',
      level: 'info',
      text: 'Codex thread started: t_123',
    })
    const descriptor = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(descriptor)
    const hub = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger: createLogger('test', () => {}),
      descriptors: [descriptor],
    })
    const adapter = hub.adapter('codex')
    const resumes: SessionResume[] = []
    adapter.start = async () => {}
    adapter.resumeSession = async (_externalId, _cwd, resume) => {
      if (resume) resumes.push(resume)
    }
    adapter.setModel = async () => {}

    await hub.setModel(record.id, 'gpt-5.6-terra')

    const resumed = resumes[0]
    assert.ok(resumed)
    assert.equal(resumed.resumeId, 't_123')
    assert.equal(resumed.access, 'read-only')
    assert.equal(resumed.hubTools, false)
    assert.equal(store.getSession(record.id)?.resumeId, 't_123')
    await hub.dispose()
    store.close()
  })
})

describe('session access persistence', () => {
  it('passes access and hubTools through the mock adapter and stores them', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const created = await hub.createSession('mock', {
      cwd: '/tmp',
      title: 'kept title',
      access: 'read-only',
      hubTools: false,
    })
    assert.equal(created.access, 'read-only')
    assert.equal(created.hubTools, false)

    await hub.promptAndWait(created.id, 'inspect options', { timeoutMs: 30_000 })
    const call = store.listEvents(created.id).find((event) => event.kind === 'tool.call')
    assert.ok(call?.kind === 'tool.call')
    assert.deepEqual(call.input, {
      cwd: created.cwd,
      access: 'read-only',
      hubTools: false,
      leadTaskId: null,
    })

    await hub.dispose()
    store.close()
  })

  it('persists only resumeId from an adapter session.updated patch', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const created = await hub.createSession('mock', { cwd: '/tmp', title: 'kept title' })

    await hub.promptAndWait(created.id, '[session-update]', { timeoutMs: 30_000 })

    const record = store.getSession(created.id)
    assert.equal(record?.resumeId, 'mock_resume_1')
    assert.equal(record?.title, 'kept title')
    const update = store.listEvents(created.id).find((event) => (
      event.kind === 'session.updated' && event.patch.resumeId === 'mock_resume_1'
    ))
    assert.ok(update?.kind === 'session.updated')
    assert.equal(update.patch.title, 'must stay event-only')

    await hub.dispose()
    store.close()
  })
})

describe('lead session scope', () => {
  const leadTaskId = 'tsk_0123456789ab'

  it('round-trips lead scope on create, lookup, update, list and database reopen', () => {
    const store = freshStore()
    const seeded = seedSession(store)
    const record = store.createSession({ ...seeded, id: 'ses_lead', externalId: 'lead-external', leadTaskId })
    assert.equal(record.leadTaskId, leadTaskId)
    assert.equal(store.getSession(record.id)?.leadTaskId, leadTaskId)
    assert.equal(store.findByExternalId('codex', 'lead-external')?.leadTaskId, leadTaskId)
    assert.equal(store.listSessions().find((entry) => entry.id === record.id)?.leadTaskId, leadTaskId)
    assert.equal(store.updateSession(record.id, { title: 'renamed' }).leadTaskId, leadTaskId)
    const dataDir = store.dataDir
    store.close()
    const reopened = createSessionStore({ dataDir })
    try {
      assert.equal(reopened.getSession(record.id)?.leadTaskId, leadTaskId)
      assert.equal(reopened.getSession(seeded.id)?.leadTaskId, null)
      assert.equal(reopened.updateSession(record.id, { leadTaskId: null }).leadTaskId, null)
    } finally {
      reopened.close()
    }
  })

  it('persists and reapplies mock lead identity across restart without accepting adapter scope patches', async () => {
    const { hub, store, bus, logger } = createTestHub([mockDescriptor])
    let reopened: Hub | undefined
    try {
      const created = await hub.createSession('mock', { cwd: '/tmp', leadTaskId, effort: 'fast' })
      assert.equal(created.leadTaskId, leadTaskId)
      assert.equal(created.hubTools, true)
      await hub.promptAndWait(created.id, '[session-update]', { timeoutMs: FAKE_AGENT_WAIT_MS })
      assert.equal(store.getSession(created.id)?.leadTaskId, leadTaskId)
      const update = store.listEvents(created.id).find((event) => event.kind === 'session.updated' && event.patch.resumeId)
      assert.ok(update?.kind === 'session.updated')
      assert.equal(Object.hasOwn(update.patch, 'leadTaskId'), false)
      assert.equal(Object.hasOwn(update.patch, 'hubTools'), false)
      assert.equal(Object.hasOwn(update.patch, 'access'), false)
      await hub.dispose()
      reopened = createHub({ repoRoot: '/tmp', store, bus, logger, descriptors: [mockDescriptor] })
      const resumes: SessionResume[] = []
      const adapter = reopened.adapter('mock')
      const resume = adapter.resumeSession.bind(adapter)
      adapter.resumeSession = async (id, cwd, options) => {
        if (options) resumes.push(options)
        await resume(id, cwd, options)
      }
      await reopened.promptAndWait(created.id, 'resumed lead', { timeoutMs: FAKE_AGENT_WAIT_MS })
      assert.deepEqual(resumes, [{ access: 'workspace-write', hubTools: true, leadTaskId,
        resumeId: 'mock_resume_1', effort: 'fast' }])
      const calls = store.listEvents(created.id).filter((event) => event.kind === 'tool.call')
      assert.equal(calls.length, 2)
      for (const call of calls) assert.equal((call.input as { leadTaskId: string }).leadTaskId, leadTaskId)
    } finally {
      await reopened?.dispose()
      await hub.dispose()
      store.close()
    }
  })

  it('rejects false hub tools and malformed scope before starting any adapter', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    let starts = 0
    hub.adapter('mock').start = async () => { starts += 1 }
    try {
      const invalid: CreateSessionOptions[] = [
        { cwd: '/tmp', leadTaskId, hubTools: false },
        ...['', 'owner', 'tsk_bad', 'tsk_0123456789ab"', 'tsk_0123456789ab\n', 42]
          .map((id) => ({ cwd: '/tmp', leadTaskId: id } as CreateSessionOptions)),
        { cwd: '/tmp', leadTaskId, access: 'invalid' } as unknown as CreateSessionOptions,
        { cwd: '/tmp', leadTaskId, hubTools: null } as unknown as CreateSessionOptions,
      ]
      for (const options of invalid) await assert.rejects(hub.createSession('mock', options), { code: 'bad_request' })
      assert.equal(starts, 0)
      assert.deepEqual(store.listSessions(), [])
    } finally {
      await hub.dispose()
      store.close()
    }
  })
})

describe('prompt admission', { timeout: 5_000 }, () => {
  let fixture: ReturnType<typeof createTestHub>
  beforeEach(() => {
    fixture = createTestHub([mockDescriptor], { healthRefreshMs: 0 })
  })
  afterEach(async () => {
    await fixture.hub.dispose()
    fixture.store.close()
  })

  it('accepts exactly one simultaneous prompt on an idle session', async () => {
    const { hub } = fixture
    const { id } = await hub.createSession('mock', { cwd: '/tmp' })
    const [first, second] = await Promise.allSettled([hub.prompt(id, 'first'), hub.prompt(id, 'second')])
    assert.ok(first.status === 'fulfilled')
    assert.ok(second.status === 'rejected' && second.reason instanceof TridentError)
    assert.equal(second.reason.code, 'session_busy')
    assert.equal(second.reason.message, `Session is busy: ${id}`)
    const events = hub.events(id)
    assert.deepEqual(events.filter(e => e.kind === 'turn.start').map(e => e.promptId), [first.value.promptId])
    assert.equal(events.filter(e => e.kind === 'message' && e.role === 'user').length, 1)
  })

  it('admits a retry after the adapter fails during preparation', async (t) => {
    const { hub, store } = fixture
    const live = await hub.createSession('mock', { cwd: '/tmp' })
    const { id } = store.createSession({ ...live, id: 'ses_stored', externalId: 'mock_stored' })
    const resume = t.mock.method(hub.adapter('mock'), 'resumeSession')
    resume.mock.mockImplementationOnce(async () => { throw new TridentError('adapter_failed', 'resume failed') })
    await assert.rejects(hub.prompt(id, 'first'), { code: 'adapter_failed', message: 'resume failed' })
    assert.deepEqual(hub.events(id), [])
    const result = await hub.promptAndWait(id, 'retry', { timeoutMs: 3_000 })
    assert.equal(result.stopReason, 'end_turn')
    assert.match(result.reply, /PONG: retry/)
  })

  it('admits concurrent prompts on different sessions', async () => {
    const { hub } = fixture
    const a = await hub.createSession('mock', { cwd: '/tmp' })
    const b = await hub.createSession('mock', { cwd: '/tmp' })
    await Promise.all([hub.prompt(a.id, '[stall] first'), hub.prompt(b.id, '[stall] second')])
    assert.equal(hub.session(a.id).status, 'running')
    assert.equal(hub.session(b.id).status, 'running')
  })

  it('keeps a replacement busy when cancellation of its predecessor returns late', async (t) => {
    const { hub } = fixture
    const { id } = await hub.createSession('mock', { cwd: '/tmp' })
    const acknowledgement = deferredTest()
    t.mock.method(hub.adapter('mock'), 'cancel', () => acknowledgement.promise)
    const interrupted = assert.rejects(hub.prompt(id, 'interrupted'), { code: 'cancelled' })
    const cancelling = hub.cancel(id)
    try {
      await Promise.all([interrupted, hub.prompt(id, '[stall] replacement')])
    } finally {
      acknowledgement.resolve()
      await cancelling
    }
    await assert.rejects(hub.prompt(id, 'third'), { code: 'session_busy' })
  })

  for (const action of ['cancel', 'closeSession'] as const) {
    it(`discards the preparing prompt on ${action}`, async () => {
      const { hub } = fixture
      const { id } = await hub.createSession('mock', { cwd: '/tmp' })
      const rejected = assert.rejects(hub.prompt(id, 'interrupted'), { code: 'cancelled' })
      await Promise.all([rejected, hub[action](id)])
      if (action === 'cancel') await hub.prompt(id, 'replacement')
      assert.equal(hub.events(id).filter(e => e.kind === 'turn.start').length, action === 'cancel' ? 1 : 0)
    })
  }
})

describe('promptAndWait reply belongs to its own turn', () => {
  it('does not hand back the previous answer when the next turn fails', async () => {
    const { hub } = createTestHub([mockDescriptor])
    const created = await hub.createSession('mock', { cwd: '/tmp' })

    const first = await hub.promptAndWait(created.id, 'first question', { timeoutMs: 20_000 })
    assert.match(first.reply, /PONG: first question/)

    const failed = await hub.promptAndWait(created.id, '[fail] second question', { timeoutMs: 20_000 })
    assert.equal(failed.stopReason, 'error')
    // The regression this guards: `reply` used to be "PONG: first question" —
    // the previous turn's answer — and the MCP tools pass `reply` straight to
    // the calling agent as the answer to the question it just asked.
    assert.equal(failed.reply, '')
    assert.ok(failed.error !== undefined && failed.error.length > 0, 'a failed turn must say why')

    await hub.dispose()
  })

  it('ignores a late turn.end from the cancelled turn before it', async () => {
    const { bus, hub } = createTestHub([mockDescriptor])
    const created = await hub.createSession('mock', { cwd: '/tmp' })
    const turns: Array<{
      resolve: (value: { stopReason: string }) => void
      reject: (error: unknown) => void
    }> = []
    hub.adapter('mock').prompt = async () => new Promise<{ stopReason: string }>((resolve, reject) => {
      turns.push({ resolve, reject })
    })
    const waitForTurns = async (count: number): Promise<void> => {
      const deadline = Date.now() + 30_000
      while (turns.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} turns`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    await hub.prompt(created.id, 'old')
    await waitForTurns(1)
    await hub.cancel(created.id)
    const next = hub.promptAndWait(created.id, 'new', { timeoutMs: 30_000 })
    await waitForTurns(2)
    const oldEnded = bus.once({ sessionIds: [created.id], kinds: ['turn.end'] }, { timeoutMs: 30_000 })
    turns[0]!.resolve({ stopReason: 'old-turn' })
    await oldEnded
    let nextSettled = false
    void next.finally(() => { nextSettled = true })
    assert.equal(nextSettled, false)
    turns[1]!.resolve({ stopReason: 'new-turn' })
    const result = await next
    assert.equal(result.stopReason, 'new-turn')
    await hub.dispose()
  })

  it('stores a late old-turn error without changing the replacement turn to error', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const created = await hub.createSession('mock', { cwd: '/tmp' })
    const turns: Array<{
      resolve: (value: { stopReason: string }) => void
      reject: (error: unknown) => void
    }> = []
    hub.adapter('mock').prompt = async () => new Promise<{ stopReason: string }>((resolve, reject) => {
      turns.push({ resolve, reject })
    })
    const waitForTurns = async (count: number): Promise<void> => {
      const deadline = Date.now() + 30_000
      while (turns.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} turns`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    await hub.prompt(created.id, 'old')
    await waitForTurns(1)
    await hub.cancel(created.id)
    const next = hub.promptAndWait(created.id, 'new', { timeoutMs: 30_000 })
    await waitForTurns(2)
    const oldError = bus.once({ sessionIds: [created.id], kinds: ['error'] }, { timeoutMs: 30_000 })
    turns[0]!.reject(new Error('late old failure'))
    await oldError
    assert.equal(store.getSession(created.id)?.status, 'running')
    turns[1]!.resolve({ stopReason: 'end_turn' })
    await next
    await hub.dispose()
  })

  it('repairs a stored running session when the hub starts again', async () => {
    const store = freshStore()
    const record = store.createSession({
      id: 'ses_running_restart',
      agentId: 'mock',
      externalId: 'mock_running_restart',
      cwd: '/tmp',
      title: 'running before restart',
      status: 'running',
      model: null,
      lastStopReason: null,
      error: null,
      tags: [],
    })
    store.appendEvent(record.id, {
      kind: 'turn.start',
      sessionId: record.id,
      promptId: 'prm_unfinished',
    })
    const hub = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger: createLogger('test', () => {}),
      descriptors: [mockDescriptor],
    })
    assert.equal(store.getSession(record.id)?.status, 'idle')
    const repaired = store.listEvents(record.id).find((event) => (
      event.kind === 'turn.end' && event.promptId === 'prm_unfinished'
    ))
    assert.ok(repaired?.kind === 'turn.end')
    assert.equal(repaired.stopReason, 'cancelled')
    await hub.dispose()
  })

  it('only records a cancelled stop reason when restart repairs an unfinished turn', async () => {
    const store = freshStore()
    const record = store.createSession({
      id: 'ses_running_without_unfinished_turn',
      agentId: 'mock',
      externalId: 'mock_running_without_unfinished_turn',
      cwd: '/tmp',
      title: 'stale running state',
      status: 'running',
      model: null,
      lastStopReason: 'end_turn',
      error: null,
      tags: [],
    })
    store.appendEvent(record.id, {
      kind: 'turn.start',
      sessionId: record.id,
      promptId: 'prm_already_finished',
    })
    store.appendEvent(record.id, {
      kind: 'turn.end',
      sessionId: record.id,
      promptId: 'prm_already_finished',
      stopReason: 'end_turn',
    })
    const eventCount = store.listEvents(record.id).length
    const hub = createHub({
      repoRoot: '/tmp',
      store,
      bus: createEventBus(),
      logger: createLogger('test', () => {}),
      descriptors: [mockDescriptor],
    })
    assert.equal(store.getSession(record.id)?.status, 'idle')
    assert.equal(store.getSession(record.id)?.lastStopReason, 'end_turn')
    assert.equal(store.listEvents(record.id).filter((event) => event.kind === 'turn.end').length, 1)
    assert.equal(store.listEvents(record.id).length, eventCount + 1, 'only session.updated is appended')
    await hub.dispose()
  })
})
