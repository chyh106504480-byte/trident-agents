import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { ImplementPurpose, TaskAttentionReason, TaskRecord, TaskStatus } from '@trident/protocol'
import {
  ACTIVE_STATUSES,
  applySignal,
  DECISION_STATUSES,
  FINAL_STATUSES,
  SETTLED_STATUSES,
} from './task-state.js'
import type { TaskSignal } from './task-state.js'

const ALL_STATUSES: readonly TaskStatus[] = [
  'queued',
  'preparing',
  'implementing',
  'gating',
  'reviewing',
  'waiting',
  'quota_wait',
  'awaiting_acceptance',
  'needs_attention',
  'accepted',
  'rejected',
  'cancelled',
]

const SAMPLE_SIGNALS: readonly TaskSignal[] = [
  { type: 'start' },
  { type: 'prepared', baseRef: 'abc1234', branch: 'trident/tsk_1', worktree: '/tmp/wt' },
  { type: 'worker_done' },
  { type: 'wait' },
  { type: 'resume' },
  { type: 'quota_wait', purpose: 'first' },
  { type: 'quota_resume' },
  { type: 'gate_passed' },
  { type: 'gate_failed', message: 'gate error' },
  { type: 'review_approved' },
  { type: 'review_changes', message: 'needs changes' },
  { type: 'stopped', reason: 'interrupted', message: 'stopped by hub' },
  { type: 'accept' },
  { type: 'revise' },
  { type: 'rebase_failed', message: 'rebase conflict' },
  { type: 'reject' },
  { type: 'cancel' },
]

const makeTask = (patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'tsk_test000001',
  title: 'Test task',
  brief: 'Verify task state transitions',
  project: '/project',
  files: ['packages/core/src/task-state.ts'],
  tier: 'core',
  model: null,
  assignee: 'codex',
  reviewer: 'claude',
  finalReviewer: null,
  reviewStage: null,
  createdBy: 'claude',
  status: 'queued',
  attention: null,
  limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
  cycle: 1,
  attempt: 0,
  repairs: 0,
  reviewRound: 0,
  baseRef: null,
  branch: null,
  worktree: null,
  workerSessionId: null,
  usage: { tokens: 0, turns: 0 },
  createdAt: 10,
  updatedAt: 10,
  endedAt: null,
  ...patch,
})

const assertInvalidTransition = (task: TaskRecord, signal: TaskSignal, now = 999): void => {
  const before = structuredClone(task)
  assert.throws(
    () => applySignal(task, signal, now),
    (error: unknown) => {
      assert.ok(error instanceof TridentError)
      assert.equal(error.code, 'invalid_transition')
      assert.equal(error.message, `任务当前状态是 ${task.status}，不能处理信号 ${signal.type}`)
      return true
    },
  )
  assert.deepEqual(task, before)
}

describe('status group constants', () => {
  it('exports the exact FINAL_STATUSES list', () => {
    assert.deepEqual(FINAL_STATUSES, ['accepted', 'rejected', 'cancelled'])
  })

  it('exports the exact ACTIVE_STATUSES list', () => {
    assert.deepEqual(ACTIVE_STATUSES, ['preparing', 'implementing', 'gating', 'reviewing'])
  })

  it('exports the exact DECISION_STATUSES list', () => {
    assert.deepEqual(DECISION_STATUSES, ['awaiting_acceptance', 'needs_attention'])
  })

  it('exports SETTLED_STATUSES as DECISION_STATUSES followed by FINAL_STATUSES', () => {
    assert.deepEqual(SETTLED_STATUSES, [
      'awaiting_acceptance',
      'needs_attention',
      'accepted',
      'rejected',
      'cancelled',
    ])
    assert.deepEqual(SETTLED_STATUSES, [...DECISION_STATUSES, ...FINAL_STATUSES])
  })

  it('excludes queued, waiting, and quota_wait from all four status groups', () => {
    for (const status of ['queued', 'waiting', 'quota_wait'] as const) {
      assert.equal(FINAL_STATUSES.includes(status), false)
      assert.equal(ACTIVE_STATUSES.includes(status), false)
      assert.equal(DECISION_STATUSES.includes(status), false)
      assert.equal(SETTLED_STATUSES.includes(status), false)
    }
    const covered = new Set<TaskStatus>([
      ...ACTIVE_STATUSES,
      ...SETTLED_STATUSES,
      'queued',
      'waiting',
      'quota_wait',
    ])
    assert.equal(covered.size, ALL_STATUSES.length)
  })
})

