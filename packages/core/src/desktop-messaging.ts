import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TridentError } from '@trident/protocol'
import type { DecisionNotice, DecisionNoticeLedger } from './decision-notices.js'
import { desktopConversationProject, desktopEndpointDirectory, nativeBirthSignature } from './desktop-native.js'
import { createLogger, type Logger } from './logger.js'

/** A user's existing native conversation, never a process owned by the hub. */
export type DesktopEndpoint = {
  id: string
  surface: 'codex' | 'claude' | 'antigravity'
  nativeId: string
  hostId: string
  cwd: string | null
  title: string
  paused: boolean
  createdAt: number
}
/** Explicitly selected conversations that may communicate with each other. */
export type DesktopRoom = { id: string; name: string; members: string[]; maxHops: number; maxMessages: number; sent: number; paused: boolean }
/** Delivery and handling are separate facts; an accepted message is not yet handled. */
export type DesktopMessage = {
  id: string; from: string; to: string; roomId: string; body: string; requestId: string
  replyTo: string | null; hops: number; createdAt: number; updatedAt: number; readAt?: number
  state: 'queued' | 'dispatching' | 'accepted' | 'handled' | 'uncertain' | 'failed'
  receipt: unknown
}
/** A stable request id is required so interrupted clients can safely repeat a send. */
export type DesktopSend = { roomId: string; to: string; body: string; requestId: string; replyTo?: string | null }
/** Owner input for a new conversation in its native desktop application. */
export type DesktopConversationInput = { surface: 'antigravity' | 'codex'; title: string; prompt: string; model?: string; cwd?: string | null; project?: string | null }
// Calls predating surface selection always created Antigravity conversations.
type ConversationRequest = Omit<DesktopConversationInput, 'surface'> & { surface?: DesktopConversationInput['surface'] }
type Enrollment = { endpoint: DesktopEndpoint; key: string }
/** The durable messaging surface used by the router, HTTP boundary and native listeners. */
export type DesktopStore = ReturnType<typeof createDesktopStore>

