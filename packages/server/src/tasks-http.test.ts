import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, mock } from 'node:test'
import { PassThrough, Readable } from 'node:stream'
import type { Logger, TaskSupervisor, TridentCore } from '@trident/core'
import { PROTOCOL_VERSION, TridentError } from '@trident/protocol'
import type { OrgView, QuotaHold, QuotaUsage, TaskDetail, TaskRecord, TaskWaitResult } from '@trident/protocol'
import { createHttpHandler, isAllowedHost } from './http.js'
import { handleTaskRoute } from './tasks-http.js'
import { attachWebSocket } from './ws.js'

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string }
type Call = { name: string; args: unknown[] }

const listenDenied = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 'EPERM'

const task = { id: 'tsk_123' } as TaskRecord
const detail = { ...task, steps: [] } as TaskDetail
const org = { project: '/project' } as OrgView
const waitResult = { task: detail, timedOut: false } as TaskWaitResult

const createLogger = (errors: unknown[]): Logger => ({
  debug() {},
  info() {},
  warn() {},
  error(_message, meta) { errors.push(meta) },
  child() { return this },
})

const request = async (
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  caller?: string,
  authorised = true,
): Promise<Reply> => {
  const encoded = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl)
    const req = httpRequest(url, {
      method,
      headers: {
        ...(authorised ? { Authorization: 'Bearer token' } : {}),
        ...(caller === undefined ? {} : { 'x-trident-caller': caller }),
        ...(encoded === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(encoded),
        }),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.once('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.once('error', reject)
    if (encoded !== undefined) req.write(encoded)
    req.end()
  })
}

const createTasks = (calls: Call[]): TaskSupervisor => ({
  quotaHolds: () => [],
  quotaUsage: async () => [],
  clearQuotaHold: async () => {},
  org: async (...args) => {
    calls.push({ name: 'org', args })
    return org
  },
  assign: async (...args) => {
    calls.push({ name: 'assign', args })
    return task
  },
  decide: async (...args) => {
    calls.push({ name: 'decide', args })
    return task
  },
  get: (...args) => {
    calls.push({ name: 'get', args })
    return detail
  },
  list: (...args) => {
    calls.push({ name: 'list', args })
    return [task]
  },
  wait: async (...args) => {
    calls.push({ name: 'wait', args })
    return waitResult
  },
  diff: async (...args) => {
    calls.push({ name: 'diff', args })
    return 'diff --git a/a b/a\n'
  },
  report: async (...args) => {
    calls.push({ name: 'report', args })
    return '# report\n'
  },
  start() {},
  beginDispose() {},
  dispose: async () => {},
})

const createHandler = (tasks: TaskSupervisor, errors: unknown[] = []) => createHttpHandler({
  core: { tasks, logger: createLogger(errors) } as unknown as TridentCore,
  token: 'token',
  webDist: null,
  version: 'test',
  cwdDefault: '/project',
  authority: {
    caller: async () => ({ kind: 'owner' }),
    requireDirect: async () => {},
    requireManage: async () => {},
    requireOwner: () => {},
  },
})

const assertSignal = (value: unknown): void => assert.ok(value instanceof AbortSignal)

describe('ping HTTP route', () => {
  it('authenticates and returns its version without probing agent health', async (context) => {
    let healthCalls = 0
    let server: Awaited<ReturnType<typeof listen>>
    const handler = createHttpHandler({
      core: {
        tasks: createTasks([]),
        logger: createLogger([]),
        hub: {
          descriptors: [],
          health: async () => {
            healthCalls += 1
            throw new Error('ping must not probe agents')
          },
        },
        bus: { size: 0 },
      } as unknown as TridentCore,
      token: 'token',
      webDist: null,
      version: 'test-version',
      cwdDefault: '/project',
      authority: {
        caller: async () => ({ kind: 'owner' }),
        requireDirect: async () => {},
        requireManage: async () => {},
        requireOwner: () => {},
      },
    })
    try {
      server = await listen(handler)
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const reply = await request(server.url, 'GET', '/api/ping')
      assert.equal(reply.status, 200)
      assert.deepEqual(JSON.parse(reply.body), {
        ok: true,
        version: 'test-version',
        protocolVersion: PROTOCOL_VERSION,
      })
      assert.equal((await request(server.url, 'GET', '/api/ping', undefined, undefined, false)).status, 401)
      assert.equal(healthCalls, 0)
    } finally {
      await server.close()
    }
  })
})

