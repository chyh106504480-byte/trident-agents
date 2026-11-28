import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TridentError } from '@trident/protocol'
import type {
  AgentId,
  ContentBlock,
  EffortOption,
  ModelOption,
  ParkedPrompt,
  PipelineRun,
  PipelineSpec,
  SearchHit,
  SessionRecord,
  SessionStatus,
  StoredEvent,
  TridentEvent,
  UsageReport,
} from '@trident/protocol'

// The session and task connections both write to trident.db.
const BUSY_TIMEOUT_MS = 5000

/** Optional filesystem location for the Trident database. */
export type StoreOptions = { dataDir?: string }

/** Persistent storage for sessions, events, pipelines, and pipeline runs. */
export interface SessionStore {
  readonly dataDir: string
  createSession(rec: Omit<SessionRecord, 'createdAt' | 'updatedAt'>): SessionRecord
  getSession(id: string): SessionRecord | null
  findByExternalId(agentId: string, externalId: string): SessionRecord | null
  listSessions(filter?: { agentId?: string; status?: SessionStatus; limit?: number }): SessionRecord[]
  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord
  deleteSession(id: string): void

  /** Assigns the next per-session `seq` transactionally and returns the stored form. */
  appendEvent(sessionId: string, event: TridentEvent): StoredEvent
  listEvents(sessionId: string, opts?: { since?: number; limit?: number }): StoredEvent[]
  lastAssistantText(sessionId: string): string | null
  /**
   * The last assistant answer among events after `seq` — one turn's reply
   * rather than the session's. Same rules as `lastAssistantText`, including its
   * fallback to streamed deltas, so the two cannot disagree about what counts.
   */
  assistantTextSince(sessionId: string, seq: number): string | null
  /** Rendered transcript slice used by relay. */
  transcript(sessionId: string, include: 'last-assistant' | 'last-turn' | 'whole'): string
  searchEvents(opts: { query: string; agentId?: AgentId; limit: number; offset?: number }): SearchHit[]
  usageReport(opts: { agentId?: AgentId; since: number }): UsageReport
  exportSession(sessionId: string): { record: SessionRecord; events: StoredEvent[] }

  saveAgentModels(agentId: AgentId, models: ModelOption[]): void
  getAgentModels(agentId: AgentId): ModelOption[] | null
  saveAgentEfforts(agentId: AgentId, efforts: EffortOption[]): void
  getAgentEfforts(agentId: AgentId): EffortOption[] | null

  savePipeline(spec: PipelineSpec): PipelineSpec
  getPipeline(id: string): PipelineSpec | null
  listPipelines(): PipelineSpec[]
  deletePipeline(id: string): void
  saveRun(run: PipelineRun): PipelineRun
  getRun(id: string): PipelineRun | null
  listRuns(pipelineId?: string, limit?: number): PipelineRun[]

  close(): void
}

/** Placeholder record returned for a write that arrives after shutdown. */
const emptySession = (id: string): SessionRecord => ({
  id,
  agentId: '',
  externalId: null,
  cwd: '',
  title: '',
  status: 'closed',
  model: null,
  effort: null,
  createdAt: 0,
  updatedAt: 0,
  lastStopReason: null,
  error: null,
  tags: [],
  access: 'workspace-write',
  hubTools: true,
  leadTaskId: null,
  resumeId: null,
  parkedPrompt: null,
})

type SqlRow = Record<string, unknown>

const parseObject = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

const parseTags = (value: unknown): string[] => {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) && parsed.every((tag) => typeof tag === 'string')
      ? parsed
      : []
  } catch {
    return []
  }
}

const parseParkedPrompt = (value: unknown): ParkedPrompt | null => {
  const { text, parkedAt, error } = parseObject(value)
  if (typeof text !== 'string' || !text.trim() || typeof parkedAt !== 'number' || !Number.isFinite(parkedAt)
    || (error !== null && typeof error !== 'string')) return null
  return { text, parkedAt, error }
}

const parseModels = (value: unknown): ModelOption[] | null => {
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    return parsed.every((model) => (
      typeof model === 'object'
      && model !== null
      && 'value' in model
      && typeof model.value === 'string'
      && 'name' in model
      && typeof model.name === 'string'
      && (!('group' in model) || typeof model.group === 'string')
      && (!('description' in model) || typeof model.description === 'string')
    )) ? parsed as ModelOption[] : null
  } catch {
    return null
  }
}

