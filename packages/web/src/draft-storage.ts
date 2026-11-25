const storageKey = 'trident-drafts'
const maxDrafts = 50
const maxDraftChars = 20_000

type StoredDraft = { text: string; updatedAt: number }

type StoredDraftEntry = StoredDraft & { sessionId: string; order: number }

const truncateDraft = (text: string): string => Array.from(text).slice(0, maxDraftChars).join('')

const isStoredDraft = (value: unknown): value is StoredDraft =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { text?: unknown }).text === 'string' &&
  (value as { text: string }).text.length > 0 &&
  typeof (value as { updatedAt?: unknown }).updatedAt === 'number' &&
  Number.isFinite((value as { updatedAt: number }).updatedAt)

/** Read validated drafts with their modification order, accepting the older string-only shape. */
const readStoredDraftEntries = (): StoredDraftEntry[] => {
  try {
    const stored = window.localStorage.getItem(storageKey)
    if (!stored) return []
    const parsed: unknown = JSON.parse(stored)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []

    const entries: StoredDraftEntry[] = []
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.length > 0) {
        entries.push({ sessionId, text: truncateDraft(value), updatedAt: 0, order: entries.length })
      } else if (isStoredDraft(value)) {
        entries.push({
          sessionId,
          text: truncateDraft(value.text),
          updatedAt: value.updatedAt,
          order: entries.length,
        })
      }
    }

    return entries
      .sort((left, right) => right.updatedAt - left.updatedAt || left.order - right.order)
      .slice(0, maxDrafts)
  } catch {
    return []
  }
}

/** Read valid persisted drafts, dropping corrupt, empty, or over-limit entries. */
export function readDrafts(): Record<string, string> {
  return Object.fromEntries(
    readStoredDraftEntries().map(({ sessionId, text }) => [sessionId, text]),
  )
}

/**
 * Persist drafts without letting unavailable browser storage interrupt composing.
 *
 * `updatedSessionIds` lets a debounced caller retain the actual edit order even
 * when several drafts are flushed together.
 */
export function writeDrafts(
  drafts: Record<string, string>,
  updatedSessionIds: ReadonlySet<string> = new Set(),
): void {
  try {
    const previous = new Map(
      readStoredDraftEntries().map(({ sessionId, text, updatedAt }) => [
        sessionId,
        { text, updatedAt },
      ]),
    )
    const next: StoredDraftEntry[] = []
    // Start above every stored timestamp so a draft edited now is strictly the newest,
    // even when this write lands in the same millisecond as the previous one.
    let latestUpdatedAt = Math.max(Date.now(), ...[...previous.values()].map((entry) => entry.updatedAt))

    for (const [sessionId, text] of Object.entries(drafts)) {
      if (typeof text !== 'string' || text.length === 0) continue
      const truncated = truncateDraft(text)
      const prior = previous.get(sessionId)
      const edited = updatedSessionIds.has(sessionId) || (prior !== undefined && prior.text !== truncated)
      // A draft missing from storage that nobody just edited was evicted by the cap (or
      // never written): it must not come back looking newer than drafts edited since.
      let updatedAt = prior?.updatedAt ?? 0
      if (edited) {
        latestUpdatedAt += 1
        updatedAt = latestUpdatedAt
      }
      next.push({ sessionId, text: truncated, updatedAt, order: next.length })
    }

    if (next.length === 0) {
      window.localStorage.removeItem(storageKey)
      return
    }

    const limited = next
      .sort((left, right) => right.updatedAt - left.updatedAt || left.order - right.order)
      .slice(0, maxDrafts)
    window.localStorage.setItem(
      storageKey,
      JSON.stringify(Object.fromEntries(
        limited.map(({ sessionId, text, updatedAt }) => [sessionId, { text, updatedAt }]),
      )),
    )
  } catch {
    // A blocked or full store must not make the in-memory composer unusable.
  }
}
