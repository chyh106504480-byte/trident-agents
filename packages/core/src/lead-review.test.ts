import assert from 'node:assert/strict'
import { proveQuiescence } from './quiescence.js'
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { after, describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { TaskRecord } from '@trident/protocol'
import { createTaskStore } from './task-store.js'
import type { TaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import type { TaskSupervisor } from './task-supervisor.js'
import {
  FAKE_HUB_WAIT_MS,
  makeTask,
  taskGate,
  makeStep,
  workerReportReply,
  reviewReply,
  supervisorOrg,
  createSupervisorFixture,
  assignSupervisorTask,
  waitForTestPromise,
  closeSupervisorFixture,
  git,
  testLogger,
  deferredTest,
  skipWithoutListing,
  leadUpdate,
  leadTurns,
  leadGitFixture,
  seedLeadCleanup,
  taskInfoForTest,
  runningLeadChild,
} from './test-support.js'

describe('lead review round one fixes', () => {
  for (const secondApply of [true, false]) {
    it(`cancels an unstarted second accept after ending is recorded during the first apply (apply=${secondApply})`, async () => {
      const f = await leadGitFixture()
      const entered = deferredTest()
      const release = deferredTest()
      const apply = f.manager.applyToProject.bind(f.manager)
      const applications: string[] = []
      f.manager.applyToProject = async (target, patch) => {
        applications.push(patch)
        if (applications.length === 1) { entered.resolve(); await release.promise }
        await apply(target, patch)
      }
      let ending: Promise<TaskRecord> | undefined
      try {
        f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
        const parent = await f.assign()
        f.supervisor.start()
        await f.turn(1)
        const a = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
        const b = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['b.txt'] }, 'codex')
        f.fakeHub.finishPending()
        await f.turn(2)
        writeFileSync(join(f.store.get(a.id)!.worktree!, 'a.txt'), 'first accepted\n')
        f.fakeHub.finishPending()
        await f.turn(3)
        writeFileSync(join(f.store.get(b.id)!.worktree!, 'b.txt'), 'second must not integrate\n')
        f.fakeHub.finishPending()
        await f.turn(4)
        await f.supervisor.decide(a.id, { action: 'accept' }, 'codex')
        await f.supervisor.decide(b.id, { action: 'accept', apply: secondApply }, 'codex')
        f.fakeHub.finishPending()
        await waitForTestPromise(entered.promise, 'first accept apply barrier')
        ending = f.supervisor.decide(parent.id, { action: 'cancel' }, null)
        await leadUpdate(f, parent.id, (task) => task.ending?.action === 'cancel')
        release.resolve()
        assert.equal((await ending).status, 'cancelled')
        assert.equal(applications.length, 1)
        assert.equal(f.store.get(a.id)!.status, 'accepted')
        assert.equal(f.store.get(b.id)!.status, 'cancelled')
        assert.equal(f.store.steps(b.id).findLast((step) => step.decision?.action === 'accept')!.status, 'cancelled')
        const patch = readFileSync(join(f.project, '.trident', 'runs', parent.id, 'final.patch'), 'utf8')
        assert.match(patch, /first accepted/u)
        assert.doesNotMatch(patch, /second must not integrate/u)
        assert.deepEqual(f.store.cleanups(), [])
      } finally { release.resolve(); await ending?.catch(() => undefined); await f.close() }
    })
  }

  it('keeps a revised queued lead blocked until writing descendants stop and old intents finish draining', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    const entered = deferredTest()
    const release = deferredTest()
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply() },
        { kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const a = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      const b = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.fakeHub.finishPending()
      await turn(3)
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention', attention: { reason: 'interrupted', message: '等待显式恢复' } })
      await f.supervisor.decide(a.id, { action: 'accept', apply: false }, 'codex')
      await f.supervisor.decide(parent.id, { action: 'revise', note: '先完成旧集成' }, 'claude')
      const other = await assignSupervisorTask(f, { assignee: 'codex', title: '独立调度证明' })
      const marker = await turn(4)
      assert.ok(f.fakeHub.sessions.get(marker.sessionId)!.tags.includes(`task:${other.id}`))
      assert.equal(f.store.get(parent.id)!.status, 'queued')
      assert.equal(f.store.get(b.id)!.status, 'implementing')
      f.worktrees.onRemove(async (info) => { if (info.name === a.id) { entered.resolve(); await release.promise } })
      f.fakeHub.finishPending()
      await waitForTestPromise(entered.promise, 'pending intent cleanup')
      f.fakeHub.finishPending()
      await leadUpdate(f, other.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.store.get(parent.id)!.status, 'queued')
      assert.equal(f.fakeHub.prompts.length, 4)
      release.resolve()
      const revised = await turn(5)
      assert.ok(f.fakeHub.sessions.get(revised.sessionId)!.tags.includes(`task:${parent.id}`))
      assert.equal(f.store.get(a.id)!.status, 'accepted')
      assert.deepEqual(f.store.get(parent.id)!.acceptIntents, [])
      assert.equal(f.store.get(parent.id)!.cycle, 2)
    } finally { release.resolve(); await closeSupervisorFixture(f) }
  })

  it('includes all effective lead amendments in a fresh resume session after an actual revise', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead', brief: '完整原始目标' })
      const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention', worktree: info.path, branch: info.branch, baseRef: info.baseRef })
      f.store.create(makeTask({ id: 'tsk_454545454545', project: f.project, parentTaskId: parent.id, status: 'awaiting_acceptance', createdBy: 'codex' }))
      f.store.appendStep(parent.id, makeStep({ kind: 'decision', status: 'passed', startedAt: 1,
        decision: { by: 'claude', action: 'revise', note: '较早生效约束：保留输入接口' } }))
      f.store.appendStep(parent.id, makeStep({ kind: 'decision', status: 'failed', startedAt: 2,
        decision: { by: 'claude', action: 'revise', note: '未生效约束不得携带' } }))
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      await f.supervisor.decide(parent.id, { action: 'revise', note: '最新生效约束：禁止部署' }, 'claude')
      f.supervisor.start()
      const old = await turn(1)
      f.fakeHub.finishPending()
      f.fakeHub.sessions.set(old.sessionId, { ...f.fakeHub.sessions.get(old.sessionId)!, status: 'closed' })
      const resumed = await turn(2)
      assert.notEqual(resumed.sessionId, old.sessionId)
      assert.match(resumed.text, /完整原始目标/u)
      assert.match(resumed.text, /较早生效约束：保留输入接口/u)
      assert.match(resumed.text, /最新生效约束：禁止部署/u)
      assert.ok(resumed.text.indexOf('较早生效约束') < resumed.text.indexOf('最新生效约束'))
      assert.doesNotMatch(resumed.text, /未生效约束不得携带/u)
      assert.equal(f.fakeHub.createCalls.at(-1)!.opts.leadTaskId, parent.id)
      assert.equal(f.store.steps(parent.id).findLast((step) => step.kind === 'implement')!.purpose, 'resume')
    } finally { await closeSupervisorFixture(f) }
  })

  it('rolls forward a removed child acceptance from durable cleanup evidence without applying twice', async () => {
    const f = await leadGitFixture()
    let reopened: TaskStore | undefined
    let recovered: TaskSupervisor | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      await f.supervisor.dispose()
      const patch = await f.manager.diff(taskInfoForTest(tree.child))
      const before = await f.manager.fingerprint(tree.parentPath)
      await f.manager.applyToProject(tree.parentPath, patch)
      const after = await f.manager.fingerprint(tree.parentPath)
      f.store.putJournal({ taskId: tree.child.id, target: tree.parentPath, parentTaskId: tree.parent.id, patch, before, after, phase: 'applied' })
      writeFileSync(join(await f.manager.runDir(f.project, tree.child.id), 'final.patch'), patch)
      await seedLeadCleanup(f, f.store.get(tree.child.id)!, 'accept', patch)
      await f.manager.remove(taskInfoForTest(tree.child))
      const missing = await f.proof({ taskId: tree.child.id, sessionId: null, worktree: tree.childPath }, new AbortController().signal)
      assert.equal(typeof missing === 'boolean' ? missing : missing.proven, false)
      f.store.close()
      reopened = createTaskStore({ dataDir: f.dir })
      assert.equal(reopened.cleanups().length, 1)
      let applied = 0
      const apply = f.manager.applyToProject.bind(f.manager)
      f.manager.applyToProject = async (target, patch) => { applied += 1; await apply(target, patch) }
      recovered = createTaskSupervisor({ hub: f.fakeHub.hub, tasks: reopened, worktrees: f.manager, bus: f.bus,
        logger: testLogger(), quiescence: f.proof, gate: async () => taskGate({ passed: true }) })
      recovered.start()
      await leadUpdate({ store: reopened, bus: f.bus }, tree.child.id, (task) => task.status === 'accepted')
      assert.equal(applied, 0)
      assert.deepEqual(reopened.cleanups(), [])
      assert.deepEqual(reopened.journals(), [])
      assert.deepEqual(reopened.get(tree.parent.id)!.acceptIntents, [])
      assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
    } finally { await recovered?.dispose(); reopened?.close(); await f.close() }
  })

  for (const evidence of ['absent', 'wrong-hash'] as const) {
    it(`quarantines a missing workspace when cleanup evidence is ${evidence}`, async () => {
      const f = await leadGitFixture()
      let recovered: TaskSupervisor | undefined
      try {
        const tree = await runningLeadChild(f)
        await f.supervisor.dispose()
        f.store.update({ ...f.store.get(tree.parent.id)!, ending: { action: 'cancel', by: 'owner', note: null } })
        const patch = await f.manager.diff(taskInfoForTest(tree.child))
        writeFileSync(join(await f.manager.runDir(f.project, tree.child.id), 'final.patch'), patch)
        if (evidence === 'wrong-hash') {
          await seedLeadCleanup(f, f.store.get(tree.child.id)!, 'cancel', patch)
          writeFileSync(join(f.project, '.trident', 'runs', tree.child.id, 'final.patch'), 'tampered artifact')
        }
        await f.manager.remove(taskInfoForTest(tree.child))
        recovered = f.open()
        recovered.start()
        // The decision waits for startup, so it observes the completed fail-closed recovery pass.
        await assert.rejects(recovered.decide(tree.parent.id, { action: 'cancel' }, null), { code: 'conflict' })
        assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
        assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
        assert.ok(f.store.get(tree.parent.id)!.ending)
        assert.equal(existsSync(tree.parentPath), true)
        assert.equal(f.fakeHub.prompts.length, 3)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }
})

describe('lead review round two start barrier', () => {
  for (const recoverable of [true, false]) {
    it(`blocks direct parent revise behind an applied journal with no intent (recoverable=${recoverable})`, async () => {
      const entered = deferredTest()
      const release = deferredTest()
      let blocked = false
      let checking = false
      let childId = ''
      const f = await leadGitFixture({ quiescence: async (scope) => {
        if (scope.worktree && !existsSync(scope.worktree)) return false
        if (blocked && scope.taskId === childId && !scope.worktree?.endsWith('-verify')) {
          if (checking) { entered.resolve(); await release.promise }
          return !blocked
        }
        return true
      } })
      const apply = f.manager.applyToProject.bind(f.manager)
      let applications = 0
      f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch); blocked = true }
      try {
        const tree = await runningLeadChild(f)
        childId = tree.child.id
        await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
        f.fakeHub.finishPending()
        await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention' && task.acceptIntents?.length === 0)
        assert.equal(f.store.journals()[0]!.phase, 'applied')
        assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
        const gateCount = f.gates.length
        checking = true
        f.fakeHub.scripts.push({ kind: 'deferred' })
        await f.supervisor.decide(tree.parent.id, { action: 'revise', note: '清理完成后再执行' }, 'claude')
        await waitForTestPromise(entered.promise, 'queued lead recovery proof')
        assert.equal(f.fakeHub.prompts.length, 3)
        assert.equal(f.gates.length, gateCount)
        assert.equal(f.store.journals()[0]!.phase, 'applied')
        blocked = !recoverable
        release.resolve()
        if (recoverable) {
          await f.turn(4)
          assert.equal(f.store.get(childId)!.status, 'accepted')
          assert.equal(existsSync(tree.childPath), false)
          assert.deepEqual(f.store.journals(), [])
          assert.deepEqual(f.store.cleanups(), [])
          assert.equal(applications, 1)
          // A new writer is safe only after the old before/after journal has disappeared.
          writeFileSync(join(tree.parentPath, 'a.txt'), 'next parent turn\n')
          f.fakeHub.finishPending()
          await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
          assert.equal(applications, 1)
          assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'next parent turn\n')
        } else {
          await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention')
          assert.equal(f.fakeHub.prompts.length, 3)
          assert.equal(f.gates.length, gateCount)
          assert.equal(f.store.journals()[0]!.phase, 'applied')
          assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
          await assert.rejects(f.supervisor.decide(tree.parent.id, { action: 'cancel' }, null), { code: 'conflict' })
          assert.equal(f.fakeHub.prompts.length, 3)
        }
      } finally { checking = false; blocked = false; release.resolve(); await f.close() }
    })
  }
})

