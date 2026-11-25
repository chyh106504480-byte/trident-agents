import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { proveQuiescence } from './quiescence.js'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { TaskRecord } from '@trident/protocol'
import { createEventBus } from './event-bus.js'
import type { GateRunOptions } from './gate.js'
import { applySignal } from './task-state.js'
import { createTaskStore } from './task-store.js'
import type { TaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import type { TaskSupervisor } from './task-supervisor.js'
import { createWorktreeManager } from './worktree.js'
import {
  trackCleanup,
  FAKE_HUB_WAIT_MS,
  FAKE_PROCESS_START_WAIT_MS,
  FAKE_PROCESS_CLEANUP_WAIT_MS,
  FAKE_SETUP_COMMAND_TIMEOUT_MS,
  LONG_ACCEPTANCE_TEST_TIMEOUT_MS,
  makeTask,
  taskGate,
  makeStep,
  freshTaskStore,
  workerReportReply,
  reviewReply,
  supervisorOrg,
  fakeTaskHub,
  createSupervisorFixture,
  assignSupervisorTask,
  closeSupervisorFixture,
  git,
  gitFixture,
  testLogger,
  waitForTestEvent,
  stopTestChild,
  deferredTest,
  acceptanceFixture,
  taskInfoForTest,
  leadUpdate,
  skipWithoutListing,
  fixture,
} from './test-support.js'

describe('serialized complete-tree acceptance', () => {
  it('locks concurrent accepts through verification and bookkeeping and gates the second integrated dirty tree', async () => {
    const entered = deferredTest()
    const release = deferredTest()
    let calls = 0
    const fixture = await acceptanceFixture(async (options) => {
      calls += 1
      if (calls === 1) { entered.resolve(); await release.promise }
      const a = readFileSync(join(options.worktree, 'a.txt'), 'utf8')
      const b = readFileSync(join(options.worktree, 'b.txt'), 'utf8')
      const passed = a !== b
      return taskGate({ passed, changedFiles: [...options.changedFiles], findings: passed ? [] : [
        { source: 'command', severity: 'error', id: 'integration', file: null, line: null, message: 'a and b cannot both be enabled' },
      ] })
    })
    try {
      const a = await fixture.task('tsk_accept_a', 'a.txt', '1\n')
      const b = await fixture.task('tsk_accept_b', 'b.txt', '1\n')
      const first = fixture.supervisor.decide(a.id, { action: 'accept' }, null)
      await entered.promise
      const second = fixture.supervisor.decide(b.id, { action: 'accept' }, null)
      const rejected = assert.rejects(second, (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(calls, 1)
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
      release.resolve()
      assert.equal((await first).status, 'accepted')
      await rejected
      assert.equal(calls, 2)
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '1\n')
      assert.equal(readFileSync(join(fixture.project, 'b.txt'), 'utf8'), '0\n')
      assert.equal(fixture.store.get(b.id)?.status, 'awaiting_acceptance')
      assert.equal(git(fixture.project, ['for-each-ref', '--format=%(refname)', 'refs/trident/snapshots/']), '')
    } finally { release.resolve(); await fixture.close() }
  })

  it('integrates dirty changes to the same file and uses incoming paths for scope', async () => {
    const fixture = await acceptanceFixture()
    try {
      const original = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('')
      writeFileSync(join(fixture.project, 'a.txt'), original)
      git(fixture.project, ['add', 'a.txt'])
      git(fixture.project, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'long base'])
      const task = await fixture.task('tsk_dirty_same', 'a.txt', original.replace('line 1\n', 'incoming\n'))
      writeFileSync(join(fixture.project, 'a.txt'), original.replace('line 25\n', 'local dirty\n'))
      writeFileSync(join(fixture.project, 'unrelated.txt'), 'untracked local\n')
      const index = readFileSync(join(fixture.project, '.git', 'index'))
      await fixture.supervisor.decide(task.id, { action: 'accept' }, null)
      assert.match(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), /incoming[\s\S]*local dirty/u)
      assert.equal(readFileSync(join(fixture.project, 'unrelated.txt'), 'utf8'), 'untracked local\n')
      assert.deepEqual(readFileSync(join(fixture.project, '.git', 'index')), index)
      assert.deepEqual(fixture.gateCalls[0]?.changedFiles, ['a.txt'])
    } finally { await fixture.close() }
  })

  it('detects external edits during verification even while HEAD stays unchanged', async () => {
    const entered = deferredTest()
    const release = deferredTest()
    const fixture = await acceptanceFixture(async (options) => {
      entered.resolve()
      await release.promise
      return taskGate({ passed: true, changedFiles: [...options.changedFiles] })
    })
    try {
      const task = await fixture.task('tsk_external', 'a.txt', '1\n')
      const head = await fixture.manager.head(fixture.project)
      const deciding = fixture.supervisor.decide(task.id, { action: 'accept' }, null)
      const rejected = assert.rejects(deciding, (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      await entered.promise
      writeFileSync(join(fixture.project, 'b.txt'), 'external edit\n')
      release.resolve()
      await rejected
      assert.equal(await fixture.manager.head(fixture.project), head)
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
      assert.equal(readFileSync(join(fixture.project, 'b.txt'), 'utf8'), 'external edit\n')
      assert.equal(existsSync(join(fixture.project, '.trident', 'worktrees', `${task.id}-verify`)), false)
    } finally { release.resolve(); await fixture.close() }
  })

  it('snapshots binary, staged, untracked, deleted and mode changes without changing index or branch', async () => {
    const fixture = await acceptanceFixture()
    try {
      writeFileSync(join(fixture.project, 'modify.txt'), 'staged\n')
      git(fixture.project, ['add', 'modify.txt'])
      writeFileSync(join(fixture.project, 'modify.txt'), 'working\n')
      writeFileSync(join(fixture.project, 'binary.dat'), Buffer.from([0, 255, 13, 0]))
      chmodSync(join(fixture.project, 'contract.txt'), 0o755)
      unlinkSync(join(fixture.project, 'delete.txt'))
      const index = readFileSync(join(fixture.project, '.git', 'index'))
      const before = await fixture.manager.fingerprint(fixture.project)
      const head = await fixture.manager.head(fixture.project)
      await fixture.manager.withTargetLock(fixture.project, async () => {
        const snapshot = await fixture.manager.snapshot({ project: fixture.project, target: fixture.project, name: 'complete' })
        const verify = await fixture.manager.createFromSnapshot({ snapshot, name: 'complete-verify', setup: [] })
        try {
          assert.equal(readFileSync(join(verify.path, 'modify.txt'), 'utf8'), 'working\n')
          assert.deepEqual(readFileSync(join(verify.path, 'binary.dat')), Buffer.from([0, 255, 13, 0]))
          assert.equal(existsSync(join(verify.path, 'delete.txt')), false)
          assert.match(git(verify.path, ['ls-files', '--stage', 'contract.txt']), /^100755 /u)
          assert.equal(await fixture.manager.fingerprint(fixture.project), before)
          assert.equal(await fixture.manager.head(fixture.project), head)
          assert.deepEqual(readFileSync(join(fixture.project, '.git', 'index')), index)
        } finally { await fixture.manager.remove(verify); await fixture.manager.removeSnapshot(snapshot) }
      })
    } finally { await fixture.close() }
  })

  it('does not block different target locks', async () => {
    const fixture = await acceptanceFixture()
    const other = gitFixture()
    const entered = deferredTest()
    const release = deferredTest()
    try {
      const first = fixture.manager.withTargetLock(fixture.project, async () => { entered.resolve(); await release.promise })
      await entered.promise
      let ran = false
      await fixture.manager.withTargetLock(other, async () => { ran = true })
      assert.equal(ran, true)
      release.resolve()
      await first
    } finally { release.resolve(); await fixture.close() }
  })
})

describe('acceptance journal recovery', () => {
  for (const state of ['before', 'after', 'ambiguous'] as const) {
    it(`recovers exact-${state} without repeating an observed apply`, async () => {
      const fixture = await acceptanceFixture()
      try {
        const task = await fixture.task(`tsk_journal_${state}`, 'a.txt', '1\n')
        const patch = await fixture.manager.diff({ project: task.project, name: task.id, path: task.worktree!, branch: task.branch!, baseRef: task.baseRef! })
        const before = await fixture.manager.fingerprint(fixture.project)
        await fixture.manager.applyToProject(fixture.project, patch)
        const after = await fixture.manager.fingerprint(fixture.project)
        writeFileSync(join(fixture.project, 'a.txt'), state === 'before' ? '0\n' : state === 'after' ? '1\n' : 'manual ambiguous\n')
        fixture.store.putJournal({ taskId: task.id, patch, before, after, phase: 'applying' })
        await fixture.supervisor.dispose()
        fixture.store.close()
        const reopened = createTaskStore({ dataDir: fixture.dir })
        const supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: reopened, worktrees: fixture.manager, bus: fixture.bus, logger: testLogger(),
          quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree), gate: async () => taskGate({ passed: true }) })
        try {
          supervisor.start()
          const deadline = Date.now() + 10_000
          while (state === 'ambiguous' ? reopened.journals()[0]?.phase !== 'conflict' : reopened.get(task.id)?.status !== 'accepted') {
            if (Date.now() > deadline) throw new Error('journal recovery timed out')
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), state === 'ambiguous' ? 'manual ambiguous\n' : '1\n')
          if (state !== 'ambiguous') {
            assert.equal(reopened.journals().length, 0)
            assert.equal(readFileSync(join(fixture.project, '.trident', 'runs', task.id, 'final.patch'), 'utf8'), patch)
          } else assert.equal(reopened.get(task.id)?.status, 'awaiting_acceptance')
        } finally { await supervisor.dispose(); reopened.close() }
      } finally { await fixture.close() }
    })
  }

  it('aborts a lock waiter without running it or breaking the next owner', async () => {
    const fixture = await acceptanceFixture()
    const entered = deferredTest()
    const release = deferredTest()
    try {
      const owner = fixture.manager.withTargetLock(fixture.project, async () => { entered.resolve(); await release.promise })
      await entered.promise
      const controller = new AbortController()
      let ran = false
      const waiter = fixture.manager.withTargetLock(fixture.project, async () => { ran = true }, controller.signal)
      const rejected = assert.rejects(waiter, (error: unknown) => error instanceof TridentError && error.code === 'cancelled')
      controller.abort()
      await rejected
      assert.equal(ran, false)
      const next = fixture.manager.withTargetLock(fixture.project, async () => { ran = true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(ran, false)
      release.resolve()
      await owner
      await next
      assert.equal(ran, true)
    } finally { release.resolve(); await fixture.close() }
  })
})

