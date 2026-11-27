import type { OrgMember, OrgSchedule, QuotaHold, SessionRecord } from '@trident/protocol'
import type { AgentRow } from '../api.js'
import { isSessionArchived, orderSessions } from '../session-order.js'
import type { AvatarStatus, StudioAgent } from './Avatar.js'
import { defaultShortName } from './short-name.js'

/** How the boss appears in the roster: the login name with a capital initial, or a plain "you". */
export const ownerDisplay = (login: string): { name: string; initial: string } => {
  const trimmed = login.trim()
  if (!trimmed) return { name: '你', initial: '你' }
  const initial = trimmed[0].toUpperCase()
  return { name: initial + trimmed.slice(1), initial }
}

/** The employees, in the order the roster lists them. */
export const studioAgents: readonly StudioAgent[] = ['claude', 'codex', 'dsh', 'glm', 'gemini', 'agy']

/** Display name and fallback role; the org chart's own title wins when it has one. */
export const agentProfiles: Record<StudioAgent, { name: string; role: string }> = {
  claude: { name: 'Claude', role: 'CEO' },
  codex: { name: 'Codex', role: '代码总监' },
  dsh: { name: 'DeepSeek', role: '工程师' },
  glm: { name: 'GLM', role: '代码工程师' },
  gemini: { name: 'Gemini', role: '代码工程师' },
  agy: { name: 'Antigravity', role: '代码工程师' },
}

/** One session as the roster draws it. */
export type RosterSession = {
  id: string
  name: string
  /** Relative time label, e.g. 「5 分钟」. */
  time: string
  running: boolean
  unread: boolean
}

/** One employee row plus the sessions under it. */
export type RosterAgent = {
  id: StudioAgent
  name: string
  role: string
  state: string
  status: AvatarStatus
  /** Conversations the owner opened. */
  sessions: RosterSession[]
  /** Everything else the employee is in — opened by another agent, or older than the opener record — folded away by default. */
  others: RosterSession[]
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const weekdayIndex: Record<string, number> = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 }

/** Whether this is one of the studio employees. */
export const isStudioAgent = (id: string): id is StudioAgent => (studioAgents as readonly string[]).includes(id)

/** Sessions the hub opens for task workers/reviewers belong to the task, not to a conversation. */
export const isTaskSession = (session: Pick<SessionRecord, 'tags'>): boolean =>
  session.tags.some((tag) => tag.startsWith('task:'))

/** The hub's tag on a session the owner opened (from this page, or any other owner request). */
export const ownerOpenedTag = 'opened-by:owner'

/**
 * Whether the owner opened this session. Sessions from before the hub recorded openers carry no
 * such tag; nearly all of those were agents' and test runs', so they count as someone else's.
 */
export const isOwnerSession = (session: Pick<SessionRecord, 'tags'>): boolean => session.tags.includes(ownerOpenedTag)

/** Conversations shown in the roster: not archived, not a task worker, and one of the studio employees. */
export const rosterSessions = (sessions: SessionRecord[]): SessionRecord[] =>
  sessions.filter((s) => isStudioAgent(s.agentId) && !isSessionArchived(s) && !isTaskSession(s))

/** Compact Chinese relative time: 刚刚 / N 分钟 / N 小时 / 昨天 / N 天. */
export const relativeTime = (now: number, ts: number): string => {
  const diff = Math.max(0, now - ts)
  if (diff < MINUTE) return '刚刚'
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟`
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时`
  if (diff < 2 * DAY) return '昨天'
  return `${Math.floor(diff / DAY)} 天`
}

const clockMinute = (text: string, allow24: boolean): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (min > 59 || h > 24 || (h === 24 && (!allow24 || min !== 0))) return null
  return h * 60 + min
}

/**
 * When the member may next start work, or null if the schedule never blocks it.
 * Mirrors the hub's own rule (avoid windows in UTC, plus the minimum runway before
 * the next window) so the roster never says 「上班」 for someone the hub will turn away.
 */
export const nextWorkStart = (schedule: OrgSchedule | undefined, now: number): number | null => {
  if (!schedule || schedule.avoid.length === 0) return null
  const runway = (schedule.minRunwayMinutes ?? 60) * MINUTE
  const d = new Date(now)
  const mondayUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY
  const intervals: { start: number; end: number }[] = []
  for (let w = -1; w <= 2; w += 1) {
    for (const window of schedule.avoid) {
      const from = clockMinute(window.from, false)
      const to = clockMinute(window.to, true)
      if (from === null || to === null) continue
      for (const day of window.days) {
        const di = weekdayIndex[day]
        if (di === undefined) continue
        const dayStart = mondayUtc + w * WEEK + di * DAY
        intervals.push({ start: dayStart + from * MINUTE, end: dayStart + to * MINUTE })
      }
    }
  }
  intervals.sort((a, b) => a.start - b.start)
  const merged: { start: number; end: number }[] = []
  for (const i of intervals) {
    const last = merged[merged.length - 1]
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end)
    else merged.push({ ...i })
  }
  let candidate = now
  for (const i of merged) {
    if (i.end <= candidate) continue
    if (i.start <= candidate || i.start < candidate + runway) {
      candidate = i.end
      continue
    }
    break
  }
  return candidate > now ? candidate : null
}