describe('lead review round two manual recovery', () => {
  for (const owner of ['source', 'verification'] as const) {
    it(`retries a failed queued barrier in place after releasing the ${owner} owner`, async () => {
      let blocked = false
      let childId = ''
      const f = await leadGitFixture({ quiescence: async (scope) => {
        if (!scope.worktree || !existsSync(scope.worktree)) return false
        return !(blocked && scope.taskId === childId && (owner === 'verification'
          ? scope.worktree.endsWith('-verify') : !scope.worktree.endsWith('-verify')))
      } })
      const apply = f.manager.applyToProject.bind(f.manager)
      let applications = 0
      f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch); blocked = true }
      try {
        const tree = await runningLeadChild(f)
        childId = tree.child.id
        await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
        f.fakeHub.finishPending()
        await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention' && task.acceptIntents?.length === 0)
        assert.equal(f.store.journals()[0]!.phase, 'applied')
        if (owner === 'verification') {
          assert.ok(f.store.journals()[0]!.verification)
          await assert.rejects(f.supervisor.decide(tree.parent.id, { action: 'revise', note: '仍受阻' }, 'claude'), { code: 'conflict' })
        } else {
          await f.supervisor.decide(tree.parent.id, { action: 'revise', note: '仍受阻' }, 'claude')
          await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention')
        }
        const gates = f.gates.length
        assert.equal(f.fakeHub.prompts.length, 3)
        assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
        assert.equal(applications, 1)
        blocked = false
        f.fakeHub.scripts.push({ kind: 'deferred' })
        await f.supervisor.decide(tree.parent.id, { action: 'revise', note: '静止后显式重试' }, 'claude')
        await f.turn(4)
        assert.equal(f.store.get(childId)!.status, 'accepted')
        assert.deepEqual(f.store.journals(), [])
        assert.deepEqual(f.store.cleanups(), [])
        assert.equal(existsSync(join(f.project, '.trident', 'worktrees', `${childId}-verify`)), false)
        assert.equal(f.gates.length, gates)
        assert.equal(applications, 1)
      } finally { blocked = false; await f.close() }
    })
  }
})

