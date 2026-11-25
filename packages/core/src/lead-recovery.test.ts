import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { TridentError } from '@trident/protocol'
import { nextStart } from './org.js'
import { createTaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import type { TaskSupervisor } from './task-supervisor.js'
import {
  makeTask,
  taskGate,
  deepSeekSchedule,
  makeStep,
  freshTaskStore,
  workerReportReply,
  reviewReply,
  supervisorOrg,
  createSupervisorFixture,
  assignSupervisorTask,
  waitForTestPromise,
  closeSupervisorFixture,
  controlledScheduleTimers,
  git,
  gitFixture,
  testLogger,
  deferredTest,
  leadUpdate,
  leadTurns,
  leadGitFixture,
  seedLeadCleanup,
  taskInfoForTest,
  runningLeadChild,
} from './test-support.js'

describe('lead waiting termination and startup', () => {
  it('keeps waiting idle, uses resume FIFO capacity, and revokes readiness on child revise', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      const other = await assignSupervisorTask(f, { assignee: 'codex', title: '更早排队的独立任务' })
      f.fakeHub.finishPending()
      await turn(3)
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.store.get(parent.id)!.attempt, 1)
      assert.equal(f.store.get(other.id)!.status, 'implementing')
      const childPending = f.fakeHub.pending.findIndex((pending) => f.fakeHub.sessions.get(pending.sessionId)!.agentId === 'dsh')
      f.fakeHub.pending.unshift(...f.fakeHub.pending.splice(childPending, 1))
      f.fakeHub.finishPending()
      const ready = await leadUpdate(f, parent.id, (task) => task.status === 'waiting' && task.enqueueSeq! > other.enqueueSeq!)
      assert.equal(ready.attempt, 1)
      assert.equal(f.fakeHub.prompts.length, 3)
      await f.supervisor.decide(child.id, { action: 'revise', note: '再检查子任务' }, 'codex')
      await turn(4)
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.store.get(parent.id)!.treeTurns, 3)
      assert.equal(f.store.get(other.id)!.treeTurns, 1)
      f.fakeHub.finishPending()
      await leadUpdate(f, other.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      f.fakeHub.scripts.push({ kind: 'deferred' })
      f.fakeHub.finishPending()
      const resume = await turn(5)
      assert.equal(f.fakeHub.sessions.get(resume.sessionId)!.agentId, 'codex')
      assert.ok(f.store.get(parent.id)!.enqueueSeq! > ready.enqueueSeq!)
      assert.equal(f.store.get(parent.id)!.repairs, 0)
    } finally { await closeSupervisorFixture(f) }
  })

  it('refreshes parent amendments on repair/review/retry and restores the lead bridge in a new resume session', async () => {
    const gates = [taskGate({ passed: false }), taskGate({ passed: true })]
    const f = createSupervisorFixture(supervisorOrg({ review: false }), gates)
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'reply', reply: workerReportReply() },
        { kind: 'reply', reply: 'unusable' }, { kind: 'reply', reply: reviewReply('approve', '通过') }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', brief: '最初父约束' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh', review: true }, 'codex')
      f.fakeHub.finishPending()
      await turn(2)
      f.store.update({ ...f.store.get(parent.id)!, brief: '最新父约束' })
      f.store.appendStep(parent.id, makeStep({ kind: 'decision', status: 'passed', startedAt: 12,
        decision: { by: 'claude', action: 'revise', note: '后来的父修订' } }))
      f.store.appendStep(parent.id, makeStep({ kind: 'decision', status: 'passed', startedAt: 11,
        decision: { by: 'claude', action: 'revise', note: '较早的父修订' } }))
      const old = f.store.get(parent.id)!.workerSessionId!
      f.fakeHub.sessions.set(old, { ...f.fakeHub.sessions.get(old)!, status: 'closed' })
      f.fakeHub.finishPending()
      const resumed = await turn(6)
      for (const prompt of f.fakeHub.prompts.slice(2, 5)) {
        assert.match(prompt.text, /最新父约束/u)
        assert.ok(prompt.text.indexOf('较早的父修订') < prompt.text.indexOf('后来的父修订'))
      }
      const sessions = f.fakeHub.createCalls
      assert.ok(sessions.filter((call) => call.opts.access === 'read-only').every((call) => call.opts.hubTools === false && !call.opts.leadTaskId))
      const reopened = sessions.findLast((call) => call.opts.tags?.includes('worker') && call.agentId === 'codex')!
      assert.equal(reopened.opts.leadTaskId, parent.id)
      assert.equal(reopened.opts.hubTools, true)
      assert.match(resumed.text, /最新父约束/u)
      assert.equal(f.store.get(child.id)!.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(f) }
  })

  it('synthesizes the subtasks gate finding without a project rule or repair turn', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      f.store.update({ ...f.store.get(parent.id)!, status: 'gating', worktree: info.path, baseRef: info.baseRef, branch: info.branch })
      f.store.create(makeTask({ id: 'tsk_aaaabbbbcccc', project: f.project, parentTaskId: parent.id, status: 'needs_attention', reviewer: null }))
      // Dispatch an existing active record without startup's interrupted policy.
      const sentinel = await assignSupervisorTask(f, { assignee: 'dsh' })
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention' })
      f.supervisor.start()
      await leadUpdate(f, sentinel.id, (task) => task.status === 'awaiting_acceptance')
      f.store.update({ ...f.store.get(parent.id)!, status: 'gating' })
      await f.supervisor.decide(sentinel.id, { action: 'accept', apply: false }, null)
      await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
      const result = f.store.steps(parent.id).findLast((step) => step.kind === 'gate')!.gate!
      assert.deepEqual(result.findings.map((finding) => [finding.source, finding.id]), [['rule', 'subtasks']])
      assert.equal(f.store.get(parent.id)!.repairs, 0)
      assert.equal(f.fakeHub.prompts.filter((prompt) => f.fakeHub.sessions.get(prompt.sessionId)!.tags.includes(`task:${parent.id}`)).length, 0)
    } finally { await closeSupervisorFixture(f) }
  })

  it('keeps a failed quiescence proof quarantined through ending and completes the cascade after restart', async () => {
    let safe = true
    const f = createSupervisorFixture(supervisorOrg({ review: false }), [], undefined, undefined, undefined, undefined, async () => safe)
    const turn = leadTurns(f.fakeHub)
    let recovered: TaskSupervisor | undefined
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      safe = false
      f.fakeHub.finishPending()
      const held = await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
      assert.match(held.attention!.message, /worktree 已隔离/u)
      assert.equal(f.worktrees.snapshots.length, 0)
      await assert.rejects(f.supervisor.decide(parent.id, { action: 'cancel' }, null), { code: 'conflict' })
      assert.equal(f.store.get(parent.id)!.ending!.by, 'owner')
      assert.equal(f.worktrees.removed.length, 0)
      await f.supervisor.dispose()
      safe = true
      recovered = createTaskSupervisor({ hub: f.fakeHub.hub, tasks: f.store, worktrees: f.worktrees.manager,
        bus: f.bus, logger: testLogger(), quiescence: async () => safe })
      recovered.start()
      await leadUpdate(f, parent.id, (task) => task.status === 'cancelled')
      assert.equal(f.store.get(child.id)!.status, 'cancelled')
      assert.equal(f.worktrees.removed.at(-1)!.name, parent.id)
      assert.equal(f.fakeHub.prompts.length, 1)
    } finally { await recovered?.dispose(); await closeSupervisorFixture(f) }
  })

  for (const state of ['intent', 'before', 'after'] as const) {
    it(`recovers a deferred child ${state} without writing the project or applying twice`, async () => {
      const f = await leadGitFixture()
      let recovered: TaskSupervisor | undefined
      try {
        const tree = await runningLeadChild(f)
        await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
        await f.supervisor.dispose()
        const patch = await f.manager.diff(taskInfoForTest(tree.child))
        if (state !== 'intent') {
          const before = await f.manager.fingerprint(tree.parentPath)
          await f.manager.applyToProject(tree.parentPath, patch)
          const after = await f.manager.fingerprint(tree.parentPath)
          if (state === 'before') writeFileSync(join(tree.parentPath, 'a.txt'), '0\n')
          f.store.putJournal({ taskId: tree.child.id, parentTaskId: tree.parent.id, target: tree.parentPath, patch, before, after, phase: 'applying' })
        }
        let applied = 0
        const apply = f.manager.applyToProject.bind(f.manager)
        f.manager.applyToProject = async (target, patch) => { applied += 1; assert.equal(target, tree.parentPath); await apply(target, patch) }
        recovered = f.open()
        recovered.start()
        await leadUpdate(f, tree.child.id, (task) => task.status === 'accepted')
        assert.equal(applied, state === 'after' ? 0 : 1)
        assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
        assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
        assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
        assert.equal(f.store.journals().length, 0)
        assert.equal(f.store.get(tree.parent.id)!.acceptIntents!.length, 0)
        assert.equal(f.fakeHub.prompts.length, 3)
        const decision = f.store.steps(tree.child.id).findLast((step) => step.kind === 'decision')!
        assert.equal(decision.status, 'passed')
        assert.equal(decision.decision!.by, 'codex')
      } finally { await recovered?.dispose(); await f.close() }
    })
  }

  for (const crash of ['ending', 'child-removed', 'parent-removed'] as const) {
    it(`rolls a persisted ending cascade forward after ${crash}`, async () => {
      const f = await leadGitFixture()
      let recovered: TaskSupervisor | undefined
      try {
        const tree = await runningLeadChild(f)
        await f.supervisor.dispose()
        f.store.update({ ...f.store.get(tree.parent.id)!, ending: { action: 'reject', by: 'claude', note: '恢复结束' } })
        if (crash !== 'ending') {
          const patch = await f.manager.diff(taskInfoForTest(tree.child))
          writeFileSync(join(await f.manager.runDir(f.project, tree.child.id), 'final.patch'), patch)
          await seedLeadCleanup(f, f.store.get(tree.child.id)!, 'cancel', patch)
          await f.manager.remove(taskInfoForTest(tree.child))
        }
        if (crash === 'parent-removed') {
          f.store.transaction(() => {
            f.store.update({ ...f.store.get(tree.child.id)!, status: 'cancelled', worktree: null, branch: null })
            f.store.removeCleanup(tree.child.id)
          })
          const patch = await f.manager.diff(taskInfoForTest(tree.parent))
          writeFileSync(join(await f.manager.runDir(f.project, tree.parent.id), 'final.patch'), patch)
          await seedLeadCleanup(f, f.store.get(tree.parent.id)!, 'reject', patch)
          await f.manager.remove(taskInfoForTest(tree.parent))
        }
        recovered = f.open()
        recovered.start()
        const parent = await leadUpdate(f, tree.parent.id, (task) => task.status === 'rejected')
        assert.equal(parent.ending!.by, 'claude')
        assert.equal(f.store.get(tree.child.id)!.status, 'cancelled')
        assert.equal(existsSync(tree.parentPath), false)
        assert.equal(existsSync(tree.childPath), false)
        assert.equal(f.fakeHub.prompts.length, 3)
        assert.match(readFileSync(join(f.project, '.trident', 'runs', tree.child.id, 'final.patch'), 'utf8'), /child patch/u)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }
})

describe('lead durable owners and disposal', () => {
  it('does not lose the wakeup when a revised child settles before the current parent round returns', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.fakeHub.finishPending()
      await turn(3)
      await f.supervisor.decide(child.id, { action: 'revise', note: '并行修订' }, 'codex')
      await turn(4)
      const childIndex = f.fakeHub.pending.findIndex((pending) => pending.sessionId === f.store.get(child.id)!.workerSessionId)
      f.fakeHub.pending.unshift(...f.fakeHub.pending.splice(childIndex, 1))
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.store.get(parent.id)!.status, 'implementing')
      f.fakeHub.scripts.push({ kind: 'deferred' })
      f.fakeHub.finishPending()
      await turn(5)
      assert.equal(f.store.get(parent.id)!.attempt, 3)
      assert.equal(f.store.steps(parent.id).findLast((step) => step.kind === 'implement')!.purpose, 'resume')
    } finally { await closeSupervisorFixture(f) }
  })

  it('preserves batch refs before reconciliation and recovers final review while interrupting other active children', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const parentInfo = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      f.store.update({ ...f.store.get(parent.id)!, status: 'waiting', attempt: 1, worktree: parentInfo.path, branch: parentInfo.branch, baseRef: parentInfo.baseRef, treeTurns: 5 })
      const snapshot = await f.worktrees.manager.snapshot({ project: f.project, target: parentInfo.path, name: parent.id })
      const reviewId = 'tsk_111122223333'
      const interruptedId = 'tsk_444455556666'
      for (const id of [reviewId, interruptedId]) {
        const info = await f.worktrees.manager.createFromSnapshot({ snapshot, name: id, setup: [] })
        f.store.create(makeTask({ id, project: f.project, parentTaskId: parent.id, snapshotRef: snapshot.commit,
          worktree: info.path, branch: info.branch, baseRef: snapshot.commit, createdBy: 'codex', assignee: 'dsh',
          status: id === reviewId ? 'reviewing' : 'implementing', reviewer: 'codex', finalReviewer: 'dsh', attempt: 1, reviewRound: 1,
          reviewStage: id === reviewId ? 'final' : null }))
      }
      f.store.appendStep(reviewId, makeStep({ kind: 'review', stage: 'peer', status: 'passed', review: { verdict: 'approve', summary: '已通过 peer', issues: [] } }))
      f.store.appendStep(interruptedId, makeStep({ kind: 'implement', status: 'running' }))
      f.store.putBatch({ parentTaskId: parent.id, snapshot, childIds: [reviewId, interruptedId] })
      f.fakeHub.scripts.push({ kind: 'reply', reply: reviewReply('approve', '恢复终审通过') }, { kind: 'deferred' })
      f.supervisor.start()
      await turn(2)
      assert.equal(f.store.get(reviewId)!.status, 'awaiting_acceptance')
      assert.equal(f.store.get(interruptedId)!.attention!.reason, 'interrupted')
      assert.equal(f.store.get(parent.id)!.treeTurns, 7)
      assert.equal(f.store.batches().length, 1)
      assert.equal(f.worktrees.removedSnapshots.length, 0)
      assert.ok(f.worktrees.reconciled.some((entry) => entry.refs.includes(snapshot.ref) && entry.keep.includes(reviewId) && entry.keep.includes(interruptedId)))
      assert.equal(f.fakeHub.createCalls[0]!.opts.access, 'read-only')
      assert.equal(f.fakeHub.createCalls[0]!.opts.hubTools, false)
      assert.match(f.fakeHub.prompts[1]!.text, /恢复终审通过/u)
    } finally { await closeSupervisorFixture(f) }
  })

  it('retains a published batch and its child ownership across a store reopen', async () => {
    const { dir, store } = freshTaskStore()
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      const parent = makeTask({ id: 'tsk_0123456789ab', mode: 'lead', project: f.project })
      const child = makeTask({ id: 'tsk_abcdef012345', parentTaskId: parent.id, project: f.project, snapshotRef: 'b'.repeat(40) })
      const snapshot = { project: f.project, ref: 'refs/trident/snapshots/durable', commit: child.snapshotRef!, fingerprint: '["head","index","content"]' }
      store.transaction(() => { store.create(parent); store.create(child); store.putBatch({ parentTaskId: parent.id, snapshot, childIds: [child.id] }) })
      store.close()
      const reopened = createTaskStore({ dataDir: dir })
      try {
        assert.deepEqual(reopened.batches(), [{ parentTaskId: parent.id, snapshot, childIds: [child.id] }])
        assert.equal(reopened.get(child.id)!.snapshotRef, snapshot.commit)
      } finally { reopened.close() }
    } finally { store.close(); await closeSupervisorFixture(f) }
  })

  it('drains an already-started child apply on dispose and retains idle intent work for recovery', async () => {
    const entered = deferredTest()
    const release = deferredTest()
    const f = await leadGitFixture()
    const apply = f.manager.applyToProject.bind(f.manager)
    let disposed = false
    let disposal: Promise<void> | undefined
    f.manager.applyToProject = async (target, patch) => { entered.resolve(); await release.promise; await apply(target, patch) }
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      await waitForTestPromise(entered.promise, 'disposal apply barrier')
      disposal = f.supervisor.dispose().then(() => { disposed = true })
      await assert.rejects(f.supervisor.decide(tree.child.id, { action: 'accept' }, null), { code: 'cancelled' })
      assert.equal(disposed, false)
      assert.equal(existsSync(tree.parentPath), true)
      release.resolve()
      await disposal
      assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
      assert.equal(f.store.journals().length, 0)
      assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
    } finally { release.resolve(); await disposal; await f.close() }
  })
})

