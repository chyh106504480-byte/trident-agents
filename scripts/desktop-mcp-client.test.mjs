import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { openDesktopMcp } from './desktop-mcp-client.mjs'

const THREAD_A = '0196a1b2-c3d4-7e8f-9012-3456789abcde'
const THREAD_B = '0196a1b2-c3d4-7e8f-9012-fedcba987654'

async function makeHome(t) {
  const rawRoot = await mkdtemp(path.join(tmpdir(), 'trident-desktop-mcp-'))
  t.after(() => rm(rawRoot, { recursive: true, force: true }))
  const root = await realpath(rawRoot)
  const homeDir = path.join(root, 'home')
  const dataDir = path.join(homeDir, '.trident')
  const endpointsDir = path.join(dataDir, 'desktop-endpoints')
  await mkdir(endpointsDir, { recursive: true, mode: 0o700 })
  return { root, homeDir, dataDir, endpointsDir }
}

async function writeBinding(endpointsDir, {
  endpointId = 'endpoint_aaa111',
  baseUrl,
  key = 'secret-desktop-key-value-12345',
  surface = 'codex',
  nativeId = THREAD_A,
  hostId = 'local',
  cwd = '/tmp/project',
  dirMode = 0o700,
  fileMode = 0o600,
  overrides = {},
} = {}) {
  const dir = path.join(endpointsDir, endpointId)
  const file = path.join(dir, 'binding.json')
  await mkdir(dir, { recursive: true, mode: dirMode })
  await chmod(dir, dirMode)
  const payload = {
    version: 1,
    baseUrl,
    endpointId,
    key,
    endpoint: {
      id: endpointId,
      surface,
      nativeId,
      hostId,
      cwd,
    },
    directory: dir,
    file,
    ...overrides,
  }
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: fileMode })
  await chmod(file, fileMode)
  return { dir, file, payload }
}

function mcpFixture(customHandler, port = 4317) {
  const baseUrl = `http://127.0.0.1:${port}`
  const requests = []
  const endpoints = new Map([
    ['secret-desktop-key-value-12345', {
      id: 'endpoint_aaa111',
      surface: 'codex',
      nativeId: THREAD_A,
      cwd: '/tmp/project',
    }],
  ])
  const tools = [
    {
      name: 'trident_chat_send',
      description: 'Send a message to desktop chat',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
    {
      name: 'trident_chat_read',
      description: 'Read desktop chat history',
      inputSchema: { type: 'object', properties: {} },
    },
  ]

  function setEndpoint(key, identity) {
    endpoints.set(key, identity)
  }

  function removeKey(key) {
    endpoints.delete(key)
  }

  function setExpectedKey(nextKey, identity) {
    const previous = endpoints.values().next().value ?? {
      id: 'endpoint_aaa111',
      surface: 'codex',
      nativeId: THREAD_A,
      cwd: '/tmp/project',
    }
    endpoints.clear()
    endpoints.set(nextKey, identity ? { ...previous, ...identity } : previous)
  }

  return {
    baseUrl,
    port,
    requests,
    setExpectedKey,
    setEndpoint,
    removeKey,
    async fetch(url, init) {
      const request = new Request(url, init)
      const target = new URL(request.url)
      const headers = Object.fromEntries(request.headers)
      const body = request.method === 'GET' ? null : await request.json()
      const entry = {
        method: request.method,
        url: target.pathname,
        headers,
        body,
      }
      requests.push(entry)
      if (![baseUrl, `http://localhost:${port}`].includes(target.origin)) {
        return Response.json({ error: 'not found' }, { status: 404 })
      }
      const override = await customHandler?.(entry, request.signal)
      if (override) return override

      const authMatch = /^Bearer\s+(.+)$/.exec(entry.headers.authorization ?? '')
      const identity = authMatch ? endpoints.get(authMatch[1]) : undefined

      if (entry.method === 'GET' && entry.url === '/api/desktop/self') {
        if (!identity) {
          return Response.json({ error: { code: 'forbidden', message: 'invalid credential' } }, { status: 403 })
        }
        return Response.json(identity)
      }

      if (entry.method !== 'POST' || entry.url !== '/api/desktop/mcp') {
        return Response.json({ error: 'not found' }, { status: 404 })
      }
      if (!identity) {
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }

      const { method, id, params } = entry.body
      const reply = result => Response.json({ jsonrpc: '2.0', id, result })
      switch (method) {
        case 'notifications/initialized': return new Response(null, { status: 202 })
        case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} },
          serverInfo: { name: 'trident-desktop-mcp', version: '0.1.0' } })
        case 'tools/list': return reply({ tools })
        case 'tools/call': return reply({ content: [{ type: 'text', text: `ok:${params?.name}` }] })
        default: return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
      }
    },
  }
}

