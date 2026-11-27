import { quotaHoldKey } from './studio/quota-holds.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { QuotaHold, SessionRecord, StoredEvent, TaskRecord, TaskStep } from '@trident/protocol'
import { ApiError } from './api.ts'
import { actions, createInitialState, getState } from './store.ts'

const session = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  agentId: 'agent-a',
  externalId: null,
  cwd: '/work',
  title: id,
  status: 'idle',
  model: null,
  createdAt: 1,
  updatedAt: 1,
  lastStopReason: null,
  error: null,
  tags: [],
  ...patch,
})

const event = (value: Record<string, unknown>): StoredEvent => ({
  ...value,
  seq: (value.seq as number) ?? 1,
  ts: (value.ts as number) ?? 1,
}) as StoredEvent

test('hello replaces agents and sessions while keeping already loaded events', () => {
  actions.applyMessage({ type: 'event', event: event({ kind: 'log', sessionId: 'old', agentId: null, level: 'info', text: 'kept', seq: 1 }) })
  actions.applyMessage({
    type: 'hello',
    version: 'v1',
    cwdDefault: '/work',
    agents: [{ descriptor: { id: 'agent-b', kind: 'dsh', label: '乙', blurb: '', transport: 'acp', command: 'dsh', args: [], enabled: true }, health: null, models: null, efforts: null }],
    sessions: [session('new')],
  })

  assert.deepEqual(getState().agents.map((row) => row.descriptor.id), ['agent-b'])
  assert.deepEqual(getState().sessions.map((item) => item.id), ['new'])
  assert.equal(getState().events.old[0].kind, 'log')
})

test('session.updated clears an error when a session starts running', () => {
  actions.applyMessage({ type: 'hello', version: 'v2', cwdDefault: '/work', agents: [], sessions: [session('running', { status: 'error', error: 'old failure' })] })
  actions.applyMessage({ type: 'event', event: event({ kind: 'session.updated', sessionId: 'running', patch: { status: 'running' }, seq: 2, ts: 2 }) })

  assert.deepEqual(getState().sessions.find((item) => item.id === 'running')?.status, 'running')
  assert.equal(getState().sessions.find((item) => item.id === 'running')?.error, null)
})

test('turn.end commits unfinished streamed text as a message', () => {
  const id = 'streamed'
  actions.applyMessage({ type: 'event', event: event({ kind: 'turn.start', sessionId: id, promptId: 'p', seq: 1 }) })
  actions.applyMessage({ type: 'event', event: event({ kind: 'message.delta', sessionId: id, role: 'assistant', text: 'partial reply', seq: 2 }) })
  actions.applyMessage({ type: 'event', event: event({ kind: 'turn.end', sessionId: id, promptId: 'p', stopReason: 'completed', seq: 3 }) })

  const messages = getState().events[id].filter((item) => item.kind === 'message')
  assert.deepEqual(messages, [event({ kind: 'message', sessionId: id, role: 'assistant', content: [{ type: 'text', text: 'partial reply' }], seq: 3 })])
  assert.deepEqual(getState().streaming[id], { assistant: '', thought: '' })
})

test('loadEvents sorts and de-duplicates the REST history with live events', async () => {
  const id = 'loaded'
  actions.applyMessage({ type: 'event', event: event({ kind: 'message.delta', sessionId: id, role: 'assistant', text: 'live', seq: 2 }) })
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([
    event({ kind: 'message', sessionId: id, role: 'assistant', content: [{ type: 'text', text: 'third' }], seq: 3 }),
    event({ kind: 'turn.start', sessionId: id, promptId: 'p', seq: 1 }),
    event({ kind: 'message.delta', sessionId: id, role: 'assistant', text: 'stale', seq: 2 }),
  ]))
  try {
    await actions.loadEvents(id)
  } finally {
    globalThis.fetch = previousFetch
  }

  const events = getState().events[id]
  assert.deepEqual(events.map((item) => item.seq), [1, 2, 3])
  assert.equal((events[1] as Extract<StoredEvent, { kind: 'message.delta' }>).text, 'live')
})

const end = (sessionId: string, seq: number, stopReason = 'completed'): StoredEvent =>
  event({ kind: 'turn.end', sessionId, promptId: 'p', stopReason, seq, ts: seq })

test('a turn.end for a session out of view marks it unread', () => {
  const id = 'unread-offscreen'
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end(id, 1) })
  assert.equal(getState().unread.has(id), true)
})

test('a turn.end for a session in view does not mark it unread', () => {
  const id = 'unread-visible'
  actions.setVisibleSessionIds([id])
  actions.applyMessage({ type: 'event', event: end(id, 1) })
  assert.equal(getState().unread.has(id), false)
})

test('a cancelled turn.end never marks a session unread', () => {
  const id = 'unread-cancelled'
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end(id, 1, 'cancelled') })
  assert.equal(getState().unread.has(id), false)
})

test('selecting a session clears its unread marker', () => {
  const id = 'unread-selected'
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end(id, 1) })
  assert.equal(getState().unread.has(id), true)
  actions.select(id)
  assert.equal(getState().unread.has(id), false)
})