describe('lead publication failures and project boundaries', () => {
  it('rolls back a failed batch publication, releases only its unowned ref and leaves the parent stopped', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      let attempts = 0
      f.worktrees.manager.verifySnapshot = async () => { attempts += 1; throw new TridentError('conflict', 'injected snapshot failure') }
      f.fakeHub.finishPending()
      await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
      assert.equal(f.store.get(child.id)!.snapshotRef, null)
      assert.deepEqual(f.store.batches(), [])
      assert.equal(f.worktrees.removedSnapshots.length, 1)
      // An unrelated scheduler wake must not revive a failed parent boundary.
      const other = await assignSupervisorTask(f, { assignee: 'dsh' })
      await leadUpdate(f, other.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(attempts, 1)
      assert.equal(f.store.get(parent.id)!.status, 'needs_attention')
      assert.equal(f.store.get(child.id)!.status, 'queued')
    } finally { await closeSupervisorFixture(f) }
  })

  it('accepts an empty snapshot and requires literal authorization for protected child paths', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false,
      gate: { protectedFiles: ['contract.ts'], include: [], rules: [], commands: [] } }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', files: ['contract.ts'] })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh', files: ['contract.ts'] }, 'codex')
      f.worktrees.setPatch('')
      f.fakeHub.finishPending()
      await turn(2)
      assert.equal(f.store.get(child.id)!.baseRef, f.store.get(child.id)!.snapshotRef)
      assert.ok(f.store.get(child.id)!.snapshotRef)
      assert.equal(f.store.batches().length, 1)
    } finally { await closeSupervisorFixture(f) }
  })

  it('keeps simultaneous lead snapshots, targets and budgets separate across projects', async () => {
    const f = await leadGitFixture()
    const other = gitFixture()
    try {
      f.org.members.find((member) => member.agentId === 'codex')!.concurrency = 2
      for (const project of [f.project, other]) {
        writeFileSync(join(project, 'trident.org.json'), JSON.stringify(f.org))
        if (project === other) {
          writeFileSync(join(project, 'a.txt'), 'other project\n')
          writeFileSync(join(project, 'b.txt'), 'other project\n')
          git(project, ['add', '-A'])
          git(project, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'second project'])
        }
      }
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
      const a = await f.assign({ limits: { maxTreeTurns: 2 } })
      const b = await f.assign({ project: other, limits: { maxTreeTurns: 2 } })
      f.supervisor.start()
      await f.turn(2)
      const aPath = f.store.get(a.id)!.worktree!
      const bPath = f.store.get(b.id)!.worktree!
      writeFileSync(join(aPath, 'b.txt'), 'first lead content\n')
      writeFileSync(join(bPath, 'b.txt'), 'second lead content\n')
      const childA = await f.assign({ mode: 'solo', parentTaskId: a.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
      const childB = await f.assign({ project: other, mode: 'solo', parentTaskId: b.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
      await assert.rejects(f.assign({ project: other, mode: 'solo', parentTaskId: a.id, assignee: 'dsh', files: ['a.txt'] }, 'codex'), { code: 'bad_request' })
      f.fakeHub.finishPending()
      f.fakeHub.finishPending()
      await f.turn(3)
      const firstChild = f.store.get(childA.id)!.status === 'implementing' ? childA : childB
      const secondChild = firstChild.id === childA.id ? childB : childA
      assert.equal(readFileSync(join(f.store.get(firstChild.id)!.worktree!, 'b.txt'), 'utf8'), firstChild.project === f.project ? 'first lead content\n' : 'second lead content\n')
      f.fakeHub.scripts.push({ kind: 'deferred' })
      f.fakeHub.finishPending()
      await leadUpdate(f, secondChild.id, (task) => task.status === 'implementing')
      await f.turn(4)
      assert.notEqual(f.store.get(childA.id)!.snapshotRef, f.store.get(childB.id)!.snapshotRef)
      const batches = f.store.batches()
      assert.equal(batches.find((batch) => batch.parentTaskId === a.id)!.snapshot.project, f.project)
      assert.equal(batches.find((batch) => batch.parentTaskId === b.id)!.snapshot.project, other)
      assert.equal(f.store.get(a.id)!.treeTurns, 2)
      assert.equal(f.store.get(b.id)!.treeTurns, 2)
    } finally { await f.close() }
  })
})

describe('lead coordinator interrupted verification', () => {
  it('cancels verification on dispose, retains the intent and revalidates it once on restart', async () => {
    const entered = deferredTest()
    let first = true
    const f = await leadGitFixture({ gate: async (opts) => {
      if (opts.logPrefix === 'accept-verify' && first) {
        first = false
        entered.resolve()
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve()
          else opts.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      return taskGate({ passed: true })
    } })
    let recovered: TaskSupervisor | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      await waitForTestPromise(entered.promise, 'interrupted verification')
      await f.supervisor.dispose()
      assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), '0\n')
      assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
      assert.equal(f.store.get(tree.parent.id)!.acceptIntents!.length, 1)
      assert.equal(existsSync(join(f.project, '.trident', 'worktrees', `${tree.child.id}-verify`)), false)
      assert.equal(f.store.journals().length, 0)
      recovered = f.open()
      recovered.start()
      await leadUpdate(f, tree.child.id, (task) => task.status === 'accepted')
      assert.equal(f.gates.filter((gate) => gate.logPrefix === 'accept-verify').length, 2)
      assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
      assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
    } finally { await recovered?.dispose(); await f.close() }
  })

  it('clears a rejected child conflict so an all-final tree proceeds directly to gate', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.fakeHub.finishPending()
      await turn(3)
      f.store.update({ ...f.store.get(parent.id)!, integrationConflicts: [{ taskId: child.id, message: '旧冲突' }] })
      await f.supervisor.decide(child.id, { action: 'reject' }, 'codex')
      assert.deepEqual(f.store.get(parent.id)!.integrationConflicts, [])
      f.fakeHub.finishPending()
      await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.fakeHub.prompts.length, 3)
      assert.equal(f.store.get(child.id)!.status, 'rejected')
    } finally { await closeSupervisorFixture(f) }
  })
})

