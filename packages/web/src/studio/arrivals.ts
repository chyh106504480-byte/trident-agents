/** More new keys than this in one commit means a history/resync merge, not messages arriving live. */
export const burstLimit = 6

/** What a render should animate, and what the next render must treat as already seen. */
export type ArrivalPlan = {
  /** Keys that just arrived live, in display order; they get the entrance animation. */
  fresh: string[]
  /** Every key on screen after this render. */
  seen: Set<string>
}

/**
 * Decide which messages are "new arrivals" worth an entrance animation.
 *
 * Replaying the whole history on open (or after a reconnect resync) would stutter on a long
 * conversation and mean nothing to the reader, so nothing animates on the first render, while
 * history is still loading, in the commit where it lands (`ready` flipping on), or when a big
 * batch shows up at once. `quiet` lists keys that merely continue something already on screen
 * (a streamed answer committing under a new key), which must not flash a second time.
 */
export const planArrivals = (input: {
  seen: ReadonlySet<string> | null
  keys: readonly string[]
  ready: boolean
  wasReady: boolean
  quiet?: ReadonlySet<string>
}): ArrivalPlan => {
  const { seen, keys, ready, wasReady, quiet } = input
  const next = new Set(seen ?? [])
  for (const key of keys) next.add(key)
  if (seen === null || !ready || !wasReady) return { fresh: [], seen: next }
  const arrived = keys.filter((key) => !seen.has(key))
  if (arrived.length > burstLimit) return { fresh: [], seen: next }
  return { fresh: arrived.filter((key) => !quiet?.has(key)), seen: next }
}
