import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import {
  TridentError,
  newTaskId,
} from '@trident/protocol'
import type {
  AgentId,
  GateResult,
  ImplementPurpose,
  OrgSpec,
  OrgView,
  QuotaHold,
  QuotaUsage,
  SessionRecord,
  StoredEvent,
  TaskAttentionReason,
  TaskCreateRequest,
  TaskDecisionRequest,
  TaskDetail,
  TaskRecord,
  TaskStep,
  TaskWaitResult,
  TridentEvent,
  WorkerReport,
} from '@trident/protocol'
import { formatQuotaHoldMessage, normalizeQuotaModel, quotaHoldForFailure } from './agents.js'
import { readCodexRateLimits } from './codex-adapter.js'
import { noticeDay, planDecisionNotices, type DecisionNotice, type DecisionNoticeLedger } from './decision-notices.js'
import type { EventBus } from './event-bus.js'
import { runGate } from './gate.js'
import { matchGlob } from './glob.js'
import type { GateRunOptions } from './gate.js'
import type { Logger } from './logger.js'
import type { QuiescenceProof } from './quiescence.js'
import { actorOf, canDecide, canDirect, loadOrg, nextStart, resolveCaller } from './org.js'
import type { Hub } from './registry.js'
import {
  ATTENTION_REASON_LABELS,
  formatTokenCount,
  parseReviewVerdict,
  parseWorkerReport,
  renderTaskReport,
  repairPrompt,
  reviewPrompt,
  reviewRetryPrompt,
  resumePrompt,
  reworkPrompt,
  revisePrompt,
  workerPrompt,
} from './task-prompts.js'
import type { TaskPromptContext } from './task-prompts.js'
import {
  ACTIVE_STATUSES,
  DECISION_STATUSES,
  FINAL_STATUSES,
  SETTLED_STATUSES,
  applySignal,
  isReviewAgentFailure,
} from './task-state.js'
import type { TaskSignal } from './task-state.js'
import type { AcceptanceJournal, RebaseJournal, TaskCleanup, TaskListFilter, TaskStore } from './task-store.js'
import { integratedFingerprint } from './worktree.js'
import type { WorktreeInfo, WorktreeManager, WorktreeSnapshot } from './worktree.js'

const ALL_TASKS_LIMIT = 2_147_483_647
const ABANDON_TURN_TIMEOUT_MS = 30_000

/** Dependencies used by the task supervisor. */
export type TaskSupervisorOptions = {
  hub: Hub
  tasks: TaskStore
  worktrees: WorktreeManager
  bus: EventBus
  logger: Logger
  /** Defaults to `runGate`; tests inject their own. */
  gate?: (opts: GateRunOptions) => Promise<GateResult>
  /** A runtime-owned proof that this session's writing processes have drained; absence requires quarantine. */
  quiescence?: (scope: { taskId: string; sessionId: string | null; worktree: string | null }, signal: AbortSignal) => Promise<boolean | QuiescenceProof>
  /** Synchronous local queue and ledger, absent when decision notices are disabled. */
  decisionNotices?: {
    ledger(project: string, since: number): DecisionNoticeLedger | null
    send(notice: DecisionNotice): undefined
  }
  /** Isolates model-free Codex recovery reads from the default CODEX_HOME. */
  codexHome?: string
  now?: () => number
  /** Defaults to `setTimeout`; tests inject this to control schedule wake-ups. */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void }
}

/** Runs tasks end to end and answers the task routes. */
export interface TaskSupervisor {
  org(project: string, caller: string | null): Promise<OrgView>
  /** Lists effective member holds, readable by guests as well. */
  quotaHolds(agentId?: AgentId): QuotaHold[]
  /** Lists cached provider snapshots, optionally performing a throttled refresh. */
  quotaUsage(agentId?: AgentId, refresh?: boolean, signal?: AbortSignal): Promise<QuotaUsage[]>
  /** Authorises clearing all member holds, or one model key (null selects the account). */
  clearQuotaHold(agentId: AgentId, caller: string | null, signal?: AbortSignal, model?: string | null): Promise<void>
  assign(req: TaskCreateRequest, caller: string | null, signal?: AbortSignal): Promise<TaskRecord>
  decide(taskId: string, req: TaskDecisionRequest, caller: string | null, signal?: AbortSignal): Promise<TaskRecord>
  get(taskId: string): TaskDetail
  list(filter?: TaskListFilter): TaskRecord[]
  wait(taskId: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<TaskWaitResult>
  diff(taskId: string, signal?: AbortSignal): Promise<string>
  report(taskId: string, signal?: AbortSignal): Promise<string>
  /** Reconciles restart state while preserving quota continuations, then starts the queue. */
  start(): void
  /** Re-evaluates outstanding decisions after duty enrollment or availability changes. */
  rescanDecisionNotices?(): void
  beginDispose(): void
  dispose(): Promise<void>
}

type ActiveTask = {
  taskId: string
  controller: AbortController
  done: Promise<void>
}

// Private evidence persisted with the timeline entry that owns it.
type SupervisorStep = TaskStep & {
  gatePatchHash?: string
  fallback?: { reviewer: AgentId; reason: TaskAttentionReason }
}

type ActiveDecision = {
  controller: AbortController
  done: Promise<unknown>
}

type VerificationCleanup = {
  label: string
  path: string
  error: string | null
}

type TurnResult =
  | { kind: 'done'; reply: string; stopReason: string; error: string | null; started: boolean }
  | { kind: 'failed'; error: unknown; started: boolean; quotaHold?: QuotaHold }
  | { kind: 'timeout'; error: unknown; started: boolean }
  | { kind: 'stalled'; started: boolean }
  | { kind: 'cancelled'; started: boolean }

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

const patchHash = (patch: string): string => createHash('sha256').update(patch, 'utf8').digest('hex')

const contentIdentity = (fingerprint: string): string => {
  try {
    const value: unknown = JSON.parse(fingerprint)
    if (!Array.isArray(value) || value.length !== 3 || !value.every((part) => typeof part === 'string')) {
      throw new TridentError('conflict', '验证内容指纹无效。')
    }
    return value[2] as string
  } catch (error) { throw TridentError.from(error, 'conflict') }
}

const unsafeProcesses = (message: string): boolean => /SIGKILL.*仍未退出|子进程组.*杀不掉/u.test(message)

const cancelled = (message: string): TridentError => new TridentError('cancelled', message)

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw cancelled('任务操作已取消。')
}

const isPositiveInteger = (value: unknown): value is number => (
  typeof value === 'number' && Number.isInteger(value) && value > 0
)