test('real initialize, notifications/initialized, tools/list, tools/call and isError propagation', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let returnIsError = false
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'tools/call' && returnIsError) {
      return Response.json({
        jsonrpc: '2.0',
        id: entry.body.id,
        result: {
          content: [{ type: 'text', text: 'chat target unavailable' }],
          isError: true,
        },
      })
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  assert.equal(server.requests.length, 3)
  assert.equal(server.requests[0].method, 'GET')
  assert.equal(server.requests[0].url, '/api/desktop/self')
  assert.equal(server.requests[0].headers.authorization, 'Bearer secret-desktop-key-value-12345')
  assert.equal(server.requests[1].body.method, 'initialize')
  assert.equal(server.requests[1].body.params.protocolVersion, '2025-03-26')
  assert.deepEqual(server.requests[1].body.params.capabilities, {})
  assert.equal(typeof server.requests[1].body.params.clientInfo.name, 'string')
  assert.equal(typeof server.requests[1].body.params.clientInfo.version, 'string')
  assert.equal(server.requests[1].headers['content-type'], 'application/json')
  assert.ok(server.requests[1].headers.accept.includes('application/json'))
  assert.ok(server.requests[1].headers.accept.includes('text/event-stream'))
  assert.equal(server.requests[1].headers.authorization, 'Bearer secret-desktop-key-value-12345')
  assert.equal(server.requests[2].body.method, 'notifications/initialized')
  assert.equal('id' in server.requests[2].body, false)

  const listed = await client.listTools()
  assert.equal(listed.tools.length, 2)
  assert.equal(listed.tools[0].name, 'trident_chat_send')
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/self').length, 1)

  const okResult = await client.callTool({ name: 'trident_chat_send', arguments: { text: 'hello' } })
  assert.deepEqual(okResult, { content: [{ type: 'text', text: 'ok:trident_chat_send' }] })

  returnIsError = true
  const errResult = await client.callTool({ name: 'trident_chat_send', arguments: { text: 'fail' } })
  assert.equal(errResult.isError, true)
  assert.deepEqual(errResult.content, [{ type: 'text', text: 'chat target unavailable' }])

  await assert.rejects(
    client.callTool({ name: 'trident_task_assign', arguments: {} }),
    (err) => !String(err.message).includes('secret-desktop-key-value-12345'),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 2)
})

test('native-ID isolation, ambiguous match, surface/hostId check, and bindingFile scope with zero HTTP calls', async (t) => {
  const { root, homeDir, dataDir, endpointsDir } = await makeHome(t)
  const server = mcpFixture()
  const { file: fileA } = await writeBinding(endpointsDir, {
    endpointId: 'endpoint_aaa111',
    baseUrl: server.baseUrl,
    nativeId: THREAD_A,
  })

  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_B, homeDir }),
    (err) => err instanceof Error && !err.message.includes('secret-desktop-key'),
  )
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_B, homeDir, bindingFile: fileA }),
    (err) => err instanceof Error,
  )
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir, surface: 'claude' }),
    (err) => err instanceof Error,
  )

  assert.equal(server.requests.length, 0)

  server.setEndpoint('secret-desktop-key-value-bbb', {
    id: 'endpoint_bbb222',
    surface: 'codex',
    nativeId: THREAD_A,
    cwd: '/tmp/project',
  })
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_bbb222',
    baseUrl: server.baseUrl,
    key: 'secret-desktop-key-value-bbb',
    nativeId: THREAD_A,
  })
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => err instanceof Error && /Multiple matching/.test(err.message),
  )
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/mcp').length, 0)
  const requestsBeforeOutside = server.requests.length

  const outsideDir = path.join(root, 'outside', 'endpoint_ccc333')
  await mkdir(outsideDir, { recursive: true, mode: 0o700 })
  const outsideFile = path.join(outsideDir, 'binding.json')
  await writeFile(outsideFile, JSON.stringify({
    version: 1,
    baseUrl: server.baseUrl,
    endpointId: 'endpoint_ccc333',
    key: 'secret-desktop-key-value-12345',
    endpoint: { id: 'endpoint_ccc333', surface: 'codex', nativeId: THREAD_A, hostId: 'local', cwd: '/tmp' },
  }), { mode: 0o600 })
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir, dataDir, bindingFile: outsideFile }),
    (err) => err instanceof Error,
  )

  assert.equal(server.requests.length, requestsBeforeOutside)
})

