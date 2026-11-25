import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { GateResult, ReviewVerdict, TaskRecord, TaskStatus, TaskStep } from '@trident/protocol'
import {
  ATTENTION_REASON_LABELS,
  DECISION_STALE_MS,
  FINISHED_SHOWN,
  IMPLEMENT_PURPOSE_LABELS,
  STEP_KIND_LABELS,
  TASK_STATUS_LABELS,
  diffTotals,
  failedDecision,
  firstListedTask,
  formatDuration,
  formatElapsed,
  groupTasks,
  isLargeDiff,
  mergeStepSnapshot,
  projectName,
  queuePosition,
  relativeTime,
  runningDecision,
  shouldReplaceTask,
  sortedFindings,
  sortedIssues,
  splitDiff,
  stepOutcome,
  taskProjects,
  taskStages,
  upsertStep,
} from './task-board.ts'

const task = (id: string, patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  title: id,
  brief: '做一件事',
  project: '/work/app',
  files: ['src/**'],
  tier: 'simple',
  model: null,
  assignee: 'codex',
  reviewer: 'codex',
  createdBy: 'claude',
  status: 'queued',
  attention: null,
  limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1_000, stallMs: 1_000 },
  cycle: 1,
  attempt: 0,
  repairs: 0,
  reviewRound: 0,
  baseRef: null,
  branch: null,
  worktree: null,
  workerSessionId: null,
  usage: { tokens: 0, turns: 0 },
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
  ...patch,
})

const step = (seq: number, patch: Partial<TaskStep> = {}): TaskStep => ({
  seq,
  kind: 'implement',
  cycle: 1,
  attempt: 1,
  agentId: null,
  model: null,
  sessionId: null,
  status: 'passed',
  summary: '',
  startedAt: seq * 10,
  endedAt: seq * 10 + 5,
  ...patch,
})

const gate = (passed: boolean): GateResult => ({
  passed,
  changedFiles: [],
  findings: [],
  commands: [],
  startedAt: 0,
  endedAt: 1,
})

const verdict = (value: ReviewVerdict['verdict']): ReviewVerdict => ({ verdict: value, summary: '', issues: [] })

// ── names ──

const coreSource = readFileSync(new URL('../../core/src/task-prompts.ts', import.meta.url), 'utf8')

