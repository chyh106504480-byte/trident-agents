import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { CLAUDE_SHARED_TAG, TridentError } from '@trident/protocol'
import type { AgentDescriptor, CreateSessionOptions, SessionRecord } from '@trident/protocol'
import type { ClaudeSdk } from './claude-conversations.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { createHub } from './registry.js'
import type { HubOptions } from './registry.js'
import { createSessionStore } from './session-store.js'
import { deferredTest } from './test-support.js'

const nativeId = 'cf3e42cc-36a3-4fe8-bd08-7b793f723705'
const otherId = '21ccaf7b-c44f-435c-9d4e-69b0d28b78ac'
const descriptor: AgentDescriptor = {
  id: 'mock', kind: 'claude', label: 'Claude Code', blurb: '', transport: 'acp', command: '', args: [], enabled: true,
}

const fixture = async (t: TestContext, descriptors = [descriptor], releaseWaitMs = 0) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'trident-claude-hub-')))
  const cwd = join(root, 'project')
  const configDir = join(root, 'config')
  const sessions = join(configDir, 'sessions')
  const desktopStoreDir = join(root, 'sidebar')
  const org = join(desktopStoreDir, 'account', 'org')
  await Promise.all([cwd, sessions, org].map(dir => mkdir(dir, { recursive: true })))
  const infos = new Map<string, SDKSessionInfo>([[nativeId, {
    sessionId: nativeId, cwd, summary: 'SDK title', lastModified: 10, createdAt: 2,
  }]])
  const renames: string[][] = []
  const urls: string[] = []
  const logs: string[] = []
  const isAlive = t.mock.fn((_pid: number) => true)
  const sdk: ClaudeSdk = {
    listSessions: async () => [...infos.values()],
    getSessionInfo: async id => infos.get(id),
    getSessionMessages: async () => [],
    renameSession: async (id, title) => { renames.push([id, title]) },
  }
  const bus = createEventBus()
  const store = createSessionStore({ dataDir: join(root, 'hub') })
  const hubOptions: HubOptions = {
    repoRoot: root, store, bus, logger: createLogger('claude-test', line => logs.push(line)), descriptors,
    healthRefreshMs: 0, stallWarnMs: 0, protectedPaths: [store.dataDir],
    claude: { sdk, configDir, desktopStoreDir, releaseWaitMs, parkedPollMs: 0, isAlive,
      openUrl: async url => { urls.push(url); return true } },
  }
  const hub = createHub(hubOptions)
  const holder = async (pid: number, entrypoint: string | null, sessionId = nativeId) =>
    writeFile(join(sessions, pid + '.json'), JSON.stringify({ sessionId, pid, entrypoint, status: 'idle' }))
  const removeHolder = async (pid: number) => rm(join(sessions, pid + '.json'))

  // Give the built-in mock a native Claude UUID when the hub creates a live session.
  const adapter = hub.adapter('mock')
  t.mock.method(adapter, 'createSession', async (options: CreateSessionOptions) => {
    await adapter.resumeSession(nativeId, options.cwd)
    return { externalId: nativeId, models: [], efforts: [], model: null, effort: null }
  })
  t.after(async () => {
    await hub.dispose()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { hub, hubOptions, store, adapter, bus, sdk, infos, renames, urls, logs, holder, removeHolder, isAlive, cwd, org, desktopStoreDir }
}

test('a shared turn refuses live foreign holders before any write and releases before every turn.end', async t => {
  const { hub, adapter, bus, holder, removeHolder } = await fixture(t)
  const record = await hub.adoptClaudeConversation(nativeId, 'owner')
  const resume = t.mock.method(adapter, 'resumeSession')
  const before = hub.events(record.id)
  for (const entrypoint of ['claude-desktop', 'sdk-ts']) {
    await holder(123, entrypoint)
    await assert.rejects(hub.prompt(record.id, 'refused'), (error: unknown) => (
      error instanceof TridentError && error.code === 'conflict' && error.message.includes('123')
      && error.message.includes(entrypoint === 'claude-desktop' ? '桌面版' : entrypoint)
    ))
    assert.deepEqual(hub.events(record.id), before)
    assert.equal(resume.mock.callCount(), 0)
    await removeHolder(123)
  }
  const order: string[] = []
  const close = adapter.closeSession.bind(adapter)
  t.mock.method(adapter, 'closeSession', async (id: string) => {
    await close(id)
    order.push('closed')
  })
  bus.subscribe({ sessionIds: [record.id], kinds: ['turn.end'] }, event => {
    if (event.kind === 'turn.end') order.push(event.stopReason)
  })
  assert.equal((await hub.promptAndWait(record.id, 'ok')).stopReason, 'end_turn')
  assert.equal((await hub.promptAndWait(record.id, '[fail]')).stopReason, 'error')
  const cancelled = bus.once({ sessionIds: [record.id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
  await hub.prompt(record.id, '[stall]')
  await hub.cancel(record.id)
  await cancelled
  assert.deepEqual(order, ['closed', 'end_turn', 'closed', 'error', 'closed', 'cancelled'])
  assert.equal(resume.mock.callCount(), 3)
})

test('a new shared turn waits for a cancelled turn to finish releasing its adapter', async t => {
  const { hub, adapter, bus } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, 'owner')
  const entered = deferredTest()
  const finish = deferredTest()
  const close = adapter.closeSession.bind(adapter)
  const closes = t.mock.method(adapter, 'closeSession', async (externalId: string) => {
    entered.resolve()
    await finish.promise
    return close(externalId)
  })
  const ended: string[] = []
  bus.subscribe({ sessionIds: [id], kinds: ['turn.end'] }, event => {
    if (event.kind === 'turn.end') ended.push(event.stopReason)
  })
  await hub.prompt(id, '[stall]')
  await hub.cancel(id)
  await entered.promise
  const next = hub.promptAndWait(id, 'next')
  assert.deepEqual(ended, [])
  assert.equal(hub.events(id).filter(event => event.kind === 'message' && event.role === 'user').length, 1)
  finish.resolve()
  assert.equal((await next).stopReason, 'end_turn')
  assert.deepEqual(ended, ['cancelled', 'end_turn'])
  assert.equal(closes.mock.callCount(), 2)
})

test('a lingering SDK holder blocks the next turn until its registration disappears', async t => {
  const { hub, adapter, holder, removeHolder, logs } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const prompt = adapter.prompt.bind(adapter)
  t.mock.method(adapter, 'prompt').mock.mockImplementationOnce(async (...args: Parameters<typeof prompt>) => {
    await holder(77, 'sdk-ts')
    return prompt(...args)
  })
  await hub.promptAndWait(id, 'first')
  assert.ok(logs.some(line => line.includes('WARN') && line.includes('77')))
  const before = hub.events(id)
  await assert.rejects(hub.prompt(id, 'busy'), { code: 'conflict', message: /sdk-ts.*77/ })
  assert.deepEqual(hub.events(id), before)
  await removeHolder(77)
  assert.equal((await hub.promptAndWait(id, 'second')).stopReason, 'end_turn')
})

test('a non-SDK holder arriving during resume causes release and conflict before the prompt is recorded', async t => {
  const { hub, adapter, holder, removeHolder } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const before = hub.events(id)
  let foreign: string | null = null
  const resume = adapter.resumeSession.bind(adapter)
  t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof resume>) => {
    await resume(...args)
    await holder(11, 'sdk-ts')
    await holder(12, null)
    if (foreign) await holder(13, foreign)
  })
  const close = adapter.closeSession.bind(adapter)
  const closes = t.mock.method(adapter, 'closeSession', async (externalId: string) => {
    await close(externalId)
    await Promise.all([removeHolder(11), removeHolder(12)])
  })
  const prompts = t.mock.method(adapter, 'prompt')
  for (foreign of ['claude-desktop', 'cli']) {
    await assert.rejects(hub.prompt(id, 'refused'), {
      code: 'conflict', message: foreign === 'cli' ? /cli.*13/ : /桌面版占用（进程 13）/,
    })
    assert.deepEqual(hub.events(id), before)
    await removeHolder(13)
  }
  assert.equal(prompts.mock.callCount(), 0)
  assert.equal(closes.mock.callCount(), 2)
  foreign = null
  assert.equal((await hub.promptAndWait(id, 'only our holders')).stopReason, 'end_turn')
})

test('a prompt arriving during handoff waits for release and checks holders that arrived after the close snapshot', async t => {
  const { hub, adapter, cwd, holder, removeHolder, isAlive, urls, logs } = await fixture(t, [descriptor], 3000)
  const { id } = await hub.createSession('mock', { cwd })
  await holder(111, 'sdk-ts')
  const polled = deferredTest()
  let closed = false
  const close = adapter.closeSession.bind(adapter)
  const closes = t.mock.method(adapter, 'closeSession', async (externalId: string) => {
    await close(externalId)
    await holder(222, 'claude-desktop')
    closed = true
  })
  isAlive.mock.mockImplementation(pid => {
    if (closed && pid === 111) polled.resolve()
    return true
  })
  const handoff = assert.rejects(hub.shareWithClaudeDesktop(id), { code: 'conflict', message: /222/ })
  await polled.promise
  const next = assert.rejects(hub.prompt(id, 'foreign holder'), { code: 'conflict', message: /222/ })
  assert.deepEqual(urls, [])
  await removeHolder(111)
  await Promise.all([handoff, next])
  assert.deepEqual(urls, [])
  assert.equal(closes.mock.callCount(), 1)
  assert.ok(!logs.some(line => line.includes('进程仍在登记')))
  assert.ok(!hub.events(id).some(event => event.kind === 'message'))
})

test('a failed post-turn release publishes an error before the original turn.end and retries next turn', async t => {
  const { hub, adapter, logs } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const close = t.mock.method(adapter, 'closeSession')
  close.mock.mockImplementationOnce(async () => { throw new Error('close failed') })
  const first = await hub.promptAndWait(id, 'first')
  assert.equal(first.stopReason, 'end_turn')
  assert.equal(first.error, undefined)
  assert.ok(logs.some(line => line.includes('WARN') && line.includes('close failed')))
  const terminal = hub.events(id).filter(event => event.kind === 'error' || event.kind === 'turn.end')
  assert.deepEqual(terminal.map(e => e.kind), ['error', 'turn.end'])
  assert.ok(terminal[0].kind === 'error' && terminal[0].code === 'adapter_failed')
  assert.match(terminal[0].message, /这一轮已结束.*close failed.*下一轮会重试/)
  assert.equal((await hub.promptAndWait(id, 'second')).stopReason, 'end_turn')
  assert.equal(close.mock.callCount(), 3)
})

test('a stuck after-turn close times out at ten seconds and stays tracked until ACP replies', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(adapter, 'prompt', async () => ({ stopReason: 'cancelled' }))
  const closing = deferredTest()
  const lateReply = deferredTest()
  const closeSession = adapter.closeSession.bind(adapter)
  const close = t.mock.method(adapter, 'closeSession')
  close.mock.mockImplementationOnce(async id => { closing.resolve(); await lateReply.promise; await closeSession(id) })
  const turn = hub.promptAndWait(id, 'first')
  await closing.promise
  t.mock.timers.tick(9999)
  await new Promise<void>(resolve => setImmediate(resolve))
  const endedEarly = hub.events(id).some(e => e.kind === 'turn.end')
  t.mock.timers.tick(1)
  await new Promise<void>(resolve => setImmediate(resolve))
  const beforeReply = hub.events(id).filter(e => e.kind === 'error' || e.kind === 'turn.end')
  try {
    await Promise.all([hub.claudeHolders(nativeId), hub.claudeHolders(nativeId)])
    await assert.rejects(hub.prompt(id, 'still closing'), { code: 'adapter_failed', message: /超时/ })
    assert.equal(close.mock.callCount(), 1)
  } finally {
    lateReply.resolve()
    t.mock.timers.reset()
  }
  assert.equal((await turn).stopReason, 'cancelled')
  assert.equal(endedEarly, false)
  assert.deepEqual(beforeReply.map(e => e.kind), ['error', 'turn.end'])
  assert.ok(beforeReply[0].kind === 'error' && beforeReply[0].code === 'adapter_failed')
  assert.match(beforeReply[0].message, /超时/)
  await close.mock.calls[0].result
  await hub.promptAndWait(id, 'next turn')
  assert.equal(close.mock.callCount(), 2)
})