describe('immutability and common fields', () => {
  it('returns a new TaskRecord without mutating the input task', () => {
    const task = makeTask({
      status: 'implementing',
      attempt: 1,
      attention: { reason: 'stalled', message: 'stale attention' },
      reviewStage: 'peer',
      quotaResume: { status: 'implementing', reviewStage: null, purpose: 'first', waits: 1 },
    })
    const snapshot = structuredClone(task)
    const next = applySignal(task, { type: 'worker_done' }, 500)

    assert.notEqual(next, task)
    assert.deepEqual(task, snapshot)
    assert.equal(next.status, 'gating')
  })

  it('sets updatedAt to now, endedAt to now for final statuses, and endedAt to null otherwise', () => {
    const nonFinal = applySignal(makeTask({ status: 'queued', endedAt: 42 }), { type: 'start' }, 100)
    assert.equal(nonFinal.createdAt, 10)
    assert.equal(nonFinal.updatedAt, 100)
    assert.equal(nonFinal.endedAt, null)

    const accepted = applySignal(makeTask({ status: 'awaiting_acceptance' }), { type: 'accept' }, 200)
    assert.equal(accepted.updatedAt, 200)
    assert.equal(accepted.endedAt, 200)

    const rejected = applySignal(makeTask({ status: 'needs_attention' }), { type: 'reject' }, 300)
    assert.equal(rejected.updatedAt, 300)
    assert.equal(rejected.endedAt, 300)

    const cancelled = applySignal(makeTask({ status: 'implementing' }), { type: 'cancel' }, 400)
    assert.equal(cancelled.updatedAt, 400)
    assert.equal(cancelled.endedAt, 400)
  })

  it('clears reviewStage outside reviewing and clears attention outside needs_attention', () => {
    const fromReview = applySignal(
      makeTask({
        status: 'reviewing',
        reviewStage: 'final',
        attention: { reason: 'agent_error', message: 'stale' },
      }),
      { type: 'review_approved' },
      120,
    )
    assert.equal(fromReview.status, 'awaiting_acceptance')
    assert.equal(fromReview.reviewStage, null)
    assert.equal(fromReview.attention, null)

    const revised = applySignal(
      makeTask({
        status: 'needs_attention',
        reviewStage: 'peer',
        attention: { reason: 'gate_exhausted', message: 'failed' },
      }),
      { type: 'revise' },
      130,
    )
    assert.equal(revised.status, 'queued')
    assert.equal(revised.reviewStage, null)
    assert.equal(revised.attention, null)
  })
})

describe('start from queued', () => {
  it('moves to preparing without changing attempt when worktree is null', () => {
    const task = makeTask({ status: 'queued', worktree: null, attempt: 0 })
    const next = applySignal(task, { type: 'start' }, 20)
    assert.equal(next.status, 'preparing')
    assert.equal(next.attempt, 0)
    assert.equal(next.worktree, null)
    assert.equal(next.endedAt, null)
  })

  it('moves directly to implementing with attempt 1 when worktree is non-null', () => {
    const task = makeTask({
      status: 'queued',
      baseRef: 'main',
      branch: 'trident/tsk_test000001',
      worktree: '/tmp/wt',
      attempt: 0,
      cycle: 2,
    })
    const next = applySignal(task, { type: 'start' }, 25)
    assert.equal(next.status, 'implementing')
    assert.equal(next.attempt, 1)
    assert.equal(next.cycle, 2)
    assert.equal(next.worktree, '/tmp/wt')
    assert.equal(next.endedAt, null)
  })
})

describe('prepared from preparing', () => {
  it('moves to implementing and sets baseRef, branch, worktree, and attempt 1', () => {
    const task = makeTask({ status: 'preparing', attempt: 0 })
    const next = applySignal(
      task,
      { type: 'prepared', baseRef: 'deadbeef', branch: 'task/branch', worktree: '/wt/path' },
      30,
    )
    assert.equal(next.status, 'implementing')
    assert.equal(next.baseRef, 'deadbeef')
    assert.equal(next.branch, 'task/branch')
    assert.equal(next.worktree, '/wt/path')
    assert.equal(next.attempt, 1)
    assert.equal(next.updatedAt, 30)
    assert.equal(next.endedAt, null)
  })
})

