import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TridentError } from '@trident/protocol'
import type { AgentId, QuotaHold, TaskActor, TaskDetail, TaskRecord, TaskStatus, TaskStep } from '@trident/protocol'
import { normalizeQuotaModel } from './agents.js'
import type { WorktreeInfo, WorktreeSnapshot } from './worktree.js'

// The session and task connections both write to trident.db.
const BUSY_TIMEOUT_MS = 5000

/** Filters for listing tasks. */
export type TaskListFilter = {
  project?: string
  status?: TaskStatus[]
  assignee?: AgentId
  /** A task id: its sub-tasks. `null`: top-level tasks only. Absent: both. */
  parent?: string | null
  limit?: number
}

type VerificationOwner = { worktree: WorktreeInfo; snapshot: WorktreeSnapshot;
  creation?: { binding: string; ancestorIdentity: string };
  removal?: { phase: 'removing' | 'removed' | 'recreating'; identity: string; binding: string } }

/** Durable acceptance intent; an ambiguous application must never be replayed blindly. */
export type AcceptanceJournal = {
  taskId: string
  target?: string
  parentTaskId?: string
  apply?: boolean
  patch: string
  before: string
  after: string
  phase: 'verifying' | 'prepared' | 'applying' | 'applied' | 'conflict'
  validated?: { patchHash: string; snapshotRef: string; snapshotCommit: string; snapshotFingerprint: string; contentIdentity: string }
  verification?: VerificationOwner & { stage: 'materializing' | 'setup' | 'gate' }
  quarantine?: VerificationOwner
}

/** Durable forward-only rebuild intent and retained base history. */
export type RebaseJournal = {
  taskId: string
  decisionSeq: number
  by: TaskActor
  note: string | null
  oldBaseRef: string
  newBaseRef: string
  nextCycle: number
  patchPath: string
  patchHash: string
  phase: 'intent' | 'committed' | 'failed'
}

/** Pins a published child batch until its durable owners have finished. */
export type TaskBatch = { parentTaskId: string; snapshot: WorktreeSnapshot; childIds: string[] }

/** Authorizes recovery only for a proved-quiescent workspace whose final patch was saved. */
export type TaskCleanup = { taskId: string; worktree: WorktreeInfo; decisionSeq: number;
  action: 'accept' | 'reject' | 'cancel'; patchHash: string; phase: 'removing' | 'removed' }

/** Durable task records and their timelines. */
export interface TaskStore {
  /** Durable member holds, independent of project/task filters. */
  quotaHolds(): QuotaHold[]
  /** Retains the last hold after clearance for consecutive-strike calculation. */
  lastQuotaHold(agentId: AgentId, model?: string | null): QuotaHold | null
  /** Atomically merges by member and base model, retaining the later until. */
  putQuotaHold(hold: QuotaHold): QuotaHold
  /** Clears all member holds when model is omitted, or one key, retaining strike history. */
  clearQuotaHold(agentId: AgentId, endedAt?: number, model?: string | null): void
  /** Persists cleanup evidence before removing a task tree. */
  putCleanup(cleanup: TaskCleanup): void
  /** Retains evidence until the final task accounting commits. */
  cleanups(): TaskCleanup[]
  /** Releases evidence in the terminal accounting transaction. */
  removeCleanup(taskId: string): void
  /** Publishes snapshot ownership in the same transaction as the child records. */
  putBatch(batch: TaskBatch): void
  /** Includes published batches during startup before orphan reconciliation. */
  batches(): TaskBatch[]
  /** Releases ownership after the private ref has been removed. */
  removeBatch(ref: string): void
  /** Retains decisions and only advances intent to a terminal outcome. */
  putRebaseJournal(journal: RebaseJournal): void
  /** Includes completed history in decision sequence order. */
  rebaseJournals(taskId?: string): RebaseJournal[]
  /** Persists an acceptance journal before target mutation. */
  putJournal(journal: AcceptanceJournal): void
  /** Reads unfinished acceptance journals. */
  journals(): AcceptanceJournal[]
  /** Deletes a journal only after durable final bookkeeping. */
  removeJournal(taskId: string): void
  /** Keeps review readiness stable across scheduler scans and restarts. */
  dispatchSequence(taskId: string, phase: string): number
  /** Releases completed readiness. */
  clearDispatch(taskId: string): void
  /** Exclusively reserves the remaining daily allowance before dispatch. */
  reserveTokens(agentId: string, day: number, limit: number, used: number): boolean
  /** Reconciles a proven completed call; ambiguous restart reservations remain spent. */
  finishTokens(agentId: string, day: number, used: number): void
  create(task: TaskRecord): TaskRecord
  /** Synchronous SQLite transaction; resolves to undefined after close without running the callback. */
  transaction<T>(operation: () => T): T | undefined
  /** Allocates a durable hub-wide monotonic FIFO/decision sequence in the current transaction. */
  nextSequence(): number
  get(id: string): TaskRecord | null
  detail(id: string): TaskDetail | null
  /** Newest first; `limit` defaults to 100. */
  list(filter?: TaskListFilter): TaskRecord[]
  /** Replaces the whole record; throws `task_not_found`. */
  update(task: TaskRecord): TaskRecord
  /** Opens a step with the next per-task `seq`, starting at 1. */
  appendStep(taskId: string, step: Omit<TaskStep, 'seq'>): TaskStep
  /** Replaces the step with the same `seq`. */
  updateStep(taskId: string, step: TaskStep): TaskStep
  steps(taskId: string): TaskStep[]
  /** Tasks assigned to `assignee` created at or after `since` — for `tasksPerDay`. */
  countAssigned(assignee: AgentId, since: number): number
  close(): void
}