test('a live holder blocks desktop import until a sidebar entry confirms the conversation is listed', async t => {
  const { hub, cwd, holder, org, urls, renames } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd })
  await holder(29, 'claude-desktop')
  await assert.rejects(hub.shareWithClaudeDesktop(id), { code: 'conflict', message: /桌面版占用（进程 29）/ })
  assert.deepEqual([urls, renames], [[], []])
  await writeFile(join(org, 'local_import.json'), JSON.stringify({ cliSessionId: nativeId }))
  assert.equal((await hub.shareWithClaudeDesktop(id)).opened, true)
  await assert.rejects(hub.prompt(id, 'busy'), { code: 'conflict', message: /桌面版占用（进程 29）/ })
})

test('parked shared settings only publish updates and are reapplied at the next resume', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const resume = t.mock.method(adapter, 'resumeSession')
  const model = t.mock.method(adapter, 'setModel')
  const effort = t.mock.method(adapter, 'setEffort')
  await hub.setModel(id, 'mock-thinking')
  await hub.setEffort(id, 'deep')
  await hub.setModel(id, 'mock-fast')
  assert.equal(hub.session(id).effort, null)
  await hub.setEffort(id, 'fast')
  assert.deepEqual([resume, model, effort].map(method => method.mock.callCount()), [0, 0, 0])
  await hub.promptAndWait(id, 'apply')
  assert.equal(resume.mock.callCount(), 1)
  assert.deepEqual(model.mock.calls[0].arguments, [nativeId, 'mock-fast'])
  assert.deepEqual(effort.mock.calls[0].arguments, [nativeId, 'fast'])
})

