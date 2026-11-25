import type {
  GateCommandResult,
  GateFinding,
  ImplementPurpose,
  ReviewIssue,
  TaskAction,
  TaskAttentionReason,
  TaskRecord,
  TaskStatus,
  TaskStep,
} from '@trident/protocol'

// ── names ───────────────────────────────────────────────────────────────────
//
// The web bundle cannot depend on @trident/core, but the board has to call a
// status exactly what the CEO's report calls it. These are copies of the tables
// in packages/core/src/task-prompts.ts; task-board.test.ts reads that file and
// fails when the two drift apart.

/** Chinese task status names, copied from `TASK_STATUS_LABELS` in packages/core/src/task-prompts.ts. */
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  preparing: '准备工作区',
  implementing: '实现中',
  gating: '闸门检查中',
  reviewing: '审查中',
  waiting: '等子任务',
  quota_wait: '等额度',
  awaiting_acceptance: '待验收',
  needs_attention: '需要决定',
  accepted: '已验收',
  rejected: '已拒绝',
  cancelled: '已取消',
}

/** Chinese names for why a task stopped, copied from `ATTENTION_REASON_LABELS` in packages/core/src/task-prompts.ts. */
export const ATTENTION_REASON_LABELS: Record<TaskAttentionReason, string> = {
  setup_failed: 'worktree 准备失败',
  gate_exhausted: '闸门打回次数用完',
  review_exhausted: '审查轮数用完',
  review_unusable: '审查结论不可用',
  agent_error: 'agent 出错',
  stalled: '长时间没有动静',
  turn_timeout: '单轮超时',
  budget: '预算用完',
  interrupted: '被中断',
}

/** Step kind names, copied from `STEP_KIND_LABELS` in packages/core/src/task-prompts.ts. */
export const STEP_KIND_LABELS: Record<TaskStep['kind'], string> = {
  prepare: '准备工作区',
  implement: '实现',
  gate: '闸门',
  review: '审查',
  decision: '决定',
}

/** Why a worker turn ran, copied from `IMPLEMENT_PURPOSE_LABELS` in packages/core/src/task-prompts.ts. */
export const IMPLEMENT_PURPOSE_LABELS: Record<ImplementPurpose, string> = {
  first: '首次',
  repair: '按闸门修复',
  rework: '按审查修改',
  revise: '按决定修订',
  resume: '汇总子任务',
}

/** The colour family something is drawn in; each maps to one token in styles.css. */
export type Tone = 'dim' | 'accent' | 'ok' | 'warn' | 'err'

// A lead waiting on its sub-tasks is still work under way as far as the board is concerned.
const ACTIVE_STATUSES: readonly TaskStatus[] = ['preparing', 'implementing', 'gating', 'reviewing', 'waiting']
const DECISION_STATUSES: readonly TaskStatus[] = ['awaiting_acceptance', 'needs_attention']
const FINAL_STATUSES: readonly TaskStatus[] = ['accepted', 'rejected', 'cancelled']

/** Whether a task belongs to the UI's unfinished, in-progress group (including quiescent leads). */
export const isActiveStatus = (status: TaskStatus): boolean => ACTIVE_STATUSES.includes(status)

/** Whether a task in this status is waiting for someone to decide. */
export const isDecisionStatus = (status: TaskStatus): boolean => DECISION_STATUSES.includes(status)

/** Whether a task in this status can never move again. */
export const isFinalStatus = (status: TaskStatus): boolean => FINAL_STATUSES.includes(status)

/** The soft-label colour of a status: accent only while work runs, warn only when a decision is needed. */
export const statusTone = (status: TaskStatus): Tone => {
  if (isActiveStatus(status)) return 'accent'
  if (status === 'awaiting_acceptance' || status === 'accepted') return 'ok'
  if (status === 'needs_attention') return 'warn'
  return 'dim'
}

/** Who made a decision, as the person reading the board would say it. */
export const actorName = (actor: string): string => (actor === 'owner' ? '你' : actor)

/** A decision's verb; a revise without a note is a plain retry. */
export const decisionVerb = (decision: { action: TaskAction; note: string | null }): string => {
  switch (decision.action) {
    case 'accept':
      return '验收'
    case 'revise':
      return decision.note === null ? '重试' : '返工'
    case 'reject':
      return '拒绝'
    case 'cancel':
      return '取消'
  }
}

