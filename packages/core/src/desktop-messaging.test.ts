import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { TridentError } from '@trident/protocol'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'

const moduleName = import.meta.url.endsWith('.ts') ? './desktop-messaging.ts' : './desktop-messaging.js'
const load = () => import(moduleName)
const endpoint = (nativeId: string, surface = 'codex') => ({ surface, nativeId, hostId: 'local', cwd: '/tmp/desktop-project', title: nativeId })

test('desktop messages route between selected native conversations, with durable idempotency and scoped acknowledgements', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-store-'))
  let store: any
  try {
    const { createDesktopStore } = await load()
    store = createDesktopStore(root)
    const a = store.enroll(endpoint('native-a'))
    const b = store.enroll(endpoint('native-b', 'claude'))
    const c = store.enroll(endpoint('native-c', 'antigravity'))
    assert.notEqual(a.endpoint.id, b.endpoint.id)
    assert.throws(() => store.enroll(endpoint('native-a')), /already|已登记/)
    assert.equal(store.authenticate(a.key).id, a.endpoint.id)
    assert.throws(() => store.authenticate('incorrect-capability'), /forbidden|无效/)
    const room = store.createRoom({ name: 'native room', members: [a.endpoint.id, b.endpoint.id], maxHops: 3 })
    const request = { roomId: room.id, to: b.endpoint.id, body: 'Unicode 消息 $() `literal`', requestId: 'request-001' }
    const first = store.send(a.endpoint.id, request)
    assert.equal(store.send(a.endpoint.id, request).id, first.id)
    assert.throws(() => store.send(a.endpoint.id, { ...request, body: 'changed' }), /conflict|重复/)
    assert.throws(() => store.send(c.endpoint.id, { ...request, requestId: 'outside-room' }), /member|成员/)
    assert.equal(store.inbox(b.endpoint.id).length, 1)
    assert.throws(() => store.ack(a.endpoint.id, [first.id]), /recipient|收件/)
    store.close()
    store = createDesktopStore(root)
    assert.equal(store.inbox(b.endpoint.id)[0].body, request.body)
    store.ack(b.endpoint.id, [first.id])
    assert.equal(store.inbox(b.endpoint.id).length, 0)
    assert.equal(store.queued().length, 0)
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('only accepted mail read by its Claude recipient settles after a later Stop and cleans up', async t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-read-turn-'))
  const { createDesktopStore, createDesktopMessenger } = await load()
  let store = createDesktopStore(root)
  const cleaned: string[] = []
  let stopMs = 0
  const transport = {
    probe: async () => ({ state: 'idle' }),
    deliver: async () => ({ state: 'accepted', receipt: { transport: 'test', nativeMessageId: 'original' } }),
    acknowledge: async (_endpoint: unknown, message: { id: string }) => { cleaned.push(message.id) },
    turnEndedSince: async (_endpoint: unknown, readAt: number) => stopMs > readAt,
  }
  let messenger = createDesktopMessenger({ store, transport, retryMs: 60_000 })
  t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
  const a = store.enroll(endpoint('reader-a')).endpoint.id
  const b = store.enroll(endpoint('reader-b', 'claude')).endpoint.id
  const roomId = store.createRoom({ name: 'read receipt', members: [a, b] }).id
  const send = (from: string, to: string, requestId: string) => messenger.send(from, { roomId, to, requestId, body: requestId })
  const mail = send(a, b, 'first'), second = send(a, b, 'second'), reverse = send(b, a, 'reverse')
  assert.equal(messenger.readInbox(b).messages[0].readAt, undefined)
  await messenger.flush()
  await messenger.flush()
  assert.equal(store.inboxBatch(b).messages[0].readAt, undefined)
  assert.equal(messenger.readInbox(a).messages[0].readAt, undefined)
  const batch = messenger.readInbox(b, 900 * 1024)
  assert.equal(batch.more, true)
  assert.equal(batch.messages[0].readAt, undefined)
  batch.onFinish()
  const readAt = store.message(mail.id).readAt
  assert.equal(typeof readAt, 'number')
  assert.equal(store.message(second.id).readAt, undefined)
  assert.equal(messenger.readInbox(b, 900 * 1024).messages[0].id, second.id)
  batch.onFinish()
  assert.equal(store.message(mail.id).readAt, readAt)
  for (stopMs of [readAt - 1, readAt]) {
    await messenger.flush()
    assert.equal(store.message(mail.id).state, 'accepted')
  }
  await messenger.dispose()
  store = createDesktopStore(root)
  messenger = createDesktopMessenger({ store, transport, retryMs: 5 })
  stopMs = readAt + 1
  const deadline = Date.now() + 2000
  while (!cleaned.length && Date.now() < deadline) await delay(5)
  assert.deepEqual(cleaned, [mail.id])
  assert.deepEqual(store.message(mail.id).receipt, { transport: 'test', nativeMessageId: 'original', handledBy: 'turn-end-after-read' })
  assert.equal(store.message(mail.id).state, 'handled')
  assert.equal(store.message(second.id).state, 'accepted')
  assert.equal(store.message(reverse.id).state, 'accepted')
  assert.deepEqual(store.pendingNativeAckIds(), [])
  await messenger.ack(b, [second.id])
  assert.equal(store.message(second.id).state, 'handled')
  assert.deepEqual(cleaned, [mail.id, second.id])
})

test('Claude reads two disjoint pages and the first poll after Stop and SessionEnd settles both', async t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-read-pages-'))
  const { createDesktopStore, createDesktopMessenger } = await load()
  const { createNativeDesktopTransport, desktopEndpointDirectory } = await import('./desktop-native.js')
  const store = createDesktopStore(root)
  const native = createNativeDesktopTransport({ repoRoot: root, dataDir: root })
  const messenger = createDesktopMessenger({ store, retryMs: 60_000, transport: {
    ...native, acknowledge: async () => {},
  } })
  t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
  const a = store.enroll(endpoint('sender')).endpoint
  const b = store.enroll(endpoint('reader', 'claude')).endpoint
  const roomId = store.createRoom({ name: 'pages', members: [a.id, b.id] }).id
  const ids = []
  for (let i = 0; i < 101; i++) {
    const mail = store.send(a.id, { roomId, to: b.id, body: 'mail', requestId: String(i) })
    store.claim(mail.id)
    store.finish(mail.id, 'accepted', {})
    ids.push(mail.id)
  }
  const first = messenger.readInbox(b.id)
  assert.equal(first.more, true)
  assert.deepEqual(first.messages.map((m: { id: string }) => m.id), ids.slice(0, 100))
  first.onFinish()
  const second = messenger.readInbox(b.id)
  assert.equal(second.more, false)
  assert.deepEqual(second.messages.map((m: { id: string }) => m.id), ids.slice(100))
  second.onFinish()
  assert.deepEqual(messenger.readInbox(b.id).messages, [])
  assert.equal(store.inboxBatch(b.id).messages.length, 100)
  const activity = join(desktopEndpointDirectory(root, b.id), 'activity.json')
  const lastStopAt = (store.message(ids[100]).readAt + 2) / 1000
  writeFileSync(activity, JSON.stringify({ nativeId: b.nativeId, event: 'Stop', updatedAt: lastStopAt, lastStopAt }))
  writeFileSync(activity, JSON.stringify({ nativeId: b.nativeId, event: 'SessionEnd', updatedAt: lastStopAt + 1, lastStopAt }))
  await messenger.flush()
  assert.ok(ids.every(id => store.message(id).state === 'handled'))
})

