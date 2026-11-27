import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, LazyMotion, MotionConfig, m } from 'motion/react'
import type { OrgMember, StoredEvent } from '@trident/protocol'
import { api, connect, ownerLogin, type ServerMessage } from '../api.js'
import {
  offeredModels,
  pickNewSessionDefaults,
  readNewSessionDefaults,
  rememberNewSessionDefaults,
} from '../new-session-defaults.js'
import { sendQueuedPromptAfterTurn } from '../prompt-queue-sender.js'
import { actions, getState, subscribe, useStore } from '../store.js'
import {
  handleServerMessage,
  requestNotificationPermission,
  setTurnNotificationsEnabled,
  turnNotificationsEnabled,
} from '../turn-notifications.js'
import { nativeActions, pollWhileVisible, useNative } from '../claude-native-store.js'
import { Avatar } from './Avatar.js'
import { desktopGroups } from './claude-native.js'
import { ClaudeConversationView } from './ClaudeConversation.js'
import { createAgentCatalogRefresh } from './agent-catalog.js'
import { Conversation } from './Conversation.js'
import { DesktopConnections } from './DesktopConnections.js'
import { FilesTab } from './FilesTab.js'
import { InfoPanel } from './InfoPanel.js'
import { QuotaHolds } from './QuotaHolds.js'
import { activeQuotaHolds, nextQuotaExpiry } from './quota-holds.js'
import { InlineName, NewChat, Roster } from './Roster.js'
import { SessionMenu } from './SessionMenu.js'
import { awaitingByAgent, tasksForAgent } from './task-data.js'
import { TaskList } from './TaskCard.js'
import { markManualRename, mayAutoRename } from './rename-guard.js'
import { defaultShortName, needsAutoName, shortNameFromPrompt, uniqueShortName } from './short-name.js'
import {
  agentProfiles,
  buildRoster,
  commonCwd,
  findReusableEmptyTopic,
  isStudioAgent,
  ownerDisplay,
  readSelection,
  resolveSelection,
  selectionAfterClose,
  takenNames,
  writeSelection,
} from './studio-data.js'
import './studio.css'

type StudioTheme = 'light' | 'dark'
type Tab = 'chat' | 'task' | 'file' | 'desktop'
const themeKey = 'trident-studio-theme'

// Layout animations need the larger feature set; loading it on demand keeps it off the first paint.
const loadMotionFeatures = () => import('./motion-features.js').then((module) => module.default)
const tabs: { id: Tab; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'task', label: '任务' },
  { id: 'file', label: '文件' },
  { id: 'desktop', label: '原聊天' },
]

// Theme lives on the .studio element rather than on <html>, so nothing outside the studio is restyled.
const readTheme = (): StudioTheme | null => {
  try {
    const v = window.localStorage.getItem(themeKey)
    return v === 'light' || v === 'dark' ? v : null
  } catch {
    return null
  }
}

/**
 * The studio owns the hub connection: turn-end notifications fire before the store folds a
 * frame in, and parked prompts are released after it.
 */
function useHubConnection(): void {
  useEffect(() => {
    let hasConnected = false
    const catalog = createAgentCatalogRefresh()
    const resync = async (): Promise<void> => {
      const snapshot = getState()
      await Promise.allSettled([
        catalog.refresh(),
        actions.refreshSessions(),
        actions.refreshTasks(),
        actions.refreshQuotaHolds(),
        ...snapshot.sessions
          .filter((s) => Object.hasOwn(snapshot.events, s.id))
          .map((s) => actions.loadEvents(s.id)),
      ])
    }
    const onStatus = (status: 'connecting' | 'open' | 'closed'): void => {
      actions.setConnection(status)
      if (status !== 'open') return
      if (!hasConnected) {
        hasConnected = true
        // Quota holds have no hello snapshot; a change between the first REST list and this open would be lost.
        void actions.refreshQuotaHolds().catch(() => {})
        return
      }
      void resync()
    }
    void Promise.allSettled([catalog.refresh(), actions.refreshSessions(), actions.refreshTasks(), actions.refreshQuotaHolds()])
    // Notifying and sending parked prompts are best-effort side effects and must never stop a frame reaching the store.
    const handleMessage = (m: ServerMessage): void => {
      try {
        handleServerMessage(m)
      } catch {
        // A failing notification watcher is not worth losing the event over.
      }
      actions.applyMessage(m)
      // Resuming agy can replace the catalog without a reconnect or a new session.
      void catalog.afterMessage(m)
      try {
        sendQueuedPromptAfterTurn(m)
      } catch {
        // The prompt stays parked; the composer shows it and the user can send it by hand.
      }
    }
    return connect(handleMessage, onStatus)
  }, [])
}

