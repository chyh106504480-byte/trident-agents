import fs from 'node:fs'
import path from 'node:path'

const fsp = fs.promises

const MCP_PROTOCOL_VERSION = '2025-03-26'
const CLIENT_INFO = Object.freeze({ name: 'trident-desktop-mcp', version: '1.0.0' })
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 30_000
const MAX_BINDING_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024
const ENDPOINT_ID_RE = /^endpoint_[A-Za-z0-9_-]+$/
const TOOL_NAME_RE = /^trident_chat_[A-Za-z0-9_.:-]+$/

class DesktopMcpError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'DesktopMcpError'
    this.code = code
    if (detail !== undefined) {
      this.detail = detail
      if (isPlainObject(detail) && detail.requestId !== undefined) {
        this.requestId = detail.requestId
      }
    }
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLoopbackIpv4(hostname) {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname)
  if (!match) return false
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255
}

function normalizeLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl must be a non-empty string')
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl is not a valid URL')
  }
  if (parsed.protocol !== 'http:') {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl must use http:')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl must not contain credentials')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl must not contain query or hash')
  }
  if (parsed.port === '0') {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl port must not be 0')
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === 'localhost'
    || host === '[::1]'
    || host === '[0:0:0:0:0:0:0:1]'
    || isLoopbackIpv4(host)
  if (!isLoopback) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl must target a loopback address')
  }
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.includes('..') || segments.includes('.')) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding baseUrl path must be normalized')
  }
  const basePath = segments.length > 0 ? `/${segments.join('/')}` : ''
  const baseUrl = `${parsed.origin}${basePath}`
  const mcpUrl = `${baseUrl}/api/desktop/mcp`
  const selfUrl = `${baseUrl}/api/desktop/self`
  return { baseUrl, mcpUrl, selfUrl }
}

async function readBoundedFile(filePath, expectedStat, ownerUid) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0)
  const handle = await fsp.open(filePath, flags)
  try {
    const fdStat = await handle.stat()
    if (!fdStat.isFile()) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding is not a regular file')
    }
    if (fdStat.dev !== expectedStat.dev || fdStat.ino !== expectedStat.ino) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding changed during open')
    }
    if (fdStat.uid !== ownerUid) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding owner does not match homeDir owner')
    }
    if ((fdStat.mode & 0o077) !== 0) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding permissions must be private')
    }
    if (fdStat.size > MAX_BINDING_BYTES) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding file exceeds maximum size')
    }
    const buffer = Buffer.alloc(MAX_BINDING_BYTES + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
      if (offset > MAX_BINDING_BYTES) {
        throw new DesktopMcpError('bad_request', 'Desktop MCP binding file exceeds maximum size')
      }
    }
    return buffer.subarray(0, offset).toString('utf8')
  } finally {
    await handle.close()
  }
}

