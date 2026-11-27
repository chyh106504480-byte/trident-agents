import type { CLAUDE_SHARED_TAG, ClaudeConversation, ClaudeHolder, SessionRecord, StoredEvent } from '@trident/protocol'

/** The hub's sharing tag (contract §11); typed against the protocol constant so the two cannot drift. */
export const claudeSharedTag: typeof CLAUDE_SHARED_TAG = 'claude:shared'

/** Whether Trident shares this session's transcript with Claude Code desktop (one turn per process). */
export const isClaudeShared = (session: Pick<SessionRecord, 'agentId' | 'tags'>): boolean =>
  session.agentId === 'claude' && session.tags.includes(claudeSharedTag)

/** One row of the 「桌面版对话」 fold. */
export type DesktopRow = {
  nativeId: string
  title: string
  updatedAt: number
  /** Who holds it right now, in words; null when nobody does. */
  holder: string | null
}

/** Conversations of one project in the fold, newest first. */
export type DesktopGroup = {
  key: string
  name: string
  root: string | null
  updatedAt: number
  rows: DesktopRow[]
}

/** How a live holder reads in the UI: the desktop app by name, anything else by entrypoint and pid. */
export const holderNote = (holders: readonly ClaudeHolder[]): string | null => {
  if (holders.length === 0) return null
  const desktop = holders.find((h) => h.entrypoint === 'claude-desktop')
  if (desktop) return desktop.status === 'busy' ? '桌面版正在回答' : '桌面版开着这条对话'
  const other = holders[0]
  return `被另一个 Claude 进程占用（${other.entrypoint ?? '未知来源'}，进程 ${other.pid}）`
}

/**
 * What the fold lists: conversations Trident has no session for and that the desktop app has not
 * archived, grouped by project, newest group and newest row first.
 */
export const desktopGroups = (conversations: readonly ClaudeConversation[]): DesktopGroup[] => {
  const groups = new Map<string, DesktopGroup>()
  for (const c of conversations) {
    if (c.sessionId !== null || c.desktop?.archived === true) continue
    // The desktop app gives every folder-less chat its own scratch folder; one group holds them all.
    const scratch = c.cwd !== null && desktopScratch.test(c.cwd)
    const key = scratch ? scratchKey : (c.project?.root ?? c.cwd ?? '')
    let group = groups.get(key)
    if (!group) {
      group = scratch
        ? { key, name: '桌面版草稿（没有项目）', root: null, updatedAt: 0, rows: [] }
        : { key, name: c.project?.name ?? (c.cwd ? lastSegment(c.cwd) : '没有目录'), root: c.project?.root ?? c.cwd, updatedAt: 0, rows: [] }
      groups.set(key, group)
    }
    group.rows.push({ nativeId: c.nativeId, title: c.title, updatedAt: c.updatedAt, holder: holderNote(c.holders) })
    group.updatedAt = Math.max(group.updatedAt, c.updatedAt)
  }
  const sorted = [...groups.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  for (const g of sorted) g.rows.sort((a, b) => b.updatedAt - a.updatedAt)
  return sorted
}

const lastSegment = (path: string): string => path.replace(/\/+$/u, '').split('/').at(-1) || path

/** Folders Claude Code desktop creates for chats opened without a project. */
const desktopScratch = /\/Library\/Application Support\/Claude\/scratch-workspaces\//u
const scratchKey = 'claude-desktop-scratch'

/** Rows a project shows before 「还有 N 条」. */
export const desktopGroupPreview = 5

/** Added to a live event's seq so its row keys never collide with the transcript's (which count from 1). */
export const liveSeqOffset = 1_000_000

/**
 * The thread of a shared session: the transcript's history (the record both apps write), then the
 * part of Trident's own event log the transcript cannot have yet.
 *
 * - No history loaded yet: Trident's log as it is.
 * - History loaded after the last turn ended: it already holds that turn, so only the turn's
 *   errors (which never reach the transcript) follow it.
 * - Otherwise (a turn is running, or ended after the history was read): the history, cut where the
 *   pending turn began, then everything from that turn's user message on.
 */
export const sharedTranscript = (
  history: readonly StoredEvent[] | null,
  live: readonly StoredEvent[],
  historyLoadedAt: number | null,
): StoredEvent[] => {
  if (history === null) return [...live]
  const lastStart = live.findLastIndex((e) => e.kind === 'turn.start')
  if (lastStart < 0) return [...history]
  // The hub appends a turn's user message just before its `turn.start`; the pending turn begins there.
  const userAt = live.slice(0, lastStart).findLastIndex((e) => e.kind === 'message' && e.role === 'user')
  const from = userAt >= 0 && !live.slice(userAt, lastStart).some((e) => e.kind === 'turn.end') ? userAt : lastStart
  const pending = live.slice(from)
  const ended = live.slice(lastStart).find((e) => e.kind === 'turn.end')
  const fresh = ended !== undefined && historyLoadedAt !== null && historyLoadedAt >= ended.ts
  const tail = (fresh ? pending.filter((e) => e.kind === 'error') : pending).map((e) => ({ ...e, seq: e.seq + liveSeqOffset }))
  if (fresh || tail.length === 0) return [...history, ...tail]
  // The history may already hold the start of the pending turn (written after the hub logged it);
  // everything the desktop wrote before that stays.
  const startedAt = pending[0].ts
  const kept = history.filter((e) => e.ts === 0 || e.ts < startedAt)
  return [...kept, ...tail]
}
