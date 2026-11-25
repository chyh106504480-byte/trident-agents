import type { StoredEvent, TaskDetail, TaskRecord, TaskStatus, TaskStep } from '@trident/protocol'
import { isActiveStatus, isFinalStatus, type StageView } from '../task-board.js'

/** Pill colour family; each maps to a studio token in studio.css. */
export type PillTone = 'run' | 'review' | 'done' | 'back' | 'bad' | 'quiet'

/**
 * How a hub task status reads on a card. Everything still moving is 「进行中」 (the stage
 * line below says where); only `awaiting_acceptance` is 「待验收」. `rejected` is the
 * boss saying no, `needs_attention` is the hub stopping and asking.
 */
export const taskPill = (status: TaskStatus): { label: string; tone: PillTone } => {
  switch (status) {
    case 'queued':
      return { label: '排队中', tone: 'quiet' }
    case 'preparing':
    case 'implementing':
    case 'gating':
    case 'reviewing':
      return { label: '进行中', tone: 'run' }
    case 'waiting':
      return { label: '等子任务', tone: 'run' }
    case 'quota_wait':
      return { label: '等额度', tone: 'quiet' }
    case 'awaiting_acceptance':
      return { label: '待验收', tone: 'review' }
    case 'needs_attention':
      return { label: '需要决定', tone: 'bad' }
    case 'accepted':
      return { label: '已验收', tone: 'done' }
    case 'rejected':
      return { label: '已拒绝', tone: 'back' }
    case 'cancelled':
      return { label: '已取消', tone: 'quiet' }
  }
}

/** Tasks that involve an employee: the one doing the work or the one who handed it out. */
export const tasksForAgent = (tasks: readonly TaskRecord[], agentId: string): TaskRecord[] =>
  tasks.filter((t) => t.parentTaskId == null).filter((t) => t.assignee === agentId || t.createdBy === agentId)

/** Whether a task is waiting for the boss to accept it. */
export const isAwaitingAcceptance = (task: Pick<TaskRecord, 'status'>): boolean => task.status === 'awaiting_acceptance'

/**
 * Who is "waiting on the boss" for a task: the member who handed it out (the CEO reports
 * upward), or the assignee when the boss created it himself.
 */
export const waitingAgent = (task: Pick<TaskRecord, 'createdBy' | 'assignee'>): string =>
  task.createdBy === 'owner' ? task.assignee : task.createdBy

/** Number of tasks awaiting acceptance per employee, by {@link waitingAgent}. */
export const awaitingByAgent = (tasks: readonly TaskRecord[]): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const t of tasks) {
    if (t.parentTaskId != null || !isAwaitingAcceptance(t)) continue
    const who = waitingAgent(t)
    counts[who] = (counts[who] ?? 0) + 1
  }
  return counts
}

/** 「已用 14 分钟」: time spent so far, or in total once the task ended. */
export const elapsedText = (task: Pick<TaskRecord, 'createdAt' | 'endedAt' | 'status'>, now: number): string => {
  const end = isFinalStatus(task.status) && task.endedAt !== null ? task.endedAt : now
  const minutes = Math.max(0, Math.floor((end - task.createdAt) / 60_000))
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}`
  return `${Math.floor(hours / 24)} 天`
}

/** What the bar shows: a measured fraction of the five stages, or nothing measurable yet. */
export type TaskProgress = { mode: 'determinate'; fraction: number; stage: string } | { mode: 'indeterminate'; stage: string }

/**
 * The hub reports stages, not percentages, so the bar is stage-granular: finished stages
 * plus half of the current one, over the stages that apply (a skipped review is not counted).
 * Without the timeline there is nothing true to draw, so a moving task shows an indeterminate
 * bar and a still one an empty bar.
 */
export const taskProgress = (task: Pick<TaskRecord, 'status'>, stages: readonly StageView[] | null): TaskProgress => {
  if (task.status === 'waiting') return { mode: 'indeterminate', stage: '等子任务' }
  if (task.status === 'accepted') return { mode: 'determinate', fraction: 1, stage: '全部完成' }
  const counted = stages?.filter((s) => s.state !== 'skipped') ?? []
  if (counted.length === 0) {
    return isActiveStatus(task.status)
      ? { mode: 'indeterminate', stage: '' }
      : { mode: 'determinate', fraction: 0, stage: '' }
  }
  const done = counted.filter((s) => s.state === 'done').length
  const current = counted.find((s) => s.state === 'current' || s.state === 'attention' || s.state === 'halted')
  const fraction = Math.min(1, (done + (current?.state === 'current' ? 0.5 : 0)) / counted.length)
  return { mode: 'determinate', fraction, stage: current ? current.label : '' }
}

/**
 * Files the task actually changed: what the latest gate run saw in the worktree, else the
 * worker's own report. The task's `files` are permissions (globs), not changes, so they
 * are never listed.
 */
export const changedFiles = (steps: readonly TaskStep[]): string[] => {
  const gate = steps.findLast((s) => s.gate !== undefined)
  if (gate?.gate) return [...gate.gate.changedFiles]
  const report = steps.findLast((s) => s.report !== undefined)
  return report?.report ? [...report.report.filesChanged] : []
}

/** The first few files plus how many are left over. */
export const visibleFiles = (files: readonly string[], max = 4): { shown: string[]; more: number } => ({
  shown: files.slice(0, max),
  more: Math.max(0, files.length - max),
})

/**
 * Which decisions the hub accepts for a task in this status (task-state.ts): accept only from
 * awaiting; revise and reject from awaiting or stopped; cancel while the task is still moving.
 * Nothing is allowed once it is final.
 */
export const canDecide = (
  task: Pick<TaskRecord, 'status' | 'ending'>,
): { accept: boolean; revise: boolean; reject: boolean; cancel: boolean } => {
  if (task.ending) return { accept: false, revise: false, reject: false, cancel: false }
  const waiting = task.status === 'awaiting_acceptance' || task.status === 'needs_attention'
  return {
    accept: task.status === 'awaiting_acceptance',
    revise: waiting,
    reject: waiting,
    cancel: task.status === 'queued' || isActiveStatus(task.status),
  }
}

/** Awaiting acceptance demands a note on revise; a stopped task does not. */
export const reviseNeedsNote = (task: Pick<TaskRecord, 'status'>): boolean => task.status === 'awaiting_acceptance'

// ── files tab ───────────────────────────────────────────────────────────────

/** A file a conversation touched through an edit/delete/move tool call. */
export type TouchedFile = { path: string; op: 'edit' | 'delete' | 'move'; count: number }

const pathKeys = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'new_path', 'newPath', 'destination']
const fileOps: Record<string, TouchedFile['op']> = { edit: 'edit', delete: 'delete', move: 'move' }

const pathsIn = (input: unknown): string[] => {
  if (typeof input !== 'object' || input === null) return []
  const out: string[] = []
  for (const key of pathKeys) {
    const v = (input as Record<string, unknown>)[key]
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  return out
}

/** Make an absolute path relative to the session's directory when it lives under it. */
export const relativePath = (path: string, cwd: string): string => {
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`
  return cwd && path.startsWith(base) ? path.slice(base.length) : path
}