async function validateEndpointAndReadBinding({
  bindingPath,
  folderName,
  ownerUid,
  realEndpointsDir,
  expectedThreadId,
  expectedSurface,
  strictIdentity,
}) {
  if (!ENDPOINT_ID_RE.test(folderName)) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoint folder name is invalid')
  }

  const endpointDir = path.dirname(bindingPath)
  const dirStat = await fsp.lstat(endpointDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoint folder must be a real directory')
  }
  if (dirStat.uid !== ownerUid) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoint folder owner does not match homeDir owner')
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoint folder permissions must be private')
  }

  let fileStat
  try {
    fileStat = await fsp.lstat(bindingPath)
  } catch (error) {
    if (!strictIdentity && error?.code === 'ENOENT') return null
    throw error
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding must be a regular non-symlink file')
  }
  if (fileStat.uid !== ownerUid) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding owner does not match homeDir owner')
  }
  if ((fileStat.mode & 0o077) !== 0) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding file permissions must be private')
  }

  const realEndpointDir = await fsp.realpath(endpointDir)
  if (realEndpointDir !== path.join(realEndpointsDir, folderName)) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoint folder path escapes desktop-endpoints')
  }
  const realBindingFile = await fsp.realpath(bindingPath)
  if (realBindingFile !== path.join(realEndpointDir, 'binding.json')) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding path is not canonical')
  }

  const text = await readBoundedFile(bindingPath, fileStat, ownerUid)
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding is not valid JSON')
  }

  if (!isPlainObject(raw) || raw.version !== 1) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding has unsupported shape or version')
  }
  if (typeof raw.endpointId !== 'string' || !ENDPOINT_ID_RE.test(raw.endpointId) || raw.endpointId !== folderName) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding endpointId does not match folder')
  }
  if (!isPlainObject(raw.endpoint) || raw.endpoint.id !== raw.endpointId) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding endpoint.id mismatch')
  }
  if (raw.directory !== undefined) {
    if (typeof raw.directory !== 'string' || !path.isAbsolute(raw.directory)) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding directory path is invalid')
    }
    let realDeclaredDir
    try {
      realDeclaredDir = await fsp.realpath(raw.directory)
    } catch {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding directory does not exist')
    }
    if (realDeclaredDir !== realEndpointDir) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding directory does not match endpoint folder')
    }
  }
  if (raw.file !== undefined) {
    if (typeof raw.file !== 'string' || !path.isAbsolute(raw.file)) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding file path is invalid')
    }
    let realDeclaredFile
    try {
      realDeclaredFile = await fsp.realpath(raw.file)
    } catch {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding file does not exist')
    }
    if (realDeclaredFile !== realBindingFile) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding file does not match binding path')
    }
  }

  const { surface, nativeId, hostId, cwd } = raw.endpoint
  if (typeof surface !== 'string' || surface.length === 0
    || typeof nativeId !== 'string' || nativeId.length === 0
    || typeof hostId !== 'string' || hostId.length === 0) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding endpoint metadata is incomplete')
  }
  if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding endpoint.cwd is invalid')
  }

  if (nativeId !== expectedThreadId || surface !== expectedSurface || hostId !== 'local') {
    if (strictIdentity) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP binding does not match target thread, surface, or local host')
    }
    return null
  }

  if (typeof raw.key !== 'string' || raw.key.trim().length === 0 || /[\r\n\0]/.test(raw.key)) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP binding key is invalid')
  }

  const { baseUrl, mcpUrl, selfUrl } = normalizeLoopbackHttpUrl(raw.baseUrl)
  return {
    endpointId: raw.endpointId,
    baseUrl,
    mcpUrl,
    selfUrl,
    key: raw.key,
    endpoint: {
      id: raw.endpoint.id,
      surface,
      nativeId,
      hostId,
      cwd: cwd ?? null,
    },
  }
}

