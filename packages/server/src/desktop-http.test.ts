import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import type { Logger, TridentCore } from '@trident/core'

const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'

const listenDenied = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 'EPERM'

const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  const signal = AbortSignal.timeout(ms)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(`Timed out waiting for ${label} after ${ms}ms`))
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

const listenServer = (server: Server): Promise<number> => withTimeout(new Promise<number>((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    server.removeListener('error', reject)
    resolve((server.address() as { port: number }).port)
  })
}), 3_000, 'server listen')

const closeServer = (server: Server): Promise<void> => withTimeout(new Promise<void>((resolve, reject) => {
  server.close(error => error ? reject(error) : resolve())
}), 3_000, 'server close')

const createMockResponse = (): {
  res: ServerResponse
  readBody: () => string
  getHeader: (name: string) => string | null
} => {
  let payload = ''
  const headers = new Map<string, string>()
  const recordHeaders = (entries?: Record<string, string | number>): void => {
    if (!entries) return
    for (const [k, v] of Object.entries(entries)) headers.set(k.toLowerCase(), String(v))
  }
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    writableEnded: false,
    headersSent: false,
    setHeader(name: string, value: string | number) { headers.set(name.toLowerCase(), String(value)) },
    writeHead(status: number, extra?: Record<string, string | number>) {
      this.statusCode = status
      this.headersSent = true
      recordHeaders(extra)
      return this
    },
    end(value?: string | Buffer) {
      if (value !== undefined) payload = Buffer.isBuffer(value) ? value.toString('utf8') : value
      this.writableEnded = true
      this.headersSent = true
      res.emit('finish')
    },
  }) as unknown as ServerResponse
  return {
    res,
    readBody: () => payload,
    getHeader: (name: string) => headers.get(name.toLowerCase()) ?? null,
  }
}

const dispatchInMemory = async (
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: { method: string; path: string; headers?: Record<string, string>; body?: string | Buffer },
): Promise<{ status: number; body: string; headers: { get: (name: string) => string | null }; json: () => Promise<unknown> }> => {
  const req = Readable.from(opts.body === undefined ? [] : [Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)]) as unknown as IncomingMessage
  req.method = opts.method
  req.url = opts.path
  req.headers = { host: '127.0.0.1:4317', ...(opts.headers ?? {}) }
  Object.assign(req, { socket: { localPort: 4317 } })
  const { res, readBody, getHeader } = createMockResponse()
  await withTimeout(handler(req, res), 3_000, `${opts.method} ${opts.path}`)
  const body = readBody()
  return {
    status: res.statusCode,
    body,
    headers: { get: getHeader },
    json: async () => JSON.parse(body) as unknown,
  }
}

for (const protocol of ['REST', 'MCP']) {
  test(`${protocol} Claude inbox stays unread when the response closes before finish`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'trident-interrupted-inbox-'))
    const { createDesktopStore, createDesktopMessenger } = await import('@trident/core')
    const { handleDesktopRoute } = await import(`./desktop-http.${extension}`)
    const store = createDesktopStore(root)
    const messenger = createDesktopMessenger({ store, transport: { probe: async () => ({ state: 'busy' }),
      deliver: async () => { throw Error('unexpected dispatch') } } })
    t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
    const enroll = (surface: 'codex' | 'claude') => store.enroll({ surface, nativeId: surface, hostId: 'local', cwd: root, title: surface })
    const a = enroll('codex'), b = enroll('claude')
    const room = store.createRoom({ name: 'pair', members: [a.endpoint.id, b.endpoint.id] })
    const mail = store.send(a.endpoint.id, { roomId: room.id, to: b.endpoint.id, body: 'payload', requestId: 'mail' })
    assert.ok(store.claim(mail.id))
    store.finish(mail.id, 'accepted', {})
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'trident_chat_inbox' } }
    const req = Object.assign(Readable.from(protocol === 'MCP' ? [Buffer.from(JSON.stringify(request))] : []), {
      method: protocol === 'MCP' ? 'POST' : 'GET', socket: { localPort: 4317 },
      headers: { authorization: `Bearer ${b.key}`, 'content-type': 'application/json' },
    }) as unknown as IncomingMessage
    const url = new URL(protocol === 'MCP' ? '/api/desktop/mcp' : '/api/desktop/inbox', 'http://localhost')
    const { res } = createMockResponse()
    let body = ''
    Object.assign(res, { end: (value: string) => { body = value } })
    await handleDesktopRoute({ req, res, url, messenger, owner: false })
    assert.ok(body.includes(mail.id))
    assert.equal(store.message(mail.id).readAt, undefined)
    res.emit('close')
    res.emit('finish')
    assert.equal(store.message(mail.id).readAt, undefined)
    assert.equal(messenger.readInbox(b.endpoint.id).messages[0]?.id, mail.id)
  })
}