test('a session becoming visible clears its unread marker', () => {
  const id = 'unread-becomes-visible'
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end(id, 1) })
  assert.equal(getState().unread.has(id), true)
  actions.setVisibleSessionIds([id])
  assert.equal(getState().unread.has(id), false)
})

test('removing a session clears its unread marker', () => {
  const id = 'unread-removed'
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end(id, 1) })
  assert.equal(getState().unread.has(id), true)
  actions.removeSession(id)
  assert.equal(getState().unread.has(id), false)
})

test('the hello snapshot never marks a session unread', () => {
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end('hello-kept', 1) })
  assert.equal(getState().unread.has('hello-kept'), true)
  actions.applyMessage({
    type: 'hello',
    version: 'v3',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('hello-unread'), session('hello-kept')],
  })
  // The snapshot neither marks its own sessions nor drops a live session's marker.
  assert.equal(getState().unread.has('hello-unread'), false)
  assert.equal(getState().unread.has('hello-kept'), true)
})

test('retry errors are kept per session and do not overwrite each other', () => {
  actions.applyMessage({
    type: 'hello',
    version: 'v4',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('retry-a'), session('retry-b')],
  })

  actions.startRetry('retry-a')
  actions.setRetryError('retry-a', 'A 失败了')
  actions.finishRetry('retry-a')
  actions.startRetry('retry-b')
  actions.setRetryError('retry-b', 'B 失败了')
  actions.finishRetry('retry-b')

  assert.equal(getState().retryErrors['retry-a'], 'A 失败了')
  assert.equal(getState().retryErrors['retry-b'], 'B 失败了')
})

test('a session already retrying refuses a second start', () => {
  assert.equal(actions.startRetry('retry-busy'), true)
  assert.equal(actions.startRetry('retry-busy'), false)
  assert.equal(getState().retrying['retry-busy'], true)

  actions.finishRetry('retry-busy')
  assert.equal(getState().retrying['retry-busy'], undefined)
})

test('starting a retry clears that session previous retry error', () => {
  actions.applyMessage({ type: 'hello', version: 'v4b', cwdDefault: '/work', agents: [], sessions: [session('retry-again')] })
  actions.startRetry('retry-again')
  actions.setRetryError('retry-again', '上一次失败')
  actions.finishRetry('retry-again')
  assert.equal(getState().retryErrors['retry-again'], '上一次失败')

  actions.startRetry('retry-again')
  assert.equal(getState().retryErrors['retry-again'], undefined)
  actions.finishRetry('retry-again')
})

test('a session becoming running clears only its own retry error', () => {
  actions.applyMessage({
    type: 'hello',
    version: 'v5',
    cwdDefault: '/work',
    agents: [],
    sessions: [session('retry-run'), session('retry-other')],
  })
  actions.startRetry('retry-run')
  actions.setRetryError('retry-run', '运行前的失败')
  actions.finishRetry('retry-run')
  actions.startRetry('retry-other')
  actions.setRetryError('retry-other', '另一个失败')
  actions.finishRetry('retry-other')

  actions.applyMessage({
    type: 'event',
    event: event({
      kind: 'session.updated',
      sessionId: 'retry-run',
      patch: { status: 'running' },
      seq: 50,
      ts: 50,
    }),
  })

  assert.equal(getState().retryErrors['retry-run'], undefined)
  assert.equal(getState().retryErrors['retry-other'], '另一个失败')
})

test('removing a session clears its retry state', () => {
  actions.applyMessage({ type: 'hello', version: 'v6', cwdDefault: '/work', agents: [], sessions: [session('retry-removed')] })
  actions.startRetry('retry-removed')
  actions.setRetryError('retry-removed', '要清掉的错误')
  actions.removeSession('retry-removed')

  assert.equal(getState().retrying['retry-removed'], undefined)
  assert.equal(getState().retryErrors['retry-removed'], undefined)
})

test('a retry failure that settles after its session was deleted is not written back', () => {
  actions.applyMessage({ type: 'hello', version: 'v7', cwdDefault: '/work', agents: [], sessions: [session('retry-late')] })
  actions.startRetry('retry-late')
  actions.removeSession('retry-late')
  actions.setRetryError('retry-late', '删掉之后才回来的失败')
  actions.finishRetry('retry-late')

  assert.equal(getState().retryErrors['retry-late'], undefined)
  assert.equal(getState().retrying['retry-late'], undefined)
})