describe('worker_done', () => {
  it('moves from implementing to gating for solo, undefined, and lead modes', () => {
    for (const mode of [undefined, 'solo', 'lead'] as const) {
      const task = makeTask({ status: 'implementing', mode, attempt: 1 })
      const next = applySignal(task, { type: 'worker_done' }, 40)
      assert.equal(next.status, 'gating')
      assert.equal(next.attempt, 1)
    }
  })

  it('moves from waiting to gating when mode is lead', () => {
    const task = makeTask({ status: 'waiting', mode: 'lead', attempt: 2 })
    const next = applySignal(task, { type: 'worker_done' }, 45)
    assert.equal(next.status, 'gating')
    assert.equal(next.attempt, 2)
  })

  it('throws invalid_transition from waiting when mode is not lead', () => {
    assertInvalidTransition(makeTask({ status: 'waiting', mode: 'solo' }), { type: 'worker_done' })
    assertInvalidTransition(makeTask({ status: 'waiting', mode: undefined }), { type: 'worker_done' })
  })
})

describe('wait and resume (lead-only)', () => {
  it('moves lead task from implementing to waiting on wait', () => {
    const task = makeTask({ status: 'implementing', mode: 'lead', attempt: 1 })
    const next = applySignal(task, { type: 'wait' }, 50)
    assert.equal(next.status, 'waiting')
    assert.equal(next.attempt, 1)
    assert.equal(next.updatedAt, 50)
    assert.equal(next.endedAt, null)
  })

  it('rejects wait from implementing when mode is solo or undefined', () => {
    assertInvalidTransition(makeTask({ status: 'implementing', mode: 'solo' }), { type: 'wait' })
    assertInvalidTransition(makeTask({ status: 'implementing', mode: undefined }), { type: 'wait' })
  })

  it('moves lead task from waiting to implementing and increments attempt on resume', () => {
    const task = makeTask({ status: 'waiting', mode: 'lead', attempt: 2, endedAt: 9 })
    const next = applySignal(task, { type: 'resume' }, 55)
    assert.equal(next.status, 'implementing')
    assert.equal(next.attempt, 3)
    assert.equal(next.endedAt, null)
    assert.equal(next.updatedAt, 55)
  })

  it('rejects resume from waiting when mode is not lead', () => {
    assertInvalidTransition(makeTask({ status: 'waiting', mode: 'solo' }), { type: 'resume' })
    assertInvalidTransition(makeTask({ status: 'waiting', mode: undefined }), { type: 'resume' })
  })
})