test('a parked model choice honors the advertised catalog, then the stored catalog, without resuming', async t => {
  const { hub, store, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const resume = t.mock.method(adapter, 'resumeSession')
  await assert.rejects(hub.setModel(id, 'unknown'), { code: 'bad_request' })
  assert.equal(hub.session(id).model, null)
  adapter.advertisedModels = () => null
  await hub.setModel(id, 'no-catalog')
  store.saveAgentModels('mock', [{ value: 'cached', name: 'Cached' }])
  const before = hub.events(id)
  await assert.rejects(hub.setModel(id, 'unknown'), { code: 'bad_request' })
  assert.deepEqual(hub.events(id), before)
  assert.equal(hub.session(id).model, 'no-catalog')
  await hub.setModel(id, 'cached')
  assert.equal(hub.session(id).model, 'cached')
  assert.equal(resume.mock.callCount(), 0)
})

test('the sharing tag belongs to the hub on create and tag replacement', async t => {
  const { hub, cwd } = await fixture(t)
  const plain = await hub.createSession('mock', { cwd, tags: ['note', ' ' + CLAUDE_SHARED_TAG] })
  assert.deepEqual(plain.tags, ['note'])
  await hub.setSessionTags(plain.id, [CLAUDE_SHARED_TAG, 'next'])
  assert.deepEqual(hub.session(plain.id).tags, ['next'])
  const adopted = await hub.adoptClaudeConversation(nativeId, 'owner')
  assert.equal(adopted.id, plain.id)
  const update = hub.events(plain.id).at(-1)
  assert.ok(update?.kind === 'session.updated')
  assert.deepEqual(update.patch, { tags: ['next', CLAUDE_SHARED_TAG], externalId: nativeId })
  await hub.setSessionTags(plain.id, ['other'])
  assert.deepEqual(hub.session(plain.id).tags, ['other', CLAUDE_SHARED_TAG])
})

test('adoption checks the cwd, creates one binding on a race, preserves the opener and reopens closed sessions', async t => {
  const { hub, adapter, cwd, infos, store } = await fixture(t)
  const start = t.mock.method(adapter, 'start')
  const resume = t.mock.method(adapter, 'resumeSession')
  const [first, duplicate] = await Promise.all([
    hub.adoptClaudeConversation(nativeId, 'owner'), hub.adoptClaudeConversation(nativeId, 'owner'),
  ])
  assert.equal(first.id, duplicate.id)
  assert.equal(hub.sessions().length, 1)
  assert.deepEqual({ ...first, id: '', createdAt: 0, updatedAt: 0 }, {
    id: '', agentId: 'mock', externalId: nativeId, cwd, title: 'SDK title', status: 'idle', model: null, effort: null,
    tags: ['opened-by:owner', CLAUDE_SHARED_TAG], access: 'workspace-write', hubTools: true, leadTaskId: null, resumeId: null,
    parkedPrompt: null, error: null, lastStopReason: null, createdAt: 0, updatedAt: 0,
  })
  assert.deepEqual(hub.events(first.id).map(event => event.kind), ['session.created', 'session.updated'])
  const update = hub.events(first.id)[1]
  assert.ok(update.kind === 'session.updated')
  assert.deepEqual(update.patch, { tags: first.tags, externalId: nativeId })
  await hub.closeSession(first.id)
  const reopened = await hub.adoptClaudeConversation(nativeId, 'different')
  assert.equal(reopened.id, first.id)
  assert.equal(reopened.status, 'idle')
  assert.deepEqual(reopened.tags, first.tags)
  assert.equal((await hub.adoptClaudeConversation(nativeId.toUpperCase(), null)).id, first.id)
  assert.deepEqual([start.mock.callCount(), resume.mock.callCount()], [0, 0])
  assert.equal((await hub.promptAndWait(reopened.id, 'reopened')).stopReason, 'end_turn')
  await assert.rejects(hub.adoptClaudeConversation(otherId, null), { code: 'session_not_found' })
  for (const unsafe of [undefined, '/', store.dataDir, join(cwd, 'missing')]) {
    infos.set(otherId, { sessionId: otherId, summary: 'refused', lastModified: 2, cwd: unsafe })
    await assert.rejects(hub.adoptClaudeConversation(otherId, null), { code: 'bad_request' })
  }
  assert.equal(hub.sessions().length, 1)
})

test('handoff checks eligibility before tagging, renaming or opening a transcript', async t => {
  const { hub, store, cwd, infos, urls, renames } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd })
  const cases: [Partial<SessionRecord>, string][] = [
    [{ status: 'running' }, 'session_busy'], [{ status: 'closed' }, 'bad_request'],
    [{ tags: ['task:tsk_aaaaaaaaaaaa'] }, 'bad_request'], [{ leadTaskId: 'tsk_aaaaaaaaaaaa' }, 'bad_request'],
    [{ agentId: 'other-agent' }, 'bad_request'],
  ]
  for (const [patch, code] of cases) {
    store.updateSession(id, { status: 'idle', tags: [], agentId: 'mock', leadTaskId: null, ...patch })
    await assert.rejects(hub.shareWithClaudeDesktop(id), { code })
  }
  store.updateSession(id, { agentId: 'mock' })
  infos.clear()
  await assert.rejects(hub.shareWithClaudeDesktop(id), { code: 'bad_request', message: /先聊一轮再交给桌面版/ })
  assert.ok(!hub.session(id).tags.includes(CLAUDE_SHARED_TAG))
  assert.deepEqual([urls, renames], [[], []])
})