/** Readiness is checked before a durable dispatch is claimed. */
export type DesktopReadiness = { state: 'idle' | 'queue_ready' | 'busy' | 'offline' | 'needs_setup'; detail?: string }
/** Native clients own their context and lifetime; these connectors only notify them. */
export type DesktopTransport = {
  /** Returns the native identity needed to enroll a newly visible chat. */
  create?(input: ConversationRequest, signal?: AbortSignal): Promise<
    ({ surface: 'codex'; nativeId: string; cwd: string } | { surface?: 'antigravity'; nativeId: string; cwd: null }) & { projectPath?: string }
  >
  probe(endpoint: DesktopEndpoint, signal?: AbortSignal): Promise<DesktopReadiness>
  deliver(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<{ state: 'accepted' | 'uncertain' | 'failed'; receipt: unknown }>
  acknowledge?(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<void>
  turnEndedSince?(endpoint: DesktopEndpoint, sinceMs: number, signal?: AbortSignal): Promise<boolean>
  recover?(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<void>
}

const noticeSender = 'hub:notices'
// A notice has no endpoint credential or room. Ordinary mail retains both foreign keys.
const messagesSchema = `CREATE TABLE IF NOT EXISTS desktop_messages (
  id TEXT PRIMARY KEY, from_id TEXT REFERENCES desktop_endpoints(id),
  to_id TEXT NOT NULL REFERENCES desktop_endpoints(id), room_id TEXT REFERENCES desktop_rooms(id),
  request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, record TEXT NOT NULL,
  native_ack_pending INTEGER NOT NULL DEFAULT 0, UNIQUE(from_id, request_id),
  CHECK ((from_id IS NULL) = (room_id IS NULL)))`

const mint = (prefix: string): string => `${prefix}_${randomBytes(10).toString('hex')}`
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const fail = (code: 'bad_request' | 'forbidden' | 'conflict', message: string): never => { throw new TridentError(code, message) }
const text = (value: unknown, name: string, max = 200): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    return fail('bad_request', `Invalid ${name}: expected 1–${max} characters`)
  }
  return value
}
// Task assignment resolves symlinks; also allow the owner to preconfigure a future root.
const dutyProject = (project: string): string => {
  if (typeof project !== 'string' || !isAbsolute(project) || project.includes('\0')) return fail('bad_request', '项目必须是绝对路径。')
  try { return realpathSync(project) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolve(project)
    throw TridentError.from(error, 'bad_request')
  }
}
const parse = <T>(row: unknown): T => JSON.parse(String((row as { record: string }).record)) as T

function publishBinding({ endpoint, key }: Enrollment, dataDir: string, repoRoot: string, baseUrl: string): string {
  const directory = desktopEndpointDirectory(dataDir, endpoint.id, false)
  const file = join(directory, 'binding.json')
  // Publishing the directory by rename exposes both private files together.
  const temporary = mkdtempSync(join(dirname(directory), '.enroll-'))
  try {
    const write = (name: string, value: unknown): void => {
      const path = join(temporary, name)
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      chmodSync(path, 0o600)
    }
    write('binding.json', { version: 1, baseUrl, repoRoot, dataDir, endpointId: endpoint.id, endpoint, key, file, directory })
    write('mcp-registration.json', { command: process.execPath, args: [join(repoRoot, 'packages/mcp/dist/bin.js')],
      env: { TRIDENT_DESKTOP_BINDING: file } })
    renameSync(temporary, directory)
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    throw error
  }
  return directory
}

/** Opens a private SQLite queue; interrupted sends become uncertain instead of being replayed. */
export function createDesktopStore(dataDir: string, onDutyChange?: () => void) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'desktop-messages.sqlite')
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) fail('bad_request', 'Desktop database cannot be a symlink')
  const ownerNonce = randomBytes(24).toString('hex')
  // The separate kernel-held writer lock also proves ownership when ps is sandboxed.
  const lockFile = join(dataDir, 'desktop-owner.sqlite')
  let lease: DatabaseSync | undefined
  const db = new DatabaseSync(file)
  let closed = false
  const tx = <T>(operation: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try { const result = operation(); db.exec('COMMIT'); return result } catch (error) {
      // SQLite may already have rolled back after a disk or I/O error.
      try { db.exec('ROLLBACK') } catch { /* Preserve the transaction failure. */ }
      throw error
    }
  }
  const saveMessage = (value: DesktopMessage, nativeAckPending = false): void => {
    db.prepare('UPDATE desktop_messages SET state=?,record=?,native_ack_pending=? WHERE id=?')
      .run(value.state, JSON.stringify(value), Number(nativeAckPending), value.id)
  }
  try {
    chmodSync(file, 0o600)
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS desktop_owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, nonce TEXT NOT NULL, birth_signature TEXT);
      CREATE TABLE IF NOT EXISTS desktop_endpoints (
        id TEXT PRIMARY KEY, surface TEXT NOT NULL, native_id TEXT NOT NULL, host_id TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, key_hash TEXT NOT NULL UNIQUE, record TEXT NOT NULL,
        UNIQUE(surface, native_id, host_id));
      CREATE TABLE IF NOT EXISTS desktop_rooms (id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_members (
        room_id TEXT NOT NULL REFERENCES desktop_rooms(id), endpoint_id TEXT NOT NULL REFERENCES desktop_endpoints(id),
        PRIMARY KEY(room_id, endpoint_id));
      ${messagesSchema};`)
    tx(() => {
      if (!db.prepare('PRAGMA table_info(desktop_owner)').all().some(column => column.name === 'birth_signature')) {
        db.exec('ALTER TABLE desktop_owner ADD COLUMN birth_signature TEXT')
      }
      const signature = nativeBirthSignature(process.pid) ?? `node:${performance.timeOrigin}`
      const previous = db.prepare('SELECT pid,birth_signature FROM desktop_owner WHERE id=1').get()
      if (previous && typeof previous.birth_signature === 'string') {
        const current = previous.pid === process.pid ? signature : nativeBirthSignature(Number(previous.pid))
        if (current === previous.birth_signature) fail('conflict', 'Desktop messaging database already has a live owner')
      }
      if (existsSync(lockFile) && lstatSync(lockFile).isSymbolicLink()) fail('bad_request', 'Desktop owner lock cannot be a symlink')
      lease = new DatabaseSync(lockFile)
      chmodSync(lockFile, 0o600)
      try { lease.exec('BEGIN IMMEDIATE') } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) fail('conflict', 'Desktop messaging database already has a live owner')
        throw TridentError.from(error)
      }
      db.prepare('INSERT OR REPLACE INTO desktop_owner (id,pid,nonce,birth_signature) VALUES (1,?,?,?)')
        .run(process.pid, ownerNonce, signature)
      if (!db.prepare('PRAGMA table_info(desktop_messages)').all().some(column => column.name === 'native_ack_pending')) {
        db.exec('ALTER TABLE desktop_messages ADD COLUMN native_ack_pending INTEGER NOT NULL DEFAULT 0')
      }
      if (db.prepare('PRAGMA table_info(desktop_messages)').all().some(column => column.name === 'from_id' && column.notnull)) {
        // Preserve FIFO order, delivery receipts and pending native ACKs from pre-notice stores.
        db.exec(`ALTER TABLE desktop_messages RENAME TO desktop_messages_old;
          ${messagesSchema};
          INSERT INTO desktop_messages (rowid,id,from_id,to_id,room_id,request_id,request_hash,state,record,native_ack_pending)
            SELECT rowid,id,from_id,to_id,room_id,request_id,request_hash,state,record,native_ack_pending FROM desktop_messages_old;
          DROP TABLE desktop_messages_old`)
      }
      db.exec(`CREATE TABLE IF NOT EXISTS desktop_duty (project TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL, set_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_duty_notices (
          message_id TEXT PRIMARY KEY REFERENCES desktop_messages(id), project TEXT NOT NULL, day INTEGER NOT NULL,
          sent_at INTEGER NOT NULL, request_id TEXT NOT NULL, entries TEXT NOT NULL, UNIQUE(request_id,entries));
        CREATE INDEX IF NOT EXISTS desktop_notice_history ON desktop_duty_notices(project,sent_at)`)
      for (const row of db.prepare("SELECT record FROM desktop_messages WHERE state='dispatching'").all()) {
        const value = parse<DesktopMessage>(row)
        saveMessage({ ...value, state: 'uncertain', updatedAt: Date.now(), receipt: { reason: 'hub interrupted during dispatch; no automatic retry' } })
      }
    })
  } catch (error) {
    for (const connection of [lease, db]) {
      try { connection?.close() } catch { /* Preserve the initialization failure. */ }
    }
    throw error
  }
  const parseRoom = (row: unknown): DesktopRoom => {
    const value = parse<DesktopRoom>(row)
    return { ...value, maxMessages: value.maxMessages ?? 128, sent: value.sent ?? 0 }
  }
  const endpoint = (id: string): DesktopEndpoint => {
    const row = db.prepare('SELECT record FROM desktop_endpoints WHERE id=?').get(id)
    if (!row) return fail('bad_request', 'Unknown desktop endpoint')
    return parse<DesktopEndpoint>(row)
  }
  const room = (id: string): DesktopRoom => {
    const row = db.prepare('SELECT record FROM desktop_rooms WHERE id=?').get(id)
    if (!row) return fail('bad_request', 'Unknown desktop room')
    return parseRoom(row)
  }
  const message = (id: string): DesktopMessage => {
    const row = db.prepare('SELECT record FROM desktop_messages WHERE id=?').get(id)
    if (!row) return fail('bad_request', 'Unknown desktop message')
    return parse<DesktopMessage>(row)
  }
  const duty = (project: string): string | null => {
    const row = db.prepare(`SELECT e.id FROM desktop_duty d JOIN desktop_endpoints e ON e.id=d.endpoint_id
      WHERE d.project=? AND e.surface='claude' AND e.paused=0`).get(project)
    return row ? String(row.id) : null
  }
  // Recheck the same routing conditions after the asynchronous readiness probe.
  const eligibleMail = `FROM desktop_messages m JOIN desktop_endpoints t ON t.id=m.to_id
    LEFT JOIN desktop_rooms r ON r.id=m.room_id LEFT JOIN desktop_endpoints f ON f.id=m.from_id
    WHERE m.state='queued' AND t.paused=0 AND ((r.paused=0 AND f.paused=0) OR
      (m.from_id IS NULL AND EXISTS (SELECT 1 FROM desktop_duty_notices n JOIN desktop_duty d ON d.project=n.project
        WHERE n.message_id=m.id AND d.endpoint_id=m.to_id)))`
  /** Counts the transport envelope and encoded records before exposing the next unhandled prefix. */
  const inboxBatch = (id: string, emptyBytes = 2, recordBytes: (record: string) => number = Buffer.byteLength,
    hideRead = false) => {
    endpoint(id)
    const messages: DesktopMessage[] = []
    let bytes = emptyBytes
    const unread = hideRead ? " AND json_extract(record,'$.readAt') IS NULL" : ''
    const rows = db.prepare(`SELECT record FROM desktop_messages WHERE to_id=? AND state != 'handled'${unread} ORDER BY rowid LIMIT 101`)
    for (const row of rows.iterate(id)) {
      if (messages.length === 100) return { messages, more: true }
      bytes += recordBytes(String(row.record)) + (messages.length ? 1 : 0)
      if (messages.length && bytes > 900 * 1024) return { messages, more: true }
      messages.push(parse<DesktopMessage>(row))
    }
    return { messages, more: false }
  }
  return {
    dataDir,
    endpoint,
    room,
    message,
    /** Only an enrolled, unpaused Claude endpoint can receive new notices. */
    duty(project: string): string | null { return duty(dutyProject(project)) },
    /** Replaces the single owner-selected duty conversation for the project. */
    setDuty(project: string, endpointId: string): void {
      project = dutyProject(project)
      if (endpoint(endpointId).surface !== 'claude') fail('bad_request', '值班会话必须是已登记的 Claude 端点。')
      db.prepare('INSERT OR REPLACE INTO desktop_duty(project,endpoint_id,set_at) VALUES (?,?,?)').run(project, endpointId, Date.now())
      onDutyChange?.()
    },
    /** Removing the assignment preserves its already charged notices. */
    clearDuty(project: string): void {
      project = dutyProject(project)
      db.prepare('DELETE FROM desktop_duty WHERE project=?').run(project)
      onDutyChange?.()
    },
    /** Reads only history that can affect the current tasks or local day. */
    noticeLedger(project: string, since: number): DecisionNoticeLedger | null {
      if (closed) return null
      project = dutyProject(project)
      if (!duty(project)) return null
      const ledger: DecisionNoticeLedger = { keys: new Map(), days: new Map() }
      for (const row of db.prepare('SELECT entries,day,sent_at FROM desktop_duty_notices WHERE project=? AND sent_at>=? ORDER BY rowid').iterate(project, since)) {
        const day = Number(row.day)
        ledger.days.set(day, (ledger.days.get(day) ?? 0) + 1)
        for (const { key, count } of JSON.parse(String(row.entries)) as DecisionNotice['entries']) {
          ledger.keys.set(key, { count, lastSentAt: Number(row.sent_at) })
        }
      }
      return ledger
    },
    /** A queued notice and its cadence counters must survive a restart together. */
    enqueueNotice(notice: DecisionNotice): DesktopMessage | null {
      return tx(() => {
        const project = dutyProject(notice.project)
        const to = duty(project)
        if (!to) return null
        // The public request ID names the decision set. Counters distinguish scheduled repeats from retries.
        const entries = JSON.stringify(notice.entries)
        const prior = db.prepare('SELECT message_id FROM desktop_duty_notices WHERE request_id=? AND entries=?').get(notice.requestId, entries)
        if (prior) {
          const value = message(String(prior.message_id))
          if (value.body !== notice.body) return fail('conflict', '重复 requestId 的通知内容不同')
          return value
        }
        const value: DesktopMessage = { id: mint('mail'), from: noticeSender, to, roomId: '', hops: 0, replyTo: null,
          requestId: notice.requestId, body: notice.body, state: 'queued', createdAt: notice.sentAt, updatedAt: notice.sentAt, receipt: null }
        db.prepare(`INSERT INTO desktop_messages (id,to_id,request_id,request_hash,state,record)
          VALUES (?,?,?,?,?,?)`).run(value.id, to, value.requestId, digest(value.body), value.state, JSON.stringify(value))
        db.prepare(`INSERT INTO desktop_duty_notices (message_id,project,day,sent_at,request_id,entries)
          VALUES (?,?,?,?,?,?)`).run(value.id, project, notice.day, notice.sentAt, value.requestId, entries)
        return value
      })
    },
    enroll(input: Omit<DesktopEndpoint, 'id' | 'paused' | 'createdAt'>, beforeCommit?: (result: Enrollment) => undefined): Enrollment {
      if (!['codex', 'claude', 'antigravity'].includes(input.surface)) fail('bad_request', 'Unknown desktop surface')
      text(input.nativeId, 'nativeId'); text(input.hostId, 'hostId'); text(input.title, 'title')
      if (input.cwd !== null && (typeof input.cwd !== 'string' || !isAbsolute(input.cwd))) fail('bad_request', 'cwd must be absolute or null')
      if (input.surface !== 'antigravity' && input.cwd === null) fail('bad_request', 'This desktop surface requires cwd')
      if (db.prepare('SELECT id FROM desktop_endpoints WHERE surface=? AND native_id=? AND host_id=?').get(input.surface, input.nativeId, input.hostId)) {
        fail('conflict', 'Native conversation already enrolled')
      }
      const value: DesktopEndpoint = { ...input, id: mint('endpoint'), paused: false, createdAt: Date.now() }
      const key = randomBytes(32).toString('base64url')
      return tx(() => {
        db.prepare('INSERT INTO desktop_endpoints VALUES (?,?,?,?,?,?,?)').run(value.id, value.surface, value.nativeId, value.hostId, 0, digest(key), JSON.stringify(value))
        const result = { endpoint: value, key }
        beforeCommit?.(result)
        return result
      })
    },
    authenticate(key: string): DesktopEndpoint {
      const row = db.prepare('SELECT record FROM desktop_endpoints WHERE key_hash=?').get(digest(text(key, 'capability', 300)))
      if (!row) return fail('forbidden', '无效的 desktop endpoint capability')
      return parse<DesktopEndpoint>(row)
    },
    endpoints(): DesktopEndpoint[] { return db.prepare('SELECT record FROM desktop_endpoints ORDER BY rowid').all().map(row => parse<DesktopEndpoint>(row)) },
    rooms(endpointId?: string): DesktopRoom[] {
      const rows = endpointId === undefined
        ? db.prepare('SELECT record FROM desktop_rooms ORDER BY rowid').all()
        : db.prepare('SELECT r.record FROM desktop_rooms r JOIN desktop_members m ON r.id=m.room_id WHERE m.endpoint_id=? ORDER BY r.rowid').all(endpointId)
      return rows.map(parseRoom)
    },
    createRoom(input: { name: string; members: string[]; maxHops?: number; maxMessages?: number }): DesktopRoom {
      text(input.name, 'room name')
      if (!Array.isArray(input.members) || input.members.some(v => typeof v !== 'string')) fail('bad_request', 'Invalid room members')
      const members = [...new Set(input.members)]
      if (members.length < 2 || members.length > 32) fail('bad_request', 'A room requires 2–32 distinct members')
      members.forEach(endpoint)
      const maxHops = input.maxHops ?? 12
      if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > 64) fail('bad_request', 'Invalid reply budget')
      const maxMessages = input.maxMessages ?? 128
      if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 10_000) fail('bad_request', 'Invalid room message allowance')
      const value: DesktopRoom = { id: mint('room'), name: input.name, members, maxHops, maxMessages, sent: 0, paused: false }
      return tx(() => {
        db.prepare('INSERT INTO desktop_rooms VALUES (?,0,?)').run(value.id, JSON.stringify(value))
        for (const id of members) db.prepare('INSERT INTO desktop_members VALUES (?,?)').run(value.id, id)
        return value
      })
    },
    pauseEndpoint(id: string, paused: boolean): DesktopEndpoint {
      const value = { ...endpoint(id), paused }
      db.prepare('UPDATE desktop_endpoints SET paused=?,record=? WHERE id=?').run(Number(paused), JSON.stringify(value), id)
      if (value.surface === 'claude') onDutyChange?.()
      return value
    },
    pauseRoom(id: string, paused: boolean): DesktopRoom {
      const previous = room(id)
      const value = { ...previous, paused, sent: !paused && previous.sent >= previous.maxMessages ? 0 : previous.sent }
      db.prepare('UPDATE desktop_rooms SET paused=?,record=? WHERE id=?').run(Number(paused), JSON.stringify(value), id)
      return value
    },
    send(from: string, input: DesktopSend): DesktopMessage {
      if (from === noticeSender || input.to === noticeSender) fail('forbidden', '通知发送者是保留身份。')
      text(input.requestId, 'requestId'); text(input.body, 'message body', 16_000)
      text(input.roomId, 'roomId'); text(input.to, 'recipient')
      const requestHash = digest(JSON.stringify([input.roomId, input.to, input.body, input.replyTo ?? null]))
      return tx(() => {
        const prior = db.prepare('SELECT request_hash,record FROM desktop_messages WHERE from_id=? AND request_id=?').get(from, input.requestId)
        if (prior) {
          if (prior.request_hash !== requestHash) return fail('conflict', '重复 requestId 的消息内容不同')
          return parse<DesktopMessage>(prior)
        }
        const sender = endpoint(from), recipient = endpoint(input.to), group = room(input.roomId)
        if (group.paused || sender.paused || recipient.paused) fail('forbidden', 'Communication paused')
        if (group.sent >= group.maxMessages) fail('forbidden', 'Group message allowance exhausted; only the owner may renew it')
        if (from === input.to || !group.members.includes(from) || !group.members.includes(input.to)) fail('forbidden', 'Both conversations must be room members')
        let hops = 1
        if (input.replyTo) {
          const parent = message(input.replyTo)
          if (parent.from === noticeSender) fail('forbidden', '决策通知不能作为回复的父消息。')
          if (parent.roomId !== group.id || parent.to !== from) fail('forbidden', 'Only the recipient may continue a message within the same room')
          hops = parent.hops + 1
        }
        if (hops > group.maxHops) fail('forbidden', 'Reply chain budget exhausted; the room-wide allowance also applies to new roots')
        const value: DesktopMessage = { id: mint('mail'), from, to: input.to, roomId: group.id, body: input.body,
          requestId: input.requestId, replyTo: input.replyTo ?? null, hops, state: 'queued', createdAt: Date.now(), updatedAt: Date.now(), receipt: null }
        db.prepare(`INSERT INTO desktop_messages (id,from_id,to_id,room_id,request_id,request_hash,state,record)
          VALUES (?,?,?,?,?,?,?,?)`).run(value.id, from, input.to, group.id, input.requestId, requestHash, value.state, JSON.stringify(value))
        db.prepare('UPDATE desktop_rooms SET record=? WHERE id=?').run(JSON.stringify({ ...group, sent: group.sent + 1 }), group.id)
        return value
      })
    },
    inboxBatch,
    markInboxRead(id: string, ids: string[], readAt: number): void {
      if (endpoint(id).surface !== 'claude') return
      tx(() => {
        const update = db.prepare(`UPDATE desktop_messages SET record=json_set(record,'$.readAt',CAST(? AS INTEGER))
          WHERE id=? AND to_id=? AND state != 'handled' AND json_extract(record,'$.readAt') IS NULL`)
        for (const mid of ids) update.run(readAt, mid, id)
      })
    },
    awaitingTurnEnd(): DesktopMessage[] {
      return db.prepare(`SELECT m.record FROM desktop_messages m JOIN desktop_endpoints t ON t.id=m.to_id
        WHERE m.state='accepted' AND t.surface='claude' AND json_type(m.record,'$.readAt')='integer'`)
        .all().map(row => parse<DesktopMessage>(row))
    },
    handleAfterTurn(id: string): boolean {
      return tx(() => {
        const value = message(id)
        if (value.state !== 'accepted' || value.readAt === undefined) return false
        const receipt = { ...value.receipt as object, handledBy: 'turn-end-after-read' }
        saveMessage({ ...value, receipt, updatedAt: Date.now(), state: 'handled' }, true)
        return true
      })
    },
    inbox(id: string): DesktopMessage[] { return inboxBatch(id).messages },
    ack(id: string, ids: string[]): void {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) fail('bad_request', 'Expected 1–100 message ids')
      tx(() => {
        for (const mid of ids) {
          const value = message(mid)
          if (value.to !== id) fail('forbidden', 'Only the recipient may acknowledge a message')
          saveMessage({ ...value, state: 'handled', updatedAt: Date.now() }, true)
        }
      })
    },
    /** Lists message IDs whose native mailbox cleanup has yet to succeed. */
    pendingNativeAckIds(): string[] {
      return db.prepare('SELECT id FROM desktop_messages WHERE native_ack_pending=1 ORDER BY rowid').all().map(row => String(row.id))
    },
    /** Records native cleanup independently of the recipient's handling timestamp and receipt. */
    finishNativeAck(id: string): void {
      db.prepare('UPDATE desktop_messages SET native_ack_pending=0 WHERE id=?').run(id)
    },
    queued(): DesktopMessage[] {
      return db.prepare(`SELECT record FROM (SELECT m.record,m.rowid AS ordering,
        ROW_NUMBER() OVER (PARTITION BY m.to_id ORDER BY m.rowid) AS recipient_order ${eligibleMail})
        WHERE recipient_order=1 ORDER BY ordering`).all().map(row => parse<DesktopMessage>(row))
    },
    claim(id: string): boolean {
      return tx(() => {
        const value = message(id)
        if (!db.prepare(`SELECT 1 ${eligibleMail} AND m.id=?`).get(id)) return false
        saveMessage({ ...value, state: 'dispatching', updatedAt: Date.now() })
        return true
      })
    },
    finish(id: string, state: DesktopMessage['state'], receipt: unknown): void {
      tx(() => {
        const value = message(id)
        if (value.state === 'dispatching') saveMessage({ ...value, state, receipt, updatedAt: Date.now() })
      })
    },
    close(): void {
      if (!closed) {
        closed = true
        db.prepare('DELETE FROM desktop_owner WHERE id=1 AND nonce=?').run(ownerNonce)
        lease?.close()
        db.close()
      }
    },
  }
}

/** Routes queued mail without model polling or taking ownership of native conversations. */
export function createDesktopMessenger(opts: { store: DesktopStore; transport: DesktopTransport; repoRoot?: string; retryMs?: number; logger?: Logger }) {
  const { store, transport } = opts
  const lifetime = new AbortController()
  const health = new Map<string, DesktopReadiness>()
  let running: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const deliveries = new Map<string, Promise<void>>()
  const acknowledgements = new Map<string, Promise<void>>()
  const creations = new Set<Promise<DesktopEndpoint>>()
  const logger = opts.logger ?? createLogger('desktop')
  /** Publishes the binding and registration before committing an owner enrollment. */
  const enroll = (input: Parameters<DesktopStore['enroll']>[0], baseUrl: string) => {
    const { repoRoot } = opts
    if (!repoRoot) throw new TridentError('internal', '缺少用于端点绑定的仓库路径。')
    let directory: string | undefined
    try {
      const result = store.enroll(input, enrollment => {
        directory = publishBinding(enrollment, store.dataDir, repoRoot, baseUrl)
      })
      return { ...result, bindingFile: join(directory!, 'binding.json') }
    } catch (error) {
      // A failed COMMIT can follow a successful directory rename.
      if (directory) {
        try {
          rmSync(join(directory, 'binding.json'), { force: true })
          rmSync(join(directory, 'mcp-registration.json'), { force: true })
        } catch { logger.warn('Could not remove rolled-back desktop binding', { nativeId: input.nativeId }) }
      }
      if (error instanceof TridentError) throw error
      throw new TridentError('internal', '无法发布端点绑定。')
    }
  }
  const createConversation = async (input: ConversationRequest, baseUrl: string, signal?: AbortSignal): Promise<DesktopEndpoint> => {
    const title = text(input.title, 'title')
    const prompt = text(typeof input.prompt === 'string' ? input.prompt.trim() : input.prompt, 'prompt', 20000)
    const { model, surface = 'antigravity', cwd = null } = input
    if (surface !== 'codex' && surface !== 'antigravity') throw new TridentError('bad_request', '仅支持新建 Antigravity 或 Codex 对话。')
    const project = desktopConversationProject(input)
    if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(model))) {
      throw new TridentError('bad_request', '无效的模型 ID。')
    }
    const { repoRoot } = opts
    if (!transport.create || !repoRoot) throw new TridentError('agent_unavailable', '尚未配置桌面对话创建功能。')
    const requestSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    if (requestSignal.aborted) throw new TridentError('cancelled', '创建对话已取消。')
    const created = await transport.create({ surface, cwd, title, prompt, model, ...(project && { project }) }, requestSignal)
    const { nativeId } = created
    try {
      return enroll({ surface: created.surface ?? surface, hostId: 'local', nativeId, cwd: created.cwd, title }, baseUrl).endpoint
    } catch (error) {
      throw new TridentError(error instanceof TridentError ? error.code : 'internal',
        `${surface === 'codex' ? 'Codex 线程' : 'Antigravity 对话'} ${nativeId} 已创建，自动登记失败。请用 desktop-chat.mjs attach 手工补登记。`
        + (created.projectPath ? ` 项目文件夹：${created.projectPath}` : ''))
    }
  }
  const acknowledge = (id: string, preceding?: Promise<void>): Promise<void> => {
    const pending = acknowledgements.get(id)
    if (pending) return pending
    const cleanup = (async () => {
      try {
        await deliveries.get(id)
        await preceding
        if (!transport.acknowledge) return
        // The legacy acknowledgement is idempotent. Retry only cleanup, never delivery.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const value = store.message(id)
            await transport.acknowledge(store.endpoint(value.to), value, AbortSignal.timeout(25000))
            store.finishNativeAck(id)
            return
          } catch (error) {
            if (attempt === 3) {
              logger.warn('Desktop native acknowledgement exhausted retries', { messageId: id })
              throw TridentError.from(error, 'agent_unavailable')
            }
          }
        }
      } finally {
        // A new ACK can set the durable flag again as soon as this turn yields.
        acknowledgements.delete(id)
      }
    })()
    acknowledgements.set(id, cleanup)
    return cleanup
  }
  const acknowledgeBatch = async (ids: string[]): Promise<void> => {
    // Reserve all cleanups immediately, but use only one legacy mailbox writer per batch.
    let preceding: Promise<void> | undefined
    const cleanups = ids.map(id => {
      const cleanup = acknowledge(id, preceding)
      preceding = cleanup.catch(() => {})
      return cleanup
    })
    const failure = (await Promise.allSettled(cleanups)).find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }
  // Snapshot once per startup; exhausted cleanups remain durable for the next owner.
  const startupCleanup = acknowledgeBatch(store.pendingNativeAckIds()).catch(() => {})
  const schedule = (): void => {
    if (stopped || timer !== undefined) return
    if (!store.queued().length && !(transport.turnEndedSince && store.awaitingTurnEnd().length)) return
    timer = setTimeout(() => { timer = undefined; void flush() }, opts.retryMs ?? 5000)
    timer.unref()
  }
  const flush = (): Promise<void> => {
    if (running) return running
    if (stopped) return Promise.resolve()
    running = (async () => {
      if (transport.turnEndedSince) {
        for (const value of store.awaitingTurnEnd()) {
          if (stopped) break
          try {
            // While accepted, updatedAt is the transition time even when the recipient read it in the queue.
            const since = Math.max(value.readAt!, value.updatedAt)
            const ended = await transport.turnEndedSince(store.endpoint(value.to), since, lifetime.signal)
            if (ended && !stopped && store.handleAfterTurn(value.id)) await acknowledge(value.id)
          } catch { /* A later poll can recheck activity. Failed cleanup retains its durable flag. */ }
        }
      }
      for (const value of store.queued()) {
        if (stopped) break
        const endpoint = store.endpoint(value.to)
        let readiness: DesktopReadiness
        try { readiness = await transport.probe(endpoint, lifetime.signal) }
        catch (error) { readiness = { state: 'offline', detail: error instanceof Error ? error.message : 'Native client unavailable' } }
        health.set(endpoint.id, readiness)
        if (!stopped && readiness.state === 'offline') {
          try { await transport.recover?.(endpoint, value, lifetime.signal) }
          catch { /* Recovery is advisory; the durable message stays queued. */ }
        }
        if (stopped || !['idle', 'queue_ready'].includes(readiness.state) || !store.claim(value.id)) continue
        const delivery = Promise.resolve().then(async () => {
          try {
            const result = await transport.deliver(endpoint, value, lifetime.signal)
            store.finish(value.id, result.state, result.receipt)
          } catch (error) {
            // Once dispatch starts, a lost reply cannot prove that the client did not receive it.
            store.finish(value.id, 'uncertain', { detail: error instanceof Error ? error.message : 'Unknown native dispatch outcome', noAutomaticRetry: true })
          }
        })
        deliveries.set(value.id, delivery)
        try { await delivery } finally { deliveries.delete(value.id) }
        const latest = store.message(value.id)
        if (latest.state === 'handled') {
          try { await acknowledge(latest.id) }
          catch { /* Exhaustion is logged and a concurrent ack caller receives the error. */ }
        }
      }
    })().finally(() => { running = null; schedule() })
    return running
  }
  schedule()
  return {
    store,
    enroll,
    /** Snapshots a recipient page and its eligible IDs before the response is written. */
    readInbox(id: string, emptyBytes?: number, recordBytes?: (record: string) => number) {
      const claude = store.endpoint(id).surface === 'claude'
      const batch = store.inboxBatch(id, emptyBytes, recordBytes, claude)
      const ids = claude ? batch.messages.map(m => m.id) : []
      const onFinish = ids.length ? () => {
        const readAt = Date.now()
        if (stopped) return
        try {
          store.markInboxRead(id, ids, readAt)
          schedule()
        } catch { logger.warn('Could not record completed Claude inbox read', { endpointId: id }) }
      } : undefined
      return { ...batch, onFinish }
    },
    flush,
    /** Changing duty can make previously paused queued notices deliverable again. */
    setDuty(project: string, endpointId: string): void {
      store.setDuty(project, endpointId)
      schedule()
    },
    clearDuty: store.clearDuty,
    /** Queues a supervisor notice for ordinary readiness, delivery and ACK handling. */
    sendNotice(notice: DecisionNotice): DesktopMessage | null {
      if (stopped) return null
      const value = store.enqueueNotice(notice)
      if (value) schedule()
      return value
    },
    /** Enrolls the new conversation before returning its public endpoint to the owner. */
    async createConversation(input: ConversationRequest, baseUrl: string, signal?: AbortSignal): Promise<DesktopEndpoint> {
      const pending = createConversation(input, baseUrl, signal)
      creations.add(pending)
      try { return await pending } finally { creations.delete(pending) }
    },
    health(endpointId: string): DesktopReadiness | null { return health.get(endpointId) ?? null },
    async probe(endpointId: string, signal?: AbortSignal): Promise<DesktopReadiness> {
      const requestSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const result = await transport.probe(store.endpoint(endpointId), requestSignal)
      if (requestSignal.aborted) throw new TridentError('cancelled', '端点探测已取消。')
      health.set(endpointId, result)
      return result
    },
    send(from: string, input: DesktopSend): DesktopMessage {
      if (stopped) fail('forbidden', 'Desktop messenger is shutting down')
      const result = store.send(from, input)
      schedule()
      return result
    },
    async ack(endpointId: string, ids: string[]): Promise<void> {
      if (stopped) fail('forbidden', 'Desktop messenger is shutting down')
      // The transaction validates the whole batch before any external acknowledgement.
      store.ack(endpointId, ids)
      await acknowledgeBatch(ids)
    },
    beginDispose(): void { stopped = true; clearTimeout(timer); lifetime.abort() },
    async dispose(): Promise<void> {
      stopped = true; clearTimeout(timer); lifetime.abort()
      await Promise.all([running, startupCleanup])
      await Promise.allSettled(creations)
      await Promise.allSettled(acknowledgements.values())
      store.close()
    },
  }
}

/** Public assembled desktop messenger type. */
export type DesktopMessenger = ReturnType<typeof createDesktopMessenger>
