/**
 * A thin REST client for the Trident hub. The MCP server never imports
 * `@trident/core`: it talks to a running hub over HTTP so it works whether or
 * not it shares a process with one.
 *
 * @module @trident/mcp/client
 */
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CALLER_HEADER, ERROR_HTTP_STATUS, TridentError } from '@trident/protocol'
import type {
  AgentId,
  QuotaHold,
  QuotaUsage,
  TaskCreateRequest,
  TaskDecisionRequest,
  TaskDetail,
  TaskRecord,
  TridentErrorCode,
} from '@trident/protocol'

/** How to reach the hub, and how to prove we are allowed to. */
export type HubClientOptions = {
  baseUrl?: string
  token?: string
  dataDir?: string
  /** Names the calling agent so the hub can apply its organisation chart. */
  caller?: string
  /**
   * The lead task this bridge is bound to (`TRIDENT_LEAD_TASK`). When set, every task
   * operation is confined to that lead's sub-tasks (architecture §6.12).
   */
  leadTaskId?: string | null
  /** Overrides the built-in HTTP transport, primarily for hermetic tests. */
  requestTransport?: RequestTransport
}

/** The subset of Node's request overload used by the hub client. */
export type RequestTransport = (
  url: URL,
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest

/** Arguments used to build the hub request for a transcript search. */
export type TranscriptSearchOptions = {
  query: string
  agentId?: string
  limit?: number
  offset?: number
}

/** Filters for the task list tool; an omitted `parent` means top-level in ordinary mode. */
export type TaskListQuery = {
  project?: string
  status?: string[]
  assignee?: string
  parent?: string
  limit?: number
}

/** Builds a validated transcript-search path so the MCP bridge never sends malformed searches. */
export const buildTranscriptSearchPath = ({
  query,
  agentId,
  limit = 20,
  offset = 0,
}: TranscriptSearchOptions): string => {
  const trimmed = query.trim()
  if (trimmed.length < 2) {
    throw new TridentError('bad_request', 'query must contain at least 2 characters')
  }
  const params = new URLSearchParams()
  params.set('q', trimmed)
  if (agentId) params.set('agent', agentId)
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  return `/api/search?${params}`
}

/** Resolves the state directory the same way `@trident/core`'s store does. */
function resolveDataDir(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.TRIDENT_DATA_DIR) return process.env.TRIDENT_DATA_DIR
  const xdg = process.env.XDG_DATA_HOME
  return xdg ? join(xdg, 'trident') : join(homedir(), '.trident')
}

/** Reads the bearer token the hub wrote at boot, or null when it never booted. */
export function resolveToken(dataDir?: string): string | null {
  if (process.env.TRIDENT_TOKEN) return process.env.TRIDENT_TOKEN
  const file = join(resolveDataDir(dataDir), 'token')
  if (!existsSync(file)) return null
  const body = readFileSync(file, 'utf8').trim()
  return body || null
}

/** `tsk_<12 hex>`, matching the ids the hub mints. */
const TASK_ID = /^tsk_[0-9a-f]{12}$/

/**
 * Reads the lead task from `TRIDENT_LEAD_TASK`. Absent means an ordinary bridge; a set
 * but blank or malformed value is refused outright, never downgraded to ordinary mode.
 */
export function parseLeadTaskId(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const value = raw.trim()
  if (!TASK_ID.test(value)) {
    throw new TridentError(
      'bad_request',
      `TRIDENT_LEAD_TASK 不是合法的任务 id（需要 tsk_<12 位小写十六进制>）：${JSON.stringify(raw)}`,
    )
  }
  return value
}

/** The text body of a `text/markdown` or `text/x-diff` response the hub did not JSON-encode. */
const rawText = (payload: unknown): string =>
  typeof payload === 'object' && payload !== null && 'raw' in payload
    && typeof (payload as { raw?: unknown }).raw === 'string'
    ? (payload as { raw: string }).raw
    : ''

const KNOWN_CODES = new Set<string>(Object.keys(ERROR_HTTP_STATUS))

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
])

type JsonResponse = {
  status: number
  body: string
}

type TurnEvent = {
  kind: string
  promptId?: string
  seq?: number
}