const parseEfforts = (value: unknown): EffortOption[] | null => {
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    return parsed.every((effort) => (
      typeof effort === 'object'
      && effort !== null
      && 'value' in effort
      && typeof effort.value === 'string'
      && 'name' in effort
      && typeof effort.name === 'string'
      && (!('description' in effort) || typeof effort.description === 'string')
    )) ? parsed as EffortOption[] : null
  } catch {
    return null
  }
}

const rowToSession = (row: SqlRow): SessionRecord => ({
  id: String(row.id),
  agentId: String(row.agent_id),
  externalId: row.external_id === null ? null : String(row.external_id),
  cwd: String(row.cwd),
  title: String(row.title),
  status: String(row.status) as SessionStatus,
  model: row.model === null ? null : String(row.model),
  effort: row.effort === null || row.effort === undefined ? null : String(row.effort),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  lastStopReason: row.last_stop_reason === null ? null : String(row.last_stop_reason),
  error: row.error === null ? null : String(row.error),
  tags: parseTags(row.tags),
  access: row.access === 'read-only' ? 'read-only' : 'workspace-write',
  hubTools: Number(row.hub_tools) !== 0,
  leadTaskId: row.lead_task_id == null ? null : String(row.lead_task_id),
  resumeId: row.resume_id === null ? null : String(row.resume_id),
  parkedPrompt: parseParkedPrompt(row.parked_prompt),
})

const rowToEvent = (row: SqlRow): StoredEvent => {
  const payload = parseObject(row.payload)
  return {
    ...payload,
    kind: String(row.kind),
    sessionId: String(row.session_id),
    seq: Number(row.seq),
    ts: Number(row.ts),
  } as unknown as StoredEvent
}

const contentText = (content: unknown): string => {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => (
      typeof block === 'object'
      && block !== null
      && 'type' in block
      && block.type === 'text'
      && 'text' in block
      && typeof block.text === 'string'
    ))
    .map((block) => block.text)
    .join('')
}

const jsonText = (value: unknown): string => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

const messageText = (event: StoredEvent): string => {
  if (event.kind === 'message.delta') return event.text
  if (event.kind === 'message') return contentText(event.content)
  return ''
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&')

const excerptAround = (text: string, query: string): string | null => {
  const flattened = text.replace(/\s*\r?\n\s*/g, ' ')
  const needle = query.replace(/\s*\r?\n\s*/g, ' ').toLowerCase()
  const index = flattened.toLowerCase().indexOf(needle)
  if (index < 0) return null
  const start = Math.max(0, index - 60)
  const end = Math.min(flattened.length, index + needle.length + 60)
  return `${start > 0 ? '…' : ''}${flattened.slice(start, end)}${end < flattened.length ? '…' : ''}`
}

const eventRole = (event: StoredEvent): SearchHit['role'] => {
  if (event.kind === 'message' || event.kind === 'message.delta') return event.role
  if (event.kind === 'tool.call' || event.kind === 'tool.update') return 'tool'
  return 'system'
}

const lastAssistant = (events: StoredEvent[]): { found: boolean; text: string } => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind === 'message' && event.role === 'assistant') {
      return { found: true, text: contentText(event.content) }
    }
  }

  const turnStart = events.findLastIndex((event) => event.kind === 'turn.start')
  if (turnStart < 0) return { found: false, text: '' }

  const deltas = events
    .slice(turnStart + 1)
    .filter((event): event is Extract<StoredEvent, { kind: 'message.delta' }> => (
      event.kind === 'message.delta' && event.role === 'assistant'
    ))
  return deltas.length === 0
    ? { found: false, text: '' }
    : { found: true, text: deltas.map((event) => event.text).join('') }
}