const listen = async (handler: ReturnType<typeof createHandler>): Promise<{
  close: () => Promise<void>
  url: string
}> => {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

describe('task HTTP routes', () => {
  it('filters quota_wait alone and in repeated status parameters without treating it as a decision', async () => {
    const calls: Call[] = []
    const handler = createHandler(createTasks(calls))
    for (const query of ['status=quota_wait', 'status=quota_wait&status=reviewing']) {
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = 'GET'
      req.url = `/api/tasks?${query}`
      req.headers = { authorization: 'Bearer token', host: 'localhost:4317' }
      Object.assign(req, { socket: { localPort: 4317 } })
      let body = ''
      const res = Object.assign(new EventEmitter(), {
        statusCode: 0,
        setHeader() {},
        end(value?: string) { body = value ?? '' },
      }) as unknown as ServerResponse
      await handler(req, res)
      assert.equal(res.statusCode, 200)
      assert.ok(Array.isArray(JSON.parse(body)))
    }
    assert.deepEqual(calls.filter((call) => call.name === 'list').map((call) => call.args), [
      [{ status: ['quota_wait'] }],
      [{ status: ['quota_wait', 'reviewing'] }],
    ])
  })

  it('round trips quota usage for guests with filtering, refresh and cancellation', { timeout: 5_000 }, async () => {
    const snapshot: QuotaUsage = { agentId: 'agy & #', checkedAt: 123, groups: [{ name: 'Gemini 4 Argon',
      models: ['gemini-4-argon'], buckets: [{ id: 'weekly', window: 'weekly', remainingFraction: 0.45, resetsAt: 456, disabled: false }] }] }
    const tasks = createTasks([])
    const reads: unknown[][] = []
    tasks.quotaUsage = async (...args) => {
      reads.push(args)
      return args[0] === undefined || args[0] === snapshot.agentId ? [snapshot] : []
    }
    const handler = createHandler(tasks)
    const dispatch = async (path: string, authorised = true): Promise<Reply> => {
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = 'GET'
      req.url = path
      req.headers = { host: 'localhost:4317', 'x-trident-caller': 'unregistered',
        ...(authorised ? { authorization: 'Bearer token' } : {}) }
      Object.assign(req, { socket: { localPort: 4317 } })
      let body = ''
      const headers: Reply['headers'] = {}
      const res = Object.assign(new EventEmitter(), {
        statusCode: 0,
        setHeader(name: string, value: string) { headers[name] = value },
        end(value?: string) { body = value ?? '' },
      }) as unknown as ServerResponse
      await handler(req, res)
      return { status: res.statusCode, headers, body }
    }
    assert.equal((await dispatch('/api/quota-usage', false)).status, 401)
    assert.equal(reads.length, 0)
    const all = await dispatch('/api/quota-usage')
    assert.equal(all.status, 200)
    assert.deepEqual(JSON.parse(all.body), [snapshot])
    assert.deepEqual(reads[0]!.slice(0, 2), [undefined, false])
    const refreshed = await dispatch('/api/quota-usage?agentId=agy+%26+%23&refresh=1')
    assert.equal(refreshed.status, 200)
    assert.deepEqual(JSON.parse(refreshed.body), [snapshot])
    assert.deepEqual(reads[1]!.slice(0, 2), [snapshot.agentId, true])
    assertSignal(reads[1]![2])
    assert.deepEqual(JSON.parse((await dispatch('/api/quota-usage?agentId=codex&refresh=0')).body), [])
  })

  it('lists quota holds for guests and delegates clearing identity, authority and cancellation', async () => {
    const hold: QuotaHold = {
      agentId: 'dsh', model: null, kind: 'balance', until: 2_000, setAt: 1_000,
      source: 'backoff', reason: 'Insufficient Balance', taskId: task.id, strikes: 1,
    }
    const reads: (string | undefined)[] = []
    const clears: unknown[][] = []
    const tasks = createTasks([])
    let holds = [hold]
    tasks.quotaHolds = (agentId) => {
      reads.push(agentId)
      return holds.filter((item) => agentId === undefined || item.agentId === agentId)
    }
    tasks.clearQuotaHold = async (...args) => {
      clears.push(args)
      // The supervisor owns permission checks; the route must preserve its error.
      if (args[1] !== null && args[1] !== 'codex') {
        throw new TridentError('forbidden', '访客或无指挥权限的成员不能解除挂起')
      }
      holds = holds.filter((item) => item.agentId !== args[0] || (args[3] !== undefined && item.model !== args[3]))
    }
    const handler = createHandler(tasks)
    const dispatch = async (method: string, path: string, caller?: string): Promise<Reply> => {
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = method
      req.url = path
      req.headers = {
        authorization: 'Bearer token', host: 'localhost:4317',
        ...(caller === undefined ? {} : { 'x-trident-caller': caller }),
      }
      Object.assign(req, { socket: { localPort: 4317 } })
      let body = ''
      const headers: Reply['headers'] = {}
      const res = Object.assign(new EventEmitter(), {
        statusCode: 0,
        setHeader(name: string, value: string) { headers[name] = value },
        end(value?: string) { body = value ?? '' },
      }) as unknown as ServerResponse
      await handler(req, res)
      return { status: res.statusCode, body, headers }
    }

    for (const caller of [undefined, 'unregistered']) {
      const reply = await dispatch('GET', '/api/quota-holds', caller)
      assert.equal(reply.status, 200)
      assert.deepEqual(JSON.parse(reply.body), [hold])
    }
    const filtered = await dispatch('GET', '/api/quota-holds?agentId=codex', 'unregistered')
    assert.equal(filtered.status, 200)
    assert.deepEqual(JSON.parse(filtered.body), [])
    assert.deepEqual(reads, [undefined, undefined, 'codex'])
    for (const caller of ['unregistered', 'owner', 'dsh-peer']) {
      const reply = await dispatch('DELETE', '/api/quota-holds/dsh', caller)
      assert.equal(reply.status, 403)
      assert.equal(JSON.parse(reply.body).error.code, 'forbidden')
      assert.equal(clears.at(-1)?.[1], caller)
      assert.deepEqual(holds, [hold])
    }
    for (const caller of [undefined, 'codex']) {
      holds = [hold]
      const reply = await dispatch('DELETE', '/api/quota-holds/%64sh', caller)
      assert.equal(reply.status, 204)
      assert.equal(reply.body, '')
      assert.equal(clears.at(-1)?.[0], 'dsh')
      assert.equal(clears.at(-1)?.[1], caller ?? null)
      assertSignal(clears.at(-1)?.[2])
      assert.deepEqual(JSON.parse((await dispatch('GET', '/api/quota-holds')).body), [])
    }
    holds = ['gemini-4-argon', 'gemini-4-hydrogen', null].map((model) => ({ ...hold, agentId: 'agy', model }))
    assert.deepEqual(JSON.parse((await dispatch('GET', '/api/quota-holds')).body).map((h: QuotaHold) => h.model),
      ['gemini-4-argon', 'gemini-4-hydrogen', null])
    assert.equal((await dispatch('DELETE', '/api/quota-holds/agy?model=gemini-4-argon')).status, 204)
    assert.deepEqual(holds.map((h) => h.model), ['gemini-4-hydrogen', null])
    assert.equal(clears.at(-1)?.[3], 'gemini-4-argon')
    assert.equal((await dispatch('DELETE', '/api/quota-holds/agy?model=')).status, 204)
    assert.deepEqual(holds.map((h) => h.model), ['gemini-4-hydrogen'])
    assert.equal(clears.at(-1)?.[3], null)
    assert.equal((await dispatch('DELETE', '/api/quota-holds/agy')).status, 204)
    assert.deepEqual(holds, [])
    assert.equal((await dispatch('POST', '/api/quota-holds')).status, 404)
    assert.equal((await dispatch('DELETE', '/api/quota-holds/%ZZ')).status, 400)
  })

  it('passes rebase and returns 400 for non-boolean rebase without a listener', { timeout: 5_000 }, async () => {
    const calls: Call[] = []
    const handler = createHandler(createTasks(calls))
    const dispatch = async (body: Record<string, unknown>): Promise<Reply> => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
      req.method = 'POST'
      req.url = '/api/tasks/tsk_123/decision'
      req.headers = { authorization: 'Bearer token', host: 'localhost:4317', 'content-type': 'application/json' }
      Object.assign(req, { socket: { localPort: 4317 } })
      let result = ''
      const headers: Reply['headers'] = {}
      const res = Object.assign(new EventEmitter(), { statusCode: 0, setHeader(name: string, value: string) { headers[name] = value },
        end(value?: string) { result = value ?? '' } }) as unknown as ServerResponse
      await handler(req, res)
      return { status: res.statusCode, body: result, headers }
    }
    for (const rebase of [true, false]) {
      assert.equal((await dispatch({ action: 'revise', note: '重试', rebase })).status, 200)
      assert.deepEqual(calls.at(-1)?.args[1], { action: 'revise', note: '重试', rebase })
    }
    assert.equal((await dispatch({ action: 'revise', note: '普通' })).status, 200)
    assert.equal('rebase' in (calls.at(-1)?.args[1] as object), false)
    for (const rebase of [null, 'true', 1, {}, []]) {
      const reply = await dispatch({ action: 'revise', rebase })
      assert.equal(reply.status, 400)
      assert.equal(JSON.parse(reply.body).error.code, 'bad_request')
    }
    assert.equal(calls.length, 3)
  })

  it('passes optional task effort and rejects invalid effort without a listener', async () => {
    const calls: Call[] = []
    const tasks = createTasks(calls)
    const dispatch = async (extra: Record<string, unknown>): Promise<number> => {
      const body = { project: '/project', title: 'title', brief: 'brief', files: ['a.ts'], ...extra }
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
      req.headers = { 'content-type': 'application/json' }
      const res = { statusCode: 0, setHeader() {}, end() {} } as unknown as ServerResponse
      await handleTaskRoute({ req, res, url: new URL('http://localhost/api/tasks'), method: 'POST', tasks, signal: AbortSignal.timeout(1_000) })
      return res.statusCode
    }
    for (const effort of ['high', 'ultra', 'runtime-custom']) {
      assert.equal(await dispatch({ effort }), 201)
      assert.equal((calls.at(-1)?.args[0] as { effort: string }).effort, effort)
    }
    assert.equal(await dispatch({}), 201)
    assert.equal('effort' in (calls.at(-1)?.args[0] as object), false)
    for (const effort of ['', '  ', null, 1, {}, []]) {
      await assert.rejects(dispatch({ effort }), { code: 'bad_request' })
    }
    assert.equal(calls.length, 4)
  })

  it('dispatches every route with complete arguments and responses', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(createTasks(calls)))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const assignBody = { project: '/project', title: 'title', brief: 'brief', files: ['a.ts'], tier: 'core', effort: 'ultra', review: true }
      const orgReply = await request(server.url, 'GET', '/api/org?project=%2Fproject', undefined, 'claude')
      const listed = await request(server.url, 'GET', '/api/tasks?project=%2Fproject&status=queued&status=reviewing&assignee=codex&limit=7')
      const listedDefault = await request(server.url, 'GET', '/api/tasks')
      const assigned = await request(server.url, 'POST', '/api/tasks', assignBody)
      const got = await request(server.url, 'GET', '/api/tasks/tsk_123')
      const waited = await request(server.url, 'GET', '/api/tasks/tsk_123/wait?timeoutMs=22')
      await request(server.url, 'GET', '/api/tasks/tsk_123/wait')
      const diff = await request(server.url, 'GET', '/api/tasks/tsk_123/diff')
      const report = await request(server.url, 'GET', '/api/tasks/tsk_123/report')
      const decided = await request(server.url, 'POST', '/api/tasks/tsk_123/decision', { action: 'accept', apply: false }, 'claude')

      assert.equal(assigned.status, 201)
      assert.equal(diff.headers['content-type'], 'text/x-diff; charset=utf-8')
      assert.equal(report.headers['content-type'], 'text/markdown; charset=utf-8')
      assert.equal(diff.body, 'diff --git a/a b/a\n')
      assert.equal(report.body, '# report\n')
      assert.deepEqual(JSON.parse(orgReply.body), org)
      assert.deepEqual(JSON.parse(listed.body), [task])
      assert.deepEqual(JSON.parse(listedDefault.body), [task])
      assert.deepEqual(JSON.parse(assigned.body), task)
      assert.deepEqual(JSON.parse(got.body), detail)
      assert.deepEqual(JSON.parse(waited.body), waitResult)
      assert.deepEqual(JSON.parse(decided.body), task)

      assert.deepEqual(calls.map((call) => call.name), ['org', 'list', 'list', 'assign', 'get', 'wait', 'wait', 'diff', 'report', 'decide'])
      assert.deepEqual(calls[0]?.args, ['/project', 'claude'])
      assert.deepEqual(calls[1]?.args, [{ project: '/project', status: ['queued', 'reviewing'], assignee: 'codex', limit: 7 }])
      assert.deepEqual(calls[2]?.args, [{}])
      assert.deepEqual(calls[3]?.args.slice(0, 2), [assignBody, null])
      assertSignal(calls[3]?.args[2])
      assert.deepEqual(calls[4]?.args, ['tsk_123'])
      assert.equal(calls[5]?.args[0], 'tsk_123')
      assert.equal((calls[5]?.args[1] as { timeoutMs: number }).timeoutMs, 22)
      assertSignal((calls[5]?.args[1] as { signal: AbortSignal }).signal)
      assert.equal(calls[6]?.args[0], 'tsk_123')
      assert.equal((calls[6]?.args[1] as { timeoutMs: number }).timeoutMs, 600_000)
      assertSignal((calls[6]?.args[1] as { signal: AbortSignal }).signal)
      assert.deepEqual(calls[7]?.args.slice(0, 1), ['tsk_123'])
      assertSignal(calls[7]?.args[1])
      assert.deepEqual(calls[8]?.args.slice(0, 1), ['tsk_123'])
      assertSignal(calls[8]?.args[1])
      assert.deepEqual(calls[9]?.args.slice(0, 3), ['tsk_123', { action: 'accept', apply: false }, 'claude'])
      assertSignal(calls[9]?.args[3])
    } finally {
      await server.close()
    }
  })

  it('rejects malformed task parameters before dispatching', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(createTasks(calls)))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const replies = await Promise.all([
        ...['', '  ', null, 1, {}, []].map((effort) => request(server.url, 'POST', '/api/tasks', { project: '/project', title: 'title', brief: 'brief', files: ['a.ts'], effort })),
        request(server.url, 'GET', '/api/org'),
        request(server.url, 'GET', '/api/org?project=relative'),
        request(server.url, 'GET', '/api/tasks/tsk_123/wait?timeoutMs=0'),
        request(server.url, 'GET', '/api/tasks/tsk_123/wait?timeoutMs=3600001'),
        request(server.url, 'GET', '/api/tasks?limit=0'),
        request(server.url, 'GET', '/api/tasks?limit=501'),
        request(server.url, 'POST', '/api/tasks', { title: 'title', brief: 'brief', files: ['a.ts'] }),
        request(server.url, 'POST', '/api/tasks/tsk_123/decision', { action: 'nope' }),
      ])
      for (const reply of replies) assert.equal(reply.status, 400)
      assert.equal(calls.length, 0)
    } finally {
      await server.close()
    }
  })

  it('uses the main handler error mapping, cancellation, and auth boundary', async (context) => {
    const calls: Call[] = []
    const errors: unknown[] = []
    const tasks = createTasks(calls)
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(tasks, errors))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      tasks.get = () => { throw new TridentError('forbidden', 'forbidden') }
      assert.equal((await request(server.url, 'GET', '/api/tasks/tsk_123')).status, 403)
      tasks.get = () => { throw new TridentError('task_not_found', 'missing') }
      assert.equal((await request(server.url, 'GET', '/api/tasks/tsk_123')).status, 404)
      tasks.get = () => { throw new TridentError('conflict', 'conflict') }
      assert.equal((await request(server.url, 'GET', '/api/tasks/tsk_123')).status, 409)
      tasks.decide = async () => { throw new TridentError('cancelled', 'cancelled') }
      assert.equal((await request(server.url, 'POST', '/api/tasks/tsk_123/decision', { action: 'accept' })).status, 499)
      assert.equal(errors.length, 0)
      tasks.get = () => { throw new Error('unexpected') }
      assert.equal((await request(server.url, 'GET', '/api/tasks/tsk_123')).status, 500)
      assert.equal(errors.length, 1)
      assert.equal((await request(server.url, 'GET', '/api/tasks/tsk_123', undefined, undefined, false)).status, 401)
    } finally {
      await server.close()
    }
  })

  it('leaves non-task paths untouched', async () => {
    for (const path of ['/api/health', '/api/tasksx', '/api/organisation']) {
      let written = false
      const handled = await handleTaskRoute({
        req: {} as IncomingMessage,
        res: { end() { written = true } } as unknown as ServerResponse,
        url: new URL(`http://127.0.0.1${path}`),
        method: 'GET',
        tasks: createTasks([]),
        signal: new AbortController().signal,
      })
      assert.equal(handled, false)
      assert.equal(written, false)
    }
  })
})