test('read uncertain and queued mail cannot hide a later notice or settle on a pre-acceptance Stop', async t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-mixed-inbox-'))
  const { createDesktopStore, createDesktopMessenger } = await load()
  const store = createDesktopStore(root)
  let now = 1000, stop = 0
  t.mock.method(Date, 'now', () => now)
  const messenger = createDesktopMessenger({ store, retryMs: 60_000, transport: {
    probe: async () => ({ state: 'busy' }), deliver: assert.fail,
    turnEndedSince: async (_endpoint: unknown, since: number) => stop > since,
  } })
  t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
  const a = store.enroll(endpoint('sender')).endpoint.id
  const b = store.enroll(endpoint('claude-reader', 'claude')).endpoint.id
  const roomId = store.createRoom({ name: 'mixed states', members: [a, b] }).id
  const pending: string[] = []
  for (let i = 0; i < 100; i++) {
    const mail = store.send(a, { roomId, to: b, body: 'pending', requestId: String(i) })
    if (i % 2 === 0) {
      store.claim(mail.id)
      store.finish(mail.id, 'uncertain', {})
    }
    pending.push(mail.id)
  }
  messenger.setDuty(root, b)
  const notice = messenger.sendNotice({ project: root, requestId: 'decision', entries: [{ key: 'test', count: 1 }],
    body: 'A decision is pending', sentAt: now, day: 0 })
  assert.ok(store.claim(notice.id))
  store.finish(notice.id, 'accepted', {})
  const first = messenger.readInbox(b)
  assert.equal(first.more, true)
  assert.deepEqual(first.messages.map((mail: { id: string }) => mail.id), pending)
  now = 2000
  first.onFinish()
  assert.ok(pending.every(id => store.message(id).readAt === now))
  const second = messenger.readInbox(b)
  assert.deepEqual(second.messages.map((mail: { id: string }) => mail.id), [notice.id])
  second.onFinish()
  assert.deepEqual(messenger.readInbox(b).messages, [])
  stop = 2001
  await messenger.flush()
  assert.equal(store.message(notice.id).state, 'handled')
  assert.ok(pending.every((id, i) => store.message(id).state === (i % 2 === 0 ? 'uncertain' : 'queued')))
  now = 3000
  assert.ok(store.claim(pending[1]))
  store.finish(pending[1], 'accepted', {})
  await messenger.flush()
  assert.equal(store.message(pending[1]).state, 'accepted')
  assert.equal(store.message(pending[1]).readAt, 2000)
  stop = 3001
  await messenger.flush()
  assert.equal(store.message(pending[1]).state, 'handled')
})

