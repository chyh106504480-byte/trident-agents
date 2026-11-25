import assert from 'node:assert/strict'
import './desktop-tools.test.js'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { ClientRequest, IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { TridentError } from '@trident/protocol'
import type { QuotaHold, QuotaUsage } from '@trident/protocol'
import { createBridgeServer } from './bin.js'
import { buildTranscriptSearchPath, HubClient, parseLeadTaskId, withOneShotSession } from './client.js'
import type { RequestTransport } from './client.js'

type FakeRequest = {
  body: string
  caller: string | undefined
  method: string
  path: string
}

type FakeReply = (status: number, body?: string) => void

const listen = async (
  handler: Parameters<typeof createServer>[1],
): Promise<{ close: () => Promise<void>; url: string }> => {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

const listenDenied = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 'EPERM'

const fakeHub = (handler: (request: FakeRequest, reply: FakeReply) => void): RequestTransport =>
  (url, options, onResponse) => {
    const emitter = new EventEmitter()
    const chunks: string[] = []
    let destroyed = false
    const request = Object.assign(emitter, {
      write(chunk: string | Buffer) {
        chunks.push(chunk.toString())
        return true
      },
      end() {
        const caller = options.headers === undefined || Array.isArray(options.headers)
          ? undefined
          : Reflect.get(options.headers, 'x-trident-caller')
        queueMicrotask(() => handler({
          body: chunks.join(''),
          caller: typeof caller === 'string' ? caller : undefined,
          method: options.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
        }, (status, body = '') => {
          if (destroyed) return
          const stream = new PassThrough()
          const response = stream as unknown as IncomingMessage
          response.statusCode = status
          onResponse(response)
          stream.end(body)
        }))
        return request
      },
      destroy(error?: Error) {
        if (destroyed) return request
        destroyed = true
        queueMicrotask(() => emitter.emit('error', error ?? new Error('destroyed')))
        return request
      },
    })
    return request as unknown as ClientRequest
  }

describe('buildTranscriptSearchPath', () => {
  it('encodes query, agent, limit and offset', () => {
    assert.equal(
      buildTranscriptSearchPath({
        query: '  中文 空格 & #  ', agentId: 'codex & #', limit: 17, offset: 23,
      }),
      '/api/search?q=%E4%B8%AD%E6%96%87+%E7%A9%BA%E6%A0%BC+%26+%23&agent=codex+%26+%23&limit=17&offset=23',
    )
  })

  it('omits agent and uses MCP paging defaults when they are not provided', () => {
    assert.equal(
      buildTranscriptSearchPath({ query: '跨会话' }),
      '/api/search?q=%E8%B7%A8%E4%BC%9A%E8%AF%9D&limit=20&offset=0',
    )
  })

  it('rejects a query shorter than two characters after trimming', () => {
    assert.throws(
      () => buildTranscriptSearchPath({ query: ' x ' }),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && error.message === 'query must contain at least 2 characters',
    )
  })
})

describe('HubClient', () => {
  it('always sends a caller identity', async () => {
    const previous = process.env.TRIDENT_CALLER
    try {
      delete process.env.TRIDENT_CALLER
      const callers: string[] = []
      const transport = fakeHub((req, reply) => {
        callers.push(req.caller ?? '')
        reply(200, '{}')
      })
      await new HubClient({ token: 'test', requestTransport: transport }).request('GET', '/health')
      process.env.TRIDENT_CALLER = 'dsh'
      await new HubClient({ token: 'test', requestTransport: transport }).request('GET', '/health')
      await new HubClient({ token: 'test', caller: 'codex', requestTransport: transport }).request('GET', '/health')
      process.env.TRIDENT_CALLER = ''
      await new HubClient({ token: 'test', requestTransport: transport }).request('GET', '/health')
      process.env.TRIDENT_CALLER = '  '
      await new HubClient({ token: 'test', requestTransport: transport }).request('GET', '/health')
      process.env.TRIDENT_CALLER = 'dsh'
      await new HubClient({ token: 'test', caller: '', requestTransport: transport }).request('GET', '/health')
      assert.deepEqual(callers, ['unregistered', 'dsh', 'codex', 'unregistered', 'unregistered', 'unregistered'])
    } finally {
      if (previous === undefined) delete process.env.TRIDENT_CALLER
      else process.env.TRIDENT_CALLER = previous
    }
  })

  it('preserves forbidden responses from the hub', async () => {
    const hub = new HubClient({
      token: 'test',
      requestTransport: fakeHub((_req, reply) => reply(403, JSON.stringify({
        error: { code: 'forbidden', message: '访客只能读' },
      }))),
    })
    await assert.rejects(
      hub.request('POST', '/api/sessions', {}),
      (error: unknown) => error instanceof TridentError && error.code === 'forbidden',
    )
  })

  it('waits for delayed response headers without using fetch', async (context) => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (() => {
      const error = new TypeError('fetch failed')
      Object.assign(error, { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })
      throw error
    }) as typeof fetch
    let fake: Awaited<ReturnType<typeof listen>> | undefined
    try {
      try {
        fake = await listen((req, res) => {
          req.resume()
          req.once('end', () => setTimeout(() => {
            res.setHeader('Content-Type', 'application/json')
            res.end('{"ok":true}')
          }, 150))
        })
      } catch (error) {
        if (!listenDenied(error)) throw error
        context.skip('sandbox does not permit listening on 127.0.0.1')
        return
      }
      const result = await new HubClient({ baseUrl: fake.url, token: 'test' })
        .request<{ ok: boolean }>('GET', '/slow', undefined, 500)
      assert.deepEqual(result, { ok: true })
    } finally {
      globalThis.fetch = originalFetch
      if (fake) await fake.close()
    }
  })

  it('reports its own deadline as timeout', async () => {
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: fakeHub(() => {}),
    })
    await assert.rejects(
      hub.request('GET', '/slow', undefined, 25),
      (error: unknown) => error instanceof TridentError
        && error.code === 'timeout'
        && error.message.includes('25 ms'),
    )
  })

  it('keeps connection refusal distinct from other request failures', async (context) => {
    let fake: Awaited<ReturnType<typeof listen>>
    try {
      fake = await listen((_req, res) => res.end('{}'))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    const url = fake.url
    await fake.close()
    await assert.rejects(
      new HubClient({ baseUrl: url, token: 'test' }).request('GET', '/health'),
      (error: unknown) => error instanceof TridentError
        && error.code === 'agent_unavailable'
        && error.message.includes('Start it with `npm start`'),
    )
  })

  it('does not describe a non-connection transport failure as an unreachable hub', async () => {
    const base = fakeHub((_req, _reply) => {})
    const transport: RequestTransport = (url, options, onResponse) => {
      const request = base(url, options, onResponse)
      queueMicrotask(() => {
        const error = Object.assign(new Error('socket reset after connecting'), { code: 'ECONNRESET' })
        request.emit('error', error)
      })
      return request
    }
    await assert.rejects(
      new HubClient({ baseUrl: 'http://fake.test', token: 'test', requestTransport: transport })
        .request('GET', '/health'),
      (error: unknown) => error instanceof TridentError
        && error.code === 'internal'
        && !error.message.includes('not reachable'),
    )
  })

  it('keeps timeout classification when the response stream reports the abort first', async () => {
    let response: PassThrough | undefined
    const transport: RequestTransport = (_url, _options, onResponse) => {
      const request = new EventEmitter() as ClientRequest
      Object.assign(request, {
        write: () => true,
        end: () => {
          response = new PassThrough()
          const incoming = response as unknown as IncomingMessage
          incoming.statusCode = 200
          onResponse(incoming)
          response.write('{')
          return request
        },
        destroy: (error?: Error) => {
          response?.emit('aborted')
          queueMicrotask(() => request.emit('error', error))
          return request
        },
      })
      return request
    }
    await assert.rejects(
      new HubClient({ baseUrl: 'http://fake.test', token: 'test', requestTransport: transport })
        .request('GET', '/slow-body', undefined, 25),
      (error: unknown) => error instanceof TridentError && error.code === 'timeout',
    )
  })

  it('archives a successful one-shot session without cancelling it', async () => {
    const calls: string[] = []
    let patchBody = ''
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_test","tags":["ask"]}')
      } else if (req.method === 'PATCH') {
        patchBody = req.body
        reply(200, '{}')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const result = await withOneShotSession(hub, { agentId: 'codex' }, false, async () => 'ok')
    assert.equal(result.value, 'ok')
    assert.deepEqual(calls, [
      'POST /api/sessions',
      'POST /api/sessions/ses_test/close',
      'PATCH /api/sessions/ses_test',
    ])
    assert.deepEqual(JSON.parse(patchBody), { tags: ['ask', 'archived'] })
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('does not cancel or archive a kept one-shot session after failure', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      reply(200, '{"id":"ses_kept"}')
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const failure = new TridentError('adapter_failed', 'failed')
    await assert.rejects(
      withOneShotSession(hub, { agentId: 'codex' }, true, async () => { throw failure }),
      (error: unknown) => error === failure,
    )
    assert.deepEqual(calls, ['POST /api/sessions'])
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('waits for turn.end after cancellation before archiving the session', async () => {
    const calls: string[] = []
    let eventReads = 0
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_test","tags":["ask"]}')
      } else if (req.path.startsWith('/api/sessions/ses_test/events?')) {
        eventReads += 1
        const end = eventReads >= 3
          ? ',{"kind":"turn.end","promptId":"prm_1","seq":3}'
          : ''
        reply(200, `[{"kind":"turn.start","promptId":"prm_1","seq":2}${end}]`)
      } else if (req.path === '/api/sessions/ses_test/prompt') {
        // Keep the response pending until the client-side deadline fires.
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    await assert.rejects(
      withOneShotSession(
        hub,
        { agentId: 'codex' },
        false,
        (id) => hub.request('POST', `/api/sessions/${id}/prompt`, { wait: true }, 10),
        undefined,
        { timeoutMs: 100, pollIntervalMs: 1 },
      ),
      (error: unknown) => error instanceof TridentError && error.code === 'timeout',
    )
    assert.equal(eventReads, 3)
    const cancel = 'POST /api/sessions/ses_test/cancel'
    const firstPoll = calls.indexOf('GET /api/sessions/ses_test/events?since=2')
    const lastPoll = calls.lastIndexOf('GET /api/sessions/ses_test/events?since=2')
    const closed = calls.indexOf('POST /api/sessions/ses_test/close')
    const patched = calls.indexOf('PATCH /api/sessions/ses_test')
    assert.equal(calls.filter((call) => call === cancel).length, 1)
    assert.ok(calls.indexOf(cancel) < firstPoll)
    assert.ok(closed > calls.indexOf(cancel))
    assert.ok(patched > calls.indexOf(cancel))
    assert.ok(closed > lastPoll)
    assert.ok(patched > lastPoll)
    assert.ok(closed < patched)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('retains the session when turn.end does not arrive before cleanup times out', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_retained"}')
      } else if (req.path.includes('/events?')) {
        reply(200, '[{"kind":"turn.start","promptId":"prm_1","seq":2}]')
      } else if (req.path.endsWith('/prompt')) {
        // Keep the response pending until the client-side deadline fires.
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    await assert.rejects(
      withOneShotSession(
        hub,
        { agentId: 'codex' },
        false,
        (id) => hub.request('POST', `/api/sessions/${id}/prompt`, { wait: true }, 10),
        undefined,
        { timeoutMs: 20, pollIntervalMs: 1 },
      ),
      (error: unknown) => error instanceof TridentError
        && error.code === 'timeout'
        && error.message.includes('ses_retained')
        && error.message.includes('trident_close'),
    )
    assert.equal(calls.includes('POST /api/sessions/ses_retained/cancel'), true)
    assert.equal(calls.includes('POST /api/sessions/ses_retained/close'), false)
    assert.equal(calls.some((call) => call.startsWith('PATCH ')), false)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('archives without cancelling when the prompt was never accepted', async () => {
    const calls: string[] = []
    let patchBody = ''
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_rejected"}')
      } else if (req.path.includes('/events?')) {
        reply(200, '[]')
      } else if (req.method === 'PATCH') {
        patchBody = req.body
        reply(200, '{}')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const failure = new TridentError('bad_request', 'prompt rejected')
    await assert.rejects(
      withOneShotSession(hub, { agentId: 'codex' }, false, async () => { throw failure }),
      (error: unknown) => error === failure,
    )
    assert.equal(calls.some((call) => call.endsWith('/cancel')), false)
    assert.equal(calls.includes('POST /api/sessions/ses_rejected/close'), true)
    assert.equal(calls.includes('PATCH /api/sessions/ses_rejected'), true)
    assert.deepEqual(JSON.parse(patchBody), { tags: ['archived'] })
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('archives without cancelling when the matching turn.end already exists', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_ended"}')
      } else if (req.path.includes('/events?')) {
        reply(200, '[{"kind":"turn.start","promptId":"prm_1","seq":2},' +
          '{"kind":"turn.end","promptId":"prm_1","seq":3}]')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const failure = new TridentError('adapter_failed', 'turn failed')
    await assert.rejects(
      withOneShotSession(hub, { agentId: 'codex' }, false, async () => { throw failure }),
      (error: unknown) => error === failure,
    )
    assert.equal(calls.some((call) => call.endsWith('/cancel')), false)
    assert.equal(calls.includes('POST /api/sessions/ses_ended/close'), true)
    assert.equal(calls.includes('PATCH /api/sessions/ses_ended'), true)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('still archives when closing the session fails', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_close_fail","tags":["ask"]}')
      } else if (req.path.endsWith('/close')) {
        reply(500, '{}')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const result = await withOneShotSession(hub, { agentId: 'codex' }, false, async () => 'ok')
    assert.equal(result.value, 'ok')
    assert.equal(calls.includes('PATCH /api/sessions/ses_close_fail'), true)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('keeps the original result when tagging the session fails', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_patch_fail"}')
      } else if (req.method === 'PATCH') {
        reply(500, '{}')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const result = await withOneShotSession(hub, { agentId: 'codex' }, false, async () => 'ok')
    assert.equal(result.value, 'ok')
    assert.equal(calls.includes('PATCH /api/sessions/ses_patch_fail'), true)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })

  it('keeps the original error when tagging the session fails', async () => {
    const calls: string[] = []
    const transport = fakeHub((req, reply) => {
      calls.push(`${req.method} ${req.path}`)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, '{"id":"ses_patch_fail"}')
      } else if (req.method === 'PATCH') {
        reply(500, '{}')
      } else if (req.path.includes('/events?')) {
        reply(200, '[]')
      } else {
        reply(204)
      }
    })
    const hub = new HubClient({
      baseUrl: 'http://fake.test', token: 'test', requestTransport: transport,
    })
    const failure = new TridentError('adapter_failed', 'turn failed')
    await assert.rejects(
      withOneShotSession(hub, { agentId: 'codex' }, false, async () => { throw failure }),
      (error: unknown) => error === failure,
    )
    assert.equal(calls.includes('PATCH /api/sessions/ses_patch_fail'), true)
    assert.equal(calls.some((call) => call.startsWith('DELETE ')), false)
  })
})

describe('parseLeadTaskId', () => {
  it('reads an absent variable as an ordinary bridge', () => {
    assert.equal(parseLeadTaskId(undefined), null)
  })

  it('accepts a well-formed task id and trims surrounding whitespace', () => {
    assert.equal(parseLeadTaskId('  tsk_0123456789ab  '), 'tsk_0123456789ab')
  })

  it('refuses blank or malformed values instead of downgrading to ordinary mode', () => {
    for (const raw of ['', '   ', 'tsk_123', 'tsk_0123456789AB', 'ses_0123456789ab', 'tsk_0123456789abc', 'nope']) {
      assert.throws(
        () => parseLeadTaskId(raw),
        (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
      )
    }
  })
})

describe('lead task scope', () => {
  const leadId = 'tsk_0000000000aa'
  const childId = 'tsk_0000000000bb'
  const otherId = 'tsk_0000000000cc'
  const project = '/project'

  const json = (fields: Record<string, unknown>): string => JSON.stringify(fields)

  const leadClient = (transport: RequestTransport, boundLead: string | null = leadId): HubClient =>
    new HubClient({ baseUrl: 'http://fake.test', token: 'test', leadTaskId: boundLead, requestTransport: transport })

  const leadReply = (req: FakeRequest, reply: FakeReply): boolean => {
    if (req.path === `/api/tasks/${leadId}`) {
      reply(200, json({ id: leadId, project, mode: 'lead' }))
      return true
    }
    return false
  }

  it('forces a lead assign onto a solo sub-task of this lead', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (leadReply(req, reply)) return
      if (req.method === 'POST' && req.path === '/api/tasks') {
        reply(201, json({ id: childId }))
        return
      }
      reply(500, '{}')
    })
    await leadClient(transport).assignTask({ project, title: 't', brief: 'b', files: ['a.ts'] })
    const post = seen.find((req) => req.method === 'POST')
    assert.ok(post)
    assert.deepEqual(JSON.parse(post.body), {
      project, title: 't', brief: 'b', files: ['a.ts'], mode: 'solo', parentTaskId: leadId,
    })
    assert.deepEqual(seen.filter((req) => req.method === 'GET').map((req) => req.path), [`/api/tasks/${leadId}`])
  })

  it('refuses a lead assign that overrides mode or parent, before any request', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => { seen.push(req); reply(500, '{}') })
    const client = leadClient(transport)
    await assert.rejects(
      client.assignTask({ project, title: 't', brief: 'b', files: ['a.ts'], mode: 'lead' }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await assert.rejects(
      client.assignTask({ project, title: 't', brief: 'b', files: ['a.ts'], parentTaskId: otherId }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.deepEqual(seen, [])
  })

  it('refuses a lead assign to another project before any write', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (leadReply(req, reply)) return
      reply(201, json({ id: childId }))
    })
    await assert.rejects(
      leadClient(transport).assignTask({ project: '/elsewhere', title: 't', brief: 'b', files: ['a.ts'] }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.deepEqual(seen.map((req) => `${req.method} ${req.path}`), [`GET /api/tasks/${leadId}`])
  })

  it('forces the lead parent on list and refuses another parent', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => { seen.push(req); reply(200, '[]') })
    const client = leadClient(transport)
    await client.listTasks({ project })
    assert.equal(seen[0]?.path, `/api/tasks?project=%2Fproject&parent=${leadId}`)
    await assert.rejects(
      client.listTasks({ parent: otherId }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(seen.length, 1)
  })

  it('defaults an ordinary list to top-level and honours an explicit parent', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => { seen.push(req); reply(200, '[]') })
    const client = leadClient(transport, null)
    await client.listTasks({})
    await client.listTasks({ parent: otherId })
    assert.equal(seen[0]?.path, '/api/tasks?parent=none')
    assert.equal(seen[1]?.path, `/api/tasks?parent=${otherId}`)
  })

  it('refuses a task outside the lead before touching report, diff, wait or decision', async () => {
    for (const record of [
      { id: childId, project, parentTaskId: null },
      { id: childId, project: '/elsewhere', parentTaskId: leadId },
    ]) {
      const seen: FakeRequest[] = []
      const transport = fakeHub((req, reply) => {
        seen.push(req)
        if (leadReply(req, reply)) return
        if (req.path === `/api/tasks/${childId}`) {
          reply(200, json(record))
          return
        }
        reply(200, '{}')
      })
      const client = leadClient(transport)
      await assert.rejects(client.taskReport(childId), (e: unknown) => e instanceof TridentError && e.code === 'forbidden')
      await assert.rejects(client.taskDiff(childId), (e: unknown) => e instanceof TridentError && e.code === 'forbidden')
      await assert.rejects(
        client.decideTask(childId, { action: 'reject' }),
        (e: unknown) => e instanceof TridentError && e.code === 'forbidden',
      )
      await assert.rejects(
        client.taskStatus(childId, { wait: true, timeoutMs: 10 }),
        (e: unknown) => e instanceof TridentError && e.code === 'forbidden',
      )
      assert.equal(seen.some((req) => req.method !== 'GET'), false)
      assert.equal(
        seen.some((req) => /\/report|\/diff|\/wait|\/decision/u.test(req.path)),
        false,
      )
    }
  })

  it('checks the parent and project before a decision mutates the task', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (leadReply(req, reply)) return
      if (req.path === `/api/tasks/${childId}`) {
        reply(200, json({ id: childId, project, parentTaskId: leadId }))
        return
      }
      if (req.method === 'POST' && req.path.endsWith('/decision')) {
        reply(200, json({ id: childId }))
        return
      }
      reply(200, '{}')
    })
    await leadClient(transport).decideTask(childId, { action: 'accept' })
    assert.deepEqual(seen.map((req) => `${req.method} ${req.path}`), [
      `GET /api/tasks/${leadId}`,
      `GET /api/tasks/${childId}`,
      `POST /api/tasks/${childId}/decision`,
    ])
  })

  it('reads report and diff only after the lead scope is proven', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (leadReply(req, reply)) return
      if (req.path === `/api/tasks/${childId}`) {
        reply(200, json({ id: childId, project, parentTaskId: leadId }))
        return
      }
      if (req.path.endsWith('/report')) { reply(200, '# report\n'); return }
      if (req.path.endsWith('/diff')) { reply(200, 'diff --git a/a b/a\n'); return }
      reply(200, '')
    })
    const client = leadClient(transport)
    assert.equal(await client.taskReport(childId), '# report\n')
    assert.equal(await client.taskDiff(childId), 'diff --git a/a b/a\n')
    assert.equal(
      seen.some((req) => /\/wait|\/decision|\/api\/tasks$/u.test(req.path)),
      false,
    )
  })

  it('never waits for a lead status and explains the hub resumes the lead', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (leadReply(req, reply)) return
      if (req.path === `/api/tasks/${childId}`) {
        reply(200, json({ id: childId, project, parentTaskId: leadId }))
        return
      }
      if (req.path.endsWith('/report')) { reply(200, '# report\n'); return }
      reply(200, '')
    })
    const text = await leadClient(transport).taskStatus(childId, { wait: true, timeoutMs: 123 })
    assert.equal(seen.some((req) => req.path.includes('/wait')), false)
    assert.match(text, /lead 模式不等待/u)
    assert.match(text, /# report/u)
  })

  it('lets an ordinary status wait and then reads the report', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (req.path.includes('/wait')) { reply(200, '{"timedOut":true}'); return }
      reply(200, '# ordinary report\n')
    })
    const text = await leadClient(transport, null).taskStatus(childId, { wait: true, timeoutMs: 55 })
    assert.equal(seen[0]?.path, `/api/tasks/${childId}/wait?timeoutMs=55`)
    assert.equal(seen[1]?.path, `/api/tasks/${childId}/report`)
    assert.match(text, /等到超时/u)
    assert.match(text, /# ordinary report/u)
  })

  it('refuses to work in lead mode when the bound task is not a lead', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      reply(200, json({ id: leadId, project, mode: 'solo' }))
    })
    await assert.rejects(
      leadClient(transport).taskReport(childId),
      (error: unknown) => error instanceof TridentError && error.code === 'forbidden',
    )
    assert.deepEqual(seen.map((req) => req.path), [`/api/tasks/${leadId}`])
  })
})