test('the hello snapshot prunes retry state and unread markers for sessions it no longer lists', () => {
  actions.applyMessage({ type: 'hello', version: 'v8', cwdDefault: '/work', agents: [], sessions: [session('prune-kept'), session('prune-gone')] })
  actions.setRetryError('prune-kept', '留着的错误')
  // Start first: starting a retry clears the previous error, which would hide the pruning.
  actions.startRetry('prune-gone')
  actions.setRetryError('prune-gone', '要清掉的错误')
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end('prune-kept', 1) })
  actions.applyMessage({ type: 'event', event: end('prune-gone', 1) })

  actions.applyMessage({ type: 'hello', version: 'v9', cwdDefault: '/work', agents: [], sessions: [session('prune-kept')] })

  assert.equal(getState().retryErrors['prune-kept'], '留着的错误')
  assert.equal(getState().retryErrors['prune-gone'], undefined)
  assert.equal(getState().retrying['prune-gone'], undefined)
  assert.equal(getState().unread.has('prune-kept'), true)
  assert.equal(getState().unread.has('prune-gone'), false)
})

test('refreshSessions prunes retry state and unread markers for sessions that are gone', async () => {
  actions.applyMessage({ type: 'hello', version: 'v10', cwdDefault: '/work', agents: [], sessions: [session('refresh-kept'), session('refresh-gone')] })
  actions.setRetryError('refresh-kept', '留着的错误')
  actions.setRetryError('refresh-gone', '要清掉的错误')
  actions.setVisibleSessionIds([])
  actions.applyMessage({ type: 'event', event: end('refresh-gone', 1) })

  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([session('refresh-kept')]))
  try {
    await actions.refreshSessions()
  } finally {
    globalThis.fetch = previousFetch
  }

  assert.equal(getState().retryErrors['refresh-kept'], '留着的错误')
  assert.equal(getState().retryErrors['refresh-gone'], undefined)
  assert.equal(getState().unread.has('refresh-gone'), false)
})

test('queuing a prompt replaces the one already parked for that session', () => {
  actions.applyMessage({ type: 'hello', version: 'q1', cwdDefault: '/work', agents: [], sessions: [session('queue-a'), session('queue-b')] })
  actions.queuePrompt('queue-a', '第一句')
  actions.queuePrompt('queue-a', '改过的一句')
  actions.queuePrompt('queue-b', 'B 的一句')
  assert.equal(getState().queuedPrompts['queue-a'], '改过的一句')
  assert.equal(getState().queuedPrompts['queue-b'], 'B 的一句')

  actions.dropQueuedPrompt('queue-a')
  assert.equal(getState().queuedPrompts['queue-a'], undefined)
  assert.equal(getState().queuedPrompts['queue-b'], 'B 的一句')
})

test('removing a session clears its queued prompt and queue error', () => {
  actions.applyMessage({ type: 'hello', version: 'q2', cwdDefault: '/work', agents: [], sessions: [session('queue-gone')] })
  actions.queuePrompt('queue-gone', '要清掉')
  actions.setQueueError('queue-gone', '失败过')
  actions.removeSession('queue-gone')
  assert.equal(getState().queuedPrompts['queue-gone'], undefined)
  assert.equal(getState().queueErrors['queue-gone'], undefined)
})

test('the hello snapshot prunes queued prompts for sessions it no longer lists', () => {
  actions.applyMessage({ type: 'hello', version: 'q3', cwdDefault: '/work', agents: [], sessions: [session('queue-kept'), session('queue-pruned')] })
  actions.queuePrompt('queue-kept', '留着')
  actions.queuePrompt('queue-pruned', '清掉')
  actions.applyMessage({ type: 'hello', version: 'q4', cwdDefault: '/work', agents: [], sessions: [session('queue-kept')] })
  assert.equal(getState().queuedPrompts['queue-kept'], '留着')
  assert.equal(getState().queuedPrompts['queue-pruned'], undefined)
})

test('refreshSessions prunes queued prompts for sessions that are gone', async () => {
  actions.applyMessage({ type: 'hello', version: 'q6', cwdDefault: '/work', agents: [], sessions: [session('queue-r-kept'), session('queue-r-gone')] })
  actions.queuePrompt('queue-r-kept', '留着')
  actions.queuePrompt('queue-r-gone', '清掉')
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([session('queue-r-kept')]))
  try {
    await actions.refreshSessions()
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().queuedPrompts['queue-r-kept'], '留着')
  assert.equal(getState().queuedPrompts['queue-r-gone'], undefined)
})

test('a queue error for a session that is gone is not written', () => {
  actions.applyMessage({ type: 'hello', version: 'q5', cwdDefault: '/work', agents: [], sessions: [] })
  actions.setQueueError('queue-missing', '不该写进去')
  assert.equal(getState().queueErrors['queue-missing'], undefined)
})

test('only loadEvents marks a session history as loaded, and removing the session forgets it', async () => {
  const id = 'history-loaded'
  actions.applyMessage({ type: 'event', event: event({ kind: 'message.delta', sessionId: id, role: 'assistant', text: 'live', seq: 5 }) })
  assert.ok(Object.hasOwn(getState().events, id))
  assert.equal(getState().historyLoaded.has(id), false)

  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([
    event({ kind: 'turn.start', sessionId: id, promptId: 'p', seq: 1 }),
  ]))
  try {
    await actions.loadEvents(id)
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().historyLoaded.has(id), true)

  actions.removeSession(id)
  assert.equal(getState().historyLoaded.has(id), false)
})

