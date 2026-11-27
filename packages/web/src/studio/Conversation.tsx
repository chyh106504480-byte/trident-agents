import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { SessionRecord, StoredEvent } from '@trident/protocol'
import { api, claudeApi } from '../api.js'
import { Markdown } from '../components/Markdown.js'
import {
  agentAcceptsImages,
  carryWithImagesError,
  extractDroppedFiles,
  hasDraggedFiles,
  imageUnsupportedReason,
  parkWithImagesError,
  restoreHubUserImages,
  type DraftImage,
} from '../prompt-images.js'
import { lastUserPrompt } from '../retry.js'
import { stallNotice, stallNoticeText } from '../stall-notice.js'
import { nativeActions, pollWhileVisible, useNative } from '../claude-native-store.js'
import { actions, getState, useStore } from '../store.js'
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
  parseMention,
  permissionLabel,
  retryDisabledReason,
  segmentEnd,
  stepsKey,
  stepsSummary,
  threadSegments,
  transcriptItems,
  type TranscriptItem,
} from './conversation-data.js'
import { openedNote } from './ClaudeConversation.js'
import { holderNote, isClaudeShared, sharedTranscript } from './claude-native.js'
import { ItemRow } from './ItemRow.js'
import { EmployeeRow, Note, StepsGroup, ThoughtLine, Typing } from './Messages.js'
import { agentProfiles } from './studio-data.js'