describe('quota_wait and quota_resume', () => {
  it('saves quotaResume from implementing with purpose and incremented waits', () => {
    for (const purpose of ['first', 'repair', 'rework', 'revise', 'resume', null] as (ImplementPurpose | null)[]) {
      const firstWait = applySignal(
        makeTask({ status: 'implementing', attempt: 2, reviewStage: 'peer' }),
        { type: 'quota_wait', purpose },
        60,
      )
      assert.equal(firstWait.status, 'quota_wait')
      assert.equal(firstWait.reviewStage, null)
      assert.deepEqual(firstWait.quotaResume, {
        status: 'implementing',
        reviewStage: null,
        purpose,
        waits: 1,
      })

      const secondWait = applySignal(
        makeTask({
          status: 'implementing',
          quotaResume: { status: 'implementing', reviewStage: null, purpose, waits: 1 },
        }),
        { type: 'quota_wait', purpose },
        61,
      )
      assert.deepEqual(secondWait.quotaResume, {
        status: 'implementing',
        reviewStage: null,
        purpose,
        waits: 2,
      })
    }
  })

  it('saves quotaResume from reviewing with reviewStage (defaulting to peer) and null purpose', () => {
    const peerWait = applySignal(
      makeTask({ status: 'reviewing', reviewStage: 'peer', reviewRound: 1 }),
      { type: 'quota_wait', purpose: 'first' },
      70,
    )
    assert.equal(peerWait.status, 'quota_wait')
    assert.equal(peerWait.reviewStage, null)
    assert.deepEqual(peerWait.quotaResume, {
      status: 'reviewing',
      reviewStage: 'peer',
      purpose: null,
      waits: 1,
    })

    const finalWait = applySignal(
      makeTask({
        status: 'reviewing',
        reviewStage: 'final',
        quotaResume: { status: 'reviewing', reviewStage: 'final', purpose: null, waits: 1 },
      }),
      { type: 'quota_wait', purpose: null },
      71,
    )
    assert.equal(finalWait.status, 'quota_wait')
    assert.equal(finalWait.reviewStage, null)
    assert.deepEqual(finalWait.quotaResume, {
      status: 'reviewing',
      reviewStage: 'final',
      purpose: null,
      waits: 2,
    })

    const legacyWait = applySignal(
      makeTask({ status: 'reviewing', reviewStage: null }),
      { type: 'quota_wait', purpose: null },
      72,
    )
    assert.deepEqual(legacyWait.quotaResume, {
      status: 'reviewing',
      reviewStage: 'peer',
      purpose: null,
      waits: 1,
    })
  })

  it('restores status and reviewStage on quota_resume while retaining quotaResume and counters', () => {
    const implementingWait = makeTask({
      status: 'quota_wait',
      reviewStage: null,
      cycle: 2,
      attempt: 3,
      repairs: 1,
      reviewRound: 1,
      quotaResume: { status: 'implementing', reviewStage: null, purpose: 'repair', waits: 2 },
    })
    const resumedImpl = applySignal(implementingWait, { type: 'quota_resume' }, 80)
    assert.equal(resumedImpl.status, 'implementing')
    assert.equal(resumedImpl.reviewStage, null)
    assert.deepEqual(resumedImpl.quotaResume, implementingWait.quotaResume)
    assert.equal(resumedImpl.cycle, 2)
    assert.equal(resumedImpl.attempt, 3)
    assert.equal(resumedImpl.repairs, 1)
    assert.equal(resumedImpl.reviewRound, 1)

    const reviewingWait = makeTask({
      status: 'quota_wait',
      reviewStage: null,
      cycle: 1,
      attempt: 2,
      repairs: 0,
      reviewRound: 2,
      quotaResume: { status: 'reviewing', reviewStage: 'final', purpose: null, waits: 1 },
    })
    const resumedReview = applySignal(reviewingWait, { type: 'quota_resume' }, 81)
    assert.equal(resumedReview.status, 'reviewing')
    assert.equal(resumedReview.reviewStage, 'final')
    assert.deepEqual(resumedReview.quotaResume, reviewingWait.quotaResume)
    assert.equal(resumedReview.cycle, 1)
    assert.equal(resumedReview.attempt, 2)
    assert.equal(resumedReview.repairs, 0)
    assert.equal(resumedReview.reviewRound, 2)
  })

  it('throws invalid_transition on quota_resume without quotaResume', () => {
    assertInvalidTransition(makeTask({ status: 'quota_wait', quotaResume: undefined }), { type: 'quota_resume' })
  })

  it('rejects quota_wait outside implementing/reviewing and quota_resume outside quota_wait', () => {
    for (const status of ALL_STATUSES) {
      if (status !== 'implementing' && status !== 'reviewing') {
        assertInvalidTransition(makeTask({ status }), { type: 'quota_wait', purpose: null })
      }
      if (status !== 'quota_wait') {
        assertInvalidTransition(
          makeTask({
            status,
            quotaResume: { status: 'implementing', reviewStage: null, purpose: 'first', waits: 1 },
          }),
          { type: 'quota_resume' },
        )
      }
    }
  })
})