// ── the list ────────────────────────────────────────────────────────────────

/** The four parts of the task list, top to bottom. */
export type TaskGroupKey = 'decide' | 'active' | 'queued' | 'finished'

/** One part of the list; `total` counts the tasks before the finished part is cut short. */
export type TaskGroup = { key: TaskGroupKey; title: string; tasks: TaskRecord[]; total: number }

/** How many finished tasks the list shows. */
export const FINISHED_SHOWN = 10

const GROUP_ORDER: readonly TaskGroupKey[] = ['decide', 'active', 'queued', 'finished']

const GROUP_TITLES: Record<TaskGroupKey, string> = {
  decide: '等你决定',
  active: '进行中',
  queued: '排队',
  finished: '已结束',
}

/** The part of the list a status belongs to. */
export const taskGroupKey = (status: TaskStatus): TaskGroupKey => {
  if (isDecisionStatus(status)) return 'decide'
  if (isActiveStatus(status) || status === 'quota_wait') return 'active'
  if (status === 'queued') return 'queued'
  return 'finished'
}

// The scheduler's own order: oldest first, id breaking ties.
const byCreation = (left: TaskRecord, right: TaskRecord): number =>
  left.createdAt - right.createdAt || left.id.localeCompare(right.id)

/**
 * Splits tasks into the list's four parts. Waiting tasks come first in the
 * order they started waiting, running and queued ones in the order the hub
 * takes them, finished ones newest first and only the latest few.
 */
export function groupTasks(tasks: Iterable<TaskRecord>): TaskGroup[] {
  const buckets: Record<TaskGroupKey, TaskRecord[]> = { decide: [], active: [], queued: [], finished: [] }
  for (const task of tasks) {
    if (task.parentTaskId == null) buckets[taskGroupKey(task.status)].push(task)
  }
  buckets.decide.sort((left, right) => left.updatedAt - right.updatedAt || byCreation(left, right))
  buckets.active.sort(byCreation)
  buckets.queued.sort(byCreation)
  buckets.finished.sort(
    (left, right) => (right.endedAt ?? right.updatedAt) - (left.endedAt ?? left.updatedAt) || byCreation(left, right),
  )
  return GROUP_ORDER.map((key) => ({
    key,
    title: GROUP_TITLES[key],
    tasks: key === 'finished' ? buckets[key].slice(0, FINISHED_SHOWN) : buckets[key],
    total: buckets[key].length,
  }))
}

/** The task to open when nothing is chosen: the first one in the list. */
export const firstListedTask = (groups: readonly TaskGroup[]): string | null =>
  groups.find((group) => group.tasks.length > 0)?.tasks[0]?.id ?? null

/**
 * How many tasks the hub will run before this queued one. It works on one task
 * at a time across every project, oldest queued first.
 */
export function queuePosition(task: TaskRecord, tasks: Iterable<TaskRecord>): number {
  let ahead = 0
  for (const other of tasks) {
    if (other.id === task.id) continue
    if (isActiveStatus(other.status) && other.status !== 'waiting') ahead += 1
    else if (other.status === 'queued' && byCreation(other, task) < 0) ahead += 1
  }
  return ahead
}

/** The last segment of a project path, which is what people call the project. */
export const projectName = (project: string): string => {
  const trimmed = project.replace(/[\\/]+$/u, '')
  return trimmed.split(/[\\/]/u).at(-1) || project
}

/** Every project that has tasks, the most recently active first. */
export function taskProjects(tasks: Iterable<TaskRecord>): string[] {
  const latest = new Map<string, number>()
  for (const task of tasks) latest.set(task.project, Math.max(latest.get(task.project) ?? 0, task.updatedAt))
  return [...latest.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([project]) => project)
}

// ── the progress bar ────────────────────────────────────────────────────────

/** The five stages every task passes through. */
export type StageKey = 'prepare' | 'implement' | 'gate' | 'review' | 'accept'

/**
 * How a stage is drawn. `attention` is where a task waiting for a decision
 * stopped; `halted` is where a rejected or cancelled one ended.
 */
export type StageState = 'done' | 'current' | 'attention' | 'halted' | 'todo' | 'skipped'

/** One stage of the progress bar; `bounces` counts how often it sent the work back this cycle. */
export type StageView = { key: StageKey; label: string; state: StageState; bounces: number }