const coreTable = (name: string): Record<string, string> => {
  const match = new RegExp(`const ${name}\\b[^=]*=\\s*\\{([^}]*)\\}`, 'u').exec(coreSource)
  assert.ok(match, `${name} is not in packages/core/src/task-prompts.ts any more`)
  return Object.fromEntries([...match[1].matchAll(/(\w+):\s*'([^']*)'/gu)].map((entry) => [entry[1], entry[2]]))
}

test('the status, reason, step and purpose names are exact copies of the ones in core', () => {
  assert.deepEqual(TASK_STATUS_LABELS, coreTable('TASK_STATUS_LABELS'))
  assert.deepEqual(ATTENTION_REASON_LABELS, coreTable('ATTENTION_REASON_LABELS'))
  assert.deepEqual(STEP_KIND_LABELS, coreTable('STEP_KIND_LABELS'))
  assert.deepEqual(IMPLEMENT_PURPOSE_LABELS, coreTable('IMPLEMENT_PURPOSE_LABELS'))
})

// ── the list ──

test('tasks waiting for a decision come first, in the order they started waiting', () => {
  const groups = groupTasks([
    task('running', { status: 'implementing', createdAt: 5 }),
    task('later-wait', { status: 'needs_attention', updatedAt: 30 }),
    task('queued', { status: 'queued' }),
    task('first-wait', { status: 'awaiting_acceptance', updatedAt: 20 }),
    task('done', { status: 'accepted', endedAt: 9 }),
  ])

  assert.deepEqual(groups.map((group) => group.key), ['decide', 'active', 'queued', 'finished'])
  assert.deepEqual(groups.map((group) => group.title), ['等你决定', '进行中', '排队', '已结束'])
  assert.deepEqual(groups[0].tasks.map((item) => item.id), ['first-wait', 'later-wait'])
  assert.deepEqual(groups[1].tasks.map((item) => item.id), ['running'])
  assert.equal(groups[0].total, 2)
  assert.equal(firstListedTask(groups), 'first-wait')
})

test('every status lands in exactly one part of the list', () => {
  const statuses = Object.keys(TASK_STATUS_LABELS) as TaskRecord['status'][]
  const groups = groupTasks(statuses.map((status) => task(status, { status })))
  const placed = Object.fromEntries(groups.flatMap((group) => group.tasks.map((item) => [item.id, group.key])))
  assert.deepEqual(placed, {
    queued: 'queued',
    preparing: 'active',
    implementing: 'active',
    gating: 'active',
    reviewing: 'active',
    waiting: 'active',
    quota_wait: 'active',
    awaiting_acceptance: 'decide',
    needs_attention: 'decide',
    accepted: 'finished',
    rejected: 'finished',
    cancelled: 'finished',
  })
})

test('quota waits remain in progress without requiring a decision or reserving a queue slot', () => {
  const waiting = task('quota', { status: 'quota_wait' })
  const groups = groupTasks([waiting])
  assert.deepEqual(groups.find((group) => group.key === 'active')?.tasks, [waiting])
  assert.equal(groups.find((group) => group.key === 'decide')?.total, 0)
  assert.equal(groups.find((group) => group.key === 'finished')?.total, 0)
  assert.equal(queuePosition(task('next'), [waiting]), 0)
})

test('queued tasks are listed in the order the hub will run them', () => {
  const groups = groupTasks([
    task('q-b', { createdAt: 2 }),
    task('q-c', { createdAt: 3 }),
    task('q-a', { createdAt: 2 }),
  ])
  assert.deepEqual(groups[2].tasks.map((item) => item.id), ['q-a', 'q-b', 'q-c'])
})

test('only the most recently finished tasks are listed, but all of them are counted', () => {
  const finished = Array.from({ length: FINISHED_SHOWN + 2 }, (_, index) =>
    task(`done-${index}`, { status: index % 2 === 0 ? 'rejected' : 'accepted', endedAt: 100 + index }))
  const group = groupTasks(finished)[3]
  assert.equal(group.total, FINISHED_SHOWN + 2)
  assert.equal(group.tasks.length, FINISHED_SHOWN)
  assert.equal(group.tasks[0].id, `done-${FINISHED_SHOWN + 1}`)
  assert.equal(group.tasks.at(-1)?.id, 'done-2')
})

test('a queued task counts the running task and the older queued ones ahead of it', () => {
  const tasks = [
    task('running', { status: 'reviewing', createdAt: 9 }),
    task('older', { createdAt: 1 }),
    task('same-time-smaller-id', { createdAt: 5 }),
    task('target', { createdAt: 5 }),
    task('newer', { createdAt: 7 }),
    task('waiting', { status: 'awaiting_acceptance', createdAt: 0 }),
  ]
  assert.equal(queuePosition(tasks[3], tasks), 3)
  assert.equal(queuePosition(tasks[1], tasks), 1)
})

test('projects are named by their last path segment and listed most recently active first', () => {
  assert.equal(projectName('/Users/you/Projects/My App'), 'My App')
  assert.equal(projectName('/work/app/'), 'app')
  assert.deepEqual(taskProjects([
    task('a', { project: '/p/old', updatedAt: 1 }),
    task('b', { project: '/p/new', updatedAt: 9 }),
    task('c', { project: '/p/old', updatedAt: 3 }),
  ]), ['/p/new', '/p/old'])
})

// ── the progress bar ──

const states = (record: TaskRecord, steps: TaskStep[] = []): string =>
  taskStages(record, steps).map((stage) => `${stage.label}:${stage.state}${stage.bounces > 0 ? `×${stage.bounces}` : ''}`).join(' ')

test('a queued task has nothing behind it, and an unreviewed task shows 不审查', () => {
  assert.equal(states(task('q')), '准备:todo 实现:todo 闸门:todo 审查:todo 验收:todo')
  assert.equal(states(task('q', { reviewer: null })), '准备:todo 实现:todo 闸门:todo 不审查:skipped 验收:todo')
})

test('every task status marks its lifecycle stage', () => {
  const cases: {
    status: TaskStatus
    expected: string | null
    patch?: Partial<TaskRecord>
    steps?: TaskStep[]
  }[] = [
    { status: 'queued', expected: null },
    { status: 'preparing', expected: 'prepare:current' },
    { status: 'implementing', expected: 'implement:current' },
    { status: 'gating', expected: 'gate:current' },
    { status: 'reviewing', expected: 'review:current' },
    { status: 'awaiting_acceptance', expected: 'accept:current' },
    {
      status: 'needs_attention',
      expected: 'gate:attention',
      patch: { attention: { reason: 'gate_exhausted', message: '' } },
      steps: [step(1, { kind: 'gate', status: 'failed', gate: gate(false) })],
    },
    { status: 'accepted', expected: 'accept:done' },
    {
      status: 'rejected',
      expected: 'gate:halted',
      steps: [step(1, { kind: 'gate', status: 'failed', gate: gate(false) })],
    },
    {
      status: 'cancelled',
      expected: 'implement:halted',
      steps: [step(1, { kind: 'implement', status: 'cancelled' })],
    },
  ]

  for (const entry of cases) {
    const marked = taskStages(task('t', { status: entry.status, ...entry.patch }), entry.steps ?? [])
      .find((stage) => ['current', 'attention', 'halted'].includes(stage.state))
    const actual = marked === undefined
      ? entry.status === 'accepted'
        ? 'accept:done'
        : null
      : `${marked.key}:${marked.state}`
    assert.equal(actual, entry.expected, entry.status)
  }
})

test('a running task marks the stages behind it and counts this cycle\'s gate bounces only', () => {
  const record = task('t', { status: 'implementing', cycle: 2 })
  const steps = [
    step(1, { kind: 'gate', status: 'failed', gate: gate(false), cycle: 1 }),
    step(2, { kind: 'gate', status: 'failed', gate: gate(false), cycle: 2 }),
    step(3, { kind: 'implement', status: 'running', endedAt: null, cycle: 2 }),
  ]
  assert.equal(states(record, steps), '准备:done 实现:current 闸门:todo×1 审查:todo 验收:todo')
})

test('a task waiting for acceptance has every earlier stage done and counts review bounces', () => {
  const steps = [step(1, { kind: 'review', review: verdict('request_changes') }), step(2, { kind: 'review', review: verdict('approve') })]
  assert.equal(
    states(task('t', { status: 'awaiting_acceptance' }), steps),
    '准备:done 实现:done 闸门:done 审查:done×1 验收:current',
  )
})

test('a task needing a decision is marked where its reason says it stopped', () => {
  const failedGate = step(4, { kind: 'gate', status: 'failed', gate: gate(false) })
  assert.equal(
    states(task('t', { status: 'needs_attention', attention: { reason: 'gate_exhausted', message: '' } }), [failedGate]),
    '准备:done 实现:done 闸门:attention×1 审查:todo 验收:todo',
  )
  assert.equal(
    states(task('t', { status: 'needs_attention', attention: { reason: 'review_unusable', message: '' } }), []),
    '准备:done 实现:done 闸门:done 审查:attention 验收:todo',
  )
})

test('any other stop is placed after the last step of the cycle', () => {
  const stopped = (reason: 'stalled' | 'budget' | 'setup_failed' | 'interrupted', steps: TaskStep[], patch: Partial<TaskRecord> = {}): string =>
    states(task('t', { status: 'needs_attention', attention: { reason, message: '' }, worktree: '/wt', ...patch }), steps)

  assert.equal(
    stopped('stalled', [step(1, { kind: 'prepare' }), step(2, { kind: 'implement', status: 'failed' })]),
    '准备:done 实现:attention 闸门:todo 审查:todo 验收:todo',
  )
  // Out of budget after the gate passed: the review never opened, so that is where it waits.
  assert.equal(
    stopped('budget', [step(1, { kind: 'gate', status: 'passed', gate: gate(true) })]),
    '准备:done 实现:done 闸门:done 审查:attention 验收:todo',
  )
  // A failed gate that had tries left handed the work back to the worker.
  assert.equal(
    stopped('budget', [step(1, { kind: 'gate', status: 'failed', gate: gate(false) })]),
    '准备:done 实现:attention 闸门:todo×1 审查:todo 验收:todo',
  )
  assert.equal(
    stopped('interrupted', [step(1, { kind: 'review', status: 'cancelled' })]),
    '准备:done 实现:done 闸门:done 审查:attention 验收:todo',
  )
  assert.equal(stopped('setup_failed', [], { worktree: null }), '准备:attention 实现:todo 闸门:todo 审查:todo 验收:todo')
})

test('finished tasks show where they ended', () => {
  assert.equal(states(task('t', { status: 'accepted', reviewer: null })), '准备:done 实现:done 闸门:done 不审查:skipped 验收:done')
  assert.equal(
    states(task('t', { status: 'rejected' }), [step(1, { kind: 'review', review: verdict('approve') }), step(2, { kind: 'decision' })]),
    '准备:done 实现:done 闸门:done 审查:done 验收:halted',
  )
  // The attention is cleared on the way out, so the last step is all that says it stopped at the gate.
  assert.equal(
    states(task('t', { status: 'rejected' }), [step(1, { kind: 'gate', status: 'failed', gate: gate(false) })]),
    '准备:done 实现:done 闸门:halted×1 审查:todo 验收:todo',
  )
  assert.equal(states(task('t', { status: 'cancelled' })), '准备:todo 实现:todo 闸门:todo 审查:todo 验收:todo')
})

// ── the timeline ──

test('a step outcome is worded for its kind', () => {
  const outcome = (patch: Partial<TaskStep>): string => {
    const result = stepOutcome(step(1, patch))
    return `${result.label}/${result.tone}`
  }
  assert.equal(outcome({ status: 'running', endedAt: null }), '进行中/accent')
  assert.equal(outcome({ kind: 'gate', status: 'failed', gate: gate(false) }), '未通过/warn')
  assert.equal(outcome({ kind: 'gate', status: 'failed' }), '出错/err')
  assert.equal(outcome({ kind: 'gate' }), '通过/ok')
  assert.equal(outcome({ kind: 'review', review: verdict('request_changes') }), '要求修改/warn')
  assert.equal(outcome({ kind: 'review', review: verdict('approve') }), '通过/ok')
  assert.equal(outcome({ kind: 'implement' }), '已交回/dim')
  assert.equal(outcome({ kind: 'decision', status: 'failed' }), '没有成功/err')
  assert.equal(outcome({ kind: 'prepare', status: 'cancelled' }), '已取消/dim')
})

test('a deferred accept stays in progress regardless of age', () => {
  const steps = [
    step(1, { kind: 'decision', decision: { by: 'owner', action: 'reject', note: null }, status: 'failed' }),
    step(2, { kind: 'decision', decision: { by: 'claude', action: 'accept', note: null }, status: 'running', startedAt: 1_000, endedAt: null }),
  ]
  assert.deepEqual(runningDecision(steps, 2_000), { action: 'accept', by: 'claude', note: null, startedAt: 1_000, stale: false })
  assert.equal(runningDecision(steps, 1_000 + DECISION_STALE_MS + 1, { parentTaskId: 'lead' })?.stale, false)
  assert.equal(runningDecision(steps, 1_000 + DECISION_STALE_MS + 1)?.stale, true)
  assert.equal(runningDecision(steps.slice(0, 1), 2_000), null)
  assert.equal(runningDecision([step(3, { kind: 'decision', decision: { by: 'owner', action: 'reject', note: null }, status: 'running', startedAt: 0 })], DECISION_STALE_MS + 1)?.stale, true)
})

test('a failed decision is shown only while it is the latest thing and the task still waits', () => {
  const failed = step(3, {
    kind: 'decision',
    status: 'failed',
    summary: '一行摘要',
    error: '主工作区里这些相关文件有未提交改动：\nsrc/a.ts',
    decision: { by: 'owner', action: 'accept', note: null },
  })
  const waiting = task('t', { status: 'awaiting_acceptance' })
  assert.deepEqual(failedDecision(waiting, [step(1), failed]), {
    action: 'accept',
    by: 'owner',
    message: '主工作区里这些相关文件有未提交改动：\nsrc/a.ts',
  })
  assert.equal(failedDecision(waiting, [failed, step(4, { kind: 'decision', status: 'running', endedAt: null })]), null)
  assert.equal(failedDecision(task('t', { status: 'rejected' }), [failed]), null)
})

test('gate errors come before warnings and review issues are ordered by severity', () => {
  const finding = (severity: 'error' | 'warn', message: string) =>
    ({ source: 'rule' as const, severity, id: 'r', file: null, line: null, message })
  assert.deepEqual(
    sortedFindings([finding('warn', 'w1'), finding('error', 'e1'), finding('warn', 'w2'), finding('error', 'e2')]).map((item) => item.message),
    ['e1', 'e2', 'w1', 'w2'],
  )
  const issue = (severity: 'blocker' | 'major' | 'minor') => ({ severity, file: null, line: null, message: severity })
  assert.deepEqual(sortedIssues([issue('minor'), issue('blocker'), issue('major')]).map((item) => item.severity), ['blocker', 'major', 'minor'])
})

// ── time ──

test('relative times stay coarse and turn into a date after a month', () => {
  const now = new Date(2026, 9, 4, 12, 0).getTime()
  assert.equal(relativeTime(now - 30_000, now), '刚刚')
  assert.equal(relativeTime(now - 3 * 60_000, now), '3 分钟前')
  assert.equal(relativeTime(now - 5 * 3_600_000, now), '5 小时前')
  assert.equal(relativeTime(now - 2 * 86_400_000, now), '2 天前')
  assert.equal(relativeTime(new Date(2026, 6, 1).getTime(), now), '7 月 1 日')
  assert.equal(relativeTime(new Date(2025, 11, 31).getTime(), now), '2025 年 12 月 31 日')
  assert.equal(relativeTime(now + 60_000, now), '刚刚')
})

test('durations are exact for finished steps and coarse for running ones', () => {
  assert.equal(formatDuration(400), '不到 1 秒')
  assert.equal(formatDuration(42_000), '42 秒')
  assert.equal(formatDuration(192_000), '3 分 12 秒')
  assert.equal(formatDuration(120_000), '2 分钟')
  assert.equal(formatDuration(3_720_000), '1 小时 2 分')
  assert.equal(formatElapsed(50_000), '不到 1 分钟')
  assert.equal(formatElapsed(192_000), '3 分钟')
  assert.equal(formatElapsed(7_200_000), '2 小时')
})

// ── live updates ──

test('a task record is replaced only by a later one, and a live event wins a tie', () => {
  const current = task('t', { updatedAt: 10 })
  assert.equal(shouldReplaceTask(undefined, current, false), true)
  assert.equal(shouldReplaceTask(current, task('t', { updatedAt: 9 }), true), false)
  assert.equal(shouldReplaceTask(current, task('t', { updatedAt: 11 }), false), true)
  assert.equal(shouldReplaceTask(current, task('t', { updatedAt: 10 }), true), true)
  assert.equal(shouldReplaceTask(current, task('t', { updatedAt: 10 }), false), false)
})

test('live steps are kept in seq order and a late older copy does not undo a newer one', () => {
  const running = step(2, { status: 'running', endedAt: null })
  const withSession = { ...running, sessionId: 's1' }
  const ended = { ...withSession, status: 'passed' as const, endedAt: 99 }

  let steps = upsertStep([], running)
  steps = upsertStep(steps, step(1))
  assert.deepEqual(steps.map((item) => item.seq), [1, 2])
  steps = upsertStep(steps, withSession)
  steps = upsertStep(steps, ended)
  assert.equal(steps[1].endedAt, 99)
  const unchanged = upsertStep(steps, running)
  assert.equal(unchanged, steps)
})

test('a timeline snapshot fills in history without undoing what live events delivered', () => {
  const live = [step(3, { status: 'passed', endedAt: 50, sessionId: 's' }), step(4, { status: 'running', endedAt: null })]
  const snapshot = [step(1), step(2), step(3, { status: 'running', endedAt: null, sessionId: 's' })]
  const merged = mergeStepSnapshot(live, snapshot)
  assert.deepEqual(merged.map((item) => item.seq), [1, 2, 3, 4])
  assert.equal(merged[2].endedAt, 50)
  assert.equal(merged[3].status, 'running')
  assert.deepEqual(mergeStepSnapshot(undefined, snapshot).map((item) => item.seq), [1, 2, 3])
})

// ── the diff ──

const sampleDiff = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' import x from "x"',
  '-const a = 1',
  '+const a = 2',
  '+const b = 3',
  ' export { a }',
  '@@ -20,2 +21,2 @@ function tail() {',
  '-  return 1',
  '+  return 2',
  '\\ No newline at end of file',
  'diff --git a/docs/new file.md b/docs/new file.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/docs/new file.md\t',
  '@@ -0,0 +1,2 @@',
  '+# 标题',
  '+---',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  'diff --git a/logo.png b/logo.png',
  'new file mode 100644',
  'index 0000000..5555555',
  'GIT binary patch',
  'literal 10',
  'zcmZ?wbhEHbRA2yN',
  '',
  'literal 0',
  'HcmV?d00001',
  '',
  'diff --git "a/\\346\\226\\207\\346\\241\\243.md" "b/\\346\\226\\207\\346\\241\\243.md"',
  'index 6666666..7777777 100644',
  '--- "a/\\346\\226\\207\\346\\241\\243.md"',
  '+++ "b/\\346\\226\\207\\346\\241\\243.md"',
  '@@ -1 +1 @@',
  '-旧',
  '+新',
  'diff --git a/run.sh b/run.sh',
  'old mode 100644',
  'new mode 100755',
  '',
].join('\n')