test('adopt refuses task and lead bindings before tagging, reopening or releasing them', async t => {
  const { hub, store, adapter, cwd } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd })
  const close = t.mock.method(adapter, 'closeSession')
  for (const patch of [
    { tags: ['task:tsk_aaaaaaaaaaaa'], status: 'running' },
    { tags: [], leadTaskId: 'tsk_aaaaaaaaaaaa', status: 'closed' },
  ] as const) {
    store.updateSession(id, { ...patch, tags: [...patch.tags] })
    const before = hub.exportSession(id)
    await assert.rejects(hub.adoptClaudeConversation(nativeId, 'owner'), {
      code: 'bad_request', message: '任务会话不能和桌面版共用。',
    })
    assert.deepEqual(hub.exportSession(id), before)
  }
  assert.equal(close.mock.callCount(), 0)
})

test('adopting an ordinary running binding tags it immediately and releases it at turn completion', async t => {
  const { hub, cwd, adapter, bus } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd })
  const finish = deferredTest()
  t.mock.method(adapter, 'prompt', async () => { await finish.promise; return { stopReason: 'end_turn' } })
  const close = t.mock.method(adapter, 'closeSession')
  await hub.prompt(id, 'already running')
  try {
    await assert.rejects(hub.openInClaudeDesktop(nativeId), { code: 'session_busy' })
    const binding = await hub.adoptClaudeConversation(nativeId, 'owner')
    assert.equal(binding.id, id)
    assert.equal(binding.status, 'running')
    assert.ok(binding.tags.includes(CLAUDE_SHARED_TAG))
    assert.equal(close.mock.callCount(), 0)
    const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
    finish.resolve()
    await end
    assert.equal(close.mock.callCount(), 1)
  } finally {
    finish.resolve()
  }
})

test('adopt validates the transcript and the stored canonical directory before changing a binding', async t => {
  const { hub, store, adapter, cwd, infos } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd })
  const close = t.mock.method(adapter, 'closeSession')
  const info = infos.get(nativeId)!
  infos.clear()
  let before = hub.exportSession(id)
  await assert.rejects(hub.adoptClaudeConversation(nativeId, 'owner'), {
    code: 'bad_request', message: '这条会话还没有对话记录。',
  })
  assert.deepEqual(hub.exportSession(id), before)
  infos.set(nativeId, info)
  const alias = cwd + '-link'
  await symlink(cwd, alias)
  store.updateSession(id, { cwd: alias, status: 'closed' })
  before = hub.exportSession(id)
  await assert.rejects(hub.adoptClaudeConversation(nativeId, 'owner'), { code: 'bad_request', message: /实际指向/ })
  assert.deepEqual(hub.exportSession(id), before)
  assert.equal(close.mock.callCount(), 0)
})

for (const operation of ['closeSession', 'deleteSession'] as const) {
  test(`${operation} waits for a parked prompt to finish its admission`, async t => {
    const { hub, store, adapter, bus } = await fixture(t)
    const { id } = await hub.adoptClaudeConversation(nativeId, null)
    const resuming = deferredTest()
    const allowResume = deferredTest()
    const finish = deferredTest()
    const resume = adapter.resumeSession.bind(adapter)
    t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof resume>) => {
      resuming.resolve()
      await allowResume.promise
      await resume(...args)
    })
    t.mock.method(adapter, 'prompt', async () => { await finish.promise; return { stopReason: 'end_turn' } })
    const close = t.mock.method(adapter, 'closeSession')
    const accepted = hub.prompt(id, 'accepted before closing')
    await resuming.promise
    const closing = hub[operation](id)
    await new Promise<void>(resolve => setImmediate(resolve))
    const statusDuringResume = store.getSession(id)?.status
    allowResume.resolve()
    try {
      await Promise.all([accepted, closing])
      assert.equal(statusDuringResume, 'idle')
      assert.equal(store.getSession(id)?.status, operation === 'closeSession' ? 'closed' : undefined)
      const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
      finish.resolve()
      await end
      assert.equal(close.mock.callCount(), 1)
    } finally {
      finish.resolve()
    }
  })
}

test('an unshared turn releases its captured adapter when its row closes or disappears during the turn', async t => {
  const { hub, store, adapter, bus, cwd } = await fixture(t)
  const close = t.mock.method(adapter, 'closeSession')
  for (const status of ['closed', 'deleted']) {
    const { id } = await hub.createSession('mock', { cwd })
    const finish = deferredTest()
    t.mock.method(adapter, 'prompt').mock.mockImplementationOnce(async () => {
      await finish.promise
      return { stopReason: 'end_turn' }
    })
    await hub.prompt(id, 'still running')
    if (status === 'closed') store.updateSession(id, { status })
    else store.deleteSession(id)
    const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
    finish.resolve()
    await end
    assert.equal(close.mock.calls.at(-1)?.arguments[0], nativeId)
    if (status === 'deleted') assert.deepEqual(store.listEvents(id), [])
  }
  assert.equal(close.mock.callCount(), 2)
})

test('adopting a transcript after its previous live binding was deleted starts on a fresh resume', async t => {
  const { hub, adapter, cwd } = await fixture(t)
  const old = await hub.createSession('mock', { cwd })
  await hub.deleteSession(old.id)
  const close = t.mock.method(adapter, 'closeSession')
  const resume = t.mock.method(adapter, 'resumeSession')
  const adopted = await hub.adoptClaudeConversation(nativeId, 'owner')
  assert.notEqual(adopted.id, old.id)
  assert.equal((await hub.promptAndWait(adopted.id, 'back')).stopReason, 'end_turn')
  assert.equal(resume.mock.callCount(), 1)
  assert.equal(close.mock.callCount(), 1)
})