const renderEvents = (events: StoredEvent[], includeTools: boolean): string => {
  const toolTitles = new Map<string, string>()
  for (const event of events) {
    if (event.kind === 'tool.call') toolTitles.set(event.toolCallId, event.title)
    if (event.kind === 'tool.update' && event.title) toolTitles.set(event.toolCallId, event.title)
  }

  const blocks: string[] = []
  for (const event of events) {
    if (event.kind === 'message' || event.kind === 'message.delta') {
      blocks.push(`### ${event.role}\n${messageText(event)}\n`)
      continue
    }
    if (!includeTools || (event.kind !== 'tool.call' && event.kind !== 'tool.update')) continue

    const title = event.kind === 'tool.call'
      ? event.title
      : event.title ?? toolTitles.get(event.toolCallId) ?? event.toolCallId
    const text = event.kind === 'tool.call'
      ? jsonText(event.input)
      : contentText(event.content) || jsonText(event.output)
    blocks.push(`### tool: ${title} (${event.status})\n${text}\n`)
  }
  return blocks.join('')
}

const parsePipeline = (row: SqlRow): PipelineSpec => {
  const stored = parseObject(row.spec)
  return {
    ...stored,
    id: String(row.id),
    name: String(row.name),
    createdAt: Number(row.created_at),
  } as PipelineSpec
}

const parseRunSteps = (value: unknown): Pick<PipelineRun, 'steps' | 'error'> => {
  if (typeof value !== 'string') return { steps: [], error: null }
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return { steps: parsed as PipelineRun['steps'], error: null }
    if (typeof parsed === 'object' && parsed !== null && 'steps' in parsed && Array.isArray(parsed.steps)) {
      const error = 'error' in parsed && (typeof parsed.error === 'string' || parsed.error === null)
        ? parsed.error
        : null
      return { steps: parsed.steps as PipelineRun['steps'], error }
    }
  } catch {
    // Old or damaged run state should remain listable.
  }
  return { steps: [], error: null }
}

const parseRunVars = (value: unknown): Record<string, string> => {
  const parsed = parseObject(value)
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}

const rowToRun = (row: SqlRow): PipelineRun => {
  const state = parseRunSteps(row.steps)
  return {
    id: String(row.id),
    pipelineId: String(row.pipeline_id),
    status: String(row.status) as PipelineRun['status'],
    vars: parseRunVars(row.vars),
    steps: state.steps,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    error: state.error,
  }
}