/** Bounds how long one-shot cleanup waits for the hub to record `turn.end`. */
export type OneShotCleanupOptions = {
  timeoutMs?: number
  pollIntervalMs?: number
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined

/** Talks to one hub over its REST API. */
export class HubClient {
  readonly #baseUrl: string
  readonly #token: string | null
  readonly #caller: string
  readonly #requestTransport: RequestTransport | undefined
  readonly #leadTaskId: string | null
  #leadProject: string | null = null

  constructor(opts: HubClientOptions = {}) {
    const raw = opts.baseUrl ?? process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317'
    this.#baseUrl = raw.replace(/\/+$/, '')
    this.#token = opts.token ?? resolveToken(opts.dataDir)
    this.#caller = (opts.caller ?? process.env.TRIDENT_CALLER)?.trim() || 'unregistered'
    this.#requestTransport = opts.requestTransport
    this.#leadTaskId = opts.leadTaskId ?? null
  }

  get baseUrl(): string {
    return this.#baseUrl
  }

  /** The lead task this bridge is bound to, or null when it is an ordinary bridge. */
  get leadTaskId(): string | null {
    return this.#leadTaskId
  }

  /**
   * One REST call. A missing hub is reported as `agent_unavailable` with the
   * command that starts it, because that is by far the most common failure and
   * the caller is usually a model that can act on the hint.
   */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.#token) {
      throw new TridentError(
        'agent_unavailable',
        'No Trident token found. Start the hub with `npm start`, or set TRIDENT_TOKEN.',
      )
    }
    let response: JsonResponse
    try {
      const url = new URL(`${this.#baseUrl}${path}`)
      const send: RequestTransport | null = this.#requestTransport
        ?? (url.protocol === 'http:'
          ? httpRequest
          : url.protocol === 'https:'
            ? httpsRequest
            : null)
      if (send === null) {
        throw new TridentError('bad_request', `Unsupported Trident hub protocol: ${url.protocol}`)
      }
      const encodedBody = body === undefined ? undefined : JSON.stringify(body)
      response = await new Promise<JsonResponse>((resolve, reject) => {
        let timedOut = false
        let cancelled = false
        let settled = false
        const req = send(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.#token}`,
            [CALLER_HEADER]: this.#caller,
            ...(encodedBody === undefined
              ? {}
              : {
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(encodedBody),
                }),
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          })
          res.once('end', () => settle(() => resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })))
          res.once('aborted', () => settle(() => reject(new TridentError(
            'internal', 'Trident hub closed the response before it completed',
          ))))
          res.once('error', (error) => settle(() => reject(error)))
        })
        const finish = (fn: () => void): void => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          signal?.removeEventListener('abort', onAbort)
          fn()
        }
        // A deadline or caller cancellation can make either the request or the
        // response emit first. The initiating cause must win that race.
        const settle = (fallback: () => void): void => finish(() => {
          if (timedOut) {
            reject(new TridentError('timeout', `Trident hub did not answer within ${timeoutMs} ms`))
          } else if (cancelled || signal?.aborted) {
            reject(new TridentError('cancelled', 'the MCP client cancelled this call'))
          } else {
            fallback()
          }
        })
        const onAbort = (): void => {
          cancelled = true
          req.destroy(new Error('the MCP client cancelled this call'))
        }
        const deadline = setTimeout(() => {
          timedOut = true
          req.destroy(new Error(`Trident hub did not answer within ${timeoutMs} ms`))
        }, timeoutMs)

        req.once('error', (error) => settle(() => reject(error)))
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) onAbort()
        if (encodedBody !== undefined) req.write(encodedBody)
        req.end()
      })
    } catch (error) {
      if (error instanceof TridentError) throw error
      if (UNREACHABLE_CODES.has(errorCode(error) ?? '')) {
        throw new TridentError(
          'agent_unavailable',
          `Trident hub is not reachable at ${this.#baseUrl} (${errorMessage(error)}). Start it with \`npm start\`.`,
        )
      }
      throw new TridentError('internal', `Trident hub request failed: ${errorMessage(error)}`)
    }

    const text = response.body
    let payload: unknown = null
    if (text) {
      try { payload = JSON.parse(text) } catch { payload = { raw: text } }
    }

    if (response.status < 200 || response.status >= 300) {
      const envelope = payload as { error?: { code?: string; message?: string; detail?: unknown } } | null
      const code = envelope?.error?.code
      throw new TridentError(
        KNOWN_CODES.has(code ?? '') ? (code as TridentErrorCode) : 'internal',
        envelope?.error?.message ?? `${method} ${path} failed with ${response.status}`,
        envelope?.error?.detail,
      )
    }
    return payload as T
  }

  /** Lists provider pool fractions and resets without spending tokens, optionally refreshing. */
  async quotaUsage(agentId?: AgentId, refresh = false, signal?: AbortSignal): Promise<QuotaUsage[]> {
    const query = new URLSearchParams()
    if (agentId !== undefined) query.set('agentId', agentId)
    if (refresh) query.set('refresh', '1')
    return this.request<QuotaUsage[]>('GET', `/api/quota-usage${query.size ? `?${query}` : ''}`, undefined, 60_000, signal)
  }

  /** Lists account and model quota holds, optionally for one member. */
  async quotaHolds(agentId?: AgentId, signal?: AbortSignal): Promise<QuotaHold[]> {
    const suffix = agentId === undefined ? '' : `?${new URLSearchParams({ agentId })}`
    return this.request<QuotaHold[]>('GET', `/api/quota-holds${suffix}`, undefined, 60_000, signal)
  }

  /** Clears all member holds or one specified model (null selects the account hold) under the hub's directing rules. */
  async clearQuotaHold(agentId: AgentId, signal?: AbortSignal, model?: string | null): Promise<void> {
    await this.request<void>(
      'DELETE', `/api/quota-holds/${encodeURIComponent(agentId)}${model === undefined ? '' : `?${new URLSearchParams({ model: model ?? '' })}`}`, undefined, 60_000, signal,
    )
  }

  /** The project of the lead this bridge is bound to; null for an ordinary bridge. */
  async leadProject(signal?: AbortSignal): Promise<string | null> {
    if (this.#leadTaskId === null) return null
    if (this.#leadProject !== null) return this.#leadProject
    const lead = await this.request<TaskRecord>(
      'GET', `/api/tasks/${encodeURIComponent(this.#leadTaskId)}`, undefined, 120_000, signal,
    )
    if ((lead.mode ?? 'solo') !== 'lead') {
      throw new TridentError('forbidden', '当前 bridge 绑定的任务不是 lead 任务，已拒绝以 lead 模式工作')
    }
    this.#leadProject = lead.project
    return lead.project
  }

  /**
   * Reads one task and, in lead mode, refuses it unless it is a sub-task of this lead in the
   * same project. Ordinary mode reads nothing and returns null.
   */
  async requireLeadChild(taskId: string, signal?: AbortSignal): Promise<TaskRecord | null> {
    if (this.#leadTaskId === null) return null
    const project = await this.leadProject(signal)
    const record = await this.request<TaskRecord>(
      'GET', `/api/tasks/${encodeURIComponent(taskId)}`, undefined, 120_000, signal,
    )
    if ((record.parentTaskId ?? null) !== this.#leadTaskId) {
      throw new TridentError('forbidden', `任务 ${taskId} 不是当前 lead 的子任务，已拒绝操作`)
    }
    if (project !== null && record.project !== project) {
      throw new TridentError('forbidden', `任务 ${taskId} 与当前 lead 不在同一项目，已拒绝操作`)
    }
    return record
  }

  /**
   * Lists tasks. Ordinary mode defaults to top-level only (`parent=none`); lead mode forces
   * this lead as the parent and refuses any other.
   */
  async listTasks(query: TaskListQuery = {}, signal?: AbortSignal): Promise<TaskRecord[]> {
    const params = new URLSearchParams()
    if (query.project !== undefined) params.set('project', query.project)
    for (const status of query.status ?? []) params.append('status', status)
    if (query.assignee !== undefined) params.set('assignee', query.assignee)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (this.#leadTaskId === null) {
      params.set('parent', query.parent ?? 'none')
    } else {
      if (query.parent !== undefined && query.parent !== this.#leadTaskId) {
        throw new TridentError('bad_request', 'lead 模式下只能列出本 lead 的子任务')
      }
      params.set('parent', this.#leadTaskId)
    }
    return this.request<TaskRecord[]>('GET', `/api/tasks?${params}`, undefined, 120_000, signal)
  }

  /**
   * Assigns a task. In lead mode the request is narrowed to one of this lead's solo
   * sub-tasks before anything is written: a different mode or parent is `bad_request`, and
   * the requested project must match the lead's own.
   */
  async assignTask(request: TaskCreateRequest, signal?: AbortSignal): Promise<TaskRecord> {
    let body = request
    if (this.#leadTaskId !== null) {
      if (request.mode !== undefined && request.mode !== 'solo') {
        throw new TridentError('bad_request', 'lead 模式下只能派 solo 子任务，不能指定 mode')
      }
      if (request.parentTaskId !== undefined && request.parentTaskId !== this.#leadTaskId) {
        throw new TridentError('bad_request', 'lead 模式下不能指定其他 parentTaskId')
      }
      const project = await this.leadProject(signal)
      if (project !== null && request.project !== project) {
        throw new TridentError('bad_request', '任务项目必须与当前 lead 任务一致')
      }
      body = { ...request, mode: 'solo', parentTaskId: this.#leadTaskId }
    }
    return this.request<TaskRecord>('POST', '/api/tasks', body, 120_000, signal)
  }

  /** Decides on a task, after the lead-scope check when this bridge is a lead. */
  async decideTask(
    taskId: string,
    request: TaskDecisionRequest,
    signal?: AbortSignal,
  ): Promise<TaskRecord> {
    await this.requireLeadChild(taskId, signal)
    return this.request<TaskRecord>(
      'POST', `/api/tasks/${encodeURIComponent(taskId)}/decision`, request, 1_200_000, signal,
    )
  }

  /** Reads the task's Markdown report, after the lead-scope check when this bridge is a lead. */
  async taskReport(taskId: string, signal?: AbortSignal): Promise<string> {
    await this.requireLeadChild(taskId, signal)
    return this.#readTaskText('report', taskId, signal)
  }

  /** Reads the task's diff, after the lead-scope check when this bridge is a lead. */
  async taskDiff(taskId: string, signal?: AbortSignal): Promise<string> {
    await this.requireLeadChild(taskId, signal)
    return this.#readTaskText('diff', taskId, signal)
  }

  /**
   * Reads a task's report. Ordinary mode can block on `wait`; a lead's status never waits,
   * because the hub resumes the lead when a sub-task needs a decision, and says so.
   */
  async taskStatus(
    taskId: string,
    opts: { wait: boolean; timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<string> {
    await this.requireLeadChild(taskId, signal)
    if (opts.wait && this.#leadTaskId === null) {
      const waited = await this.request<{ timedOut?: boolean }>(
        'GET', `/api/tasks/${encodeURIComponent(taskId)}/wait?timeoutMs=${opts.timeoutMs}`,
        undefined, opts.timeoutMs + 60_000, signal,
      )
      const report = await this.#readTaskText('report', taskId, signal)
      return waited.timedOut === true
        ? `（等到超时，任务还在进行中；可以再调用一次继续等）\n${report}`
        : report
    }
    const report = await this.#readTaskText('report', taskId, signal)
    return this.#leadTaskId === null
      ? report
      : `（lead 模式不等待：子任务需要决定时 hub 会恢复本 lead 任务并通知你，无需轮询。以下是当前报告）\n${report}`
  }

  /** Reads one task's detail, so a summary can count a lead's sub-tasks without a list limit. */
  async taskDetail(taskId: string, signal?: AbortSignal): Promise<TaskDetail> {
    return this.request<TaskDetail>(
      'GET', `/api/tasks/${encodeURIComponent(taskId)}`, undefined, 120_000, signal,
    )
  }

  async #readTaskText(kind: 'report' | 'diff', taskId: string, signal?: AbortSignal): Promise<string> {
    const payload = await this.request<{ raw?: unknown }>(
      'GET', `/api/tasks/${encodeURIComponent(taskId)}/${kind}`, undefined, 120_000, signal,
    )
    return rawText(payload)
  }
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const retainedSessionError = (error: unknown, sessionId: string): TridentError => {
  const original = TridentError.from(error)
  return new TridentError(
    original.code,
    `${original.message} 会话 ${sessionId} 已保留，因为未确认本轮已结束；` +
      '需要时可用 trident_close 关闭。',
    original.detail,
  )
}

const hasTurnEnd = (events: TurnEvent[], promptId: string): boolean =>
  events.some((event) => event.kind === 'turn.end' && event.promptId === promptId)

const waitForTurnEnd = async (
  hub: HubClient,
  sessionId: string,
  promptId: string,
  since: number,
  opts: Required<OneShotCleanupOptions>,
): Promise<boolean> => {
  const deadline = Date.now() + opts.timeoutMs
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/events?since=${since}`
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    const events = await hub.request<TurnEvent[]>(
      'GET', path, undefined, Math.max(1, Math.min(5_000, remaining)),
    )
    if (hasTurnEnd(events, promptId)) return true
    const pause = Math.min(opts.pollIntervalMs, deadline - Date.now())
    if (pause <= 0) return false
    await wait(pause)
  }
}

/** The web roster hides sessions tagged `archived`, which is how an ask leaves the list. */
const ARCHIVED_TAG = 'archived'

/**
 * Closes a finished one-shot session and tags it archived, so the transcript stays readable
 * while the session disappears from the roster. Both steps are best effort: cleanup must
 * never replace the operation's own result or error.
 */
const archiveSession = async (hub: HubClient, sessionId: string, tags: string[]): Promise<void> => {
  await hub.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/close`, undefined, 30_000)
    .catch(() => undefined)
  await hub.request(
    'PATCH',
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { tags: [...new Set([...tags, ARCHIVED_TAG])] },
    30_000,
  ).catch(() => undefined)
}

/**
 * Runs work in a new session, then closes and archives the session (transcript kept) only
 * after its turn has definitively ended.
 */
export async function withOneShotSession<T>(
  hub: HubClient,
  create: Record<string, unknown>,
  keepSession: boolean,
  operation: (sessionId: string) => Promise<T>,
  signal?: AbortSignal,
  cleanupOptions: OneShotCleanupOptions = {},
): Promise<{ sessionId: string; value: T }> {
  const session = await hub.request<{ id: string; tags?: unknown }>(
    'POST', '/api/sessions', create, 120_000, signal,
  )
  const tags = Array.isArray(session.tags)
    ? session.tags.filter((tag): tag is string => typeof tag === 'string')
    : []
  const cleanup = {
    timeoutMs: cleanupOptions.timeoutMs ?? 30_000,
    pollIntervalMs: cleanupOptions.pollIntervalMs ?? 250,
  }
  try {
    const value = await operation(session.id)
    if (!keepSession) await archiveSession(hub, session.id, tags)
    return { sessionId: session.id, value }
  } catch (error) {
    if (keepSession) throw error
    let events: TurnEvent[]
    try {
      events = await hub.request<TurnEvent[]>(
        'GET', `/api/sessions/${encodeURIComponent(session.id)}/events?since=0`, undefined, 5_000,
      )
    } catch {
      throw retainedSessionError(error, session.id)
    }
    const start = events.filter(
      (event): event is TurnEvent & { promptId: string; seq: number } =>
        event.kind === 'turn.start'
        && typeof event.promptId === 'string'
        && typeof event.seq === 'number',
    ).at(-1)
    if (start === undefined || hasTurnEnd(events, start.promptId)) {
      await archiveSession(hub, session.id, tags)
      throw error
    }
    try {
      await hub.request(
        'POST', `/api/sessions/${encodeURIComponent(session.id)}/cancel`, undefined, 30_000,
      )
    } catch {
      // The turn may still finish naturally, so the bounded event wait remains useful.
    }
    let ended = false
    try {
      ended = await waitForTurnEnd(hub, session.id, start.promptId, start.seq, cleanup)
    } catch {
      // Losing the event feed means completion cannot be proven.
    }
    if (ended) {
      await archiveSession(hub, session.id, tags)
      throw error
    }
    throw retainedSessionError(error, session.id)
  }
}