describe('held acceptance journals', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, () => {
  const patch = '保存在日志里的补丁\r\n最后一行没有换行'
  const held = (task: TaskRecord) => ({ taskId: task.id, phase: 'conflict' as const, patch,
    target: join(task.project, 'old-target'), before: 'before', after: 'after' })

  it('keeps an ambiguous application held across startup, apply and both kinds of revise', async () => {
    const f = await acceptanceFixture()
    try {
      const task = await f.task('tsk_held_restart', 'a.txt', 'source\n')
      const fingerprint = await f.manager.fingerprint(f.project)
      const journal = { ...held(task), target: f.project, before: fingerprint, after: fingerprint }
      f.store.putJournal(journal)
      f.supervisor.start()
      // decide crosses the startup barrier before inspecting the requested transition.
      for (const request of [{ action: 'accept', apply: true }, { action: 'revise', note: '修改' },
        { action: 'revise', rebase: true, note: '重建' }] as const) {
        await assert.rejects(f.supervisor.decide(task.id, request, null), { code: 'conflict' })
        assert.deepEqual(f.store.journals(), [journal])
        assert.equal(f.store.get(task.id)?.status, 'awaiting_acceptance')
      }
    } finally { await f.close() }
  })

  for (const [action, status] of [['accept', 'accepted'], ['reject', 'rejected'], ['cancel', 'cancelled']] as const) {
    it(`retries ${action} after a failed save and preserves the held bytes without consulting the target`, async () => {
      const f = await acceptanceFixture()
      try {
        const task = await f.task(`tsk_held_${action}`, 'a.txt', 'different worktree bytes\n')
        const journal = held(task)
        f.store.putJournal(journal)
        const fingerprint = f.manager.fingerprint.bind(f.manager)
        const before = await fingerprint(f.project)
        f.manager.fingerprint = f.manager.diff = async () => assert.fail('unexpected fingerprint or diff')
        f.manager.applyToProject = async () => assert.fail('unexpected application')
        const path = join(f.project, '.trident', 'runs', task.id, 'final.patch')
        mkdirSync(path, { recursive: true })
        const request = { action, apply: false }
        await assert.rejects(f.supervisor.decide(task.id, request, null), /保存 final.patch 失败/u)
        assert.deepEqual(f.store.journals(), [journal])
        assert.equal(f.store.get(task.id)?.status, 'awaiting_acceptance')
        assert.ok(existsSync(task.worktree!))
        rmSync(path, { recursive: true })
        assert.equal((await f.supervisor.decide(task.id, request, null)).status, status)
        assert.deepEqual(readFileSync(path), Buffer.from(patch))
        assert.deepEqual(f.store.journals(), [])
        assert.equal(await fingerprint(f.project), before)
        assert.equal(existsSync(task.worktree!), false)
        if (action === 'accept') assert.match(f.store.steps(task.id).at(-1)!.summary, /手工收下.*未改动目标树.*final\.patch/u)
      } finally { await f.close() }
    })
  }

  for (const [action, status] of [['accept', 'accepted'], ['reject', 'rejected']] as const) {
    it(`recovers ${action} after removal when the transaction deleting the held journal rolls back`, async () => {
      const f = await acceptanceFixture()
      let recovered: TaskSupervisor | undefined
      try {
        const task = await f.task(`tsk_held_recover_${action}`, 'a.txt', 'source\n')
        f.store.putJournal(held(task))
        const remove = f.store.removeJournal.bind(f.store)
        f.store.removeJournal = (id) => {
          assert.equal(f.store.get(id)?.status, status)
          remove(id)
          throw new TridentError('internal', '模拟终态事务回滚')
        }
        await assert.rejects(f.supervisor.decide(task.id, { action, apply: false }, null), /模拟终态事务回滚/u)
        assert.equal(f.store.get(task.id)?.status, 'awaiting_acceptance')
        assert.equal(existsSync(task.worktree!), false)
        assert.equal(f.store.journals()[0]?.patch, patch)
        assert.equal(f.store.cleanups()[0]?.patchHash, createHash('sha256').update(patch).digest('hex'))
        f.store.removeJournal = remove
        await f.supervisor.dispose()
        f.manager.applyToProject = async () => assert.fail('recovery must not apply a held patch')
        recovered = createTaskSupervisor({ hub: f.fakeHub.hub, tasks: f.store, worktrees: f.manager, bus: f.bus,
          logger: testLogger(), quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
        recovered.start()
        await leadUpdate(f, task.id, (record) => record.status === status)
        assert.deepEqual(f.store.journals(), [])
        assert.deepEqual(f.store.cleanups(), [])
        assert.deepEqual(readFileSync(join(f.project, '.trident', 'runs', task.id, 'final.patch')), Buffer.from(patch))
        if (action === 'accept') assert.match(f.store.steps(task.id).at(-1)!.summary, /手工收下/u)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }

  for (const action of ['accept', 'cancel'] as const) {
    it(`allows ${action} when an old apply already recorded the source worktree removal`, async () => {
      const f = await acceptanceFixture()
      try {
        const task = await f.task(`tsk_held_removed_${action}`, 'a.txt', 'source\n')
        const journal = held(task)
        const info = taskInfoForTest(task)
        const path = join(await f.manager.runDir(f.project, task.id), 'final.patch')
        writeFileSync(path, patch)
        const step = f.store.appendStep(task.id, makeStep({ kind: 'decision', cycle: task.cycle,
          decision: { by: 'owner', action: 'accept', note: null } }))
        f.store.putCleanup({ taskId: task.id, worktree: info, action: 'accept', decisionSeq: step.seq,
          patchHash: createHash('sha256').update(patch).digest('hex'), phase: 'removed' })
        await f.manager.remove(info)
        f.store.putJournal(journal)
        await assert.rejects(f.supervisor.decide(task.id, { action: 'accept' }, null), { code: 'conflict' })
        assert.deepEqual(f.store.journals(), [journal])
        assert.equal((await f.supervisor.decide(task.id, { action, apply: false }, null)).status,
          action === 'accept' ? 'accepted' : 'cancelled')
        assert.deepEqual(f.store.journals(), [])
        assert.deepEqual(f.store.cleanups(), [])
        assert.deepEqual(readFileSync(path), Buffer.from(patch))
      } finally { await f.close() }
    })
  }

  it('takes a real post-apply conflict by hand after verification removal and releases its validated ref', async () => {
    const f = await acceptanceFixture()
    try {
      const task = await f.task('tsk_held_owner', 'a.txt', 'incoming\n')
      const apply = f.manager.applyToProject.bind(f.manager)
      f.manager.applyToProject = async (target, incoming) => {
        await apply(target, incoming)
        writeFileSync(join(target, 'a.txt'), 'external edit after apply\n')
      }
      await assert.rejects(f.supervisor.decide(task.id, { action: 'accept' }, null), { code: 'conflict' })
      const journal = f.store.journals()[0]!
      assert.equal(journal.phase, 'conflict')
      assert.equal(journal.verification?.removal?.phase, 'removed')
      assert.equal(existsSync(journal.verification!.worktree.path), false)
      assert.equal(git(f.project, ['rev-parse', journal.validated!.snapshotRef]).trim(), journal.verification!.snapshot.commit)
      f.store.putJournal({ ...journal, validated: { ...journal.validated!, patchHash: 'obsolete' } })
      const before = await f.manager.fingerprint(f.project)
      await f.supervisor.decide(task.id, { action: 'accept', apply: false }, null)
      assert.equal(await f.manager.fingerprint(f.project), before)
      assert.equal(f.store.get(task.id)?.status, 'accepted')
      assert.deepEqual(f.store.journals(), [])
      assert.deepEqual(readFileSync(join(f.project, '.trident', 'runs', task.id, 'final.patch')), Buffer.from(journal.patch))
      assert.equal(git(f.project, ['for-each-ref', '--format=%(refname)', journal.validated!.snapshotRef]), '')
    } finally { await f.close() }
  })

  it('recovers a pre-application quarantine after removal failed with the directory already gone', async () => {
    const f = await acceptanceFixture()
    try {
      const task = await f.task('tsk_partial_quarantine', 'a.txt', 'source\n')
      const snapshot = await f.manager.snapshot({ project: f.project, target: f.project, name: task.id })
      const worktree = await f.manager.createFromSnapshot({ snapshot, name: `${task.id}-verify`, setup: [] })
      f.store.putJournal({ ...held(task), target: f.project, before: snapshot.fingerprint, quarantine: { snapshot, worktree } })
      const remove = f.manager.remove.bind(f.manager)
      f.manager.remove = async (info) => {
        await remove(info)
        if (info.name === worktree.name) throw new TridentError('internal', 'interrupted after directory removal')
      }
      await assert.rejects(f.supervisor.decide(task.id, { action: 'accept', apply: false }, null), { code: 'conflict' })
      assert.equal(existsSync(worktree.path), false)
      const checkpoint = f.store.journals()[0]!.quarantine?.removal
      assert.equal(checkpoint?.phase, 'removing')
      assert.ok(checkpoint.identity && checkpoint.binding)

      f.manager.remove = remove
      f.supervisor.start()
      // The missing revise note crosses the startup barrier without authorizing acceptance.
      await assert.rejects(f.supervisor.decide(task.id, { action: 'revise' }, null), { code: 'bad_request' })
      assert.deepEqual(f.store.journals(), [])
      assert.equal(f.store.get(task.id)?.status, 'awaiting_acceptance')
      assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), '0\n')
      assert.equal(git(f.project, ['for-each-ref', '--format=%(refname)', snapshot.ref]), '')
    } finally { await f.close() }
  })

  it('keeps a quarantined verification and patch until writer quiescence is proved', async () => {
    const f = await acceptanceFixture()
    let quiet = false
    const supervisor = createTaskSupervisor({ hub: f.fakeHub.hub, tasks: f.store, worktrees: f.manager,
      bus: f.bus, logger: testLogger(), quiescence: async () => quiet })
    try {
      const task = await f.task('tsk_held_quarantine', 'a.txt', 'source\n')
      const snapshot = await f.manager.snapshot({ project: f.project, target: f.project, name: task.id })
      const worktree = await f.manager.createFromSnapshot({ snapshot, name: `${task.id}-verify`, setup: [] })
      const journal = { ...held(task), target: f.project, before: snapshot.fingerprint, quarantine: { snapshot, worktree } }
      f.store.putJournal(journal)
      for (const action of ['accept', 'reject', 'cancel'] as const) {
        await assert.rejects(supervisor.decide(task.id, { action, apply: false }, null), { code: 'conflict' })
        assert.deepEqual(f.store.journals(), [journal])
        assert.equal(f.store.get(task.id)?.status, 'awaiting_acceptance')
        assert.ok(existsSync(worktree.path))
      }
      quiet = true
      await supervisor.decide(task.id, { action: 'reject' }, null)
      assert.deepEqual(f.store.journals(), [])
      assert.equal(existsSync(worktree.path), false)
      assert.match(readFileSync(join(f.project, '.trident', 'runs', task.id, 'final.patch'), 'utf8'), /\+source/u)
    } finally { await supervisor.dispose(); await f.close() }
  })
})

describe('worktree quiescence proof and recovery', () => {
  // The task gate runs this suite inside the worker sandbox, where lsof and ps cannot inspect other
  // processes. A proof that fails there for that reason says nothing about this code, so the tests
  // that need a real process listing skip instead of failing every gate.
  // Only an explicit permission refusal from the listing tools counts; any other failure is a
  // regression the tests must report, not an environment to skip.
  const until = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5_000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('quiescence capacity recovery timed out')
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  it('detects a real cwd writer and proves absence after exit; command failures fail closed', async (t) => {
    if (await skipWithoutListing(t)) return
    const dir = mkdtempSync(join(tmpdir(), 'trident-quiescence-'))
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' })
    const stopChild = trackCleanup(() => stopTestChild(child))
    await once(child, 'spawn', { signal: AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS) })
    try {
      const blocked = await proveQuiescence({ worktree: dir }, new AbortController().signal)
      assert.equal(blocked.proven, false)
      assert.match(blocked.detail, new RegExp(String(child.pid)))
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(FAKE_PROCESS_CLEANUP_WAIT_MS) })
      child.kill('SIGKILL')
      await exit
      const proof = await proveQuiescence({ worktree: dir }, new AbortController().signal)
      assert.equal(proof.proven, true, proof.detail)
      const held = await openFile(join(dir, 'held.txt'), 'w')
      try {
        const openFileProof = await proveQuiescence({ worktree: dir }, new AbortController().signal)
        assert.equal(openFileProof.proven, false)
        assert.match(openFileProof.detail, /held[.]txt/u)
      } finally { await held.close() }
      assert.equal((await proveQuiescence({ worktree: dir }, new AbortController().signal, { command: '/nonexistent/trident-lsof' })).proven, false)
      const controller = new AbortController()
      controller.abort()
      assert.equal((await proveQuiescence({ worktree: dir }, controller.signal)).proven, false)
    } finally { await stopChild(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('blocks a process whose command references the worktree while its cwd is elsewhere', async (t) => {
    if (await skipWithoutListing(t)) return
    const dir = mkdtempSync(join(tmpdir(), 'trident-quiescence-args-'))
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '-C', dir], { cwd: tmpdir(), stdio: 'ignore' })
    const stopChild = trackCleanup(() => stopTestChild(child))
    await once(child, 'spawn', { signal: AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS) })
    try {
      const proof = await proveQuiescence({ worktree: dir }, new AbortController().signal)
      assert.equal(proof.proven, false)
      assert.match(proof.detail, new RegExp(String(child.pid)))
      assert.match(proof.detail, /命令行引用/u)
      assert.ok(proof.detail.includes(realpathSync(dir)))
    } finally {
      await stopChild()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const recovery of ['startup', 'decision'] as const) {
    it(`releases quarantine and its capacity lease on ${recovery} after the writer exits`, async (t) => {
      if (await skipWithoutListing(t)) return
      const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
      await fixture.supervisor.dispose()
      const id = `tsk_quiescence_${recovery}`
      const dir = join(fixture.project, '.trident', 'worktrees', id)
      mkdirSync(dir, { recursive: true })
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' })
      const stopChild = trackCleanup(() => stopTestChild(child))
      await once(child, 'spawn', { signal: AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS) })
      fixture.store.create(makeTask({ id, project: fixture.project, status: 'needs_attention', reviewer: null,
        worktree: dir, branch: `trident/${id}`, baseRef: fixture.worktrees.baseRef,
        attention: { reason: 'interrupted', message: 'worktree 已隔离' } }))
      const restart = (): TaskSupervisor => createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store,
        worktrees: fixture.worktrees.manager, bus: fixture.bus, logger: testLogger(), quiescence: proveQuiescence,
        gate: async () => taskGate({ passed: true, changedFiles: ['src/task.ts'] }) })
      fixture.supervisor = restart()
      fixture.supervisor.start()
      try {
        await assert.rejects(fixture.supervisor.decide(id, { action: 'cancel' }, 'claude'), (error: unknown) =>
          error instanceof TridentError && error.code === 'conflict' && error.message.includes(String(child.pid)) && error.message.includes(realpathSync(dir)))
        const queued = await assignSupervisorTask(fixture)
        fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
        const exit = once(child, 'exit', { signal: AbortSignal.timeout(FAKE_PROCESS_CLEANUP_WAIT_MS) })
        child.kill('SIGKILL')
        await exit
        if (recovery === 'startup') {
          await fixture.supervisor.dispose()
          fixture.supervisor = restart()
          fixture.supervisor.start()
        } else {
          assert.equal((await fixture.supervisor.decide(id, { action: 'cancel' }, 'claude')).status, 'cancelled')
        }
        await until(() => fixture.fakeHub.prompts.length > 0)
        assert.equal((await fixture.supervisor.wait(queued.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
        if (recovery === 'startup') {
          assert.doesNotMatch(fixture.store.get(id)?.attention?.message ?? '', /已隔离/u)
          assert.equal((await fixture.supervisor.decide(id, { action: 'cancel' }, 'claude')).status, 'cancelled')
        }
      } finally { await stopChild(); await closeSupervisorFixture(fixture) }
    })
  }
})

describe('review round one regression coverage', () => {
  const until = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + FAKE_HUB_WAIT_MS
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('review regression timed out')
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  it('counts a revised worker lease before an external review can borrow its reservation', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
      fixture.supervisor.start()
      const revised = await assignSupervisorTask(fixture, { assignee: 'codex', review: false })
      await fixture.supervisor.wait(revised.id, { timeoutMs: 5_000 })
      fixture.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
      await fixture.supervisor.decide(revised.id, { action: 'revise', note: '修订' }, 'claude')
      await until(() => fixture.fakeHub.pending.length === 1)
      const other = await assignSupervisorTask(fixture, { assignee: 'dsh', review: true })
      await until(() => fixture.fakeHub.pending.length === 2)
      const index = fixture.fakeHub.pending.findIndex((turn) => fixture.fakeHub.sessions.get(turn.sessionId)?.agentId === 'dsh')
      fixture.fakeHub.pending.unshift(...fixture.fakeHub.pending.splice(index, 1))
      fixture.fakeHub.finishPending(workerReportReply())
      await until(() => fixture.store.get(other.id)?.status === 'reviewing')
      // Keep the worker live across asynchronous org reads and repeated scheduling opportunities.
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      assert.equal(fixture.fakeHub.createCalls.filter((call) => call.opts.tags?.includes('reviewer')).length, 0)
      assert.equal(fixture.fakeHub.pending.length, 1)
      fixture.fakeHub.finishPending(workerReportReply())
      await until(() => fixture.fakeHub.pending.length === 1 && fixture.fakeHub.prompts.length === 4)
      fixture.fakeHub.finishPending(reviewReply('approve', '通过'))
      assert.equal((await fixture.supervisor.wait(other.id, { timeoutMs: 5_000 })).task.status, 'awaiting_acceptance')
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('records preparation ownership before invoking create/setup', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
    const create = fixture.worktrees.manager.create.bind(fixture.worktrees.manager)
    let checked = false
    fixture.worktrees.manager.create = async (options) => {
      const task = fixture.store.get(options.name)!
      assert.equal(task.status, 'preparing')
      assert.equal(task.worktree, join(options.project, '.trident', 'worktrees', options.name))
      assert.equal(task.baseRef, options.baseRef)
      checked = true
      return create(options)
    }
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
      fixture.supervisor.start()
      const task = await assignSupervisorTask(fixture)
      await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
      assert.equal(checked, true)
    } finally { await closeSupervisorFixture(fixture) }
  })

  for (const persisted of [false, true]) {
    it(`quarantines preparation crash leftovers with ownership ${persisted ? 'recorded' : 'legacy missing'}`, async () => {
      const fixture = createSupervisorFixture(supervisorOrg({ review: false }))
      await fixture.supervisor.dispose()
      const id = persisted ? 'tsk_setup_owned' : 'tsk_setup_legacy'
      const worktree = join(fixture.project, '.trident', 'worktrees', id)
      mkdirSync(worktree, { recursive: true })
      writeFileSync(join(worktree, 'live-setup.txt'), 'must survive recovery\n')
      fixture.store.create(makeTask({ id, project: fixture.project, status: 'preparing', reviewer: null,
        worktree: persisted ? worktree : null, branch: persisted ? `trident/${id}` : null,
        baseRef: persisted ? fixture.worktrees.baseRef : null }))
      fixture.store.appendStep(id, makeStep({ kind: 'prepare', status: 'running', sessionId: null, agentId: null, endedAt: null }))
      fixture.supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, worktrees: fixture.worktrees.manager,
        bus: fixture.bus, logger: testLogger() })
      try {
        fixture.supervisor.start()
        await until(() => fixture.store.get(id)?.status === 'needs_attention')
        assert.match(fixture.store.get(id)?.attention?.message ?? '', /已隔离/u)
        assert.equal(fixture.store.get(id)?.worktree, worktree)
        await assert.rejects(fixture.supervisor.decide(id, { action: 'revise' }, 'claude'), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
        assert.equal(readFileSync(join(worktree, 'live-setup.txt'), 'utf8'), 'must survive recovery\n')
        assert.equal(fixture.worktrees.removed.length, 0)
      } finally { await closeSupervisorFixture(fixture) }
    })
  }

  for (const stage of ['materializing', 'setup', 'gate'] as const) {
    it(`preserves verification crash ownership during ${stage} before apply journal creation`, async () => {
      const fixture = await acceptanceFixture()
      const task = await fixture.task(`tsk_verify_${stage}`, 'a.txt', '1\n')
      const snapshot = await fixture.manager.snapshot({ project: fixture.project, target: fixture.project, name: task.id })
      const verify = await fixture.manager.createFromSnapshot({ snapshot, name: `${task.id}-verify`, setup: [] })
      fixture.store.putJournal({ taskId: task.id, patch: 'not yet applied', before: snapshot.fingerprint, after: '', phase: 'verifying',
        verification: { worktree: verify, snapshot, stage } })
      const recovered = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, worktrees: fixture.manager, bus: fixture.bus, logger: testLogger() })
      try {
        await assert.rejects(recovered.decide(task.id, { action: 'accept', apply: false }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
        assert.equal(fixture.store.journals()[0]?.phase, 'verifying')
        recovered.start()
        await until(() => fixture.store.journals()[0]?.phase === 'conflict')
        await assert.rejects(recovered.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
        await recovered.dispose()
        assert.equal(existsSync(verify.path), true)
        assert.equal(git(fixture.project, ['rev-parse', snapshot.ref]).trim(), snapshot.commit)
        assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
        assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
      } finally { await recovered.dispose(); await fixture.close() }
    })
  }

  it('journals verification ownership before setup and gate dispatch', async () => {
    const org = supervisorOrg({ review: false, setup: [['fake-setup']] })
    let fixture!: ReturnType<typeof createSupervisorFixture>
    let setupOwned = false
    let gateOwned = false
    fixture = createSupervisorFixture(org, [], async (options) => {
      if (options.logPrefix === 'accept-verify') {
        const journal = fixture.store.journals()[0]!
        assert.equal(journal.phase, 'verifying')
        assert.equal(journal.verification?.stage, 'gate')
        assert.equal(journal.verification?.worktree.path, options.worktree)
        gateOwned = true
      }
      return taskGate({ passed: true })
    })
    const create = fixture.worktrees.manager.createFromSnapshot.bind(fixture.worktrees.manager)
    fixture.worktrees.manager.createFromSnapshot = async (options) => {
      const journal = fixture.store.journals()[0]!
      assert.equal(journal.phase, 'verifying')
      assert.equal(journal.verification?.snapshot.ref, options.snapshot.ref)
      assert.equal(journal.verification?.stage, options.setup.length ? 'setup' : 'materializing')
      if (options.setup.length) {
        setupOwned = true
        assert.equal(journal.verification!.removal?.phase, 'recreating')
      }
      return create(options)
    }
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
      fixture.supervisor.start()
      const task = await assignSupervisorTask(fixture)
      await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
      await fixture.supervisor.decide(task.id, { action: 'accept' }, 'claude')
      assert.equal(setupOwned, true)
      assert.equal(gateOwned, true)
      assert.equal(fixture.store.journals().length, 0)
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('verification recovery with writer proof', () => {
  it('cleans a proven quiescent verification before allowing a fresh acceptance', async () => {
    const fixture = await acceptanceFixture()
    const task = await fixture.task('tsk_verify_proven', 'a.txt', '1\n')
    const snapshot = await fixture.manager.snapshot({ project: fixture.project, target: fixture.project, name: task.id })
    const verify = await fixture.manager.createFromSnapshot({ snapshot, name: `${task.id}-verify`, setup: [] })
    fixture.store.putJournal({ taskId: task.id, patch: 'unfinished validation', before: snapshot.fingerprint, after: '', phase: 'verifying',
      verification: { worktree: verify, snapshot, stage: 'gate' } })
    let proved = false
    const recovered = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, worktrees: fixture.manager, bus: fixture.bus, logger: testLogger(),
      quiescence: async (scope) => {
        assert.equal(scope.worktree, verify.path)
        assert.equal(existsSync(verify.path), true)
        proved = true
        return true
      },
      gate: async () => taskGate({ passed: true }) })
    try {
      recovered.start()
      // decide waits for startup, so reconciliation cannot delete its fresh verification tree.
      const accepted = await recovered.decide(task.id, { action: 'accept' }, null)
      assert.equal(proved, true)
      assert.equal(accepted.status, 'accepted')
      assert.equal(fixture.store.journals().length, 0)
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '1\n')
      assert.equal(existsSync(verify.path), false)
      assert.equal(git(fixture.project, ['for-each-ref', '--format=%(refname)', 'refs/trident/snapshots/']), '')
    } finally { await recovered.dispose(); await fixture.close() }
  })
})

describe('accept verification content binding', () => {
  for (const stage of ['setup', 'gate'] as const) {
    it(`refuses a passing verification after ${stage} replaces the failing source patch`, async () => {
      let gateRewrote = false
      const fixture = await acceptanceFixture(async (options) => {
        if (stage === 'gate') {
          assert.equal(readFileSync(join(options.worktree, 'a.txt'), 'utf8'), 'fails\n')
          writeFileSync(join(options.worktree, 'a.txt'), 'passes\n')
          gateRewrote = true
        } else {
          assert.equal(readFileSync(join(options.worktree, 'a.txt'), 'utf8'), 'passes\n')
        }
        return taskGate({ passed: true })
      })
      try {
        if (stage === 'setup') {
          const org = supervisorOrg({ review: false, setup: [['/bin/sh', '-c', "printf 'passes\\n' > a.txt"]] })
          writeFileSync(join(fixture.project, 'trident.org.json'), JSON.stringify(org))
        }
        const task = await fixture.task(`tsk_source_${stage}`, 'a.txt', 'fails\n')
        let applies = 0
        const apply = fixture.manager.applyToProject.bind(fixture.manager)
        fixture.manager.applyToProject = async (target, patch) => { applies += 1; await apply(target, patch) }
        const phases: string[] = []
        const put = fixture.store.putJournal.bind(fixture.store)
        fixture.store.putJournal = (journal) => { phases.push(journal.phase); put(journal) }
        const before = await fixture.manager.fingerprint(fixture.project)
        await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
        assert.equal(applies, 0)
        assert.equal(await fixture.manager.fingerprint(fixture.project), before)
        assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
        assert.equal(phases.some((phase) => ['prepared', 'applying', 'applied'].includes(phase)), false)
        assert.equal(fixture.store.journals().length, 0)
        assert.equal(existsSync(join(fixture.project, '.trident', 'worktrees', `${task.id}-verify`)), false)
        assert.equal(gateRewrote, stage === 'gate')
      } finally { await fixture.close() }
    })
  }

  for (const change of ['dependency', 'untracked', 'binary', 'mode', 'delete'] as const) {
    it(`rejects gate changes to ${change} outside the incoming patch`, async () => {
      const fixture = await acceptanceFixture(async (options) => {
        if (change === 'dependency') writeFileSync(join(options.worktree, 'b.txt'), 'changed dependency\n')
        if (change === 'untracked') writeFileSync(join(options.worktree, 'generated-source.ts'), 'export const changed = true\n')
        if (change === 'binary') writeFileSync(join(options.worktree, 'binary.dat'), Buffer.from([0, 255, 13]))
        if (change === 'mode') chmodSync(join(options.worktree, 'contract.txt'), 0o755)
        if (change === 'delete') unlinkSync(join(options.worktree, 'delete.txt'))
        return taskGate({ passed: true })
      })
      try {
        const task = await fixture.task(`tsk_content_${change}`, 'a.txt', 'passes\n')
        const before = await fixture.manager.fingerprint(fixture.project)
        await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
        assert.equal(await fixture.manager.fingerprint(fixture.project), before)
        assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
        assert.equal(fixture.store.journals().length, 0)
      } finally { await fixture.close() }
    })
  }

  it('accepts ignored setup/gate outputs and applies exactly the patch bound in the journal', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, async () => {
    const fixture = await acceptanceFixture(async (options) => {
      mkdirSync(join(options.worktree, '.build'), { recursive: true })
      writeFileSync(join(options.worktree, '.build', 'gate-output'), 'ignored\n')
      return taskGate({ passed: readFileSync(join(options.worktree, 'a.txt'), 'utf8') === 'passes\n' })
    }, FAKE_SETUP_COMMAND_TIMEOUT_MS)
    try {
      writeFileSync(join(fixture.project, '.gitignore'), '.trident/\n.build/\n')
      writeFileSync(join(fixture.project, 'trident.org.json'), JSON.stringify(supervisorOrg({ review: false,
        setup: [['/bin/sh', '-c', 'mkdir -p .build; printf ignored > .build/setup-output']] })))
      const task = await fixture.task('tsk_ignored_outputs', 'a.txt', 'passes\n')
      const original = await fixture.manager.diff({ project: task.project, name: task.id, path: task.worktree!, branch: task.branch!, baseRef: task.baseRef! })
      const hash = createHash('sha256').update(original).digest('hex')
      let applied = false
      const apply = fixture.manager.applyToProject.bind(fixture.manager)
      fixture.manager.applyToProject = async (target, patch) => {
        const journal = fixture.store.journals()[0]!
        assert.equal(journal.phase, 'applying')
        assert.equal(journal.patch, original)
        assert.equal(patch, original)
        assert.equal(journal.validated?.patchHash, hash)
        assert.equal(journal.validated?.snapshotFingerprint, journal.before)
        assert.equal(journal.validated?.contentIdentity, (JSON.parse(journal.after) as string[])[2])
        assert.ok(journal.validated?.snapshotCommit)
        applied = true
        await apply(target, patch)
      }
      assert.equal((await fixture.supervisor.decide(task.id, { action: 'accept' }, null)).status, 'accepted')
      assert.equal(applied, true)
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), 'passes\n')
      assert.equal(fixture.store.journals().length, 0)
    } finally { await fixture.close() }
  })

  it('quarantines a rewritten verification whose gate reports surviving writers', async () => {
    const fixture = await acceptanceFixture(async (options) => {
      writeFileSync(join(options.worktree, 'a.txt'), 'passes\n')
      return taskGate({ passed: true, findings: [{ source: 'command', severity: 'error', id: 'gate', file: null, line: null,
        message: '进程组 123 在 SIGKILL 之后仍未退出' }] })
    })
    try {
      const task = await fixture.task('tsk_rewrite_live', 'a.txt', 'fails\n')
      await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      const journal = fixture.store.journals()[0]!
      assert.equal(journal.phase, 'conflict')
      assert.ok(journal.quarantine)
      assert.equal(existsSync(journal.quarantine.worktree.path), true)
      assert.equal(git(fixture.project, ['rev-parse', journal.quarantine.snapshot.ref]).trim(), journal.quarantine.snapshot.commit)
      assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
    } finally { await fixture.close() }
  })

  it('refuses drift in the original task patch after a gate passes', async () => {
    let task: TaskRecord
    const fixture = await acceptanceFixture(async () => {
      writeFileSync(join(task.worktree!, 'a.txt'), 'different unreviewed patch\n')
      return taskGate({ passed: true })
    })
    try {
      task = await fixture.task('tsk_patch_drift', 'a.txt', 'passes\n')
      await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
      assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
    } finally { await fixture.close() }
  })
})

describe('accept snapshot identity binding', () => {
  it('rejects a snapshot ref moved after a passing gate', async () => {
    let fixture!: Awaited<ReturnType<typeof acceptanceFixture>>
    fixture = await acceptanceFixture(async () => {
      const snapshot = fixture.store.journals()[0]!.verification!.snapshot
      git(fixture.project, ['update-ref', snapshot.ref, git(fixture.project, ['rev-parse', 'HEAD']).trim()])
      return taskGate({ passed: true })
    })
    try {
      const task = await fixture.task('tsk_snapshot_drift', 'a.txt', 'passes\n')
      await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, null), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      assert.equal(readFileSync(join(fixture.project, 'a.txt'), 'utf8'), '0\n')
      assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
      assert.equal(fixture.store.journals().length, 0)
    } finally { await fixture.close() }
  })
})

