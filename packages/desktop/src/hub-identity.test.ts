import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { probeHubIdentity } from './hub-identity.js'

const token = 'tok_desktop_identity_test'
const testOptions = { timeout: 5000 }

function proofFor(url: URL): string {
  return createHmac('sha256', token).update('trident-identity-v1:' + url.searchParams.get('nonce')).digest('hex')
}

async function listen(t: TestContext, respond: RequestListener) {
  const server = createServer(respond)
  t.after(async () => {
    if (!server.listening) return
    const closed = once(server, 'close', { signal: AbortSignal.timeout(1500) })
    server.close()
    server.closeAllConnections()
    await closed
  })
  const ready = once(server, 'listening', { signal: AbortSignal.timeout(1500) })
  server.listen({ host: '127.0.0.1', port: 0, signal: t.signal })
  try {
    await ready
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error
    t.skip('sandbox does not permit listening on 127.0.0.1')
    return null
  }
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

test('hub identity authenticates ping only after a fresh challenge succeeds', testOptions, async t => {
  const requests: { url: URL; auth?: string }[] = []
  const port = await listen(t, (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    requests.push({ url, auth: req.headers.authorization })
    if (url.pathname === '/api/identity') {
      res.end(JSON.stringify({ proof: proofFor(url) }))
    } else {
      res.end(JSON.stringify({ ok: true, version: 'test', protocolVersion: 2 }))
    }
  })
  if (port === null) return
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await probeHubIdentity(port, token, AbortSignal.timeout(1500)), {
      kind: 'hub', url: `http://127.0.0.1:${port}/?token=${token}`,
    })
  }
  assert.deepEqual(requests.map(({ url, auth }) => [url.pathname, auth]), [
    ['/api/identity', undefined], ['/api/ping', `Bearer ${token}`],
    ['/api/identity', undefined], ['/api/ping', `Bearer ${token}`],
  ])
  const nonces = [requests[0].url, requests[2].url].map(url => {
    assert.deepEqual([...url.searchParams.keys()], ['nonce'])
    const nonce = url.searchParams.get('nonce')!
    assert.match(nonce, /^[0-9a-f]{64}$/u)
    return nonce
  })
  assert.notEqual(nonces[0], nonces[1])
})

const wrongProof = { proof: '0'.repeat(64) }
const failures: Record<string, {
  http: RequestListener
  fetch: (signal: AbortSignal) => Response | Promise<Response>
}> = {
  'wrong proof': {
    http: (_req, res) => res.end(JSON.stringify(wrongProof)),
    fetch: () => Response.json(wrongProof),
  },
  'missing route': {
    http: (_req, res) => res.writeHead(404).end(),
    fetch: () => new Response(null, { status: 404 }),
  },
  'redirect': {
    http: (_req, res) => res.writeHead(302, { location: '/other' }).end(),
    fetch: () => Response.redirect('http://127.0.0.1:4317/other', 302),
  },
  'connection loss': {
    http: req => req.socket.destroy(),
    fetch: () => Promise.reject(new TypeError('fetch failed')),
  },
  'timeout': {
    http: (_req, res) => res.write('{"proof":"'),
    fetch: signal => delay(1500, Response.json(wrongProof), { signal }),
  },
}

test('hub identity rejects a replayed proof before a second authenticated request', testOptions, async t => {
  let firstProof: string | undefined
  const requests: Array<[string, string | null]> = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    requests.push([url.pathname, new Headers(init.headers).get('authorization')])
    if (url.pathname === '/api/identity') {
      firstProof ??= proofFor(url)
      return Response.json({ proof: firstProof })
    }
    return Response.json({ ok: true, version: 'test', protocolVersion: 2 })
  })

  const signal = AbortSignal.timeout(1500)
  assert.equal((await probeHubIdentity(4317, token, signal)).kind, 'hub')
  assert.deepEqual(await probeHubIdentity(4317, token, signal), { kind: 'foreign' })
  assert.deepEqual(requests, [
    ['/api/identity', null], ['/api/ping', `Bearer ${token}`], ['/api/identity', null],
  ])
})

for (const [name, scenario] of Object.entries(failures)) {
  const expectedKind = name === 'timeout' ? 'unconfirmed' : 'foreign'
  test(`hub identity handles ${name} at the fetch boundary`, testOptions, async t => {
    const requests: Request[] = []
    t.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
      const request = new Request(input, init)
      requests.push(request)
      return scenario.fetch(request.signal)
    })
    const signal = AbortSignal.timeout(name === 'timeout' ? 50 : 1500)
    assert.deepEqual(await probeHubIdentity(4317, token, signal), { kind: expectedKind })
    assert.equal(requests.length, 1)
    assert.match(requests[0].url, /^http:\/\/127\.0\.0\.1:4317\/api\/identity\?nonce=[0-9a-f]{64}$/u)
    assert.equal(requests[0].headers.has('authorization'), false)
    assert.equal(requests[0].redirect, 'error')
    if (name === 'timeout') assert.ok(requests[0].signal.aborted)
  })

  test(`hub identity treats ${name} as ${expectedKind} without disclosing the bearer`, testOptions, async t => {
    const requests: { path?: string; auth?: string }[] = []
    const port = await listen(t, (req, res) => {
      requests.push({ path: req.url, auth: req.headers.authorization })
      scenario.http(req, res)
    })
    if (port === null) return
    const signal = AbortSignal.timeout(name === 'timeout' ? 500 : 1500)
    assert.deepEqual(await probeHubIdentity(port, token, signal), { kind: expectedKind })
    assert.equal(requests.length, 1)
    assert.match(requests[0].path!, /^\/api\/identity\?nonce=[0-9a-f]{64}$/u)
    assert.equal(requests[0].auth, undefined)
  })
}

test('hub identity stops after a missing ping route or invalid ping reply', testOptions, async t => {
  const paths: string[] = []
  const replies = [new Response(null, { status: 404 }), Response.json({ ok: true, version: 'test' })]
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    paths.push(url.pathname)
    return url.pathname === '/api/identity' ? Response.json({ proof: proofFor(url) }) : replies.shift()
  })
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await probeHubIdentity(4317, token, AbortSignal.timeout(1500)), { kind: 'foreign' })
  }
  assert.deepEqual(paths, ['/api/identity', '/api/ping', '/api/identity', '/api/ping'])
})

for (const stage of ['/api/identity', '/api/ping']) {
  for (const name of ['AbortError', 'TimeoutError']) {
    test(`hub identity returns unconfirmed after ${name} from ${stage}`, testOptions, async t => {
      const requests: Array<[string, string | null]> = []
      t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
        const url = new URL(input)
        requests.push([url.pathname, new Headers(init.headers).get('authorization')])
        if (url.pathname === stage) throw new DOMException('probe interrupted', name)
        return Response.json({ proof: proofFor(url) })
      })

      const signal = AbortSignal.timeout(1500)
      assert.deepEqual(await probeHubIdentity(4317, token, signal), { kind: 'unconfirmed' })
      assert.equal(signal.aborted, false)
      const expected: Array<[string, string | null]> = [['/api/identity', null]]
      if (stage === '/api/ping') expected.push(['/api/ping', `Bearer ${token}`])
      assert.deepEqual(requests, expected)
    })
  }
}
