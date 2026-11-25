import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRecord, StoredEvent } from '@trident/protocol'
import { actions, getState } from './store.ts'
import {
  handleServerMessage,
  requestNotificationPermission,
  setTurnNotificationsEnabled,
} from './turn-notifications.ts'

type NotificationRecord = { title: string; options: NotificationOptions; onclick: (() => void) | null }

const notices: NotificationRecord[] = []
class FakeNotification {
  static permission: NotificationPermission = 'granted'
  static requestedPermission: NotificationPermission = 'granted'
  static async requestPermission(): Promise<NotificationPermission> {
    return FakeNotification.requestedPermission
  }
  onclick: (() => void) | null = null

  constructor(title: string, options: NotificationOptions) {
    notices.push({ title, options, onclick: null })
    Object.defineProperty(notices.at(-1)!, 'onclick', {
      get: () => this.onclick,
      set: (value) => { this.onclick = value },
      configurable: true,
    })
  }
}

const session = (id: string, error: string | null = null): SessionRecord => ({
  id,
  agentId: 'agent-a',
  externalId: null,
  cwd: '/work',
  title: '测试会话',
  status: error ? 'error' : 'idle',
  model: null,
  createdAt: 1,
  updatedAt: 1,
  lastStopReason: null,
  error,
  tags: [],
})

const end = (sessionId: string, promptId: string, seq: number, stopReason = 'completed'): StoredEvent => ({ kind: 'turn.end', sessionId, promptId, stopReason, seq, ts: seq })

const hello = (sessions: SessionRecord[]) => ({
  type: 'hello' as const,
  version: 'v1',
  cwdDefault: '/work',
  agents: [{ descriptor: { id: 'agent-a', kind: 'dsh' as const, label: '甲', blurb: '', transport: 'acp' as const, command: 'dsh', args: [], enabled: true }, health: null, models: null, efforts: null }],
  sessions,
})

const setVisibility = (hidden: boolean, focused: boolean): void => {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
  Object.defineProperty(document, 'hasFocus', { value: () => focused, configurable: true })
}

test('turn notifications respect baselines, visibility, cancellation, enabled state, and one notification per turn', () => {
  ;(globalThis as { Notification: typeof Notification }).Notification = FakeNotification as unknown as typeof Notification
  notices.length = 0
  const base = session('base')
  actions.applyMessage({ type: 'event', event: end(base.id, 'old', 4) })
  actions.applyMessage(hello([base]))
  handleServerMessage(hello([base]))
  setTurnNotificationsEnabled(true)
  setVisibility(true, false)
  handleServerMessage({ type: 'event', event: end(base.id, 'old', 4) })
  handleServerMessage({ type: 'event', event: end(base.id, 'cancel', 5, 'cancelled') })

  const live = session('live')
  actions.applyMessage(hello([base, live]))
  handleServerMessage(hello([base, live]))
  setVisibility(false, true)
  handleServerMessage({ type: 'event', event: end(live.id, 'foreground', 1) })
  setVisibility(false, false)
  handleServerMessage({ type: 'event', event: end(live.id, 'unfocused', 2) })
  assert.equal(notices.length, 1)
  setVisibility(true, false)
  handleServerMessage({ type: 'event', event: end(live.id, 'background', 3) })
  handleServerMessage({ type: 'event', event: end(live.id, 'background', 4) })
  setTurnNotificationsEnabled(false)
  handleServerMessage({ type: 'event', event: end(live.id, 'off', 5) })

  assert.equal(notices.length, 2)
  assert.equal(notices[0].title, '甲 答完了')
  assert.equal(notices[0].options.body, '测试会话')
})