test('refuses symlinks, non-private files/folders, bad endpointId/path, and never leaks key', async (t) => {
  const { root, homeDir, endpointsDir } = await makeHome(t)
  const server = mcpFixture()
  const secretKey = 'super-secret-bearer-token-999'

  // Non-private binding.json (0644)
  await writeBinding(endpointsDir, { endpointId: 'endpoint_modefile', baseUrl: server.baseUrl, key: secretKey, fileMode: 0o644 })
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => !err.message.includes(secretKey),
  )
  await rm(path.join(endpointsDir, 'endpoint_modefile'), { recursive: true, force: true })

  // Non-private endpoint folder (0755)
  await writeBinding(endpointsDir, { endpointId: 'endpoint_modedir', baseUrl: server.baseUrl, key: secretKey, dirMode: 0o755 })
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => !err.message.includes(secretKey),
  )
  await rm(path.join(endpointsDir, 'endpoint_modedir'), { recursive: true, force: true })

  // Symlink binding.json
  const targetFile = path.join(root, 'target-binding.json')
  await writeFile(targetFile, JSON.stringify({
    version: 1,
    baseUrl: server.baseUrl,
    endpointId: 'endpoint_symfile',
    key: secretKey,
    endpoint: { id: 'endpoint_symfile', surface: 'codex', nativeId: THREAD_A, hostId: 'local', cwd: '/tmp' },
  }), { mode: 0o600 })
  const symDir = path.join(endpointsDir, 'endpoint_symfile')
  await mkdir(symDir, { mode: 0o700 })
  await symlink(targetFile, path.join(symDir, 'binding.json'))
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => !err.message.includes(secretKey),
  )
  await rm(symDir, { recursive: true, force: true })

  // Symlink endpoint folder
  const realDir = path.join(root, 'real-endpoint-dir')
  await mkdir(realDir, { mode: 0o700 })
  await writeFile(path.join(realDir, 'binding.json'), JSON.stringify({
    version: 1,
    baseUrl: server.baseUrl,
    endpointId: 'endpoint_symdir',
    key: secretKey,
    endpoint: { id: 'endpoint_symdir', surface: 'codex', nativeId: THREAD_A, hostId: 'local', cwd: '/tmp' },
  }), { mode: 0o600 })
  await symlink(realDir, path.join(endpointsDir, 'endpoint_symdir'))
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => !err.message.includes(secretKey),
  )
  await rm(path.join(endpointsDir, 'endpoint_symdir'), { recursive: true, force: true })

  // Bad endpointId mismatch
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_goodname',
    baseUrl: server.baseUrl,
    key: secretKey,
    overrides: { endpointId: 'endpoint_othername' },
  })
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => !err.message.includes(secretKey),
  )

  assert.equal(server.requests.length, 0)
})

test('restricts baseUrl to loopback http only with zero HTTP calls', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const server = mcpFixture()
  const badUrls = [
    'https://127.0.0.1:4317',
    'http://example.com:4317',
    'http://192.168.1.10:4317',
    'http://0.0.0.0:4317',
    'http://localhost.evil.com:4317',
    'http://user:pass@127.0.0.1:4317',
    'file:///tmp/trident',
  ]

  for (const baseUrl of badUrls) {
    const endpointId = `endpoint_badurl`
    await rm(path.join(endpointsDir, endpointId), { recursive: true, force: true })
    await writeBinding(endpointsDir, { endpointId, baseUrl })
    await assert.rejects(
      openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
      (err) => err instanceof Error,
      `Expected rejection for ${baseUrl}`,
    )
  }

  assert.equal(server.requests.length, 0)
})