/**
 * Files a conversation changed, newest touch first, deduplicated. Only tool calls the agent
 * itself labelled edit/delete/move count and only when their input names a path — a runtime
 * that reports no paths (Codex's file_change) simply yields nothing rather than a guess.
 */
export const touchedFiles = (events: readonly StoredEvent[], cwd: string): TouchedFile[] => {
  const calls = new Map<string, { op: TouchedFile['op']; paths: string[]; failed: boolean; at: number }>()
  events.forEach((event, index) => {
    if (event.kind === 'tool.call') {
      const op = fileOps[event.toolKind]
      if (!op) return
      calls.set(event.toolCallId, { op, paths: pathsIn(event.input), failed: event.status === 'failed', at: index })
    } else if (event.kind === 'tool.update') {
      const call = calls.get(event.toolCallId)
      if (!call) return
      call.failed = event.status === 'failed'
      call.at = index
    }
  })
  const files = new Map<string, TouchedFile & { at: number }>()
  for (const call of calls.values()) {
    if (call.failed) continue
    for (const raw of call.paths) {
      const path = relativePath(raw, cwd)
      const existing = files.get(path)
      files.set(path, { path, op: call.op, count: (existing?.count ?? 0) + 1, at: Math.max(existing?.at ?? 0, call.at) })
    }
  }
  return [...files.values()].sort((a, b) => b.at - a.at).map(({ path, op, count }) => ({ path, op, count }))
}

// ── info panel ──────────────────────────────────────────────────────────────

/** 12345 → 「12.3 K」; small numbers stay whole. */
export const formatTokens = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} K`
  return String(Math.round(n))
}

/** Tags worth showing: user-facing ones only, hub bookkeeping (task:*, worker, reviewer, archived) stays out. */
export const visibleTags = (tags: readonly string[]): string[] =>
  tags.filter((t) => !t.startsWith('task:') && t !== 'worker' && t !== 'reviewer' && t !== 'archived').map((t) => (t === 'pinned' ? '已固定' : t))

/** Local midnight today, for 「今日用量」. */
export const startOfToday = (now: number): number => {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** The newest `usage` report of a session, if the runtime sends one with a context size. */
export const latestContextUsage = (events: readonly StoredEvent[]): { used: number; max: number } | null => {
  const e = events.findLast((x) => x.kind === 'usage' && x.used !== null && x.max !== null)
  return e && e.kind === 'usage' && e.used !== null && e.max !== null && e.max > 0 ? { used: e.used, max: e.max } : null
}

/** 2026/10/10 14:05 in local time. */
export const formatDateTime = (ts: number): string => {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Lead detail derived only from REST records; absent children mean an older response, not an empty tree. */
export const leadDetail = (task: TaskRecord, subtasks?: TaskDetail['subtasks']) => {
  if (task.mode !== 'lead') return null
  return {
    children: subtasks?.map((child) => ({
      id: child.id,
      title: child.title,
      assignee: child.assignee,
      status: child.status,
      cycle: child.cycle,
      attempt: child.attempt,
      pending: child.status === 'awaiting_acceptance' && (task.acceptIntents ?? []).some((intent) => intent.taskId === child.id),
    })) ?? null,
    final: subtasks?.filter((child) => isFinalStatus(child.status)).length ?? null,
    total: subtasks?.length ?? null,
    pending: task.acceptIntents ?? [],
    conflicts: task.integrationConflicts ?? [],
    ending: task.ending ?? null,
    budget: task.treeTurns === undefined ? null : `${task.treeTurns} / ${task.limits.maxTreeTurns ?? '未提供上限'}`,
  }
}
