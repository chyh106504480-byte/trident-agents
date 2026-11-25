import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { StoredEvent, TaskRecord } from '@trident/protocol'
import { createEventBus } from './event-bus.js'
import type { BusFilter } from './event-bus.js'

const makeTurnStart = (sessionId: string, seq = 1): StoredEvent => ({
  kind: 'turn.start',
  sessionId,
  promptId: 'prm_1',
  seq,
  ts: 1000 + seq,
})

const makeTurnEnd = (sessionId: string, seq = 1): StoredEvent => ({
  kind: 'turn.end',
  sessionId,
  promptId: 'prm_1',
  stopReason: 'end_turn',
  seq,
  ts: 1000 + seq,
})

const makeMessage = (sessionId: string, text = 'hello', seq = 1): StoredEvent => ({
  kind: 'message',
  sessionId,
  role: 'assistant',
  content: [{ type: 'text', text }],
  seq,
  ts: 1000 + seq,
})

const makeError = (sessionId: string | null, message = 'boom', seq = 1): StoredEvent => ({
  kind: 'error',
  sessionId,
  message,
  seq,
  ts: 1000 + seq,
})

const makeLog = (sessionId: string | null, text = 'note', seq = 1): StoredEvent => ({
  kind: 'log',
  sessionId,
  agentId: 'codex',
  level: 'info',
  text,
  seq,
  ts: 1000 + seq,
})

const makeHealth = (seq = 1): StoredEvent => ({
  kind: 'agent.health',
  health: {
    id: 'codex',
    installed: true,
    version: '1.0.0',
    authenticated: true,
    detail: 'ok',
    remedy: null,
    checkedAt: 1000,
  },
  seq,
  ts: 1000 + seq,
})

const makeTaskRecord = (): TaskRecord => ({
  id: 'tsk_000000000001',
  title: 'Test task',
  brief: 'Test brief',
  project: '/tmp/project',
  files: ['src/index.ts'],
  tier: 'simple',
  model: null,
  assignee: 'codex',
  reviewer: null,
  createdBy: 'owner',
  status: 'queued',
  attention: null,
  limits: {
    maxRepairs: 1,
    maxReviewRounds: 1,
    turnTimeoutMs: 1000,
    stallMs: 1000,
  },
  cycle: 1,
  attempt: 0,
  repairs: 0,
  reviewRound: 0,
  baseRef: null,
  branch: null,
  worktree: null,
  workerSessionId: null,
  usage: { tokens: 0, turns: 0 },
  createdAt: 1000,
  updatedAt: 1000,
  endedAt: null,
})

const makeTaskUpdate = (seq = 1): StoredEvent => ({
  kind: 'task.update',
  taskId: 'tsk_000000000001',
  task: makeTaskRecord(),
  seq,
  ts: 1000 + seq,
})

const makeQuotaUpdate = (seq = 1): StoredEvent => ({
  kind: 'quota.update',
  agentId: 'codex',
  model: null,
  hold: null,
  seq,
  ts: 1000 + seq,
})