const STAGES: readonly { key: StageKey; label: string }[] = [
  { key: 'prepare', label: '准备' },
  { key: 'implement', label: '实现' },
  { key: 'gate', label: '闸门' },
  { key: 'review', label: '审查' },
  { key: 'accept', label: '验收' },
]

const STATUS_STAGE: Partial<Record<TaskStatus, StageKey>> = {
  preparing: 'prepare',
  implementing: 'implement',
  waiting: 'implement',
  gating: 'gate',
  reviewing: 'review',
  awaiting_acceptance: 'accept',
}

const KIND_STAGE: Record<TaskStep['kind'], StageKey> = {
  prepare: 'prepare',
  implement: 'implement',
  gate: 'gate',
  review: 'review',
  decision: 'accept',
}

/** The stage a finished step hands the task to, following the lifecycle table. */
const stageAfter = (step: TaskStep, reviewed: boolean): StageKey => {
  switch (step.kind) {
    case 'prepare':
      return step.status === 'passed' ? 'implement' : 'prepare'
    case 'implement':
      return step.status === 'passed' ? 'gate' : 'implement'
    case 'gate':
      if (step.status === 'passed') return reviewed ? 'review' : 'accept'
      // A failed gate with a result was fed back to the worker; one that could not run stopped there.
      return step.status === 'failed' && step.gate !== undefined ? 'implement' : 'gate'
    case 'review':
      if (step.status !== 'passed') return 'review'
      return step.review?.verdict === 'request_changes' ? 'implement' : 'accept'
    case 'decision':
      return 'accept'
  }
}

/**
 * Where a task that is not moving stopped, judged from its current cycle. A task
 * waiting for a decision names its reason; anything else is read off the last
 * step that is not a decision. Null for a final task that did nothing this cycle.
 */
export function stoppedStage(task: TaskRecord, steps: readonly TaskStep[]): StageKey | null {
  const last = steps.findLast((step) => step.cycle === task.cycle && step.kind !== 'decision')
  const reviewed = task.reviewer !== null
  if (task.status === 'needs_attention') {
    const reason = task.attention?.reason
    if (reason === 'gate_exhausted') return 'gate'
    if (reason === 'review_exhausted' || reason === 'review_unusable') return 'review'
    if (last === undefined) return task.worktree === null ? 'prepare' : 'implement'
    return last.status === 'running' ? KIND_STAGE[last.kind] : stageAfter(last, reviewed)
  }
  if (last === undefined) return null
  // A final task ended at its last step, unless that step had already handed it to acceptance.
  if (last.status === 'passed' && stageAfter(last, reviewed) === 'accept') return 'accept'
  return KIND_STAGE[last.kind]
}

/** Lays a task out on the five-stage bar: what is behind it, where it is, what is ahead. */
export function taskStages(task: TaskRecord, steps: readonly TaskStep[]): StageView[] {
  const reviewed = task.reviewer !== null
  const cycleSteps = steps.filter((step) => step.cycle === task.cycle)
  const bounces: Partial<Record<StageKey, number>> = {
    gate: cycleSteps.filter((step) => step.kind === 'gate' && step.gate !== undefined && !step.gate.passed).length,
    review: cycleSteps.filter((step) => step.kind === 'review' && step.review?.verdict === 'request_changes').length,
  }

  let pointer: StageKey | null = null
  let pointerState: StageState = 'todo'
  if (STATUS_STAGE[task.status] !== undefined) {
    pointer = STATUS_STAGE[task.status]!
    pointerState = 'current'
  } else if (task.status === 'needs_attention') {
    pointer = stoppedStage(task, steps)
    pointerState = 'attention'
  } else if (task.status === 'rejected' || task.status === 'cancelled') {
    pointer = stoppedStage(task, steps)
    pointerState = 'halted'
  }
  const pointerIndex = pointer === null ? -1 : STAGES.findIndex((stage) => stage.key === pointer)

  return STAGES.map((stage, index) => {
    const skipped = stage.key === 'review' && !reviewed
    let state: StageState
    if (skipped) state = 'skipped'
    else if (task.status === 'accepted') state = 'done'
    else if (pointerIndex === -1 || index > pointerIndex) state = 'todo'
    else if (index < pointerIndex) state = 'done'
    else state = pointerState
    return {
      key: stage.key,
      label: skipped ? '不审查' : stage.label,
      state,
      bounces: skipped ? 0 : bounces[stage.key] ?? 0,
    }
  })
}