describe('lead schedule readiness report', () => {
  for (const phase of ['resume', 'gate'] as const) {
    it(`reports a held waiting-to-${phase} entry and dispatches only after its schedule opens`, async () => {
      const org = supervisorOrg({ review: false })
      org.members.find((member) => member.agentId === 'codex')!.schedule = deepSeekSchedule
      let clock = Date.parse('2026-10-05T02:00:00Z')
      const controlled = controlledScheduleTimers()
      const f = createSupervisorFixture(org, [], undefined, () => clock, undefined, controlled.setTimer)
      const turn = leadTurns(f.fakeHub)
      try {
        const parent = await assignSupervisorTask(f, { mode: 'lead' })
        const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
        f.store.update({ ...f.store.get(parent.id)!, status: 'waiting', worktree: info.path, branch: info.branch, baseRef: info.baseRef, attempt: 1 })
        f.store.create(makeTask({ id: 'tsk_121212121212', project: f.project, parentTaskId: parent.id,
          createdBy: 'codex', status: phase === 'resume' ? 'needs_attention' : 'cancelled', reviewer: null }))
        if (phase === 'resume') f.fakeHub.scripts.push({ kind: 'deferred' })
        f.supervisor.start()
        await waitForTestPromise(controlled.firstScheduled, 'held lead schedule')
        const report = await f.supervisor.report(parent.id)
        assert.match(report, phase === 'resume' ? /等待汇总/u : /等待闸门/u)
        assert.match(report, /codex.*UTC.*本地时间/u)
        assert.equal(f.fakeHub.prompts.length, 0)
        assert.equal(f.store.get(parent.id)!.status, 'waiting')
        // A queue pass can start immediately once the clock opens, leaving no timer to await.
        const timer = await waitForTestPromise(controlled.waitForLiveTimer(), 'live lead schedule timer')
        clock = nextStart(deepSeekSchedule, clock)
        timer.fn()
        if (phase === 'resume') {
          await turn(1)
          assert.equal(f.store.get(parent.id)!.attempt, 2)
          assert.equal(f.store.get(parent.id)!.treeTurns, 1)
        } else {
          await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
          assert.equal(f.fakeHub.prompts.length, 0)
          assert.equal(f.store.get(parent.id)!.attempt, 1)
          assert.equal(f.store.get(parent.id)!.treeTurns, 0)
        }
      } finally { await closeSupervisorFixture(f) }
    })
  }

  for (const phase of ['resume', 'gate'] as const) {
    it(`starts waiting-to-${phase} when a queue wakeup observes the schedule opening without a replacement timer`, async () => {
      const org = supervisorOrg({ review: false })
      org.members.find((member) => member.agentId === 'codex')!.schedule = deepSeekSchedule
      let clock = Date.parse('2026-10-05T02:00:00Z')
      const opensAt = nextStart(deepSeekSchedule, clock)
      const controlled = controlledScheduleTimers()
      const opened = deferredTest()
      let openOnCancel = false
      const setTimer = (fn: () => void, ms: number) => {
        const timer = controlled.setTimer(fn, ms)
        return { cancel: () => {
          timer.cancel()
          if (openOnCancel) {
            openOnCancel = false
            clock = opensAt
            opened.resolve()
          }
        } }
      }
      const f = createSupervisorFixture(org, [], undefined, () => clock, undefined, setTimer)
      const turn = leadTurns(f.fakeHub)
      try {
        const parent = await assignSupervisorTask(f, { mode: 'lead' })
        const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
        f.store.update({ ...f.store.get(parent.id)!, status: 'waiting', worktree: info.path, branch: info.branch, baseRef: info.baseRef, attempt: 1 })
        f.store.create(makeTask({ id: 'tsk_343434343434', project: f.project, parentTaskId: parent.id,
          createdBy: 'codex', status: phase === 'resume' ? 'needs_attention' : 'cancelled', reviewer: null }))
        f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
        f.supervisor.start()
        const stale = await waitForTestPromise(controlled.waitForLiveTimer(), 'closed lead schedule timer')
        assert.equal(f.store.get(parent.id)!.status, 'waiting')
        openOnCancel = true
        // Assignment kicks the queue and cancels its timer before the asynchronous org read.
        const independent = await assignSupervisorTask(f, { assignee: 'dsh', review: false })
        await waitForTestPromise(opened.promise, 'clock opening during schedule cancellation')
        assert.equal(stale.cancelled, true)
        if (phase === 'resume') {
          await turn(2)
          assert.equal(f.store.get(parent.id)!.status, 'implementing')
          assert.equal(f.store.get(parent.id)!.attempt, 2)
          assert.equal(f.store.get(parent.id)!.treeTurns, 1)
        } else {
          await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
          await turn(1)
          assert.equal(f.store.get(parent.id)!.treeTurns, 0)
          assert.equal(f.fakeHub.prompts.length, 1)
        }
        assert.equal(f.store.get(independent.id)!.status, 'implementing')
        assert.ok(controlled.timers.every((timer) => timer.cancelled))
      } finally { await closeSupervisorFixture(f) }
    })
  }

})

