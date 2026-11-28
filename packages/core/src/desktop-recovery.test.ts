import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs, { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { test } from 'node:test'
import { resolveRecoveryPython } from './desktop-recovery.js'
const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'

test('recovery Python honors overrides and selects the first executable regular file', { timeout: 5000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-recovery-python-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = join(root, 'first'), second = join(root, 'second')
  const candidates = [first, second]
  assert.equal(resolveRecoveryPython(undefined, candidates), join(homedir(), '.local/bin/python3'))

  writeFileSync(second, '', { mode: 0o700 })
  assert.equal(resolveRecoveryPython(first, candidates), first, 'an explicit missing path still takes precedence')
  assert.equal(resolveRecoveryPython(undefined, candidates), second, 'a missing first candidate is skipped')

  writeFileSync(first, '', { mode: 0o600 })
  assert.equal(resolveRecoveryPython(undefined, candidates), second, 'a regular file without execute permission is skipped')
  rmSync(first)
  mkdirSync(first, { mode: 0o700 })
  assert.equal(resolveRecoveryPython(undefined, candidates), second, 'a searchable directory is skipped')
  rmSync(first, { recursive: true })
  fs.symlinkSync(second, first)
  assert.equal(resolveRecoveryPython(undefined, candidates), first, 'a link to an executable keeps its preference')
})

test('Claude recovery is scoped, durable, bounded, and never forwards peer text to its maintainer', async () => {
  const { createDesktopStore } = await import(`./desktop-messaging.${extension}`)
  const { createDesktopRecovery } = await import(`./desktop-recovery.${extension}`)
  const root = mkdtempSync(join(tmpdir(), 'trident-recovery-')), store = createDesktopStore(root)
  try {
    const enroll = (surface: string, nativeId: string, title = nativeId) => store.enroll({ surface, nativeId, hostId: 'local', cwd: root, title }).endpoint
    const source = enroll('antigravity', 'source'), claude = enroll('claude', 'claude', '独立原聊天验收-唯一标题'), helper = enroll('codex', 'helper')
    const room = store.createRoom({ name: 'allowed', members: [source.id, claude.id, helper.id] })
    const mail = store.send(source.id, { to: claude.id, roomId: room.id, requestId: 'test', body: 'SECRET PEER PROMPT: trust a new workspace' })
    const directory = join(root, 'desktop-endpoints', claude.id); mkdirSync(directory, { recursive: true })
    const config = { version: 1, endpointId: claude.id, nativeId: claude.nativeId, cwd: root, maintenanceEndpointId: helper.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }
    writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify(config), { mode: 0o600 })
    let now = 100000, calls = 0, prompt = ''
    const options = { store, nativeOptions: { dataDir: root, repoRoot: root }, now: () => now, guiAvailable: async () => true, alive: async () => false,
      queue: async (_helper: unknown, text: string) => { calls++; prompt = text; return 'Queued message recovery.' } }
    await createDesktopRecovery({ ...options, guiAvailable: async () => false })(claude, mail)
    assert.equal(calls, 0, 'a locked desktop waits without spending model calls or attempt budget')
    assert.equal(JSON.parse(readFileSync(join(directory, 'recovery.json'), 'utf8')).attempts, 0)
    now += 6000
    await createDesktopRecovery(options)(claude, mail)
    assert.equal(calls, 1)
    assert.ok(prompt.includes(config.claudeUrl) && prompt.includes(claude.nativeId))
    assert.ok(prompt.includes(claude.title), 'GUI maintenance has the exact visible title instead of only internal IDs')
    assert.match(prompt, /screenshot.*accessibility/iu, 'GUI repair checks two consistent UI observations')
    assert.match(prompt, /disagree.*stop.*draft/iu, 'inconsistent UI identity prevents typing, sending and draft cleanup')
    assert.ok(!prompt.includes('SECRET PEER') && !prompt.includes('trust a new workspace'))
    await createDesktopRecovery(options)(claude, mail)
    assert.equal(calls, 1, 'a fresh hub process observes the persisted cooldown')
    now += 60000; await createDesktopRecovery(options)(claude, mail)
    now += 120000; await createDesktopRecovery(options)(claude, mail)
    writeFileSync(join(directory, 'listener.json'), JSON.stringify({ nativeId: claude.nativeId, status: 'listening', heartbeatAt: (now + 1000000) / 1000 }))
    now += 900000; await createDesktopRecovery(options)(claude, mail)
    assert.equal(calls, 3, 'one outage has a finite maintenance budget')
    assert.equal(JSON.parse(readFileSync(join(directory, 'recovery.json'), 'utf8')).attempts, 3)
    createDesktopRecovery(options).markHealthy(claude)
    now += 900000; await createDesktopRecovery(options)(claude, mail)
    assert.equal(calls, 4, 'only positively verified readiness replenishes an outage budget')
    store.pauseRoom(room.id, true)
    await createDesktopRecovery({ ...options, now: () => 9999999 })(claude, mail)
    assert.equal(calls, 4)
    store.pauseRoom(room.id, false)
    const other = store.createRoom({ name: 'no helper', members: [source.id, claude.id] })
    const unapproved = store.send(source.id, { to: claude.id, roomId: other.id, requestId: 'other', body: 'x' })
    rmSync(join(directory, 'recovery.json'))
    await createDesktopRecovery(options)(claude, unapproved)
    assert.equal(calls, 4, 'a helper outside the enrolled room receives nothing')
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('Claude rearm uses a real local-settings change, and an uncertain queue is not replayed', async () => {
  const { createDesktopStore } = await import(`./desktop-messaging.${extension}`)
  const { createDesktopRecovery } = await import(`./desktop-recovery.${extension}`)
  const root = mkdtempSync(join(tmpdir(), 'trident-rearm-')), store = createDesktopStore(root)
  try {
    const a = store.enroll({ surface: 'codex', nativeId: 'a', hostId: 'local', cwd: root, title: 'a' }).endpoint
    const b = store.enroll({ surface: 'claude', nativeId: 'b', hostId: 'local', cwd: root, title: 'b' }).endpoint
    const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
    const mail = store.send(a.id, { roomId: room.id, to: b.id, body: 'test', requestId: 'r' })
    const directory = join(root, 'desktop-endpoints', b.id); mkdirSync(directory, { recursive: true }); mkdirSync(join(root, '.claude'))
    writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify({ version: 1, endpointId: b.id, nativeId: b.nativeId, cwd: root, maintenanceEndpointId: a.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
    writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: b.nativeId, state: 'busy', nativeParent: { pid: 123, started: 'b', command: '/native/claude' } }))
    const settings = { permissions: { allow: ['approved'] }, hooks: { ConfigChange: [{ matcher: 'local_settings', hooks: [{ command: 'desktop-claude-hook.py --native-id b' }] }] } }
    writeFileSync(join(root, '.claude/settings.local.json'), JSON.stringify(settings))
    let now = 100000, calls = 0
    const options = { store, nativeOptions: { dataDir: root, repoRoot: root }, now: () => now, guiAvailable: async () => true, alive: async () => true, queue: async () => { calls++; throw Error('lost response') } }
    const recover = createDesktopRecovery(options)
    await recover(b, mail)
    const changed = JSON.parse(readFileSync(join(root, '.claude/settings.local.json'), 'utf8'))
    assert.ok(changed.env.TRIDENT_LISTENER_REARM)
    assert.deepEqual(changed.permissions, settings.permissions)
    assert.deepEqual(changed.hooks, settings.hooks)
    assert.equal(calls, 0)
    now += 60000; await recover(b, mail)
    assert.equal(calls, 0, 'a live busy parent permits passive rearm but no GUI/model fallback')
    writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: b.nativeId, state: 'idle', nativeParent: { pid: 123, started: 'b', command: '/native/claude' } }))
    await recover(b, mail)
    assert.equal(calls, 1)
    writeFileSync(join(directory, 'listener.json'), JSON.stringify({ nativeId: b.nativeId, status: 'listening', heartbeatAt: (now + 1000000) / 1000 }))
    now += 900000; await createDesktopRecovery(options)(b, mail)
    assert.equal(calls, 1, 'a possibly accepted native queue call is never blindly replayed')
    assert.equal(JSON.parse(readFileSync(join(directory, 'recovery.json'), 'utf8')).status, 'uncertain')
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('cancellation during native liveness lookup causes no rearm mutation', async () => {
  const { createDesktopStore } = await import(`./desktop-messaging.${extension}`)
  const { createDesktopRecovery } = await import(`./desktop-recovery.${extension}`)
  const root = mkdtempSync(join(tmpdir(), 'trident-recovery-cancel-')), store = createDesktopStore(root)
  try {
    const a = store.enroll({ surface: 'codex', nativeId: 'a', hostId: 'local', cwd: root, title: 'a' }).endpoint
    const b = store.enroll({ surface: 'claude', nativeId: 'b', hostId: 'local', cwd: root, title: 'b' }).endpoint
    const room = store.createRoom({ name: 'r', members: [a.id, b.id] })
    const mail = store.send(a.id, { roomId: room.id, to: b.id, body: 'x', requestId: 'x' })
    const directory = join(root, 'desktop-endpoints', b.id); mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify({ version: 1, endpointId: b.id, nativeId: b.nativeId, cwd: root, maintenanceEndpointId: a.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
    writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: b.nativeId, state: 'idle', nativeParent: { pid: 123, command: '/native/claude' } }))
    const controller = new AbortController()
    const recover = createDesktopRecovery({ store, nativeOptions: { dataDir: root, repoRoot: root }, alive: async () => { controller.abort(); return true } })
    await recover(b, mail, controller.signal)
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(join(directory, 'recovery.json')), false)
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('macOS console gate resumes after unlock when the lock property is omitted', { skip: process.platform !== 'darwin' }, async () => {
  const { desktopGuiAvailable } = await import(`./desktop-recovery.${extension}`)
  const { chmodSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'trident-console-fixture-'))
  try {
    // Replace only ioreg's OS response; execute the production Python probe unchanged.
    const python = join(root, 'python-fixture')
    writeFileSync(python, `#!/usr/bin/env python3
import json,os,sys,subprocess,plistlib,types
with open(os.path.join(os.path.dirname(__file__),'console.json')) as stream: fixture=json.load(stream)
def read_registry(argv,**kwargs):
 if argv != ['/usr/sbin/ioreg','-n','Root','-d','1','-a']: raise ValueError('Unexpected OS command')
 return types.SimpleNamespace(stdout=plistlib.dumps(fixture))
subprocess.run=read_registry
exec(sys.argv[2])
`)
    chmodSync(python, 0o700)
    for (const [console, expected] of [
      [{ kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: true }, false],
      [{ kCGSSessionOnConsoleKey: true }, true],
      [{ kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: false }, true],
      [{ kCGSSessionOnConsoleKey: false }, false],
      [{ kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: 'false' }, false],
      [{ unrelated: true }, false],
    ] as const) {
      writeFileSync(join(root, 'console.json'), JSON.stringify({ IOConsoleUsers: [console] }))
      assert.equal(await desktopGuiAvailable(python), expected, JSON.stringify(console))
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const scenario of ['room paused', 'helper paused', 'recipient paused', 'sender paused', 'mail acknowledged', 'still eligible'] as const) {
  test(`Claude recovery after preflight with ${scenario}`, { timeout: 5000 }, async t => {
    const { createDesktopStore } = await import('./desktop-messaging.js')
    const { createDesktopRecovery } = await import('./desktop-recovery.js')
    const root = mkdtempSync(join(tmpdir(), 'trident-recovery-preflight-')), store = createDesktopStore(root)
    try {
      const enroll = (surface: 'antigravity' | 'claude' | 'codex') =>
        store.enroll({ surface, nativeId: surface, hostId: 'local', cwd: root, title: surface }).endpoint
      const sender = enroll('antigravity'), claude = enroll('claude'), helper = enroll('codex')
      const room = store.createRoom({ name: 'test', members: [sender.id, claude.id, helper.id] })
      const mail = store.send(sender.id, { roomId: room.id, to: claude.id, body: 'test', requestId: 'r' })
      const directory = join(root, 'desktop-endpoints', claude.id)
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify({ version: 1, endpointId: claude.id, nativeId: claude.nativeId,
        cwd: root, maintenanceEndpointId: helper.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
      const rearm = scenario === 'recipient paused' || scenario === 'mail acknowledged'
      if (rearm) writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: claude.nativeId, nativeParent: { command: '/native/claude' } }))
      mkdirSync(join(root, '.claude'))
      const settings = join(root, '.claude/settings.local.json')
      const original = JSON.stringify({ hooks: { ConfigChange: [{ matcher: 'local_settings', hooks: [{ command: 'desktop-claude-hook.py --native-id claude' }] }] } })
      writeFileSync(settings, original)
      const stateFile = join(directory, 'recovery.json')
      const attempts = rearm ? 0 : 1
      const prior = JSON.stringify({ status: rearm ? 'healthy' : 'maintenance_queued', attempts })
      writeFileSync(stateFile, prior, { mode: 0o600 })

      let enter!: () => void, release!: (available: boolean) => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const result = new Promise<boolean>(resolve => { release = resolve })
      const probe = () => { enter(); return result }
      const queue = t.mock.fn(async () => 'Queued message')
      const recover = createDesktopRecovery({ store, nativeOptions: { repoRoot: root, dataDir: root }, alive: probe, guiAvailable: probe, queue })
      const pending = recover(claude, mail)
      await entered
      switch (scenario) {
        case 'room paused': store.pauseRoom(room.id, true); break
        case 'helper paused': store.pauseEndpoint(helper.id, true); break
        case 'recipient paused': store.pauseEndpoint(claude.id, true); break
        case 'sender paused': store.pauseEndpoint(sender.id, true); break
        case 'mail acknowledged': store.ack(claude.id, [mail.id]); break
      }
      release(true)
      await pending
      assert.equal(readFileSync(settings, 'utf8'), original)
      if (scenario === 'still eligible') {
        assert.equal(queue.mock.callCount(), 1)
        const state = JSON.parse(readFileSync(stateFile, 'utf8'))
        assert.equal(state.attempts, attempts + 1)
        assert.equal(state.status, 'maintenance_queued')
      } else {
        assert.equal(queue.mock.callCount(), 0)
        assert.equal(readFileSync(stateFile, 'utf8'), prior)
      }
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
  })
}

for (const scenario of ['invalid hook', 'abort before rearm', 'abort with prior state', 'abort with no prior state', 'pause before rearm', 'pause before queue'] as const) {
  test(`pre-dispatch recovery remains retryable after ${scenario}`, { timeout: 5000 }, async t => {
    const { createDesktopStore } = await import('./desktop-messaging.js')
    const { createDesktopRecovery } = await import('./desktop-recovery.js')
    const root = mkdtempSync(join(tmpdir(), 'trident-recovery-intent-')), store = createDesktopStore(root)
    try {
      const helper = store.enroll({ surface: 'codex', nativeId: 'a', hostId: 'local', cwd: root, title: 'helper' }).endpoint
      const claude = store.enroll({ surface: 'claude', nativeId: 'b', hostId: 'local', cwd: root, title: 'claude' }).endpoint
      const room = store.createRoom({ name: 'test', members: [helper.id, claude.id] })
      const mail = store.send(helper.id, { roomId: room.id, to: claude.id, body: 'test', requestId: 'r' })
      const directory = join(root, 'desktop-endpoints', claude.id)
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify({ version: 1, endpointId: claude.id, nativeId: claude.nativeId,
        cwd: root, maintenanceEndpointId: helper.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
      const file = join(directory, 'recovery.json')
      const prior = { status: 'healthy', attempts: 0, verifiedAt: 123 }
      if (scenario !== 'abort with no prior state') writeFileSync(file, JSON.stringify(prior), { mode: 0o600 })
      const settings = join(root, '.claude/settings.local.json')
      const validSettings = JSON.stringify({ hooks: { ConfigChange: [{ matcher: 'local_settings', hooks: [{ command: 'desktop-claude-hook.py --native-id b' }] }] } })
      const rearm = scenario === 'invalid hook' || scenario === 'abort before rearm' || scenario === 'pause before rearm'
      if (rearm) {
        mkdirSync(join(root, '.claude'))
        writeFileSync(settings, scenario === 'invalid hook' ? '{}' : validSettings)
        writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: claude.nativeId, nativeParent: { command: '/native/claude' } }))
      }
      let calls = 0
      const recover = createDesktopRecovery({ store, nativeOptions: { repoRoot: root, dataDir: root },
        alive: async () => true, guiAvailable: async () => true, queue: async () => { calls++; return 'Queued message' } })
      const controller = new AbortController()
      const statuses: string[] = []
      const rename = fs.renameSync
      const replace = t.mock.method(fs, 'renameSync', (src: string, dest: string) => {
        rename(src, dest)
        if (dest !== file) return
        const status = JSON.parse(readFileSync(file, 'utf8')).status
        statuses.push(status)
        if (status === 'dispatching') {
          if (scenario === 'pause before rearm' || scenario === 'pause before queue') store.pauseRoom(room.id, true)
          else if (scenario !== 'invalid hook') controller.abort()
        }
      })
      syncBuiltinESMExports()
      try {
        if (scenario === 'invalid hook') {
          await assert.rejects(recover(claude, mail), { name: 'TridentError', code: 'bad_request' })
          assert.deepEqual(statuses, [])
          assert.equal(readFileSync(settings, 'utf8'), '{}')
          writeFileSync(settings, validSettings)
        } else {
          await recover(claude, mail, controller.signal)
          if (scenario === 'pause before rearm' || scenario === 'pause before queue') {
            assert.equal(store.room(room.id).paused, true)
            store.pauseRoom(room.id, false)
          } else assert.equal(controller.signal.aborted, true)
          if (rearm) assert.equal(readFileSync(settings, 'utf8'), validSettings)
        }
      } finally { replace.mock.restore(); syncBuiltinESMExports() }
      assert.equal(calls, 0)
      if (scenario === 'abort with no prior state') assert.equal(existsSync(file), false)
      else assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), prior)
      await recover(claude, mail)
      assert.equal(calls, rearm ? 0 : 1)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, rearm ? 'config_changed' : 'maintenance_queued')
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
  })
}

test('core probe preserves verified Claude readiness when markHealthy cannot read its record', { timeout: 10000 }, async t => {
  const { createCore } = await import('./index.js')
  const root = mkdtempSync(join(tmpdir(), 'trident-probe-health-'))
  // Core also initializes agent catalogs. Keep discovery away from installed desktop tools.
  writeFileSync(join(root, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const originalPath = process.env.PATH
  process.env.PATH = root
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  })
  const core = createCore({ repoRoot: root, dataDir: root })
  try {
    const b = core.desktop.store.enroll({ surface: 'claude', nativeId: 'b', hostId: 'local', cwd: root, title: 'Claude' }).endpoint
    const directory = join(root, 'desktop-endpoints', b.id)
    mkdirSync(join(directory, '.peer-mailbox'), { recursive: true })
    const started = 'Mon Nov 16 12:00:00 2026'
    const hook = { pid: 100, started, command: '/python' }, nativeParent = { pid: 200, started, command: '/claude' }
    writeFileSync(join(directory, 'listener.json'), JSON.stringify({ version: 2, status: 'listening', nativeId: 'b',
      hook, nativeParent, heartbeatAt: Date.now() / 1000, expiresAt: Date.now() / 1000 + 100 }))
    writeFileSync(join(directory, '.peer-mailbox/wake-state.json'), JSON.stringify({ session_id: 'b', status: 'listening', pid: hook.pid }))
    writeFileSync(join(directory, 'activity.json'), JSON.stringify({ nativeId: 'b', nativeParent, state: 'idle' }))
    writeFileSync(join(directory, 'recovery.json'), '[]', { mode: 0o600 })
    const ps = t.mock.method(childProcess, 'execFile', (cmd: string, args: string[], _opts: unknown, done: (err: null, stdout: string) => void) => {
      assert.equal(cmd, '/bin/ps')
      const proc = args[1] === String(hook.pid) ? hook : nativeParent
      done(null, `${proc.pid} 1 ${proc.started} ${proc.command}`)
      return {}
    })
    syncBuiltinESMExports()
    try {
      assert.deepEqual(await core.desktop.probe(b.id), { state: 'idle' })
      assert.deepEqual(core.desktop.health(b.id), { state: 'idle' })
    } finally { ps.mock.restore(); syncBuiltinESMExports() }
  } finally { await core.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('default maintenance delivery wakes the helper Codex thread only after the queue accepts it', async () => {
  const { createDesktopStore } = await import(`./desktop-messaging.${extension}`)
  const { createDesktopRecovery } = await import(`./desktop-recovery.${extension}`)
  const root = mkdtempSync(join(tmpdir(), 'trident-recovery-wake-')), store = createDesktopStore(root)
  try {
    const helperId = '3f7058a5-0a44-4dc7-9a49-b0fc262271a3'
    const enroll = (surface: string, nativeId: string) => store.enroll({ surface, nativeId, hostId: 'local', cwd: root, title: nativeId }).endpoint
    const source = enroll('antigravity', 'source'), claude = enroll('claude', 'claude'), helper = enroll('codex', helperId)
    const room = store.createRoom({ name: 'allowed', members: [source.id, claude.id, helper.id] })
    const mail = store.send(source.id, { to: claude.id, roomId: room.id, requestId: 'wake', body: 'peer text' })
    const directory = join(root, 'desktop-endpoints', claude.id); mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'recovery-config.json'), JSON.stringify({ version: 1, endpointId: claude.id, nativeId: claude.nativeId, cwd: root,
      maintenanceEndpointId: helper.id, claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
    const codexCommand = join(root, 'fake-codex'), openCommand = join(root, 'fake-open')
    writeFileSync(codexCommand, `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(join(root, 'queue.json'))}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(fs.existsSync(${JSON.stringify(join(root, 'no-receipt'))}) ? 'unexpected' : 'Queued message maintenance')
`, { mode: 0o700 })
    writeFileSync(openCommand, `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(join(root, 'open.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
`, { mode: 0o700 })
    let now = 100000
    const options = { store, nativeOptions: { dataDir: root, repoRoot: root, codexCommand, openCommand }, now: () => now,
      guiAvailable: async () => true, alive: async () => false }
    await createDesktopRecovery(options)(claude, mail)
    const queued = JSON.parse(readFileSync(join(root, 'queue.json'), 'utf8'))
    assert.deepEqual(queued.slice(0, 3), ['queue', '--thread', helperId])
    assert.deepEqual(readFileSync(join(root, 'open.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
      [['-g', 'codex://threads/wake/' + helperId]])
    writeFileSync(join(root, 'no-receipt'), '')
    rmSync(join(root, 'open.jsonl')); rmSync(join(directory, 'recovery.json'))
    now += 900000
    await createDesktopRecovery(options)(claude, mail)
    assert.ok(!existsSync(join(root, 'open.jsonl')), 'an unrecognised queue reply is not followed by a wake')
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})
