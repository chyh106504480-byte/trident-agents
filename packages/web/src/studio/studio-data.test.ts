import assert from 'node:assert/strict'
import test from 'node:test'
import type { OrgMember, QuotaHold, SessionRecord } from '@trident/protocol'
import {
  buildRoster,
  commonCwd,
  formatWorkStart,
  nextWorkStart,
  ownerDisplay,
  readOpenFolds,
  readSelection,
  relativeTime,
  resolveSelection,
  selectionAfterClose,
  writeOpenFolds,
  writeSelection,
  type RosterInput,
} from './studio-data.ts'

const session = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  agentId: 'claude',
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
  ...patch,
})

/** A conversation the owner opened: the hub tags it `opened-by:owner`. */
const mine = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord =>
  session(id, { ...patch, tags: ['opened-by:owner', ...(patch.tags ?? [])] })

const input = (patch: Partial<RosterInput> = {}): RosterInput => ({
  agents: [],
  sessions: [],
  waitingSessionIds: new Set(),
  unread: new Set(),
  members: [],
  now: Date.UTC(2026, 9, 12, 12, 0),
  ...patch,
})

test('relativeTime buckets', () => {
  const now = 10_000_000_000
  assert.equal(relativeTime(now, now - 5_000), '刚刚')
  assert.equal(relativeTime(now, now - 5 * 60_000), '5 分钟')
  assert.equal(relativeTime(now, now - 3 * 3_600_000), '3 小时')
  assert.equal(relativeTime(now, now - 30 * 3_600_000), '昨天')
  assert.equal(relativeTime(now, now - 4 * 86_400_000), '4 天')
})

test('roster lists the six employees with fallback roles and idle state', () => {
  const roster = buildRoster(input())
  assert.deepEqual(roster.map((r) => [r.id, r.role, r.state, r.status]), [
    ['claude', 'CEO', '空闲', 'idle'],
    ['codex', '代码总监', '空闲', 'idle'],
    ['dsh', '工程师', '空闲', 'idle'],
    ['glm', '代码工程师', '空闲', 'idle'],
    ['gemini', '代码工程师', '空闲', 'idle'],
    ['agy', '代码工程师', '空闲', 'idle'],
  ])
})

test('an employee the hub has not reported yet reads 尚未接入 once the hub has reported its agents', () => {
  const known = (id: string) => ({ descriptor: { id }, health: null }) as unknown as RosterInput['agents'][number]
  const roster = buildRoster(input({ agents: ['claude', 'codex', 'dsh', 'glm'].map(known) }))
  const gemini = roster.find((r) => r.id === 'gemini')!
  assert.deepEqual([gemini.state, gemini.status], ['尚未接入', 'off'])
  assert.equal(roster.find((r) => r.id === 'glm')!.state, '空闲')
})

test('org title overrides the fallback role', () => {
  const member = { agentId: 'codex', role: 'director', title: '技术总监', reach: 'hub', active: true } as OrgMember
  assert.equal(buildRoster(input({ members: [member] }))[0].role, '技术总监')
})

