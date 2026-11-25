import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import zlib from 'node:zlib'
import {
  buildLedger,
  formatLedger,
  gateFailureReasons,
  gateReasonLabel,
  indexRollouts,
  loadStore,
  localDay,
  main,
  median,
  parseArgs,
  readRolloutTotals,
  scanClaudeLogs,
  sessionTokens,
  summarizeClaude,
  timeSplit,
} from './efficiency-ledger.mjs'

// Days are bucketed in the local zone; fixing it keeps the fixture's day boundaries where the assertions expect them.
process.env.TZ = 'UTC'

const MIN = 60_000
const T0 = Date.UTC(2026, 9, 10, 16, 0, 0)
const PROJECT = '/fixture/project'
const SECRET = 'FIXTURE-CONVERSATION-TEXT-must-not-leak'
const THREAD_A = '01a00000-0000-7000-8000-00000000000a'
const THREAD_B = '01a00000-0000-7000-8000-00000000000b'
const THREAD_C = '01a00000-0000-7000-8000-00000000000c'

function fixtureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trident-ledger-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const options = (overrides) => ({ ...parseArgs([]), ...overrides })

function record(id, overrides = {}) {
  return {
    id, title: `任务 ${id}`, brief: SECRET, project: PROJECT, files: ['a.ts'], tier: 'simple', model: null,
    assignee: 'codex', reviewer: 'codex', createdBy: 'claude', mode: 'solo', parentTaskId: null,
    status: 'accepted', attention: null,
    limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1, stallMs: 1 },
    cycle: 1, attempt: 1, repairs: 0, reviewRound: 1, baseRef: null, branch: null, worktree: null,
    workerSessionId: null, usage: { tokens: 0, turns: 0 }, createdAt: T0, updatedAt: T0, endedAt: T0 + 60 * MIN,
    ...overrides,
  }
}

const step = (kind, startMin, endMin, extra = {}) => ({
  kind, cycle: 1, attempt: 1, agentId: null, model: null, sessionId: null, status: 'passed', summary: SECRET,
  startedAt: T0 + startMin * MIN, endedAt: endMin === null ? null : T0 + endMin * MIN, ...extra,
})

const gate = (startMin, runStartMin, endMin, passed, findings = [], commands = []) => step('gate', startMin, endMin, {
  status: passed ? 'passed' : 'failed',
  gate: { passed, changedFiles: [], findings, commands, startedAt: T0 + runStartMin * MIN, endedAt: T0 + endMin * MIN },
})

const tokenLine = (input, cached, output) => JSON.stringify({
  timestamp: '2026-10-10T16:00:00Z', type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } },
})

/**
 * A task store with three tasks, a Codex home with one plain and one archived rollout, and a
 * Claude projects directory. Task A is accepted after one failed gate; task B was cancelled after
 * its Codex worker reported its thread's running total three times; task C waits for acceptance.
 */
