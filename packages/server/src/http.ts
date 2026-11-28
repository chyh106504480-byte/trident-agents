import { createHmac } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { userInfo } from 'node:os'
import { extname, resolve, sep } from 'node:path'
import { OPENED_BY_PREFIX, isClaudeNativeId, normalizeSessionTags, normalizeSessionTitle, withOpener } from '@trident/core'
import type { TridentCore, CodexctlCommand, OrchestrationOrigin } from '@trident/core'
import {
  ERROR_HTTP_STATUS,
  PROTOCOL_VERSION,
  TridentError,
} from '@trident/protocol'
import type {
  BroadcastRequest,
  Caller,
  ContentBlock,
  ImageInput,
  MessageFrom,
  PipelineSpec,
  RelayRequest,
  SessionRecord,
  SessionStatus,
  StoredEvent,
} from '@trident/protocol'
import { createAuthority } from './authority.js'
import type { Authority } from './authority.js'
import { handleTaskRoute } from './tasks-http.js'
import { handleDesktopRoute } from './desktop-http.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
/** Six 5 MB base64 images (about 40 MB) plus room for prompt text and JSON framing. */
export const MAX_PROMPT_BODY_BYTES = 44 * 1024 * 1024
const PROMPT_BODY_TOO_LARGE_MESSAGE = '请求体过大（超过 44 MB 上限），每条消息最多添加 6 张不超过 5 MB 的图片。'
const LOCAL_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/
const CODEXCTL_COMMANDS = new Set<CodexctlCommand>([
  'list',
  'gate',
  'report',
  'doctor',
  'run',
])

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

/** Outcome of reading a bounded JSON request body. */
export type BodyReadResult =
  | { tooLarge: true }
  | { tooLarge: false; value: unknown }

/** Dependencies required by the REST and static-file request handler. */
export type HttpDeps = {
  core: TridentCore
  token: string
  /** Absolute path to the built web dist directory, or null before the UI is built. */
  webDist: string | null
  version: string
  /** Absolute path the UI pre-fills as the working directory for a first session. */
  cwdDefault: string
  /** Session-level caller guard; the default uses the hub's own organisation chart. */
  authority?: Authority
}

/** Sends a JSON response using the API's common encoding and headers. */
export const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body) ?? 'null'
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(payload))
  res.end(payload)
}

const sendEmpty = (res: ServerResponse, status: number): void => {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end()
}

const sendDownload = (
  res: ServerResponse,
  contentType: string,
  filename: string,
  body: string,
): void => {
  res.statusCode = 200
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

/** Creates the API's standard invalid-request error. */
export const badRequest = (message: string, detail?: unknown): TridentError => (
  new TridentError('bad_request', message, detail)
)

const asObject = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest('request body must be a JSON object')
  }
  return value as Record<string, unknown>
}

/** Reads a required string field using the API's standard invalid-request error. */
export const requiredString = (body: Record<string, unknown>, key: string): string => {
  const value = body[key]
  if (typeof value !== 'string') throw badRequest(`${key} must be a string`)
  return value
}

/** Reads an optional string field using the API's standard invalid-request error. */
export const optionalString = (
  body: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw badRequest(`${key} must be a string`)
  return value
}

const optionalNumber = (
  body: Record<string, unknown>,
  key: string,
): number | undefined => {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw badRequest(`${key} must be a finite number`)
  }
  return value
}

/** Reads an optional boolean field using the API's standard invalid-request error. */
export const optionalBoolean = (
  body: Record<string, unknown>,
  key: string,
): boolean | undefined => {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw badRequest(`${key} must be a boolean`)
  return value
}

const stringArray = (
  value: unknown,
  key: string,
  fallback: string[] = [],
): string[] => {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw badRequest(`${key} must be an array of strings`)
  }
  return value
}

const optionalStringArray = (
  body: Record<string, unknown>,
  key: string,
): string[] | undefined => {
  if (body[key] === undefined) return undefined
  return stringArray(body[key], key)
}

const stringRecord = (value: unknown, key: string): Record<string, string> => {
  const record = asObject(value)
  if (!Object.values(record).every((item) => typeof item === 'string')) {
    throw badRequest(`${key} must contain only string values`)
  }
  return record as Record<string, string>
}

const broadcastModels = (
  value: unknown,
  agentIds: string[],
): Record<string, string> | undefined => {
  if (value === undefined) return undefined
  const models = stringRecord(value, 'models')
  const allowed = new Set(agentIds)
  for (const [agentId, model] of Object.entries(models)) {
    if (model.trim().length === 0) {
      throw badRequest('models must contain only non-empty string values')
    }
    if (!allowed.has(agentId)) {
      throw badRequest('models keys must be included in agentIds')
    }
  }
  return models
}

const queryInteger = (
  url: URL,
  name: string,
  minimum: number,
): number | undefined => {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw badRequest(`${name} must be an integer greater than or equal to ${minimum}`)
  }
  return parsed
}

const queryNumber = (url: URL, name: string, fallback: number): number => {
  const raw = url.searchParams.get(name)
  if (raw === null) return fallback
  if (raw.trim().length === 0) throw badRequest(`${name} must be a finite number`)
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) throw badRequest(`${name} must be a finite number`)
  return parsed
}

const yamlString = (value: string): string => JSON.stringify(value) ?? '""'