const firstUserText = (events: StoredEvent[]): string | null => {
  for (const e of events) {
    if (e.kind !== 'message' || e.role !== 'user') continue
    for (const block of e.content) if (block.type === 'text' && block.text.trim()) return block.text
    return null
  }
  return null
}

/**
 * Name a fresh conversation after its first message once that first turn is done.
 * Pure string work, no model call. Only a title that is still the untouched default
 * is ever replaced, so a name the user typed is never overwritten.
 */
function useAutoShortName(): void {
  useEffect(() => {
    const inFlight = new Map<string, string>()
    const given = new Set<string>()
    const check = (): void => {
      const { sessions, events } = getState()
      for (const s of sessions) {
        if (!isStudioAgent(s.agentId) || !needsAutoName(s.title) || inFlight.has(s.id) || given.has(s.id)) continue
        if (s.status === 'running') continue
        const log = events[s.id]
        if (!log || !log.some((e) => e.kind === 'turn.end')) continue
        const text = firstUserText(log)
        if (text === null) continue
        const base = shortNameFromPrompt(text)
        given.add(s.id)
        if (base === null) continue
        const name = uniqueShortName(base, [...takenNames(sessions, s.agentId, s.id), ...inFlight.values()])
        inFlight.set(s.id, name)
        void (async () => {
          try {
            // The boss may have renamed it while we were deciding; the hub keeps whichever write arrives last,
            // so check right before sending. Once a manual rename has begun we never write again (and never roll back).
            if (mayAutoRename(getState().sessions.find((x) => x.id === s.id))) await api.renameSession(s.id, name)
          } catch {
            // Staying 「新话题」 is harmless; the user can rename by hand.
          } finally {
            inFlight.delete(s.id)
          }
        })()
      }
    }
    check()
    return subscribe(check)
  }, [])
}

// The login name never changes while the page is open.
const owner = ownerDisplay(ownerLogin)

