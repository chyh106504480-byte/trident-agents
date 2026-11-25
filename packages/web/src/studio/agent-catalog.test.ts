import assert from 'node:assert/strict'
import test from 'node:test'
import type { EffortOption, ModelOption, SessionRecord } from '@trident/protocol'
import type { AgentRow, ServerMessage } from '../api.js'
import { actions, getState } from '../store.js'
import { createAgentCatalogRefresh } from './agent-catalog.js'
import { effortChoices, effortSlots } from './effort-stages.js'

const models: ModelOption[] = [
  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { value: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
]
const efforts: EffortOption[] = [
  { value: 'low', name: 'Low', models: models.slice(0, 5).map((model) => model.value) },
  { value: 'medium', name: 'Medium', models: models.map((model) => model.value) },
  { value: 'high', name: 'High', models: models.slice(0, 5).map((model) => model.value) },
  { value: 'xhigh', name: 'XHigh', models: ['gemini-4-hydrogen'] },
]
const oldModels = models.flatMap((model, index) => {
  const levels = index === 5 ? ['medium'] : index === 1 ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high']
  return levels.map((level) => ({ value: `${model.value}-${level}`, name: `${model.name} (${level})` }))
})
const legacyAgent: AgentRow = {
  descriptor: { id: 'agy', kind: 'antigravity', label: 'Antigravity', blurb: '', transport: 'antigravity-exec', command: 'agy', args: [], enabled: true },
  health: null, models: oldModels, efforts: [],
}
const currentAgent: AgentRow = { ...legacyAgent, models, efforts }
const legacySession: SessionRecord = {
  id: 'legacy', agentId: 'agy', externalId: 'agy_legacy', cwd: '/work', title: '旧会话',
  status: 'idle', model: 'claude-opus-5-5-high', effort: null, createdAt: 1, updatedAt: 1,
  lastStopReason: null, error: null, tags: [],
}
const hello = (sessions = [legacySession], agents = [legacyAgent]): void => {
  actions.applyMessage({ type: 'hello', version: 'v', cwdDefault: '/work', agents, sessions })
  actions.setConnection('open')
}
const updated = (patch: Partial<SessionRecord>, sessionId = 'legacy'): ServerMessage => ({
  type: 'event', event: { kind: 'session.updated', sessionId, patch, seq: 2, ts: 2 },
})
const withFetch = async (respond: typeof fetch, run: () => Promise<void>): Promise<void> => {
  const previous = globalThis.fetch
  globalThis.fetch = respond
  try { await run() } finally { globalThis.fetch = previous }
}

test('a live agy model update replaces the old 17-model snapshot and exposes its effort slider without reconnecting', async () => {
  hello()
  assert.equal(getState().agents[0].models?.length, 17)
  assert.equal(effortSlots(effortChoices(getState().agents[0].efforts, legacySession.model)).length, 0)
  let calls = 0
  await withFetch(async (input, init) => {
    calls++
    assert.match(String(input), /\/api\/agents$/)
    assert.ok(init?.signal instanceof AbortSignal)
    return new Response(JSON.stringify([currentAgent]))
  }, async () => {
    const refresh = createAgentCatalogRefresh()
    const message = updated({ model: 'claude-opus-5-5', effort: 'high' })
    actions.applyMessage(message)
    await refresh.afterMessage(message)
  })
  assert.equal(calls, 1)
  assert.equal(getState().connection, 'open')
  assert.equal(getState().sessions.length, 1)
  const row = getState().agents[0]
  assert.deepEqual(row.models, models)
  assert.deepEqual(row.efforts, efforts)
  assert.deepEqual(effortChoices(row.efforts, getState().sessions[0].model).map((effort) => effort.value), ['low', 'medium', 'high'])
  assert.equal(effortSlots(effortChoices(row.efforts, getState().sessions[0].model)).length, 4)
  assert.deepEqual(effortChoices(row.efforts, 'gemini-4-hydrogen').map((effort) => effort.value), ['low', 'medium', 'high', 'xhigh'])
})

test('restoring an agy session without a selected model refreshes its catalog when the turn starts', async () => {
  hello([{ ...legacySession, model: null }])
  let calls = 0
  await withFetch(async () => {
    calls++
    return new Response(JSON.stringify([currentAgent]))
  }, async () => {
    const refresh = createAgentCatalogRefresh()
    const message = updated({ status: 'running' })
    actions.applyMessage(message)
    await refresh.afterMessage(message)
  })
  assert.equal(calls, 1)
  assert.deepEqual(getState().agents[0].models, models)
  assert.deepEqual(getState().agents[0].efforts, efforts)
})

test('unrelated frames, other agents and unknown sessions do not refresh catalogs', async () => {
  hello([legacySession, { ...legacySession, id: 'other', agentId: 'codex' }], [legacyAgent, {
    ...currentAgent, descriptor: { ...legacyAgent.descriptor, id: 'codex', kind: 'codex', transport: 'codex-exec' },
  }])
  let calls = 0
  await withFetch(async () => {
    calls++
    return new Response('[]')
  }, async () => {
    const refresh = createAgentCatalogRefresh()
    for (const message of [
      { type: 'pong' },
      { type: 'event', event: { kind: 'message.delta', sessionId: 'legacy', role: 'assistant', text: 'hello', seq: 3, ts: 3 } },
      updated({ title: '新标题' }),
      updated({ status: 'idle' }),
      updated({ model: 'gpt-6.1-sol' }, 'other'),
      updated({ model: 'claude-opus-5-5' }, 'unknown'),
    ] satisfies ServerMessage[]) {
      actions.applyMessage(message)
      await refresh.afterMessage(message)
    }
  })
  assert.equal(calls, 0)
})

test('a resume during the initial catalog request queues a fresh snapshot after the old one finishes', async () => {
  hello()
  let release: (response: Response) => void = () => {}
  const firstResponse = new Promise<Response>((resolve) => { release = resolve })
  let calls = 0
  await withFetch(async () => {
    calls++
    return calls === 1 ? firstResponse : new Response(JSON.stringify([currentAgent]))
  }, async () => {
    const refresh = createAgentCatalogRefresh()
    const initial = refresh.refresh()
    const message = updated({ model: 'claude-opus-5-5', effort: 'high' })
    actions.applyMessage(message)
    const resumed = refresh.afterMessage(message)
    const repeated = refresh.afterMessage(message)
    assert.equal(calls, 1)
    release(new Response(JSON.stringify([legacyAgent])))
    await Promise.all([initial, resumed, repeated])
    assert.equal(calls, 2)
    assert.deepEqual(getState().agents[0].models, models)
    assert.deepEqual(getState().agents[0].efforts, efforts)
  })
})

test('a failed catalog refresh preserves the page and a later effort update retries', async () => {
  hello()
  let calls = 0
  await withFetch(async () => {
    calls++
    return calls === 1
      ? new Response(JSON.stringify({ error: { code: 'internal', message: '暂时不可用' } }), { status: 503 })
      : new Response(JSON.stringify([currentAgent]))
  }, async () => {
    const refresh = createAgentCatalogRefresh()
    const model = updated({ model: 'claude-opus-5-5', effort: 'high' })
    actions.applyMessage(model)
    await refresh.afterMessage(model)
    assert.deepEqual(getState().agents[0].models, oldModels)
    const effort = updated({ effort: 'low' })
    actions.applyMessage(effort)
    await refresh.afterMessage(effort)
    assert.deepEqual(getState().agents[0].models, models)
    assert.deepEqual(getState().agents[0].efforts, efforts)
  })
  assert.equal(calls, 2)
})

test('a restored unavailable catalog clears the old model choices on the connected page', async () => {
  hello()
  await withFetch(async () => new Response(JSON.stringify([{ ...legacyAgent, models: null, efforts: null }])), async () => {
    const refresh = createAgentCatalogRefresh()
    const message = updated({ model: 'claude-opus-5-5-high', effort: null })
    actions.applyMessage(message)
    await refresh.afterMessage(message)
  })
  assert.equal(getState().agents[0].models, null)
  assert.equal(getState().agents[0].efforts, null)
})
