import type {
  AgentDescriptor,
  AgentHealth,
  BroadcastResult,
  ClaudeConversation,
  ClaudeConversationHistory,
  ClaudeDesktopOpen,
  ClaudeHolder,
  EffortOption,
  ImageInput,
  ModelOption,
  OrgView,
  PipelineRun,
  PipelineSpec,
  QuotaHold,
  RelayResult,
  SearchHit,
  SessionRecord,
  StoredEvent,
  TaskDecisionRequest,
  TaskDetail,
  TaskRecord,
  TaskStatus,
  UsageReport,
} from '@trident/protocol'

declare global {
  interface Window {
    __TRIDENT__?: { token: string; port: number; owner?: string }
  }
}

/** Agent metadata and its latest measured health. */
export type AgentRow = {
  descriptor: AgentDescriptor
  health: AgentHealth | null
  /**
   * What the agent says it can run, or null when it cannot say without a live
   * session (the ACP runtimes only learn their list from a handshake). The
   * server has sent this since the models work landed; the client type simply
   * never grew the field, so nothing could read it.
   */
  models: ModelOption[] | null
  /** Thinking efforts the agent offers; null until it has reported any. An empty list means it offers none. */
  efforts: EffortOption[] | null
}

/** Initial WebSocket snapshot sent by the hub. */
export type HelloMessage = {
  type: 'hello'
  agents: AgentRow[]
  sessions: SessionRecord[]
  version: string
  /** Working directory the UI pre-fills when no existing session suggests one. */
  cwdDefault: string
}

/** One stored event delivered over the WebSocket. */
export type EventMessage = { type: 'event'; event: StoredEvent }

/** Every message the web client accepts from the hub WebSocket. */
export type ServerMessage = HelloMessage | EventMessage | { type: 'pong' }

const boot = window.__TRIDENT__
/** The hub's OS login name, or empty when the hub did not send one. */
export const ownerLogin = boot?.owner ?? ''
const token = boot?.token ?? import.meta.env.VITE_TRIDENT_TOKEN ?? ''
const baseUrl = boot
  ? `${window.location.protocol}//${window.location.hostname}:${boot.port}`
  : (import.meta.env.VITE_TRIDENT_URL ?? '').replace(/\/+$/, '')

const defaultRequestTimeoutMs = 30_000

/** Existing desktop chats are managed independently of hub-owned worker sessions. */
export type DesktopEndpointRow = { id: string; nativeId: string; surface: string; title: string; cwd: string | null; paused: boolean }
/** Latest native readiness observed while probing or dispatching. */
export type DesktopStatusRow = { endpoint: DesktopEndpointRow; readiness: { state: string; detail?: string } | null }
/** An explicitly selected group of existing desktop conversations. */
export type DesktopRoomRow = { id: string; name: string; members: string[]; paused: boolean; maxHops: number; maxMessages: number; sent: number }
const longRequestTimeoutMs = 10 * 60_000

const jsonBody = (body: unknown): RequestInit => ({
  body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json' },
})

/** Owner-facing controls for already-enrolled original conversations. */
export const desktopApi = {
  status: (signal?: AbortSignal) => request<DesktopStatusRow[]>('/api/desktop/status', { signal }),
  rooms: (signal?: AbortSignal) => request<DesktopRoomRow[]>('/api/desktop/rooms', { signal }),
  createRoom: (name: string, members: string[]) => request('/api/desktop/rooms', { method: 'POST', ...jsonBody({ name, members }) }),
  pauseEndpoint: (id: string, paused: boolean) => request(`/api/desktop/endpoints/${encodeURIComponent(id)}/pause`, { method: 'POST', ...jsonBody({ paused }) }),
  pauseRoom: (id: string, paused: boolean) => request(`/api/desktop/rooms/${encodeURIComponent(id)}/pause`, { method: 'POST', ...jsonBody({ paused }) }),
  probe: (id: string) => request(`/api/desktop/endpoints/${encodeURIComponent(id)}/probe`, { method: 'POST', ...jsonBody({}) }),
  createConversation: (input: { surface: 'antigravity' | 'codex'; title: string; prompt: string; model?: string; cwd?: string; project?: string }) =>
    request<{ endpoint: DesktopEndpointRow }>('/api/desktop/conversations', { method: 'POST', ...jsonBody(input) }),
}