async function resolveBinding({ threadId, homeDir, dataDir, bindingFile, surface }, verifyBinding) {
  let homeStat
  try {
    homeStat = await fsp.lstat(homeDir)
  } catch {
    throw new DesktopMcpError('agent_unavailable', 'Desktop MCP homeDir does not exist')
  }
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP homeDir must be a real directory')
  }
  const ownerUid = homeStat.uid

  const resolvedDataDir = dataDir ?? path.join(homeDir, '.trident')
  let dataStat
  try {
    dataStat = await fsp.lstat(resolvedDataDir)
  } catch {
    throw new DesktopMcpError('agent_unavailable', 'Desktop MCP dataDir does not exist')
  }
  if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP dataDir must be a real directory')
  }
  if (dataStat.uid !== ownerUid) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP dataDir owner does not match homeDir owner')
  }

  const endpointsDir = path.join(resolvedDataDir, 'desktop-endpoints')
  let endpointsStat
  try {
    endpointsStat = await fsp.lstat(endpointsDir)
  } catch {
    throw new DesktopMcpError('agent_unavailable', 'Desktop MCP endpoints directory does not exist')
  }
  if (endpointsStat.isSymbolicLink() || !endpointsStat.isDirectory()) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoints directory must not be a symlink')
  }
  if (endpointsStat.uid !== ownerUid) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoints directory owner does not match homeDir owner')
  }
  if ((endpointsStat.mode & 0o002) !== 0) {
    throw new DesktopMcpError('bad_request', 'Desktop MCP endpoints directory must not be world-writable')
  }

  const realEndpointsDir = await fsp.realpath(endpointsDir)

  if (bindingFile !== undefined) {
    if (typeof bindingFile !== 'string' || !path.isAbsolute(bindingFile) || path.normalize(bindingFile) !== bindingFile) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP bindingFile must be a normalized absolute path')
    }
    if (path.basename(bindingFile) !== 'binding.json') {
      throw new DesktopMcpError('bad_request', 'Desktop MCP bindingFile must be named binding.json')
    }
    const endpointDir = path.dirname(bindingFile)
    const folderName = path.basename(endpointDir)
    const parentDir = path.dirname(endpointDir)
    const parentStat = await fsp.lstat(parentDir)
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP bindingFile parent must be a real directory')
    }
    if ((await fsp.realpath(parentDir)) !== realEndpointsDir) {
      throw new DesktopMcpError('bad_request', 'Desktop MCP bindingFile must reside under dataDir/desktop-endpoints')
    }
    const selected = await validateEndpointAndReadBinding({
      bindingPath: bindingFile,
      folderName,
      ownerUid,
      realEndpointsDir,
      expectedThreadId: threadId,
      expectedSurface: surface,
      strictIdentity: true,
    })
    await verifyBinding(selected)
    return selected
  }

  const entries = await fsp.readdir(endpointsDir, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.name.startsWith('endpoint_')) continue
    const bindingPath = path.join(endpointsDir, entry.name, 'binding.json')
    const matched = await validateEndpointAndReadBinding({
      bindingPath,
      folderName: entry.name,
      ownerUid,
      realEndpointsDir,
      expectedThreadId: threadId,
      expectedSurface: surface,
      strictIdentity: false,
    })
    if (matched) matches.push(matched)
  }

  if (matches.length === 0) {
    throw new DesktopMcpError('agent_unavailable', 'No matching desktop MCP endpoint binding found')
  }

  if (matches.length === 1) {
    await verifyBinding(matches[0])
    return matches[0]
  }

  const verifiedMatches = []
  let unreachableError = null
  let expiredError = null
  for (const candidate of matches) {
    try {
      // A cached success may predate a revoked key or a dead hub, so every competing candidate is checked afresh.
      await verifyBinding(candidate, { fresh: true })
      verifiedMatches.push(candidate)
    } catch (error) {
      if (!(error instanceof DesktopMcpError)) throw error
      if (error.code === 'cancelled') throw error
      // Exclude expired or unreachable stale candidates during auto-discovery, but fail closed on identity mismatch.
      if (error.message === '凭据与绑定不符') throw error
      if (error.code === 'forbidden') {
        expiredError ??= error
        continue
      }
      if (error.code === 'agent_unavailable' || error.code === 'timeout') {
        unreachableError ??= error
        continue
      }
      throw error
    }
  }

  if (verifiedMatches.length === 0) {
    throw unreachableError ?? expiredError ?? new DesktopMcpError('agent_unavailable', 'No matching desktop MCP endpoint binding found')
  }
  if (verifiedMatches.length > 1) {
    throw new DesktopMcpError('bad_request', 'Multiple matching desktop MCP endpoint bindings found')
  }
  return verifiedMatches[0]
}

async function readBoundedResponseText(response) {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
    const contentLength = Number(contentLengthHeader)
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      await response.body?.cancel?.().catch(() => {})
      throw new DesktopMcpError('adapter_failed', 'Desktop MCP response exceeded maximum byte limit')
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        totalBytes += value.byteLength
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {})
          throw new DesktopMcpError('adapter_failed', 'Desktop MCP response exceeded maximum byte limit')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock?.()
    }
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(merged)
    } catch {
      throw new DesktopMcpError('adapter_failed', 'Desktop MCP response contained invalid UTF-8')
    }
  }

  const text = await response.text()
  const byteLength = new TextEncoder().encode(text).byteLength
  if (byteLength > MAX_RESPONSE_BYTES) {
    throw new DesktopMcpError('adapter_failed', 'Desktop MCP response exceeded maximum byte limit')
  }
  return text
}

function assertJsonContentType(response) {
  const rawType = response.headers?.get?.('content-type')
  if (typeof rawType !== 'string' || rawType.trim().length === 0) {
    throw new DesktopMcpError('adapter_failed', 'Desktop MCP response missing Content-Type header')
  }
  const mediaType = rawType.split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new DesktopMcpError('adapter_failed', 'Desktop MCP expected application/json response')
  }
}