test('rereads binding on URL/key rotation and reconnects without reload, never retargeting nativeId', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const server1 = mcpFixture()
  server1.setExpectedKey('secret-desktop-key-value-12345', { id: 'endpoint_rot1' })
  const server2 = mcpFixture(undefined, 4318)
  const rotatedKey = 'rotated-secret-key-67890'
  server2.setExpectedKey(rotatedKey, { id: 'endpoint_rot2' })

  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_rot1',
    baseUrl: server1.baseUrl,
    key: 'secret-desktop-key-value-12345',
  })

  const fetch = (url, init) => (new URL(url).origin === server1.baseUrl ? server1 : server2).fetch(url, init)
  const client = await openDesktopMcp({ fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  const firstList = await client.listTools()
  assert.equal(firstList.tools.length, 2)
  assert.equal(server1.requests.filter((r) => r.url === '/api/desktop/self').length, 1)
  assert.equal(server1.requests.filter((r) => r.body?.method === 'initialize').length, 1)

  // Simulate Hub restart with new endpoint folder, URL, and key for the same threadId
  await rm(path.join(endpointsDir, 'endpoint_rot1'), { recursive: true, force: true })
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_rot2',
    baseUrl: server2.baseUrl,
    key: rotatedKey,
  })

  const secondList = await client.listTools()
  assert.equal(secondList.tools.length, 2)
  assert.equal(server2.requests[0].method, 'GET')
  assert.equal(server2.requests[0].url, '/api/desktop/self')
  assert.equal(server2.requests[1].body.method, 'initialize')
  assert.equal(server2.requests[2].body.method, 'notifications/initialized')
  assert.equal(server2.requests[3].body.method, 'tools/list')

  // Mutating the binding to another nativeId must fail without touching server
  await rm(path.join(endpointsDir, 'endpoint_rot2'), { recursive: true, force: true })
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_rot3',
    baseUrl: server2.baseUrl,
    key: rotatedKey,
    nativeId: THREAD_B,
  })
  await assert.rejects(client.listTools())
})

test('rejects malformed protocol responses and bounds oversized response body', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let mode = 'normal'
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'tools/list') {
      if (mode === 'wrong-id') {
        return Response.json({ jsonrpc: '2.0', id: 999999, result: { tools: [] } })
      }
      if (mode === 'sse') {
        return new Response('data: {"jsonrpc":"2.0"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
      if (mode === 'bad-shape') {
        return Response.json({ jsonrpc: '2.0', id: entry.body.id, result: { tools: 'not-an-array' } })
      }
      if (mode === 'oversized') {
        const big = 'x'.repeat(2 * 1024 * 1024)
        return Response.json({ jsonrpc: '2.0', id: entry.body.id, result: { tools: [{ name: 'trident_chat_send', description: big }] } })
      }
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  for (const nextMode of ['wrong-id', 'sse', 'bad-shape', 'oversized']) {
    mode = nextMode
    await assert.rejects(client.listTools(), (err) => !err.message.includes('secret-desktop-key'))
  }

  mode = 'normal'
  const recovered = await client.listTools()
  assert.equal(recovered.tools.length, 2)
})

test('does not replay mutating callTool after lost reply, preserves requestId, and reinitializes on later listTools', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let dropCallReply = true
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'tools/call' && dropCallReply) {
      throw new TypeError('Connection closed before headers')
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  let capturedError = null
  try {
    await client.callTool({ name: 'trident_chat_send', arguments: { text: 'important mutation' } })
    assert.fail('Expected callTool to reject on lost reply')
  } catch (err) {
    capturedError = err
  }

  assert.ok(capturedError instanceof Error)
  assert.ok(capturedError.requestId !== undefined && capturedError.requestId !== null)
  assert.ok(capturedError.message.includes(String(capturedError.requestId)))
  assert.equal(capturedError.message.includes('secret-desktop-key'), false)

  // Only ONE tools/call request was ever sent (no automatic replay!)
  const toolCalls = server.requests.filter((r) => r.body?.method === 'tools/call')
  assert.equal(toolCalls.length, 1)

  // Later explicit listTools reinitializes cleanly and succeeds
  dropCallReply = false
  const listed = await client.listTools()
  assert.equal(listed.tools.length, 2)
  const inits = server.requests.filter((r) => r.body?.method === 'initialize')
  assert.equal(inits.length, 2)
})

