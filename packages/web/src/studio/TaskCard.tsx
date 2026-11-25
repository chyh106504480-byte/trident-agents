import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { TaskDetail, TaskRecord } from '@trident/protocol'
import { api } from '../api.js'
import { actions, useStore } from '../store.js'
import {
  ATTENTION_REASON_LABELS,
  failedDecision,
  groupTasks,
  isActiveStatus,
  runningDecision,
  taskStages,
  TASK_STATUS_LABELS,
} from '../task-board.js'
import { Avatar, type StudioAgent } from './Avatar.js'
import {
  canDecide,
  changedFiles,
  elapsedText,
  leadDetail,
  reviseNeedsNote,
  taskPill,
  taskProgress,
  visibleFiles,
} from './task-data.js'
import { agentProfiles, isStudioAgent } from './studio-data.js'

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))
const tints: Record<StudioAgent, string> = { claude: 'var(--tint-peach)', codex: 'var(--tint-sky)', dsh: 'var(--tint-lav)', glm: 'var(--tint-mint)', gemini: 'linear-gradient(135deg,var(--tint-sky),var(--tint-lav))', agy: 'linear-gradient(135deg,var(--tint-sky),var(--tint-lav))' }
const noSteps: never[] = []

type Mode = 'idle' | 'confirm-accept' | 'revise' | 'confirm-reject' | 'confirm-cancel'
type Action = 'accept' | 'revise' | 'reject' | 'cancel'