type AppliedMessage = Parameters<typeof actions.applyMessage>[0]

const helloWith = (sessions: SessionRecord[]): AppliedMessage =>
  ({ type: 'hello', version: 'v', cwdDefault: '/work', agents: [], sessions }) as AppliedMessage

/** A fetch whose history request for `id` waits for the test; any other request answers at once. */
const withHeldHistory = async (
  id: string,
  otherResponse: unknown,
  run: (release: () => void) => Promise<void>,
): Promise<void> => {
  const previousFetch = globalThis.fetch
  let answer: (response: Response) => void = () => {}
  const history = new Promise<Response>((resolve) => { answer = resolve })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes(`/sessions/${id}/events`)) return history
    return new Response(JSON.stringify(otherResponse))
  }) as typeof fetch
  try {
    await run(() => answer(new Response(JSON.stringify([
      event({ kind: 'turn.start', sessionId: id, promptId: 'p', seq: 1 }),
    ]))))
  } finally {
    globalThis.fetch = previousFetch
  }
}

test('a history load that settles after its session was deleted does not bring it back', async () => {
  const id = 'deleted-while-loading'
  actions.applyMessage(helloWith([session(id)]))
  await withHeldHistory(id, [], async (release) => {
    const loading = actions.loadEvents(id)
    await new Promise((resolve) => setImmediate(resolve))
    actions.removeSession(id)
    release()
    await loading
  })
  assert.equal(getState().historyLoaded.has(id), false)
  assert.equal(getState().events[id], undefined)
})

test('a history load that settles after a hello snapshot dropped its session does not bring it back', async () => {
  const id = 'dropped-by-hello-while-loading'
  actions.applyMessage(helloWith([session(id)]))
  await withHeldHistory(id, [], async (release) => {
    const loading = actions.loadEvents(id)
    await new Promise((resolve) => setImmediate(resolve))
    actions.applyMessage(helloWith([]))
    release()
    await loading
  })
  assert.equal(getState().historyLoaded.has(id), false)
  assert.equal(getState().events[id], undefined)
})

test('a history load that settles after a session refresh dropped its session does not bring it back', async () => {
  const id = 'dropped-by-refresh-while-loading'
  actions.applyMessage(helloWith([session(id)]))
  await withHeldHistory(id, [], async (release) => {
    const loading = actions.loadEvents(id)
    await new Promise((resolve) => setImmediate(resolve))
    await actions.refreshSessions()
    release()
    await loading
  })
  assert.equal(getState().historyLoaded.has(id), false)
  assert.equal(getState().events[id], undefined)
})

test('an older session list that arrives after a newer one is ignored', async () => {
  const id = 'kept-by-newer-list'
  actions.applyMessage(helloWith([session(id)]))
  const previousFetch = globalThis.fetch
  const answers: ((response: Response) => void)[] = []
  globalThis.fetch = (async () => new Promise<Response>((resolve) => { answers.push(resolve) })) as typeof fetch
  try {
    const older = actions.refreshSessions()
    const newer = actions.refreshSessions()
    await new Promise((resolve) => setImmediate(resolve))
    answers[1](new Response(JSON.stringify([session(id)])))
    await newer
    answers[0](new Response(JSON.stringify([])))
    await older
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.ok(getState().sessions.some((item) => item.id === id))
})

test('a session list requested before a hello snapshot is ignored when it arrives after it', async () => {
  const id = 'kept-by-hello'
  actions.applyMessage(helloWith([]))
  let answer: (response: Response) => void = () => {}
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async () => new Promise<Response>((resolve) => { answer = resolve })) as typeof fetch
  try {
    const refreshing = actions.refreshSessions()
    await new Promise((resolve) => setImmediate(resolve))
    actions.applyMessage(helloWith([session(id)]))
    answer(new Response(JSON.stringify([])))
    await refreshing
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.ok(getState().sessions.some((item) => item.id === id))
})

test('a session that a later list shows again can load its history', async () => {
  const id = 'listed-again'
  actions.applyMessage(helloWith([session(id)]))
  actions.applyMessage(helloWith([]))
  actions.applyMessage(helloWith([session(id)]))
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify([
    event({ kind: 'turn.start', sessionId: id, promptId: 'p', seq: 1 }),
  ]))
  try {
    await actions.loadEvents(id)
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().historyLoaded.has(id), true)
})

test('a session list still applies when a refresh requested after it fails', async () => {
  const id = 'kept-when-newer-refresh-fails'
  actions.applyMessage(helloWith([]))
  const previousFetch = globalThis.fetch
  const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = []
  globalThis.fetch = (async () =>
    new Promise<Response>((resolve, reject) => { pending.push({ resolve, reject }) })) as typeof fetch
  try {
    const older = actions.refreshSessions()
    const newer = actions.refreshSessions()
    await new Promise((resolve) => setImmediate(resolve))
    pending[1].reject(new Error('network down'))
    await newer.catch(() => undefined)
    pending[0].resolve(new Response(JSON.stringify([session(id)])))
    await older
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.ok(getState().sessions.some((item) => item.id === id))
})

// ── tasks ──

const taskRecord = (id: string, patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  title: id,
  brief: 'brief',
  project: '/work',
  files: ['src/**'],
  tier: 'simple',
  model: null,
  assignee: 'codex',
  reviewer: null,
  createdBy: 'owner',
  status: 'queued',
  attention: null,
  limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1_000, stallMs: 1_000 },
  cycle: 1,
  attempt: 0,
  repairs: 0,
  reviewRound: 0,
  baseRef: null,
  branch: null,
  worktree: null,
  workerSessionId: null,
  usage: { tokens: 0, turns: 0 },
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
  ...patch,
})

