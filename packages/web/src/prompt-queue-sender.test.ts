import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRecord } from '@trident/protocol'
import type { ServerMessage } from './api.ts'
import { sendQueuedPrompt, sendQueuedPromptAfterTurn } from './prompt-queue-sender.ts'
import { actions, getState } from './store.ts'

const session = (id: string): SessionRecord => ({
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
})

const hello = (ids: string[]): ServerMessage =>
  ({ type: 'hello', version: 'v', cwdDefault: '/work', agents: [], sessions: ids.map(session) }) as ServerMessage

const turnEnd = (sessionId: string, seq: number, stopReason = 'end_turn'): ServerMessage =>
  ({ type: 'event', event: { kind: 'turn.end', sessionId, promptId: 'p', stopReason, seq, ts: seq } }) as ServerMessage

/** Let the fire-and-forget send and its fetch settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const withFetch = async (
  respond: () => Response,
  run: (calls: { url: string; body: string }[]) => Promise<void>,
): Promise<void> => {
  const previous = globalThis.fetch
  const calls: { url: string; body: string }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? '') })
    return respond()
  }) as typeof fetch
  try {
    await run(calls)
  } finally {
    globalThis.fetch = previous
  }
}

test('a normal turn end sends the parked prompt and empties the queue', async () => {
  actions.applyMessage(hello(['send-a']))
  actions.queuePrompt('send-a', '下一句')
  await withFetch(() => new Response(JSON.stringify({ promptId: 'p2' }), { status: 202 }), async (calls) => {
    sendQueuedPromptAfterTurn(turnEnd('send-a', 11))
    await settle()
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/api\/sessions\/send-a\/prompt$/)
    assert.deepEqual(JSON.parse(calls[0].body), { text: '下一句' })
  })
  assert.equal(getState().queuedPrompts['send-a'], undefined)
})

test('a failed send re-parks the prompt with the reason', async () => {
  actions.applyMessage(hello(['send-fail']))
  actions.queuePrompt('send-fail', '发不出去的一句')
  await withFetch(
    () => new Response(JSON.stringify({ error: { code: 'session_busy', message: '会话正忙' } }), { status: 409 }),
    async () => {
      sendQueuedPromptAfterTurn(turnEnd('send-fail', 12))
      await settle()
    },
  )
  assert.equal(getState().queuedPrompts['send-fail'], '发不出去的一句')
  assert.ok((getState().queueErrors['send-fail'] ?? '').length > 0)
})

test('an errored turn end does not send the parked prompt', async () => {
  actions.applyMessage(hello(['send-held']))
  actions.queuePrompt('send-held', '先别发')
  await withFetch(() => new Response('{}', { status: 202 }), async (calls) => {
    sendQueuedPromptAfterTurn(turnEnd('send-held', 13, 'error'))
    await settle()
    assert.equal(calls.length, 0)
  })
  assert.equal(getState().queuedPrompts['send-held'], '先别发')
})

test('the same turn end arriving twice sends the prompt once', async () => {
  actions.applyMessage(hello(['send-once']))
  actions.queuePrompt('send-once', '只发一次')
  await withFetch(() => new Response(JSON.stringify({ promptId: 'p' }), { status: 202 }), async (calls) => {
    sendQueuedPromptAfterTurn(turnEnd('send-once', 14))
    await settle()
    actions.queuePrompt('send-once', '只发一次')
    sendQueuedPromptAfterTurn(turnEnd('send-once', 14))
    await settle()
    assert.equal(calls.length, 1)
  })
})

test('sending a held prompt now clears the earlier queue error', async () => {
  actions.applyMessage(hello(['send-now']))
  actions.queuePrompt('send-now', '现在发')
  actions.setQueueError('send-now', '上次失败')
  await withFetch(() => new Response(JSON.stringify({ promptId: 'p' }), { status: 202 }), async () => {
    await sendQueuedPrompt('send-now', '现在发')
  })
  assert.equal(getState().queueErrors['send-now'], undefined)
  assert.equal(getState().queuedPrompts['send-now'], undefined)
})

/** A fetch that answers only when the test releases it, so a send can be caught mid-flight. */
const heldFetch = (): { release: (response: Response) => void; restore: () => void } => {
  const previous = globalThis.fetch
  let answer: (response: Response) => void = () => {}
  const pending = new Promise<Response>((resolve) => { answer = resolve })
  globalThis.fetch = (async () => pending) as typeof fetch
  return {
    release: (response) => answer(response),
    restore: () => { globalThis.fetch = previous },
  }
}

const busy = (): Response =>
  new Response(JSON.stringify({ error: { code: 'session_busy', message: '会话正忙' } }), { status: 409 })

test('a failed send does not overwrite a prompt parked while it was on its way', async () => {
  actions.applyMessage(hello(['send-race']))
  actions.queuePrompt('send-race', '先排的一句')
  const held = heldFetch()
  try {
    const sending = sendQueuedPrompt('send-race', '先排的一句')
    await settle()
    actions.queuePrompt('send-race', '后排的一句')
    held.release(busy())
    await sending
  } finally {
    held.restore()
  }
  assert.equal(getState().queuedPrompts['send-race'], '后排的一句')
  assert.equal(getState().drafts['send-race'], '先排的一句')
  assert.match(getState().queueErrors['send-race'] ?? '', /已放回输入框/)
})

test('a failed send put back into the composer keeps what the user was typing', async () => {
  actions.applyMessage(hello(['send-draft']))
  actions.queuePrompt('send-draft', '先排的一句')
  const held = heldFetch()
  try {
    const sending = sendQueuedPrompt('send-draft', '先排的一句')
    await settle()
    actions.queuePrompt('send-draft', '后排的一句')
    actions.setDraft('send-draft', '正在写的')
    held.release(busy())
    await sending
  } finally {
    held.restore()
  }
  assert.equal(getState().drafts['send-draft'], '正在写的\n\n先排的一句')
})