test('handoff closes the adapter, titles only a confirmed new import and opens its native resume link', async t => {
  const { hub, cwd, org, adapter, renames, urls, desktopStoreDir } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd, title: 'Trident title' })
  const close = t.mock.method(adapter, 'closeSession')
  const url = 'claude://resume?session=' + nativeId
  const first = await hub.shareWithClaudeDesktop(id)
  assert.deepEqual(first, { session: hub.session(id), url, opened: true })
  assert.ok(first.session.tags.includes(CLAUDE_SHARED_TAG))
  assert.equal(first.session.status, 'idle')
  const update = hub.events(id).at(-1)
  assert.ok(update?.kind === 'session.updated')
  assert.deepEqual(update.patch, { tags: first.session.tags, externalId: nativeId })
  assert.deepEqual(close.mock.calls.map(call => call.arguments), [[nativeId]])
  await writeFile(join(org, 'local_import.json'), JSON.stringify({ cliSessionId: otherId, priorCliSessionIds: [nativeId] }))
  await hub.renameSession(id, 'New Trident title')
  await hub.shareWithClaudeDesktop(id)
  await rm(desktopStoreDir, { recursive: true })
  await hub.shareWithClaudeDesktop(id)
  assert.deepEqual(renames, [[nativeId, 'Trident title']])
  assert.deepEqual(urls, [url, url, url])
  assert.equal(close.mock.callCount(), 1)
  const before = hub.exportSession(id)
  assert.deepEqual(await hub.openInClaudeDesktop(nativeId), { url, opened: true })
  assert.deepEqual(hub.exportSession(id), before)
})

test('opening a native ID hands off its open binding and requires an existing transcript for every launch', async t => {
  const { hub, cwd, infos, sdk, adapter, urls, renames } = await fixture(t)
  const { id } = await hub.createSession('mock', { cwd, title: 'Bound title' })
  const close = t.mock.method(adapter, 'closeSession')
  const info = infos.get(nativeId)!
  infos.clear()
  for (const missing of [nativeId, otherId]) {
    await assert.rejects(hub.openInClaudeDesktop(missing), { code: 'session_not_found' })
  }
  assert.deepEqual([urls, renames, hub.session(id).tags], [[], [], []])
  infos.set(nativeId, info)
  const lookup = t.mock.method(sdk, 'getSessionInfo')
  const url = 'claude://resume?session=' + nativeId
  assert.deepEqual(await hub.openInClaudeDesktop(nativeId), { url, opened: true })
  assert.equal(lookup.mock.callCount(), 1)
  assert.deepEqual(hub.session(id).tags, [CLAUDE_SHARED_TAG])
  assert.deepEqual(renames, [[nativeId, 'Bound title']])
  assert.deepEqual(close.mock.calls.map(call => call.arguments), [[nativeId]])
  await hub.closeSession(id)
  assert.deepEqual(await hub.openInClaudeDesktop(nativeId), { url, opened: true })
  assert.equal(hub.session(id).status, 'closed')
  assert.deepEqual(urls, [url, url])
})

test('listing and history enrich SDK records with open Claude bindings, desktop records and holders', async t => {
  const { hub, adapter, store, infos, sdk, cwd, org, holder } = await fixture(t)
  const start = t.mock.method(adapter, 'start')
  infos.set(otherId, { sessionId: otherId, summary: ' New\n conversation ', lastModified: 12 })
  const { id } = await hub.adoptClaudeConversation(nativeId, 'owner')
  const { createdAt, updatedAt, ...record } = hub.session(id)
  store.createSession({ ...record, id: 'ses_aaaaaaaaaaaa', agentId: 'codex', externalId: otherId })
  await holder(12, 'cli')
  await writeFile(join(org, 'local_old.json'), JSON.stringify({ cliSessionId: nativeId, isArchived: true }))
  const [newest, oldest] = await hub.claudeConversations()
  assert.deepEqual(newest, { nativeId: otherId, title: 'New conversation', createdAt: null, updatedAt: 12,
    cwd: null, project: null, holders: [], desktop: { listed: false, archived: false }, sessionId: null })
  assert.deepEqual(oldest, { nativeId, title: 'SDK title', createdAt: 2, updatedAt: 10, cwd, project: { root: cwd, name: 'project' },
    holders: [{ pid: 12, entrypoint: 'cli', status: 'idle' }], desktop: { listed: true, archived: true }, sessionId: id })
  const messages = t.mock.method(sdk, 'getSessionMessages', async () => [
    { type: 'user', message: { content: 'first' } }, { type: 'assistant', message: { content: 'last' }, timestamp: 42 },
  ])
  assert.deepEqual(await hub.claudeConversation(nativeId, { limit: 1 }), { conversation: oldest, compacted: false, omitted: 1,
    events: [{ kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'last' }], sessionId: nativeId, seq: 1, ts: 42 }] })
  assert.deepEqual(messages.mock.calls[0].arguments, [nativeId, { includeSystemMessages: true }])
  await hub.closeSession(id)
  assert.equal((await hub.claudeConversations())[1].sessionId, null)
  infos.delete(nativeId)
  await assert.rejects(hub.claudeConversation(nativeId), { code: 'session_not_found' })
  assert.equal(start.mock.callCount(), 0)
})

test('Claude methods require a configured Claude descriptor', async t => {
  const { hub } = await fixture(t, [{ ...descriptor, kind: 'dsh' }])
  for (const run of [() => hub.claudeConversations(), () => hub.claudeConversation(nativeId),
    () => hub.adoptClaudeConversation(nativeId, null), () => hub.openInClaudeDesktop(nativeId),
    () => hub.claudeHolders(nativeId),
    () => hub.shareWithClaudeDesktop('ses_aaaaaaaaaaaa')]) await assert.rejects(run(), { code: 'agent_unavailable' })
})

test('a holder read first releases the hub’s own idle hold left by a failed after-turn release', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const close = t.mock.method(adapter, 'closeSession')
  close.mock.mockImplementationOnce(async () => { throw new Error('close failed') })
  await hub.promptAndWait(id, 'first')
  assert.equal(close.mock.callCount(), 1)
  assert.deepEqual(await hub.claudeHolders(nativeId), [])
  // The read retried the release; a second read finds nothing left to release.
  assert.equal(close.mock.callCount(), 2)
  await hub.claudeHolders(nativeId)
  assert.equal(close.mock.callCount(), 2)
})

