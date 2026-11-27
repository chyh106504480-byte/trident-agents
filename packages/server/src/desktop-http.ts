import type { IncomingMessage, ServerResponse } from 'node:http'
import { endDesktopReply, handleDesktopMcp } from './desktop-mcp-http.js'
import { decodePathPart, readJsonBody } from './http.js'
import { TridentError } from '@trident/protocol'
import type { DesktopEndpoint, DesktopMessenger, DesktopSend } from '@trident/core'

/** Minimal response boundary shared by REST and the MCP transport adapter. */
export type DesktopReply = Partial<Pick<ServerResponse, 'once' | 'off' | 'destroyed'>> & { writeHead: (status: number, headers: Record<string, string | number>) => unknown; end: (body: string) => unknown }

const reject = (message: string): never => { throw new TridentError('forbidden', message) }
const send = (res: DesktopReply, value: unknown, headers: Record<string, string> = {}, onFinish?: () => void): void => {
  const body = JSON.stringify(value)
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers })
  endDesktopReply(res, body, onFinish)
}
const readBodyObject = async (req: IncomingMessage, res: DesktopReply, signal: AbortSignal): Promise<Record<string, unknown> | null> => {
  const result = await readJsonBody(req, signal, { requireJsonContentType: false })
  if (result.tooLarge) {
    const body = JSON.stringify({ error: { code: 'bad_request', message: 'request body exceeds 4 MiB' } })
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
    res.end(body)
    return null
  }
  if (!result.value || typeof result.value !== 'object' || Array.isArray(result.value)) throw new TridentError('bad_request', 'Expected JSON object')
  return result.value as Record<string, unknown>
}
const required = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new TridentError('bad_request', `Expected ${name}`)
  return value
}

