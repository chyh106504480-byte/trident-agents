import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { proveQuiescence } from './quiescence.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { TaskSupervisor } from './task-supervisor.js'
import {
  trackCleanup,
  FAKE_PROCESS_START_WAIT_MS,
  stopTestChild,
  skipWithoutListing,
  leadUpdate,
  leadGitFixture,
  removedVerificationCheckpoint,
} from './test-support.js'

describe('lead review round two verification deletion recovery', () => {
  for (const proof of ['strict fake', 'production listings', 'production OS'] as const) {
    for (const action of ['accept-revise', 'cancel'] as const) {
      it(`recovers a safely deleted verification before ${action} with ${proof}`, async (t) => {
        if (proof === 'production OS' && await skipWithoutListing(t)) return
        const f = await leadGitFixture(proof === 'production listings' ? {} : { quiescence: proof === 'production OS' ? proveQuiescence
          : async (scope) => scope.worktree !== null && existsSync(scope.worktree) })
        let recovered: TaskSupervisor | undefined
        let applications = 0
        const apply = f.manager.applyToProject.bind(f.manager)
        f.manager.applyToProject = async (target, patch) => { applications += 1; await apply(target, patch) }
        try {
          const { tree, journal } = await removedVerificationCheckpoint(f)
          assert.equal(applications, 0)
          recovered = f.open()
          recovered.start()
          if (action === 'cancel') {
            await recovered.decide(tree.parent.id, { action: 'cancel' }, null)
            assert.equal(f.store.get(tree.parent.id)!.status, 'cancelled')
            assert.equal(f.store.get(tree.child.id)!.status, 'cancelled')
            assert.equal(applications, 0)
          } else {
            await recovered.decide(tree.child.id, { action: 'accept' }, 'codex')
            await leadUpdate(f, tree.child.id, (task) => task.status === 'accepted')
            assert.equal(applications, 1)
            f.fakeHub.scripts.push({ kind: 'deferred' })
            await recovered.decide(tree.parent.id, { action: 'revise', note: '继续父任务' }, 'claude')
            await f.turn(4)
            assert.equal(f.store.get(tree.child.id)!.status, 'accepted')
            assert.equal(applications, 1)
          }
          assert.deepEqual(f.store.journals(), [])
          assert.equal(existsSync(journal.verification!.worktree.path), false)
        } finally { await recovered?.dispose(); await f.close() }
      })
    }
  }

  it('refuses an active real process in a recreated verification despite old deletion evidence', async (t) => {
    if (await skipWithoutListing(t)) return
    const f = await leadGitFixture({ quiescence: proveQuiescence })
    let recovered: TaskSupervisor | undefined
    let stop: (() => Promise<void>) | undefined
    try {
      const { tree, journal } = await removedVerificationCheckpoint(f)
      const owner = journal.verification!
      await f.manager.createFromSnapshot({ snapshot: owner.snapshot, name: owner.worktree.name, setup: [] })
      const writer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: owner.worktree.path, stdio: 'ignore' })
      stop = trackCleanup(() => stopTestChild(writer))
      await once(writer, 'spawn', { signal: AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS) })
      recovered = f.open()
      recovered.start()
      await assert.rejects(recovered.decide(tree.parent.id, { action: 'revise', note: '旧证据不能放行新进程' }, 'claude'), { code: 'conflict' })
      assert.equal(f.fakeHub.prompts.length, 3)
      assert.equal(f.store.journals().length, 1)
      assert.equal(existsSync(owner.worktree.path), true)
      await stop()
      f.fakeHub.scripts.push({ kind: 'deferred' })
      await recovered.decide(tree.parent.id, { action: 'revise', note: '新进程已停止后重试' }, 'claude')
      await f.turn(4)
      assert.deepEqual(f.store.journals(), [])
      assert.equal(existsSync(owner.worktree.path), false)
    } finally { await stop?.(); await recovered?.dispose(); await f.close() }
  })

  for (const writers of [false, true]) {
    it(`requires a fresh ancestor proof for a missing recreation generation (writers=${writers})`, async () => {
      let ancestor = ''
      let inspected = 0
      const f = await leadGitFixture({ quiescence: async (scope) => {
        if (!scope.worktree || !existsSync(scope.worktree)) return false
        if (scope.worktree === ancestor) { inspected += 1; return !writers }
        return true
      } })
      let recovered: TaskSupervisor | undefined
      try {
        const { tree, journal } = await removedVerificationCheckpoint(f)
        ancestor = join(f.project, '.trident', 'worktrees')
        journal.verification!.removal!.phase = 'recreating'
        f.store.putJournal(journal)
        recovered = f.open()
        recovered.start()
        if (writers) {
          await assert.rejects(recovered.decide(tree.parent.id, { action: 'cancel' }, null), { code: 'conflict' })
          assert.equal(f.store.journals().length, 1)
          assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
        } else {
          await recovered.decide(tree.parent.id, { action: 'cancel' }, null)
          assert.equal(f.store.get(tree.parent.id)!.status, 'cancelled')
          assert.deepEqual(f.store.journals(), [])
        }
        assert.ok(inspected > 0)
        assert.equal(f.fakeHub.prompts.length, 3)
      } finally { await recovered?.dispose(); await f.close() }
    })
  }

  for (const boundary of ['unknown missing', 'wrong binding', 'wrong owner', 'recreated active', 'new generation missing'] as const) {
    it(`keeps verification fail closed at the ${boundary} boundary`, async () => {
      let activePath = ''
      const f = await leadGitFixture({ quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) && scope.worktree !== activePath })
      let recovered: TaskSupervisor | undefined
      try {
        const { tree, journal } = await removedVerificationCheckpoint(f)
        const owner = journal.verification!
        if (boundary === 'unknown missing' || boundary === 'new generation missing') delete owner.removal
        if (boundary === 'new generation missing') owner.stage = 'materializing'
        if (boundary === 'wrong binding') journal.patch += 'changed patch'
        if (boundary === 'wrong owner') owner.worktree.branch = 'trident/someone-else'
        if (boundary === 'recreated active') {
          await f.manager.createFromSnapshot({ snapshot: owner.snapshot, name: owner.worktree.name, setup: [] })
          activePath = owner.worktree.path
          writeFileSync(join(activePath, 'live.txt'), 'new process owns this generation\n')
        }
        f.store.putJournal(journal)
        recovered = f.open()
        recovered.start()
        await assert.rejects(recovered.decide(tree.parent.id, { action: 'revise', note: '不能跳过验证 owner' }, 'claude'), { code: 'conflict' })
        assert.equal(f.store.get(tree.child.id)!.status, 'awaiting_acceptance')
        assert.equal(f.store.journals().length, 1)
        assert.equal(f.fakeHub.prompts.length, 3)
        await assert.rejects(recovered.decide(tree.parent.id, { action: 'cancel' }, null), { code: 'conflict' })
        assert.ok(f.store.get(tree.parent.id)!.ending)
        if (activePath) assert.equal(readFileSync(join(activePath, 'live.txt'), 'utf8'), 'new process owns this generation\n')
      } finally { activePath = ''; await recovered?.dispose(); await f.close() }
    })
  }
})
