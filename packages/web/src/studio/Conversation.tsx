import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { SessionRecord, StoredEvent } from '@trident/protocol'
import { api } from '../api.js'
import { Markdown } from '../components/Markdown.js'
import { lastUserMessageText } from '../retry.js'
import { stallNotice, stallNoticeText } from '../stall-notice.js'
import { actions, useStore } from '../store.js'
import {
  advanceTranscriptMatchIndex,
  findTranscriptMatchKeys,
  streamingAssistantFindKey,
  streamingThoughtFindKey,
  transcriptFindClassName,
  transcriptFindItems,
} from '../transcript-find.js'
import { planArrivals } from './arrivals.js'
import type { StudioAgent } from './Avatar.js'
import { Composer } from './Composer.js'
import {
  hasAssistantAnswer,
  isNearBottom,
  leadsRun,
  liveThoughtDeltaSeqs,
  permissionLabel,
  retryDisabledReason,
  segmentEnd,
  stepsKey,
  stepsSummary,
  threadSegments,
  transcriptItems,
  type TranscriptItem,
} from './conversation-data.js'
import { ItemRow } from './ItemRow.js'
import { EmployeeRow, Note, StepsGroup, ThoughtLine, Typing } from './Messages.js'
import { agentProfiles } from './studio-data.js'