function validateInitializeResult(result) {
  if (!isPlainObject(result)) {
    throw new DesktopMcpError('adapter_failed', 'Malformed initialize result from desktop MCP server')
  }
  if (result.protocolVersion !== MCP_PROTOCOL_VERSION) {
    throw new DesktopMcpError('adapter_failed', 'Unsupported MCP protocolVersion from desktop MCP server')
  }
  if (!isPlainObject(result.capabilities)) {
    throw new DesktopMcpError('adapter_failed', 'Malformed initialize capabilities from desktop MCP server')
  }
}

function validateListToolsResult(result) {
  if (!isPlainObject(result) || !Array.isArray(result.tools)) {
    throw new DesktopMcpError('adapter_failed', 'Malformed tools/list result from desktop MCP server')
  }
  for (const tool of result.tools) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
      throw new DesktopMcpError('adapter_failed', 'Malformed tool descriptor from desktop MCP server')
    }
  }
  return result
}

function validateCallToolResult(result) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) {
    throw new DesktopMcpError('adapter_failed', 'Malformed tools/call result from desktop MCP server')
  }
  for (const item of result.content) {
    if (!isPlainObject(item) || typeof item.type !== 'string' || item.type.length === 0) {
      throw new DesktopMcpError('adapter_failed', 'Malformed tools/call content item from desktop MCP server')
    }
  }
  if (result.isError !== undefined && typeof result.isError !== 'boolean') {
    throw new DesktopMcpError('adapter_failed', 'Malformed tools/call isError flag from desktop MCP server')
  }
  return result
}

function validateOpenOptions(options) {
  if (!isPlainObject(options)) {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp requires an options object')
  }
  const {
    threadId,
    homeDir,
    dataDir,
    bindingFile,
    surface = 'codex',
    fetch: customFetch = globalThis.fetch,
    signal,
    timeoutMs,
  } = options

  if (typeof threadId !== 'string' || threadId.trim().length === 0 || threadId !== threadId.trim() || /[\r\n\0\/\\]/.test(threadId)) {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp requires a valid threadId')
  }
  if (typeof homeDir !== 'string' || !path.isAbsolute(homeDir)) {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp requires an absolute homeDir')
  }
  if (dataDir !== undefined && (typeof dataDir !== 'string' || !path.isAbsolute(dataDir))) {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp dataDir must be an absolute path')
  }
  if (typeof surface !== 'string' || surface.trim().length === 0) {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp surface must be a non-empty string')
  }
  if (typeof customFetch !== 'function') {
    throw new DesktopMcpError('bad_request', 'openDesktopMcp requires a valid fetch function')
  }

  return {
    threadId,
    homeDir,
    dataDir,
    bindingFile,
    surface,
    fetchImpl: customFetch,
    signal,
    timeoutMs,
  }
}

/**
 * Open a stateless Streamable HTTP MCP client bound to one local desktop thread endpoint.
 *
 * @param {object} options
 * @param {string} options.threadId Exact native thread identifier (from requestMeta.threadId).
 * @param {string} options.homeDir User home directory path used to resolve default dataDir and owner uid.
 * @param {string} [options.dataDir] Trident data directory (defaults to `<homeDir>/.trident`).
 * @param {string} [options.bindingFile] Optional explicit binding.json path under `<dataDir>/desktop-endpoints`.
 * @param {string} [options.surface='codex'] Expected endpoint surface name.
 * @param {typeof fetch} [options.fetch] Optional fetch implementation override.
 * @param {AbortSignal} [options.signal] Optional AbortSignal for initial handshake.
 * @param {number} [options.timeoutMs=30000] Optional per-request timeout in ms (capped at 30000).
 * @returns {Promise<{ listTools: (opts?: { signal?: AbortSignal, timeoutMs?: number }) => Promise<object>, callTool: (params: { name: string, arguments?: Record<string, unknown> }, opts?: { signal?: AbortSignal, timeoutMs?: number }) => Promise<object>, close: () => Promise<void> }>}
 */