// ── the timeline ────────────────────────────────────────────────────────────

/** How a step came out, worded for its kind. */
export function stepOutcome(step: TaskStep): { label: string; tone: Tone } {
  if (step.status === 'running') return { label: '进行中', tone: 'accent' }
  if (step.status === 'cancelled') return { label: '已取消', tone: 'dim' }
  switch (step.kind) {
    case 'gate':
      if (step.status === 'passed') return { label: '通过', tone: 'ok' }
      return step.gate === undefined ? { label: '出错', tone: 'err' } : { label: '未通过', tone: 'warn' }
    case 'review':
      if (step.status === 'failed') return { label: '出错', tone: 'err' }
      return step.review?.verdict === 'request_changes'
        ? { label: '要求修改', tone: 'warn' }
        : { label: '通过', tone: 'ok' }
    case 'implement':
      return step.status === 'passed' ? { label: '已交回', tone: 'dim' } : { label: '出错', tone: 'err' }
    case 'prepare':
      return step.status === 'passed' ? { label: '完成', tone: 'dim' } : { label: '失败', tone: 'err' }
    case 'decision':
      return step.status === 'passed' ? { label: '完成', tone: 'dim' } : { label: '没有成功', tone: 'err' }
  }
}

/** The step's kind as the timeline names it, with the reason for a worker turn. */
export const stepKindLabel = (step: TaskStep): string =>
  step.kind === 'implement' && step.purpose !== undefined
    ? `${STEP_KIND_LABELS.implement} · ${IMPLEMENT_PURPOSE_LABELS[step.purpose]}`
    : STEP_KIND_LABELS[step.kind]

/**
 * Age threshold for decisions without deferred application. Accept may wait for
 * lead quiescence, so age alone cannot prove a child accept orphaned.
 */
export const DECISION_STALE_MS = 30 * 60_000

/** The decision being carried out on a task right now, from its timeline. */
export function runningDecision(
  steps: readonly TaskStep[],
  now: number,
  task?: Pick<TaskRecord, 'parentTaskId'>,
): { action: TaskAction; by: string; note: string | null; startedAt: number; stale: boolean } | null {
  const step = steps.findLast((candidate) => candidate.kind === 'decision' && candidate.status === 'running')
  if (step?.decision === undefined) return null
  return {
    action: step.decision.action,
    by: step.decision.by,
    note: step.decision.note,
    startedAt: step.startedAt,
    stale: !(step.decision.action === 'accept' && task?.parentTaskId != null) && now - step.startedAt > DECISION_STALE_MS,
  }
}

/** The last decision's failure, while the task is still waiting for one. */
export function failedDecision(
  task: TaskRecord,
  steps: readonly TaskStep[],
): { action: TaskAction; by: string; message: string } | null {
  if (!isDecisionStatus(task.status)) return null
  const last = steps.at(-1)
  if (last?.kind !== 'decision' || last.status !== 'failed' || last.decision === undefined) return null
  return { action: last.decision.action, by: last.decision.by, message: last.error ?? last.summary }
}

/** How many gate findings a step shows before the rest are folded away. */
export const FINDINGS_SHOWN = 30

/** Gate findings with errors before warnings, otherwise in the gate's own order. */
export const sortedFindings = (findings: readonly GateFinding[]): GateFinding[] =>
  [...findings].sort((left, right) => (left.severity === 'error' ? 0 : 1) - (right.severity === 'error' ? 0 : 1))

const ISSUE_ORDER: Record<ReviewIssue['severity'], number> = { blocker: 0, major: 1, minor: 2 }

/** Review issues, the most serious first. */
export const sortedIssues = (issues: readonly ReviewIssue[]): ReviewIssue[] =>
  [...issues].sort((left, right) => ISSUE_ORDER[left.severity] - ISSUE_ORDER[right.severity])

/** Where a gate finding came from, worded as the CEO's report words it. */
export const findingSource = (finding: GateFinding): string => {
  switch (finding.source) {
    case 'protected':
      return '受保护文件'
    case 'scope':
      return '超出范围'
    case 'rule':
      return `规则 ${finding.id ?? '未标明'}`
    case 'command':
      return `命令 ${finding.id ?? '未标明'}`
  }
}