describe('task lead and parent parsing', () => {
  it('passes the three-state parent filter and accepts waiting and repeated quota_wait statuses', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(createTasks(calls)))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      assert.equal((await request(server.url, 'GET', '/api/tasks?status=waiting')).status, 200)
      assert.equal((await request(server.url, 'GET', '/api/tasks?status=quota_wait&status=reviewing')).status, 200)
      assert.equal((await request(server.url, 'GET', '/api/tasks')).status, 200)
      assert.equal((await request(server.url, 'GET', '/api/tasks?parent=none')).status, 200)
      assert.equal((await request(server.url, 'GET', '/api/tasks?parent=tsk_123')).status, 200)
      assert.deepEqual(calls.map((call) => call.args), [
        [{ status: ['waiting'] }],
        [{ status: ['quota_wait', 'reviewing'] }],
        [{}],
        [{ parent: null }],
        [{ parent: 'tsk_123' }],
      ])
    } finally {
      await server.close()
    }
  })

  it('passes mode, parentTaskId and the lead limits through create', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(createTasks(calls)))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const reply = await request(server.url, 'POST', '/api/tasks', {
        project: '/project', title: 'title', brief: 'brief', files: ['a.ts'],
        mode: 'lead', parentTaskId: 'tsk_123',
        limits: { maxSubtasks: 3, maxTreeTurns: 9 },
      })
      assert.equal(reply.status, 201)
      assert.deepEqual(calls[0]?.args[0], {
        project: '/project', title: 'title', brief: 'brief', files: ['a.ts'],
        mode: 'lead', parentTaskId: 'tsk_123', limits: { maxSubtasks: 3, maxTreeTurns: 9 },
      })
    } finally {
      await server.close()
    }
  })

  it('rejects invalid mode, parentTaskId and lead limit types before dispatching', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(createHandler(createTasks(calls)))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const base = { project: '/project', title: 'title', brief: 'brief', files: ['a.ts'] }
      const replies = await Promise.all([
        request(server.url, 'POST', '/api/tasks', { ...base, mode: 'team' }),
        request(server.url, 'POST', '/api/tasks', { ...base, parentTaskId: 5 }),
        request(server.url, 'POST', '/api/tasks', { ...base, parentTaskId: '  ' }),
        request(server.url, 'POST', '/api/tasks', { ...base, limits: { maxSubtasks: '3' } }),
        request(server.url, 'POST', '/api/tasks', { ...base, limits: { maxTreeTurns: null } }),
        request(server.url, 'GET', '/api/tasks?status=waiting&status=nonsense'),
      ])
      for (const reply of replies) assert.equal(reply.status, 400)
      assert.equal(calls.length, 0)
    } finally {
      await server.close()
    }
  })
})

describe('effort HTTP routes', () => {
  const effortHandler = (
    calls: Call[],
    requireManage: (caller: unknown, agentId: string) => Promise<void> = async () => {},
  ) => createHttpHandler({
    core: {
      tasks: createTasks([]),
      logger: createLogger([]),
      bus: { size: 0 },
      store: {
        getSession: (id: string) => id === 'ses_1' ? { id, agentId: 'dsh' } : null,
      },
      hub: {
        descriptors: [{
          id: 'dsh', kind: 'dsh', label: 'DeepSeek', blurb: '', transport: 'acp',
          command: 'dsh', args: [], enabled: true,
        }],
        health: async () => [],
        models: () => null,
        efforts: () => [{ value: 'high', name: '高' }],
        setEffort: async (...args: unknown[]) => { calls.push({ name: 'setEffort', args }) },
      },
    } as unknown as TridentCore,
    token: 'token',
    webDist: null,
    version: 'test',
    cwdDefault: '/project',
    authority: {
      caller: async (req) => req.headers['x-trident-caller']
        ? { kind: 'agent' as const, agentId: String(req.headers['x-trident-caller']) }
        : { kind: 'owner' as const },
      requireDirect: async () => {},
      requireManage,
      requireOwner: () => {},
    },
  })

  it('returns efforts from GET /api/agents', async (context) => {
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(effortHandler([]))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const reply = await request(server.url, 'GET', '/api/agents')
      assert.equal(reply.status, 200)
      assert.deepEqual(JSON.parse(reply.body)[0].efforts, [{ value: 'high', name: '高' }])
    } finally {
      await server.close()
    }
  })

  it('sets effort with manage permission and rejects malformed or forbidden calls', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(effortHandler(calls, async (caller) => {
        if ((caller as { kind?: string }).kind === 'agent') {
          throw new TridentError('forbidden', 'forbidden')
        }
      }))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      assert.equal(
        (await request(server.url, 'POST', '/api/sessions/ses_1/effort', { effort: 'high' })).status,
        204,
      )
      assert.deepEqual(calls, [{ name: 'setEffort', args: ['ses_1', 'high'] }])
      assert.equal(
        (await request(server.url, 'POST', '/api/sessions/ses_1/effort', {})).status,
        400,
      )
      assert.equal(
        (await request(server.url, 'POST', '/api/sessions/ses_1/effort', { effort: 'low' }, 'claude')).status,
        403,
      )
      assert.equal(calls.length, 1)
    } finally {
      await server.close()
    }
  })
})

// Fixtures use fictional credentials and never invoke an installed model runtime.
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import childProcess, { ChildProcess, execFile, spawn, spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { createAcpAdapter, createEventBus, createHub, createSessionStore, awaitGroupExit, signalTree, trackProcessTree, whenGroupGone } from '@trident/core'
import { PROXY_VARIABLES } from '../../core/dist/gemini-sandbox.js'
import type { AgentDescriptor, SessionAccess } from '@trident/protocol'

const execFixture = promisify(execFile)
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const shellWord = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'"
type FixtureProcess = { pid: number; ppid: number }
// Only process-information commands are mocked. Spawns, signals and exit checks stay real.
const mockProcessInformation = (owned: () => FixtureProcess[]): (() => void) => {
  const original = childProcess.execFile
  const live = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw error
    }
  }
  const patched = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
    const command = values[0]
    if (command !== '/bin/ps' && command !== '/usr/bin/pgrep') return Reflect.apply(original, childProcess, values)
    const args = values[1] as string[]
    const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
    void (async () => {
      const pid = Number(args[1])
      let rows = owned()
      const deadline = Date.now() + 500
      while (command === '/bin/ps' && live(pid) && !rows.some((row) => row.pid === pid) && Date.now() < deadline) {
        await pause(5)
        rows = owned()
      }
      const result = command === '/bin/ps'
        ? rows.some((row) => row.pid === pid && live(pid)) ? `fixture-birth-${pid} S\n` : ''
        : rows.filter((row) => row.ppid === pid && live(row.pid)).map((row) => row.pid).join('\n')
      callback(result ? null : Object.assign(new Error('No owned process'), { code: 1, stderr: '' }), result, '')
    })().catch((error: Error) => callback(error, '', 'fixture inspection failed'))
    return new ChildProcess()
  })
  syncBuiltinESMExports()
  return () => { patched.mock.restore(); syncBuiltinESMExports() }
}