export async function openDesktopMcp(options) {
  const config = validateOpenOptions(options)
  const activeControllers = new Set()
  const verifiedBindings = new Map()

  let closed = false
  let initialized = false
  let activeBinding = null
  let activeFingerprint = null
  let nextRpcId = 1
  let readyChain = Promise.resolve()

  function bindingFingerprint(binding) {
    return `${binding.endpointId}\0${binding.baseUrl}\0${binding.key}\0${binding.endpoint.surface}\0${binding.endpoint.nativeId}`
  }

  function assertOpen() {
    if (closed) {
      throw new DesktopMcpError('cancelled', 'Desktop MCP client is closed')
    }
  }

  function createBoundedAbort(parentSignal, timeoutMs) {
    const requested = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(timeoutMs)
    const boundedMs = Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS
    const controller = new AbortController()
    activeControllers.add(controller)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, boundedMs)
    const onParentAbort = () => controller.abort()
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort()
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true })
      }
    }
    return {
      signal: controller.signal,
      isTimedOut: () => timedOut,
      cleanup: () => {
        clearTimeout(timer)
        parentSignal?.removeEventListener('abort', onParentAbort)
        activeControllers.delete(controller)
      },
    }
  }

  async function sendHttpRpc(binding, { body, expectBody, requestId, signal, timeoutMs, mutating }) {
    assertOpen()
    const abort = createBoundedAbort(signal, timeoutMs)

    function failRpc(code, message) {
      initialized = false
      const detail = requestId !== undefined ? { requestId } : undefined
      const reqSuffix = requestId !== undefined ? ` (requestId=${requestId})` : ''
      const replayHint = mutating
        ? '. Request was not replayed; inspect state before retrying.'
        : ''
      return new DesktopMcpError(code, `${message}${reqSuffix}${replayHint}`, detail)
    }

    function classifyTransportError(fallbackMessage) {
      if (closed) return failRpc('cancelled', 'Desktop MCP client closed during request')
      if (abort.isTimedOut()) return failRpc('timeout', 'Desktop MCP request timed out')
      if (signal?.aborted) return failRpc('cancelled', 'Desktop MCP request aborted')
      return failRpc('adapter_failed', fallbackMessage)
    }

    try {
      let response
      try {
        assertOpen()
        response = await config.fetchImpl(binding.mcpUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${binding.key}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: abort.signal,
        })
        if (closed) {
          await response.body?.cancel?.().catch(() => {})
          throw classifyTransportError('Desktop MCP client closed during request')
        }
      } catch {
        throw classifyTransportError('Desktop MCP transport failed')
      }

      if (!expectBody) {
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel?.().catch(() => {})
          verifiedBindings.delete(bindingFingerprint(binding))
          throw failRpc('forbidden', '凭据已失效')
        }
        if (response.status === 404) {
          await response.body?.cancel?.().catch(() => {})
          throw failRpc('agent_unavailable', 'Desktop MCP endpoint not found')
        }
        if (response.status !== 202 && response.status !== 200 && response.status !== 204) {
          await response.body?.cancel?.().catch(() => {})
          throw failRpc('adapter_failed', `Desktop MCP notification rejected with HTTP ${response.status}`)
        }
        try {
          await readBoundedResponseText(response)
        } catch (error) {
          await response.body?.cancel?.().catch(() => {})
          if (error instanceof DesktopMcpError) {
            throw failRpc(error.code, error.message)
          }
          throw classifyTransportError('Desktop MCP failed reading notification response')
        }
        return undefined
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {})
        verifiedBindings.delete(bindingFingerprint(binding))
        throw failRpc('forbidden', '凭据已失效')
      }
      if (response.status === 404) {
        await response.body?.cancel?.().catch(() => {})
        throw failRpc('agent_unavailable', 'Desktop MCP endpoint not found')
      }
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {})
        throw failRpc('adapter_failed', `Desktop MCP returned HTTP ${response.status}`)
      }

      try {
        assertJsonContentType(response)
      } catch (error) {
        await response.body?.cancel?.().catch(() => {})
        if (error instanceof DesktopMcpError) {
          throw failRpc(error.code, error.message)
        }
        throw failRpc('adapter_failed', 'Desktop MCP response had invalid Content-Type')
      }

      let rawText
      try {
        rawText = await readBoundedResponseText(response)
      } catch (error) {
        await response.body?.cancel?.().catch(() => {})
        if (error instanceof DesktopMcpError) {
          throw failRpc(error.code, error.message)
        }
        throw classifyTransportError('Desktop MCP failed reading response')
      }

      let message
      try {
        message = JSON.parse(rawText)
      } catch {
        throw failRpc('adapter_failed', 'Desktop MCP returned invalid JSON')
      }

      if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
        throw failRpc('adapter_failed', 'Desktop MCP returned invalid JSON-RPC envelope')
      }
      if (message.id !== requestId) {
        throw failRpc('adapter_failed', 'Desktop MCP JSON-RPC id mismatch')
      }

      const hasResult = Object.hasOwn(message, 'result') && message.result !== undefined
      const hasError = Object.hasOwn(message, 'error') && message.error !== undefined
      if (hasResult === hasError) {
        throw failRpc('adapter_failed', 'Desktop MCP response must contain either result or error')
      }

      if (hasError) {
        if (!isPlainObject(message.error) || typeof message.error.code !== 'number' || typeof message.error.message !== 'string') {
          throw failRpc('adapter_failed', 'Desktop MCP returned malformed JSON-RPC error')
        }
        initialized = false
        throw new DesktopMcpError(
          'adapter_failed',
          `Desktop MCP JSON-RPC error ${message.error.code} (requestId=${requestId}); inspect state before retrying`,
          { requestId, rpcCode: message.error.code },
        )
      }

      return message.result
    } finally {
      abort.cleanup()
    }
  }

  async function verifyBindingIdentity(binding, { signal, timeoutMs, fresh = false }) {
    assertOpen()
    if (signal?.aborted) {
      throw new DesktopMcpError('cancelled', 'Desktop MCP operation aborted')
    }
    const fingerprint = bindingFingerprint(binding)
    const cached = fresh ? undefined : verifiedBindings.get(fingerprint)
    if (cached) {
      return cached
    }

    const abort = createBoundedAbort(signal, timeoutMs)
    function classifySelfTransportError() {
      if (closed) return new DesktopMcpError('cancelled', 'Desktop MCP client closed during request')
      if (abort.isTimedOut()) return new DesktopMcpError('timeout', 'hub 暂时不可达')
      if (signal?.aborted) return new DesktopMcpError('cancelled', 'Desktop MCP request aborted')
      return new DesktopMcpError('agent_unavailable', 'hub 暂时不可达')
    }

    try {
      let response
      try {
        assertOpen()
        response = await config.fetchImpl(binding.selfUrl, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${binding.key}`,
            accept: 'application/json',
          },
          redirect: 'error',
          signal: abort.signal,
        })
        if (closed) {
          await response.body?.cancel?.().catch(() => {})
          throw classifySelfTransportError()
        }
      } catch (error) {
        if (error instanceof DesktopMcpError) throw error
        throw classifySelfTransportError()
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {})
        verifiedBindings.delete(fingerprint)
        throw new DesktopMcpError('forbidden', '凭据已失效')
      }
      if (response.status === 404) {
        await response.body?.cancel?.().catch(() => {})
        throw new DesktopMcpError('agent_unavailable', 'Desktop MCP self endpoint not found')
      }
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        await response.body?.cancel?.().catch(() => {})
        throw new DesktopMcpError('agent_unavailable', 'hub 暂时不可达')
      }
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {})
        throw new DesktopMcpError('adapter_failed', `Desktop MCP /self returned HTTP ${response.status}`)
      }

      try {
        assertJsonContentType(response)
      } catch (error) {
        await response.body?.cancel?.().catch(() => {})
        if (error instanceof DesktopMcpError) throw error
        throw new DesktopMcpError('adapter_failed', 'Desktop MCP /self response had invalid Content-Type')
      }

      let rawText
      try {
        rawText = await readBoundedResponseText(response)
      } catch (error) {
        await response.body?.cancel?.().catch(() => {})
        if (error instanceof DesktopMcpError) throw error
        throw classifySelfTransportError()
      }

      let self
      try {
        self = JSON.parse(rawText)
      } catch {
        throw new DesktopMcpError('adapter_failed', 'Desktop MCP /self returned invalid JSON')
      }

      if (!isPlainObject(self)
        || typeof self.id !== 'string' || self.id.length === 0
        || typeof self.surface !== 'string' || self.surface.length === 0
        || typeof self.nativeId !== 'string' || self.nativeId.length === 0
        || (self.cwd !== undefined && self.cwd !== null && typeof self.cwd !== 'string')) {
        throw new DesktopMcpError('adapter_failed', 'Malformed /self response from desktop MCP server')
      }

      if (self.id !== binding.endpointId
        || self.surface !== binding.endpoint.surface
        || self.nativeId !== binding.endpoint.nativeId) {
        throw new DesktopMcpError('forbidden', '凭据与绑定不符')
      }

      const confirmed = Object.freeze({
        id: self.id,
        surface: self.surface,
        nativeId: self.nativeId,
        cwd: self.cwd ?? null,
      })
      verifiedBindings.set(fingerprint, confirmed)
      return confirmed
    } finally {
      abort.cleanup()
    }
  }

  async function performInitialize(binding, { signal, timeoutMs }) {
    const initId = nextRpcId++
    const initResult = await sendHttpRpc(binding, {
      body: {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      },
      expectBody: true,
      requestId: initId,
      signal,
      timeoutMs,
      mutating: false,
    })
    validateInitializeResult(initResult)
    assertOpen()

    await sendHttpRpc(binding, {
      body: {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
      expectBody: false,
      requestId: undefined,
      signal,
      timeoutMs,
      mutating: false,
    })
  }

  function ensureReady({ signal, timeoutMs } = {}) {
    const step = async () => {
      assertOpen()
      if (signal?.aborted) {
        throw new DesktopMcpError('cancelled', 'Desktop MCP operation aborted')
      }
      const timeout = timeoutMs ?? config.timeoutMs
      let binding
      try {
        binding = await resolveBinding(config, (candidate, options) => verifyBindingIdentity(candidate, { signal, timeoutMs: timeout, fresh: options?.fresh === true }))
      } catch (error) {
        if (error instanceof DesktopMcpError) throw error
        throw new DesktopMcpError('bad_request', 'Desktop MCP binding cannot be read safely')
      }
      assertOpen()
      const fingerprint = bindingFingerprint(binding)
      if (fingerprint !== activeFingerprint) {
        initialized = false
        activeBinding = binding
        activeFingerprint = fingerprint
      }
      if (!initialized) {
        await performInitialize(activeBinding, { signal, timeoutMs: timeout })
        assertOpen()
        initialized = true
      }
      return activeBinding
    }
    const next = readyChain.then(step, step)
    readyChain = next.catch(() => {})
    return next
  }

  await ensureReady({ signal: config.signal, timeoutMs: config.timeoutMs })

  return {
    async listTools(opOpts = {}) {
      const binding = await ensureReady(opOpts)
      const requestId = nextRpcId++
      try {
        const result = await sendHttpRpc(binding, {
          body: {
            jsonrpc: '2.0',
            id: requestId,
            method: 'tools/list',
            params: {},
          },
          expectBody: true,
          requestId,
          signal: opOpts.signal,
          timeoutMs: opOpts.timeoutMs ?? config.timeoutMs,
          mutating: false,
        })
        return validateListToolsResult(result)
      } catch (error) {
        initialized = false
        throw error
      }
    },

    async callTool(params, opOpts = {}) {
      assertOpen()
      if (!isPlainObject(params)) {
        throw new DesktopMcpError('bad_request', 'callTool requires a parameter object')
      }
      const { name, arguments: toolArgs } = params
      if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
        throw new DesktopMcpError('bad_request', 'callTool only permits trident_chat_* tool names')
      }
      if (toolArgs !== undefined && !isPlainObject(toolArgs)) {
        throw new DesktopMcpError('bad_request', 'callTool arguments must be an object when provided')
      }

      const binding = await ensureReady(opOpts)
      const requestId = nextRpcId++
      const result = await sendHttpRpc(binding, {
        body: {
          jsonrpc: '2.0',
          id: requestId,
          method: 'tools/call',
          params: {
            name,
            arguments: toolArgs ?? {},
          },
        },
        expectBody: true,
        requestId,
        signal: opOpts.signal,
        timeoutMs: opOpts.timeoutMs ?? config.timeoutMs,
        mutating: true,
      })
      try {
        return validateCallToolResult(result)
      } catch (error) {
        initialized = false
        if (error instanceof DesktopMcpError && error.requestId === undefined) {
          throw new DesktopMcpError(error.code, `${error.message} (requestId=${requestId})`, { requestId })
        }
        throw error
      }
    },

    async close() {
      closed = true
      initialized = false
      verifiedBindings.clear()
      for (const controller of activeControllers) {
        controller.abort()
      }
      activeControllers.clear()
    },
  }
}
