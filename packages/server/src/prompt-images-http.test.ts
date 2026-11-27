import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Agent, createServer, request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { describe, it } from 'node:test'
import {
  CLAUDE_SHARED_TAG,
  TridentError,
} from '@trident/protocol'
import type {
  AgentDescriptor,
  ContentBlock,
  ImageInput,
  SessionRecord,
  StoredEvent,
} from '@trident/protocol'
import {
  createEventBus,
  createHub,
  createOrchestrator,
  createSessionStore,
  mockDescriptor,
} from '@trident/core'
import type { Logger, TaskSupervisor, TridentCore } from '@trident/core'
import { createAuthority } from './authority.js'
import { MAX_PROMPT_BODY_BYTES, createHttpHandler } from './http.js'

const TEST_TIMEOUT_MS = 15_000
const FOUR_MIB = 4 * 1024 * 1024
const MAX_IMAGE_BYTES = 5_000_000

const listenDenied = (error: unknown): boolean => (
  typeof error === 'object'
  && error !== null
  && 'code' in error
  && (error as { code?: unknown }).code === 'EPERM'
)

const withDeadline = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  const signal = AbortSignal.timeout(ms)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(`Timed out waiting for ${label} after ${ms}ms`))
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() { return this },
}

const stubTasks = (): TaskSupervisor => ({
  quotaHolds: () => [],
  quotaUsage: async () => [],
  clearQuotaHold: async () => {},
  org: async () => { throw new TridentError('bad_request', 'unused') },
  assign: async () => { throw new TridentError('bad_request', 'unused') },
  decide: async () => { throw new TridentError('bad_request', 'unused') },
  get: () => { throw new TridentError('task_not_found', 'unused') },
  list: () => [],
  wait: async () => { throw new TridentError('task_not_found', 'unused') },
  diff: async () => '',
  report: async () => '',
  start() {},
  beginDispose() {},
  dispose: async () => {},
})

type InMemoryReply = {
  status: number
  headers: Record<string, string>
  body: string
  json: () => unknown
}

const createMockResponse = (): {
  res: ServerResponse
  readBody: () => string
  headers: Record<string, string>
} => {
  const chunks: Buffer[] = []
  const headers: Record<string, string> = {}
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    writableEnded: false,
    headersSent: false,
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value)
    },
    writeHead(status: number, extra?: Record<string, string | number>) {
      this.statusCode = status
      this.headersSent = true
      if (extra) {
        for (const [key, value] of Object.entries(extra)) {
          headers[key.toLowerCase()] = String(value)
        }
      }
      return this
    },
    end(value?: string | Buffer) {
      if (value !== undefined) {
        chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value))
      }
      this.writableEnded = true
      this.headersSent = true
      res.emit('finish')
    },
  }) as unknown as ServerResponse
  return {
    res,
    readBody: () => Buffer.concat(chunks).toString('utf8'),
    headers,
  }
}

const invokeHandler = async (
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: {
    method: string
    path: string
    token?: string
    caller?: string
    headers?: Record<string, string | undefined>
    headersDistinct?: Record<string, string[]>
    body?: string | Buffer | Iterable<Buffer> | AsyncIterable<Buffer>
  },
): Promise<InMemoryReply> => {
  const stream = opts.body === undefined
    ? Readable.from([])
    : typeof opts.body === 'string' || Buffer.isBuffer(opts.body)
      ? Readable.from([Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)])
      : Readable.from(opts.body)
  const rawHeaders: Record<string, string | undefined> = {
    host: '127.0.0.1:4317',
    authorization: `Bearer ${opts.token ?? 'test-token'}`,
    ...(opts.caller === undefined ? {} : { 'x-trident-caller': opts.caller }),
    ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(opts.headers ?? {}),
  }
  const cleanHeaders: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value !== undefined) cleanHeaders[key.toLowerCase()] = value
  }
  const req = Object.assign(stream, {
    method: opts.method,
    url: opts.path,
    headers: cleanHeaders,
    socket: { localPort: 4317 },
    ...(opts.headersDistinct === undefined ? {} : { headersDistinct: opts.headersDistinct }),
  }) as unknown as IncomingMessage
  const { res, readBody, headers } = createMockResponse()
  await withDeadline(handler(req, res), TEST_TIMEOUT_MS, `${opts.method} ${opts.path}`)
  const body = readBody()
  return {
    status: res.statusCode,
    headers,
    body,
    json: () => JSON.parse(body) as unknown,
  }
}

const repeatedChunks = async function* (
  prefix: Buffer,
  middle: Buffer,
  count: number,
  suffix: Buffer,
): AsyncGenerator<Buffer> {
  yield prefix
  for (let index = 0; index < count; index += 1) {
    yield middle
  }
  yield suffix
}

