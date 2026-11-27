import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { test } from 'node:test'
import { TridentError } from '@trident/protocol'
import { createBridgeServer } from './bin.js'
import { createDesktopIdentityCheck } from './desktop-identity.js'
import { HubClient } from './client.js'

const selfPath = '/api/desktop/self'
const endpoint = { id: 'self', surface: 'claude', nativeId: 'original', cwd: '/workspace' }
const testKey = 'synthetic-endpoint-secret'

test('desktop MCP advertises only scoped communication and cannot impersonate another endpoint', { timeout: 5_000 }, async () => {
  const calls: unknown[][] = []
  const hub = { request: async (...args: unknown[]) => {
    calls.push(args)
    return args[1] === selfPath ? { ...endpoint, surface: 'codex' } : { ok: true }
  } } as unknown as HubClient
  const desktop = createDesktopIdentityCheck(hub, '/endpoint/binding.json', { endpointId: 'self' }, {
    readActivity: async () => undefined, inspectProcess: async () => assert.fail('no hook record'),
  })
  const server = createBridgeServer({ hub, leadTaskId: null, desktop })
  const client = new Client({ name: 'desktop-test', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(right), client.connect(left)])
  try {
    const listed = await client.listTools()
    const names = listed.tools.map(tool => tool.name)
    assert.ok(names.includes('trident_chat_send'))
    assert.ok(names.includes('trident_chat_ack'))
    assert.ok(!names.includes('trident_task_assign') && !names.includes('trident_new_session'))
    const sendTool = listed.tools.find(tool => tool.name === 'trident_chat_send')!
    assert.ok(!Object.hasOwn(sendTool.inputSchema.properties ?? {}, 'from'))
    await client.callTool({ name: 'trident_chat_send', arguments: { roomId: 'room', to: 'recipient', body: 'hello', requestId: 'stable' } })
    assert.deepEqual(calls[0]?.slice(0, 2), ['GET', selfPath])
    assert.deepEqual(calls[1]?.slice(0, 3), ['POST', '/api/desktop/send', { roomId: 'room', to: 'recipient', body: 'hello', requestId: 'stable' }])
  } finally { await Promise.all([client.close(), server.close()]) }
})

test('registered stdio inbox tool forwards the REST pagination header in a second text block', async () => {
  const messages = [{ id: 'mail-fixture' }]
  let more = 'true', surface = 'claude'
  const hub = { request: async (method: string, path: string) => {
    assert.equal(method, 'GET')
    assert.equal(path, '/api/desktop/inbox?view=stdio')
    return { messages, surface, headers: { 'X-Trident-Inbox-More': more } }
  } } as unknown as HubClient
  const server = createBridgeServer({ hub, leadTaskId: null, desktop: async () => {} })
  const client = new Client({ name: 'stdio-page-test', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(right), client.connect(left)])
  try {
    for (surface of ['claude', 'codex', 'antigravity']) {
      for (more of ['true', 'false']) {
        const reply = await client.callTool({ name: 'trident_chat_inbox', arguments: {} })
        assert.ok(!reply.isError)
        const expected = [{ type: 'text', text: JSON.stringify(messages, null, 2) }]
        if (more === 'true') expected.push({ type: 'text', text: surface === 'claude'
          ? '还有更多消息。请在本轮再次读取收件箱，获取下一页。' : '还有更多消息。处理并 ACK 本批后，请再次读取收件箱。' })
        assert.deepEqual(reply.content, expected)
      }
    }
  } finally { await Promise.all([client.close(), server.close()]) }
})

const tools = [
  { name: 'trident_chat_inbox', arguments: {} },
  { name: 'trident_chat_ack', arguments: { ids: ['message'] } },
  { name: 'trident_chat_send', arguments: { roomId: 'room', to: 'recipient', body: 'hello', requestId: 'stable' } },
  { name: 'trident_chat_members', arguments: {} },
  { name: 'trident_chat_rooms', arguments: {} },
  { name: 'trident_chat_status', arguments: { messageId: 'message' } },
]
const parent = { pid: process.ppid, started: 'Thu Nov 5 10:20:30 2026', command: '/Applications/Claude Code/claude' }
const record = (nativeParent = parent, nativeId = 'original', state = 'idle') => JSON.stringify({ nativeId, state, nativeParent })
const ps = (pid = parent.pid, ppid = 1, command = parent.command) => `  ${pid}  ${ppid} Thu Nov  5 10:20:30 2026 ${command}\n`