const taskStep = (seq: number, patch: Partial<TaskStep> = {}): TaskStep => ({
  seq,
  kind: 'implement',
  cycle: 1,
  attempt: 1,
  agentId: 'codex',
  model: null,
  sessionId: null,
  status: 'running',
  summary: '',
  startedAt: seq,
  endedAt: null,
  ...patch,
})

const taskUpdate = (task: TaskRecord): StoredEvent => event({ kind: 'task.update', taskId: task.id, task, seq: 0 })
const stepEvent = (taskId: string, step: TaskStep): StoredEvent => event({ kind: 'task.step', taskId, step, seq: 0 })

test('task.update keeps the latest record and ignores one that arrives out of order', () => {
  const id = 'tsk_live_order'
  actions.applyMessage({ type: 'event', event: taskUpdate(taskRecord(id, { status: 'implementing', updatedAt: 20 })) })
  actions.applyMessage({ type: 'event', event: taskUpdate(taskRecord(id, { status: 'preparing', updatedAt: 10 })) })
  assert.equal(getState().tasks[id].status, 'implementing')
  actions.applyMessage({ type: 'event', event: taskUpdate(taskRecord(id, { status: 'gating', updatedAt: 30 })) })
  assert.equal(getState().tasks[id].status, 'gating')
})

test('task.step opens and closes steps in seq order without letting a stale copy back in', () => {
  const id = 'tsk_live_steps'
  actions.applyMessage({ type: 'event', event: stepEvent(id, taskStep(2)) })
  actions.applyMessage({ type: 'event', event: stepEvent(id, taskStep(1, { status: 'passed', endedAt: 1 })) })
  actions.applyMessage({ type: 'event', event: stepEvent(id, taskStep(2, { status: 'passed', endedAt: 5, summary: '完成' })) })
  actions.applyMessage({ type: 'event', event: stepEvent(id, taskStep(2)) })
  const steps = getState().taskSteps[id]
  assert.deepEqual(steps.map((item) => item.seq), [1, 2])
  assert.equal(steps[1].summary, '完成')
})

test('a task list that left before a live update does not roll the update back', async () => {
  const id = 'tsk_list_race'
  const other = 'tsk_list_new'
  let answer: (response: Response) => void = () => {}
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async () => new Promise<Response>((resolve) => { answer = resolve })) as typeof fetch
  try {
    const refreshing = actions.refreshTasks()
    await new Promise((resolve) => setImmediate(resolve))
    actions.applyMessage({ type: 'event', event: taskUpdate(taskRecord(id, { status: 'awaiting_acceptance', updatedAt: 50 })) })
    answer(new Response(JSON.stringify([
      taskRecord(id, { status: 'reviewing', updatedAt: 40 }),
      taskRecord(other, { status: 'queued', updatedAt: 45 }),
    ])))
    await refreshing
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().tasks[id].status, 'awaiting_acceptance')
  assert.equal(getState().tasks[other].status, 'queued')
  assert.equal(getState().tasksLoaded, true)
  assert.equal(getState().tasksError, null)
})

test('a failed task list is reported and cleared by the next one that works', async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'internal', message: 'hub 出错了' } }), { status: 500 })
  try {
    await assert.rejects(actions.refreshTasks())
    assert.equal(getState().tasksError, 'hub 出错了')
    globalThis.fetch = async () => new Response(JSON.stringify([]))
    await actions.refreshTasks()
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().tasksError, null)
})

test('an older task refresh failing after a newer success is ignored', async () => {
  const id = 'tsk_newer_success'
  const previousFetch = globalThis.fetch
  const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = []
  globalThis.fetch = (async () => new Promise<Response>((resolve, reject) => { pending.push({ resolve, reject }) })) as typeof fetch
  try {
    const older = actions.refreshTasks()
    const newer = actions.refreshTasks()
    await new Promise((resolve) => setImmediate(resolve))
    pending[1].resolve(new Response(JSON.stringify([taskRecord(id, { status: 'gating', updatedAt: 20 })])))
    await newer
    pending[0].reject(new Error('旧请求失败'))
    await older
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().tasks[id].status, 'gating')
  assert.equal(getState().tasksError, null)
})

