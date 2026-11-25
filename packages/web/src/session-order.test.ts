import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRecord } from '@trident/protocol'
import {
  archivedSessionCount,
  orderSessions,
  sessionEmptyState,
  visibleSessions,
} from './session-order.ts'

const session = (
  id: string,
  updatedAt: number,
  tags: string[] = [],
  title = id,
): SessionRecord => ({
  id,
  agentId: 'agent',
  externalId: null,
  cwd: '/work',
  title,
  status: 'idle',
  model: null,
  createdAt: updatedAt,
  updatedAt,
  lastStopReason: null,
  error: null,
  tags,
})

test('pinned sessions come first while each part stays newest first', () => {
  const ordered = orderSessions([
    session('ordinary-new', 40),
    session('pinned-old', 10, ['pinned']),
    session('ordinary-old', 20),
    session('pinned-new', 30, ['pinned']),
  ])

  assert.deepEqual(ordered.map((item) => item.id), [
    'pinned-new',
    'pinned-old',
    'ordinary-new',
    'ordinary-old',
  ])
})

test('archived sessions stay hidden until the archive switch is enabled', () => {
  const sessions = [session('active', 2), session('archived', 1, ['archived'])]

  assert.deepEqual(
    visibleSessions(sessions, { filter: '', showArchived: false }).map((item) => item.id),
    ['active'],
  )
  assert.deepEqual(
    visibleSessions(sessions, { filter: '', showArchived: true }).map((item) => item.id),
    ['active', 'archived'],
  )
})

test('the archived count includes every archived session regardless of visibility', () => {
  assert.equal(archivedSessionCount([
    session('active', 3),
    session('archived-a', 2, ['archived']),
    session('archived-b', 1, ['pinned', 'archived']),
  ]), 2)
})

test('the text filter still applies to archived sessions when they are shown', () => {
  const sessions = [
    session('active', 2, [], '日常'),
    session('archived-hit', 1, ['archived'], '旧项目回顾'),
    session('archived-miss', 0, ['archived'], '其他记录'),
  ]

  assert.deepEqual(
    visibleSessions(sessions, { filter: '项目', showArchived: true }).map((item) => item.id),
    ['archived-hit'],
  )
  assert.deepEqual(
    visibleSessions(sessions, { filter: '项目', showArchived: false }).map((item) => item.id),
    [],
  )
})

test('the group empty state is absent when filtering leaves a visible session', () => {
  assert.equal(sessionEmptyState([session('visible', 1, [], '目标会话')], {
    filter: '目标',
    showArchived: false,
    formOpen: false,
  }), null)
})

test('the group empty state reports a non-empty filter with no matches', () => {
  assert.equal(sessionEmptyState([session('other', 1, [], '其他')], {
    filter: '项目',
    showArchived: false,
    formOpen: false,
  }), '没有匹配的会话')
})

test('the group empty state stays hidden while its new-session form is open', () => {
  assert.equal(sessionEmptyState([], {
    filter: '',
    showArchived: false,
    formOpen: true,
  }), null)
})

test('the group empty state explains when every visible row is archived', () => {
  assert.equal(sessionEmptyState([session('archived', 1, ['archived'])], {
    filter: '',
    showArchived: false,
    formOpen: false,
  }), '会话都已归档，点上方「显示已归档」查看。')
})

test('the group empty state keeps the new-session prompt when no archived session is hidden', () => {
  assert.equal(sessionEmptyState([], {
    filter: '',
    showArchived: false,
    formOpen: false,
  }), '还没有会话，点上方 + 新建。')
})