describe('gate_passed and gate_failed from gating', () => {
  it('moves to awaiting_acceptance with null reviewStage when reviewer is null', () => {
    const task = makeTask({ status: 'gating', reviewer: null, reviewRound: 0 })
    const next = applySignal(task, { type: 'gate_passed' }, 90)
    assert.equal(next.status, 'awaiting_acceptance')
    assert.equal(next.reviewStage, null)
    assert.equal(next.reviewRound, 0)
  })

  it('moves to reviewing at peer stage and increments reviewRound when reviewer is present', () => {
    const task = makeTask({ status: 'gating', reviewer: 'claude', reviewRound: 1 })
    const next = applySignal(task, { type: 'gate_passed' }, 91)
    assert.equal(next.status, 'reviewing')
    assert.equal(next.reviewStage, 'peer')
    assert.equal(next.reviewRound, 2)
  })

  it('returns to implementing and increments repairs and attempt when repairs < maxRepairs', () => {
    const task = makeTask({
      status: 'gating',
      repairs: 1,
      attempt: 2,
      limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
    })
    const next = applySignal(task, { type: 'gate_failed', message: 'lint error' }, 92)
    assert.equal(next.status, 'implementing')
    assert.equal(next.repairs, 2)
    assert.equal(next.attempt, 3)
    assert.equal(next.attention, null)
  })

  it('moves to needs_attention with gate_exhausted when repairs >= maxRepairs', () => {
    for (const repairs of [2, 3]) {
      const task = makeTask({
        status: 'gating',
        repairs,
        attempt: 3,
        limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
      })
      const next = applySignal(task, { type: 'gate_failed', message: 'tests failed' }, 93)
      assert.equal(next.status, 'needs_attention')
      assert.deepEqual(next.attention, { reason: 'gate_exhausted', message: 'tests failed' })
      assert.equal(next.repairs, repairs)
      assert.equal(next.attempt, 3)
      assert.equal(next.endedAt, null)
    }
  })
})

describe('review_approved and review_changes from reviewing', () => {
  it('advances from peer stage (or null/undefined stage) to final stage when finalReviewer is set without incrementing reviewRound', () => {
    for (const reviewStage of ['peer', null, undefined] as const) {
      const task = makeTask({
        status: 'reviewing',
        reviewStage,
        reviewRound: 1,
        finalReviewer: 'dsh',
      })
      const next = applySignal(task, { type: 'review_approved' }, 100)
      assert.equal(next.status, 'reviewing')
      assert.equal(next.reviewStage, 'final')
      assert.equal(next.reviewRound, 1)
    }
  })

  it('moves from peer stage to awaiting_acceptance when finalReviewer is null or undefined', () => {
    for (const finalReviewer of [null, undefined] as const) {
      const task = makeTask({
        status: 'reviewing',
        reviewStage: 'peer',
        reviewRound: 1,
        finalReviewer,
      })
      const next = applySignal(task, { type: 'review_approved' }, 101)
      assert.equal(next.status, 'awaiting_acceptance')
      assert.equal(next.reviewStage, null)
      assert.equal(next.reviewRound, 1)
    }
  })

  it('moves from final stage to awaiting_acceptance even when finalReviewer is set', () => {
    const task = makeTask({
      status: 'reviewing',
      reviewStage: 'final',
      reviewRound: 1,
      finalReviewer: 'dsh',
    })
    const next = applySignal(task, { type: 'review_approved' }, 102)
    assert.equal(next.status, 'awaiting_acceptance')
    assert.equal(next.reviewStage, null)
    assert.equal(next.reviewRound, 1)
  })

  it('returns to implementing with incremented attempt, reset repairs, and null reviewStage when reviewRound < maxReviewRounds', () => {
    const task = makeTask({
      status: 'reviewing',
      reviewStage: 'final',
      reviewRound: 1,
      repairs: 2,
      attempt: 4,
      limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
    })
    const next = applySignal(task, { type: 'review_changes', message: 'fix edge case' }, 103)
    assert.equal(next.status, 'implementing')
    assert.equal(next.attempt, 5)
    assert.equal(next.repairs, 0)
    assert.equal(next.reviewRound, 1)
    assert.equal(next.reviewStage, null)
    assert.equal(next.attention, null)
  })

  it('moves to needs_attention with review_exhausted and null reviewStage when reviewRound >= maxReviewRounds', () => {
    for (const reviewRound of [2, 3]) {
      const task = makeTask({
        status: 'reviewing',
        reviewStage: 'peer',
        reviewRound,
        repairs: 1,
        attempt: 5,
        limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
      })
      const next = applySignal(task, { type: 'review_changes', message: 'still broken' }, 104)
      assert.equal(next.status, 'needs_attention')
      assert.deepEqual(next.attention, { reason: 'review_exhausted', message: 'still broken' })
      assert.equal(next.reviewStage, null)
      assert.equal(next.attempt, 5)
      assert.equal(next.endedAt, null)
    }
  })
})