function buildFixture(t) {
  const dir = fixtureDir(t)
  const dbPath = join(dir, 'trident.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, external_id TEXT, cwd TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_stop_reason TEXT, error TEXT,
      tags TEXT NOT NULL, access TEXT NOT NULL DEFAULT 'workspace-write', hub_tools INTEGER NOT NULL DEFAULT 1, resume_id TEXT, effort TEXT, lead_task_id TEXT);
    CREATE TABLE events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (session_id, seq));
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, assignee TEXT NOT NULL, created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, record TEXT NOT NULL, parent_task_id TEXT);
    CREATE TABLE task_steps (task_id TEXT NOT NULL, seq INTEGER NOT NULL, step TEXT NOT NULL, PRIMARY KEY (task_id, seq));
  `)
  const tasks = [
    record('tsk_aaaaaaaaaaaa', { usage: { tokens: 1_500, turns: 3 } }),
    record('tsk_bbbbbbbbbbbb', {
      status: 'cancelled', cycle: 2, assignee: 'codex', usage: { tokens: 1_000 + 3_000 + 6_000, turns: 3 },
      createdAt: T0 + 120 * MIN, endedAt: T0 + 240 * MIN,
    }),
    record('tsk_cccccccccccc', {
      status: 'awaiting_acceptance', assignee: 'dsh', reviewer: null, usage: { tokens: 700, turns: 2 },
      createdAt: T0 + 300 * MIN, endedAt: null,
    }),
  ]
  const insertTask = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
  for (const task of tasks) {
    insertTask.run(task.id, task.project, task.status, task.assignee, task.createdBy, task.createdAt, task.updatedAt, JSON.stringify(task))
  }
  const steps = {
    tsk_aaaaaaaaaaaa: [
      step('prepare', 0, 1),
      step('implement', 2, 10, { purpose: 'first' }),
      gate(10, 12, 15, false, [
        { source: 'command', severity: 'error', id: 'test', file: null, line: null, message: SECRET },
        { source: 'rule', severity: 'error', id: 'G01', file: 'a.ts', line: 1, message: SECRET },
        { source: 'rule', severity: 'warn', id: 'W01', file: 'a.ts', line: 2, message: SECRET },
      ], [{ id: 'test', exitCode: null, timedOut: true, durationMs: 1, outputTail: SECRET, log: null }]),
      step('implement', 15, 20, { purpose: 'repair' }),
      gate(20, 20, 23, true),
      step('review', 23, 30, { review: { verdict: 'approve', summary: SECRET, issues: [] } }),
      step('decision', 50, 52, { decision: { by: 'claude', action: 'accept', note: SECRET } }),
    ],
    tsk_bbbbbbbbbbbb: [
      step('prepare', 120, 121),
      step('implement', 121, 140),
      gate(140, 140, 145, false, [{ source: 'scope', severity: 'error', id: null, file: 'b.ts', line: null, message: SECRET }]),
      step('implement', 145, 150),
      gate(150, 150, 152, false, [{ source: 'protected', severity: 'error', id: null, file: 'package.json', line: null, message: SECRET }]),
      step('decision', 160, 160, { decision: { by: 'claude', action: 'revise', note: SECRET } }),
      step('implement', 170, 200, { cycle: 2 }),
      step('review', 200, 210, { cycle: 2, review: { verdict: 'request_changes', summary: SECRET, issues: [] } }),
      // The rework turn is cancelled: the decision step opens while the turn is still winding down.
      step('implement', 210, 232, { cycle: 2, purpose: 'rework', status: 'cancelled' }),
      step('decision', 230, 240, { decision: { by: 'claude', action: 'cancel', note: null } }),
    ],
    tsk_cccccccccccc: [
      step('prepare', 300, 301),
      step('implement', 301, 320),
      gate(320, 320, 330, true),
    ],
  }
  const insertStep = db.prepare('INSERT INTO task_steps VALUES (?, ?, ?)')
  for (const [taskId, list] of Object.entries(steps)) list.forEach((entry, index) => insertStep.run(taskId, index + 1, JSON.stringify(entry)))

  const insertSession = db.prepare("INSERT INTO sessions (id, agent_id, cwd, title, status, created_at, updated_at, tags, resume_id) VALUES (?, ?, '/w', ?, 'closed', 0, 0, ?, ?)")
  const insertEvent = db.prepare('INSERT INTO events VALUES (?, ?, 0, ?, ?)')
  const session = (id, agentId, taskId, role, resumeId, usage) => {
    insertSession.run(id, agentId, SECRET, JSON.stringify([`task:${taskId}`, role]), resumeId)
    usage.forEach((used, index) => insertEvent.run(id, index + 1, 'usage', JSON.stringify({ used, max: null })))
    insertEvent.run(id, usage.length + 1, 'message', JSON.stringify({ text: SECRET }))
  }
  session('ses_a_worker', 'codex', 'tsk_aaaaaaaaaaaa', 'worker', THREAD_A, [400, 1_000])
  session('ses_a_review', 'codex', 'tsk_aaaaaaaaaaaa', 'reviewer', null, [100])
  session('ses_b_worker', 'codex', 'tsk_bbbbbbbbbbbb', 'worker', THREAD_B, [1_000, 3_000, 6_000])
  session('ses_c_worker', 'dsh', 'tsk_cccccccccccc', 'worker', null, [300, 400])
  session('ses_untasked', 'codex', 'tsk_dddddddddddd', 'worker', THREAD_C, [9_999])
  db.close()

  const codexHome = join(dir, 'codex')
  mkdirSync(join(codexHome, 'sessions', '2026', '10', '10'), { recursive: true })
  mkdirSync(join(codexHome, 'archived_sessions'), { recursive: true })
  writeFileSync(join(codexHome, 'sessions', '2026', '10', '10', `rollout-2026-10-10T16-00-00-${THREAD_A}.jsonl`), [
    JSON.stringify({ type: 'session_meta', payload: { instructions: SECRET } }),
    tokenLine(300, 200, 50),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }),
    tokenLine(1_100, 900, 100),
    JSON.stringify({ type: 'response_item', payload: { text: SECRET } }),
    '',
  ].join('\n'))
  const archived = [tokenLine(5_000, 4_500, 1_000), ''].join('\n')
  const zstd = typeof zlib.zstdCompressSync === 'function'
  writeFileSync(
    join(codexHome, 'archived_sessions', `rollout-2026-10-10T18-00-00-${THREAD_B}.jsonl${zstd ? '.zst' : ''}`),
    zstd ? zlib.zstdCompressSync(Buffer.from(archived)) : archived,
  )

  const claudeDir = join(dir, 'claude-projects')
  const trident = join(claudeDir, '-fixture-project')
  mkdirSync(join(trident, 'session-1', 'subagents'), { recursive: true })
  mkdirSync(join(claudeDir, '-elsewhere'), { recursive: true })
  const assistant = (id, minutes, usage, content, extra = {}) => JSON.stringify({
    type: 'assistant', timestamp: new Date(T0 + minutes * MIN).toISOString(), requestId: `req_${id}`, uuid: `u_${id}_${Math.random()}`,
    cwd: PROJECT, isSidechain: false,
    message: { id: `msg_${id}`, model: 'claude-opus-5-5', role: 'assistant', content, usage },
    ...extra,
  })
  const usage = (input, cacheWrite, cacheRead, output) => ({
    input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output,
  })
  writeFileSync(join(trident, 'session-1.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: new Date(T0).toISOString(), message: { role: 'user', content: SECRET } }),
    // One message, logged once per content block with the same usage: counted once.
    assistant('assign', 1, usage(10, 100, 1_000, 40), [{ type: 'text', text: SECRET }]),
    assistant('assign', 1, usage(10, 100, 1_000, 40), [{ type: 'tool_use', id: 'toolu_assign', name: 'mcp__trident__trident_task_assign', input: { brief: SECRET } }]),
    JSON.stringify({
      type: 'user', timestamp: new Date(T0 + 2 * MIN).toISOString(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_assign', content: [{ type: 'text', text: `{"id":"tsk_aaaaaaaaaaaa","note":"${SECRET}"}` }] }] },
    }),
    // One status call naming two tasks: each gets half.
    assistant('status', 130, usage(20, 0, 2_000, 10), [
      { type: 'tool_use', id: 'toolu_s1', name: 'mcp__trident__trident_task_status', input: { taskId: 'tsk_aaaaaaaaaaaa' } },
    ]),
    assistant('status', 130, usage(20, 0, 2_000, 10), [
      { type: 'tool_use', id: 'toolu_s2', name: 'mcp__plugin_trident_trident__trident_task_decide', input: { taskId: 'tsk_bbbbbbbbbbbb', note: SECRET } },
    ]),
    // Not a task id, only text that starts like one: it names no task and must not be echoed.
    assistant('status', 130, usage(20, 0, 2_000, 10), [
      { type: 'tool_use', id: 'toolu_s3', name: 'mcp__trident__trident_task_report', input: { taskId: `tsk_cccccccccccc ${SECRET}` } },
    ]),
    assistant('synthetic', 131, usage(0, 0, 0, 0), [], { message: { model: '<synthetic>', usage: usage(0, 0, 0, 0), content: [] } }),
    // Outside every task window (task B ends at +240, task C starts at +300).
    assistant('idle', 260, usage(5, 0, 50, 5), [{ type: 'text', text: SECRET }]),
    // A day before the selection window.
    assistant('old', -24 * 60, usage(1, 0, 0, 1), [{ type: 'text', text: SECRET }]),
    'not json',
    '',
  ].join('\n'))
  writeFileSync(join(trident, 'session-1', 'subagents', 'agent-1.jsonl'), [
    assistant('sub', 3, usage(7, 0, 70, 3), [{ type: 'text', text: SECRET }], { isSidechain: true }),
    '',
  ].join('\n'))
  writeFileSync(join(claudeDir, '-elsewhere', 'other.jsonl'), [
    assistant('other', 4, usage(1_000, 0, 0, 1_000), [{ type: 'text', text: SECRET }], { cwd: '/somewhere/else' }),
    assistant('glm', 5, usage(9, 0, 0, 9), [{ type: 'text', text: SECRET }], { cwd: '/somewhere/else', message: { id: 'msg_glm', model: 'GLM-5.3', usage: usage(9, 0, 0, 9), content: [] } }),
    assistant('worker', 6, usage(3, 0, 0, 3), [{ type: 'text', text: SECRET }], { cwd: `${PROJECT}/.trident/worktrees/tsk_aaaaaaaaaaaa` }),
    '',
  ].join('\n'))
  return { dir, dbPath, codexHome, claudeDir, zstd }
}

test('arguments parse into options, and bad ones fail with the usage line', () => {
  const defaults = parseArgs([])
  assert.equal(defaults.top, 10)
  assert.equal(defaults.json, false)
  assert.equal(defaults.claude, true)
  const parsed = parseArgs(['--json', '--no-claude', '--top', '3', '--since', '2026-10-04', '--until', '2026-10-04'])
  assert.equal(parsed.json, true)
  assert.equal(parsed.claude, false)
  assert.equal(parsed.top, 3)
  assert.equal(parsed.since, new Date(2026, 9, 4).getTime())
  assert.equal(parsed.until, new Date(2026, 9, 5).getTime(), '--until includes the whole day it names')
  for (const argv of [['--bogus'], ['--top', '0'], ['--top'], ['--since', '2026-13-01'], ['--since', '10/04'], ['--since', '2026-10-05', '--until', '2026-10-04']]) {
    assert.throws(() => parseArgs(argv), /用法/, argv.join(' '))
  }
})

test('day boundaries follow the local calendar across a daylight-saving change', (t) => {
  process.env.TZ = 'America/New_York'
  t.after(() => { process.env.TZ = 'UTC' })
  // 2026-11-01 is the day New York falls back an hour, so it lasts 25 hours.
  const day = parseArgs(['--since', '2026-11-01', '--until', '2026-11-01'])
  assert.equal(day.until - day.since, 25 * 60 * MIN)
  assert.equal(localDay(Date.UTC(2026, 10, 2, 3, 30)), '2026-11-01', '22:30 local, still the first of November')
})

test('Codex running totals are not added up again', () => {
  const rollout = { input: 1_100, cached: 900, output: 100, total: 1_200 }
  assert.deepEqual(sessionTokens('codex', [400, 1_000], rollout), { recorded: 1_400, tokens: 1_200, cached: 900, unknownSplit: 0, source: 'rollout' })
  assert.deepEqual(sessionTokens('codex', [1_000, 3_000, 6_000], null), { recorded: 10_000, tokens: 6_000, cached: 0, unknownSplit: 6_000, source: 'events-delta' })
  // A drop means a new thread started from zero: the earlier thread's total still counts.
  assert.equal(sessionTokens('codex', [1_000, 3_000, 500, 800], null).tokens, 3_800)
  assert.deepEqual(
    sessionTokens('codex', [1_000, 3_000, 500, 5_000], { input: 5_000, cached: 4_000, output: 0, total: 5_000 }),
    { recorded: 9_500, tokens: 8_000, cached: 4_000, unknownSplit: 3_000, source: 'rollout' },
    'the rollout replaces only the current thread',
  )
  // A rollout that cannot be the same thread (smaller than what was reported) is not trusted.
  assert.equal(sessionTokens('codex', [5_000], { input: 10, cached: 0, output: 0, total: 10 }).source, 'events-delta')
  assert.deepEqual(sessionTokens('dsh', [300, 400], null), { recorded: 700, tokens: 700, cached: 0, unknownSplit: 700, source: 'events' })
  assert.deepEqual(sessionTokens('codex', [], null), { recorded: 0, tokens: 0, cached: 0, unknownSplit: 0, source: 'events' })
  // Since b2fca01 each Codex event is the turn's own consumption and carries `cached`.
  const perTurn = [{ used: 23_756, cached: 13_184 }, { used: 25_022, cached: 23_552 }]
  assert.deepEqual(sessionTokens('codex', perTurn, null), { recorded: 48_778, tokens: 48_778, cached: 36_736, unknownSplit: 0, source: 'events' })
  assert.deepEqual(
    sessionTokens('codex', perTurn, { input: 48_768, cached: 36_736, output: 10, total: 48_778 }),
    { recorded: 48_778, tokens: 48_778, cached: 36_736, unknownSplit: 0, source: 'rollout' },
  )
  assert.equal(
    sessionTokens('codex', [{ used: 500, cached: 0 }, { used: 100, cached: 0 }], { input: 600, cached: 0, output: 0, total: 600 }).tokens,
    600,
    'a smaller later turn is not a new thread',
  )
  assert.deepEqual(
    sessionTokens('codex', [1_000, 3_000, { used: 500, cached: 400 }], null),
    { recorded: 4_500, tokens: 3_500, cached: 400, unknownSplit: 3_000, source: 'events-delta' },
    'a session that spans the fix: the old running total plus the new per-turn reports',
  )
})

test('rollout totals come from the last token_count event, archived zstd files included', (t) => {
  const { codexHome, zstd } = buildFixture(t)
  const index = indexRollouts(codexHome)
  assert.equal(index.size, 2)
  assert.deepEqual(readRolloutTotals(index.get(THREAD_A)), { input: 1_100, cached: 900, output: 100, total: 1_200 })
  assert.deepEqual(readRolloutTotals(index.get(THREAD_B)), { input: 5_000, cached: 4_500, output: 1_000, total: 6_000 }, zstd ? 'zstd' : 'plain')
  assert.equal(indexRollouts(join(codexHome, 'missing')).size, 0)
})

test('a rollout whose last token_count lies before the tail window is still found', (t) => {
  const dir = fixtureDir(t)
  const path = join(dir, `rollout-x-${THREAD_A}.jsonl`)
  writeFileSync(path, `${tokenLine(10, 5, 1)}\n${'x'.repeat((1 << 20) + 10)}\n`)
  assert.deepEqual(readRolloutTotals(path), { input: 10, cached: 5, output: 1, total: 11 })
  writeFileSync(path, 'nothing here\n')
  assert.equal(readRolloutTotals(path), null)
  assert.equal(readRolloutTotals(join(dir, 'missing.jsonl')), null, 'an unreadable rollout falls back instead of failing the report')
  writeFileSync(join(dir, 'broken.jsonl.zst'), 'not zstd')
  assert.equal(readRolloutTotals(join(dir, 'broken.jsonl.zst')), null)
})

test('gate failure reasons name each failing check once', () => {
  const failed = gate(0, 0, 1, false, [
    { source: 'command', severity: 'error', id: 'test', file: null, line: null, message: '' },
    { source: 'command', severity: 'error', id: 'test', file: 'x', line: 1, message: '' },
    { source: 'command', severity: 'error', id: 'build', file: null, line: null, message: '' },
    { source: 'rule', severity: 'error', id: 'subtasks', file: null, line: null, message: '' },
    { source: 'rule', severity: 'warn', id: 'G02', file: null, line: null, message: '' },
  ], [{ id: 'test', exitCode: null, timedOut: true, durationMs: 1, outputTail: '', log: null }])
  assert.deepEqual(gateFailureReasons(failed), ['command:test:timeout', 'command:build', 'subtasks'])
  assert.deepEqual(gateFailureReasons(gate(0, 0, 1, true)), [])
  assert.deepEqual(gateFailureReasons({ kind: 'gate', status: 'failed' }), ['error'])
  assert.deepEqual(gateFailureReasons(gate(0, 0, 1, false)), ['other'])
  assert.equal(gateReasonLabel('command:test:timeout'), '命令 test（超时） 失败')
  assert.equal(gateReasonLabel('rule:G01'), '规则 G01')
  assert.equal(gateReasonLabel('scope'), '改动越界')
})

test('wall-clock time splits into steps, gate queueing, waiting for decisions and the rest', () => {
  const task = record('tsk_x', { createdAt: T0, endedAt: T0 + 100 * MIN })
  const split = timeSplit(task, [
    step('prepare', 5, 6),
    step('implement', 6, 16),
    gate(16, 20, 25, true),
    step('review', 25, 30),
    step('decision', 40, 41, { decision: { action: 'revise' } }),
    step('decision', 60, 61, { decision: { action: 'cancel' } }),
  ], T0 + 1_000 * MIN)
  assert.deepEqual(Object.fromEntries(Object.entries(split).map(([key, value]) => [key, value / MIN])), {
    wallMs: 100, prepareMs: 1, workerMs: 10, reviewMs: 5, gateQueueMs: 4, gateRunMs: 5,
    decisionMs: 2, decisionWaitMs: 10, otherMs: 63,
  })
  const waiting = timeSplit(record('tsk_y', { status: 'awaiting_acceptance', createdAt: T0, endedAt: null }), [
    step('implement', 0, 10),
  ], T0 + 30 * MIN)
  assert.equal(waiting.decisionWaitMs, 20 * MIN, 'an open task waiting for a decision waits until now')
  const running = timeSplit(record('tsk_z', { status: 'implementing', createdAt: T0, endedAt: null }), [
    step('implement', 0, null),
  ], T0 + 30 * MIN)
  assert.equal(running.workerMs, 30 * MIN)
  assert.equal(running.decisionWaitMs, 0)
  const retried = timeSplit(record('tsk_r', { createdAt: T0, endedAt: T0 + 41 * MIN }), [
    step('review', 0, 10, { review: { verdict: 'approve' } }),
    step('decision', 20, 25, { status: 'failed', decision: { action: 'accept' } }),
    step('decision', 40, 41, { decision: { action: 'accept' } }),
  ], T0 + 100 * MIN)
  assert.equal(retried.decisionWaitMs, 25 * MIN, 'a failed accept leaves the task waiting for the next decision')
  const overlapping = timeSplit(record('tsk_o', { status: 'cancelled', createdAt: T0, endedAt: T0 + 40 * MIN }), [
    step('implement', 0, 30, { status: 'cancelled' }),
    step('decision', 20, 40, { decision: { action: 'cancel' } }),
  ], T0 + 100 * MIN)
  const cancelWait = (before) => timeSplit(record('tsk_c', { status: 'cancelled', createdAt: T0, endedAt: T0 + 100 * MIN }), [
    ...before,
    step('decision', 90, 91, { decision: { action: 'cancel' } }),
  ], T0 + 100 * MIN).decisionWaitMs / MIN
  const review = (startMin, verdict) => step('review', startMin, startMin + 1, { review: { verdict } })
  const failedGate = (startMin) => gate(startMin, startMin, startMin + 1, false)
  assert.equal(cancelWait([review(0, 'request_changes')]), 0, 'review rounds left: the task went back to work')
  assert.equal(cancelWait([review(0, 'request_changes'), step('implement', 1, 2), review(2, 'request_changes')]), 87, 'review rounds used up')
  assert.equal(cancelWait([failedGate(0)]), 0, 'repairs left')
  assert.equal(cancelWait([failedGate(0), failedGate(1), failedGate(2)]), 87, 'repairs used up')
  assert.equal(cancelWait([review(0, 'request_changes'), failedGate(1), failedGate(2), review(3, 'approve')]), 86, 'an approval waits for acceptance')
  assert.equal(cancelWait([step('implement', 0, 1, { status: 'failed' })]), 89, 'a failed turn stops the task')
  assert.equal(cancelWait([step('decision', 0, 1, { decision: { action: 'revise' } })]), 0, 'queued after a revise')
  const parts = Object.entries(overlapping).filter(([key]) => key !== 'wallMs').reduce((sum, [, value]) => sum + value, 0)
  assert.equal(parts, overlapping.wallMs, 'overlapping steps are not counted twice')
  assert.equal(overlapping.decisionMs, 10 * MIN)
  assert.equal(median([]), null)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
})

test('the ledger reads the store read-only and corrects Codex totals', (t) => {
  const { dbPath, codexHome, claudeDir, zstd } = buildFixture(t)
  const before = readFileSync(dbPath)
  const now = T0 + 400 * MIN
  const ledger = buildLedger(options({ db: dbPath, codexHome, claudeDir }), { now })
  assert.deepEqual(readFileSync(dbPath), before, 'the database file is untouched')

  assert.equal(ledger.tasks.length, 3)
  const [a, b, c] = ledger.tasks
  assert.equal(a.tokens, 1_200 + 100, 'worker from its rollout, reviewer from its single report')
  assert.equal(a.cached, 900)
  assert.equal(a.unknownSplit, 100)
  assert.equal(a.recordedTokens, 1_500)
  assert.deepEqual(a.gates, { passed: 1, failed: 1, total: 2 })
  assert.equal(a.attempts, 2)
  assert.equal(a.reviewRounds, 1)
  assert.deepEqual(a.gateFailures, ['command:test:timeout', 'rule:G01'])
  assert.equal(a.durations.decisionWaitMs, 20 * MIN)
  assert.equal(b.tokens, 6_000)
  assert.equal(b.recordedTokens, 10_000)
  assert.deepEqual(b.tokenSources, ['rollout'], zstd ? 'from the archived zstd rollout' : 'from the archived plain rollout')
  assert.equal(b.cached, 4_500)
  assert.equal(b.cycles, 2)
  assert.deepEqual(b.reviews, { approve: 0, requestChanges: 1, total: 1 })
  assert.equal(b.durations.decisionWaitMs, 8 * MIN, 'only the wait before the revise; the cancel stopped a running turn')
  assert.equal(b.durations.workerMs, (19 + 5 + 30 + 22) * MIN)
  assert.equal(b.durations.decisionMs, 8 * MIN, 'the cancel counts from where the turn it stopped ended')
  assert.equal(c.tokens, 700)
  assert.equal(c.durations.decisionWaitMs, 70 * MIN)

  assert.deepEqual(Object.keys(ledger.byStatus).sort(), ['accepted', 'awaiting_acceptance', 'cancelled'])
  assert.equal(ledger.byStatus.cancelled.tokens, 6_000)
  assert.equal(ledger.byStatus.cancelled.recordedTokens, 10_000)
  assert.equal(ledger.byAssignee.codex.tasks, 2)
  assert.equal(ledger.totals.tokens, 1_300 + 6_000 + 700)
  assert.equal(ledger.accounting.codex.sessions, 3, 'sessions of tasks outside the selection are left out')
  assert.equal(ledger.accounting.codex.recorded, 1_400 + 100 + 10_000)
  assert.deepEqual(ledger.accounting.codex.sources, { rollout: 2, 'events-delta': 1 })
  assert.deepEqual(ledger.gates.reasons, { 'command:test:timeout': 1, 'rule:G01': 1, scope: 1, protected: 1 })
  assert.deepEqual(ledger.gates.byDay, [{ day: '2026-10-10', passed: 2, failed: 3 }])
  assert.deepEqual(ledger.reviews, { total: 2, approve: 1, requestChanges: 1 })

  const claude = ledger.claude
  assert.deepEqual(claude.byScopeRole['trident/main'], { messages: 3, input: 35, cacheWrite: 100, cacheRead: 3_050, output: 55 }, 'duplicates once, synthetic and pre-window messages out')
  assert.deepEqual(claude.byScopeRole['trident/subagent'], { messages: 1, input: 7, cacheWrite: 0, cacheRead: 70, output: 3 })
  assert.equal(claude.byScopeRole['trident/hub-worker'].messages, 1)
  assert.equal(claude.byScopeRole['other/main'].messages, 1)
  assert.deepEqual(claude.otherModels.models, { 'GLM-5.3': 1 })
  assert.equal(claude.byDay.length, 1)
  assert.equal(claude.byDay[0].messages, 4)
  assert.equal(claude.byDay[0].inTaskWindow.messages, 3, 'the idle message falls outside every task window')
  assert.deepEqual(claude.byTask.tsk_aaaaaaaaaaaa, { messages: 1.5, input: 20, cacheWrite: 100, cacheRead: 2_000, output: 45 })
  assert.deepEqual(claude.byTask.tsk_bbbbbbbbbbbb, { messages: 0.5, input: 10, cacheWrite: 0, cacheRead: 1_000, output: 5 })
  assert.equal(a.ceo.messages, 1.5)
  assert.equal(c.ceo, null)

  const text = formatLedger(ledger, { top: 2 })
  const json = JSON.stringify(ledger)
  for (const output of [text, json]) assert.equal(output.includes(SECRET), false, 'no conversation, brief or log text is printed')
  assert.match(text, /## 口径说明/)
  assert.match(text, /含缓存重读，不等于额度/)
  assert.match(text, /Claude 侧是估算/)
  assert.match(text, /token 前 2 名/)
  assert.match(text, /点名任务的调度调用（一条点名多个任务时平分）：2 条消息/, 'the two tasks’ shares add up to the two messages')
})

test('per-turn Codex events stored since b2fca01 keep their cached part, zero included', (t) => {
  const { dbPath, codexHome } = buildFixture(t)
  const db = new DatabaseSync(dbPath)
  db.prepare("INSERT INTO sessions (id, agent_id, cwd, title, status, created_at, updated_at, tags, resume_id) VALUES ('ses_c_review', 'codex', '/w', 'r', 'closed', 0, 0, ?, NULL)")
    .run(JSON.stringify(['task:tsk_cccccccccccc', 'reviewer']))
  const insert = db.prepare("INSERT INTO events VALUES ('ses_c_review', ?, 0, 'usage', ?)")
  insert.run(1, JSON.stringify({ used: 500, max: null, cached: 0 }))
  insert.run(2, JSON.stringify({ used: 100, max: null, cached: 30 }))
  db.close()
  const session = loadStore(dbPath).sessions.find((entry) => entry.id === 'ses_c_review')
  assert.deepEqual(session.usage, [{ used: 500, cached: 0 }, { used: 100, cached: 30 }])
  const c = buildLedger(options({ db: dbPath, codexHome, claude: false }), { now: T0 + 400 * MIN }).tasks[2]
  assert.equal(c.tokens, 700 + 600, 'a smaller later turn is added, not taken as a new thread')
  assert.equal(c.cached, 30)
  assert.equal(c.unknownSplit, 700, 'only the dsh part has no known split')
})

test('filters select tasks by creation day and project, and the Claude scan can be skipped', (t) => {
  const { dbPath, codexHome, claudeDir } = buildFixture(t)
  assert.equal(buildLedger(options({ db: dbPath, codexHome, claude: false, since: parseArgs(['--since', '2026-10-11']).since })).tasks.length, 0)
  assert.equal(buildLedger(options({ db: dbPath, codexHome, claude: false, until: parseArgs(['--until', '2026-10-10']).until })).tasks.length, 3)
  assert.equal(buildLedger(options({ db: dbPath, codexHome, claude: false, project: '/other' })).tasks.length, 0)
  const elsewhere = buildLedger(options({ db: dbPath, codexHome, claudeDir, project: '/other' }))
  assert.equal(Object.keys(elsewhere.claude.byScopeRole).some((group) => group.startsWith('trident/')), false, 'only the named project counts as Trident')
  assert.deepEqual(elsewhere.claude.byTask, {})
  const ledger = buildLedger(options({ db: dbPath, codexHome, claude: false, project: PROJECT }))
  assert.equal(ledger.tasks.length, 3)
  assert.equal(ledger.claude, null)
  assert.doesNotMatch(formatLedger(ledger), /CEO 侧/)
  assert.throws(() => buildLedger(options({ db: join(codexHome, 'missing.db') })), /找不到任务库/)
})

test('Claude logs are scanned without keeping any text', (t) => {
  const { claudeDir } = buildFixture(t)
  const messages = scanClaudeLogs(claudeDir, { projectRoots: [PROJECT] })
  assert.equal(messages.length, 8, 'every distinct message without a window, the synthetic one dropped')
  for (const message of messages) {
    assert.deepEqual(Object.keys(message).sort(), ['at', 'cacheRead', 'cacheWrite', 'input', 'model', 'output', 'projectDir', 'role', 'scope', 'taskIds'])
  }
  assert.deepEqual(scanClaudeLogs(join(claudeDir, 'missing')), [])
  const onlyA = summarizeClaude(messages, [{ id: 'tsk_aaaaaaaaaaaa', createdAt: T0, endedAt: T0 + 60 * MIN }], T0 + 400 * MIN)
  assert.deepEqual(Object.keys(onlyA.byTask), ['tsk_aaaaaaaaaaaa'], 'a task outside the selection keeps no share')
  assert.equal(onlyA.byTask.tsk_aaaaaaaaaaaa.messages, 1.5)
})

test('main prints JSON or text and reports bad arguments', async (t) => {
  const { dbPath, codexHome } = buildFixture(t)
  const writes = []
  const errors = []
  const io = { out: (text) => writes.push(text), err: (text) => errors.push(text) }
  assert.equal(await main(['--db', dbPath, '--codex-home', codexHome, '--no-claude', '--json'], io), 0)
  assert.equal(JSON.parse(writes.join('')).tasks.length, 3)
  writes.length = 0
  assert.equal(await main(['--db', dbPath, '--codex-home', codexHome, '--no-claude'], io), 0)
  assert.match(writes.join(''), /# Trident 效率账本/)
  assert.equal(await main(['--nope'], io), 2)
  assert.match(errors.join('\n'), /不认识的参数/)
  assert.equal(await main(['--db', join(codexHome, 'missing.db'), '--no-claude'], io), 1)
  assert.match(errors.join('\n'), /找不到任务库/)
})