test('the holder check reads only the registry for one conversation and drops dead processes', async t => {
  const { hub, holder, isAlive } = await fixture(t)
  assert.deepEqual(await hub.claudeHolders(nativeId), [])
  await holder(501, 'claude-desktop')
  await holder(502, 'sdk-ts')
  await holder(503, 'claude-desktop', otherId)
  isAlive.mock.mockImplementation((pid: number) => pid !== 502)
  assert.deepEqual(await hub.claudeHolders(nativeId), [{ pid: 501, entrypoint: 'claude-desktop', status: 'idle' }])
  await assert.rejects(hub.claudeHolders('not-a-uuid'), { code: 'bad_request' })
})

test('a holder poll between resume and turn acceptance waits for admission before considering a release', async t => {
  const { hub, adapter, holder, isAlive, bus } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const resume = adapter.resumeSession.bind(adapter)
  t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof resume>) => {
    await resume(...args)
    await holder(17, 'sdk-ts')
  })
  // The first live PID is inspected by the post-resume check, while the row still says idle.
  let poll: ReturnType<typeof hub.claudeHolders> | undefined
  isAlive.mock.mockImplementationOnce(() => { poll = hub.claudeHolders(nativeId.toUpperCase()); return true })
  const close = t.mock.method(adapter, 'closeSession')
  const finish = deferredTest()
  t.mock.method(adapter, 'prompt', async () => { await finish.promise; return { stopReason: 'end_turn' } })
  try {
    await hub.prompt(id, 'in admission')
    assert.ok(poll)
    assert.deepEqual(await poll, [{ pid: 17, entrypoint: 'sdk-ts', status: 'idle' }])
    assert.equal(hub.session(id).status, 'running')
    assert.equal(close.mock.callCount(), 0)
    const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
    finish.resolve()
    await end
    assert.equal(close.mock.callCount(), 1)
  } finally {
    finish.resolve()
  }
})

test('parking validates the shared Claude binding and publishes replacement and unpark patches verbatim', async t => {
  const { hub, store, bus, cwd } = await fixture(t)
  const plain = await hub.createSession('mock', { cwd })
  const other = store.createSession({ ...plain, id: 'ses_aaaaaaaaaaaa', agentId: 'codex', tags: [CLAUDE_SHARED_TAG] })
  for (const record of [plain, other]) await assert.rejects(hub.parkPrompt(record.id, 'draft'), { code: 'bad_request' })
  await assert.rejects(hub.unparkPrompt('ses_000000000000'), { code: 'session_not_found' })
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const patches: Partial<SessionRecord>[] = []
  bus.subscribe({ sessionIds: [id], kinds: ['session.updated'] }, event => {
    if (event.kind === 'session.updated') patches.push(event.patch)
  })
  for (const text of ['', ' \n\t ']) await assert.rejects(hub.parkPrompt(id, text), { code: 'bad_request' })
  const first = (await hub.parkPrompt(id, 'first')).parkedPrompt
  const text = '  second\nline  '
  const second = (await hub.parkPrompt(id, text)).parkedPrompt
  assert.ok(first && second && Number.isFinite(second.parkedAt))
  assert.deepEqual(second, { text, parkedAt: second.parkedAt, error: null })
  assert.deepEqual(hub.session(id).parkedPrompt, second)
  assert.deepEqual(await hub.unparkPrompt(id), { text })
  assert.equal(hub.session(id).parkedPrompt, null)
  assert.deepEqual(await hub.unparkPrompt(id), { text: null })
  assert.deepEqual(patches, [{ parkedPrompt: first }, { parkedPrompt: second }, { parkedPrompt: null }, { parkedPrompt: null }])
  await hub.closeSession(id)
  await assert.rejects(hub.parkPrompt(id, 'closed'), { code: 'bad_request' })
})

test('a restarted hub sends a persisted prompt on the five-second poll and stops polling at beginDispose', async t => {
  const { hub, hubOptions, store } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const { parkedPrompt } = await hub.parkPrompt(id, 'after restart')
  await hub.dispose()
  store.close()

  t.mock.timers.enable({ apis: ['setInterval'] })
  const reopened = createSessionStore({ dataDir: store.dataDir })
  const bus = createEventBus()
  const restarted = createHub({ ...hubOptions, store: reopened, bus, claude: { ...hubOptions.claude, parkedPollMs: undefined } })
  try {
    assert.deepEqual(restarted.session(id).parkedPrompt, parkedPrompt)
    const reads = t.mock.method(reopened, 'getSession')
    t.mock.timers.tick(4999)
    assert.equal(reads.mock.callCount(), 0)
    const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
    t.mock.timers.tick(1)
    await end
    assert.equal(restarted.session(id).parkedPrompt, null)
    assert.equal(restarted.events(id).filter(e => e.kind === 'turn.start').length, 1)
    const kept = await restarted.parkPrompt(id, 'for next launch')
    restarted.beginDispose()
    reads.mock.resetCalls()
    t.mock.timers.tick(10_000)
    await restarted.sendParkedPrompts()
    assert.equal(reads.mock.callCount(), 0)
    assert.deepEqual(restarted.session(id).parkedPrompt, kept.parkedPrompt)
  } finally {
    await restarted.dispose()
    reopened.close()
  }
})

test('a disabled timer leaves drafts waiting and shutdown during resume preserves the pending draft', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { hub, store, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const { parkedPrompt } = await hub.parkPrompt(id, 'resume after shutdown')
  const reads = t.mock.method(store, 'getSession')
  t.mock.timers.tick(15_000)
  assert.equal(reads.mock.callCount(), 0)
  const resume = adapter.resumeSession.bind(adapter)
  t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof resume>) => {
    await resume(...args)
    hub.beginDispose()
  })
  const close = t.mock.method(adapter, 'closeSession')
  await hub.sendParkedPrompts()
  assert.equal(close.mock.callCount(), 1)
  assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
  assert.equal(hub.events(id).filter(e => e.kind === 'turn.start').length, 0)
})