describe('stopped', () => {
  it('moves queued, active, waiting, and quota_wait tasks to needs_attention with reason and message', () => {
    const validCases: { status: TaskStatus; reason: TaskAttentionReason }[] = [
      { status: 'queued', reason: 'interrupted' },
      { status: 'preparing', reason: 'setup_failed' },
      { status: 'implementing', reason: 'agent_error' },
      { status: 'gating', reason: 'stalled' },
      { status: 'reviewing', reason: 'review_unusable' },
      { status: 'waiting', reason: 'budget' },
      { status: 'quota_wait', reason: 'turn_timeout' },
    ]

    for (const { status, reason } of validCases) {
      const task = makeTask({
        status,
        reviewStage: status === 'reviewing' ? 'final' : null,
      })
      const next = applySignal(task, { type: 'stopped', reason, message: `stopped from ${status}` }, 110)
      assert.equal(next.status, 'needs_attention')
      assert.deepEqual(next.attention, { reason, message: `stopped from ${status}` })
      assert.equal(next.reviewStage, null)
      assert.equal(next.endedAt, null)
      assert.equal(next.updatedAt, 110)
    }
  })

  it('throws invalid_transition from decision and final statuses', () => {
    for (const status of SETTLED_STATUSES) {
      assertInvalidTransition(makeTask({ status }), {
        type: 'stopped',
        reason: 'interrupted',
        message: 'cannot stop settled task',
      })
    }
  })
})