type TestHarness = {
  workspaceDir: string
  repoDir: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  visionSession: SessionRecord
  plainSession: SessionRecord
  sharedSession: SessionRecord
  promptsSeen: Array<{ agentId: string; externalId: string; content: ContentBlock[] }>
  waitForTurnEnd: (sessionId: string, promptId: string) => Promise<StoredEvent>
  cleanup: () => Promise<void>
}

const createHarness = async (withOrgChart = false): Promise<TestHarness> => {
  const root = mkdtempSync(join(tmpdir(), 'trident-prompt-images-http-'))
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'workspace')
  const repoDir = join(root, 'repo')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  if (withOrgChart) {
    writeFileSync(join(repoDir, 'trident.org.json'), JSON.stringify({
      version: 1,
      members: [
        { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
        { agentId: 'mock', role: 'director', title: '总监', reach: 'hub', active: true },
        { agentId: 'plain', role: 'engineer', title: '工程师', reach: 'hub', active: true },
      ],
      project: {
        defaultAssignee: 'mock',
        review: false,
        limits: { maxRepairs: 1, maxReviewRounds: 1, turnTimeoutMs: 1000, stallMs: 1000 },
        setup: [['node']],
        preamble: [],
        checklist: [],
        gate: { protectedFiles: [], include: [], rules: [], commands: [] },
      },
    }))
  }

  const visionDescriptor: AgentDescriptor = {
    ...mockDescriptor,
    label: 'Vision Agent',
    acceptsImages: true,
  }
  const plainDescriptor: AgentDescriptor = {
    id: 'plain',
    kind: 'codex',
    label: 'Plain Agent',
    blurb: '不收图测试员工',
    transport: 'codex-exec',
    command: 'codex',
    args: [],
    enabled: true,
  }
  const claudeDescriptor: AgentDescriptor = {
    id: 'claude',
    kind: 'claude',
    label: 'Claude',
    blurb: 'CEO',
    acceptsImages: true,
    transport: 'acp',
    command: 'claude',
    args: [],
    enabled: true,
  }

  const store = createSessionStore({ dataDir })
  const bus = createEventBus()
  const hub = createHub({
    repoRoot: repoDir,
    store,
    bus,
    logger: noopLogger,
    descriptors: [visionDescriptor, plainDescriptor, claudeDescriptor],
    protectedPaths: [dataDir],
    healthRefreshMs: 0,
    stallWarnMs: 0,
    claude: { parkedPollMs: 0 },
  })
  const orchestrator = createOrchestrator({ hub, store, bus, logger: noopLogger })

  const promptsSeen: Array<{ agentId: string; externalId: string; content: ContentBlock[] }> = []

  const visionAdapter = hub.adapter('mock')
  visionAdapter.prompt = async (externalId, content) => {
    promptsSeen.push({ agentId: 'mock', externalId, content })
    const mapped = store.findByExternalId('mock', externalId)
    if (mapped !== null) {
      const textSummary = content
        .map((block) => {
          if (block.type === 'text') return block.text
          if (block.type === 'image') return `[${block.mimeType}:${block.data.length}]`
          return block.uri
        })
        .join(' ')
      const stored = store.appendEvent(mapped.id, {
        kind: 'message',
        sessionId: mapped.id,
        role: 'assistant',
        content: [{ type: 'text', text: `已收到：${textSummary}` }],
      })
      bus.publish(stored)
    }
    return { stopReason: 'end_turn' }
  }

  const plainAdapter = hub.adapter('plain')
  plainAdapter.prompt = async (externalId, content) => {
    promptsSeen.push({ agentId: 'plain', externalId, content })
    return { stopReason: 'end_turn' }
  }

  const visionSession = await hub.createSession(
    'mock',
    { cwd: workspaceDir, title: '图片测试会话' },
    AbortSignal.timeout(TEST_TIMEOUT_MS),
  )
  const plainSession = await hub.createSession(
    'plain',
    { cwd: workspaceDir, title: '纯文字会话' },
    AbortSignal.timeout(TEST_TIMEOUT_MS),
  )
  const sharedSession = store.createSession({
    id: 'ses_abcdef012345',
    agentId: 'claude',
    externalId: '11111111-1111-4111-8111-111111111111',
    cwd: workspaceDir,
    title: '共享会话',
    status: 'idle',
    model: null,
    effort: null,
    lastStopReason: null,
    error: null,
    tags: ['opened-by:owner', CLAUDE_SHARED_TAG],
    access: 'workspace-write',
    hubTools: true,
    leadTaskId: null,
    resumeId: null,
  })

  const authority = createAuthority({
    repoRoot: repoDir,
    knownAgents: ['mock', 'plain', 'claude'],
    logger: noopLogger,
  })

  const core = {
    hub,
    store,
    bus,
    orchestrator,
    tasks: stubTasks(),
    codexctl: {
      start: () => ({ id: 'c_1', command: 'list', args: [], status: 'succeeded', output: '', exitCode: 0, startedAt: 0, endedAt: 0 }),
      get: () => null,
      list: () => [],
      cancel() {},
      beginDispose() {},
      dispose: async () => {},
    },
    desktop: {} as TridentCore['desktop'],
    logger: noopLogger,
    dispose: async () => {},
  } as unknown as TridentCore

  const handler = createHttpHandler({
    core,
    token: 'test-token',
    webDist: null,
    version: '0.1.0-test',
    cwdDefault: workspaceDir,
    authority,
  })

  const waitForTurnEnd = (sessionId: string, promptId: string): Promise<StoredEvent> => new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(TEST_TIMEOUT_MS)
    const existing = hub.events(sessionId).find(
      (event) => event.kind === 'turn.end' && event.promptId === promptId,
    )
    if (existing !== undefined) {
      resolve(existing)
      return
    }
    const unsubscribe = bus.subscribe({ sessionIds: [sessionId], kinds: ['turn.end'] }, (event) => {
      if (event.kind === 'turn.end' && event.promptId === promptId) {
        cleanup()
        resolve(event)
      }
    })
    const onAbort = (): void => {
      cleanup()
      reject(new Error(`Timed out waiting for turn.end of ${promptId}`))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

  return {
    workspaceDir,
    repoDir,
    handler,
    visionSession,
    plainSession,
    sharedSession,
    promptsSeen,
    waitForTurnEnd,
    cleanup: async () => {
      try {
        await withDeadline(orchestrator.dispose(), 10_000, 'orchestrator dispose')
        await withDeadline(hub.dispose(), 10_000, 'hub dispose')
      } finally {
        store.close()
        rmSync(root, { recursive: true, force: true })
      }
    },
  }
}

describe('POST /api/sessions/:id/prompt with images and 413 body limits', () => {
  it('accepts valid large multi-image prompts (> 4 MiB, up to six 5 MB images) with 202 and supports wait/empty text', { timeout: TEST_TIMEOUT_MS }, async () => {
    const h = await createHarness(true)
    try {
      const maxImageBase64 = Buffer.alloc(MAX_IMAGE_BYTES, 0x5a).toString('base64')
      const sixMaxImages: ImageInput[] = Array.from({ length: 6 }, (_, index) => ({
        mimeType: index % 2 === 0 ? 'image/png' : 'image/jpeg',
        data: maxImageBase64,
      }))
      const largeBody = JSON.stringify({
        text: '请检查这六张大图',
        images: sixMaxImages,
      })
      assert.ok(Buffer.byteLength(largeBody) > 6 * 4 * Math.ceil(MAX_IMAGE_BYTES / 3))
      assert.ok(Buffer.byteLength(largeBody) < MAX_PROMPT_BODY_BYTES)

      // Stream as multiple chunks with no Content-Length header to exercise chunked path too.
      const bodyBuf = Buffer.from(largeBody)
      const midpoint = Math.floor(bodyBuf.length / 2)
      const accepted = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        caller: 'claude',
        body: [bodyBuf.subarray(0, midpoint), bodyBuf.subarray(midpoint)],
      })
      assert.equal(accepted.status, 202)
      const { promptId } = accepted.json() as { promptId: string }
      assert.match(promptId, /^prm_[0-9a-f]{12}$/)
      await h.waitForTurnEnd(h.visionSession.id, promptId)

      assert.equal(h.promptsSeen.length, 1)
      assert.equal(h.promptsSeen[0]?.content.length, 7)
      assert.deepEqual(h.promptsSeen[0]?.content[0], { type: 'text', text: '请检查这六张大图' })
      for (let index = 0; index < 6; index += 1) {
        assert.equal(h.promptsSeen[0]?.content[index + 1]?.type, 'image')
        assert.equal(
          (h.promptsSeen[0]?.content[index + 1] as Extract<ContentBlock, { type: 'image' }>).mimeType,
          index % 2 === 0 ? 'image/png' : 'image/jpeg',
        )
      }

      // Empty text + images on wait: true branch forwards images and omits `from` for owner requests.
      const smallWebp = Buffer.from('webp-bytes').toString('base64')
      const waited = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: JSON.stringify({
          text: '',
          images: [{ mimeType: 'image/webp', data: smallWebp }],
          wait: true,
          timeoutMs: 5_000,
        }),
      })
      assert.equal(waited.status, 200)
      const waitedBody = waited.json() as { promptId: string; stopReason: string }
      assert.equal(waitedBody.stopReason, 'end_turn')
      assert.deepEqual(h.promptsSeen[1]?.content, [
        { type: 'image', mimeType: 'image/webp', data: smallWebp },
      ])

      // Agent caller on wait: true branch also records `message.from` attribution.
      const agentWaited = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        caller: 'claude',
        body: JSON.stringify({
          text: '同步等待发图',
          images: [{ mimeType: 'image/webp', data: smallWebp }],
          wait: true,
          timeoutMs: 5_000,
        }),
      })
      assert.equal(agentWaited.status, 200)
      assert.equal(h.promptsSeen.length, 3)

      // Verify persisted `message.from` on both non-wait (`caller: 'claude'`), owner (`from` omitted), and wait (`caller: 'claude'`).
      const storedEventsReply = await invokeHandler(h.handler, {
        method: 'GET',
        path: `/api/sessions/${h.visionSession.id}/events`,
      })
      assert.equal(storedEventsReply.status, 200)
      const storedUserMessages = (storedEventsReply.json() as StoredEvent[]).filter(
        (event): event is Extract<StoredEvent, { kind: 'message' }> => (
          event.kind === 'message' && event.role === 'user'
        ),
      )
      assert.equal(storedUserMessages.length, 3)
      assert.deepEqual(storedUserMessages[0]?.from, { actor: 'claude', via: 'prompt' })
      assert.equal('from' in storedUserMessages[1]!, false)
      assert.deepEqual(storedUserMessages[2]?.from, { actor: 'claude', via: 'prompt' })

      // Caller authority rules remain enforced before reaching the hub.
      const guestDenied = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        caller: 'unregistered',
        body: JSON.stringify({
          text: '',
          images: [{ mimeType: 'image/webp', data: smallWebp }],
        }),
      })
      assert.equal(guestDenied.status, 403)
      assert.equal(h.promptsSeen.length, 3)

      const upwardDenied = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        caller: 'plain',
        body: JSON.stringify({
          text: '向上派活',
          images: [{ mimeType: 'image/webp', data: smallWebp }],
        }),
      })
      assert.equal(upwardDenied.status, 403)
      assert.equal(h.promptsSeen.length, 3)
    } finally {
      await h.cleanup()
    }
  })

  it('returns 413 in Chinese when prompt body exceeds 44 MiB across declared, missing, chunked, and forged Content-Length', { timeout: TEST_TIMEOUT_MS }, async () => {
    const h = await createHarness()
    try {
      const assertChinese413 = (reply: InMemoryReply): void => {
        assert.equal(reply.status, 413)
        assert.equal(reply.headers.connection, 'close')
        const payload = reply.json() as { error: { code: string; message: string } }
        assert.equal(payload.error.code, 'bad_request')
        assert.match(payload.error.message, /请求体过大.*44 MB/u)
      }

      // 1. Declared Content-Length > 44 MiB (even if body stream is tiny / forged).
      assertChinese413(await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        headers: { 'content-length': String(MAX_PROMPT_BODY_BYTES + 1) },
        body: '{"text":"tiny"}',
      }))

      const oneMiB = Buffer.alloc(1024 * 1024, 0x61)
      const prefix = Buffer.from('{"text":"')
      const suffix = Buffer.from('"}')

      // 2. Missing Content-Length (chunked stream) exceeding 44 MiB.
      assertChinese413(await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: repeatedChunks(prefix, oneMiB, 45, suffix),
      }))

      // 3. Forged small Content-Length (claims 16 bytes, actually streams 45 MiB).
      assertChinese413(await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        headers: { 'content-length': '16' },
        body: repeatedChunks(prefix, oneMiB, 45, suffix),
      }))

      // 4. Forged negative / non-numeric / comma-joined Content-Length with 45 MiB stream.
      for (const forged of ['-1', 'not-a-number', '', '16, 32']) {
        assertChinese413(await invokeHandler(h.handler, {
          method: 'POST',
          path: `/api/sessions/${h.visionSession.id}/prompt`,
          headers: { 'content-length': forged },
          body: repeatedChunks(prefix, oneMiB, 45, suffix),
        }))
      }

      // 6. Client stream aborts with an error while draining after exceeding 44 MiB: must not throw unhandled error.
      const abortAfterLimit = new PassThrough()
      const pendingReply = invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: abortAfterLimit,
      })
      abortAfterLimit.write(prefix)
      for (let index = 0; index < 45; index += 1) {
        abortAfterLimit.write(oneMiB)
      }
      const drainedReply = await pendingReply
      assertChinese413(drainedReply)
      abortAfterLimit.destroy(new Error('client disconnected after 413'))

      assert.equal(h.promptsSeen.length, 0)
    } finally {
      await h.cleanup()
    }
  })

  it('delegates validation to Hub: returns 400 on bad base64, bad MIME, non-array images, or missing text, and 501 when agent lacks image support', { timeout: TEST_TIMEOUT_MS }, async () => {
    const h = await createHarness()
    try {
      const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')

      // Bad base64 (including data: URI prefix and invalid characters) -> 400
      for (const badData of ['data:image/png;base64,iVBORw0KGgo=', 'not!valid!base64', '', 'AQ==\n']) {
        const res = await invokeHandler(h.handler, {
          method: 'POST',
          path: `/api/sessions/${h.visionSession.id}/prompt`,
          body: JSON.stringify({
            text: '检查图片',
            images: [{ mimeType: 'image/png', data: validPng }, { mimeType: 'image/png', data: badData }],
          }),
        })
        assert.equal(res.status, 400)
        const err = (res.json() as { error: { code: string; message: string } }).error
        assert.equal(err.code, 'bad_request')
        assert.match(err.message, /第 2 张图片.*base64/u)
      }

      // Bad MIME -> 400
      for (const badMime of ['application/pdf', 'image/svg+xml', 'text/plain']) {
        const res = await invokeHandler(h.handler, {
          method: 'POST',
          path: `/api/sessions/${h.visionSession.id}/prompt`,
          body: JSON.stringify({
            text: '检查附件',
            images: [{ mimeType: badMime, data: validPng }],
          }),
        })
        assert.equal(res.status, 400)
        const err = (res.json() as { error: { code: string; message: string } }).error
        assert.equal(err.code, 'bad_request')
        assert.match(err.message, /第 1 张图片.*格式暂不支持/u)
      }

      // Non-array images must NOT be swallowed or filtered by HTTP layer -> 400 from Hub on both wait=false and wait=true
      for (const wait of [false, true]) {
        for (const nonArray of [null, 'invalid', 123, { mimeType: 'image/png', data: validPng }]) {
          const res = await invokeHandler(h.handler, {
            method: 'POST',
            path: `/api/sessions/${h.visionSession.id}/prompt`,
            body: JSON.stringify({ text: '测试', images: nonArray, wait }),
          })
          assert.equal(res.status, 400)
          const err = (res.json() as { error: { code: string; message: string } }).error
          assert.equal(err.code, 'bad_request')
          assert.match(err.message, /图片列表必须是数组/u)
        }
      }

      // text must be a string; empty text with no images -> 400
      const missingText = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: JSON.stringify({ images: [{ mimeType: 'image/png', data: validPng }] }),
      })
      assert.equal(missingText.status, 400)
      assert.match((missingText.json() as { error: { message: string } }).error.message, /text must be a string/)

      const emptyBoth = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: JSON.stringify({ text: '   ', images: [] }),
      })
      assert.equal(emptyBoth.status, 400)
      assert.match((emptyBoth.json() as { error: { message: string } }).error.message, /文字.*图片/u)

      // Agent without acceptsImages: true -> 501 (not_supported) on both wait=false and wait=true; text-only still 202
      for (const wait of [false, true]) {
        const unsupported = await invokeHandler(h.handler, {
          method: 'POST',
          path: `/api/sessions/${h.plainSession.id}/prompt`,
          body: JSON.stringify({
            text: '带图发给不支持图片的员工',
            images: [{ mimeType: 'image/png', data: validPng }],
            wait,
          }),
        })
        assert.equal(unsupported.status, 501)
        const err = (unsupported.json() as { error: { code: string; message: string } }).error
        assert.equal(err.code, 'not_supported')
        assert.match(err.message, /Plain Agent.*暂不收图/u)
      }
      assert.equal(h.promptsSeen.length, 0)

      const textOnlyPlain = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.plainSession.id}/prompt`,
        body: JSON.stringify({ text: '只发文字没问题' }),
      })
      assert.equal(textOnlyPlain.status, 202)
      const { promptId } = textOnlyPlain.json() as { promptId: string }
      await h.waitForTurnEnd(h.plainSession.id, promptId)
      assert.equal(h.promptsSeen.length, 1)
      assert.equal(h.promptsSeen[0]?.agentId, 'plain')
    } finally {
      await h.cleanup()
    }
  })

  it('preserves the 4 MiB body limit and legacy 413 message on all non-prompt routes', { timeout: TEST_TIMEOUT_MS }, async () => {
    const h = await createHarness()
    try {
      const padding = ' '.repeat(FOUR_MIB + 512)
      const routes = [
        { path: '/api/sessions', payload: { agentId: 'mock', cwd: h.workspaceDir } },
        { path: `/api/sessions/${h.sharedSession.id}/park`, payload: { text: '暂存消息' } },
        { path: '/api/relay', payload: { fromSessionId: h.visionSession.id, toAgentId: 'mock' } },
        { path: '/api/broadcast', payload: { text: 'hi', agentIds: ['mock'], cwd: h.workspaceDir } },
        { path: '/api/pipelines', payload: { name: 'p', vars: [], steps: [] } },
        { path: '/api/tasks', payload: { project: h.repoDir, title: 't', brief: 'b', files: ['a.ts'] } },
      ]

      for (const route of routes) {
        const oversizedBody = JSON.stringify(route.payload) + padding
        // Both chunked (no Content-Length) and forged small Content-Length must reject at 4 MiB
        // without injecting `Connection: close` on non-prompt routes.
        for (const headers of [undefined, { 'content-length': '12' }]) {
          const reply = await invokeHandler(h.handler, {
            method: 'POST',
            path: route.path,
            headers,
            body: oversizedBody,
          })
          assert.equal(reply.status, 413, `expected 413 on ${route.path}`)
          assert.equal(reply.headers.connection, undefined, `must not force-close ${route.path}`)
          assert.deepEqual(reply.json(), {
            error: { code: 'bad_request', message: 'request body exceeds 4 MiB' },
          })
        }
      }
    } finally {
      await h.cleanup()
    }
  })

  it('persists image blocks on history events and exports data URIs in transcript Markdown', { timeout: TEST_TIMEOUT_MS }, async () => {
    const h = await createHarness()
    try {
      const pngData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
      const gifData = Buffer.from('GIF89a', 'ascii').toString('base64')

      const first = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: JSON.stringify({
          text: '请看这两张截图',
          images: [
            { mimeType: 'image/png', data: pngData },
            { mimeType: 'image/gif', data: gifData },
          ],
          wait: true,
          timeoutMs: 5_000,
        }),
      })
      assert.equal(first.status, 200)

      const secondGifData = Buffer.from('GIF87a', 'ascii').toString('base64')
      const second = await invokeHandler(h.handler, {
        method: 'POST',
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        body: JSON.stringify({
          text: '',
          images: [{ mimeType: 'image/gif', data: secondGifData }],
          wait: true,
          timeoutMs: 5_000,
        }),
      })
      assert.equal(second.status, 200)

      // 1. Historical events endpoint (`GET /api/sessions/:id/events`)
      const eventsReply = await invokeHandler(h.handler, {
        method: 'GET',
        path: `/api/sessions/${h.visionSession.id}/events`,
      })
      assert.equal(eventsReply.status, 200)
      const events = eventsReply.json() as StoredEvent[]
      const userMessages = events.filter(
        (event): event is Extract<StoredEvent, { kind: 'message' }> => (
          event.kind === 'message' && event.role === 'user'
        ),
      )
      assert.equal(userMessages.length, 2)
      assert.deepEqual(userMessages[0]?.content, [
        { type: 'text', text: '请看这两张截图' },
        { type: 'image', mimeType: 'image/png', data: pngData },
        { type: 'image', mimeType: 'image/gif', data: gifData },
      ])
      assert.deepEqual(userMessages[1]?.content, [
        { type: 'image', mimeType: 'image/gif', data: secondGifData },
      ])

      // 2. JSON export (`GET /api/sessions/:id/export?format=json`)
      const jsonExport = await invokeHandler(h.handler, {
        method: 'GET',
        path: `/api/sessions/${h.visionSession.id}/export?format=json`,
      })
      assert.equal(jsonExport.status, 200)
      const exportedJson = jsonExport.json() as { record: SessionRecord; events: StoredEvent[] }
      assert.equal(exportedJson.record.id, h.visionSession.id)
      assert.deepEqual(
        exportedJson.events.filter((e) => e.kind === 'message' && e.role === 'user'),
        userMessages,
      )

      // 3. Markdown export (`GET /api/sessions/:id/export?format=md`) renders data URIs
      const mdExport = await invokeHandler(h.handler, {
        method: 'GET',
        path: `/api/sessions/${h.visionSession.id}/export?format=md`,
      })
      assert.equal(mdExport.status, 200)
      assert.equal(mdExport.headers['content-type'], 'text/markdown; charset=utf-8')
      assert.ok(mdExport.body.includes('## 用户\n\n请看这两张截图\n'
        + `![image/png](data:image/png;base64,${pngData})\n`
        + `![image/gif](data:image/gif;base64,${gifData})\n`))
      assert.ok(mdExport.body.includes(`## 用户\n\n![image/gif](data:image/gif;base64,${secondGifData})\n`))
      assert.ok(mdExport.body.includes('## 助手\n\n已收到：'))
    } finally {
      await h.cleanup()
    }
  })

  it('handles chunked/oversized prompt bodies and preserves non-prompt 413 keep-alive over a real loopback HTTP socket', { timeout: TEST_TIMEOUT_MS }, async (context) => {
    type SocketReply = {
      status: number
      headers: IncomingMessage['headers']
      body: string
      reusedSocket: boolean
    }

    const isBenignEarlyResponseWriteError = (error: unknown): boolean => {
      if (typeof error !== 'object' || error === null || !('code' in error)) return false
      const code = (error as { code?: unknown }).code
      return code === 'EPIPE' || code === 'ECONNRESET'
    }

    const sendSocketRequest = (opts: {
      port: number
      path: string
      method: 'GET' | 'POST'
      liveRequests: Set<ClientRequest>
      timeoutMs?: number
      agent?: Agent
      headers?: Record<string, string>
      destroyOnResponseEnd?: boolean
      writeBody: (req: ClientRequest, shouldStopWriting: () => boolean) => void
    }): Promise<SocketReply> => {
      const timeoutMs = opts.timeoutMs ?? 5_000
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)])
      return new Promise<SocketReply>((resolve, reject) => {
        let settled = false
        let responseStarted = false
        let stopWriting = false

        const finishResolve = (reply: SocketReply): void => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(reply)
        }

        const finishReject = (error: unknown): void => {
          if (settled) return
          settled = true
          stopWriting = true
          signal.removeEventListener('abort', onAbort)
          if (!req.destroyed) req.destroy()
          reject(error instanceof Error ? error : new Error(String(error)))
        }

        const onAbort = (): void => {
          const reason = signal.reason
          finishReject(
            reason instanceof Error
              ? reason
              : new Error(`Timed out waiting for ${opts.method} ${opts.path} after ${timeoutMs}ms`),
          )
        }

        const req = httpRequest({
          host: '127.0.0.1',
          port: opts.port,
          path: opts.path,
          method: opts.method,
          agent: opts.agent,
          signal,
          headers: {
            Authorization: 'Bearer test-token',
            ...(opts.headers ?? {}),
          },
        }, (res) => {
          responseStarted = true
          stopWriting = true
          const received: Buffer[] = []
          res.on('data', (chunk: Buffer | string) => {
            received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          })
          res.on('error', finishReject)
          res.on('aborted', () => {
            finishReject(new Error(`Response aborted before end on ${opts.method} ${opts.path}`))
          })
          res.on('close', () => {
            if (!settled && !res.complete) {
              finishReject(new Error(`Response closed prematurely on ${opts.method} ${opts.path}`))
            }
          })
          res.once('end', () => {
            if (!res.complete) {
              finishReject(new Error(`Incomplete HTTP response on ${opts.method} ${opts.path}`))
              return
            }
            finishResolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(received).toString('utf8'),
              reusedSocket: req.reusedSocket,
            })
            if (opts.destroyOnResponseEnd && !req.destroyed) {
              req.destroy()
            }
          })
        })

        opts.liveRequests.add(req)
        req.once('close', () => {
          opts.liveRequests.delete(req)
          if (!settled && !responseStarted) {
            finishReject(new Error(`Request closed before receiving response on ${opts.method} ${opts.path}`))
          }
        })
        req.on('error', (error) => {
          if (settled) return
          if (responseStarted && isBenignEarlyResponseWriteError(error)) return
          finishReject(error)
        })

        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          onAbort()
          return
        }

        opts.writeBody(req, () => stopWriting || settled || signal.aborted)
      })
    }

    const listenLoopback = (srv: Server): Promise<number> => withDeadline(new Promise<number>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject)
        resolve((srv.address() as { port: number }).port)
      })
    }), 3_000, 'loopback listen')

    const closeLoopback = async (srv: Server | null, requests: Set<ClientRequest>, agent?: Agent | null): Promise<void> => {
      for (const req of requests) req.destroy()
      requests.clear()
      agent?.destroy()
      if (srv?.listening) {
        srv.closeAllConnections?.()
        await withDeadline(new Promise<void>((resolve, reject) => {
          srv.close((error) => (error ? reject(error) : resolve()))
        }), 3_000, 'loopback close')
      }
    }

    const h = await createHarness()
    let server: Server | null = null
    let keepAliveAgent: Agent | null = null
    const liveRequests = new Set<ClientRequest>()
    try {
      server = createServer((req, res) => {
        void h.handler(req, res)
      })
      let port = 0
      try {
        port = await listenLoopback(server)
      } catch (error) {
        if (listenDenied(error)) {
          context.skip('sandbox does not permit listening on 127.0.0.1')
          return
        }
        throw error
      }

      const sendChunked = (path: string, chunks: Buffer[]): Promise<SocketReply> => (
        sendSocketRequest({
          port,
          path,
          method: 'POST',
          liveRequests,
          headers: {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
          },
          writeBody: (req, shouldStopWriting) => {
            let index = 0
            const writeNext = (): void => {
              while (!shouldStopWriting() && index < chunks.length) {
                const chunk = chunks[index]
                index += 1
                if (!req.write(chunk)) {
                  req.once('drain', writeNext)
                  return
                }
              }
              if (!req.destroyed && !shouldStopWriting()) req.end()
            }
            writeNext()
          },
        })
      )

      // 1. Valid > 4 MiB chunked prompt succeeds with 202 over real HTTP/1.1 chunked encoding.
      const fourMiBImage = Buffer.alloc(4 * 1024 * 1024, 0x33).toString('base64')
      const validPayload = Buffer.from(JSON.stringify({
        text: 'chunked 大图',
        images: [{ mimeType: 'image/png', data: fourMiBImage }],
      }))
      const okReply = await sendChunked(
        `/api/sessions/${h.visionSession.id}/prompt`,
        [validPayload.subarray(0, 1024 * 1024), validPayload.subarray(1024 * 1024)],
      )
      assert.equal(okReply.status, 202)
      const { promptId } = JSON.parse(okReply.body) as { promptId: string }
      await h.waitForTurnEnd(h.visionSession.id, promptId)

      // 2. Oversized > 44 MiB chunked prompt returns 413 in Chinese over real HTTP/1.1 chunked encoding.
      const oneMiB = Buffer.alloc(1024 * 1024, 0x78)
      const oversizedChunks = [
        Buffer.from('{"text":"'),
        ...Array.from({ length: 45 }, () => oneMiB),
        Buffer.from('"}'),
      ]
      const tooLarge = await sendChunked(`/api/sessions/${h.visionSession.id}/prompt`, oversizedChunks)
      assert.equal(tooLarge.status, 413)
      assert.match((JSON.parse(tooLarge.body) as { error: { message: string } }).error.message, /请求体过大.*44 MB/u)

      // 3. Forged oversized Content-Length on prompt route where client sends partial bytes and waits for 413.
      const forgedOverSocket = await sendSocketRequest({
        port,
        path: `/api/sessions/${h.visionSession.id}/prompt`,
        method: 'POST',
        liveRequests,
        destroyOnResponseEnd: true,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(MAX_PROMPT_BODY_BYTES + 1024),
        },
        writeBody: (req) => {
          req.write('{"text":"partial"')
        },
      })
      assert.equal(forgedOverSocket.status, 413)
      assert.match((JSON.parse(forgedOverSocket.body) as { error: { message: string } }).error.message, /请求体过大.*44 MB/u)

      // 4. Non-prompt route (`POST /api/sessions` > 4 MiB) preserves legacy 413 without forcing `Connection: close`,
      // allowing a subsequent request on the same keep-alive agent to reuse the TCP connection.
      let acceptedSockets = 0
      server.on('connection', () => { acceptedSockets += 1 })
      keepAliveAgent = new Agent({ keepAlive: true, maxSockets: 1 })
      const oversizedNonPrompt = Buffer.from(
        JSON.stringify({ agentId: 'mock', cwd: h.workspaceDir }) + ' '.repeat(FOUR_MIB + 512),
      )
      const nonPrompt413 = await sendSocketRequest({
        port,
        path: '/api/sessions',
        method: 'POST',
        liveRequests,
        agent: keepAliveAgent,
        headers: {
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
        writeBody: (req) => {
          req.end(oversizedNonPrompt)
        },
      })
      assert.equal(nonPrompt413.status, 413)
      assert.notEqual(nonPrompt413.headers.connection, 'close')
      assert.deepEqual(JSON.parse(nonPrompt413.body), {
        error: { code: 'bad_request', message: 'request body exceeds 4 MiB' },
      })

      const followUpPing = await sendSocketRequest({
        port,
        path: '/api/ping',
        method: 'GET',
        liveRequests,
        agent: keepAliveAgent,
        writeBody: (req) => {
          req.end()
        },
      })
      assert.equal(followUpPing.status, 200)
      assert.equal(followUpPing.reusedSocket, true)
      assert.equal(acceptedSockets, 1)

      // 5. Verify fault paths on forged Content-Length requests: disconnect before response, disconnect mid-response,
      // and stalled server timeout all reject promptly within deadline and execute cleanup without hanging.
      for (const mode of ['reset-before-response', 'truncate-mid-response', 'stall-timeout'] as const) {
        let faultCleanedUp = false
        let faultServer: Server | null = null
        const faultRequests = new Set<ClientRequest>()
        try {
          faultServer = createServer((req, res) => {
            if (mode === 'reset-before-response') {
              req.socket.destroy()
              return
            }
            if (mode === 'truncate-mid-response') {
              res.writeHead(413, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': '256',
              })
              // Disconnect only after the headers and a partial body have left, so the client
              // really sees a response that stops halfway.
              res.write('{"error":{"code":"bad_request"', () => res.destroy())
            }
          })
          // Each mode must fail for its own reason: the truncated one only after headers arrived.
          const expectedFailure = {
            'reset-before-response': /socket hang up|ECONNRESET|EPIPE|closed before receiving response/,
            'truncate-mid-response': /^aborted$|Response aborted before end|Response closed prematurely|Incomplete HTTP response/,
            'stall-timeout': /abort|timeout|Timed out/i,
          }[mode]
          const faultPort = await listenLoopback(faultServer)
          const startedAt = Date.now()
          await assert.rejects(
            sendSocketRequest({
              port: faultPort,
              path: `/api/sessions/${h.visionSession.id}/prompt`,
              method: 'POST',
              liveRequests: faultRequests,
              timeoutMs: mode === 'stall-timeout' ? 80 : 2_000,
              destroyOnResponseEnd: true,
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': String(MAX_PROMPT_BODY_BYTES + 1024),
              },
              writeBody: (req) => {
                req.write('{"text":"partial"')
              },
            }),
            (error: unknown) => error instanceof Error && expectedFailure.test(error.message),
          )
          assert.ok(Date.now() - startedAt < 1_500, `fault mode ${mode} must settle well within deadline`)
        } finally {
          try {
            await closeLoopback(faultServer, faultRequests)
          } finally {
            faultCleanedUp = true
          }
        }
        assert.equal(faultCleanedUp, true)
      }
    } finally {
      try {
        await closeLoopback(server, liveRequests, keepAliveAgent)
      } finally {
        await h.cleanup()
      }
    }
  })
})