describe('bridge entry', () => {
  const leadId = 'tsk_0000000000aa'
  const childId = 'tsk_0000000000bb'
  const project = '/project'
  const leadTools = [
    'trident_org', 'trident_task_assign', 'trident_task_decide', 'trident_task_diff',
    'trident_task_list', 'trident_task_report', 'trident_task_status',
  ]

  const connectBridge = async (
    hub: HubClient,
    leadTaskId: string | null,
  ): Promise<{ client: Client; close: () => Promise<void> }> => {
    const server = createBridgeServer({ hub, leadTaskId })
    const client = new Client({ name: 'trident-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
    return {
      client,
      close: async () => {
        await client.close()
        await server.close()
      },
    }
  }

  const json = (fields: Record<string, unknown>): string => JSON.stringify(fields)

  const resultText = (result: unknown): string => {
    const content = (result as { content?: { type: string; text?: string }[] }).content ?? []
    return content
      .filter((item) => item.type === 'text')
      .map((item) => item.text ?? '')
      .join('\n')
  }

  it('round trips quota usage through the ordinary MCP tool without a model call', { timeout: 10_000 }, async () => {
    const snapshot: QuotaUsage = { agentId: 'agy & #', checkedAt: 123, groups: [{ name: 'Gemini 4 Argon',
      models: ['gemini-4-argon'], buckets: [{ id: 'weekly', window: 'weekly', remainingFraction: 0.45, resetsAt: 456, disabled: false }] }] }
    const seen: FakeRequest[] = []
    const hub = new HubClient({ token: 'test', caller: 'codex', requestTransport: fakeHub((req, reply) => {
      seen.push(req)
      reply(200, JSON.stringify([snapshot]))
    }) })
    const bridge = await connectBridge(hub, null)
    try {
      const { tools } = await bridge.client.listTools()
      const tool = tools.find((item) => item.name === 'trident_quota_usage')
      assert.ok(tool)
      assert.match(tool.description ?? '', /剩余比例和重置时间/u)
      assert.match(tool.description ?? '', /不花 token/u)
      const call = (args: Record<string, unknown>) => bridge.client.callTool({
        name: 'trident_quota_usage', arguments: args,
      }, undefined, { timeout: 5_000 })
      assert.deepEqual(JSON.parse(resultText(await call({}))), [snapshot])
      assert.equal(seen.at(-1)?.path, '/api/quota-usage')
      assert.deepEqual(JSON.parse(resultText(await call({ agentId: snapshot.agentId, refresh: true }))), [snapshot])
      assert.equal(seen.at(-1)?.path, '/api/quota-usage?agentId=agy+%26+%23&refresh=1')
      await call({ refresh: false })
      assert.equal(seen.at(-1)?.path, '/api/quota-usage')
      assert.ok(seen.every((req) => req.method === 'GET' && req.caller === 'codex' && req.body === ''))
    } finally { await bridge.close() }
  })

  it('lists and clears quota holds through the ordinary MCP tool', { timeout: 10_000 }, async () => {
    const hold: QuotaHold = {
      agentId: 'dsh & #', model: null, kind: 'balance', until: 2_000, setAt: 1_000,
      source: 'backoff', reason: 'Insufficient Balance', taskId: childId, strikes: 1,
    }
    const seen: FakeRequest[] = []
    let holds = [hold]
    let forbidden = false
    const hub = new HubClient({ token: 'test', caller: 'codex', requestTransport: fakeHub((req, reply) => {
      seen.push(req)
      if (req.method === 'DELETE') {
        if (forbidden) {
          reply(403, json({ error: { code: 'forbidden', message: '无指挥权限' } }))
          return
        }
        holds = []
        reply(204)
      } else reply(200, JSON.stringify(holds))
    }) })
    const bridge = await connectBridge(hub, null)
    try {
      const { tools } = await bridge.client.listTools()
      const tool = tools.find((item) => item.name === 'trident_quota_holds')
      assert.ok(tool)
      assert.match(tool.description ?? '', /账号级/u)
      assert.match(tool.description ?? '', /充值/u)
      const call = (args: Record<string, unknown>) => bridge.client.callTool({
        name: 'trident_quota_holds', arguments: args,
      }, undefined, { timeout: 5_000 })
      assert.deepEqual(JSON.parse(resultText(await call({}))), [hold])
      assert.equal(seen.at(-1)?.path, '/api/quota-holds')
      assert.deepEqual(JSON.parse(resultText(await call({ agentId: hold.agentId, clear: false }))), [hold])
      assert.equal(seen.at(-1)?.path, '/api/quota-holds?agentId=dsh+%26+%23')
      const before = seen.length
      for (const args of [{ clear: true }, { clear: true, agentId: ' ' }]) {
        const invalid = await call(args)
        assert.equal((invalid as { isError?: boolean }).isError, true)
        assert.match(resultText(invalid), /\[bad_request\]/u)
      }
      assert.equal(seen.length, before)
      const cleared = await call({ agentId: hold.agentId, clear: true })
      assert.deepEqual(JSON.parse(resultText(cleared)), [])
      assert.deepEqual(seen.slice(-2).map((req) => [req.method, req.path]), [
        ['DELETE', '/api/quota-holds/dsh%20%26%20%23'],
        ['GET', '/api/quota-holds?agentId=dsh+%26+%23'],
      ])
      assert.ok(seen.every((req) => req.caller === 'codex' && req.body === ''))
      await call({ agentId: 'agy', clear: true, model: 'gemini-4-argon' })
      assert.equal(seen.at(-2)?.path, '/api/quota-holds/agy?model=gemini-4-argon')
      await call({ agentId: 'agy', clear: true, model: null })
      assert.equal(seen.at(-2)?.path, '/api/quota-holds/agy?model=')
      forbidden = true
      const failed = await call({ agentId: hold.agentId, clear: true })
      assert.equal((failed as { isError?: boolean }).isError, true)
      assert.match(resultText(failed), /\[forbidden\]/u)
      assert.equal(seen.at(-1)?.method, 'DELETE')
    } finally { await bridge.close() }
  })

  it('forwards rebase through the MCP decision tool and preserves conflict files', { timeout: 10_000 }, async () => {
    const seen: FakeRequest[] = []
    let conflict = false
    const hub = new HubClient({ token: 'test', requestTransport: fakeHub((req, reply) => {
      seen.push(req)
      if (conflict) {
        reply(409, json({ error: { code: 'conflict', message: '补丁冲突', detail: { files: ['src/a.ts'] } } }))
      } else reply(200, json({ id: childId, project, mode: 'solo', attention: null }))
    }) })
    const bridge = await connectBridge(hub, null)
    try {
      const listed = await bridge.client.listTools()
      const tool = listed.tools.find((entry) => entry.name === 'trident_task_decide')!
      assert.equal((tool.inputSchema.properties?.rebase as { type: string }).type, 'boolean')
      const result = await bridge.client.callTool({ name: 'trident_task_decide', arguments: {
        taskId: childId, action: 'revise', note: '重试', rebase: true,
      } }, undefined, { timeout: 5_000 })
      assert.equal((result as { isError?: boolean }).isError, undefined)
      assert.equal(seen[0]?.path, `/api/tasks/${childId}/decision`)
      assert.deepEqual(JSON.parse(seen[0]!.body), { action: 'revise', note: '重试', rebase: true, apply: true })
      conflict = true
      const failed = await bridge.client.callTool({ name: 'trident_task_decide', arguments: {
        taskId: childId, action: 'revise', rebase: true,
      } }, undefined, { timeout: 5_000 })
      assert.equal((failed as { isError?: boolean }).isError, true)
      assert.match(resultText(failed), /conflict/u)
      assert.match(resultText(failed), /src\/a\.ts/u)
      await assert.rejects(hub.decideTask(childId, { action: 'revise', rebase: true }), (error: unknown) => {
        assert.ok(error instanceof TridentError)
        assert.deepEqual(error.detail, { files: ['src/a.ts'] })
        return true
      })
    } finally { await bridge.close() }
  })

  it('exposes exactly the seven lead tools through the MCP entry', async () => {
    const hub = new HubClient({
      token: 'test',
      requestTransport: fakeHub((_req, reply) => reply(200, '{}')),
    })
    const bridge = await connectBridge(hub, leadId)
    try {
      const { tools } = await bridge.client.listTools()
      assert.deepEqual(tools.map((tool) => tool.name).sort(), leadTools)
    } finally {
      await bridge.close()
    }
  })

  it('rejects a tool the lead bridge does not register', async () => {
    const hub = new HubClient({
      token: 'test',
      requestTransport: fakeHub((_req, reply) => reply(200, '{}')),
    })
    const bridge = await connectBridge(hub, leadId)
    try {
      for (const name of ['trident_relay', 'trident_ask', 'trident_status', 'trident_quota_holds', 'trident_quota_usage']) {
        const result = await bridge.client.callTool({ name, arguments: {} })
        assert.equal((result as { isError?: boolean }).isError, true)
        assert.match(resultText(result), /not found/iu)
      }
    } finally {
      await bridge.close()
    }
  })

  it('refuses to start when TRIDENT_LEAD_TASK is blank or malformed', () => {
    const bin = fileURLToPath(new URL('./bin.js', import.meta.url))
    for (const value of ['   ', 'tsk_bad', 'ses_0123456789ab']) {
      const result = spawnSync(process.execPath, [bin], {
        env: { ...process.env, TRIDENT_LEAD_TASK: value },
        input: '',
        encoding: 'utf8',
        timeout: 10_000,
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /TRIDENT_LEAD_TASK/u)
    }
  })

  it('forces the current parent and solo mode through a real assign call', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (req.method === 'GET' && req.path === `/api/tasks/${leadId}`) {
        reply(200, json({ id: leadId, project, mode: 'lead' }))
        return
      }
      if (req.method === 'POST' && req.path === '/api/tasks') {
        reply(201, json({ id: childId, project, mode: 'solo', attention: null }))
        return
      }
      reply(500, '{}')
    })
    const hub = new HubClient({ token: 'test', leadTaskId: leadId, requestTransport: transport })
    const bridge = await connectBridge(hub, leadId)
    try {
      const result = await bridge.client.callTool({
        name: 'trident_task_assign',
        arguments: { project, title: 't', brief: 'b', files: ['a.ts'] },
      })
      assert.equal((result as { isError?: boolean }).isError, undefined)
      const post = seen.find((req) => req.method === 'POST')
      assert.ok(post)
      const body = JSON.parse(post.body) as { mode?: string; parentTaskId?: string }
      assert.equal(body.mode, 'solo')
      assert.equal(body.parentTaskId, leadId)
    } finally {
      await bridge.close()
    }
  })

  it('never waits through a real lead status call', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (req.path === `/api/tasks/${leadId}`) { reply(200, json({ id: leadId, project, mode: 'lead' })); return }
      if (req.path === `/api/tasks/${childId}`) {
        reply(200, json({ id: childId, project, parentTaskId: leadId }))
        return
      }
      if (req.path.endsWith('/report')) { reply(200, '# report\n'); return }
      reply(200, '')
    })
    const hub = new HubClient({ token: 'test', leadTaskId: leadId, requestTransport: transport })
    const bridge = await connectBridge(hub, leadId)
    try {
      const result = await bridge.client.callTool({
        name: 'trident_task_status',
        arguments: { taskId: childId, wait: true, timeoutMs: 50 },
      })
      assert.match(resultText(result), /lead 模式不等待/u)
      assert.equal(seen.some((req) => req.path.includes('/wait')), false)
    } finally {
      await bridge.close()
    }
  })

  it('generates mode-specific instructions and assign copy', async () => {
    const makeHub = (): HubClient =>
      new HubClient({ token: 'test', requestTransport: fakeHub((_req, reply) => reply(200, '{}')) })

    const leadBridge = await connectBridge(makeHub(), leadId)
    try {
      const instructions = leadBridge.client.getInstructions() ?? ''
      assert.match(instructions, /hub resumes you/iu)
      assert.doesNotMatch(instructions, /trident_ask|trident_relay|trident_broadcast/u)
      assert.doesNotMatch(instructions, /wait=true/u)
      const { tools } = await leadBridge.client.listTools()
      const assign = tools.find((tool) => tool.name === 'trident_task_assign')
      assert.ok(assign?.description !== undefined)
      assert.match(assign.description, /派完不要等待/u)
      assert.doesNotMatch(assign.description, /wait=true/u)
      assert.match(assign.description, /逐项列出明确相对路径/u)
      assert.match(assign.description, /不接受 glob/u)
      assert.match(assign.description, /父 lead 的 files 范围内/u)
      assert.doesNotMatch(assign.description, /可以用 glob/u)
    } finally {
      await leadBridge.close()
    }

    const ordinaryBridge = await connectBridge(makeHub(), null)
    try {
      const instructions = ordinaryBridge.client.getInstructions() ?? ''
      assert.match(instructions, /trident_ask/u)
      assert.match(instructions, /wait=true/u)
      const { tools } = await ordinaryBridge.client.listTools()
      const assign = tools.find((tool) => tool.name === 'trident_task_assign')
      assert.ok(assign?.description !== undefined)
      assert.match(assign.description, /wait=true/u)
      assert.match(assign.description, /可以用 glob/u)
    } finally {
      await ordinaryBridge.close()
    }
  })

  it('archives an ask session after the answer when keepSession is false', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, json({ id: 'ses_ask', tags: ['ask'] }))
        return
      }
      if (req.method === 'POST' && req.path === '/api/sessions/ses_ask/prompt') {
        reply(200, json({ reply: '答案' }))
        return
      }
      reply(204)
    })
    const hub = new HubClient({ token: 'test', requestTransport: transport })
    const bridge = await connectBridge(hub, null)
    try {
      const result = await bridge.client.callTool({
        name: 'trident_ask',
        arguments: { agentId: 'codex', text: '问题' },
      })
      assert.equal((result as { isError?: boolean }).isError, undefined)
      assert.equal(resultText(result), '答案')
      assert.deepEqual(
        seen.map((req) => `${req.method} ${req.path}`),
        [
          'POST /api/sessions',
          'POST /api/sessions/ses_ask/prompt',
          'POST /api/sessions/ses_ask/close',
          'PATCH /api/sessions/ses_ask',
        ],
      )
      const created = JSON.parse(seen[0]!.body) as Record<string, unknown>
      assert.deepEqual(created, {
        agentId: 'codex', cwd: process.cwd(), title: 'ask · codex', tags: ['ask'],
      })
      assert.deepEqual(JSON.parse(seen[3]!.body), { tags: ['ask', 'archived'] })
      assert.equal(seen.some((req) => req.method === 'DELETE'), false)
    } finally {
      await bridge.close()
    }
  })

  it('leaves an ask session open when keepSession is true', async () => {
    const seen: FakeRequest[] = []
    const transport = fakeHub((req, reply) => {
      seen.push(req)
      if (req.method === 'POST' && req.path === '/api/sessions') {
        reply(200, json({ id: 'ses_ask_kept', tags: ['ask'] }))
        return
      }
      if (req.method === 'POST' && req.path === '/api/sessions/ses_ask_kept/prompt') {
        reply(200, json({ reply: '答案' }))
        return
      }
      reply(204)
    })
    const hub = new HubClient({ token: 'test', requestTransport: transport })
    const bridge = await connectBridge(hub, null)
    try {
      const result = await bridge.client.callTool({
        name: 'trident_ask',
        arguments: { agentId: 'codex', text: '问题', keepSession: true },
      })
      assert.equal((result as { isError?: boolean }).isError, undefined)
      assert.deepEqual(
        seen.map((req) => `${req.method} ${req.path}`),
        ['POST /api/sessions', 'POST /api/sessions/ses_ask_kept/prompt'],
      )
      const created = JSON.parse(seen[0]!.body) as Record<string, unknown>
      assert.deepEqual(created.tags, ['ask'])
      assert.equal(seen.some((req) => req.path.endsWith('/close')), false)
      assert.equal(seen.some((req) => req.method === 'PATCH'), false)
      assert.equal(seen.some((req) => req.method === 'DELETE'), false)
    } finally {
      await bridge.close()
    }
  })
})