/** Rows rendered before the older ones are folded behind a button. */
const windowSize = 300
const emptyEvents: StoredEvent[] = []
const emptyStreaming = { assistant: '', thought: '' }
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** The 「对话」 tab: thread, find bar, notices and the input area for one session. */
export function Conversation({ session, agent }: { session: SessionRecord; agent: StudioAgent }) {
  const sessionId = session.id
  const events = useStore((s) => s.events[sessionId] ?? emptyEvents)
  const streaming = useStore((s) => s.streaming[sessionId] ?? emptyStreaming)
  const allPermissions = useStore((s) => s.permissions)
  const retrying = useStore((s) => s.retrying[sessionId] === true)
  const retryError = useStore((s) => s.retryErrors[sessionId] ?? null)
  const connection = useStore((s) => s.connection)
  const historyReady = useStore((s) => s.historyLoaded.has(sessionId))
  const everConnected = useStore((s) => s.version !== '')
  const permissions = useMemo(() => allPermissions.filter((p) => p.sessionId === sessionId), [allPermissions, sessionId])

  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const pinned = useRef(true)
  const findScrollInProgress = useRef(false)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const itemRefs = useRef(new Map<string, HTMLElement>())
  const findOpenRef = useRef(false)
  const seenRef = useRef<ReadonlySet<string> | null>(null)
  const wasReadyRef = useRef(false)
  const [showJump, setShowJump] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [permissionError, setPermissionError] = useState<string | null>(null)
  const [answering, setAnswering] = useState<string | null>(null)
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [matchIndex, setMatchIndex] = useState<number | null>(null)
  /** Bumped on every jump request so asking for the same match again still re-centers it. */
  const [findJump, setFindJump] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  const running = session.status === 'running'

  // Keyed by session in Studio, so this runs once per conversation shown.
  useEffect(() => {
    const controller = new AbortController()
    actions.loadEvents(sessionId).catch((cause: unknown) => {
      if (!controller.signal.aborted) setHistoryError(message(cause))
    })
    return () => controller.abort()
  }, [sessionId])

  // The silence counter only needs to tick while a turn runs.
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [running])

  const hiddenThoughtSeqs = useMemo(() => liveThoughtDeltaSeqs(events, streaming.thought), [events, streaming.thought])
  const items = useMemo(() => transcriptItems(events, hiddenThoughtSeqs), [events, hiddenThoughtSeqs])
  const leads = useMemo(() => leadsRun(items), [items])
  const segments = useMemo(() => threadSegments(items), [items])
  /** Which step group each folded item sits in, so find can open the group around a hit. */
  const groupOf = useMemo(() => {
    const map = new Map<string, string>()
    for (const segment of segments) {
      if (segment.kind === 'steps') for (const item of segment.items) map.set(item.key, segment.key)
    }
    return map
  }, [segments])
  const lastPrompt = useMemo(() => lastUserMessageText(events), [events])
  const answered = useMemo(() => hasAssistantAnswer(events), [events])
  const stall = stallNotice(events, session.status, now)

  // Only messages that arrive live animate in; the history that loads with the conversation never does.
  const keys = [
    ...items.map((i) => i.key),
    ...(streaming.thought ? [streamingThoughtFindKey] : []),
    ...(streaming.assistant ? [streamingAssistantFindKey] : []),
  ]
  const quiet = new Set<string>()
  if (seenRef.current?.has(streamingAssistantFindKey)) {
    const k = items.findLast((i) => i.kind === 'message' && i.role === 'assistant')?.key
    if (k) quiet.add(k)
  }
  if (seenRef.current?.has(streamingThoughtFindKey)) {
    const k = items.findLast((i) => i.kind === 'thought')?.key
    if (k) quiet.add(k)
  }
  const plan = planArrivals({ seen: seenRef.current, keys, ready: historyReady, wasReady: wasReadyRef.current, quiet })
  useLayoutEffect(() => {
    seenRef.current = plan.seen
    wasReadyRef.current = historyReady
  })
  const freshOf = (key: string): number | null => {
    const at = plan.fresh.indexOf(key)
    return at < 0 ? null : at
  }

  // Thousands of rows would be re-laid-out on every token; render the newest ones and let the rest be asked for.
  // Find needs every row mounted to scroll to a hit, so it lifts the cap while open.
  const [older, setOlder] = useState(0)
  const start = findOpen ? 0 : Math.max(0, items.length - windowSize - older)
  // A step group cut by the window is drawn whole, so its key and open state do not shift as rows stream in.
  const shown = segments.filter((segment) => segmentEnd(segment) > start)
  const firstShown = shown[0]?.index ?? items.length
  const anchorHeight = useRef<number | null>(null)
  const showOlder = (): void => {
    anchorHeight.current = scrollerRef.current?.scrollHeight ?? null
    pinned.current = false
    // Page back from the first row actually drawn: a long step group may already reach far above `start`.
    setOlder(items.length - windowSize - Math.max(0, firstShown - windowSize))
  }
  // Keep the reader's place when older rows are inserted above them.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && anchorHeight.current !== null) {
      scroller.scrollTop += scroller.scrollHeight - anchorHeight.current
      anchorHeight.current = null
    }
  }, [start])

  const closeFind = (): void => {
    findOpenRef.current = false
    setFindOpen(false)
    setFindQuery('')
    setMatchIndex(null)
  }
  const openFind = (): void => {
    findOpenRef.current = true
    setFindOpen(true)
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'f') {
        event.preventDefault()
        openFind()
      } else if (key === 'k') {
        event.preventDefault()
        window.dispatchEvent(new CustomEvent('trident:focus-composer'))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useLayoutEffect(() => {
    if (findOpen) {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    }
  }, [findOpen])

  const matchKeys = useMemo(
    () => (findOpen ? findTranscriptMatchKeys(transcriptFindItems(items, streaming), findQuery) : []),
    [findOpen, findQuery, items, streaming],
  )
  const currentMatchIndex =
    matchKeys.length === 0 ? null : matchIndex === null || matchIndex >= matchKeys.length ? 0 : matchIndex
  const currentMatchKey = currentMatchIndex === null ? null : matchKeys[currentMatchIndex]
  const matchKeySet = useMemo(() => new Set(matchKeys), [matchKeys])
  const findState = { open: findOpen, matches: matchKeySet, current: currentMatchKey }

  // Follow live text only while the reader is at the bottom; a find jump is not "scrolling away".
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !pinned.current || findOpenRef.current) return
    scroller.scrollTop = scroller.scrollHeight
  }, [events, streaming.assistant, streaming.thought, permissions, running])

  /**
   * Open a row together with the step group around it, or the group it would start if more steps
   * follow, so a run that forms later does not fold it away while it is being read.
   */
  const openWithGroup = (cur: ReadonlySet<string>, key: string): ReadonlySet<string> => {
    const group = groupOf.get(key) ?? stepsKey(key)
    return cur.has(key) && cur.has(group) ? cur : new Set(cur).add(key).add(group)
  }

  const pendingFindScroll = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!currentMatchKey) return
    // Collapsed thoughts/tools, and the step group around them, hold text find may have matched; open them so the hit is visible.
    setOpenKeys((cur) => openWithGroup(cur, currentMatchKey))
    pendingFindScroll.current = currentMatchKey
    // Only a jump request moves the view; text streaming into a match must not pull the reader away.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findJump])
  // Scroll once the hit and its group have rendered open; while find is open nothing animates open, so the spot is final.
  useLayoutEffect(() => {
    const key = pendingFindScroll.current
    if (!key) return
    const group = groupOf.get(key)
    if (!openKeys.has(key) || (group && !openKeys.has(group))) return
    pendingFindScroll.current = null
    const element = itemRefs.current.get(key)
    if (!element) return
    findScrollInProgress.current = true
    element.scrollIntoView({ block: 'center', inline: 'nearest' })
    window.requestAnimationFrame(() => {
      findScrollInProgress.current = false
    })
  })

  const setItemRef = (key: string) => (element: HTMLElement | null): void => {
    if (element) itemRefs.current.set(key, element)
    else itemRefs.current.delete(key)
  }
  const toggle = (key: string) => (): void =>
    setOpenKeys((cur) => {
      const next = new Set(cur)
      if (!next.delete(key)) next.add(key)
      return next
    })
  /** Toggle for a step standing on its own: opening it also opens the group it would start. */
  const toggleLone = (key: string) => (): void =>
    setOpenKeys((cur) => {
      if (!cur.has(key)) return openWithGroup(cur, key)
      const next = new Set(cur)
      next.delete(key)
      next.delete(stepsKey(key))
      return next
    })

  const moveFindMatch = (direction: 'next' | 'previous'): void => {
    setMatchIndex((cur) =>
      advanceTranscriptMatchIndex(cur === null && currentMatchIndex !== null ? currentMatchIndex : cur, matchKeys.length, direction),
    )
    setFindJump((n) => n + 1)
  }

  const jumpToBottom = (): void => {
    const scroller = scrollerRef.current
    if (!scroller) return
    pinned.current = true
    setShowJump(false)
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: calm ? 'auto' : 'smooth' })
  }

  const answerPermission = async (requestId: string, optionId: string | null): Promise<void> => {
    setAnswering(requestId)
    setPermissionError(null)
    try {
      await api.answerPermission(sessionId, requestId, optionId)
    } catch (cause) {
      setPermissionError(message(cause))
    } finally {
      setAnswering((cur) => (cur === requestId ? null : cur))
    }
  }

  const blockedReason = retryDisabledReason({ hasSession: true, status: session.status, retrying, lastPrompt })
  const retry = async (): Promise<void> => {
    if (lastPrompt === null || blockedReason !== undefined) return
    // The store refuses a second start while one is in flight, which a double click could otherwise slip past.
    if (!actions.startRetry(sessionId)) return
    pinned.current = true
    try {
      await api.prompt(sessionId, lastPrompt)
    } catch (cause) {
      actions.setRetryError(sessionId, message(cause))
    } finally {
      actions.finishRetry(sessionId)
    }
  }
  const retryButton = (
    <button type="button" disabled={blockedReason !== undefined} title={blockedReason} onClick={() => void retry()}>
      {retrying ? '正在重试…' : '重试'}
    </button>
  )

  // The newest error line is the session's own error; it carries the retry button, so skip its twin.
  const lastErrorKey = items.findLast((i) => i.kind === 'error')?.key
  const sessionFailed = session.status === 'error' && session.error
  const errorLineIsBanner = sessionFailed && items.some((i) => i.kind === 'error' && i.key === lastErrorKey && i.message === session.error)

  const lastItem = items.at(-1)
  const streamLead = lastItem === undefined || (lastItem.kind === 'message' && lastItem.role === 'user')
  const typing = running && !streaming.assistant && !streaming.thought && permissions.length === 0
  const connectionLost = everConnected && connection !== 'open'

  const row = (item: TranscriptItem, lead: boolean, grouped: boolean) =>
    errorLineIsBanner && item.key === lastErrorKey ? null : (
      <ItemRow
        key={item.key}
        item={item}
        agent={agent}
        lead={lead}
        open={openKeys.has(item.key)}
        className={transcriptFindClassName('', item.key, findState).trim()}
        fresh={freshOf(item.key)}
        setItemRef={setItemRef}
        toggle={grouped ? toggle : toggleLone}
      />
    )

  return (
    <div className={findOpen ? 'cv finding' : 'cv'}>
      <div
        ref={scrollerRef}
        className="cv-scroll"
        data-transcript-session-id={sessionId}
        onScroll={(e) => {
          if (findScrollInProgress.current) return
          const near = isNearBottom(e.currentTarget)
          pinned.current = near
          setShowJump(!near)
        }}
        // Opening or closing a fold changes the height without a scroll event; re-read where the reader is, or
        // the next streamed line would yank them to the bottom of a group they just opened.
        onTransitionEnd={(e) => {
          if (findOpenRef.current || e.propertyName !== 'grid-template-rows') return
          const near = isNearBottom(e.currentTarget)
          pinned.current = near
          setShowJump(!near)
        }}
      >
        <AnimatePresence>
        {findOpen ? (
          <m.div
            className="cv-find"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.98 }}
            transition={{ duration: 0.16 }}
            role="search"
            aria-label="在当前会话中查找"
            onKeyDown={(e) => {
              // An IME uses Esc to cancel composition, which must not close the bar.
              if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
              e.preventDefault()
              closeFind()
            }}
          >
            <input
              ref={findInputRef}
              type="search"
              value={findQuery}
              placeholder="查找当前会话…"
              aria-label="查找当前会话"
              onChange={(e) => {
                setFindQuery(e.target.value)
                setMatchIndex(e.target.value.trim() ? 0 : null)
                setFindJump((n) => n + 1)
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault()
                moveFindMatch(e.shiftKey ? 'previous' : 'next')
              }}
            />
            <span className="cv-find-status" aria-live="polite">
              {findQuery.trim() ? (currentMatchIndex === null ? '没有找到' : `${currentMatchIndex + 1} / ${matchKeys.length}`) : ''}
            </span>
            <button type="button" aria-label="上一条" disabled={currentMatchIndex === null} onClick={() => moveFindMatch('previous')}>
              ↑
            </button>
            <button type="button" aria-label="下一条" disabled={currentMatchIndex === null} onClick={() => moveFindMatch('next')}>
              ↓
            </button>
            <button type="button" aria-label="关闭查找" onClick={closeFind}>
              ✕
            </button>
          </m.div>
        ) : null}
        </AnimatePresence>
        <div className="cv-thread">
          {firstShown > 0 ? (
            <button type="button" className="cv-older" onClick={showOlder}>
              显示更早的消息（还有 {firstShown} 条）
            </button>
          ) : null}
          {shown.map((segment) =>
            segment.kind === 'item' ? (
              row(segment.item, leads[segment.index], false)
            ) : (
              <StepsGroup
                key={segment.key}
                agent={agent}
                avatar={leads[segment.index]}
                summary={stepsSummary(segment.items)}
                open={openKeys.has(segment.key)}
                onToggle={toggle(segment.key)}
              >
                {segment.items.map((item) => row(item, false, true))}
              </StepsGroup>
            ),
          )}

          {streaming.thought ? (
            <ThoughtLine
              agent={agent}
              avatar={streamLead}
              text={streaming.thought}
              live
              open={openKeys.has(streamingThoughtFindKey)}
              onToggle={toggle(streamingThoughtFindKey)}
              className={transcriptFindClassName('', streamingThoughtFindKey, findState).trim()}
              itemRef={setItemRef(streamingThoughtFindKey)}
              fresh={freshOf(streamingThoughtFindKey)}
            />
          ) : null}
          {streaming.assistant ? (
            <EmployeeRow
              agent={agent}
              avatar
              who
              className={transcriptFindClassName('', streamingAssistantFindKey, findState).trim()}
              itemRef={setItemRef(streamingAssistantFindKey)}
              fresh={freshOf(streamingAssistantFindKey)}
            >
              <Markdown text={streaming.assistant} />
            </EmployeeRow>
          ) : null}
          {typing ? <Typing agent={agent} /> : null}

          {permissions.map((permission) => (
            <Note
              key={permission.requestId}
              agent={agent}
              avatar={false}
              className="ask"
              role="alert"
              actions={
                <>
                  {permission.options.map((option) => (
                    <button
                      key={option.optionId}
                      type="button"
                      disabled={answering === permission.requestId}
                      onClick={() => void answerPermission(permission.requestId, option.optionId)}
                    >
                      {permissionLabel(option)}
                    </button>
                  ))}
                  {/* Only when the agent offered no way to say no; otherwise two buttons would do the same thing. */}
                  {!permission.options.some((option) => option.kind.startsWith('reject')) ? (
                    <button type="button" disabled={answering === permission.requestId} onClick={() => void answerPermission(permission.requestId, null)}>
                      拒绝
                    </button>
                  ) : null}
                </>
              }
            >
              {agentProfiles[agent].name} 想要：{permission.title}
            </Note>
          ))}

          {stall ? (
            <Note agent={agent} avatar={false} className="quiet">
              {stallNoticeText(stall)}
              {stall.hint ? `。${stall.hint}` : ''}
            </Note>
          ) : null}

          {sessionFailed ? (
            <Note agent={agent} avatar={false} role="alert" actions={retryButton}>
              这一轮出错了：{session.error}
              {retryError ? <span className="cv-note-sub">重试失败：{retryError}</span> : null}
            </Note>
          ) : null}
          {session.status === 'closed' ? (
            <Note agent={agent} avatar={false}>
              这个会话已经结束，不能再发消息了。可以在左边点「＋ 新话题」重新开始。
            </Note>
          ) : null}
          {connectionLost ? (
            <Note agent={agent} avatar={false} role="alert">
              和后台的连接断了，正在重新连接…恢复后会自动补上错过的内容。
            </Note>
          ) : null}
          {historyError ? (
            <Note agent={agent} avatar={false} role="alert">
              无法载入历史：{historyError}
            </Note>
          ) : null}
          {permissionError ? (
            <Note agent={agent} avatar={false} role="alert">
              权限操作失败：{permissionError}
            </Note>
          ) : null}
        </div>
      </div>
      <div className="cv-jump-anchor">
        <AnimatePresence>
          {showJump ? (
            <m.button
              type="button"
              className="cv-jump"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.18 }}
              onClick={jumpToBottom}
            >
              ↓ 回到底部
            </m.button>
          ) : null}
        </AnimatePresence>
      </div>
      <Composer
        session={session}
        agent={agent}
        hasAssistantAnswer={answered}
        onSent={() => {
          pinned.current = true
          setShowJump(false)
        }}
      />
    </div>
  )
}
