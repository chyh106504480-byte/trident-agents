/**
 * Pure unread-marker logic for the session list.
 *
 * Keeping the decision and the set bookkeeping here — instead of inline in the
 * store — is what keeps the reducer a pure fold of the message stream: marking
 * and clearing only ever produce a new value, never a request or a DOM touch,
 * and the rule itself is unit-testable without booting the store.
 */

/** A new set with `sessionId` added, for a turn that finished out of view. */
export const markUnread = (
  unread: ReadonlySet<string>,
  sessionId: string,
): Set<string> => new Set(unread).add(sessionId)

/** A new set with `sessionId` removed, for a session now seen or selected. */
export const clearUnread = (
  unread: ReadonlySet<string>,
  sessionId: string,
): Set<string> => {
  const next = new Set(unread)
  next.delete(sessionId)
  return next
}

/** A new set with every visible id removed, after a layout or selection change. */
export const clearVisibleUnread = (
  unread: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> => {
  const next = new Set(unread)
  for (const id of visibleIds) next.delete(id)
  return next
}

/**
 * Whether a live `turn.end` should flag its session as unread: a cancelled turn
 * is the user's own stop-the-agent action, and a session already in front of the
 * user needs no marker.
 */
export const shouldMarkUnread = (
  stopReason: string,
  visibleIds: readonly string[],
  sessionId: string,
): boolean => stopReason !== 'cancelled' && !visibleIds.includes(sessionId)