/** Three-pane glass shell of the conversational UI; the middle pane's content arrives in later tasks. */
export function Studio() {
  useHubConnection()
  useAutoShortName()

  const [theme, setTheme] = useState<StudioTheme | null>(readTheme)
  const [railOpen, setRailOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('chat')
  const [notifyOnTurnEnd, setNotifyOnTurnEnd] = useState<boolean>(() => turnNotificationsEnabled())
  const [notifyError, setNotifyError] = useState<string | null>(null)
  const [renamingTitle, setRenamingTitle] = useState(false)
  const [creatingFor, setCreatingFor] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [members, setMembers] = useState<OrgMember[]>([])
  const [now, setNow] = useState(() => Date.now())
  const nativeSelected = useNative((s) => s.selected)
  const nativeList = useNative((s) => s.conversations)
  const nativeListError = useNative((s) => s.listError)

  const agents = useStore((s) => s.agents)
  const sessions = useStore((s) => s.sessions)
  const permissions = useStore((s) => s.permissions)
  const taskMap = useStore((s) => s.tasks)
  const holdMap = useStore((s) => s.quotaHolds)
  const unread = useStore((s) => s.unread)
  const selectedId = useStore((s) => s.selectedId)
  const cwdDefault = useStore((s) => s.cwdDefault)
  const loaded = useStore((s) => s.version !== '')
  const historyLoaded = useStore((s) => s.historyLoaded)
  const connection = useStore((s) => s.connection)

  // Relative times and off-duty hours drift; once a minute is plenty.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])

  // Role titles and work hours come from the project's org chart; no chart just means defaults.
  const project = useMemo(() => commonCwd(sessions) || cwdDefault, [sessions, cwdDefault])
  useEffect(() => {
    if (!project) return
    let cancelled = false
    api
      .getOrg(project)
      .then((view) => {
        if (!cancelled) setMembers(view.org?.members ?? [])
      })
      .catch(() => {
        if (!cancelled) setMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [project])

  const waiting = useMemo(() => new Set(permissions.map((p) => p.sessionId)), [permissions])
  const allTasks = useMemo(() => Object.values(taskMap), [taskMap])
  const awaiting = useMemo(() => awaitingByAgent(allTasks), [allTasks])
  const holds = useMemo(() => activeQuotaHolds(holdMap, now), [holdMap, now])
  // The hub drops an expired hold only on its next sweep; wake exactly when one runs out so it leaves on time.
  useEffect(() => {
    const at = nextQuotaExpiry(holds, now)
    if (at === null) return
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, at - Date.now()) + 50)
    return () => clearTimeout(t)
  }, [holds, now])
  const roster = useMemo(
    () => buildRoster({ agents, sessions, waitingSessionIds: waiting, unread, members, awaiting, quotaHolds: holds, now }),
    [agents, sessions, waiting, unread, members, awaiting, holds, now],
  )

  // Selection lives in the shared store; here we only keep it pointing at a real roster session
  // and restore the remembered one after a reload. Until the hub has answered, the list is empty
  // and "no sessions" would wrongly erase the remembered choice, so wait for the first snapshot.
  const restored = useRef(false)
  useEffect(() => {
    if (!loaded) return
    // A selection already in the store (just created, or chosen before the first snapshot) wins over the remembered one.
    const candidate = restored.current ? selectedId : (selectedId ?? readSelection())
    restored.current = true
    const next = resolveSelection(candidate, sessions)
    if (next !== selectedId) actions.select(next)
  }, [loaded, sessions, selectedId])
  useEffect(() => {
    if (loaded && restored.current) writeSelection(selectedId)
  }, [loaded, selectedId])

  const current = sessions.find((s) => s.id === selectedId) ?? null
  const currentAgent = current && isStudioAgent(current.agentId) ? current.agentId : null
  const currentRow = roster.find((r) => r.id === currentAgent)
  const currentName = current ? current.title.trim() || defaultShortName : ''

  // After a reload nothing has fetched history, and auto-naming needs the first exchange.
  useEffect(() => {
    if (!current || !needsAutoName(current.title) || historyLoaded.has(current.id)) return
    actions.loadEvents(current.id).catch(() => undefined)
  }, [current, historyLoaded])

  useEffect(() => {
    setRenamingTitle(false)
  }, [selectedId])

  // The machine's Claude Code conversations: read once the page opens, then every minute (holders change).
  useEffect(() => {
    void nativeActions.loadConversations()
    return pollWhileVisible(() => void nativeActions.loadConversations(), 60_000)
  }, [])
  // Opening a Trident session by any route (roster, notification, restore) leaves the read-only view.
  const shownSession = useRef(selectedId)
  useEffect(() => {
    if (shownSession.current === selectedId) return
    shownSession.current = selectedId
    nativeActions.select(null)
  }, [selectedId])
  const desktopFold = useMemo(
    () => ({
      groups: desktopGroups(nativeList ?? []),
      selectedId: nativeSelected,
      error: nativeListError,
      now,
      onSelect: (nativeId: string) => {
        nativeActions.select(nativeId)
        setTab('chat')
        setRailOpen(false)
      },
      onExpand: () => void nativeActions.loadConversations(),
    }),
    [nativeList, nativeSelected, nativeListError, now],
  )

  // The chat tab is what is in front of the boss; that is what clears a conversation's unread mark.
  const chatShown = current !== null && tab === 'chat' && nativeSelected === null
  useLayoutEffect(() => {
    actions.setVisibleSessionIds(chatShown && selectedId ? [selectedId] : [])
    return () => actions.setVisibleSessionIds([])
  }, [chatShown, selectedId])

  const toggleNotifications = async (): Promise<void> => {
    setNotifyError(null)
    if (notifyOnTurnEnd) {
      setTurnNotificationsEnabled(false)
      setNotifyOnTurnEnd(false)
      return
    }
    try {
      await requestNotificationPermission()
      setTurnNotificationsEnabled(true)
      setNotifyOnTurnEnd(true)
    } catch (cause) {
      setNotifyError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  // Esc closes the narrow-screen drawer, like it closes every other overlay.
  useEffect(() => {
    if (!railOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setRailOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [railOpen])

  const select = (id: string): void => {
    nativeActions.select(null)
    actions.select(id)
    setRailOpen(false)
  }

  const rename = async (id: string, title: string): Promise<void> => {
    // Every manual entry point (roster row, title bar) comes through here; mark before the request goes out.
    markManualRename(id)
    await api.renameSession(id, title)
  }

  const closeSession = async (id: string): Promise<void> => {
    await api.remove(id)
    // Decide before removeSession, which clears the selection when it removes the selected session.
    // With nothing selected (only folded sessions, say), closing one must not open another.
    const wasSelected = getState().selectedId === id
    const next = selectionAfterClose(id, getState().sessions)
    actions.removeSession(id)
    if (wasSelected) actions.select(next)
  }

  const newTopic = async (agentId: string): Promise<void> => {
    if (creatingFor !== null) return
    setCreateError(null)
    // An untouched 「新话题」 is reused rather than piling up empties.
    const spare = findReusableEmptyTopic(sessions, getState().events, agentId)
    if (spare) {
      nativeActions.select(null)
      actions.select(spare)
      setTab('chat')
      setRailOpen(false)
      return
    }
    setCreatingFor(agentId)
    try {
      const row = agents.find((a) => a.descriptor.id === agentId) ?? null
      const picked = pickNewSessionDefaults({
        remembered: readNewSessionDefaults()[agentId] ?? null,
        commonCwd: commonCwd(sessions),
        cwdDefault,
        modelOptions: offeredModels(row?.models, []),
        defaultModel: row?.descriptor.defaultModel ?? null,
      })
      // An explicit title keeps the hub from auto-titling on the first prompt; we name it ourselves.
      const created = await api.createSession({
        agentId,
        cwd: picked.cwd,
        ...(picked.model ? { model: picked.model } : {}),
        title: defaultShortName,
      })
      actions.adoptSession(created)
      nativeActions.select(null)
      actions.select(created.id)
      rememberNewSessionDefaults(agentId, picked)
      setTab('chat')
      setRailOpen(false)
      void actions.refreshSessions().catch(() => undefined)
    } catch (cause) {
      setCreateError(`新建失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setCreatingFor(null)
    }
  }

  const toggleTheme = () => {
    const dark =
      theme === 'dark' || (theme === null && window.matchMedia('(prefers-color-scheme: dark)').matches)
    const next: StudioTheme = dark ? 'light' : 'dark'
    setTheme(next)
    try {
      window.localStorage.setItem(themeKey, next)
    } catch {
      // Theme just won't persist.
    }
  }

  return (
    <LazyMotion features={loadMotionFeatures} strict>
    <MotionConfig reducedMotion="user">
    <div className="studio" data-theme={theme ?? undefined}>
      {/* Only shown in the desktop app, where the window has no native title bar to drag by. */}
      <div className="drag-strip" aria-hidden="true" />
      <div className="stage">
        <div className="win">
          <aside className={`rail${railOpen ? ' show' : ''}`}>
            <div className="brand">
              <span className="logo">T</span>Trident
              <button className="theme" type="button" aria-label="切换明暗" onClick={toggleTheme}>
                ◐
              </button>
            </div>
            <AnimatePresence initial={false}>
              {connection !== 'open' ? (
                <m.div
                  key="offline"
                  className="offline"
                  role="status"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  <span>{loaded ? '未连接，正在重连…名册可能不是最新的' : '正在连接后台…'}</span>
                </m.div>
              ) : null}
            </AnimatePresence>
            <button type="button" className="desktop-entry" onClick={() => { nativeActions.select(null); setTab('desktop'); setRailOpen(false) }}>原聊天互联</button>
            <NewChat agents={roster} creatingFor={creatingFor} onNew={(id) => void newTopic(id)} />
            <div className="label">员工</div>
            <Roster
              agents={roster}
              selectedId={nativeSelected ? null : selectedId}
              desktop={desktopFold}
              creatingFor={creatingFor}
              onSelect={select}
              onNew={(id) => void newTopic(id)}
              onRename={rename}
              onClose={closeSession}
            />
            {createError ? <div className="roster-err" role="alert">{createError}</div> : null}
            <QuotaHolds holds={holds} onClear={actions.clearQuotaHold} />
            <div className="foot">
              <button type="button" className="nav" aria-pressed={notifyOnTurnEnd} onClick={() => void toggleNotifications()}>
                {notifyOnTurnEnd ? '🔔 回合结束提醒：开' : '🔕 回合结束提醒：关'}
              </button>
              <AnimatePresence>
                {notifyError ? (
                  <m.div className="roster-err" role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.18 }}>
                    {notifyError}
                  </m.div>
                ) : null}
              </AnimatePresence>
              <div className="me-row">
                <span className="orb">{owner.initial}</span>
                <span className="em">
                  <b>{owner.name}</b>
                  <i>老板</i>
                </span>
              </div>
            </div>
          </aside>
          <AnimatePresence>
            {railOpen ? (
              <m.button
                type="button"
                className="scrim"
                aria-label="关闭员工列表"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
                onClick={() => setRailOpen(false)}
              />
            ) : null}
          </AnimatePresence>
          <section className="main">
            <div className="crumb">
              <button className="tr" type="button" aria-label="员工列表" onClick={() => setRailOpen((v) => !v)}>
                ☰
              </button>
              {nativeSelected ? (
                <>
                  <span>{agentProfiles.claude.name}</span>
                  <span>›</span>
                  <span>桌面版对话</span>
                </>
              ) : current && currentAgent ? (
                <>
                  <span>{agentProfiles[currentAgent].name}</span>
                  <span>›</span>
                  <span className="chip">{currentName}</span>
                  <div className="sp">
                    <SessionMenu key={current.id} session={current} />
                  </div>
                </>
              ) : (
                <span>新界面</span>
              )}
            </div>
            {current && currentAgent && !nativeSelected ? (
              <div className="titlebar">
                <h2>
                  {renamingTitle ? (
                    <InlineName
                      className="title-edit"
                      value={currentName}
                      onSave={(next) => rename(current.id, next)}
                      onDone={() => setRenamingTitle(false)}
                    />
                  ) : (
                    <>
                      <span>{currentName}</span>
                      <button type="button" onClick={() => setRenamingTitle(true)}>
                        改名
                      </button>
                    </>
                  )}
                </h2>
                <div className="tabs" role="tablist">
                  {tabs.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={tab === t.id}
                      className={tab === t.id ? 'on' : undefined}
                      onClick={() => setTab(t.id)}
                    >
                      {tab === t.id ? (
                        <m.span layoutId="tab-pill" className="tab-pill" transition={{ type: 'spring', stiffness: 520, damping: 40 }} />
                      ) : null}
                      <span className="tab-label">
                      {t.label}
                      {t.id === 'task' && currentAgent && (awaiting[currentAgent] ?? 0) > 0 ? (
                        <i className="tk-badge" aria-label={`${awaiting[currentAgent]} 项待验收`}>{awaiting[currentAgent]}</i>
                      ) : null}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <AnimatePresence mode="wait" initial={false}>
              <m.div
                key={nativeSelected ? `native:${nativeSelected}` : `${current?.id ?? 'none'}:${tab}`}
                className="cv-fill"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: 'easeOut' }}
              >
            {tab === 'desktop' ? <div className="scroll"><DesktopConnections /></div> : nativeSelected ? (
              <ClaudeConversationView
                nativeId={nativeSelected}
                onAdopted={(session) => {
                  actions.adoptSession(session)
                  select(session.id)
                  setTab('chat')
                  void actions.refreshSessions().catch(() => undefined)
                }}
              />
            ) : current && currentAgent && tab === 'chat' ? (
              <Conversation session={current} agent={currentAgent} />
            ) : (
              <div className="scroll">
                <div className="list">
                  {current && currentAgent ? (
                    tab === 'task' ? (
                      <TaskList tasks={tasksForAgent(allTasks, currentAgent)} agent={currentAgent} now={now} />
                    ) : (
                      <FilesTab session={current} />
                    )
                  ) : (
                    <div className="empty cv-welcome">
                      {loaded && !current ? (
                        <>
                          <div className="welcome-faces">
                            {roster.map((r) => (
                              <Avatar key={r.id} agent={r.id} size={44} />
                            ))}
                          </div>
                          还没有你开的对话。点左上角的「＋ 新对话」开始；员工之间的会话收在各自的「其他会话」里。
                        </>
                      ) : (
                        '正在连接…'
                      )}
                    </div>
                  )}
                  {currentRow ? <span className="sr-only">{currentRow.state}</span> : null}
                </div>
              </div>
            )}
              </m.div>
            </AnimatePresence>
          </section>
          <aside className="info">
            <InfoPanel
              session={nativeSelected ? null : current}
              agent={currentAgent}
              members={members}
              awaiting={currentAgent ? (awaiting[currentAgent] ?? 0) : 0}
              now={now}
              onOpenTasks={() => {
                nativeActions.select(null)
                setTab('task')
              }}
            />
          </aside>
        </div>
      </div>
    </div>
    </MotionConfig>
    </LazyMotion>
  )
}