test('does not replay mutating callTool after request timeout, preserves requestId, and reinitializes on later listTools', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let stallCall = true
  const server = mcpFixture(async (entry, signal) => {
    if (entry.body?.method === 'tools/call' && stallCall) {
      await delay(5_000, undefined, { signal })
      assert.fail('The client did not abort the request')
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  await assert.rejects(
    client.callTool({ name: 'trident_chat_send', arguments: { text: 'slow' } }, { timeoutMs: 80 }),
    (err) => err.code === 'timeout'
      && err.requestId !== undefined
      && err.message.includes(String(err.requestId))
      && !err.message.includes('secret-desktop-key'),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 1)

  stallCall = false
  const listed = await client.listTools()
  assert.equal(listed.tools.length, 2)
  assert.equal(server.requests.filter((r) => r.body?.method === 'initialize').length, 2)
})

test('supports explicit bindingFile under desktop-endpoints, localhost baseUrl, refuses directory binding.json, and redacts leaked key', async (t) => {
  const { homeDir, dataDir, endpointsDir } = await makeHome(t)
  const secretKey = 'secret-key-must-be-redacted'
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: entry.body.id,
        error: { code: -32000, message: `bad token ${secretKey}` },
      })
    }
  })
  server.setExpectedKey(secretKey, { id: 'endpoint_explicit1' })

  const localhostBaseUrl = `http://localhost:${server.port}`
  const { file } = await writeBinding(endpointsDir, {
    endpointId: 'endpoint_explicit1',
    baseUrl: localhostBaseUrl,
    key: secretKey,
  })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir, dataDir, bindingFile: file })
  t.after(() => client.close())

  await assert.rejects(
    client.listTools(),
    (err) => err.detail.rpcCode === -32000 && !err.message.includes(secretKey) && !err.message.includes('bad token'),
  )

  await client.close()
  await assert.rejects(client.listTools(), (err) => err.code === 'cancelled')

  // Directory named binding.json must be refused
  const nonRegularDir = path.join(endpointsDir, 'endpoint_nonreg')
  await mkdir(path.join(nonRegularDir, 'binding.json'), { recursive: true, mode: 0o700 })
  await chmod(nonRegularDir, 0o700)
  await assert.rejects(openDesktopMcp({
    fetch: server.fetch,
    threadId: THREAD_A,
    homeDir,
    dataDir,
    bindingFile: path.join(nonRegularDir, 'binding.json'),
  }))
})

test('rejects bad/echoed Content-Type and mid-stream body disconnect on callTool, clears init, preserves requestId, and reinitializes', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const secretKey = 'secret-desktop-key-value-12345'
  let callBehavior = 'bad-content-type-echo-key'

  const server = mcpFixture(entry => {
    if (entry.body?.method === 'tools/call') {
      if (callBehavior === 'bad-content-type-echo-key') {
        return new Response('<html>not json</html>', { headers: { 'content-type': `text/${secretKey}` } })
      }
      if (callBehavior === 'mid-stream-disconnect') {
        const stream = new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":')) },
          pull(controller) { controller.error(new TypeError('Connection closed during body')) },
        })
        return new Response(stream, { headers: { 'content-type': 'application/json' } })
      }
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl, key: secretKey })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  // 1. Bad Content-Type echoing key on mutating callTool
  await assert.rejects(
    client.callTool({ name: 'trident_chat_send', arguments: { text: 'one' } }),
    (err) => err.requestId !== undefined
      && err.message.includes(String(err.requestId))
      && /not replayed/i.test(err.message)
      && !err.message.includes(secretKey),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 1)

  // Next listTools must reinitialize because initialized was cleared
  await client.listTools()
  assert.equal(server.requests.filter((r) => r.body?.method === 'initialize').length, 2)

  // 2. Mid-stream disconnect during 200 application/json response body
  callBehavior = 'mid-stream-disconnect'
  await assert.rejects(
    client.callTool({ name: 'trident_chat_send', arguments: { text: 'two' } }),
    (err) => err.requestId !== undefined
      && err.message.includes(String(err.requestId))
      && /not replayed/i.test(err.message)
      && !err.message.includes(secretKey),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 2)

  callBehavior = 'normal'
  const listed = await client.listTools()
  assert.equal(listed.tools.length, 2)
  assert.equal(server.requests.filter((r) => r.body?.method === 'initialize').length, 3)
})

test('rejects unsupported protocolVersion on initialize before sending notifications/initialized or tool calls', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: entry.body.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'trident-desktop-mcp', version: '0.1.0' },
        },
      })
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => /protocolVersion/i.test(err.message),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'initialize').length, 1)
  assert.equal(server.requests.filter((r) => r.body?.method === 'notifications/initialized').length, 0)
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 0)
})

test('propagates notification body/stream failure instead of reporting handshake as initialized', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const server = mcpFixture(entry => {
    if (entry.body?.method === 'notifications/initialized') {
      return new Response('x', { status: 202, headers: { 'content-length': String(2 * 1024 * 1024) } })
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  await assert.rejects(openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }))
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 0)
})