describe('decisions (accept, revise, rebase_failed, reject, cancel)', () => {
  it('accepts from awaiting_acceptance and rejects accept from all other statuses', () => {
    const accepted = applySignal(
      makeTask({ status: 'awaiting_acceptance', attention: { reason: 'interrupted', message: 'stale' } }),
      { type: 'accept' },
      120,
    )
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.endedAt, 120)
    assert.equal(accepted.updatedAt, 120)
    assert.equal(accepted.attention, null)
    assert.equal(accepted.reviewStage, null)

    for (const status of ALL_STATUSES) {
      if (status !== 'awaiting_acceptance') {
        assertInvalidTransition(makeTask({ status }), { type: 'accept' })
      }
    }
  })

  it('revises from awaiting_acceptance and needs_attention, resetting cycle counters', () => {
    for (const status of DECISION_STATUSES) {
      const task = makeTask({
        status,
        cycle: 2,
        attempt: 4,
        repairs: 2,
        reviewRound: 1,
        attention: status === 'needs_attention' ? { reason: 'review_exhausted', message: 'nope' } : null,
        endedAt: 99,
      })
      const revised = applySignal(task, { type: 'revise' }, 130)
      assert.equal(revised.status, 'queued')
      assert.equal(revised.cycle, 3)
      assert.equal(revised.attempt, 0)
      assert.equal(revised.repairs, 0)
      assert.equal(revised.reviewRound, 0)
      assert.equal(revised.attention, null)
      assert.equal(revised.reviewStage, null)
      assert.equal(revised.endedAt, null)
      assert.equal(revised.updatedAt, 130)
    }
  })

  it('starts a review-only revise at the failed stage with a fresh cycle and lifetime usage intact', () => {
    for (const stage of ['peer', 'final'] as const) {
      for (const reason of ['agent_error', 'turn_timeout', 'stalled'] as const) {
        const task = makeTask({ status: 'needs_attention', attention: { reason, message: 'session failed' },
          finalReviewer: 'codex', cycle: 2, attempt: 3, repairs: 1, reviewRound: 2, treeTurns: 8,
          usage: { tokens: 54, turns: 7 }, turnAllowance: 9 })
        const next = applySignal(task, { type: 'revise', retryStage: stage }, 999)
        assert.deepEqual(next, { ...task, status: 'reviewing', attention: null, reviewStage: stage,
          cycle: 3, attempt: 0, repairs: 0, reviewRound: 1, updatedAt: 999 })
      }
    }
    for (const reason of ['budget', 'review_exhausted', 'review_unusable', 'interrupted'] as const) {
      assertInvalidTransition(makeTask({ status: 'needs_attention', attention: { reason, message: 'stop' } }),
        { type: 'revise', retryStage: 'peer' })
    }
    assertInvalidTransition(makeTask({ status: 'awaiting_acceptance' }), { type: 'revise', retryStage: 'peer' })
  })

  it('handles rebase_failed for solo root tasks in DECISION_STATUSES', () => {
    for (const status of DECISION_STATUSES) {
      for (const mode of [undefined, 'solo'] as const) {
        for (const parentTaskId of [undefined, null] as const) {
          const task = makeTask({
            status,
            mode,
            parentTaskId,
            cycle: 2,
            attempt: 3,
            repairs: 1,
            reviewRound: 2,
            worktree: '/tmp/wt',
            baseRef: 'old-ref',
            branch: 'trident/tsk_test000001',
          })
          const next = applySignal(task, { type: 'rebase_failed', message: 'merge conflict' }, 140)
          assert.equal(next.status, 'needs_attention')
          assert.deepEqual(next.attention, { reason: 'interrupted', message: 'merge conflict' })
          assert.equal(next.cycle, 2)
          assert.equal(next.attempt, 3)
          assert.equal(next.repairs, 1)
          assert.equal(next.reviewRound, 2)
          assert.equal(next.worktree, '/tmp/wt')
          assert.equal(next.baseRef, 'old-ref')
          assert.equal(next.branch, 'trident/tsk_test000001')
          assert.equal(next.endedAt, null)
          assert.equal(next.updatedAt, 140)
        }
      }
    }
  })

  it('rejects rebase_failed for lead tasks, sub-tasks, and non-decision statuses', () => {
    for (const status of DECISION_STATUSES) {
      assertInvalidTransition(makeTask({ status, mode: 'lead' }), {
        type: 'rebase_failed',
        message: 'lead cannot rebase',
      })
      assertInvalidTransition(makeTask({ status, mode: 'solo', parentTaskId: 'tsk_parent0001' }), {
        type: 'rebase_failed',
        message: 'subtask cannot rebase',
      })
    }

    for (const status of ALL_STATUSES) {
      if (!DECISION_STATUSES.includes(status)) {
        assertInvalidTransition(makeTask({ status, mode: 'solo', parentTaskId: null }), {
          type: 'rebase_failed',
          message: 'bad status',
        })
      }
    }
  })

  it('rejects from awaiting_acceptance and needs_attention, clearing attention and setting endedAt', () => {
    for (const status of DECISION_STATUSES) {
      const task = makeTask({
        status,
        attention: status === 'needs_attention' ? { reason: 'agent_error', message: 'crashed' } : null,
      })
      const rejected = applySignal(task, { type: 'reject' }, 150)
      assert.equal(rejected.status, 'rejected')
      assert.equal(rejected.attention, null)
      assert.equal(rejected.reviewStage, null)
      assert.equal(rejected.endedAt, 150)
      assert.equal(rejected.updatedAt, 150)
    }
  })

  it('cancels from every non-final status and rejects cancel from final statuses', () => {
    for (const status of ALL_STATUSES) {
      const task = makeTask({
        status,
        reviewStage: status === 'reviewing' ? 'peer' : null,
        attention: status === 'needs_attention' ? { reason: 'budget', message: 'out of budget' } : null,
      })
      if (FINAL_STATUSES.includes(status)) {
        assertInvalidTransition(task, { type: 'cancel' })
      } else {
        const cancelled = applySignal(task, { type: 'cancel' }, 160)
        assert.equal(cancelled.status, 'cancelled')
        assert.equal(cancelled.attention, null)
        assert.equal(cancelled.reviewStage, null)
        assert.equal(cancelled.endedAt, 160)
        assert.equal(cancelled.updatedAt, 160)
      }
    }
  })
})

