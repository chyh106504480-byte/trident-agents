import type { ServerMessage } from './api.js'
import { actions, getState } from './store.js'

/**
 * Turn-end and permission-request notifications.
 *
 * An agent turn often runs for minutes, so when a turn finishes while this tab
 * is in the background we raise a system Notification. This module sits at the
 * WebSocket message boundary (see `handleServerMessage`) instead of inside the
 * store's reducer: notifying is a side effect, and the reducer must stay a pure
 * function of the message stream.
 */

const storageKey = 'trident-turn-notifications'

const readEnabled = (): boolean => {
  try {
    return window.localStorage.getItem(storageKey) === '1'
  } catch {
    return false
  }
}

let enabled = readEnabled()

/** Whether turn-end notifications are currently switched on. */
export function turnNotificationsEnabled(): boolean {
  return enabled
}

/** Persist the on/off preference; this does not touch notification permission. */
export function setTurnNotificationsEnabled(next: boolean): void {
  enabled = next
  try {
    if (next) window.localStorage.setItem(storageKey, '1')
    else window.localStorage.removeItem(storageKey)
  } catch {
    // The preference still applies for this page load when storage is blocked.
  }
}

/**
 * Ask for notification permission before the preference may be switched on.
 * Rejects with a user-facing reason when the environment has no Notification or
 * the user refuses; the caller keeps the preference off in those cases.
 */
export async function requestNotificationPermission(): Promise<void> {
  if (typeof Notification === 'undefined') {
    throw new Error('当前环境不支持系统通知')
  }
  let permission = Notification.permission
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission()
    } catch {
      throw new Error('请求通知权限失败')
    }
  }
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? '通知权限已被拒绝，请在系统设置里允许后再开启'
        : '未获得通知权限，无法开启回合结束提醒',
    )
  }
}

/**
 * The newest `seq` we already had for each session when the WebSocket snapshot
 * arrived. A notification only fires when its event `seq` is newer than this
 * watermark, so a turn that ended before this page connected never announces
 * itself. (History re-fetched over REST goes through `loadEvents`, not this
 * message boundary, so it cannot notify either.)
 */
const baselineSeq = new Map<string, number>()

/** The promptId last notified per session, so one turn is never announced twice. */
const notifiedTurn = new Map<string, string>()

const newestSeq = (sessionId: string): number => {
  const events = getState().events[sessionId]
  // Events are appended in seq order (and merged sorted on REST loads), so the
  // last entry carries the highest sequence number we know.
  return events && events.length > 0 ? events[events.length - 1].seq : 0
}

const truncate = (text: string, limit: number): string => {
  // Split by code point so emoji and other astral characters count as one and a
  // surrogate pair is never cut in half; `string.length`/`slice` would count
  // UTF-16 code units and could leave a lone surrogate.
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('') : text
}

/**
 * Feed every WebSocket frame through here before the store applies it. `hello`
 * records the per-session baseline; live permission requests and turn ends notify.
 */
export function handleServerMessage(message: ServerMessage): void {
  if (message.type === 'hello') {
    // The snapshot names every session that already exists, so this is the
    // moment to record how far we already are for each one.
    for (const session of message.sessions) {
      baselineSeq.set(session.id, Math.max(baselineSeq.get(session.id) ?? 0, newestSeq(session.id)))
    }
    return
  }

  if (message.type !== 'event') return
  const event = message.event
  if (event.kind !== 'permission.request' && event.kind !== 'turn.end') return

  // A cancelled turn is the user's own stop-the-agent action, not news.
  if (event.kind === 'turn.end' && event.stopReason === 'cancelled') return

  const watermark = baselineSeq.get(event.sessionId) ?? 0
  if (event.seq <= watermark) return
  baselineSeq.set(event.sessionId, event.seq)

  if (event.kind === 'turn.end') {
    if (notifiedTurn.get(event.sessionId) === event.promptId) return
    notifiedTurn.set(event.sessionId, event.promptId)
  }

  if (!enabled) return
  if (!document.hidden && document.hasFocus()) return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return

  const state = getState()
  const session = state.sessions.find((candidate) => candidate.id === event.sessionId)
  const agent = state.agents.find((row) => row.descriptor.id === session?.agentId)
  const agentName = agent?.descriptor.label ?? session?.agentId ?? 'agent'
  const permission = event.kind === 'permission.request'
  const failed = event.kind === 'turn.end' && event.stopReason === 'error'
  const title = permission ? `${agentName} 在等你批准` : failed ? `${agentName} 出错了` : `${agentName} 答完了`
  const body = permission
    ? event.title
    : failed && session?.error
      ? `${session.title}\n${truncate(session.error, 120)}`
      : (session?.title ?? '未命名会话')

  // The tag keys on the session, so a newer notification for the same session
  // replaces an older one instead of stacking up in the OS notification centre.
  try {
    const notification = new Notification(title, { body, tag: event.sessionId })
    notification.onclick = () => {
      window.focus()
      actions.select(event.sessionId)
    }
  } catch (cause) {
    // Permission can be revoked between the check above and the constructor, or
    // the environment can refuse to build a notification at all. Notifying is
    // best-effort and must never throw back into the message path.
    console.warn(
      `[trident] failed to raise turn-end notification: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    )
  }
}