test('roster lists only org members in studio order', () => {
  const members: OrgMember[] = [
    { agentId: 'agy', role: 'engineer', title: '工程师', reach: 'hub', active: true },
    { agentId: 'codex', role: 'director', title: '代码总监', reach: 'hub', active: true },
    { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
  ]
  assert.deepEqual(buildRoster(input({ members })).map((row) => row.id), ['claude', 'codex', 'agy'])
})

test('roster keeps inactive org members resting', () => {
  const member: OrgMember = { agentId: 'codex', role: 'director', title: '代码总监', reach: 'hub', active: false }
  const roster = buildRoster(input({ members: [member] }))
  assert.deepEqual(roster.map((row) => [row.id, row.state, row.status]), [['codex', '休息中', 'off']])
})

test('roster ignores org members outside the studio', () => {
  const member: OrgMember = { agentId: 'unknown', role: 'engineer', title: '工程师', reach: 'hub', active: true }
  assert.deepEqual(buildRoster(input({ members: [member] })), [])
})

test('sessions are grouped per employee, newest first, hiding archived and task sessions', () => {
  const roster = buildRoster(
    input({
      sessions: [
        mine('a', { updatedAt: 10 }),
        mine('b', { updatedAt: 20 }),
        mine('c', { updatedAt: 30, tags: ['archived'] }),
        mine('d', { updatedAt: 40, tags: ['task:t1', 'worker'] }),
        mine('e', { agentId: 'codex', updatedAt: 5 }),
        mine('f', { agentId: 'unknown', updatedAt: 50 }),
      ],
    }),
  )
  assert.deepEqual(roster[0].sessions.map((s) => s.id), ['b', 'a'])
  assert.deepEqual(roster[1].sessions.map((s) => s.id), ['e'])
  assert.deepEqual(roster[2].sessions, [])
  assert.deepEqual(roster.map((r) => r.others), roster.map(() => []))
})

test('sessions another agent opened, and untagged older ones, fold into others, newest first', () => {
  const roster = buildRoster(
    input({
      sessions: [
        mine('own', { updatedAt: 1 }),
        session('by-codex', { updatedAt: 30, tags: ['opened-by:codex'] }),
        session('legacy', { updatedAt: 20 }),
        session('asked', { updatedAt: 40, tags: ['ask', 'opened-by:claude'] }),
        session('gone', { updatedAt: 50, tags: ['opened-by:codex', 'archived'] }),
        session('task', { updatedAt: 60, tags: ['task:t1', 'worker'] }),
      ],
      unread: new Set(['legacy']),
    }),
  )
  assert.deepEqual(roster[0].sessions.map((s) => s.id), ['own'])
  assert.deepEqual(roster[0].others.map((s) => s.id), ['asked', 'by-codex', 'legacy'])
  assert.equal(roster[0].others.find((s) => s.id === 'legacy')?.unread, true)
})

test('state priority: waiting > error > running > idle', () => {
  const running = session('r', { status: 'running', title: '修登录', updatedAt: 5 })
  assert.equal(buildRoster(input({ sessions: [running] }))[0].state, '正在做「修登录」')
  const err = session('x', { status: 'error', updatedAt: 9 })
  assert.equal(buildRoster(input({ sessions: [running, err] }))[0].status, 'err')
  const waiting = buildRoster(input({ sessions: [running, err], waitingSessionIds: new Set(['r']) }))[0]
  assert.deepEqual([waiting.state, waiting.status], ['等你确认', 'wait'])
})

test('an old error does not stick once a newer session is fine', () => {
  const roster = buildRoster(input({ sessions: [session('x', { status: 'error', updatedAt: 1 }), session('y', { updatedAt: 9 })] }))
  assert.equal(roster[0].status, 'idle')
})

const quotaHold = (kind: QuotaHold['kind']): QuotaHold => ({
  agentId: 'claude',
  kind,
  model: null,
  until: Date.parse('2026-10-20T19:30Z'),
  source: 'adapter',
  reason: 'quota error',
  taskId: 'task-1',
  setAt: 1,
  strikes: 1,
})

test('roster shows wait and balance quota holds for their member only', () => {
  for (const kind of ['wait', 'balance'] as const) {
    const roster = buildRoster(input({ quotaHolds: [quotaHold(kind)] }))
    assert.deepEqual([roster[0].state, roster[0].status], kind === 'wait'
      ? ['额度用完 · 10月20日 15:30 恢复', 'off']
      : ['余额不足 · 等你充值', 'wait'])
    assert.deepEqual([roster[1].state, roster[1].status], ['空闲', 'idle'])
  }
})

test('permissions, acceptance, errors and running sessions retain priority over quota holds', () => {
  for (const kind of ['wait', 'balance'] as const) {
    const quotaHolds = [quotaHold(kind)]
    const cases: [Partial<RosterInput>, string, string][] = [
      [{ sessions: [session('p')], waitingSessionIds: new Set(['p']) }, '等你确认', 'wait'],
      [{ awaiting: { claude: 2 } }, '等你验收 2 项', 'wait'],
      [{ sessions: [session('e', { status: 'error' })] }, '出错', 'err'],
      [{ sessions: [session('r', { status: 'running', title: '修登录' })] }, '正在做「修登录」', 'busy'],
      [{ sessions: [session('r', { status: 'running', title: '' })] }, '正在忙', 'busy'],
    ]
    for (const [patch, state, status] of cases) {
      const row = buildRoster(input({ ...patch, quotaHolds }))[0]
      assert.deepEqual([row.state, row.status], [state, status])
    }
  }
})

test('quota holds precede 尚未接入 and omission preserves the existing roster', () => {
  const agents = [{ descriptor: { id: 'codex' }, health: null }] as RosterInput['agents']
  const base = input({ agents })
  assert.deepEqual(buildRoster(base), buildRoster({ ...base, quotaHolds: [] }))
  assert.deepEqual([buildRoster(base)[0].state, buildRoster(base)[0].status], ['尚未接入', 'off'])
  for (const kind of ['wait', 'balance'] as const) {
    const row = buildRoster({ ...base, quotaHolds: [quotaHold(kind)] })[0]
    assert.equal(row.state, kind === 'wait' ? '额度用完 · 10月20日 15:30 恢复' : '余额不足 · 等你充值')
  }
})

const peak: OrgMember = {
  agentId: 'dsh',
  role: 'engineer',
  title: '工程师',
  reach: 'hub',
  active: true,
  schedule: {
    avoid: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '02:00', to: '10:00' }],
    minRunwayMinutes: 60,
  },
}

