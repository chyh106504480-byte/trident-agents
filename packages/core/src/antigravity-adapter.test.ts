import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, lstatSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { OrgSpec, StoredEvent } from '@trident/protocol'
import { defaultDescriptors, probeAgent, quotaHoldForFailure } from './agents.js'
import { ANTIGRAVITY_LOCATION_REMEDY, createAntigravityAdapter } from './antigravity-adapter.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { createHub, stallHint } from './registry.js'
import { createSessionStore } from './session-store.js'
import { createTaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import { ANTIGRAVITY_LOGIN_REMEDY, antigravityLoginFiles, antigravityLoginHome, createAntigravitySandbox, findAntigravityLogin } from './antigravity-sandbox.js'
import { groupAlive } from './process-tree.js'
import { FAKE_PROCESS_START_WAIT_MS, modelOutput, baseModels, baseEfforts, waitUntil, fixture, fakeWorktrees, taskGate } from './test-support.js'

// The production sandbox refuses other platforms; only fake processes run in this suite.
describe('Antigravity adapter', { skip: process.platform !== 'darwin' }, () => {
  it('declares the subscription employee and keeps quota recognition narrow with backoff', () => {
    const desc = defaultDescriptors('/tmp').find((entry) => entry.id === 'agy')!
    assert.equal(desc.kind, 'antigravity')
    assert.equal(desc.transport, 'antigravity-exec')
    assert.equal(desc.label, 'Antigravity')
    assert.equal(desc.acceptsImages, false)
    assert.equal(desc.command, 'agy')
    assert.deepEqual(desc.args, [])
    assert.equal(desc.defaultModel, null)
    // Opt-in only: Google's FAQ says consumer plans may not be driven by third-party apps.
    const previous = process.env.TRIDENT_ANTIGRAVITY
    try {
      delete process.env.TRIDENT_ANTIGRAVITY
      assert.equal(defaultDescriptors('/tmp').find((entry) => entry.id === 'agy')!.enabled, false)
      process.env.TRIDENT_ANTIGRAVITY = 'yes'
      assert.equal(defaultDescriptors('/tmp').find((entry) => entry.id === 'agy')!.enabled, false)
      process.env.TRIDENT_ANTIGRAVITY = '1'
      assert.equal(defaultDescriptors('/tmp').find((entry) => entry.id === 'agy')!.enabled, true)
    } finally {
      if (previous === undefined) delete process.env.TRIDENT_ANTIGRAVITY
      else process.env.TRIDENT_ANTIGRAVITY = previous
    }
    assert.match(desc.fileAccess!, /独立沙箱.*审查员仅能写专用状态目录.*可联网.*敏感目录不可读/)
    assert.match(stallHint(desc, null)!, /Google AI Pro/)
    const base = { agent: desc, taskId: 'tsk_fixture', now: 1000, localTimeZone: 'UTC' }
    for (const message of ['RESOURCE_EXHAUSTED', 'quota exhausted', 'exhausted your quota', 'exhausted your daily quota']) {
      const hold = quotaHoldForFailure({ ...base, message })!
      assert.equal(hold.kind, 'wait')
      assert.equal(hold.source, 'backoff')
      assert.equal(hold.until, 1000 + 30 * 60_000)
    }
    for (const message of ['Eligibility check failed', '429', 'rate limit', 'tool quota']) assert.equal(quotaHoldForFailure({ ...base, message }), null)
  })

  it('uses lstat only for health, prefers the Trident login file, with exact login and install remedies', async () => {
    const f = fixture()
    const priorPath = process.env.PATH
    process.env.PATH = `${f.root}${delimiter}${priorPath ?? ''}`
    const priorHome = process.env.HOME
    // A fictional host, so even an unpatched read path could never reach real credentials.
    process.env.HOME = f.root
    const [tridentToken, legacyToken] = antigravityLoginFiles()
    assert.ok(tridentToken!.startsWith(f.root))
    assert.equal(tridentToken, join(homedir(), '.trident', 'agy-login', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
    assert.equal(legacyToken, join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
    assert.equal(antigravityLoginHome(), join(homedir(), '.trident', 'agy-login'))
    // Keep the host tokens entirely untouched, including reads and metadata access.
    const originalLstat = fs.lstatSync
    type Fake = { isFile: () => boolean; isSymbolicLink: () => boolean; size: number } | null
    const fakes = new Map<string, Fake>([[tridentToken!, null], [legacyToken!, null]])
    const regular = (size: number): Fake => ({ isFile: () => true, isSymbolicLink: () => false, size })
    let looks = 0
    const patched = mock.method(fs, 'lstatSync', (file: any, ...args: any[]) => {
      if (fakes.has(file)) {
        looks++
        const fake = fakes.get(file)
        if (!fake) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return fake
      }
      return (originalLstat as any)(file, ...args)
    })
    syncBuiltinESMExports()
    try {
      const options = {
        versionTimeoutMs: FAKE_PROCESS_START_WAIT_MS,
        readText: async () => assert.fail('health read credential content'),
      }
      // A keychain-only login (agy 1.5.11+) leaves no file the sandbox can copy.
      const missing = await probeAgent(f.descriptor, undefined, options)
      assert.equal(missing.installed, true)
      assert.equal(missing.authenticated, false)
      assert.equal(missing.remedy, ANTIGRAVITY_LOGIN_REMEDY)
      assert.match(missing.remedy!, /AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~\/\.trident\/agy-login agy/)
      assert.equal(looks, 2)
      fakes.set(legacyToken!, regular(5))
      assert.equal(findAntigravityLogin(), legacyToken)
      assert.equal((await probeAgent(f.descriptor, undefined, options)).authenticated, true)
      // An empty or linked Trident file is skipped exactly as the turn copy would refuse it.
      fakes.set(tridentToken!, regular(0))
      assert.equal(findAntigravityLogin(), legacyToken)
      fakes.set(tridentToken!, { isFile: () => false, isSymbolicLink: () => true, size: 40 })
      assert.equal(findAntigravityLogin(), legacyToken)
      fakes.set(tridentToken!, regular(7))
      assert.equal(findAntigravityLogin(), tridentToken)
      fakes.set(legacyToken!, null)
      assert.equal((await probeAgent(f.descriptor, undefined, options)).authenticated, true)
      process.env.PATH = f.project
      const uninstalled = await probeAgent(f.descriptor, undefined, options)
      assert.equal(uninstalled.installed, false)
      assert.equal(uninstalled.remedy, '安装 Antigravity CLI（agy），确认 ~/.local/bin/agy 在 PATH 上')
    } finally {
      patched.mock.restore()
      syncBuiltinESMExports()
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
      if (priorHome === undefined) delete process.env.HOME
      else process.env.HOME = priorHome
      await f.dispose()
    }
  })

  it('copies the Trident login file before the pre-1.5.11 host file and follows a source switch', async () => {
    const f = fixture()
    const priorHome = process.env.HOME
    // Every default path below resolves to this fictional host, never the real one.
    process.env.HOME = f.root
    try {
      const [tridentToken, legacyToken] = antigravityLoginFiles()
      assert.ok(tridentToken!.startsWith(f.root) && legacyToken!.startsWith(f.root))
      mkdirSync(join(tridentToken!, '..'), { recursive: true })
      mkdirSync(join(legacyToken!, '..'), { recursive: true })
      writeFileSync(tridentToken!, 'fictional-trident-login')
      writeFileSync(legacyToken!, 'fictional-legacy-login')
      const prepared = async (id: string): Promise<string> => {
        const sandbox = createAntigravitySandbox({ ...f.session, id }, { codexCommand: f.codex, probeTimeoutMs: FAKE_PROCESS_START_WAIT_MS })
        const launch = await sandbox.prepare(process.env, f.agy, [])
        return readFileSync(join(launch.env.HOME!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')
      }
      assert.equal(await prepared('ses_trident'), 'fictional-trident-login')
      unlinkSync(tridentToken!)
      assert.equal(await prepared('ses_legacy'), 'fictional-legacy-login')
      // A copy agy already refreshed is newer than the Trident login that appears later,
      // yet the session must still switch to it rather than keep the other source's login.
      const sandbox = createAntigravitySandbox({ ...f.session, id: 'ses_switch' }, { codexCommand: f.codex, probeTimeoutMs: FAKE_PROCESS_START_WAIT_MS })
      const launch = await sandbox.prepare(process.env, f.agy, [])
      const copy = join(launch.env.HOME!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      assert.equal(readFileSync(copy, 'utf8'), 'fictional-legacy-login')
      writeFileSync(copy, 'refreshed-by-agy')
      const future = new Date(Date.now() + 60_000)
      utimesSync(copy, future, future)
      await sandbox.prepare(process.env, f.agy, [])
      assert.equal(readFileSync(copy, 'utf8'), 'refreshed-by-agy')
      writeFileSync(tridentToken!, 'fictional-trident-login')
      await sandbox.prepare(process.env, f.agy, [])
      assert.equal(readFileSync(copy, 'utf8'), 'fictional-trident-login')
      unlinkSync(tridentToken!)
      unlinkSync(legacyToken!)
      await assert.rejects(prepared('ses_none'), (error: any) => error.code === 'adapter_failed' && error.message === ANTIGRAVITY_LOGIN_REMEDY)
    } finally {
      if (priorHome === undefined) delete process.env.HOME
      else process.env.HOME = priorHome
      await f.dispose()
    }
  })

  it('forces file storage for models and /usage with the host HOME and only credential-free proxies', async () => {
    const f = fixture()
    const env = { HOME: f.root, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false', GOOGLE_API_KEY: 'fictional', GEMINI_API_KEY: 'fictional',
      HTTP_PROXY: 'http://proxy:80', HTTPS_PROXY: 'http://user:password@proxy:80',
      ALL_PROXY: 'socks5://proxy:1080', NO_PROXY: 'localhost', http_proxy: 'http://proxy:81',
      https_proxy: 'http://user:password@proxy:81', all_proxy: 'socks5://proxy:1081', no_proxy: '127.0.0.1' }
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
    Object.assign(process.env, env)
    try {
      assert.ok(await f.adapter.readQuotaUsage!())
      assert.deepEqual(f.adapter.advertisedModels?.(), baseModels)
      for (const type of ['models', 'usage']) {
        const launch = f.rows().find((row) => row.type === type)!
        // macOS may add its own text encoding variable when launching Node.
        const { __CF_USER_TEXT_ENCODING, ...childEnv } = launch.env
        assert.deepEqual(childEnv, {
          PATH: process.env.PATH, HOME: f.root, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
          HTTP_PROXY: env.HTTP_PROXY, ALL_PROXY: env.ALL_PROXY, NO_PROXY: env.NO_PROXY,
          http_proxy: env.http_proxy, all_proxy: env.all_proxy, no_proxy: env.no_proxy,
        }, type)
      }
      assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'false')
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await f.dispose()
    }
  })

  it('preloads split catalog after start without opening a session', async () => {
    const f = fixture()
    try {
      await f.adapter.start()
      await f.adapter.start()
      await waitUntil(() => f.adapter.advertisedModels?.()?.length === 6)
      assert.deepEqual(f.adapter.advertisedModels?.(), baseModels)
      assert.deepEqual(f.adapter.advertisedEfforts?.(), baseEfforts)
      assert.deepEqual(f.rows().map((row) => row.type), ['models'])
    } finally { await f.dispose() }
  })

  it('does not block start on a pending catalog and cancels it on stop', async () => {
    const f = fixture()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      f.setPlan({ modelsHang: true })
      const started = await Promise.race([
        f.adapter.start().then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 1000) }),
      ])
      assert.equal(started, true)
      await waitUntil(() => f.rows().some((row) => row.type === 'models'))
      assert.equal(f.adapter.advertisedModels?.(), null)
      assert.equal(f.adapter.advertisedEfforts?.(), null)
      await f.adapter.stop()
      assert.equal(f.adapter.advertisedModels?.(), null)
      assert.equal(f.adapter.advertisedEfforts?.(), null)
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { clearTimeout(timer); await f.dispose() }
  })

  it('keeps a failed background catalog unknown and retries it on the next call', async () => {
    const f = fixture()
    try {
      f.setPlan({ modelsFail: true })
      await f.adapter.start()
      const warned = (): number => f.events.filter((event) => event.kind === 'log' && event.level === 'warn').length
      await waitUntil(() => warned() === 1)
      assert.equal(f.adapter.advertisedModels?.(), null)
      assert.equal(f.adapter.advertisedEfforts?.(), null)
      assert.equal(f.events.some((event) => event.kind === 'error'), false)
      f.setPlan({})
      await f.adapter.start()
      await waitUntil(() => f.adapter.advertisedModels?.() !== null)
      assert.deepEqual(f.adapter.advertisedModels?.(), baseModels)
      assert.deepEqual(f.adapter.advertisedEfforts?.(), baseEfforts)
      assert.deepEqual(f.rows().map((row) => row.type), ['models', 'models'])
    } finally { await f.dispose() }
  })

  it('preloads models once, resumes by conversation and applies the next model', async () => {
    const f = fixture()
    try {
      assert.equal(f.adapter.advertisedModels?.(), null)
      assert.equal(f.adapter.advertisedEfforts?.(), null)
      await f.adapter.start()
      const created = await f.open()
      assert.equal(f.rows().filter((row) => row.type === 'turn').length, 0)
      assert.deepEqual(created.models, baseModels)
      assert.deepEqual(created.efforts, baseEfforts)
      assert.deepEqual(f.adapter.advertisedModels?.(), baseModels)
      assert.deepEqual(f.adapter.advertisedEfforts?.(), baseEfforts)
      assert.equal(created.model, null)
      assert.equal(created.effort, null)
      await f.adapter.setEffort(created.externalId, 'high')
      assert.equal((await f.turn(created.externalId)).stopReason, 'end_turn')
      assert.ok(f.events.some((e) => e.kind === 'session.updated' && e.patch.resumeId === 'conversation-123'))
      assert.deepEqual(f.events.find((e) => e.kind === 'usage'), { kind: 'usage', used: 7, cached: 2, max: null })
      assert.ok(f.events.some((e) => e.kind === 'message.delta' && e.text === 'PONG'))
      await f.adapter.setModel(created.externalId, 'gemini-4-hydrogen-high')
      await f.turn(created.externalId)
      const turns = f.rows().filter((row) => row.type === 'turn')
      assert.equal(turns[0]!.argv.includes('--conversation'), false)
      assert.equal(turns[0]!.argv.includes('--model'), false)
      assert.equal(turns[1]!.argv[turns[1]!.argv.indexOf('--conversation') + 1], 'conversation-123')
      assert.equal(turns[1]!.argv[turns[1]!.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-high')
      assert.equal(turns[1]!.argv.includes('--continue'), false)
      assert.ok(turns[0]!.argv.includes('--dangerously-skip-permissions'))
      assert.ok(turns[0]!.argv.includes('--disable-slash-commands'))
      assert.equal(f.rows().filter((row) => row.type === 'models').length, 1)
      assert.equal(f.logs.filter((line) => line.includes('Antigravity version:')).length, 1)
      for (const turn of turns) {
        assert.equal(turn.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true')
        assert.equal(turn.env.CODEX_HOME, undefined)
        assert.equal(turn.env.GEMINI_API_KEY, undefined)
        assert.equal(Object.keys(turn.env).some((key) => key.startsWith('GOOGLE_')), false)
        assert.equal(turn.env.HTTPS_PROXY, undefined)
        assert.equal(turn.env.NO_PROXY, 'localhost')
        assert.equal(turn.env.HOME, f.home)
        assert.deepEqual(JSON.parse(turn.settings), { useG1Credits: false })
        assert.equal(turn.configExists, false)
      }
      const launches = f.rows().filter((row) => row.type === 'sandbox')
      assert.equal(launches.length, 6)
      for (const row of launches) {
        assert.deepEqual(row.argv.slice(0, 6), ['sandbox', '-P', 'agy_worker', '-C', f.project, '--'])
        assert.match(row.config, /extends = ":read-only"/)
        assert.match(row.config, /enabled = true/)
        assert.match(row.config, /\.ssh.*= "deny"/)
        assert.match(row.config, /\.gemini.*= "deny"/)
        assert.ok(row.config.includes(`${JSON.stringify(join(homedir(), 'Library', 'Keychains'))} = "deny"`))
      }
    } finally { await f.dispose() }
  })

  it('applies model and effort changes only to later turns even before preparation yields', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      const first = f.turn(externalId)
      await f.adapter.setModel(externalId, 'gemini-4-hydrogen-high')
      await first
      const second = f.turn(externalId)
      await f.adapter.setEffort(externalId, 'low')
      await second
      await f.turn(externalId)
      const turns = f.rows().filter((row) => row.type === 'turn')
      assert.equal(turns[0]!.argv.includes('--model'), false)
      assert.equal(turns[1]!.argv[turns[1]!.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-high')
      assert.equal(turns[2]!.argv[turns[2]!.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-low')
    } finally { await f.dispose() }
  })

  it('creates base models with the effort their first turn will use', async () => {
    const f = fixture()
    try {
      for (const [model, requested, base, effort] of [
        ['claude-opus-5-5', 'medium', 'claude-opus-5-5', 'medium'],
        ['claude-opus-5-5', 'xhigh', 'claude-opus-5-5', 'high'],
        ['gemini-4-hydrogen', null, 'gemini-4-hydrogen', 'high'],
        ['gpt-oss-120b', 'high', 'gpt-oss-120b', 'medium'],
        ['gemini-3.8-flash-high', 'low', 'gemini-3.8-flash', 'high'],
      ] as const) {
        const created = await f.open({ model, effort: requested })
        assert.equal(created.model, base)
        assert.equal(created.effort, effort)
        await f.turn(created.externalId)
        const turn = f.rows().filter((row) => row.type === 'turn').at(-1)!
        assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], `${base}-${effort}`)
      }
    } finally { await f.dispose() }
  })

  it('remembers effort without a model, splits full ids and rejects unsupported effort without changing state', async () => {
    const f = fixture()
    try {
      const created = await f.open({ effort: 'low' })
      assert.equal(created.effort, null)
      await f.adapter.setEffort(created.externalId, 'xhigh')
      await f.turn(created.externalId)
      assert.equal(f.rows().find((row) => row.type === 'turn')!.argv.includes('--model'), false)
      for (const [model, expected] of [
        ['gemini-4-hydrogen', 'gemini-4-hydrogen-xhigh'],
        ['claude-opus-5-5', 'claude-opus-5-5-high'],
        ['gpt-oss-120b', 'gpt-oss-120b-medium'],
        ['gemini-3.8-flash-high', 'gemini-3.8-flash-high'],
      ]) {
        await f.adapter.setModel(created.externalId, model!)
        await assert.rejects(f.adapter.setEffort(created.externalId, 'unsupported'), { code: 'bad_request' })
        if (model !== 'gemini-4-hydrogen') {
          await assert.rejects(f.adapter.setEffort(created.externalId, 'xhigh'), { code: 'bad_request' })
        }
        await f.turn(created.externalId)
        const turn = f.rows().filter((row) => row.type === 'turn').at(-1)!
        assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], expected)
      }
      assert.deepEqual(f.events.filter((event) => event.kind === 'session.updated' && 'model' in event.patch).at(-1), {
        kind: 'session.updated', patch: { model: 'gemini-3.8-flash', effort: 'high' },
      })
      await f.adapter.setEffort(created.externalId, 'medium')
      await f.turn(created.externalId)
      const turn = f.rows().filter((row) => row.type === 'turn').at(-1)!
      assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], 'gemini-3.8-flash-medium')
    } finally { await f.dispose() }
  })

  it('keeps unmatched ids intact, deduplicates bases and never reads a model name as an effort', async () => {
    const f = fixture()
    try {
      f.setPlan({ modelsOutput: `invalid line
plain\tPlain Model
mismatch-high\tMismatch (Low)
custom-max\tCustom (Max)
custom-low\tCustom (Low)
custom-max\tCustom (Max)
custom-deep\tCustom (Deep)
custom-xhigh\tCustom (XHigh)
` })
      const created = await f.open({ model: 'plain', effort: 'high' })
      assert.deepEqual(created.models, [
        { value: 'plain', name: 'Plain Model' },
        { value: 'mismatch-high', name: 'Mismatch (Low)' },
        { value: 'custom', name: 'Custom' },
        { value: 'custom-deep', name: 'Custom (Deep)' },
      ])
      assert.deepEqual(created.efforts, [
        { value: 'low', name: 'Low', models: ['custom'] },
        { value: 'xhigh', name: 'XHigh', models: ['custom'] },
        { value: 'max', name: 'Max', models: ['custom'] },
      ])
      assert.equal(created.effort, null)
      await assert.rejects(f.adapter.setEffort(created.externalId, 'high'), { code: 'bad_request' })
      for (const model of ['plain', 'mismatch-high', 'custom-deep', 'future-model', 'future-model-high']) {
        await f.adapter.setModel(created.externalId, model)
        await f.turn(created.externalId)
        const turn = f.rows().filter((row) => row.type === 'turn').at(-1)!
        assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], model)
      }
      const custom = await f.open({ model: 'custom' })
      assert.equal(custom.effort, 'max')
      await f.turn(custom.externalId)
      const turn = f.rows().filter((row) => row.type === 'turn').at(-1)!
      assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], 'custom-max')
    } finally { await f.dispose() }
  })

  it('stops a pending model catalog process without leaking a session', async () => {
    const f = fixture()
    try {
      f.setPlan({ modelsHang: true })
      const opening = f.open()
      const rejected = assert.rejects(opening, { code: 'cancelled' })
      await waitUntil(() => f.rows().some((row) => row.type === 'models'))
      await f.adapter.stop()
      await rejected
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { await f.dispose() }
  })

  it('returns an empty model catalog after failure and refuses lead sessions', async () => {
    const f = fixture()
    try {
      f.setPlan({ modelsFail: true })
      const created = await f.open()
      assert.deepEqual(created.models, [])
      assert.deepEqual(created.efforts, [])
      assert.equal(f.adapter.advertisedModels?.(), null)
      assert.equal(f.adapter.advertisedEfforts?.(), null)
      assert.ok(f.logs.some((line) => line.includes('模型列表读取失败')))
      await assert.rejects(f.adapter.createSession({ cwd: f.project, leadTaskId: 'tsk_123456789abc' }), { code: 'not_supported' })
      await assert.rejects(f.adapter.resumeSession('stored', f.project, { access: 'read-only', hubTools: true, resumeId: null, leadTaskId: 'tsk_123456789abc' }), { code: 'not_supported' })
    } finally { await f.dispose() }
  })

  const errorStep = { event: 'step_update', step_update: { conversation_id: 'conversation-123',
    step_index: 124, state: 'DONE', step_type: 'error_message', duration_seconds: 0 } }
  const providerMessage = 'Internal error: ' + '详细信息'.repeat(150)
  const silentLocation = 'FAILED_PRECONDITION: User location is not supported for the API use.'
  const longSilentLocation = `${'x'.repeat(520)} ${silentLocation}`
  const silentQuota = `RESOURCE_EXHAUSTED: ${'x'.repeat(520)} Resets in 2h30m.`
  const silentQuotaWithLocation = `${silentQuota} ${silentLocation}`
  for (const [name, line, expected, checkQuota] of [
    ['fails a silent error step with its original event and reaps the agy group', errorStep, JSON.stringify(errorStep)],
    ['preserves the full message of a silent agy error', { event: 'error', error: { message: providerMessage } }, providerMessage],
    ['reaps agy when a failed result is never followed by exit', { event: 'result',
      result: { status: 'ERROR', error: 'Internal error' } }, 'Internal error'],
    ['explains a silent provider error and reaps the agy group', { event: 'error', error: { message: silentLocation } },
      `${silentLocation}\n${ANTIGRAVITY_LOCATION_REMEDY}`],
    ['explains a silent result error while retaining its original message', { event: 'result',
      result: { status: 'ERROR', error: longSilentLocation } }, `${longSilentLocation}\n${ANTIGRAVITY_LOCATION_REMEDY}`],
    ['uses the provider reset beyond 500 characters for a silent quota result', { event: 'result',
      result: { status: 'ERROR', error: silentQuota } }, silentQuota, true],
    ['keeps the same provider reset for a silent quota result with a location error', { event: 'result',
      result: { status: 'ERROR', error: silentQuotaWithLocation } }, `${silentQuotaWithLocation}\n${ANTIGRAVITY_LOCATION_REMEDY}`, true],
    ['disarms the error deadline when agy resumes output', errorStep, null],
    ['allows a successful result after agy resumes output following a location error',
      { ...errorStep, step_update: { ...errorStep.step_update, error_message: silentLocation } }, null],
  ] as const) {
    it(name, { timeout: 3 * FAKE_PROCESS_START_WAIT_MS }, async () => {
      const f = fixture()
      const command = join(f.root, 'agy-error-fixture')
      // Recovery sends its result well after the error deadline. Only the intervening delta can disarm it.
      const afterOutput = expected === null
        ? `/bin/sleep 0.3\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS"}}'`
        : 'exec /bin/sleep 300'
      writeFileSync(command, '#!/bin/sh\n"${0%/*}/agy" "$@" || exit $?\n[ "$1" = "-p" ] || exit 0\n' + afterOutput + '\n', { mode: 0o755 })
      const options = { descriptor: { ...f.descriptor, command },
        session: f.session, logger: createLogger('agy-test', () => {}), loginFile: f.token, codexCommand: f.codex,
        errorSilenceMs: 25, probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS }
      const adapter = createAntigravityAdapter(options)
      const guard = new AbortController()
      let emittedFailure: string | undefined
      let timeout: ReturnType<typeof setTimeout> | undefined
      adapter.on(({ event }) => {
        // Start the outer guard after launch so a slow sandbox probe cannot mask the regression.
        if (event.kind === 'session.updated' && event.patch.resumeId) timeout = setTimeout(() => guard.abort(), 3_000)
        if (event.kind === 'error') emittedFailure = event.message
      })
      try {
        const { externalId } = await adapter.createSession({ cwd: f.project })
        const progress = { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'recovered' } }
        f.setPlan({ lines: expected === null ? [line, progress] : [line] })
        const turn = adapter.prompt(externalId, [{ type: 'text', text: 'hello' }], guard.signal)
        if (expected === null) assert.equal((await turn).stopReason, 'end_turn')
        else await assert.rejects(turn, { code: 'adapter_failed', message: expected })
        if (checkQuota) {
          assert.equal(emittedFailure, expected)
          const now = 1_000
          const hold = quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_silent', message: emittedFailure!, now, localTimeZone: 'UTC' })
          assert.equal(hold?.source, 'message')
          assert.equal(hold?.until, now + 150 * 60_000)
        }
        assert.equal(groupAlive(f.rows().filter(row => row.type === 'sandbox').at(-1)!.pid), false)
      } finally {
        clearTimeout(timeout)
        await adapter.stop()
        await f.dispose()
      }
    })
  }

  it('fails ERROR results even at exit zero, encodes errors and bounds their length', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      for (const error of ['RESOURCE_EXHAUSTED', { reason: 'oops' }, 'x'.repeat(600)]) {
        const start = f.events.length
        f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error } }] })
        const expected = (typeof error === 'string' ? error : JSON.stringify(error)).slice(0, 500)
        await assert.rejects(f.turn(externalId), { code: 'adapter_failed', message: expected })
        assert.deepEqual(f.events.slice(start).filter((event) => event.kind === 'error'), [
          { kind: 'error', code: 'adapter_failed', message: expected },
        ])
      }
    } finally { await f.dispose() }
  })

  it('requires a result and zero exit, retaining the last twenty stderr lines', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      f.setPlan({ lines: [], stderr: Array.from({ length: 30 }, (_, n) => `stderr-${n}`).join('\n') + '\n' })
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed', message: /stderr-10/ })
      const error = f.events.find((e) => e.kind === 'error')
      assert.ok(error?.kind === 'error')
      assert.match(error.message, /stderr-10\n/)
      assert.doesNotMatch(error.message, /stderr-9\n/)
      f.setPlan({ exitCode: 3 })
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
    } finally { await f.dispose() }
  })

  it('parses malformed lines defensively and correlates tool lifecycle while denied_actions only warn', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      const step = { conversation_id: 'conversation-123', step_index: 2, step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/workspace/a.txt' } } }
      f.setPlan({ lines: ['not-json', null, [], { event: 'step_update', step_update: null },
        { event: 'step_update', step_update: { ...step, state: 'ACTIVE' } },
        { event: 'step_update', step_update: { ...step, state: 'DONE' } },
        { event: 'step_update', step_update: { ...step, state: 'ERROR' } },
        { event: 'result', result: { status: 'SUCCESS', denied_actions: ['shell_command'] } },
      ] })
      assert.equal((await f.turn(externalId)).stopReason, 'end_turn')
      const call = f.events.find((e) => e.kind === 'tool.call')
      assert.ok(call?.kind === 'tool.call')
      assert.equal(call.toolCallId, 'conversation-123:2')
      assert.equal(call.title, 'write_file /workspace/a.txt')
      assert.deepEqual(f.events.filter((e) => e.kind === 'tool.update').map((e) => [e.toolCallId, e.status]), [['conversation-123:2', 'completed'], ['conversation-123:2', 'failed']])
      assert.ok(f.events.some((e) => e.kind === 'log' && e.level === 'warn' && e.text.includes('shell_command')))
      assert.ok(f.events.some((e) => e.kind === 'log' && e.level === 'debug' && e.text === 'not-json'))
      assert.equal(f.events.some((e) => e.kind === 'error'), false)
    } finally { await f.dispose() }
  })

  it('rewrites settings, removes planted MCP config without following links, and refreshes credentials only when older', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      await f.turn(externalId)
      const loginDir = join(f.home, '.gemini', 'antigravity-cli')
      const login = join(loginDir, 'antigravity-oauth-token')
      assert.equal(statSync(login).mode & 0o777, 0o600)
      assert.equal(readFileSync(login, 'utf8'), 'fictional-login')
      writeFileSync(login, 'refreshed-by-agy')
      const future = new Date(Date.now() + 20_000)
      utimesSync(login, future, future)
      const originalInode = statSync(login).ino
      writeFileSync(join(loginDir, 'settings.json'), '{"useG1Credits":true}')
      const config = join(f.home, '.gemini', 'config')
      mkdirSync(config)
      writeFileSync(join(config, 'mcp_config.json'), '{"planted":true}')
      await f.turn(externalId)
      assert.equal(readFileSync(login, 'utf8'), 'refreshed-by-agy')
      assert.equal(statSync(login).ino, originalInode)
      assert.equal(readFileSync(join(loginDir, 'settings.json'), 'utf8'), '{"useG1Credits": false}')
      assert.equal(existsSync(config), false)
      const outside = join(f.root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'keep'), 'safe')
      symlinkSync(outside, config)
      writeFileSync(f.token, 'new-host-login')
      const later = new Date(Date.now() + 40_000)
      utimesSync(f.token, later, later)
      await f.turn(externalId)
      assert.equal(readFileSync(login, 'utf8'), 'new-host-login')
      assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'safe')
      assert.equal(existsSync(config), false)
      unlinkSync(login)
      await f.turn(externalId)
      assert.equal(readFileSync(login, 'utf8'), 'new-host-login')
      unlinkSync(f.token)
      symlinkSync(login, f.token)
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
      assert.equal(f.rows().filter((row) => row.type === 'turn').length, 4)
      assert.equal(JSON.stringify(f.events).includes('fictional-login'), false)
      assert.equal(f.logs.join('\n').includes('fictional-login'), false)
    } finally { await f.dispose() }
  })

  it('refuses empty/missing login and linked state directories before launching a model', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      writeFileSync(f.token, '')
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
      unlinkSync(f.token)
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
      writeFileSync(f.token, 'fictional-login')
      rmSync(f.home, { recursive: true, force: true })
      symlinkSync(f.root, f.home)
      await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { await f.dispose() }
  })

  it('uses reviewer profile after resume and preserves task-scoped state paths', async () => {
    const f = fixture('read-only')
    try {
      await f.adapter.resumeSession('restored', f.project, { access: 'read-only', hubTools: false, resumeId: 'stored-conversation', leadTaskId: null })
      await f.turn('restored')
      const turn = f.rows().find((row) => row.type === 'turn')!
      assert.equal(turn.argv[turn.argv.indexOf('--conversation') + 1], 'stored-conversation')
      const launches = f.rows().filter((row) => row.type === 'sandbox')
      assert.ok(launches.every((row) => row.argv[2] === 'agy_reviewer'))
      const reviewerConfig = launches[0]!.config.split('[permissions.agy_reviewer]')[1]
      assert.equal(reviewerConfig.includes(`${JSON.stringify(f.project)} = "write"`), false)
      const cwd = join(f.project, '.trident', 'worktrees', 'tsk_work')
      mkdirSync(cwd, { recursive: true })
      const sandbox = createAntigravitySandbox({ id: 'ses_task', cwd, access: 'workspace-write', hubTools: true, tags: ['task:tsk_task'] }, {
        loginFile: f.token, codexCommand: f.codex, probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
      })
      const launch = await sandbox.prepare(process.env, f.agy, [])
      assert.equal(launch.env.HOME, join(f.project, '.trident', 'runs', 'tsk_task', 'agy', 'ses_task', 'home'))
      assert.equal(lstatSync(launch.env.HOME!).mode & 0o777, 0o700)
    } finally { await f.dispose() }
  })

  it('refuses non-macOS launches before probing or copying login', async () => {
    const f = fixture()
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      const sandbox = createAntigravitySandbox(f.session, { loginFile: f.token, codexCommand: f.codex })
      Object.defineProperty(process, 'platform', { value: 'linux' })
      await assert.rejects(sandbox.prepare(process.env, f.agy, []), { code: 'not_supported' })
      assert.deepEqual(f.rows(), [])
    } finally { Object.defineProperty(process, 'platform', original); await f.dispose() }
  })

  it('fails a sandbox preflight without any unsandboxed fallback', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      for (const failure of [{ probeFail: true }, { versionFail: true }]) {
        f.setPlan(failure)
        await assert.rejects(f.turn(externalId), { code: 'adapter_failed' })
      }
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { await f.dispose() }
  })

  it('waits for output drain and the whole group after a SUCCESS result', async () => {
    const f = fixture()
    try {
      f.setPlan({ linger: true })
      const { externalId } = await f.open()
      const start = Date.now()
      assert.equal((await f.turn(externalId)).stopReason, 'end_turn')
      assert.ok(Date.now() - start >= 300)
    } finally { await f.dispose() }
  })

  for (const mode of ['cancel', 'signal', 'close', 'stop'] as const) {
    it(`kills the process group on ${mode} and awaits exit`, async () => {
      const f = fixture()
      try {
        const { externalId } = await f.open()
        f.setPlan({ hang: true, ignoreTerm: mode === 'cancel' })
        const controller = new AbortController()
        const pending = f.turn(externalId, controller.signal)
        await waitUntil(() => f.rows().some((row) => row.type === 'pids'))
        assert.ok(f.events.some((event) => event.kind === 'session.updated' && event.patch.resumeId === 'conversation-123'))
        const pids = f.rows().find((row) => row.type === 'pids')!
        const group = f.rows().filter((row) => row.type === 'sandbox').at(-1)!.pid
        assert.equal(groupAlive(group), true)
        const cancellingAt = Date.now()
        if (mode === 'cancel') await f.adapter.cancel(externalId)
        if (mode === 'signal') controller.abort()
        if (mode === 'close') await f.adapter.closeSession(externalId)
        if (mode === 'stop') await f.adapter.stop()
        assert.equal((await pending).stopReason, 'cancelled')
        assert.equal(groupAlive(group), false)
        assert.throws(() => process.kill(pids.root, 0))
        if (mode === 'cancel') assert.ok(Date.now() - cancellingAt >= 5_000)
        assert.throws(() => process.kill(pids.descendant, 0))
      } finally { await f.dispose() }
    })
  }

  it('cancels a pending sandbox probe before any turn starts', async () => {
    const f = fixture()
    try {
      const { externalId } = await f.open()
      f.setPlan({ probeHang: true })
      const pending = f.turn(externalId)
      await waitUntil(() => f.rows().some((row) => row.type === 'sandbox'))
      const pid = f.rows().find((row) => row.type === 'sandbox')!.pid
      await f.adapter.cancel(externalId)
      assert.equal((await pending).stopReason, 'cancelled')
      assert.equal(groupAlive(pid), false)
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { await f.dispose() }
  })

  it('runs no agy process at all while the owner has not opted in', async () => {
    const f = fixture()
    try {
      const adapter = createAntigravityAdapter({ descriptor: { ...f.descriptor, enabled: false }, logger: createLogger('agy-off', () => {}) })
      const refused = (error: any) => error.code === 'agent_unavailable' && /TRIDENT_ANTIGRAVITY=1/.test(error.message)
      await assert.rejects(adapter.start(), refused)
      await assert.rejects(adapter.createSession({ cwd: f.project }), refused)
      await assert.rejects(adapter.resumeSession('agy_old', f.project), refused)
      await assert.rejects(adapter.prompt('agy_old', [{ type: 'text', text: 'hi' }]), refused)
      assert.equal(await adapter.readQuotaUsage!(), null)
      assert.deepEqual(f.rows(), [])
      await adapter.stop()
    } finally { await f.dispose() }
  })

  it('preloads the hub primary catalog and replaces legacy caches before any session exists', async () => {
    const f = fixture()
    const store = createSessionStore({ dataDir: join(f.root, 'startup-store') })
    store.saveAgentModels('agy', [{ value: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }])
    store.saveAgentEfforts('agy', [])
    const hub = createHub({ repoRoot: f.project, store, bus: createEventBus(), logger: createLogger('agy-startup', () => {}),
      descriptors: [f.descriptor], healthRefreshMs: 0, stallWarnMs: 0 })
    try {
      await waitUntil(() => store.getAgentModels('agy')?.length === 6)
      assert.deepEqual(hub.models('agy'), baseModels)
      assert.deepEqual(hub.efforts('agy'), baseEfforts)
      assert.deepEqual(store.getAgentModels('agy'), baseModels)
      assert.deepEqual(store.getAgentEfforts('agy'), baseEfforts)
      assert.deepEqual(hub.sessions(), [])
      assert.deepEqual(f.rows().map((row) => row.type), ['models'])
    } finally { await hub.dispose(); store.close(); await f.dispose() }
  })

  it('publishes the initial model pair before the first turn even while primary preload is pending', async () => {
    const f = fixture()
    f.setPlan({ modelsWaitCwd: process.cwd() })
    const store = createSessionStore({ dataDir: join(f.root, 'new-topic-store') })
    const bus = createEventBus()
    const events: StoredEvent[] = []
    const unsubscribe = bus.subscribe(null, (event) => events.push(event))
    const hub = createHub({ repoRoot: f.project, store, bus, logger: createLogger('agy-topic', () => {}),
      descriptors: [f.descriptor], healthRefreshMs: 0, stallWarnMs: 0 })
    try {
      await waitUntil(() => f.rows().some((row) => row.type === 'models'))
      assert.equal(hub.adapter('agy').advertisedModels?.(), null)
      const session = await hub.createSession('agy', { cwd: f.project, model: 'claude-opus-5-5', hubTools: false })
      assert.deepEqual(hub.models('agy'), baseModels)
      assert.deepEqual(hub.efforts('agy'), baseEfforts)
      const created = events.findIndex((event) => event.kind === 'session.created' && event.sessionId === session.id)
      const selected = events.findIndex((event) => event.kind === 'session.updated' && event.sessionId === session.id
        && event.patch.model === 'claude-opus-5-5' && event.patch.effort === 'high')
      assert.ok(created >= 0 && selected > created)
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)
    } finally { unsubscribe(); await hub.dispose(); store.close(); await f.dispose() }
  })

  for (const modelsFail of [false, true]) {
    it(`refreshes legacy cached catalogs on resume without creating a new session (modelsFail=${modelsFail})`, async () => {
      const f = fixture()
      const store = createSessionStore({ dataDir: join(f.root, 'legacy-store') })
      const legacyModels = modelOutput.trimEnd().split('\n').map((line) => {
        const [value, name] = line.split('\t')
        return { value: value!, name: name! }
      })
      store.saveAgentModels('agy', legacyModels)
      store.saveAgentEfforts('agy', [])
      const session = store.createSession({
        id: 'ses_legacy', agentId: 'agy', externalId: 'agy_legacy', cwd: f.project,
        title: '旧会话', status: 'idle', model: 'claude-opus-5-5-high', effort: null,
        lastStopReason: null, error: null, tags: [], access: 'workspace-write',
        hubTools: false, leadTaskId: null, resumeId: 'legacy-conversation',
      })
      const opts = { repoRoot: f.project, store, bus: createEventBus(), logger: createLogger('agy-upgrade', () => {}),
        descriptors: [f.descriptor], healthRefreshMs: 0, stallWarnMs: 0 }
      f.setPlan({ modelsFail, modelsWaitCwd: process.cwd() })
      let hub = createHub(opts)
      try {
        assert.equal(hub.models('agy')?.length, 17)
        assert.equal(hub.efforts('agy'), null)
        // Reapplying the stored selection resumes it without a model turn or a new session.
        await hub.setModel(session.id, session.model!)
        // A failed refresh keeps the legacy cache: its full ids still resolve through setModel.
        const expectedModels = modelsFail ? legacyModels : baseModels
        const expectedEfforts = modelsFail ? null : baseEfforts
        assert.deepEqual(hub.models('agy'), expectedModels)
        assert.deepEqual(hub.efforts('agy'), expectedEfforts)
        assert.deepEqual(store.getAgentModels('agy'), expectedModels)
        assert.deepEqual(store.getAgentEfforts('agy'), expectedEfforts)
        assert.equal(hub.adapter('agy').advertisedModels?.(), null)
        assert.equal(hub.adapter('agy').advertisedEfforts?.(), null)
        assert.equal(hub.sessions().length, 1)
        assert.equal(f.rows().filter((row) => row.type === 'models' && row.cwd === f.project).length, 1)
        assert.equal(f.rows().some((row) => row.type === 'turn'), false)
        if (!modelsFail) {
          assert.equal(hub.session(session.id).model, 'claude-opus-5-5')
          assert.equal(hub.session(session.id).effort, 'high')
          await hub.setEffort(session.id, 'low')
          assert.equal(hub.session(session.id).effort, 'low')
        }
        await hub.dispose()
        hub = createHub(opts)
        assert.deepEqual(hub.models('agy'), expectedModels)
        assert.deepEqual(hub.efforts('agy'), expectedEfforts)
      } finally {
        await hub.dispose()
        store.close()
        await f.dispose()
      }
    })
  }

  it('passes persisted scope and resumeId to dedicated hub adapters on create and restart', async () => {
    const f = fixture('read-only')
    const previous = { HOME: process.env.HOME, PATH: process.env.PATH }
    // The registry's production defaults resolve exclusively to this fictional host.
    const hostLogin = join(f.root, '.gemini', 'antigravity-cli')
    mkdirSync(hostLogin, { recursive: true })
    writeFileSync(join(hostLogin, 'antigravity-oauth-token'), 'fictional-login')
    process.env.HOME = f.root
    process.env.PATH = `${f.root}${delimiter}${previous.PATH ?? ''}`
    const store = createSessionStore({ dataDir: join(f.root, 'store') })
    const opts = { repoRoot: f.project, store, bus: createEventBus(), logger: createLogger('agy-hub', () => {}), descriptors: [f.descriptor], healthRefreshMs: 0, stallWarnMs: 0 }
    let hub = createHub(opts)
    try {
      const cwd = join(f.project, '.trident', 'worktrees', 'tsk_hub')
      mkdirSync(cwd, { recursive: true })
      const session = await hub.createSession('agy', { cwd, model: 'claude-opus-5-5', effort: 'medium', access: 'read-only', hubTools: false, tags: ['task:tsk_hub', 'reviewer'] })
      assert.match(session.externalId!, /^agy_/)
      assert.equal(session.access, 'read-only')
      assert.equal(session.hubTools, false)
      assert.equal(session.model, 'claude-opus-5-5')
      assert.equal(session.effort, 'medium')
      assert.deepEqual(hub.models('agy'), baseModels)
      assert.deepEqual(hub.efforts('agy'), baseEfforts)
      const first = await hub.promptAndWait(session.id, 'hello')
      assert.equal(first.stopReason, 'end_turn')
      assert.equal(first.reply, 'PONG')
      assert.equal(store.getSession(session.id)?.resumeId, 'conversation-123')
      await hub.dispose()
      hub = createHub(opts)
      await hub.setModel(session.id, 'gemini-4-hydrogen-high')
      assert.equal((await hub.promptAndWait(session.id, 'again')).stopReason, 'end_turn')
      assert.equal(store.getSession(session.id)?.model, 'gemini-4-hydrogen')
      assert.equal(store.getSession(session.id)?.effort, 'high')
      await hub.setEffort(session.id, 'xhigh')
      assert.equal(store.getSession(session.id)?.effort, 'xhigh')
      await assert.rejects(hub.setEffort(session.id, 'unsupported'), { code: 'bad_request' })
      await hub.setModel(session.id, 'claude-opus-5-5')
      assert.equal(store.getSession(session.id)?.model, 'claude-opus-5-5')
      assert.equal(store.getSession(session.id)?.effort, 'high')
      assert.equal(store.getSession(session.id)?.access, 'read-only')
      assert.deepEqual(store.getSession(session.id)?.tags, ['task:tsk_hub', 'reviewer'])
      const turns = f.rows().filter((row) => row.type === 'turn')
      assert.equal(turns.length, 2)
      assert.equal(turns[0]!.argv[turns[0]!.argv.indexOf('--model') + 1], 'claude-opus-5-5-medium')
      assert.equal(turns[1]!.argv[turns[1]!.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-high')
      for (const turn of turns) assert.equal(turn.env.HOME, join(f.project, '.trident', 'runs', 'tsk_hub', 'agy', session.id, 'home'))
      assert.equal(turns[1]!.argv[turns[1]!.argv.indexOf('--conversation') + 1], 'conversation-123')
      assert.ok(f.rows().filter((row) => row.type === 'sandbox').every((row) => row.argv[2] === 'agy_reviewer'))
      // Repeated failures must stay scoped to their turn, including after a restart.
      for (const message of ['RESOURCE_EXHAUSTED', 'Eligibility check failed', 'RESOURCE_EXHAUSTED']) {
        const since = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: message } }] })
        const failed = await hub.promptAndWait(session.id, 'fail with result')
        assert.equal(failed.stopReason, 'error')
        assert.equal(failed.error, message)
        const errors = hub.events(session.id, since).filter((event) => event.kind === 'error')
        assert.deepEqual(errors.map((event) => ({ code: event.code, message: event.message })), [
          { code: 'adapter_failed', message },
        ])
        const hold = quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_hub', message: failed.error!, now: Date.now(), localTimeZone: 'UTC' })
        assert.equal(hold?.kind ?? null, message === 'RESOURCE_EXHAUSTED' ? 'wait' : null)
      }
      // Stderr and tool output can contain quota words without creating a quota signal.
      const since = hub.events(session.id).at(-1)!.seq
      f.setPlan({ lines: [], stderr: 'RESOURCE_EXHAUSTED from a tool\n' })
      const failed = await hub.promptAndWait(session.id, 'fail')
      assert.equal(failed.stopReason, 'error')
      const events = hub.events(session.id, since)
      const errors = events.filter((event) => event.kind === 'error')
      assert.equal(errors.length, 1)
      assert.equal(errors[0]!.message, failed.error)
      assert.ok(events.some((event) => event.kind === 'log' && event.text.includes('RESOURCE_EXHAUSTED from a tool')))
      assert.equal(quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_hub', message: failed.error!, now: Date.now(), localTimeZone: 'UTC' }), null)
      await hub.closeSession(session.id)
    } finally {
      await hub.dispose()
      store.close()
      for (const key of ['HOME', 'PATH'] as const) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
      await f.dispose()
    }
  })

  it('rejects image prompts with Chinese not_supported directly and via hub without dropping images to send text', async () => {
    const f = fixture()
    const store = createSessionStore({ dataDir: join(f.root, 'image-store') })
    const hub = createHub({
      repoRoot: f.project,
      store,
      bus: createEventBus(),
      logger: createLogger('agy-image', () => {}),
      descriptors: [f.descriptor],
      healthRefreshMs: 0,
      stallWarnMs: 0,
    })
    try {
      const { externalId } = await f.open()
      const png = { mimeType: 'image/png', data: 'AQ==' }
      const imageBlock = { type: 'image' as const, ...png }
      const refused = (error: unknown): boolean =>
        error instanceof TridentError && error.code === 'not_supported' && /Antigravity.*暂不收图/.test(error.message)

      await assert.rejects(f.adapter.prompt(externalId, [imageBlock], AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS)), refused)
      await assert.rejects(f.adapter.prompt(externalId, [{ type: 'text', text: 'must not send' }, imageBlock], AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS)), refused)
      assert.equal(f.rows().some((row) => row.type === 'sandbox' || row.type === 'turn'), false)
      assert.equal(f.events.some((event) => event.kind === 'error'), false)

      const session = await hub.createSession('agy', { cwd: f.project, hubTools: false })
      const before = hub.events(session.id).length
      await assert.rejects(hub.prompt(session.id, '', { images: [png] }), refused)
      await assert.rejects(hub.prompt(session.id, 'must not send', { images: [png] }), refused)
      assert.equal(hub.events(session.id).length, before)
      assert.equal(f.rows().some((row) => row.type === 'turn'), false)

      const link = { type: 'resource_link' as const, name: 'notes', uri: 'file:///notes.md' }
      const accepted = await f.adapter.prompt(externalId, [{ type: 'text', text: 'read notes' }, link],
        AbortSignal.timeout(FAKE_PROCESS_START_WAIT_MS))
      assert.equal(accepted.stopReason, 'end_turn')
      assert.equal(f.rows().find((row) => row.type === 'turn')?.argv[1], `read notes\n${JSON.stringify(link)}`)
    } finally {
      await hub.dispose()
      store.close()
      await f.dispose()
    }
  })

  it('explains User location is not supported in Chinese for sessions and tasks across result and diagnostic paths without matching tool output', async () => {
    const f = fixture()
    const previous = { HOME: process.env.HOME, PATH: process.env.PATH }
    const hostLogin = join(f.root, '.gemini', 'antigravity-cli')
    mkdirSync(hostLogin, { recursive: true })
    writeFileSync(join(hostLogin, 'antigravity-oauth-token'), 'fictional-login')
    process.env.HOME = f.root
    process.env.PATH = `${f.root}${delimiter}${previous.PATH ?? ''}`

    const rawLocationError = 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.'
    const evictedLocation = `AGY_ERROR: ${JSON.stringify({ short_error: rawLocationError, retryable: false })}`
    const noisyStderr = `${evictedLocation}\n${Array.from({ length: 21 }, (_, n) => `ordinary-stderr-${n}`).join('\n')}\n`
    const longStderrLocation = `AGY_ERROR: ${JSON.stringify({ short_error: `${'x'.repeat(4100)} ${rawLocationError}` })}`
    const claudeDesc = defaultDescriptors(f.root).find((entry) => entry.id === 'claude')!
    const org: OrgSpec = {
      version: 1,
      members: [
        { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
        { agentId: 'agy', role: 'engineer', title: '代码工程师', reach: 'hub', active: true, reviewedBy: 'agy' },
      ],
      project: {
        defaultAssignee: 'agy',
        review: false,
        limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: FAKE_PROCESS_START_WAIT_MS * 2, stallMs: FAKE_PROCESS_START_WAIT_MS },
        setup: [],
        preamble: [],
        checklist: [],
        gate: { protectedFiles: [], include: [], rules: [], commands: [] },
      },
    }
    writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(org))

    const store = createSessionStore({ dataDir: join(f.root, 'location-sessions') })
    const taskStore = createTaskStore({ dataDir: join(f.root, 'location-tasks') })
    const bus = createEventBus()
    const worktrees = fakeWorktrees(f.project)
    const hub = createHub({
      repoRoot: f.project,
      store,
      bus,
      logger: createLogger('agy-location-hub', () => {}),
      descriptors: [claudeDesc, f.descriptor],
      healthRefreshMs: 0,
      stallWarnMs: 0,
    })
    let onGate: (() => void) | null = null
    const supervisor = createTaskSupervisor({
      hub,
      tasks: taskStore,
      worktrees: worktrees.manager,
      bus,
      logger: createLogger('agy-location-supervisor', () => {}),
      quiescence: async () => true,
      gate: async (options) => {
        onGate?.()
        return taskGate({ passed: true, changedFiles: [...options.changedFiles] })
      },
    })
    supervisor.start()

    const waitOpts = { timeoutMs: FAKE_PROCESS_START_WAIT_MS * 2 }
    const fixedStderrLocation = 'User location is not supported for the API use.'
    const assertLocationExplained = (message: string | null | undefined, expectedPiece: string): void => {
      assert.ok(message, 'expected non-empty error message')
      assert.ok(message.includes(ANTIGRAVITY_LOCATION_REMEDY), message)
      assert.match(message, /Google 判定.*网络出口.*地区不支持.*API.*代理节点.*Antigravity.*节点.*重试/u)
      assert.ok(message.includes(expectedPiece), message)
    }

    try {
      const session = await hub.createSession('agy', { cwd: f.project, hubTools: false })

      // 1. Session path: structured result.error (string and provider-field object) keeps exact 500-char prefix + Chinese advice.
      for (const errorValue of [rawLocationError, { code: 400, status: 'FAILED_PRECONDITION', message: rawLocationError }]) {
        const since = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: errorValue } }] })
        const failed = await hub.promptAndWait(session.id, 'check location', waitOpts)
        const expectedPrefix = (typeof errorValue === 'string' ? errorValue : JSON.stringify(errorValue)).slice(0, 500)
        assert.equal(failed.stopReason, 'error')
        assert.equal(failed.error, `${expectedPrefix}\n${ANTIGRAVITY_LOCATION_REMEDY}`)
        assertLocationExplained(failed.error, rawLocationError)
        assert.equal(quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_loc', message: failed.error!, now: Date.now(), localTimeZone: 'UTC' }), null)
        assert.equal(hub.session(session.id).error, failed.error)
        const errors = hub.events(session.id, since).filter((event) => event.kind === 'error')
        assert.equal(errors.length, 1)
        assert.equal(errors[0]!.message, failed.error)
      }

      // 2. Session path: verified stderr diagnostics (including AGY_ERROR mixing quota/reset tokens) keep raw stderr in warn log only.
      for (const [lines, exitCode, stderr, expectedPrefix, logSnippet] of [
        [
          [],
          3,
          `AGY_ERROR: ${JSON.stringify({ short_error: rawLocationError, status: 'FAILED_PRECONDITION', error_code: 400, retryable: false })}\n`,
          fixedStderrLocation,
          rawLocationError,
        ],
        [
          [],
          3,
          `AGY_ERROR: ${JSON.stringify({ short_error: `RESOURCE_EXHAUSTED: Resets in 5m. ${rawLocationError}`, status: 'RESOURCE_EXHAUSTED', error_code: 429, retryable: true })}\n`,
          fixedStderrLocation,
          'RESOURCE_EXHAUSTED: Resets in 5m.',
        ],
        [[], 3, noisyStderr, fixedStderrLocation, evictedLocation],
        [[], 3, `${longStderrLocation}\n`, fixedStderrLocation, longStderrLocation],
        [
          [],
          1,
          `Error: Eligibility check failed: ${rawLocationError}\n`,
          fixedStderrLocation,
          `Error: Eligibility check failed: ${rawLocationError}`,
        ],
        [
          [{ event: 'result', result: { status: 'ERROR', error: 'request failed' } }],
          3,
          `AGY_ERROR: ${JSON.stringify({ short_error: rawLocationError, status: 'FAILED_PRECONDITION', error_code: 400, retryable: false })}\n`,
          'request failed',
          rawLocationError,
        ],
      ] as const) {
        const since = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines, exitCode, stderr })
        const failed = await hub.promptAndWait(session.id, 'check stderr diagnostic', waitOpts)
        assert.equal(failed.stopReason, 'error')
        assert.equal(failed.error, `${expectedPrefix}\n${ANTIGRAVITY_LOCATION_REMEDY}`)
        assertLocationExplained(failed.error, expectedPrefix)
        assert.equal(quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_loc', message: failed.error!, now: Date.now(), localTimeZone: 'UTC' }), null)
        assert.equal(hub.session(session.id).error, failed.error)
        const events = hub.events(session.id, since)
        assert.ok(events.some((event) => event.kind === 'log' && event.level === 'warn' && event.text.includes(logSnippet)))
        const errors = events.filter((event) => event.kind === 'error')
        assert.equal(errors.length, 1)
        assert.equal(errors[0]!.message, failed.error)
      }

      // 3. Tool output and non-failure Print mode / non-provider fields must never be treated as a provider location failure.
      const toolStep = {
        event: 'step_update',
        step_update: {
          conversation_id: 'conversation-123',
          step_index: 1,
          step_type: 'tool',
          state: 'ERROR',
          tool_name: 'run_command',
          tool_info: { output: rawLocationError },
        },
      }
      f.setPlan({
        lines: [
          toolStep,
          { event: 'result', result: { status: 'SUCCESS', usage: { total_tokens: 4 }, denied_actions: [] } },
        ],
      })
      const succeeded = await hub.promptAndWait(session.id, 'tool output on success', waitOpts)
      assert.equal(succeeded.stopReason, 'end_turn')

      f.setPlan({ lines: [toolStep], exitCode: 1, stderr: 'process crashed\n' })
      const crashedAfterTool = await hub.promptAndWait(session.id, 'tool output before crash', waitOpts)
      assert.equal(crashedAfterTool.stopReason, 'error')
      assert.equal(crashedAfterTool.error, 'Antigravity 进程未成功完成，详情见进程错误记录。')

      f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: { tool_output: rawLocationError } } }] })
      const nonProviderObject = await hub.promptAndWait(session.id, 'non-provider object field', waitOpts)
      assert.equal(nonProviderObject.stopReason, 'error')
      assert.equal(nonProviderObject.error?.includes(ANTIGRAVITY_LOCATION_REMEDY), false)

      for (const stderrQuote of [
        `Print mode: tool output: ${rawLocationError}\n`,
        `tool output: ${rawLocationError}\n`,
        `${rawLocationError} from a tool\n`,
        `${fixedStderrLocation}\n`,
        `AGY_ERROR: ${JSON.stringify({ tool_output: rawLocationError })}\n`,
      ]) {
        const sinceToolStderr = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines: [], exitCode: 1, stderr: stderrQuote })
        const toolStderrFailed = await hub.promptAndWait(session.id, 'tool output on stderr', waitOpts)
        assert.equal(toolStderrFailed.stopReason, 'error')
        assert.equal(toolStderrFailed.error, 'Antigravity 进程未成功完成，详情见进程错误记录。')
        assert.ok(hub.events(session.id, sinceToolStderr).some((event) =>
          event.kind === 'log' && event.text.includes(stderrQuote.trim())))
      }

      // The final error can be generic even when an earlier provider event explains the failure.
      const terminalError = { event: 'result', result: { status: 'ERROR', error: 'request failed' } }
      const streamLocationError = { event: 'error', error: { message: rawLocationError } }
      const streamLocationStep = { ...errorStep, step_update: { ...errorStep.step_update, error_message: rawLocationError } }
      const explainedTerminalError = `request failed\n${ANTIGRAVITY_LOCATION_REMEDY}`
      for (const diagnostic of [streamLocationError, streamLocationStep]) {
        const since = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines: [diagnostic, terminalError] })
        const failed = await hub.promptAndWait(session.id, 'check earlier provider diagnostic', waitOpts)
        assert.equal(failed.stopReason, 'error')
        assert.equal(failed.error, explainedTerminalError)
        assert.ok(hub.events(session.id, since).some((event) =>
          event.kind === 'log' && event.level === 'warn' && event.text === rawLocationError))
      }

      // 4. The worker consumes the same terminal error with the earlier stdout diagnostic.
      f.setPlan({ lines: [streamLocationError, terminalError] })
      const workerTask = await supervisor.assign({
        project: f.project,
        title: '执行者地区限制回归',
        brief: '验证任务消费地区报错',
        files: ['src/task.ts'],
        assignee: 'agy',
        review: false,
      }, 'claude')
      const settledWorker = await supervisor.wait(workerTask.id, waitOpts)
      assert.equal(settledWorker.timedOut, false)
      assert.equal(settledWorker.task.status, 'needs_attention')
      assert.equal(settledWorker.task.attention?.reason, 'agent_error')
      assertLocationExplained(settledWorker.task.attention?.message, 'request failed')
      assert.equal(settledWorker.task.attempt, 1)
      assert.equal(settledWorker.task.usage.turns, 1)
      const implementStep = settledWorker.task.steps.find((step) => step.kind === 'implement')!
      assert.equal(implementStep.status, 'failed')
      assert.equal(implementStep.error, explainedTerminalError)
      assertLocationExplained(implementStep.summary, 'request failed')
      assert.deepEqual(supervisor.quotaHolds(), [])

      // 5. Task consumption path: reviewer failure via AGY_ERROR stderr diagnostic shows Chinese advice + fixed phrase and logs raw stderr.
      f.setPlan({})
      onGate = () => {
        f.setPlan({
          lines: [],
          exitCode: 3,
          stderr: noisyStderr,
        })
      }
      const reviewTask = await supervisor.assign({
        project: f.project,
        title: '审查者地区限制回归',
        brief: '验证审查步骤消费诊断通路地区报错',
        files: ['src/task.ts'],
        assignee: 'agy',
        review: true,
      }, 'claude')
      const settledReview = await supervisor.wait(reviewTask.id, waitOpts)
      assert.equal(settledReview.timedOut, false)
      assert.equal(settledReview.task.status, 'needs_attention')
      assert.equal(settledReview.task.attention?.reason, 'agent_error')
      assertLocationExplained(settledReview.task.attention?.message, fixedStderrLocation)
      const reviewStep = settledReview.task.steps.find((step) => step.kind === 'review')!
      assert.equal(reviewStep.status, 'failed')
      assertLocationExplained(reviewStep.error, fixedStderrLocation)
      assertLocationExplained(reviewStep.summary, fixedStderrLocation)
      assert.ok(hub.events(reviewStep.sessionId!).some((event) =>
        event.kind === 'log' && event.level === 'warn' && event.text === evictedLocation))
      const ordinaryTail = hub.events(reviewStep.sessionId!).find((event) =>
        event.kind === 'log' && event.level === 'warn' && event.text.includes('ordinary-stderr-20'))
      assert.ok(ordinaryTail?.kind === 'log')
      assert.equal(ordinaryTail.text.split('\n').length, 21) // Header plus 20 lines.
      assert.ok(ordinaryTail.text.includes('\nordinary-stderr-1\n'))
      assert.ok(!ordinaryTail.text.includes(evictedLocation))
      assert.equal(settledReview.task.usage.turns, 2)
      assert.deepEqual(supervisor.quotaHolds(), [])

      // 6. Quota hold parity: compare identical base inputs with vs without location attachment (including conflicting stderr Resets in).
      onGate = null
      for (const [baseError, withLocationError, stderr] of [
        [
          'Individual quota reached. Resets in 2h30m.',
          'Individual quota reached. Resets in 2h30m.',
          `AGY_ERROR: ${JSON.stringify({ short_error: `RESOURCE_EXHAUSTED: Resets in 5m. ${rawLocationError}`, retryable: true })}\n`,
        ],
        [
          `RESOURCE_EXHAUSTED: ${'x'.repeat(520)}`,
          `RESOURCE_EXHAUSTED: ${'x'.repeat(520)} ${rawLocationError}`,
          '',
        ],
      ] as const) {
        f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: baseError } }] })
        const plainTurn = await hub.promptAndWait(session.id, 'plain quota', waitOpts)
        const since = hub.events(session.id).at(-1)!.seq
        f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: withLocationError } }], ...(stderr ? { exitCode: 3, stderr } : {}) })
        const locationTurn = await hub.promptAndWait(session.id, 'quota with location', waitOpts)
        assertLocationExplained(locationTurn.error, baseError.slice(0, 500))
        assert.equal(locationTurn.error, `${baseError.slice(0, 500)}\n${ANTIGRAVITY_LOCATION_REMEDY}`)
        if (!stderr) assert.ok(hub.events(session.id, since).some((event) =>
          event.kind === 'log' && event.level === 'warn' && event.text === withLocationError))
        assert.deepEqual(
          quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_cmp', message: locationTurn.error!, now: 1_000, localTimeZone: 'UTC' }),
          quotaHoldForFailure({ agent: f.descriptor, taskId: 'tsk_cmp', message: plainTurn.error!, now: 1_000, localTimeZone: 'UTC' }),
        )
      }

      const mixedQuotaAndLocation = `RESOURCE_EXHAUSTED: ${'x'.repeat(520)} ${rawLocationError}`
      f.setPlan({ lines: [{ event: 'result', result: { status: 'ERROR', error: mixedQuotaAndLocation } }] })
      const mixedTask = await supervisor.assign({
        project: f.project,
        title: '混合配额与地区错误回归',
        brief: '验证前 500 字含配额标记时仍走配额等待',
        files: ['src/task.ts'],
        assignee: 'agy',
        review: false,
      }, 'claude')
      const deadline = Date.now() + waitOpts.timeoutMs
      while (supervisor.get(mixedTask.id).status !== 'quota_wait') {
        assert.ok(Date.now() < deadline, `expected quota_wait, got ${supervisor.get(mixedTask.id).status}`)
        await new Promise((done) => setTimeout(done, 20))
      }
      assert.equal(supervisor.get(mixedTask.id).status, 'quota_wait')
      assert.equal(supervisor.quotaHolds('agy').length, 1)
      assert.equal(supervisor.quotaHolds('agy')[0]!.reason, mixedQuotaAndLocation.slice(0, 500))
      await supervisor.decide(mixedTask.id, { action: 'cancel' }, 'claude')

      await hub.closeSession(session.id)
    } finally {
      await supervisor.dispose()
      await worktrees.manager.dispose()
      taskStore.close()
      await hub.dispose()
      store.close()
      for (const key of ['HOME', 'PATH'] as const) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
      await f.dispose()
    }
  })
})
