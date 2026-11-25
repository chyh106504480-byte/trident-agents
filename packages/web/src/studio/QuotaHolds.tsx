import { useEffect, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import type { QuotaHold } from '@trident/protocol'
import { Avatar } from './Avatar.js'
import { quotaHoldConfirm, quotaHoldKey, quotaHoldView } from './quota-holds.js'
import { isStudioAgent } from './studio-data.js'

/**
 * Quota holds under the roster, one card per member and model. Renders nothing at all
 * when no member is held, so a normal day looks exactly as before.
 */
export function QuotaHolds({
  holds,
  onClear,
}: {
  /** Holds still in force, already ordered (see `activeQuotaHolds`). */
  holds: readonly QuotaHold[]
  onClear: (agentId: string, model: string | null) => Promise<void>
}) {
  const [confirming, setConfirming] = useState<string | null>(null)
  const [clearing, setClearing] = useState<string | null>(null)
  const [error, setError] = useState<{ agentId: string; message: string } | null>(null)

  // A hold that ends on its own (expiry, or cleared elsewhere) must not leave its confirmation open.
  useEffect(() => {
    const ids = new Set(holds.map((h) => quotaHoldKey(h.agentId, h.model)))
    setConfirming((id) => (id && !ids.has(id) ? null : id))
    setError((e) => (e && !ids.has(e.agentId) ? null : e))
  }, [holds])

  // One clearance at a time: every button waits while a request is out, so two can never interleave.
  const busy = clearing !== null

  const cancel = (agentId: string): void => {
    setConfirming(null)
    // The 解除 button comes back on the next render; return keyboard focus to it.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-qh-clear="${CSS.escape(agentId)}"]`)?.focus())
  }

  const clear = async (hold: QuotaHold): Promise<void> => {
    const agentId = quotaHoldKey(hold.agentId, hold.model)
    if (busy) return
    setClearing(agentId)
    setError(null)
    try {
      await onClear(hold.agentId, hold.model)
      setConfirming(null)
    } catch (cause) {
      setError({ agentId, message: `解除失败：${cause instanceof Error ? cause.message : String(cause)}` })
    } finally {
      setClearing(null)
    }
  }

  return (
    <AnimatePresence initial={false}>
      {holds.length > 0 ? (
        <m.section
          key="holds"
          className="qh"
          aria-label="额度挂起"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.2 }}
        >
          <div className="label">额度挂起</div>
          <AnimatePresence initial={false}>
            {holds.map((hold) => {
              const view = quotaHoldView(hold)
              const key = quotaHoldKey(hold.agentId, hold.model)
              const asking = confirming === key
              const mine = clearing === key
              return (
                <m.div
                  key={key}
                  layout="position"
                  className={`qh-card${hold.kind === 'balance' ? ' balance' : ''}`}
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                  transition={{ duration: 0.2, ease: [0.3, 0.8, 0.3, 1] }}
                >
                  <div className="qh-head">
                    {isStudioAgent(hold.agentId) ? <Avatar agent={hold.agentId} size={26} /> : null}
                    <b>
                      {view.agent}
                      <small>{view.title}</small>
                    </b>
                    {asking ? null : (
                      <button
                        type="button"
                        className="qh-clear"
                        data-qh-clear={key}
                        disabled={busy}
                        aria-label={`解除 ${view.agent} 的额度挂起`}
                        onClick={() => {
                          setError(null)
                          setConfirming(key)
                        }}
                      >
                        解除
                      </button>
                    )}
                  </div>
                  <div className="qh-when">{view.when}</div>
                  {view.reason ? <div className="qh-reason" title={view.reason}>{view.reason}</div> : null}
                  {asking ? (
                    <div
                      className="qh-confirm"
                      role="group"
                      aria-label="确认解除"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && !busy) {
                          e.preventDefault()
                          cancel(key)
                        }
                      }}
                    >
                      <p>{quotaHoldConfirm(hold)}</p>
                      <div className="qh-actions">
                        {/* The safe choice takes focus, so a stray Enter never clears a hold. */}
                        <button type="button" className="tk-btn sec" autoFocus disabled={busy} onClick={() => cancel(key)}>
                          取消
                        </button>
                        <button type="button" className="tk-btn pri" disabled={busy} onClick={() => void clear(hold)}>
                          {mine ? '正在解除…' : '确定解除'}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {error?.agentId === key ? <div className="roster-err" role="alert">{error.message}</div> : null}
                </m.div>
              )
            })}
          </AnimatePresence>
        </m.section>
      ) : null}
    </AnimatePresence>
  )
}
