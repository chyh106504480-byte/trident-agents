import assert from 'node:assert/strict'
import { it } from 'node:test'
import { TridentError } from '@trident/protocol'
import { defaultDescriptors, disabledAgentRemedy } from './agents.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { createHub } from './registry.js'
import { freshStore } from './test-support.js'

const geminiRemedy = 'gemini（Gemini CLI，按 API key 计费）默认不启用。要用 Google 的模型，请改用 agentId "agy"，model 例如 gemini-4-neon。确实要用 API key，以 TRIDENT_GEMINI_API=1 启动 hub。'
const glmRemedy = 'glm（智谱 GLM，按 API key 计费）默认不启用。确实要用，以 TRIDENT_GLM=1 启动 hub。'

it('registers each API-key adapter only for its own explicit opt-in', () => {
  const ids = (env: NodeJS.ProcessEnv) => defaultDescriptors('/tmp', env).map(({ id }) => id).sort()
  const defaults = ['agy', 'claude', 'codex', 'dsh']
  assert.deepEqual(ids({}), defaults)
  assert.deepEqual(ids({ TRIDENT_GLM: 'true', TRIDENT_GEMINI_API: '0' }), defaults)
  assert.deepEqual(ids({ TRIDENT_GLM: '1' }), [...defaults, 'glm'])
  assert.deepEqual(ids({ TRIDENT_GEMINI_API: '1' }), [...defaults, 'gemini'])
  assert.deepEqual(ids({ TRIDENT_GLM: '1', TRIDENT_GEMINI_API: '1' }), [...defaults, 'gemini', 'glm'])
})

it('gives the billing remedy only for a disabled API-key adapter', () => {
  assert.equal(disabledAgentRemedy('gemini', { TRIDENT_GLM: '1' }), geminiRemedy)
  assert.equal(disabledAgentRemedy('glm', { TRIDENT_GEMINI_API: '1' }), glmRemedy)
  assert.equal(disabledAgentRemedy('gemini', { TRIDENT_GEMINI_API: '1' }), undefined)
  assert.equal(disabledAgentRemedy('glm', { TRIDENT_GLM: '1' }), undefined)
  assert.equal(disabledAgentRemedy('agy', {}), undefined)
  assert.equal(disabledAgentRemedy('unknown', {}), undefined)
})

it('keeps a disabled agent’s running session readable and rejects new work', { timeout: 5000 }, async (t) => {
  const previous = process.env
  process.env = { ...previous }
  t.after(() => { process.env = previous })
  delete process.env.TRIDENT_GLM
  delete process.env.TRIDENT_GEMINI_API
  delete process.env.TRIDENT_ANTIGRAVITY
  const store = freshStore()
  t.after(() => store.close())
  const record = store.createSession({
    id: 'ses_gemini_restart', agentId: 'gemini', externalId: 'gemini_old',
    cwd: '/missing-trident-session-directory', title: 'older conversation', status: 'running',
    model: null, lastStopReason: null, error: null, tags: [],
  })
  const start = store.appendEvent(record.id, { kind: 'turn.start', sessionId: record.id, promptId: 'prm_old' })
  const hub = createHub({
    repoRoot: '/tmp', store, bus: createEventBus(), logger: createLogger('test', () => {}), healthRefreshMs: 0,
  })
  try {
    const geminiError = new TridentError('agent_unavailable', geminiRemedy)
    assert.equal(hub.sessions().find(({ id }) => id === record.id)?.status, 'idle')
    const history = hub.events(record.id)
    assert.deepEqual(history[0], start)
    assert.ok(history.some(event => event.kind === 'turn.end' && event.promptId === 'prm_old' && event.stopReason === 'cancelled'))
    await assert.rejects(hub.createSession('gemini', { cwd: '/tmp' }, t.signal), geminiError)
    await assert.rejects(hub.createSession('glm', { cwd: '/tmp' }, t.signal), new TridentError('agent_unavailable', glmRemedy))
    await assert.rejects(hub.health('gemini', t.signal), geminiError)
    await assert.rejects(hub.prompt(record.id, 'continue'), geminiError)
    await assert.rejects(hub.setModel(record.id, 'another-model'), geminiError)
    assert.deepEqual(hub.events(record.id), history)
    assert.throws(() => hub.adapter('unknown'), new TridentError('agent_unavailable', 'Agent unavailable: unknown'))
  } finally {
    await hub.dispose()
  }
})