describe('lead preparation snapshot recovery', () => {
  it('preserves the published child base through interrupted preparation and ordinary revise', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention', worktree: info.path, branch: info.branch, baseRef: info.baseRef })
      const snapshot = await f.worktrees.manager.snapshot({ project: f.project, target: info.path, name: parent.id })
      const id = 'tsk_898989898989'
      const childInfo = await f.worktrees.manager.createFromSnapshot({ snapshot, name: id, setup: [] })
      f.store.create(makeTask({ id, project: f.project, parentTaskId: parent.id, snapshotRef: snapshot.commit, assignee: 'dsh',
        status: 'preparing', worktree: childInfo.path, branch: childInfo.branch, baseRef: snapshot.commit, reviewer: null, createdBy: 'codex' }))
      f.store.putBatch({ parentTaskId: parent.id, snapshot, childIds: [id] })
      f.supervisor.start()
      const interrupted = await leadUpdate(f, id, (task) => task.status === 'needs_attention')
      assert.equal(interrupted.worktree, null)
      assert.equal(interrupted.snapshotRef, snapshot.commit)
      assert.equal(interrupted.baseRef, snapshot.commit)
      await f.supervisor.decide(id, { action: 'revise' }, 'codex')
      const revised = await leadUpdate(f, id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(revised.baseRef, snapshot.commit)
      assert.equal(revised.snapshotRef, snapshot.commit)
      assert.equal(f.store.get(parent.id)!.status, 'needs_attention')
    } finally { await closeSupervisorFixture(f) }
  })
})