const markdownContent = (content: ContentBlock[]): string => content.map((block) => {
  if (block.type === 'text') return block.text
  if (block.type === 'image') return `![${block.mimeType}](data:${block.mimeType};base64,${block.data})`
  return `[${block.name}](${block.uri})`
}).join('\n')

const MAX_TOOL_BLOCK_CHARS = 2000

const TOOL_STATUS_LABELS: Record<string, string> = {
  in_progress: '进行中',
  completed: '完成',
  failed: '失败',
}

/** One tool call folded from every event that carries its toolCallId. */
type ToolSection = {
  title: string
  toolKind: string | null
  /** Last status seen for the call, which is the one the export shows. */
  status: string
  hasInput: boolean
  input: unknown
  text: string
  /** A tool.call has been seen, so its title beats any update-only title. */
  hasCall: boolean
}

/**
 * Longest backtick run decides the fence: a tool output that itself contains a
 * triple backtick must not be able to close the block early.
 */
const codeFence = (text: string): string => {
  const runs = (text.match(/`+/g) ?? []).map((run) => run.length)
  const longest = runs.length === 0 ? 0 : Math.max(...runs)
  return '`'.repeat(Math.max(3, longest + 1))
}

const truncateToolBlock = (text: string): string => (
  text.length <= MAX_TOOL_BLOCK_CHARS
    ? text
    : `${text.slice(0, MAX_TOOL_BLOCK_CHARS)}\n……（已截断，原文 ${text.length} 字）`
)

const toolBlock = (language: string, text: string): string => {
  const body = truncateToolBlock(text)
  const fence = codeFence(body)
  return `${fence}${language}\n${body}\n${fence}`
}

/**
 * A tool call is only readable once all of its updates are known — title,
 * toolKind and input come from the call, status from the last update and the
 * output from every update. Scanning ahead lets the transcript print it in one
 * place instead of repeating a JSON blob per event.
 */
const collectToolSections = (events: StoredEvent[]): Map<string, ToolSection> => {
  const tools = new Map<string, ToolSection>()
  for (const event of events) {
    if (event.kind === 'tool.call') {
      const tool: ToolSection = tools.get(event.toolCallId) ?? {
        title: event.title,
        toolKind: null,
        status: event.status,
        hasInput: false,
        input: undefined,
        text: '',
        hasCall: false,
      }
      tool.title = event.title
      tool.toolKind = event.toolKind || null
      tool.status = event.status
      tool.hasInput = event.input !== undefined
      tool.input = event.input
      tool.hasCall = true
      tools.set(event.toolCallId, tool)
      continue
    }
    if (event.kind === 'tool.update') {
      const added = (event.content ?? [])
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      const tool = tools.get(event.toolCallId)
      if (tool === undefined) {
        tools.set(event.toolCallId, {
          title: event.title ?? '工具调用',
          toolKind: null,
          status: event.status,
          hasInput: false,
          input: undefined,
          text: added,
          hasCall: false,
        })
        continue
      }
      if (!tool.hasCall && event.title !== undefined) tool.title = event.title
      tool.status = event.status
      tool.text = [tool.text, added].filter((part) => part.length > 0).join('\n')
    }
  }
  return tools
}

const toolSectionMarkdown = (tool: ToolSection): string => {
  const lines = [`## 工具：${tool.title}`, '']
  if (tool.toolKind !== null) lines.push(`- 类型：${tool.toolKind}`)
  lines.push(`- 状态：${TOOL_STATUS_LABELS[tool.status] ?? tool.status}`)
  if (tool.hasInput) {
    const input = JSON.stringify(tool.input, null, 2) ?? String(tool.input)
    lines.push('', '输入：', '', toolBlock('json', input))
  }
  if (tool.text.length > 0) {
    lines.push('', '输出：', '', toolBlock('', tool.text))
  }
  return `${lines.join('\n')}\n`
}

const transcriptMarkdown = (
  record: SessionRecord,
  events: StoredEvent[],
): string => {
  const frontMatter = [
    '---',
    `title: ${yamlString(record.title)}`,
    `agentId: ${yamlString(record.agentId)}`,
    `cwd: ${yamlString(record.cwd)}`,
    `model: ${record.model === null ? 'null' : yamlString(record.model)}`,
    `createdAt: ${record.createdAt}`,
    `updatedAt: ${record.updatedAt}`,
    '---',
    '',
  ]
  const toolSections = collectToolSections(events)
  const seenTools = new Set<string>()
  const sections: string[] = []
  let pendingRole: 'assistant' | 'thought' | null = null
  let pendingText = ''

  const heading = (role: 'user' | 'assistant' | 'thought'): string => ({
    user: '用户',
    assistant: '助手',
    thought: '思考',
  })[role]
  const flushDeltas = (): void => {
    if (pendingRole === null) return
    sections.push(`## ${heading(pendingRole)}\n\n${pendingText}\n`)
    pendingRole = null
    pendingText = ''
  }

  for (const event of events) {
    if (event.kind === 'message.delta') {
      if (pendingRole !== null && pendingRole !== event.role) flushDeltas()
      pendingRole = event.role
      pendingText += event.text
      continue
    }
    flushDeltas()
    if (event.kind === 'message') {
      sections.push(`## ${heading(event.role)}\n\n${markdownContent(event.content)}\n`)
      continue
    }
    if (event.kind === 'tool.call' || event.kind === 'tool.update') {
      // The first sighting is the section's home; later updates only extend the
      // already-emitted output and status.
      if (!seenTools.has(event.toolCallId)) {
        seenTools.add(event.toolCallId)
        const tool = toolSections.get(event.toolCallId)
        if (tool !== undefined) sections.push(toolSectionMarkdown(tool))
      }
    }
  }
  flushDeltas()
  return [...frontMatter, ...sections].join('\n')
}

/** Decodes one route parameter while preserving the API's invalid-encoding error. */
export const decodePathPart = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    throw badRequest('invalid URL encoding')
  }
}