const claudePath = (nativeId: string): string => `/api/claude/conversations/${encodeURIComponent(nativeId)}`

/** The machine's Claude Code conversations and the hand-over to Claude Code desktop (contract §11). */
export const claudeApi = {
  conversations: (signal?: AbortSignal) => request<ClaudeConversation[]>('/api/claude/conversations', { signal }),
  conversation: (nativeId: string, signal?: AbortSignal) => request<ClaudeConversationHistory>(claudePath(nativeId), { signal }),
  /** Who holds the conversation right now: a registry read, cheap enough to poll. */
  holders: (nativeId: string, signal?: AbortSignal) => request<ClaudeHolder[]>(`${claudePath(nativeId)}/holders`, { signal }),
  /** Binds the conversation to a Trident session in sharing mode and returns that session. */
  adopt: (nativeId: string) => request<SessionRecord>(`${claudePath(nativeId)}/adopt`, { method: 'POST', ...jsonBody({}) }),
  /** Asks the hub to open the conversation in Claude Code desktop. */
  open: (nativeId: string) => request<ClaudeDesktopOpen>(`${claudePath(nativeId)}/open`, { method: 'POST', ...jsonBody({}) }),
  /** Parks a message on a shared session; the hub sends it once nobody else holds the conversation. */
  park: (sessionId: string, text: string) =>
    request<SessionRecord>(`/api/sessions/${encodeURIComponent(sessionId)}/park`, { method: 'POST', ...jsonBody({ text }) }),
  /** Takes a parked message back; `text` is null when there was none. */
  unpark: (sessionId: string) =>
    request<{ text: string | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/park`, { method: 'DELETE' }),
  /** Puts a Trident Claude session into sharing mode and opens it in Claude Code desktop. */
  share: (sessionId: string) =>
    request<{ session: SessionRecord } & ClaudeDesktopOpen>(`/api/sessions/${encodeURIComponent(sessionId)}/share`, { method: 'POST', ...jsonBody({}) }),
}

/** An error returned by the hub, carrying its stable machine-readable code. */
export class ApiError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.code = code
  }
}

const errorPayload = async (
  response: Response,
): Promise<{ code: string | null; message: string }> => {
  try {
    const body: unknown = await response.json()
    if (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof body.error === 'object' &&
      body.error !== null &&
      'message' in body.error &&
      typeof body.error.message === 'string'
    ) {
      const code =
        'code' in body.error && typeof body.error.code === 'string' ? body.error.code : null
      return { code, message: body.error.message }
    }
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    // A malformed error body still has a useful HTTP status fallback.
  }
  return { code: null, message: response.statusText || `Request failed with status ${response.status}` }
}

const request = async <T>(
  path: string,
  init: RequestInit = {},
  timeoutMs: number | null = defaultRequestTimeoutMs,
): Promise<T> => {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)

  const timeoutSignal = timeoutMs === null ? null : AbortSignal.timeout(timeoutMs)
  const signal =
    init.signal && timeoutSignal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : (init.signal ?? timeoutSignal ?? undefined)

  try {
    const response = await fetch(`${baseUrl}${path}`, { ...init, headers, signal })
    if (!response.ok) {
      const { code, message } = await errorPayload(response)
      throw new ApiError(code ?? 'internal', message)
    }
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  } catch (cause) {
    if (timeoutSignal?.aborted && signal?.reason === timeoutSignal.reason) {
      const timeoutLabel = timeoutMs === longRequestTimeoutMs ? '10 分钟' : '30 秒'
      throw new Error(`请求超时（${timeoutLabel}），Hub 可能没有响应`)
    }
    throw cause
  }
}

/** Like `request`, for the routes that answer with plain text rather than JSON. */
const requestText = async (path: string, signal?: AbortSignal): Promise<string> => {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${token}`)
  const timeoutSignal = AbortSignal.timeout(defaultRequestTimeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  try {
    const response = await fetch(`${baseUrl}${path}`, { headers, signal: requestSignal })
    if (!response.ok) {
      const { code, message } = await errorPayload(response)
      throw new ApiError(code ?? 'internal', message)
    }
    return await response.text()
  } catch (cause) {
    if (timeoutSignal.aborted && requestSignal.reason === timeoutSignal.reason) {
      throw new Error('请求超时（30 秒），Hub 可能没有响应')
    }
    throw cause
  }
}

const dispositionFilename = (value: string | null): string | null => {
  if (!value) return null

  const encoded = value.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i)?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim().replace(/^"|"$/g, ''))
    } catch {
      // Fall through to the plain filename when RFC 5987 decoding fails.
    }
  }

  const plain = value.match(/filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i)
  const filename = (plain?.[1] ?? plain?.[2])?.trim().replace(/\\(["\\])/g, '$1')
  return filename || null
}

const requestBlob = async (
  path: string,
  fallbackFilename: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string }> => {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${token}`)
  const timeoutSignal = AbortSignal.timeout(defaultRequestTimeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  try {
    const response = await fetch(`${baseUrl}${path}`, { headers, signal: requestSignal })
    if (!response.ok) {
      const { code, message } = await errorPayload(response)
      throw new ApiError(code ?? 'internal', message)
    }
    return {
      blob: await response.blob(),
      filename: dispositionFilename(response.headers.get('Content-Disposition')) ?? fallbackFilename,
    }
  } catch (cause) {
    if (timeoutSignal.aborted && requestSignal.reason === timeoutSignal.reason) {
      throw new Error('请求超时（30 秒），Hub 可能没有响应')
    }
    throw cause
  }
}

const sessionPath = (id: string, suffix = ''): string => `/api/sessions/${encodeURIComponent(id)}${suffix}`
const taskPath = (id: string, suffix = ''): string => `/api/tasks/${encodeURIComponent(id)}${suffix}`

/** Typed REST client for the Trident hub. */
export const api: {
  baseUrl: string
  token: string
  health(): Promise<{ ok: boolean; version: string; agents: AgentHealth[] }>
  agents(): Promise<AgentRow[]>
  probe(agentId: string): Promise<AgentHealth>
  sessions(filter?: { agentId?: string; status?: string }): Promise<SessionRecord[]>
  createSession(body: { agentId: string; cwd: string; model?: string | null; effort?: string | null; title?: string }): Promise<SessionRecord>
  session(id: string): Promise<SessionRecord>
  events(id: string, since?: number): Promise<StoredEvent[]>
  prompt(id: string, text: string, images?: readonly ImageInput[]): Promise<{ promptId: string }>
  cancel(id: string): Promise<void>
  close(id: string): Promise<void>
  /** Close AND forget the record. This is what the session list's × means. */
  remove(id: string): Promise<void>
  setModel(id: string, model: string): Promise<void>
  setEffort(id: string, effort: string): Promise<void>
  /** Rename a session and return the stored record. */
  renameSession(id: string, title: string): Promise<SessionRecord>
  /** Replace a session's metadata tags and return the stored record. */
  setSessionTags(id: string, tags: string[]): Promise<SessionRecord>
  answerPermission(id: string, requestId: string, optionId: string | null): Promise<void>
  relay(body: Record<string, unknown>): Promise<RelayResult>
  broadcast(body: Record<string, unknown>): Promise<BroadcastResult>
  pipelines(): Promise<PipelineSpec[]>
  savePipeline(spec: Record<string, unknown>): Promise<PipelineSpec>
  runs(pipelineId?: string): Promise<PipelineRun[]>
  runPipeline(id: string, vars: Record<string, string>): Promise<{ runId: string }>
  run(runId: string): Promise<PipelineRun>
  codexctl(cmd: string, args?: string[]): Promise<unknown>
  search(
    opts: { q: string; agent?: string; limit?: number; offset?: number },
    signal?: AbortSignal,
  ): Promise<SearchHit[]>
  usage(opts?: { agent?: string; since?: number }, signal?: AbortSignal): Promise<UsageReport>
  exportSession(
    id: string,
    format: 'md' | 'json',
    signal?: AbortSignal,
  ): Promise<{ blob: Blob; filename: string }>
  /** A project's org chart, what is wrong with it, and where this client sits in it. */
  getOrg(project: string): Promise<OrgView>
  /** List the hub's effective account and model quota holds. */
  quotaHolds(): Promise<QuotaHold[]>
  /** Clear all member holds, or one model key (null selects the account), as the owner. */
  clearQuotaHold(agentId: string, model?: string | null): Promise<void>
  /** Tasks newest first; without a filter, every project's. */
  listTasks(filter?: { project?: string; status?: TaskStatus[]; assignee?: string; parent?: string | null; limit?: number }): Promise<TaskRecord[]>
  /** One task with its whole timeline. */
  getTask(id: string, signal?: AbortSignal): Promise<TaskDetail>
  /** The task's changes as `git diff` text: its worktree against the base, or the saved patch once final. */
  getTaskDiff(id: string, signal?: AbortSignal): Promise<string>
  /**
   * Decides on a task. No client timeout: an accept may re-run the whole gate on
   * the current HEAD, and a request dropped part-way through cancels that run.
   */
  decideTask(id: string, body: TaskDecisionRequest): Promise<TaskRecord>
} = {
  baseUrl,
  token,
  health: () => request('/api/health'),
  agents: () => request('/api/agents'),
  probe: (agentId) => request(`/api/agents/${encodeURIComponent(agentId)}/probe`, { method: 'POST' }),
  sessions: (filter) => {
    const query = new URLSearchParams()
    if (filter?.agentId) query.set('agent', filter.agentId)
    if (filter?.status) query.set('status', filter.status)
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return request(`/api/sessions${suffix}`)
  },
  createSession: (body) => request('/api/sessions', { method: 'POST', ...jsonBody(body) }),
  session: (id) => request(sessionPath(id)),
  events: (id, since) => {
    const suffix = since === undefined ? '/events' : `/events?since=${encodeURIComponent(String(since))}`
    return request(sessionPath(id, suffix))
  },
  prompt: (id, text, images) =>
    request(
      sessionPath(id, '/prompt'),
      { method: 'POST', ...jsonBody(images && images.length > 0 ? { text, images } : { text }) },
    ),
  cancel: (id) => request(sessionPath(id, '/cancel'), { method: 'POST' }),
  close: (id) => request(sessionPath(id, '/close'), { method: 'POST' }),
  remove: (id) => request(sessionPath(id), { method: 'DELETE' }),
  setModel: (id, model) => request(sessionPath(id, '/model'), { method: 'POST', ...jsonBody({ model }) }),
  setEffort: (id, effort) => request(sessionPath(id, '/effort'), { method: 'POST', ...jsonBody({ effort }) }),
  renameSession: (id, title) =>
    request(sessionPath(id), { method: 'PATCH', ...jsonBody({ title }) }),
  setSessionTags: (id, tags) =>
    request(sessionPath(id), { method: 'PATCH', ...jsonBody({ tags }) }),
  answerPermission: (id, requestId, optionId) =>
    request(sessionPath(id, '/permission'), { method: 'POST', ...jsonBody({ requestId, optionId }) }),
  relay: (body) =>
    request(
      '/api/relay',
      { method: 'POST', ...jsonBody(body) },
      body.wait === true ? longRequestTimeoutMs : defaultRequestTimeoutMs,
    ),
  broadcast: (body) =>
    request(
      '/api/broadcast',
      { method: 'POST', ...jsonBody(body) },
      body.wait === true ? longRequestTimeoutMs : defaultRequestTimeoutMs,
    ),
  pipelines: () => request('/api/pipelines'),
  savePipeline: (spec) => request('/api/pipelines', { method: 'POST', ...jsonBody(spec) }),
  runs: (pipelineId) => {
    const query = new URLSearchParams()
    if (pipelineId) query.set('pipelineId', pipelineId)
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return request(`/api/pipelines/runs${suffix}`)
  },
  runPipeline: (id, vars) =>
    request(
      `/api/pipelines/${encodeURIComponent(id)}/run`,
      { method: 'POST', ...jsonBody({ vars }) },
      longRequestTimeoutMs,
    ),
  run: (runId) => request(`/api/pipelines/runs/${encodeURIComponent(runId)}`),
  codexctl: (cmd, args = []) =>
    request(`/api/codexctl/${encodeURIComponent(cmd)}`, { method: 'POST', ...jsonBody({ args }) }),
  search: (opts, signal) => {
    const query = new URLSearchParams({ q: opts.q })
    if (opts.agent) query.set('agent', opts.agent)
    if (opts.limit !== undefined) query.set('limit', String(opts.limit))
    if (opts.offset !== undefined) query.set('offset', String(opts.offset))
    return request(`/api/search?${query.toString()}`, signal ? { signal } : {})
  },
  usage: (opts, signal) => {
    const query = new URLSearchParams()
    if (opts?.agent) query.set('agent', opts.agent)
    if (opts?.since !== undefined) query.set('since', String(opts.since))
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return request(`/api/usage${suffix}`, signal ? { signal } : {})
  },
  exportSession: (id, format, signal) =>
    requestBlob(
      sessionPath(id, `/export?format=${encodeURIComponent(format)}`),
      `${id}.${format}`,
      signal,
    ),
  getOrg: (project) => request(`/api/org?${new URLSearchParams({ project }).toString()}`),
  quotaHolds: () => request('/api/quota-holds'),
  clearQuotaHold: (agentId, model) => request(`/api/quota-holds/${encodeURIComponent(agentId)}${model === undefined ? '' : `?${new URLSearchParams({ model: model ?? '' })}`}`, { method: 'DELETE' }),
  listTasks: (filter) => {
    const query = new URLSearchParams()
    if (filter?.project) query.set('project', filter.project)
    for (const status of filter?.status ?? []) query.append('status', status)
    if (filter?.assignee) query.set('assignee', filter.assignee)
    if (filter?.parent !== undefined) query.set('parent', filter.parent === null ? 'none' : filter.parent)
    if (filter?.limit !== undefined) query.set('limit', String(filter.limit))
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return request(`/api/tasks${suffix}`)
  },
  getTask: (id, signal) => request(taskPath(id), { signal }),
  getTaskDiff: (id, signal) => requestText(taskPath(id, '/diff'), signal),
  decideTask: (id, body) => request(taskPath(id, '/decision'), { method: 'POST', ...jsonBody(body) }, null),
}

const reconnectDelays = [500, 1_000, 2_000, 4_000, 8_000, 10_000]

/** Auto-reconnecting WS with exponential backoff capped at 10 s. */
export function connect(
  onMessage: (m: ServerMessage) => void,
  onStatus: (s: 'connecting' | 'open' | 'closed') => void,
): () => void {
  let stopped = false
  let socket: WebSocket | null = null
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null

  const clearPing = (): void => {
    if (pingTimer === null) return
    clearInterval(pingTimer)
    pingTimer = null
  }

  const websocketUrl = (): string => {
    const restUrl = new URL(baseUrl || window.location.origin, window.location.href)
    const url = new URL('/ws', restUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('token', token)
    return url.toString()
  }

  const scheduleReconnect = (): void => {
    if (stopped) return
    onStatus('connecting')
    const baseDelay = reconnectDelays[Math.min(reconnectAttempt, reconnectDelays.length - 1)]
    reconnectAttempt += 1
    const jitteredDelay = Math.min(10_000, Math.round(baseDelay * (0.75 + Math.random() * 0.5)))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      open()
    }, jitteredDelay)
  }

  const open = (): void => {
    if (stopped) return
    onStatus('connecting')

    let nextSocket: WebSocket
    try {
      nextSocket = new WebSocket(websocketUrl())
    } catch {
      scheduleReconnect()
      return
    }

    socket = nextSocket
    nextSocket.onopen = () => {
      if (stopped || socket !== nextSocket) {
        nextSocket.close()
        return
      }
      reconnectAttempt = 0
      onStatus('open')
      clearPing()
      pingTimer = setInterval(() => {
        if (nextSocket.readyState === WebSocket.OPEN) nextSocket.send(JSON.stringify({ type: 'ping' }))
      }, 25_000)
    }
    nextSocket.onmessage = (event) => {
      if (stopped || socket !== nextSocket || typeof event.data !== 'string') return
      try {
        onMessage(JSON.parse(event.data) as ServerMessage)
      } catch {
        // Unknown frames are ignored so one malformed message cannot stop reconnects.
      }
    }
    nextSocket.onerror = () => {
      nextSocket.close()
    }
    nextSocket.onclose = () => {
      if (socket !== nextSocket) return
      socket = null
      clearPing()
      if (stopped) return
      onStatus('closed')
      scheduleReconnect()
    }
  }

  open()

  return () => {
    if (stopped) return
    stopped = true
    if (reconnectTimer !== null) clearTimeout(reconnectTimer)
    reconnectTimer = null
    clearPing()
    const currentSocket = socket
    socket = null
    currentSocket?.close()
    onStatus('closed')
  }
}