test('an older task refresh succeeding after a newer failure is ignored', async () => {
  const id = 'tsk_older_success'
  const previousFetch = globalThis.fetch
  const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = []
  globalThis.fetch = (async () => new Promise<Response>((resolve, reject) => { pending.push({ resolve, reject }) })) as typeof fetch
  try {
    const older = actions.refreshTasks()
    const newer = actions.refreshTasks()
    await new Promise((resolve) => setImmediate(resolve))
    pending[1].reject(new Error('新请求失败'))
    await assert.rejects(newer, /新请求失败/u)
    pending[0].resolve(new Response(JSON.stringify([taskRecord(id, { status: 'gating', updatedAt: 20 })])))
    await older
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.equal(getState().tasks[id], undefined)
  assert.equal(getState().tasksError, '新请求失败')
})

test('loading a task folds its history in under the steps live events already closed', async () => {
  const id = 'tsk_detail_merge'
  actions.applyMessage({ type: 'event', event: stepEvent(id, taskStep(3, { status: 'passed', endedAt: 30, summary: '闸门通过' })) })
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    ...taskRecord(id, { status: 'gating', updatedAt: 5 }),
    steps: [taskStep(1, { status: 'passed', endedAt: 1 }), taskStep(2, { status: 'passed', endedAt: 2 }), taskStep(3)],
  }))
  try {
    await actions.loadTask(id)
  } finally {
    globalThis.fetch = previousFetch
  }
  const steps = getState().taskSteps[id]
  assert.deepEqual(steps.map((item) => item.seq), [1, 2, 3])
  assert.equal(steps[2].summary, '闸门通过')
  assert.equal(getState().tasks[id].status, 'gating')
  assert.equal(getState().taskDetailLoaded.has(id), true)
})

test('the task open on the board is remembered in the store', () => {
  actions.selectTask('tsk_selected')
  assert.equal(getState().selectedTaskId, 'tsk_selected')
  actions.selectTask(null)
  assert.equal(getState().selectedTaskId, null)
})

// ── quota holds ──

const quotaHold = (agentId: string, patch: Partial<QuotaHold> = {}): QuotaHold => ({
  agentId,
  model: null,
  kind: 'wait',
  until: 10_000,
  source: 'adapter',
  reason: '额度用完',
  taskId: 'tsk_quota',
  setAt: 1,
  strikes: 1,
  ...patch,
})

const quotaUpdate = (agentId: string, hold: QuotaHold | null, model = hold?.model ?? null): void => {
  actions.applyMessage({ type: 'event', event: event({ kind: 'quota.update', agentId, model, hold }) })
}

const withQuotaFetch = async (
  response: () => Response | Promise<Response>,
  run: () => Promise<void>,
): Promise<void> => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => response()
  try {
    await run()
  } finally {
    globalThis.fetch = previousFetch
  }
}

test('quota.update sets, replaces and clears holds without replacing unchanged snapshots', () => {
  assert.deepEqual(createInitialState().quotaHolds, {})
  const id = 'quota_live'
  const other = quotaHold('quota_other')
  quotaUpdate(other.agentId, other)
  const hold = quotaHold(id)
  quotaUpdate(id, hold)
  assert.equal(getState().quotaHolds[quotaHoldKey(id, null)], hold)
  const unchanged = getState()
  quotaUpdate(id, { ...hold })
  assert.equal(getState(), unchanged)

  const replacement = quotaHold(id, { until: 20_000, strikes: 2 })
  quotaUpdate(id, replacement)
  assert.equal(getState().quotaHolds[quotaHoldKey(id, null)], replacement)
  assert.equal(getState().quotaHolds[quotaHoldKey(other.agentId, null)], other)
  quotaUpdate(id, null)
  assert.equal(getState().quotaHolds[quotaHoldKey(id, null)], undefined)
  const cleared = getState()
  quotaUpdate(id, null)
  assert.equal(getState(), cleared)
  assert.equal(getState().quotaHolds[quotaHoldKey(other.agentId, null)], other)
})

test('refreshQuotaHolds replaces the whole table, including an empty list', async () => {
  quotaUpdate('quota_stale', quotaHold('quota_stale'))
  const holds = [quotaHold('quota_list_a'), quotaHold('quota_list_b')]
  await withQuotaFetch(() => new Response(JSON.stringify(holds)), async () => {
    await actions.refreshQuotaHolds()
    assert.deepEqual(getState().quotaHolds, Object.fromEntries(holds.map((hold) => [quotaHoldKey(hold.agentId, hold.model), hold])))
  })
  await withQuotaFetch(() => new Response('[]'), async () => {
    await actions.refreshQuotaHolds()
    assert.deepEqual(getState().quotaHolds, {})
  })
})

