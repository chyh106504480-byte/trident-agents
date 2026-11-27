import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ClaudeDesktopOpen, SessionRecord, StoredEvent } from '@trident/protocol'
import { nativeActions, pollWhileVisible, useNative } from '../claude-native-store.js'
import { holderNote } from './claude-native.js'
import { leadsRun, segmentEnd, stepsSummary, threadSegments, transcriptItems, type TranscriptItem } from './conversation-data.js'
import { ItemRow } from './ItemRow.js'
import { StepsGroup } from './Messages.js'
import './claude-native.css'

/** Rows drawn before 「显示更早的消息」. */
const windowSize = 200
const noHidden: ReadonlySet<number> = new Set()
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** What happened when we asked the hub to open a conversation in Claude Code desktop. */
export function openedNote(result: ClaudeDesktopOpen): string {
  return result.opened ? '已在 Claude 桌面版里打开。' : `这台机器上没法直接打开，复制这个链接到 Claude 桌面版：${result.url}`
}

/** A transcript drawn read-only: the same rows as a conversation, without find, composer or live parts. */
export function NativeThread({ events }: { events: readonly StoredEvent[] }) {
  const items = useMemo(() => transcriptItems([...events], noHidden as Set<number>), [events])
  const leads = useMemo(() => leadsRun(items), [items])
  const segments = useMemo(() => threadSegments(items), [items])
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [older, setOlder] = useState(0)
  const flip = (key: string) => (): void =>
    setOpenKeys((cur) => {
      const next = new Set(cur)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const start = Math.max(0, items.length - windowSize - older)
  const shown = segments.filter((s) => segmentEnd(s) > start)
  const firstShown = shown[0]?.index ?? items.length
  const row = (item: TranscriptItem, lead: boolean) => (
    <ItemRow key={item.key} item={item} agent="claude" lead={lead} open={openKeys.has(item.key)} className="" fresh={null} setItemRef={noRef} toggle={flip} />
  )
  return (
    <div className="cv-thread">
      {firstShown > 0 ? (
        <button type="button" className="cv-older" onClick={() => setOlder((n) => n + windowSize)}>
          显示更早的消息（还有 {firstShown} 条）
        </button>
      ) : null}
      {shown.map((segment) =>
        segment.kind === 'item' ? (
          row(segment.item, leads[segment.index])
        ) : (
          <StepsGroup
            key={segment.key}
            agent="claude"
            avatar={leads[segment.index]}
            summary={stepsSummary(segment.items)}
            open={openKeys.has(segment.key)}
            onToggle={flip(segment.key)}
          >
            {segment.items.map((item) => row(item, false))}
          </StepsGroup>
        ),
      )}
    </div>
  )
}
const noRef = () => () => undefined

/** A Claude Code conversation Trident has no session for, open read-only with the two ways to go on. */
export function ClaudeConversationView({ nativeId, onAdopted }: { nativeId: string; onAdopted: (session: SessionRecord) => void }) {
  const entry = useNative((s) => s.histories[nativeId])
  const listed = useNative((s) => s.conversations)
  const conversation = entry?.history?.conversation ?? listed?.find((c) => c.nativeId === nativeId) ?? null
  const [busy, setBusy] = useState<'adopt' | 'open' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const landed = useRef<string | null>(null)

  useEffect(() => {
    setNote(null)
    setError(null)
    void nativeActions.loadHistory(nativeId)
    // The desktop may keep writing it; a cheap re-read (while visible) keeps the view honest.
    return pollWhileVisible(() => void nativeActions.loadHistory(nativeId), 15_000)
  }, [nativeId])

  const run = async (what: 'adopt' | 'open'): Promise<void> => {
    if (busy) return
    setBusy(what)
    setError(null)
    setNote(null)
    try {
      if (what === 'adopt') onAdopted(await nativeActions.adopt(nativeId))
      else setNote(openedNote(await nativeActions.open(nativeId)))
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(null)
    }
  }

  const holder = conversation ? holderNote(conversation.holders) : null
  const history = entry?.history ?? null
  // Like a conversation, open at the newest message — once per conversation, not on every re-read.
  useLayoutEffect(() => {
    if (!history || landed.current === nativeId || !scrollerRef.current) return
    landed.current = nativeId
    scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight
  }, [history, nativeId])
  return (
    <div className="cv native-cv">
      <div className="cv-scroll" ref={scrollerRef}>
        <div className="native-head">
          <div className="native-meta">
            <span className="native-badge">Claude 桌面版</span>
            {conversation?.project ? <span title={conversation.cwd ?? undefined}>{conversation.project.name}</span> : null}
            {conversation?.desktop?.listed === false ? <span className="native-dim">桌面版侧栏里没有它</span> : null}
            {holder ? <span className="native-held">{holder}</span> : null}
          </div>
          <h3>{conversation?.title ?? '读取中…'}</h3>
          <p className="native-dim">
            这是 Claude Code 的原始记录，桌面版和 Trident 写的是同一份。在 Trident 里接着聊时，每一轮都会先确认桌面版没有占着它。
          </p>
          <div className="native-actions">
            <button type="button" disabled={busy !== null} onClick={() => void run('adopt')}>
              {busy === 'adopt' ? '正在接入…' : '在 Trident 里接着聊'}
            </button>
            <button type="button" disabled={busy !== null} onClick={() => void run('open')}>
              {busy === 'open' ? '正在打开…' : '在桌面版打开'}
            </button>
          </div>
          {note ? <div className="cv-hintline" role="status">{note}</div> : null}
          {error ? <div className="cv-hintline bad" role="alert">{error}</div> : null}
          {history?.compacted || (history?.omitted ?? 0) > 0 ? (
            <div className="cv-hintline warn" role="note">
              {history?.compacted ? '更早的部分已被压缩，' : ''}
              {(history?.omitted ?? 0) > 0 ? `这里只列出最近的消息（前面还有 ${history?.omitted} 条），` : ''}
              完整记录在 Claude 桌面版里。
            </div>
          ) : null}
        </div>
        {history ? (
          <NativeThread events={history.events} />
        ) : entry?.error ? (
          <div className="empty" role="alert">读不出这条对话：{entry.error}</div>
        ) : (
          <div className="empty">正在读取…</div>
        )}
      </div>
    </div>
  )
}