/** Scoped endpoint keys can reach messaging routes only; management requires the human-owner boundary. */
export async function handleDesktopRoute(opts: {
  req: IncomingMessage; res: DesktopReply; url: URL; messenger: DesktopMessenger; owner: boolean; baseUrl?: string; signal?: AbortSignal; method?: string; body?: Record<string, unknown>
}): Promise<boolean> {
  const { req, res, url, messenger, owner } = opts
  if (!url.pathname.startsWith('/api/desktop/')) return false
  const signal = opts.signal ?? new AbortController().signal
  if (signal.aborted) throw new TridentError('cancelled', 'request aborted')
  if (url.pathname === '/api/desktop/mcp') {
    await handleDesktopMcp({ req, res, messenger, signal, invoke: async operation => {
      let output: unknown
      const capture: DesktopReply = { writeHead: () => undefined, end: body => { output = JSON.parse(body) as unknown } }
      await handleDesktopRoute({ req, res: capture, messenger, owner: false, signal, method: operation.method, body: operation.body,
        url: new URL('/api/desktop' + operation.path, url) })
      return output
    } })
    return true
  }
  const method = opts.method ?? req.method
  const readBody = (): Promise<Record<string, unknown> | null> =>
    opts.body === undefined ? readBodyObject(req, res, signal) : Promise.resolve(opts.body)
  const { store } = messenger
  const token = /^Bearer\s+(\S+)$/u.exec(req.headers.authorization ?? '')?.[1]
  let actor: DesktopEndpoint | null = null
  if (!owner) {
    if (!token) reject('An enrolled endpoint capability is required')
    actor = store.authenticate(token!)
  }
  const requireOwner = (): void => { if (!owner) reject('Only the owner may enroll, pause or manage conversations') }
  const endpointId = (requested?: unknown): string => {
    if (actor) {
      if (requested !== undefined && requested !== actor.id) reject('Endpoint identity cannot be overridden')
      return actor.id
    }
    return required(requested, 'endpoint id')
  }
  const visible = (): DesktopEndpoint[] => {
    const ids = new Set(actor ? [actor.id, ...store.rooms(actor.id).flatMap(room => room.members)] : store.endpoints().map(endpoint => endpoint.id))
    return store.endpoints().filter(endpoint => ids.has(endpoint.id))
  }
  const path = url.pathname.slice('/api/desktop'.length)
  if (path === '/duty' && (method === 'PUT' || method === 'DELETE')) {
    requireOwner()
    const body = method === 'PUT' ? await readBody() : {}
    if (body === null) return true
    const project = required(method === 'PUT' ? body.project : url.searchParams.get('project'), 'project')
    if (method === 'PUT') messenger.setDuty(project, required(body.endpointId, 'endpointId'))
    else messenger.clearDuty(project)
    send(res, { project, endpointId: method === 'PUT' ? body.endpointId : null })
    return true
  }
  if (method === 'GET' && path === '/self') {
    if (!actor) throw new TridentError('forbidden', '此接口需要端点凭据。')
    const { id, surface, nativeId, cwd } = actor
    send(res, { id, surface, nativeId, cwd })
    return true
  }
  if (method === 'GET' && path === '/endpoints') { send(res, visible()); return true }
  if (method === 'GET' && path === '/rooms') { send(res, store.rooms(actor?.id)); return true }
  if (method === 'GET' && path === '/status') {
    send(res, visible().map(endpoint => ({ endpoint, readiness: messenger.health(endpoint.id) }))); return true
  }
  if (method === 'POST' && path === '/conversations') {
    requireOwner()
    const body = await readBody()
    if (body === null) return true
    if (body.surface !== 'antigravity' && body.surface !== 'codex') throw new TridentError('bad_request', '仅支持新建 Antigravity 或 Codex 对话。Claude 暂不支持新建。')
    if (!opts.baseUrl) throw new TridentError('internal', '缺少用于端点绑定的本地服务地址。')
    const endpoint = await messenger.createConversation({
      surface: body.surface, cwd: body.cwd == null ? null : required(body.cwd, 'cwd'),
      project: body.project == null ? null : required(body.project, 'project'),
      title: required(body.title, 'title'), prompt: required(body.prompt, 'prompt'),
      model: body.model === undefined ? undefined : required(body.model, 'model'),
    }, opts.baseUrl, signal)
    send(res, { endpoint })
    return true
  }
  if (method === 'POST' && path === '/endpoints') {
    requireOwner()
    const body = await readBody()
    if (body === null) return true
    if (!opts.baseUrl) throw new TridentError('internal', '缺少用于端点绑定的本地服务地址。')
    send(res, messenger.enroll({ surface: required(body.surface, 'surface') as DesktopEndpoint['surface'],
      nativeId: required(body.nativeId, 'nativeId'), hostId: body.hostId === undefined ? 'local' : required(body.hostId, 'hostId'),
      cwd: body.cwd === null ? null : required(body.cwd, 'cwd'), title: required(body.title, 'title') }, opts.baseUrl))
    return true
  }
  if (method === 'POST' && path === '/rooms') {
    requireOwner(); const body = await readBody()
    if (body === null) return true
    send(res, store.createRoom({ name: required(body.name, 'room name'), members: body.members as string[], maxHops: body.maxHops as number | undefined, maxMessages: body.maxMessages as number | undefined })); return true
  }
  const pause = /^\/(endpoints|rooms)\/([^/]+)\/pause$/u.exec(path)
  if (method === 'POST' && pause) {
    requireOwner(); const body = await readBody()
    if (body === null) return true
    if (typeof body.paused !== 'boolean') throw new TridentError('bad_request', 'paused must be boolean')
    const id = decodePathPart(pause[2])
    send(res, pause[1] === 'rooms' ? store.pauseRoom(id, body.paused) : store.pauseEndpoint(id, body.paused))
    if (!body.paused) void messenger.flush()
    return true
  }
  if (method === 'GET' && path === '/inbox') {
    const id = endpointId(url.searchParams.get('endpoint') ?? undefined)
    const headers = { 'X-Trident-Inbox-More': 'false' }
    // HubClient exposes JSON bodies. The bridge opts into a copy of the same header on this single read.
    const envelope = actor && url.searchParams.get('view') === 'stdio'
      ? { surface: actor.surface, headers, messages: [] } : undefined
    const bytes = envelope && Buffer.byteLength(JSON.stringify(envelope))
    const batch = actor ? messenger.readInbox(id, bytes) : { ...store.inboxBatch(id), onFinish: undefined }
    headers['X-Trident-Inbox-More'] = String(batch.more)
    send(res, envelope ? { ...envelope, messages: batch.messages } : batch.messages, headers, batch.onFinish)
    return true
  }
  if (method === 'POST' && path === '/send') {
    const body = await readBody()
    if (body === null) return true
    const from = endpointId(body.from)
    send(res, messenger.send(from, {
      roomId: required(body.roomId, 'roomId'), to: required(body.to, 'recipient'), body: required(body.body, 'body'),
      requestId: required(body.requestId, 'requestId'), replyTo: body.replyTo === undefined ? undefined : required(body.replyTo, 'replyTo'),
    } satisfies DesktopSend))
    return true
  }
  if (method === 'POST' && path === '/ack') {
    const body = await readBody()
    if (body === null) return true
    const id = endpointId(body.endpoint)
    if (!Array.isArray(body.ids) || body.ids.some(value => typeof value !== 'string')) throw new TridentError('bad_request', 'Expected message ids')
    await messenger.ack(id, body.ids as string[])
    send(res, { handled: body.ids }); return true
  }
  const messageMatch = /^\/messages\/([^/]+)$/u.exec(path)
  if (method === 'GET' && messageMatch) {
    const value = store.message(decodePathPart(messageMatch[1]))
    if (actor && value.from !== actor.id && value.to !== actor.id) reject('This conversation cannot read that message')
    send(res, value); return true
  }
  const probe = /^\/endpoints\/([^/]+)\/probe$/u.exec(path)
  if (method === 'POST' && probe) {
    const id = decodePathPart(probe[1]); endpointId(id)
    send(res, await messenger.probe(id, signal)); return true
  }
  if (method === 'POST' && path === '/flush') {
    requireOwner(); await messenger.flush(); send(res, { checked: true }); return true
  }
  throw new TridentError('bad_request', 'Unknown desktop messaging route')
}
