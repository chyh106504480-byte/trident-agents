import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { getSessionInfo, getSessionMessages, listSessions, renameSession } from '@anthropic-ai/claude-agent-sdk'
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ClaudeConversation, ClaudeConversationHistory, ClaudeHolder, SessionRecord, StoredEvent } from '@trident/protocol'

/** The SDK operations used for reading transcripts and naming desktop imports. */
export type ClaudeSdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'),
  'listSessions' | 'getSessionMessages' | 'getSessionInfo' | 'renameSession'>

/** Native Claude services and filesystem locations used by the hub. */
export type ClaudeEnvironment = {
  sdk: ClaudeSdk
  /** The Claude config directory containing the process registry. */
  configDir: string
  /** The macOS desktop sidebar store, or null on other platforms. */
  desktopStoreDir: string | null
  /** Requests a background desktop open and reports whether it succeeded. */
  openUrl(url: string): Promise<boolean>
  /** Counts a process the hub lacks permission to signal as alive. */
  isAlive(pid: number): boolean
}

/** Uses Claude's configured data directory and macOS background URL opener. */
export function defaultClaudeEnvironment(): ClaudeEnvironment {
  return {
    sdk: { listSessions, getSessionMessages, getSessionInfo, renameSession },
    configDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    desktopStoreDir: process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
      : null,
    openUrl(url) {
      if (process.platform !== 'darwin') return Promise.resolve(false)
      return new Promise(resolveOpen => {
        execFile('/usr/bin/open', ['-g', url], { timeout: 5000 }, error => resolveOpen(!error))
      })
    },
    isAlive(pid) {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
  }
}

/** Checks the UUID form accepted by the Claude SDK and desktop resume URL. */
export const isClaudeNativeId = (id: string): boolean =>
  /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readRecord = async (path: string): Promise<Record<string, unknown> | null> => {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  return isObject(value) ? value : null
}

/** Reads live process registrations once, optionally selecting just one conversation. */
export function readClaudeHolders(env: ClaudeEnvironment): Promise<Map<string, ClaudeHolder[]>>
export function readClaudeHolders(env: ClaudeEnvironment, nativeId: string): Promise<ClaudeHolder[]>
export async function readClaudeHolders(env: ClaudeEnvironment, nativeId?: string) {
  const holders = new Map<string, ClaudeHolder[]>()
  const selected = nativeId?.toLowerCase()
  const dir = join(env.configDir, 'sessions')
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue
    const pid = Number.parseInt(entry.name, 10)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    const row = await readRecord(join(dir, entry.name)).catch((error: unknown) => {
      // A process may exit or still be writing its registration during the scan.
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (!row || typeof row.sessionId !== 'string' || (row.pid !== undefined && row.pid !== pid)) continue
    const id = row.sessionId.toLowerCase()
    if ((selected !== undefined && id !== selected) || !env.isAlive(pid)) continue
    const group = holders.get(id) ?? []
    group.push({
      pid,
      entrypoint: typeof row.entrypoint === 'string' ? row.entrypoint : null,
      status: typeof row.status === 'string' ? row.status : null,
    })
    holders.set(id, group)
  }
  return selected === undefined ? holders : holders.get(selected) ?? []
}

type DesktopRecord = { listed: true; archived: boolean }

/** Indexes the desktop sidebar's current and prior CLI IDs, or returns null if the store is unavailable. */
export async function readDesktopRecords(env: ClaudeEnvironment): Promise<Map<string, DesktopRecord> | null> {
  if (!env.desktopStoreDir) return null
  const records = new Map<string, DesktopRecord>()
  try {
    for (const account of await readdir(env.desktopStoreDir, { withFileTypes: true })) {
      if (!account.isDirectory()) continue
      const accountDir = join(env.desktopStoreDir, account.name)
      for (const org of await readdir(accountDir, { withFileTypes: true })) {
        if (!org.isDirectory()) continue
        const orgDir = join(accountDir, org.name)
        for (const file of await readdir(orgDir, { withFileTypes: true })) {
          if (!file.isFile() || !/^local_.*\.json$/u.test(file.name)) continue
          const row = await readRecord(join(orgDir, file.name)).catch(() => null)
          if (!row) continue
          const prior = Array.isArray(row.priorCliSessionIds) ? row.priorCliSessionIds : []
          for (const nativeId of [row.cliSessionId, ...prior]) {
            if (typeof nativeId !== 'string' || !nativeId) continue
            const id = nativeId.toLowerCase()
            // One active sidebar entry still makes a conversation visible.
            if (records.get(id)?.archived !== false) records.set(id, { listed: true, archived: row.isArchived === true })
          }
        }
      }
    }
    return records
  } catch {
    return null
  }
}

/** Finds the enclosing repository, folding linked worktrees into their main checkout. */
export async function projectOf(cwd: string | null): Promise<ClaudeConversation['project']> {
  if (!cwd) return null
  const start = resolve(cwd)
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    const entry = await stat(dotGit).catch(() => null)
    if (entry) {
      let root = dir
      if (entry.isFile()) {
        const text = await readFile(dotGit, 'utf8').catch(() => '')
        const target = /^gitdir:\s*(.+)$/mu.exec(text)?.[1].trim()
        if (target) {
          const worktrees = dirname(resolve(dir, target))
          const git = dirname(worktrees)
          if (basename(worktrees) === 'worktrees' && basename(git) === '.git') root = dirname(git)
        }
      }
      return { root, name: basename(root) }
    }
    if (dir === dirname(dir)) return { root: start, name: basename(start) }
  }
}

const oneLine = (value: string): string => value.replace(/\s+/gu, ' ').trim()
const clip = (value: string, max: number): string =>
  value.length <= max ? value : [...value.slice(0, max * 2)].slice(0, max).join('')

/** Formats a Claude conversation's custom title or SDK summary for display. */
export const conversationTitle = (info: Pick<SDKSessionInfo, 'customTitle' | 'summary'>): string =>
  clip(oneLine(info.customTitle ?? '') || oneLine(info.summary ?? '') || 'Claude 对话', 200).trimEnd()

/** Enriches SDK metadata with one snapshot of holders, sidebar records and Trident bindings. */
export async function describeClaudeConversations(
  env: ClaudeEnvironment, infos: readonly SDKSessionInfo[], sessions: readonly SessionRecord[],
): Promise<ClaudeConversation[]> {
  const [holders, desktop] = await Promise.all([readClaudeHolders(env), readDesktopRecords(env)])
  const bindings = new Map(sessions.filter(s => s.status !== 'closed').map(s => [s.externalId?.toLowerCase(), s.id]))
  const projects = new Map<string, NonNullable<ClaudeConversation['project']>>()
  const conversations: ClaudeConversation[] = []
  for (const info of infos) {
    const key = info.sessionId.toLowerCase()
    const cwd = info.cwd || null
    const project = cwd ? projects.get(cwd) ?? await projectOf(cwd) : null
    if (cwd && project) projects.set(cwd, project)
    conversations.push({
      nativeId: info.sessionId, title: conversationTitle(info), cwd, project,
      createdAt: info.createdAt ?? null, updatedAt: info.lastModified,
      desktop: desktop ? desktop.get(key) ?? { listed: false, archived: false } : null,
      holders: holders.get(key) ?? [], sessionId: bindings.get(key) ?? null,
    })
  }
  return conversations.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** The pinned SDK emits these optional transcript fields in addition to its declared SessionMessage fields. */
export type ClaudeHistoryMessage = Pick<SessionMessage, 'type' | 'uuid' | 'message'> & {
  timestamp?: string | number
  is_meta?: boolean
  isCompactSummary?: boolean
}

const toolKinds = new Map([
  ['Bash', 'execute'], ['Read', 'read'], ['Edit', 'edit'], ['Write', 'edit'], ['MultiEdit', 'edit'],
  ['NotebookEdit', 'edit'], ['Grep', 'search'], ['Glob', 'search'], ['WebFetch', 'fetch'],
  ['WebSearch', 'fetch'], ['Task', 'think'], ['Agent', 'think'],
])

const toolTitle = (name: string, input: unknown): string => {
  if (isObject(input)) {
    for (const key of ['command', 'file_path', 'pattern', 'url', 'description', 'prompt']) {
      const value = input[key]
      if (typeof value !== 'string') continue
      const summary = oneLine(value)
      if (summary) return `${name}: ${clip(summary, 120)}`
    }
  }
  return name
}

function* ownFieldNames(value: Record<string, unknown>): Generator<string> {
  for (const key in value) if (Object.hasOwn(value, key)) yield key
}

const clipInput = (input: unknown): unknown => {
  let remaining = 8000
  const take = (value: string, hasMore: boolean): string => {
    const part = clip(value, Math.min(4000, remaining))
    const length = [...part].length
    remaining -= length
    // Keep the omission marker inside the budget and leave an exact fit intact.
    return remaining === 0 && (hasMore || part.length < value.length) ? clip(part, length - 1) + '…' : part
  }
  const copy = (value: unknown, depth: number, hasMore: boolean): unknown => {
    if (depth > 6) return take('…', hasMore)
    if (typeof value === 'string') return take(value, hasMore)
    if (Array.isArray(value)) {
      const items: unknown[] = []
      for (let i = 0; i < value.length && remaining > 0; i++) {
        items.push(copy(value[i], depth + 1, hasMore || i + 1 < value.length))
      }
      return items
    }
    if (isObject(value)) {
      const entries: [string, unknown][] = []
      const keys = ownFieldNames(value)
      let field = keys.next()
      while (!field.done && remaining > 0) {
        const key = field.value
        field = keys.next()
        const name = take(key, true)
        entries.push([name, remaining > 0 ? copy(value[key], depth + 1, hasMore || !field.done) : null])
      }
      return Object.fromEntries(entries)
    }
    return value
  }
  return copy(input, 0, false)
}

const blockText = (block: Record<string, unknown>): string =>
  block.type === 'image' ? '[图片]' : block.type === 'text' && typeof block.text === 'string' ? block.text : ''

const toolOutput = (content: unknown): string => {
  if (typeof content === 'string') return clip(content, 4000)
  if (!Array.isArray(content)) return ''
  let output = ''
  let remaining = 4000
  for (const block of content) {
    if (!isObject(block)) continue
    const text = blockText(block)
    if (!text) continue
    if (output) {
      output += '\n'
      remaining--
    }
    const part = clip(text, remaining)
    output += part
    remaining -= [...part].length
    if (remaining === 0) break
  }
  return output
}

/** Converts the newest SDK messages into ordered Trident history events with native IDs and timestamps. */
export function historyEvents(
  nativeId: string, messages: readonly ClaudeHistoryMessage[], limit = 400,
): Omit<ClaudeConversationHistory, 'conversation'> {
  const count = Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), 400)) : 400
  const omitted = Math.max(0, messages.length - count)
  const compacted = messages.some(message => message.isCompactSummary === true)
  const events: StoredEvent[] = []
  for (const entry of messages.slice(omitted)) {
    if (entry.is_meta || entry.isCompactSummary || entry.type === 'system' || !isObject(entry.message)) continue
    const timestamp = typeof entry.timestamp === 'number' ? entry.timestamp : Date.parse(entry.timestamp ?? '')
    const ts = Number.isFinite(timestamp) ? timestamp : 0
    const content = entry.message.content
    const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
    for (const block of blocks) {
      if (!isObject(block)) continue
      const base = { sessionId: nativeId, seq: events.length + 1, ts }
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        const input = clipInput(block.input)
        events.push({
          ...base, kind: 'tool.call', toolCallId: block.id, title: toolTitle(block.name, input),
          toolKind: toolKinds.get(block.name) ?? 'other', status: 'completed', input,
        })
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        events.push({
          ...base, kind: 'tool.update', toolCallId: block.tool_use_id,
          status: block.is_error === true ? 'failed' : 'completed', output: toolOutput(block.content),
        })
      } else {
        const thinking = block.type === 'thinking'
        const text = thinking ? block.thinking : blockText(block)
        if (typeof text === 'string' && text.length > 0) events.push({
          ...base, kind: 'message', role: thinking ? 'thought' : entry.type, content: [{ type: 'text', text }],
        })
      }
    }
  }
  return { events, compacted, omitted }
}