test('concurrent parked passes record one user message and one accepted turn, then publish the clear', async t => {
  const { hub, adapter, bus } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const text = ' send once\n'
  await hub.parkPrompt(id, text)
  const dispatch = adapter.prompt.bind(adapter)
  let draftAtDispatch: SessionRecord['parkedPrompt']
  const prompt = t.mock.method(adapter, 'prompt', (...args: Parameters<typeof dispatch>) => {
    draftAtDispatch = hub.session(id).parkedPrompt
    return dispatch(...args)
  })
  const end = bus.once({ sessionIds: [id], kinds: ['turn.end'] }, { timeoutMs: 3000 })
  await Promise.all([hub.sendParkedPrompts(), hub.sendParkedPrompts()])
  await end
  await hub.sendParkedPrompts()
  assert.equal(hub.session(id).parkedPrompt, null)
  assert.equal(prompt.mock.callCount(), 1)
  assert.equal(draftAtDispatch, null)
  const events = hub.events(id)
  const user = events.flatMap(e => e.kind === 'message' && e.role === 'user' ? [e.content] : [])
  assert.deepEqual(user, [[{ type: 'text', text }]])
  const starts = events.filter(e => e.kind === 'turn.start')
  const clears = events.filter(e => e.kind === 'session.updated' && e.patch.parkedPrompt === null)
  assert.equal(starts.length, 1)
  assert.equal(clears.length, 1)
  assert.ok(starts[0].seq < clears[0].seq)
})

test('park and unpark refuse edits while the parked turn is being admitted', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const { parkedPrompt } = await hub.parkPrompt(id, 'original')
  const resuming = deferredTest()
  const finish = deferredTest()
  const resume = adapter.resumeSession.bind(adapter)
  t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof resume>) => {
    resuming.resolve()
    await finish.promise
    await resume(...args)
  })
  const pass = hub.sendParkedPrompts()
  try {
    await resuming.promise
    await assert.rejects(hub.parkPrompt(id, 'replacement'), { code: 'session_busy' })
    await assert.rejects(hub.unparkPrompt(id), { code: 'session_busy' })
    assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
  } finally {
    finish.resolve()
    await pass
  }
  assert.deepEqual(await hub.unparkPrompt(id), { text: null })
})

test('a parked pass releases its own idle hold and waits for a remaining desktop holder', async t => {
  const { hub, adapter, holder, removeHolder } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const originalClose = adapter.closeSession.bind(adapter)
  const close = t.mock.method(adapter, 'closeSession')
  close.mock.mockImplementationOnce(async () => { throw new Error('first release failed') })
  await hub.promptAndWait(id, 'previous turn')
  await holder(11, 'sdk-ts')
  await holder(22, 'claude-desktop')
  close.mock.mockImplementationOnce(async externalId => { await originalClose(externalId); await removeHolder(11) })
  const prompt = t.mock.method(adapter, 'prompt')
  const { parkedPrompt } = await hub.parkPrompt(id, 'when free')
  await hub.sendParkedPrompts()
  assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
  assert.equal(close.mock.callCount(), 2)
  assert.equal(prompt.mock.callCount(), 0)
  await removeHolder(22)
  await hub.sendParkedPrompts()
  assert.equal(hub.session(id).parkedPrompt, null)
  assert.equal(prompt.mock.callCount(), 1)
})

test('a queued pass checks the parking timestamp even when a replacement has identical text', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const now = t.mock.method(Date, 'now', () => 1000)
  const resume = t.mock.method(adapter, 'resumeSession')
  await hub.parkPrompt(id, 'same text')
  const pass = hub.sendParkedPrompts()
  now.mock.mockImplementation(() => 1001)
  const replacement = await hub.parkPrompt(id, 'same text')
  await pass
  assert.deepEqual(hub.session(id).parkedPrompt, replacement.parkedPrompt)
  assert.equal(resume.mock.callCount(), 0)
})

for (const edit of ['replace', 'unpark'] as const) {
  test(`the owner can ${edit} during a holder read without a stale send or error`, async t => {
    const { hub, adapter, holder, isAlive } = await fixture(t)
    const { id } = await hub.adoptClaudeConversation(nativeId, null)
    t.mock.method(Date, 'now', () => 1000)
    await hub.parkPrompt(id, 'old text')
    await holder(55, 'cli')
    const resume = t.mock.method(adapter, 'resumeSession')
    let change: Promise<unknown> | undefined
    isAlive.mock.mockImplementation(() => false)
    isAlive.mock.mockImplementationOnce(() => {
      if (edit === 'replace') {
        change = hub.parkPrompt(id, 'new text')
        return false
      }
      change = hub.unparkPrompt(id)
      throw new Error('registry read failed after unpark')
    })
    await hub.sendParkedPrompts()
    assert.ok(change)
    await change
    assert.equal(resume.mock.callCount(), 0)
    assert.deepEqual(hub.session(id).parkedPrompt, edit === 'replace' ? { text: 'new text', parkedAt: 1000, error: null } : null)
  })
}

for (const code of ['session_busy', 'conflict'] as const) {
  test(`a ${code} turn refusal leaves the same parked prompt waiting for a later pass`, async t => {
    const { hub, adapter } = await fixture(t)
    const { id } = await hub.adoptClaudeConversation(nativeId, null)
    const { parkedPrompt } = await hub.parkPrompt(id, 'try again')
    t.mock.method(adapter, 'resumeSession').mock.mockImplementationOnce(async () => { throw new TridentError(code, 'try later') })
    const before = hub.events(id)
    await hub.sendParkedPrompts()
    assert.deepEqual(hub.events(id), before)
    assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
    await hub.sendParkedPrompts()
    assert.equal(hub.session(id).parkedPrompt, null)
    assert.equal(hub.events(id).filter(e => e.kind === 'turn.start').length, 1)
  })
}