const tridentSessionId = (value: string): string => {
  const id = decodePathPart(value)
  if (!/^ses_[0-9a-f]{12}$/u.test(id)) throw badRequest('无效的 Trident 会话 ID。')
  return id
}

const ignoreStreamError = (): void => {}

const drainPromptRejectedBody = (req: IncomingMessage, maxBytes: number): void => {
  if (req.listenerCount('error') === 0) req.on('error', ignoreStreamError)
  const socket = req.socket as { destroy?: () => void } | undefined
  if (typeof socket?.destroy === 'function') {
    let drained = 0
    const maxDrain = maxBytes + 4 * 1024 * 1024
    const idleTimer = setTimeout(() => {
      if (!req.complete) req.destroy()
    }, 250)
    idleTimer.unref?.()
    const stopTracking = (): void => {
      clearTimeout(idleTimer)
      req.removeListener('data', onDrainChunk)
      req.removeListener('end', stopTracking)
      req.removeListener('close', stopTracking)
    }
    function onDrainChunk(chunk: Buffer | string): void {
      drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      idleTimer.refresh?.()
      if (drained > maxDrain) {
        stopTracking()
        req.destroy()
      }
    }
    req.on('data', onDrainChunk)
    req.once('end', stopTracking)
    req.once('close', stopTracking)
  }
  req.resume()
}

/** Reads one bounded JSON request body while respecting request cancellation. */
export const readJsonBody = (
  req: IncomingMessage,
  signal: AbortSignal,
  opts: {
    requireJsonContentType?: boolean
    allowEmpty?: boolean
    maxBytes?: number
    closeOnTooLarge?: boolean
  } = {},
): Promise<BodyReadResult> => new Promise((resolveBody, rejectBody) => {
  const requireJsonContentType = opts.requireJsonContentType ?? true
  const allowEmpty = opts.allowEmpty ?? true
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES
  const onTooLarge = (): void => {
    if (opts.closeOnTooLarge) {
      drainPromptRejectedBody(req, maxBytes)
    } else {
      req.resume()
    }
  }
  const declaredLength = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    onTooLarge()
    resolveBody({ tooLarge: true })
    return
  }

  const chunks: Buffer[] = []
  let bytes = 0
  let settled = false

  const cleanup = (): void => {
    req.removeListener('data', onData)
    req.removeListener('end', onEnd)
    req.removeListener('error', onError)
    req.removeListener('aborted', onAborted)
    signal.removeEventListener('abort', onSignalAbort)
  }

  const finish = (result: BodyReadResult): void => {
    if (settled) return
    settled = true
    cleanup()
    resolveBody(result)
  }

  const fail = (error: TridentError): void => {
    if (settled) return
    settled = true
    cleanup()
    rejectBody(error)
  }

  function onData(chunk: Buffer | string): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > maxBytes) {
      chunks.length = 0
      finish({ tooLarge: true })
      onTooLarge()
      return
    }
    chunks.push(buffer)
  }

  function onEnd(): void {
    if (bytes === 0) {
      if (!allowEmpty) {
        fail(badRequest('request body is not valid JSON'))
        return
      }
      finish({ tooLarge: false, value: {} })
      return
    }

    if (requireJsonContentType) {
      const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        fail(badRequest('content type must be application/json'))
        return
      }
    }

    try {
      finish({
        tooLarge: false,
        value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
      })
    } catch {
      fail(badRequest('request body is not valid JSON'))
    }
  }

  function onError(error: Error): void {
    fail(TridentError.from(error, 'bad_request'))
  }

  function onAborted(): void {
    fail(new TridentError('cancelled', 'request aborted'))
  }

  function onSignalAbort(): void {
    fail(new TridentError('cancelled', 'request aborted'))
  }

  req.on('data', onData)
  req.once('end', onEnd)
  req.once('error', onError)
  req.once('aborted', onAborted)
  signal.addEventListener('abort', onSignalAbort, { once: true })

  if (signal.aborted) onSignalAbort()
})

/** Reads one bounded JSON object body, writing 413 itself when it exceeds the limit. */
export const bodyObject = async (
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
  opts: { maxBytes?: number; tooLargeMessage?: string; closeOnTooLarge?: boolean } = {},
): Promise<Record<string, unknown> | null> => {
  const result = await readJsonBody(req, signal, {
    maxBytes: opts.maxBytes,
    closeOnTooLarge: opts.closeOnTooLarge,
  })
  if (result.tooLarge) {
    if (opts.closeOnTooLarge && !res.headersSent) {
      res.setHeader('Connection', 'close')
    }
    sendJson(res, 413, {
      error: {
        code: 'bad_request',
        message: opts.tooLargeMessage ?? 'request body exceeds 4 MiB',
      },
    })
    return null
  }
  return asObject(result.value)
}

/**
 * Accepts only loopback Host headers matching this socket's port, stopping DNS
 * rebinding before any token-bearing page, CORS header or WS upgrade can run.
 */