describe('invalid transition matrix and error format', () => {
  it('throws TridentError invalid_transition with the expected Chinese message for every disallowed (status, signal) pair on solo tasks', () => {
    const allowedOnSolo = new Map<TaskStatus, Set<TaskSignal['type']>>([
      ['queued', new Set(['start', 'stopped', 'cancel'])],
      ['preparing', new Set(['prepared', 'stopped', 'cancel'])],
      ['implementing', new Set(['worker_done', 'quota_wait', 'stopped', 'cancel'])],
      ['gating', new Set(['gate_passed', 'gate_failed', 'stopped', 'cancel'])],
      ['reviewing', new Set(['quota_wait', 'review_approved', 'review_changes', 'stopped', 'cancel'])],
      ['waiting', new Set(['stopped', 'cancel'])],
      ['quota_wait', new Set(['quota_resume', 'stopped', 'cancel'])],
      ['awaiting_acceptance', new Set(['accept', 'revise', 'rebase_failed', 'reject', 'cancel'])],
      ['needs_attention', new Set(['revise', 'rebase_failed', 'reject', 'cancel'])],
      ['accepted', new Set()],
      ['rejected', new Set()],
      ['cancelled', new Set()],
    ])

    for (const status of ALL_STATUSES) {
      const allowed = allowedOnSolo.get(status)
      assert.ok(allowed, `missing allowed set for ${status}`)
      for (const signal of SAMPLE_SIGNALS) {
        if (allowed.has(signal.type)) continue
        const task = makeTask({
          status,
          mode: 'solo',
          parentTaskId: null,
          quotaResume: status === 'quota_wait'
            ? { status: 'implementing', reviewStage: null, purpose: 'first', waits: 1 }
            : undefined,
        })
        assertInvalidTransition(task, signal)
      }
    }
  })

  it('supports a full multi-cycle lifecycle through peer/final review, revise, and accept', () => {
    let task = makeTask({ finalReviewer: 'dsh' })
    task = applySignal(task, { type: 'start' }, 1)
    assert.equal(task.status, 'preparing')
    task = applySignal(task, { type: 'prepared', baseRef: 'base1', branch: 'b1', worktree: '/wt1' }, 2)
    assert.equal(task.status, 'implementing')
    assert.equal(task.attempt, 1)
    task = applySignal(task, { type: 'worker_done' }, 3)
    assert.equal(task.status, 'gating')
    task = applySignal(task, { type: 'gate_failed', message: 'gate 1' }, 4)
    assert.equal(task.status, 'implementing')
    assert.equal(task.repairs, 1)
    assert.equal(task.attempt, 2)
    task = applySignal(task, { type: 'worker_done' }, 5)
    task = applySignal(task, { type: 'gate_passed' }, 6)
    assert.equal(task.status, 'reviewing')
    assert.equal(task.reviewStage, 'peer')
    assert.equal(task.reviewRound, 1)
    task = applySignal(task, { type: 'review_approved' }, 7)
    assert.equal(task.status, 'reviewing')
    assert.equal(task.reviewStage, 'final')
    assert.equal(task.reviewRound, 1)
    task = applySignal(task, { type: 'review_changes', message: 'polish' }, 8)
    assert.equal(task.status, 'implementing')
    assert.equal(task.repairs, 0)
    assert.equal(task.attempt, 3)
    task = applySignal(task, { type: 'worker_done' }, 9)
    task = applySignal(task, { type: 'gate_passed' }, 10)
    assert.equal(task.reviewRound, 2)
    task = applySignal(task, { type: 'review_approved' }, 11)
    task = applySignal(task, { type: 'review_approved' }, 12)
    assert.equal(task.status, 'awaiting_acceptance')
    task = applySignal(task, { type: 'revise' }, 13)
    assert.equal(task.status, 'queued')
    assert.equal(task.cycle, 2)
    assert.equal(task.attempt, 0)
    assert.equal(task.repairs, 0)
    assert.equal(task.reviewRound, 0)
    task = applySignal(task, { type: 'start' }, 14)
    assert.equal(task.status, 'implementing')
    assert.equal(task.attempt, 1)
    task = applySignal(task, { type: 'worker_done' }, 15)
    task = applySignal(task, { type: 'gate_passed' }, 16)
    task = applySignal(task, { type: 'review_approved' }, 17)
    task = applySignal(task, { type: 'review_approved' }, 18)
    task = applySignal(task, { type: 'accept' }, 19)
    assert.equal(task.status, 'accepted')
    assert.equal(task.endedAt, 19)
    assert.equal(task.cycle, 2)
  })
})