const pad = (n: number): string => String(n).padStart(2, '0')

const newYorkFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'America/New_York',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** Recovery date and time in New York, including daylight saving changes. */
export const formatNewYorkTime = (at: number): string => {
  const parts = Object.fromEntries(newYorkFormatter.formatToParts(at).map((part) => [part.type, part.value]))
  return `${Number(parts.month)}月${Number(parts.day)}日 ${parts.hour}:${parts.minute}`
}

/** 「09:00」, with 「明天」/「周三」 in front when the day is not today (local time). */
export const formatWorkStart = (start: number, now: number): string => {
  const s = new Date(start)
  const n = new Date(now)
  const clock = `${pad(s.getHours())}:${pad(s.getMinutes())}`
  const dayDiff = Math.round(
    (new Date(s.getFullYear(), s.getMonth(), s.getDate()).getTime() -
      new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / DAY,
  )
  if (dayDiff <= 0) return clock
  if (dayDiff === 1) return `明天 ${clock}`
  return `周${'日一二三四五六'[s.getDay()]} ${clock}`
}

/** What the roster needs from the store, as plain data. */
export type RosterInput = {
  agents: AgentRow[]
  sessions: SessionRecord[]
  /** Session ids with an unanswered permission request. */
  waitingSessionIds: ReadonlySet<string>
  unread: ReadonlySet<string>
  members: OrgMember[]
  /** Tasks awaiting acceptance per employee (see task-data `awaitingByAgent`); the same number the task cards show. */
  awaiting?: Readonly<Record<string, number>>
  /** Still-active holds, already filtered by the caller using now. */
  quotaHolds?: readonly QuotaHold[]
  now: number
}

const stateFor = (
  id: StudioAgent,
  mine: SessionRecord[],
  input: RosterInput,
  member: OrgMember | undefined,
): { state: string; status: AvatarStatus } => {
  if (mine.some((s) => input.waitingSessionIds.has(s.id))) return { state: '等你确认', status: 'wait' }
  const awaiting = input.awaiting?.[id] ?? 0
  if (awaiting > 0) return { state: `等你验收 ${awaiting} 项`, status: 'wait' }
  const latest = mine.reduce<SessionRecord | null>((a, s) => (a && a.updatedAt >= s.updatedAt ? a : s), null)
  if (latest && latest.status === 'error') return { state: '出错', status: 'err' }
  const running = mine.find((s) => s.status === 'running')
  if (running) {
    const topic = running.title.trim()
    return { state: topic && topic !== defaultShortName ? `正在做「${topic}」` : '正在忙', status: 'busy' }
  }
  const hold = input.quotaHolds?.find((h) => h.agentId === id && h.model === null)
  if (hold) {
    return hold.kind === 'wait'
      ? { state: `额度用完 · ${formatNewYorkTime(hold.until)} 恢复`, status: 'off' }
      : { state: '余额不足 · 等你充值', status: 'wait' }
  }
  const row = input.agents.find((a) => a.descriptor.id === id)
  // The roster can list someone the running hub does not know yet (a new employee before the hub restarts);
  // only once the hub has reported its agents does an absent row mean that.
  if (!row && input.agents.length > 0) return { state: '尚未接入', status: 'off' }
  const health = row?.health
  if (health && (!health.installed || health.authenticated === false)) {
    return { state: health.installed ? '还没登录' : '没有安装', status: 'err' }
  }
  if (member && !member.active) return { state: '休息中', status: 'off' }
  const start = nextWorkStart(member?.schedule, input.now)
  if (start !== null) return { state: `下班了 · ${formatWorkStart(start, input.now)}上班`, status: 'off' }
  return { state: '空闲', status: 'idle' }
}

/** Fold store data into the shape the roster renders: org members, or all employees before the org loads. */
export const buildRoster = (input: RosterInput): RosterAgent[] => {
  const visible = rosterSessions(input.sessions)
  const employees = input.members.length > 0
    ? studioAgents.filter((id) => input.members.some((member) => member.agentId === id))
    : studioAgents
  return employees.map((id) => {
    const member = input.members.find((m) => m.agentId === id)
    const listed = orderSessions(visible.filter((s) => s.agentId === id))
    const all = input.sessions.filter((s) => s.agentId === id && !isTaskSession(s))
    const profile = agentProfiles[id]
    const { state, status } = stateFor(id, all, input, member)
    const row = (s: SessionRecord): RosterSession => ({
      id: s.id,
      name: s.title.trim() || defaultShortName,
      time: relativeTime(input.now, s.updatedAt),
      running: s.status === 'running',
      unread: input.unread.has(s.id),
    })
    return {
      id,
      name: profile.name,
      role: member?.title?.trim() || profile.role,
      state,
      status,
      sessions: listed.filter(isOwnerSession).map(row),
      others: listed.filter((s) => !isOwnerSession(s)).map(row),
    }
  })
}

/**
 * Pick the session to show. A stored/current id wins only while it is still in the roster
 * (folded or not); otherwise fall back to the owner's most recently updated session, or null —
 * never to a folded one, which would unfold it unasked.
 */
export const resolveSelection = (candidate: string | null, sessions: SessionRecord[]): string | null => {
  const visible = rosterSessions(sessions)
  if (candidate && visible.some((s) => s.id === candidate)) return candidate
  return orderSessions(visible.filter(isOwnerSession))[0]?.id ?? null
}

/**
 * After closing `closedId`, move to its neighbour in the same list (the owner's, or the folded one)
 * under the same employee, else the owner's newest session left, else null.
 */
export const selectionAfterClose = (closedId: string, sessions: SessionRecord[]): string | null => {
  const visible = orderSessions(rosterSessions(sessions))
  const closed = visible.find((s) => s.id === closedId)
  if (closed) {
    const owned = isOwnerSession(closed)
    const siblings = visible.filter((s) => s.agentId === closed.agentId && isOwnerSession(s) === owned)
    const at = siblings.findIndex((s) => s.id === closedId)
    const next = siblings[at + 1] ?? siblings[at - 1]
    if (next) return next.id
  }
  return visible.find((s) => s.id !== closedId && isOwnerSession(s))?.id ?? null
}

/** Names already used under one employee, excluding the session being named. */
export const takenNames = (sessions: SessionRecord[], agentId: string, exceptId: string): string[] =>
  sessions.filter((s) => s.agentId === agentId && s.id !== exceptId).map((s) => s.title)

/** localStorage key remembering the last selected session. */
export const selectionStorageKey = 'trident-studio-selected'

type ReadableStorage = Pick<Storage, 'getItem'>
type WritableStorage = Pick<Storage, 'setItem' | 'removeItem'>

const browserStorage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** Last selected session id, or null when nothing (usable) is remembered. */
export const readSelection = (storage: ReadableStorage | null = browserStorage()): string | null => {
  if (!storage) return null
  try {
    const v = storage.getItem(selectionStorageKey)
    return v && v.length > 0 ? v : null
  } catch {
    return null
  }
}

/** Remember (or forget, with null) the selected session; storage failures are ignored. */
export const writeSelection = (id: string | null, storage: WritableStorage | null = browserStorage()): void => {
  if (!storage) return
  try {
    if (id === null) storage.removeItem(selectionStorageKey)
    else storage.setItem(selectionStorageKey, id)
  } catch {
    // Selection just won't survive a reload.
  }
}

/** localStorage key remembering which employees' folded 「其他会话」 lists are open. */
export const foldStorageKey = 'trident-studio-others-open'

/** Employees whose folded list was left open; anything unreadable means all folded. */
export const readOpenFolds = (storage: ReadableStorage | null = browserStorage()): Record<string, boolean> => {
  if (!storage) return {}
  try {
    const parsed: unknown = JSON.parse(storage.getItem(foldStorageKey) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, true] => entry[1] === true))
  } catch {
    return {}
  }
}

