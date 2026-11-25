import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { EffortOption, ModelOption, SessionRecord } from '@trident/protocol'
import { modelDisplayName, modelPickerState } from './conversation-data.js'
import type { StudioAgent } from './Avatar.js'
import { EffortSlider } from './EffortSlider.js'
import {
  effortChoices,
  effortNameOf,
  effortSlots,
  groupModels,
  pillLabel,
  slotIndexOf,
} from './effort-stages.js'
import { switchEffort, switchModel } from './session-actions.js'

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/**
 * The small 「模型 ▾」 pill in the input box. The popover is built from titled sections so a
 * 「思考强度」 section can sit beside 「模型」 later without reworking the pill.
 */
export function ModelPicker({
  session,
  agent,
  choices,
  efforts,
  defaultModel,
}: {
  session: SessionRecord
  agent: StudioAgent
  choices: ModelOption[]
  /** The agent's reported effort levels; null/empty hides the effort section. */
  efforts: EffortOption[] | null
  defaultModel: string | null
}) {
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const mounted = useRef(true)
  const state = modelPickerState({ status: session.status, choices, switching })
  const current = session.model || defaultModel || choices[0]?.value
  // Efforts are re-filtered against the model in force, so a model change reshapes the slider at once.
  const slots = effortSlots(effortChoices(efforts, current))
  const effortIndex = slotIndexOf(slots, session.effort)
  const [pendingEffort, setPendingEffort] = useState<number | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // A turn starting (or the session closing) while the list is open must not leave it dangling.
  useEffect(() => {
    if (state.disabled && !switching) setOpen(false)
  }, [state.disabled, switching])

  useEffect(() => {
    if (!open) return
    const items = (): HTMLElement[] => Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])
    const list = items()
    ;(list.find((el) => el.getAttribute('aria-checked') === 'true') ?? list[0])?.focus()
    const dismiss = (e: Event): void => {
      if (e.target instanceof Element && rootRef.current?.contains(e.target)) return
      setOpen(false)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // The slider owns the arrow keys while it has focus.
        if ((document.activeElement as HTMLElement | null)?.getAttribute('role') === 'slider') return
        const all = items()
        if (all.length === 0) return
        e.preventDefault()
        const at = all.indexOf(document.activeElement as HTMLElement)
        all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus()
      }
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  const choose = async (value: string): Promise<void> => {
    if (switching) return
    if (value === current) {
      setOpen(false)
      return
    }
    setSwitching(true)
    setError(null)
    try {
      await switchModel(session.id, value)
      if (mounted.current) setOpen(false)
    } catch (cause) {
      if (mounted.current) setError(message(cause))
    } finally {
      if (mounted.current) setSwitching(false)
    }
  }

  const chooseEffort = async (index: number): Promise<void> => {
    const value = slots[index]?.value
    if (switching || !value) return
    setSwitching(true)
    setPendingEffort(index)
    setError(null)
    try {
      await switchEffort(session.id, value)
    } catch (cause) {
      if (mounted.current) setError(message(cause))
    } finally {
      if (mounted.current) {
        setSwitching(false)
        setPendingEffort(null)
      }
    }
  }

  const label = switching
    ? '切换中…'
    : pillLabel(modelDisplayName(choices, session.model, defaultModel), effortNameOf(efforts, session.effort))

  return (
    <div className="cv-model" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="cv-model-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={state.disabled && !switching}
        title={state.reason ?? '切换这个会话使用的模型'}
        onClick={() => {
          setError(null)
          setOpen((v) => !v)
        }}
      >
        <span className="cv-model-name">{label}</span>
        <span aria-hidden="true">▾</span>
      </button>
      <AnimatePresence>
        {open ? (
          <m.div
            className="pop show cv-model-pop"
            role="menu"
            aria-label="选择模型"
            initial={{ opacity: 0, scale: 0.97, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: 0.15 }}
            style={{ transformOrigin: 'bottom left' }}
          >
            <section className="mp-section mp-models">
              <div className="mp-title">模型</div>
              {groupModels(choices).map((section) => (
                <div key={section.group ?? ''} role="group" aria-label={section.group ?? undefined}>
                  {section.group ? <div className="mp-group">{section.group}</div> : null}
                  {section.items.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={o.value === current}
                      disabled={switching}
                      onClick={() => void choose(o.value)}
                    >
                      <span className="mp-check" aria-hidden="true">{o.value === current ? '✓' : ''}</span>
                      <span className="mp-text">
                        <b>{o.name || '默认模型'}</b>
                        {o.description ? <small>{o.description}</small> : null}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
            </section>
            {slots.length > 0 ? (
              <section className="mp-section mp-effort">
                <div className="mp-title">思考强度</div>
                <EffortSlider
                  agent={agent}
                  slots={slots}
                  value={pendingEffort ?? effortIndex}
                  disabled={switching}
                  reason={switching ? '正在切换，请稍等' : undefined}
                  onSelect={(i) => void chooseEffort(i)}
                />
              </section>
            ) : null}
            {error ? <div className="menu-err" role="alert">{error}</div> : null}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}
