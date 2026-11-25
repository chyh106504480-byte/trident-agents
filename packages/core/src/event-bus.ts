import { TridentError } from '@trident/protocol'
import type { StoredEvent, TridentEventKind } from '@trident/protocol'

/** Narrows a subscription to selected sessions and/or event kinds. */
export type BusFilter = {
  sessionIds?: string[]
  kinds?: TridentEventKind[]
}

/** In-memory event fan-out shared by the server and MCP boundaries. */
export interface EventBus {
  publish(event: StoredEvent): void
  subscribe(filter: BusFilter | null, listener: (e: StoredEvent) => void): () => void
  /** Resolves with the first event matching `filter`, or rejects on abort/timeout. */
  once(filter: BusFilter, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<StoredEvent>
  /** Live subscriber count — the server exposes it on /api/health. */
  readonly size: number
}

type Subscription = {
  filter: BusFilter | null
  listener: (event: StoredEvent) => void
}

const matches = (filter: BusFilter | null, event: StoredEvent): boolean => {
  if (filter === null) return true
  if (filter.sessionIds) {
    if (!('sessionId' in event) || typeof event.sessionId !== 'string') return false
    if (!filter.sessionIds.includes(event.sessionId)) return false
  }
  return !filter.kinds || filter.kinds.includes(event.kind)
}

const reportListenerError = (error: unknown): void => {
  try {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`EventBus listener error: ${message}\n`)
  } catch {
    // Reporting must not prevent delivery to later subscribers.
  }
}

/** Creates a synchronous, in-memory event bus. */
export function createEventBus(): EventBus {
  const subscriptions = new Set<Subscription>()

  const subscribe = (filter: BusFilter | null, listener: (event: StoredEvent) => void): (() => void) => {
    const subscription = { filter, listener }
    subscriptions.add(subscription)

    return () => {
      subscriptions.delete(subscription)
    }
  }

  return {
    publish(event) {
      for (const subscription of [...subscriptions]) {
        if (!matches(subscription.filter, event)) continue
        try {
          subscription.listener(event)
        } catch (error) {
          reportListenerError(error)
        }
      }
    },
    subscribe,
    once(filter, opts = {}) {
      return new Promise<StoredEvent>((resolve, reject) => {
        let settled = false
        let unsubscribe: (() => void) | undefined
        let timeout: ReturnType<typeof setTimeout> | undefined

        const cleanup = (): void => {
          if (timeout !== undefined) clearTimeout(timeout)
          opts.signal?.removeEventListener('abort', onAbort)
          unsubscribe?.()
        }

        const resolveOnce = (event: StoredEvent): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve(event)
        }

        const rejectOnce = (error: TridentError): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }

        const onAbort = (): void => {
          rejectOnce(new TridentError('cancelled', 'Event wait cancelled'))
        }

        if (opts.signal?.aborted) {
          onAbort()
          return
        }

        unsubscribe = subscribe(filter, resolveOnce)
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        if (opts.timeoutMs !== undefined) {
          timeout = setTimeout(() => {
            rejectOnce(new TridentError('timeout', 'Event wait timed out'))
          }, opts.timeoutMs)
        }
      })
    },
    get size() {
      return subscriptions.size
    },
  }
}
