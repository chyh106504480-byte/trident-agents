import type { ServerMessage } from '../api.js'
import { actions, getState } from '../store.js'

/** Refresh catalogs after agy resumes, including when an older snapshot is still in flight. */
export function createAgentCatalogRefresh() {
  let inFlight: Promise<void> | null = null
  let queued = false

  const refresh = (): Promise<void> => {
    queued = true
    inFlight ??= (async () => {
      while (queued) {
        queued = false
        // A failed refresh keeps the current choices; the next relevant event can retry.
        await actions.refreshAgents().catch(() => undefined)
      }
    })().finally(() => { inFlight = null })
    return inFlight
  }

  const afterMessage = (message: ServerMessage): Promise<void> | undefined => {
    if (message.type !== 'event' || message.event.kind !== 'session.updated') return
    const { sessionId, patch } = message.event
    if (!('model' in patch) && !('effort' in patch) && patch.status !== 'running') return
    const { agents, sessions } = getState()
    const session = sessions.find((candidate) => candidate.id === sessionId)
    const row = agents.find((candidate) => candidate.descriptor.id === session?.agentId)
    if (row?.descriptor.transport !== 'antigravity-exec') return
    return refresh()
  }

  return { refresh, afterMessage }
}
