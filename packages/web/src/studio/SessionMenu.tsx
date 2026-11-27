import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { SessionRecord } from '@trident/protocol'
import { api } from '../api.js'
import { nativeActions } from '../claude-native-store.js'
import { actions, useStore } from '../store.js'
import { openedNote } from './ClaudeConversation.js'
import { isClaudeShared } from './claude-native.js'
import {
  hasAssistantAnswer,
  modelChoices,
  modelDisplayName,
  modelPickerState,
  otherEmployees,
  relayDisabledReason,
} from './conversation-data.js'
import { downloadExport, relayTo, switchModel } from './session-actions.js'
import { agentProfiles } from './studio-data.js'

type View = 'root' | 'relay' | 'model'
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** The 「⋯」 menu in the breadcrumb: export, hand over to a colleague, switch model. */
export function SessionMenu({ session }: { session: SessionRecord }) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>('root')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const answered = useStore((s) => hasAssistantAnswer(s.events[session.id] ?? []))
  const agents = useStore((s) => s.agents)
  const row = agents.find((a) => a.descriptor.id === session.agentId) ?? null
  // Same list and same rules as the pill in the input box, so the two can never disagree.
  const models = modelChoices(row)
  const modelState = modelPickerState({ status: session.status, choices: models, switching: false })
  const relayBlocked = relayDisabledReason({ hasSession: true, status: session.status, hasAssistantMessage: answered })
  const modelBlocked = modelState.reason
  const currentModel = session.model || row?.descriptor.defaultModel || models[0]?.value

  useEffect(() => {
    if (!open) return
    const dismiss = (e: Event): void => {
      if (e.target instanceof Element && e.target.closest('[data-crumb-menu]')) return
      setOpen(false)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setOpen(false)
      // Hand focus back so keyboard users do not land on <body>.
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  useEffect(() => () => controller.current?.abort(), [])

  // Opening the menu (or entering a sub-list) moves focus onto its first usable item.
  useEffect(() => {
    if (!open) return
    rootRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
  }, [open, view])

  const run = async (label: string, work: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(label)
    setError(null)
    try {
      await work()
      setOpen(false)
      setView('root')
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(null)
    }
  }

  // Claude sessions can be handed to Claude Code desktop (contract §11); a shared one just opens there.
  // The hub checks the native id itself; a record that arrived by event may not carry it yet.
  const claudeSession = session.agentId === 'claude'
  const shared = isClaudeShared(session)
  // Whether a transcript exists is the hub's call (a cancelled first turn can have one without an answer).
  const desktopBlocked = session.status === 'running' ? '这一轮结束后才能交给桌面版' : undefined
  const toDesktop = async (): Promise<void> => {
    if (busy) return
    setBusy('desktop')
    setError(null)
    setInfo(null)
    try {
      // Sharing an already shared session only opens it again; the hub releases and checks the same way.
      const result = await nativeActions.share(session.id)
      actions.adoptSession(result.session)
      // The tag arrives before the hub lets go of the process; read the holders again now that it has.
      if (result.session.externalId) void nativeActions.loadHistory(result.session.externalId, true)
      if (result.opened) {
        setOpen(false)
        setView('root')
      } else {
        setInfo(openedNote(result))
      }
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(null)
    }
  }

  const exportAs = (format: 'md' | 'json') => {
    controller.current?.abort()
    controller.current = new AbortController()
    const { signal } = controller.current
    return run(format, () => downloadExport(session.id, format, signal))
  }

  return (
    <div className="pos" data-crumb-menu ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-label="更多"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v)
          setView('root')
          setError(null)
          setInfo(null)
        }}
      >
        ⋯
      </button>
      <AnimatePresence>
      {open ? (
      <m.div
        className="pop show"
        role="menu"
        initial={{ opacity: 0, scale: 0.96, y: -6 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: -6 }}
        transition={{ duration: 0.16 }}
        style={{ transformOrigin: 'top right' }}
      >
        {view === 'root' ? (
          <>
            <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void exportAs('md')}>
              {busy === 'md' ? '导出中…' : '导出 Markdown'}
            </button>
            <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void exportAs('json')}>
              {busy === 'json' ? '导出中…' : '导出 JSON'}
            </button>
            <button type="button" role="menuitem" disabled={relayBlocked !== undefined} title={relayBlocked} onClick={() => setView('relay')}>
              转交给…
            </button>
            <button type="button" role="menuitem" disabled={modelBlocked !== undefined} title={modelBlocked} onClick={() => setView('model')}>
              切换模型…
            </button>
            {claudeSession ? (
              <button
                type="button"
                role="menuitem"
                disabled={busy !== null || desktopBlocked !== undefined}
                title={desktopBlocked ?? (shared ? '这条对话已和桌面版共用一份记录' : '交给 Claude 桌面版：Trident 先放开它，再在桌面版里打开；之后两边轮流接着聊')}
                onClick={() => void toDesktop()}
              >
                {busy === 'desktop' ? '正在打开…' : shared ? '在桌面版打开' : '在 Claude 桌面版继续'}
              </button>
            ) : null}
          </>
        ) : view === 'relay' ? (
          <>
            <button type="button" role="menuitem" onClick={() => setView('root')}>‹ 返回</button>
            {otherEmployees(session.agentId).map((id) => (
              <button
                key={id}
                type="button"
                role="menuitem"
                disabled={busy !== null}
                onClick={() =>
                  void run(id, async () => {
                    actions.select(await relayTo(session.id, id, ''))
                  })
                }
              >
                {busy === id ? '转交中…' : `${agentProfiles[id].name} · ${agentProfiles[id].role}`}
              </button>
            ))}
          </>
        ) : (
          <>
            <button type="button" role="menuitem" onClick={() => setView('root')}>‹ 返回</button>
            {models.map((m) => (
              <button
                key={m.value}
                type="button"
                role="menuitem"
                disabled={busy !== null || m.value === currentModel}
                onClick={() => void run(m.value, () => switchModel(session.id, m.value))}
              >
                {m.value === currentModel ? '✓ ' : ''}
                {m.name || modelDisplayName(models, m.value, null)}
              </button>
            ))}
          </>
        )}
        {error ? <div className="menu-err" role="alert">{error}</div> : null}
        {info ? <div className="menu-err" role="status">{info}</div> : null}
      </m.div>
      ) : null}
      </AnimatePresence>
    </div>
  )
}