describe('lead review round two dispatch capacity', () => {
  it('keeps the revised lead lease while its start barrier proves the tree quiet', async () => {
    const org = supervisorOrg({ review: false })
    org.members.find((member) => member.agentId === 'dsh')!.concurrency = 2
    const f = createSupervisorFixture(org)
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' },
        { kind: 'reply', reply: workerReportReply() }, { kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await f.supervisor.wait(parent.id, { timeoutMs: FAKE_HUB_WAIT_MS })
      await f.supervisor.decide(parent.id, { action: 'revise', note: '保持执行槽' }, 'claude')
      const worker = await turn(2)
      const other = await assignSupervisorTask(f, { assignee: 'dsh', review: true })
      await leadUpdate(f, other.id, (task) => task.status === 'reviewing')
      const marker = await assignSupervisorTask(f, { assignee: 'dsh', review: false })
      const independent = await turn(4)
      assert.ok(f.fakeHub.sessions.get(independent.sessionId)!.tags.includes(`task:${marker.id}`))
      assert.equal(f.fakeHub.createCalls.filter((call) => call.opts.tags?.includes('reviewer')).length, 0)
      assert.ok(f.fakeHub.pending.some((entry) => entry.sessionId === worker.sessionId))
      const index = f.fakeHub.pending.findIndex((entry) => entry.sessionId === worker.sessionId)
      f.fakeHub.pending.unshift(...f.fakeHub.pending.splice(index, 1))
      f.fakeHub.finishPending()
      const review = await turn(5)
      assert.ok(f.fakeHub.sessions.get(review.sessionId)!.tags.includes('reviewer'))
      const reviewIndex = f.fakeHub.pending.findIndex((entry) => entry.sessionId === review.sessionId)
      f.fakeHub.pending.unshift(...f.fakeHub.pending.splice(reviewIndex, 1))
      f.fakeHub.finishPending(reviewReply('approve', '通过'))
      await leadUpdate(f, other.id, (task) => task.status === 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(f) }
  })
})

describe('lead review round two ending errors', () => {
  for (const operation of ['mkdir', 'writeFile'] as const) {
    it(`preserves ending and decision recovery after ${operation} fails to save final.patch`, async () => {
      const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
      let restore: (() => void) | undefined
      try {
        const tree = await runningLeadChild(f)
        const original = fs.promises[operation].bind(fs.promises)
        const code = operation === 'mkdir' ? 'EACCES' : 'ENOSPC'
        const failure = Object.assign(new Error(`${code}: injected final patch failure`), { code })
        const injected = mock.method(fs.promises, operation, (...args: unknown[]) => {
          if (String(args[0]).includes(join('.trident', 'runs', tree.child.id))) return Promise.reject(failure)
          return Reflect.apply(original, fs.promises, args)
        })
        syncBuiltinESMExports()
        restore = () => { injected.mock.restore(); syncBuiltinESMExports() }
        await assert.rejects(f.supervisor.decide(tree.parent.id, { action: 'cancel' }, null), (error: unknown) => {
          assert.ok(error instanceof TridentError)
          assert.equal(error.code, 'internal')
          assert.match(error.message, new RegExp(code))
          assert.equal((error.detail as { code: string }).code, code)
          assert.equal((error.detail as { cause: unknown }).cause, failure)
          return true
        })
        assert.equal(f.store.get(tree.parent.id)!.ending!.action, 'cancel')
        assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
        assert.equal(f.store.steps(tree.child.id).findLast((step) => step.kind === 'decision')!.status, 'running')
        assert.equal(existsSync(tree.childPath), true)
        assert.equal(existsSync(tree.parentPath), true)
        restore(); restore = undefined
        await f.supervisor.decide(tree.parent.id, { action: 'cancel' }, null)
        assert.equal(f.store.get(tree.parent.id)!.status, 'cancelled')
        assert.equal(f.store.get(tree.child.id)!.status, 'cancelled')
        assert.deepEqual(f.store.cleanups(), [])
      } finally { restore?.(); await f.close() }
    })
  }
})

describe('lead final independent review fixes', () => {
  for (const { window, proof } of [
    { window: 'before checkout', proof: 'strict fake' },
    { window: 'checkout failed and removed', proof: 'strict fake' },
    { window: 'before checkout', proof: 'production listings' },
    { window: 'checkout failed and removed', proof: 'production listings' },
    { window: 'before checkout', proof: 'production OS' },
    { window: 'checkout failed and removed', proof: 'production OS' },
  ] as const) {
    it(`recovers first materialization ${window} with ${proof}, then permits child revise, accept and parent recovery`, async (t) => {
      if (proof === 'production OS' && await skipWithoutListing(t)) return
      const f = await leadGitFixture(proof === 'production listings' ? {} : { quiescence: proof === 'production OS' ? proveQuiescence
        : async (scope) => !!scope.worktree && existsSync(scope.worktree) })
      let recovered: TaskSupervisor | undefined
      const create = f.manager.createFromSnapshot.bind(f.manager)
      const apply = f.manager.applyToProject.bind(f.manager)
      let childId = ''
      let applications = 0
      f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch) }
      f.manager.createFromSnapshot = async (options) => {
        if (options.name === `${childId}-verify`) {
          const journal = f.store.journals().find((entry) => entry.taskId === childId)!
          assert.equal(journal.verification!.stage, 'materializing')
          assert.ok(journal.verification!.creation?.binding)
          assert.ok(journal.verification!.creation?.ancestorIdentity)
          if (window === 'checkout failed and removed') {
            const info = await create(options)
            await f.manager.remove(info)
          }
          throw new TridentError('conflict', 'injected initial checkout interruption')
        }
        return create(options)
      }
      try {
        const tree = await runningLeadChild(f)
        childId = tree.child.id
        await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
        f.fakeHub.finishPending()
        await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention' && task.acceptIntents?.length === 0)
        await f.supervisor.dispose()
        const journal = f.store.journals().find((entry) => entry.taskId === childId)!
        assert.equal(journal.phase, 'verifying')
        assert.equal(existsSync(journal.verification!.worktree.path), false)
        const missing = await f.proof({ taskId: childId, sessionId: null, worktree: journal.verification!.worktree.path }, new AbortController().signal)
        assert.equal(typeof missing === 'boolean' ? missing : missing.proven, false)
        assert.equal(git(f.project, ['rev-parse', journal.verification!.snapshot.ref]).trim(), journal.verification!.snapshot.commit)
        f.manager.createFromSnapshot = create
        recovered = f.open()
        recovered.start()
        f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
        await recovered.decide(childId, { action: 'revise', note: '重试物化失败的子任务' }, 'codex')
        await f.turn(4)
        assert.deepEqual(f.store.journals(), [])
        assert.equal(f.store.get(tree.parent.id)!.status, 'needs_attention')
        assert.equal(applications, 0)
        f.fakeHub.finishPending()
        await leadUpdate(f, childId, (task) => task.status === 'awaiting_acceptance')
        await recovered.decide(childId, { action: 'accept' }, 'codex')
        await leadUpdate(f, childId, (task) => task.status === 'accepted')
        assert.equal(applications, 1)
        await recovered.decide(tree.parent.id, { action: 'revise', note: '恢复父任务' }, 'claude')
        await f.turn(5)
        await recovered.decide(tree.parent.id, { action: 'cancel' }, null)
        assert.equal(f.store.get(tree.parent.id)!.status, 'cancelled')
        assert.equal(f.store.get(childId)!.status, 'accepted')
        assert.deepEqual(f.store.journals(), [])
        assert.equal(applications, 1)
        assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
      } finally { f.manager.createFromSnapshot = create; await recovered?.dispose(); await f.close() }
    })
  }

  for (const boundary of ['binding', 'ancestor identity'] as const) {
    it(`rejects a missing initial checkout with an invalid creation ${boundary}`, async () => {
      const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
      const create = f.manager.createFromSnapshot.bind(f.manager)
      let recovered: TaskSupervisor | undefined
      let childId = ''
      f.manager.createFromSnapshot = async (options) => {
        if (options.name === `${childId}-verify`) throw new TridentError('conflict', 'injected crash before initial checkout')
        return create(options)
      }
      try {
        const tree = await runningLeadChild(f)
        childId = tree.child.id
        await f.supervisor.decide(childId, { action: 'accept' }, 'codex')
        f.fakeHub.finishPending()
        await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention' && task.acceptIntents?.length === 0)
        await f.supervisor.dispose()
        const journal = f.store.journals().find((entry) => entry.taskId === childId)!
        if (boundary === 'binding') journal.verification!.creation!.binding = 'wrong journal'
        else journal.verification!.creation!.ancestorIdentity = 'wrong directory generation'
        f.store.putJournal(journal)
        f.manager.createFromSnapshot = create
        recovered = f.open()
        recovered.start()
        await assert.rejects(recovered.decide(tree.parent.id, { action: 'revise', note: '不能跳过失配证据' }, 'claude'), { code: 'conflict' })
        await assert.rejects(recovered.decide(tree.parent.id, { action: 'cancel' }, null), { code: 'conflict' })
        assert.ok(f.store.get(tree.parent.id)!.ending)
        assert.equal(f.store.get(childId)!.status, 'awaiting_acceptance')
        assert.equal(f.store.journals().length, 1)
        assert.equal(f.fakeHub.prompts.length, 3)
      } finally { f.manager.createFromSnapshot = create; await recovered?.dispose(); await f.close() }
    })
  }

  it('promotes an observed after fingerprint before a second crash deletes the source but rolls back final accounting', async () => {
    const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
    let first: TaskSupervisor | undefined
    let second: TaskSupervisor | undefined
    const update = f.store.update.bind(f.store)
    const apply = f.manager.applyToProject.bind(f.manager)
    let applications = 0
    f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch) }
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.dispose()
      const patch = await f.manager.diff(taskInfoForTest(tree.child))
      const before = await f.manager.fingerprint(tree.parentPath)
      await f.manager.applyToProject(tree.parentPath, patch)
      const after = await f.manager.fingerprint(tree.parentPath)
      f.store.putJournal({ taskId: tree.child.id, parentTaskId: tree.parent.id, target: tree.parentPath,
        patch, before, after, phase: 'applying' })
      const failed = deferredTest()
      f.store.update = (task) => {
        if (task.id === tree.child.id && task.status === 'accepted') {
          failed.resolve()
          throw new TridentError('internal', 'injected second crash before terminal transaction commits')
        }
        return update(task)
      }
      first = f.open()
      first.start()
      await waitForTestPromise(failed.promise, 'startup reaches the second crash')
      await first.dispose()
      assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
      assert.equal(existsSync(tree.childPath), false)
      assert.equal(f.store.journals().find((entry) => entry.taskId === tree.child.id)!.phase, 'applied')
      assert.equal(f.store.cleanups()[0]!.phase, 'removed')
      assert.equal(applications, 1)
      f.store.update = update
      second = f.open()
      second.start()
      await leadUpdate(f, tree.child.id, (task) => task.status === 'accepted')
      assert.equal(applications, 1)
      assert.deepEqual(f.store.journals(), [])
      assert.deepEqual(f.store.cleanups(), [])
      assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
      await second.decide(tree.parent.id, { action: 'cancel' }, null)
      assert.equal(f.store.get(tree.parent.id)!.status, 'cancelled')
    } finally { f.store.update = update; await first?.dispose(); await second?.dispose(); await f.close() }
  })

  it('retains applied acceptance and source cleanup ownership when removal fails, then retries once in place', async () => {
    const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
    const remove = f.manager.remove.bind(f.manager)
    const apply = f.manager.applyToProject.bind(f.manager)
    let source = ''
    let fail = true
    let applications = 0
    f.manager.remove = async (info) => {
      if (fail && info.path === source) throw new TridentError('internal', 'injected source removal EACCES')
      await remove(info)
    }
    f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch) }
    try {
      const tree = await runningLeadChild(f)
      source = tree.childPath
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention' && task.acceptIntents?.length === 0)
      assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
      assert.equal(f.store.get(tree.child.id)!.worktree, source)
      assert.equal(existsSync(source), true)
      assert.equal(f.store.journals()[0]!.phase, 'applied')
      assert.equal(f.store.cleanups()[0]!.taskId, tree.child.id)
      assert.equal(f.store.cleanups()[0]!.phase, 'removing')
      assert.equal(applications, 1)
      fail = false
      f.fakeHub.scripts.push({ kind: 'deferred' })
      await f.supervisor.decide(tree.parent.id, { action: 'revise', note: '重试源工作区清理' }, 'claude')
      await f.turn(4)
      assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
      assert.equal(existsSync(source), false)
      assert.deepEqual(f.store.journals(), [])
      assert.deepEqual(f.store.cleanups(), [])
      assert.equal(applications, 1)
    } finally { fail = false; await f.close() }
  })

  it('reports the actual child final verdict and identifies every pending accept and integration conflict', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const child = f.store.create(makeTask({ id: 'tsk_787878787878', project: f.project, parentTaskId: parent.id,
        title: '接口审查', status: 'awaiting_acceptance', reviewer: 'codex', finalReviewer: 'dsh', reviewRound: 2 }))
      f.store.appendStep(child.id, makeStep({ kind: 'review', status: 'passed', stage: 'peer', agentId: 'codex',
        review: { verdict: 'request_changes', summary: '同级要求补边界', issues: [] } }))
      f.store.appendStep(child.id, makeStep({ kind: 'review', status: 'passed', stage: 'final', agentId: 'dsh',
        review: { verdict: 'approve', summary: '终审确认签名与边界条件均已覆盖', issues: [] } }))
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention', attention: { reason: 'interrupted', message: '等待负责人' },
        acceptIntents: [{ taskId: child.id, by: 'codex', apply: false, note: '只保存产物，不集成', seq: 42 }],
        integrationConflicts: [{ taskId: child.id, message: 'b.txt 与父 worktree 的版本冲突' }] })
      const report = await f.supervisor.report(parent.id)
      assert.match(report, /终审：通过；终审确认签名与边界条件均已覆盖/u)
      assert.doesNotMatch(report, /未提供/u)
      assert.match(report, /待处理 accept · tsk_787878787878/u)
      assert.match(report, /by=codex；seq=42；apply=false；只保存产物，不集成/u)
      assert.match(report, /集成冲突 · tsk_787878787878/u)
      assert.match(report, /b\.txt 与父 worktree 的版本冲突/u)
    } finally { await closeSupervisorFixture(f) }
  })
})
