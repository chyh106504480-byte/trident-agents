import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { SessionRecord } from '@trident/protocol'
import { api } from '../api.js'
import { agentReadiness } from '../agent-readiness.js'
import { queuedPromptHeld } from '../prompt-queue.js'
import { sendQueuedPrompt } from '../prompt-queue-sender.js'
import { actions, getState, useStore } from '../store.js'
import type { StudioAgent } from './Avatar.js'
import {
  composerHeight,
  modelChoices,
  mentionOptions,
  mentionQuery,
  parseMention,
  relayDisabledReason,
} from './conversation-data.js'
import { ModelPicker } from './ModelPicker.js'
import { relayTo } from './session-actions.js'
import { agentProfiles } from './studio-data.js'

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** Rounded input area: Enter sends, Shift+Enter breaks the line, 「@」 hands the last answer to a colleague. */
export function Composer({
  session,
  agent,
  hasAssistantAnswer,
  onSent,
}: {
  session: SessionRecord
  agent: StudioAgent
  hasAssistantAnswer: boolean
  /** Called when the boss sent something, so the thread can jump back to the bottom. */
  onSent: () => void
}) {
  const sessionId = session.id
  // The draft lives in the store so it survives switching conversations and layouts.
  const text = useStore((s) => s.drafts[sessionId] ?? '')
  const queuedPrompt = useStore((s) => s.queuedPrompts[sessionId] ?? null)
  const queueError = useStore((s) => s.queueErrors[sessionId] ?? null)
  const agents = useStore((s) => s.agents)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const [dismissedMention, setDismissedMention] = useState(false)

  const running = session.status === 'running'
  const closed = session.status === 'closed'
  const name = agentProfiles[agent].name
  const agentRow = agents.find((row) => row.descriptor.id === session.agentId) ?? null
  const readiness = agentReadiness(agentRow)
  const choices = modelChoices(agentRow)

  useEffect(() => {
    const focus = (): void => textareaRef.current?.focus()
    window.addEventListener('trident:focus-composer', focus)
    return () => window.removeEventListener('trident:focus-composer', focus)
  }, [])

  // Grow with the text up to a ceiling; scrolling inside takes over after that.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${composerHeight(el.scrollHeight)}px`
  }, [text])

  const query = dismissedMention ? null : mentionQuery(text)
  const options = query === null ? [] : mentionOptions(query, session.agentId)
  const picking = options.length > 0

  const setText = (next: string): void => {
    actions.setDraft(sessionId, next)
    setDismissedMention(false)
    setActive(0)
  }

  const chooseMention = (id: StudioAgent): void => {
    actions.setDraft(sessionId, `@${agentProfiles[id].name} `)
    textareaRef.current?.focus()
  }

  const send = async (): Promise<void> => {
    if (closed || running || sending || !text.trim()) return
    const pending = text
    const mention = parseMention(pending, session.agentId)
    setSending(true)
    setError(null)
    try {
      if (mention) {
        const blocked = relayDisabledReason({ hasSession: true, status: session.status, hasAssistantMessage: hasAssistantAnswer })
        if (blocked) throw new Error(blocked)
        const created = await relayTo(sessionId, mention.agentId, mention.instruction)
        if (getState().drafts[sessionId] === pending) actions.setDraft(sessionId, '')
        actions.select(created)
        return
      }
      onSent()
      await api.prompt(sessionId, pending)
      // Only clear what was sent: anything typed meanwhile belongs to the next message.
      if (getState().drafts[sessionId] === pending) actions.setDraft(sessionId, '')
    } catch (cause) {
      setError(message(cause))
    } finally {
      setSending(false)
    }
  }

  // While a turn runs the message is parked and goes out when it ends normally (prompt-queue-sender).
  const queue = (): void => {
    if (!running || !text.trim()) return
    if (parseMention(text, session.agentId)) {
      setError('本轮结束后才能转交')
      return
    }
    actions.queuePrompt(sessionId, text)
    actions.setDraft(sessionId, '')
  }

  const unqueue = (): void => {
    if (queuedPrompt === null) return
    actions.setDraft(sessionId, queuedPrompt)
    actions.dropQueuedPrompt(sessionId)
    actions.setQueueError(sessionId, null)
  }

  const cancel = async (): Promise<void> => {
    setError(null)
    try {
      await api.cancel(sessionId)
    } catch (cause) {
      setError(message(cause))
    }
  }

  const submit = (): void => {
    if (running) queue()
    else void send()
  }

  const queueHeld = queuedPromptHeld(session.status, session.lastStopReason, queuedPrompt !== null)
  const preview =
    queuedPrompt === null ? '' : Array.from(queuedPrompt).length > 60 ? `${Array.from(queuedPrompt).slice(0, 60).join('')}…` : queuedPrompt
  const canSubmit = !closed && text.trim().length > 0 && !sending

  return (
    <div className="cv-composer">
      {!readiness.ok ? <div className="cv-hintline warn" role="status">{readiness.reason}</div> : null}
      {queuedPrompt !== null ? (
        <div className="cv-queue" role="status">
          <span title={queuedPrompt}>
            {queueHeld ? '上一轮没有正常结束，排队的这句没有发送：' : '排队中，本轮结束后自动发送（刷新页面会丢失）：'}
            {preview}
          </span>
          {queueHeld ? (
            <button type="button" onClick={() => void sendQueuedPrompt(sessionId, queuedPrompt)}>
              现在发送
            </button>
          ) : null}
          <button type="button" onClick={unqueue}>
            {text.trim() ? '放回草稿（替换当前草稿）' : '取消排队'}
          </button>
        </div>
      ) : null}
      {queueError ? <div className="cv-hintline bad" role="alert">排队的这句没有发出去：{queueError}</div> : null}
      <div className="cv-box">
        <AnimatePresence>
        {picking ? (
          <m.div
            className="cv-mention"
            role="listbox"
            aria-label="转交给"
            initial={{ opacity: 0, y: 6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.97 }}
            transition={{ duration: 0.14 }}
          >
            {options.map((id, index) => (
              <button
                key={id}
                type="button"
                role="option"
                aria-selected={index === active}
                className={index === active ? 'on' : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => chooseMention(id)}
              >
                <b>{agentProfiles[id].name}</b>
                <small>{agentProfiles[id].role}</small>
              </button>
            ))}
          </m.div>
        ) : null}
        </AnimatePresence>
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={closed}
          placeholder={closed ? '这个会话已经关闭' : `对 ${name} 说点什么…`}
          aria-label="消息输入框"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (picking) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
                return
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                chooseMention(options[Math.min(active, options.length - 1)])
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setDismissedMention(true)
                return
              }
            }
            if (e.key !== 'Enter' || e.shiftKey) return
            e.preventDefault()
            submit()
          }}
        />
        <div className="cv-box-row">
        <ModelPicker session={session} agent={agent} choices={choices} efforts={agentRow?.efforts ?? null} defaultModel={agentRow?.descriptor.defaultModel ?? null} />
        <span className="cv-spacer" />
        {running ? (
          <button type="button" className="cv-stop" aria-label="停止本轮" title="停止本轮" onClick={() => void cancel()}>
            ■
          </button>
        ) : null}
        <button
          type="button"
          className="cv-send"
          aria-label={running ? '排队，本轮结束后发送' : '发送'}
          title={running ? '排队，本轮结束后发送' : readiness.ok ? '发送' : readiness.reason}
          disabled={!canSubmit}
          onClick={submit}
        >
          {sending ? '…' : '↑'}
        </button>
        </div>
      </div>
      <div className="cv-hint">Enter 发送 · Shift+Enter 换行 · 输入 @ 可以把话转给别的员工</div>
      {error ? <div className="cv-hintline bad" role="alert">{error}</div> : null}
    </div>
  )
}