test('desktop-mcp-client.mjs uses no forbidden node:process, process global, child_process, or console', async () => {
  const source = await readFile(new URL('./desktop-mcp-client.mjs', import.meta.url), 'utf8')
  assert.equal(/\bnode:process\b/.test(source), false)
  assert.equal(/\bnode:child_process\b/.test(source), false)
  assert.equal(/\bprocess\b/.test(source), false)
  assert.equal(/\bconsole\s*\./.test(source), false)
  const importMatches = [...source.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
  for (const specifier of importMatches) {
    assert.ok(['node:fs', 'node:path', 'node:url'].includes(specifier), `Unexpected import: ${specifier}`)
  }
})

test('close during asynchronous binding resolution cannot send a later tool mutation', { timeout: 10_000 }, async t => {
  const fs = (await import('node:fs')).default
  const home = await makeHome(t), server = mcpFixture()
  const binding = await writeBinding(home.endpointsDir, { baseUrl: server.baseUrl })
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir: home.homeDir })
  const original = fs.promises.lstat
  const { promise: pause, resolve: release } = Promise.withResolvers()
  const { promise: waiting, resolve: entered, reject: failWait } = Promise.withResolvers()
  const timer = setTimeout(() => {
    failWait(new Error('Binding resolution did not start'))
    release()
  }, 5_000)
  fs.promises.lstat = async (...args) => {
    if (args[0] === binding.file) { entered(); await pause }
    return original(...args)
  }
  try {
    const operation = client.callTool({ name: 'trident_chat_send', arguments: { text: 'once' } })
    await waiting; await client.close(); release()
    await assert.rejects(operation, error => error.code === 'cancelled')
    assert.equal(server.requests.filter(r => r.body?.method === 'tools/call').length, 0)
  } finally { clearTimeout(timer); release(); fs.promises.lstat = original; await client.close() }
})

test('JSON-RPC errors never echo binding content and filesystem failures use stable diagnostics', async t => {
  const home = await makeHome(t)
  let payload
  const server = mcpFixture(entry => {
    if (entry.body?.method !== 'tools/call') return
    return Response.json({ jsonrpc: '2.0', id: entry.body.id, error: { code: -32001, message: JSON.stringify(payload) } })
  })
  const binding = await writeBinding(home.endpointsDir, { baseUrl: server.baseUrl }); payload = binding.payload
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir: home.homeDir })
  try {
    await assert.rejects(client.callTool({ name: 'trident_chat_read' }), error => {
      assert.equal(error.detail.rpcCode, -32001)
      for (const value of [payload.key, THREAD_A, payload.baseUrl, payload.directory, '/tmp/project']) assert.ok(!error.message.includes(value))
      return true
    })
  } finally { await client.close() }
  await assert.rejects(openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir: home.homeDir, bindingFile: path.join(binding.dir, 'absent.json') }), error => error.code === 'bad_request' && !error.message.includes(home.homeDir))
})

test('rejects binding whose key belongs to another endpoint before initialize or tools/call', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const keyA = 'valid-key-for-endpoint-aaa'
  const keyB = 'valid-key-for-endpoint-bbb'
  const server = mcpFixture()
  server.setEndpoint(keyA, { id: 'endpoint_aaa111', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  server.setEndpoint(keyB, { id: 'endpoint_bbb222', surface: 'codex', nativeId: THREAD_B, cwd: '/tmp/other' })

  // Binding claims endpoint_aaa111 / THREAD_A, but carries endpoint_bbb222's valid key
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_aaa111',
    baseUrl: server.baseUrl,
    key: keyB,
    nativeId: THREAD_A,
  })

  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => err.code === 'forbidden'
      && err.message.includes('凭据与绑定不符')
      && !err.message.includes(keyB),
  )
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/self').length, 1)
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/mcp').length, 0)

  // Also rejects when an already-open client's binding rotates to another endpoint's key before callTool
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_aaa111',
    baseUrl: server.baseUrl,
    key: keyA,
    nativeId: THREAD_A,
  })
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())

  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_aaa111',
    baseUrl: server.baseUrl,
    key: keyB,
    nativeId: THREAD_A,
  })
  await assert.rejects(
    client.callTool({ name: 'trident_chat_send', arguments: { text: 'must not send' } }),
    (err) => err.code === 'forbidden'
      && err.message.includes('凭据与绑定不符')
      && !err.message.includes(keyB),
  )
  assert.equal(server.requests.filter((r) => r.body?.method === 'tools/call').length, 0)
})

test('rejects when /self returns 403 or 401 with expired credential error and never sends tools/call', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const badKey = 'revoked-secret-key-403'
  const server = mcpFixture()
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_aaa111',
    baseUrl: server.baseUrl,
    key: badKey,
  })

  // Default mcpFixture returns 403 for unknown key
  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => err.code === 'forbidden'
      && err.message.includes('凭据已失效')
      && !err.message.includes(badKey),
  )

  // Explicit 401 on /self
  const server401 = mcpFixture((entry) => {
    if (entry.method === 'GET' && entry.url === '/api/desktop/self') {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
  })
  await assert.rejects(
    openDesktopMcp({ fetch: server401.fetch, threadId: THREAD_A, homeDir }),
    (err) => err.code === 'forbidden'
      && err.message.includes('凭据已失效')
      && !err.message.includes(badKey),
  )
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/mcp').length, 0)
  assert.equal(server401.requests.filter((r) => r.url === '/api/desktop/mcp').length, 0)
})