test('refreshQuotaHolds preserves live sets, replacements and clears received in flight', async () => {
  const cleared = quotaHold('quota_cleared_in_flight')
  const absent = quotaHold('quota_already_absent')
  const changed = quotaHold('quota_changed_in_flight', { until: 30_000 })
  const added = quotaHold('quota_added_in_flight')
  const listed = quotaHold('quota_only_listed')
  quotaUpdate(cleared.agentId, cleared)
  quotaUpdate(absent.agentId, null)
  let answer: (response: Response) => void = () => {}
  await withQuotaFetch(() => new Promise<Response>((resolve) => { answer = resolve }), async () => {
    const refreshing = actions.refreshQuotaHolds()
    quotaUpdate(cleared.agentId, null)
    quotaUpdate(absent.agentId, null)
    quotaUpdate(changed.agentId, changed)
    quotaUpdate(added.agentId, added)
    answer(new Response(JSON.stringify([cleared, absent, quotaHold(changed.agentId), listed])))
    await refreshing
  })
  assert.deepEqual(getState().quotaHolds, {
    [quotaHoldKey(changed.agentId, null)]: changed,
    [quotaHoldKey(added.agentId, null)]: added,
    [quotaHoldKey(listed.agentId, null)]: listed,
  })
})

test('refreshQuotaHolds ignores an older response after a newer refresh completes', async () => {
  const answers: ((response: Response) => void)[] = []
  const hold = quotaHold('quota_newer_list')
  await withQuotaFetch(() => new Promise<Response>((resolve) => { answers.push(resolve) }), async () => {
    const older = actions.refreshQuotaHolds()
    const newer = actions.refreshQuotaHolds()
    answers[1](new Response(JSON.stringify([hold])))
    await newer
    const current = getState()
    answers[0](new Response('[]'))
    await older
    assert.equal(getState(), current)
    assert.deepEqual(getState().quotaHolds, { [quotaHoldKey(hold.agentId, null)]: hold })
  })
})

test('a failed quota refresh preserves holds, throws the original error and makes older responses stale', async () => {
  const hold = quotaHold('quota_preserved_on_error')
  quotaUpdate(hold.agentId, hold)
  const current = getState()
  const failure = new Error('network down')
  const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = []
  await withQuotaFetch(() => new Promise<Response>((resolve, reject) => { pending.push({ resolve, reject }) }), async () => {
    const older = actions.refreshQuotaHolds()
    const newer = actions.refreshQuotaHolds()
    pending[1].reject(failure)
    await assert.rejects(newer, (cause) => cause === failure)
    assert.equal(getState(), current)
    pending[0].resolve(new Response('[]'))
    await older
    assert.equal(getState(), current)
  })
})

test('a stale failed quota refresh still throws its original error without changing newer holds', async () => {
  const failure = new Error('old request failed')
  const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = []
  await withQuotaFetch(() => new Promise<Response>((resolve, reject) => { pending.push({ resolve, reject }) }), async () => {
    const older = actions.refreshQuotaHolds()
    const newer = actions.refreshQuotaHolds()
    pending[1].resolve(new Response('[]'))
    await newer
    const current = getState()
    pending[0].reject(failure)
    await assert.rejects(older, (cause) => cause === failure)
    assert.equal(getState(), current)
  })
})

test('clearQuotaHold removes the hold only after success and a later live clear is a no-op', async () => {
  const hold = quotaHold('quota_clear_success')
  quotaUpdate(hold.agentId, hold)
  const before = getState()
  let answer: (response: Response) => void = () => {}
  await withQuotaFetch(() => new Promise<Response>((resolve) => { answer = resolve }), async () => {
    const clearing = actions.clearQuotaHold(hold.agentId)
    assert.equal(getState(), before)
    answer(new Response(null, { status: 204 }))
    await clearing
    assert.equal(getState().quotaHolds[quotaHoldKey(hold.agentId, null)], undefined)
    const current = getState()
    quotaUpdate(hold.agentId, null)
    assert.equal(getState(), current)
  })
})

test('clearQuotaHold preserves the hold and throws on HTTP or network failure', async () => {
  const hold = quotaHold('quota_clear_failure')
  quotaUpdate(hold.agentId, hold)
  const before = getState()
  await withQuotaFetch(
    () => new Response(JSON.stringify({ error: { code: 'forbidden', message: '不能解除' } }), { status: 403 }),
    async () => {
      await assert.rejects(actions.clearQuotaHold(hold.agentId), (cause) =>
        cause instanceof ApiError && cause.code === 'forbidden' && cause.message === '不能解除')
      assert.equal(getState(), before)
    },
  )
  const failure = new Error('network down')
  await withQuotaFetch(() => { throw failure }, async () => {
    await assert.rejects(actions.clearQuotaHold(hold.agentId), (cause) => cause === failure)
    assert.equal(getState(), before)
  })
})

test('clearQuotaHold success cannot be undone by a list already in flight', async () => {
  const hold = quotaHold('quota_clear_list_race')
  quotaUpdate(hold.agentId, hold)
  let answer: (response: Response) => void = () => {}
  let calls = 0
  await withQuotaFetch(() => {
    calls += 1
    return calls === 1
      ? new Promise<Response>((resolve) => { answer = resolve })
      : new Response(null, { status: 204 })
  }, async () => {
    const refreshing = actions.refreshQuotaHolds()
    await actions.clearQuotaHold(hold.agentId)
    answer(new Response(JSON.stringify([hold])))
    await refreshing
    assert.equal(getState().quotaHolds[quotaHoldKey(hold.agentId, null)], undefined)
  })
})