/** One task as a pastel card: owner, status pill, honest progress, changed files, decision buttons. */
export function TaskCard({ task, now }: { task: TaskRecord; now: number }) {
  const steps = useStore((s) => s.taskSteps[task.id] ?? noSteps)
  const detailLoaded = useStore((s) => s.taskDetailLoaded.has(task.id))
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const childVersion = useStore((s) => Object.values(s.tasks)
    .filter((child) => child.parentTaskId === task.id)
    .map((child) => `${child.id}:${child.updatedAt}:${child.status}`).sort().join('|'))
  const [mode, setMode] = useState<Mode>('idle')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<Action | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)
  const [diff, setDiff] = useState<{ text: string } | { error: string } | null>(null)
  const diffController = useRef<AbortController | null>(null)
  // The decision request cannot be cancelled (no signal) and should not be: it finishes even if the boss leaves. Only the state writes stop.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // The list only carries the record; the timeline (stages, changed files) is fetched once per card.
  useEffect(() => {
    if (detailLoaded) return
    actions.loadTask(task.id).catch(() => undefined)
  }, [task.id, detailLoaded])

  useEffect(() => {
    if (task.mode !== 'lead') return
    const controller = new AbortController()
    setDetailError(null)
    api.getTask(task.id, controller.signal).then((value) => {
      if (!controller.signal.aborted) setDetail(value)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setDetailError(message(cause))
    })
    return () => controller.abort()
  }, [task.id, task.mode, task.updatedAt, childVersion, reload])

  useEffect(() => () => diffController.current?.abort(), [])

  const lead = leadDetail(detail && detail.id === task.id && detail.updatedAt >= task.updatedAt ? detail : task,
    detail?.id === task.id ? detail.subtasks : undefined)

  const pill = taskPill(task.status)
  const assignee = isStudioAgent(task.assignee) ? task.assignee : null
  const stages = useMemo(() => (detailLoaded ? taskStages(task, steps) : null), [detailLoaded, task, steps])
  const progress = taskProgress(task, stages)
  const files = useMemo(() => changedFiles(steps), [steps])
  const { shown, more } = visibleFiles(files)
  const allowed = canDecide(task)
  const deciding = busy !== null || runningDecision(steps, now, task) !== null
  const lastFailure = failedDecision(task, steps)

  // The task can move on its own (or by another client) while a confirmation is open; a stale one must not fire.
  useEffect(() => {
    const ok =
      mode === 'idle' ||
      (mode === 'confirm-accept' && allowed.accept) ||
      (mode === 'revise' && allowed.revise) ||
      (mode === 'confirm-reject' && allowed.reject) ||
      (mode === 'confirm-cancel' && allowed.cancel)
    if (!ok) setMode('idle')
  }, [mode, allowed.accept, allowed.revise, allowed.reject, allowed.cancel])

  const decide = async (action: Action): Promise<void> => {
    if (deciding) return
    const text = note.trim()
    if (action === 'revise' && reviseNeedsNote(task) && !text) {
      setError('请写一句要改什么，员工才知道怎么返工。')
      return
    }
    setBusy(action)
    setError(null)
    try {
      await api.decideTask(task.id, action === 'revise' ? { action, ...(text ? { note: text } : {}) } : { action })
      // Store refreshes are not component state, so they run even if the card is gone: reopening shows the new status.
      // Live task.update events normally move the card; refetching covers a missed frame.
      if (mounted.current) {
        setMode('idle')
        setNote('')
      }
      await actions.refreshTasks().catch(() => undefined)
      await actions.loadTask(task.id).catch(() => undefined)
    } catch (cause) {
      if (mounted.current) setError(message(cause))
    } finally {
      if (mounted.current) setBusy(null)
    }
  }

  const toggleDiff = (): void => {
    if (diffOpen) {
      setDiffOpen(false)
      return
    }
    setDiffOpen(true)
    if (diff && 'text' in diff) return
    diffController.current?.abort()
    const controller = new AbortController()
    diffController.current = controller
    setDiff(null)
    api
      .getTaskDiff(task.id, controller.signal)
      .then((text) => {
        if (!controller.signal.aborted) setDiff({ text })
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setDiff({ error: message(cause) })
      })
  }

  const style = { '--t': assignee ? tints[assignee] : 'var(--panel2)' } as CSSProperties
  const who = assignee ? agentProfiles[assignee].name : task.assignee

  return (
    <m.article
      className="tk-card"
      style={style}
      data-status={task.status}
      // Shared id so a card moving between groups (进行中 → 待验收) glides instead of vanishing and reappearing;
      // position only, because the card's own height changes when its diff or note opens.
      layout="position"
      layoutId={`task-${task.id}`}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1], layout: { type: 'spring', stiffness: 420, damping: 38 } }}
    >
      <div className="tk-row">
        {assignee ? <Avatar agent={assignee} size={26} /> : null}
        <span className="tk-ttl" title={task.title}>{task.title}</span>
        <AnimatePresence mode="wait" initial={false}>
          <m.span
            key={pill.label}
            className={`tk-pill ${pill.tone}`}
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.14 }}
          >
            {pill.tone === 'done' ? '✓ ' : ''}
            {pill.label}
          </m.span>
        </AnimatePresence>
      </div>
      <div className="tk-by">
        {who} 负责 · {isActiveStatus(task.status) || task.status === 'queued' ? '已用' : '用时'} {elapsedText(task, now)}
        {task.cycle > 1 ? ` · 第 ${task.cycle} 轮` : ''}
        {progress.stage && isActiveStatus(task.status) && task.status !== 'waiting' ? ` · ${progress.stage}中` : ''}
      </div>
      <div
        className={`tk-bar${progress.mode === 'indeterminate' ? ' wait' : ''}`}
        role="progressbar"
        aria-label="任务进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.mode === 'determinate' ? Math.round(progress.fraction * 100) : undefined}
      >
        {progress.mode === 'determinate' ? (
          <m.i initial={false} animate={{ width: `${Math.round(progress.fraction * 100)}%` }} transition={{ type: 'spring', stiffness: 90, damping: 20 }} />
        ) : (
          <i />
        )}
      </div>
      {task.parentTaskId ? <div className="tk-by" style={{ overflowWrap: 'anywhere' }}>父任务：{task.parentTaskId}</div> : null}
      {lead ? (
        <details className="tk-attn" style={{ overflowWrap: 'anywhere', minWidth: 0 }} open={task.status === 'waiting' || !!lead.ending}>
          <summary>子任务{lead.total === null ? '（详情未提供）' : `：${lead.final} / ${lead.total} 已结束`}</summary>
          {detailError ? <div className="tk-err" role="alert">读取子任务失败：{detailError}<button type="button" className="tk-link" onClick={() => setReload((value) => value + 1)}>重试</button></div> : null}
          {lead.children === null ? <div className="tk-dim">尚未取得子任务明细，不能据此判断派工是否完成。</div> : lead.children.map((child) => (
            <div key={child.id} style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
              <span title={child.title}>{child.title}</span> · {child.assignee} · {TASK_STATUS_LABELS[child.status]} · 第 {child.cycle} 轮 / {child.attempt} 次执行
              {child.pending ? ' · 待应用' : ''}
            </div>
          ))}
          {lead.pending.map((intent) => <div key={intent.seq} style={{ overflowWrap: 'anywhere' }}>待应用：{intent.taskId}{intent.apply ? '' : '（不应用改动）'}</div>)}
          {lead.conflicts.map((conflict, index) => <div className="tk-err" key={`${conflict.taskId}-${index}`} style={{ overflowWrap: 'anywhere' }}>整合冲突 · {conflict.taskId}：{conflict.message}</div>)}
          {lead.ending ? <div>正在{lead.ending.action === 'reject' ? '拒绝' : '取消'}任务树，等待子任务收尾。</div> : null}
          <div className="tk-dim">任务树轮数：{lead.budget ?? '未提供'}</div>
        </details>
      ) : null}
      {task.status === 'needs_attention' && task.attention ? (
        <div className="tk-attn">
          {ATTENTION_REASON_LABELS[task.attention.reason]}：{task.attention.message}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="tk-files">
          {shown.map((f) => (
            <span key={f} title={f}>{f}</span>
          ))}
          {more > 0 ? <span className="more">还有 {more} 个</span> : null}
        </div>
      ) : null}
      {task.status !== 'queued' ? (
        <button type="button" className="tk-link" aria-expanded={diffOpen} onClick={toggleDiff}>
          {diffOpen ? '收起改动' : '查看改动'}
        </button>
      ) : null}
      <AnimatePresence initial={false}>
      {diffOpen ? (
        <m.div className="tk-diff" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.3, 0.8, 0.3, 1] }}>
          <div className="tk-diff-in">
          {diff === null ? (
            <span className="tk-dim">正在读取…</span>
          ) : 'error' in diff ? (
            <span className="tk-err" role="alert">读取改动失败：{diff.error}</span>
          ) : diff.text.trim() ? (
            <pre>{diff.text}</pre>
          ) : (
            <span className="tk-dim">没有改动。</span>
          )}
          </div>
        </m.div>
      ) : null}
      </AnimatePresence>
      {lastFailure ? <div className="tk-err" role="alert">上一次{lastFailure.action === 'accept' ? '验收' : '决定'}没成功：{lastFailure.message}</div> : null}
      <AnimatePresence initial={false}>
      {allowed.accept || allowed.revise || allowed.reject || allowed.cancel ? (
        <m.div className="tk-acts" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease: [0.3, 0.8, 0.3, 1] }}>
         <AnimatePresence mode="wait" initial={false}>
          <m.div key={mode} className="tk-acts-in" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }}>
          {mode === 'revise' ? (
            <div className="tk-note">
              <input
                value={note}
                autoFocus
                maxLength={500}
                placeholder={reviseNeedsNote(task) ? '要改什么？写一句话' : '补充一句说明（可不填）'}
                aria-label="打回原因"
                disabled={busy !== null}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void decide('revise')
                  } else if (e.key === 'Escape') {
                    setMode('idle')
                    setError(null)
                  }
                }}
              />
              <button type="button" className="tk-btn pri" disabled={deciding} onClick={() => void decide('revise')}>
                {busy === 'revise' ? '提交中…' : '提交'}
              </button>
              <button type="button" className="tk-btn sec" disabled={busy !== null} onClick={() => { setMode('idle'); setError(null) }}>
                取消
              </button>
            </div>
          ) : mode === 'confirm-accept' ? (
            <div className="tk-note">
              <span className="tk-ask">验收后改动会合入项目的工作区，确定吗？</span>
              <button type="button" className="tk-btn pri" disabled={deciding} onClick={() => void decide('accept')}>
                {busy === 'accept' ? '验收中…' : '确定验收'}
              </button>
              <button type="button" className="tk-btn sec" disabled={busy !== null} onClick={() => { setMode('idle'); setError(null) }}>
                取消
              </button>
            </div>
          ) : mode === 'confirm-reject' || mode === 'confirm-cancel' ? (
            <div className="tk-note">
              <span className="tk-ask">
                {mode === 'confirm-reject' ? '放弃后任务终止，工作区里的改动会被清掉，确定吗？' : '取消后任务立即停止，确定吗？'}
              </span>
              <button
                type="button"
                className="tk-btn pri"
                disabled={deciding}
                onClick={() => void decide(mode === 'confirm-reject' ? 'reject' : 'cancel')}
              >
                {busy ? '处理中…' : mode === 'confirm-reject' ? '确定放弃' : '确定取消'}
              </button>
              <button type="button" className="tk-btn sec" disabled={busy !== null} onClick={() => { setMode('idle'); setError(null) }}>
                再想想
              </button>
            </div>
          ) : (
            <>
              {allowed.accept ? (
                <button type="button" className="tk-btn pri" disabled={deciding} onClick={() => { setError(null); setMode('confirm-accept') }}>
                  验收通过
                </button>
              ) : null}
              {allowed.revise ? (
                <button type="button" className="tk-btn sec" disabled={deciding} onClick={() => { setError(null); setMode('revise') }}>
                  {allowed.accept ? '打回重做' : '重试'}
                </button>
              ) : null}
              {allowed.reject ? (
                <button type="button" className="tk-btn ghost" disabled={deciding} onClick={() => { setError(null); setMode('confirm-reject') }}>
                  放弃
                </button>
              ) : null}
              {allowed.cancel ? (
                <button type="button" className="tk-btn ghost" disabled={deciding} onClick={() => { setError(null); setMode('confirm-cancel') }}>
                  取消任务
                </button>
              ) : null}
            </>
          )}
          </m.div>
         </AnimatePresence>
        </m.div>
      ) : null}
      </AnimatePresence>
      {error ? <div className="tk-err" role="alert">{error}</div> : null}
    </m.article>
  )
}

