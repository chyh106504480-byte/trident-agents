import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { m, useReducedMotion } from 'motion/react'
import { Avatar, type StudioAgent } from './Avatar.js'
import { createEffortPuppet, type EffortPuppet } from './effort-puppet.js'
import { type EffortSlot, hasEffortSheet, slotPercent, snapSlot, stageTone, stepSlot } from './effort-stages.js'

/**
 * The 「思考强度」 slider: the employee's own little character is the thumb, acted out larger on a
 * stage above the track. Drag, click a notch or label, or use the arrow keys; releasing snaps to the
 * nearest stop and only then asks the hub.
 */
export function EffortSlider({
  agent,
  slots,
  value,
  disabled,
  reason,
  onSelect,
}: {
  agent: StudioAgent
  slots: EffortSlot[]
  /** Index of the stop currently in force (what the hub has). */
  value: number
  disabled: boolean
  /** Why the slider is inert, shown as a tooltip. */
  reason?: string
  onSelect: (index: number) => void
}) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const [dragT, setDragT] = useState<number | null>(null)
  const [hop, setHop] = useState(0)
  const calm = useReducedMotion()
  const portraitRef = useRef<HTMLCanvasElement | null>(null)
  const miniRef = useRef<HTMLCanvasElement | null>(null)
  const puppetRef = useRef<EffortPuppet | null>(null)
  const drawn = hasEffortSheet(agent)
  const n = slots.length

  // While dragging, the preview follows the finger; otherwise it shows what the hub has.
  const shown = dragT !== null ? snapSlot(slots, dragT) : value
  const slot = slots[Math.min(Math.max(shown, 0), n - 1)]
  const tint = stageTone(agent, slot.stage)
  const left = dragT !== null ? dragT * 100 : slotPercent(shown, n)

  // The puppet is created once per employee; stage and position are fed to it as they change.
  const stageRef = useRef(slot.stage)
  stageRef.current = slot.stage
  useEffect(() => {
    if (!drawn || !portraitRef.current) return
    const puppet = createEffortPuppet(agent, portraitRef.current, () => miniRef.current, stageRef.current)
    puppetRef.current = puppet
    return () => {
      puppet.destroy()
      puppetRef.current = null
    }
  }, [agent, drawn])
  useEffect(() => puppetRef.current?.setStage(slot.stage), [slot.stage])
  // `hop` too: each settle remounts the thumb's inside, and a calm (reduced-motion) puppet only draws when asked.
  useEffect(() => puppetRef.current?.setPosition(left / 100), [left, hop])

  const tFromX = (x: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    return rect && rect.width > 0 ? Math.min(1, Math.max(0, (x - rect.left) / rect.width)) : 0
  }
  const commit = (index: number): void => {
    if (disabled || index < 0 || index === value || slots[index]?.virtual) return
    setHop((h) => h + 1)
    onSelect(index)
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (disabled) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragT(tFromX(e.clientX))
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragT === null) return
    setDragT(tFromX(e.clientX))
  }
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragT === null) return
    const target = snapSlot(slots, tFromX(e.clientX))
    setDragT(null)
    commit(target)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return
    const keys: Record<string, number | 'start' | 'end'> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, Home: 'start', End: 'end' }
    const delta = keys[e.key]
    if (delta === undefined) return
    e.preventDefault()
    commit(stepSlot(slots, value, delta))
  }

  const first = slots[0]?.virtual ? 1 : 0
  return (
    <div className={`ef${disabled ? ' ef-off' : ''}`} title={disabled ? reason : undefined}>
      {drawn ? (
        <div className="ef-stage" data-agent={agent} aria-hidden="true">
          <canvas ref={portraitRef} className="ef-portrait" width={432} height={432} />
        </div>
      ) : null}
      <div className="ef-head">
        <span className="ef-name" style={{ color: tint }}>{slot.name}</span>
        <span className="ef-desc">{slot.description}</span>
      </div>
      <div className="ef-track" ref={trackRef}>
        <div className="ef-rail">
          <div className="ef-fill" style={{ width: `${left}%`, background: `linear-gradient(90deg,${stageTone(agent, 0)},${tint})` }} />
        </div>
        {slots.map((s, j) => (
          <span key={j}>
            <span
              className={`ef-notch${j <= shown ? ' past' : ''}`}
              style={{ left: `${slotPercent(j, n)}%`, color: tint } as CSSProperties}
              onClick={() => commit(j)}
            />
            <span
              className={`ef-label${j === shown ? ' on' : ''}${s.virtual ? ' virtual' : ''}`}
              style={{ left: `${slotPercent(j, n)}%` }}
              onClick={() => commit(j)}
            >
              {s.name}
            </span>
          </span>
        ))}
        <m.div
          className={`ef-thumb${dragT !== null ? ' drag' : ''}`}
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-label="思考强度"
          aria-valuemin={first}
          aria-valuemax={n - 1}
          aria-valuenow={Math.max(shown, first)}
          aria-valuetext={slot.name}
          aria-disabled={disabled}
          initial={false}
          animate={{ left: `${left}%` }}
          transition={dragT !== null || calm ? { duration: 0 } : { type: 'spring', stiffness: 260, damping: 17 }}
          style={{ '--ring': tint } as CSSProperties}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => setDragT(null)}
          onKeyDown={onKeyDown}
        >
          {/* Re-keyed on every settle so the little hop restarts without disturbing the spring on the thumb itself. */}
          <span key={hop} className={`ef-inner${hop > 0 && dragT === null && !calm ? ' ef-hop' : ''}`}>
            <span className="ef-bub" data-agent={agent} />
            {drawn ? <canvas ref={miniRef} className="ef-mini" width={144} height={144} aria-hidden="true" /> : <Avatar agent={agent} size={58} />}
          </span>
          <span className="ef-tail" />
        </m.div>
      </div>
    </div>
  )
}