test('a permanent turn refusal publishes the error, stops polling the draft and keeps it recoverable', async t => {
  const { hub, store, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const { parkedPrompt } = await hub.parkPrompt(id, 'recover me')
  const resume = t.mock.method(adapter, 'resumeSession', async () => {
    store.updateSession(id, { status: 'error' })
    throw new Error('resume failed')
  })
  await hub.sendParkedPrompts()
  const stopped = { ...parkedPrompt, error: 'resume failed' }
  assert.deepEqual(hub.session(id).parkedPrompt, stopped)
  const last = hub.events(id).at(-1)
  assert.ok(last?.kind === 'session.updated')
  assert.deepEqual(last.patch, { parkedPrompt: stopped })
  const reads = t.mock.method(store, 'getSession')
  const lists = t.mock.method(store, 'listSessions')
  await hub.sendParkedPrompts()
  assert.deepEqual([reads.mock.callCount(), lists.mock.callCount(), resume.mock.callCount()], [0, 0, 1])
  await hub.closeSession(id)
  assert.deepEqual(hub.session(id).parkedPrompt, stopped)
  assert.deepEqual(await hub.unparkPrompt(id), { text: 'recover me' })
})

test('a pass skips a waiting prompt on running and closed session records, not after a failed turn', async t => {
  const { hub, store, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  store.updateSession(id, { status: 'running' })
  const { parkedPrompt } = await hub.parkPrompt(id, 'wait for idle')
  const resume = t.mock.method(adapter, 'resumeSession')
  for (const status of ['running', 'closed'] as const) {
    store.updateSession(id, { status })
    await hub.sendParkedPrompts()
    assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
    assert.equal(resume.mock.callCount(), 0)
  }
  // `error` only says the last turn failed (a quota stop, say); the parked prompt still goes out.
  store.updateSession(id, { status: 'error' })
  await hub.sendParkedPrompts()
  assert.equal(resume.mock.callCount(), 1)
  assert.equal(hub.session(id).parkedPrompt, null)
})

test('a stalled parked send holds up neither the next pass for another session nor itself twice', async t => {
  const { hub, adapter, cwd, infos } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  infos.set(otherId, { sessionId: otherId, cwd, summary: 'other', lastModified: 11, createdAt: 3 })
  const other = await hub.adoptClaudeConversation(otherId, null)
  let releaseStall = (): void => {}
  const stall = new Promise<void>(resolve => { releaseStall = resolve })
  let stalled = (): void => {}
  const reachedStall = new Promise<void>(resolve => { stalled = resolve })
  const original = adapter.resumeSession.bind(adapter)
  const resume = t.mock.method(adapter, 'resumeSession', async (...args: Parameters<typeof original>) => {
    if (args[0] === nativeId) {
      stalled()
      await stall
    }
    return original(...args)
  })
  const first = (async () => {
    await hub.parkPrompt(id, 'stalls')
    return hub.sendParkedPrompts()
  })()
  // Bounded waits that clean up their timers: a regression fails the test instead of hanging it.
  const within = async <T>(work: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), 5_000) })])
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    await within(reachedStall, 'the first pass never reached its resume')
    await hub.parkPrompt(other.id, 'goes through')
    await within(hub.sendParkedPrompts(), 'the second pass waited for the stalled one')
    assert.equal(hub.session(other.id).parkedPrompt, null)
    assert.equal(resume.mock.calls.filter(call => call.arguments[0] === nativeId).length, 1)
  } finally {
    releaseStall()
    await first
  }
})

test('a failing release before a parked send leaves the prompt waiting', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const close = t.mock.method(adapter, 'closeSession')
  close.mock.mockImplementationOnce(async () => { throw new Error('close failed') })
  await hub.promptAndWait(id, 'leaves the hub holding it')
  close.mock.mockImplementationOnce(async () => { throw new Error('close failed again') })
  const { parkedPrompt } = await hub.parkPrompt(id, 'later')
  await hub.sendParkedPrompts()
  assert.deepEqual(hub.session(id).parkedPrompt, parkedPrompt)
  await hub.sendParkedPrompts()
  assert.equal(hub.session(id).parkedPrompt, null)
})

test('concurrent holder reads of one conversation share one read', async t => {
  const { hub, holder, isAlive } = await fixture(t)
  await holder(701, 'claude-desktop')
  const reads = await Promise.all([hub.claudeHolders(nativeId), hub.claudeHolders(nativeId), hub.claudeHolders(nativeId)])
  assert.deepEqual(reads.map(r => r.map(h => h.pid)), [[701], [701], [701]])
  // One registry scan answered all three.
  assert.equal(isAlive.mock.callCount(), 1)
  await hub.claudeHolders(nativeId)
  assert.equal(isAlive.mock.callCount(), 2)
})

test('closing a waiting prompt keeps its text and prevents delivery after readoption', async t => {
  const { hub, adapter } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  const { parkedPrompt } = await hub.parkPrompt(id, 'old draft')
  const prompt = t.mock.method(adapter, 'prompt')
  await hub.closeSession(id)
  const stopped = { ...parkedPrompt, error: '会话已关闭，没有发出' }
  assert.deepEqual(hub.session(id).parkedPrompt, stopped)
  const closed = hub.events(id).at(-1)
  assert.ok(closed?.kind === 'session.updated')
  assert.deepEqual(closed.patch, { status: 'closed', parkedPrompt: stopped })
  const adopted = await hub.adoptClaudeConversation(nativeId, null)
  assert.equal(adopted.id, id)
  assert.equal(adopted.status, 'idle')
  await hub.sendParkedPrompts()
  assert.equal(prompt.mock.callCount(), 0)
  assert.deepEqual(hub.session(id).parkedPrompt, stopped)
  assert.deepEqual(await hub.unparkPrompt(id), { text: 'old draft' })
})

test('deleting a parked session removes it from subsequent passes', async t => {
  const { hub, store } = await fixture(t)
  const { id } = await hub.adoptClaudeConversation(nativeId, null)
  await hub.parkPrompt(id, 'discard')
  await hub.deleteSession(id)
  assert.equal(store.getSession(id), null)
  const reads = t.mock.method(store, 'getSession')
  await hub.sendParkedPrompts()
  assert.equal(reads.mock.callCount(), 0)
  assert.deepEqual(store.listEvents(id), [])
})

test('adoption and release preserve a different agent’s live session with the same external UUID', async t => {
  const { hub, cwd } = await fixture(t, [descriptor, { ...descriptor, id: 'other', kind: 'codex', transport: 'codex-exec' }])
  const other = hub.adapter('other')
  t.mock.method(other, 'start', async () => {})
  t.mock.method(other, 'createSession', async () => ({ externalId: nativeId, models: [], efforts: [], model: null, effort: null }))
  const resume = t.mock.method(other, 'resumeSession', async () => {})
  t.mock.method(other, 'setModel', async () => {})
  const separate = await hub.createSession('other', { cwd })
  const adopted = await hub.adoptClaudeConversation(nativeId, null)
  assert.notEqual(adopted.id, separate.id)
  await hub.promptAndWait(adopted.id, 'shared')
  await hub.setModel(separate.id, 'other-model')
  assert.equal(resume.mock.callCount(), 0)
})