// The fake Gemini launch passes through a scripted codex, node and a node-script CLI; each exec can
// queue for many seconds in the OS exec check while npm test runs, so initialize gets a hang bound only.
const GEMINI_LAUNCH_WAIT_MS = 120_000

const fixture = (): {
  root: string; project: string; cwd: string; key: string; capture: string; descriptor: AgentDescriptor; launchEnvironments: NodeJS.ProcessEnv[]; restore(): void
} => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gemini-test-')))
  const project = join(root, 'project')
  const cwd = join(project, '.trident', 'worktrees', 'tsk_fake')
  mkdirSync(cwd, { recursive: true })
  const key = join(root, 'fictional.key')
  writeFileSync(key, 'fictional-gemini-secret', { mode: 0o600 })
  const capture = join(root, 'capture.jsonl')
  const binary = join(root, 'gemini')
  const program = `#!/usr/bin/env node
const fs = require('node:fs')
const readline = require('node:readline')
const capture = ${JSON.stringify(capture)}
const record = (v) => fs.appendFileSync(capture, JSON.stringify(v) + '\\n')
if (process.argv.includes('--version')) { process.stdout.write('0.64.0\\n'); process.exit(0) }
record({ kind: 'gemini', pid: process.pid, ppid: process.ppid, argv: process.argv.slice(2), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'GEMINI_API_KEY')), keyPresent: process.env.GEMINI_API_KEY === 'fictional-gemini-secret' })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
let session = 'fake-' + process.pid
const callbacks = new Map()
readline.createInterface({ input: process.stdin }).on('line', line => {
 const m = JSON.parse(line)
 if (!m.method) { record({ kind: 'host', id: m.id, error: !!m.error, result: m.result }); const cb = callbacks.get(m.id); if(cb) cb(); return }
 if (m.method === 'initialize') { record({ kind: 'initialize', params: m.params }); reply(m.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } }); return }
 if (m.method === 'session/new' || m.method === 'session/load') { session = m.params.sessionId || session; record({ kind: m.method, params: m.params }); reply(m.id, { sessionId: session, models: { currentModelId: 'old', availableModels: [{ modelId: 'old', name: 'old' }, { modelId: 'new', name: 'new' }] } }); return }
 if (m.method === 'session/set_model') { record({ kind: 'model', model: m.params.modelId }); reply(m.id, {}); return }
 if (m.method === 'session/prompt') {
   const text = m.params.prompt[0].text
   record({ kind: 'prompt', text })
   if(text === 'hang') return
   const call = (id, method, params, cb) => { callbacks.set(id, cb); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { sessionId: session, ...params } }) + '\\n') }
   const done = () => reply(m.id, { stopReason: 'end_turn' })
   if(text === 'write') { call(900, 'fs/write_text_file', { path: ${JSON.stringify(join(cwd, 'written.txt'))}, content: 'written' }, done); return }
   if(text === 'symlink-read') { call(901, 'fs/read_text_file', { path: ${JSON.stringify(join(cwd, 'escape', 'outside.txt'))} }, done); return }
   if(text === 'symlink-write') { call(902, 'fs/write_text_file', { path: ${JSON.stringify(join(cwd, 'escape', 'outside.txt'))}, content: 'bad' }, done); return }
   if(text === 'execute' || text === 'edit') { call(903, 'session/request_permission', { toolCall: { toolCallId: 'tool', title: text, kind: text, locations: [{ path: ${JSON.stringify(join(cwd, 'written.txt'))} }] }, options: [{ optionId: 'yes', name: 'yes', kind: 'allow_once' }, { optionId: 'no', name: 'no', kind: 'reject_once' }] }, done); return }
   done(); return
 }
 reply(m.id, {})
})
`
  writeFileSync(binary, program, { mode: 0o700 })
  const codex = join(root, 'codex')
  const codexScript = join(root, 'codex.cjs')
  writeFileSync(codexScript, `const fs = require('node:fs')
const cp = require('node:child_process')
const args = process.argv.slice(2)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'GEMINI_API_KEY'))
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ kind: 'codex', pid: process.pid, ppid: process.ppid, args, env, config: fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8') }) + '\\n')
const command = args.slice(args.indexOf('--') + 1)
// Start the fake Gemini CLI with this node instead of executing its script through env: each fresh
// exec can queue for seconds in the OS exec check, and the launch must fit the initialize bound.
const direct = command[0] === '/usr/bin/env' && command[1] === '-u' && command[3] === ${JSON.stringify(binary)}
const childEnv = { ...process.env }
if (direct) delete childEnv[command[2]]
const child = direct
  ? cp.spawn(process.execPath, command.slice(3), { stdio: 'inherit', env: childEnv })
  : cp.spawn(command[0], command.slice(1), { stdio: 'inherit', env: process.env })
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ kind: 'child', pid: child.pid, ppid: process.pid }) + '\\n')
child.on('exit', code => process.exit(code || 0))
`, { mode: 0o700 })
  // Version/OS preflight fixtures need no Node boot or SDK import; the real probe below uses the installed Codex.
  writeFileSync(codex, `#!/bin/sh
case "$*" in
  *--version) printf '0.64.0\\n'; exit 0 ;;
  */usr/bin/true) exit 0 ;;
esac
exec /usr/bin/env -u PWD -u SHLVL ${shellWord(process.execPath)} ${shellWord(codexScript)} "$@"
`, { mode: 0o700 })
  const oldPath = process.env.PATH
  process.env.PATH = `${root}:${dirname(process.execPath)}:${oldPath ?? '/usr/bin:/bin'}`
  const ownedLaunches: FixtureProcess[] = []
  const restoreInspector = mockProcessInformation(() => [...ownedLaunches, ...captures(capture)
    .filter((row) => typeof row.pid === 'number').map((row) => ({ pid: row.pid as number, ppid: row.ppid as number }))])
  const launchEnvironments: NodeJS.ProcessEnv[] = []
  const originalSpawn = childProcess.spawn
  const patchedSpawn = mock.method(childProcess, 'spawn', (...values: unknown[]) => {
    if (values[0] === 'codex') launchEnvironments.push({ ...(values[2] as { env: NodeJS.ProcessEnv }).env })
    // Running the scripted codex under the platform shell keeps its own exec out of the OS exec-check queue.
    const launch = values[0] === 'codex' ? ['/bin/sh', [codex, ...(values[1] as string[])], ...values.slice(2)] : values
    const child = Reflect.apply(originalSpawn, childProcess, launch) as ChildProcess
    if (values[0] === 'codex' && child.pid !== undefined) ownedLaunches.push({ pid: child.pid, ppid: process.pid })
    return child
  })
  syncBuiltinESMExports()
  const descriptor: AgentDescriptor = {
    id: 'gemini', kind: 'gemini', transport: 'acp', command: binary, args: ['--acp'],
    label: 'fake Gemini', blurb: 'fictional test process', enabled: true, envFromFile: { GEMINI_API_KEY: key },
    env: { GITHUB_TOKEN: 'must-not-inherit', HTTPS_PROXY: 'must-not-inherit' },
  }
  return { root, project, cwd, key, capture, descriptor, launchEnvironments, restore() { patchedSpawn.mock.restore(); restoreInspector(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }) } }
}
const captures = (file: string): Array<Record<string, any>> => existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []

describe('Gemini session OS sandbox', () => {
  it('isolates worker/reviewer profiles, state, environment, callbacks and persisted recovery', { skip: process.platform !== 'darwin' }, async (t) => {
    const previousProxies = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]))
    t.after(() => {
      for (const name of PROXY_VARIABLES) {
        if (previousProxies[name] === undefined) delete process.env[name]
        else process.env[name] = previousProxies[name]
      }
    })
    for (const name of PROXY_VARIABLES) delete process.env[name]
    const httpsProxy = 'http://127.0.0.1:7890'
    process.env.HTTPS_PROXY = httpsProxy
    process.env.HTTP_PROXY = 'http://u:p@127.0.0.1:7890'
    const f = fixture()
    const errors: unknown[] = []
    const store = createSessionStore({ dataDir: join(f.root, 'store') })
    const options = { repoRoot: f.project, descriptors: [f.descriptor], logger: createLogger(errors), store,
      bus: createEventBus(), healthRefreshMs: 0, stallWarnMs: 0 }
    let hub = createHub(options)
    try {
      const [worker, reviewer] = await Promise.all([
        hub.createSession('gemini', { cwd: f.cwd, access: 'workspace-write', hubTools: false, tags: ['task:tsk_fake'] }),
        hub.createSession('gemini', { cwd: f.cwd, access: 'read-only', hubTools: false, tags: ['task:tsk_fake'] }),
      ])
      await hub.setModel(worker.id, 'new')
      await hub.promptAndWait(worker.id, 'edit', { timeoutMs: 5_000 })
      await hub.promptAndWait(worker.id, 'execute', { timeoutMs: 5_000 })
      assert.equal(captures(f.capture).filter((v) => v.kind === 'host' && v.id === 903).every((v) => v.result.outcome.optionId === 'yes'), true)
      await hub.promptAndWait(worker.id, 'write', { timeoutMs: 5_000 })
      assert.equal(readFileSync(join(f.cwd, 'written.txt'), 'utf8'), 'written')
      await hub.promptAndWait(reviewer.id, 'write', { timeoutMs: 5_000 })
      assert.equal(captures(f.capture).filter((v) => v.kind === 'host' && v.id === 900).at(-1)?.error, true)
      writeFileSync(join(f.root, 'outside.txt'), 'untouched')
      symlinkSync(f.root, join(f.cwd, 'escape'))
      await hub.promptAndWait(worker.id, 'symlink-read', { timeoutMs: 5_000 })
      await hub.promptAndWait(worker.id, 'symlink-write', { timeoutMs: 5_000 })
      assert.equal(captures(f.capture).filter((v) => v.kind === 'host' && [901, 902].includes(v.id)).every((v) => v.error), true)
      assert.equal(readFileSync(join(f.root, 'outside.txt'), 'utf8'), 'untouched')
      await assert.rejects(hub.createSession('gemini', { cwd: f.cwd, hubTools: false,
        mcpServers: [{ type: 'stdio', name: 'trident', command: 'no', args: [] }] }), { code: 'bad_request' })
      const calls = captures(f.capture)
      const launches = calls.filter((v) => v.kind === 'gemini')
      assert.equal(launches.length, 2)
      const homes = launches.map((v) => v.env.HOME)
      assert.notEqual(homes[0], homes[1])
      assert.equal(f.launchEnvironments.length, 2)
      for (const env of f.launchEnvironments) {
        assert.deepEqual(Object.keys(env).sort(), ['PATH', 'HOME', 'GEMINI_CLI_HOME', 'TMPDIR', 'XDG_CACHE_HOME', 'GEMINI_API_KEY', 'CODEX_HOME', 'HTTPS_PROXY'].sort())
        assert.equal(env.HTTPS_PROXY, httpsProxy)
        assert.equal(env.HTTP_PROXY, undefined)
      }
      for (const call of launches) {
        // macOS may add its numeric text-encoding hint after exec; it is never supplied by the hub.
        if (call.env.__CF_USER_TEXT_ENCODING !== undefined) assert.match(call.env.__CF_USER_TEXT_ENCODING, /^(?:0x[0-9a-f]+|[0-9]+):(?:0x[0-9a-f]+|[0-9]+):(?:0x[0-9a-f]+|[0-9]+)$/iu)
        assert.deepEqual(Object.keys(call.env).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort(), ['GEMINI_CLI_HOME', 'HOME', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'HTTPS_PROXY'].sort())
        assert.equal(call.env.HTTPS_PROXY, httpsProxy)
        assert.equal(call.env.HTTP_PROXY, undefined)
        assert.equal(call.keyPresent, true)
        assert.equal(realpathSync(call.env.HOME), call.env.HOME)
        assert.equal(lstatSync(call.env.HOME).mode & 0o777, 0o700)
        assert.ok(call.argv.includes('none'))
        assert.ok(call.argv.includes('--allowed-mcp-server-names'))
        assert.ok(call.env.HOME.startsWith(join(f.project, '.trident', 'runs', 'tsk_fake', 'gemini')))
      }
      const configs = calls.filter((v) => v.kind === 'codex')
      assert.equal(new Set(configs.map((v) => v.env.CODEX_HOME)).size, 2)
      for (const call of configs) {
        for (const name of ['gemini_worker', 'gemini_reviewer']) assert.ok(call.config.includes(`[permissions.${name}]`))
        for (const name of ['.trident', '.ssh', '.codex', '.claude', '.config/gh', 'Library/Keychains']) {
          assert.ok(call.config.includes(`${JSON.stringify(join(homedir(), name))} = "deny"`))
        }
        const reviewerProfile = call.config.split('[permissions.gemini_reviewer.filesystem]')[1]
        assert.ok(!reviewerProfile.includes(`${JSON.stringify(f.cwd)} = "write"`))
        assert.equal(lstatSync(join(call.env.CODEX_HOME, 'config.toml')).mode & 0o777, 0o600)
      }
      assert.equal(calls.filter((v) => v.kind === 'session/new').every((v) => v.params.mcpServers.length === 0), true)
      assert.equal(readFileSync(f.capture, 'utf8').includes('fictional-gemini-secret'), false)
      assert.equal(JSON.stringify(errors).includes('fictional-gemini-secret'), false)
      await hub.dispose()
      hub = createHub({ ...options, bus: createEventBus() })
      await hub.promptAndWait(reviewer.id, 'write', { timeoutMs: 5_000 })
      await hub.promptAndWait(worker.id, 'execute', { timeoutMs: 5_000 })
      assert.equal(captures(f.capture).filter((v) => v.kind === 'host' && v.id === 900).at(-1)?.error, true)
      assert.ok(captures(f.capture).some((v) => v.kind === 'session/load'))
      assert.ok(captures(f.capture).some((v) => v.kind === 'model' && v.model === 'new'))
      const restored = captures(f.capture).filter((v) => v.kind === 'gemini').slice(2)
      assert.equal(restored.length, 2)
      assert.deepEqual(new Set(restored.map((v) => v.env.HOME)), new Set(homes))
      assert.equal(new Set(captures(f.capture).filter((v) => v.kind === 'codex').map((v) => v.env.CODEX_HOME)).size, 4)
    } finally {
      try { await hub.dispose() } finally {
        store.close()
        f.restore()
      }
    }
  })

  it('fails closed without a scoped sandbox and refuses task path traversal', async () => {
    const f = fixture()
    const adapter = createAcpAdapter({ descriptor: f.descriptor, logger: createLogger([]) })
    try {
      await assert.rejects(adapter.start(), { code: 'not_supported' })
      assert.equal(existsSync(f.capture), false)
      assert.throws(() => createAcpAdapter({ descriptor: f.descriptor, logger: createLogger([]),
        geminiSession: { id: 'ses_fake', cwd: f.cwd, hubTools: false, tags: ['task:../escape'] } }), { code: 'bad_request' })
    } finally { await adapter.stop(); f.restore() }
  })

  it('refuses a symlinked session state directory before launching Gemini', { skip: process.platform !== 'darwin' }, async () => {
    const f = fixture()
    const states = join(f.project, '.trident', 'runs', 'tsk_fake', 'gemini')
    mkdirSync(states, { recursive: true })
    symlinkSync(f.root, join(states, 'ses_link'))
    const adapter = createAcpAdapter({ descriptor: f.descriptor, logger: createLogger([]),
      geminiSession: { id: 'ses_link', cwd: f.cwd, access: 'workspace-write', hubTools: false, tags: ['task:tsk_fake'] } })
    try {
      await assert.rejects(adapter.start(), { code: 'bad_request' })
      assert.equal(existsSync(f.capture), false)
      assert.equal(existsSync(join(f.root, 'home')), false)
    } finally { try { await adapter.stop() } finally { f.restore() } }
  })

  it('still reclaims its live child when initial identity inspection fails', async () => {
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    const original = childProcess.execFile
    const patched = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
      if (values[0] !== '/bin/ps' && values[0] !== '/usr/bin/pgrep') return Reflect.apply(original, childProcess, values)
      const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      queueMicrotask(() => callback(Object.assign(new Error('Inspection denied'), { code: 'EPERM' }), '', ''))
      return new ChildProcess()
    })
    syncBuiltinESMExports()
    try {
      await trackProcessTree(owner)
      signalTree(owner, 'SIGTERM')
      assert.notEqual(await awaitGroupExit(owner, 100, 1_000), 'survived')
      assert.throws(() => process.kill(owner.pid!, 0), { code: 'ESRCH' })
    } finally {
      signalTree(owner, 'SIGKILL')
      await awaitGroupExit(owner, 100, 1_000)
      patched.mock.restore()
      syncBuiltinESMExports()
    }
  })

  it('does not signal a reused identity through the stale process group', { skip: process.platform !== 'darwin' }, async () => {
    const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    const stale = new ChildProcess()
    Object.defineProperty(stale, 'pid', { value: peer.pid })
    let generation = 1
    const original = childProcess.execFile
    const patched = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
      if (values[0] !== '/bin/ps' && values[0] !== '/usr/bin/pgrep') return Reflect.apply(original, childProcess, values)
      const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      queueMicrotask(() => {
        if (values[0] === '/bin/ps') callback(null, `birth-${generation} S\n`, '')
        else callback(Object.assign(new Error('No children'), { code: 1, stderr: '' }), '', '')
      })
      return new ChildProcess()
    })
    syncBuiltinESMExports()
    try {
      await trackProcessTree(stale)
      generation++
      signalTree(stale, 'SIGTERM')
      assert.notEqual(await awaitGroupExit(stale, 100, 100), 'survived')
      assert.doesNotThrow(() => process.kill(peer.pid!, 0))
    } finally {
      signalTree(peer, 'SIGKILL')
      await awaitGroupExit(peer, 100, 1_000)
      patched.mock.restore()
      syncBuiltinESMExports()
    }
  })

  it('allows cleanup when a tracked parent exits before its detached child is sampled', { skip: process.platform !== 'darwin' }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-orphan-window-')))
    const trigger = join(root, 'fork')
    const ready = join(root, 'ready')
    const orphanPid = join(root, 'orphan.pid')
    const lease = join(root, 'lease')
    writeFileSync(lease, 'test-owned lifetime')
    const owner = spawn(process.execPath, ['-e', `
      const fs = require('node:fs'); const { spawn } = require('node:child_process');
      fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(trigger)})) return;
        clearInterval(timer);
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(`const fs = require('node:fs'); setInterval(() => { if (!fs.existsSync(${JSON.stringify(lease)})) process.exit(0) }, 25)`)}], { detached: true, stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(orphanPid)}, String(child.pid));
        child.unref(); process.exit(0);
      }, 1);
    `], { detached: true, stdio: 'ignore' })
    const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    // The orphan is deliberately absent: after reparenting, pgrep -P cannot
    // recover this relationship. Only actual parent liveness is mocked here.
    const restoreInspector = mockProcessInformation(() => [{ pid: owner.pid!, ppid: process.pid }])
    let escaped: number | null = null
    try {
      await trackProcessTree(owner)
      for (let i = 0; !existsSync(ready) && i < 1_500; i++) await pause(20)
      assert.ok(existsSync(ready))
      const exited = new Promise<void>((resolve) => owner.once('exit', () => resolve()))
      writeFileSync(trigger, 'fork and exit')
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([exited, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Fixture parent did not exit')), 30_000)
        })])
      } finally { if (deadline !== undefined) clearTimeout(deadline) }
      assert.ok(existsSync(orphanPid))
      escaped = Number(readFileSync(orphanPid, 'utf8'))
      assert.ok(Number.isSafeInteger(escaped) && escaped > 0)
      assert.doesNotThrow(() => process.kill(escaped!, 0))
      assert.throws(() => process.kill(-owner.pid!, 0), { code: 'ESRCH' })
      assert.equal(await whenGroupGone(owner, 100), true)
      assert.notEqual(await awaitGroupExit(owner, 100, 100), 'survived')
      assert.doesNotThrow(() => process.kill(peer.pid!, 0))
      // An unobserved orphan does not prevent best-effort cleanup from completing.
      rmSync(lease)
      for (let i = 0; i < 1_500; i++) {
        try { process.kill(escaped, 0) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
          throw error
        }
        await pause(20)
      }
      assert.throws(() => process.kill(escaped!, 0), { code: 'ESRCH' })
      assert.equal(await whenGroupGone(owner, 100), true)
      assert.notEqual(await awaitGroupExit(owner, 100, 100), 'survived')
    } finally {
      // Revoking this fixture's lifetime never signals an unobserved PID.
      rmSync(lease, { force: true })
      signalTree(owner, 'SIGKILL')
      signalTree(peer, 'SIGKILL')
      await Promise.all([awaitGroupExit(owner, 100, 100), awaitGroupExit(peer, 100, 1_000)])
      restoreInspector()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reclaims observed detached descendants without requiring lineage proof', { skip: process.platform !== 'darwin' }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-tree-test-')))
    const pids = join(root, 'pids.json')
    const lifetime = join(root, 'alive')
    writeFileSync(lifetime, 'test-owned')
    const owner = spawn(process.execPath, ['-e', `
      const {spawn}=require('node:child_process'); const fs=require('node:fs');
      const child=spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('node:fs');setInterval(()=>{if(!fs.existsSync(${JSON.stringify(lifetime)}))process.exit(0)},25)`)}],{detached:true,stdio:'ignore'});
      fs.writeFileSync(${JSON.stringify(pids)},JSON.stringify([process.pid,child.pid])); setInterval(()=>{},1000)
    `], { detached: true, stdio: 'ignore' })
    const peer = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
    const restoreInspector = mockProcessInformation(() => [
      { pid: owner.pid!, ppid: process.pid },
      ...(existsSync(pids) ? [{ pid: (JSON.parse(readFileSync(pids, 'utf8')) as number[])[1]!, ppid: owner.pid! }] : []),
    ])
    try {
      await trackProcessTree(owner)
      for (let i = 0; !existsSync(pids) && i < 1_500; i++) await pause(20)
      assert.ok(existsSync(pids))
      await pause(250)
      signalTree(owner, 'SIGTERM')
      assert.notEqual(await awaitGroupExit(owner, 1_000, 1_000), 'survived')
      const ids = JSON.parse(readFileSync(pids, 'utf8')) as number[]
      for (const pid of ids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.doesNotThrow(() => process.kill(peer.pid!, 0))
    } finally {
      rmSync(lifetime, { force: true })
      signalTree(owner, 'SIGKILL'); signalTree(peer, 'SIGKILL')
      await Promise.all([awaitGroupExit(owner, 100, 1_000), awaitGroupExit(peer, 100, 1_000)])
      restoreInspector()
      await pause(100)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

it('real Codex worker/reviewer file probes use the generated profiles without a model', { skip: process.platform !== 'darwin' }, async (t) => {
  const control = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'],
    { encoding: 'utf8', timeout: GEMINI_LAUNCH_WAIT_MS })
  if (control.status === 71 && /sandbox_apply: (Operation not permitted|Permission denied)/u.test(control.stderr)) {
    t.skip('The outer macOS sandbox denied sandbox_apply before Codex lookup.')
    return
  }
  assert.equal(control.status, 0, control.error?.message ?? control.stderr)
  // The fixture prepends a fake Codex. Preserve the search path used by this preflight.
  const hostPath = process.env.PATH
  const version = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: GEMINI_LAUNCH_WAIT_MS })
  const code = (version.error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EPERM' || code === 'EACCES') {
    t.skip('Access to the Codex executable was denied.')
    return
  }
  assert.equal(version.status, 0, version.error?.message ?? version.stderr)
  const sensitive = ['.trident', '.ssh', '.codex', '.claude', '.config/gh', 'Library/Keychains']
    .map((name) => join(homedir(), name)).filter((dir) => {
      try {
        accessSync(dir, constants.R_OK)
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EPERM' || code === 'EACCES') return false
        throw error
      }
    })
  if (!sensitive.length) {
    t.skip('No readable sensitive directory is available for the directory metadata probe.')
    return
  }
  const f = fixture()
  const adapters = ['workspace-write', 'read-only'].map((access, index) => createAcpAdapter({
    descriptor: f.descriptor, logger: createLogger([]), initTimeoutMs: GEMINI_LAUNCH_WAIT_MS,
    geminiSession: { id: `ses_probe_${index}`, cwd: f.cwd, access: access as SessionAccess, hubTools: false, tags: ['task:tsk_fake'] },
  }))
  let nestedDenied = false
  try {
    for (const adapter of adapters) {
      try { await adapter.start() } catch (error) {
        if (!(error instanceof TridentError) || !error.message.includes('进程树身份')) throw error
        t.diagnostic('Outer sandbox refused process identity inspection; the fake launcher captured the immutable profile before failing closed.')
      }
    }
    const configs = captures(f.capture).filter((v) => v.kind === 'codex')
    const links = sensitive.map((target, index) => {
      const link = join(f.cwd, `sensitive-link-${index}`)
      symlinkSync(target, link)
      return link
    })
    for (const profile of ['gemini_worker', 'gemini_reviewer']) {
      const call = configs.find((v) => v.args.includes(profile))!
      assert.ok(call)
      const state = dirname(call.env.HOME)
      const script = `
        const fs = require('node:fs');
        const write = file => { try { fs.writeFileSync(file, 'no secrets'); return true } catch { return false } };
        const open = file => { try { fs.closeSync(fs.openSync(file, 'r')); return true } catch { return false } };
        process.stdout.write(JSON.stringify({
          workspace: write(${JSON.stringify(join(f.cwd, `probe-${profile}`))}),
          state: write(${JSON.stringify(join(state, 'probe'))}),
          outside: write(${JSON.stringify(join(f.root, 'outside-probe'))}),
          sensitive: ${JSON.stringify(sensitive)}.map(open),
          symlink: ${JSON.stringify(links)}.map(open),
          privateConfig: open(${JSON.stringify(join(call.env.CODEX_HOME, 'config.toml'))})
        }));
      `
      try {
        const { stdout } = await execFixture('codex', ['sandbox', '-P', profile, '-C', f.cwd, '--',
          '/usr/bin/env', '-u', 'CODEX_HOME', process.execPath, '-e', script], {
          // Two fresh execs (codex, then node), each of which can queue for seconds in the OS exec check under npm test.
          cwd: f.cwd, env: { ...call.env, PATH: hostPath }, timeout: 120_000,
        })
        assert.deepEqual(JSON.parse(stdout), {
          workspace: profile === 'gemini_worker', state: true, outside: false,
          sensitive: sensitive.map(() => false), symlink: links.map(() => false), privateConfig: false,
        })
      } catch (error) {
        const failure = error as { stderr?: string; message?: string }
        const text = `${failure.stderr ?? ''} ${failure.message ?? ''}`
        if (/sandbox_apply:.*(?:Operation not permitted|Permission denied)|nested sandbox.*(?:denied|not permitted)/iu.test(text)) {
          nestedDenied = true
          t.skip('Outer sandbox explicitly denied sandbox_apply / nested sandbox; CEO must run this file probe outside it.')
          return
        }
        throw error
      }
    }
  } finally {
    try {
      const stopped = await Promise.allSettled(adapters.map((adapter) => adapter.stop()))
      const failure = stopped.find((result) => result.status === 'rejected')
      if (!nestedDenied && failure?.status === 'rejected') throw failure.reason
    } finally { f.restore() }
  }
})

it('Gemini wrapper failure never invokes the ACP runtime or exposes the fictional key', async () => {
  const f = fixture()
  writeFileSync(join(f.root, 'codex'), '#!/bin/sh\nexit 23\n', { mode: 0o700 })
  chmodSync(join(f.root, 'codex'), 0o700)
  const errors: unknown[] = []
  const adapter = createAcpAdapter({ descriptor: f.descriptor, logger: createLogger(errors),
    geminiSession: { id: 'ses_fail', cwd: f.cwd, hubTools: false, access: 'workspace-write', tags: ['task:tsk_fake'] } })
  try {
    await assert.rejects(adapter.start(), { code: process.platform === 'darwin' ? 'adapter_failed' : 'not_supported' })
    assert.equal(existsSync(f.capture), false)
    assert.equal(JSON.stringify(errors).includes('fictional-gemini-secret'), false)
  } finally { try { await adapter.stop() } finally { f.restore() } }
})


it('Gemini ordinary sessions retain ask/deny and restore a deliberately cancelled process', { skip: process.platform !== 'darwin' }, async () => {
  for (const policy of ['ask', 'deny'] as const) {
    const f = fixture()
    let asked = 0
    const adapter = createAcpAdapter({ descriptor: f.descriptor, logger: createLogger([]), permissionPolicy: policy, initTimeoutMs: GEMINI_LAUNCH_WAIT_MS,
      askPermission: async () => { asked++; return 'yes' },
      geminiSession: { id: `ses_ordinary_${policy}`, cwd: f.cwd, access: 'workspace-write', hubTools: true } })
    try {
      const created = await adapter.createSession({ cwd: f.cwd, access: 'workspace-write', hubTools: true, model: 'new' })
      await adapter.prompt(created.externalId, [{ type: 'text', text: 'execute' }])
      assert.equal(asked, policy === 'ask' ? 1 : 0)
      assert.equal(captures(f.capture).find((row) => row.kind === 'host' && row.id === 903)?.result.outcome.optionId, policy === 'ask' ? 'yes' : 'no')
      assert.equal(captures(f.capture).find((row) => row.kind === 'gemini')?.argv.includes('--allowed-mcp-server-names'), false)
      const pending = adapter.prompt(created.externalId, [{ type: 'text', text: 'hang' }])
      void pending.catch(() => undefined)
      for (let i = 0; !captures(f.capture).some((row) => row.kind === 'prompt' && row.text === 'hang') && i < 100; i++) await pause(10)
      assert.ok(captures(f.capture).some((row) => row.kind === 'prompt' && row.text === 'hang'))
      await adapter.cancel(created.externalId)
      assert.equal((await pending).stopReason, 'cancelled')
      assert.equal((await adapter.prompt(created.externalId, [{ type: 'text', text: 'continue' }])).stopReason, 'end_turn')
      assert.ok(captures(f.capture).some((row) => row.kind === 'session/load'))
      assert.equal(captures(f.capture).filter((row) => row.kind === 'model' && row.model === 'new').length, 2)
      await adapter.closeSession(created.externalId)
    } finally { try { await adapter.stop() } finally { f.restore() } }
  }
})

describe('session opener tags', () => {
  const openerHandler = (calls: Call[]) => createHttpHandler({
    core: {
      tasks: createTasks([]),
      logger: createLogger([]),
      bus: { size: 0 },
      store: {
        getSession: (id: string) => id === 'ses_1' ? { id, agentId: 'codex', tags: ['opened-by:codex', 'old'] } : null,
      },
      hub: {
        descriptors: [],
        createSession: async (agentId: string, opts: { tags?: string[] }) => {
          calls.push({ name: 'createSession', args: [agentId, opts.tags] })
          return { id: 'ses_new', agentId, tags: opts.tags }
        },
        setSessionTags: async (...args: unknown[]) => { calls.push({ name: 'setSessionTags', args }) },
        session: (id: string) => ({ id }),
      },
      orchestrator: {
        relay: async (_req: unknown, origin: unknown) => {
          calls.push({ name: 'relay', args: [origin] })
          return { targetSessionId: 'ses_new' }
        },
        broadcast: async (_req: unknown, origin: unknown) => {
          calls.push({ name: 'broadcast', args: [origin] })
          return { results: [] }
        },
      },
    } as unknown as TridentCore,
    token: 'token',
    webDist: null,
    version: 'test',
    cwdDefault: '/project',
    authority: {
      caller: async (req) => req.headers['x-trident-caller']
        ? { kind: 'agent' as const, agentId: String(req.headers['x-trident-caller']) }
        : { kind: 'owner' as const },
      requireDirect: async () => {},
      requireManage: async () => {},
      requireOwner: () => {},
    },
  })

  it('records who opened a session and ignores openers the request claims', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(openerHandler(calls))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      const body = { agentId: 'codex', cwd: '/project', tags: ['keep', 'opened-by:owner'] }
      assert.equal((await request(server.url, 'POST', '/api/sessions', { ...body, tags: ['keep', 'opened-by:codex'] })).status, 200)
      assert.equal((await request(server.url, 'POST', '/api/sessions', body, 'claude')).status, 200)
      // The caller's own tags keep the usual allowance; the opener does not use it up.
      const many = { ...body, tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`) }
      assert.equal((await request(server.url, 'POST', '/api/sessions', many)).status, 400)
      assert.equal((await request(server.url, 'POST', '/api/sessions', { ...body, tags: many.tags.slice(1) })).status, 200)
      assert.deepEqual(calls.slice(2).map((call) => (call.args[1] as string[]).length), [21])
      calls.splice(2)
      assert.deepEqual(calls, [
        { name: 'createSession', args: ['codex', ['keep', 'opened-by:owner']] },
        { name: 'createSession', args: ['codex', ['keep', 'opened-by:claude']] },
      ])
    } finally {
      await server.close()
    }
  })

  it('keeps the recorded opener through tag edits', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(openerHandler(calls))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      assert.equal((await request(server.url, 'PATCH', '/api/sessions/ses_1', { tags: ['archived', 'opened-by:owner'] })).status, 200)
      assert.equal((await request(server.url, 'PATCH', '/api/sessions/ses_1', { tags: [] })).status, 200)
      const twenty = Array.from({ length: 20 }, (_, index) => `tag-${index}`)
      assert.equal((await request(server.url, 'PATCH', '/api/sessions/ses_1', { tags: twenty })).status, 200)
      assert.deepEqual(calls, [
        { name: 'setSessionTags', args: ['ses_1', ['archived', 'opened-by:codex']] },
        { name: 'setSessionTags', args: ['ses_1', ['opened-by:codex']] },
        { name: 'setSessionTags', args: ['ses_1', [...twenty, 'opened-by:codex']] },
      ])
    } finally {
      await server.close()
    }
  })

  it('passes the caller as the opener of relayed and broadcast sessions', async (context) => {
    const calls: Call[] = []
    let server: Awaited<ReturnType<typeof listen>>
    try {
      server = await listen(openerHandler(calls))
    } catch (error) {
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }
    try {
      assert.equal((await request(server.url, 'POST', '/api/relay', { fromSessionId: 'ses_1', toAgentId: 'codex' })).status, 200)
      assert.equal((await request(server.url, 'POST', '/api/broadcast', { text: 'hi', agentIds: ['codex'], cwd: '/project' }, 'claude')).status, 200)
      assert.deepEqual(calls, [
        { name: 'relay', args: [{ openedBy: 'owner' }] },
        { name: 'broadcast', args: [{ openedBy: 'claude' }] },
      ])
    } finally {
      await server.close()
    }
  })
})