const localDayStart = (timestamp: number): number => {
  const date = new Date(timestamp)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

const utcTime = (timestamp: number): string => {
  const iso = new Date(timestamp).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`
}

const localTime = (timestamp: number): string => new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
}).format(new Date(timestamp))

const isMissing = (error: unknown): boolean => (
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
)

const stepSummary = (text: string): string => {
  const compact = text.replace(/\s+/gu, ' ').trim()
  const characters = [...compact]
  return characters.length > 200 ? `${characters.slice(0, 200).join('')}…` : compact
}

const verificationDecisionSummary = (
  summary: string,
  cleanup: VerificationCleanup | null,
): string => {
  const boundedSummary = stepSummary(summary)
  if (cleanup === null) return boundedSummary
  const cleanupError = cleanup.error === null ? '' : `（${stepSummary(cleanup.error)}）`
  const prefix = boundedSummary.length === 0 ? '' : `${boundedSummary}；`
  return `${prefix}${cleanup.label}：${cleanup.path}${cleanupError}`
}

const oneLine = (text: string): string => text.split(/\r?\n/u).filter(Boolean).join('；')

const firstLine = (text: string): string => text.split(/\r?\n/u)[0] ?? ''

const orgProblem = (file: string, problems: readonly string[]): string => (
  `组织配置不可用：${file}\n${problems.map((problem) => `- ${problem}`).join('\n')}`
)

const gateFailureSummary = (result: GateResult): string => {
  const errors = result.findings.filter((finding) => finding.severity === 'error')
  const first = errors[0]?.message ?? '没有记录到具体错误'
  return `闸门未通过：${errors.length} 条 error；第一条：${firstLine(first)}`
}

const validateTaskFile = (file: string): string | null => {
  if (file.trim().length === 0) return '不能为空'
  if (file.includes('\\')) return '必须使用 POSIX 的 / 分隔符，不能有反斜杠'
  if (posix.isAbsolute(file)) return '不能是绝对路径'
  const segments = file.split('/')
  if (segments.some((segment) => segment === '.' || segment === '..')) return '不能含有 . 或 .. 路径段'
  if (segments[0] === '.git' || segments[0] === '.trident') return '不能位于 .git/ 或 .trident/ 下'
  return null
}

const taskInfo = (task: TaskRecord): WorktreeInfo => {
  if (task.worktree === null || task.baseRef === null || task.branch === null) {
    throw new TridentError('internal', `任务 ${task.id} 没有完整的 worktree 记录。`)
  }
  return {
    project: task.project,
    name: task.id,
    path: task.worktree,
    branch: task.branch,
    baseRef: task.baseRef,
  }
}

/** Creates the hub-wide per-agent task scheduler. */
export function createTaskSupervisor(opts: TaskSupervisorOptions): TaskSupervisor {
  let gateBusy = false
  const gateWaiters: Array<() => void> = []
  const acquireGate = (signal?: AbortSignal): Promise<() => void> => new Promise((resolve, reject) => {
    const onAbort = (): void => {
      const index = gateWaiters.indexOf(enter)
      if (index !== -1) gateWaiters.splice(index, 1)
      signal?.removeEventListener('abort', onAbort)
      reject(cancelled('闸门等待已取消。'))
    }
    const enter = (): void => {
      signal?.removeEventListener('abort', onAbort)
      gateBusy = true
      resolve(() => {
        const next = gateWaiters.shift()
        if (next) next()
        else gateBusy = false
      })
    }
    if (signal?.aborted) { onAbort(); return }
    if (!gateBusy) enter()
    else {
      gateWaiters.push(enter)
      signal?.addEventListener('abort', onAbort, { once: true })
    }
  })
  // Only gate execution holds this lock; agent turns and command timers remain independent.
  const gate = async (options: GateRunOptions): Promise<GateResult> => {
    const release = await acquireGate(options.signal)
    try {
      throwIfAborted(options.signal)
      return await (opts.gate ?? runGate)(options)
    } finally {
      release()
    }
  }
  const now = opts.now ?? Date.now
  const setScheduleTimer = opts.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return { cancel: () => clearTimeout(timer) }
  })
  const knownAgents = (): string[] => opts.hub.descriptors.map((descriptor) => descriptor.id)
  const taskChains = new Map<string, Promise<void>>()
  const decisionChains = new Map<string, Promise<void>>()
  const activeDecisions = new Set<ActiveDecision>()
  const parentChains = new Map<string, Promise<void>>()
  const leadBoundaries = new Set<string>()
  const quietLeads = new Set<string>()
  const startingLeads = new Set<string>()
  const resumeTurns = new Set<string>()
  const coordinating = new Set<string>()
  const dirtyParents = new Set<string>()
  const leadReady = new Map<string, 'gate' | 'resume'>()
  const coordinationControllers = new Set<AbortController>()
  const coordinations = new Set<Promise<void>>()
  const rememberedAttention = new Map<string, NonNullable<TaskRecord['attention']>>()
  let accepting = true
  let started = false
  let ready = false
  let startup: Promise<void> | null = null
  let queueRun: Promise<void> | null = null
  let queueRetryTimer: ReturnType<typeof setTimeout> | null = null
  let scheduleTimer: { cancel(): void } | null = null
  let queueDirty = false
  const waiters = new Map<string, number>()
  const quotaChecks = new Map<string, { setAt: number; next: number }>()
  const quotaController = new AbortController()
  const usageSnapshots = new Map<AgentId, QuotaUsage>()
  const usageAttempts = new Map<AgentId, number>()
  const usagePending = new Map<AgentId, Promise<void>>()
  const usageMembers = () => opts.hub.descriptors.filter((agent) => agent.kind === 'antigravity' && agent.enabled
    && typeof opts.hub.adapter?.(agent.id).readQuotaUsage === 'function')
  const memberModel = (agentId: string, model: string | null): string | null =>
    opts.hub.descriptors.find((agent) => agent.id === agentId)?.kind === 'antigravity' ? normalizeQuotaModel(model) : null
  const effectiveHold = (agentId: string, model: string | null): QuotaHold | null => opts.tasks.quotaHolds()
    .filter((hold) => hold.agentId === agentId && now() < hold.until
      && (hold.model === null || hold.model === memberModel(agentId, model)))
    .sort((a, b) => b.until - a.until)[0] ?? null
  const availableFallback = (task: TaskRecord, org = loadedOrgs.get(task.project)): AgentId | null => {
    const fallbackId = org?.members.find((member) => member.agentId === task.assignee)?.reviewFallback
    const fallback = org?.members.find((member) => member.agentId === fallbackId)
    return fallback?.active && fallback.reach === 'hub' && fallback.agentId !== task.reviewer
      && !effectiveHold(fallback.agentId, fallback.models?.[task.tier] ?? null)
      ? fallback.agentId : null
  }
  const effectivePeerReviewer = (task: TaskRecord, org = loadedOrgs.get(task.project)): string | null => {
    if (task.reviewer === null) return null
    const reviewer = org?.members.find((member) => member.agentId === task.reviewer)
    if (!effectiveHold(task.reviewer, reviewer?.models?.[task.tier] ?? null)) return task.reviewer
    return availableFallback(task, org) ?? task.reviewer
  }
  const quotaExecutor = (task: TaskRecord, org = loadedOrgs.get(task.project)): string | null => task.quotaResume?.status === 'reviewing'
    ? task.quotaResume.reviewStage === 'final' ? task.finalReviewer ?? null : effectivePeerReviewer(task, org)
    : task.assignee
  const quotaModel = (task: TaskRecord, org = loadedOrgs.get(task.project)): string | null =>
    task.quotaResume?.status === 'reviewing'
      ? org?.members.find((member) => member.agentId === quotaExecutor(task, org))?.models?.[task.tier] ?? null
      : task.model
  const publishQuota = (agentId: string, model: string | null, hold: QuotaHold | null): void => {
    opts.bus.publish({ kind: 'quota.update', agentId, model, hold, seq: 0, ts: now() })
    kick()
  }
  const clearHold = (agentId: string, model?: string | null): void => {
    const cleared = transaction(() => {
      const holds = opts.tasks.quotaHolds().filter((hold) => hold.agentId === agentId
        && (model === undefined || hold.model === normalizeQuotaModel(model)))
      opts.tasks.clearQuotaHold(agentId, now(), model)
      return holds
    })
    if (model == null) quotaChecks.delete(agentId)
    for (const hold of cleared) publishQuota(agentId, hold.model, null)
  }
  const applyQuotaUsage = (snapshot: QuotaUsage): void => {
    for (const hold of opts.tasks.quotaHolds()) {
      if (hold.agentId !== snapshot.agentId || hold.model === null || snapshot.checkedAt <= hold.setAt) continue
      const groups = snapshot.groups.filter((group) => group.models.includes(hold.model!))
      if (groups.length > 0 && groups.every((group) => {
        const buckets = group.buckets.filter((bucket) => !bucket.disabled)
        return buckets.length > 0 && buckets.every((bucket) => bucket.remainingFraction > 0)
      })) {
        clearHold(hold.agentId, hold.model)
        opts.logger.info('Antigravity 额度已恢复，解除挂起', { agentId: hold.agentId, model: hold.model })
      }
    }
    for (const group of snapshot.groups) {
      const resets = group.buckets.filter((bucket) => !bucket.disabled && bucket.remainingFraction <= 0)
        .flatMap((bucket) => bucket.resetsAt === null ? [] : [bucket.resetsAt])
      if (resets.length === 0) continue
      const until = Math.max(...resets)
      if (until <= now()) continue
      for (const model of group.models) {
        const hold = transaction(() => opts.tasks.putQuotaHold({
          agentId: snapshot.agentId, model, kind: 'wait', until, source: 'usage',
          reason: `额度池 ${group.name} 已用完（/usage）`, taskId: '', setAt: snapshot.checkedAt, strikes: 1,
        }))
        publishQuota(snapshot.agentId, model, hold)
      }
    }
  }
  const refreshUsage = (agentId: AgentId): Promise<void> => {
    const pending = usagePending.get(agentId)
    if (pending) return pending
    const last = usageAttempts.get(agentId)
    if (!accepting || (last !== undefined && now() - last < 60_000)) return Promise.resolve()
    usageAttempts.set(agentId, now())
    // Defer adapter access until ownership is registered, including synchronous mock failures.
    const operation = Promise.resolve().then(async () => {
      try {
        const snapshot = await opts.hub.adapter(agentId).readQuotaUsage?.(quotaController.signal)
        if (!accepting || !snapshot || snapshot.agentId !== agentId) return
        if (snapshot.checkedAt < (usageSnapshots.get(agentId)?.checkedAt ?? -Infinity)) return
        usageSnapshots.set(agentId, snapshot)
        applyQuotaUsage(snapshot)
      } catch (error) {
        opts.logger.warn('Antigravity /usage 刷新失败，保留上次额度快照', { agentId, error: errorMessage(error) })
      }
    }).finally(() => {
      usagePending.delete(agentId)
      kick()
    })
    usagePending.set(agentId, operation)
    return operation
  }
  const refreshQuotaHolds = async (): Promise<void> => {
    for (const agent of usageMembers()) {
      if (now() >= (usageAttempts.get(agent.id) ?? -Infinity) + 10 * 60_000) void refreshUsage(agent.id)
    }
    for (const hold of opts.tasks.quotaHolds()) {
      if (!accepting) return
      if (hold.until <= now()) { clearHold(hold.agentId, hold.model); continue }
      const descriptor = opts.hub.descriptors.find((agent) => agent.id === hold.agentId)
      if (descriptor?.kind !== 'codex' || hold.kind !== 'wait') continue
      let check = quotaChecks.get(hold.agentId)
      if (!check || check.setAt !== hold.setAt) {
        check = { setAt: hold.setAt, next: now() + 15 * 60_000 }
        quotaChecks.set(hold.agentId, check)
      }
      if (check.next > now()) continue
      check.next = now() + 15 * 60_000
      const snapshot = await readCodexRateLimits({ codexHome: opts.codexHome, signal: quotaController.signal })
      if (!accepting) return
      const current = effectiveHold(hold.agentId, null)
      if (current?.setAt !== hold.setAt || current.until !== hold.until || current.strikes !== hold.strikes) continue
      if (snapshot?.timestamp != null && snapshot.timestamp > hold.setAt
        && snapshot.windows.every((window) => window.usedPercent < 100)) {
        clearHold(hold.agentId, hold.model)
        opts.logger.info('Codex 额度已恢复，解除挂起', { agentId: hold.agentId })
      }
    }
  }
  const failureHold = (taskId: string, agentId: string, model: string | null, message: string, quota?: Extract<TridentEvent, { kind: 'error' }>['quota']): QuotaHold | null => {
    const agent = opts.hub.descriptors.find((candidate) => candidate.id === agentId)
    if (!agent || !accepting) return null
    const hold = transaction(() => {
      const proposed = quotaHoldForFailure({ agent, taskId, model, message, quota, now: now(),
        localTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        previousHold: opts.tasks.lastQuotaHold(agentId, memberModel(agentId, model)) })
      return proposed ? opts.tasks.putQuotaHold(proposed) : null
    })
    if (hold) publishQuota(agentId, hold.model, hold)
    return hold
  }
  const active = new Map<string, ActiveTask>()
  const leases = new Map<string, { agentId: string; owner: string | null }>()
  const loadedOrgs = new Map<string, OrgSpec>()
  // Read from the store on every check instead of cached by runQueue: a turn that starts between
  // queue passes must be limited by the projects as they are now, not as the last pass saw them.
  const unfinishedProjects = (): Set<string> => new Set(opts.tasks.list({ limit: ALL_TASKS_LIMIT })
    .filter((task) => !FINAL_STATUSES.includes(task.status)).map((task) => task.project))
  const quarantined = new Set<string>()
  const proofDetails = new Map<string, string>()
  const prove = async (scope: { taskId: string; sessionId: string | null; worktree: string | null }, signal: AbortSignal): Promise<boolean> => {
    const result = await opts.quiescence?.(scope, signal)
    const proven = typeof result === 'boolean' ? result : result?.proven === true
    proofDetails.set(scope.taskId, typeof result === 'object' ? result.detail : '未获得进程静止证明')
    return proven && !signal.aborted
  }
  const cleanupEvidence = async (task: TaskRecord, allowHeld = false): Promise<TaskCleanup | null> => {
    const cleanup = opts.tasks.cleanups().find((entry) => entry.taskId === task.id)
    if (!cleanup) return null
    const info = taskInfo(task)
    const step = opts.tasks.steps(task.id).find((entry) => entry.seq === cleanup.decisionSeq)
    if (info.path !== join(task.project, '.trident', 'worktrees', task.id) || info.branch !== `trident/${task.id}`
      || Object.entries(info).some(([key, value]) => value !== cleanup.worktree[key as keyof WorktreeInfo])
      || step?.kind !== 'decision' || step.decision?.action !== cleanup.action || step.cycle !== task.cycle) {
      throw new TridentError('conflict', '工作区清理日志与任务或决定不匹配，禁止恢复。')
    }
    let patch: string
    try { patch = await readFile(join(task.project, '.trident', 'runs', task.id, 'final.patch'), 'utf8') }
    catch (error) { throw new TridentError('conflict', `清理恢复无法读取 final.patch：${errorMessage(error)}`) }
    if (patchHash(patch) !== cleanup.patchHash) throw new TridentError('conflict', '清理日志的 final.patch 哈希不匹配，禁止恢复。')
    if (cleanup.action === 'accept') {
      const journal = opts.tasks.journals().find((entry) => entry.taskId === task.id)
      const target = task.parentTaskId ? requireTask(task.parentTaskId).worktree : task.project
      // A held exit can reuse proof of workspace removal, never proof that the target was integrated.
      const held = allowHeld && journal?.phase === 'conflict' && task.status === 'awaiting_acceptance'
      if (!journal || (!held && (journal.phase !== 'applied' || journal.target !== target)) || patchHash(journal.patch) !== cleanup.patchHash) {
        throw new TridentError('conflict', '缺少已完成应用的验收日志，不能恢复清理记账。')
      }
    }
    return cleanup
  }

  const verificationBinding = (journal: AcceptanceJournal): string => {
    const owner = (journal.quarantine ?? journal.verification)!
    return patchHash(JSON.stringify([journal.taskId, journal.parentTaskId ?? null, journal.target ?? null,
      journal.patch, journal.before, journal.after, owner.worktree, owner.snapshot]))
  }

  const directoryIdentity = async (path: string): Promise<string | null> => {
    try {
      const info = await stat(path)
      if (!info.isDirectory()) throw new TridentError('conflict', '验证工作区不是目录。')
      return JSON.stringify([await realpath(path), info.dev, info.ino, info.birthtimeMs])
    } catch (error) {
      if (isMissing(error)) return null
      throw TridentError.from(error)
    }
  }

  const verificationQuiet = async (journal: AcceptanceJournal, signal: AbortSignal): Promise<boolean> => {
    const task = requireTask(journal.taskId)
    const owner = (journal.quarantine ?? journal.verification)!
    const target = task.parentTaskId ? requireTask(task.parentTaskId).worktree : task.project
    if (owner.worktree.project !== task.project || owner.worktree.name !== `${task.id}-verify`
      || owner.worktree.path !== join(task.project, '.trident', 'worktrees', `${task.id}-verify`)
      || owner.worktree.branch !== `trident/${task.id}-verify` || owner.worktree.baseRef !== owner.snapshot.commit
      || owner.snapshot.project !== task.project || journal.before !== owner.snapshot.fingerprint || (journal.target !== undefined && journal.target !== target)
      || (journal.parentTaskId !== undefined && journal.parentTaskId !== task.parentTaskId)) return false
    const identity = await directoryIdentity(owner.worktree.path)
    if (identity === null) {
      if (!owner.removal && owner.creation) {
        const ancestor = join(task.project, '.trident', 'worktrees')
        if (journal.target !== target || (journal.parentTaskId ?? null) !== (task.parentTaskId ?? null)
          || owner.creation.binding !== verificationBinding(journal)
          || await directoryIdentity(ancestor) !== owner.creation.ancestorIdentity) return false
        await opts.worktrees.verifySnapshot(owner.snapshot, signal)
        return await prove({ taskId: task.id, sessionId: null, worktree: ancestor }, signal)
          && await directoryIdentity(ancestor) === owner.creation.ancestorIdentity
      }
      // Unexplained absence cannot establish that an older generation's writers have stopped.
      if (!owner.removal?.identity || owner.removal.binding !== verificationBinding(journal)) return false
      await opts.worktrees.verifySnapshot(owner.snapshot, signal)
      // A recreation may have dispatched writers even before returning a checkout. The stable
      // ancestor catches their cwd, open files and command lines when the child path is absent.
      if (owner.removal.phase === 'recreating') {
        return await prove({ taskId: task.id, sessionId: null, worktree: join(task.project, '.trident', 'worktrees') }, signal)
      }
      return !signal.aborted
    }
    // Evidence for an old inode never exempts a recreated path from a fresh process proof.
    return await prove({ taskId: task.id, sessionId: null, worktree: owner.worktree.path }, signal)
      && await directoryIdentity(owner.worktree.path) === identity
  }

  const removeVerification = async (journal: AcceptanceJournal, signal?: AbortSignal): Promise<void> => {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    try {
      const beforeIdentity = await directoryIdentity((journal.quarantine ?? journal.verification)!.worktree.path)
      let quiet = false
      await waitAtMost(verificationQuiet(journal, controller.signal).then((value) => { quiet = value }), ABANDON_TURN_TIMEOUT_MS)
      if (!quiet || controller.signal.aborted) throw new TridentError('conflict', '验证工作区尚未确认静止，保留清理日志。')
      const owner = (journal.quarantine ?? journal.verification)!
      const identity = await directoryIdentity(owner.worktree.path)
      if (identity !== beforeIdentity) throw new TridentError('conflict', '静止证明期间验证工作区身份发生变化。')
      const removal = { phase: 'removing' as const, identity: identity ?? owner.removal?.identity ?? `ancestor:${owner.creation!.ancestorIdentity}`, binding: verificationBinding(journal) }
      const owned = journal.quarantine ? { quarantine: { ...owner, removal } }
        : { verification: { ...journal.verification!, removal } }
      opts.tasks.putJournal({ ...journal, ...owned })
      await opts.worktrees.remove(owner.worktree)
      opts.tasks.putJournal({ ...journal, ...(journal.quarantine ? { quarantine: { ...owner, removal: { ...removal, phase: 'removed' } } }
        : { verification: { ...journal.verification!, removal: { ...removal, phase: 'removed' } } }) })
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', abort)
    }
  }

  const journalFor = (taskId: string): AcceptanceJournal | undefined =>
    opts.tasks.journals().find((entry) => entry.taskId === taskId)

  const releaseAcceptanceSnapshot = async (taskId: string, snapshot: WorktreeSnapshot): Promise<void> => {
    try { await opts.worktrees.removeSnapshot(snapshot) }
    catch (error) { opts.logger.warn('验收快照清理失败', { taskId, error: errorMessage(error) }) }
  }

  const releaseValidatedSnapshot = async (task: TaskRecord, journal: AcceptanceJournal): Promise<void> => {
    const validated = journal.validated
    if (validated) await releaseAcceptanceSnapshot(task.id, { project: task.project, ref: validated.snapshotRef,
      commit: validated.snapshotCommit, fingerprint: validated.snapshotFingerprint })
  }

  // Call under the actual target's lock. Only pre-application owners discard the patch journal.
  const reconcileAcceptanceOwner = async (task: TaskRecord, journal: AcceptanceJournal, signal?: AbortSignal): Promise<AcceptanceJournal | undefined> => {
    const owner = journal.quarantine ?? journal.verification
    if (!owner) return journal
    try { await removeVerification(journal, signal) }
    catch (error) {
      if (journal.phase === 'verifying') {
        const current = journalFor(task.id) ?? journal
        opts.tasks.putJournal({ ...current, phase: 'conflict', quarantine: current.verification! })
      }
      throw new TridentError('conflict', `验证清理恢复被保留：${errorMessage(error)}`)
    }
    if (journal.phase === 'verifying' || journal.quarantine) {
      opts.tasks.removeJournal(task.id)
      await releaseValidatedSnapshot(task, journal)
      if (journal.validated?.snapshotRef !== owner.snapshot.ref) await releaseAcceptanceSnapshot(task.id, owner.snapshot)
      return undefined
    }
    const { verification: _verification, quarantine: _quarantine, ...cleaned } = journal
    opts.tasks.putJournal(cleaned)
    if (cleaned.validated?.snapshotRef !== owner.snapshot.ref) await releaseAcceptanceSnapshot(task.id, owner.snapshot)
    return cleaned
  }

  const heldForEnding = async (task: TaskRecord, signal?: AbortSignal): Promise<AcceptanceJournal | undefined> => {
    const journal = journalFor(task.id)
    if (!journal) return undefined
    if (journal.phase !== 'conflict' || task.status !== 'awaiting_acceptance') {
      throw new TridentError('conflict', '存在未恢复的验收日志，不能结束任务。')
    }
    if (!journal.verification && !journal.quarantine) return journal
    const target = task.parentTaskId ? requireTask(task.parentTaskId).worktree : task.project
    return opts.worktrees.withTargetLock(target ?? task.project, () => reconcileAcceptanceOwner(task, journal, signal), signal)
  }

  const releaseQuarantine = async (task: TaskRecord, signal?: AbortSignal): Promise<boolean> => {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    let proven = false
    proofDetails.set(task.id, '静止证明超时或未完成')
    try {
      let removed = false
      if (task.worktree !== null && !await worktreeExists(task)) {
        try { removed = await cleanupEvidence(task, true) !== null }
        catch (error) { proofDetails.set(task.id, errorMessage(error)); return false }
      }
      const sessionId = opts.tasks.steps(task.id).findLast((step) => step.sessionId !== null)?.sessionId ?? null
      const held = opts.tasks.journals().filter((entry) => entry.taskId === task.id || opts.tasks.get(entry.taskId)?.parentTaskId === task.id)
        .filter((entry) => entry.quarantine || entry.verification)
      await waitAtMost((async () => {
        for (const scope of (removed ? [] : [{ taskId: task.id, sessionId, worktree: task.worktree }])) {
          if (!await prove(scope, controller.signal)) return
        }
        for (const journal of held) if (!await verificationQuiet(journal, controller.signal)) return
        proven = true
      })().catch((error: unknown) => { proofDetails.set(task.id, errorMessage(error)) }), ABANDON_TURN_TIMEOUT_MS)
      if (!proven || controller.signal.aborted) return false
      if (task.attention?.message.includes('worktree 已隔离')) {
        await updateTask(task.id, (current) => ({ ...current, attention: current.attention
          ? { ...current.attention, message: '执行进程已确认静止，等待负责人决定。' } : null }))
      }
      quarantined.delete(task.id)
      // The dispatch barrier proves before its model starts, but already owns an agent slot.
      if (!startingLeads.has(task.id)) leases.delete(task.id)
      return true
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', abort)
    }
  }
  const blockedDecisions = new Map<string, number>()

  const transaction = <T>(operation: () => T): T => {
    const value = opts.tasks.transaction(operation)
    if (value === undefined) throw cancelled('任务存储已关闭，操作未提交。')
    return value
  }

  const capacities = (agentId: string): number => {
    const live = unfinishedProjects()
    const caps = [...loadedOrgs].filter(([project]) => live.has(project)).flatMap(([, org]) => org.members
      .filter((member) => member.agentId === agentId && member.active && member.reach === 'hub')
      .map((member) => member.concurrency ?? 1))
    return caps.length === 0 ? 1 : Math.min(...caps)
  }

  const tokenLimit = (agentId: string): number | undefined => {
    const live = unfinishedProjects()
    const limits = [...loadedOrgs].filter(([project]) => live.has(project)).flatMap(([, org]) => org.members
      .filter((member) => member.agentId === agentId && member.active && member.budget?.tokensPerDay !== undefined)
      .map((member) => member.budget!.tokensPerDay!))
    return limits.length === 0 ? undefined : Math.min(...limits)
  }

  const publish = (event: StoredEvent): void => opts.bus.publish(event)

  const publishTask = (task: TaskRecord): void => {
    if (task.parentTaskId) {
      dirtyParents.add(task.parentTaskId)
      if (!SETTLED_STATUSES.includes(task.status)) {
        leadReady.delete(task.parentTaskId)
        opts.tasks.clearDispatch(task.parentTaskId)
      }
    } else if (task.mode === 'lead') dirtyParents.add(task.id)
    publish({ kind: 'task.update', taskId: task.id, task, seq: 0, ts: now() })
    if (opts.decisionNotices && task.parentTaskId === null && DECISION_STATUSES.includes(task.status)) kick()
  }

  const publishStep = (taskId: string, step: TaskStep): void => {
    publish({ kind: 'task.step', taskId, step, seq: 0, ts: now() })
  }

  const serial = <T>(taskId: string, operation: () => T | Promise<T>): Promise<T> => {
    const previous = taskChains.get(taskId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    taskChains.set(taskId, result.then(() => undefined, () => undefined))
    return result
  }

  const serialDecision = <T>(taskId: string, operation: () => T | Promise<T>): Promise<T> => {
    const previous = decisionChains.get(taskId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    decisionChains.set(taskId, result.then(() => undefined, () => undefined))
    return result
  }

  // Coordination always precedes a target lock; model turns never retain either.
  const withParent = <T>(parentId: string, operation: () => T | Promise<T>): Promise<T> => {
    const previous = parentChains.get(parentId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    const tail = result.then(() => undefined, () => undefined)
    parentChains.set(parentId, tail)
    void tail.then(() => {
      if (parentChains.get(parentId) === tail) parentChains.delete(parentId)
      kick()
    })
    return result
  }

  const requireTask = (taskId: string): TaskRecord => {
    const task = opts.tasks.get(taskId)
    if (!task) throw new TridentError('task_not_found', `任务不存在：${taskId}`)
    return task
  }

  const findRootTask = (taskId: string): TaskRecord | null => {
    const visited = new Set<string>()
    let currentId = taskId
    while (!visited.has(currentId)) {
      visited.add(currentId)
      const task = opts.tasks.get(currentId)
      if (!task) return null
      if (!task.parentTaskId) return task
      currentId = task.parentTaskId
    }
    return null
  }

  const requireDetail = (taskId: string): TaskDetail => {
    const detail = opts.tasks.detail(taskId)
    if (!detail) throw new TridentError('task_not_found', `任务不存在：${taskId}`)
    return detail
  }

  const childrenOf = (parentId: string): TaskRecord[] => opts.tasks.list({ parent: parentId, limit: ALL_TASKS_LIMIT })
  const rootOf = (task: TaskRecord): TaskRecord => {
    const root = findRootTask(task.id)
    if (!root) throw new TridentError('conflict', '任务父链断裂或存在环，无法确定根任务。')
    return root
  }
  const treeEnding = (task: TaskRecord): boolean => {
    const root = findRootTask(task.id)
    return root === null || !!root.ending || (task.parentTaskId != null && FINAL_STATUSES.includes(root.status))
  }
  const notesOf = (taskId: string): string[] => opts.tasks.steps(taskId)
    .filter((step) => step.kind === 'decision' && step.decision?.action === 'revise' && step.status === 'passed')
    .sort((a, b) => a.startedAt - b.startedAt || a.seq - b.seq)
    .flatMap((step) => step.decision?.note?.trim() ? [step.decision.note] : [])
  const promptContext = (task: TaskRecord, org: OrgSpec): TaskPromptContext => {
    // runTurn rejects broken ancestry through the budget path, releasing any token reservation.
    const parent = task.parentTaskId ? opts.tasks.get(task.parentTaskId) : null
    const rebuilt = opts.tasks.rebaseJournals(task.id).findLast((journal) => journal.phase === 'committed' && journal.nextCycle === task.cycle)
    const member = org.members.find((entry) => entry.agentId === task.assignee)
    return {
      parent: parent ? { brief: parent.brief, notes: notesOf(parent.id) } : null,
      ...(task.mode === 'lead' ? { leadOrg: { project: task.project, file: join(task.project, 'trident.org.json'), org,
        problems: [], caller: { kind: 'agent' as const, agentId: task.assignee }, role: member?.role ?? null } } : {}),
      ...(rebuilt ? { rebase: { oldBaseRef: rebuilt.oldBaseRef, newBaseRef: rebuilt.newBaseRef } } : {}),
    }
  }
  const leadResumePrompt = (task: TaskRecord, org: OrgSpec): string => {
    const subtasks = childrenOf(task.id).sort((a, b) => a.createdAt - b.createdAt || (a.enqueueSeq ?? 0) - (b.enqueueSeq ?? 0))
      .map((child) => requireDetail(child.id))
    const notes = notesOf(task.id)
    const amended = notes.length === 0 ? task : { ...task, brief: [task.brief,
      '## 本任务已生效的负责人修订（按时间排序，后面的优先级更高）',
      ...notes.map((note, index) => `### 修订 ${index + 1}\n${note}`)].join('\n\n') }
    return resumePrompt(amended, org.project, { subtasks, pendingAccepts: task.acceptIntents ?? [],
      conflicts: task.integrationConflicts ?? [], allowedActions: subtasks.map((child) => ({ taskId: child.id,
        actions: FINAL_STATUSES.includes(child.status) || task.ending || task.acceptIntents?.some((intent) => intent.taskId === child.id) ? []
          : child.status === 'awaiting_acceptance' ? ['accept', 'revise', 'reject', 'cancel']
          : child.status === 'needs_attention' ? ['revise', 'reject', 'cancel'] : ['cancel'] })) }, promptContext(task, org))
  }

  const updateTask = (
    taskId: string,
    change: (task: TaskRecord) => TaskRecord,
  ): Promise<TaskRecord> => serial(taskId, () => {
    const updated = transaction(() => opts.tasks.update(change(requireTask(taskId))))
    publishTask(updated)
    return updated
  })

  const transition = (taskId: string, signal: TaskSignal): Promise<TaskRecord> => (
    updateTask(taskId, (task) => {
      const updated = applySignal(task, signal, now())
      if (updated.status === 'reviewing' && (task.status !== updated.status || task.reviewStage !== updated.reviewStage)) {
        opts.tasks.dispatchSequence(taskId, `review:${updated.cycle}:${updated.attempt}:${updated.reviewStage}`)
      }
      return updated
    })
  )

  // Keep the substitution visible after verdicts, failures and cancellation replace the summary.
  const reviewStepSummary = (taskId: string, step: Pick<TaskStep, 'kind' | 'stage' | 'agentId' | 'cycle' | 'attempt'>, summary: string): string => {
    const original = requireTask(taskId).reviewer
    if (step.kind !== 'review' || (step.stage ?? 'peer') !== 'peer' || step.agentId === null
      || original === null || step.agentId === original) return summary
    if (opts.tasks.steps(taskId).some((prior: SupervisorStep) => prior.cycle === step.cycle
      && prior.attempt === step.attempt && prior.fallback?.reviewer === step.agentId)) return summary
    const prefix = `${original}额度挂起，改由 ${step.agentId} 审查`
    return summary.startsWith(prefix) ? summary : `${prefix}；${summary}`
  }

  const openStep = (
    taskId: string,
    step: Omit<TaskStep, 'seq'>,
  ): Promise<TaskStep> => serial(taskId, () => {
    const stored = transaction(() => opts.tasks.appendStep(taskId, { ...step, summary: stepSummary(reviewStepSummary(taskId, step, step.summary)) }))
    publishStep(taskId, stored)
    return stored
  })

  const changeStep = (
    taskId: string,
    step: TaskStep,
    patch: Partial<SupervisorStep>,
    preserveSummary = false,
  ): Promise<TaskStep> => serial(taskId, () => {
    const normalized = patch.summary === undefined
      ? patch
      : { ...patch, summary: preserveSummary ? patch.summary : stepSummary(reviewStepSummary(taskId, step, patch.summary)) }
    const latest = opts.tasks.steps(taskId).find((entry) => entry.seq === step.seq) ?? step
    const updated = transaction(() => opts.tasks.updateStep(taskId, { ...latest, ...normalized }))
    publishStep(taskId, updated)
    return updated
  })

  const safeCloseSession = async (sessionId: string, label: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let request: Promise<void>
    try {
      request = opts.hub.closeSession(sessionId)
    } catch (error) {
      opts.logger.warn(`${label}会话关闭失败`, { sessionId, error: errorMessage(error) })
      return
    }
    const closing = request
      .then(() => ({ kind: 'closed' as const }))
      .catch((error: unknown) => ({ kind: 'failed' as const, error }))
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), 30_000)
      timer.unref?.()
    })
    try {
      const result = await Promise.race([closing, timeout])
      if (result.kind === 'timeout') {
        opts.logger.warn(`${label}会话没能在 30 秒内关闭，继续收尾`, { sessionId })
      } else if (result.kind === 'failed') {
        opts.logger.warn(`${label}会话关闭失败`, { sessionId, error: errorMessage(result.error) })
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const sessionRecord = (sessionId: string | null): ReturnType<Hub['session']> | null => {
    if (sessionId === null) return null
    try {
      return opts.hub.session(sessionId)
    } catch {
      return null
    }
  }

  const canContinueSession = (record: SessionRecord | null): boolean => {
    if (record === null) return false
    const transport = opts.hub.descriptors.find((descriptor) => descriptor.id === record.agentId)?.transport
    // Codex and Antigravity spawn one process per turn; without a stored resumeId, the next turn starts a fresh conversation.
    if (transport === 'codex-exec' || transport === 'antigravity-exec') {
      return typeof record.resumeId === 'string' && record.resumeId.trim().length > 0
    }
    return transport === 'acp'
  }

  const worktreeExists = async (task: TaskRecord): Promise<boolean> => {
    if (task.worktree === null) return false
    try {
      return (await stat(task.worktree)).isDirectory()
    } catch (error) {
      if (isMissing(error)) return false
      throw new TridentError('internal', `无法检查 worktree 目录 ${task.worktree}：${errorMessage(error)}`)
    }
  }

  const measuredUsage = new Map<string, number>()

  const tokenBudgetMessage = (agentId: string, limit: number | undefined): string | null => {
    if (limit === undefined) return null
    const since = localDayStart(now())
    const used = opts.hub.usage({ agentId, since }).byAgent.find((entry) => entry.agentId === agentId)?.used ?? 0
    measuredUsage.set(agentId, used)
    if (used < limit) return null
    return `成员 ${agentId} 的每日 token 上限为 ${limit}，今天已使用 ${used}，明天 0 点恢复。`
  }

  const stopForBudget = async (taskId: string, message: string): Promise<void> => {
    await transition(taskId, { type: 'stopped', reason: 'budget', message })
  }

  const addUsage = async (taskId: string, used: number, cached: number | undefined): Promise<void> => {
    await updateTask(taskId, (task) => ({
      ...task,
      usage: {
        ...task.usage,
        tokens: task.usage.tokens + used,
        turns: task.usage.turns + 1,
        ...(cached === undefined ? {} : { cachedTokens: (task.usage.cachedTokens ?? 0) + cached }),
      },
      updatedAt: now(),
    }))
  }

  const waitAtMost = (promise: Promise<void>, timeoutMs: number): Promise<void> => (
    new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      void promise.then(finish, finish)
    })
  )

  const runTurn = async (
    taskId: string,
    sessionId: string,
    prompt: string,
    limits: TaskRecord['limits'],
    signal: AbortSignal,
    model: string | null,
  ): Promise<TurnResult> => {
    if (signal.aborted) return { kind: 'cancelled', started: false }
    const agentId = opts.hub.session(sessionId).agentId
    const hold = effectiveHold(agentId, model)
    if (hold) return { kind: 'failed', error: new TridentError('budget_exhausted', formatQuotaHoldMessage(hold)), started: false, quotaHold: hold }
    const limit = tokenLimit(agentId)
    const day = localDayStart(now())
    let reservedRoot: TaskRecord | null = null
    if (limit !== undefined) {
      const used = measuredUsage.get(agentId) ?? 0
      if (!opts.tasks.reserveTokens(agentId, day, limit, used)) {
        return { kind: 'failed', error: new TridentError('budget_exhausted', `成员 ${agentId} 的 token 额度已用完或仍被未完成回合保留。`), started: false }
      }
    }
    const budgetMessage = transaction(() => {
      const task = requireTask(taskId)
      if (task.turnAllowance !== undefined && task.usage.turns >= task.turnAllowance) {
        const cached = task.usage.cachedTokens === undefined ? '' : `（其中缓存 ${formatTokenCount(task.usage.cachedTokens)}）`
        return `本任务已累计 ${task.usage.turns} 轮（上限 ${task.turnAllowance}），token 约 ${formatTokenCount(task.usage.tokens)}${cached}。值得继续就 revise（再给 ${task.limits.maxTaskTurns ?? 6} 轮）；不值得就 reject，拆小了重派。`
      }
      const root = findRootTask(taskId)
      // Return through the budget branch so a broken chain also releases the token reservation.
      if (root === null) return '任务父链断裂或存在环，无法确定根任务及其已用回合和上限，已拒绝本轮。请核对父链，拒绝根任务后创建新任务。'
      if (treeEnding(task)) return '任务树正在结束，不能派发新回合。'
      const turns = root.treeTurns ?? 0
      const treeLimit = root.limits.maxTreeTurns ?? 64
      if (turns >= treeLimit) return `任务树已累计 ${turns} 轮（上限 ${treeLimit}），记在根任务 ${root.id} 上。请拒绝根任务 ${root.id} 后创建新任务；revise 不会重置此上限。`
      reservedRoot = opts.tasks.update({ ...root, treeTurns: turns + 1 })
      return null
    })
    if (budgetMessage !== null) {
      if (limit !== undefined) opts.tasks.finishTokens(agentId, day, 0)
      return { kind: 'failed', error: new TridentError('budget_exhausted', budgetMessage), started: false }
    }
    if (reservedRoot !== null) publishTask(reservedRoot)
    const waitController = new AbortController()
    const ended = new Set<string>()
    let observedPromptId: string | null = null
    let used = 0
    let cached: number | undefined
    let stalled = false
    const failures: Extract<TridentEvent, { kind: 'error' }>[] = []
    const quotaResult = (message: string, started: boolean): TurnResult | null => {
      if (!started) return null
      // Adapter evidence stays turn-local and never includes tool output.
      for (const failure of [...failures].reverse()) {
        const hold = failureHold(taskId, agentId, model, failure.message, failure.quota)
        if (hold) return { kind: 'failed', error: new TridentError('budget_exhausted', formatQuotaHoldMessage(hold)), started, quotaHold: hold }
      }
      const hold = failureHold(taskId, agentId, model, message)
      return hold ? { kind: 'failed', error: new TridentError('budget_exhausted', formatQuotaHoldMessage(hold)), started, quotaHold: hold } : null
    }
    let resolveEnd = (): void => {}
    const end = new Promise<void>((resolve) => { resolveEnd = resolve })
    let resolveStall = (): void => {}
    const stall = new Promise<{ kind: 'stall' }>((resolve) => {
      resolveStall = () => resolve({ kind: 'stall' })
    })

    const unsubscribe = opts.bus.subscribe({ sessionIds: [sessionId] }, (event) => {
      if (event.kind === 'turn.start' && observedPromptId === null) {
        observedPromptId = event.promptId
        if (ended.has(event.promptId)) resolveEnd()
        return
      }
      if (event.kind === 'error' && observedPromptId !== null && !ended.has(observedPromptId)) failures.push(event)
      if (event.kind === 'turn.end') {
        ended.add(event.promptId)
        if (event.promptId === observedPromptId) resolveEnd()
        return
      }
      if (event.kind === 'usage' && observedPromptId !== null && !ended.has(observedPromptId)) {
        if (typeof event.used === 'number' && Number.isFinite(event.used)) used += event.used
        if (typeof event.cached === 'number' && Number.isFinite(event.cached)) cached = (cached ?? 0) + event.cached
        return
      }
      if (
        event.kind === 'turn.stall'
        && event.promptId === observedPromptId
        && event.idleMs >= limits.stallMs
      ) {
        stalled = true
        waitController.abort()
        resolveStall()
      }
    })

    const onAbort = (): void => waitController.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()

    const abandon = async (): Promise<void> => {
      if (observedPromptId === null) return
      const deadline = Date.now() + ABANDON_TURN_TIMEOUT_MS
      let cancellationReturned = false
      const cancellation = Promise.resolve().then(() => opts.hub.cancel(sessionId)).then(() => {
        cancellationReturned = true
      }).catch((error: unknown) => {
        opts.logger.warn('取消会话失败，仍然等待 turn.end', { sessionId, error: errorMessage(error) })
      })
      await waitAtMost(cancellation, Math.max(0, deadline - Date.now()))
      if (!ended.has(observedPromptId)) await waitAtMost(end, Math.max(0, deadline - Date.now()))
      let quiescent = false
      if (cancellationReturned && ended.has(observedPromptId) && opts.quiescence) {
        const proofController = new AbortController()
        const proof = Promise.resolve().then(() => prove({ taskId, sessionId, worktree: requireTask(taskId).worktree }, proofController.signal)).then((value) => { quiescent = value }, () => {})
        await waitAtMost(proof, Math.max(0, deadline - Date.now()))
        proofController.abort()
      }
      if (!quiescent) {
        quarantined.add(taskId)
        await transition(taskId, { type: 'stopped', reason: 'interrupted', message: '无法确认执行进程已静止，worktree 已隔离，请人工确认后恢复。' })
      }
    }

    const promptResult = Promise.resolve().then(() => {
      throwIfAborted(signal)
      return opts.hub.promptAndWait(sessionId, prompt, {
        timeoutMs: limits.turnTimeoutMs,
        signal: waitController.signal,
      })
    }).then(
      (value) => ({ kind: 'result' as const, value }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    )

    try {
      const outcome = await Promise.race([promptResult, stall])
      if (outcome.kind === 'stall') {
        await promptResult
        await abandon()
        if (observedPromptId !== null) await addUsage(taskId, used, cached)
        return { kind: 'stalled', started: observedPromptId !== null }
      }

      if (outcome.kind === 'error') {
        const started = observedPromptId !== null
        if (started) await abandon()
        if (started) await addUsage(taskId, used, cached)
        if (stalled) return { kind: 'stalled', started }
        if (signal.aborted) return { kind: 'cancelled', started }
        if (outcome.error instanceof TridentError && outcome.error.code === 'timeout') {
          return { kind: 'timeout', error: outcome.error, started }
        }
        return quotaResult(errorMessage(outcome.error), started) ?? { kind: 'failed', error: outcome.error, started }
      }

      const started = observedPromptId !== null
      if (signal.aborted) {
        if (started) await abandon()
        if (started) await addUsage(taskId, used, cached)
        return { kind: 'cancelled', started }
      }
      if (started) await addUsage(taskId, used, cached)
      if (outcome.value.stopReason === 'error') {
        const refused = quotaResult(outcome.value.error ?? failures.at(-1)?.message ?? '', started)
        if (refused) return refused
      }
      if (started && outcome.value.stopReason !== 'error' && requireTask(taskId).quotaResume) {
        await updateTask(taskId, (task) => ({ ...task, quotaResume: { ...task.quotaResume!, waits: 0 }, updatedAt: now() }))
      }
      return {
        kind: 'done',
        reply: outcome.value.reply,
        stopReason: outcome.value.stopReason,
        error: outcome.value.error ?? null,
        started,
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
      if (limit !== undefined && !quarantined.has(taskId)) opts.tasks.finishTokens(agentId, day, used)
    }
  }

  const failAgentStep = async (taskId: string, step: TaskStep, reason: TaskAttentionReason, message: string): Promise<void> => {
    const task = requireTask(taskId)
    const fallback = step.kind === 'review' && (step.stage ?? 'peer') === 'peer'
      && step.agentId === task.reviewer && isReviewAgentFailure(reason)
      && !opts.tasks.steps(taskId).some((prior: SupervisorStep) => prior.cycle === task.cycle && prior.fallback)
      ? availableFallback(task) : null
    await changeStep(taskId, step, {
      status: 'failed', endedAt: now(), error: message,
      summary: fallback ? `${step.agentId} 审查出错，改由 ${fallback} 审查：${message}` : message,
      ...(fallback ? { fallback: { reviewer: fallback, reason } } : {}),
    })
    // A pending fallback remains reviewing so the queue can reserve the replacement's own slot.
    if (!fallback) await transition(taskId, { type: 'stopped', reason, message })
  }

  const stopForTurn = async (
    taskId: string,
    step: TaskStep,
    result: Exclude<TurnResult, { kind: 'done' }>,
    actor: string,
  ): Promise<boolean> => {
    if (quarantined.has(taskId)) {
      await changeStep(taskId, step, { status: 'cancelled', summary: '无法证明进程静止，worktree 已隔离', endedAt: now() })
      return true
    }
    if (result.kind === 'cancelled') {
      await changeStep(taskId, step, {
        status: 'cancelled',
        summary: `${actor}这一轮已取消`,
        endedAt: now(),
      })
      return true
    }
    const reason: TaskAttentionReason = result.kind === 'failed' && result.error instanceof TridentError && result.error.code === 'budget_exhausted'
      ? 'budget' : result.kind === 'timeout'
      ? 'turn_timeout'
      : result.kind === 'stalled'
        ? 'stalled'
        : 'agent_error'
    const message = result.kind === 'timeout'
      ? `${actor}的单轮执行超过 ${requireTask(taskId).limits.turnTimeoutMs}ms，已经取消。`
      : result.kind === 'stalled'
        ? `${actor}长时间没有产生事件，已经取消这一轮。`
        : errorMessage(result.error)
    if (result.kind === 'failed' && result.quotaHold) {
      await changeStep(taskId, step, { status: 'failed', summary: message, error: message, endedAt: now() })
      const observedHold = result.quotaHold
      // The continuation and one-time fuse refund must survive a crash together.
      const updated = await updateTask(taskId, (task) => {
        const hold = effectiveHold(observedHold.agentId, step.model) ?? observedHold
        const eligible = hold.kind === 'wait' && hold.until - now() <= (task.limits.maxQuotaWaitMs ?? 21_600_000)
          && (task.quotaResume?.waits ?? 0) < 2
        const updated = applySignal(task, eligible
          ? { type: 'quota_wait', purpose: step.purpose ?? null }
          : { type: 'stopped', reason: 'budget', message: formatQuotaHoldMessage(hold) }, now())
        opts.tasks.clearDispatch(taskId)
        return result.started && task.turnAllowance !== undefined
          ? { ...updated, turnAllowance: task.turnAllowance + 1 } : updated
      })
      if (updated.status === 'quota_wait') {
        leases.delete(taskId)
        kick()
      }
    } else await failAgentStep(taskId, step, reason, message)
    return true
  }

  const implementPurpose = (task: TaskRecord, steps: TaskStep[]): ImplementPurpose => {
    if (task.cycle > 1 && task.attempt === 1 && task.reviewRound === 0) return 'revise'
    if (task.quotaResume?.waits && task.quotaResume.status === 'implementing' && task.quotaResume.purpose) return task.quotaResume.purpose
    const previous = steps.findLast((step) => step.kind === 'gate' || step.kind === 'review')
    if (previous?.kind === 'gate' && previous.status === 'failed') return 'repair'
    if (previous?.kind === 'review' && previous.review?.verdict === 'request_changes') return 'rework'
    return 'first'
  }

  const openWorkerSession = async (task: TaskRecord, signal: AbortSignal): Promise<string> => {
    const session = await opts.hub.createSession(task.assignee, {
      cwd: task.worktree!,
      model: task.model,
      effort: task.effort,
      title: `任务 · ${task.title}`,
      tags: [`task:${task.id}`, 'worker'],
      access: 'workspace-write',
      hubTools: task.mode === 'lead',
      ...(task.mode === 'lead' ? { leadTaskId: task.id } : {}),
    }, signal)
    await updateTask(task.id, (current) => ({
      ...current,
      workerSessionId: session.id,
      updatedAt: now(),
    }))
    return session.id
  }

  const runImplementation = async (
    task: TaskRecord,
    org: OrgSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const budgetMessage = tokenBudgetMessage(task.assignee, tokenLimit(task.assignee))
    if (budgetMessage !== null) {
      await stopForBudget(task.id, budgetMessage)
      return
    }
    if (!(await worktreeExists(task))) {
      const message = `worktree 目录不见了：${task.worktree ?? '未记录'}`
      await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
      return
    }
    const detail = requireDetail(task.id)
    const purpose = resumeTurns.delete(task.id) ? 'resume' : implementPurpose(task, detail.steps)
    let step = await openStep(task.id, {
      kind: 'implement',
      cycle: task.cycle,
      attempt: task.attempt,
      purpose,
      agentId: task.assignee,
      model: task.model,
      sessionId: task.workerSessionId,
      status: 'running',
      summary: `开始第 ${task.attempt} 次实现`,
      startedAt: now(),
      endedAt: null,
    })

    let sessionId = task.workerSessionId
    const priorSession = sessionRecord(sessionId)
    const reusable = priorSession !== null && (priorSession.status === 'idle' || priorSession.status === 'error')
      && (task.mode !== 'lead' || (priorSession.leadTaskId === task.id && priorSession.hubTools !== false))
    let newSession = false
    let diffForNewSession: string | null = null

    if (!reusable) {
      if (purpose === 'repair' || purpose === 'rework') {
        const status = priorSession?.status ?? '不存在'
        const message = `执行者的会话不能再用了（当前状态：${status}）；请由负责人 revise 后用新会话继续。`
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'agent_error', message })
        return
      }
      if (purpose === 'revise') {
        try {
          diffForNewSession = await opts.worktrees.diff(taskInfo(task), signal)
        } catch (error) {
          if (signal.aborted) {
            await changeStep(task.id, step, { status: 'cancelled', summary: '实现已取消', endedAt: now() })
            return
          }
          const message = `无法读取现有改动：${errorMessage(error)}`
          await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
          await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
          return
        }
      }
      try {
        sessionId = await openWorkerSession(task, signal)
        newSession = true
        step = await changeStep(task.id, step, { sessionId })
      } catch (error) {
        if (signal.aborted) {
          await changeStep(task.id, step, { status: 'cancelled', summary: '实现已取消', endedAt: now() })
          return
        }
        const message = `无法打开执行者会话：${errorMessage(error)}`
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'agent_error', message })
        return
      }
    }

    if (sessionId === null) throw new TridentError('internal', `任务 ${task.id} 没有执行者会话。`)
    const latestGate = detail.steps.findLast((candidate) => candidate.gate !== undefined)?.gate
    const latestReview = detail.steps.findLast((candidate) => candidate.review !== undefined)?.review
    const latestDecision = detail.steps.findLast((candidate) => candidate.decision !== undefined)
    const context = promptContext(requireTask(task.id), org)
    const attention = rememberedAttention.get(task.id)
    const promptTask = purpose === 'revise' && attention !== undefined ? { ...task, attention } : task
    const buildRevisePrompt = (targetSessionId: string, diff: string | null, context: TaskPromptContext): string => {
      const completed = detail.steps.some((entry) => entry.kind === 'implement' && entry.status === 'passed' && entry.sessionId === targetSessionId)
      // A reusable hub session may never have delivered the assignment to its runtime.
      const record = sessionRecord(targetSessionId)
      const canContinue = completed && !!record?.externalId && canContinueSession(record)
      const note = latestDecision?.decision?.note ?? null
      if (canContinue) return revisePrompt(promptTask, org.project, note, diff, context)
      const previous = detail.steps.findLast((entry) => entry.cycle === task.cycle - 1 && entry.kind !== 'decision')
      const previousFailure = previous?.status === 'failed' ? previous.error ?? previous.summary : undefined
      return revisePrompt(promptTask, org.project, note, diff, { ...context, includeAssignment: true, previousFailure })
    }
    let prompt = purpose === 'resume'
      ? leadResumePrompt(requireTask(task.id), org)
      : purpose === 'first'
        ? workerPrompt(task, org.project, context)
        : purpose === 'repair' && latestGate !== undefined
          ? repairPrompt(task, latestGate, context)
          : purpose === 'rework' && latestReview !== undefined
            ? reworkPrompt(task, latestReview, context)
            : buildRevisePrompt(sessionId, diffForNewSession, context)

    let result = await runTurn(task.id, sessionId, prompt, task.limits, signal, task.model)
    if (purpose === 'revise') rememberedAttention.delete(task.id)

    // Budget refusal does not mean the reused session failed to resume.
    if (result.kind === 'failed' && result.error instanceof TridentError && result.error.code === 'budget_exhausted') {
      await stopForTurn(task.id, step, result, '执行者')
      return
    }

    if (
      result.kind === 'failed'
      && !result.started
      && (purpose === 'repair' || purpose === 'rework')
      && !(result.error instanceof TridentError && result.error.code === 'budget_exhausted')
    ) {
      const message = `执行者的会话不能再用了（${errorMessage(result.error)}）；请由负责人 revise 后用新会话继续。`
      await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
      await transition(task.id, { type: 'stopped', reason: 'agent_error', message })
      return
    }

    // A reused session can fail before this turn starts because its runtime can
    // no longer resume it. Revise is the one prompt capable of bootstrapping a
    // replacement with both the full brief and the current diff.
    if (result.kind === 'failed' && !result.started && (purpose === 'revise' || purpose === 'resume') && !newSession && !signal.aborted
      && !(result.error instanceof TridentError && result.error.code === 'budget_exhausted')) {
      try {
        diffForNewSession = await opts.worktrees.diff(taskInfo(requireTask(task.id)), signal)
        sessionId = await openWorkerSession(requireTask(task.id), signal)
        step = await changeStep(task.id, step, { sessionId })
        prompt = purpose === 'resume' ? leadResumePrompt(requireTask(task.id), org)
          : buildRevisePrompt(sessionId, diffForNewSession, promptContext(requireTask(task.id), org))
        result = await runTurn(task.id, sessionId, prompt, task.limits, signal, task.model)
      } catch (error) {
        result = signal.aborted
          ? { kind: 'cancelled', started: false }
          : { kind: 'failed', error, started: false }
      }
    }

    if (result.kind !== 'done') {
      await stopForTurn(task.id, step, result, '执行者')
      return
    }
    if (result.stopReason === 'error') {
      const message = result.error ?? '执行者会话以 error 结束，但没有说明原因。'
      await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
      await transition(task.id, { type: 'stopped', reason: 'agent_error', message })
      return
    }

    const report = parseWorkerReport(result.reply)
    await changeStep(task.id, step, {
      status: 'passed',
      summary: report.summary || '执行者已交回这一轮结果',
      report,
      endedAt: now(),
    })
    if (task.mode === 'lead') leadBoundaries.add(task.id)
    else await transition(task.id, { type: 'worker_done' })
  }

  const quarantineTask = async (task: TaskRecord, message: string): Promise<void> => {
    quarantined.add(task.id)
    if (!leases.has(task.id)) leases.set(task.id, { agentId: task.assignee, owner: null })
    await transition(task.id, { type: 'stopped', reason: 'interrupted', message: `${message}；worktree 已隔离，请人工确认后恢复。` })
  }

  const runPreparation = async (
    task: TaskRecord,
    org: OrgSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const step = await openStep(task.id, {
      kind: 'prepare',
      cycle: task.cycle,
      attempt: task.attempt,
      agentId: null,
      model: null,
      sessionId: null,
      status: 'running',
      summary: '准备独立 worktree',
      startedAt: now(),
      endedAt: null,
    })
    try {
      const batch = task.parentTaskId ? opts.tasks.batches().find((entry) => entry.childIds.includes(task.id)) : null
      if (task.parentTaskId && (!batch || batch.snapshot.commit !== task.snapshotRef)) {
        throw new TridentError('conflict', '子任务没有可恢复的批次快照。')
      }
      const baseRef = batch ? batch.snapshot.commit
        : (await opts.worktrees.preflight(task.project, org.project.gate.protectedFiles, signal)).baseRef
      // Ownership precedes checkout/setup, so restart never mistakes a live preparation for an orphan.
      await updateTask(task.id, (current) => ({ ...current, baseRef, branch: `trident/${task.id}`,
        worktree: join(task.project, '.trident', 'worktrees', task.id) }))
      const info = batch ? await opts.worktrees.createFromSnapshot({ snapshot: batch.snapshot, name: task.id,
        setup: org.project.setup, env: { TRIDENT_TASK_ID: task.id }, signal }) : await opts.worktrees.create({
        project: task.project,
        name: task.id,
        baseRef,
        setup: org.project.setup,
        env: { TRIDENT_TASK_ID: task.id },
        signal,
      })
      await changeStep(task.id, step, { status: 'passed', summary: 'worktree 已准备好', endedAt: now() })
      await transition(task.id, {
        type: 'prepared',
        baseRef: info.baseRef,
        branch: info.branch,
        worktree: info.path,
      })
    } catch (error) {
      if (unsafeProcesses(errorMessage(error))) {
        const detail = error instanceof TridentError ? error.detail as { quarantinedWorktree?: WorktreeInfo } | undefined : undefined
        const info = detail?.quarantinedWorktree
        if (info) await updateTask(task.id, (current) => ({ ...current, worktree: info.path, branch: info.branch, baseRef: info.baseRef }))
        await changeStep(task.id, step, { status: 'failed', summary: errorMessage(error), error: errorMessage(error), endedAt: now() })
        await quarantineTask(requireTask(task.id), errorMessage(error))
        return
      }
      await updateTask(task.id, (current) => ({ ...current, worktree: null, branch: null, baseRef: current.parentTaskId ? current.snapshotRef ?? null : null }))
      if (signal.aborted) {
        await changeStep(task.id, step, { status: 'cancelled', summary: '准备已取消', endedAt: now() })
        return
      }
      const message = errorMessage(error)
      await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
      await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
    }
  }

  const reviewablePatchHash = async (task: TaskRecord, signal: AbortSignal): Promise<string | undefined> => {
    try {
      return patchHash(await opts.worktrees.diff(taskInfo(task), signal))
    } catch (error) {
      throwIfAborted(signal)
      // Missing evidence disables the shortcut without blocking the ordinary gate or revision.
      opts.logger.warn('无法核对补丁哈希，重试时需要重新运行闸门', { taskId: task.id, error: errorMessage(error) })
      return undefined
    }
  }

  const runTaskGate = async (
    task: TaskRecord,
    org: OrgSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const step = await openStep(task.id, {
      kind: 'gate',
      cycle: task.cycle,
      attempt: task.attempt,
      agentId: null,
      model: null,
      sessionId: null,
      status: 'running',
      summary: '运行闸门',
      startedAt: now(),
      endedAt: null,
    })
    try {
      if (!(await worktreeExists(task))) {
        const message = `worktree 目录不见了：${task.worktree ?? '未记录'}`
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
        return
      }
      if (task.mode === 'lead' && (childrenOf(task.id).some((child) => !FINAL_STATUSES.includes(child.status))
        || task.acceptIntents?.length || task.integrationConflicts?.length)) {
        const result: GateResult = { passed: false, changedFiles: [], commands: [], startedAt: now(), endedAt: now(),
          findings: [{ source: 'rule', id: 'subtasks', severity: 'error', file: null, line: null, message: '子任务或集成决定尚未完成。' }] }
        await changeStep(task.id, step, { status: 'failed', summary: '子任务尚未完成', gate: result, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'setup_failed', message: '子任务尚未完成，不能审查集成结果。' })
        return
      }
      const info = taskInfo(task)
      const changedFiles = await opts.worktrees.changedFiles(info, signal)
      const logDir = await opts.worktrees.runDir(task.project, task.id)
      // Bind the evidence to the input patch, even if a gate command edits the worktree.
      const gatePatchHash = task.reviewer ? await reviewablePatchHash(task, signal) : undefined
      const result = await gate({
        worktree: info.path,
        spec: org.project.gate,
        changedFiles,
        allowedFiles: task.files,
        logDir,
        logPrefix: `gate-c${task.cycle}-a${task.attempt}`,
        signal,
      })
      const unsafe = result.findings.find((finding) => unsafeProcesses(finding.message))
      if (unsafe) throw new TridentError('cancelled', unsafe.message)
      if (result.passed) {
        await changeStep(task.id, step, { status: 'passed', summary: '闸门通过', gate: result, gatePatchHash, endedAt: now() })
        await transition(task.id, { type: 'gate_passed' })
      } else {
        const summary = gateFailureSummary(result)
        await changeStep(task.id, step, { status: 'failed', summary, gate: result, endedAt: now() })
        await transition(task.id, { type: 'gate_failed', message: summary })
      }
    } catch (error) {
      if (unsafeProcesses(errorMessage(error))) {
        const detail = error instanceof TridentError ? error.detail as { quarantinedWorktree?: WorktreeInfo } | undefined : undefined
        const info = detail?.quarantinedWorktree
        if (info) await updateTask(task.id, (current) => ({ ...current, worktree: info.path, branch: info.branch, baseRef: info.baseRef }))
        await changeStep(task.id, step, { status: 'failed', summary: errorMessage(error), error: errorMessage(error), endedAt: now() })
        await quarantineTask(requireTask(task.id), errorMessage(error))
        return
      }
      if (signal.aborted) {
        await changeStep(task.id, step, { status: 'cancelled', summary: '闸门已取消', endedAt: now() })
        return
      }
      const message = errorMessage(error)
      await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
      await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
    }
  }

  const runReview = async (
    task: TaskRecord,
    org: OrgSpec,
    signal: AbortSignal,
  ): Promise<void> => {
    const stage = task.reviewStage ?? 'peer'
    // Org reads and hold recovery can change selection after dispatch; keep the peer whose capacity was reserved.
    const reviewerId = stage === 'final' ? task.finalReviewer ?? null : leases.get(task.id)?.agentId ?? null
    const reviewer = org.members.find((member) => member.agentId === reviewerId)
    const budgetMessage = reviewerId === null
      ? null
      : tokenBudgetMessage(reviewerId, tokenLimit(reviewerId))
    if (budgetMessage !== null) {
      await stopForBudget(task.id, budgetMessage)
      return
    }
    if (!(await worktreeExists(task))) {
      const message = `worktree 目录不见了：${task.worktree ?? '未记录'}`
      await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
      return
    }
    const model = reviewer?.models?.[task.tier] ?? null
    let step = await openStep(task.id, {
      kind: 'review',
      stage,
      cycle: task.cycle,
      attempt: task.attempt,
      agentId: reviewerId,
      model,
      sessionId: null,
      status: 'running',
      summary: `第 ${task.reviewRound} 轮${stage === 'final' ? '终审' : '审查'}`,
      startedAt: now(),
      endedAt: null,
    })
    let sessionId: string | null = null
    try {
      if (reviewerId === null) throw new TridentError('internal', `任务 ${task.id} 没有审查者。`)
      if (reviewer === undefined || !reviewer.active || reviewer.reach !== 'hub') {
        throw new TridentError('agent_unavailable', `审查者 ${reviewerId} 不是启用中的 hub 成员。`)
      }
      const steps = opts.tasks.steps(task.id)
      const gateStep: SupervisorStep | undefined = steps.findLast((candidate) => candidate.kind === 'gate')
      const peer = stage === 'final' ? steps.findLast((candidate) =>
        candidate.kind === 'review' && (candidate.stage ?? 'peer') === 'peer'
        && ((candidate.cycle === task.cycle && candidate.attempt === task.attempt)
          || (task.attempt === 0 && gateStep !== undefined && candidate.seq > gateStep.seq))
        && candidate.status === 'passed' && candidate.review?.verdict === 'approve',
      )?.review ?? null : null
      if (stage === 'final' && peer === null) {
        const message = '终审缺少本轮同级审查的通过结论。'
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'review_unusable', message })
        return
      }
      const session = await opts.hub.createSession(reviewerId, {
        cwd: task.worktree!,
        model,
        effort: reviewer.efforts?.review ?? null,
        title: `审查 · ${task.title} · 第 ${task.reviewRound} 轮${stage === 'final' ? ' · 终审' : ''}`,
        tags: [`task:${task.id}`, 'reviewer'],
        access: 'read-only',
        hubTools: false,
      }, signal)
      sessionId = session.id
      step = await changeStep(task.id, step, { sessionId })
      const info = taskInfo(task)
      let diff: string
      try {
        diff = await opts.worktrees.diff(info, signal)
      } catch (error) {
        if (signal.aborted) throw error
        const message = `无法读取待审查的补丁：${errorMessage(error)}`
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
        return
      }
      if (task.attempt === 0 && gateStep?.gatePatchHash !== patchHash(diff)) {
        const message = '当前补丁与闸门通过时不同，请重新运行实现和闸门。'
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'setup_failed', message })
        return
      }
      const report: WorkerReport | null = requireDetail(task.id).steps.findLast(
        (candidate) => candidate.report !== undefined,
      )?.report ?? null
      let turn = await runTurn(
        task.id,
        sessionId,
        reviewPrompt(
          task,
          org.project,
          diff,
          report,
          gateStep?.gate ?? null,
          requireDetail(task.id).steps
            .filter((candidate) => candidate.kind === 'decision')
            .sort((left, right) => left.seq - right.seq)
            .flatMap((candidate) => candidate.decision?.action === 'revise' && candidate.decision.note !== null && candidate.decision.note.trim().length > 0
              ? [candidate.decision.note]
              : []),
          peer,
          promptContext(requireTask(task.id), org),
        ),
        task.limits,
        signal,
        model,
      )
      if (turn.kind !== 'done') {
        await stopForTurn(task.id, step, turn, '审查者')
        return
      }
      if (turn.stopReason === 'error') {
        const message = turn.error ?? '审查者会话以 error 结束，但没有说明原因。'
        await failAgentStep(task.id, step, 'agent_error', message)
        return
      }
      let verdict = parseReviewVerdict(turn.reply)
      if (verdict === null) {
        const retryBudgetMessage = tokenBudgetMessage(reviewerId, tokenLimit(reviewerId))
        if (retryBudgetMessage !== null) {
          await changeStep(task.id, step, {
            status: 'failed',
            summary: retryBudgetMessage,
            error: retryBudgetMessage,
            endedAt: now(),
          })
          await stopForBudget(task.id, retryBudgetMessage)
          return
        }
        const retryContext = promptContext(requireTask(task.id), org)
        // Only send the short retry prompt when the backing runtime can actually resume this conversation;
        // otherwise the next turn starts a fresh conversation and needs the full review prompt.
        const retryPrompt = canContinueSession(sessionRecord(sessionId))
          ? reviewRetryPrompt(retryContext)
          : reviewPrompt(
            requireTask(task.id),
            org.project,
            diff,
            report,
            gateStep?.gate ?? null,
            notesOf(task.id),
            peer,
            retryContext,
          )
        turn = await runTurn(task.id, sessionId, retryPrompt, task.limits, signal, model)
        if (turn.kind !== 'done') {
          await stopForTurn(task.id, step, turn, '审查者')
          return
        }
        if (turn.stopReason === 'error') {
          const message = turn.error ?? '审查者会话以 error 结束，但没有说明原因。'
          await failAgentStep(task.id, step, 'agent_error', message)
          return
        }
        verdict = parseReviewVerdict(turn.reply)
      }
      if (verdict === null) {
        const message = '审查者连续两次都没有交回可用的结构化结论。'
        await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'review_unusable', message })
        return
      }

      await changeStep(task.id, step, {
        status: 'passed',
        summary: verdict.summary || (verdict.verdict === 'approve' ? '审查通过' : '审查要求修改'),
        review: verdict,
        endedAt: now(),
      })
      await transition(task.id, verdict.verdict === 'approve'
        ? { type: 'review_approved' }
        : { type: 'review_changes', message: verdict.summary || '审查要求修改' })
    } catch (error) {
      if (signal.aborted) {
        await changeStep(task.id, step, { status: 'cancelled', summary: '审查已取消', endedAt: now() })
        return
      }
      const message = errorMessage(error)
      await failAgentStep(task.id, step, 'agent_error', message)
    } finally {
      if (sessionId !== null) await safeCloseSession(sessionId, '审查者')
    }
  }

  const processTask = async (taskId: string, signal: AbortSignal): Promise<void> => {
    const loaded = await loadOrg(requireTask(taskId).project, knownAgents())
    if (signal.aborted) return
    if (loaded.org === null) {
      await transition(taskId, {
        type: 'stopped',
        reason: 'setup_failed',
        message: orgProblem(loaded.file, loaded.problems),
      })
      return
    }

    const task = requireTask(taskId)
    if (!ACTIVE_STATUSES.includes(task.status) || signal.aborted) return
    if (task.status === 'preparing') await runPreparation(task, loaded.org, signal)
    else if (task.status === 'implementing') await runImplementation(task, loaded.org, signal)
    else if (task.status === 'gating') await runTaskGate(task, loaded.org, signal)
    else await runReview(task, loaded.org, signal)
  }

  const cancelScheduleTimer = (): void => {
    scheduleTimer?.cancel()
    scheduleTimer = null
  }

  const armScheduleTimer = (wakeAt: number): void => {
    cancelScheduleTimer()
    if (!accepting || !ready) return
    let fired = false
    const timer = setScheduleTimer(() => {
      fired = true
      scheduleTimer = null
      kick()
    }, Math.max(0, wakeAt - now()))
    scheduleTimer = fired ? null : timer
  }

  const treeBusy = (parentId: string): boolean => [requireTask(parentId), ...childrenOf(parentId)]
    .some((task) => active.has(task.id) && !startingLeads.has(task.id))

  const proveTreeQuiet = async (parent: TaskRecord, signal: AbortSignal): Promise<boolean> => {
    if (treeBusy(parent.id)) return false
    if (quietLeads.has(parent.id)) return true
    for (const task of [parent, ...childrenOf(parent.id)]) {
      if (!task.worktree) continue
      if (!await releaseQuarantine(task, signal)) {
        if (ACTIVE_STATUSES.includes(task.status) || task.status === 'waiting') {
          await quarantineTask(requireTask(task.id), `无法证明任务树进程静止：${proofDetails.get(task.id) ?? task.worktree}`)
        } else quarantined.add(task.id)
        if (parent.id !== task.id && (ACTIVE_STATUSES.includes(requireTask(parent.id).status) || requireTask(parent.id).status === 'waiting')) {
          await quarantineTask(requireTask(parent.id), `子任务 ${task.id} 尚未静止`)
        }
        return false
      }
    }
    quietLeads.add(parent.id)
    return true
  }

  const collectBatches = async (): Promise<void> => {
    for (const batch of opts.tasks.batches()) {
      if (batch.childIds.some((id) => {
        const task = opts.tasks.get(id)
        return task && (!FINAL_STATUSES.includes(task.status) || opts.tasks.journals().some((entry) => entry.taskId === id)
          || requireTask(batch.parentTaskId).acceptIntents?.some((entry) => entry.taskId === id))
      })) continue
      await opts.worktrees.removeSnapshot(batch.snapshot)
      opts.tasks.removeBatch(batch.snapshot.ref)
    }
  }

  const finishIntent = async (parentId: string, taskId: string, error?: unknown): Promise<void> => {
    const parent = transaction(() => {
      const current = requireTask(parentId)
      const conflicts = (current.integrationConflicts ?? []).filter((entry) => entry.taskId !== taskId)
      if (error !== undefined) conflicts.push({ taskId, message: errorMessage(error) })
      return opts.tasks.update({ ...current, acceptIntents: (current.acceptIntents ?? []).filter((entry) => entry.taskId !== taskId),
        integrationConflicts: conflicts, updatedAt: now() })
    })
    publishTask(parent)
  }

  const drainIntents = async (parentId: string, signal: AbortSignal, ending = false): Promise<void> => {
    const pending = [...(requireTask(parentId).acceptIntents ?? [])].sort((a, b) => a.seq - b.seq)
    while (pending.length) {
      throwIfAborted(signal)
      // A held exit can unblock earlier intents. Reconsider FIFO order after each decision.
      const next = treeRecoveryBlocked(parentId) ? pending.findIndex(({ taskId }) => {
        const journal = journalFor(taskId)
        return journal?.phase === 'conflict' || FINAL_STATUSES.includes(requireTask(taskId).status)
          || (!journal && (ending || !!requireTask(parentId).ending))
      }) : 0
      if (next < 0) return
      const intent = pending.splice(next, 1)[0]!
      const child = requireTask(intent.taskId)
      const step = opts.tasks.steps(child.id).findLast((entry) => entry.kind === 'decision' && entry.status === 'running' && entry.decision?.action === 'accept')
      if (FINAL_STATUSES.includes(child.status)) { await finishIntent(parentId, child.id); continue }
      // Applying journals must roll forward even when termination cancelled the queued remainder.
      const journal = opts.tasks.journals().find((entry) => entry.taskId === child.id)
      if ((ending || requireTask(parentId).ending) && (!journal || journal.phase === 'conflict')) {
        if (step) await changeStep(child.id, step, { status: 'cancelled', summary: '父任务结束，取消待处理验收', endedAt: now() })
        await finishIntent(parentId, child.id)
        continue
      }
      try {
        const { org } = await loadValidOrg(child.project)
        if (requireTask(parentId).ending && (!journal || journal.phase === 'conflict')) {
          if (step) await changeStep(child.id, step, { status: 'cancelled', summary: '父任务结束，取消待处理验收', endedAt: now() })
          await finishIntent(parentId, child.id)
          continue
        }
        const decision = step ?? await decisionStep(child, { action: 'accept', note: intent.note ?? undefined }, intent.by, '恢复子任务验收意图')
        await decideAccept(child, { action: 'accept', apply: intent.apply }, org, decision, signal)
        await finishIntent(parentId, child.id)
      } catch (error) {
        // An interrupted drain retains the durable intent for startup, rather than losing a decision.
        if (signal.aborted) throw error
        if (step && opts.tasks.steps(child.id).find((entry) => entry.seq === step.seq)?.status === 'running') {
          await changeStep(child.id, step, { status: 'failed', summary: errorMessage(error), error: errorMessage(error), endedAt: now() })
        }
        await finishIntent(parentId, child.id, error)
        if (treeRecoveryBlocked(parentId)) {
          quietLeads.delete(parentId)
          const parent = requireTask(parentId)
          if (ACTIVE_STATUSES.includes(parent.status) || parent.status === 'waiting') await quarantineTask(parent, '子任务验收或清理尚未恢复，禁止继续集成')
          return
        }
      }
    }
  }

  const treeRecoveryBlocked = (parentId: string): boolean => {
    const ids = new Set([parentId, ...childrenOf(parentId).map((child) => child.id)])
    return opts.tasks.journals().some((entry) => ids.has(entry.taskId))
      || opts.tasks.cleanups().some((entry) => ids.has(entry.taskId))
      || [...ids].some((id) => quarantined.has(id))
  }

  const recoverLeadTree = async (parentId: string, signal: AbortSignal): Promise<boolean> => {
    quietLeads.delete(parentId)
    if (!await proveTreeQuiet(requireTask(parentId), signal)) return false
    await recoverAcceptancesInner(undefined, parentId, signal)
    for (const cleanup of opts.tasks.cleanups().filter((entry) => entry.action !== 'accept'
      && (entry.taskId === parentId || opts.tasks.get(entry.taskId)?.parentTaskId === parentId))) {
      const task = requireTask(cleanup.taskId)
      await cleanupEvidence(task)
      const step = opts.tasks.steps(task.id).find((entry) => entry.seq === cleanup.decisionSeq)!
      await finalizeEndingTask(task, cleanup.action as 'reject' | 'cancel', step.decision!.by, step.decision!.note)
    }
    await drainIntents(parentId, signal)
    return !treeRecoveryBlocked(parentId) && !requireTask(parentId).acceptIntents?.length
  }

  const coordinateLead = async (parentId: string, signal: AbortSignal): Promise<void> => {
    let parent = requireTask(parentId)
    if (parent.mode !== 'lead' || parent.ending || FINAL_STATUSES.includes(parent.status) || treeBusy(parentId)) return
    const boundary = leadBoundaries.has(parentId) && parent.status === 'implementing'
    if (parent.status !== 'implementing') leadBoundaries.delete(parentId)
    if (!boundary && parent.status !== 'waiting' && !(parent.acceptIntents?.length)) return
    if (!await recoverLeadTree(parentId, signal)) {
      parent = requireTask(parentId)
      if (!parent.ending && (ACTIVE_STATUSES.includes(parent.status) || parent.status === 'waiting')) {
        await quarantineTask(parent, '任务树仍有未恢复的验收、清理日志或隔离进程')
      }
      return
    }
    parent = requireTask(parentId)
    if (parent.ending || parent.status === 'needs_attention') return
    const pending = childrenOf(parentId).filter((child) => child.status === 'queued' && !child.snapshotRef)
    if (pending.length > 0 && (boundary || parent.status === 'waiting')) {
      if (!parent.worktree || !await worktreeExists(parent)) {
        await transition(parentId, { type: 'stopped', reason: 'setup_failed', message: 'lead worktree 不存在，不能发布子任务快照。' })
        return
      }
      await opts.worktrees.withTargetLock(parent.worktree, async () => {
        const snapshot = await opts.worktrees.snapshot({ project: parent.project, target: parent.worktree!, name: parent.id, signal })
        let published = false
        try {
          await opts.worktrees.verifySnapshot(snapshot, signal)
          throwIfAborted(signal)
          const children = transaction(() => {
            if (requireTask(parentId).ending) throw new TridentError('conflict', '父任务正在结束。')
            const batch = pending.map((child) => requireTask(child.id)).filter((child) => child.status === 'queued' && !child.snapshotRef)
            opts.tasks.putBatch({ parentTaskId: parentId, snapshot, childIds: batch.map((child) => child.id) })
            return batch.map((child) => opts.tasks.update({ ...child, snapshotRef: snapshot.commit, baseRef: snapshot.commit, updatedAt: now() }))
          })
          published = true
          for (const child of children) publishTask(child)
        } finally {
          if (!published) await opts.worktrees.removeSnapshot(snapshot)
        }
      }, signal)
    }
    await collectBatches()
    if (boundary) {
      leadBoundaries.delete(parentId)
      const children = childrenOf(parentId)
      if (children.every((child) => FINAL_STATUSES.includes(child.status)) && !(requireTask(parentId).integrationConflicts?.length)) {
        await transition(parentId, { type: 'worker_done' })
        return
      }
      await transition(parentId, { type: 'wait' })
    }
    parent = requireTask(parentId)
    if (parent.status !== 'waiting' || parent.ending || parent.acceptIntents?.length) return
    const children = childrenOf(parentId)
    if (!children.every((child) => SETTLED_STATUSES.includes(child.status))) {
      leadReady.delete(parentId)
      opts.tasks.clearDispatch(parentId)
      return
    }
    const phase = children.every((child) => FINAL_STATUSES.includes(child.status)) && !parent.integrationConflicts?.length ? 'gate' : 'resume'
    const seq = opts.tasks.dispatchSequence(parentId, `lead:${parent.cycle}:${parent.attempt}:${phase}`)
    leadReady.set(parentId, phase)
    if (parent.enqueueSeq !== seq) await updateTask(parentId, (current) => ({ ...current, enqueueSeq: seq }))
  }

  const rescanParents = (): void => {
    for (const parentId of [...dirtyParents]) {
      if (opts.tasks.get(parentId)?.mode !== 'lead') { dirtyParents.delete(parentId); continue }
      if (parentChains.has(parentId) || treeBusy(parentId)) continue
      dirtyParents.delete(parentId)
      const controller = new AbortController()
      coordinationControllers.add(controller)
      coordinating.add(parentId)
      const operation = withParent(parentId, () => coordinateLead(parentId, controller.signal)).catch(async (error: unknown) => {
        if (!controller.signal.aborted) {
          const parent = requireTask(parentId)
          if (ACTIVE_STATUSES.includes(parent.status) || parent.status === 'waiting') {
            await transition(parentId, { type: 'stopped', reason: 'setup_failed', message: `任务树协调失败：${errorMessage(error)}` })
          }
          opts.logger.warn('任务树协调失败，保留可恢复状态', { parentId, error: errorMessage(error) })
        }
      }).finally(() => {
        coordinating.delete(parentId)
        coordinationControllers.delete(controller)
        kick()
      })
      coordinations.add(operation)
      void operation.then(() => coordinations.delete(operation), () => coordinations.delete(operation))
    }
  }

  const scanNotices = (tasks: TaskRecord[]): number | null => {
    const adapter = opts.decisionNotices
    if (!adapter || !accepting) return null
    const timestamp = now()
    const since = new Map<string, number>()
    for (const task of tasks) {
      if (task.parentTaskId === null && DECISION_STATUSES.includes(task.status)) {
        since.set(task.project, Math.min(since.get(task.project) ?? noticeDay(timestamp), task.updatedAt))
      }
    }
    const ledgers = new Map<string, DecisionNoticeLedger>()
    let retryAt = Infinity
    const failed = (project: string, error: unknown): void => {
      opts.logger.warn('决策通知未能入队', { project, error: errorMessage(error) })
      retryAt = timestamp + 60_000
    }
    for (const [project, start] of since) {
      try {
        const ledger = adapter.ledger(project, start)
        if (ledger) ledgers.set(project, ledger)
      } catch (error) { failed(project, error) }
    }
    const plan = planDecisionNotices(tasks, waiters, ledgers, timestamp)
    for (const notice of plan.notices) {
      try { adapter.send(notice) } catch (error) { failed(notice.project, error) }
    }
    const next = Math.min(plan.wakeAt ?? Infinity, retryAt)
    return Number.isFinite(next) ? next : null
  }

  const runQueue = async (): Promise<void> => {
    await refreshQuotaHolds()
    let all = opts.tasks.list({ limit: ALL_TASKS_LIMIT })
    for (const project of new Set(all.map((task) => task.project))) {
      const loaded = await loadOrg(project, knownAgents())
      if (loaded.org === null) loadedOrgs.delete(project)
      else loadedOrgs.set(project, loaded.org)
    }
    if (!accepting || !ready) return
    rescanParents()
    if (!accepting) return
    all = opts.tasks.list({ limit: ALL_TASKS_LIMIT })
    // Store-owned readiness retains FIFO position while capacity is busy, but not while held.
    const quotaReady = new Set<string>()
    let quotaWakeAt: number | null = null
    for (const task of all.filter((entry) => entry.status === 'quota_wait' && !active.has(entry.id) && !blockedDecisions.has(entry.id))) {
      const executor = quotaExecutor(task)
      if (!task.quotaResume || executor === null) {
        await transition(task.id, { type: 'stopped', reason: 'agent_error', message: '额度等待缺少可续跑的回合或执行者。' })
        opts.tasks.clearDispatch(task.id)
        continue
      }
      const member = loadedOrgs.get(task.project)?.members.find((entry) => entry.agentId === executor)
      const eligible = nextStart(member?.schedule, Math.max(now(), effectiveHold(executor, quotaModel(task))?.until ?? now()))
      if (eligible > now()) {
        opts.tasks.clearDispatch(task.id)
        quotaWakeAt = quotaWakeAt === null ? eligible : Math.min(quotaWakeAt, eligible)
        continue
      }
      quotaReady.add(task.id)
      await serial(task.id, () => {
        const current = requireTask(task.id)
        if (current.status !== 'quota_wait') return
        const updated = transaction(() => {
          const enqueueSeq = opts.tasks.dispatchSequence(task.id, 'quota_resume')
          return current.enqueueSeq === enqueueSeq ? null : opts.tasks.update({ ...current, enqueueSeq })
        })
        if (updated) publishTask(updated)
      })
    }
    all = opts.tasks.list({ limit: ALL_TASKS_LIMIT })
    // Dispatch ownership is global even while a waiting/queued task is proving its start barrier.
    const reservations = all.filter((task) => ACTIVE_STATUSES.includes(task.status)
      || ((task.status === 'queued' || task.status === 'waiting' || task.status === 'quota_wait') && active.has(task.id)))
    const candidates = all.filter((task) => !active.has(task.id) && !blockedDecisions.has(task.id)
      && !treeEnding(task) && !blockedDecisions.has(rootOf(task).id)
      && !(task.mode === 'lead' && childrenOf(task.id).some((child) => blockedDecisions.has(child.id)))
      && !parentChains.has(rootOf(task).id) && !coordinating.has(rootOf(task).id)
      && !leadBoundaries.has(task.id) && !quarantined.has(task.id)
      && !(task.mode === 'lead' && childrenOf(task.id).some((child) => active.has(child.id)))
      && (!task.parentTaskId || !!task.snapshotRef)
      && (task.status === 'queued' || (task.status === 'quota_wait' && quotaReady.has(task.id)) || ACTIVE_STATUSES.includes(task.status) || (task.status === 'waiting' && leadReady.has(task.id))))
    const sequence = (task: TaskRecord): number => task.status === 'reviewing'
      ? opts.tasks.dispatchSequence(task.id, `review:${task.cycle}:${task.attempt}:${task.reviewStage}`)
      : task.enqueueSeq ?? 0
    const ordered = candidates.map((task) => ({ task, seq: sequence(task) }))
      .sort((a, b) => a.seq - b.seq || a.task.id.localeCompare(b.task.id))
    const quotaWakeups = opts.tasks.quotaHolds().flatMap((hold) => [hold.until,
      ...(quotaChecks.has(hold.agentId) ? [quotaChecks.get(hold.agentId)!.next] : [])])
    quotaWakeups.push(...usageMembers().map((agent) => (usageAttempts.get(agent.id) ?? now()) + 10 * 60_000))
    let wakeAt: number | null = quotaWakeups.length > 0 ? Math.min(...quotaWakeups) : null
    const noticeWakeAt = scanNotices(all)
    if (noticeWakeAt !== null) wakeAt = Math.min(wakeAt ?? Infinity, noticeWakeAt)
    if (quotaWakeAt !== null) wakeAt = wakeAt === null ? quotaWakeAt : Math.min(wakeAt, quotaWakeAt)
    for (const { task } of ordered) {
      if (!accepting) return
      // Earlier FIFO entries can acquire a descendant slot during this same queue pass.
      if (task.mode === 'lead' && childrenOf(task.id).some((child) => active.has(child.id))) continue
      const org = loadedOrgs.get(task.project)
      const worker = org?.members.find((member) => member.agentId === task.assignee)
      const reserved = (agentId: string): TaskRecord[] => reservations.filter((entry) => entry.assignee === agentId)
      const running = (agentId: string): number => [...leases.values()].filter((entry) => entry.agentId === agentId).length
      const freeReviews = (agentId: string): number => [...leases.values()].filter((entry) => entry.agentId === agentId && (entry.owner === null || !reserved(agentId).some((task) => task.id === entry.owner))).length
      if (task.status === 'queued' || task.status === 'quota_wait' || task.status === 'waiting') {
        if (task.status === 'queued' || task.status === 'waiting') {
          const hold = task.status === 'waiting' && leadReady.get(task.id) === 'gate' ? null : effectiveHold(task.assignee, task.model)
          const eligible = nextStart(worker?.schedule, Math.max(now(), hold?.until ?? now()))
          if (eligible > now()) {
            wakeAt = wakeAt === null ? eligible : Math.min(wakeAt, eligible)
            continue
          }
        }
        if (reserved(task.assignee).length + freeReviews(task.assignee) >= capacities(task.assignee)) continue
      }
      const last: SupervisorStep | undefined = task.status === 'reviewing' && task.reviewStage !== 'final'
        ? opts.tasks.steps(task.id).findLast((step) => step.kind !== 'decision') : undefined
      const fallback = last?.cycle === task.cycle && last.attempt === task.attempt ? last.fallback : undefined
      if (last && fallback && availableFallback(task, org) !== fallback.reviewer) {
        await transition(task.id, { type: 'stopped', reason: fallback.reason, message: last.error ?? last.summary })
        opts.tasks.clearDispatch(task.id)
        kick()
        continue
      }
      const agentId = task.status === 'quota_wait' ? quotaExecutor(task) : task.status === 'reviewing'
        ? (task.reviewStage === 'final' ? task.finalReviewer ?? null : fallback?.reviewer ?? effectivePeerReviewer(task, org))
        : task.status === 'implementing' || (task.status === 'waiting' && leadReady.get(task.id) === 'resume') || (task.status === 'queued' && task.worktree !== null) ? task.assignee : null
      let owner: string | null = null
      if (agentId !== null) {
        if (running(agentId) >= capacities(agentId)) continue
        // A token-limited member may never overbook its remaining allowance.
        if (tokenLimit(agentId) !== undefined && running(agentId) > 0) continue
        const borrowed = new Set([...leases.values()].flatMap((lease) => lease.owner === null ? [] : [lease.owner]))
        if (agentId === task.assignee) {
          if (borrowed.has(task.id)) continue
          owner = task.id
        } else {
          owner = reserved(agentId).find((entry) => !borrowed.has(entry.id))?.id ?? null
          if (owner === null && reserved(agentId).length + freeReviews(agentId) >= capacities(agentId)) continue
        }
        leases.set(task.id, { agentId, owner })
        if (task.status === 'reviewing') opts.tasks.clearDispatch(task.id)
      }
      // Reserve synchronously before the first await or process spawn.
      if (task.status === 'queued' || task.status === 'waiting' || task.status === 'quota_wait') reservations.push(task)
      quietLeads.delete(rootOf(task).id)
      const controller = new AbortController()
      const entry: ActiveTask = { taskId: task.id, controller, done: Promise.resolve() }
      active.set(task.id, entry)
      entry.done = (async () => {
        const begin = async (): Promise<boolean> => {
          let current = requireTask(task.id)
          if (controller.signal.aborted || treeEnding(current)) return false
          if (current.parentTaskId && !current.snapshotRef) return false
          if (current.mode === 'lead' && childrenOf(current.id).some((child) => active.has(child.id))) return false
          if (current.mode === 'lead' && current.worktree && (current.status !== 'implementing'
            || current.cycle > 1 || childrenOf(current.id).length > 0 || treeRecoveryBlocked(current.id))) {
            // The coordinator owns this check through the actual start transition; no MCP turn holds it.
            startingLeads.add(current.id)
            try {
              if (!await recoverLeadTree(current.id, controller.signal)) {
                if (!requireTask(current.id).ending && requireTask(current.id).status !== 'needs_attention') {
                  await quarantineTask(requireTask(current.id), '任务树仍有未恢复的验收、清理日志或隔离进程')
                }
                return false
              }
            } finally { startingLeads.delete(current.id) }
            current = requireTask(task.id)
            if (controller.signal.aborted || treeEnding(current) || current.status === 'needs_attention') return false
          }
          if (current.status === 'queued') {
            if (current.mode === 'lead' && current.acceptIntents?.length) return false
            await updateTask(task.id, (latest) => {
              if (treeEnding(latest) || (latest.mode === 'lead' && (treeRecoveryBlocked(latest.id) || latest.acceptIntents?.length))) {
                throw new TridentError('conflict', '任务树启动前恢复所有权发生变化。')
              }
              return applySignal(latest, { type: 'start' }, now())
            })
          }
          else if (current.status === 'quota_wait') {
            await updateTask(task.id, (latest) => {
              if (treeEnding(latest) || (latest.mode === 'lead' && (treeRecoveryBlocked(latest.id) || latest.acceptIntents?.length))) {
                throw new TridentError('conflict', '任务树额度续跑前恢复所有权发生变化。')
              }
              opts.tasks.clearDispatch(task.id)
              return applySignal(latest, { type: 'quota_resume' }, now())
            })
          }
          else if (current.status === 'waiting') {
            const children = childrenOf(task.id)
            if (!leadReady.has(task.id) || current.acceptIntents?.length || !children.every((child) => SETTLED_STATUSES.includes(child.status))) return false
            const phase = children.every((child) => FINAL_STATUSES.includes(child.status)) && !current.integrationConflicts?.length ? 'gate' : 'resume'
            leadReady.delete(task.id)
            opts.tasks.clearDispatch(task.id)
            await updateTask(task.id, (latest) => {
              if (treeEnding(latest) || treeRecoveryBlocked(latest.id) || latest.acceptIntents?.length) {
                throw new TridentError('conflict', '任务树恢复前所有权发生变化。')
              }
              return applySignal(latest, { type: phase === 'gate' ? 'worker_done' : 'resume' }, now())
            })
            if (phase === 'resume') resumeTurns.add(task.id)
          }
          return true
        }
        const parentId = task.parentTaskId ?? (task.mode === 'lead' ? task.id : null)
        if (!await (parentId ? withParent(parentId, begin) : begin())) return
        if (controller.signal.aborted || treeEnding(requireTask(task.id))) return
        await processTask(task.id, controller.signal)
      })().catch(async (error: unknown) => {
        if (controller.signal.aborted) return
        const current = requireTask(task.id)
        if (!ACTIVE_STATUSES.includes(current.status) && current.status !== 'quota_wait'
          && !(current.mode === 'lead' && (current.status === 'queued' || current.status === 'waiting'))) return
        const message = `任务调度失败：${errorMessage(error)}`
        opts.logger.error(message, { taskId: task.id })
        const step = opts.tasks.steps(task.id).findLast((candidate) => candidate.status === 'running')
        if (step) await changeStep(task.id, step, { status: 'failed', summary: message, error: message, endedAt: now() })
        await transition(task.id, { type: 'stopped', reason: 'agent_error', message })
      }).finally(() => {
        active.delete(task.id)
        if (task.mode === 'lead') dirtyParents.add(task.id)
        if (task.parentTaskId) dirtyParents.add(task.parentTaskId)
        if (!quarantined.has(task.id)) leases.delete(task.id)
        kick()
      })
    }
    if (wakeAt !== null) armScheduleTimer(wakeAt)
  }

  const scheduleQueueRetry = (): void => {
    if (!accepting || !ready || queueRetryTimer !== null) return
    queueRetryTimer = setTimeout(() => {
      queueRetryTimer = null
      kick()
    }, 5_000)
    queueRetryTimer.unref?.()
  }

  function kick(): void {
    cancelScheduleTimer()
    if (!accepting || !ready || queueRetryTimer !== null) return
    if (queueRun !== null) {
      queueDirty = true
      return
    }
    queueDirty = false
    queueRun = runQueue()
      .then(() => {
        queueRun = null
        if (queueDirty) {
          queueDirty = false
          kick()
          return
        }

      })
      .catch((error: unknown) => {
        queueRun = null
        opts.logger.error('任务队列停止', { error: errorMessage(error) })
        scheduleQueueRetry()
      })
  }

  const initialise = async (): Promise<void> => {
    for (const task of opts.tasks.list({ limit: ALL_TASKS_LIMIT })) {
      if (task.attention?.message.includes('worktree 已隔离') || (task.worktree && !FINAL_STATUSES.includes(task.status)
        && opts.tasks.steps(task.id).some((step) => step.error?.includes('worktree 已隔离')))) {
        if (await releaseQuarantine(task)) continue
        quarantined.add(task.id)
        const agentId = opts.tasks.steps(task.id).findLast((step) => step.agentId !== null)?.agentId ?? task.assignee
        leases.set(task.id, { agentId, owner: null })
      }
    }
    for (const parent of opts.tasks.list({ limit: ALL_TASKS_LIMIT }).filter((task) => task.mode === 'lead' && task.ending)) {
      try { await withParent(parent.id, () => cascadeEnding(parent.id)) }
      catch (error) { opts.logger.warn('任务树结束恢复尚未完成，保留工作区', { taskId: parent.id, error: errorMessage(error) }) }
    }
    for (const cleanup of opts.tasks.cleanups()) {
      const task = requireTask(cleanup.taskId)
      if (FINAL_STATUSES.includes(task.status)) { opts.tasks.removeCleanup(task.id); continue }
      if (cleanup.action === 'accept' || rootOf(task).ending) continue
      const recover = async (): Promise<void> => {
        if (task.parentTaskId && !await proveTreeQuiet(rootOf(task), new AbortController().signal)) return
        const step = opts.tasks.steps(task.id).find((entry) => entry.seq === cleanup.decisionSeq)
        if (!step?.decision) throw new TridentError('conflict', '清理恢复缺少原决定。')
        await finalizeEndingTask(task, cleanup.action as 'reject' | 'cancel', step.decision.by, step.decision.note)
      }
      try {
        if (task.parentTaskId) await withParent(task.parentTaskId, recover)
        else await recover()
      } catch (error) { opts.logger.warn('清理日志恢复被保留', { taskId: task.id, error: errorMessage(error) }) }
    }
    await recoverAcceptances()
    await recoverRebases()
    for (const batch of opts.tasks.batches()) {
      try { await opts.worktrees.verifySnapshot(batch.snapshot) }
      catch (error) {
        for (const child of batch.childIds.map((id) => opts.tasks.get(id)).filter((task): task is TaskRecord => !!task)) {
          if (child.status === 'queued') await transition(child.id, { type: 'stopped', reason: 'setup_failed', message: `批次快照不可恢复：${errorMessage(error)}` })
        }
      }
    }
    for (const parent of opts.tasks.list({ limit: ALL_TASKS_LIMIT }).filter((task) => task.mode === 'lead' && FINAL_STATUSES.includes(task.status) && !task.ending)) {
      if (childrenOf(parent.id).every((child) => FINAL_STATUSES.includes(child.status))) continue
      await withParent(parent.id, async () => {
        if (!await proveTreeQuiet(parent, new AbortController().signal)) return
        if (childrenOf(parent.id).some((child) => opts.tasks.journals().some((entry) => entry.taskId === child.id && entry.phase !== 'conflict'))) return
        for (const child of childrenOf(parent.id)) if (!FINAL_STATUSES.includes(child.status)) await finalizeEndingTask(child, 'cancel', parent.createdBy, '上级任务已经结束')
      }).catch((error: unknown) => opts.logger.warn('子任务收尾尚未完成，保留工作区', { taskId: parent.id, error: errorMessage(error) }))
    }
    await collectBatches()
    const activeTasks = opts.tasks.list({ status: [...ACTIVE_STATUSES, 'quota_wait'], limit: ALL_TASKS_LIMIT })
    const activeTaskIds = new Set(activeTasks.map((task) => task.id))
    for (const previous of activeTasks) {
      let task = requireTask(previous.id)
      // Older records may predate durable preparation ownership; the deterministic path is still owned.
      if (task.status === 'preparing' && task.worktree === null) {
        const worktree = join(task.project, '.trident', 'worktrees', task.id)
        try {
          if ((await stat(worktree)).isDirectory()) task = await updateTask(task.id, (current) => ({ ...current, worktree, branch: `trident/${task.id}` }))
        } catch (error) { if (!isMissing(error)) throw TridentError.from(error) }
      }
      const running = opts.tasks.steps(task.id).filter((step) => step.status === 'running' && step.kind !== 'decision')
      if (task.worktree !== null && !quarantined.has(task.id)) {
        const controller = new AbortController()
        let proven = false
        const sessionId = running.findLast((step) => step.sessionId !== null)?.sessionId ?? null
        if (opts.quiescence) {
          const proof = Promise.resolve().then(() => prove({ taskId: task.id, sessionId, worktree: task.worktree }, controller.signal))
            .then((value) => { proven = value }, () => {})
          await waitAtMost(proof, ABANDON_TURN_TIMEOUT_MS)
        }
        controller.abort()
        if (!proven) {
          quarantined.add(task.id)
          const agentId = running.findLast((step) => step.agentId !== null)?.agentId ?? task.assignee
          leases.set(task.id, { agentId, owner: null })
          await transition(task.id, { type: 'stopped', reason: 'interrupted', message: '重启后无法确认旧进程已静止，worktree 已隔离，请人工确认后恢复。' })
        }
      }
      for (const step of opts.tasks.steps(task.id).filter((candidate) => candidate.status === 'running' && candidate.kind !== 'decision')) {
        await changeStep(task.id, step, {
          status: 'cancelled',
          summary: 'hub 重启时这个步骤仍在进行，已经取消。',
          endedAt: now(),
        })
      }
      if (quarantined.has(task.id)) continue
      if (task.status === 'quota_wait') continue
      if (task.status === 'preparing' && task.worktree !== null) {
        await opts.worktrees.remove({ project: task.project, name: task.id, path: task.worktree,
          branch: task.branch ?? `trident/${task.id}`, baseRef: task.baseRef ?? '' })
        await updateTask(task.id, (current) => ({ ...current, worktree: null, branch: null, baseRef: current.parentTaskId ? current.snapshotRef ?? null : null }))
      }
      if (task.status === 'reviewing' && task.reviewStage === 'final' && !task.ending) continue
      await transition(task.id, {
        type: 'stopped',
        reason: 'interrupted',
        message: 'hub 重启时这个任务正在进行，已经停下。',
      })
    }

    const all = opts.tasks.list({ limit: ALL_TASKS_LIMIT })
    for (const task of all.filter((candidate) => !activeTaskIds.has(candidate.id))) {
      const ownedDecision = !!task.ending || opts.tasks.cleanups().some((entry) => entry.taskId === task.id) || task.parentTaskId && requireTask(task.parentTaskId).acceptIntents?.some((entry) => entry.taskId === task.id)
        || opts.tasks.journals().some((entry) => entry.taskId === task.id)
      for (const step of opts.tasks.steps(task.id).filter((candidate) => candidate.status === 'running' && !(ownedDecision && candidate.kind === 'decision'))) {
        await changeStep(task.id, step, {
          status: 'cancelled',
          summary: 'hub 重启时这一步没有做完',
          endedAt: now(),
        })
      }
    }
    const projects = new Set(all.map((task) => task.project))
    for (const project of projects) {
      const verificationOwners = opts.tasks.journals().flatMap((journal) => journal.verification ?? journal.quarantine ?? [])
        .filter((owner) => owner.worktree.project === project)
      const keep = all
        .filter((task) => task.project === project && (!FINAL_STATUSES.includes(task.status) || quarantined.has(task.id)))
        .map((task) => task.id)
      try {
        await opts.worktrees.reconcile(project, [...keep, ...verificationOwners.map((owner) => owner.worktree.name)], undefined, [...verificationOwners.map((owner) => owner.snapshot.ref),
          ...opts.tasks.batches().filter((batch) => batch.snapshot.project === project).map((batch) => batch.snapshot.ref),
          ...opts.tasks.journals().filter((entry) => opts.tasks.get(entry.taskId)?.project === project).flatMap((entry) => entry.validated?.snapshotRef ?? [])])
      } catch (error) {
        opts.logger.warn('启动时无法清理项目的旧 worktree，继续启动', {
          project,
          error: errorMessage(error),
        })
      }
    }
    for (const task of opts.tasks.list({ limit: ALL_TASKS_LIMIT })) if (task.mode === 'lead') dirtyParents.add(task.id)
    ready = true
    kick()
  }

  const stopActive = async (taskId: string): Promise<void> => {
    const entry = active.get(taskId)
    if (!entry) return
    entry.controller.abort()
    await entry.done
  }

  const decisionStep = async (
    task: TaskRecord,
    req: TaskDecisionRequest,
    by: string,
    summary: string,
  ): Promise<TaskStep> => openStep(task.id, {
    kind: 'decision',
    cycle: task.cycle,
    attempt: task.attempt,
    agentId: null,
    model: null,
    sessionId: null,
    status: 'running',
    summary,
    startedAt: now(),
    endedAt: null,
    decision: { by, action: req.action, note: req.note?.trim() || null },
  })

  const prepareCleanup = async (task: TaskRecord, patch: string, step: TaskStep, held?: AcceptanceJournal): Promise<void> => {
    if (!held && task.mode !== 'lead' && !task.parentTaskId && !opts.tasks.cleanups().some((entry) => entry.taskId === task.id)) return
    const previous = await cleanupEvidence(task, !!held)
    const replaceAccept = held && previous?.action === 'accept'
    if (!previous && !await worktreeExists(task)) throw new TridentError('conflict', '工作区缺失且没有已授权清理日志，禁止收尾。')
    if (previous && (previous.patchHash !== patchHash(patch) || (!replaceAccept && previous.action !== step.decision?.action))) {
      throw new TridentError('conflict', '待清理补丁或决定与已保存日志不一致。')
    }
    if (!await releaseQuarantine(task)) {
      const message = `清理前无法证明进程静止，worktree 已隔离。${proofDetails.get(task.id) ?? ''}`
      quarantined.add(task.id)
      leases.set(task.id, { agentId: task.assignee, owner: null })
      quietLeads.delete(rootOf(task).id)
      await changeStep(task.id, step, { status: 'failed', error: message, summary: message, endedAt: now() })
      const parent = rootOf(task)
      if (parent.status === 'queued' || ACTIVE_STATUSES.includes(parent.status) || parent.status === 'waiting') {
        await quarantineTask(parent, message)
      }
      throw new TridentError('conflict', message)
    }
    if (previous && !replaceAccept) return
    const action = step.decision?.action
    if (!action || action === 'revise') throw new TridentError('conflict', '清理缺少终态决定。')
    transaction(() => {
      // The new explicit exit supersedes the old accept, keeping its proven removal phase.
      if (replaceAccept) opts.tasks.removeCleanup(task.id)
      opts.tasks.putCleanup({ taskId: task.id, worktree: taskInfo(task), decisionSeq: step.seq,
        action, patchHash: patchHash(patch), phase: previous?.phase ?? 'removing' })
      if (held && action === 'accept') {
        // A crash after removal must replay bookkeeping without consulting the target again.
        const parent = task.parentTaskId ? requireTask(task.parentTaskId) : null
        opts.tasks.putJournal({ taskId: task.id, target: parent?.worktree ?? task.project, ...(parent && { parentTaskId: parent.id }),
          patch, before: '', after: '', apply: false, phase: 'applied' })
      }
      return true
    })
  }

  const removeRecordedWorkspace = async (task: TaskRecord): Promise<void> => {
    await opts.worktrees.remove(taskInfo(task))
    const cleanup = opts.tasks.cleanups().find((entry) => entry.taskId === task.id)
    if (cleanup) opts.tasks.putCleanup({ ...cleanup, phase: 'removed' })
  }

  const removeForDecision = async (
    task: TaskRecord,
    step: TaskStep,
  ): Promise<TaskStep> => {
    if (task.worktree === null) return step
    try {
      await removeRecordedWorkspace(task)
    } catch (error) {
      if (task.mode === 'lead' || task.parentTaskId || opts.tasks.cleanups().some((entry) => entry.taskId === task.id)) throw TridentError.from(error, 'conflict')
      const residue = `worktree 清理有残留：${task.worktree}（${oneLine(errorMessage(error))}）`
      opts.logger.warn('决定已成功，但 worktree 没有清理干净', {
        taskId: task.id,
        worktree: task.worktree,
        error: errorMessage(error),
      })
      step = await changeStep(task.id, step, {
        summary: step.summary ? `${step.summary}；${residue}` : residue,
      })
    }
    return step
  }

  const transitionFinal = (taskId: string, decisionSignal: TaskSignal, held?: AcceptanceJournal): Promise<TaskRecord> => serial(taskId, () => {
    const result = transaction(() => {
      const current = requireTask(taskId)
      const updated = applySignal(current, decisionSignal, now())
      if (!FINAL_STATUSES.includes(updated.status)) throw new TridentError('internal', `任务 ${taskId} 的决定没有进入终态。`)
      const task = opts.tasks.update({ ...updated, worktree: null, branch: null })
      opts.tasks.removeCleanup(taskId)
      if (held) opts.tasks.removeJournal(taskId)
      const parent = task.parentTaskId ? requireTask(task.parentTaskId) : null
      const updatedParent = parent ? opts.tasks.update({ ...parent,
        integrationConflicts: (parent.integrationConflicts ?? []).filter((entry) => entry.taskId !== taskId) }) : null
      return { task, updatedParent }
    })
    publishTask(result.task)
    if (result.updatedParent) publishTask(result.updatedParent)
    return result.task
  })

  const saveFinalPatch = async (task: TaskRecord, patch: string): Promise<void> => {
    const runDir = join(task.project, '.trident', 'runs', task.id)
    try {
      await mkdir(runDir, { recursive: true })
      await writeFile(join(runDir, 'final.patch'), patch)
    } catch (error) {
      throw new TridentError('internal', `保存 final.patch 失败：${errorMessage(error)}`,
        { cause: error, code: (error as NodeJS.ErrnoException)?.code, path: join(runDir, 'final.patch') })
    }
  }

  const decisionWarning = async (
    task: TaskRecord,
    step: TaskStep,
    label: string,
    error: unknown,
  ): Promise<TaskStep> => {
    const warning = `${label}：${oneLine(errorMessage(error))}`
    opts.logger.warn(label, { taskId: task.id, error: errorMessage(error) })
    return changeStep(task.id, step, {
      summary: step.summary ? `${step.summary}；${warning}` : warning,
    })
  }

  const closeFinalWorker = async (task: TaskRecord): Promise<void> => {
    rememberedAttention.delete(task.id)
    if (task.workerSessionId !== null) await safeCloseSession(task.workerSessionId, '执行者')
  }

  const finishAcceptance = async (task: TaskRecord, patch: string, step: TaskStep, held?: AcceptanceJournal): Promise<TaskRecord> => {
    // Preserve the patch before deleting its only source. A failure leaves the journal recoverable.
    const previous = await cleanupEvidence(task, !!held)
    await saveFinalPatch(task, patch)
    if (held) step = await changeStep(task.id, step, {
      summary: `已从冲突日志手工收下，未改动目标树。补丁在 runs/${task.id}/final.patch`,
    })
    if (!held && previous && journalFor(task.id)?.apply === false) {
      const original = opts.tasks.steps(task.id).find((entry) => entry.seq === previous.decisionSeq)
      if (original?.summary) step = await changeStep(task.id, step, { summary: original.summary })
    }
    await prepareCleanup(task, patch, step, held)
    await removeForDecision(task, step)
    const result = transaction(() => {
      const current = requireTask(task.id)
      const updated = opts.tasks.update({ ...applySignal(current, { type: 'accept' }, now()), worktree: null, branch: null })
      const latest = opts.tasks.steps(task.id).find((entry) => entry.seq === step.seq) ?? step
      const finished = opts.tasks.updateStep(task.id, { ...latest, status: 'passed', summary: latest.summary || '任务已验收', endedAt: now() })
      const parent = current.parentTaskId ? requireTask(current.parentTaskId) : null
      const updatedParent = parent ? opts.tasks.update({ ...parent,
        acceptIntents: (parent.acceptIntents ?? []).filter((entry) => entry.taskId !== task.id),
        integrationConflicts: (parent.integrationConflicts ?? []).filter((entry) => entry.taskId !== task.id) }) : null
      const journal = opts.tasks.journals().find((entry) => entry.taskId === task.id)
      // Solo acceptance historically permits a cleanup warning; its owner remains durable until proved safe.
      if (!journal?.verification && !journal?.quarantine) opts.tasks.removeJournal(task.id)
      opts.tasks.removeCleanup(task.id)
      return { updated, finished, updatedParent }
    })
    const updated = result.updated
    publishTask(updated)
    publishStep(task.id, result.finished)
    if (result.updatedParent) publishTask(result.updatedParent)
    await closeFinalWorker(updated)
    return updated
  }

  const decideAccept = async (
    task: TaskRecord,
    req: TaskDecisionRequest,
    org: OrgSpec | null,
    step: TaskStep,
    signal?: AbortSignal,
  ): Promise<TaskRecord> => {
    const parent = task.parentTaskId ? requireTask(task.parentTaskId) : null
    const target = parent?.worktree ?? task.project
    if (parent && (!parent.worktree || parent.project !== task.project)) throw new TridentError('conflict', '子任务验收缺少父 worktree。')
    const binding = { target, ...(parent ? { parentTaskId: parent.id } : {}) }
    const operation = async (): Promise<TaskRecord> => {
      let verify: WorktreeInfo | null = null
      let snapshot: WorktreeSnapshot | null = null
      let applying = false
      let failure: unknown = null
      let patch = ''
      let after = ''
      let ownsVerification = false
      let cleanup: VerificationCleanup | null = null
      try {
        throwIfAborted(signal)
        let existing = journalFor(task.id)
        if (existing?.phase === 'conflict') {
          if (req.apply !== false) throw new TridentError('conflict', '验收日志与目标状态不明确，需要人工处理。')
          existing = await reconcileAcceptanceOwner(task, existing, signal)
          if (existing) {
            try { return await finishAcceptance(task, existing.patch, step, existing) }
            finally {
              if (journalFor(task.id)?.phase !== 'conflict') await releaseValidatedSnapshot(task, existing)
            }
          }
        }
        if (existing?.target && existing.target !== target) throw new TridentError('conflict', '验收日志目标与任务树不一致，禁止应用。')
        if (existing?.validated && (existing.validated.patchHash !== patchHash(existing.patch)
          || existing.validated.snapshotFingerprint !== existing.before
          || existing.validated.contentIdentity !== contentIdentity(existing.after))) {
          opts.tasks.putJournal({ ...existing, phase: 'conflict' })
          throw new TridentError('conflict', '验收日志的补丁或验证内容绑定已变化，禁止应用。')
        }
        if (existing?.verification || existing?.quarantine) throw new TridentError('conflict', '验证清理尚未恢复，禁止跳过 owner 记账。')
        if (existing?.phase === 'verifying') throw new TridentError('conflict', '旧验证进程尚未完成恢复检查，禁止重建验证工作区。')
        patch = existing?.patch ?? (await worktreeExists(task) ? await opts.worktrees.diff(taskInfo(task), signal)
          : await readFile(join(task.project, '.trident', 'runs', task.id, 'final.patch'), 'utf8'))
        if (req.apply === false || existing?.apply === false) {
          if (existing && existing.apply !== false) throw new TridentError('conflict', '仍有待恢复的应用日志，不能跳过记账。')
          opts.tasks.putJournal({ taskId: task.id, ...binding, apply: false, patch, before: '', after: '', phase: 'applied' })
          return await finishAcceptance(task, patch, step)
        }
        if (existing) {
          const current = await opts.worktrees.fingerprint(target, signal)
          if (current === existing.after) {
            // Cleanup evidence must survive another crash after this recovered application.
            opts.tasks.putJournal({ ...existing, ...binding, phase: 'applied' })
            return await finishAcceptance(task, patch, step)
          }
          if (current !== existing.before) {
            opts.tasks.putJournal({ ...existing, phase: 'conflict' })
            throw new TridentError('conflict', '目标既不等于应用前也不等于应用后，禁止重复应用，请人工处理。')
          }
        }
        if (org === null) throw new TridentError('conflict', '恢复应用前需要有效的组织配置，请修复后重试。')
        const originalPatchHash = patchHash(patch)
        snapshot = Object.freeze(await opts.worktrees.snapshot({ project: task.project, target, name: task.id, signal }))
        await opts.worktrees.verifySnapshot(snapshot, signal)
        const changedFiles = await opts.worktrees.changedFiles(taskInfo(task), signal)
        const ownedVerify: WorktreeInfo = { project: task.project, name: `${task.id}-verify`,
          path: join(task.project, '.trident', 'worktrees', `${task.id}-verify`), branch: `trident/${task.id}-verify`, baseRef: snapshot.commit }
        const ancestorIdentity = await directoryIdentity(join(task.project, '.trident', 'worktrees'))
        if (ancestorIdentity === null) throw new TridentError('conflict', '首次物化缺少稳定的工作区上级目录。')
        const ownVerification = (stage: 'materializing' | 'setup' | 'gate'): void => {
          const journal: AcceptanceJournal = { taskId: task.id, ...binding, patch, before: snapshot!.fingerprint, after, phase: 'verifying',
            verification: { worktree: ownedVerify, snapshot: snapshot!, stage } }
          // Publish the creation certificate atomically with the owner, before checkout can dispatch.
          if (stage === 'materializing') journal.verification!.creation = { ancestorIdentity, binding: verificationBinding(journal) }
          opts.tasks.putJournal(journal)
          ownsVerification = true
        }
        ownVerification('materializing')
        verify = await opts.worktrees.createFromSnapshot({ snapshot, name: `${task.id}-verify`, setup: [], env: { TRIDENT_TASK_ID: task.id }, signal })
        const materialized = await opts.worktrees.fingerprint(verify.path, signal)
        if ((JSON.parse(materialized) as string[])[2] !== (JSON.parse(snapshot.fingerprint) as string[])[2]) {
          throw new TridentError('conflict', '验证检出未能完整还原当前目标内容，禁止应用。')
        }
        if (parent) {
          if (!task.snapshotRef || task.baseRef !== task.snapshotRef) throw new TridentError('conflict', '子任务原始快照记录不匹配。')
          const batch = opts.tasks.batches().find((entry) => entry.childIds.includes(task.id))
          if (!batch || batch.snapshot.commit !== task.snapshotRef) throw new TridentError('conflict', '子任务原始批次快照已丢失。')
          await opts.worktrees.verifySnapshot(batch.snapshot, signal)
          const drift = await opts.worktrees.changedFiles({ ...verify, baseRef: task.snapshotRef }, signal)
          const conflicts = changedFiles.filter((file) => drift.includes(file))
          if (conflicts.length) throw new TridentError('conflict', `父任务已改变补丁涉及的路径：${conflicts.join('、')}`, { files: conflicts })
          const outside = changedFiles.filter((file) => !parent.files.some((scope) => matchGlob(scope, file))
            || (org.project.gate.protectedFiles.some((scope) => matchGlob(scope, file)) && !parent.files.includes(file)))
          if (outside.length) throw new TridentError('conflict', `补丁超出父任务授权：${outside.join('、')}`)
        }
        await opts.worktrees.applyPatch(verify.path, patch, signal)
        const intendedFingerprint = await opts.worktrees.fingerprint(verify.path, signal)
        const intendedContent = contentIdentity(intendedFingerprint)
        const assertIntegratedContent = async (): Promise<string> => {
          const current = await opts.worktrees.fingerprint(verify!.path, signal)
          if ((JSON.parse(current) as string[])[0] !== snapshot!.commit || contentIdentity(current) !== intendedContent) {
            throw new TridentError('conflict', 'setup/gate 改变了待验证的集成源码或内容，禁止应用原补丁。')
          }
          return current
        }
        if (org.project.setup.length > 0) {
          ownVerification('setup')
          await removeVerification(opts.tasks.journals().find((entry) => entry.taskId === task.id)!, signal)
          verify = null
          // An absent new generation requires a fresh ancestor proof, never the old inode proof.
          const removed = opts.tasks.journals().find((entry) => entry.taskId === task.id)!
          opts.tasks.putJournal({ ...removed, verification: { ...removed.verification!,
            removal: { ...removed.verification!.removal!, phase: 'recreating' } } })
          verify = await opts.worktrees.createFromSnapshot({ snapshot, name: `${task.id}-verify`, patch,
            setup: org.project.setup, env: { TRIDENT_TASK_ID: task.id }, signal })
        }
        await assertIntegratedContent()
        ownVerification('gate')
        const result = await gate({
          worktree: verify.path, spec: org.project.gate, changedFiles, allowedFiles: task.files,
          logDir: await opts.worktrees.runDir(task.project, task.id), logPrefix: 'accept-verify', signal,
        })
        // runSetup/runGate drain their process groups; an unsafe result must retain ownership instead of cleaning a live tree.
        const unsafe = result.findings.find((finding) => unsafeProcesses(finding.message))
        if (unsafe) throw new TridentError('conflict', unsafe.message)
        throwIfAborted(signal)
        if (!result.passed) throw new TridentError('conflict', `补丁在完整当前目标上没有通过闸门：${gateFailureSummary(result)}`, { findings: result.findings })
        const verifiedFingerprint = await assertIntegratedContent()
        await opts.worktrees.verifySnapshot(snapshot, signal)
        if (patchHash(patch) !== originalPatchHash || patchHash(await opts.worktrees.diff(taskInfo(task), signal)) !== originalPatchHash) {
          throw new TridentError('conflict', '验证期间原始任务补丁已变化，禁止复用闸门结果。')
        }
        if (parent) {
          const batch = opts.tasks.batches().find((entry) => entry.childIds.includes(task.id))
          if (!batch || batch.snapshot.commit !== task.snapshotRef) throw new TridentError('conflict', '应用前子任务快照身份已变化。')
          await opts.worktrees.verifySnapshot(batch.snapshot, signal)
        }
        after = integratedFingerprint(snapshot.fingerprint, verifiedFingerprint)
        const validated = { patchHash: originalPatchHash, snapshotRef: snapshot.ref, snapshotCommit: snapshot.commit,
          snapshotFingerprint: snapshot.fingerprint, contentIdentity: intendedContent }
        const journal = { taskId: task.id, ...binding, patch, before: snapshot.fingerprint, after, validated, phase: 'prepared' as const,
          verification: opts.tasks.journals().find((entry) => entry.taskId === task.id)!.verification }
        opts.tasks.putJournal(journal)
        await assertIntegratedContent()
        if (await opts.worktrees.fingerprint(target, signal) !== snapshot.fingerprint) {
          opts.tasks.putJournal({ ...journal, phase: 'verifying', validated: undefined })
          throw new TridentError('conflict', '验证期间目标树已变化，请重试验收。')
        }
        throwIfAborted(signal)
        const stored = opts.tasks.journals().find((entry) => entry.taskId === task.id)
        if (!stored || stored.before !== journal.before || stored.after !== journal.after
          || patchHash(stored.patch) !== originalPatchHash || JSON.stringify(stored.validated) !== JSON.stringify(validated)) {
          throw new TridentError('conflict', '应用前验收绑定已变化，禁止应用。')
        }
        opts.tasks.putJournal({ ...journal, phase: 'applying' })
        applying = true
        await opts.worktrees.applyToProject(target, patch)
        const actual = await opts.worktrees.fingerprint(target)
        if (actual !== after) {
          opts.tasks.putJournal({ ...journal, phase: 'conflict' })
          throw new TridentError('conflict', '应用后目标与预期不一致，保留日志，需人工处理。')
        }
        opts.tasks.putJournal({ ...journal, phase: 'applied' })
        if (verify !== null) {
          try {
            await removeVerification(opts.tasks.journals().find((entry) => entry.taskId === task.id)!)
            const { verification: _verification, quarantine: _quarantine, ...cleaned } = opts.tasks.journals().find((entry) => entry.taskId === task.id)!
            opts.tasks.putJournal(cleaned)
          }
          catch (error) { cleanup = { label: '验收 worktree 清理有残留', path: verify.path, error: errorMessage(error) } }
          verify = null
          if (cleanup?.error && (task.mode === 'lead' || task.parentTaskId)) throw new TridentError('conflict', cleanup.error)
        }
        return await finishAcceptance(task, patch, step)
      } catch (error) {
        failure = error
        if (unsafeProcesses(errorMessage(error)) && snapshot !== null) {
          const detail = error instanceof TridentError ? error.detail as { quarantinedWorktree?: WorktreeInfo } | undefined : undefined
          const held = verify ?? detail?.quarantinedWorktree
          if (held) {
            opts.tasks.putJournal({ taskId: task.id, ...binding, patch, before: snapshot.fingerprint, after, phase: 'conflict', quarantine: { worktree: held, snapshot } })
            cleanup = { label: '验证 worktree 已隔离，禁止清理', path: held.path, error: errorMessage(error) }
            verify = null
            snapshot = null
          }
        }
        const interrupted = signal?.aborted === true && !applying
        if (interrupted) throw cancelled('验收决定已取消。')
        if (error instanceof TridentError && (error.code === 'cancelled' || error.code === 'conflict')) throw error
        throw new TridentError('conflict', `完整目标验收失败：${errorMessage(error)}`)
      } finally {
        if (verify !== null) {
          try {
            const owner = opts.tasks.journals().find((entry) => entry.taskId === task.id)
            if (owner?.verification || owner?.quarantine) await removeVerification(owner)
            else await opts.worktrees.remove(verify)
            if (signal?.aborted && !applying) cleanup = { label: '验证 worktree 已删除', path: verify.path, error: null }
          } catch (error) {
            cleanup = { label: signal?.aborted ? '验证 worktree 留给下次启动清理' : '验收 worktree 清理有残留', path: verify.path, error: errorMessage(error) }
          }
        }
        const pending = opts.tasks.journals().find((entry) => entry.taskId === task.id)
        if (ownsVerification && pending?.phase === 'verifying' && cleanup?.error == null
          && pending.verification?.removal?.phase === 'removed') opts.tasks.removeJournal(task.id)
        const pendingOwner = opts.tasks.journals().find((entry) => entry.taskId === task.id)
        const retained = snapshot !== null && (pendingOwner?.validated?.snapshotRef === snapshot.ref
          || pendingOwner?.quarantine?.snapshot.ref === snapshot.ref || pendingOwner?.verification?.snapshot.ref === snapshot.ref)
        if (snapshot !== null && !retained && cleanup?.error == null) await releaseAcceptanceSnapshot(task.id, snapshot)
        if (failure !== null) {
          const recordedByHand = pending?.apply === false && opts.tasks.cleanups().some((entry) => entry.taskId === task.id && entry.decisionSeq === step.seq)
          await changeStep(task.id, step, {
            status: signal?.aborted && !applying ? 'cancelled' : 'failed',
            ...(recordedByHand ? {} : { summary: verificationDecisionSummary(errorMessage(failure), cleanup) }),
            error: errorMessage(failure), endedAt: now(),
          }, cleanup !== null)
        } else if (cleanup !== null) {
          const current = opts.tasks.steps(task.id).find((entry) => entry.seq === step.seq) ?? step
          await changeStep(task.id, current, { summary: verificationDecisionSummary(current.summary, cleanup) }, true)
        }
      }
    }
    try {
      return await opts.worktrees.withTargetLock(target, operation, signal)
    } catch (error) {
      const current = opts.tasks.steps(task.id).find((entry) => entry.seq === step.seq)
      if (current?.status === 'running') await changeStep(task.id, current, {
        status: signal?.aborted ? 'cancelled' : 'failed', summary: errorMessage(error), error: errorMessage(error), endedAt: now(),
      })
      throw error
    }
  }

  const recoverAcceptancesInner = async (taskId?: string, parentId?: string, signal?: AbortSignal): Promise<void> => {
    for (const journal of opts.tasks.journals().filter((entry) => (taskId === undefined || entry.taskId === taskId)
      && (parentId === undefined || entry.taskId === parentId || opts.tasks.get(entry.taskId)?.parentTaskId === parentId))) {
      throwIfAborted(signal)
      const task = opts.tasks.get(journal.taskId)
      if (!task || quarantined.has(task.id)) continue
      const parent = task.parentTaskId ? requireTask(task.parentTaskId) : null
      const target = parent?.worktree ?? task.project
      if (parent && (!parent.worktree || treeBusy(parent.id) || !await proveTreeQuiet(parent, signal ?? new AbortController().signal))) continue
      if (journal.phase !== 'conflict' && journal.target && journal.target !== target) {
        opts.tasks.putJournal({ ...journal, phase: 'conflict' })
        continue
      }
      if (journal.verification || journal.quarantine) {
        try {
          if (!await opts.worktrees.withTargetLock(target, () => reconcileAcceptanceOwner(task, journal, signal), signal)) continue
        } catch (error) {
          opts.logger.warn('验证清理恢复被保留', { taskId: task.id, error: errorMessage(error) })
          continue
        }
      }
      if (journal.phase === 'conflict') {
        opts.logger.warn('验收日志恢复被保留，等待人工处理', { taskId: task.id })
        continue
      }
      if (task.status === 'accepted') {
        await opts.worktrees.withTargetLock(target, async () => {
          transaction(() => {
            for (const step of opts.tasks.steps(task.id).filter((entry) => entry.kind === 'decision' && entry.status === 'running')) {
              opts.tasks.updateStep(task.id, { ...step, status: 'passed', summary: '验收已恢复记账', endedAt: now() })
            }
            opts.tasks.removeJournal(task.id)
            return true
          })
        }, signal)
        continue
      }
      if (task.status !== 'awaiting_acceptance') continue
      const { org } = await loadOrg(task.project, knownAgents())
      const step = opts.tasks.steps(task.id).findLast((entry) => entry.kind === 'decision' && entry.decision?.action === 'accept' && entry.status === 'running')
        ?? await decisionStep(task, { action: 'accept' }, 'owner', '恢复未完成的验收日志')
      try {
        const controller = new AbortController()
        const abort = (): void => controller.abort()
        signal?.addEventListener('abort', abort, { once: true })
        if (!accepting || signal?.aborted) controller.abort()
        const done = decideAccept(task, { action: 'accept' }, org, step, controller.signal)
        const entry = { controller, done }
        activeDecisions.add(entry)
        try { await done } finally {
          activeDecisions.delete(entry)
          signal?.removeEventListener('abort', abort)
        }
      } catch (error) {
        opts.logger.warn('验收日志恢复被保留，等待人工处理', { taskId: task.id, error: errorMessage(error) })
      }
    }
  }

  const recoverAcceptances = async (taskId?: string, coordinatedParent?: string): Promise<void> => {
    if (coordinatedParent) return recoverAcceptancesInner(taskId, coordinatedParent)
    const journals = opts.tasks.journals().filter((entry) => taskId === undefined || entry.taskId === taskId)
    for (const journal of journals) {
      const task = opts.tasks.get(journal.taskId)
      if (!task) continue
      const parentId = task.parentTaskId ?? (task.mode === 'lead' ? task.id : null)
      if (parentId) await withParent(parentId, () => recoverAcceptancesInner(task.id, parentId))
      else await recoverAcceptancesInner(task.id)
    }
  }

  const loadValidOrg = async (project: string): Promise<{ file: string; org: OrgSpec }> => {
    const loaded = await loadOrg(project, knownAgents())
    if (loaded.org === null) throw new TridentError('bad_request', orgProblem(loaded.file, loaded.problems))
    loadedOrgs.set(project, loaded.org)
    return { file: loaded.file, org: loaded.org }
  }

  const canonicalProject = async (project: string): Promise<string> => {
    try {
      return await realpath(project)
    } catch (error) {
      throw new TridentError('bad_request', `项目目录不存在或无法访问：${project}（${errorMessage(error)}）`)
    }
  }

  const signalForDecision = (req: TaskDecisionRequest): TaskSignal => {
    if (req.action === 'accept') return { type: 'accept' }
    if (req.action === 'revise') return { type: 'revise' }
    if (req.action === 'reject') return { type: 'reject' }
    return { type: 'cancel' }
  }

  const waitForCaller = <T>(operation: Promise<T>, signal?: AbortSignal,
    message = '任务决定请求已取消，已经开始的收尾会在后台继续。'): Promise<T> => {
    if (signal === undefined) return operation
    if (signal.aborted) return Promise.reject(cancelled(message))
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => signal.removeEventListener('abort', onAbort)
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(cancelled(message))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      operation.then(
        (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      )
    })
  }

  const retryReviewStage = async (task: TaskRecord, signal: AbortSignal): Promise<TaskStep['stage']> => {
    if (task.status !== 'needs_attention' || !isReviewAgentFailure(task.attention?.reason) || !task.worktree) return
    const steps = opts.tasks.steps(task.id)
    const failed = steps.findLast((step) => step.kind !== 'decision')
    if (failed?.kind !== 'review' || failed.status !== 'failed' || failed.review
      || failed.cycle !== task.cycle || failed.attempt !== task.attempt || failed.error !== task.attention?.message) return
    const gate: SupervisorStep | undefined = steps.findLast((step) =>
      step.kind === 'gate' || step.kind === 'implement' || step.kind === 'prepare')
    if (gate?.kind !== 'gate' || gate.status !== 'passed' || !gate.gate?.passed || !gate.gatePatchHash
      || (task.attempt > 0 && (gate.cycle !== task.cycle || gate.attempt !== task.attempt))) return
    if (await reviewablePatchHash(task, signal) === gate.gatePatchHash) {
      return failed.stage ?? 'peer'
    }
  }

  const reviseTask = (task: TaskRecord, retryStage?: TaskStep['stage']): TaskRecord => {
    const revised = applySignal(task, { type: 'revise', retryStage }, now())
    // Only an exhausted fuse receives another block; legacy tasks keep no allowance.
    if (task.turnAllowance !== undefined && task.usage.turns >= task.turnAllowance) {
      revised.turnAllowance = task.usage.turns + (task.limits.maxTaskTurns ?? 6)
    }
    return revised
  }

  const commitRebase = async (journal: RebaseJournal): Promise<TaskRecord> => serial(journal.taskId, () => {
    const result = transaction(() => {
      const current = requireTask(journal.taskId)
      if (current.cycle !== journal.nextCycle - 1 || current.baseRef !== journal.oldBaseRef) {
        throw new TridentError('conflict', '重建日志与任务的底座或轮次不匹配。')
      }
      const updated = opts.tasks.update({ ...reviseTask(current),
        baseRef: journal.newBaseRef, cycle: journal.nextCycle, enqueueSeq: opts.tasks.nextSequence() })
      const previous = opts.tasks.steps(current.id).findLast((step) => step.kind === 'decision'
        && step.status === 'running' && step.cycle === current.cycle && step.decision?.action === 'revise')
      const fields = { status: 'passed' as const, summary: '工作区已在最新主干上重建，补丁已经重新应用', endedAt: now() }
      const step = previous
        ? opts.tasks.updateStep(current.id, { ...previous, ...fields })
        : opts.tasks.appendStep(current.id, { ...fields, kind: 'decision', cycle: current.cycle, attempt: current.attempt,
          agentId: null, model: null, sessionId: null, startedAt: now(),
          decision: { by: journal.by, action: 'revise', note: journal.note } })
      opts.tasks.putRebaseJournal({ ...journal, phase: 'committed' })
      return { updated, step }
    })
    publishTask(result.updated)
    publishStep(journal.taskId, result.step)
    return result.updated
  })

  const retainRebaseIsolation = (taskId: string): void => {
    quarantined.add(taskId)
    leases.set(taskId, { agentId: requireTask(taskId).assignee, owner: null })
  }

  const failRebase = async (journal: RebaseJournal, error: unknown): Promise<void> => serial(journal.taskId, () => {
    if (unsafeProcesses(errorMessage(error))) retainRebaseIsolation(journal.taskId)
    const isolation = quarantined.has(journal.taskId) ? '；worktree 已隔离，请人工确认后恢复。' : ''
    const message = `工作区重建失败，请人工检查保存的补丁 ${journal.patchPath}：${errorMessage(error)}${isolation}`
    const result = transaction(() => {
      const current = requireTask(journal.taskId)
      const intent = opts.tasks.rebaseJournals(journal.taskId).find((entry) => entry.decisionSeq === journal.decisionSeq)
      if (intent?.phase !== 'intent') throw new TridentError('conflict', '缺少未完成的重建 intent，不能执行失败转移。')
      if (current.mode === 'lead' || current.parentTaskId || !DECISION_STATUSES.includes(current.status)) {
        throw new TridentError('invalid_transition', `任务当前状态或层级不允许 rebase_failed：${current.id}（${current.status}）。`)
      }
      const updated = opts.tasks.update(applySignal(current, { type: 'rebase_failed', message }, now()))
      const previous = opts.tasks.steps(current.id).findLast((step) => step.kind === 'decision'
        && step.status === 'running' && step.cycle === current.cycle && step.decision?.action === 'revise')
      const fields = { status: 'failed' as const, summary: stepSummary(message), error: message, endedAt: now() }
      const step = previous
        ? opts.tasks.updateStep(current.id, { ...previous, ...fields })
        : opts.tasks.appendStep(current.id, { ...fields, kind: 'decision', cycle: current.cycle, attempt: current.attempt,
          agentId: null, model: null, sessionId: null, startedAt: now(),
          decision: { by: journal.by, action: 'revise', note: journal.note } })
      opts.tasks.putRebaseJournal({ ...journal, phase: 'failed' })
      return { updated, step }
    })
    publishTask(result.updated)
    publishStep(journal.taskId, result.step)
  })

  const rebuildFromJournal = async (journal: RebaseJournal, org: OrgSpec): Promise<TaskRecord> => {
    try {
      const task = requireTask(journal.taskId)
      if (task.mode === 'lead' || task.parentTaskId || !DECISION_STATUSES.includes(task.status)
        || task.cycle !== journal.nextCycle - 1 || task.baseRef !== journal.oldBaseRef) {
        throw new TridentError('conflict', '重建日志与 solo 根任务的状态、底座或轮次不匹配。')
      }
      const bytes = await readFile(journal.patchPath)
      if (createHash('sha256').update(bytes).digest('hex') !== journal.patchHash) {
        throw new TridentError('conflict', '保存的重建补丁校验失败。')
      }
      // Durable intent owns forward recovery: caller cancellation and shutdown cannot interrupt bookkeeping.
      const controller = new AbortController()
      await opts.worktrees.rebuildInPlace(taskInfo(task), { baseRef: journal.newBaseRef, patch: bytes.toString('utf8'),
        setup: org.project.setup, env: { TRIDENT_TASK_ID: task.id }, signal: controller.signal })
      if (task.attention !== null) rememberedAttention.set(task.id, task.attention)
      return await commitRebase(journal)
    } catch (error) {
      await failRebase(journal, error)
      throw TridentError.from(error)
    }
  }

  const recoverRebases = async (parentId?: string): Promise<void> => {
    for (const journal of opts.tasks.rebaseJournals().filter((entry) => entry.phase === 'intent'
      && (parentId === undefined || entry.taskId === parentId || opts.tasks.get(entry.taskId)?.parentTaskId === parentId))) {
      try {
        const task = requireTask(journal.taskId)
        if (!task.worktree || !task.baseRef || !task.branch) throw new TridentError('conflict', '重建恢复缺少工作区或 baseRef。')
        if (quarantined.has(task.id) || !await releaseQuarantine(task)) {
          retainRebaseIsolation(task.id)
          throw new TridentError('conflict', `重建恢复无法证明工作区静止。${proofDetails.get(task.id) ?? ''}`)
        }
        const { org } = await loadValidOrg(task.project)
        await rebuildFromJournal(journal, org)
      } catch (error) {
        if (opts.tasks.rebaseJournals(journal.taskId).some((entry) => entry.decisionSeq === journal.decisionSeq && entry.phase === 'intent')) {
          await failRebase(journal, error)
        }
        opts.logger.warn('重建日志恢复失败，等待人工处理', { taskId: journal.taskId, error: errorMessage(error) })
      }
    }
  }

  const decideRebase = async (task: TaskRecord, req: TaskDecisionRequest, org: OrgSpec, step: TaskStep, signal: AbortSignal): Promise<TaskRecord | null> => {
    await stopActive(task.id)
    task = requireTask(task.id)
    if (!task.worktree || !task.baseRef || !task.branch) throw new TridentError('conflict', '任务缺少工作区或 baseRef，不能重建。')
    try {
      if (!(await stat(task.worktree)).isDirectory()) throw new TridentError('conflict', '任务工作区不存在。')
    } catch (error) { throw TridentError.from(error, 'conflict') }
    if (quarantined.has(task.id) || !await releaseQuarantine(task, signal)) {
      throw new TridentError('conflict', `无法证明工作区静止，禁止重建。${proofDetails.get(task.id) ?? ''}`)
    }
    throwIfAborted(signal)
    const decisionSeq = opts.tasks.nextSequence()
    const patch = await opts.worktrees.diff(taskInfo(task), signal)
    const runDir = await opts.worktrees.runDir(task.project, task.id)
    const patchPath = join(runDir, `rebase-${decisionSeq}.patch`)
    await writeFile(patchPath, patch, { signal })
    const { baseRef: newBaseRef } = await opts.worktrees.preflight(task.project, org.project.gate.protectedFiles, signal)
    if (newBaseRef === task.baseRef) {
      await changeStep(task.id, step, { summary: `${step.summary ? `${step.summary}；` : ''}无需重建` })
      return null
    }
    const trial = await opts.worktrees.create({ project: task.project, name: `${task.id}-rebase`, baseRef: newBaseRef, patch, setup: [], signal })
    await opts.worktrees.remove(trial)
    throwIfAborted(signal)
    const journal: RebaseJournal = { taskId: task.id, decisionSeq, by: step.decision!.by, note: req.note?.trim() || null,
      oldBaseRef: task.baseRef, newBaseRef, nextCycle: task.cycle + 1, patchPath, patchHash: patchHash(patch), phase: 'intent' }
    opts.tasks.putRebaseJournal(journal)
    return rebuildFromJournal(journal, org)
  }

  const recordEnding = async (taskId: string, req: TaskDecisionRequest, caller: string | null): Promise<void> => {
    const task = requireTask(taskId)
    if (task.mode !== 'lead' || task.parentTaskId || (req.action !== 'reject' && req.action !== 'cancel')) return
    if (req.rebase === true) throw new TridentError('bad_request', '只有 revise 可以指定 rebase: true。')
    if (req.rebase !== undefined && typeof req.rebase !== 'boolean') throw new TridentError('bad_request', 'rebase 必须是布尔值。')
    const { org } = await loadValidOrg(task.project)
    const actor = resolveCaller(caller, org)
    if (!canDecide(org, actor, task.createdBy)) throw new TridentError('forbidden', '当前调用方无权结束这个任务。')
    const by = actorOf(actor)
    const note = req.note?.trim() || null
    await updateTask(taskId, (current) => {
      if (current.ending) {
        if (current.ending.action !== req.action || current.ending.by !== by || current.ending.note !== note) {
          throw new TridentError('conflict', '父任务已有不同的结束决定。')
        }
        return current
      }
      applySignal(current, signalForDecision(req), now())
      return { ...current, ending: { action: req.action as 'reject' | 'cancel', by, note }, updatedAt: now() }
    })
    leadReady.delete(taskId)
    opts.tasks.clearDispatch(taskId)
  }

  const finalizeEndingTask = async (task: TaskRecord, action: 'reject' | 'cancel', by: string, note: string | null): Promise<TaskRecord> => {
    if (FINAL_STATUSES.includes(task.status)) return task
    const held = await heldForEnding(task)
    const previous = opts.tasks.steps(task.id).findLast((entry) => entry.kind === 'decision' && entry.status === 'running' && entry.decision?.action === action)
    const step = previous ?? await decisionStep(task, { action, note: note ?? undefined }, by, '收尾任务树')
    if (opts.tasks.cleanups().some((entry) => entry.taskId === task.id)) await cleanupEvidence(task, !!held)
    let patch = held?.patch ?? ''
    if (!held && task.worktree) {
      if (await worktreeExists(task)) patch = await opts.worktrees.diff(taskInfo(task))
      else {
        try { patch = await readFile(join(task.project, '.trident', 'runs', task.id, 'final.patch'), 'utf8') }
        catch (error) { throw new TridentError('conflict', `任务收尾缺少工作区和已保存补丁：${errorMessage(error)}`) }
      }
    }
    await saveFinalPatch(task, patch)
    if (task.worktree) {
      await prepareCleanup(task, patch, step, held)
      await removeRecordedWorkspace(task)
    }
    const result = transaction(() => {
      const current = requireTask(task.id)
      const updated = opts.tasks.update({ ...applySignal(current, { type: action }, now()), worktree: null, branch: null })
      opts.tasks.removeCleanup(task.id)
      if (held) opts.tasks.removeJournal(task.id)
      const finished = opts.tasks.updateStep(task.id, { ...step, status: 'passed', summary: action === 'cancel' ? '任务已取消' : '任务已拒绝', endedAt: now() })
      const parent = current.parentTaskId ? requireTask(current.parentTaskId) : null
      const updatedParent = parent ? opts.tasks.update({ ...parent,
        integrationConflicts: (parent.integrationConflicts ?? []).filter((entry) => entry.taskId !== task.id) }) : null
      return { updated, finished, updatedParent }
    })
    if (held) await releaseValidatedSnapshot(task, held)
    publishTask(result.updated)
    publishStep(task.id, result.finished)
    if (result.updatedParent) publishTask(result.updatedParent)
    await closeFinalWorker(result.updated)
    return result.updated
  }

  const cascadeEndingInner = async (parentId: string): Promise<TaskRecord> => {
    let parent = requireTask(parentId)
    if (!parent.ending) return parent
    const ending = parent.ending
    // Turns drain outside their own coordinator, so cancellation cannot deadlock an MCP call.
    await Promise.all([parent, ...childrenOf(parentId)].map((task) => stopActive(task.id)))
    quietLeads.delete(parentId)
    const controller = new AbortController()
    if (!await proveTreeQuiet(requireTask(parentId), controller.signal)) {
      throw new TridentError('conflict', '任务树尚未确认静止，保留 ending 与隔离工作区。')
    }
    // Roll forward started applications before cancelling the queued remainder.
    await recoverAcceptances(undefined, parentId)
    await recoverRebases(parentId)
    await drainIntents(parentId, controller.signal, true)
    for (const task of [parent, ...childrenOf(parentId)]) {
      await heldForEnding(task, controller.signal)
      if (opts.tasks.rebaseJournals(task.id).some((entry) => entry.phase === 'intent')) {
        throw new TridentError('conflict', '任务树仍有未完成的重建日志，保留 ending 等待恢复。')
      }
    }
    for (const child of childrenOf(parentId)) {
      if (FINAL_STATUSES.includes(child.status)) continue
      const cleanup = opts.tasks.cleanups().find((entry) => entry.taskId === child.id)
      if (cleanup && cleanup.action !== 'accept') {
        const original = opts.tasks.steps(child.id).find((step) => step.seq === cleanup.decisionSeq)!
        await finalizeEndingTask(child, cleanup.action, original.decision!.by, original.decision!.note)
      } else await finalizeEndingTask(child, 'cancel', ending.by, ending.note)
    }
    parent = requireTask(parentId)
    const updated = await finalizeEndingTask(parent, ending.action, ending.by, ending.note)
    leadBoundaries.delete(parentId)
    leadReady.delete(parentId)
    await collectBatches()
    return updated
  }

  const cascadeEnding = async (parentId: string): Promise<TaskRecord> => {
    try { return await cascadeEndingInner(parentId) }
    catch (error) { throw TridentError.from(error) }
  }

  const performDecision = async (
    taskId: string,
    req: TaskDecisionRequest,
    caller: string | null,
    signal: AbortSignal,
  ): Promise<TaskRecord> => {
    const ending = requireTask(taskId).ending
    if (!accepting && ending?.action !== req.action) throw cancelled('任务调度器正在关闭。')
    if (req.rebase !== undefined && typeof req.rebase !== 'boolean') throw new TridentError('bad_request', 'rebase 必须是布尔值。')
    if (req.rebase === true && req.action !== 'revise') throw new TridentError('bad_request', '只有 revise 可以指定 rebase: true。')
    let task = requireTask(taskId)
    if (req.rebase === true && (task.mode === 'lead' || task.parentTaskId)) throw new TridentError('not_supported', '只有 solo 根任务可以 rebase。')
    const { org } = await loadValidOrg(task.project)
    const callerObject = resolveCaller(caller, org)
    if (!canDecide(org, callerObject, task.createdBy)) {
      throw new TridentError('forbidden', '只有 owner、任务创建者，或组织图中级别高于创建者的 agent 能做这个决定。')
    }
    if (treeEnding(task)) {
      if (task.mode === 'lead' && task.ending?.action === req.action) return cascadeEnding(task.id)
      throw new TridentError('conflict', '父任务正在结束，不能接受新的决定。')
    }
    let journal = journalFor(taskId)
    const pendingCleanup = opts.tasks.cleanups().find((entry) => entry.taskId === taskId)
    if (pendingCleanup && !(pendingCleanup.action === 'accept' && journal?.phase === 'conflict')) {
      if (req.action !== pendingCleanup.action) throw new TridentError('conflict', '存在未完成的工作区清理，不能更换决定。')
      if (pendingCleanup.action !== 'accept') {
        await cleanupEvidence(task)
        const original = opts.tasks.steps(taskId).find((entry) => entry.seq === pendingCleanup.decisionSeq)!
        return finalizeEndingTask(task, pendingCleanup.action, original.decision!.by, original.decision!.note)
      }
    }
    if (quarantined.has(taskId)) {
      if (!await releaseQuarantine(task, signal)) {
        throw new TridentError('conflict', `worktree 尚未确认静止，禁止决定或清理。${proofDetails.get(taskId) ?? '静止证明超时'}`)
      }
      task = requireTask(taskId)
      kick()
    }
    if (journal && task.parentTaskId && (req.action === 'accept' || req.action === 'revise')
      && (journal.quarantine || journal.phase === 'verifying')) {
      await recoverAcceptancesInner(taskId, task.parentTaskId)
      task = requireTask(taskId)
      journal = journalFor(taskId)
    }
    if (req.rebase === true && journal && journal.phase !== 'conflict') {
      await recoverAcceptances(taskId)
      task = requireTask(taskId)
      journal = journalFor(taskId)
    }
    if (req.action !== 'accept' && journal && (journal.phase !== 'conflict' || req.action === 'revise')) {
      throw new TridentError('conflict', '存在未恢复的验收日志，请先恢复验收或人工处理，不能修订或清理。')
    }
    if (req.action === 'revise' && task.status === 'awaiting_acceptance' && !req.note?.trim()) {
      throw new TridentError('bad_request', '从待验收状态 revise 时必须写 note，说明要改什么。')
    }
    // This dry run is deliberately before the decision step and every side
    // effect. A rejected transition must leave no timeline entry behind.
    applySignal(task, signalForDecision(req), now())
    const by = actorOf(callerObject)
    if (task.parentTaskId) {
      const parent = requireTask(task.parentTaskId)
      const pending = parent.acceptIntents?.find((entry) => entry.taskId === task.id)
      if (pending) {
        if (req.action === 'accept' && pending.apply === (req.apply !== false) && pending.note === (req.note?.trim() || null)) return task
        throw new TridentError('conflict', '子任务已有待处理的验收决定。')
      }
      if (req.action === 'accept') {
        const result = transaction(() => {
          const current = requireTask(task.id)
          const latestParent = requireTask(parent.id)
          if (latestParent.ending) throw new TridentError('conflict', '父任务正在结束。')
          const step = opts.tasks.appendStep(task.id, { kind: 'decision', cycle: current.cycle, attempt: current.attempt,
            agentId: null, model: null, sessionId: null, status: 'running', summary: '验收已排队，等待父任务静止后处理',
            startedAt: now(), endedAt: null, decision: { by, action: 'accept', note: req.note?.trim() || null } })
          const updatedParent = opts.tasks.update({ ...latestParent, acceptIntents: [...(latestParent.acceptIntents ?? []),
            { taskId, by, apply: req.apply !== false, note: req.note?.trim() || null, seq: opts.tasks.nextSequence() }], updatedAt: now() })
          return { step, updatedParent }
        })
        publishStep(task.id, result.step)
        publishTask(result.updatedParent)
        kick()
        return requireTask(task.id)
      }
    }
    if (task.parentTaskId && task.worktree) {
      await stopActive(task.id)
      if (!await releaseQuarantine(requireTask(task.id), signal)) {
        quarantined.add(task.id)
        leases.set(task.id, { agentId: task.assignee, owner: null })
        const message = `子任务尚未确认静止，worktree 已隔离。${proofDetails.get(task.id) ?? ''}`
        const failed = await decisionStep(task, req, by, message)
        await changeStep(task.id, failed, { status: 'failed', error: message, endedAt: now() })
        throw new TridentError('conflict', message)
      }
    }
    if (task.mode === 'lead' && req.action === 'accept' && (childrenOf(task.id).some((child) => !FINAL_STATUSES.includes(child.status))
      || task.acceptIntents?.length || task.integrationConflicts?.length)) throw new TridentError('conflict', '子任务与集成决定尚未完成。')
    const priorAttention = task.attention
    const summary = req.action === 'revise' && priorAttention !== null
      ? `之前停在：${ATTENTION_REASON_LABELS[priorAttention.reason]}——${firstLine(priorAttention.message)}`
      : ''
    let step = await decisionStep(task, req, by, summary)

    if (req.action === 'accept') {
      const updated = await decideAccept(task, req, org, step, signal)
      kick()
      return updated
    }

    try {
      if (req.action === 'revise') {
        await stopActive(task.id)
        if (quarantined.has(task.id)) throw new TridentError('conflict', '执行进程尚未确认静止。')
        if (task.mode === 'lead') {
          leadReady.delete(task.id)
          leadBoundaries.delete(task.id)
          opts.tasks.clearDispatch(task.id)
        }
        if (req.rebase === true) {
          const rebuilt = await decideRebase(task, req, org, step, signal)
          if (rebuilt !== null) { kick(); return rebuilt }
          step = opts.tasks.steps(task.id).find((entry) => entry.seq === step.seq) ?? step
        }
        const retryStage = !req.note?.trim() && !req.rebase ? await retryReviewStage(task, signal) : undefined
        if (priorAttention !== null && !retryStage) rememberedAttention.set(task.id, priorAttention)
        const updated = await updateTask(task.id, (current) => {
          const revised = reviseTask(current, retryStage)
          const enqueueSeq = retryStage
            ? opts.tasks.dispatchSequence(task.id, `review:${revised.cycle}:${revised.attempt}:${retryStage}`)
            : opts.tasks.nextSequence()
          return { ...revised, enqueueSeq }
        })
        await changeStep(task.id, step, {
          status: 'passed',
          summary: retryStage ? `仅重试${retryStage === 'final' ? '终审' : '同侪审查'}；${step.summary}` : step.summary || '负责人要求再修订一轮',
          endedAt: now(),
        })
        kick()
        return updated
      }

      await stopActive(task.id)
      if (quarantined.has(task.id)) throw new TridentError('conflict', `执行进程尚未静止，保留隔离 worktree。${proofDetails.get(task.id) ?? '未获得进程静止证明'}`)
      const current = requireTask(task.id)
      const held = await heldForEnding(current, signal)
      if (held) {
        if (pendingCleanup) await cleanupEvidence(current, true)
        await saveFinalPatch(current, held.patch)
        await prepareCleanup(current, held.patch, step, held)
        step = await removeForDecision(current, step)
      } else if (current.worktree !== null) {
        let patch: string | null = null
        try {
          patch = await opts.worktrees.diff(taskInfo(current))
        } catch (error) {
          if (current.mode === 'lead' || current.parentTaskId) throw error
          step = await decisionWarning(current, step, '读取最终补丁失败，继续完成决定', error)
        }
        if (patch !== null) {
          try {
            await saveFinalPatch(current, patch)
          } catch (error) {
            if (current.mode === 'lead' || current.parentTaskId) throw error
            step = await decisionWarning(current, step, '保存 final.patch 失败，继续完成决定', error)
          }
        }
        await prepareCleanup(current, patch ?? '', step)
        step = await removeForDecision(current, step)
      }
      const updated = await transitionFinal(task.id, signalForDecision(req), held)
      if (held) await releaseValidatedSnapshot(current, held)
      await changeStep(task.id, step, {
        status: 'passed',
        summary: step.summary || (req.action === 'reject' ? '任务已拒绝' : '任务已取消'),
        endedAt: now(),
      })
      await closeFinalWorker(updated)
      kick()
      return updated
    } catch (error) {
      await changeStep(task.id, step, {
        status: 'failed',
        summary: errorMessage(error),
        error: errorMessage(error),
        endedAt: now(),
      })
      throw error instanceof TridentError ? error : TridentError.from(error)
    }
  }

  const waitForDecision: TaskSupervisor['wait'] = async (taskId, waitOpts) => {
    let detail = requireDetail(taskId)
    if (DECISION_STATUSES.includes(detail.status) || FINAL_STATUSES.includes(detail.status)) {
      return { task: detail, timedOut: false }
    }
    if (waitOpts.signal?.aborted) throw cancelled('等待任务状态已取消。')
    return new Promise<TaskWaitResult>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let unsubscribe = (): void => {}
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        waitOpts.signal?.removeEventListener('abort', onAbort)
        unsubscribe()
      }
      const finish = (result: TaskWaitResult): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(cancelled('等待任务状态已取消。'))
      }
      unsubscribe = opts.bus.subscribe({ kinds: ['task.update'] }, (event) => {
        if (event.kind !== 'task.update' || event.taskId !== taskId) return
        if (!DECISION_STATUSES.includes(event.task.status) && !FINAL_STATUSES.includes(event.task.status)) return
        finish({ task: requireDetail(taskId), timedOut: false })
      })
      waitOpts.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => finish({ task: requireDetail(taskId), timedOut: true }), waitOpts.timeoutMs)
      timer.unref?.()
      // Close the subscribe/recheck race without relying on event history.
      detail = requireDetail(taskId)
      if (DECISION_STATUSES.includes(detail.status) || FINAL_STATUSES.includes(detail.status)) {
        finish({ task: detail, timedOut: false })
      }
    })
  }

  const supervisor: TaskSupervisor = {
    async org(project, caller) {
      const canonical = await canonicalProject(project)
      const loaded = await loadOrg(canonical, knownAgents())
      const resolved = resolveCaller(caller, loaded.org)
      const role = resolved.kind === 'agent'
        ? loaded.org?.members.find((member) => member.agentId === resolved.agentId)?.role ?? null
        : null
      return { project: canonical, file: loaded.file, org: loaded.org, problems: loaded.problems, caller: resolved, role, quotaHolds: supervisor.quotaHolds() }
    },

    quotaHolds(agentId) {
      return opts.tasks.quotaHolds().filter((hold) => now() < hold.until && (agentId === undefined || hold.agentId === agentId))
    },

    async quotaUsage(agentId, refresh = false, signal) {
      throwIfAborted(signal)
      if (refresh && accepting) {
        const members = usageMembers().filter((agent) => agentId === undefined || agent.id === agentId)
        const pending = Promise.all(members.map((agent) => refreshUsage(agent.id)))
        // One caller cancelling must not cancel the read shared with other callers or the scheduler.
        let onAbort: (() => void) | undefined
        try {
          await Promise.race([pending, new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(cancelled('额度查询已取消。'))
            signal?.addEventListener('abort', onAbort, { once: true })
            if (signal?.aborted) onAbort()
          })])
        } finally { if (onAbort) signal?.removeEventListener('abort', onAbort) }
      }
      throwIfAborted(signal)
      return structuredClone([...usageSnapshots.values()].filter((snapshot) => agentId === undefined || snapshot.agentId === agentId))
    },

    async clearQuotaHold(agentId, caller, signal, model) {
      if (!accepting) throw cancelled('任务调度器正在关闭。')
      throwIfAborted(signal)
      const loaded = await waitForCaller(loadOrg(opts.hub.repoRoot, knownAgents()),
        AbortSignal.any([...(signal ? [signal] : []), quotaController.signal, AbortSignal.timeout(5_000)]),
        '解除额度挂起请求已取消或超时。')
      throwIfAborted(signal)
      if (!accepting) throw cancelled('任务调度器正在关闭。')
      if (!canDirect(loaded.org, resolveCaller(caller, loaded.org), agentId)) {
        throw new TridentError('forbidden', `无权解除 ${agentId} 的额度挂起。`)
      }
      clearHold(agentId, model)
    },

    async assign(req, caller, signal) {
      if (!accepting) throw cancelled('任务调度器正在关闭，不再接受新任务。')
      throwIfAborted(signal)
      const project = await canonicalProject(req.project)
      const { org } = await loadValidOrg(project)
      throwIfAborted(signal)
      if (req.title.trim().length === 0) throw new TridentError('bad_request', 'title 不能为空。')
      if (req.brief.trim().length === 0) throw new TridentError('bad_request', 'brief 不能为空。')
      if (!Array.isArray(req.files) || req.files.length === 0) {
        throw new TridentError('bad_request', 'files 必须是非空数组。')
      }
      const fileProblems = req.files.flatMap((file, index) => {
        const problem = typeof file === 'string' ? validateTaskFile(file) : '必须是字符串'
        return problem === null ? [] : [`files[${index}]（${String(file)}）：${problem}`]
      })
      if (fileProblems.length > 0) throw new TridentError('bad_request', fileProblems.join('\n'))

      const limits = { maxSubtasks: 8, maxTreeTurns: 64, ...org.project.limits, ...req.limits }
      const limitProblems = (Object.entries(limits) as [keyof TaskRecord['limits'], unknown][])
        .filter(([, value]) => !isPositiveInteger(value))
        .map(([key]) => `limits.${key}：必须是正整数`)
      if (limitProblems.length > 0) throw new TridentError('bad_request', limitProblems.join('\n'))
      if (req.parentTaskId !== undefined) {
        const root = findRootTask(req.parentTaskId)
        if (root === null) throw new TridentError('bad_request', '父任务不存在、父链断裂或存在环，无法确定根任务。')
        limits.maxTreeTurns = Math.min(limits.maxTreeTurns ?? 64, root.limits.maxTreeTurns ?? 64)
      }

      const assignee = req.assignee ?? org.project.defaultAssignee
      const member = org.members.find((candidate) => candidate.agentId === assignee)
      if (!member || !member.active || member.reach !== 'hub') {
        throw new TridentError('bad_request', `assignee 必须是组织配置里启用中的 hub 成员：${assignee}`)
      }
      const callerObject = resolveCaller(caller, org)
      if (!canDirect(org, callerObject, assignee)) {
        throw new TridentError('forbidden', `当前调用方无权给 ${assignee} 派任务；任务只能派给自己或组织图中级别更低的启用成员。`)
      }
      const timestamp = now()
      const tasksPerDay = member.budget?.tasksPerDay
      const tier = req.tier ?? 'simple'
      const reviewEnabled = req.review ?? org.project.review
      const reviewer = reviewEnabled ? member.reviewedBy ?? null : null
      const task: TaskRecord = {
        id: newTaskId(),
        title: req.title.trim(),
        brief: req.brief.trim(),
        project,
        files: [...req.files],
        tier,
        model: req.model ?? member.models?.[tier] ?? null,
        effort: req.effort ?? member.efforts?.[tier] ?? null,
        assignee,
        reviewer,
        finalReviewer: reviewEnabled ? member.finalReviewedBy ?? null : null,
        reviewStage: null,
        createdBy: actorOf(callerObject),
        status: 'queued',
        attention: null,
        limits,
        turnAllowance: limits.maxTaskTurns,
        cycle: 1,
        attempt: 0,
        repairs: 0,
        reviewRound: 0,
        baseRef: null,
        branch: null,
        worktree: null,
        workerSessionId: null,
        usage: { tokens: 0, turns: 0 },
        createdAt: timestamp,
        updatedAt: timestamp,
        endedAt: null,
      }
      if (!accepting) throw cancelled('任务调度器正在关闭。')
      if (req.parentTaskId && requireTask(req.parentTaskId).ending) throw new TridentError('conflict', '父任务正在结束，不再接收子任务。')
      const insert = (): TaskRecord => transaction(() => {
        if (!accepting) throw cancelled('任务调度器正在关闭。')
        throwIfAborted(signal)
        if (tasksPerDay !== undefined) {
          const assigned = opts.tasks.countAssigned(assignee, localDayStart(timestamp))
          if (assigned >= tasksPerDay) {
            throw new TridentError(
              'budget_exhausted',
              `成员 ${assignee} 的每日任务上限为 ${tasksPerDay}，今天已经接了 ${assigned} 个，明天 0 点恢复。`,
            )
          }
        }
        const rank = { engineer: 1, director: 2, ceo: 3 }
        if (req.mode !== undefined && req.mode !== 'solo' && req.mode !== 'lead') throw new TridentError('bad_request', 'mode 必须是 solo 或 lead。')
        if (req.parentTaskId !== undefined) {
          const parent = requireTask(req.parentTaskId)
          if (req.mode === 'lead' || parent.mode !== 'lead' || parent.project !== project
            || parent.status !== 'implementing' || parent.ending) {
            throw new TridentError('bad_request', '父任务必须是同项目中正在实现且未结束的 lead，子任务必须是 solo。')
          }
          const parentMember = org.members.find((entry) => entry.agentId === parent.assignee)
          if (callerObject.kind !== 'agent' || callerObject.agentId !== parent.assignee
            || !parentMember || rank[member.role] >= rank[parentMember.role]) {
            throw new TridentError('forbidden', '只有 lead 执行者可以给自己的下级派子任务。')
          }
          for (const file of task.files) {
            if (/[*?\[\]]/u.test(file) || !parent.files.some((scope) => matchGlob(scope, file))) {
              throw new TridentError('bad_request', `子任务路径必须明确且位于父任务范围内：${file}`)
            }
            if (org.project.gate.protectedFiles.some((scope) => matchGlob(scope, file)) && !parent.files.includes(file)) {
              throw new TridentError('bad_request', `受保护路径必须由父子逐字授权：${file}`)
            }
          }
          if (childrenOf(parent.id).length >= (parent.limits.maxSubtasks ?? 8)) throw new TridentError('budget_exhausted', '父任务的终生子任务额度已用完。')
          task.parentTaskId = parent.id
          task.limits.maxTreeTurns = Math.min(task.limits.maxTreeTurns ?? 64, parent.limits.maxTreeTurns ?? 64)
        } else {
          task.parentTaskId = null
          if (req.mode === 'lead' && !org.members.some((entry) => entry.active && entry.reach === 'hub' && rank[entry.role] < rank[member.role])) {
            throw new TridentError('bad_request', 'lead 执行者必须有启用中的下级 hub 成员。')
          }
        }
        task.mode = req.mode ?? 'solo'
        task.snapshotRef = null
        if (!task.parentTaskId) task.treeTurns = 0
        task.enqueueSeq = opts.tasks.nextSequence()
        opts.tasks.create(task)
        return task
      })
      if (req.parentTaskId) await waitForCaller(withParent(req.parentTaskId, insert), signal)
      else insert()
      publishTask(task)
      kick()
      return task
    },

    async decide(taskId, req, caller, signal) {
      // Reconcile must not race a newly owned verification directory.
      if (started && !ready) {
        await waitForCaller(startup ?? Promise.resolve(), signal)
        if (!ready) throw cancelled('任务恢复尚未完成，不能接受决定。')
      }
      if (!accepting) throw cancelled('任务调度器正在关闭，不再接受决定。')
      throwIfAborted(signal)
      const controller = new AbortController()
      blockedDecisions.set(taskId, (blockedDecisions.get(taskId) ?? 0) + 1)
      const operation = serialDecision(taskId, async () => {
        await recordEnding(taskId, req, caller)
        const task = requireTask(taskId)
        if (req.rebase !== true && task.parentTaskId && treeEnding(task)) throw new TridentError('conflict', '父任务正在结束，不再接收子任务决定。')
        const parentId = task.parentTaskId ?? (task.mode === 'lead' ? task.id : null)
        return parentId ? withParent(parentId, () => performDecision(taskId, req, caller, controller.signal))
          : performDecision(taskId, req, caller, controller.signal)
      })
        .finally(() => {
          const remaining = (blockedDecisions.get(taskId) ?? 1) - 1
          if (remaining === 0) blockedDecisions.delete(taskId)
          else blockedDecisions.set(taskId, remaining)
          kick()
        })
      const activeDecision: ActiveDecision = { controller, done: operation }
      activeDecisions.add(activeDecision)
      void operation.then(
        () => activeDecisions.delete(activeDecision),
        () => activeDecisions.delete(activeDecision),
      )
      return waitForCaller(operation, signal)
    },

    get(taskId) {
      return requireDetail(taskId)
    },

    list(filter) {
      if (filter?.project === undefined) return opts.tasks.list(filter)
      let project = filter.project
      try {
        project = realpathSync(project)
      } catch {
        // A missing path still has a useful literal meaning for stored records.
      }
      return opts.tasks.list({ ...filter, project })
    },

    wait: !opts.decisionNotices ? waitForDecision : async (taskId, waitOpts) => {
      waiters.set(taskId, (waiters.get(taskId) ?? 0) + 1)
      try {
        return await waitForDecision(taskId, waitOpts)
      } finally {
        const remaining = waiters.get(taskId)! - 1
        if (remaining) waiters.set(taskId, remaining)
        else {
          waiters.delete(taskId)
          kick()
        }
      }
    },

    async diff(taskId, signal) {
      const task = requireTask(taskId)
      throwIfAborted(signal)
      if (task.worktree !== null) return opts.worktrees.diff(taskInfo(task), signal)
      try {
        const runDir = await opts.worktrees.runDir(task.project, task.id)
        return await readFile(join(runDir, 'final.patch'), 'utf8')
      } catch (error) {
        if (isMissing(error)) return ''
        throw TridentError.from(error)
      }
    },

    async report(taskId, signal) {
      const detail = requireDetail(taskId)
      throwIfAborted(signal)
      const diffStat = detail.worktree === null
        ? null
        : await opts.worktrees.diffStat(taskInfo(detail), signal)
      const pending = detail.status === 'queued' || detail.status === 'quota_wait' || (detail.status === 'waiting' && leadReady.has(detail.id))
      const loaded = pending ? await loadOrg(detail.project, knownAgents()) : null
      throwIfAborted(signal)
      const model = detail.status === 'quota_wait' ? quotaModel(detail, loaded?.org ?? undefined) : detail.model
      const executor = detail.status === 'quota_wait' ? quotaExecutor(detail, loaded?.org ?? undefined) ?? detail.assignee : detail.assignee
      const hold = detail.status === 'waiting' && leadReady.get(detail.id) === 'gate' ? null : effectiveHold(executor, model)
      const reportDetail = { ...detail,
        ...(detail.subtasks ? { subtasks: detail.subtasks.map((child) => requireDetail(child.id)) } : {}) }
      const report = renderTaskReport(reportDetail, diffStat, hold)
      if (!loaded) return report
      const member = loaded.org?.members.find((candidate) => candidate.agentId === executor)
      if (loaded.org === null || member === undefined) return report
      const timestamp = now()
      const mayStartAt = nextStart(member.schedule, Math.max(timestamp, hold?.until ?? timestamp))
      if (detail.status === 'quota_wait') return renderTaskReport(reportDetail, diffStat, {
        ...(hold ?? opts.tasks.lastQuotaHold(executor, memberModel(executor, model)) ?? {
          agentId: executor, model: memberModel(executor, model), kind: 'wait', source: 'backoff', reason: '额度', taskId: detail.id,
          setAt: timestamp, strikes: 1,
        }),
        until: mayStartAt,
      })
      if (hold) return renderTaskReport(reportDetail, diffStat, { ...hold, until: mayStartAt })
      if (mayStartAt === timestamp) return report
      const label = detail.status === 'waiting' ? (leadReady.get(detail.id) === 'gate' ? '等待闸门' : '等待汇总') : '排队中'
      const held = `（${label}：等 ${detail.assignee} 的工作时段，预计 ${utcTime(mayStartAt)} 开始，本地时间 ${localTime(mayStartAt)}）`
      return `${held}\n${report}`
    },

    start() {
      if (started) return
      started = true
      startup = initialise().catch((error: unknown) => {
        opts.logger.error('任务调度器启动失败', { error: errorMessage(error) })
      })
    },

    rescanDecisionNotices() { if (opts.decisionNotices) kick() },

    beginDispose() {
      if (!accepting) return
      accepting = false
      quotaController.abort()
      if (queueRetryTimer !== null) {
        clearTimeout(queueRetryTimer)
        queueRetryTimer = null
      }
      cancelScheduleTimer()
      for (const entry of active.values()) {
        entry.controller.abort()
      }
      for (const decision of activeDecisions) decision.controller.abort()
      for (const controller of coordinationControllers) controller.abort()
    },

    async dispose() {
      supervisor.beginDispose()
      await startup
      await queueRun
      await Promise.allSettled([...usagePending.values()])
      for (const entry of active.values()) {
        entry.controller.abort()
      }
      await Promise.allSettled([...active.values()].map((entry) => entry.done))
      await Promise.allSettled([...activeDecisions].map((decision) => decision.done))
      await Promise.allSettled([...coordinations])
      while (parentChains.size > 0) await Promise.allSettled([...parentChains.values()])
      await Promise.allSettled([...taskChains.values(), ...decisionChains.values()])
      for (const task of opts.tasks.list({ status: [...ACTIVE_STATUSES], limit: ALL_TASKS_LIMIT })) {
        const resumableFinal = task.status === 'reviewing' && task.reviewStage === 'final' && !quarantined.has(task.id)
        if (!resumableFinal) await transition(task.id, {
          type: 'stopped', reason: 'interrupted', message: 'hub 关闭时这个任务正在进行，已经停下。',
        })
      }
    },
  }

  return supervisor
}
