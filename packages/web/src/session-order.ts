import type { SessionRecord } from '@trident/protocol'
import { matchesSessionFilter } from './session-filter.js'

const pinnedTag = 'pinned'
const archivedTag = 'archived'

/** Whether a session has been pinned above its agent's ordinary sessions. */
export const isSessionPinned = (session: Pick<SessionRecord, 'tags'>): boolean => (
  session.tags.includes(pinnedTag)
)

/** Whether a session is hidden unless the archived-session switch is enabled. */
export const isSessionArchived = (session: Pick<SessionRecord, 'tags'>): boolean => (
  session.tags.includes(archivedTag)
)

/** Order one agent's sessions with pinned records first, newest first within each part. */
export const orderSessions = (sessions: SessionRecord[]): SessionRecord[] => (
  [...sessions].sort((left, right) => {
    const pinnedDifference = Number(isSessionPinned(right)) - Number(isSessionPinned(left))
    return pinnedDifference || right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
  })
)

/** Count all archived sessions, including those currently filtered out of the list. */
export const archivedSessionCount = (sessions: SessionRecord[]): number => (
  sessions.filter(isSessionArchived).length
)

/** Apply the archive switch and text query without changing a group's ordering. */
export const visibleSessions = (
  sessions: SessionRecord[],
  opts: { filter: string; showArchived: boolean },
): SessionRecord[] => (
  sessions.filter((session) => (
    (opts.showArchived || !isSessionArchived(session))
    && matchesSessionFilter(opts.filter, session)
  ))
)

/** Choose the group empty state after applying archive visibility and the text filter. */
export const sessionEmptyState = (
  sessions: SessionRecord[],
  opts: { filter: string; showArchived: boolean; formOpen: boolean },
): string | null => {
  if (visibleSessions(sessions, opts).length > 0) return null
  if (opts.filter.trim().length > 0) return '没有匹配的会话'
  if (opts.formOpen) return null
  if (!opts.showArchived && sessions.some(isSessionArchived)) {
    return '会话都已归档，点上方「显示已归档」查看。'
  }
  return '还没有会话，点上方 + 新建。'
}