async function identityFixture(surfaceHint: string) {
  const scenario = {
    activity: record() as string | undefined,
    ps: (_pid: number) => ps(),
    self: () => endpoint,
  }
  const calls: string[] = []
  const hub = { request: async (method: string, path: string) => {
    calls.push(path)
    if (path === '/api/desktop/inbox?view=stdio') return { messages: [], surface: endpoint.surface, headers: { 'X-Trident-Inbox-More': 'false' } }
    if (path !== selfPath) return { ok: true }
    assert.equal(method, 'GET')
    return scenario.self()
  } } as unknown as HubClient
  const binding = { endpointId: 'self', endpoint: { ...endpoint, surface: surfaceHint }, key: testKey }
  const desktop = createDesktopIdentityCheck(hub, '/endpoint/binding.json', binding, {
    readActivity: async path => {
      assert.equal(path, '/endpoint/activity.json')
      return scenario.activity
    },
    inspectProcess: async pid => scenario.ps(pid),
  })
  const server = createBridgeServer({ hub, leadTaskId: null, desktop })
  const client = new Client({ name: 'claude-identity-test', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(right), client.connect(left)])
  assert.equal(calls.length, 0)
  return {
    scenario,
    async denied(label: string, discovery: 'none' | 'first' | 'each' = 'none', message = /不是已登记的原会话.*Hook 刷新/u) {
      for (const tool of tools) {
        const before: number = calls.length
        const reply = await client.callTool(tool)
        assert.equal(reply.isError, true, label)
        const content = JSON.stringify(reply.content)
        assert.match(content, message, label)
        assert.ok(!content.includes(testKey), label)
        const confirms = discovery === 'each' || (discovery === 'first' && tool === tools[0])
        assert.deepEqual(calls.slice(before), confirms ? [selfPath] : [], label)
      }
    },
    async allowed(expectDiscovery: boolean) {
      const before: number = calls.length
      for (const tool of tools) {
        const reply = await client.callTool(tool)
        assert.ok(!reply.isError, tool.name)
        assert.ok(!JSON.stringify(reply.content).includes(testKey))
      }
      const routes = ['/inbox?view=stdio', '/ack', '/send', '/endpoints', '/rooms', '/messages/message']
      assert.deepEqual(calls.slice(before), [...(expectDiscovery ? [selfPath] : []), ...routes.map(path => '/api/desktop' + path)])
    },
    close: () => Promise.all([client.close(), server.close()]),
  }
}

test('Claude desktop tools check the current hook and nearest Claude ancestor before every hub request', { timeout: 5_000 }, async () => {
  const { scenario, denied, allowed, close } = await identityFixture('claude')
  try {
    scenario.activity = undefined
    await denied('MCP started before the hook')
    for (const [label, data, output] of [
      ['damaged JSON', '{' + testKey, ps()],
      ['missing native parent', '{}', ps()],
      ['another native session', record(parent, 'other-thread'), ps()],
      ['another parent PID', record({ ...parent, pid: parent.pid + 1 }), ps()],
      ['recycled PID', record({ ...parent, started: 'Wed Nov 4 10:20:30 2026' }), ps()],
      ['recorded and live command differ', record(), ps(parent.pid, 1, '/other/claude')],
      ['parent is not Claude', record({ ...parent, command: '/bin/sh' }), ps(parent.pid, 1, '/bin/sh')],
      ['empty ps output', record(), ''],
      ['offline', record(parent, 'original', 'offline'), ps()],
    ]) {
      scenario.activity = data
      scenario.ps = () => output
      await denied(label)
    }
    scenario.activity = record()
    scenario.ps = () => { throw Object.assign(new Error(testKey), { code: 'ETIMEDOUT' }) }
    await denied('ps timed out')

    const ancestor = { ...parent, pid: parent.pid + 11 }
    scenario.activity = record(ancestor)
    scenario.ps = pid => pid === ancestor.pid ? ps(pid) : ps(pid, pid + 1, '/bin/launcher')
    await allowed(true)
    await allowed(false)
    scenario.activity = record(ancestor, 'original', 'offline')
    await denied('session ended after successful confirmation')
    scenario.activity = record(ancestor)
    scenario.ps = pid => ps(pid, pid + 1)
    await denied('a nearer Claude shadows the recorded ancestor')
    scenario.activity = record({ ...ancestor, pid: ancestor.pid + 1 })
    scenario.ps = pid => pid > ancestor.pid ? ps(pid) : ps(pid, pid + 1, '/bin/launcher')
    await denied('Claude is outside the 12-ancestor window')
  } finally { await close() }
})

test('all desktop tools require capability confirmation and retry discovery after an outage', { timeout: 5_000 }, async () => {
  const { scenario, denied, allowed, close } = await identityFixture('codex')
  try {
    scenario.activity = record(parent, 'original', 'offline')
    await denied('activity is checked even with a non-Claude snapshot')
    scenario.activity = record()
    scenario.self = () => ({ ...endpoint, id: 'actual-key-owner' })
    await denied('binding points at a different room member', 'each')
    scenario.self = () => ({ ...endpoint, surface: 'unknown' })
    await denied('malformed self response', 'each')
    scenario.self = () => { throw new TridentError('forbidden', testKey) }
    await denied('invalid capability', 'each')
    scenario.self = () => { throw new TridentError('agent_unavailable', testKey) }
    await denied('hub unavailable', 'each', /Hub 暂时不可达/u)
    scenario.self = () => endpoint
    await allowed(true)
    scenario.activity = undefined
    await denied('confirmed Claude identity requires activity despite the Codex snapshot')
  } finally { await close() }
})

test('a missing hook and a misleading snapshot cannot bypass a confirmed Claude identity', { timeout: 5_000 }, async () => {
  const { scenario, denied, allowed, close } = await identityFixture('codex')
  try {
    scenario.activity = undefined
    await denied('discovery identifies the Claude endpoint before the hook starts', 'first')
    scenario.activity = record()
    await allowed(false)
  } finally { await close() }
})

test('a cold bridge compares the native ID with the hub even if local process evidence matches', { timeout: 5_000 }, async () => {
  const { scenario, denied, close } = await identityFixture('codex')
  try {
    scenario.self = () => ({ ...endpoint, nativeId: 'different-session' })
    await denied('different native ID', 'first')
  } finally { await close() }
})