test('quota.update and REST preserve independent model and account keys for one member', async () => {
  const argon = quotaHold('agy', { model: 'gemini-4-argon' })
  const hydrogen = quotaHold('agy', { model: 'gemini-4-hydrogen' })
  const account = quotaHold('agy')
  const key = (h: QuotaHold) => quotaHoldKey(h.agentId, h.model)
  await withQuotaFetch(() => new Response(JSON.stringify([argon, hydrogen, account])), () => actions.refreshQuotaHolds())
  assert.equal(Object.keys(getState().quotaHolds).length, 3)
  const newer = { ...argon, strikes: 2, until: 20_000 }
  quotaUpdate('agy', newer)
  assert.deepEqual(getState().quotaHolds, { [key(argon)]: newer, [key(hydrogen)]: hydrogen, [key(account)]: account })
  quotaUpdate('agy', null, argon.model)
  assert.equal(getState().quotaHolds[key(argon)], undefined)
  assert.equal(getState().quotaHolds[key(hydrogen)]?.model, hydrogen.model)
  await withQuotaFetch(() => new Response(null, { status: 204 }), () => actions.clearQuotaHold('agy', null))
  assert.deepEqual(Object.values(getState().quotaHolds), [hydrogen])
  await withQuotaFetch(() => new Response(null, { status: 204 }), () => actions.clearQuotaHold('agy', hydrogen.model))
  assert.deepEqual(getState().quotaHolds, {})
})

test('a model clear during REST refresh preserves the sibling model and cannot be resurrected', async () => {
  const a = quotaHold('agy', { model: 'gemini-4-argon' })
  const h = quotaHold('agy', { model: 'gemini-4-hydrogen' })
  let answer!: (r: Response) => void
  let calls = 0
  await withQuotaFetch(() => ++calls === 1 ? new Promise<Response>((resolve) => { answer = resolve })
    : new Response(null, { status: 204 }), async () => {
    const refreshing = actions.refreshQuotaHolds()
    await actions.clearQuotaHold('agy', a.model)
    answer(new Response(JSON.stringify([a, h])))
    await refreshing
    assert.deepEqual(Object.values(getState().quotaHolds), [h])
  })
})

test('clearing all holds during REST refresh also clears previously unseen model keys', async () => {
  const a = quotaHold('agy', { model: 'gemini-4-argon' })
  const h = quotaHold('agy', { model: 'gemini-4-hydrogen' })
  let answer!: (r: Response) => void
  let calls = 0
  await withQuotaFetch(() => ++calls === 1 ? new Promise<Response>((resolve) => { answer = resolve })
    : new Response(null, { status: 204 }), async () => {
    const refreshing = actions.refreshQuotaHolds()
    await actions.clearQuotaHold('agy')
    quotaUpdate('agy', h)
    answer(new Response(JSON.stringify([a])))
    await refreshing
    assert.deepEqual(Object.values(getState().quotaHolds), [h])
  })
})

test('adoptSession fills tags the created event lacked, and survives a list asked for earlier', async () => {
  actions.applyMessage({ type: 'hello', version: 'v10', cwdDefault: '/work', agents: [], sessions: [session('adopt-old'), session('adopt-deleted')] })
  actions.applyMessage({ type: 'event', event: { kind: 'session.created', sessionId: 'adopt-new', agentId: 'codex', cwd: '/work', title: '新话题', seq: 1, ts: 5 } })
  assert.deepEqual(getState().sessions.find((s) => s.id === 'adopt-new')?.tags, [])

  // A refresh that was already in flight before the session existed answers late, without it.
  let answer: (response: Response) => void = () => {}
  const previousFetch = globalThis.fetch
  globalThis.fetch = () => new Promise<Response>((resolve) => { answer = resolve })
  try {
    const stale = actions.refreshSessions()
    actions.adoptSession(session('adopt-new', { agentId: 'codex', tags: ['opened-by:owner'] }))
    assert.deepEqual(getState().sessions.find((s) => s.id === 'adopt-new')?.tags, ['opened-by:owner'])
    // That list also says another client deleted adopt-deleted; that part still applies.
    answer(new Response(JSON.stringify([session('adopt-old')])))
    await stale
  } finally {
    globalThis.fetch = previousFetch
  }
  assert.deepEqual(getState().sessions.map((s) => s.id).sort(), ['adopt-new', 'adopt-old'])

  // Tags that live events already delivered are not overwritten by the creation reply.
  actions.applyMessage({ type: 'event', event: { kind: 'session.updated', sessionId: 'adopt-new', patch: { tags: ['opened-by:owner', 'pinned'] }, seq: 2, ts: 6 } })
  actions.adoptSession(session('adopt-new', { agentId: 'codex', tags: ['opened-by:owner'] }))
  assert.deepEqual(getState().sessions.find((s) => s.id === 'adopt-new')?.tags, ['opened-by:owner', 'pinned'])
})
