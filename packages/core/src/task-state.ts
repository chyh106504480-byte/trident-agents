import { TridentError } from '@trident/protocol'
import type { ImplementPurpose, TaskAttentionReason, TaskRecord, TaskStatus } from '@trident/protocol'

/** Everything that moves a task. */
export type TaskSignal =
  | { type: 'start' }
  | { type: 'prepared'; baseRef: string; branch: string; worktree: string }
  | { type: 'worker_done' }
  | { type: 'wait' }
  | { type: 'resume' }
  | { type: 'quota_wait'; purpose: ImplementPurpose | null }
  | { type: 'quota_resume' }
  | { type: 'gate_passed' }
  | { type: 'gate_failed'; message: string }
  | { type: 'review_approved' }
  | { type: 'review_changes'; message: string }
  | { type: 'stopped'; reason: TaskAttentionReason; message: string }
  | { type: 'accept' }
  | { type: 'revise'; retryStage?: NonNullable<TaskRecord['reviewStage']> }
  | { type: 'rebase_failed'; message: string }
  | { type: 'reject' }
  | { type: 'cancel' }

/** The statuses after which a task cannot move again. */
export const FINAL_STATUSES: readonly TaskStatus[] = ['accepted', 'rejected', 'cancelled']

/** The statuses in which a process is working on a task. */
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['preparing', 'implementing', 'gating', 'reviewing']

/** The statuses waiting for a task decision. */
export const DECISION_STATUSES: readonly TaskStatus[] = ['awaiting_acceptance', 'needs_attention']

/** Statuses that no longer require work from a lead. */
export const SETTLED_STATUSES: readonly TaskStatus[] = [...DECISION_STATUSES, ...FINAL_STATUSES]

const invalidTransition = (task: TaskRecord, signal: TaskSignal): never => {
  throw new TridentError(
    'invalid_transition',
    `任务当前状态是 ${task.status}，不能处理信号 ${signal.type}`,
  )
}

/** Review session failures eligible for a fresh reviewer turn. */
export function isReviewAgentFailure(reason: TaskAttentionReason | undefined): boolean {
  return reason === 'agent_error' || reason === 'turn_timeout' || reason === 'stalled'
}

/** Applies one lifecycle signal without modifying the input task. */
export function applySignal(task: TaskRecord, signal: TaskSignal, now: number): TaskRecord {
  let patch: Partial<TaskRecord>

  if (signal.type === 'cancel') {
    if (FINAL_STATUSES.includes(task.status)) return invalidTransition(task, signal)
    patch = { status: 'cancelled' }
  } else if (task.status === 'queued' && signal.type === 'start') {
    patch = task.worktree === null
      ? { status: 'preparing' }
      : { status: 'implementing', attempt: 1 }
  } else if (task.status === 'preparing' && signal.type === 'prepared') {
    patch = {
      status: 'implementing',
      baseRef: signal.baseRef,
      branch: signal.branch,
      worktree: signal.worktree,
      attempt: 1,
    }
  } else if (task.status === 'implementing' && signal.type === 'worker_done') {
    patch = { status: 'gating' }
  } else if (task.status === 'implementing' && signal.type === 'wait' && task.mode === 'lead') {
    patch = { status: 'waiting' }
  } else if (task.status === 'waiting' && signal.type === 'resume' && task.mode === 'lead') {
    patch = { status: 'implementing', attempt: task.attempt + 1 }
  } else if (task.status === 'waiting' && signal.type === 'worker_done' && task.mode === 'lead') {
    patch = { status: 'gating' }
  } else if (
    (task.status === 'implementing' || task.status === 'reviewing')
    && signal.type === 'quota_wait'
  ) {
    patch = {
      status: 'quota_wait',
      quotaResume: {
        status: task.status,
        reviewStage: task.status === 'reviewing' ? task.reviewStage ?? 'peer' : null,
        purpose: task.status === 'implementing' ? signal.purpose : null,
        waits: (task.quotaResume?.waits ?? 0) + 1,
      },
    }
  } else if (task.status === 'quota_wait' && signal.type === 'quota_resume' && task.quotaResume) {
    patch = { status: task.quotaResume.status, reviewStage: task.quotaResume.reviewStage }
  } else if (task.status === 'gating' && signal.type === 'gate_passed') {
    patch = task.reviewer === null
      ? { status: 'awaiting_acceptance' }
      : { status: 'reviewing', reviewStage: 'peer', reviewRound: task.reviewRound + 1 }
  } else if (task.status === 'gating' && signal.type === 'gate_failed') {
    patch = task.repairs < task.limits.maxRepairs
      ? { status: 'implementing', repairs: task.repairs + 1, attempt: task.attempt + 1 }
      : {
          status: 'needs_attention',
          attention: { reason: 'gate_exhausted', message: signal.message },
        }
  } else if (task.status === 'reviewing' && signal.type === 'review_approved') {
    patch = (task.reviewStage ?? 'peer') === 'peer' && task.finalReviewer != null
      ? { status: 'reviewing', reviewStage: 'final' }
      : { status: 'awaiting_acceptance' }
  } else if (task.status === 'reviewing' && signal.type === 'review_changes') {
    patch = task.reviewRound < task.limits.maxReviewRounds
      ? { status: 'implementing', attempt: task.attempt + 1, repairs: 0 }
      : {
          status: 'needs_attention',
          attention: { reason: 'review_exhausted', message: signal.message },
        }
  } else if (
    signal.type === 'stopped'
    && (task.status === 'queued' || ACTIVE_STATUSES.includes(task.status) || task.status === 'waiting' || task.status === 'quota_wait')
  ) {
    patch = {
      status: 'needs_attention',
      attention: { reason: signal.reason, message: signal.message },
    }
  } else if (task.status === 'awaiting_acceptance' && signal.type === 'accept') {
    patch = { status: 'accepted' }
  } else if (
    (task.status === 'awaiting_acceptance' || task.status === 'needs_attention')
    && signal.type === 'revise'
  ) {
    const stage = signal.retryStage
    if (stage && (task.status !== 'needs_attention' || !isReviewAgentFailure(task.attention?.reason)
      || !task.reviewer || (stage === 'final' && !task.finalReviewer))) return invalidTransition(task, signal)
    patch = {
      status: stage ? 'reviewing' : 'queued',
      reviewStage: stage ?? null,
      cycle: task.cycle + 1,
      attempt: 0,
      repairs: 0,
      reviewRound: stage ? 1 : 0,
      attention: null,
    }
  } else if (
    DECISION_STATUSES.includes(task.status)
    && signal.type === 'rebase_failed'
    && task.mode !== 'lead'
    && task.parentTaskId == null
  ) {
    patch = {
      status: 'needs_attention',
      attention: { reason: 'interrupted', message: signal.message },
    }
  } else if (
    (task.status === 'awaiting_acceptance' || task.status === 'needs_attention')
    && signal.type === 'reject'
  ) {
    patch = { status: 'rejected' }
  } else {
    return invalidTransition(task, signal)
  }

  const status = patch.status ?? task.status
  return {
    ...task,
    ...patch,
    reviewStage: status === 'reviewing' ? patch.reviewStage ?? task.reviewStage ?? 'peer' : null,
    attention: status === 'needs_attention' ? patch.attention ?? task.attention : null,
    updatedAt: now,
    endedAt: FINAL_STATUSES.includes(status) ? now : null,
  }
}
