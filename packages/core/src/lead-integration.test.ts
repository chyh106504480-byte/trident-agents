import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { TaskRecord } from '@trident/protocol'
import { nextStart } from './org.js'
import type { TaskSupervisor } from './task-supervisor.js'
import {
  LONG_ACCEPTANCE_TEST_TIMEOUT_MS,
  makeTask,
  taskGate,
  deepSeekSchedule,
  workerReportReply,
  supervisorOrg,
  supervisorProject,
  fakeTaskDescriptors,
  createSupervisorFixture,
  assignSupervisorTask,
  waitForTestPromise,
  closeSupervisorFixture,
  controlledScheduleTimers,
  git,
  deferredTest,
  testQuotaHold,
  leadUpdate,
  leadTurns,
  leadGitFixture,
  taskInfoForTest,
  runningLeadChild,
} from './test-support.js'

describe('lead task tree orchestration', () => {
  it('validates child authority, scope, explicit protected paths and lifetime quotas atomically', async () => {
    const org = supervisorOrg({ review: false, gate: { protectedFiles: ['contract.ts'], include: [], rules: [], commands: [] } })
    org.members.find((member) => member.agentId === 'dsh')!.budget = { tasksPerDay: 5 }
    const f = createSupervisorFixture(org)
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', files: ['src/**', '*.ts'], limits: { maxSubtasks: 2 } })
      f.supervisor.start()
      await turn(1)
      const create = (patch: Partial<Parameters<TaskSupervisor['assign']>[0]> = {}, caller: string | null = 'codex') => assignSupervisorTask(f,
        { parentTaskId: parent.id, assignee: 'dsh', ...patch }, caller)
      const invalid = [
        { files: ['src/*.ts'] }, { files: ['src/a?.ts'] }, { files: ['src/a[0].ts'] },
        { files: ['other/a.ts'] }, { files: ['contract.ts'] }, { mode: 'lead' as const },
        { assignee: 'codex' }, { project: supervisorProject(org) },
      ]
      for (const patch of invalid) await assert.rejects(create(patch), (error: unknown) => error instanceof TridentError)
      for (const caller of [null, 'claude', 'dsh', 'unregistered']) await assert.rejects(create({}, caller), { code: 'forbidden' })
      assert.equal(f.store.list().length, 1)
      const results = await Promise.allSettled([create({ files: ['src/a.ts'] }), create({ files: ['src/b.ts'] }), create({ files: ['src/c.ts'] })])
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2)
      assert.equal(f.store.countAssigned('dsh', 0), 2)
      assert.equal(f.store.list({ parent: parent.id }).length, 2)
      const children = f.store.list({ parent: parent.id })
      assert.equal(new Set(children.map((child) => child.enqueueSeq)).size, 2)
      assert.ok(children.every((child) => child.snapshotRef === null && child.mode === 'solo' && child.status === 'queued'))
      const ownSession = f.fakeHub.createCalls[0]!.opts
      assert.equal(ownSession.leadTaskId, parent.id)
      assert.equal(ownSession.hubTools, true)
      assert.match(f.fakeHub.prompts[0]!.text, /代码工程师（dsh）/u)
      assert.doesNotMatch(f.fakeHub.prompts[0]!.text, /- 代码总监（codex）/u)
      await f.supervisor.decide(children[0]!.id, { action: 'cancel' }, 'codex')
      await assert.rejects(create({ files: ['src/lifetime.ts'] }), { code: 'budget_exhausted' })
      assert.equal(f.store.countAssigned('dsh', 0), 2)
      f.store.update({ ...f.store.get(parent.id)!, ending: { action: 'cancel', by: 'owner', note: null } })
      await assert.rejects(create({ files: ['src/d.ts'] }), (error: unknown) => error instanceof TridentError)
    } finally { await closeSupervisorFixture(f) }
  })

  it('does not dispatch a child before a bounded real quiescence proof publishes one shared snapshot', async () => {
    const entered = deferredTest()
    const release = deferredTest()
    let held = true
    const f = await leadGitFixture({ quiescence: async () => { if (held) { entered.resolve(); await release.promise }; return true } })
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
      const parent = await f.assign()
      f.supervisor.start()
      await f.turn(1)
      const path = f.store.get(parent.id)!.worktree!
      writeFileSync(join(path, 'a.txt'), 'parent dirty\n')
      writeFileSync(join(path, 'parent-untracked.txt'), 'snapshot input\n')
      const originalHead = git(path, ['rev-parse', 'HEAD'])
      const index = readFileSync(git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim())
      const create = (file: string) => f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: [file] }, 'codex')
      const a = await create('a.txt')
      const b = await create('b.txt')
      f.org.project.setup = [[process.execPath, '-e', "if(require('node:fs').readFileSync('parent-untracked.txt','utf8')!=='snapshot input\\n')process.exit(1)"]]
      writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(f.org))
      f.fakeHub.finishPending()
      await waitForTestPromise(entered.promise, 'lead quiescence barrier')
      assert.equal(f.store.get(a.id)!.snapshotRef, null)
      assert.equal(f.store.get(b.id)!.snapshotRef, null)
      assert.equal(f.fakeHub.prompts.length, 1)
      held = false
      release.resolve()
      await f.turn(2)
      const child = f.store.get(a.id)!
      assert.equal(child.snapshotRef, f.store.get(b.id)!.snapshotRef)
      assert.equal(child.baseRef, child.snapshotRef)
      assert.equal(f.store.batches().length, 1)
      assert.equal(await f.manager.diff(taskInfoForTest(child)), '')
      assert.equal(readFileSync(join(child.worktree!, 'a.txt'), 'utf8'), 'parent dirty\n')
      assert.equal(git(path, ['rev-parse', 'HEAD']), originalHead)
      assert.deepEqual(readFileSync(git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim()), index)
      writeFileSync(join(child.worktree!, 'b.txt'), 'child only\n')
      const diff = await f.manager.diff(taskInfoForTest(child))
      assert.match(diff, /child only/u)
      assert.doesNotMatch(diff, /parent dirty|snapshot input/u)
      assert.equal(f.fakeHub.createCalls[1]!.opts.hubTools, false)
      assert.equal(f.fakeHub.createCalls[1]!.opts.leadTaskId, undefined)
      assert.match(f.fakeHub.prompts[1]!.text, /上级任务约束/u)
    } finally { held = false; release.resolve(); await f.close() }
  })

  it('resumes with full child context, defers all callers and skips a model turn when accepts make every child final', async () => {
    for (const caller of ['codex', 'claude', null]) {
      const f = createSupervisorFixture(supervisorOrg({ review: false }))
      const turn = leadTurns(f.fakeHub)
      try {
        f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply('child report') }, { kind: 'deferred' })
        const parent = await assignSupervisorTask(f, { mode: 'lead' })
        f.supervisor.start()
        await turn(1)
        const child = await assignSupervisorTask(f, { mode: 'solo', parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
        f.fakeHub.finishPending()
        const resume = await turn(3)
        assert.match(resume.text, /child report/u)
        assert.match(resume.text, /可用决定/u)
        const attempt = f.store.get(parent.id)!.attempt
        assert.equal(attempt, 2)
        assert.equal(f.store.steps(parent.id).findLast((step) => step.kind === 'implement')!.purpose, 'resume')
        const req = { action: 'accept' as const, apply: false, note: '保留补丁' }
        assert.equal((await f.supervisor.decide(child.id, req, caller)).status, 'awaiting_acceptance')
        assert.equal((await f.supervisor.decide(child.id, req, caller)).status, 'awaiting_acceptance')
        assert.equal((await f.supervisor.decide(child.id, req, caller === null ? 'claude' : null)).status, 'awaiting_acceptance')
        assert.equal(f.store.get(parent.id)!.acceptIntents!.length, 1)
        assert.equal(f.store.steps(child.id).filter((step) => step.kind === 'decision').length, 1)
        await assert.rejects(f.supervisor.decide(child.id, { action: 'accept', apply: true }, caller), { code: 'conflict' })
        await assert.rejects(f.supervisor.decide(child.id, { action: 'revise', note: '不同决定' }, caller), { code: 'conflict' })
        assert.equal(f.worktrees.appliedToProject.length, 0)
        f.fakeHub.finishPending()
        await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
        assert.equal(f.store.get(child.id)!.status, 'accepted')
        assert.equal(f.store.get(parent.id)!.attempt, attempt)
        assert.equal(f.store.get(parent.id)!.treeTurns, 3)
        assert.equal(f.fakeHub.prompts.length, 3)
        assert.equal(f.worktrees.appliedToProject.length, 0)
        assert.equal(f.store.batches().length, 0)
        assert.equal(f.worktrees.removedSnapshots.length, 1)
      } finally { await closeSupervisorFixture(f) }
    }
  })

  it('uses one frozen root turn budget across child work, reviewer retry and revise without half reserving tokens', async () => {
    const org = supervisorOrg({ review: false })
    org.members.find((member) => member.agentId === 'codex')!.budget = { tokensPerDay: 1000 }
    const f = createSupervisorFixture(org)
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply() }, { kind: 'reply', reply: 'invalid verdict' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', limits: { maxTreeTurns: 3 } })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh', review: true, limits: { maxTreeTurns: 999 } }, 'codex')
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'needs_attention')
      assert.equal(f.store.get(child.id)!.attention!.reason, 'budget')
      assert.equal(f.store.get(parent.id)!.treeTurns, 3)
      assert.equal(f.store.get(child.id)!.limits.maxTreeTurns, 3)
      await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
      await f.supervisor.decide(child.id, { action: 'revise' }, 'codex')
      await leadUpdate(f, child.id, (task) => task.status === 'needs_attention' && task.cycle === 2)
      assert.equal(f.store.get(parent.id)!.treeTurns, 3)
      assert.equal(f.fakeHub.prompts.length, 3)
      assert.equal(f.store.reserveTokens('codex', new Date().setHours(0, 0, 0, 0), 1000, 0), true)
    } finally { await closeSupervisorFixture(f) }
  })

  it('keeps child bases and integrated lead content through ordinary revise but refuses every lead/child rebase', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.store.update({ ...f.store.get(parent.id)!, status: 'implementing' })
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      const commit = 'c'.repeat(40)
      f.store.update({ ...f.store.get(child.id)!, snapshotRef: commit, baseRef: commit, status: 'needs_attention' })
      f.store.update({ ...f.store.get(parent.id)!, status: 'needs_attention', baseRef: 'a'.repeat(40), treeTurns: 12 })
      for (const task of [parent, child]) await assert.rejects(f.supervisor.decide(task.id, { action: 'revise', rebase: true }, null), { code: 'not_supported' })
      await f.supervisor.decide(child.id, { action: 'revise' }, null)
      await f.supervisor.decide(parent.id, { action: 'revise' }, null)
      assert.equal(f.store.get(child.id)!.snapshotRef, commit)
      assert.equal(f.store.get(child.id)!.baseRef, commit)
      assert.equal(f.store.get(parent.id)!.baseRef, 'a'.repeat(40))
      assert.equal(f.store.get(parent.id)!.treeTurns, 12)
      f.store.update({ ...f.store.get(child.id)!, status: 'accepted' })
      f.store.update({ ...f.store.get(parent.id)!, status: 'awaiting_acceptance' })
      await assert.rejects(f.supervisor.decide(parent.id, { action: 'revise', note: '全部子任务已结束', rebase: true }, null), { code: 'not_supported' })
    } finally { await closeSupervisorFixture(f) }
  })
})

describe('lead targeted integration and recovery', () => {
  it('applies a child only to its quiescent lead and verifies complete dirty/untracked integrated content', async () => {
    const checked = deferredTest()
    let parentPath = ''
    const f = await leadGitFixture({ gate: async (opts) => {
      if (opts.logPrefix === 'accept-verify') {
        assert.equal(readFileSync(join(opts.worktree, 'a.txt'), 'utf8'), 'child patch\n')
        assert.equal(readFileSync(join(opts.worktree, 'b.txt'), 'utf8'), 'later parent dirty\n')
        assert.equal(readFileSync(join(opts.worktree, 'extra.txt'), 'utf8'), 'untracked target\n')
        assert.deepEqual(opts.changedFiles, ['a.txt'])
        assert.deepEqual(opts.allowedFiles, ['a.txt'])
        assert.equal(readFileSync(join(parentPath, 'a.txt'), 'utf8'), '0\n')
        checked.resolve()
      }
      return taskGate({ passed: true, changedFiles: [...opts.changedFiles] })
    } })
    try {
      const tree = await runningLeadChild(f)
      parentPath = tree.parentPath
      writeFileSync(join(parentPath, 'b.txt'), 'later parent dirty\n')
      writeFileSync(join(parentPath, 'extra.txt'), 'untracked target\n')
      const response = await f.supervisor.decide(tree.child.id, { action: 'accept' }, null)
      assert.equal(response.status, 'awaiting_acceptance')
      assert.equal(readFileSync(join(parentPath, 'a.txt'), 'utf8'), '0\n')
      f.fakeHub.finishPending()
      await waitForTestPromise(checked.promise, 'integrated child validation')
      await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
      assert.equal(readFileSync(join(parentPath, 'a.txt'), 'utf8'), 'child patch\n')
      assert.equal(readFileSync(join(parentPath, 'b.txt'), 'utf8'), 'later parent dirty\n')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
      assert.equal(readFileSync(join(f.project, 'b.txt'), 'utf8'), '0\n')
      const finalPatch = readFileSync(join(f.project, '.trident', 'runs', tree.child.id, 'final.patch'), 'utf8')
      assert.match(finalPatch, /child patch/u)
      assert.doesNotMatch(finalPatch, /parent inherited|later parent dirty/u)
      assert.equal(f.store.journals().length, 0)
    } finally { await f.close() }
  })

  it('carries patch-touched conflicts into resume and clears only that child conflict on successful retry', async () => {
    const f = await leadGitFixture()
    try {
      const tree = await runningLeadChild(f)
      writeFileSync(join(tree.parentPath, 'a.txt'), 'concurrent parent edit\n')
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      f.fakeHub.scripts.push({ kind: 'deferred' })
      f.fakeHub.finishPending()
      const resume = await f.turn(4)
      assert.match(resume.text, /父任务已改变补丁涉及的路径：a.txt/u)
      assert.match(resume.text, /独立子任务报告/u)
      assert.match(resume.text, /failed/u)
      assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
      assert.equal(f.store.get(tree.parent.id)!.integrationConflicts!.length, 1)
      assert.equal(f.store.get(tree.parent.id)!.acceptIntents!.length, 0)
      writeFileSync(join(tree.parentPath, 'a.txt'), '0\n')
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'claude')
      f.fakeHub.finishPending()
      await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
      assert.deepEqual(f.store.get(tree.parent.id)!.integrationConflicts, [])
    } finally { await f.close() }
  })

  for (const tamper of ['target', 'verification', 'source', 'snapshot'] as const) {
    it(`blocks child integration after validation tampering (${tamper})`, async () => {
      let parentPath = ''
      let childPath = ''
      const f = await leadGitFixture({ gate: async (opts) => {
        if (opts.logPrefix === 'accept-verify') {
          if (tamper === 'target') writeFileSync(join(parentPath, 'b.txt'), 'outside change\n')
          if (tamper === 'verification') writeFileSync(join(opts.worktree, 'a.txt'), 'validation changed\n')
          if (tamper === 'source') writeFileSync(join(childPath, 'a.txt'), 'different child patch\n')
          if (tamper === 'snapshot') {
            const ref = git(f.project, ['for-each-ref', '--format=%(refname)', 'refs/trident/snapshots/']).trim().split('\n')
              .find((entry) => entry.includes(f.store.list({ parent: null })[0]!.id) && !entry.includes('-verify'))!
            git(f.project, ['update-ref', ref, git(f.project, ['rev-parse', 'HEAD']).trim()])
          }
        }
        return taskGate({ passed: true })
      } })
      try {
        const tree = await runningLeadChild(f)
        parentPath = tree.parentPath
        childPath = tree.childPath
        await f.supervisor.decide(tree.child.id, { action: 'accept' }, null)
        f.fakeHub.scripts.push({ kind: 'deferred' })
        f.fakeHub.finishPending()
        await f.turn(4)
        assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
        assert.equal(f.store.get(tree.parent.id)!.integrationConflicts!.length, 1)
        assert.equal(readFileSync(join(parentPath, 'a.txt'), 'utf8'), '0\n')
        assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
      } finally { await f.close() }
    })
  }

  for (const action of ['accept', 'retry after apply conflict', 'reject lead'] as const) {
    it(`resolves a held child journal through ${action}`, { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, async () => {
      const f = await leadGitFixture()
      try {
        const tree = await runningLeadChild(f)
        const patch = 'held child patch\r\n'
        f.store.putJournal({ taskId: tree.child.id, phase: 'conflict', patch, before: '', after: '', target: 'obsolete' })
        // The first `add -N -A` + diff of a fresh worktree can rewrite its index stat data without changing content,
        // and the supervisor runs one on the parent before the child is accepted. Run it first so the fingerprint
        // comparison below sees only what the decision itself does to the parent.
        await f.manager.changedFiles(taskInfoForTest(tree.parent))
        const before = await f.manager.fingerprint(tree.parentPath)
        if (action !== 'reject lead') {
          if (action === 'retry after apply conflict') {
            await f.supervisor.decide(tree.child.id, { action: 'accept', apply: true }, null)
            f.fakeHub.finishPending()
            await leadUpdate(f, tree.parent.id, (parent) => parent.status === 'needs_attention')
            assert.equal(f.store.get(tree.child.id)?.status, 'awaiting_acceptance')
            assert.equal(f.store.journals()[0]?.phase, 'conflict')
            assert.match(f.store.get(tree.parent.id)!.integrationConflicts![0]!.message, /人工处理/u)
          }
          const queued = await f.supervisor.decide(tree.child.id, { action: 'accept', apply: false }, null)
          assert.equal(queued.status, 'awaiting_acceptance')
          if (action === 'accept') {
            assert.equal(f.store.get(tree.parent.id)?.acceptIntents?.[0]?.apply, false)
            f.fakeHub.finishPending()
          }
          await leadUpdate(f, tree.child.id, (child) => child.status === 'accepted')
          assert.equal(await f.manager.fingerprint(tree.parentPath), before)
          assert.match(f.store.steps(tree.child.id).at(-1)!.summary, /手工收下/u)
        } else {
          f.fakeHub.finishPending('', 'error', 'lead stopped')
          await leadUpdate(f, tree.parent.id, (parent) => parent.status === 'needs_attention')
          assert.equal((await f.supervisor.decide(tree.parent.id, { action: 'reject' }, null)).status, 'rejected')
          assert.equal(f.store.get(tree.child.id)?.status, 'cancelled')
        }
        assert.deepEqual(readFileSync(join(f.project, '.trident', 'runs', tree.child.id, 'final.patch')), Buffer.from(patch))
        assert.equal(existsSync(tree.childPath), false)
        assert.deepEqual(f.store.journals(), [])
      } finally { await f.close() }
    })
  }

  it('reconciles a quiescent pre-application quarantine before a child revise', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, async () => {
    const f = await leadGitFixture()
    let recovered: TaskSupervisor | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.dispose()
      const snapshot = await f.manager.snapshot({ project: f.project, target: tree.parentPath, name: tree.child.id })
      const worktree = await f.manager.createFromSnapshot({ snapshot, name: `${tree.child.id}-verify`, setup: [] })
      f.store.putJournal({ taskId: tree.child.id, parentTaskId: tree.parent.id, target: tree.parentPath,
        phase: 'conflict', patch: 'pre-application', before: snapshot.fingerprint, after: '', quarantine: { snapshot, worktree } })
      recovered = f.open()
      const revised = await recovered.decide(tree.child.id, { action: 'revise', note: '修订子任务' }, 'codex')
      assert.equal(revised.status, 'queued')
      assert.equal(revised.cycle, tree.child.cycle + 1)
      assert.deepEqual(f.store.journals(), [])
      assert.equal(existsSync(worktree.path), false)
      assert.equal(await f.manager.fingerprint(tree.parentPath), snapshot.fingerprint)
    } finally { await recovered?.dispose(); await f.close() }
  })

  it('resumes the lead after a previously blocked quarantine becomes quiescent', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, async () => {
    let writerPath: string | null = null
    const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) && scope.worktree !== writerPath })
    let recovered: TaskSupervisor | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.dispose()
      const snapshot = await f.manager.snapshot({ project: f.project, target: tree.parentPath, name: tree.child.id })
      const worktree = await f.manager.createFromSnapshot({ snapshot, name: `${tree.child.id}-verify`, setup: [] })
      writerPath = worktree.path
      const journal = { taskId: tree.child.id, parentTaskId: tree.parent.id, target: tree.parentPath,
        phase: 'conflict' as const, patch: 'pre-application', before: snapshot.fingerprint, after: '', quarantine: { snapshot, worktree } }
      f.store.putJournal(journal)
      recovered = f.open()
      recovered.start()
      await assert.rejects(recovered.decide(tree.parent.id, { action: 'revise', note: '等待验证进程退出' }, 'claude'), { code: 'conflict' })
      assert.deepEqual(f.store.journals(), [journal])
      assert.ok(existsSync(worktree.path))
      writerPath = null
      f.fakeHub.scripts.push({ kind: 'deferred' })
      await recovered.decide(tree.parent.id, { action: 'revise', note: '验证进程已退出' }, 'claude')
      await f.turn(4)
      assert.deepEqual(f.store.journals(), [])
      assert.equal(existsSync(worktree.path), false)
      assert.equal(f.store.get(tree.child.id)?.status, 'awaiting_acceptance')
    } finally { writerPath = null; await recovered?.dispose(); await f.close() }
  })

  it('drains an earlier ordinary intent as soon as a later hand accept releases its held journal', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, async () => {
    const f = await leadGitFixture()
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'reply', reply: workerReportReply('b') }, { kind: 'deferred' })
      const parent = await f.assign()
      f.supervisor.start()
      await f.turn(1)
      const a = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
      const b = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['b.txt'] }, 'codex')
      f.fakeHub.finishPending()
      await f.turn(2)
      writeFileSync(join(f.store.get(a.id)!.worktree!, 'a.txt'), 'ordinary patch\n')
      f.fakeHub.finishPending()
      await f.turn(4)
      f.store.putJournal({ taskId: b.id, phase: 'conflict', patch: 'held patch', before: '', after: '' })
      await f.supervisor.decide(a.id, { action: 'accept' }, 'codex')
      await f.supervisor.decide(b.id, { action: 'accept', apply: false }, 'codex')
      assert.deepEqual(f.store.get(parent.id)!.acceptIntents?.map((intent) => intent.taskId), [a.id, b.id])
      f.fakeHub.finishPending()
      const settled = await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance' || task.status === 'needs_attention')
      assert.equal(settled.status, 'awaiting_acceptance')
      assert.deepEqual(settled.acceptIntents, [])
      assert.equal(f.store.get(a.id)?.status, 'accepted')
      assert.equal(f.store.get(b.id)?.status, 'accepted')
      assert.equal(readFileSync(join(settled.worktree!, 'a.txt'), 'utf8'), 'ordinary patch\n')
      assert.deepEqual(f.store.journals(), [])
    } finally { await f.close() }
  })

  it('drains durable intent sequences serially before publishing the next batch', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: workerReportReply('a') },
        { kind: 'reply', reply: workerReportReply('b') }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const a = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      const b = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.fakeHub.finishPending()
      await turn(4)
      await f.supervisor.decide(b.id, { action: 'accept', apply: false }, 'codex')
      await f.supervisor.decide(a.id, { action: 'accept', apply: false }, 'codex')
      const intents = f.store.get(parent.id)!.acceptIntents!
      assert.deepEqual(intents.map((intent) => intent.taskId), [b.id, a.id])
      assert.ok(intents[0]!.seq < intents[1]!.seq)
      const removed: string[] = []
      f.worktrees.onRemove((info) => { removed.push(info.name) })
      f.fakeHub.finishPending()
      await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.deepEqual(removed, [b.id, a.id])
    } finally { await closeSupervisorFixture(f) }
  })

  it('records ending before an in-flight apply completes, then drains shutdown and removes the lead last', async () => {
    const entered = deferredTest()
    const release = deferredTest()
    const f = await leadGitFixture()
    const apply = f.manager.applyToProject.bind(f.manager)
    f.manager.applyToProject = async (target, patch) => { entered.resolve(); await release.promise; await apply(target, patch) }
    let cancel: Promise<TaskRecord> | undefined
    let disposal: Promise<void> | undefined
    try {
      const tree = await runningLeadChild(f)
      await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
      f.fakeHub.finishPending()
      await waitForTestPromise(entered.promise, 'nonabortable child apply')
      cancel = f.supervisor.decide(tree.parent.id, { action: 'cancel', note: '结束整棵树' }, null)
      await leadUpdate(f, tree.parent.id, (task) => task.ending?.action === 'cancel')
      assert.equal(existsSync(tree.parentPath), true)
      await assert.rejects(f.assign({ mode: 'solo', parentTaskId: tree.parent.id, assignee: 'dsh', files: ['a.txt'] }, 'codex'), (error: unknown) => error instanceof TridentError)
      disposal = f.supervisor.dispose()
      release.resolve()
      assert.equal((await cancel).status, 'cancelled')
      await disposal
      assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
      assert.equal(existsSync(tree.parentPath), false)
      assert.equal(existsSync(tree.childPath), false)
      assert.equal(f.store.journals().length, 0)
      assert.equal(f.store.batches().length, 0)
      assert.match(readFileSync(join(f.project, '.trident', 'runs', tree.parent.id, 'final.patch'), 'utf8'), /child patch/u)
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
    } finally { release.resolve(); await cancel?.catch(() => undefined); await disposal; await f.close() }
  })
})

describe('lead acceptance write barrier and gate reservations', () => {
  for (const failure of ['cleanup proof', 'conflict journal'] as const) {
    it(`retains B until applied A recovers from ${failure}, without applying either twice`, async () => {
      const entered = deferredTest()
      const release = deferredTest()
      let mode: 'initial' | 'blocked' | 'accounting' | 'allow' = 'initial'
      let aId = ''
      let parentId = ''
      let source = ''
      let appliedA = false
      let accountingProofs = 0
      const f = await leadGitFixture({ quiescence: async (scope) => {
        if (!scope.worktree || !existsSync(scope.worktree)) return false
        if (!appliedA || scope.worktree !== source || mode === 'allow') return true
        if (mode === 'initial') {
          entered.resolve()
          await release.promise
          return false
        }
        if (mode === 'accounting' && f.store.get(parentId)!.status === 'queued') {
          accountingProofs += 1
          // The tree proof succeeds, then finishAcceptance fails its fresh cleanup proof.
          return accountingProofs === 1
        }
        return false
      } })
      const apply = f.manager.applyToProject.bind(f.manager)
      const applications: string[] = []
      f.manager.applyToProject = async (target, patch) => {
        const name = patch.includes('first-child') ? 'A' : 'B'
        if (name === 'B') {
          assert.equal(f.store.get(aId)!.status, 'accepted')
          assert.equal(f.store.journals().some((entry) => entry.taskId === aId), false)
          assert.equal(f.store.cleanups().some((entry) => entry.taskId === aId), false)
        }
        applications.push(name)
        await apply(target, patch)
        if (name === 'A') appliedA = true
      }
      try {
        f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' },
          { kind: 'deferred' }, { kind: 'deferred' })
        const parent = await f.assign()
        parentId = parent.id
        f.supervisor.start()
        await f.turn(1)
        const a = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
        const b = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['b.txt'] }, 'codex')
        aId = a.id
        f.fakeHub.finishPending()
        await f.turn(2)
        source = f.store.get(a.id)!.worktree!
        writeFileSync(join(source, 'a.txt'), 'first-child\n')
        f.fakeHub.finishPending()
        await f.turn(3)
        writeFileSync(join(f.store.get(b.id)!.worktree!, 'b.txt'), 'second-child\n')
        f.fakeHub.finishPending()
        await f.turn(4)
        await f.supervisor.decide(a.id, { action: 'accept' }, 'codex')
        await f.supervisor.decide(b.id, { action: 'accept' }, 'codex')
        const bIntent = f.store.get(parent.id)!.acceptIntents![1]!
        f.fakeHub.finishPending()
        await waitForTestPromise(entered.promise, 'A applied before cleanup proof')
        assert.deepEqual(applications, ['A'])
        const target = f.store.get(parent.id)!.worktree!
        assert.equal(readFileSync(join(target, 'b.txt'), 'utf8'), '0\n')
        mode = 'blocked'
        release.resolve()
        await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention'
          && task.acceptIntents?.length === 1 && task.acceptIntents[0]!.taskId === b.id)
        // An idempotent B request crosses the parent coordinator after the failed drain finishes.
        await f.supervisor.decide(b.id, { action: 'accept' }, 'codex')
        assert.deepEqual(applications, ['A'])
        assert.deepEqual(f.store.get(parent.id)!.acceptIntents, [bIntent])
        const journal = f.store.journals().find((entry) => entry.taskId === a.id)!
        assert.equal(journal.phase, 'applied')
        assert.equal(journal.quarantine, undefined)
        assert.equal(await f.manager.fingerprint(target), journal.after)
        if (failure === 'conflict journal') {
          f.store.putJournal({ ...journal, phase: 'conflict' })
          mode = 'allow'
        } else mode = 'accounting'
        await f.supervisor.decide(parent.id, { action: 'revise', note: '旧日志仍须先完成' }, 'claude')
        await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
        await f.supervisor.decide(b.id, { action: 'accept' }, 'codex')
        if (failure === 'cleanup proof') assert.ok(accountingProofs >= 2)
        assert.deepEqual(applications, ['A'])
        assert.deepEqual(f.store.get(parent.id)!.acceptIntents, [bIntent])
        assert.equal(f.store.get(b.id)!.status, 'awaiting_acceptance')
        assert.equal(f.store.steps(b.id).findLast((step) => step.decision?.action === 'accept')!.status, 'running')
        assert.equal(await f.manager.fingerprint(target), journal.after)
        assert.equal(f.fakeHub.prompts.length, 4)
        // Repair the injected conflict, then explicitly retry without a restart.
        if (failure === 'conflict journal') f.store.putJournal(journal)
        mode = 'allow'
        await f.supervisor.decide(parent.id, { action: 'revise', note: '先恢复 A，再集成 B' }, 'claude')
        await f.turn(5)
        assert.deepEqual(applications, ['A', 'B'])
        assert.equal(f.store.get(a.id)!.status, 'accepted')
        assert.equal(f.store.get(b.id)!.status, 'accepted')
        assert.deepEqual(f.store.journals(), [])
        assert.deepEqual(f.store.cleanups(), [])
        assert.deepEqual(f.store.get(parent.id)!.acceptIntents, [])
        assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'first-child\n')
        assert.equal(readFileSync(join(target, 'b.txt'), 'utf8'), 'second-child\n')
        assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
        assert.equal(readFileSync(join(f.project, 'b.txt'), 'utf8'), '0\n')
      } finally {
        mode = 'allow'
        release.resolve()
        await f.close()
      }
    })
  }

  it('reserves the sole assignee slot across queue scans while waiting-to-gate proves quiescence', async () => {
    const org = supervisorOrg({ review: false })
    org.members.find((member) => member.agentId === 'codex')!.concurrency = 1
    org.members.find((member) => member.agentId === 'codex')!.schedule = deepSeekSchedule
    let clock = Date.parse('2026-10-05T02:00:00Z')
    const timers = controlledScheduleTimers()
    const entered = deferredTest()
    const release = deferredTest()
    const gateEntered = deferredTest()
    const gateRelease = deferredTest()
    let hold = false
    let parentPath = ''
    const f = createSupervisorFixture(org, [], async (options) => {
      if (options.worktree === parentPath) {
        gateEntered.resolve()
        await gateRelease.promise
      }
      return taskGate({ passed: true, changedFiles: [...options.changedFiles] })
    }, () => clock, undefined, timers.setTimer, async () => {
      if (hold) {
        entered.resolve()
        await release.promise
      }
      return true
    })
    const turn = leadTurns(f.fakeHub)
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      parentPath = info.path
      f.store.update({ ...f.store.get(parent.id)!, status: 'waiting', worktree: info.path, branch: info.branch, baseRef: info.baseRef, attempt: 1 })
      f.store.create(makeTask({ id: 'tsk_565656565656', project: f.project, parentTaskId: parent.id,
        createdBy: 'codex', status: 'cancelled', reviewer: null }))
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      f.supervisor.start()
      const timer = await waitForTestPromise(timers.waitForLiveTimer(), 'waiting gate schedule')
      hold = true
      clock = nextStart(deepSeekSchedule, clock)
      timer.fn()
      await waitForTestPromise(entered.promise, 'waiting gate dispatch proof')
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      const independent = await assignSupervisorTask(f, { assignee: 'codex', review: false })
      const marker = await assignSupervisorTask(f, { assignee: 'dsh', review: false })
      const dispatched = await turn(1)
      assert.ok(f.fakeHub.sessions.get(dispatched.sessionId)!.tags.includes(`task:${marker.id}`))
      assert.equal(f.store.get(independent.id)!.status, 'queued')
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.store.get(parent.id)!.treeTurns, 0)
      hold = false
      release.resolve()
      await waitForTestPromise(gateEntered.promise, 'parent gate after proof')
      assert.equal(f.store.get(parent.id)!.status, 'gating')
      assert.equal(f.store.get(independent.id)!.status, 'queued')
      gateRelease.resolve()
      await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
      const next = await turn(2)
      assert.ok(f.fakeHub.sessions.get(next.sessionId)!.tags.includes(`task:${independent.id}`))
      assert.equal(f.store.get(parent.id)!.treeTurns, 0)
      assert.equal(f.fakeHub.prompts.length, 2)
    } finally {
      hold = false
      release.resolve()
      gateRelease.resolve()
      await closeSupervisorFixture(f)
    }
  })
})

describe('lead supervisor semantic merge', () => {
  it('publishes the root treeTurns update when a child completes one turn', async () => {
    const clock = Date.parse('2026-10-20T12:00:00Z')
    const timers = controlledScheduleTimers()
    const f = createSupervisorFixture(supervisorOrg({ review: false }), [], undefined, () => clock, undefined, timers.setTimer)
    const turn = leadTurns(f.fakeHub)
    const updates: TaskRecord[] = []
    const unsubscribe = f.bus.subscribe({ kinds: ['task.update'] }, (event) => {
      if (event.kind === 'task.update') updates.push(event.task)
    })
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.store.putQuotaHold(testQuotaHold('codex', clock))
      f.fakeHub.finishPending()
      await turn(2)
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'awaiting_acceptance')
      await waitForTestPromise(timers.waitForLiveTimer(), 'held lead after child settlement')
      assert.equal(f.store.get(child.id)!.usage.turns, 1)
      assert.equal(f.store.get(parent.id)!.treeTurns, 2)
      assert.ok(updates.some((task) => task.id === parent.id && task.treeTurns === 2))
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.fakeHub.prompts.length, 2)
      assert.match((await f.supervisor.report(parent.id)).split('\n')[0]!, /等待汇总.*codex.*额度/u)
    } finally { unsubscribe(); await closeSupervisorFixture(f) }
  })

  it('clamps child maxTreeTurns to the root and refuses its next turn at the root cap', async () => {
    const clock = Date.parse('2026-10-20T12:00:00Z')
    const timers = controlledScheduleTimers()
    const f = createSupervisorFixture(supervisorOrg({ review: false }), [], undefined, () => clock, undefined, timers.setTimer)
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', limits: { maxTreeTurns: 2 } })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh',
        limits: { maxTreeTurns: 999, maxTaskTurns: 1 } }, 'codex')
      assert.equal(child.limits.maxTreeTurns, 2)
      assert.equal(child.turnAllowance, 1)
      f.store.putQuotaHold(testQuotaHold('codex', clock))
      f.fakeHub.finishPending()
      await turn(2)
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'awaiting_acceptance')
      await f.supervisor.decide(child.id, { action: 'revise', note: '检查下一轮预算' }, 'codex')
      const stopped = await leadUpdate(f, child.id, (task) => task.status === 'needs_attention')
      assert.equal(stopped.attention?.reason, 'budget')
      assert.match(stopped.attention!.message, /任务树已累计 2 轮/u)
      assert.equal(stopped.turnAllowance, 2)
      assert.equal(stopped.usage.turns, 1)
      assert.equal(f.store.get(parent.id)!.treeTurns, 2)
      assert.equal(f.fakeHub.prompts.length, 2)
    } finally { await closeSupervisorFixture(f) }
  })

  it('keeps a lead waiting until a quota-waiting child resumes and settles', async () => {
    const clock = Date.parse('2026-10-20T12:00:00Z')
    const timers = controlledScheduleTimers()
    const f = createSupervisorFixture(supervisorOrg({ review: false }), [], undefined, () => clock, undefined, timers.setTimer)
    const turn = leadTurns(f.fakeHub)
    // A Claude-compatible engineer supplies a wait signal independently of the lead account.
    Object.defineProperty(f.fakeHub.hub, 'descriptors', { value: fakeTaskDescriptors.map((descriptor) =>
      descriptor.id === 'dsh' ? { ...descriptor, kind: 'claude' } : descriptor) })
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'reply', reply: '', stopReason: 'error', error: 'hit your limit' })
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh' }, 'codex')
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'quota_wait')
      await waitForTestPromise(timers.waitForLiveTimer(), 'child quota hold scan')
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.store.get(parent.id)!.attempt, 1)
      assert.equal(f.fakeHub.prompts.length, 2)
      assert.equal(f.gateCalls.length, 0)
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      await f.supervisor.clearQuotaHold('dsh', null)
      await turn(3)
      assert.equal(f.store.get(parent.id)!.status, 'waiting')
      assert.equal(f.store.get(child.id)!.status, 'implementing')
      f.fakeHub.finishPending()
      await turn(4)
      assert.equal(f.store.get(child.id)!.status, 'awaiting_acceptance')
      assert.equal(f.store.get(child.id)!.attempt, 1)
      assert.equal(f.store.get(parent.id)!.attempt, 2)
      assert.equal(f.store.steps(parent.id).findLast((step) => step.kind === 'implement')!.purpose, 'resume')
      assert.equal(f.gateCalls.length, 1)
    } finally { await closeSupervisorFixture(f) }
  })

  for (const blocked of [false, true]) {
    it(`drains child accepts during lead quota_wait and checks recovery before quota_resume (blocked=${blocked})`, async () => {
      const entered = deferredTest()
      const release = deferredTest()
      let checkResume = false
      const f = await leadGitFixture({ quiescence: async (scope) => {
        if (checkResume) { entered.resolve(); await release.promise }
        return !!scope.worktree && existsSync(scope.worktree)
      } })
      try {
        const tree = await runningLeadChild(f)
        f.fakeHub.finishPending('', 'error', "You've hit your usage limit")
        const waiting = await leadUpdate(f, tree.parent.id, (task) => task.status === 'quota_wait')
        assert.equal(waiting.quotaResume?.purpose, 'resume')
        await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
        await leadUpdate(f, tree.child.id, (task) => task.status === 'accepted')
        await leadUpdate(f, tree.parent.id, (task) => task.status === 'quota_wait' && !task.acceptIntents?.length)
        assert.equal(readFileSync(join(tree.parentPath, 'a.txt'), 'utf8'), 'child patch\n')
        assert.deepEqual(f.store.journals(), [])
        assert.equal(f.fakeHub.prompts.length, 3)
        if (blocked) f.store.putJournal({ taskId: tree.parent.id, target: join(f.project, 'wrong-target'),
          patch: '', before: '', after: '', phase: 'conflict' })
        checkResume = true
        f.fakeHub.scripts.push({ kind: 'deferred' })
        await f.supervisor.clearQuotaHold('codex', null)
        await waitForTestPromise(entered.promise, 'lead quota continuation quiescence barrier')
        assert.equal(f.store.get(tree.parent.id)!.status, 'quota_wait')
        assert.equal(f.fakeHub.prompts.length, 3)
        release.resolve()
        if (blocked) {
          const stopped = await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention')
          assert.equal(stopped.attention?.reason, 'interrupted')
          assert.equal(f.fakeHub.prompts.length, 3)
          assert.equal(f.store.journals().length, 1)
        } else {
          const resumed = await f.turn(4)
          assert.equal(f.store.get(tree.parent.id)!.status, 'implementing')
          assert.equal(f.store.get(tree.parent.id)!.attempt, waiting.attempt)
          assert.match(resumed.text, /独立子任务报告/u)
          assert.match(resumed.text, /已验收/u)
          assert.deepEqual(f.store.journals(), [])
          f.fakeHub.finishPending()
          await leadUpdate(f, tree.parent.id, (task) => task.status === 'awaiting_acceptance')
          assert.equal(f.store.get(tree.parent.id)!.quotaResume?.waits, 0)
        }
      } finally { release.resolve(); await f.close() }
    })
  }

  it('stops an exhausted lead fuse while children keep their own allowance and settle without resuming it', async () => {
    const f = createSupervisorFixture(supervisorOrg({ review: false }))
    const turn = leadTurns(f.fakeHub)
    try {
      f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' })
      const parent = await assignSupervisorTask(f, { mode: 'lead', limits: { maxTaskTurns: 1 } })
      f.supervisor.start()
      await turn(1)
      const child = await assignSupervisorTask(f, { parentTaskId: parent.id, assignee: 'dsh', limits: { maxTaskTurns: 1 } }, 'codex')
      f.fakeHub.finishPending()
      await turn(2)
      f.fakeHub.finishPending()
      const stopped = await leadUpdate(f, parent.id, (task) => task.status === 'needs_attention')
      assert.equal(stopped.attention?.reason, 'budget')
      assert.equal(stopped.usage.turns, 1)
      assert.equal(stopped.treeTurns, 2)
      assert.equal(f.store.get(child.id)!.status, 'awaiting_acceptance')
      f.fakeHub.scripts.push({ kind: 'deferred' })
      await f.supervisor.decide(child.id, { action: 'revise', note: '独立补充验证' }, 'codex')
      await turn(3)
      assert.equal(f.store.get(child.id)!.turnAllowance, 2)
      f.fakeHub.finishPending()
      await leadUpdate(f, child.id, (task) => task.status === 'awaiting_acceptance' && task.cycle === 2)
      assert.equal(f.store.get(parent.id)!.status, 'needs_attention')
      assert.equal(f.store.get(parent.id)!.usage.turns, 1)
      assert.equal(f.store.get(parent.id)!.treeTurns, 3)
      assert.equal(f.store.get(child.id)!.usage.turns, 2)
      assert.equal(f.fakeHub.prompts.length, 3)
    } finally { await closeSupervisorFixture(f) }
  })

  it('lets a waiting lead gate under an assignee quota hold without dispatching a model turn', async () => {
    const clock = Date.parse('2026-10-20T12:00:00Z')
    const timers = controlledScheduleTimers()
    const f = createSupervisorFixture(supervisorOrg({ review: false }), [], undefined, () => clock, undefined, timers.setTimer)
    try {
      const parent = await assignSupervisorTask(f, { mode: 'lead' })
      const info = await f.worktrees.manager.create({ project: f.project, name: parent.id, baseRef: f.worktrees.baseRef, setup: [] })
      f.store.update({ ...parent, status: 'waiting', attempt: 1, worktree: info.path, branch: info.branch, baseRef: info.baseRef })
      f.store.putQuotaHold(testQuotaHold('codex', clock))
      f.supervisor.start()
      await leadUpdate(f, parent.id, (task) => task.status === 'awaiting_acceptance')
      assert.equal(f.fakeHub.prompts.length, 0)
      assert.equal(f.gateCalls.length, 1)
      assert.equal(f.store.get(parent.id)!.treeTurns, 0)
    } finally { await closeSupervisorFixture(f) }
  })
})
