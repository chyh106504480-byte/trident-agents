import { TridentError } from '@trident/protocol'
import type { TaskDetail, TaskMode, TaskRecord, TaskStatus } from '@trident/protocol'

/** Statuses from which a sub-task no longer needs its lead to act. */
const FINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['accepted', 'rejected', 'cancelled'])

// Ledger waits over two hours are usually forgotten decisions.
const STALE_DECISION_MS = 2 * 60 * 60 * 1000

/**
 * The task fields that let the CEO decide what to inspect without repeating its brief,
 * plus the mode/parent shape and, for a lead, its exact sub-task counts when known.
 */
export type TaskSummary = Pick<TaskRecord,
  'id' | 'title' | 'status' | 'assignee' | 'reviewer' | 'tier' | 'model' | 'effort' | 'cycle' | 'attempt'
  | 'attention' | 'createdAt' | 'updatedAt'
> & {
  /** `solo` for records written before lead tasks existed. */
  mode: TaskMode
  /** The lead task this is a sub-task of, or null for a top-level task. */
  parentTaskId: string | null
  /** Provider token totals include cache reads when reported. */
  usage: { tokens: number; turns: number; cachedTokens: number | null }
  /** Legacy tasks have no per-task turn fuse. */
  turnBudget: { used: number; allowance: number } | null
  /** Highlights decisions that have waited long enough to be forgotten. */
  waitNotice: string | null
  /**
   * A lead's sub-task totals: present only when the caller supplied the full `subtasks`
   * array, and omitted rather than reported as zero when it has only a list record.
   */
  subtaskCounts?: { total: number; final: number }
}

/** Reads one task's detail; injected so the bridge can use its authenticated client. */
export type TaskDetailReader = (taskId: string, signal?: AbortSignal) => Promise<TaskDetail>

/** Highlights forgotten decisions using only the task's last status transition time. */
export function decisionWaitNotice(task: TaskRecord, now: number): string | null {
  if (task.status !== 'awaiting_acceptance' && task.status !== 'needs_attention') return null
  const elapsed = now - task.updatedAt
  if (elapsed < STALE_DECISION_MS) return null
  const hours = Math.floor(elapsed / (60 * 60 * 1000))
  return hours >= 48 ? `已等 ${Math.floor(hours / 24)} 天` : `已等 ${hours} 小时`
}

/** Reduces an MCP task payload without exposing the task instructions or editable scope. */
export const summarizeTask = (task: TaskRecord, subtasks?: readonly TaskRecord[], now: number = Date.now()): TaskSummary => {
  const mode = task.mode ?? 'solo'
  const summary: TaskSummary = {
    id: task.id,
    title: task.title,
    status: task.status,
    assignee: task.assignee,
    reviewer: task.reviewer,
    tier: task.tier,
    model: task.model,
    effort: task.effort ?? null,
    cycle: task.cycle,
    attempt: task.attempt,
    attention: task.attention === null
      ? null
      : { ...task.attention, message: task.attention.message.split(/\r\n?|\n/, 1)[0] },
    mode,
    parentTaskId: task.parentTaskId ?? null,
    usage: {
      tokens: task.usage?.tokens ?? 0,
      turns: task.usage?.turns ?? 0,
      cachedTokens: task.usage?.cachedTokens ?? null,
    },
    turnBudget: task.turnAllowance === undefined ? null : { used: task.usage?.turns ?? 0, allowance: task.turnAllowance },
    waitNotice: decisionWaitNotice(task, now),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
  if (mode === 'lead' && subtasks !== undefined) {
    summary.subtaskCounts = {
      total: subtasks.length,
      final: subtasks.filter((child) => FINAL_TASK_STATUSES.has(child.status)).length,
    }
  }
  return summary
}

const tokenCount = (tokens: number): string => tokens < 10_000 ? String(tokens)
  : tokens < 100_000_000 ? `${(tokens / 10_000).toFixed(1)}万` : `${(tokens / 100_000_000).toFixed(1)}亿`

/** Reminds the decision-maker of cumulative spending after repeated revisions. */
export function reviseSpendNotice(task: TaskRecord): string | null {
  if (typeof task.cycle !== 'number' || !(task.cycle >= 3)) return null
  const turns = task.usage?.turns ?? 0
  const cached = task.usage?.cachedTokens === undefined ? '' : `（其中缓存重读 ${tokenCount(task.usage.cachedTokens)}）`
  const remaining = task.turnAllowance === undefined
    ? '这是熔断规则之前建的任务，不受熔断限制'
    : `熔断还剩 ${Math.max(0, task.turnAllowance - turns)} 轮`
  return `已返工到第 ${task.cycle} 个周期；累计 ${turns} 轮，token ${tokenCount(task.usage?.tokens ?? 0)}${cached}（Codex 口径，含缓存重读，不等于额度）；${remaining}。返工超过两轮的任务大多不值得继续，考虑 reject 后拆小重派。`
}

/**
 * Summarizes a task, reading a lead's detail so `subtaskCounts` is exact. A detail read that
 * fails, or a detail without a `subtasks` field, leaves the counts out — the bridge does not
 * know the count then, and an omitted count is honest where a zero would be a lie.
 */
export async function summarizeWithCounts(
  task: TaskRecord,
  readDetail: TaskDetailReader,
  signal?: AbortSignal,
  now: number = Date.now(),
): Promise<TaskSummary> {
  if ((task.mode ?? 'solo') !== 'lead') return summarizeTask(task, undefined, now)
  try {
    const detail = await readDetail(task.id, signal)
    return summarizeTask(task, detail.subtasks, now)
  } catch (error) {
    if (signal?.aborted || (error instanceof TridentError && error.code === 'cancelled')) throw error
    return summarizeTask(task, undefined, now)
  }
}