describe('revise with rebase', { timeout: LONG_ACCEPTANCE_TEST_TIMEOUT_MS }, () => {
  const runGit = (dir: string, args: string[]): string => execFileSync('/usr/bin/git', ['-C', dir, ...args], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  const commit = (project: string): string => {
    runGit(project, ['add', '-A'])
    runGit(project, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'advance'])
    return runGit(project, ['rev-parse', 'HEAD']).trim()
  }
  const fixture = async () => {
    const project = gitFixture()
    const org = supervisorOrg({ review: false })
    writeFileSync(join(project, '.gitignore'), '.trident/\nnode_modules/\n')
    writeFileSync(join(project, 'trident.org.json'), JSON.stringify(org))
    commit(project)
    const { dir, store } = freshTaskStore()
    const bus = createEventBus()
    const fakeHub = fakeTaskHub(bus)
    // Setup commands here start a fresh node, whose exec can wait seconds in the OS exec-check queue under npm test.
    const manager = createWorktreeManager({ logger: testLogger(), setupTimeoutMs: FAKE_SETUP_COMMAND_TIMEOUT_MS })
    let proven = true
    const gate = async (options: GateRunOptions) => taskGate({ passed: true, changedFiles: [...options.changedFiles] })
    const open = (tasks = store) => createTaskSupervisor({ hub: fakeHub.hub, tasks, bus, worktrees: manager,
      logger: testLogger(), quiescence: async () => proven, gate })
    const supervisor = open()
    const info = await manager.create({ project, name: 'tsk_0123456789ab', baseRef: await manager.head(project), setup: [] })
    writeFileSync(join(info.path, 'modify.txt'), 'task change\n')
    const task = store.create(makeTask({ id: info.name, project, status: 'awaiting_acceptance', reviewer: null,
      files: ['modify.txt'], createdBy: 'owner', worktree: info.path, branch: info.branch, baseRef: info.baseRef,
      attempt: 3, repairs: 2, reviewRound: 2, treeTurns: 9, usage: { turns: 9, tokens: 123 } }))
    const advance = () => { writeFileSync(join(project, 'unrelated.txt'), 'new main\n'); return commit(project) }
    const intent = async () => {
      const newBaseRef = advance()
      const patch = await manager.diff(info)
      const patchPath = join(await manager.runDir(project, task.id), 'rebase-1.patch')
      writeFileSync(patchPath, patch)
      const journal = { taskId: task.id, decisionSeq: store.nextSequence(), by: 'owner' as const, note: '重建',
        oldBaseRef: info.baseRef, newBaseRef, nextCycle: 2, patchPath,
        patchHash: createHash('sha256').update(patch).digest('hex'), phase: 'intent' as const }
      store.putRebaseJournal(journal)
      return journal
    }
    const close = trackCleanup(async () => { await supervisor.dispose(); await manager.dispose(); store.close() })
    return { project, dir, org, store, fakeHub, manager, supervisor, info, task, advance, intent, open, close,
      setProof(value: boolean) { proven = value } }
  }
  const finish = async (supervisor: TaskSupervisor, id: string) => {
    const result = await supervisor.wait(id, { timeoutMs: 10_000, signal: AbortSignal.timeout(15_000) })
    assert.equal(result.timedOut, false)
    assert.equal(result.task.status, 'awaiting_acceptance')
    return result.task
  }

  for (const reusable of [false, true]) {
    it(`keeps the patch on the new base and tells the next worker (reusable=${reusable})`, async () => {
      const f = await fixture()
      try {
        if (reusable) {
          const session = await f.fakeHub.hub.createSession('codex', { cwd: f.info.path })
          f.store.update({ ...f.task, workerSessionId: session.id })
        }
        mkdirSync(join(f.info.path, 'node_modules'))
        writeFileSync(join(f.info.path, 'node_modules', 'keep'), 'ignored overlay')
        writeFileSync(join(f.info.path, 'new.bin'), Buffer.from([0, 1, 255]))
        chmodSync(join(f.info.path, 'modify.txt'), 0o755)
        unlinkSync(join(f.info.path, 'delete.txt'))
        const newBaseRef = f.advance()
        writeFileSync(join(f.project, 'unrelated.txt'), 'dirty main is excluded\n')
        const result = await f.supervisor.decide(f.task.id, { action: 'revise', note: '再检查', rebase: true }, null)
        assert.deepEqual([result.status, result.cycle, result.attempt, result.repairs, result.reviewRound], ['queued', 2, 0, 0, 0])
        assert.equal(result.baseRef, newBaseRef)
        assert.equal(result.worktree, f.info.path)
        assert.deepEqual(result.usage, f.task.usage)
        assert.equal(result.treeTurns, 9)
        assert.equal(runGit(f.info.path, ['rev-parse', 'HEAD']).trim(), newBaseRef)
        assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'task change\n')
        assert.equal(readFileSync(join(f.info.path, 'unrelated.txt'), 'utf8'), 'new main\n')
        assert.deepEqual(readFileSync(join(f.info.path, 'new.bin')), Buffer.from([0, 1, 255]))
        assert.equal(existsSync(join(f.info.path, 'delete.txt')), false)
        assert.match(runGit(f.info.path, ['ls-files', '-s', 'modify.txt']), /^100755/u)
        assert.equal(readFileSync(join(f.info.path, 'node_modules', 'keep'), 'utf8'), 'ignored overlay')
        assert.equal(f.store.rebaseJournals(f.task.id)[0]?.phase, 'committed')
        assert.equal(existsSync(`${f.info.path}-rebase`), false)
        assert.equal(runGit(f.project, ['branch', '--list', `${f.info.branch}-rebase`]), '')
        f.supervisor.start()
        await finish(f.supervisor, f.task.id)
        const prompt = f.fakeHub.prompts[0]!.text
        assert.match(prompt, /工作区已在最新主干上重建，补丁已经重新应用/u)
        assert.match(prompt, /重读相关文件/u)
        assert.ok(prompt.includes(f.info.baseRef) && prompt.includes(newBaseRef))
        await f.supervisor.decide(f.task.id, { action: 'revise', note: '普通修订' }, null)
        await finish(f.supervisor, f.task.id)
        assert.doesNotMatch(f.fakeHub.prompts.at(-1)!.text, /工作区已在最新主干上重建/u)
      } finally { await f.close() }
    })
  }

  it('returns conflict files and preserves the original task, base and contents', async () => {
    const f = await fixture()
    try {
      writeFileSync(join(f.project, 'modify.txt'), 'conflicting main\n')
      commit(f.project)
      const before = f.store.get(f.task.id)
      const contents = readFileSync(join(f.info.path, 'modify.txt'))
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: '重试', rebase: true }, null), (error: unknown) => {
        assert.ok(error instanceof TridentError && error.code === 'conflict')
        assert.deepEqual((error.detail as { files: string[] }).files, ['modify.txt'])
        return true
      })
      assert.deepEqual(f.store.get(f.task.id), before)
      assert.deepEqual(readFileSync(join(f.info.path, 'modify.txt')), contents)
      assert.equal(runGit(f.info.path, ['rev-parse', 'HEAD']).trim(), f.info.baseRef)
      assert.equal(f.store.rebaseJournals().length, 0)
      assert.ok(readdirSync(join(f.project, '.trident', 'runs', f.task.id)).some((file) => /^rebase-\d+\.patch$/u.test(file)))
      assert.equal(existsSync(`${f.info.path}-rebase`), false)
      assert.equal(runGit(f.project, ['branch', '--list', `${f.info.branch}-rebase`]), '')
    } finally { await f.close() }
  })

  it('records no rebuild when HEAD equals baseRef and uses ordinary revise', async () => {
    const f = await fixture()
    try {
      const result = await f.supervisor.decide(f.task.id, { action: 'revise', note: '检查', rebase: true }, null)
      assert.equal(result.cycle, 2)
      assert.equal(result.baseRef, f.info.baseRef)
      assert.equal(f.store.rebaseJournals().length, 0)
      assert.match(f.store.steps(f.task.id).at(-1)!.summary, /无需重建/u)
      f.supervisor.start()
      await finish(f.supervisor, f.task.id)
      assert.doesNotMatch(f.fakeHub.prompts[0]!.text, /工作区已在最新主干上重建/u)
    } finally { await f.close() }
  })

  for (const rebuild of [false, true]) {
    it(`renews an exhausted turn fuse in the ${rebuild ? 'rebase commit' : 'HEAD-equality revise'} transaction`, async () => {
      const f = await fixture()
      try {
        f.store.update({ ...f.task, turnAllowance: 9, limits: { ...f.task.limits, maxTaskTurns: 3 } })
        if (rebuild) f.advance()
        const result = await f.supervisor.decide(f.task.id, { action: 'revise', note: '续额检查', rebase: true }, null)
        assert.equal(result.cycle, 2)
        assert.equal(result.turnAllowance, 12)
        assert.equal(result.usage.turns, 9)
        assert.equal(result.treeTurns, 9)
        assert.equal(f.store.get(f.task.id)?.turnAllowance, 12)
        assert.equal(f.store.rebaseJournals().length, rebuild ? 1 : 0)
        if (rebuild) assert.equal(f.store.rebaseJournals()[0]?.phase, 'committed')
        f.supervisor.start()
        await finish(f.supervisor, f.task.id)
        assert.equal(f.store.get(f.task.id)?.turnAllowance, 12)
        assert.equal(f.store.get(f.task.id)?.usage.turns, 10)
      } finally { await f.close() }
    })
  }

  it('allows a note-free rebase retry from needs_attention and accepts an empty patch', async () => {
    const f = await fixture()
    try {
      writeFileSync(join(f.info.path, 'modify.txt'), 'before\n')
      f.store.update({ ...f.task, status: 'needs_attention', attention: { reason: 'interrupted', message: '旧底座' } })
      const newBaseRef = f.advance()
      const result = await f.supervisor.decide(f.task.id, { action: 'revise', rebase: true }, null)
      assert.equal(result.baseRef, newBaseRef)
      assert.equal(result.cycle, 2)
      assert.equal(result.attention, null)
      assert.equal(f.store.rebaseJournals()[0]?.phase, 'committed')
      assert.equal(readFileSync(f.store.rebaseJournals()[0]!.patchPath, 'utf8'), '')
    } finally { await f.close() }
  })

  it('validates rebase type/action and refuses leads and children without changing records', async () => {
    const f = await fixture()
    try {
      for (const rebase of [null, 'true', 1, {}]) {
        await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase } as never, null), { code: 'bad_request' })
      }
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'accept', rebase: true }, null), { code: 'bad_request' })
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', rebase: true }, null), { code: 'bad_request' })
      for (const patch of [{ mode: 'lead' as const }, { parentTaskId: 'tsk_aaaaaaaaaaaa' }]) {
        f.store.update({ ...f.task, ...patch })
        await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'not_supported' })
      }
      assert.equal(f.store.steps(f.task.id).length, 0)
    } finally { await f.close() }
  })

  it('refuses unproven quiescence, missing workspace/base and dirty protected files', async () => {
    const f = await fixture()
    try {
      f.setProof(false)
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'conflict' })
      f.setProof(true)
      for (const patch of [{ worktree: null }, { baseRef: null }, { worktree: join(f.project, 'missing') }]) {
        f.store.update({ ...f.task, ...patch })
        await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'conflict' })
      }
      f.store.update(f.task)
      f.org.project.gate.protectedFiles = ['contract.txt']
      writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(f.org))
      writeFileSync(join(f.project, 'contract.txt'), 'dirty\n')
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'bad_request' })
      assert.equal(f.store.rebaseJournals().length, 0)
      assert.equal(f.store.get(f.task.id)?.cycle, 1)
      assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'task change\n')
    } finally { await f.close() }
  })

  it('replays a partial checkout after reopening the store and never replays committed history', async () => {
    const f = await fixture()
    let recovered: TaskSupervisor | undefined
    let reopened: TaskStore | undefined
    try {
      const journal = await f.intent()
      runGit(f.info.path, ['checkout', '-q', '-f', '-B', f.info.branch, journal.newBaseRef])
      assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'before\n')
      await f.supervisor.dispose()
      f.store.close()
      reopened = createTaskStore({ dataDir: f.dir })
      recovered = f.open(reopened)
      recovered.start()
      await assert.rejects(recovered.decide(f.task.id, { action: 'revise', rebase: 'invalid' } as never, null), { code: 'bad_request' })
      const result = await finish(recovered, f.task.id)
      assert.equal(result.cycle, 2)
      assert.equal(result.baseRef, journal.newBaseRef)
      assert.equal(reopened.rebaseJournals()[0]?.phase, 'committed')
      assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'task change\n')
      assert.match(f.fakeHub.prompts[0]!.text, /工作区已在最新主干上重建/u)
      await recovered.dispose()
      writeFileSync(join(f.info.path, 'modify.txt'), 'later worker change\n')
      const before = reopened.get(f.task.id)
      recovered = f.open(reopened)
      recovered.start()
      // A decision waits for startup, then fails its dry run without changing this task.
      await assert.rejects(recovered.decide(f.task.id, { action: 'revise' }, null), { code: 'bad_request' })
      assert.deepEqual(reopened.get(f.task.id), before)
      assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'later worker change\n')
      assert.equal(reopened.steps(f.task.id).filter((step) => step.kind === 'decision' && step.status === 'passed').length, 1)
    } finally { await recovered?.dispose(); reopened?.close(); await f.close() }
  })

  for (const failure of ['missing', 'hash', 'setup', 'workspace'] as const) {
    it(`marks failed replay needs_attention/interrupted without advancing cycle (${failure})`, async () => {
      const f = await fixture()
      let recovered: TaskSupervisor | undefined
      try {
        const journal = await f.intent()
        if (failure === 'missing') unlinkSync(journal.patchPath)
        if (failure === 'hash') writeFileSync(journal.patchPath, 'changed patch')
        if (failure === 'setup') {
          f.org.project.setup = [[process.execPath, '-e', 'process.exit(23)']]
          writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(f.org))
        }
        if (failure === 'workspace') f.store.update({ ...f.task, worktree: null })
        const before = f.store.get(f.task.id)!
        recovered = f.open()
        recovered.start()
        await assert.rejects(recovered.decide(f.task.id, { action: 'revise', rebase: 'invalid' } as never, null), { code: 'bad_request' })
        assert.equal(f.store.rebaseJournals()[0]?.phase, 'failed')
        const task = f.store.get(f.task.id)!
        assert.deepEqual([task.status, task.attention?.reason, task.cycle, task.baseRef], ['needs_attention', 'interrupted', 1, f.info.baseRef])
        assert.match(task.attention!.message, /重建失败/u)
        assert.deepEqual(task, applySignal(before, { type: 'rebase_failed', message: task.attention!.message }, task.updatedAt))
        assert.equal(f.fakeHub.prompts.length, 0)
        await recovered.dispose()
        recovered = f.open()
        recovered.start()
        await assert.rejects(recovered.decide(f.task.id, { action: 'revise', rebase: 'invalid' } as never, null), { code: 'bad_request' })
        assert.deepEqual(f.store.get(f.task.id), task)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }

  for (const status of ['awaiting_acceptance', 'needs_attention'] as const) {
    it(`uses rebase_failed when an in-flight rebuild fails from ${status}`, async () => {
      const f = await fixture()
      try {
        f.store.update({ ...f.task, status,
          attention: status === 'needs_attention' ? { reason: 'agent_error', message: '旧错误' } : null })
        const before = f.store.get(f.task.id)!
        f.advance()
        f.manager.rebuildInPlace = async () => {
          assert.equal(f.store.rebaseJournals()[0]?.phase, 'intent')
          throw new TridentError('adapter_failed', 'injected rebuild failure')
        }
        await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: '重试', rebase: true }, null),
          { code: 'adapter_failed' })
        const task = f.store.get(f.task.id)!
        assert.equal(task.status, 'needs_attention')
        assert.equal(task.attention?.reason, 'interrupted')
        assert.match(task.attention!.message, /injected rebuild failure/u)
        assert.deepEqual(task, applySignal(before, { type: 'rebase_failed', message: task.attention!.message }, task.updatedAt))
        const journal = f.store.rebaseJournals()[0]!
        assert.equal(journal.phase, 'failed')
        assert.ok(existsSync(journal.patchPath))
        assert.equal(f.store.steps(f.task.id).at(-1)?.status, 'failed')
        assert.equal(f.fakeHub.prompts.length, 0)
      } finally { await f.close() }
    })
  }

  it('does not overwrite an ineligible task when durable rebuilding fails', async () => {
    const f = await fixture()
    try {
      f.advance()
      const endedAt = Date.now()
      f.manager.rebuildInPlace = async () => {
        f.store.update({ ...f.store.get(f.task.id)!, status: 'cancelled', endedAt })
        throw new TridentError('adapter_failed', 'injected rebuild failure')
      }
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'invalid_transition' })
      const current = f.store.get(f.task.id)!
      assert.equal(current.status, 'cancelled')
      assert.equal(current.endedAt, endedAt)
      assert.equal(current.cycle, 1)
      assert.equal(current.baseRef, f.info.baseRef)
      assert.equal(current.attention, null)
      assert.equal(f.store.rebaseJournals()[0]?.phase, 'intent')
    } finally { await f.close() }
  })

  it('pins HEAD before the trial and runs setup only after materializing the patch', async () => {
    const f = await fixture()
    try {
      const newBaseRef = f.advance()
      f.org.project.setup = [[process.execPath, '-e', `
        const fs = require('node:fs')
        if (fs.readFileSync('modify.txt', 'utf8') !== 'task change\\n') process.exit(2)
        if (fs.existsSync('later.txt')) process.exit(3)
        if (process.env.TRIDENT_TASK_ID !== '${f.task.id}') process.exit(4)
        fs.mkdirSync('node_modules', { recursive: true })
        fs.writeFileSync('node_modules/setup-proof', 'ready')
      `]]
      writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(f.org))
      const create = f.manager.create.bind(f.manager)
      f.manager.create = async (options) => {
        assert.deepEqual(options.setup, [])
        const trial = await create(options)
        assert.equal(existsSync(join(trial.path, 'node_modules', 'setup-proof')), false)
        writeFileSync(join(f.project, 'later.txt'), 'HEAD moved after pinning\n')
        commit(f.project)
        return trial
      }
      const updated = await f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null)
      assert.equal(updated.baseRef, newBaseRef)
      assert.notEqual(await f.manager.head(f.project), newBaseRef)
      assert.equal(readFileSync(join(f.info.path, 'node_modules', 'setup-proof'), 'utf8'), 'ready')
      assert.equal(existsSync(join(f.info.path, 'later.txt')), false)
      const journal = f.store.rebaseJournals()[0]!
      // A second complete replay must discard partial untracked output and restore the exact saved patch.
      writeFileSync(join(f.info.path, 'partial-output'), 'discard')
      await f.manager.rebuildInPlace(f.info, { baseRef: newBaseRef, patch: readFileSync(journal.patchPath, 'utf8'),
        setup: f.org.project.setup, signal: AbortSignal.timeout(FAKE_SETUP_COMMAND_TIMEOUT_MS) })
      assert.equal(existsSync(join(f.info.path, 'partial-output')), false)
      assert.equal(readFileSync(join(f.info.path, 'modify.txt'), 'utf8'), 'task change\n')
    } finally { await f.close() }
  })

  for (const ending of ['shutdown', 'cancel'] as const) {
    it(`drains durable rebuilding after caller cancellation before ${ending}`, async () => {
      const f = await fixture()
      const entered = deferredTest()
      const release = deferredTest()
      const caller = new AbortController()
      let endingDone: Promise<unknown> | undefined
      try {
        f.advance()
        f.supervisor.start()
        const rebuild = f.manager.rebuildInPlace.bind(f.manager)
        f.manager.rebuildInPlace = async (info, options) => {
          assert.equal(f.store.rebaseJournals()[0]?.phase, 'intent')
          assert.equal(existsSync(`${f.info.path}-rebase`), false)
          entered.resolve()
          await waitForTestEvent(release.promise)
          assert.equal(options.signal?.aborted, false)
          return rebuild(info, options)
        }
        const remove = f.manager.remove.bind(f.manager)
        f.manager.remove = async (info) => {
          if (info.name === f.task.id) assert.equal(f.store.rebaseJournals()[0]?.phase, 'committed')
          return remove(info)
        }
        const decision = f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null, caller.signal)
        await waitForTestEvent(entered.promise)
        caller.abort()
        await assert.rejects(decision, { code: 'cancelled' })
        let finished = false
        endingDone = (ending === 'shutdown' ? f.supervisor.dispose()
          : f.supervisor.decide(f.task.id, { action: 'cancel' }, null)).then((value) => { finished = true; return value })
        await f.manager.head(f.project)
        assert.equal(finished, false)
        assert.equal(f.store.rebaseJournals()[0]?.phase, 'intent')
        assert.equal(f.fakeHub.prompts.length, 0)
        release.resolve()
        await waitForTestEvent(endingDone.then(() => {}))
        assert.equal(f.store.rebaseJournals()[0]?.phase, 'committed')
        assert.equal(f.store.get(f.task.id)?.cycle, 2)
        assert.equal(f.store.get(f.task.id)?.status, ending === 'shutdown' ? 'queued' : 'cancelled')
      } finally { release.resolve(); await endingDone; await f.close() }
    })
  }

  for (const recoverable of [false, true]) {
    it(`reconciles prior accept journals before rebuilding (recoverable=${recoverable})`, async () => {
      const f = await fixture()
      try {
        f.advance()
        if (recoverable) {
          const snapshot = await f.manager.snapshot({ project: f.project, target: f.project, name: f.task.id })
          const verification = await f.manager.createFromSnapshot({ snapshot, name: `${f.task.id}-verify`, setup: [] })
          f.store.putJournal({ taskId: f.task.id, patch: '', before: snapshot.fingerprint, after: '', phase: 'verifying',
            verification: { worktree: verification, snapshot, stage: 'setup' } })
          assert.equal((await f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null)).cycle, 2)
          assert.equal(f.store.journals().length, 0)
          assert.equal(existsSync(verification.path), false)
        } else {
          f.store.putJournal({ taskId: f.task.id, patch: '', before: '', after: '', phase: 'conflict' })
          await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise', note: 'x', rebase: true }, null), { code: 'conflict' })
          assert.equal(f.store.get(f.task.id)?.cycle, 1)
          assert.equal(f.store.get(f.task.id)?.baseRef, f.info.baseRef)
          assert.equal(f.store.rebaseJournals().length, 0)
        }
      } finally { await f.close() }
    })
  }

  it('cleans abandoned rebase trial worktrees at startup', async () => {
    const f = await fixture()
    try {
      const trial = await f.manager.create({ project: f.project, name: `${f.task.id}-rebase`, baseRef: f.info.baseRef, setup: [] })
      f.supervisor.start()
      await assert.rejects(f.supervisor.decide(f.task.id, { action: 'revise' }, null), { code: 'bad_request' })
      assert.equal(existsSync(trial.path), false)
      assert.equal(runGit(f.project, ['branch', '--list', trial.branch]), '')
      assert.equal(existsSync(f.info.path), true)
    } finally { await f.close() }
  })

  it('retains independent journal history and never reopens terminal decisions', async () => {
    const f = await fixture()
    try {
      const first = await f.intent()
      f.store.putRebaseJournal({ ...first, phase: 'committed' })
      f.store.putRebaseJournal(first)
      f.store.putRebaseJournal({ ...first, phase: 'failed' })
      const second = { ...first, decisionSeq: f.store.nextSequence() }
      f.store.putRebaseJournal(second)
      f.store.putRebaseJournal({ ...second, phase: 'failed' })
      assert.deepEqual(f.store.rebaseJournals(f.task.id).map((journal) => journal.phase), ['committed', 'failed'])
      assert.equal(f.store.rebaseJournals('tsk_ffffffffffff').length, 0)
    } finally { await f.close() }
  })
})
