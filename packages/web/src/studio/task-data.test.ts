import assert from 'node:assert/strict'
import test from 'node:test'
import type { StoredEvent, TaskRecord, TaskStatus, TaskStep } from '@trident/protocol'
import type { StageView } from '../task-board.ts'
import {
  awaitingByAgent,
  canDecide,
  changedFiles,
  elapsedText,
  formatTokens,
  latestContextUsage,
  leadDetail,
  relativePath,
  reviseNeedsNote,
  taskPill,
  taskProgress,
  tasksForAgent,
  touchedFiles,
  visibleFiles,
  visibleTags,
} from './task-data.ts'

const task = (id: string, patch: Partial<TaskRecord> = {}): TaskRecord =>
  ({ id, title: id, assignee: 'codex', createdBy: 'claude', status: 'implementing', createdAt: 0, updatedAt: 0, endedAt: null, ...patch }) as TaskRecord

test('every hub status has a pill; only awaiting_acceptance is 待验收', () => {
  const all: TaskStatus[] = ['queued', 'preparing', 'implementing', 'gating', 'reviewing', 'waiting', 'awaiting_acceptance', 'needs_attention', 'accepted', 'rejected', 'cancelled']
  const labels = all.map((s) => taskPill(s).label)
  assert.equal(labels.filter((l) => l === '待验收').length, 1)
  assert.deepEqual(['implementing', 'gating', 'reviewing', 'preparing'].map((s) => taskPill(s as TaskStatus).label), ['进行中', '进行中', '进行中', '进行中'])
  assert.equal(taskPill('accepted').tone, 'done')
  assert.equal(taskPill('needs_attention').tone, 'bad')
})

test('tasksForAgent matches assignee or creator', () => {
  const tasks = [task('a'), task('b', { assignee: 'dsh', createdBy: 'codex' }), task('c', { assignee: 'dsh', createdBy: 'owner' })]
  assert.deepEqual(tasksForAgent(tasks, 'codex').map((t) => t.id), ['a', 'b'])
  assert.deepEqual(tasksForAgent(tasks, 'dsh').map((t) => t.id), ['b', 'c'])
  assert.deepEqual(tasksForAgent(tasks, 'claude').map((t) => t.id), ['a'])
})

test('awaitingByAgent credits the creator, or the assignee for owner-made tasks', () => {
  const tasks = [
    task('a', { status: 'awaiting_acceptance' }),
    task('b', { status: 'awaiting_acceptance' }),
    task('c', { status: 'awaiting_acceptance', createdBy: 'owner', assignee: 'dsh' }),
    task('d', { status: 'implementing' }),
  ]
  assert.deepEqual(awaitingByAgent(tasks), { claude: 2, dsh: 1 })
})

test('elapsedText counts to now while open and to the end once final', () => {
  assert.equal(elapsedText({ createdAt: 0, endedAt: null, status: 'implementing' }, 14 * 60_000), '14 分钟')
  assert.equal(elapsedText({ createdAt: 0, endedAt: 3 * 3_600_000, status: 'accepted' }, 99 * 3_600_000), '3 小时')
  assert.equal(elapsedText({ createdAt: 0, endedAt: null, status: 'queued' }, 10_000), '不到 1 分钟')
})

const stage = (key: StageView['key'], state: StageView['state']): StageView => ({ key, label: key, state, bounces: 0 })

test('progress: stage-granular, indeterminate without a timeline, full when accepted', () => {
  const stages = [stage('prepare', 'done'), stage('implement', 'current'), stage('gate', 'todo'), stage('review', 'skipped'), stage('accept', 'todo')]
  const p = taskProgress(task('t'), stages)
  assert.ok(p.mode === 'determinate' && Math.abs(p.fraction - 1.5 / 4) < 1e-9 && p.stage === 'implement')
  assert.equal(taskProgress(task('t'), null).mode, 'indeterminate')
  const idle = taskProgress(task('t', { status: 'queued' }), null)
  assert.ok(idle.mode === 'determinate' && idle.fraction === 0)
  const done = taskProgress(task('t', { status: 'accepted' }), null)
  assert.ok(done.mode === 'determinate' && done.fraction === 1)
})

