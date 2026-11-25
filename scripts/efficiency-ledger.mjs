#!/usr/bin/env node
// Efficiency ledger: a read-only report over the hub's task store, the Codex rollout files of
// the task sessions and, optionally, the local Claude Code logs. It never writes anywhere and
// prints only numbers, dates, task ids/titles and project paths — never conversation text.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const USAGE = '用法：node scripts/efficiency-ledger.mjs [--db <路径>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--project <路径>] [--top N] [--json] [--no-claude] [--claude-dir <目录>] [--codex-home <目录>]'
const STATUS_ORDER = ['accepted', 'rejected', 'cancelled', 'awaiting_acceptance', 'needs_attention', 'waiting', 'reviewing', 'gating', 'implementing', 'preparing', 'queued']
const DECISION_WAIT_STATUSES = new Set(['awaiting_acceptance', 'needs_attention'])
/** Enough of a rollout file's end to hold its last `token_count` event; the whole file is read only when it is not there. */
const ROLLOUT_TAIL_BYTES = 1 << 20
const ROLLOUT_NAME = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/
const TASK_TOOL = /trident_task_(assign|status|report|diff|decide)$/
const TASK_ID = /tsk_[0-9a-f]{12}/
const TASK_ID_EXACT = /^tsk_[0-9a-f]{12}$/
const GATE_REASON_LABELS = {
  scope: '改动越界',
  protected: '改了受保护文件',
  subtasks: '子任务未收尾',
  error: '闸门本身出错',
  other: '其他',
}