describe('createEventBus', () => {
  it('delivers published events to a null-filtered subscriber in order', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    const unsub = bus.subscribe(null, (event) => {
      received.push(event)
    })

    const e1 = makeTurnStart('ses_1', 1)
    const e2 = makeMessage('ses_1', 'world', 2)
    bus.publish(e1)
    bus.publish(e2)
    unsub()

    assert.deepEqual(received, [e1, e2])
  })

  it('tracks live subscriber count via size across subscribe and unsubscribe calls', () => {
    const bus = createEventBus()
    assert.equal(bus.size, 0)

    const listener = () => {}
    const unsub1 = bus.subscribe(null, listener)
    assert.equal(bus.size, 1)

    // Registering the same listener function twice creates a distinct subscription.
    const unsub2 = bus.subscribe({ sessionIds: ['ses_1'] }, listener)
    const unsub3 = bus.subscribe({ kinds: ['turn.start'] }, () => {})
    assert.equal(bus.size, 3)

    unsub2()
    assert.equal(bus.size, 2)

    unsub1()
    assert.equal(bus.size, 1)

    unsub3()
    assert.equal(bus.size, 0)
  })

  it('makes repeated unsubscribe calls idempotent', () => {
    const bus = createEventBus()
    const unsub1 = bus.subscribe(null, () => {})
    const unsub2 = bus.subscribe(null, () => {})
    assert.equal(bus.size, 2)

    unsub1()
    unsub1()
    unsub1()
    assert.equal(bus.size, 1)

    unsub2()
    unsub2()
    assert.equal(bus.size, 0)
  })

  it('matches all event shapes when filter is null', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    bus.subscribe(null, (event) => {
      received.push(event)
    })

    const events: StoredEvent[] = [
      makeTurnStart('ses_1', 1),
      makeError(null, 'global error', 2),
      makeLog(null, 'global log', 3),
      makeHealth(4),
      makeTaskUpdate(5),
      makeQuotaUpdate(6),
    ]
    for (const event of events) bus.publish(event)

    assert.deepEqual(received, events)
  })

  it('matches all event shapes when filter is an empty object {}', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    const filter: BusFilter = {}
    bus.subscribe(filter, (event) => {
      received.push(event)
    })

    const events: StoredEvent[] = [
      makeTurnStart('ses_1', 1),
      makeError(null, 'global error', 2),
      makeLog(null, 'global log', 3),
      makeHealth(4),
      makeTaskUpdate(5),
      makeQuotaUpdate(6),
    ]
    for (const event of events) bus.publish(event)

    assert.deepEqual(received, events)
  })

  it('filters by sessionIds and rejects other, null, or missing sessionId events', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    bus.subscribe({ sessionIds: ['ses_1', 'ses_2'] }, (event) => {
      received.push(event)
    })

    const match1 = makeTurnStart('ses_1', 1)
    const match2 = makeError('ses_2', 'session error', 2)
    bus.publish(match1)
    bus.publish(match2)
    bus.publish(makeTurnStart('ses_3', 3))
    bus.publish(makeError(null, 'global error', 4))
    bus.publish(makeLog(null, 'global log', 5))
    bus.publish(makeHealth(6))
    bus.publish(makeTaskUpdate(7))
    bus.publish(makeQuotaUpdate(8))

    assert.deepEqual(received, [match1, match2])
  })

  it('matches no events when sessionIds is an empty array', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    bus.subscribe({ sessionIds: [] }, (event) => {
      received.push(event)
    })

    bus.publish(makeTurnStart('ses_1', 1))
    bus.publish(makeError(null, 'global error', 2))
    bus.publish(makeHealth(3))
    bus.publish(makeTaskUpdate(4))
    bus.publish(makeQuotaUpdate(5))

    assert.deepEqual(received, [])
  })

  it('filters by kinds and matches nothing when kinds is empty', () => {
    const bus = createEventBus()
    const matched: StoredEvent[] = []
    const emptyMatched: StoredEvent[] = []

    bus.subscribe({ kinds: ['turn.start', 'agent.health'] }, (event) => {
      matched.push(event)
    })
    bus.subscribe({ kinds: [] }, (event) => {
      emptyMatched.push(event)
    })

    const e1 = makeTurnStart('ses_1', 1)
    const e2 = makeMessage('ses_1', 'ignored', 2)
    const e3 = makeHealth(3)
    const e4 = makeQuotaUpdate(4)

    bus.publish(e1)
    bus.publish(e2)
    bus.publish(e3)
    bus.publish(e4)

    assert.deepEqual(matched, [e1, e3])
    assert.deepEqual(emptyMatched, [])
  })

  it('requires both sessionId and kind to match when both filters are set', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    bus.subscribe({ sessionIds: ['ses_1'], kinds: ['message'] }, (event) => {
      received.push(event)
    })

    const match = makeMessage('ses_1', 'ok', 1)
    bus.publish(match)
    bus.publish(makeTurnStart('ses_1', 2))
    bus.publish(makeMessage('ses_2', 'wrong session', 3))
    bus.publish(makeError(null, 'wrong kind and null session', 4))
    bus.publish(makeTaskUpdate(5))

    assert.deepEqual(received, [match])
  })

  it('stops delivering events after a listener unsubscribes', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    const unsub = bus.subscribe(null, (event) => {
      received.push(event)
    })

    const e1 = makeTurnStart('ses_1', 1)
    const e2 = makeTurnEnd('ses_1', 2)
    bus.publish(e1)
    unsub()
    bus.publish(e2)

    assert.deepEqual(received, [e1])
  })

  it('snapshots subscriptions during publish so unsubscribing self or others does not skip current delivery', () => {
    const bus = createEventBus()
    const order: string[] = []
    let unsub1: (() => void) | undefined
    let unsub2: (() => void) | undefined

    unsub1 = bus.subscribe(null, () => {
      order.push('listener-1')
      unsub1?.()
      unsub2?.()
    })
    unsub2 = bus.subscribe(null, () => {
      order.push('listener-2')
    })
    bus.subscribe(null, () => {
      order.push('listener-3')
    })

    bus.publish(makeTurnStart('ses_1', 1))
    assert.deepEqual(order, ['listener-1', 'listener-2', 'listener-3'])
    assert.equal(bus.size, 1)

    order.length = 0
    bus.publish(makeTurnEnd('ses_1', 2))
    assert.deepEqual(order, ['listener-3'])
  })

  it('isolates Error and non-Error listener throws, logs to stderr, and delivers to subsequent subscribers', () => {
    const bus = createEventBus()
    const stderrLines: string[] = []
    const received: StoredEvent[] = []
    const writeMock = mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
      stderrLines.push(String(chunk))
      return true
    })

    try {
      bus.subscribe(null, () => {
        throw new Error('listener boom')
      })
      bus.subscribe(null, () => {
        throw 'string boom'
      })
      bus.subscribe(null, (event) => {
        received.push(event)
      })

      const event = makeTurnStart('ses_1', 1)
      bus.publish(event)

      assert.deepEqual(received, [event])
      assert.deepEqual(stderrLines, [
        'EventBus listener error: listener boom\n',
        'EventBus listener error: string boom\n',
      ])
    } finally {
      writeMock.mock.restore()
    }
  })

  it('still delivers to subsequent subscribers when stderr.write throws while reporting', () => {
    const bus = createEventBus()
    const received: StoredEvent[] = []
    const writeMock = mock.method(process.stderr, 'write', () => {
      throw new Error('stderr unavailable')
    })

    try {
      bus.subscribe(null, () => {
        throw new Error('first listener failed')
      })
      bus.subscribe(null, (event) => {
        received.push(event)
      })

      const event = makeTurnStart('ses_1', 1)
      bus.publish(event)

      assert.deepEqual(received, [event])
    } finally {
      writeMock.mock.restore()
    }
  })

  it('once ignores non-matching events, resolves with first match, and auto-unsubscribes', async () => {
    const bus = createEventBus()
    let settled = false
    const pending = bus.once({ sessionIds: ['ses_1'], kinds: ['turn.end'] }).then((event) => {
      settled = true
      return event
    })

    assert.equal(bus.size, 1)

    bus.publish(makeTurnStart('ses_1', 1))
    bus.publish(makeTurnEnd('ses_2', 2))
    bus.publish(makeError(null, 'unrelated', 3))
    await Promise.resolve()
    assert.equal(settled, false)
    assert.equal(bus.size, 1)

    const matching = makeTurnEnd('ses_1', 4)
    bus.publish(matching)
    bus.publish(makeTurnEnd('ses_1', 5))

    const resolved = await pending
    assert.equal(resolved, matching)
    assert.equal(bus.size, 0)
  })

  it('once rejects immediately with cancelled TridentError when signal is already aborted', async () => {
    const bus = createEventBus()
    const controller = new AbortController()
    controller.abort()

    const pending = bus.once({}, { signal: controller.signal })
    assert.equal(bus.size, 0)

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof TridentError)
      assert.equal(error.code, 'cancelled')
      assert.equal(error.message, 'Event wait cancelled')
      return true
    })
    assert.equal(bus.size, 0)
  })

  it('once rejects with cancelled TridentError and cleans up subscription when signal aborts while waiting', async () => {
    const bus = createEventBus()
    const controller = new AbortController()
    const pending = bus.once({ kinds: ['turn.end'] }, { signal: controller.signal })

    assert.equal(bus.size, 1)
    controller.abort()

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof TridentError)
      assert.equal(error.code, 'cancelled')
      assert.equal(error.message, 'Event wait cancelled')
      return true
    })
    assert.equal(bus.size, 0)
  })

  it('once rejects with timeout TridentError and cleans up subscription when timeoutMs expires', async () => {
    const bus = createEventBus()
    const pending = bus.once({ kinds: ['turn.end'] }, { timeoutMs: 15 })

    assert.equal(bus.size, 1)

    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof TridentError)
      assert.equal(error.code, 'timeout')
      assert.equal(error.message, 'Event wait timed out')
      return true
    })
    assert.equal(bus.size, 0)
  })

  it('once cleans up timer and abort listener when resolved before timeout or abort', async () => {
    const bus = createEventBus()
    const controller = new AbortController()
    const removeListenerSpy = mock.method(controller.signal, 'removeEventListener')
    const clearTimeoutSpy = mock.method(globalThis, 'clearTimeout')

    try {
      const pending = bus.once(
        { kinds: ['turn.end'] },
        { signal: controller.signal, timeoutMs: 5000 },
      )
      assert.equal(bus.size, 1)

      const matching = makeTurnEnd('ses_1', 1)
      bus.publish(matching)
      const resolved = await pending

      assert.equal(resolved, matching)
      assert.equal(bus.size, 0)
      assert.ok(clearTimeoutSpy.mock.callCount() >= 1)
      assert.equal(removeListenerSpy.mock.callCount(), 1)

      // Aborting after settlement must not throw or affect the bus.
      controller.abort()
      assert.equal(bus.size, 0)
    } finally {
      removeListenerSpy.mock.restore()
      clearTimeoutSpy.mock.restore()
    }
  })
})