/** `file:line`, or the file alone, or null when a finding points nowhere. */
export const sourceLocation = (file: string | null, line: number | null): string | null =>
  file === null ? null : line === null ? file : `${file}:${line}`

/** A gate command's exit, in words. */
export const exitText = (command: GateCommandResult): string =>
  command.timedOut ? '超时' : command.exitCode === null ? '没有退出码' : `退出码 ${command.exitCode}`

// ── time ────────────────────────────────────────────────────────────────────

/** 「3 分钟前」, coarse on purpose; a date once it is a month old. */
export function relativeTime(ts: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - ts) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const date = new Date(ts)
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${date.getFullYear()} 年 ${day}`
}

/** How long a finished step took, to the second. */
export function formatDuration(ms: number): string {
  const elapsed = Math.max(0, ms)
  if (elapsed < 1_000) return '不到 1 秒'
  const seconds = Math.floor(elapsed / 1_000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds % 60} 秒`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分`
}

/** How long something has been running, to the minute: a ticking seconds count only adds tension. */
export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分`
}

// ── live updates ────────────────────────────────────────────────────────────

/**
 * Whether `incoming` should replace the stored record. Records only move
 * forward and every change stamps `updatedAt`, so the later stamp wins; at the
 * same instant a live event wins, because it was sent after any snapshot.
 */
export function shouldReplaceTask(current: TaskRecord | undefined, incoming: TaskRecord, live: boolean): boolean {
  if (current === undefined) return true
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt > current.updatedAt
  return live
}

// A step is opened, may be handed its session, and is closed once; it never goes back.
const stepProgress = (step: TaskStep): number => (step.endedAt !== null ? 2 : 0) + (step.sessionId !== null ? 1 : 0)

/** Applies one live `task.step`, keeping seq order; a copy older than the one held changes nothing. */
export function upsertStep(steps: readonly TaskStep[], step: TaskStep): readonly TaskStep[] {
  const index = steps.findIndex((candidate) => candidate.seq === step.seq)
  if (index === -1) return [...steps, step].sort((left, right) => left.seq - right.seq)
  if (stepProgress(step) < stepProgress(steps[index])) return steps
  return steps.map((candidate, position) => (position === index ? step : candidate))
}

/**
 * Folds a REST snapshot of a timeline into what live events already delivered:
 * a step the snapshot has not reached yet, or holds in an earlier state, keeps
 * its live version.
 */
export function mergeStepSnapshot(current: readonly TaskStep[] | undefined, snapshot: readonly TaskStep[]): TaskStep[] {
  const merged = new Map<number, TaskStep>()
  for (const step of snapshot) merged.set(step.seq, step)
  for (const step of current ?? []) {
    const fromSnapshot = merged.get(step.seq)
    if (fromSnapshot === undefined || stepProgress(step) > stepProgress(fromSnapshot)) merged.set(step.seq, step)
  }
  return [...merged.values()].sort((left, right) => left.seq - right.seq)
}

// ── the diff ────────────────────────────────────────────────────────────────

/** One rendered line of a file's diff. */
export type DiffLine = { kind: 'hunk' | 'add' | 'del' | 'context' | 'note'; text: string }

/** One file's part of a unified diff. */
export type DiffFile = {
  path: string
  /** Path before this change, or null when the file was added. */
  oldPath: string | null
  /** Path after this change, or null when the file was deleted. */
  newPath: string | null
  change: 'added' | 'deleted' | 'modified'
  binary: boolean
  /** Only the mode changed; there are no lines to show. */
  modeOnly: boolean
  additions: number
  deletions: number
  lines: DiffLine[]
}

/** A diff with more changed or context lines than this opens as a file list first. */
export const LARGE_DIFF_LINES = 1_500

/** A diff touching more files than this opens as a file list first. */
export const LARGE_DIFF_FILES = 30

const SIMPLE_ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 }