test('nextWorkStart: inside an avoid window it returns the window end, outside null', () => {
  const inside = Date.UTC(2026, 9, 12, 4, 0)
  assert.equal(nextWorkStart(peak.schedule, inside), Date.UTC(2026, 9, 12, 10, 0))
  assert.equal(nextWorkStart(peak.schedule, Date.UTC(2026, 9, 12, 12, 0)), null)
  assert.equal(nextWorkStart(undefined, inside), null)
})

test('nextWorkStart: the runway before a window also counts as off duty', () => {
  const almost = Date.UTC(2026, 9, 12, 1, 30)
  assert.equal(nextWorkStart(peak.schedule, almost), Date.UTC(2026, 9, 12, 10, 0))
})

test('nextWorkStart joins windows that touch across midnight', () => {
  const schedule = {
    avoid: [
      { days: ['mon' as const], from: '20:00', to: '24:00' },
      { days: ['tue' as const], from: '00:00', to: '06:00' },
    ],
    minRunwayMinutes: 0,
  }
  assert.equal(nextWorkStart(schedule, Date.UTC(2026, 9, 12, 22, 0)), Date.UTC(2026, 9, 13, 6, 0))
})

test('off-duty member shows 下班了 with the start time; no schedule shows nothing extra', () => {
  const now = Date.UTC(2026, 9, 12, 4, 0)
  const dsh = buildRoster(input({ members: [peak], now }))[0]
  assert.equal(dsh.status, 'off')
  assert.match(dsh.state, /^下班了 · .*上班$/)
  assert.equal(buildRoster(input({ members: [{ ...peak, schedule: undefined }], now }))[0].state, '空闲')
})

test('a running off-schedule member still shows as busy', () => {
  const now = Date.UTC(2026, 9, 12, 4, 0)
  const roster = buildRoster(input({ members: [peak], now, sessions: [session('s', { agentId: 'dsh', status: 'running' })] }))
  assert.equal(roster[0].status, 'busy')
})

test('formatWorkStart prefixes tomorrow', () => {
  const now = new Date(2026, 9, 12, 22, 0).getTime()
  assert.equal(formatWorkStart(new Date(2026, 9, 13, 9, 5).getTime(), now), '明天 09:05')
  assert.equal(formatWorkStart(new Date(2026, 9, 12, 23, 0).getTime(), now), '23:00')
})

test('resolveSelection keeps a live id, else falls back to the newest, else null', () => {
  const sessions = [mine('a', { updatedAt: 1 }), mine('b', { updatedAt: 2 })]
  assert.equal(resolveSelection('a', sessions), 'a')
  assert.equal(resolveSelection('gone', sessions), 'b')
  assert.equal(resolveSelection(null, sessions), 'b')
  assert.equal(resolveSelection('a', []), null)
  assert.equal(resolveSelection('t', [mine('t', { tags: ['task:1'] })]), null)
})

test('resolveSelection keeps a folded choice but never falls back into the fold', () => {
  const sessions = [mine('own', { updatedAt: 1 }), session('theirs', { updatedAt: 9, tags: ['opened-by:codex'] })]
  assert.equal(resolveSelection('theirs', sessions), 'theirs')
  assert.equal(resolveSelection(null, sessions), 'own')
  assert.equal(resolveSelection(null, [session('legacy', { updatedAt: 9 })]), null)
})

test('selectionAfterClose prefers a neighbour under the same employee', () => {
  const sessions = [
    mine('a', { updatedAt: 3 }),
    mine('b', { updatedAt: 2 }),
    mine('c', { updatedAt: 1 }),
    mine('x', { agentId: 'codex', updatedAt: 9 }),
  ]
  assert.equal(selectionAfterClose('b', sessions), 'c')
  assert.equal(selectionAfterClose('c', sessions), 'b')
  assert.equal(selectionAfterClose('x', sessions), 'a')
  assert.equal(selectionAfterClose('a', [mine('a')]), null)
})