type SqlRow = Record<string, unknown>

/**
 * Defaults applied to legacy records and persisted on new ones. `treeTurns` is
 * deliberately left absent so a record stored before the counter existed stays
 * distinguishable from one that spent nothing.
 */
const normalizeTask = (record: TaskRecord): TaskRecord => ({
  mode: 'solo',
  parentTaskId: null,
  snapshotRef: null,
  ending: null,
  acceptIntents: [],
  integrationConflicts: [],
  finalReviewer: null,
  reviewStage: null,
  ...record,
  limits: { maxSubtasks: 8, maxTreeTurns: 64, maxTaskTurns: 6, maxQuotaWaitMs: 21600000, ...record.limits },
})

const isThenable = (value: unknown): boolean => (
  value !== null
  && (typeof value === 'object' || typeof value === 'function')
  && typeof (value as { then?: unknown }).then === 'function'
)

const parseRecord = (row: SqlRow): TaskRecord | null => {
  if (typeof row.record !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(row.record)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? normalizeTask(parsed as TaskRecord)
      : null
  } catch {
    return null
  }
}

const parseStep = (row: SqlRow): TaskStep | null => {
  if (typeof row.step !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(row.step)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { ...((parsed as TaskStep).kind === 'review' ? { stage: 'peer' } : {}), ...parsed, seq: Number(row.seq) } as TaskStep
      : null
  } catch {
    return null
  }
}