test('a diff splits into one part per file with its own line counts', () => {
  const files = splitDiff(sampleDiff)
  assert.deepEqual(
    files.map((file) => [file.path, file.change, file.binary, file.modeOnly, file.additions, file.deletions]),
    [
      ['src/app.ts', 'modified', false, false, 3, 2],
      ['docs/new file.md', 'added', false, false, 2, 0],
      ['old.txt', 'deleted', false, false, 0, 1],
      ['logo.png', 'added', true, false, 0, 0],
      ['文档.md', 'modified', false, false, 1, 1],
      ['run.sh', 'modified', false, true, 0, 0],
    ],
  )
  assert.deepEqual(files[0].lines.map((line) => line.kind), ['hunk', 'context', 'del', 'add', 'add', 'context', 'hunk', 'del', 'add', 'note'])
  // A content line that looks like a header marker is still content once the hunks have begun.
  assert.deepEqual(files[1].lines.at(-1), { kind: 'add', text: '---' })
  assert.equal(files[3].lines.length, 0)
  assert.deepEqual(diffTotals(files), { files: 6, additions: 6, deletions: 4 })
})

test('a rename without content keeps both C-escaped paths', () => {
  const files = splitDiff([
    'diff --git "a/\\346\\227\\247 \\346\\226\\207.md" "b/\\346\\226\\260 \\346\\226\\207.md"',
    'similarity index 100%',
    'rename from "\\346\\227\\247 \\346\\226\\207.md"',
    'rename to "\\346\\226\\260 \\346\\226\\207.md"',
  ].join('\n'))
  assert.deepEqual(files.map((file) => [file.path, file.oldPath, file.newPath, file.change, file.additions, file.deletions]), [
    ['新 文.md', '旧 文.md', '新 文.md', 'modified', 0, 0],
  ])
})