describe('Host allow-list and /api/-only CORS', () => {
  const secretToken = 'tok_secret_boot_fixture'

  const createWebFixture = (): { dir: string; cleanup: () => void } => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-http-host-cors-')))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><!--TRIDENT_BOOT--></head><body>studio</body></html>\n')
    writeFileSync(join(dir, 'app.js'), 'export const ready = true\n')
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  }

  const createGuardedSetup = (webDist: string, pingCalls: { count: number }) => {
    const core = {
      tasks: createTasks([]),
      logger: createLogger([]),
      bus: {
        size: 0,
        subscribe: () => () => {},
      },
      hub: {
        descriptors: [],
        health: async () => [],
        models: () => null,
        efforts: () => null,
        sessions: () => [],
      },
    } as unknown as TridentCore
    const handler = createHttpHandler({
      core,
      token: secretToken,
      webDist,
      version: 'test-version',
      cwdDefault: '/project',
      authority: {
        caller: async () => {
          pingCalls.count += 1
          return { kind: 'owner' }
        },
        requireDirect: async () => {},
        requireManage: async () => {},
        requireOwner: () => {},
      },
    })
    return { core, handler }
  }

  const corsHeaderNames = (headers: Record<string, unknown>): string[] => (
    Object.keys(headers).filter((name) => name.toLowerCase().startsWith('access-control-'))
  )

  it('enforces Host on HTTP and WS and restricts CORS to /api/ over real sockets', async (context) => {
    const web = createWebFixture()
    const pingCalls = { count: 0 }
    const { core, handler } = createGuardedSetup(web.dir, pingCalls)
    const server = createServer(handler)
    const closeWs = attachWebSocket({
      core,
      token: secretToken,
      server,
      version: 'test-version',
      cwdDefault: '/project',
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
    } catch (error) {
      await closeWs()
      web.cleanup()
      if (!listenDenied(error)) throw error
      context.skip('sandbox does not permit listening on 127.0.0.1')
      return
    }

    const port = (server.address() as AddressInfo).port
    const rawHttp = (
      method: string,
      path: string,
      headers: Record<string, string>,
    ): Promise<Reply> => new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers,
        timeout: 5_000,
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.once('end', () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      req.once('timeout', () => req.destroy(new Error('HTTP test request timed out')))
      req.once('error', reject)
      req.end()
    })

    const rawUpgrade = (
      path: string,
      hostHeader: string,
    ): Promise<{ upgraded: boolean; status: number }> => new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path,
        headers: {
          Host: hostHeader,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
        timeout: 5_000,
      })
      req.once('upgrade', (res, socket) => {
        socket.destroy()
        resolve({ upgraded: true, status: res.statusCode ?? 101 })
      })
      req.once('response', (res) => {
        res.resume()
        res.once('end', () => resolve({ upgraded: false, status: res.statusCode ?? 0 }))
      })
      req.once('timeout', () => req.destroy(new Error('WS upgrade test timed out')))
      req.once('error', reject)
      req.end()
    })

    try {
      const home = await rawHttp('GET', '/', {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://localhost:3000',
      })
      assert.equal(home.status, 200)
      assert.equal(home.body.includes(secretToken), true)
      assert.equal(home.headers['access-control-allow-origin'], undefined)
      assert.deepEqual(corsHeaderNames(home.headers), [])

      for (const staticPath of ['/app.js', '/spa/fallback']) {
        const asset = await rawHttp('GET', staticPath, {
          Host: `127.0.0.1:${port}`,
          Origin: 'http://localhost:3000',
        })
        assert.equal(asset.status, 200)
        assert.deepEqual(corsHeaderNames(asset.headers), [])
      }

      const ping = await rawHttp('GET', '/api/ping', {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${secretToken}`,
      })
      assert.equal(ping.status, 200)
      assert.equal(ping.headers['access-control-allow-origin'], 'http://localhost:3000')

      for (const nonApiPath of ['/', '/app.js', '/spa/fallback']) {
        const preflight = await rawHttp('OPTIONS', nonApiPath, {
          Host: `127.0.0.1:${port}`,
          Origin: 'http://localhost:3000',
        })
        assert.deepEqual(corsHeaderNames(preflight.headers), [])
        assert.equal(preflight.headers.vary, undefined)
      }

      const apiPreflight = await rawHttp('OPTIONS', '/api/ping', {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://localhost:3000',
      })
      assert.equal(apiPreflight.status, 204)
      assert.equal(apiPreflight.headers['access-control-allow-origin'], 'http://localhost:3000')

      const callsBeforeEvil = pingCalls.count
      const wrongPort = port === 65535 ? 1 : port + 1
      for (const badHost of [`evil.example:${port}`, `127.0.0.1:${wrongPort}`, `0.0.0.0:${port}`, `[::]:${port}`, 'localhost']) {
        for (const [method, path] of [['GET', '/'], ['OPTIONS', '/api/ping'], ['GET', '/api/ping']] as const) {
          const rejected = await rawHttp(method, path, {
            Host: badHost,
            Origin: 'http://localhost:3000',
            Authorization: `Bearer ${secretToken}`,
          })
          assert.equal(rejected.status, 421)
          assert.deepEqual(JSON.parse(rejected.body), {
            error: { code: 'bad_request', message: 'host not allowed' },
          })
          assert.equal(rejected.body.includes(secretToken), false)
          assert.deepEqual(corsHeaderNames(rejected.headers), [])
        }
      }
      assert.equal(pingCalls.count, callsBeforeEvil)

      for (const allowedHost of [`localhost:${port}`, `LOCALHOST:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
        assert.equal((await rawHttp('GET', '/', { Host: allowedHost })).status, 200)
        assert.equal((await rawHttp('GET', '/api/ping', {
          Host: allowedHost,
          Authorization: `Bearer ${secretToken}`,
        })).status, 200)
      }

      for (const badHost of [`evil.example:${port}`, `127.0.0.1:${wrongPort}`, `0.0.0.0:${port}`, 'localhost']) {
        const wsRejected = await rawUpgrade(`/ws?token=${secretToken}`, badHost)
        assert.deepEqual(wsRejected, { upgraded: false, status: 421 })
      }
      for (const allowedHost of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
        const wsAccepted = await rawUpgrade(`/ws?token=${secretToken}`, allowedHost)
        assert.deepEqual(wsAccepted, { upgraded: true, status: 101 })
      }
    } finally {
      await closeWs()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      web.cleanup()
    }
  })

  it('accepts any loopback IP literal and a portless Host only on port 80', () => {
    const at = (host: string | undefined, localPort: number): boolean =>
      isAllowedHost({ headers: host === undefined ? {} : { host }, socket: { localPort } } as unknown as IncomingMessage)
    assert.equal(at('127.0.0.2:4317', 4317), true)
    assert.equal(at('localhost', 80), true)
    assert.equal(at('127.0.0.1', 80), true)
    assert.equal(at('localhost:80', 80), true)
    assert.equal(at('localhost', 4317), false)
    assert.equal(at('localhost:80', 4317), false)
    assert.equal(at('evil.example', 80), false)
    assert.equal(at('127.0.0.1.evil.example:4317', 4317), false)
    assert.equal(at(undefined, 4317), false)
  })

  it('rejects missing or mismatched Host and withholds non-/api/ CORS without a listener', async () => {
    const web = createWebFixture()
    const pingCalls = { count: 0 }
    const { core, handler } = createGuardedSetup(web.dir, pingCalls)
    const server = createServer(handler)
    const closeWs = attachWebSocket({
      core,
      token: secretToken,
      server,
      version: 'test-version',
      cwdDefault: '/project',
    })
    const invoke = async (
      method: string,
      path: string,
      headers: Record<string, string>,
      headersDistinct?: Record<string, string[]>,
    ): Promise<Reply> => {
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = method
      req.url = path
      req.headers = headers
      Object.assign(req, {
        socket: { localPort: 4317 },
        ...(headersDistinct === undefined ? {} : { headersDistinct }),
      })
      let body = ''
      const responseHeaders: Reply['headers'] = {}
      const res = Object.assign(new EventEmitter(), {
        statusCode: 0,
        setHeader(name: string, value: string | number) { responseHeaders[name.toLowerCase()] = String(value) },
        end(value?: string | Buffer) {
          body = value === undefined ? '' : Buffer.isBuffer(value) ? value.toString('utf8') : value
        },
      }) as unknown as ServerResponse
      await handler(req, res)
      return { status: res.statusCode, headers: responseHeaders, body }
    }

    try {
      const home = await invoke('GET', '/', {
        host: '127.0.0.1:4317',
        origin: 'http://localhost:3000',
      })
      assert.equal(home.status, 200)
      assert.equal(home.body.includes(secretToken), true)
      assert.deepEqual(corsHeaderNames(home.headers), [])

      const preflight = await invoke('OPTIONS', '/', {
        host: '127.0.0.1:4317',
        origin: 'http://localhost:3000',
      })
      assert.deepEqual(corsHeaderNames(preflight.headers), [])

      const ping = await invoke('GET', '/api/ping', {
        host: '127.0.0.1:4317',
        origin: 'http://localhost:3000',
        authorization: `Bearer ${secretToken}`,
      })
      assert.equal(ping.status, 200)
      assert.equal(ping.headers['access-control-allow-origin'], 'http://localhost:3000')

      for (const allowedHost of ['localhost:4317', 'LOCALHOST:4317', '127.0.0.1:4317', '[::1]:4317']) {
        assert.equal((await invoke('GET', '/', { host: allowedHost })).status, 200)
      }

      const beforeBad = pingCalls.count
      for (const badHeaders of [
        {},
        { host: 'evil.example:4317', origin: 'http://localhost:3000' },
        { host: '127.0.0.1:9999' },
        { host: '0.0.0.0:4317' },
        { host: '[::]:4317' },
        { host: 'localhost' },
      ] as Record<string, string>[]) {
        const rejected = await invoke('GET', '/', { ...badHeaders, authorization: `Bearer ${secretToken}` })
        assert.equal(rejected.status, 421)
        assert.deepEqual(JSON.parse(rejected.body), {
          error: { code: 'bad_request', message: 'host not allowed' },
        })
        assert.equal(rejected.body.includes(secretToken), false)
        assert.deepEqual(corsHeaderNames(rejected.headers), [])
      }
      const duplicateHost = await invoke(
        'GET',
        '/',
        { host: '127.0.0.1:4317' },
        { host: ['127.0.0.1:4317', 'evil.example:4317'] },
      )
      assert.equal(duplicateHost.status, 421)
      assert.equal(pingCalls.count, beforeBad)

      for (const wsHeaders of [{}, { host: 'evil.example:4317' }, { host: '127.0.0.1:9999' }] as Record<string, string>[]) {
        const req = Object.assign(Readable.from([]), {
          url: `/ws?token=${secretToken}`,
          headers: wsHeaders,
          socket: { localPort: 4317 },
        }) as unknown as IncomingMessage
        const socket = new PassThrough()
        const chunks: Buffer[] = []
        socket.on('data', (chunk: Buffer) => chunks.push(chunk))
        server.emit('upgrade', req, socket, Buffer.alloc(0))
        assert.equal(socket.destroyed, true)
        assert.match(Buffer.concat(chunks).toString('utf8'), /^HTTP\/1\.1 421 Misdirected Request\r\n/)
      }
    } finally {
      await closeWs()
      web.cleanup()
    }
  })
})