export const isAllowedHost = (req: IncomingMessage): boolean => {
  const port = req.socket?.localPort
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false
  }
  const distinct = req.headersDistinct?.host
  if (distinct !== undefined && distinct.length !== 1) return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  const match = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::(\d+))?$/u.exec(host.toLowerCase())
  if (match === null) return false
  // A browser drops the port from Host on port 80; any other port must be spelled out.
  // IP literals are safe against DNS rebinding, whose Host is always the attacker's name.
  return match[2] === undefined ? port === 80 : Number(match[2]) === port
}

const applyCors = (req: IncomingMessage, res: ServerResponse): boolean => {
  const origin = req.headers.origin
  if (origin === undefined) return false
  res.setHeader('Vary', 'Origin')
  if (!LOCAL_ORIGIN.test(origin)) return false
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
  return true
}

const isAuthorised = (req: IncomingMessage, url: URL, token: string): boolean => {
  const header = req.headers.authorization
  return header === `Bearer ${token}` || url.searchParams.get('token') === token
}

const isSessionStatus = (value: string): value is SessionStatus => (
  value === 'idle' || value === 'running' || value === 'error' || value === 'closed'
)

const isCodexctlCommand = (value: string): value is CodexctlCommand => (
  CODEXCTL_COMMANDS.has(value as CodexctlCommand)
)

const mimeType = (filePath: string): string => (
  CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
)

const isMissingFile = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}

/**
 * Canonical dist root, resolved once. The directory does not move while the
 * process runs, and every asset request would otherwise pay for the lookup.
 */
const realRootCache = new Map<string, string>()

/** Whether `target`'s real path is inside `root`'s real path. */
async function withinRoot(root: string, target: string): Promise<boolean> {
  let realRoot = realRootCache.get(root)
  if (realRoot === undefined) {
    try {
      realRoot = await realpath(root)
    } catch {
      return false
    }
    realRootCache.set(root, realRoot)
  }
  let realTarget: string
  try {
    realTarget = await realpath(target)
  } catch {
    // We have already read this file, so a failure here means the path changed
    // underneath us — exactly the shape of a symlink swap. Unverifiable is not
    // the same as safe.
    return false
  }
  return realTarget === realRoot || realTarget.startsWith(realRoot + sep)
}

/** The OS login name, shown as the boss's name in the UI; empty when the platform cannot say. */
const loginName = (): string => {
  try {
    return userInfo().username
  } catch {
    return ''
  }
}

const bootScript = (token: string, port: number): string => {
  const safe = (value: string): string => (JSON.stringify(value) ?? '""').replace(/</g, '\\u003c')
  return `<script>window.__TRIDENT__={token:${safe(token)},port:${port},owner:${safe(loginName())}}</script>`
}

const placeholderHtml = (): string => (
  '<!doctype html><html><body><h1>Trident</h1>'
  + '<p>The web UI has not been built yet.</p>'
  + '<p>Run <code>npm run build -w @trident/web</code>.</p></body></html>'
)

const sendHtml = (res: ServerResponse, html: string, status = 200): void => {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(html))
  res.end(html)
}

const serveStatic = async (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HttpDeps,
  signal: AbortSignal,
): Promise<void> => {
  if (deps.webDist === null) {
    sendHtml(res, placeholderHtml())
    return
  }

  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    throw badRequest('invalid URL encoding')
  }
  if (pathname.includes('\0')) throw badRequest('invalid path')

  const root = resolve(deps.webDist)
  const candidate = resolve(root, `.${pathname}`)
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    sendJson(res, 404, {
      error: { code: 'bad_request', message: 'no such route' },
    })
    return
  }

  const indexPath = resolve(root, 'index.html')
  let selectedPath = candidate
  let content: Buffer
  try {
    content = await readFile(selectedPath, { signal })
  } catch (error) {
    if (!isMissingFile(error)) throw error
    selectedPath = indexPath
    content = await readFile(selectedPath, { signal })
  }

  // The lexical prefix check above stops `..` traversal but follows symlinks, so
  // the real path is verified here — after the SPA fallback has chosen its final
  // target, which is the path that actually gets served.
  if (!(await withinRoot(root, selectedPath))) {
    sendJson(res, 404, { error: { code: 'bad_request', message: 'not found' } })
    return
  }

  if (selectedPath === indexPath) {
    const html = content.toString('utf8').replace(
      '<!--TRIDENT_BOOT-->',
      bootScript(deps.token, req.socket.localPort ?? 0),
    )
    sendHtml(res, html)
    return
  }

  res.statusCode = 200
  res.setHeader('Content-Type', mimeType(selectedPath))
  res.setHeader('Content-Length', content.length)
  res.end(content)
}

/** Who the hub records as opening sessions for this caller; guests cannot open any. */
const originOf = (caller: Caller): OrchestrationOrigin => {
  if (caller.kind === 'owner') return { openedBy: 'owner' }
  const agentId = caller.kind === 'agent' ? caller.agentId.trim() : ''
  // Reserved names are guests by the caller rules; an agent can never be recorded as the owner.
  return { openedBy: agentId === '' || agentId === 'owner' || agentId === 'unregistered' ? null : agentId }
}