test('desktop dispatch recovery never retries an uncertain send and rooms stop reply loops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-recovery-'))
  let store: any
  try {
    const { createDesktopStore } = await load()
    store = createDesktopStore(root)
    const a = store.enroll(endpoint('one')).endpoint
    const b = store.enroll(endpoint('two')).endpoint
    const room = store.createRoom({ name: 'loop budget', members: [a.id, b.id], maxHops: 2 })
    const first = store.send(a.id, { roomId: room.id, to: b.id, body: 'first', requestId: 'first' })
    assert.equal(store.claim(first.id), true)
    assert.equal(store.claim(first.id), false)
    store.close()
    store = createDesktopStore(root)
    assert.equal(store.message(first.id).state, 'uncertain')
    assert.equal(store.queued().length, 0)
    const reply = store.send(b.id, { roomId: room.id, to: a.id, body: 'second', requestId: 'second', replyTo: first.id })
    assert.throws(() => store.send(a.id, { roomId: room.id, to: b.id, body: 'loop', requestId: 'third', replyTo: reply.id }), /budget|轮次/)
    store.pauseRoom(room.id, true)
    assert.equal(store.queued().length, 0)
    assert.throws(() => store.send(a.id, { roomId: room.id, to: b.id, body: 'paused', requestId: 'paused' }), /paused|暂停/)
    store.pauseRoom(room.id, false)
    store.pauseEndpoint(a.id, true)
    assert.equal(store.queued().length, 0)
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop router keeps busy messages queued, emits no duplicate wake and preserves uncertain receipts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-router-'))
  let service: any
  try {
    const { createDesktopStore, createDesktopMessenger } = await load()
    const store = createDesktopStore(root)
    const a = store.enroll(endpoint('router-a')).endpoint
    const b = store.enroll(endpoint('router-b')).endpoint
    const room = store.createRoom({ name: 'router', members: [a.id, b.id] })
    let readiness = 'busy', calls = 0
    service = createDesktopMessenger({ store, transport: {
      probe: async () => ({ state: readiness }),
      deliver: async () => { calls++; return { state: 'accepted', receipt: { transport: 'native', request: 'stable' } } },
    }, retryMs: 60_000 })
    const message = service.send(a.id, { roomId: room.id, to: b.id, body: 'wake once', requestId: 'router-request' })
    await service.flush()
    assert.equal(calls, 0)
    assert.equal(store.message(message.id).state, 'queued')
    readiness = 'queue_ready'
    await Promise.all([service.flush(), service.flush()])
    assert.equal(calls, 1)
    assert.equal(store.message(message.id).state, 'accepted')
    await service.flush()
    assert.equal(calls, 1)
    await service.dispose()
    service = null
  } finally {
    await service?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop handoff retains its reply budget across three room members', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-handoff-'))
  const { createDesktopStore } = await load()
  const store = createDesktopStore(root)
  try {
    const a = store.enroll(endpoint('handoff-a')).endpoint
    const b = store.enroll(endpoint('handoff-b')).endpoint
    const c = store.enroll(endpoint('handoff-c')).endpoint
    const room = store.createRoom({ name: 'handoff', members: [a.id, b.id, c.id], maxHops: 3 })
    const first = store.send(a.id, { roomId: room.id, to: b.id, body: 'start', requestId: 'h1' })
    const second = store.send(b.id, { roomId: room.id, to: c.id, body: 'handoff', requestId: 'h2', replyTo: first.id })
    const third = store.send(c.id, { roomId: room.id, to: a.id, body: 'return', requestId: 'h3', replyTo: second.id })
    assert.equal(third.hops, 3)
    assert.throws(() => store.send(a.id, { roomId: room.id, to: b.id, body: 'loop', requestId: 'h4', replyTo: third.id }), /budget/)
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('desktop fair dispatch reaches a healthy peer behind 100 blocked messages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-fair-'))
  const { createDesktopStore, createDesktopMessenger } = await load()
  const store = createDesktopStore(root)
  const a = store.enroll(endpoint('fair-a')).endpoint
  const b = store.enroll(endpoint('fair-b')).endpoint
  const c = store.enroll(endpoint('fair-c')).endpoint
  const room = store.createRoom({ name: 'fair', members: [a.id, b.id, c.id], maxMessages: 200 })
  const delivered: string[] = []
  const service = createDesktopMessenger({ store, retryMs: 60_000, transport: {
    probe: async (target: { id: string }) => ({ state: target.id === b.id ? 'offline' : 'idle' }),
    deliver: async (target: { id: string }) => { delivered.push(target.id); return { state: 'accepted', receipt: {} } },
  } })
  try {
    for (let n = 0; n < 100; n++) store.send(a.id, { roomId: room.id, to: b.id, body: 'blocked', requestId: `blocked-${n}` })
    store.send(a.id, { roomId: room.id, to: c.id, body: 'healthy', requestId: 'healthy' })
    await service.flush()
    assert.deepEqual(delivered, [c.id])
  } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('desktop room allowance cannot be reset by omitting replyTo or reopening the database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-allowance-'))
  const { createDesktopStore } = await load()
  let store = createDesktopStore(root)
  try {
    const a = store.enroll(endpoint('budget-a')).endpoint
    const b = store.enroll(endpoint('budget-b')).endpoint
    const room = store.createRoom({ name: 'finite', members: [a.id, b.id], maxMessages: 2 })
    store.send(a.id, { roomId: room.id, to: b.id, body: 'root one', requestId: 'root1' })
    store.send(a.id, { roomId: room.id, to: b.id, body: 'root one', requestId: 'root1' })
    store.send(b.id, { roomId: room.id, to: a.id, body: 'root two', requestId: 'root2' })
    assert.throws(() => store.send(a.id, { roomId: room.id, to: b.id, body: 'restart root', requestId: 'root3' }), /allowance|预算/)
    store.close(); store = createDesktopStore(root)
    assert.throws(() => store.send(a.id, { roomId: room.id, to: b.id, body: 'restart root', requestId: 'root3' }), /allowance|预算/)
    store.pauseRoom(room.id, false)
    assert.equal(store.send(a.id, { roomId: room.id, to: b.id, body: 'owner renewed', requestId: 'root3' }).state, 'queued')
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('desktop state has one owner and an overlapping opener cannot mutate an in-flight receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-owner-'))
  const { createDesktopStore } = await load()
  const store = createDesktopStore(root)
  let other: any
  try {
    const a = store.enroll(endpoint('owner-a')).endpoint
    const b = store.enroll(endpoint('owner-b')).endpoint
    const room = store.createRoom({ name: 'owner', members: [a.id, b.id] })
    const sent = store.send(a.id, { roomId: room.id, to: b.id, body: 'pending', requestId: 'owner1' })
    store.claim(sent.id)
    assert.throws(() => { other = createDesktopStore(root) }, /owner|拥有|占用/)
    assert.equal(store.message(sent.id).state, 'dispatching')
  } finally { other?.close(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('automatic recovery runs only for queued offline mail and is serialized with dispatch', async () => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-recovery-router-')), store = createDesktopStore(root)
  let service: any
  try {
    const a = store.enroll(endpoint('recovery-source')).endpoint, b = store.enroll(endpoint('recovery-destination', 'claude')).endpoint
    const room = store.createRoom({ name: 'recovery', members: [a.id, b.id] })
    let state = 'offline', recoveries = 0
    service = createDesktopMessenger({ store, retryMs: 60000, transport: {
      probe: async () => ({ state }), deliver: async () => ({ state: 'accepted', receipt: {} }),
      recover: async () => { recoveries++ },
    } })
    await service.flush(); assert.equal(recoveries, 0)
    service.send(a.id, { roomId: room.id, to: b.id, body: 'queued', requestId: 'queued' })
    await Promise.all([service.flush(), service.flush()]); assert.equal(recoveries, 1)
    state = 'busy'; await service.flush(); assert.equal(recoveries, 1)
    state = 'idle'; await service.flush(); assert.equal(recoveries, 1)
    await service.flush(); assert.equal(recoveries, 1)
  } finally { await service?.dispose(); if (!service) store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('failed dispatch recovery rolls back the owner and releases both database locks', async () => {
  const { createDesktopStore } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-owner-rollback-'))
  let store = createDesktopStore(root)
  const db = new DatabaseSync(join(root, 'desktop-messages.sqlite'))
  try {
    const a = store.enroll(endpoint('source')).endpoint, b = store.enroll(endpoint('target')).endpoint
    const room = store.createRoom({ name: 'recovery', members: [a.id, b.id] })
    const mail = store.send(a.id, { roomId: room.id, to: b.id, requestId: 'broken', body: 'x' })
    assert.ok(store.claim(mail.id))
    const record = JSON.stringify(store.message(mail.id))
    store.close()
    const replaceRecord = db.prepare('UPDATE desktop_messages SET record=? WHERE id=?')
    replaceRecord.run('{', mail.id)
    assert.throws(() => createDesktopStore(root), SyntaxError)
    assert.equal(db.prepare('SELECT id FROM desktop_owner').get(), undefined)
    replaceRecord.run(record, mail.id)
    store = createDesktopStore(root)
    assert.equal(store.message(mail.id).state, 'uncertain')
  } finally { store.close(); db.close(); rmSync(root, { recursive: true, force: true }) }
})

for (const scenario of ['reused PID', 'matching generation', 'legacy table'] as const) {
  test(`desktop owner lease handles ${scenario}`, async t => {
    const { createDesktopStore } = await load()
    const ps = t.mock.method(childProcess, 'execFileSync', (cmd: string, args: string[]) => {
      assert.equal(cmd, '/bin/ps')
      return `${args[1]} 1 Mon Nov  9 12:00:00 2026 /node`
    })
    syncBuiltinESMExports()
    t.after(() => { ps.mock.restore(); syncBuiltinESMExports() })
    const root = mkdtempSync(join(tmpdir(), 'trident-owner-generation-'))
    const db = new DatabaseSync(join(root, 'desktop-messages.sqlite'))
    let owner: ReturnType<typeof createDesktopStore> | undefined
    try {
      db.exec('CREATE TABLE desktop_owner (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, nonce TEXT NOT NULL)')
      if (scenario === 'legacy table') {
        db.prepare('INSERT INTO desktop_owner VALUES (1,?,?)').run(process.pid, 'old')
      } else if (scenario === 'reused PID') {
        db.exec('ALTER TABLE desktop_owner ADD COLUMN birth_signature TEXT')
        db.prepare('INSERT INTO desktop_owner VALUES (1,?,?,?)').run(process.ppid, 'old', 'prior generation')
      }
      owner = createDesktopStore(root)
      const row = db.prepare('SELECT * FROM desktop_owner WHERE id=1').get()!
      assert.equal(row.pid, process.pid)
      assert.ok(typeof row.birth_signature === 'string' && row.birth_signature.length > 0)
      assert.notEqual(row.birth_signature, 'prior generation')
      if (scenario === 'matching generation') {
        assert.throws(() => createDesktopStore(root), { name: 'TridentError', code: 'conflict' })
        assert.deepEqual(db.prepare('SELECT * FROM desktop_owner WHERE id=1').get(), row)
        // A matching live PID must be recognized by its recorded generation alone.
        owner.close()
        db.prepare('INSERT INTO desktop_owner VALUES (1,?,?,?)').run(process.ppid, 'live', row.birth_signature)
        assert.throws(() => createDesktopStore(root), { name: 'TridentError', code: 'conflict' })
      }
    } finally {
      owner?.close()
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('a restricted contender cannot take a live lease and an exited owner releases its lock', { timeout: 10000 }, async () => {
  const { createDesktopStore } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-owner-process-'))
  let store = createDesktopStore(root)
  try {
    const script = `
      import cp from 'node:child_process'
      import { syncBuiltinESMExports } from 'node:module'
      import { createDesktopStore } from ${JSON.stringify(new URL(moduleName, import.meta.url).href)}
      cp.execFileSync = () => ''
      syncBuiltinESMExports()
      try { createDesktopStore(process.argv[1]); process.stdout.write('acquired') }
      catch (error) { process.stdout.write(String(error.code)) }
    `
    const loader = import.meta.url.endsWith('.ts') ? ['--import', './packages/web/src/test-setup.mjs'] : []
    const contend = () => childProcess.execFileSync(process.execPath, [...loader, '--input-type=module', '-e', script, root],
      { encoding: 'utf8', timeout: 3000 })
    assert.equal(contend(), 'conflict')
    store.close()
    // The child exits with its lease row still present, as in an unclean shutdown.
    assert.equal(contend(), 'acquired')
    store = createDesktopStore(root)
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

for (const via of ['messenger', 'store']) {
  test(`a ${via} ack during dispatch cleans the legacy inbox after delivery`, { timeout: 5000 }, async t => {
    const { createDesktopStore, createDesktopMessenger } = await load()
    const root = mkdtempSync(join(tmpdir(), 'trident-early-ack-'))
    const store = createDesktopStore(root)
    const a = store.enroll(endpoint('sender')).endpoint, b = store.enroll(endpoint('recipient', 'claude')).endpoint
    const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
    const mail = store.send(a.id, { roomId: room.id, to: b.id, requestId: 'early', body: 'x' })
    const inbox = new Set<string>()
    let started!: () => void, release!: () => void
    const delivering = new Promise<void>(resolve => { started = resolve })
    const pause = new Promise<void>(resolve => { release = resolve })
    t.signal.addEventListener('abort', release, { once: true })
    const service = createDesktopMessenger({ store, transport: {
      probe: async () => ({ state: 'idle' }),
      deliver: async () => {
        started()
        await pause
        inbox.add(mail.id)
        return { state: 'accepted', receipt: {} }
      },
      acknowledge: async () => {
        assert.ok(inbox.delete(mail.id), 'native ack runs only after the legacy insert')
      },
    } })
    try {
      const flushing = service.flush()
      await delivering
      assert.equal(store.message(mail.id).state, 'dispatching')
      const ack = via === 'messenger' ? service.ack(b.id, [mail.id]) : store.ack(b.id, [mail.id])
      assert.equal(store.message(mail.id).state, 'handled')
      release()
      await Promise.all([ack, flushing])
      assert.equal(store.message(mail.id).state, 'handled')
      assert.equal(inbox.has(mail.id), false)
    } finally {
      release()
      await service.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('native acknowledgement retries transient failures and reports exhaustion', { timeout: 5000 }, async () => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-retry-ack-'))
  const store = createDesktopStore(root)
  const a = store.enroll(endpoint('sender')).endpoint, b = store.enroll(endpoint('recipient', 'claude')).endpoint
  const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
  const mail = store.send(a.id, { roomId: room.id, to: b.id, requestId: 'retry', body: 'x' })
  let calls = 0, unavailable = false
  const service = createDesktopMessenger({ store, transport: {
    probe: async () => ({ state: 'idle' }), deliver: async () => ({ state: 'accepted', receipt: {} }),
    acknowledge: async () => {
      calls++
      if (calls === 1 || unavailable) throw new TridentError('agent_unavailable', 'Mailbox unavailable')
    },
  } })
  try {
    await service.flush()
    await service.ack(b.id, [mail.id])
    assert.equal(calls, 2)
    calls = 0
    unavailable = true
    await assert.rejects(service.ack(b.id, [mail.id]), { code: 'agent_unavailable' })
    assert.equal(calls, 3)
    assert.equal(store.message(mail.id).state, 'handled')
  } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('startup resumes pending native acknowledgements once without redelivering handled mail', { timeout: 5000 }, async () => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-ack-restart-'))
  let store = createDesktopStore(root)
  const a = store.enroll(endpoint('sender')).endpoint, b = store.enroll(endpoint('recipient', 'claude')).endpoint
  const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
  const mail = store.send(a.id, { roomId: room.id, to: b.id, requestId: 'restart', body: 'x' })
  let attempts = 0, deliveries = 0, available = false
  let cleaned!: () => void
  const recovered = new Promise<void>(resolve => { cleaned = resolve })
  const transport = {
    probe: async () => ({ state: 'idle' }),
    deliver: async () => { deliveries++; return { state: 'accepted', receipt: { nativeId: 'first' } } },
    acknowledge: async (target: { id: string }, value: { id: string }, signal: AbortSignal) => {
      attempts++
      assert.equal(target.id, b.id)
      assert.equal(value.id, mail.id)
      assert.ok(signal instanceof AbortSignal)
      if (!available) throw new TridentError('agent_unavailable', 'Mailbox unavailable')
      cleaned()
    },
  }
  const start = () => createDesktopMessenger({ store, transport })
  let service = start()
  const reopenStore = async () => {
    await service.dispose()
    store = createDesktopStore(root)
  }
  try {
    await service.flush()
    await assert.rejects(service.ack(b.id, [mail.id]), { code: 'agent_unavailable' })
    const handled = store.message(mail.id)
    assert.equal(handled.state, 'handled')
    assert.equal(attempts, 3)
    assert.deepEqual(store.pendingNativeAckIds(), [mail.id])

    await reopenStore()
    service = start()
    await service.flush()
    await service.flush()
    await reopenStore()
    assert.equal(attempts, 6)
    assert.deepEqual(store.pendingNativeAckIds(), [mail.id])

    available = true
    service = start()
    await recovered
    await reopenStore()
    assert.equal(attempts, 7)
    assert.deepEqual(store.pendingNativeAckIds(), [])
    assert.deepEqual(store.message(mail.id), handled)
    assert.deepEqual(store.inbox(b.id), [])

    service = start()
    await service.flush()
    await service.dispose()
    assert.equal(attempts, 7)
    assert.equal(deliveries, 1)
  } finally { await service.dispose(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('a slow startup acknowledgement lets later flushes deliver to a healthy endpoint', { timeout: 5000 }, async () => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-slow-startup-ack-'))
  const store = createDesktopStore(root)
  const sender = store.enroll(endpoint('sender')).endpoint
  const slow = store.enroll(endpoint('slow', 'claude')).endpoint
  const healthy = store.enroll(endpoint('healthy')).endpoint
  const room = store.createRoom({ name: 'r', members: [sender.id, slow.id, healthy.id] })
  const old = store.send(sender.id, { roomId: room.id, to: slow.id, requestId: 'old', body: 'x' })
  store.ack(slow.id, [old.id])
  let started!: () => void, release!: () => void
  const cleaning = new Promise<void>(resolve => { started = resolve })
  const pause = new Promise<void>(resolve => { release = resolve })
  const delivered: string[] = []
  const service = createDesktopMessenger({ store, retryMs: 60_000, transport: {
    acknowledge: async () => { started(); await pause },
    probe: async () => ({ state: 'idle' }),
    deliver: async (target: { id: string }) => { delivered.push(target.id); return { state: 'accepted', receipt: {} } },
  } })
  try {
    const startupFlush = service.flush()
    await cleaning
    const fresh = service.send(sender.id, { roomId: room.id, to: healthy.id, requestId: 'fresh', body: 'y' })
    const nextFlush = service.flush()
    // Let both flushes run with the legacy mailbox writer still held.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(delivered, [healthy.id])
    assert.equal(store.message(fresh.id).state, 'accepted')
    assert.deepEqual(store.pendingNativeAckIds(), [old.id])
    await Promise.all([startupFlush, nextFlush])
  } finally { release(); await service.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('a repeated acknowledgement just after native cleanup clears its new pending flag', async t => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-repeat-native-ack-'))
  const store = createDesktopStore(root)
  const a = store.enroll(endpoint('sender')).endpoint, b = store.enroll(endpoint('recipient', 'claude')).endpoint
  const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
  const mail = store.send(a.id, { roomId: room.id, to: b.id, requestId: 'repeat', body: 'x' })
  const acknowledge = t.mock.fn(async () => {})
  const service = createDesktopMessenger({ store, transport: { probe: assert.fail, deliver: assert.fail, acknowledge } })
  let repeated: Promise<void> | undefined
  const finishNativeAck = store.finishNativeAck
  t.mock.method(store, 'finishNativeAck', (id: string) => {
    finishNativeAck(id)
    if (!repeated) queueMicrotask(() => { repeated = service.ack(b.id, [id]) })
  })
  try {
    await service.ack(b.id, [mail.id])
    assert.ok(repeated)
    await repeated
    assert.deepEqual(store.pendingNativeAckIds(), [])
    assert.equal(acknowledge.mock.callCount(), 2)
  } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('legacy desktop message rows open with no pending native acknowledgements', async () => {
  const { createDesktopStore } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-legacy-messages-'))
  let store = createDesktopStore(root)
  const db = new DatabaseSync(join(root, 'desktop-messages.sqlite'))
  try {
    const a = store.enroll(endpoint('sender')).endpoint, b = store.enroll(endpoint('recipient')).endpoint
    const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
    const send = (requestId: string) => store.send(a.id, { roomId: room.id, to: b.id, requestId, body: 'x' })
    const mail = send('old')
    store.ack(b.id, [mail.id])
    const handled = store.message(mail.id)
    store.close()
    db.exec('ALTER TABLE desktop_messages DROP COLUMN native_ack_pending')

    store = createDesktopStore(root)
    assert.deepEqual(store.message(mail.id), handled)
    assert.deepEqual(store.pendingNativeAckIds(), [])
    const fresh = send('new')
    store.ack(b.id, [fresh.id])
    assert.deepEqual(store.pendingNativeAckIds(), [fresh.id])
  } finally { store.close(); db.close(); rmSync(root, { recursive: true, force: true }) }
})

for (const surface of ['antigravity', 'codex'] as const) {
  test(`${surface} desktop project requests validate names before dispatch and report enrollment failures with the path`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'trident-chat-project-'))
    const { createDesktopStore, createDesktopMessenger } = await load()
    const store = createDesktopStore(root)
    const project = '🌱'.repeat(80), projectPath = join(root, project), nativeId = 'original-chat'
    const input = { surface, title: '研究', prompt: '开始' }, baseUrl = 'http://127.0.0.1:54321'
    const calls: unknown[] = []
    const messenger = createDesktopMessenger({ store, repoRoot: root, transport: {
      create: async (request: unknown) => {
        calls.push(request)
        return { surface, nativeId, cwd: surface === 'codex' ? projectPath : null, projectPath }
      }, probe: assert.fail, deliver: assert.fail,
    } })
    try {
      for (const invalid of ['', '  ', '.', '..', ' .hidden', 'a/b', 'a\\b', 'a\0b', 'a\nb', 'a\u007fb', 'a\u0085b', 'x'.repeat(81), 1]) {
        await assert.rejects(messenger.createConversation({ ...input, project: invalid }, baseUrl), { code: 'bad_request' })
      }
      await assert.rejects(messenger.createConversation({ ...input, cwd: root, project }, baseUrl), { code: 'bad_request' })
      const invalidCwd = surface === 'antigravity' ? root : null
      await assert.rejects(messenger.createConversation({ ...input, cwd: invalidCwd }, baseUrl), { code: 'bad_request' })
      assert.deepEqual(calls, [])
      const valid = { ...input, project: '  ' + project + '  ' }
      const endpoint = await messenger.createConversation(valid, baseUrl)
      assert.equal(endpoint.cwd, surface === 'codex' ? projectPath : null)
      assert.deepEqual(calls, [{ ...input, cwd: null, project, model: undefined }])
      await assert.rejects(messenger.createConversation(valid, baseUrl), (error: unknown) => {
        assert.ok(error instanceof TridentError && error.code === 'conflict')
        assert.ok(error.message.includes(projectPath) && error.message.includes(nativeId))
        return true
      })
    } finally { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) }
  })

  test(`${surface} desktop conversation enrollment publishes private bindings and rolls back on write failure`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'trident-create-chat-'))
    const repoRoot = join(dataDir, 'repo')
    const baseUrl = 'http://127.0.0.1:54321'
    const nativeId = '2f7058a5-0a44-4dc7-9a49-b0fc262271a3'
    const { createDesktopStore, createDesktopMessenger } = await load()
    const store = createDesktopStore(dataDir)
    const cwd = surface === 'codex' ? dataDir : null
    const pinned = surface === 'codex' ? join(dataDir, 'canonical') : null
    const messenger = createDesktopMessenger({ store, repoRoot, transport: {
      create: async (request: { surface: string; cwd: string | null }) => {
        assert.equal(request.surface, surface)
        assert.equal(request.cwd, cwd)
        return { nativeId, surface, cwd: pinned }
      }, probe: assert.fail, deliver: assert.fail,
    } })
    const input = { ...(surface === 'codex' ? { surface, cwd } : {}), title: '讨论', prompt: '开始' }
    try {
      const parent = join(dataDir, 'desktop-endpoints')
      writeFileSync(parent, 'occupied')
      await assert.rejects(messenger.createConversation(input, baseUrl), { code: 'internal', message: new RegExp(nativeId) })
      assert.deepEqual(store.endpoints(), [])
      assert.equal(readFileSync(parent, 'utf8'), 'occupied')
      rmSync(parent)

      const endpoint = await messenger.createConversation(input, baseUrl)
      assert.equal(endpoint.nativeId, nativeId)
      assert.equal(endpoint.hostId, 'local')
      assert.equal(endpoint.title, input.title)
      assert.equal(endpoint.surface, surface)
      assert.equal(endpoint.cwd, pinned)
      const directory = join(parent, endpoint.id)
      const file = join(directory, 'binding.json')
      const registration = join(directory, 'mcp-registration.json')
      for (const path of [file, registration]) assert.equal(statSync(path).mode & 0o777, 0o600)
      const { key, ...binding } = JSON.parse(readFileSync(file, 'utf8'))
      assert.deepEqual(binding, { version: 1, baseUrl, repoRoot, dataDir, endpointId: endpoint.id, endpoint, file, directory })
      assert.deepEqual(store.authenticate(key), endpoint)
      assert.deepEqual(JSON.parse(readFileSync(registration, 'utf8')), {
        command: process.execPath, args: [join(repoRoot, 'packages/mcp/dist/bin.js')], env: { TRIDENT_DESKTOP_BINDING: file },
      })
    } finally { await messenger.dispose(); rmSync(dataDir, { recursive: true, force: true }) }
  })
}

test('inbox lookahead distinguishes 100 from 101 and always yields the first pending message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-inbox-lookahead-'))
  const { createDesktopStore } = await load()
  const store = createDesktopStore(root)
  try {
    const sender = store.enroll(endpoint('sender')).endpoint.id
    const recipient = store.enroll(endpoint('reader')).endpoint.id
    const roomId = store.createRoom({ name: 'batch', members: [sender, recipient] }).id
    const ids: string[] = []
    for (let i = 0; i < 101; i++) {
      ids.push(store.send(sender, { to: recipient, roomId, body: '短消息', requestId: String(i) }).id)
    }
    const first = store.inboxBatch(recipient)
    assert.equal(first.more, true)
    assert.deepEqual(first.messages.map((m: { id: string }) => m.id), ids.slice(0, 100))
    // Even a historical receipt that fills the entire budget must remain acknowledgeable.
    assert.ok(store.claim(ids[0]))
    store.finish(ids[0], 'accepted', { detail: 'x'.repeat(900 * 1024) })
    const oversized = store.inboxBatch(recipient)
    assert.equal(oversized.more, true)
    assert.deepEqual(oversized.messages.map((m: { id: string }) => m.id), [ids[0]])
    store.ack(recipient, [ids[0]])
    const final = store.inboxBatch(recipient)
    assert.equal(final.more, false)
    assert.deepEqual(final.messages.map((m: { id: string }) => m.id), ids.slice(1))
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('upgrading a room-only desktop queue preserves FIFO, receipts, native ACKs and send idempotency', async () => {
  const { createDesktopStore } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-duty-migrate-'))
  let store = createDesktopStore(root)
  try {
    const a = store.enroll(endpoint('a')).endpoint
    const b = store.enroll(endpoint('b', 'claude')).endpoint
    const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
    const input = { roomId: room.id, to: b.id, body: 'hello', requestId: 'once' }
    const first = store.send(a.id, input)
    const second = store.send(a.id, { ...input, requestId: 'twice' })
    const last = store.send(a.id, { ...input, requestId: 'last' })
    store.claim(first.id)
    store.finish(first.id, 'accepted', { nativeId: 'one' })
    store.ack(b.id, [first.id])
    const handled = store.message(first.id)
    store.close()
    const db = new DatabaseSync(join(root, 'desktop-messages.sqlite'))
    try {
      db.exec(`DROP TABLE desktop_duty_notices;
        DROP TABLE desktop_duty;
        ALTER TABLE desktop_messages RENAME TO modern_messages;
        CREATE TABLE desktop_messages (
          id TEXT PRIMARY KEY, from_id TEXT NOT NULL REFERENCES desktop_endpoints(id),
          to_id TEXT NOT NULL REFERENCES desktop_endpoints(id), room_id TEXT NOT NULL REFERENCES desktop_rooms(id),
          request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, record TEXT NOT NULL,
          native_ack_pending INTEGER NOT NULL DEFAULT 0, UNIQUE(from_id,request_id));
        INSERT INTO desktop_messages SELECT * FROM modern_messages ORDER BY rowid;
        DROP TABLE modern_messages`)
    } finally { db.close() }
    store = createDesktopStore(root)
    assert.deepEqual(store.message(first.id), handled)
    assert.deepEqual(store.pendingNativeAckIds(), [first.id])
    assert.equal(store.send(a.id, input).id, first.id)
    assert.deepEqual(store.inbox(b.id).map((m: { id: string }) => m.id), [second.id, last.id])
    assert.equal(store.queued()[0].id, second.id)
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('duty notices bypass rooms, survive restart, suspend on pause and reuse native delivery and ACK', { timeout: 5000 }, async () => {
  const { createDesktopStore, createDesktopMessenger } = await load()
  const root = mkdtempSync(join(tmpdir(), 'trident-duty-'))
  let store = createDesktopStore(root)
  const delivered: string[] = []
  let ready = false
  const messenger = () => createDesktopMessenger({ store, transport: {
    probe: async () => ({ state: ready ? 'idle' : 'busy' }),
    deliver: async (_endpoint: unknown, mail: { id: string }) => {
      delivered.push(mail.id)
      return { state: 'accepted', receipt: 'native' }
    },
  } })
  let service = messenger()
  try {
    const codex = store.enroll(endpoint('director')).endpoint
    const agy = store.enroll(endpoint('engineer', 'antigravity')).endpoint
    const ceo = store.enroll(endpoint('ceo', 'claude')).endpoint
    for (const id of [codex.id, agy.id, 'missing']) assert.throws(() => service.setDuty(root, id), { code: 'bad_request' })
    const room = store.createRoom({ name: 'exhausted', members: [codex.id, ceo.id], maxMessages: 1 })
    const request = { roomId: room.id, to: codex.id, requestId: 'ordinary', body: 'hi' }
    const ordinary = store.send(ceo.id, request)
    store.ack(codex.id, [ordinary.id])
    service.setDuty(root, ceo.id)
    const notice = { project: root, requestId: `notice:${root}:tsk_a@0`, entries: [{ key: '["tsk_a","awaiting_acceptance",0]', count: 1 }],
      body: 'tsk_a 测试任务｜待验收｜已等 10 分钟\n请用 trident_task_report 查看任务报告。', sentAt: 600_000, day: 0 }
    const mail = service.sendNotice(notice)
    assert.equal(service.sendNotice(notice).id, mail.id)
    assert.throws(() => service.sendNotice({ ...notice, body: '改动' }), { code: 'conflict' })
    assert.deepEqual([mail.from, mail.roomId, mail.replyTo, mail.hops], ['hub:notices', '', null, 0])
    assert.throws(() => store.send('hub:notices', request), { code: 'forbidden' })
    assert.throws(() => store.send(ceo.id, { ...request, to: 'hub:notices' }), { code: 'forbidden' })
    assert.equal(store.endpoints().length, 3)
    await service.flush()
    assert.deepEqual(delivered, [])
    assert.equal(store.room(room.id).sent, 1)
    await service.dispose()
    store = createDesktopStore(root)
    service = messenger()
    assert.equal(store.duty(root), ceo.id)
    assert.equal(service.sendNotice(notice).id, mail.id)
    const ledger = store.noticeLedger(root, 0)
    assert.equal(ledger.days.get(0), 1)
    assert.deepEqual(ledger.keys.get(notice.entries[0]!.key), { count: 1, lastSentAt: notice.sentAt })
    ready = true
    store.pauseEndpoint(ceo.id, true)
    assert.equal(service.sendNotice(notice), null)
    assert.equal(store.claim(mail.id), false)
    await service.flush()
    assert.deepEqual(delivered, [])
    store.pauseEndpoint(ceo.id, false)
    assert.equal(store.duty(root), ceo.id)
    await service.flush()
    assert.deepEqual(delivered, [mail.id])
    assert.equal(store.inbox(ceo.id)[0].state, 'accepted')
    store.pauseRoom(room.id, false)
    assert.throws(() => store.send(ceo.id, { ...request, requestId: 'reply', replyTo: mail.id }), { code: 'forbidden' })
    await service.ack(ceo.id, [mail.id])
    assert.equal(store.message(mail.id).state, 'handled')
    const repeat = service.sendNotice({ ...notice, sentAt: notice.sentAt + 7_200_000, body: '已等 130 分钟',
      entries: [{ ...notice.entries[0], count: 2 }] })
    assert.notEqual(repeat.id, mail.id)
    assert.equal(repeat.requestId, mail.requestId)
    service.clearDuty(root)
    assert.equal(store.claim(repeat.id), false)
    assert.equal(store.duty(root), null)
  } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }) }
})
