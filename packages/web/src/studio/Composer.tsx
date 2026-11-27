import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { SessionRecord } from '@trident/protocol'
import { api } from '../api.js'
import { agentReadiness } from '../agent-readiness.js'
import {
  IMAGE_INPUT_ACCEPT,
  agentAcceptsImages,
  attachButtonDisabledReason,
  extractClipboardFiles,
  imageDataUri,
  imageUnsupportedReason,
  mentionWithImagesError,
  queueWithImagesError,
  toImageInputs,
  type DraftImage,
  type FileLike,
} from '../prompt-images.js'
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
import { ImageLightbox, type PreviewImage } from './Messages.js'
import { ModelPicker } from './ModelPicker.js'
import { relayTo } from './session-actions.js'
import { agentProfiles } from './studio-data.js'

const emptyDraftImages: readonly DraftImage[] = []
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** Rounded input area: Enter sends, Shift+Enter breaks the line, supports image attachments and `@` hand-offs. */
export function Composer({
  session,
  agent,
  hasAssistantAnswer,
  onSent,
  sendBlocked,
}: {
  session: SessionRecord
  agent: StudioAgent
  hasAssistantAnswer: boolean
  /** Called when the boss sent something, so the thread can jump back to the bottom. */
  onSent: () => void
  /** Why nothing can be sent right now (another process holds a shared Claude conversation). */
  sendBlocked?: string
}) {
  const sessionId = session.id
  // Draft text, image attachments and attachment errors live in the store so layout/tab/session switches keep them.
  const text = useStore((s) => s.drafts[sessionId] ?? '')
  const images = useStore((s) => s.draftImages[sessionId] ?? emptyDraftImages)
  const readingCount = useStore((s) => s.readingImages[sessionId] ?? 0)
  const error = useStore((s) => s.composerErrors[sessionId] ?? null)
  const queuedPrompt = useStore((s) => s.queuedPrompts[sessionId] ?? null)
  const queueError = useStore((s) => s.queueErrors[sessionId] ?? null)
  const agents = useStore((s) => s.agents)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [sending, setSending] = useState(false)
  const [active, setActive] = useState(0)
  const [dismissedMention, setDismissedMention] = useState(false)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)

  const running = session.status === 'running'
  const closed = session.status === 'closed'
  const reading = readingCount > 0
  const name = agentProfiles[agent].name
  const agentRow = agents.find((row) => row.descriptor.id === session.agentId) ?? null
  const accepts = agentAcceptsImages(agentRow?.descriptor)
  const attachDisabledReason = attachButtonDisabledReason({
    closed,
    sending,
    acceptsImages: accepts,
    agentName: name,
    imageCount: images.length,
  })
  const readiness = agentReadiness(agentRow)
  const choices = modelChoices(agentRow)

  const renderedImages = useMemo(() => {
    const previews: PreviewImage[] = []
    const rows = images.map((img) => {
      const src = imageDataUri(img)
      if (!src) return { img, src: null, previewIndex: null }
      const nextIndex = previews.length
      previews.push({ src, label: img.name })
      return { img, src, previewIndex: nextIndex }
    })
    return { rows, previews }
  }, [images])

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

  const addFiles = (files: readonly FileLike[]): void => {
    void actions.attachDraftFiles(sessionId, files, {
      closed,
      acceptsImages: accepts,
      agentName: name,
    })
  }

  const send = async (): Promise<void> => {
    if (closed || running || sending || sendBlocked) return
    if (reading) {
      actions.setComposerError(sessionId, '图片正在读取中，请稍候再发送')
      return
    }
    const pending = text
    const pendingImages = images
    if (!pending.trim() && pendingImages.length === 0) return

    const mention = pending.trim() ? parseMention(pending, session.agentId) : null
    if (mention) {
      const mentionErr = mentionWithImagesError(pendingImages.length > 0, reading)
      if (mentionErr) {
        actions.setComposerError(sessionId, mentionErr)
        return
      }
      const blocked = relayDisabledReason({
        hasSession: true,
        status: session.status,
        hasAssistantMessage: hasAssistantAnswer,
      })
      if (blocked) {
        actions.setComposerError(sessionId, blocked)
        return
      }
    }
    if (pendingImages.length > 0 && !accepts) {
      actions.setComposerError(sessionId, imageUnsupportedReason(name))
      return
    }

    setSending(true)
    actions.setComposerError(sessionId, null)
    try {
      if (mention) {
        const created = await relayTo(sessionId, mention.agentId, mention.instruction)
        if (getState().drafts[sessionId] === pending) actions.setDraft(sessionId, '')
        actions.select(created)
        return
      }
      onSent()
      await api.prompt(
        sessionId,
        pending.trim() ? pending : '',
        pendingImages.length > 0 ? toImageInputs(pendingImages) : undefined,
      )
      // Only clear what was sent: anything typed or attached meanwhile belongs to the next message.
      if (getState().drafts[sessionId] === pending) actions.setDraft(sessionId, '')
      if (pendingImages.length > 0) {
        actions.removeDraftImages(
          sessionId,
          pendingImages.map((img) => img.id),
        )
      }
    } catch (cause) {
      actions.setComposerError(sessionId, message(cause))
    } finally {
      setSending(false)
    }
  }

  // While a turn runs the message is parked and goes out when it ends normally (prompt-queue-sender).
  const queue = (): void => {
    if (!running) return
    const queueImgErr = queueWithImagesError(images.length > 0, reading)
    if (queueImgErr) {
      actions.setComposerError(sessionId, queueImgErr)
      return
    }
    if (!text.trim()) return
    if (parseMention(text, session.agentId)) {
      actions.setComposerError(sessionId, '本轮结束后才能转交')
      return
    }
    actions.setComposerError(sessionId, null)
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
    actions.setComposerError(sessionId, null)
    try {
      await api.cancel(sessionId)
    } catch (cause) {
      actions.setComposerError(sessionId, message(cause))
    }
  }

  const submit = (): void => {
    if (running) queue()
    else void send()
  }

  const queueHeld = queuedPromptHeld(session.status, session.lastStopReason, queuedPrompt !== null)
  const preview =
    queuedPrompt === null ? '' : Array.from(queuedPrompt).length > 60 ? `${Array.from(queuedPrompt).slice(0, 60).join('')}…` : queuedPrompt
  const hasSendableContent = text.trim().length > 0 || images.length > 0
  const canSubmit =
    !closed &&
    !sending &&
    !reading &&
    (running
      ? text.trim().length > 0 && images.length === 0
      : !sendBlocked && hasSendableContent && (images.length === 0 || accepts))
  const sendTitle = reading
    ? '图片正在读取中…'
    : running
      ? images.length > 0
        ? '排队只支持文字，请等本轮结束后再发送图片'
        : '排队，本轮结束后发送'
      : sendBlocked ??
        (images.length > 0 && !accepts
          ? imageUnsupportedReason(name)
          : readiness.ok
            ? '发送'
            : readiness.reason)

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
            <button type="button" disabled={closed || sendBlocked !== undefined} title={closed ? '这个会话已经关闭' : sendBlocked} onClick={() => void sendQueuedPrompt(sessionId, queuedPrompt)}>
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
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_INPUT_ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            const selected = Array.from(e.currentTarget.files ?? [])
            e.currentTarget.value = ''
            if (selected.length > 0) addFiles(selected)
          }}
        />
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
        {renderedImages.rows.length > 0 || reading ? (
          <div className="cv-attachments" aria-label="已添加图片">
            {renderedImages.rows.map(({ img, src, previewIndex: itemPreviewIndex }) => (
              <div key={img.id} className="cv-thumb">
                <button
                  type="button"
                  className="cv-thumb-open"
                  aria-label={`预览 ${img.name}`}
                  title={`${img.name}（点击查看大图）`}
                  onClick={() => {
                    if (itemPreviewIndex !== null) setPreviewIndex(itemPreviewIndex)
                  }}
                >
                  {src ? <img src={src} alt={img.name} /> : <span>{img.name}</span>}
                </button>
                <button
                  type="button"
                  className="cv-thumb-rm"
                  aria-label={`移除 ${img.name}`}
                  title={`移除 ${img.name}`}
                  disabled={sending}
                  onClick={() => actions.removeDraftImage(sessionId, img.id)}
                >
                  ✕
                </button>
              </div>
            ))}
            {reading ? (
              <div className="cv-thumb loading" role="status" aria-label="正在读取图片">
                <span className="cv-spin" aria-hidden="true" />
              </div>
            ) : null}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={closed}
          placeholder={closed ? '这个会话已经关闭' : `对 ${name} 说点什么…`}
          aria-label="消息输入框"
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = extractClipboardFiles(e.clipboardData)
            if (files.length === 0) return
            e.preventDefault()
            addFiles(files)
          }}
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
          <span
            className="cv-attach-wrap"
            title={attachDisabledReason ?? undefined}
            onClick={() => {
              if (attachDisabledReason && !closed && !sending) {
                actions.setComposerError(sessionId, attachDisabledReason)
              }
            }}
          >
            <button
              type="button"
              className="cv-attach"
              aria-label="添加图片附件"
              title={attachDisabledReason ?? '添加图片（PNG、JPEG、WebP、GIF，最多 6 张，单张不超过 5 MB）'}
              disabled={attachDisabledReason !== null}
              onClick={() => fileInputRef.current?.click()}
            >
              <span aria-hidden="true">＋</span>
              <span>附件</span>
            </button>
          </span>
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
            title={sendTitle}
            disabled={!canSubmit}
            onClick={submit}
          >
            {sending || reading ? '…' : '↑'}
          </button>
        </div>
      </div>
      <div className="cv-hint">Enter 发送 · Shift+Enter 换行 · 支持拖入、粘贴或点「附件」添加图片 · 输入 @ 可以把话转给别的员工</div>
      {error ? <div className="cv-hintline bad" role="alert">{error}</div> : null}
      {previewIndex !== null && renderedImages.previews.length > 0 ? (
        <ImageLightbox
          images={renderedImages.previews}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
      ) : null}
    </div>
  )
}
