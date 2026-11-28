import './hub-identity-http.test.js'
import assert from 'node:assert/strict'
import './desktop-http.test.js'
import './prompt-images-http.test.js'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Logger } from '@trident/core'
import { TridentError } from '@trident/protocol'
import { createAuthority } from './authority.js'

const chart = (dshActive = true): string => JSON.stringify({
  version: 1,
  members: [
    { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
    { agentId: 'codex', role: 'director', title: '代码总监', reach: 'hub', active: true },
    { agentId: 'dsh', role: 'engineer', title: '代码工程师', reach: 'hub', active: dshActive },
  ],
  project: {
    defaultAssignee: 'codex',
    review: true,
    limits: { maxRepairs: 1, maxReviewRounds: 1, turnTimeoutMs: 1, stallMs: 1 },
    setup: [['node']],
    preamble: [],
    checklist: [],
    gate: { protectedFiles: [], include: [], rules: [], commands: [] },
  },
})

const request = (caller?: string): IncomingMessage => ({
  headers: caller === undefined ? {} : { 'x-trident-caller': caller },
  headersDistinct: caller === undefined ? {} : { 'x-trident-caller': [caller] },
}) as IncomingMessage

const logger = (warnings: unknown[]): Logger => ({
  debug() {},
  info() {},
  warn(_message, meta) { warnings.push(meta) },
  error() {},
  child() { return this },
})

const rejectsForbidden = async (work: () => Promise<void>): Promise<TridentError> => {
  let thrown: unknown
  try {
    await work()
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown instanceof TridentError)
  assert.equal(thrown.code, 'forbidden')
  return thrown
}

describe('createAuthority', () => {
  it('resolves callers and applies direct, management, and owner rules', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trident-authority-'))
    try {
      await writeFile(join(root, 'trident.org.json'), chart())
      const authority = createAuthority({
        repoRoot: root,
        knownAgents: ['claude', 'codex', 'dsh'],
        logger: logger([]),
      })
      assert.deepEqual(await authority.caller(request()), { kind: 'owner' })
      assert.deepEqual(await authority.caller(request('claude')), { kind: 'agent', agentId: 'claude' })
      assert.deepEqual(await authority.caller(request('unregistered')), { kind: 'guest', claimed: 'unregistered' })
      assert.deepEqual(await authority.caller(request('owner')), { kind: 'guest', claimed: 'owner' })
      assert.deepEqual(await authority.caller(request('mock')), { kind: 'guest', claimed: 'mock' })
      assert.deepEqual(await authority.caller({
        headers: { 'x-trident-caller': 'codex, claude' },
        headersDistinct: { 'x-trident-caller': ['codex', 'claude'] },
      } as unknown as IncomingMessage), { kind: 'agent', agentId: 'codex' })

      await authority.requireDirect(await authority.caller(request('claude')), ['codex'])
      await authority.requireDirect(await authority.caller(request('codex')), ['dsh'])
      const upward = await rejectsForbidden(() => authority.requireDirect(
        { kind: 'agent', agentId: 'dsh' }, ['codex'],
      ))
      assert.match(upward.message, /只能从高往低派/)
      await rejectsForbidden(() => authority.requireDirect(
        { kind: 'guest', claimed: 'unregistered' }, [],
      ))
      await rejectsForbidden(() => authority.requireDirect(
        { kind: 'agent', agentId: 'codex' }, ['dsh', 'claude'],
      ))
      await authority.requireManage({ kind: 'agent', agentId: 'codex' }, 'dsh')
      await rejectsForbidden(() => authority.requireManage({ kind: 'agent', agentId: 'dsh' }, 'codex'))
      authority.requireOwner({ kind: 'owner' }, '回答权限请求')
      assert.throws(() => authority.requireOwner({ kind: 'agent', agentId: 'claude' }, '回答权限请求'), {
        code: 'forbidden',
      })
      assert.throws(
        () => authority.requireOwner({ kind: 'guest', claimed: 'unregistered' }, '回答权限请求'),
        (error: unknown) => error instanceof TridentError
          && error.code === 'forbidden'
          && error.message.includes('访客（unregistered）'),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('allows agents without a chart while keeping guests read-only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trident-authority-'))
    const warnings: unknown[] = []
    try {
      const authority = createAuthority({
        repoRoot: root,
        knownAgents: ['claude', 'codex', 'dsh'],
        logger: logger(warnings),
      })
      await authority.requireDirect({ kind: 'agent', agentId: 'dsh' }, ['codex'])
      await rejectsForbidden(() => authority.requireDirect({ kind: 'guest', claimed: 'mock' }, ['dsh']))
      assert.deepEqual(warnings, [])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('uses a broken chart as no chart once and reloads changed mtimes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trident-authority-'))
    const file = join(root, 'trident.org.json')
    const warnings: unknown[] = []
    try {
      await writeFile(file, '{')
      const authority = createAuthority({
        repoRoot: root,
        knownAgents: ['claude', 'codex', 'dsh'],
        logger: logger(warnings),
      })
      await authority.requireDirect({ kind: 'agent', agentId: 'dsh' }, ['codex'])
      await authority.requireDirect({ kind: 'agent', agentId: 'dsh' }, ['codex'])
      assert.equal(warnings.length, 1)

      await writeFile(file, chart(false))
      const changed = new Date(Date.now() + 5_000)
      await utimes(file, changed, changed)
      await rejectsForbidden(() => authority.requireDirect({ kind: 'agent', agentId: 'codex' }, ['dsh']))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