test('desktop HTTP capabilities isolate rooms, forbid enrollment and preserve the recipient identity', { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-http-'))
  const storeModule = await import(`../../core/${extension === 'ts' ? 'src' : 'dist'}/desktop-messaging.${extension}`)
  const httpModule = await import(`./desktop-http.${extension}`)
  const store = storeModule.createDesktopStore(root)
  const messenger = storeModule.createDesktopMessenger({ store, transport: { probe: async () => ({ state: 'busy' }), deliver: async () => { throw Error('must not deliver') } } })
  const a = store.enroll({ surface: 'codex', nativeId: 'http-a', hostId: 'local', cwd: root, title: 'a' })
  const b = store.enroll({ surface: 'claude', nativeId: 'http-b', hostId: 'local', cwd: root, title: 'b' })
  const c = store.enroll({ surface: 'antigravity', nativeId: 'http-c', hostId: 'local', cwd: null, title: 'c' })
  const room = store.createRoom({ name: 'selected pair', members: [a.endpoint.id, b.endpoint.id] })
  const routeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await httpModule.handleDesktopRoute({
        req,
        res,
        url: new URL(req.url ?? '/', 'http://127.0.0.1:4317'),
        messenger,
        owner: req.headers.authorization === 'Bearer owner-test',
      })
    } catch (error: any) {
      res.writeHead(error.code === 'forbidden' ? 403 : 400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: error.message }))
    }
  }
  const server = createServer((req, res) => { void routeHandler(req, res) })
  let listening = false
  let port = 4317
  try {
    try {
      port = await listenServer(server)
      listening = true
    } catch (error) {
      if (!listenDenied(error)) throw error
    }
    const request = async (key: string, path: string, body?: unknown) => listening
      ? fetch(`http://127.0.0.1:${port}/api/desktop${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3_000),
      })
      : dispatchInMemory(routeHandler, {
        method: body === undefined ? 'GET' : 'POST',
        path: `/api/desktop${path}`,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const sent = await request(a.key, '/send', { roomId: room.id, to: b.endpoint.id, body: 'hi', requestId: 'http-1' })
    assert.equal(sent.status, 200)
    const message = await sent.json() as { id: string; from: string }
    assert.equal(message.from, a.endpoint.id)
    assert.equal((await request(a.key, '/send', { from: c.endpoint.id, roomId: room.id, to: b.endpoint.id, body: 'spoof', requestId: 'http-2' })).status, 403)
    assert.equal((await request(a.key, '/endpoints', {})).status, 403)
    assert.equal((await request(a.key, `/inbox?endpoint=${b.endpoint.id}`)).status, 403)
    assert.equal((await request(c.key, `/messages/${message.id}`)).status, 403)
    assert.equal(store.claim(message.id), true)
    store.finish(message.id, 'accepted', { transport: 'test' })
    assert.equal((await request('owner-test', `/inbox?endpoint=${b.endpoint.id}`)).status, 200)
    assert.equal(store.message(message.id).readAt, undefined)
    const inbox = await (await request(b.key, '/inbox')).json() as { id: string; readAt?: number }[]
    assert.equal(inbox[0]?.readAt, undefined)
    assert.equal(typeof store.message(message.id).readAt, 'number')
    assert.equal(inbox[0]?.id, message.id)
    assert.equal((await request(b.key, '/ack', { ids: [message.id] })).status, 200)
    assert.deepEqual(await (await request(b.key, '/inbox')).json(), [])
    for (let i = 0; i < 101; i++) {
      store.send(a.endpoint.id, { roomId: room.id, to: b.endpoint.id, body: 'queued', requestId: `page-${i}` })
    }
    for (const [count, more] of [[100, 'true'], [1, 'false']] as const) {
      const response = await request(b.key, '/inbox?view=stdio')
      const page = await response.json() as { messages: unknown[]; headers: Record<string, string>; surface: string }
      assert.equal(page.surface, 'claude')
      assert.equal(page.messages.length, count)
      assert.equal(response.headers.get('X-Trident-Inbox-More'), more)
      assert.equal(page.headers['X-Trident-Inbox-More'], more)
    }
  } finally {
    if (listening) await closeServer(server)
    await messenger.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop duty HTTP routes accept owner changes and reject endpoint keys and malformed inputs', { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-duty-http-'))
  const { createDesktopStore, createDesktopMessenger } = await import('@trident/core')
  const { handleDesktopRoute } = await import('./desktop-http.js')
  const { ERROR_HTTP_STATUS, TridentError } = await import('@trident/protocol')
  const store = createDesktopStore(root)
  const messenger = createDesktopMessenger({ store, transport: {
    probe: async () => ({ state: 'busy' }), deliver: async () => ({ state: 'failed', receipt: null }),
  } })
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handleDesktopRoute({ req, res, messenger, owner: req.headers.authorization === 'Bearer owner',
        url: new URL(req.url!, 'http://localhost') })
    } catch (error) {
      const failure = TridentError.from(error)
      res.writeHead(ERROR_HTTP_STATUS[failure.code])
      res.end(JSON.stringify(failure.toJSON()))
    }
  }
  const request = (method: string, key: string, query = '', body?: string) => dispatchInMemory(handler, {
    method, path: '/api/desktop/duty' + query, headers: { authorization: `Bearer ${key}` }, body,
  })
  try {
    const { endpoint, key } = store.enroll({ surface: 'claude', nativeId: 'ceo', hostId: 'local', cwd: root, title: 'CEO' })
    const payload = JSON.stringify({ project: root, endpointId: endpoint.id })
    const query = '?project=' + encodeURIComponent(root)
    assert.equal((await request('PUT', key, '', payload)).status, 403)
    assert.equal((await request('PUT', 'owner', '', payload)).status, 200)
    assert.equal((await request('DELETE', key, query)).status, 403)
    assert.equal(store.duty(root), endpoint.id)
    for (const invalid of ['{', '[]', '{}', '{"project":"/abs","endpointId":1}', '{"project":"relative","endpointId":"e"}']) {
      assert.equal((await request('PUT', 'owner', '', invalid)).status, 400)
    }
    for (const invalid of ['', '?project=relative']) assert.equal((await request('DELETE', 'owner', invalid)).status, 400)
    assert.equal((await request('DELETE', 'owner', query)).status, 200)
    assert.equal(store.duty(root), null)
  } finally { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('desktop MCP HTTP speaks the scoped protocol without native client registration', { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-mcp-http-'))
  const { createDesktopStore, createDesktopMessenger } = await import(`../../core/${extension === 'ts' ? 'src' : 'dist'}/desktop-messaging.${extension}`)
  const { handleDesktopRoute } = await import(`./desktop-http.${extension}`)
  const store = createDesktopStore(root)
  const messenger = createDesktopMessenger({ store, transport: { probe: async () => ({ state: 'busy' }), deliver: async () => { throw Error('no model in protocol test') } } })
  const a = store.enroll({ surface: 'codex', nativeId: 'mcp-a', hostId: 'local', cwd: root, title: 'a' })
  const b = store.enroll({ surface: 'claude', nativeId: 'mcp-b', hostId: 'local', cwd: root, title: 'b' })
  const room = store.createRoom({ name: 'scope', members: [a.endpoint.id, b.endpoint.id] })
  const routeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handleDesktopRoute({
        req,
        res,
        url: new URL(req.url ?? '/', 'http://127.0.0.1:4317'),
        messenger,
        owner: req.headers.authorization === 'Bearer owner-test',
      })
    } catch (error: any) {
      res.writeHead(error.code === 'forbidden' ? 403 : 400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: error.message }))
    }
  }
  const server = createServer((req, res) => { void routeHandler(req, res) })
  let listening = false
  let port = 4317
  try {
    try {
      port = await listenServer(server)
      listening = true
    } catch (error) {
      if (!listenDenied(error)) throw error
    }
    const url = `http://127.0.0.1:${port}/api/desktop/mcp`
    const rpc = async (key: string, request: unknown, origin?: string) => listening
      ? fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(3_000),
      })
      : dispatchInMemory(routeHandler, {
        method: 'POST',
        path: '/api/desktop/mcp',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(origin ? { origin } : {}) },
        body: JSON.stringify(request),
      })
    const init = await rpc(a.key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    assert.equal(init.status, 200)
    const initialized = await init.json() as any
    assert.equal(initialized.id, 1)
    assert.equal(initialized.result.protocolVersion, '2025-03-26')
    assert.equal(init.headers.get('mcp-session-id'), null)
    assert.equal((await rpc(a.key, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
    const listed = await (await rpc(a.key, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json() as any
    assert.equal(listed.result.tools.length, 6)
    assert.ok(listed.result.tools.every((v: any) => v.name.startsWith('trident_chat_')))
    const outgoing = await (await rpc(a.key, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trident_chat_send', arguments: { roomId: room.id, to: b.endpoint.id, body: 'scoped MCP', requestId: 'mcp-http-one' } } })).json() as any
    assert.equal(outgoing.result.isError, undefined)
    const mail = JSON.parse(outgoing.result.content[0].text)
    assert.equal(mail.from, a.endpoint.id)
    assert.equal(store.claim(mail.id), true)
    store.finish(mail.id, 'accepted', { transport: 'test' })
    const inbox = await (await rpc(b.key, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'trident_chat_inbox' } })).json() as any
    assert.equal(JSON.parse(inbox.result.content[0].text)[0].readAt, undefined)
    assert.equal(typeof store.message(mail.id).readAt, 'number')
    const ackWrong = await (await rpc(a.key, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trident_chat_ack', arguments: { ids: [mail.id] } } })).json() as any
    assert.equal(ackWrong.result.isError, true)
    const ack = await (await rpc(b.key, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trident_chat_ack', arguments: { ids: [mail.id] } } })).json() as any
    assert.equal(ack.result.isError, undefined)
    assert.equal(store.message(mail.id).state, 'handled')
    const spoof = await (await rpc(a.key, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trident_chat_send', arguments: { from: b.endpoint.id, roomId: room.id, to: b.endpoint.id, body: 'spoof', requestId: 'mcp-spoof' } } })).json() as any
    assert.ok(spoof.error || spoof.result?.isError)
    assert.equal((await rpc(a.key, { jsonrpc: '2.0', id: 7, method: 'ping' }, 'https://evil.invalid')).status, 403)
    assert.equal((await rpc('owner-test', { jsonrpc: '2.0', id: 8, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).status, 403)
    assert.equal((await rpc(a.key, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'trident_chat_send', arguments: { roomId: room.id, to: b.endpoint.id, body: 'must not run', requestId: 'mcp-no-id' } } })).status, 202)
    assert.equal(store.inbox(b.endpoint.id).length, 0)
  } finally {
    if (listening) await closeServer(server)
    await messenger.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

const testLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() { return this },
}

test('Claude conversation routes require the owner, validate route IDs and forward the opener and history limit', async () => {
  const { createHttpHandler } = await import('./http.js')
  const { TridentError } = await import('@trident/protocol')
  const nativeId = '0d9982ed-c8ba-4570-a73e-66ce32478442'
  const sessionId = 'ses_0123456789ab'
  const conversation = { nativeId, sessionId }
  const session = { id: sessionId, externalId: nativeId }
  const history = { conversation, events: [], compacted: false, omitted: 0 }
  const open = { opened: false, url: 'claude://resume?session=' + nativeId }
  const holders = [{ pid: 29, entrypoint: 'claude-desktop', status: 'idle' }]
  const calls: unknown[][] = []
  let held = false
  const hub = {
    descriptors: [],
    async claudeConversations() { calls.push(['list']); return [conversation] },
    async claudeConversation(id: string, opts: { limit?: number }) {
      calls.push(['history', id, opts.limit])
      if (id !== nativeId) throw new TridentError('session_not_found', 'Unknown conversation')
      return history
    },
    async adoptClaudeConversation(id: string, opener: string) { calls.push(['adopt', id, opener]); return session },
    async claudeHolders(id: string) { calls.push(['holders', id]); return holders },
    async openInClaudeDesktop(id: string) {
      calls.push(['open', id])
      if (id !== nativeId) throw new TridentError('session_not_found', 'Unknown conversation')
      if (held) throw new TridentError('conflict', 'Held by CLI pid 29')
      return open
    },
    async shareWithClaudeDesktop(id: string) {
      calls.push(['share', id])
      if (held) throw new TridentError('conflict', 'Held by CLI pid 29')
      return { session, ...open }
    },
  }
  const handler = createHttpHandler({
    core: { hub, logger: testLogger } as unknown as TridentCore,
    cwdDefault: process.cwd(), version: 'test', webDist: null, token: 'owner-test',
  })
  const request = (method: string, path: string, caller?: string) => dispatchInMemory(handler, {
    method, path, headers: { authorization: 'Bearer owner-test', ...(caller ? { 'x-trident-caller': caller } : {}) },
  })
  const base = '/api/claude/conversations'
  for (const [method, path, result] of [
    ['GET', base, [conversation]], ['GET', base + '/' + nativeId + '?limit=12', history],
    ['POST', base + '/' + nativeId + '/adopt', session], ['POST', base + '/' + nativeId + '/open', open],
    ['POST', '/api/sessions/' + sessionId + '/share', { session, ...open }],
    ['GET', base + '/' + nativeId + '/holders', holders],
  ] as const) {
    const callCount = calls.length
    const denied = await request(method, path, 'codex')
    assert.equal(denied.status, 403)
    assert.equal(JSON.parse(denied.body).error.code, 'forbidden')
    assert.equal(calls.length, callCount)
    const response = await request(method, path)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), result)
  }
  assert.deepEqual(calls, [['list'], ['history', nativeId, 12], ['adopt', nativeId, 'owner'], ['open', nativeId], ['share', sessionId], ['holders', nativeId]])
  // A holder read is a GET; POSTing to it is no route at all.
  assert.equal((await request('POST', base + '/' + nativeId + '/holders')).status, 404)
  for (const invalidId of ['not-an-id', '%ZZ', 'a%2Fb']) {
    for (const [method, path] of [
      ['GET', base + '/' + invalidId], ['POST', base + '/' + invalidId + '/adopt'],
      ['POST', base + '/' + invalidId + '/open'], ['POST', '/api/sessions/' + invalidId + '/share'],
      ['GET', base + '/' + invalidId + '/holders'],
    ]) {
      const response = await request(method, path)
      assert.equal(response.status, 400)
      assert.equal(JSON.parse(response.body).error.code, 'bad_request')
    }
  }
  assert.equal((await request('GET', base + '/' + nativeId + '?limit=-1')).status, 400)
  assert.equal(calls.length, 6)
  const unknown = base + '/00000000-0000-4000-8000-000000000000'
  for (const [method, path] of [['GET', unknown], ['POST', unknown + '/open']]) {
    const missing = await request(method, path)
    assert.equal(missing.status, 404)
    assert.equal(JSON.parse(missing.body).error.code, 'session_not_found')
  }
  held = true
  for (const path of [base + '/' + nativeId + '/open', '/api/sessions/' + sessionId + '/share']) {
    const conflict = await request('POST', path)
    assert.equal(conflict.status, 409)
    assert.deepEqual(JSON.parse(conflict.body).error, { code: 'conflict', message: 'Held by CLI pid 29' })
  }
})

test('Claude park routes require the owner, validate IDs and text, and return the recovered draft on DELETE', async () => {
  const { createHttpHandler } = await import('./http.js')
  const sessionId = 'ses_0123456789ab'
  const text = '  parked\nmessage  '
  const parked = { id: sessionId, parkedPrompt: { text, parkedAt: 123, error: null } }
  const calls: unknown[][] = []
  let saved: string | null = null
  const hub = {
    descriptors: [],
    async parkPrompt(id: string, draft: string) { calls.push(['park', id, draft]); saved = draft; return parked },
    async unparkPrompt(id: string) {
      calls.push(['unpark', id])
      const answer = { text: saved }
      saved = null
      return answer
    },
  }
  const handler = createHttpHandler({
    core: { hub, logger: testLogger } as unknown as TridentCore,
    cwdDefault: process.cwd(), version: 'test', webDist: null, token: 'owner-test',
  })
  const request = (method: string, id = sessionId, body?: string, caller?: string) => dispatchInMemory(handler, {
    method, path: '/api/sessions/' + id + '/park', body,
    headers: { authorization: 'Bearer owner-test', 'content-type': 'application/json', ...(caller ? { 'x-trident-caller': caller } : {}) },
  })
  for (const method of ['POST', 'DELETE']) {
    const denied = await request(method, sessionId, undefined, 'codex')
    assert.equal(denied.status, 403)
    assert.equal(JSON.parse(denied.body).error.code, 'forbidden')
    for (const invalid of ['ses_abc', 'ses_0123456789ag', '0d9982ed-c8ba-4570-a73e-66ce32478442', '%ZZ', 'a%2Fb']) {
      const response = await request(method, invalid, JSON.stringify({ text }))
      assert.equal(response.status, 400)
      assert.equal(JSON.parse(response.body).error.code, 'bad_request')
    }
  }
  for (const body of [undefined, '{', '[]', 'null', '{}', '{"text":42}', '{"text":"  "}']) {
    const response = await request('POST', sessionId, body)
    assert.equal(response.status, 400)
    assert.equal(JSON.parse(response.body).error.code, 'bad_request')
  }
  assert.deepEqual(calls, [])
  const stored = await request('POST', sessionId, JSON.stringify({ text }))
  assert.equal(stored.status, 200)
  assert.deepEqual(await stored.json(), parked)
  for (const expected of [text, null]) {
    const recovered = await request('DELETE')
    assert.equal(recovered.status, 200)
    assert.deepEqual(await recovered.json(), { text: expected })
  }
  assert.deepEqual(calls, [['park', sessionId, text], ['unpark', sessionId], ['unpark', sessionId]])
})

test('desktop routes return 400 on malformed URL encoding, preserve content-type rules and return 413 on oversized bodies', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-http-bounds-'))
  const storeModule = await import(`../../core/${extension === 'ts' ? 'src' : 'dist'}/desktop-messaging.js`)
  const { createHttpHandler } = await import('./http.js')
  const store = storeModule.createDesktopStore(root)
  const messenger = storeModule.createDesktopMessenger({ store, transport: { probe: async () => ({ state: 'busy' }), deliver: async () => { throw Error('must not deliver') } } })
  const a = store.enroll({ surface: 'codex', nativeId: 'bounds-a', hostId: 'local', cwd: root, title: 'a' })
  const b = store.enroll({ surface: 'claude', nativeId: 'bounds-b', hostId: 'local', cwd: root, title: 'b' })
  const room = store.createRoom({ name: 'bounds', members: [a.endpoint.id, b.endpoint.id] })
  const handler = createHttpHandler({
    core: { desktop: messenger, logger: testLogger, hub: { descriptors: [] } } as unknown as TridentCore,
    token: 'owner-test',
    webDist: null,
    version: 'test',
    cwdDefault: root,
    authority: {
      caller: async () => ({ kind: 'owner' }),
      requireDirect: async () => {},
      requireManage: async () => {},
      requireOwner: () => {},
    },
  })
  try {
    await t.test('GET /self identifies only the endpoint authenticated by the capability', async () => {
      const self = (key: string) => dispatchInMemory(handler, {
        method: 'GET', path: '/api/desktop/self', headers: { authorization: `Bearer ${key}` },
      })
      for (const { key, endpoint } of [a, b]) {
        const response = await self(key)
        assert.equal(response.status, 200)
        const { id, surface, nativeId, cwd } = endpoint
        assert.deepEqual(await response.json(), { id, surface, nativeId, cwd })
      }
      for (const key of ['owner-test', 'invalid-test-key']) {
        const response = await self(key)
        assert.equal(response.status, 403)
        assert.deepEqual(Object.keys(await response.json() as object), ['error'])
        assert.ok(!response.body.includes(key))
      }
    })

    const badMessage = await dispatchInMemory(handler, {
      method: 'GET',
      path: '/api/desktop/messages/%E0%A4%A',
      headers: { authorization: `Bearer ${a.key}` },
    })
    assert.equal(badMessage.status, 400)
    assert.equal((JSON.parse(badMessage.body) as { error: { code: string } }).error.code, 'bad_request')

    const badPause = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/endpoints/%E0%A4%A/pause',
      headers: { authorization: 'Bearer owner-test', 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })
    assert.equal(badPause.status, 400)

    const badProbe = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/endpoints/%E0%A4%A/probe',
      headers: { authorization: 'Bearer owner-test', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(badProbe.status, 400)

    // REST keeps accepting valid JSON even without Content-Type or with text/plain; MCP keeps its 415 rule.
    const noCt = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/send',
      headers: { authorization: `Bearer ${a.key}` },
      body: JSON.stringify({ roomId: room.id, to: b.endpoint.id, body: 'no-ct', requestId: 'ct-missing' }),
    })
    assert.equal(noCt.status, 200)

    const textCt = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/send',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'text/plain' },
      body: JSON.stringify({ roomId: room.id, to: b.endpoint.id, body: 'text-ct', requestId: 'ct-plain' }),
    })
    assert.equal(textCt.status, 200)

    const mcpWrongCt = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/mcp',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(mcpWrongCt.status, 415)

    const mcpEmptyBody = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/mcp',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: '',
    })
    assert.equal(mcpEmptyBody.status, 400)
    assert.equal((await mcpEmptyBody.json() as { error: { code: number } }).error.code, -32700)

    const mcpEmptyObject = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/mcp',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(mcpEmptyObject.status, 400)
    assert.equal((await mcpEmptyObject.json() as { error: { code: number } }).error.code, -32600)

    // Pad business-valid short payloads with JSON whitespace so only the HTTP 4 MiB byte limit rejects them.
    const whitespacePadding = ' '.repeat(4 * 1024 * 1024 + 64)
    const largeRest = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/send',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: room.id, to: b.endpoint.id, body: 'short', requestId: 'too-big-rest' }) + whitespacePadding,
    })
    assert.equal(largeRest.status, 413)

    const largeMcp = await dispatchInMemory(handler, {
      method: 'POST',
      path: '/api/desktop/mcp',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'trident_chat_send', arguments: { roomId: room.id, to: b.endpoint.id, body: 'short', requestId: 'too-big-mcp' } },
      }) + whitespacePadding,
    })
    assert.equal(largeMcp.status, 413)
    assert.deepEqual(store.inbox(b.endpoint.id).map((m: { requestId: string }) => m.requestId), ['ct-missing', 'ct-plain'])
  } finally {
    await messenger.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop REST and MCP routes cancel body reads on client disconnect or abort without hanging', { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-http-cancel-'))
  const storeModule = await import(`../../core/${extension === 'ts' ? 'src' : 'dist'}/desktop-messaging.js`)
  const { createHttpHandler } = await import('./http.js')
  const { handleDesktopRoute } = await import('./desktop-http.js')
  const store = storeModule.createDesktopStore(root)
  const messenger = storeModule.createDesktopMessenger({ store, transport: { probe: async () => ({ state: 'busy' }), deliver: async () => { throw Error('must not deliver') } } })
  const a = store.enroll({ surface: 'codex', nativeId: 'cancel-a', hostId: 'local', cwd: root, title: 'a' })
  const b = store.enroll({ surface: 'claude', nativeId: 'cancel-b', hostId: 'local', cwd: root, title: 'b' })
  store.createRoom({ name: 'cancel', members: [a.endpoint.id, b.endpoint.id] })
  const handler = createHttpHandler({
    core: { desktop: messenger, logger: testLogger, hub: { descriptors: [] } } as unknown as TridentCore,
    token: 'owner-test',
    webDist: null,
    version: 'test',
    cwdDefault: root,
    authority: {
      caller: async () => ({ kind: 'owner' }),
      requireDirect: async () => {},
      requireManage: async () => {},
      requireOwner: () => {},
    },
  })
  try {
    for (const [path, prefix] of [['/api/desktop/send', '{"roomId":'], ['/api/desktop/mcp', '{"jsonrpc":"2.0",']] as const) {
      const stream = new PassThrough()
      const req = Object.assign(stream, {
        method: 'POST',
        url: path,
        headers: { host: '127.0.0.1:4317', authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
        socket: { localPort: 4317 },
      }) as unknown as IncomingMessage
      const { res } = createMockResponse()
      let gotChunk!: () => void
      const chunkSeen = new Promise<void>(resolve => { gotChunk = resolve })
      stream.once('data', () => gotChunk())
      const pending = handler(req, res)
      stream.write(prefix)
      await withTimeout(chunkSeen, 3_000, `partial body arrival for ${path}`)
      // Simulates client TCP disconnect while request body is still incomplete.
      res.emit('close')
      await withTimeout(pending, 3_000, `handler cancellation for ${path}`)
      assert.equal(res.statusCode, 499)
    }

    for (const path of ['/api/desktop/send', '/api/desktop/mcp'] as const) {
      const stream = new PassThrough()
      const req = Object.assign(stream, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
        socket: { localPort: 4317 },
      }) as unknown as IncomingMessage
      const ac = new AbortController()
      const res = { writeHead: () => undefined, end: () => undefined }
      const pending = handleDesktopRoute({
        req,
        res,
        url: new URL(`http://127.0.0.1:4317${path}`),
        messenger,
        owner: false,
        signal: ac.signal,
      })
      stream.write('{"partial":')
      ac.abort()
      await assert.rejects(
        withTimeout(pending, 3_000, `direct AbortSignal cancellation for ${path}`),
        { code: 'cancelled' },
      )
    }
    assert.deepEqual(store.inbox(b.endpoint.id), [])
  } finally {
    await messenger.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop conversation creation accepts only validated owner requests and returns the endpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-create-http-'))
  const { createDesktopStore, createDesktopMessenger } = await import(`../../core/${extension === 'ts' ? 'src' : 'dist'}/desktop-messaging.js`)
  const { handleDesktopRoute } = await import('./desktop-http.js')
  const { TridentError, ERROR_HTTP_STATUS } = await import('@trident/protocol')
  const store = createDesktopStore(root)
  const calls: unknown[] = []
  const messenger = createDesktopMessenger({ store, repoRoot: root, transport: {
    create: async (input: { surface: string; cwd: string | null; project?: string }) => {
      calls.push(input)
      const projectPath = input.project && join(root, input.project)
      return { surface: input.surface, nativeId: 'native-' + calls.length, projectPath,
        cwd: input.surface === 'codex' ? projectPath ?? input.cwd : null }
    },
    probe: assert.fail, deliver: assert.fail,
  } })
  const baseUrl = 'http://127.0.0.1:4317'
  const post = (key: string, body: unknown) => dispatchInMemory(async (req, res) => {
    try {
      await handleDesktopRoute({ req, res, messenger, baseUrl, url: new URL(req.url!, baseUrl),
        owner: req.headers.authorization === 'Bearer owner-test' })
    } catch (error) {
      if (!(error instanceof TridentError)) throw error
      res.writeHead(ERROR_HTTP_STATUS[error.code])
      res.end(JSON.stringify(error.toJSON()))
    }
  }, { method: 'POST', path: '/api/desktop/conversations', headers: { authorization: 'Bearer ' + key }, body: JSON.stringify(body) })
  try {
    const peer = store.enroll({ surface: 'codex', nativeId: 'peer', cwd: root, hostId: 'local', title: 'Peer' })
    const valid = { surface: 'antigravity', title: '讨论', prompt: '  开始  ', model: 'model.2-test_1' }
    assert.equal((await post(peer.key, valid)).status, 403)
    for (const change of [{ surface: 'codex' }, { surface: 'codex', cwd: null }, { surface: 'codex', cwd: 'relative' },
      { surface: 'codex', cwd: join(root, 'missing') }, { surface: 'codex', cwd: join(root, 'desktop-messages.sqlite') },
      { cwd: root }, { surface: 'codex', cwd: root, project: '项目' }, { cwd: root, project: '项目' },
      ...['', '  ', '.', '..', '.hidden', 'a/b', 'a\\b', 'a\0b', 'a\rb', 'a\u007fb', 'a\u0085b', 'x'.repeat(81), 123].map(project => ({ project, surface: 'codex' })),
      { surface: 'claude' }, { prompt: '  ' }, { prompt: 'a\0b' },
      { prompt: 'x'.repeat(20001) }, { model: '--bad' }, { model: null }, { model: 'x'.repeat(65) },
      { title: '' }, { title: 'x'.repeat(201) }]) {
      const response = await post('owner-test', { ...valid, ...change })
      assert.equal(response.status, 400)
      assert.equal(JSON.parse(response.body).error.code, 'bad_request')
      if (change.surface === 'claude') assert.match(JSON.parse(response.body).error.message, /Claude 暂不支持新建/u)
    }
    assert.equal((await post('owner-test', { ...valid, prompt: 'x'.repeat(4 * 1024 * 1024) })).status, 413)
    assert.equal(calls.length, 0)
    for (const request of [valid, { ...valid, surface: 'codex', cwd: root, project: null },
      { ...valid, project: ' 设计 ' }, { ...valid, surface: 'codex', project: ' 开发 ' }]) {
      const response = await post('owner-test', request)
      assert.equal(response.status, 200)
      const result = JSON.parse(response.body)
      assert.deepEqual(Object.keys(result), ['endpoint'])
      assert.equal(Object.hasOwn(result.endpoint, 'key'), false)
      assert.equal(Object.hasOwn(result.endpoint, 'projectPath'), false)
      if ('project' in request && request.project) {
        assert.equal(result.endpoint.cwd, request.surface === 'codex' ? join(root, request.project.trim()) : null)
      }
      assert.equal(result.endpoint.surface, request.surface)
      assert.deepEqual(result.endpoint, store.endpoint(result.endpoint.id))
    }
    assert.deepEqual(calls, [
      { ...valid, cwd: null, prompt: '开始' },
      { ...valid, surface: 'codex', cwd: root, prompt: '开始' },
      { ...valid, cwd: null, project: '设计', prompt: '开始' },
      { ...valid, surface: 'codex', cwd: null, project: '开发', prompt: '开始' },
    ])
  } finally { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('explicit Claude probe cancels the pending process check on disconnect and hub shutdown', { timeout: 30_000 }, async t => {
  const { createDesktopStore, createDesktopMessenger, createNativeDesktopTransport } = await import('@trident/core')
  const { createHttpHandler } = await import('./http.js')
  const root = mkdtempSync(join(tmpdir(), 'trident-probe-abort-'))
  const store = createDesktopStore(root)
  const messenger = createDesktopMessenger({ store, transport: createNativeDesktopTransport({ dataDir: root, repoRoot: root }) })
  t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
  const { endpoint, key } = store.enroll({ surface: 'claude', hostId: 'local', nativeId: 'probe', cwd: root, title: 'Claude' })
  const { nativeId } = endpoint
  const directory = join(root, 'desktop-endpoints', endpoint.id)
  const started = 'Mon Nov 16 12:00:00 2026'
  const hook = { pid: 101, started, command: '/python' }, nativeParent = { pid: 102, started, command: '/claude' }
  mkdirSync(join(directory, '.peer-mailbox'), { recursive: true })
  writeFileSync(join(directory, '.peer-mailbox/wake-state.json'), JSON.stringify({ session_id: nativeId, status: 'listening', pid: hook.pid }))
  writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId, nativeParent, state: 'idle' }))
  const handler = createHttpHandler({ core: { desktop: messenger, hub: { descriptors: [] }, logger: testLogger } as unknown as TridentCore,
    token: 'owner-test', webDist: null, version: 'test', cwdDefault: root })
  for (const pendingPid of [hook.pid, nativeParent.pid]) {
    const now = Date.now() / 1000
    writeFileSync(join(directory, 'listener.json'), JSON.stringify({ version: 2, nativeId, hook, nativeParent, status: 'listening',
      heartbeatAt: now, expiresAt: now + 60 }))
    const req = Object.assign(new PassThrough(), { method: 'POST', url: `/api/desktop/endpoints/${endpoint.id}/probe`,
      headers: { authorization: 'Bearer ' + key, host: '127.0.0.1:4317' }, socket: { localPort: 4317 } }) as unknown as IncomingMessage
    const { res } = createMockResponse()
    const calls: number[] = []
    let aborted = false
    const ps = t.mock.method(childProcess, 'execFile', (cmd: string, args: string[], opts: { signal: AbortSignal },
      done: (error: Error | null, stdout: string) => void) => {
      assert.equal(cmd, '/bin/ps')
      const pid = Number(args[1])
      calls.push(pid)
      if (pid === pendingPid) {
        opts.signal.addEventListener('abort', () => { aborted = true; done(new Error('aborted'), '') }, { once: true })
        if (pid === hook.pid) res.emit('close')
        else messenger.beginDispose()
      } else done(null, `${hook.pid} 1 ${started} ${hook.command}`)
      return {}
    })
    syncBuiltinESMExports()
    try {
      await handler(req, res)
      assert.equal(res.statusCode, 499)
      assert.equal(aborted, true)
      assert.deepEqual(calls, pendingPid === hook.pid ? [hook.pid] : [hook.pid, nativeParent.pid])
      assert.equal(messenger.health(endpoint.id), null)
    } finally { ps.mock.restore(); syncBuiltinESMExports() }
  }
})