test('reports unreachable hub on /self network failure and retries on next call', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let networkDown = true
  const server = mcpFixture((entry) => {
    if (entry.method === 'GET' && entry.url === '/api/desktop/self' && networkDown) {
      throw new TypeError('connect ECONNREFUSED 127.0.0.1:4317')
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  await assert.rejects(
    openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir }),
    (err) => err.code === 'agent_unavailable' && err.message.includes('hub 暂时不可达'),
  )
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/mcp').length, 0)

  networkDown = false
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  const res = await client.callTool({ name: 'trident_chat_read', arguments: {} })
  assert.deepEqual(res, { content: [{ type: 'text', text: 'ok:trident_chat_read' }] })

  // Also retries after network failure during key rotation on an already-open client
  const rotatedKey = 'rotated-key-after-outage'
  server.setEndpoint(rotatedKey, { id: 'endpoint_aaa111', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl, key: rotatedKey })
  networkDown = true
  await assert.rejects(
    client.listTools(),
    (err) => err.code === 'agent_unavailable' && err.message.includes('hub 暂时不可达'),
  )
  networkDown = false
  const listed = await client.listTools()
  assert.equal(listed.tools.length, 2)
})

test('auto-discovery excludes stale invalid bindings and picks the single valid binding without duplicate error', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const staleKey = 'stale-expired-key-0001'
  const validKey = 'active-valid-key-0002'
  const server = mcpFixture()
  server.setExpectedKey(validKey, {
    id: 'endpoint_valid2',
    surface: 'codex',
    nativeId: THREAD_A,
    cwd: '/tmp/project',
  })

  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_stale1',
    baseUrl: server.baseUrl,
    key: staleKey,
    nativeId: THREAD_A,
  })
  await writeBinding(endpointsDir, {
    endpointId: 'endpoint_valid2',
    baseUrl: server.baseUrl,
    key: validKey,
    nativeId: THREAD_A,
  })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  const res = await client.callTool({ name: 'trident_chat_send', arguments: { text: 'hello' } })
  assert.deepEqual(res, { content: [{ type: 'text', text: 'ok:trident_chat_send' }] })
  const toolCalls = server.requests.filter((r) => r.body?.method === 'tools/call')
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].headers.authorization, `Bearer ${validKey}`)
})

test('caches /self verification across normal calls and re-initialization after RPC error', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  let dropCall = true
  const server = mcpFixture((entry) => {
    if (entry.body?.method === 'tools/call' && dropCall) {
      throw new TypeError('Connection closed')
    }
  })
  await writeBinding(endpointsDir, { baseUrl: server.baseUrl })

  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/self').length, 1)

  await assert.rejects(client.callTool({ name: 'trident_chat_send', arguments: { text: 'one' } }))
  dropCall = false
  await client.listTools()
  await client.callTool({ name: 'trident_chat_send', arguments: { text: 'two' } })

  assert.equal(server.requests.filter((r) => r.url === '/api/desktop/self').length, 1)
  assert.equal(server.requests.filter((r) => r.body?.method === 'initialize').length, 2)
})