/** Parses the command line; throws with the usage line on anything it does not know. */
export function parseArgs(argv) {
  const options = {
    db: null, since: null, until: null, project: null, top: 10, json: false,
    claude: true, claudeDir: null, codexHome: null, help: false,
  }
  const flags = {
    '--json': () => { options.json = true },
    '--no-claude': () => { options.claude = false },
    '--help': () => { options.help = true },
    '-h': () => { options.help = true },
  }
  const valued = {
    '--db': (text) => { options.db = resolve(text) },
    '--since': (text) => { options.since = parseDay(text, '--since', 0) },
    '--until': (text) => { options.until = parseDay(text, '--until', 1) },
    '--project': (text) => { options.project = resolve(text) },
    '--claude-dir': (text) => { options.claudeDir = resolve(text) },
    '--codex-home': (text) => { options.codexHome = resolve(text) },
    '--top': (text) => {
      const top = Number(text)
      if (!Number.isInteger(top) || top <= 0) throw new Error(`--top 要正整数，收到 ${text}\n${USAGE}`)
      options.top = top
    },
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (flags[arg]) {
      flags[arg]()
    } else if (valued[arg]) {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} 需要一个值\n${USAGE}`)
      valued[arg](next)
      index += 1
    } else {
      throw new Error(`不认识的参数 ${arg}\n${USAGE}`)
    }
  }
  if (options.since !== null && options.until !== null && options.until <= options.since) {
    throw new Error(`--until 要晚于 --since\n${USAGE}`)
  }
  return options
}

/** Local midnight of `YYYY-MM-DD` plus `offsetDays`, so `--until` includes the whole day it names. */
function parseDay(text, flag, offsetDays) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null
  if (!date || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) {
    throw new Error(`${flag} 要 YYYY-MM-DD 格式的日期，收到 ${text}\n${USAGE}`)
  }
  date.setDate(date.getDate() + offsetDays)
  return date.getTime()
}

/** `YYYY-MM-DD` in the machine's time zone. */
export function localDay(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function dayStart(ms) {
  const date = new Date(ms)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Median of a list of numbers; null for an empty list. */
export function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const clamp = (ms) => (Number.isFinite(ms) && ms > 0 ? ms : 0)
const parseJson = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Reads tasks, steps, task sessions and their `usage` events from the hub database, opened read-only. */
export function loadStore(dbPath) {
  if (!existsSync(dbPath)) throw new Error(`找不到任务库：${dbPath}`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tasks = db.prepare('SELECT record FROM tasks').all()
      .map((row) => parseJson(row.record))
      .filter((record) => record && typeof record.id === 'string')
    const steps = new Map()
    for (const row of db.prepare('SELECT task_id, seq, step FROM task_steps ORDER BY task_id, seq').all()) {
      const step = parseJson(row.step)
      if (!step) continue
      if (!steps.has(row.task_id)) steps.set(row.task_id, [])
      steps.get(row.task_id).push({ ...step, seq: row.seq })
    }
    const sessions = new Map()
    for (const row of db.prepare("SELECT * FROM sessions WHERE tags LIKE '%task:%'").all()) {
      const tags = parseJson(row.tags)
      const taskTag = Array.isArray(tags) ? tags.find((tag) => typeof tag === 'string' && tag.startsWith('task:')) : null
      if (!taskTag) continue
      sessions.set(row.id, {
        id: row.id,
        taskId: taskTag.slice('task:'.length),
        agentId: row.agent_id,
        role: tags.includes('reviewer') ? 'reviewer' : 'worker',
        resumeId: row.resume_id ?? null,
        usage: [],
      })
    }
    const usageRows = db.prepare(
      "SELECT e.session_id, e.payload FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.kind = 'usage' AND s.tags LIKE '%task:%' ORDER BY e.session_id, e.seq",
    ).all()
    for (const row of usageRows) {
      const payload = parseJson(row.payload)
      if (typeof payload?.used !== 'number' || !Number.isFinite(payload.used)) continue
      const cached = typeof payload.cached === 'number' && Number.isFinite(payload.cached) ? payload.cached : undefined
      sessions.get(row.session_id)?.usage.push(cached === undefined ? payload.used : { used: payload.used, cached })
    }
    return { tasks, steps, sessions: [...sessions.values()] }
  } finally {
    db.close()
  }
}

/** Maps Codex thread ids to their rollout files under `sessions/` and `archived_sessions/`. */
export function indexRollouts(codexHome) {
  const index = new Map()
  for (const root of [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]) {
    let entries
    try {
      entries = readdirSync(root, { recursive: true, withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const match = entry.isFile() ? ROLLOUT_NAME.exec(entry.name) : null
      if (match && !index.has(match[1])) index.set(match[1], join(entry.parentPath, entry.name))
    }
  }
  return index
}

/** The thread's lifetime totals from the last `token_count` event of a rollout file, or null when unreadable. */
export function readRolloutTotals(path) {
  try {
    // Codex compresses archived rollouts with zstd; a Node without `zstdDecompressSync` cannot read them.
    if (path.endsWith('.zst')) {
      return typeof zlib.zstdDecompressSync === 'function'
        ? lastTokenTotals(zlib.zstdDecompressSync(readFileSync(path)).toString('utf8'))
        : null
    }
    const fd = openSync(path, 'r')
    let text
    let whole
    try {
      const size = fstatSync(fd).size
      const length = Math.min(size, ROLLOUT_TAIL_BYTES)
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, size - length)
      text = buffer.toString('utf8')
      whole = length === size
    } finally {
      closeSync(fd)
    }
    const found = lastTokenTotals(text)
    if (found || whole) return found
    return lastTokenTotals(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function lastTokenTotals(text) {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"total_token_usage"')) continue
    const usage = parseJson(lines[index])?.payload?.info?.total_token_usage
    if (!usage || typeof usage.input_tokens !== 'number') continue
    const input = usage.input_tokens
    const cached = typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : 0
    const output = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
    const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : input + output
    return { input, cached, output, total }
  }
  return null
}

/** One session's tokens: what the hub recorded, the corrected total, and how much of it is known to be cache re-reads. */
export function sessionTokens(agentId, values, rollout) {
  const events = values.map((value) => (typeof value === 'number' ? { used: value } : value))
  const recorded = events.reduce((sum, event) => sum + event.used, 0)
  if (agentId !== 'codex') return { recorded, tokens: recorded, cached: 0, unknownSplit: recorded, source: 'events' }
  // Until b2fca01 the hub stored Codex's running thread totals; since then each event is the
  // turn's own consumption and carries `cached`. Running totals: a drop means the session moved
  // to a new thread, so each run of rising reports is one thread and its last report is its total.
  const threads = []
  let previous = 0
  let perTurn = 0
  let perTurnCached = 0
  for (const event of events) {
    if (event.cached !== undefined) {
      perTurn += event.used
      perTurnCached += event.cached
    } else {
      if (threads.length === 0 || event.used < previous) threads.push(event.used)
      else threads[threads.length - 1] = event.used
      previous = event.used
    }
  }
  const last = threads.pop() ?? 0
  const earlier = threads.reduce((sum, value) => sum + value, 0)
  // The rollout file belongs to the session's current thread; one smaller than what that thread reported is not it.
  if (rollout && rollout.total >= last + perTurn) {
    return { recorded, tokens: earlier + rollout.total, cached: rollout.cached, unknownSplit: earlier, source: 'rollout' }
  }
  return {
    recorded,
    tokens: earlier + last + perTurn,
    cached: perTurnCached,
    unknownSplit: earlier + last,
    source: threads.length === 0 && last === 0 ? 'events' : 'events-delta',
  }
}

/** Reason keys of one failed gate step, each counted once per gate. */
export function gateFailureReasons(step) {
  if (step.status !== 'failed') return []
  const gate = step.gate
  if (!gate) return ['error']
  const reasons = new Set()
  for (const finding of gate.findings ?? []) {
    if (finding.severity !== 'error') continue
    if (finding.source === 'command') {
      const command = (gate.commands ?? []).find((entry) => entry.id === finding.id)
      reasons.add(`command:${finding.id}${command?.timedOut ? ':timeout' : ''}`)
    } else if (finding.source === 'rule') {
      reasons.add(finding.id === 'subtasks' ? 'subtasks' : `rule:${finding.id}`)
    } else if (finding.source === 'scope' || finding.source === 'protected') {
      reasons.add(finding.source)
    }
  }
  if (reasons.size === 0) reasons.add('other')
  return [...reasons]
}

/** Chinese label of a gate failure reason key. */
export function gateReasonLabel(key) {
  if (GATE_REASON_LABELS[key]) return GATE_REASON_LABELS[key]
  const [kind, id, timeout] = key.split(':')
  if (kind === 'command') return `命令 ${id}${timeout ? '（超时）' : ''} 失败`
  if (kind === 'rule') return `规则 ${id}`
  return key
}

/** Whether a step left its task waiting for a decision, by the lifecycle table of §6.3. */
function leftWaiting(step, record, { peerReviews, failedGates }) {
  // A decision that took effect queued the task (revise) or ended it; one that failed changed nothing.
  if (step.kind === 'decision') return step.status !== 'passed'
  if (step.status === 'failed' && step.kind === 'gate') return failedGates > (record.limits?.maxRepairs ?? 2)
  if (step.status === 'failed' || step.status === 'cancelled') return true
  if (step.kind === 'gate') return step.status === 'passed' && record.reviewer == null
  if (step.kind !== 'review') return false
  if (step.review?.verdict === 'approve') return (step.stage ?? 'peer') === 'final' || record.finalReviewer == null
  return step.review?.verdict === 'request_changes' && peerReviews >= (record.limits?.maxReviewRounds ?? 2)
}

/** Where a task's wall-clock time went: steps, gate queueing, waiting for decisions, and the rest. */
export function timeSplit(record, steps, now) {
  const end = record.endedAt ?? now
  const split = {
    wallMs: clamp(end - record.createdAt), prepareMs: 0, workerMs: 0, reviewMs: 0,
    gateQueueMs: 0, gateRunMs: 0, decisionMs: 0, decisionWaitMs: 0, otherMs: 0,
  }
  // A task's steps run one after another. A cancel overlaps the turn it stops, so each step
  // counts only from where the previous one ended, and the parts never add up past the wall clock.
  let lastEnd = record.createdAt
  let last = null
  let cycle = null
  let peerReviews = 0
  let failedGates = 0
  let stopped = false
  for (const step of [...steps].sort((a, b) => a.seq - b.seq)) {
    if (step.cycle !== cycle) {
      cycle = step.cycle
      peerReviews = 0
      failedGates = 0
    }
    const start = Math.max(step.startedAt, lastEnd)
    const stepEnd = Math.min(Math.max(step.endedAt ?? end, start), end)
    const span = clamp(stepEnd - start)
    if (step.kind === 'prepare') split.prepareMs += span
    else if (step.kind === 'implement') split.workerMs += span
    else if (step.kind === 'review') split.reviewMs += span
    else if (step.kind === 'gate') {
      const gate = step.gate
      if (gate && Number.isFinite(gate.startedAt) && Number.isFinite(gate.endedAt)) {
        const runStart = Math.min(Math.max(gate.startedAt, start), stepEnd)
        split.gateQueueMs += clamp(runStart - start)
        split.gateRunMs += clamp(Math.min(gate.endedAt, stepEnd) - runStart)
      } else {
        // No result means the gate never ran to the end: cancelled in line, or the hub stopped.
        split.gateQueueMs += span
      }
    } else if (step.kind === 'decision') {
      // Accept, revise and reject are only valid while the task waits for a decision; a cancel
      // can come at any time, so before one the gap counts only if the previous step stopped it.
      const action = step.decision?.action
      if (last !== null && (action === 'accept' || action === 'revise' || action === 'reject' || stopped)) {
        split.decisionWaitMs += clamp(start - lastEnd)
      }
      split.decisionMs += span
    }
    if (step.kind === 'review' && (step.stage ?? 'peer') === 'peer') peerReviews += 1
    if (step.kind === 'review') failedGates = 0
    if (step.kind === 'gate' && step.status === 'failed') failedGates += 1
    stopped = leftWaiting(step, record, { peerReviews, failedGates })
    lastEnd = Math.max(lastEnd, stepEnd)
    last = step
  }
  if (record.endedAt == null && DECISION_WAIT_STATUSES.has(record.status) && last !== null) {
    split.decisionWaitMs += clamp(end - lastEnd)
  }
  const covered = split.prepareMs + split.workerMs + split.reviewMs + split.gateQueueMs
    + split.gateRunMs + split.decisionMs + split.decisionWaitMs
  split.otherMs = clamp(split.wallMs - covered)
  return split
}

const emptyTokens = () => ({ tasks: 0, recordedTokens: 0, tokens: 0, cached: 0, unknownSplit: 0, turns: 0 })

function addTokens(target, row) {
  target.tasks += 1
  target.recordedTokens += row.recordedTokens
  target.tokens += row.tokens
  target.cached += row.cached
  target.unknownSplit += row.unknownSplit
  target.turns += row.turns
}

/** Per-task metrics from its record, steps and session token figures. */
export function summarizeTask(record, steps, sessions, now) {
  const implement = steps.filter((step) => step.kind === 'implement')
  const gates = steps.filter((step) => step.kind === 'gate')
  const reviews = steps.filter((step) => step.kind === 'review')
  const verdict = (value) => reviews.filter((step) => step.review?.verdict === value).length
  const recordedTokens = record.usage?.tokens ?? 0
  let tokens = 0
  let cached = 0
  let unknownSplit = 0
  const sources = new Set()
  for (const session of sessions) {
    tokens += session.tokens
    cached += session.cached
    unknownSplit += session.unknownSplit
    sources.add(session.source)
  }
  if (sessions.length === 0 && recordedTokens > 0) {
    tokens = recordedTokens
    unknownSplit = recordedTokens
    sources.add('record')
  }
  return {
    id: record.id,
    title: record.title ?? '',
    status: record.status,
    assignee: record.assignee,
    reviewer: record.reviewer ?? null,
    createdBy: record.createdBy ?? null,
    mode: record.mode ?? 'solo',
    parentTaskId: record.parentTaskId ?? null,
    createdAt: record.createdAt,
    endedAt: record.endedAt ?? null,
    attention: record.attention?.reason ?? null,
    cycles: record.cycle ?? 1,
    attempts: implement.length,
    reviewRounds: reviews.filter((step) => (step.stage ?? 'peer') === 'peer').length,
    reviews: { approve: verdict('approve'), requestChanges: verdict('request_changes'), total: reviews.length },
    gates: {
      passed: gates.filter((step) => step.status === 'passed').length,
      failed: gates.filter((step) => step.status === 'failed').length,
      total: gates.length,
    },
    gateFailures: gates.flatMap(gateFailureReasons),
    durations: timeSplit(record, steps, now),
    turns: record.usage?.turns ?? 0,
    recordedTokens,
    tokens,
    cached,
    unknownSplit,
    tokenSources: [...sources].sort(),
  }
}

function listJsonl(dir) {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
  } catch {
    return []
  }
}

function toolResultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

const insideRoot = (path, root) => path === root || path.startsWith(`${root}/`)

/** Assistant messages from Claude Code logs, one per message id, keeping counts and task ids but never any text. */
export function scanClaudeLogs(dir, { since = null, until = null, projectRoots = [] } = {}) {
  // The log repeats a message once per content block, each line carrying the same usage.
  const messages = new Map()
  const assignCalls = new Map()
  for (const file of listJsonl(dir)) {
    const projectDir = relative(dir, file).split(sep)[0]
    const subagentFile = file.includes(`${sep}subagents${sep}`)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const maybeAssistant = line.includes('"usage"')
      const maybeResult = line.includes('"tool_result"')
      if (!maybeAssistant && !maybeResult) continue
      const entry = parseJson(line)
      if (!entry) continue
      if (entry.type === 'assistant' && entry.message?.usage) {
        const message = entry.message
        if (message.model === '<synthetic>') continue
        const at = Date.parse(entry.timestamp)
        if (!Number.isFinite(at) || (since !== null && at < since) || (until !== null && at >= until)) continue
        const idKey = `${message.id ?? ''}|${entry.requestId ?? ''}`
        const key = idKey !== '|' ? idKey : entry.uuid ?? `${file}:${messages.size}`
        let record = messages.get(key)
        if (!record) {
          const cwd = typeof entry.cwd === 'string' ? entry.cwd : ''
          const root = projectRoots.find((candidate) => insideRoot(cwd, candidate)) ?? null
          record = {
            at,
            model: typeof message.model === 'string' ? message.model : 'unknown',
            projectDir,
            scope: root === null ? 'other' : 'trident',
            role: root !== null && cwd.startsWith(`${root}/.trident/worktrees/`)
              ? 'hub-worker'
              : entry.isSidechain === true || subagentFile ? 'subagent' : 'main',
            input: 0, cacheWrite: 0, cacheRead: 0, output: 0,
            taskIds: new Set(),
          }
          messages.set(key, record)
        }
        const usage = message.usage
        record.input = Math.max(record.input, usage.input_tokens ?? 0)
        record.cacheWrite = Math.max(record.cacheWrite, usage.cache_creation_input_tokens ?? 0)
        record.cacheRead = Math.max(record.cacheRead, usage.cache_read_input_tokens ?? 0)
        record.output = Math.max(record.output, usage.output_tokens ?? 0)
        for (const block of Array.isArray(message.content) ? message.content : []) {
          if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue
          const tool = TASK_TOOL.exec(block.name)
          if (!tool) continue
          if (tool[1] === 'assign') {
            if (typeof block.id === 'string') assignCalls.set(block.id, record)
          } else if (typeof block.input?.taskId === 'string' && TASK_ID_EXACT.test(block.input.taskId)) {
            record.taskIds.add(block.input.taskId)
          }
        }
      } else if (entry.type === 'user' && Array.isArray(entry.message?.content)) {
        for (const block of entry.message.content) {
          if (block?.type !== 'tool_result') continue
          const record = assignCalls.get(block.tool_use_id)
          const id = record ? TASK_ID.exec(toolResultText(block.content)) : null
          if (id) record.taskIds.add(id[0])
        }
      }
    }
  }
  return [...messages.values()]
}

const emptyClaude = () => ({ messages: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })

function addClaude(target, message, share = 1) {
  target.messages += share
  target.input += message.input * share
  target.cacheWrite += message.cacheWrite * share
  target.cacheRead += message.cacheRead * share
  target.output += message.output * share
}

const sumClaude = (rows) => rows.reduce((sum, row) => {
  for (const key of Object.keys(sum)) sum[key] += row[key]
  return sum
}, emptyClaude())

/** Rolls Claude messages up by scope and role, by day for the CEO side, and onto the selected tasks they managed. */
export function summarizeClaude(messages, tasks, now) {
  const windows = tasks.map((task) => [task.createdAt, task.endedAt ?? now])
  const selected = new Set(tasks.map((task) => task.id))
  const byScopeRole = {}
  const byDay = new Map()
  const byTask = new Map()
  const otherModels = { ...emptyClaude(), models: {} }
  for (const message of messages) {
    if (!message.model.startsWith('claude-')) {
      addClaude(otherModels, message)
      otherModels.models[message.model] = (otherModels.models[message.model] ?? 0) + 1
      continue
    }
    const group = `${message.scope}/${message.role}`
    byScopeRole[group] ??= emptyClaude()
    addClaude(byScopeRole[group], message)
    if (message.scope !== 'trident' || message.role === 'hub-worker') continue
    const day = localDay(message.at)
    if (!byDay.has(day)) byDay.set(day, { day, ...emptyClaude(), inTaskWindow: emptyClaude() })
    const row = byDay.get(day)
    addClaude(row, message)
    if (windows.some(([start, end]) => message.at >= start && message.at <= end)) addClaude(row.inTaskWindow, message)
    if (message.taskIds.size > 0) {
      // A call naming several tasks is split evenly; the shares of tasks outside the selection are dropped.
      const share = 1 / message.taskIds.size
      for (const taskId of message.taskIds) {
        if (!selected.has(taskId)) continue
        if (!byTask.has(taskId)) byTask.set(taskId, emptyClaude())
        addClaude(byTask.get(taskId), message, share)
      }
    }
  }
  return {
    byScopeRole,
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    byTask: Object.fromEntries([...byTask.entries()].sort(([a], [b]) => a.localeCompare(b))),
    otherModels,
  }
}

/** Builds the whole ledger as plain data; `--json` prints exactly this. */
export function buildLedger(options, { now = Date.now() } = {}) {
  const dataDir = process.env.TRIDENT_DATA_DIR ?? join(homedir(), '.trident')
  const dbPath = options.db ?? join(dataDir, 'trident.db')
  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const store = loadStore(dbPath)
  const records = store.tasks.filter((record) => (
    (options.since === null || record.createdAt >= options.since)
    && (options.until === null || record.createdAt < options.until)
    && (options.project === null || record.project === options.project)
  ))
  const selected = new Set(records.map((record) => record.id))

  const rollouts = indexRollouts(codexHome)
  const sessionsByTask = new Map()
  const accounting = {}
  for (const session of store.sessions) {
    if (!selected.has(session.taskId)) continue
    const rolloutPath = session.agentId === 'codex' && session.resumeId ? rollouts.get(session.resumeId) : undefined
    const totals = sessionTokens(session.agentId, session.usage, rolloutPath ? readRolloutTotals(rolloutPath) : null)
    if (!sessionsByTask.has(session.taskId)) sessionsByTask.set(session.taskId, [])
    sessionsByTask.get(session.taskId).push(totals)
    accounting[session.agentId] ??= { sessions: 0, recorded: 0, tokens: 0, cached: 0, sources: {} }
    const row = accounting[session.agentId]
    row.sessions += 1
    row.recorded += totals.recorded
    row.tokens += totals.tokens
    row.cached += totals.cached
    row.sources[totals.source] = (row.sources[totals.source] ?? 0) + 1
  }

  const tasks = records
    .map((record) => summarizeTask(record, store.steps.get(record.id) ?? [], sessionsByTask.get(record.id) ?? [], now))
    .sort((a, b) => a.createdAt - b.createdAt)

  const byStatus = {}
  const byAssignee = {}
  const durations = timeSplit({ createdAt: 0, endedAt: 0, status: 'accepted' }, [], 0)
  const gateReasons = {}
  const gatesByDay = new Map()
  const reviews = { total: 0, approve: 0, requestChanges: 0 }
  for (const task of tasks) {
    addTokens(byStatus[task.status] ??= emptyTokens(), task)
    addTokens(byAssignee[task.assignee] ??= emptyTokens(), task)
    for (const key of Object.keys(durations)) durations[key] += task.durations[key]
    for (const reason of task.gateFailures) gateReasons[reason] = (gateReasons[reason] ?? 0) + 1
    reviews.total += task.reviews.total
    reviews.approve += task.reviews.approve
    reviews.requestChanges += task.reviews.requestChanges
    for (const step of store.steps.get(task.id) ?? []) {
      if (step.kind !== 'gate' || (step.status !== 'passed' && step.status !== 'failed')) continue
      const day = localDay(step.startedAt)
      if (!gatesByDay.has(day)) gatesByDay.set(day, { day, passed: 0, failed: 0 })
      gatesByDay.get(day)[step.status] += 1
    }
  }

  for (const [status, row] of Object.entries(byStatus)) {
    const group = tasks.filter((task) => task.status === status)
    row.medianWallMs = median(group.map((task) => task.durations.wallMs))
    row.medianActiveMs = median(group.map((task) => task.durations.wallMs - task.durations.decisionWaitMs))
  }

  let claude = null
  if (options.claude) {
    const claudeDir = options.claudeDir ?? join(homedir(), '.claude', 'projects')
    const projectRoots = options.project !== null
      ? [options.project]
      : [...new Set(records.map((record) => record.project).filter((root) => typeof root === 'string'))]
    // Without --since, the logs are read from the day of the first task: days before Trident ran say nothing about it.
    const since = options.since ?? (tasks.length > 0 ? dayStart(tasks[0].createdAt) : null)
    const messages = scanClaudeLogs(claudeDir, { since, until: options.until, projectRoots })
    claude = { dir: claudeDir, since, projectRoots, ...summarizeClaude(messages, tasks, now) }
    for (const task of tasks) task.ceo = claude.byTask[task.id] ?? null
  }

  const first = tasks[0]?.createdAt ?? null
  const last = tasks.length > 0 ? tasks[tasks.length - 1].createdAt : null
  return {
    generatedAt: now,
    db: dbPath,
    codexHome,
    filters: { since: options.since, until: options.until, project: options.project },
    range: { first, last },
    totals: tasks.reduce((sum, task) => (addTokens(sum, task), sum), emptyTokens()),
    byStatus,
    byAssignee,
    accounting,
    durations,
    gates: {
      total: tasks.reduce((sum, task) => sum + task.gates.total, 0),
      passed: tasks.reduce((sum, task) => sum + task.gates.passed, 0),
      failed: tasks.reduce((sum, task) => sum + task.gates.failed, 0),
      reasons: gateReasons,
      byDay: [...gatesByDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    },
    reviews,
    tasks,
    claude,
    notes: NOTES,
  }
}

const NOTES = [
  'Codex 的 usage.tokens（hub 记录值）含缓存重读，不等于额度，只能比相对大小。',
  'Codex 续用同一个线程时，每轮报的是线程累计值；b2fca01 之前 hub 逐轮相加，会重复计算。所以“校正值”取 Codex 会话文件（rollout）里线程最后的 total_token_usage；找不到会话文件时，旧事件按相邻两次上报的增量估算，b2fca01 之后带 cached 字段的逐轮事件直接相加。“非缓存”= input − cached_input + output，仍不等于额度。',
  'dsh / gemini / glm 的数字来自它们报的 usage（ACP 的 usage_update 是上下文占用），hub 逐次相加，只能比相对大小。',
  'Claude 侧是估算：读本机 Claude Code 会话日志里助手消息的 usage，按消息 id 去重。cache_read（缓存读取）单列，不计入“非缓存”；非缓存 = input + cache_creation + output。它们和订阅额度怎么换算未知。claude 经 ACP 当员工时 hub 不记用量，日志里这部分归在“hub 员工”。',
  'Claude 归因：“任务时间窗内”= 消息时间落在任意一个任务从创建到结束之间；“按任务”只算点名了该任务的调度调用（assign/status/report/diff/decide），一条消息点名多个任务时平均分摊，是下限。',
  '耗时拆分是近似：等待决定 = 决定步骤开始前、上一步结束后的空档（上一步是已生效的决定时不算，比如 revise 之后在排队）；各步骤只从上一步结束处算起，取消和它打断的那一轮不重复计时；其他 = 没有步骤覆盖的时间，主要是排队等容量或时间窗。',
]

const fmtTokens = (value) => {
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}G`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(Math.round(value))
}
const fmtMinutes = (ms) => (ms / 60000).toFixed(1)
/** Shared messages are split between the tasks they name, so a count can be fractional. */
const fmtCount = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(1))
const fmtPercent = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(0)}%` : '—')
const uncached = (row) => row.tokens - row.cached - row.unknownSplit
const truncate = (text, width) => (text.length > width ? `${text.slice(0, width - 1)}…` : text)

function tokenTable(rows, totalTokens) {
  return rows.map(([name, row]) => (
    `  ${name.padEnd(20)} ${String(row.tasks).padStart(3)} 个  校正 ${fmtTokens(row.tokens).padStart(7)}（${fmtPercent(row.tokens, totalTokens).padStart(4)}）`
    + `  非缓存 ${fmtTokens(uncached(row)).padStart(6)}  hub 记录 ${fmtTokens(row.recordedTokens).padStart(7)}  轮次 ${row.turns}`
    + (row.unknownSplit > 0 ? `  拆不开 ${fmtTokens(row.unknownSplit)}` : '')
  ))
}

/** The ledger as a text report, in Chinese, ending with the fixed notes on what the numbers mean. */
export function formatLedger(ledger, { top = 10 } = {}) {
  const lines = []
  const total = ledger.totals
  const range = ledger.range.first === null ? '无任务' : `${localDay(ledger.range.first)} 到 ${localDay(ledger.range.last)}`
  lines.push(`# Trident 效率账本（${localDay(ledger.generatedAt)} 生成）`)
  lines.push(`任务库 ${ledger.db}；任务创建时间 ${range}；共 ${total.tasks} 个任务。`)
  lines.push(`token：校正 ${fmtTokens(total.tokens)}，其中非缓存 ${fmtTokens(uncached(total))}、缓存重读 ${fmtTokens(total.cached)}、拆不开的 ${fmtTokens(total.unknownSplit)}；hub 记录 ${fmtTokens(total.recordedTokens)}；轮次 ${total.turns}。`)
  lines.push('')

  lines.push('## 按收尾状态')
  const statuses = Object.entries(ledger.byStatus)
    .sort(([a], [b]) => STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b))
  lines.push(...tokenTable(statuses, total.tokens))
  lines.push(`  耗时中位数（分钟，墙钟 / 去掉等待决定）：${statuses.map(([status, row]) => `${status} ${fmtMinutes(row.medianWallMs ?? 0)} / ${fmtMinutes(row.medianActiveMs ?? 0)}`).join('；')}`)
  lines.push('')
  lines.push('## 按负责人')
  lines.push(...tokenTable(Object.entries(ledger.byAssignee).sort(([, a], [, b]) => b.tokens - a.tokens), total.tokens))
  lines.push('')

  lines.push('## 记账口径偏差（按会话的 agent）')
  for (const [agentId, row] of Object.entries(ledger.accounting).sort(([, a], [, b]) => b.recorded - a.recorded)) {
    const sources = Object.entries(row.sources).map(([source, count]) => `${source} ${count}`).join('、')
    const ratio = row.tokens > 0 ? `${(row.recorded / row.tokens).toFixed(2)} 倍` : '—'
    lines.push(`  ${agentId.padEnd(8)} 会话 ${String(row.sessions).padStart(3)}  hub 记录 ${fmtTokens(row.recorded).padStart(7)}  校正 ${fmtTokens(row.tokens).padStart(7)}  记录/校正 ${ratio}  缓存重读 ${fmtPercent(row.cached, row.tokens)}  来源：${sources}`)
  }
  lines.push('')

  const byTokens = [...ledger.tasks].sort((a, b) => b.tokens - a.tokens).slice(0, top)
  lines.push(`## token 前 ${byTokens.length} 名（按校正值）`)
  for (const task of byTokens) {
    lines.push(`  ${task.id}  ${truncate(task.title, 28)}`)
    lines.push(`    ${task.status}${task.attention ? `/${task.attention}` : ''}  ${task.assignee}  周期 ${task.cycles}  尝试 ${task.attempts}  审查 ${task.reviewRounds} 轮（要求修改 ${task.reviews.requestChanges}）  闸门 ${task.gates.passed} 过 ${task.gates.failed} 不过`)
    lines.push(`    校正 ${fmtTokens(task.tokens)}（${fmtPercent(task.tokens, total.tokens)}）  非缓存 ${fmtTokens(uncached(task))}  hub 记录 ${fmtTokens(task.recordedTokens)}  总耗时 ${fmtMinutes(task.durations.wallMs)} 分钟${task.ceo ? `  CEO 调度 ${fmtCount(task.ceo.messages)} 条消息、输出 ${fmtTokens(task.ceo.output)}` : ''}`)
  }
  lines.push('')

  const d = ledger.durations
  lines.push('## 耗时拆分（所有任务合计，分钟）')
  lines.push(`  墙钟 ${fmtMinutes(d.wallMs)}：执行者 ${fmtMinutes(d.workerMs)}（${fmtPercent(d.workerMs, d.wallMs)}）、审查 ${fmtMinutes(d.reviewMs)}（${fmtPercent(d.reviewMs, d.wallMs)}）、闸门运行 ${fmtMinutes(d.gateRunMs)}（${fmtPercent(d.gateRunMs, d.wallMs)}）、闸门排队 ${fmtMinutes(d.gateQueueMs)}（${fmtPercent(d.gateQueueMs, d.wallMs)}）`)
  lines.push(`  准备 ${fmtMinutes(d.prepareMs)}、等待决定 ${fmtMinutes(d.decisionWaitMs)}（${fmtPercent(d.decisionWaitMs, d.wallMs)}）、执行决定 ${fmtMinutes(d.decisionMs)}、其他（排队等容量/时间窗）${fmtMinutes(d.otherMs)}（${fmtPercent(d.otherMs, d.wallMs)}）`)
  const slowest = [...ledger.tasks].sort((a, b) => b.durations.wallMs - a.durations.wallMs).slice(0, Math.min(top, 5))
  for (const task of slowest) {
    const t = task.durations
    lines.push(`  ${task.id} ${truncate(task.title, 20)}：墙钟 ${fmtMinutes(t.wallMs)}，执行者 ${fmtMinutes(t.workerMs)}，审查 ${fmtMinutes(t.reviewMs)}，闸门 ${fmtMinutes(t.gateRunMs)}+排队 ${fmtMinutes(t.gateQueueMs)}，等待决定 ${fmtMinutes(t.decisionWaitMs)}，其他 ${fmtMinutes(t.otherMs)}`)
  }
  lines.push('')

  const gates = ledger.gates
  lines.push(`## 闸门：${gates.total} 次，通过 ${gates.passed}，不过 ${gates.failed}（${fmtPercent(gates.failed, gates.passed + gates.failed)}）`)
  for (const [key, count] of Object.entries(gates.reasons).sort(([, a], [, b]) => b - a)) {
    lines.push(`  ${gateReasonLabel(key).padEnd(18)} ${count}`)
  }
  lines.push(`  按天（过/不过）：${gates.byDay.map((row) => `${row.day.slice(5)} ${row.passed}/${row.failed}`).join('  ')}`)
  lines.push('')
  const reviews = ledger.reviews
  lines.push(`## 审查：${reviews.total} 次，通过 ${reviews.approve}，要求修改 ${reviews.requestChanges}（${fmtPercent(reviews.requestChanges, reviews.total)}）`)
  lines.push('')

  if (ledger.claude) {
    const claude = ledger.claude
    const groupLabel = { 'trident/main': 'Trident 项目·主会话', 'trident/subagent': 'Trident 项目·子代理', 'trident/hub-worker': 'Trident 项目·hub 员工', 'other/main': '其他项目·主会话', 'other/subagent': '其他项目·子代理', 'other/hub-worker': '其他项目·hub 员工' }
    lines.push('## CEO 侧（Claude，估算）')
    for (const [group, row] of Object.entries(claude.byScopeRole).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${(groupLabel[group] ?? group).padEnd(16)} 消息 ${String(row.messages).padStart(6)}  非缓存 ${fmtTokens(row.input + row.cacheWrite + row.output).padStart(7)}（输出 ${fmtTokens(row.output)}）  缓存读取 ${fmtTokens(row.cacheRead)}`)
    }
    if (claude.otherModels.messages > 0) {
      lines.push(`  另有经 claude CLI 跑的非 Claude 模型 ${claude.otherModels.messages} 条（${Object.keys(claude.otherModels.models).join('、')}），不计入上面。`)
    }
    lines.push('  按天（Trident 项目的主会话 + 子代理；括号里是落在任务时间窗内的部分）：')
    for (const row of claude.byDay) {
      const fresh = row.input + row.cacheWrite + row.output
      const freshInWindow = row.inTaskWindow.input + row.inTaskWindow.cacheWrite + row.inTaskWindow.output
      lines.push(`    ${row.day}  消息 ${String(row.messages).padStart(5)}  非缓存 ${fmtTokens(fresh).padStart(7)}（${fmtPercent(freshInWindow, fresh)}）  输出 ${fmtTokens(row.output).padStart(6)}  缓存读取 ${fmtTokens(row.cacheRead).padStart(7)}`)
    }
    const managed = sumClaude(Object.values(claude.byTask))
    lines.push(`  点名任务的调度调用（一条点名多个任务时平分）：${fmtCount(managed.messages)} 条消息，非缓存 ${fmtTokens(managed.input + managed.cacheWrite + managed.output)}，输出 ${fmtTokens(managed.output)}，缓存读取 ${fmtTokens(managed.cacheRead)}`)
    lines.push('')
  }

  lines.push('## 口径说明')
  for (const note of ledger.notes) lines.push(`- ${note}`)
  return `${lines.join('\n')}\n`
}

const defaultIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => console.error(text),
}

/** Prints the report, or the ledger as JSON with `--json`; returns the exit code. */
export async function main(argv = process.argv.slice(2), io = defaultIo) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.err(error.message)
    return 2
  }
  if (options.help) {
    io.out(`${USAGE}\n`)
    return 0
  }
  try {
    const ledger = buildLedger(options)
    io.out(options.json ? `${JSON.stringify(ledger, null, 2)}\n` : formatLedger(ledger, { top: options.top }))
    return 0
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