describe('lead cleanup evidence lifecycle', () => {
  it('writes a bound cleanup intent before source removal and deletes it only with final accounting', async () => {
    const f = await leadGitFixture()
    const remove = f.manager.remove.bind(f.manager)
    let childId = ''
    let observed = false
    f.manager.remove = async (info) => {
      if (info.name === childId) {
        const cleanup = f.store.cleanups().find((entry) => entry.taskId === childId)!
        assert.equal(cleanup.phase, 'removing')
        assert.deepEqual(cleanup.worktree, info)
        assert.equal(cleanup.action, 'accept')
        assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
        assert.equal(f.store.journals().find((entry) => entry.taskId === childId)!.phase, 'applied')
        const patch = readFileSync(join(f.project, '.trident', 'runs', childId, 'final.patch'), 'utf8')
        assert.equal(cleanup.patchHash, createHash('sha256').update(patch).digest('hex'))
        observed = true
      }
      await remove(info)
    }
    try {
      const tree = await runningLeadChild(f)
      childId = tree.child.id
      await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(observed, true)
      assert.deepEqual(f.store.cleanups(), [])
      assert.equal(f.store.get(childId)!.status, 'accepted')
    } finally { await f.close() }
  })

  it('quarantines a cleanup proof failure after apply and later recovers without repeating the apply', async () => {
    let blocked = false
    let childId = ''
    const f = await leadGitFixture({ quiescence: async (scope) => !(blocked && scope.taskId === childId) })
    let recovered: TaskSupervisor | undefined
    const apply = f.manager.applyToProject.bind(f.manager)
    let applications = 0
    f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch); blocked = true }
    try {
      const tree = await runningLeadChild(f)
      childId = tree.child.id
      await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      const held = await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention')
      assert.match(held.attention!.message, /worktree 已隔离/u)
      assert.equal(existsSync(tree.childPath), true)
      assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
      assert.equal(f.store.journals()[0]!.phase, 'applied')
      assert.deepEqual(f.store.cleanups(), [])
      await f.supervisor.dispose()
      blocked = false
      recovered = f.open()
      recovered.start()
      await leadUpdate(f, childId, (task) => task.status === 'accepted')
      assert.equal(applications, 1)
      assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
    } finally { await recovered?.dispose(); await f.close() }
  })
})