const backgroundPipeline = async (
  deps: HttpDeps,
  pipelineId: string,
  vars: Record<string, string>,
  origin?: OrchestrationOrigin,
): Promise<string> => {
  const existing = new Set(deps.core.store.listRuns(pipelineId).map((run) => run.id))
  const running = deps.core.orchestrator.runPipeline(pipelineId, vars, undefined, origin)
  let started = deps.core.store.listRuns(pipelineId).find((run) => !existing.has(run.id))

  if (started === undefined) {
    await running
    started = deps.core.store.listRuns(pipelineId).find((run) => !existing.has(run.id))
  } else {
    void running.catch((error: unknown) => {
      deps.core.logger.error('Pipeline run failed outside its normal lifecycle', {
        pipelineId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  if (started === undefined) {
    throw new TridentError('internal', 'pipeline run was not persisted')
  }
  return started.id
}

/** Handles one HTTP request for the Trident REST API or built web UI. */
export function createHttpHandler(
  deps: HttpDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const authority = deps.authority ?? createAuthority({
    repoRoot: deps.cwdDefault,
    knownAgents: deps.core.hub.descriptors.map((descriptor) => descriptor.id),
    logger: deps.core.logger,
  })
  return async (req, res) => {
    const controller = new AbortController()
    const onAborted = (): void => controller.abort()
    const onClosed = (): void => {
      if (!res.writableEnded) controller.abort()
    }
    req.once('aborted', onAborted)
    res.once('close', onClosed)

    try {
      if (!isAllowedHost(req)) {
        sendJson(res, 421, {
          error: { code: 'bad_request', message: 'host not allowed' },
        })
        return
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'

      if (url.pathname.startsWith('/api/')) {
        // Only `/api/` may grant cross-origin reads to local ports; `GET /` and
        // the SPA fallback inline the bearer token into HTML and must stay isolated.
        const corsAllowed = applyCors(req, res)
        if (method === 'OPTIONS') {
          if (req.headers.origin !== undefined && !corsAllowed) {
            sendJson(res, 403, {
              error: { code: 'bad_request', message: 'origin not allowed' },
            })
          } else {
            sendEmpty(res, 204)
          }
          return
        }
        if (method === 'GET' && url.pathname === '/api/identity') {
          const nonces = url.searchParams.getAll('nonce')
          if (nonces.length !== 1 || !/^[0-9a-f]{64}$/u.test(nonces[0])) {
            throw badRequest('nonce must be 64 lowercase hexadecimal characters')
          }
          const proof = createHmac('sha256', deps.token)
            .update(`trident-identity-v1:${nonces[0]}`).digest('hex')
          sendJson(res, 200, { proof })
          return
        }
        if (url.pathname.startsWith('/api/desktop/')) {
          const owner = isAuthorised(req, url, deps.token) && (await authority.caller(req)).kind === 'owner'
          await handleDesktopRoute({ req, res, url, messenger: deps.core.desktop, owner, signal: controller.signal,
            baseUrl: `http://127.0.0.1:${req.socket.localPort}` })
          return
        }
        if (!isAuthorised(req, url, deps.token)) {
          sendJson(res, 401, {
            error: { code: 'bad_request', message: 'unauthorized' },
          })
          return
        }
        if (await handleTaskRoute({
          req,
          res,
          url,
          method,
          tasks: deps.core.tasks,
          signal: controller.signal,
        })) return
        const caller = await authority.caller(req)

        if (method === 'GET' && url.pathname === '/api/ping') {
          sendJson(res, 200, {
            ok: true,
            version: deps.version,
            protocolVersion: PROTOCOL_VERSION,
          })
          return
        }

        if (method === 'GET' && url.pathname === '/api/health') {
          const agents = await deps.core.hub.health(undefined, controller.signal)
          sendJson(res, 200, {
            ok: true,
            version: deps.version,
            protocolVersion: PROTOCOL_VERSION,
            port: req.socket.localPort ?? 0,
            cwdDefault: deps.cwdDefault,
            agents,
            buses: deps.core.bus.size,
          })
          return
        }

        if (method === 'GET' && url.pathname === '/api/agents') {
          const health = await deps.core.hub.health(undefined, controller.signal)
          const byId = new Map(health.map((item) => [item.id, item]))
          sendJson(res, 200, deps.core.hub.descriptors.map((descriptor) => ({
            descriptor,
            health: byId.get(descriptor.id) ?? null,
            models: deps.core.hub.models(descriptor.id),
            efforts: deps.core.hub.efforts(descriptor.id),
          })))
          return
        }

        if (method === 'GET' && url.pathname === '/api/search') {
          const query = (url.searchParams.get('q') ?? '').trim()
          if (query.length < 2) throw badRequest('q must contain at least 2 characters')
          const limit = queryInteger(url, 'limit', 1) ?? 50
          if (limit > 200) throw badRequest('limit must be less than or equal to 200')
          const offset = queryInteger(url, 'offset', 0) ?? 0
          sendJson(res, 200, deps.core.hub.search({
            query,
            agentId: url.searchParams.get('agent') ?? undefined,
            limit,
            offset,
          }))
          return
        }

        if (method === 'GET' && url.pathname === '/api/usage') {
          sendJson(res, 200, deps.core.hub.usage({
            agentId: url.searchParams.get('agent') ?? undefined,
            since: queryNumber(url, 'since', 0),
          }))
          return
        }

        const agentProbe = url.pathname.match(/^\/api\/agents\/([^/]+)\/probe$/)
        if (method === 'POST' && agentProbe) {
          const agentId = decodePathPart(agentProbe[1])
          const health = await deps.core.hub.health(agentId, controller.signal)
          sendJson(res, 200, health[0])
          return
        }

        if (method === 'GET' && url.pathname === '/api/claude/conversations') {
          authority.requireOwner(caller, '查看 Claude 对话')
          sendJson(res, 200, await deps.core.hub.claudeConversations())
          return
        }

        const conversation = url.pathname.match(/^\/api\/claude\/conversations\/([^/]+)(?:\/(adopt|open|holders))?$/)
        if (conversation && (conversation[2] && conversation[2] !== 'holders' ? method === 'POST' : method === 'GET')) {
          authority.requireOwner(caller, '访问 Claude 对话')
          const nativeId = decodePathPart(conversation[1])
          if (!isClaudeNativeId(nativeId)) throw badRequest('Claude 对话 ID 必须是 UUID。')
          if (conversation[2] === 'adopt') {
            sendJson(res, 200, await deps.core.hub.adoptClaudeConversation(nativeId, originOf(caller).openedBy ?? null))
          } else if (conversation[2] === 'open') {
            sendJson(res, 200, await deps.core.hub.openInClaudeDesktop(nativeId))
          } else if (conversation[2] === 'holders') {
            sendJson(res, 200, await deps.core.hub.claudeHolders(nativeId))
          } else {
            sendJson(res, 200, await deps.core.hub.claudeConversation(nativeId, { limit: queryInteger(url, 'limit', 1) }))
          }
          return
        }

        const sessionShare = url.pathname.match(/^\/api\/sessions\/([^/]+)\/share$/)
        if (method === 'POST' && sessionShare) {
          authority.requireOwner(caller, '把 Claude 会话交给桌面版')
          sendJson(res, 200, await deps.core.hub.shareWithClaudeDesktop(tridentSessionId(sessionShare[1])))
          return
        }

        const sessionPark = url.pathname.match(/^\/api\/sessions\/([^/]+)\/park$/)
        if (sessionPark && (method === 'POST' || method === 'DELETE')) {
          authority.requireOwner(caller, '管理共享 Claude 会话的暂存消息')
          const sessionId = tridentSessionId(sessionPark[1])
          if (method === 'DELETE') {
            sendJson(res, 200, await deps.core.hub.unparkPrompt(sessionId))
          } else {
            const body = await bodyObject(req, res, controller.signal)
            if (body === null) return
            const text = requiredString(body, 'text')
            if (!text.trim()) throw badRequest('暂存消息不能为空。')
            sendJson(res, 200, await deps.core.hub.parkPrompt(sessionId, text))
          }
          return
        }

        if (method === 'GET' && url.pathname === '/api/sessions') {
          const agentId = url.searchParams.get('agentId')
            ?? url.searchParams.get('agent')
            ?? undefined
          const rawStatus = url.searchParams.get('status') ?? undefined
          if (rawStatus !== undefined && !isSessionStatus(rawStatus)) {
            throw badRequest('status is invalid')
          }
          sendJson(res, 200, deps.core.hub.sessions({
            agentId,
            status: rawStatus,
          }))
          return
        }

        if (method === 'POST' && url.pathname === '/api/sessions') {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const model = body.model
          if (model !== undefined && model !== null && typeof model !== 'string') {
            throw badRequest('model must be a string or null')
          }
          const effort = body.effort
          if (effort !== undefined && effort !== null && typeof effort !== 'string') {
            throw badRequest('effort must be a string or null')
          }
          const agentId = requiredString(body, 'agentId')
          const cwd = requiredString(body, 'cwd')
          const title = optionalString(body, 'title')
          const tags = stringArray(body.tags, 'tags')
          await authority.requireDirect(caller, [agentId])
          const session = await deps.core.hub.createSession(
            agentId,
            {
              cwd,
              model: model as string | null | undefined,
              effort: effort as string | null | undefined,
              title,
              // The caller's own tags meet the usual limits; the opener is added on top.
              tags: normalizeSessionTags(withOpener(tags, originOf(caller).openedBy ?? null)),
            },
            controller.signal,
          )
          sendJson(res, 200, session)
          return
        }

        const sessionEvents = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/)
        if (method === 'GET' && sessionEvents) {
          const sessionId = decodePathPart(sessionEvents[1])
          const since = queryInteger(url, 'since', 0)
          const limit = queryInteger(url, 'limit', 1)
          const events = deps.core.hub.events(sessionId, since)
          sendJson(res, 200, limit === undefined ? events : events.slice(0, limit))
          return
        }

        const sessionExport = url.pathname.match(/^\/api\/sessions\/([^/]+)\/export$/)
        if (method === 'GET' && sessionExport) {
          const sessionId = decodePathPart(sessionExport[1])
          const format = url.searchParams.get('format') ?? 'md'
          if (format !== 'md' && format !== 'json') {
            throw badRequest('format must be md or json')
          }
          const exported = deps.core.hub.exportSession(sessionId)
          if (format === 'json') {
            sendDownload(
              res,
              'application/json',
              `${sessionId}.json`,
              JSON.stringify(exported) ?? '{}',
            )
          } else {
            sendDownload(
              res,
              'text/markdown; charset=utf-8',
              `${sessionId}.md`,
              transcriptMarkdown(exported.record, exported.events),
            )
          }
          return
        }

        const sessionPrompt = url.pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/)
        if (method === 'POST' && sessionPrompt) {
          const body = await bodyObject(req, res, controller.signal, {
            maxBytes: MAX_PROMPT_BODY_BYTES,
            tooLargeMessage: PROMPT_BODY_TOO_LARGE_MESSAGE,
            closeOnTooLarge: true,
          })
          if (body === null) return
          const sessionId = decodePathPart(sessionPrompt[1])
          const text = requiredString(body, 'text')
          const hasImages = Object.hasOwn(body, 'images')
          const images = body.images as ImageInput[] | undefined
          const wait = optionalBoolean(body, 'wait') ?? false
          const timeoutMs = wait ? optionalNumber(body, 'timeoutMs') : undefined
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireDirect(caller, [session.agentId])
          const from: MessageFrom | undefined = caller.kind === 'agent'
            ? { actor: caller.agentId, via: 'prompt' }
            : undefined
          if (wait) {
            const completed = await deps.core.hub.promptAndWait(sessionId, text, {
              timeoutMs,
              signal: controller.signal,
              ...(from === undefined ? {} : { from }),
              ...(hasImages ? { images } : {}),
            })
            sendJson(res, 200, completed)
          } else {
            const promptOpts = from !== undefined || hasImages
              ? {
                  ...(from === undefined ? {} : { from }),
                  ...(hasImages ? { images } : {}),
                }
              : undefined
            const accepted = promptOpts === undefined
              ? await deps.core.hub.prompt(sessionId, text)
              : await deps.core.hub.prompt(sessionId, text, promptOpts)
            sendJson(res, 202, accepted)
          }
          return
        }

        const sessionClose = url.pathname.match(/^\/api\/sessions\/([^/]+)\/close$/)
        if (method === 'POST' && sessionClose) {
          const sessionId = decodePathPart(sessionClose[1])
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireManage(caller, session.agentId)
          await deps.core.hub.closeSession(sessionId)
          sendEmpty(res, 204)
          return
        }

        const sessionCancel = url.pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/)
        if (method === 'POST' && sessionCancel) {
          const sessionId = decodePathPart(sessionCancel[1])
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireManage(caller, session.agentId)
          await deps.core.hub.cancel(sessionId)
          sendEmpty(res, 204)
          return
        }

        const sessionPermission = url.pathname.match(/^\/api\/sessions\/([^/]+)\/permission$/)
        if (method === 'POST' && sessionPermission) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const optionId = body.optionId
          if (optionId !== null && typeof optionId !== 'string') {
            throw badRequest('optionId must be a string or null')
          }
          const requestId = requiredString(body, 'requestId')
          authority.requireOwner(caller, '回答权限请求')
          deps.core.hub.answerPermission(
            decodePathPart(sessionPermission[1]),
            requestId,
            optionId,
          )
          sendEmpty(res, 204)
          return
        }

        const sessionModel = url.pathname.match(/^\/api\/sessions\/([^/]+)\/model$/)
        if (method === 'POST' && sessionModel) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const sessionId = decodePathPart(sessionModel[1])
          const model = requiredString(body, 'model')
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireManage(caller, session.agentId)
          await deps.core.hub.setModel(
            sessionId,
            model,
          )
          sendEmpty(res, 204)
          return
        }

        const sessionEffort = url.pathname.match(/^\/api\/sessions\/([^/]+)\/effort$/)
        if (method === 'POST' && sessionEffort) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const sessionId = decodePathPart(sessionEffort[1])
          const effort = requiredString(body, 'effort')
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireManage(caller, session.agentId)
          await deps.core.hub.setEffort(sessionId, effort)
          sendEmpty(res, 204)
          return
        }

        const selectedSession = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)
        if (method === 'GET' && selectedSession) {
          sendJson(res, 200, deps.core.hub.session(decodePathPart(selectedSession[1])))
          return
        }
        // Validate every supplied field before touching the record. Otherwise a
        // valid title could be stored even though the accompanying tags fail.
        if (method === 'PATCH' && selectedSession) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const sessionId = decodePathPart(selectedSession[1])
          const title = optionalString(body, 'title')
          const tags = optionalStringArray(body, 'tags')
          if (title === undefined && tags === undefined) {
            throw badRequest('PATCH requires title or tags')
          }
          const normalizedTitle = title === undefined ? undefined : normalizeSessionTitle(title)
          const session = deps.core.store.getSession(sessionId)
          // The opener is the hub's own record of who started the session: a tag edit can neither change nor drop it.
          const openerTags = session?.tags.filter((tag) => tag.startsWith(OPENED_BY_PREFIX)) ?? []
          const normalizedTags = tags === undefined
            ? undefined
            : normalizeSessionTags([...withOpener(tags, null), ...openerTags])
          if (session !== null) await authority.requireManage(caller, session.agentId)
          if (normalizedTitle !== undefined) {
            await deps.core.hub.renameSession(sessionId, normalizedTitle)
          }
          if (normalizedTags !== undefined) {
            await deps.core.hub.setSessionTags(sessionId, normalizedTags)
          }
          sendJson(res, 200, deps.core.hub.session(sessionId))
          return
        }
        // DELETE means delete. Closing — stop the work, keep the transcript — is
        // a different operation and now has its own route; conflating them is
        // why the UI's × appeared to do nothing.
        if (method === 'DELETE' && selectedSession) {
          const sessionId = decodePathPart(selectedSession[1])
          const session = deps.core.store.getSession(sessionId)
          if (session !== null) await authority.requireManage(caller, session.agentId)
          await deps.core.hub.deleteSession(sessionId)
          sendEmpty(res, 204)
          return
        }

        if (method === 'POST' && url.pathname === '/api/relay') {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const relay = body as RelayRequest
          const source = typeof relay.fromSessionId === 'string'
            ? deps.core.store.getSession(relay.fromSessionId)
            : null
          if (source !== null) {
            if (relay.toSessionId !== undefined && typeof relay.toSessionId === 'string') {
              const session = deps.core.store.getSession(relay.toSessionId)
              if (session !== null) await authority.requireDirect(caller, [session.agentId])
            } else if (relay.toSessionId === undefined && typeof relay.toAgentId === 'string') {
              await authority.requireDirect(caller, [relay.toAgentId])
            }
          }
          sendJson(res, 200, await deps.core.orchestrator.relay(relay, originOf(caller)))
          return
        }

        if (method === 'POST' && url.pathname === '/api/broadcast') {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const agentIds = stringArray(body.agentIds, 'agentIds')
          const models = broadcastModels(body.models, agentIds)
          const broadcast: BroadcastRequest = {
            ...body,
            agentIds,
            ...(models === undefined ? {} : { models }),
          } as BroadcastRequest
          await authority.requireDirect(caller, agentIds)
          sendJson(res, 200, await deps.core.orchestrator.broadcast(broadcast, originOf(caller)))
          return
        }

        if (method === 'GET' && url.pathname === '/api/pipelines') {
          sendJson(res, 200, deps.core.store.listPipelines())
          return
        }

        if (method === 'POST' && url.pathname === '/api/pipelines') {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          authority.requireOwner(caller, '定义流水线')
          const saved = deps.core.orchestrator.savePipeline(
            body as Omit<PipelineSpec, 'id' | 'createdAt'> & { id?: string },
          )
          sendJson(res, 200, saved)
          return
        }

        if (method === 'GET' && url.pathname === '/api/pipelines/runs') {
          sendJson(
            res,
            200,
            deps.core.store.listRuns(url.searchParams.get('pipelineId') ?? undefined),
          )
          return
        }

        const pipelineRun = url.pathname.match(/^\/api\/pipelines\/([^/]+)\/run$/)
        if (method === 'POST' && pipelineRun) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const pipelineId = decodePathPart(pipelineRun[1])
          const vars = stringRecord(body.vars, 'vars')
          const pipeline = deps.core.store.getPipeline(pipelineId)
          if (pipeline !== null) {
            await authority.requireDirect(caller, pipeline.steps.map((step) => step.agentId))
          }
          const runId = await backgroundPipeline(
            deps,
            pipelineId,
            vars,
            originOf(caller),
          )
          sendJson(res, 202, { runId })
          return
        }

        const selectedRun = url.pathname.match(/^\/api\/pipelines\/runs\/([^/]+)$/)
        if (method === 'GET' && selectedRun) {
          const run = deps.core.orchestrator.getRun(decodePathPart(selectedRun[1]))
          if (run === null) {
            sendJson(res, 404, {
              error: { code: 'bad_request', message: 'pipeline run not found' },
            })
          } else {
            sendJson(res, 200, run)
          }
          return
        }

        if (method === 'GET' && url.pathname === '/api/codexctl/runs') {
          sendJson(res, 200, deps.core.codexctl.list())
          return
        }

        const codexctlRun = url.pathname.match(/^\/api\/codexctl\/runs\/([^/]+)$/)
        if (method === 'GET' && codexctlRun) {
          const run = deps.core.codexctl.get(decodePathPart(codexctlRun[1]))
          if (run === null) {
            sendJson(res, 404, {
              error: { code: 'bad_request', message: 'codexctl run not found' },
            })
          } else {
            sendJson(res, 200, run)
          }
          return
        }

        const codexctlStart = url.pathname.match(/^\/api\/codexctl\/([^/]+)$/)
        if (method === 'POST' && codexctlStart) {
          const body = await bodyObject(req, res, controller.signal)
          if (body === null) return
          const command = decodePathPart(codexctlStart[1])
          if (!isCodexctlCommand(command)) throw badRequest('unsupported codexctl command')
          const commandArgs = stringArray(body.args, 'args')
          authority.requireOwner(caller, '运行 codexctl')
          sendJson(
            res,
            200,
            deps.core.codexctl.start(command, commandArgs),
          )
          return
        }

        sendJson(res, 404, {
          error: { code: 'bad_request', message: 'no such route' },
        })
        return
      }

      if (method === 'OPTIONS') {
        sendEmpty(res, 204)
        return
      }

      if (method === 'GET') {
        await serveStatic(req, res, url, deps, controller.signal)
        return
      }

      sendJson(res, 404, {
        error: { code: 'bad_request', message: 'no such route' },
      })
    } catch (error) {
      if (res.headersSent || res.writableEnded) return
      if (error instanceof TridentError) {
        sendJson(res, ERROR_HTTP_STATUS[error.code], error.toJSON())
        return
      }

      deps.core.logger.error('Unhandled HTTP request error', {
        method: req.method,
        url: req.url,
        error: error instanceof Error ? error.message : String(error),
      })
      const internal = new TridentError('internal', 'internal error')
      sendJson(res, ERROR_HTTP_STATUS.internal, internal.toJSON())
    } finally {
      req.removeListener('aborted', onAborted)
      res.removeListener('close', onClosed)
    }
  }
}