test('changedFiles prefers the latest gate result, then the worker report, never the scope globs', () => {
  const step = (patch: Partial<TaskStep>): TaskStep => ({ seq: 1, kind: 'gate', ...patch }) as TaskStep
  const gate = (files: string[]) => ({ passed: true, changedFiles: files, findings: [], commands: [], startedAt: 0, endedAt: 0 })
  assert.deepEqual(changedFiles([step({ gate: gate(['a']) }), step({ gate: gate(['a', 'b']) })]), ['a', 'b'])
  assert.deepEqual(changedFiles([step({ kind: 'implement', report: { summary: '', filesChanged: ['r'], checklist: [], openIssues: [], structured: true } })]), ['r'])
  assert.deepEqual(changedFiles([]), [])
})

test('visibleFiles cuts the list and counts the rest', () => {
  assert.deepEqual(visibleFiles(['a', 'b', 'c'], 2), { shown: ['a', 'b'], more: 1 })
  assert.deepEqual(visibleFiles(['a'], 4), { shown: ['a'], more: 0 })
})

test('decision gates: accept only when awaiting; revise needs a note only then', () => {
  assert.deepEqual(canDecide({ status: 'awaiting_acceptance' }), { accept: true, revise: true, reject: true, cancel: false })
  assert.deepEqual(canDecide({ status: 'needs_attention' }), { accept: false, revise: true, reject: true, cancel: false })
  assert.deepEqual(canDecide({ status: 'implementing' }), { accept: false, revise: false, reject: false, cancel: true })
  assert.deepEqual(canDecide({ status: 'queued' }), { accept: false, revise: false, reject: false, cancel: true })
  for (const status of ['accepted', 'rejected', 'cancelled'] as const) {
    assert.deepEqual(canDecide({ status }), { accept: false, revise: false, reject: false, cancel: false })
  }
  assert.equal(reviseNeedsNote({ status: 'awaiting_acceptance' }), true)
  assert.equal(reviseNeedsNote({ status: 'needs_attention' }), false)
})

const ev = (value: Record<string, unknown>): StoredEvent => ({ sessionId: 's', seq: 0, ts: 0, ...value }) as StoredEvent

test('touchedFiles: edits only, dedup, newest first, relative, failures skipped', () => {
  const files = touchedFiles(
    [
      ev({ kind: 'tool.call', toolCallId: '1', title: 'Edit', toolKind: 'edit', status: 'completed', input: { file_path: '/w/a.ts' } }),
      ev({ kind: 'tool.call', toolCallId: '2', title: 'Read', toolKind: 'read', status: 'completed', input: { file_path: '/w/read.ts' } }),
      ev({ kind: 'tool.call', toolCallId: '3', title: 'Edit', toolKind: 'edit', status: 'in_progress', input: { path: '/w/b.ts' } }),
      ev({ kind: 'tool.update', toolCallId: '3', status: 'failed' }),
      ev({ kind: 'tool.call', toolCallId: '4', title: 'Write', toolKind: 'edit', status: 'completed', input: { file_path: '/w/c.ts' } }),
      ev({ kind: 'tool.call', toolCallId: '5', title: 'Edit', toolKind: 'edit', status: 'completed', input: { file_path: '/w/a.ts' } }),
      ev({ kind: 'tool.call', toolCallId: '6', title: 'rm', toolKind: 'delete', status: 'completed', input: { path: '/other/x' } }),
      ev({ kind: 'tool.call', toolCallId: '7', title: 'file_change', toolKind: 'file_change', status: 'completed' }),
    ],
    '/w',
  )
  assert.deepEqual(files, [
    { path: '/other/x', op: 'delete', count: 1 },
    { path: 'a.ts', op: 'edit', count: 2 },
    { path: 'c.ts', op: 'edit', count: 1 },
  ])
  assert.equal(relativePath('/w/x/y', '/w'), 'x/y')
  assert.equal(relativePath('/wx/y', '/w'), '/wx/y')
})

