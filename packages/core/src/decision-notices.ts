import type { TaskRecord } from '@trident/protocol'
import { ATTENTION_REASON_LABELS, TASK_STATUS_LABELS } from './task-prompts.js'

/** Minimum time a decision must remain outstanding before the first notice. */
export const firstDelayMs = 10 * 60_000
/** Minimum interval between queued notices for one decision. */
export const repeatMs = 2 * 60 * 60_000
/** Lifetime allowance for one task/status/updatedAt key. */
export const maxPerKey = 3
/** Project allowance in messages per local calendar day. */
export const maxPerDay = 12

/** Local midnight identifies the calendar day even on clock-change weekends. */
export function noticeDay(timestamp: number): number {
  return new Date(timestamp).setHours(0, 0, 0, 0)
}

/** Project history sufficient to plan the candidate tasks and today's allowance. */
export type DecisionNoticeLedger = {
  keys: Map<string, { count: number; lastSentAt: number }>
  days: Map<number, number>
}

/** One project message and the per-key counters to commit atomically with it. */
export type DecisionNotice = {
  project: string
  requestId: string
  body: string
  day: number
  sentAt: number
  entries: { key: string; count: number }[]
}

function formatWaitDuration(elapsedMs: number): string {
  const totalMinutes = Math.max(0, Math.floor(elapsedMs / 60_000))
  if (totalMinutes < 60) return `已等 ${totalMinutes} 分钟`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `已等 ${hours} 小时` : `已等 ${hours} 小时 ${minutes} 分钟`
}

type Candidate = Pick<TaskRecord, 'id' | 'project' | 'title' | 'status' | 'parentTaskId' | 'updatedAt' | 'attention'>

/** Groups due decisions for projects with an active duty endpoint and computes the next scheduler deadline. */
export function planDecisionNotices(tasks: readonly Candidate[], waiters: ReadonlyMap<string, number>,
  ledgers: ReadonlyMap<string, DecisionNoticeLedger>, now: number): { notices: DecisionNotice[]; wakeAt: number | null } {
  const day = noticeDay(now)
  const tomorrow = new Date(day)
  tomorrow.setHours(24, 0, 0, 0)
  const projects = new Map<string, { task: Candidate; token: string; key: string; count: number; due: number }[]>()
  for (const task of tasks) {
    const ledger = ledgers.get(task.project)
    if (!ledger || task.parentTaskId !== null || (waiters.get(task.id) ?? 0) > 0
      || (task.status !== 'awaiting_acceptance' && task.status !== 'needs_attention')) continue
    const key = JSON.stringify([task.id, task.status, task.updatedAt])
    const prior = ledger.keys.get(key)
    if (prior && prior.count >= maxPerKey) continue
    const group = projects.get(task.project) ?? []
    group.push({ task, key, token: `${task.id}@${task.updatedAt}`, count: prior?.count ?? 0,
      due: prior ? prior.lastSentAt + repeatMs : task.updatedAt + firstDelayMs })
    projects.set(task.project, group)
  }
  const notices: DecisionNotice[] = []
  let wakeAt = Infinity
  for (const [project, group] of projects) {
    const spent = ledgers.get(project)!.days.get(day) ?? 0
    const due = spent >= maxPerDay ? [] : group.filter(entry => entry.due <= now)
    due.sort((a, b) => a.token < b.token ? -1 : a.token > b.token ? 1 : 0)
    if (due.length) {
      const ids = due.map(entry => entry.token).join(',')
      const lines = due.map(({ task }) => {
        const reason = task.attention ? `（${ATTENTION_REASON_LABELS[task.attention.reason]}）` : ''
        const title = task.title.replace(/\s+/gu, ' ').trim()
        return `${task.id} ${title}｜${TASK_STATUS_LABELS[task.status]}${reason}｜${formatWaitDuration(now - task.updatedAt)}`
      })
      lines.push('请用 trident_task_report 查看任务报告。')
      notices.push({ project, requestId: `notice:${project}:${ids}`, body: lines.join('\n'), sentAt: now, day,
        entries: due.map(({ key, count }) => ({ key, count: count + 1 })) })
    }
    const limited = spent + Number(due.length > 0) >= maxPerDay
    for (const entry of group) {
      const sent = entry.due <= now && spent < maxPerDay
      if (sent && entry.count + 1 >= maxPerKey) continue
      const next = sent ? now + repeatMs : entry.due
      wakeAt = Math.min(wakeAt, limited ? Math.max(tomorrow.getTime(), next) : next)
    }
  }
  return { notices, wakeAt: Number.isFinite(wakeAt) ? wakeAt : null }
}