test('selectionAfterClose stays within the list the closed session was in', () => {
  const sessions = [
    mine('own', { updatedAt: 1 }),
    session('f1', { updatedAt: 9, tags: ['opened-by:codex'] }),
    session('f2', { updatedAt: 8 }),
  ]
  assert.equal(selectionAfterClose('f1', sessions), 'f2')
  assert.equal(selectionAfterClose('own', sessions), null)
  assert.equal(selectionAfterClose('f1', [mine('own', { agentId: 'codex' }), session('f1', { tags: ['opened-by:codex'] })]), 'own')
})

test('open folds survive a reload, and broken storage means folded', () => {
  const store = new Map<string, string>()
  const ok = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
  writeOpenFolds({ claude: true, codex: false }, ok)
  assert.deepEqual(readOpenFolds(ok), { claude: true })
  writeOpenFolds({ claude: false }, ok)
  assert.equal(store.size, 0)
  store.set('trident-studio-others-open', '["claude"]')
  assert.deepEqual(readOpenFolds(ok), {})
  store.set('trident-studio-others-open', '{"claude":"yes","codex":true}')
  assert.deepEqual(readOpenFolds(ok), { codex: true })
  const broken = { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') }, removeItem: () => { throw new Error('no') } }
  assert.deepEqual(readOpenFolds(broken), {})
  assert.doesNotThrow(() => writeOpenFolds({ claude: true }, broken))
  assert.deepEqual(readOpenFolds(null), {})
})

test('selection storage tolerates missing and throwing storage', () => {
  const store = new Map<string, string>()
  const ok = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
  writeSelection('s1', ok)
  assert.equal(readSelection(ok), 's1')
  writeSelection(null, ok)
  assert.equal(readSelection(ok), null)
  const broken = { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') }, removeItem: () => { throw new Error('no') } }
  assert.equal(readSelection(broken), null)
  assert.doesNotThrow(() => writeSelection('s', broken))
  assert.equal(readSelection(null), null)
})

test('tasks awaiting acceptance make the employee wait on the boss, below a permission request', () => {
  const roster = buildRoster(input({ awaiting: { claude: 2 } }))
  assert.deepEqual([roster[0].state, roster[0].status], ['等你验收 2 项', 'wait'])
  assert.equal(roster[1].state, '空闲')
  const both = buildRoster(input({ awaiting: { claude: 2 }, sessions: [session('p')], waitingSessionIds: new Set(['p']) }))
  assert.equal(both[0].state, '等你确认')
})

test('commonCwd picks the most used directory, then the most recently used, and tolerates no sessions', () => {
  assert.equal(commonCwd([]), '')
  assert.equal(commonCwd([session('a', { cwd: '' })]), '')
  const many = [session('a', { cwd: '/x', updatedAt: 1 }), session('b', { cwd: '/y', updatedAt: 9 }), session('c', { cwd: '/x', updatedAt: 2 })]
  assert.equal(commonCwd(many), '/x')
  const tie = [session('a', { cwd: '/x', updatedAt: 1 }), session('b', { cwd: '/y', updatedAt: 9 })]
  assert.equal(commonCwd(tie), '/y')
})

test('Antigravity roster groups conversations and hides task sessions', () => {
  const roster = buildRoster(input({ sessions: [
    mine('agy-chat', { agentId: 'agy' }),
    mine('agy-task', { agentId: 'agy', tags: ['task:tsk_example'] }),
  ] }))
  const agy = roster.find((row) => row.id === 'agy')!
  assert.equal(agy.name, 'Antigravity')
  assert.equal(agy.role, '代码工程师')
  assert.deepEqual(agy.sessions.map((row) => row.id), ['agy-chat'])
})

test('one model quota hold does not mark the entire member unavailable', () => {
  const hold = { ...quotaHold('wait'), agentId: 'agy', model: 'gemini-4-argon' }
  const base = input({ quotaHolds: [hold] })
  const row = buildRoster(base).find((r) => r.id === 'agy')
  const without = buildRoster({ ...base, quotaHolds: [] }).find((r) => r.id === 'agy')
  assert.ok(row)
  assert.deepEqual(row, without)
})

test('the boss shows as the login name with a capital initial, or as "you" when unknown', () => {
  assert.deepEqual(ownerDisplay('alice'), { name: 'Alice', initial: 'A' })
  assert.deepEqual(ownerDisplay(' zhang.san '), { name: 'Zhang.san', initial: 'Z' })
  assert.deepEqual(ownerDisplay(''), { name: '你', initial: '你' })
  assert.deepEqual(ownerDisplay('   '), { name: '你', initial: '你' })
})
