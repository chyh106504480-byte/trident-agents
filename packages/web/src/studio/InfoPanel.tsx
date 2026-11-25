import { useEffect, useMemo, useState } from 'react'
import type { OrgMember, SessionRecord, StoredEvent, UsageReport } from '@trident/protocol'
import { api } from '../api.js'
import { useStore } from '../store.js'
import type { StudioAgent } from './Avatar.js'
import { modelChoices, modelDisplayName } from './conversation-data.js'
import { agentProfiles, relativeTime } from './studio-data.js'
import { formatDateTime, formatTokens, latestContextUsage, startOfToday, visibleTags } from './task-data.js'

const emptyEvents: StoredEvent[] = []

/** Right column: today's usage, this conversation's properties and tags, and a shortcut to what awaits acceptance. */
export function InfoPanel({
  session,
  agent,
  members,
  awaiting,
  now,
  onOpenTasks,
}: {
  session: SessionRecord | null
  agent: StudioAgent | null
  members: OrgMember[]
  awaiting: number
  now: number
  onOpenTasks: () => void
}) {
  const events = useStore((s) => (session ? (s.events[session.id] ?? emptyEvents) : emptyEvents))
  // The raw model value can be an opaque string (DeepSeek's is JSON), so show the name the agent advertises.
  const agentRow = useStore((s) => s.agents.find((row) => row.descriptor.id === session?.agentId) ?? null)
  const [report, setReport] = useState<UsageReport | null>(null)
  const status = session?.status

  // Re-read when a turn settles: that is when the number has changed.
  useEffect(() => {
    const controller = new AbortController()
    const load = (): void => {
      api
        .usage({ since: startOfToday(Date.now()) }, controller.signal)
        .then((r) => {
          if (!controller.signal.aborted) setReport(r)
        })
        .catch(() => {
          // No number is better than a wrong one; the block simply stays hidden.
        })
    }
    load()
    const timer = setInterval(load, 120_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [status])

  const budget = members.find((m) => m.agentId === agent)?.budget?.tokensPerDay
  const mine = report?.byAgent.find((a) => a.agentId === agent)
  const context = useMemo(() => latestContextUsage(events), [events])
  const tags = session ? visibleTags(session.tags) : []

  return (
    <>
      <h3>概览</h3>
      {report ? (
        <div className="ip-stat">
          <small>今日用量</small>
          <b>{formatTokens(report.total.used)} tokens</b>
          {budget && mine ? (
            <>
              <div className="ip-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((mine.used / budget) * 100))}>
                <i style={{ width: `${Math.min(100, (mine.used / budget) * 100)}%` }} />
              </div>
              <small>
                {agentProfiles[agent as StudioAgent].name} 今日 {formatTokens(mine.used)} / 预算 {formatTokens(budget)}
              </small>
            </>
          ) : (
            <small>共 {report.total.turns} 轮</small>
          )}
        </div>
      ) : null}
      {context ? (
        <div className="ip-stat r">
          <small>本会话上下文</small>
          <b>
            {formatTokens(context.used)} / {formatTokens(context.max)}
          </b>
          <div className="ip-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((context.used / context.max) * 100))}>
            <i style={{ width: `${Math.min(100, (context.used / context.max) * 100)}%` }} />
          </div>
        </div>
      ) : null}
      {session && agent ? (
        <>
          <h4>属性</h4>
          <div className="ip-kv">
            <span>员工</span>
            <b>{agentProfiles[agent].name}</b>
          </div>
          <div className="ip-kv">
            <span>模型</span>
            <b title={session.model ?? undefined}>{modelDisplayName(modelChoices(agentRow), session.model, agentRow?.descriptor.defaultModel ?? null)}</b>
          </div>
          <div className="ip-kv">
            <span>目录</span>
            <b className="path" title={session.cwd}>{session.cwd}</b>
          </div>
          <div className="ip-kv">
            <span>创建</span>
            <b>{formatDateTime(session.createdAt)}</b>
          </div>
          <div className="ip-kv">
            <span>最近活动</span>
            <b>{relativeTime(now, session.updatedAt)}</b>
          </div>
        </>
      ) : null}
      {tags.length > 0 ? (
        <>
          <h4>标签</h4>
          <div className="ip-tags">
            {tags.map((t) => (
              <span key={t} className="ip-tag">{t}</span>
            ))}
          </div>
        </>
      ) : null}
      {awaiting > 0 ? (
        <div className="ip-pin">
          <button type="button" onClick={onOpenTasks}>
            ☆ 待你验收 {awaiting} 项 ›
          </button>
        </div>
      ) : null}
    </>
  )
}