/** Creates a synchronous SQLite-backed task store. */
export function createTaskStore(opts: { dataDir: string }): TaskStore {
  mkdirSync(opts.dataDir, { recursive: true })
  const database = new DatabaseSync(join(opts.dataDir, 'trident.db'))
  database.exec('PRAGMA journal_mode = WAL')
  database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  database.exec(`
    CREATE TABLE IF NOT EXISTS quota_holds (agent_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quota_hold_history (agent_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_cleanups (task_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_batches (ref TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rebase_journals (task_id TEXT NOT NULL, decision_seq INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (task_id, decision_seq));
    CREATE TABLE IF NOT EXISTS acceptance_journals (task_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_dispatch (task_id TEXT PRIMARY KEY, phase TEXT NOT NULL, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_token_reservations (agent_id TEXT NOT NULL, day INTEGER NOT NULL, spent INTEGER NOT NULL, reserved INTEGER NOT NULL, PRIMARY KEY (agent_id, day));
  `)
  database.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      status TEXT NOT NULL,
      assignee TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_steps (
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      step TEXT NOT NULL,
      PRIMARY KEY (task_id, seq)
    );
    CREATE TABLE IF NOT EXISTS task_sequence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value INTEGER NOT NULL
    )
  `)

  // A non-null SQL key makes account holds unique too; migrate both tables atomically.
  database.exec('BEGIN IMMEDIATE')
  try {
    for (const table of ['quota_holds', 'quota_hold_history']) {
      const columns = database.prepare(`PRAGMA table_info(${table})`).all()
      if (columns.some((column) => column.name === 'model')) continue
      database.exec(`
        ALTER TABLE ${table} RENAME TO ${table}_legacy;
        CREATE TABLE ${table} (agent_id TEXT NOT NULL, model TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (agent_id, model));
        INSERT INTO ${table} SELECT agent_id, '', record FROM ${table}_legacy;
        DROP TABLE ${table}_legacy;
      `)
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    database.close()
    throw TridentError.from(error)
  }
  const readHold = (record: unknown): QuotaHold => {
    const hold = JSON.parse(String(record)) as QuotaHold
    return { ...hold, model: normalizeQuotaModel(hold.model) }
  }

  const existingColumns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
  if (!existingColumns.some((column) => column.name === 'parent_task_id')) {
    database.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT')
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id)')
  database.prepare('INSERT OR IGNORE INTO task_sequence (id, value) VALUES (1, 0)').run()

  const insertTask = database.prepare(`
    INSERT INTO tasks (
      id, project, status, assignee, created_by, created_at, updated_at, parent_task_id, record
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const selectTask = database.prepare('SELECT record FROM tasks WHERE id = ?')
  const taskExists = database.prepare('SELECT 1 AS present FROM tasks WHERE id = ?')
  const updateTask = database.prepare(`
    UPDATE tasks SET
      project = ?, status = ?, assignee = ?, created_by = ?, created_at = ?,
      updated_at = ?, parent_task_id = ?, record = ?
    WHERE id = ?
  `)
  const selectSubtasks = database.prepare(
    'SELECT record FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC, id ASC',
  )
  const nextStepSequence = database.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_steps WHERE task_id = ?',
  )
  const insertStep = database.prepare(
    'INSERT INTO task_steps (task_id, seq, step) VALUES (?, ?, ?)',
  )
  const replaceStep = database.prepare(
    'UPDATE task_steps SET step = ? WHERE task_id = ? AND seq = ?',
  )
  const selectSteps = database.prepare(
    'SELECT seq, step FROM task_steps WHERE task_id = ? ORDER BY seq ASC',
  )
  const countTasks = database.prepare(
    'SELECT COUNT(*) AS count FROM tasks WHERE assignee = ? AND created_at >= ?',
  )
  const selectSequenceValue = database.prepare('SELECT value FROM task_sequence WHERE id = 1')
  const updateSequenceValue = database.prepare('UPDATE task_sequence SET value = ? WHERE id = 1')

  let closed = false
  let lateWriteWarned = false
  let transactionDepth = 0

  const afterClose = (operation: string): boolean => {
    if (!closed) return false
    if (!lateWriteWarned) {
      lateWriteWarned = true
      process.stderr.write(`trident: ignoring ${operation} after the store closed (shutdown race)\n`)
    }
    return true
  }

  // Fold every existing sequence into the high-water mark first, then backfill
  // the records that still lack one in createdAt/id order. Both happen once,
  // under one transaction, so a reopen never renumbers or rewinds the queue.
  database.exec('BEGIN IMMEDIATE')
  try {
    const rows = database.prepare('SELECT id, record FROM tasks ORDER BY created_at ASC, id ASC')
      .all() as Array<{ id: string; record: unknown }>
    let high = Number(selectSequenceValue.get()?.value ?? 0)
    const missing: Array<{ id: string; record: TaskRecord }> = []
    for (const row of rows) {
      if (typeof row.record !== 'string') continue
      let record: TaskRecord
      try {
        const parsed: unknown = JSON.parse(row.record)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
        record = parsed as TaskRecord
      } catch {
        continue
      }
      if (record.enqueueSeq === undefined) {
        missing.push({ id: row.id, record })
      } else {
        high = Math.max(high, record.enqueueSeq)
      }
    }
    const rewriteRecord = database.prepare('UPDATE tasks SET record = ? WHERE id = ?')
    for (const entry of missing) {
      high += 1
      rewriteRecord.run(JSON.stringify({ ...entry.record, enqueueSeq: high }), entry.id)
    }
    updateSequenceValue.run(high)
    database.exec('COMMIT')
  } catch (error) {
    try {
      database.exec('ROLLBACK')
    } catch {
      // Preserve the backfill's original failure.
    }
    throw TridentError.from(error)
  }

  const runTransaction = <T>(operation: () => T): T => {
    if (transactionDepth === 0) {
      database.exec('BEGIN IMMEDIATE')
      transactionDepth = 1
      try {
        const value = operation()
        if (isThenable(value)) {
          throw new TridentError('bad_request', '事务回调不能返回 Promise 或 thenable，其结果无法同步提交')
        }
        database.exec('COMMIT')
        return value
      } catch (error) {
        try {
          database.exec('ROLLBACK')
        } catch {
          // Preserve the transaction's original failure.
        }
        throw TridentError.from(error)
      } finally {
        transactionDepth = 0
      }
    }
    transactionDepth += 1
    const savepoint = `trident_sp_${transactionDepth}`
    database.exec(`SAVEPOINT ${savepoint}`)
    try {
      const value = operation()
      if (isThenable(value)) {
        throw new TridentError('bad_request', '事务回调不能返回 Promise 或 thenable，其结果无法同步提交')
      }
      database.exec(`RELEASE ${savepoint}`)
      return value
    } catch (error) {
      try {
        database.exec(`ROLLBACK TO ${savepoint}`)
        database.exec(`RELEASE ${savepoint}`)
      } catch {
        // Preserve the transaction's original failure.
      }
      throw TridentError.from(error)
    } finally {
      transactionDepth -= 1
    }
  }

  // After close the callback is not run at all: a transaction cannot promise a
  // result it never computed, so the honest answer is `undefined`, not a fake `T`.
  const transaction = <T>(operation: () => T): T | undefined => {
    if (afterClose('runTaskTransaction')) return undefined
    return runTransaction(operation)
  }

  const nextSequenceInner = (): number => {
    const next = Number(selectSequenceValue.get()?.value ?? 0) + 1
    updateSequenceValue.run(next)
    return next
  }

  const get = (id: string): TaskRecord | null => {
    if (closed) return null
    const row = selectTask.get(id)
    return row ? parseRecord(row) : null
  }

  const steps = (taskId: string): TaskStep[] => {
    if (closed) return []
    return selectSteps.all(taskId)
      .map(parseStep)
      .filter((step): step is TaskStep => step !== null)
  }

  const appendStepInner = (taskId: string, step: Omit<TaskStep, 'seq'>): TaskStep => {
    const row = nextStepSequence.get(taskId)
    const stored: TaskStep = { ...step, seq: Number(row?.max_seq ?? 0) + 1 }
    insertStep.run(taskId, stored.seq, JSON.stringify(stored))
    return stored
  }

  return {
    quotaHolds() {
      if (closed) return []
      return database.prepare('SELECT record FROM quota_holds ORDER BY agent_id, model').all()
        .map((row) => readHold(row.record))
    },
    lastQuotaHold(agentId, model = null) {
      if (closed) return null
      const row = database.prepare('SELECT record FROM quota_hold_history WHERE agent_id = ? AND model = ?')
        .get(agentId, normalizeQuotaModel(model) ?? '')
      return row ? readHold(row.record) : null
    },
    putQuotaHold(hold) {
      if (afterClose('putQuotaHold')) return hold
      return runTransaction(() => {
        const model = normalizeQuotaModel(hold.model)
        const row = database.prepare('SELECT record FROM quota_holds WHERE agent_id = ? AND model = ?').get(hold.agentId, model ?? '')
        const previous = row ? readHold(row.record) : null
        const merged = { ...hold, model, until: Math.max(hold.until, previous?.until ?? hold.until) }
        const record = JSON.stringify(merged)
        database.prepare('INSERT OR REPLACE INTO quota_holds VALUES (?, ?, ?)').run(hold.agentId, model ?? '', record)
        database.prepare('INSERT OR REPLACE INTO quota_hold_history VALUES (?, ?, ?)').run(hold.agentId, model ?? '', record)
        return merged
      })
    },
    clearQuotaHold(agentId, endedAt = Date.now(), model) {
      if (afterClose('clearQuotaHold')) return
      runTransaction(() => {
        const rows = model === undefined
          ? database.prepare('SELECT record FROM quota_holds WHERE agent_id = ?').all(agentId)
          : database.prepare('SELECT record FROM quota_holds WHERE agent_id = ? AND model = ?').all(agentId, normalizeQuotaModel(model) ?? '')
        for (const row of rows) {
          const previous = readHold(row.record)
          // Early recovery/manual clearance ends this key's six-hour strike window too.
          database.prepare('INSERT OR REPLACE INTO quota_hold_history VALUES (?, ?, ?)')
            .run(agentId, previous.model ?? '', JSON.stringify({ ...previous, until: Math.min(previous.until, endedAt) }))
          database.prepare('DELETE FROM quota_holds WHERE agent_id = ? AND model = ?').run(agentId, previous.model ?? '')
        }
      })
    },
    putCleanup(cleanup) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => {
        const row = database.prepare('SELECT record FROM task_cleanups WHERE task_id = ?').get(cleanup.taskId)
        const previous = row ? JSON.parse(String(row.record)) as TaskCleanup : null
        if (previous) {
          const { phase: _before, ...before } = previous
          const { phase: _after, ...after } = cleanup
          if (JSON.stringify(before) !== JSON.stringify(after)) throw new TridentError('conflict', '清理日志的任务、补丁和决定不能更改。')
          if (previous.phase === 'removed') return
        }
        database.prepare('INSERT OR REPLACE INTO task_cleanups VALUES (?, ?)').run(cleanup.taskId, JSON.stringify(cleanup))
      })
    },
    cleanups() {
      if (closed) return []
      try {
        return database.prepare('SELECT record FROM task_cleanups ORDER BY task_id').all()
          .map((row) => JSON.parse(String(row.record)) as TaskCleanup)
      } catch (error) { throw TridentError.from(error) }
    },
    removeCleanup(taskId) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('DELETE FROM task_cleanups WHERE task_id = ?').run(taskId))
    },
    putBatch(batch) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => {
        const record = JSON.stringify(batch)
        const existing = database.prepare('SELECT record FROM task_batches WHERE ref = ?').get(batch.snapshot.ref)
        if (existing && existing.record !== record) throw new TridentError('conflict', '已发布的批次快照及其 owner 不能更改。')
        database.prepare('INSERT OR IGNORE INTO task_batches VALUES (?, ?)').run(batch.snapshot.ref, record)
      })
    },
    batches() {
      if (closed) return []
      try {
        return database.prepare('SELECT record FROM task_batches ORDER BY ref').all()
          .map((row) => JSON.parse(String(row.record)) as TaskBatch)
      } catch (error) { throw TridentError.from(error) }
    },
    removeBatch(ref) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('DELETE FROM task_batches WHERE ref = ?').run(ref))
    },
    putRebaseJournal(journal) {
      if (afterClose('putRebaseJournal')) return
      runTransaction(() => {
        const row = database.prepare('SELECT record FROM rebase_journals WHERE task_id = ? AND decision_seq = ?')
          .get(journal.taskId, journal.decisionSeq)
        const previous = row ? JSON.parse(String(row.record)) as RebaseJournal : null
        if (previous) {
          if (previous.phase !== 'intent') return
          const { phase: _old, ...before } = previous
          const { phase: _new, ...after } = journal
          if (Object.entries(before).some(([key, value]) => value !== after[key as keyof typeof after])) {
            throw new TridentError('conflict', '重建日志的决定内容不能更改。')
          }
        }
        database.prepare('INSERT OR REPLACE INTO rebase_journals VALUES (?, ?, ?)')
          .run(journal.taskId, journal.decisionSeq, JSON.stringify(journal))
      })
    },
    rebaseJournals(taskId) {
      if (closed) return []
      const query = 'SELECT record FROM rebase_journals'
        + (taskId === undefined ? '' : ' WHERE task_id = ?') + ' ORDER BY decision_seq, task_id'
      return database.prepare(query).all(...(taskId === undefined ? [] : [taskId]))
        .map((row) => JSON.parse(String(row.record)) as RebaseJournal)
    },
    putJournal(journal) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('INSERT OR REPLACE INTO acceptance_journals VALUES (?, ?)').run(journal.taskId, JSON.stringify(journal)))
    },
    journals() {
      if (closed) return []
      try {
        return database.prepare('SELECT record FROM acceptance_journals ORDER BY task_id').all()
          .map((row) => JSON.parse(String(row.record)) as AcceptanceJournal)
      } catch (error) { throw TridentError.from(error) }
    },
    removeJournal(taskId) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('DELETE FROM acceptance_journals WHERE task_id = ?').run(taskId))
    },
    dispatchSequence(taskId, phase) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      return runTransaction(() => {
        const row = database.prepare('SELECT phase, seq FROM task_dispatch WHERE task_id = ?').get(taskId)
        if (row?.phase === phase) return Number(row.seq)
        const seq = nextSequenceInner()
        database.prepare('INSERT OR REPLACE INTO task_dispatch VALUES (?, ?, ?)').run(taskId, phase, seq)
        return seq
      })
    },
    clearDispatch(taskId) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('DELETE FROM task_dispatch WHERE task_id = ?').run(taskId))
    },
    reserveTokens(agentId, day, limit, used) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      return runTransaction(() => {
        const row = database.prepare('SELECT spent, reserved FROM task_token_reservations WHERE agent_id = ? AND day = ?').get(agentId, day)
        const spent = Math.max(used, Number(row?.spent ?? 0))
        if (Number(row?.reserved ?? 0) > 0 || spent >= limit) return false
        database.prepare('INSERT OR REPLACE INTO task_token_reservations VALUES (?, ?, ?, ?)').run(agentId, day, spent, limit - spent)
        return true
      })
    },
    finishTokens(agentId, day, used) {
      if (closed) throw new TridentError('cancelled', '任务存储已关闭。')
      runTransaction(() => database.prepare('UPDATE task_token_reservations SET spent = spent + ?, reserved = 0 WHERE agent_id = ? AND day = ?').run(used, agentId, day))
    },
    create(task) {
      if (afterClose('createTask')) return task
      insertTask.run(
        task.id,
        task.project,
        task.status,
        task.assignee,
        task.createdBy,
        task.createdAt,
        task.updatedAt,
        task.parentTaskId ?? null,
        JSON.stringify(normalizeTask(task)),
      )
      return task
    },
    transaction,
    nextSequence() {
      if (afterClose('allocateSequence')) return 0
      return transactionDepth > 0 ? nextSequenceInner() : runTransaction(nextSequenceInner)
    },
    get,
    detail(id) {
      const task = get(id)
      if (!task) return null
      const detail: TaskDetail = { ...task, steps: steps(id) }
      if (task.mode === 'lead') {
        detail.subtasks = selectSubtasks.all(id)
          .map(parseRecord)
          .filter((child): child is TaskRecord => child !== null)
      }
      return detail
    },
    list(filter = {}) {
      if (closed) return []
      if (filter.status?.length === 0) return []
      const clauses: string[] = []
      const values: (string | number)[] = []
      if (filter.project !== undefined) {
        clauses.push('project = ?')
        values.push(filter.project)
      }
      if (filter.status !== undefined) {
        clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`)
        values.push(...filter.status)
      }
      if (filter.assignee !== undefined) {
        clauses.push('assignee = ?')
        values.push(filter.assignee)
      }
      if (filter.parent !== undefined) {
        if (filter.parent === null) {
          clauses.push('parent_task_id IS NULL')
        } else {
          clauses.push('parent_task_id = ?')
          values.push(filter.parent)
        }
      }
      let sql = 'SELECT record FROM tasks'
      if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`
      sql += ' ORDER BY created_at DESC, id ASC LIMIT ?'
      values.push(filter.limit ?? 100)
      return database.prepare(sql).all(...values)
        .map(parseRecord)
        .filter((task): task is TaskRecord => task !== null)
    },
    update(task) {
      if (afterClose('updateTask')) return task
      if (!taskExists.get(task.id)) {
        throw new TridentError('task_not_found', `任务不存在：${task.id}`)
      }
      updateTask.run(
        task.project,
        task.status,
        task.assignee,
        task.createdBy,
        task.createdAt,
        task.updatedAt,
        task.parentTaskId ?? null,
        JSON.stringify(normalizeTask(task)),
        task.id,
      )
      return task
    },
    appendStep(taskId, step) {
      if (afterClose('appendTaskStep')) return { ...step, seq: 0 }
      return runTransaction(() => appendStepInner(taskId, step))
    },
    updateStep(taskId, step) {
      if (afterClose('updateTaskStep')) return step
      replaceStep.run(JSON.stringify(step), taskId, step.seq)
      return step
    },
    steps,
    countAssigned(assignee, since) {
      if (closed) return 0
      const row = countTasks.get(assignee, since)
      return Number(row?.count ?? 0)
    },
    close() {
      if (closed) return
      closed = true
      database.close()
    },
  }
}