/** Rows rendered before the older ones are folded behind a button. */
const windowSize = 300
const emptyEvents: StoredEvent[] = []
const emptyDraftImages: readonly DraftImage[] = []
const emptyStreaming = { assistant: '', thought: '' }
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/**
 * Put text on the clipboard: the async API first, then the older copy command, which works in
 * windows that refuse the async one (some embedded browsers). True when either succeeded.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      area.remove()
    }
  }
}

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
  // A session shared with Claude Code desktop shows the transcript both apps write (contract §11).
  const nativeId = isClaudeShared(session) ? session.externalId : null
  const native = useNative((s) => (nativeId ? s.histories[nativeId] : undefined))
  const closed = session.status === 'closed'
  const parked = session.parkedPrompt ?? null
  const holderAnswer = useNative((s) => (nativeId ? s.holders[nativeId] : undefined))
  // Only answers asked for since this conversation came on screen (or the page became visible
  // again) count: the desktop may have opened it or let it go meanwhile.
  // The threshold is taken in the visibility handler itself, which is registered before the polls'
  // own handlers, so the reads the return triggers are already past it.
  const visibleFrom = useRef(0)
  const [, setShownAt] = useState(0)
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return
      visibleFrom.current = nativeActions.holderSeq()
      setShownAt((n) => n + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])
  const openedFrom = useMemo(() => nativeActions.holderSeq(), [nativeId])
  const shownFrom = Math.max(openedFrom, visibleFrom.current)
  const answer = holderAnswer && holderAnswer.seq > shownFrom ? holderAnswer : undefined
  const draft = useStore((s) => s.drafts[sessionId] ?? '')
  const draftImages = useStore((s) => s.draftImages[sessionId] ?? emptyDraftImages)
  const readingImages = useStore((s) => (s.readingImages[sessionId] ?? 0) > 0)
  const agents = useStore((s) => s.agents)
  const agentRow = agents.find((row) => row.descriptor.id === session.agentId) ?? null
  const accepts = agentAcceptsImages(agentRow?.descriptor)
  const agentName = agentProfiles[agent].name
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [nativeNote, setNativeNote] = useState<string | null>(null)
  const [holdNote, setHoldNote] = useState<string | null>(null)
  const [carrying, setCarrying] = useState(false)
  const [parking, setParking] = useState(false)
  const [unparking, setUnparking] = useState(false)

  useEffect(() => {
    if (!draggingFiles) return
    const clear = (): void => setDraggingFiles(false)
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [draggingFiles])
  // Who holds it decides whether the composer can send; a registry read every 5 s is cheap.
  useEffect(() => {
    if (!nativeId || running || closed) return
    void nativeActions.readHolders(nativeId)
    return pollWhileVisible(() => void nativeActions.readHolders(nativeId), 5_000)
  }, [nativeId, running, closed])
  // While Trident's own turn runs, its process is the holder; that is no reason to hand anything over.
  const heldNote = !closed && !running && answer?.holders ? holderNote(answer.holders) : null
  // Until this showing's first answer nobody knows; a failed read leaves the decision to the hub.
  const sendBlocked = !nativeId || closed
    ? undefined
    : parking
      ? '正在交给 Trident 存起来…'
      : heldNote ? `${heldNote}，现在发不了` : answer === undefined && !running ? '正在确认桌面版有没有占着它…' : undefined
  // A note about the last attempt only means something while the conversation is still held.
  useEffect(() => {
    if (!heldNote) setHoldNote(null)
  }, [heldNote])

  // 「带到桌面版发」: the draft goes to the clipboard and the conversation opens in the desktop app.
  const carry = async (): Promise<void> => {
    if (carrying || parking) return
    const currentState = getState()
    const carryErr = carryWithImagesError(
      (currentState.draftImages[sessionId]?.length ?? 0) > 0,
      (currentState.readingImages[sessionId] ?? 0) > 0,
    )
    if (carryErr) {
      setHoldNote(carryErr)
      return
    }
    const text = currentState.drafts[sessionId] ?? ''
    setCarrying(true)
    setHoldNote(null)
    try {
      const copied = text.trim() ? await copyText(text) : false
      const result = await nativeActions.share(sessionId)
      actions.adoptSession(result.session)
      // Clear only what was copied and is now open to paste; anything typed since belongs to the next message.
      if (copied && result.opened && getState().drafts[sessionId] === text) actions.setDraft(sessionId, '')
      setHoldNote(!text.trim()
        ? openedNote(result)
        : copied
          ? (result.opened ? '已复制，并在桌面版里打开了这条对话：粘贴（⌘V）后回车。' : `已复制。${openedNote(result)}`)
          : `没能自动复制：请选中输入框里的话复制，再到桌面版里粘贴。${result.opened ? '桌面版里已经打开了这条对话。' : openedNote(result)}`)
    } catch (cause) {
      setHoldNote(`没能在桌面版打开：${message(cause)}`)
    } finally {
      setCarrying(false)
    }
  }
  // 「等它空了再发」: the hub keeps the message and sends it itself once nobody holds the conversation.
  // Without a live connection the session.updated patch does not arrive; the list carries it instead.
  const refreshIfOffline = (): void => {
    if (getState().connection !== 'open') void actions.refreshSessions().catch(() => undefined)
  }
  const park = async (): Promise<void> => {
    if (carrying || parking || unparking) return
    const currentState = getState()
    const parkErr = parkWithImagesError(
      (currentState.draftImages[sessionId]?.length ?? 0) > 0,
      (currentState.readingImages[sessionId] ?? 0) > 0,
    )
    if (parkErr) {
      setHoldNote(parkErr)
      return
    }
    const text = currentState.drafts[sessionId] ?? ''
    if (!text.trim()) return
    if (parseMention(text, session.agentId)) {
      setHoldNote('带 @ 的转交不能排队：等这条对话能发时再转交。')
      return
    }
    // Out of the composer before the request: nothing can send the same text while it is on its way.
    actions.setDraft(sessionId, '')
    setParking(true)
    setHoldNote(null)
    try {
      await claudeApi.park(sessionId, text)
    } catch (cause) {
      const current = getState().drafts[sessionId] ?? ''
      actions.setDraft(sessionId, current.length > 0 ? `${text}\n\n${current}` : text)
      setHoldNote(`没能存下这句话：${message(cause)}（已放回输入框）`)
    } finally {
      setParking(false)
      // Even a request that failed on the way back may have been stored.
      refreshIfOffline()
    }
  }
  const unpark = async (): Promise<void> => {
    if (parking || unparking) return
    setUnparking(true)
    setHoldNote(null)
    try {
      const { text } = await claudeApi.unpark(sessionId)
      if (text === null) return
      const current = getState().drafts[sessionId] ?? ''
      actions.setDraft(sessionId, current.length > 0 ? `${current}\n\n${text}` : text)
    } catch (cause) {
      setHoldNote(`取不回来：${message(cause)}`)
    } finally {
      setUnparking(false)
      refreshIfOffline()
    }
  }
  const parkedPreview = parked
    ? (Array.from(parked.text).length > 60 ? `${Array.from(parked.text).slice(0, 60).join('')}…` : parked.text)
    : ''
  // Read on open even mid-turn, so the thread is never only the live tail.
  useEffect(() => {
    if (nativeId) void nativeActions.loadHistory(nativeId)
  }, [nativeId])
  useEffect(() => {
    if (!nativeId || running || closed) return
    // Right after a turn ends, then every 15 s (while visible) for whatever the desktop wrote meanwhile.
    void nativeActions.loadHistory(nativeId)
    return pollWhileVisible(() => void nativeActions.loadHistory(nativeId), 15_000)
  }, [nativeId, running, closed])
  const shownEvents = useMemo(
    () =>
      nativeId
        ? restoreHubUserImages(
            sharedTranscript(native?.history?.events ?? null, events, native?.loadedAt ?? null),
            events,
            native?.history?.events ?? null,
          )
        : events,
    [nativeId, native, events],
  )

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

  const hiddenThoughtSeqs = useMemo(() => liveThoughtDeltaSeqs(shownEvents, streaming.thought), [shownEvents, streaming.thought])
  const items = useMemo(() => transcriptItems(shownEvents, hiddenThoughtSeqs), [shownEvents, hiddenThoughtSeqs])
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
  const lastUserEvent = useStore((s) => s.retryPositions[sessionId]?.message ?? null)
  const retryTarget = useMemo(
    () => (lastUserEvent ? lastUserPrompt([lastUserEvent]) : null),
    [lastUserEvent],
  )
  const lastPrompt = retryTarget?.ok ? retryTarget : null
  const promptError = retryTarget && !retryTarget.ok ? retryTarget.reason : null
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

  const blockedReason =
    retryDisabledReason({
      hasSession: true,
      status: session.status,
      retrying,
      lastPrompt,
      promptError,
      acceptsImages: accepts,
      agentName,
    }) ?? sendBlocked
  const retry = async (): Promise<void> => {
    if (lastPrompt === null || blockedReason !== undefined) return
    if (getState().retryPositions[sessionId]?.message !== lastUserEvent) return
    // The store refuses a second start while one is in flight, which a double click could otherwise slip past.
    if (!actions.startRetry(sessionId)) return
    pinned.current = true
    try {
      await api.prompt(
        sessionId,
        lastPrompt.text,
        lastPrompt.images.length > 0 ? lastPrompt.images : undefined,
      )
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

  const cvClass = `${findOpen ? 'cv finding' : 'cv'}${draggingFiles ? ' dragging-files' : ''}`
  const hasParkCandidate = Boolean(draft.trim()) || draftImages.length > 0 || readingImages

  return (
    <div
      className={cvClass}
      onDragEnter={(e) => {
        if (!hasDraggedFiles(e.dataTransfer)) return
        e.preventDefault()
        setDraggingFiles(true)
      }}
      onDragOver={(e) => {
        if (!hasDraggedFiles(e.dataTransfer)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = closed ? 'none' : 'copy'
        if (!draggingFiles) setDraggingFiles(true)
      }}
      onDragLeave={(e) => {
        const nextTarget = e.relatedTarget
        if (nextTarget instanceof Node && e.currentTarget.contains(nextTarget)) return
        setDraggingFiles(false)
      }}
      onDrop={(e) => {
        if (!hasDraggedFiles(e.dataTransfer)) return
        e.preventDefault()
        setDraggingFiles(false)
        const dropped = extractDroppedFiles(e.dataTransfer)
        if (dropped.length === 0) return
        void actions.attachDraftFiles(sessionId, dropped, {
          closed,
          acceptsImages: accepts,
          agentName,
        })
        if (!closed && accepts) {
          window.dispatchEvent(new CustomEvent('trident:focus-composer'))
        }
      }}
    >
      {draggingFiles ? (
        <div className={`cv-drop-overlay${!accepts || closed ? ' blocked' : ''}`} aria-live="polite">
          <div className="cv-drop-card">
            <b>
              {closed
                ? '这个会话已经关闭'
                : !accepts
                  ? imageUnsupportedReason(agentName)
                  : '松开鼠标添加图片'}
            </b>
            <span>
              {closed || !accepts
                ? '无法向当前对话添加图片附件'
                : '支持 PNG、JPEG、WebP、GIF · 最多 6 张 · 单张不超过 5 MB'}
            </span>
          </div>
        </div>
      ) : null}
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
        {nativeId ? (
          <div className="native-banner" role="note">
            <span>这条对话和 Claude 桌面版共用一份记录；每一轮都会先确认桌面版没有占着它。Trident 回答时，别在桌面版里同时发消息。</span>
            <button
              type="button"
              onClick={() => {
                setNativeNote(null)
                nativeActions.open(nativeId).then(
                  (result) => setNativeNote(openedNote(result)),
                  (cause: unknown) => setNativeNote(`打开失败：${message(cause)}`),
                )
              }}
            >
              在桌面版打开
            </button>
            {native?.history?.compacted || (native?.history?.omitted ?? 0) > 0 ? (
              <span className="native-dim">更早的部分只在桌面版里（已压缩或太长）。</span>
            ) : null}
            {native?.error ? <span className="native-held">读不出原始记录：{native.error}</span> : null}
            {nativeNote ? <span className="native-dim">{nativeNote}</span> : null}
          </div>
        ) : null}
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
      {nativeId && (heldNote || parked || holdNote) ? (
        <div className="native-hold" role="status">
          {heldNote ? (
            <>
              <span className="native-held">{heldNote}，现在从这里发不了。</span>
              <span className="native-hold-actions">
                <button type="button" disabled={carrying || parking} title="复制输入框里的话，并在桌面版里打开这条对话" onClick={() => void carry()}>
                  {carrying ? '正在打开…' : '带到桌面版发'}
                </button>
                <button
                  type="button"
                  disabled={carrying || parking || unparking || !hasParkCandidate}
                  title={
                    draftImages.length > 0 || readingImages
                      ? '暂存只支持文字'
                      : !draft.trim()
                        ? '先在输入框里写好要说的话'
                        : parked && parked.error === null
                          ? '用输入框里的话替换正在等的那句'
                          : '交给 Trident 存着，桌面版一放开就自动发出'
                  }
                  onClick={() => void park()}
                >
                  {parking ? '正在存…' : parked && parked.error === null ? '用这句替换等着的' : '等它空了再发'}
                </button>
              </span>
            </>
          ) : null}
          {parked ? (
            <span className={parked.error ? 'native-held' : undefined} title={parked.text}>
              {parked.error ? `这句没有自动发出（${parked.error}）：` : '等桌面版放开后自动发送：'}
              {parkedPreview}
              <button type="button" disabled={parking || unparking} onClick={() => void unpark()}>放回输入框</button>
            </span>
          ) : null}
          {holdNote ? <span className="native-dim">{holdNote}</span> : null}
        </div>
      ) : null}
      <Composer
        session={session}
        agent={agent}
        hasAssistantAnswer={answered}
        sendBlocked={sendBlocked}
        onSent={() => {
          pinned.current = true
          setShowJump(false)
        }}
      />
    </div>
  )
}