/** Remember which folded lists are open; storage failures are ignored. */
export const writeOpenFolds = (open: Record<string, boolean>, storage: WritableStorage | null = browserStorage()): void => {
  if (!storage) return
  try {
    const kept = Object.fromEntries(Object.entries(open).filter(([, value]) => value))
    if (Object.keys(kept).length === 0) storage.removeItem(foldStorageKey)
    else storage.setItem(foldStorageKey, JSON.stringify(kept))
  } catch {
    // The fold just starts closed after a reload.
  }
}

/**
 * A 「新话题」 under this employee that was never spoken in, so 「＋ 新话题」 can reuse it
 * instead of piling up empties. Untouched means: still the default title, idle, no turn
 * ever finished, and no user message in whatever history this page has loaded.
 */
export const findReusableEmptyTopic = (
  sessions: SessionRecord[],
  events: Readonly<Record<string, readonly { kind: string; role?: string }[]>>,
  agentId: string,
): string | null => {
  const hit = orderSessions(rosterSessions(sessions)).find(
    (s) =>
      s.agentId === agentId &&
      // Reusing a folded session would put someone else's conversation in front of the owner.
      isOwnerSession(s) &&
      s.title.trim() === defaultShortName &&
      s.status === 'idle' &&
      s.lastStopReason === null &&
      !(events[s.id] ?? []).some((e) => e.kind === 'message' && e.role === 'user'),
  )
  return hit?.id ?? null
}

/** Default working directory for a new session: the cwd that appears most often, ties broken by most recent use. */
export const commonCwd = (sessions: SessionRecord[]): string => {
  const counts = new Map<string, { count: number; lastUsed: number }>()
  for (const session of sessions) {
    if (!session.cwd) continue
    const current = counts.get(session.cwd)
    counts.set(session.cwd, {
      count: (current?.count ?? 0) + 1,
      lastUsed: Math.max(current?.lastUsed ?? 0, session.updatedAt),
    })
  }

  return [...counts.entries()].sort(
    ([, left], [, right]) => right.count - left.count || right.lastUsed - left.lastUsed,
  )[0]?.[0] ?? ''
}