test('formatTokens, visibleTags, latestContextUsage', () => {
  assert.equal(formatTokens(950), '950')
  assert.equal(formatTokens(12_345), '12.3 K')
  assert.equal(formatTokens(2_500_000), '2.5 M')
  assert.deepEqual(visibleTags(['pinned', 'task:1', 'worker', 'archived', '前端']), ['已固定', '前端'])
  assert.deepEqual(latestContextUsage([ev({ kind: 'usage', used: 5, max: 10 }), ev({ kind: 'usage', used: 7, max: null })]), { used: 5, max: 10 })
  assert.equal(latestContextUsage([ev({ kind: 'usage', used: 7, max: null })]), null)
})


test('lead REST detail counts all final states and keeps accept intents pending', () => {
  const children = ['accepted', 'rejected', 'cancelled', 'awaiting_acceptance', 'waiting', 'needs_attention'].map((status, i) => task(String(i), { status: status as TaskStatus, cycle: 2, attempt: 3 }))
  const parent = task('lead', { mode: 'lead', treeTurns: 12, limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 100, stallMs: 100, maxTreeTurns: 64 }, acceptIntents: [{ taskId: '3', by: 'claude', apply: true, note: null, seq: 1 }], integrationConflicts: [{ taskId: '3', message: '<conflict>' }], ending: { action: 'cancel', by: 'owner', note: null } })
  const view = leadDetail(parent, children)!
  assert.equal(view.final, 3)
  assert.equal(view.total, 6)
  assert.equal(view.children?.[3].status, 'awaiting_acceptance')
  assert.equal(view.children?.[3].pending, true)
  assert.equal(view.children?.[3].cycle, 2)
  assert.equal(view.children?.[3].attempt, 3)
  assert.equal(view.conflicts[0].message, '<conflict>')
  assert.equal(view.ending?.action, 'cancel')
  assert.equal(view.budget, '12 / 64')
  assert.deepEqual(canDecide(parent), { accept: false, revise: false, reject: false, cancel: false })
})

test('legacy lead detail and budgets stay unknown; solo stays unchanged', () => {
  const legacy = task('lead', { mode: 'lead' })
  assert.equal(leadDetail(legacy)?.children, null)
  assert.equal(leadDetail(legacy)?.total, null)
  assert.equal(leadDetail(legacy)?.budget, null)
  assert.equal(leadDetail({ ...legacy, treeTurns: 4, limits: {} as TaskRecord['limits'] })?.budget, '4 / 未提供上限')
  assert.equal(leadDetail(task('solo')), null)
  assert.equal(leadDetail(legacy, [])?.total, 0)
})

test('Studio hides children in employee lists and CEO acceptance badges; waiting allows cancel only', () => {
  const child = task('child', { parentTaskId: 'lead', status: 'awaiting_acceptance' })
  const legacy = task('legacy', { status: 'awaiting_acceptance' })
  assert.deepEqual(tasksForAgent([child, legacy], 'claude'), [legacy])
  assert.deepEqual(awaitingByAgent([child, legacy]), { claude: 1 })
  assert.deepEqual(canDecide({ status: 'waiting' }), { accept: false, revise: false, reject: false, cancel: true })
  assert.deepEqual(taskProgress({ status: 'waiting' }, null), { mode: 'indeterminate', stage: '等子任务' })
  assert.equal(taskPill('waiting').label, '等子任务')
})


test('lead final counts exclude every unfinished status and preserve no-apply intents', () => {
  const statuses: TaskStatus[] = ['queued', 'preparing', 'implementing', 'gating', 'reviewing', 'waiting', 'awaiting_acceptance', 'needs_attention', 'accepted', 'rejected', 'cancelled']
  const pending = { taskId: 'awaiting_acceptance', by: 'owner', apply: false, note: '稍后处理', seq: 7 }
  const view = leadDetail(task('lead', { mode: 'lead', treeTurns: 0, limits: { maxTreeTurns: 64 } as TaskRecord['limits'], acceptIntents: [pending] }), statuses.map((status) => task(status, { status })))!
  assert.equal(view.final, 3)
  assert.equal(view.total, statuses.length)
  assert.deepEqual(view.pending, [pending])
  assert.equal(view.children?.find((child) => child.id === 'awaiting_acceptance')?.pending, true)
  assert.equal(view.children?.find((child) => child.id === 'accepted')?.pending, false)
  assert.deepEqual(view.conflicts, [])
  assert.equal(view.ending, null)
  assert.equal(view.budget, '0 / 64')
})