/** 「任务」 tab: the tasks that involve this employee, waiting-for-you first. */
export function TaskList({ tasks, agent, now }: { tasks: TaskRecord[]; agent: StudioAgent; now: number }) {
  const loaded = useStore((s) => s.tasksLoaded)
  const loadError = useStore((s) => s.tasksError)
  const groups = useMemo(() => groupTasks(tasks).filter((g) => g.tasks.length > 0), [tasks])
  const name = agentProfiles[agent].name

  if (!loaded) {
    return <div className="empty">{loadError ? `读取任务失败：${loadError}` : '正在读取任务…'}</div>
  }
  return (
    <div className="tk-list">
      {loadError ? <div className="tk-err" role="alert">任务列表可能不是最新的：{loadError}</div> : null}
      {groups.length === 0 ? <div className="empty">{name} 还没有任务。让 Claude 派一个，进度会出现在这里。</div> : null}
      {groups.map((g) => (
        <section key={g.key} className="tk-group">
          <h4>
            {g.key === 'decide' ? '待你决定' : g.title}
            <small>{g.total}</small>
          </h4>
          {g.tasks.map((t) => (
            <TaskCard key={t.id} task={t} now={now} />
          ))}
          {g.total > g.tasks.length ? <div className="tk-dim">另有 {g.total - g.tasks.length} 个更早的已结束任务未显示。</div> : null}
        </section>
      ))}
    </div>
  )
}