test('error notifications truncate by character, focus on click, and constructor failures stay contained', () => {
  ;(globalThis as { Notification: typeof Notification }).Notification = FakeNotification as unknown as typeof Notification
  // 119 emoji then two Han characters: the first and the last 120 characters differ,
  // so only a head-of-text, code-point truncation matches the expected body.
  const error = `${'😀'.repeat(119)}甲乙`
  const failed = session('failed', error)
  actions.applyMessage(hello([failed]))
  handleServerMessage(hello([failed]))
  setTurnNotificationsEnabled(true)
  setVisibility(true, false)
  const before = notices.length
  handleServerMessage({ type: 'event', event: end(failed.id, 'error', 1, 'error') })
  const notification = notices.at(-1)!
  assert.equal(notices.length, before + 1)
  assert.equal(notification.title, '甲 出错了')
  assert.equal(notification.options.body, `测试会话\n${'😀'.repeat(119)}甲`)

  let focused = false
  window.focus = () => { focused = true }
  notification.onclick?.()
  assert.equal(focused, true)
  assert.equal(getState().selectedId, failed.id)

  class ThrowingNotification {
    static permission: NotificationPermission = 'granted'
    constructor() { throw new Error('blocked') }
  }
  ;(globalThis as { Notification: typeof Notification }).Notification = ThrowingNotification as unknown as typeof Notification
  assert.doesNotThrow(() => handleServerMessage({ type: 'event', event: end(failed.id, 'throw', 2) }))
})

test('notification permission rejects when unsupported or denied', async () => {
  const original = globalThis.Notification
  try {
    delete (globalThis as { Notification?: typeof Notification }).Notification
    await assert.rejects(requestNotificationPermission(), /当前环境不支持系统通知/)
    ;(globalThis as { Notification: typeof Notification }).Notification = FakeNotification as unknown as typeof Notification
    FakeNotification.permission = 'denied'
    await assert.rejects(requestNotificationPermission(), /通知权限已被拒绝/)
    FakeNotification.permission = 'default'
    FakeNotification.requestedPermission = 'denied'
    await assert.rejects(requestNotificationPermission(), /通知权限已被拒绝/)
  } finally {
    ;(globalThis as { Notification: typeof Notification }).Notification = original
    FakeNotification.permission = 'granted'
    FakeNotification.requestedPermission = 'granted'
  }
})

test('permission notifications respect live baselines and leave turn-end notifications available', () => {
  ;(globalThis as { Notification: typeof Notification }).Notification = FakeNotification as unknown as typeof Notification
  notices.length = 0
  const pending = session('permission-live')
  actions.applyMessage({ type: 'event', event: end(pending.id, 'previous', 4) })
  actions.applyMessage(hello([pending]))
  handleServerMessage(hello([pending]))
  setTurnNotificationsEnabled(true)
  setVisibility(true, false)
  const request = (seq: number): StoredEvent => ({
    kind: 'permission.request', sessionId: pending.id, requestId: `req-${seq}`,
    toolCallId: null, title: '批准运行脚本', options: [], seq, ts: seq,
  })

  handleServerMessage({ type: 'event', event: request(3) })
  handleServerMessage({ type: 'event', event: request(4) })
  assert.equal(notices.length, 0)
  handleServerMessage({ type: 'event', event: request(5) })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].title, '甲 在等你批准')
  assert.equal(notices[0].options.body, '批准运行脚本')
  assert.equal(notices[0].options.tag, pending.id)
  let focused = false
  window.focus = () => { focused = true }
  notices[0].onclick?.()
  assert.equal(focused, true)
  assert.equal(getState().selectedId, pending.id)

  handleServerMessage({ type: 'event', event: request(5) })
  setVisibility(false, true)
  handleServerMessage({ type: 'event', event: request(6) })
  setVisibility(true, false)
  handleServerMessage({ type: 'event', event: request(6) })
  setTurnNotificationsEnabled(false)
  handleServerMessage({ type: 'event', event: request(7) })
  setTurnNotificationsEnabled(true)
  handleServerMessage({ type: 'event', event: request(7) })
  FakeNotification.permission = 'denied'
  handleServerMessage({ type: 'event', event: request(8) })
  FakeNotification.permission = 'granted'
  handleServerMessage({ type: 'event', event: request(8) })
  assert.equal(notices.length, 1)

  setVisibility(false, false)
  handleServerMessage({ type: 'event', event: request(9) })
  assert.equal(notices.length, 2)
  handleServerMessage({ type: 'event', event: end(pending.id, 'approved-turn', 10) })
  assert.equal(notices.length, 3)
  assert.equal(notices[2].title, '甲 答完了')
  assert.equal(notices[2].options.tag, pending.id)
})
