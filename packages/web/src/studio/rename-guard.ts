import { needsAutoName } from './short-name.js'

/**
 * Sessions the boss has started renaming by hand in this page's life. Marked the moment the
 * request is issued, not when it lands: the hub applies the last write it receives, so an
 * auto-name sent after a manual one began would silently overwrite the boss's title.
 */
const manuallyRenamed = new Set<string>()

/** Record that the boss is renaming this session by hand; auto-naming leaves it alone from now on. */
export const markManualRename = (sessionId: string): void => {
  manuallyRenamed.add(sessionId)
}

/** Whether the boss has renamed this session by hand. */
export const wasManuallyRenamed = (sessionId: string): boolean => manuallyRenamed.has(sessionId)

/** Whether auto-naming may still write: the title is the untouched default and no manual rename began. */
export const mayAutoRename = (
  session: { id: string; title: string } | undefined,
  manual: ReadonlySet<string> = manuallyRenamed,
): boolean => session !== undefined && needsAutoName(session.title) && !manual.has(session.id)