// git quotes a path with unusual bytes C-style; an octal escape is one raw byte of the UTF-8 name.
const unquote = (quoted: string): string => {
  const encoder = new TextEncoder()
  const bytes: number[] = []
  let index = 0
  while (index < quoted.length) {
    const slash = quoted.indexOf('\\', index)
    const end = slash === -1 ? quoted.length : slash
    if (end > index) bytes.push(...encoder.encode(quoted.slice(index, end)))
    if (slash === -1) break
    const octal = /^[0-7]{3}/u.exec(quoted.slice(slash + 1, slash + 4))
    const escaped = SIMPLE_ESCAPES[quoted[slash + 1] ?? '']
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8) & 0xff)
      index = slash + 4
    } else if (escaped !== undefined) {
      bytes.push(escaped)
      index = slash + 2
    } else {
      bytes.push(92)
      index = slash + 1
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

// `--- a/x` / `+++ b/x`: git appends a tab after a name containing a space.
const markerPath = (line: string): string | null => {
  let raw = line.slice(4)
  if (raw.endsWith('\t')) raw = raw.slice(0, -1)
  if (raw === '/dev/null') return null
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) raw = unquote(raw.slice(1, -1))
  return raw.startsWith('a/') || raw.startsWith('b/') ? raw.slice(2) : raw
}

const quotedPath = (raw: string): string => {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return unquote(raw.slice(1, -1))
  return raw
}

const stripDiffPrefix = (path: string): string =>
  path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path

// Git quotes any header path that needs an unambiguous separator, so plain paths split at ` b/`.
const headerPaths = (rest: string): { oldPath: string; newPath: string } => {
  const quoted = /^"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"$/u.exec(rest)
  if (quoted !== null) {
    return { oldPath: stripDiffPrefix(unquote(quoted[1])), newPath: stripDiffPrefix(unquote(quoted[2])) }
  }
  const split = rest.indexOf(' b/', 2)
  if (split === -1) {
    const path = stripDiffPrefix(rest)
    return { oldPath: path, newPath: path }
  }
  return {
    oldPath: stripDiffPrefix(rest.slice(0, split)),
    newPath: stripDiffPrefix(rest.slice(split + 1)),
  }
}

/** Splits a `git diff` into one part per file, counting added and removed lines. */
export function splitDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let file: DiffFile | null = null
  let inHunks = false
  let inBinary = false

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = headerPaths(line.slice(11))
      file = {
        path: newPath,
        oldPath,
        newPath,
        change: 'modified',
        binary: false,
        modeOnly: false,
        additions: 0,
        deletions: 0,
        lines: [],
      }
      files.push(file)
      inHunks = false
      inBinary = false
      continue
    }
    if (file === null) continue
    if (inBinary) continue
    if (line.startsWith('@@')) {
      inHunks = true
      file.lines.push({ kind: 'hunk', text: line })
      continue
    }
    if (!inHunks) {
      if (line.startsWith('new file mode')) file.change = 'added'
      else if (line.startsWith('deleted file mode')) file.change = 'deleted'
      else if (line.startsWith('old mode') || line.startsWith('new mode')) file.modeOnly = true
      else if (line.startsWith('rename from ')) {
        file.oldPath = quotedPath(line.slice('rename from '.length))
        file.path = file.newPath ?? file.oldPath ?? file.path
      } else if (line.startsWith('rename to ')) {
        file.newPath = quotedPath(line.slice('rename to '.length))
        file.path = file.newPath ?? file.oldPath ?? file.path
      } else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
        file.binary = true
        inBinary = line.startsWith('GIT binary patch')
      } else if (line.startsWith('--- ')) {
        file.oldPath = markerPath(line)
        file.path = file.newPath ?? file.oldPath ?? file.path
      } else if (line.startsWith('+++ ')) {
        file.newPath = markerPath(line)
        file.path = file.newPath ?? file.oldPath ?? file.path
      }
      continue
    }
    if (line.startsWith('+')) {
      file.additions += 1
      file.lines.push({ kind: 'add', text: line.slice(1) })
    } else if (line.startsWith('-')) {
      file.deletions += 1
      file.lines.push({ kind: 'del', text: line.slice(1) })
    } else if (line.startsWith('\\')) {
      file.lines.push({ kind: 'note', text: line.slice(1).trim() })
    } else {
      file.lines.push({ kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line })
    }
  }

  for (const part of files) {
    if (part.lines.length > 0 || part.binary) part.modeOnly = false
  }
  return files
}

/** Files, added and removed lines across a whole diff. */
export function diffTotals(files: readonly DiffFile[]): { files: number; additions: number; deletions: number } {
  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  }
}

/** Whether a diff is big enough to open as a file list rather than in full. */
export const isLargeDiff = (files: readonly DiffFile[]): boolean =>
  files.length > LARGE_DIFF_FILES || files.reduce((sum, file) => sum + file.lines.length, 0) > LARGE_DIFF_LINES