test('auto-discovery re-verifies a cached binding when a newer valid binding appears', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const oldKey = 'old-cached-key-0001'
  const newKey = 'new-valid-key-0002'
  const server = mcpFixture()
  server.setExpectedKey(oldKey, { id: 'endpoint_old1', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  await writeBinding(endpointsDir, { endpointId: 'endpoint_old1', baseUrl: server.baseUrl, key: oldKey, nativeId: THREAD_A })
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  await client.callTool({ name: 'trident_chat_inbox', arguments: {} })
  // The old key is revoked and its directory stays behind; a fresh enrollment adds a second binding.
  server.setExpectedKey(newKey, { id: 'endpoint_new2', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  await writeBinding(endpointsDir, { endpointId: 'endpoint_new2', baseUrl: server.baseUrl, key: newKey, nativeId: THREAD_A })
  const res = await client.callTool({ name: 'trident_chat_send', arguments: { text: 'hello' } })
  assert.deepEqual(res, { content: [{ type: 'text', text: 'ok:trident_chat_send' }] })
  const lastCall = server.requests.filter((r) => r.body?.method === 'tools/call').at(-1)
  assert.equal(lastCall.headers.authorization, `Bearer ${newKey}`)
})

test('a key revoked after a cached verification is reported as an expired credential', async (t) => {
  const { homeDir, endpointsDir } = await makeHome(t)
  const key = 'revoked-later-key-0001'
  const server = mcpFixture()
  server.setExpectedKey(key, { id: 'endpoint_one1', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  await writeBinding(endpointsDir, { endpointId: 'endpoint_one1', baseUrl: server.baseUrl, key, nativeId: THREAD_A })
  const client = await openDesktopMcp({ fetch: server.fetch, threadId: THREAD_A, homeDir })
  t.after(() => client.close())
  await client.callTool({ name: 'trident_chat_inbox', arguments: {} })
  server.setExpectedKey('someone-else-key-0002', { id: 'endpoint_other', surface: 'codex', nativeId: THREAD_A, cwd: '/tmp/project' })
  await assert.rejects(client.callTool({ name: 'trident_chat_inbox', arguments: {} }), (error) => {
    assert.equal(error.code, 'forbidden')
    assert.match(error.message, /凭据已失效/)
    assert.ok(!error.message.includes(key))
    return true
  })
})

for (const transport of ['REST', 'MCP']) {
  test(`${transport} reads a large inbox in byte-bounded batches through the final ACK`, async t => {
    const { createDesktopStore, createDesktopMessenger } = await import('@trident/core')
    const { handleDesktopRoute } = await import('../packages/server/dist/desktop-http.js')
    const { Readable } = await import('node:stream')
    const { homeDir, dataDir } = await makeHome(t)
    const baseUrl = 'http://127.0.0.1:4317'
    const store = createDesktopStore(dataDir)
    const messenger = createDesktopMessenger({ store, repoRoot: homeDir, transport: { probe: assert.fail, deliver: assert.fail } })
    t.after(() => messenger.dispose())
    const enroll = nativeId => messenger.enroll({ surface: 'codex', nativeId, title: '批次', cwd: homeDir, hostId: 'local' }, baseUrl)
    const recipient = enroll(THREAD_A), sender = enroll(THREAD_B)
    const room = store.createRoom({ name: '大收件箱', members: [recipient.endpoint.id, sender.endpoint.id] })
    const ids = []
    for (let i = 0; i < 48; i++) {
      const body = i < 24 ? '汉'.repeat(16000) : '"\\'.repeat(8000)
      ids.push(store.send(sender.endpoint.id, { roomId: room.id, to: recipient.endpoint.id, requestId: String(i), body }).id)
    }
    const fetchRoute = async (url, init) => {
      const req = Object.assign(Readable.from(init.body ? [Buffer.from(init.body)] : []), {
        method: init.method, headers: Object.fromEntries(new Headers(init.headers)), socket: { localPort: 4317 },
      })
      let status, headers, response
      await handleDesktopRoute({ req, url: new URL(url), messenger, owner: false, signal: init.signal, res: {
        writeHead(code, values) { status = code; headers = values },
        end(body) {
          assert.ok(Buffer.byteLength(body) <= 900 * 1024, 'serialized wire response fits inbox budget')
          response = new Response(body || null, { status, headers })
        },
      } })
      return response
    }
    const client = transport === 'MCP' && await openDesktopMcp({ homeDir, dataDir, threadId: THREAD_A, fetch: fetchRoute })
    t.after(() => client && client.close())
    const request = (path, body) => fetchRoute(baseUrl + '/api/desktop/' + path, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + recipient.key },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    })
    const read = async () => {
      if (client) {
        const result = await client.callTool({ name: 'trident_chat_inbox', arguments: {} })
        assert.ok(!result.isError)
        if (result.content[1]) assert.match(result.content[1].text, /ACK/)
        return { messages: JSON.parse(result.content[0].text), more: result.content.length > 1 }
      }
      const response = await request('inbox')
      return { messages: await response.json(), more: response.headers.get('x-trident-inbox-more') === 'true' }
    }
    let count = 0, batches = 0
    while (count < ids.length) {
      const { messages, more } = await read()
      const batch = messages.map(message => message.id)
      assert.ok(batch.length > 0)
      assert.deepEqual(batch, ids.slice(count, count + batch.length))
      count += batch.length
      batches++
      assert.equal(more, count < ids.length)
      if (client) {
        const ack = await client.callTool({ name: 'trident_chat_ack', arguments: { ids: batch } })
        assert.ok(!ack.isError)
      } else assert.equal((await request('ack', { ids: batch })).status, 200)
    }
    assert.ok(batches > 1)
    assert.deepEqual(await read(), { messages: [], more: false })
  })
}