describe('lead cleanup decision recovery', () => {
  for (const parentEnding of [false, true]) {
    it(`preserves an already-started child reject across missing-directory recovery (parentEnding=${parentEnding})`, async () => {
      const f = await leadGitFixture()
      let recovered: TaskSupervisor | undefined
      try {
        const tree = await runningLeadChild(f)
        await f.supervisor.dispose()
        if (parentEnding) f.store.update({ ...f.store.get(tree.parent.id)!, ending: { action: 'cancel', by: 'owner', note: null } })
        const patch = await f.manager.diff(taskInfoForTest(tree.child))
        writeFileSync(join(await f.manager.runDir(f.project, tree.child.id), 'final.patch'), patch)
        await seedLeadCleanup(f, f.store.get(tree.child.id)!, 'reject', patch)
        await f.manager.remove(taskInfoForTest(tree.child))
        recovered = f.open()
        recovered.start()
        await leadUpdate(f, tree.child.id, (task) => task.status === 'rejected')
        if (parentEnding) await leadUpdate(f, tree.parent.id, (task) => task.status === 'cancelled')
        else assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
        const original = f.store.steps(tree.child.id).findLast((step) => step.decision?.action === 'reject')!
        assert.equal(original.decision!.by, 'claude')
        assert.equal(original.status, 'passed')
        assert.deepEqual(f.store.cleanups(), [])
        assert.equal(f.fakeHub.prompts.length, 3)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }

  it('recovers a removed root lead after an applied accept without reapplying the project patch', async () => {
    const f = await leadGitFixture()
    let recovered: TaskSupervisor | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.decide(tree.child.id, { action: 'accept', apply: false }, 'codex')
      f.fakeHub.finishPending()
      const parent = await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
      await f.supervisor.dispose()
      const patch = await f.manager.diff(taskInfoForTest(parent))
      const before = await f.manager.fingerprint(f.project)
      await f.manager.applyToProject(f.project, patch)
      const after = await f.manager.fingerprint(f.project)
      f.store.putJournal({ taskId: parent.id, target: f.project, patch, before, after, phase: 'applied' })
      writeFileSync(join(await f.manager.runDir(f.project, parent.id), 'final.patch'), patch)
      await seedLeadCleanup(f, parent, 'accept', patch)
      await f.manager.remove(taskInfoForTest(parent))
      let applications = 0
      const apply = f.manager.applyToProject.bind(f.manager)
      f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch) }
      recovered = f.open()
      recovered.start()
      await leadUpdate(f, parent.id, (task) => task.status === 'accepted')
      assert.equal(applications, 0)
      assert.deepEqual(f.store.cleanups(), [])
      assert.deepEqual(f.store.journals(), [])
      assert.equal(readFileSync(join(f.project, 'b.txt'), 'utf8'), 'parent inherited\n')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
    } finally { await recovered?.dispose(); await f.close() }
  })
})