/** Creates a synchronous SQLite-backed Trident session store. */
export function createSessionStore(opts?: StoreOptions): SessionStore {
  const dataDir = opts?.dataDir
    ?? process.env.TRIDENT_DATA_DIR
    ?? (process.env.XDG_DATA_HOME
      ? join(process.env.XDG_DATA_HOME, 'trident')
      : join(homedir(), '.trident'))
  mkdirSync(dataDir, { recursive: true })

  const database = new DatabaseSync(join(dataDir, 'trident.db'))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  database.exec('PRAGMA foreign_keys = ON')
  database.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      external_id TEXT,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_stop_reason TEXT,
      error TEXT,
      tags TEXT NOT NULL,
      access TEXT NOT NULL DEFAULT 'workspace-write',
      hub_tools INTEGER NOT NULL DEFAULT 1,
      lead_task_id TEXT,
      resume_id TEXT,
      parked_prompt TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS pipelines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      spec TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      id TEXT PRIMARY KEY,
      pipeline_id TEXT NOT NULL,
      status TEXT NOT NULL,
      vars TEXT NOT NULL,
      steps TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS agent_models (
      agent_id TEXT PRIMARY KEY,
      models TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_efforts (
      agent_id TEXT PRIMARY KEY,
      efforts TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  const sessionColumns = new Set(
    database.prepare('PRAGMA table_info(sessions)').all().map((row) => String(row.name)),
  )
  if (!sessionColumns.has('access')) {
    database.exec("ALTER TABLE sessions ADD COLUMN access TEXT NOT NULL DEFAULT 'workspace-write'")
  }
  if (!sessionColumns.has('hub_tools')) {
    database.exec('ALTER TABLE sessions ADD COLUMN hub_tools INTEGER NOT NULL DEFAULT 1')
  }
  if (!sessionColumns.has('lead_task_id')) {
    database.exec('ALTER TABLE sessions ADD COLUMN lead_task_id TEXT')
  }
  if (!sessionColumns.has('resume_id')) {
    database.exec('ALTER TABLE sessions ADD COLUMN resume_id TEXT')
  }
  if (!sessionColumns.has('parked_prompt')) {
    database.exec('ALTER TABLE sessions ADD COLUMN parked_prompt TEXT')
  }
  if (!sessionColumns.has('effort')) {
    database.exec('ALTER TABLE sessions ADD COLUMN effort TEXT')
  }

  const insertSession = database.prepare(`
    INSERT INTO sessions (
      id, agent_id, external_id, cwd, title, status, model, effort, created_at, updated_at,
      last_stop_reason, error, tags, access, hub_tools, lead_task_id, resume_id, parked_prompt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const selectSession = database.prepare('SELECT * FROM sessions WHERE id = ?')
  const selectExternalSession = database.prepare(
    'SELECT * FROM sessions WHERE agent_id = ? AND external_id = ? LIMIT 1',
  )
  const updateSessionRow = database.prepare(`
    UPDATE sessions SET
      agent_id = ?, external_id = ?, cwd = ?, title = ?, status = ?, model = ?, effort = ?,
      created_at = ?, updated_at = ?, last_stop_reason = ?, error = ?, tags = ?,
      access = ?, hub_tools = ?, lead_task_id = ?, resume_id = ?, parked_prompt = ?
    WHERE id = ?
  `)
  const deleteSessionRow = database.prepare('DELETE FROM sessions WHERE id = ?')
  const deleteSessionEvents = database.prepare('DELETE FROM events WHERE session_id = ?')
  const nextEventSequence = database.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE session_id = ?',
  )
  const insertEvent = database.prepare(
    'INSERT INTO events (session_id, seq, ts, kind, payload) VALUES (?, ?, ?, ?, ?)',
  )
  const upsertPipeline = database.prepare(`
    INSERT INTO pipelines (id, name, spec, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, spec = excluded.spec, created_at = excluded.created_at
  `)
  const selectPipeline = database.prepare('SELECT * FROM pipelines WHERE id = ?')
  const deletePipelineRow = database.prepare('DELETE FROM pipelines WHERE id = ?')
  const upsertRun = database.prepare(`
    INSERT INTO pipeline_runs (
      id, pipeline_id, status, vars, steps, started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      pipeline_id = excluded.pipeline_id,
      status = excluded.status,
      vars = excluded.vars,
      steps = excluded.steps,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at
  `)
  const selectRun = database.prepare('SELECT * FROM pipeline_runs WHERE id = ?')
  const upsertAgentModels = database.prepare(`
    INSERT INTO agent_models (agent_id, models, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      models = excluded.models, updated_at = excluded.updated_at
  `)
  const selectAgentModels = database.prepare('SELECT models FROM agent_models WHERE agent_id = ?')
  const upsertAgentEfforts = database.prepare(`
    INSERT INTO agent_efforts (agent_id, efforts, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      efforts = excluded.efforts, updated_at = excluded.updated_at
  `)
  const selectAgentEfforts = database.prepare('SELECT efforts FROM agent_efforts WHERE agent_id = ?')
  let closed = false
  let lateWriteWarned = false

  /**
   * Whether a call arrived after `close()`. Shutdown cancels work in flight, but
   * an agent turn, a pipeline step or a codexctl child can still land one final
   * event as it unwinds. Rather than let that crash the process against a closed
   * SQLite handle, such calls become no-ops — the data is worthless anyway, since
   * the process is going away.
   */
  const afterClose = (operation: string): boolean => {
    if (!closed) return false
    if (!lateWriteWarned) {
      lateWriteWarned = true
      process.stderr.write(`trident: ignoring ${operation} after the store closed (shutdown race)\n`)
    }
    return true
  }

  const getSession = (id: string): SessionRecord | null => {
    if (closed) return null
    const row = selectSession.get(id)
    return row ? rowToSession(row) : null
  }

  const listEvents = (
    sessionId: string,
    eventOpts: { since?: number; limit?: number } = {},
  ): StoredEvent[] => {
    if (closed) return []
    const clauses = ['session_id = ?']
    const values: (string | number)[] = [sessionId]
    if (eventOpts.since !== undefined) {
      clauses.push('seq > ?')
      values.push(eventOpts.since)
    }
    let sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`
    if (eventOpts.limit !== undefined) {
      sql += ' LIMIT ?'
      values.push(eventOpts.limit)
    }
    return database.prepare(sql).all(...values).map(rowToEvent)
  }

  return {
    dataDir,
    createSession(rec) {
      if (afterClose('createSession')) {
        return {
          ...rec,
          access: rec.access ?? 'workspace-write',
          hubTools: rec.hubTools ?? true,
          leadTaskId: rec.leadTaskId ?? null,
          resumeId: rec.resumeId ?? null,
          parkedPrompt: rec.parkedPrompt ?? null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
      }
      const now = Date.now()
      const session: SessionRecord = {
        ...rec,
        access: rec.access ?? 'workspace-write',
        hubTools: rec.hubTools ?? true,
        leadTaskId: rec.leadTaskId ?? null,
        resumeId: rec.resumeId ?? null,
        parkedPrompt: rec.parkedPrompt ?? null,
        createdAt: now,
        updatedAt: now,
      }
      insertSession.run(
        session.id,
        session.agentId,
        session.externalId,
        session.cwd,
        session.title,
        session.status,
        session.model,
        session.effort ?? null,
        session.createdAt,
        session.updatedAt,
        session.lastStopReason,
        session.error,
        JSON.stringify(session.tags),
        session.access ?? 'workspace-write',
        session.hubTools ? 1 : 0,
        session.leadTaskId ?? null,
        session.resumeId ?? null,
        session.parkedPrompt ? JSON.stringify(session.parkedPrompt) : null,
      )
      return session
    },
    getSession,
    findByExternalId(agentId, externalId) {
      if (closed) return null
      const row = selectExternalSession.get(agentId, externalId)
      return row ? rowToSession(row) : null
    },
    listSessions(filter = {}) {
      if (closed) return []
      const clauses: string[] = []
      const values: (string | number)[] = []
      if (filter.agentId !== undefined) {
        clauses.push('agent_id = ?')
        values.push(filter.agentId)
      }
      if (filter.status !== undefined) {
        clauses.push('status = ?')
        values.push(filter.status)
      }
      let sql = 'SELECT * FROM sessions'
      if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`
      sql += ' ORDER BY updated_at DESC, id ASC'
      if (filter.limit !== undefined) {
        sql += ' LIMIT ?'
        values.push(filter.limit)
      }
      return database.prepare(sql).all(...values).map(rowToSession)
    },
    updateSession(id, patch) {
      if (afterClose('updateSession')) {
        return { ...(emptySession(id)), ...patch } as SessionRecord
      }
      const current = getSession(id)
      if (!current) throw new TridentError('session_not_found', `Session not found: ${id}`)

      const updated: SessionRecord = {
        ...current,
        ...patch,
        id: current.id,
        access: patch.access ?? current.access ?? 'workspace-write',
        hubTools: patch.hubTools ?? current.hubTools ?? true,
        leadTaskId: 'leadTaskId' in patch ? patch.leadTaskId ?? null : current.leadTaskId ?? null,
        resumeId: 'resumeId' in patch ? patch.resumeId ?? null : current.resumeId ?? null,
        parkedPrompt: 'parkedPrompt' in patch ? patch.parkedPrompt ?? null : current.parkedPrompt ?? null,
        updatedAt: Date.now(),
      }
      updateSessionRow.run(
        updated.agentId,
        updated.externalId,
        updated.cwd,
        updated.title,
        updated.status,
        updated.model,
        updated.effort ?? null,
        updated.createdAt,
        updated.updatedAt,
        updated.lastStopReason,
        updated.error,
        JSON.stringify(updated.tags),
        updated.access ?? 'workspace-write',
        updated.hubTools ? 1 : 0,
        updated.leadTaskId ?? null,
        updated.resumeId ?? null,
        updated.parkedPrompt ? JSON.stringify(updated.parkedPrompt) : null,
        id,
      )
      return updated
    },
    deleteSession(id) {
      if (afterClose('deleteSession')) return
      // The event rows are keyed by session and nothing else ever cleans them
      // up; deleting only the session row leaks the whole transcript.
      deleteSessionEvents.run(id)
      deleteSessionRow.run(id)
    },
    appendEvent(sessionId, event) {
      if (afterClose('appendEvent')) return { ...event, seq: 0, ts: Date.now() } as StoredEvent
      let transactionStarted = false
      try {
        database.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        const row = nextEventSequence.get(sessionId)
        const seq = Number(row?.max_seq ?? 0) + 1
        const ts = Date.now()
        const { kind, ...eventFields } = event
        const payload = { ...eventFields }
        delete (payload as Record<string, unknown>).sessionId
        insertEvent.run(sessionId, seq, ts, kind, JSON.stringify(payload))
        database.exec('COMMIT')
        transactionStarted = false
        return { ...event, seq, ts }
      } catch (error) {
        if (transactionStarted) {
          try {
            database.exec('ROLLBACK')
          } catch {
            // Preserve the transaction's original failure.
          }
        }
        throw TridentError.from(error)
      }
    },
    listEvents,
    lastAssistantText(sessionId) {
      const selected = lastAssistant(listEvents(sessionId))
      return selected.found ? selected.text : null
    },
    assistantTextSince(sessionId, seq) {
      const selected = lastAssistant(listEvents(sessionId).filter((event) => event.seq > seq))
      return selected.found ? selected.text : null
    },
    transcript(sessionId, include) {
      const events = listEvents(sessionId)
      if (include === 'last-assistant') {
        const selected = lastAssistant(events)
        return selected.found ? `### assistant\n${selected.text}\n` : ''
      }
      if (include === 'last-turn') {
        const turnStart = events.findLastIndex((event) => event.kind === 'turn.start')
        return renderEvents(turnStart < 0 ? events : events.slice(turnStart + 1), true)
      }
      return renderEvents(events, false)
    },
    searchEvents(searchOpts) {
      if (closed || searchOpts.query.length === 0 || searchOpts.limit <= 0) return []
      const loweredQuery = searchOpts.query.toLowerCase()
      const encodedQuery = (JSON.stringify(loweredQuery) ?? '""').slice(1, -1)
      const eventPattern = `%${escapeLike(encodedQuery)}%`
      const titlePattern = `%${escapeLike(loweredQuery)}%`
      const agentClause = searchOpts.agentId === undefined ? '' : ' AND s.agent_id = ?'
      const eventValues: (string | number)[] = [eventPattern]
      const titleValues: (string | number)[] = [titlePattern]
      if (searchOpts.agentId !== undefined) {
        eventValues.push(searchOpts.agentId)
        titleValues.push(searchOpts.agentId)
      }
      const eventRows = database.prepare(`
        SELECT e.*, s.agent_id, s.title
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.kind IN ('message', 'message.delta')
          AND LOWER(e.payload) LIKE ? ESCAPE '\\'
          ${agentClause}
      `).all(...eventValues)
      const titleRows = database.prepare(`
        SELECT id, agent_id, title, updated_at
        FROM sessions s
        WHERE LOWER(s.title) LIKE ? ESCAPE '\\'
          ${agentClause}
      `).all(...titleValues)

      const hits: SearchHit[] = []
      for (const row of eventRows) {
        const event = rowToEvent(row)
        const excerpt = excerptAround(messageText(event), searchOpts.query)
        if (excerpt === null) continue
        hits.push({
          sessionId: String(row.session_id),
          agentId: String(row.agent_id),
          title: String(row.title),
          seq: event.seq,
          at: event.ts,
          role: eventRole(event),
          excerpt,
        })
      }
      for (const row of titleRows) {
        const title = String(row.title)
        const excerpt = excerptAround(title, searchOpts.query)
        if (excerpt === null) continue
        hits.push({
          sessionId: String(row.id),
          agentId: String(row.agent_id),
          title,
          seq: 0,
          at: Number(row.updated_at),
          role: 'system',
          excerpt,
        })
      }
      return hits
        .sort((left, right) =>
          right.at - left.at || right.seq - left.seq || left.sessionId.localeCompare(right.sessionId)
        )
        .slice(searchOpts.offset ?? 0, (searchOpts.offset ?? 0) + searchOpts.limit)
    },
    usageReport(reportOpts) {
      if (closed) {
        return { since: reportOpts.since, total: { used: 0, turns: 0 }, byAgent: [] }
      }
      const agentClause = reportOpts.agentId === undefined ? '' : ' AND s.agent_id = ?'
      const values: (string | number)[] = [reportOpts.since]
      if (reportOpts.agentId !== undefined) values.push(reportOpts.agentId)
      const rows = database.prepare(`
        SELECT e.session_id, e.kind, e.payload, s.agent_id
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.ts >= ?
          AND e.kind IN ('usage', 'turn.end')
          ${agentClause}
      `).all(...values)
      const totals = new Map<string, { used: number; turns: number; sessions: Set<string> }>()
      for (const row of rows) {
        const agentId = String(row.agent_id)
        const current = totals.get(agentId) ?? { used: 0, turns: 0, sessions: new Set<string>() }
        current.sessions.add(String(row.session_id))
        if (row.kind === 'usage') {
          const used = parseObject(row.payload).used
          if (typeof used === 'number' && Number.isFinite(used)) current.used += used
        } else {
          current.turns += 1
        }
        totals.set(agentId, current)
      }
      const byAgent = [...totals.entries()]
        .map(([agentId, value]) => ({
          agentId,
          used: value.used,
          turns: value.turns,
          sessions: value.sessions.size,
        }))
        .sort((left, right) => left.agentId.localeCompare(right.agentId))
      return {
        since: reportOpts.since,
        total: {
          used: byAgent.reduce((sum, value) => sum + value.used, 0),
          turns: byAgent.reduce((sum, value) => sum + value.turns, 0),
        },
        byAgent,
      }
    },
    exportSession(sessionId) {
      const record = getSession(sessionId)
      if (!record) throw new TridentError('session_not_found', `Session not found: ${sessionId}`)
      return { record, events: listEvents(sessionId) }
    },
    saveAgentModels(agentId, models) {
      if (afterClose('saveAgentModels')) return
      upsertAgentModels.run(agentId, JSON.stringify(models), Date.now())
    },
    getAgentModels(agentId) {
      if (closed) return null
      const row = selectAgentModels.get(agentId)
      return row ? parseModels(row.models) : null
    },
    saveAgentEfforts(agentId, efforts) {
      if (afterClose('saveAgentEfforts')) return
      upsertAgentEfforts.run(agentId, JSON.stringify(efforts), Date.now())
    },
    getAgentEfforts(agentId) {
      if (closed) return null
      const row = selectAgentEfforts.get(agentId)
      return row ? parseEfforts(row.efforts) : null
    },
    savePipeline(spec) {
      if (afterClose('savePipeline')) return spec
      upsertPipeline.run(spec.id, spec.name, JSON.stringify(spec), spec.createdAt)
      return spec
    },
    getPipeline(id) {
      if (closed) return null
      const row = selectPipeline.get(id)
      return row ? parsePipeline(row) : null
    },
    listPipelines() {
      if (closed) return []
      return database
        .prepare('SELECT * FROM pipelines ORDER BY created_at DESC, id ASC')
        .all()
        .map(parsePipeline)
    },
    deletePipeline(id) {
      if (afterClose('deletePipeline')) return
      deletePipelineRow.run(id)
    },
    saveRun(run) {
      if (afterClose('saveRun')) return run
      // The fixed schema has no run error column, so its JSON state carries the field.
      const runState = JSON.stringify({ steps: run.steps, error: run.error })
      upsertRun.run(
        run.id,
        run.pipelineId,
        run.status,
        JSON.stringify(run.vars),
        runState,
        run.startedAt,
        run.endedAt,
      )
      return run
    },
    getRun(id) {
      if (closed) return null
      const row = selectRun.get(id)
      return row ? rowToRun(row) : null
    },
    listRuns(pipelineId, limit) {
      if (closed) return []
      const clauses: string[] = []
      const values: (string | number)[] = []
      if (pipelineId !== undefined) {
        clauses.push('pipeline_id = ?')
        values.push(pipelineId)
      }
      let sql = 'SELECT * FROM pipeline_runs'
      if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`
      sql += ' ORDER BY started_at DESC, id ASC'
      if (limit !== undefined) {
        sql += ' LIMIT ?'
        values.push(limit)
      }
      return database.prepare(sql).all(...values).map(rowToRun)
    },
    close() {
      if (closed) return
      closed = true
      database.close()
    },
  }
}
