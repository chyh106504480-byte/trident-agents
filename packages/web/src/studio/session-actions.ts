import { api } from '../api.js'
import { actions, getState } from '../store.js'
import { agentProfiles, isStudioAgent, takenNames } from './studio-data.js'
import { shortNameFromPrompt, uniqueShortName } from './short-name.js'

/**
 * Hand the last answer of a conversation to another employee, optionally with an
 * instruction, and return the id of the conversation opened for them. The new
 * session is renamed to a short name afterwards (best effort) because the hub would
 * otherwise title it after the carried transcript.
 */
export async function relayTo(fromSessionId: string, toAgentId: string, instruction: string): Promise<string> {
  const from = getState().sessions.find((s) => s.id === fromSessionId)
  const result = await api.relay({
    fromSessionId,
    toAgentId,
    include: 'last-assistant',
    ...(instruction ? { instruction } : {}),
    wait: false,
  })
  await actions.refreshSessions().catch(() => undefined)
  try {
    const sessions = getState().sessions
    const base =
      shortNameFromPrompt(instruction) ??
      `${from && isStudioAgent(from.agentId) ? agentProfiles[from.agentId].name.slice(0, 5) : '同事'}转来`
    await api.renameSession(result.toSessionId, uniqueShortName(base, takenNames(sessions, toAgentId, result.toSessionId)))
  } catch {
    // The hub's own title is fine; naming is a nicety.
  }
  return result.toSessionId
}

/** Download a conversation as Markdown or JSON through a temporary link. */
export async function downloadExport(sessionId: string, format: 'md' | 'json', signal?: AbortSignal): Promise<void> {
  const { blob, filename } = await api.exportSession(sessionId, format, signal)
  const objectUrl = URL.createObjectURL(blob)
  let link: HTMLAnchorElement | null = null
  try {
    link = document.createElement('a')
    link.href = objectUrl
    link.download = filename
    link.style.display = 'none'
    document.body.append(link)
    link.click()
  } finally {
    link?.remove()
    URL.revokeObjectURL(objectUrl)
  }
}

/** Switch a session's model through the hub and refresh the list so every view shows it at once. */
export async function switchModel(sessionId: string, model: string): Promise<void> {
  await api.setModel(sessionId, model)
  await actions.refreshSessions().catch(() => undefined)
}

/** Set a session's thinking effort through the hub, then refresh the list so every view shows it at once. */
export async function switchEffort(sessionId: string, effort: string): Promise<void> {
  await api.setEffort(sessionId, effort)
  await actions.refreshSessions().catch(() => undefined)
}