test('a rename with content uses its new path and still counts changed lines', () => {
  const files = splitDiff([
    'diff --git a/old-name.ts b/new-name.ts',
    'similarity index 80%',
    'rename from old-name.ts',
    'rename to new-name.ts',
    'index 1111111..2222222 100644',
    '--- a/old-name.ts',
    '+++ b/new-name.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n'))
  assert.deepEqual(files.map((file) => [file.path, file.oldPath, file.newPath, file.additions, file.deletions]), [
    ['new-name.ts', 'old-name.ts', 'new-name.ts', 1, 1],
  ])
})

test('an empty diff has no files and text before the first header is ignored', () => {
  assert.deepEqual(splitDiff(''), [])
  assert.deepEqual(splitDiff('warning: something\n').length, 0)
})

test('a diff is large when it has many lines or many files', () => {
  const big = splitDiff(['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1,2000 @@', ...Array.from({ length: 2_000 }, () => '+x')].join('\n'))
  assert.equal(isLargeDiff(big), true)
  assert.equal(isLargeDiff(splitDiff(sampleDiff)), false)
  const many = splitDiff(Array.from({ length: 31 }, (_, index) => `diff --git a/f${index} b/f${index}\n@@ -1 +1 @@\n+x`).join('\n'))
  assert.equal(isLargeDiff(many), true)
})


test('top-level grouping excludes children while preserving null and legacy parents and FIFO order', () => {
  const records = [task('later', { createdAt: 3 }), task('child', { parentTaskId: 'lead' }), task('legacy'), task('null', { parentTaskId: null, createdAt: 2 })]
  assert.deepEqual(groupTasks(records).find((g) => g.key === 'queued')?.tasks.map((t) => t.id), ['legacy', 'null', 'later'])
})

test('waiting remains in progress at implementation but reserves no worker slot', () => {
  const waiting = task('lead', { status: 'waiting', mode: 'lead' })
  assert.deepEqual(groupTasks([waiting]).find((g) => g.key === 'active')?.tasks, [waiting])
  assert.equal(queuePosition(task('next', { createdAt: 2 }), [waiting]), 0)
  const stages = taskStages(waiting, [])
  assert.equal(stages.find((s) => s.key === 'implement')?.state, 'current')
  assert.equal(stages.find((s) => s.key === 'gate')?.state, 'todo')
})
