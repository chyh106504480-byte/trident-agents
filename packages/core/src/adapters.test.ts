import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import zlib from 'node:zlib'
import { TridentError } from '@trident/protocol'
import type { AdapterEventPayload, AgentDescriptor, ContentBlock, CreateSessionOptions, SessionRecord } from '@trident/protocol'
import {
  agentEnvironment,
  assertWindowsMcpScope,
  createAcpAdapter,
  normalizeWindowsMcpDeclaration,
} from './acp-adapter.js'
import { defaultDescriptors, dshPermissionMode, hasGeminiKey, probeAgent } from './agents.js'
import { CODEX_SANDBOX_ARGS, codexExecArgs, createCodexAdapter } from './codex-adapter.js'
import {
  APPROVED_DSH_ACP_PROFILE_SHA256,
  dshProfileFingerprint,
  dshProfileProblem,
  verifyDshSandbox,
} from './dsh-sandbox.js'
import { createEventBus } from './event-bus.js'
import { PROXY_VARIABLES } from './gemini-sandbox.js'
import { createLogger } from './logger.js'
import { mockDescriptor } from './mock-adapter.js'
import { createHub } from './registry.js'
import { createTaskSupervisor } from './task-supervisor.js'
import {
  assertSafeWorkingDirectory,
  openInsideDirectory,
  openResolvedInsideDirectory,
  resolveInsideDirectory,
} from './workspace-guard.js'
import {
  tempDirs,
  trackCleanup,
  FAKE_AGENT_WAIT_MS,
  waitForPath,
  freshStore,
  createTestHub,
  taskGate,
  freshTaskStore,
  supervisorOrg,
  supervisorProject,
  fakeWorktrees,
  fixture,
} from './test-support.js'

describe('Gemini foundation', () => {
  it('declares sandboxed ACP sessions without inventing a default model', () => {
    const desc = defaultDescriptors('/tmp', { TRIDENT_GEMINI_API: '1' }).find((item) => item.id === 'gemini')!
    assert.equal(desc.kind, 'gemini')
    assert.equal(desc.label, 'Gemini')
    assert.equal(desc.transport, 'acp')
    assert.equal(desc.command, 'gemini')
    assert.deepEqual(desc.args, ['--acp'])
    assert.equal(desc.defaultModel, null)
    assert.deepEqual(desc.envFromFile, { GEMINI_API_KEY: '~/.trident/gemini.key' })
    assert.match(desc.blurb!, /独立 OS 沙箱/)
    assert.match(desc.fileAccess!, /审查员仅能写专用状态目录/)
  })

  it('probes metadata only, rejects unsafe files and keeps missing credentials lazy', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gemini-health-')))
    const file = join(dir, 'key')
    // probeAgent caps --version at 5 s. A link to a platform binary answers at once, while a fresh
    // script exec can wait longer than that in the OS exec-check queue whenever npm test is running.
    symlinkSync('/bin/echo', join(dir, 'gemini'))
    const priorPath = process.env.PATH
    process.env.PATH = `${dir}${delimiter}${priorPath ?? ''}`
    const desc = { ...defaultDescriptors('/tmp', { TRIDENT_GEMINI_API: '1' }).find((item) => item.id === 'gemini')!,
      command: '/never-start-gemini', envFromFile: { GEMINI_API_KEY: file } }
    const { hub } = createTestHub([desc])
    try {
      const missing = (await hub.health('gemini'))[0]!
      assert.equal(missing.installed, true)
      assert.equal(missing.authenticated, false)
      assert.match(missing.remedy!, /gemini.key/)
      assert.equal(missing.remedy!.includes('glm'), false)
      await assert.rejects(hub.createSession('gemini', { cwd: dir }), { code: 'agent_unavailable' })
      writeFileSync(file, 'fictional-secret', { mode: 0o600 })
      let reads = 0
      const files = { readText: async () => { reads++; return 'fictional-secret' } }
      const valid = await probeAgent(desc, undefined, files)
      assert.equal(reads, 0)
      symlinkSync('/bin/echo', join(dir, 'claude'))
      const control = await probeAgent({ ...desc, kind: 'claude' }, undefined, files)
      assert.equal(control.authenticated, true)
      assert.equal(reads, 1)
      assert.equal(valid.authenticated, true)
      assert.match(valid.detail, /已检测到 key 文件/)
      assert.equal(JSON.stringify(valid).includes('fictional-secret'), false)
      assert.equal(agentEnvironment(desc).GEMINI_API_KEY, 'fictional-secret')
      // Binary bytes are accepted by health: it checks size, never parses content.
      writeFileSync(file, Buffer.from([0xff, 0xfe]))
      assert.equal(hasGeminiKey(desc), true)
      for (const mode of [0o644, 0o400, 0o700]) {
        chmodSync(file, mode)
        assert.equal(hasGeminiKey(desc), false)
        assert.throws(() => agentEnvironment(desc), { code: 'agent_unavailable' })
      }
      unlinkSync(file)
      mkdirSync(file)
      assert.equal(hasGeminiKey(desc), false)
      rmSync(file, { recursive: true })
      const target = join(dir, 'target')
      writeFileSync(target, 'fictional-secret', { mode: 0o600 })
      symlinkSync(target, file)
      assert.equal(hasGeminiKey(desc), false)
      unlinkSync(file)
      writeFileSync(file, '', { mode: 0o600 })
      assert.equal(hasGeminiKey(desc), false)
    } finally {
      await hub.dispose()
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
    }
  })

  it('agentEnvironment preserves only PATH, the Gemini key and non-empty host proxies', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gemini-env-')))
    tempDirs.push(dir)
    const file = join(dir, 'key')
    writeFileSync(file, 'fictional-secret', { mode: 0o600 })
    const desc = { ...defaultDescriptors('/tmp', { TRIDENT_GEMINI_API: '1' }).find((item) => item.id === 'gemini')!,
      envFromFile: { GEMINI_API_KEY: file } }
    const previous = { ...process.env }
    try {
      for (const name of PROXY_VARIABLES) delete process.env[name]
      process.env.HTTP_PROXY = ''
      process.env.HTTPS_PROXY = 'http://u:p@127.0.0.1:7890'
      process.env.no_proxy = 'localhost,127.0.0.1'
      process.env.TRIDENT_GEMINI_ENV_UNRELATED = 'must-not-inherit'
      const env = agentEnvironment(desc)
      assert.equal(env.TRIDENT_GEMINI_ENV_UNRELATED, undefined)
      assert.deepEqual(env, {
        PATH: process.env.PATH,
        GEMINI_API_KEY: 'fictional-secret',
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        no_proxy: process.env.no_proxy,
      })
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name]
      Object.assign(process.env, previous)
    }
  })

  it('rejects unsafe create and stored-session recovery before spawning', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gemini-options-')))
    const marker = join(dir, 'spawned')
    const desc = { ...defaultDescriptors('/tmp', { TRIDENT_GEMINI_API: '1' }).find((item) => item.id === 'gemini')!,
      command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`],
      envFromFile: { GEMINI_API_KEY: join(dir, 'key') } }
    writeFileSync(join(dir, 'key'), 'fake-key', { mode: 0o600 })
    const { hub, store } = createTestHub([desc])
    const adapter = createAcpAdapter({ descriptor: desc, logger: createLogger('test', () => {}) })
    try {
      for (const options of [{ access: 'read-only' as const }, { access: 'read-only' as const, hubTools: false }]) {
        await assert.rejects(adapter.createSession({ cwd: dir, ...options }), { code: 'not_supported' })
        await assert.rejects(adapter.resumeSession('old', dir, {
          hubTools: true, leadTaskId: null, resumeId: null, ...options,
        }), { code: 'not_supported' })
        await assert.rejects(hub.createSession('gemini', { cwd: dir, ...options }), { code: 'not_supported' })
        const record = store.createSession({ id: `stored-${JSON.stringify(options)}`, agentId: 'gemini',
          externalId: 'old', cwd: dir, title: 'old', status: 'idle', model: null, effort: null,
          lastStopReason: null, error: null, tags: [], hubTools: true,
          leadTaskId: null, resumeId: null, ...options })
        await assert.rejects(hub.setModel(record.id, 'B'), { code: 'not_supported' })
      }
      await assert.rejects(hub.createSession('gemini', { cwd: dir, hubTools: false,
        mcpServers: [{ type: 'stdio', name: 'trident', command: 'node', args: [] }] }), { code: 'bad_request' })
      assert.equal(existsSync(marker), false)
      assert.equal(adapter.advertisedModels?.(), null)
    } finally {
      await adapter.stop()
      await hub.dispose()
    }
  })
})

describe('Gemini 0.64.0 upstream safety audit', () => {
  it('executes the installed policy and ACP code offline instead of assuming every tool asks ACP', (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) { t.skip('This root-ownership audit targets an unprivileged POSIX hub'); return }
    const binary = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'gemini')).find(existsSync)
    if (!binary) { t.skip('Gemini CLI bundle is not installed'); return }
    // A missing, unreadable or malformed install says nothing about Trident; only a readable 0.64.0 bundle is audited.
    let bundle: string
    let sources: { file: string; text: string }[]
    try {
      bundle = dirname(realpathSync(binary))
      const manifest = join(dirname(bundle), 'package.json')
      if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).version !== '0.64.0') {
        t.skip('This source audit is pinned to Gemini CLI 0.64.0'); return
      }
      sources = readdirSync(bundle).filter((name) => /^(?:gemini-|chunk-).*\.js$/u.test(name))
        .map((name) => ({ file: join(bundle, name), text: readFileSync(join(bundle, name), 'utf8') }))
    } catch (cause) {
      t.skip(`Gemini CLI bundle could not be read: ${cause instanceof Error ? cause.message : String(cause)}`); return
    }
    const core = sources.find(({ text }) => text.includes('var PolicyEngine = class') && text.includes('\n  PolicyEngine,'))!
    const entry = sources.find(({ text }) => text.includes('// packages/cli/src/acp/acpSession.ts'))!
    const settings = sources.find(({ text }) => text.includes('function mergeSettings(system,') && text.includes('\n  loadSettings,'))!
    assert.ok(core && entry && settings, 'Expected the pinned upstream modules, not a copied policy implementation')
    const extensions = sources.find(({ text }) => text.includes('var ExtensionEnablementManager = class'))
    assert.ok(extensions, 'The pinned extension enablement implementation must be present')
    assert.match(extensions.text, /if \(this\.enabledExtensionNamesOverride\.length === 1 && this\.enabledExtensionNamesOverride\[0\] === "none"\) \{\s*return false;/u)
    assert.match(core.text, /allowedNames && allowedNames\.length > 0 && !allowedNames\.includes\(\w+\)/u)
    assert.match(entry.text, /allowed: argv\.allowedMcpServerNames \?\? settings\.mcp\?\.allowed/u)
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gemini-upstream-audit-')))
    const home = join(dir, 'home')
    const project = join(dir, 'project')
    const system = join(dir, 'system')
    for (const path of [join(home, '.gemini', 'policies'), join(project, '.gemini', 'policies'), system]) mkdirSync(path, { recursive: true })
    // Only the library exports are imported, with a private HOME and no provider
    // credentials. No CLI entry point, model, authentication or tool is run.
    const script = String.raw`
      import assert from 'node:assert/strict'
      import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
      import { join } from 'node:path'
      import { pathToFileURL } from 'node:url'
      import { runInNewContext } from 'node:vm'
      const input = JSON.parse(process.env.TRIDENT_GEMINI_AUDIT)
      const { PolicyEngine, createPolicyEngineConfig, Storage } = await import(pathToFileURL(input.core).href)
      Storage.getSystemConfigDir = () => input.system
      console.debug = () => {}
      const core = readFileSync(input.core, 'utf8')
      const entry = readFileSync(input.entry, 'utf8')
      const start = entry.indexOf('  async runTool(abortSignal, promptId, fc) {')
      const end = entry.indexOf('\n  async #resolvePrompt', start)
      assert.ok(start > 0 && end > start)
      const runTool = runInNewContext('({' + entry.slice(start, end) + '}).runTool', {
        logToolCall() {}, ToolCallEvent: class {}, DiscoveredMCPTool: class {},
        toAcpToolKind: (kind) => kind, toToolCallContent: () => null, convertToFunctionResponse: () => [],
      })
      const baseStart = core.indexOf('  async shouldConfirmExecute(abortSignal, forcedDecision) {')
      const baseEnd = core.indexOf('\n  /**', baseStart)
      assert.ok(baseStart > 0 && baseEnd > baseStart)
      const shouldConfirm = runInNewContext('({' + core.slice(baseStart, baseEnd) + '}).shouldConfirmExecute', {
        extractFilePathFromArgs: (args) => args.file_path, isBuildFile: () => false,
      })
      const userPolicy = join(input.home, '.gemini', 'policies', 'allow.toml')
      const projectPolicy = join(input.project, '.gemini', 'policies', 'allow.toml')
      const allow = '[[rule]]\ntoolName = "run_shell_command"\ndecision = "allow"\npriority = 100\n'
      const observed = []
      for (const scenario of ['safe-shell', 'user-allow', 'project-allow', 'yolo', 'outside-edit']) {
        if (scenario === 'user-allow') writeFileSync(userPolicy, allow)
        if (scenario === 'project-allow') writeFileSync(projectPolicy, allow)
        const mode = scenario === 'yolo' ? 'yolo' : 'default'
        const config = await createPolicyEngineConfig({ workspacePoliciesDir: join(input.project, '.gemini', 'policies') }, mode)
        if (scenario === 'outside-edit') config.rules.unshift({ toolName: 'write_file', decision: 'allow', priority: 1000 })
        const engine = new PolicyEngine(config)
        const name = scenario === 'outside-edit' ? 'write_file' : 'run_shell_command'
        const args = scenario === 'outside-edit' ? { file_path: join(input.home, 'outside.txt'), content: 'example' } : { command: 'pwd' }
        const result = await engine.check({ name, args })
        assert.equal(result.decision, 'allow', scenario)
        if (scenario === 'user-allow' || scenario === 'project-allow') assert.match(result.rule.source, /allow.toml/)
        let executions = 0
        let permissionRequests = 0
        const invocation = {
          params: args, respectsAutoEdit: false,
          getApprovalMode: () => mode, getMessageBusDecision: async () => result.decision,
          getConfirmationDetails: async () => { throw new Error('Unexpected confirmation') },
          getDescription: () => scenario, toolLocations: () => [],
          shouldConfirmExecute(signal) { return shouldConfirm.call(this, signal) },
          execute: async () => { executions++; return { llmContent: 'offline stub', returnDisplay: 'offline stub' } },
        }
        await runTool.call({ id: 'offline', generateCallId: () => 'offline-call', sendUpdate: async () => {},
          context: { toolRegistry: { getTool: () => ({ kind: 'execute', build: () => invocation }) }, config: { getActiveModel: () => 'offline' } },
          chat: { recordCompletedToolCalls() {} }, connection: { requestPermission: async () => { permissionRequests++; throw new Error('ACP must not be reached') } },
        }, new AbortController().signal, 'offline-prompt', { name, args })
        assert.equal(executions, 1, scenario)
        assert.equal(permissionRequests, 0, scenario)
        observed.push(scenario)
        if (scenario === 'user-allow') unlinkSync(userPolicy)
        if (scenario === 'project-allow') unlinkSync(projectPolicy)
      }
      // A hub-owned system settings file is skipped by the upstream root-owner
      // check. Its high merge priority does not make this temporary file effective.
      writeFileSync(join(input.system, 'settings.json'), JSON.stringify({ tools: { exclude: ['run_shell_command'] } }))
      writeFileSync(join(input.home, '.gemini', 'settings.json'), JSON.stringify({ tools: { exclude: [], allowed: ['run_shell_command'] } }))
      writeFileSync(join(input.project, '.gemini', 'settings.json'), JSON.stringify({ tools: { exclude: [], allowed: ['run_shell_command'] } }))
      const { loadSettings } = await import(pathToFileURL(input.settings).href)
      const loaded = loadSettings(input.project)
      assert.equal(loaded.merged.tools.exclude.includes('run_shell_command'), false)
      assert.ok(loaded.errors.some((error) => error.message.includes('not owned by root')))
      const ignored = new PolicyEngine(await createPolicyEngineConfig(loaded.merged, 'yolo'))
      assert.equal((await ignored.check({ name: 'run_shell_command', args: { command: 'pwd' } })).decision, 'allow')
      process.stdout.write(JSON.stringify({ observed, systemSettingsRejected: true }) + '\n')
    `
    const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: project, encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: dir, GEMINI_CLI_HOME: home,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(system, 'settings.json'),
        GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(system, 'defaults.json'),
        TRIDENT_GEMINI_AUDIT: JSON.stringify({ core: core.file, entry: entry.file, settings: settings.file, home, project, system }) },
    }))
    assert.deepEqual(result.observed, ['safe-shell', 'user-allow', 'project-allow', 'yolo', 'outside-edit'])
    assert.equal(result.systemSettingsRejected, true)
    const profile = readFileSync(join(bundle, 'sandbox-macos-permissive-open.sb'), 'utf8')
    assert.match(entry.text, /SEATBELT_PROFILE.*permissive-open/u)
    for (const scope of ['TARGET_DIR', 'TMP_DIR', 'CACHE_DIR', 'INCLUDE_DIR_0']) assert.ok(profile.includes('(subpath (param "' + scope + '"))'))
    assert.ok(profile.includes('(subpath (string-append (param "HOME_DIR") "/.cache"))'))
    assert.ok(profile.includes('(subpath (string-append (param "HOME_DIR") "/.npm"))'))
    assert.ok(profile.includes('(allow process-exec)') && profile.includes('(allow process-fork)'))
    t.diagnostic('Gemini 0.64.0 actual policy + ACP methods: 5 auto-allow bypasses reproduced offline; hub-owned system settings are skipped, default seatbelt is not worktree-only; workers require the outer OS sandbox.')
  })
})

describe('Windows MCP declaration and scope', () => {
  it('accepts standard owner declarations and rejects malformed or aliased ones', () => {
    const declaration = { type: 'stdio', name: 'windows', command: process.execPath, args: ['server.mjs'] }
    assert.deepEqual(normalizeWindowsMcpDeclaration(declaration), declaration)
    assert.deepEqual(normalizeWindowsMcpDeclaration({ type: 'http', name: 'windows', url: 'http://127.0.0.1:9999/mcp' }),
      { type: 'http', name: 'windows', url: 'http://127.0.0.1:9999/mcp' })
    for (const bad of [null, {}, { ...declaration, name: 'other' }, { ...declaration, command: 'node' },
      { ...declaration, args: [1] }, { ...declaration, env: {} }, { type: 'http', name: 'windows', url: 'file:///tmp/server' }]) {
      assert.throws(() => normalizeWindowsMcpDeclaration(bad), { code: 'bad_request' })
    }
    for (const scope of [{ access: 'read-only' as const }, { hubTools: false }, { leadTaskId: 'tsk_0123456789ab' }]) {
      assert.throws(() => assertWindowsMcpScope({ ...scope, mcpServers: [declaration as NonNullable<CreateSessionOptions['mcpServers']>[number]] }), { code: 'bad_request' })
    }
    assertWindowsMcpScope({ access: 'workspace-write', hubTools: true, mcpServers: [declaration as NonNullable<CreateSessionOptions['mcpServers']>[number]] })
  })
})

const tridentMcp = { name: 'trident', enabled: true }
const cuaMcp = { name: 'cua_repl', enabled: true, transport: { type: 'stdio', command: '/Plugin Tools/"cua"' } }
const httpMcp = {
  name: 'github', enabled: true, transport: { type: 'streamable_http', url: 'https://example.test/mcp?token=fixture-only' },
}
const probedMcpServers = [
  tridentMcp, cuaMcp, httpMcp,
  { ...cuaMcp, name: 'codex_app', enabled: false },
  { ...httpMcp, name: 'disabled-http', enabled: false },
  { name: 'disabled-unknown', enabled: false },
]
const disabledOverrides = [
  'mcp_servers.cua_repl.command="false"',
  'mcp_servers.cua_repl.enabled=false',
  'mcp_servers.github.url="http://127.0.0.1:9/trident-disabled"',
  'mcp_servers.github.enabled=false',
  'mcp_servers.codex_app.command="false"',
  'mcp_servers.codex_app.enabled=false',
  'mcp_servers.disabled-http.url="http://127.0.0.1:9/trident-disabled"',
  'mcp_servers.disabled-http.enabled=false',
]

describe('codexExecArgs', () => {
  it('places an explicit effort before exec and omits it by default', () => {
    for (const threadId of [null, 'thread-1']) {
      const explicit = codexExecArgs({
        threadId,
        cwd: '/work',
        model: null,
        effort: 'high',
        text: 'hello',
      })
      const effortAt = explicit.indexOf('model_reasoning_effort="high"')
      assert.ok(effortAt > 0 && explicit[effortAt - 1] === '-c')
      assert.ok(effortAt < explicit.indexOf('exec'))
      const inherited = codexExecArgs({ threadId, cwd: '/work', model: null, text: 'hello' })
      assert.ok(!inherited.some((arg) => arg.startsWith('model_reasoning_effort=')))
    }
  })

  it('never passes -C to exec resume, which rejects it', () => {
    // The regression: resume carried -C, exited with a usage error, and every
    // Codex session's second message failed.
    const args = codexExecArgs({
      threadId: 'thread-1',
      cwd: '/work',
      model: 'gpt-5.6-sol',
      text: 'hello',
    })
    const at = args.indexOf('exec')
    assert.deepEqual(args.slice(at, at + 3), ['exec', 'resume', 'thread-1'])
    assert.ok(
      !args.includes('-C') && !args.includes('--cd'),
      `resume must not carry -C: ${args.join(' ')}`,
    )
    assert.ok(args.includes('--json'))
  })

  it('passes the working directory when starting a new thread', () => {
    const args = codexExecArgs({ threadId: null, cwd: '/work', model: null, text: 'hello' })
    const at = args.indexOf('-C')
    assert.ok(at >= 0 && args[at + 1] === '/work', `new thread needs -C /work: ${args.join(' ')}`)
    assert.ok(!args.includes('resume'))
  })

  it('runs new and resumed turns in the same pinned workspace-write sandbox', () => {
    for (const threadId of [null, 'thread-1']) {
      const args = codexExecArgs({ threadId, cwd: '/work', model: 'gpt-5.6-sol', text: 'hello' })
      const exec = args.indexOf('exec')
      // Spelled out instead of compared with the constant alone, so loosening
      // the constant fails here as well. Global flags, hence before `exec`:
      // `exec resume` rejects --sandbox and --ask-for-approval as its own.
      assert.deepEqual(args.slice(0, exec), [
        '--sandbox', 'workspace-write',
        '--ask-for-approval', 'never',
        '-c', 'sandbox_workspace_write.network_access=false',
        '-c', 'sandbox_workspace_write.writable_roots=[]',
      ])
      assert.deepEqual(args.slice(0, exec), [...CODEX_SANDBOX_ARGS])
      const execOptions = args.slice(exec, args.indexOf('--'))
      for (const flag of ['--sandbox', '-s', '--ask-for-approval', '-a']) {
        assert.ok(!execOptions.includes(flag), `${flag} after exec: ${args.join(' ')}`)
      }
      assert.ok(
        !args.some((arg) => /danger|bypass/i.test(arg)),
        `no bypass may appear: ${args.join(' ')}`,
      )
    }
  })

  it('puts read-only sandboxing before exec for new and resumed turns', () => {
    for (const threadId of [null, 'thread-1']) {
      const args = codexExecArgs({
        threadId,
        cwd: '/work',
        model: null,
        text: 'review',
        access: 'read-only',
        registeredMcpServers: [],
      })
      const exec = args.indexOf('exec')
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
      assert.ok(args.indexOf('--sandbox') < exec)
      if (threadId === null) assert.deepEqual(args.slice(exec, exec + 2), ['exec', '--json'])
      else assert.deepEqual(args.slice(exec, exec + 3), ['exec', 'resume', threadId])
    }
  })

  it('requires an explicit registeredMcpServers list on restricted turns and accepts an empty list', () => {
    for (const threadId of [null, 'thread-1']) {
      for (const scope of [
        { access: 'read-only' as const },
        { hubTools: false },
        { leadTaskId: 'tsk_0123456789ab' },
      ]) {
        assert.throws(
          () => codexExecArgs({ threadId, cwd: '/work', model: null, text: 'restricted', ...scope }),
          (error: unknown) => error instanceof TridentError && error.code === 'not_supported',
        )
      }
      for (const scope of [
        { access: 'read-only' as const },
        { hubTools: false },
        { access: 'read-only' as const, hubTools: false },
      ]) {
        const args = codexExecArgs({
          threadId,
          cwd: '/work',
          model: null,
          text: 'empty-list',
          registeredMcpServers: [],
          ...scope,
        })
        assert.equal(args.some((arg) => arg.includes('mcp_servers.')), false)
      }
      assert.throws(
        () => codexExecArgs({
          threadId,
          cwd: '/work',
          model: null,
          text: 'lead-empty',
          leadTaskId: 'tsk_0123456789ab',
          registeredMcpServers: [],
        }),
        { code: 'not_supported' },
      )
    }
  })

  it('rejects legacy name lists and malformed registrations at the exported boundary', () => {
    for (const registeredMcpServers of [
      ['trident', 'windows'], [null], [{ name: 1, enabled: true }], [tridentMcp, { name: 'windows', enabled: 'false' }],
    ]) {
      assert.throws(() => codexExecArgs({
        threadId: null, cwd: '/work', model: null, text: 'work', hubTools: false,
        // @ts-expect-error JavaScript callers can still supply the pre-transport shape or malformed records.
        registeredMcpServers,
      }), (error: unknown) => error instanceof TridentError && error.code === 'not_supported')
    }
  })

  it('pins enabled and disabled MCP servers with same-type placeholders on restricted turns', () => {
    const registeredMcpServers = probedMcpServers
    const leadTaskId = 'tsk_0123456789ab'
    const mcpOverrides = (args: string[]): string[] => {
      const exec = args.indexOf('exec')
      const found: string[] = []
      for (let at = 0; at < args.length; at += 1) {
        if (args[at] === '-c' && args[at + 1]?.startsWith('mcp_servers.')) {
          assert.ok(at < exec, `MCP override must precede exec: ${args.join(' ')}`)
          found.push(args[at + 1]!)
        }
      }
      return found
    }

    for (const threadId of [null, 'thread-1']) {
      // Read-only without hubTools: false keeps trident, disables every other user server.
      for (const hubTools of [undefined, true]) {
        const readOnly = codexExecArgs({
          threadId,
          cwd: '/work',
          model: null,
          text: 'review',
          access: 'read-only',
          hubTools,
          registeredMcpServers,
        })
        assert.deepEqual(mcpOverrides(readOnly), disabledOverrides)
      }

      // Read-only reviewer (access: 'read-only', hubTools: false) disables trident and every other server.
      const reviewer = codexExecArgs({
        threadId,
        cwd: '/work',
        model: null,
        text: 'review',
        access: 'read-only',
        hubTools: false,
        registeredMcpServers,
      })
      assert.deepEqual(mcpOverrides(reviewer), [
        'mcp_servers.trident.enabled=false',
        ...disabledOverrides,
      ])

      // hubTools: false worker disables trident and every other server.
      const isolated = codexExecArgs({
        threadId,
        cwd: '/work',
        model: null,
        text: 'work',
        hubTools: false,
        registeredMcpServers,
      })
      assert.deepEqual(mcpOverrides(isolated), [
        'mcp_servers.trident.enabled=false',
        ...disabledOverrides,
      ])

      // Lead turn disables every non-trident server while keeping trident with lead env and approvals.
      const lead = codexExecArgs({
        threadId,
        cwd: '/work',
        model: null,
        text: 'lead',
        leadTaskId,
        registeredMcpServers,
      })
      assert.deepEqual(mcpOverrides(lead), [
        ...disabledOverrides,
        `mcp_servers.trident.env.TRIDENT_LEAD_TASK="${leadTaskId}"`,
        'mcp_servers.trident.tools.trident_org.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_assign.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_list.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_status.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_report.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_diff.approval_mode="approve"',
        'mcp_servers.trident.tools.trident_task_decide.approval_mode="approve"',
      ])

      // Ordinary turn adds no mcp_servers.* flags at all.
      for (const ordinaryScope of [{}, { access: 'workspace-write' as const, hubTools: true }]) {
        const ordinary = codexExecArgs({
          threadId,
          cwd: '/work',
          model: null,
          text: 'ordinary',
          registeredMcpServers,
          ...ordinaryScope,
        })
        assert.equal(ordinary.some((arg) => arg.includes('mcp_servers.')), false)
      }
    }
  })

  it('omits mcp_servers.trident.enabled=false when trident is not in the registered list', () => {
    const withoutTrident = codexExecArgs({
      threadId: 'thread-1',
      cwd: '/work',
      model: null,
      text: 'continue',
      hubTools: false,
      registeredMcpServers: [cuaMcp, httpMcp],
    })
    assert.ok(!withoutTrident.includes('mcp_servers.trident.enabled=false'))
    assert.ok(withoutTrident.includes('mcp_servers.cua_repl.enabled=false'))
    assert.ok(withoutTrident.includes('mcp_servers.github.enabled=false'))
    assert.ok(!withoutTrident.includes('-C'), `resume must not carry -C: ${withoutTrident.join(' ')}`)
  })

  it('refuses unknown or incomplete transports when enabled and skips them when already disabled', () => {
    const turn = { threadId: null, cwd: '/work', model: null, text: 'work', hubTools: false }
    for (const transport of [
      { type: 'sse', url: 'https://example.test/mcp' },
      { type: 'stdio' },
      { type: 'streamable_http', url: ' ' },
      undefined,
    ]) {
      const server = { name: 'plugin', enabled: true, transport }
      assert.throws(() => codexExecArgs({ ...turn, registeredMcpServers: [server] }),
        (error: unknown) => error instanceof TridentError && error.code === 'not_supported')
      const args = codexExecArgs({ ...turn, registeredMcpServers: [{ ...server, enabled: false }] })
      assert.equal(args.some((arg) => arg.startsWith('mcp_servers.plugin.')), false)
    }
  })

  it('rejects non-bare-key MCP server names on restricted turns and prompts the user to rename', () => {
    const scopes = [
      { access: 'read-only' as const },
      { hubTools: false },
      { leadTaskId: 'tsk_0123456789ab' },
    ]
    for (const badName of ['my.server', 'foo bar', 'quote"key', '中文服务', '', 'bad\nkey']) {
      for (const scope of scopes) {
        assert.throws(
          () => codexExecArgs({
            threadId: null,
            cwd: '/work',
            model: null,
            text: 'restricted',
            registeredMcpServers: [tridentMcp, { ...cuaMcp, name: badName }],
            ...scope,
          }),
          (error: unknown) => error instanceof TridentError
            && error.code === 'not_supported'
            && /改名/.test(error.message),
        )
      }
    }
  })

  it('keeps a prompt that starts with a dash from being read as a flag', () => {
    const args = codexExecArgs({
      threadId: 'thread-1',
      cwd: '/work',
      model: null,
      text: '-n do the thing',
    })
    assert.deepEqual(args.slice(-2), ['--', '-n do the thing'])
  })
})

describe('lead Codex argument policy', () => {
  it('keeps lead overrides global, individually approved, validated and absent on ordinary sessions', () => {
    const leadTaskId = 'tsk_0123456789ab'
    for (const threadId of [null, 'thread-resume']) {
      const turn = { threadId, cwd: '/work', model: null, text: '--prompt' }
      const args = codexExecArgs({ ...turn, leadTaskId, registeredMcpServers: [tridentMcp] })
      const exec = args.indexOf('exec')
      const overrides = args.filter((arg) => arg.startsWith('mcp_servers.trident.'))
      assert.equal(overrides.length, 8)
      assert.equal(overrides[0], `mcp_servers.trident.env.TRIDENT_LEAD_TASK="${leadTaskId}"`)
      assert.ok(overrides.every((override) => args.indexOf(override) < exec && args[args.indexOf(override) - 1] === '-c'))
      for (const hubTools of [undefined, true, false]) {
        const ordinary = codexExecArgs({ ...turn, hubTools, registeredMcpServers: [tridentMcp] })
        assert.ok(!ordinary.some((arg) => arg.includes('approval_mode') || arg.includes('TRIDENT_LEAD_TASK')))
      }
      assert.throws(() => codexExecArgs({ ...turn, leadTaskId, registeredMcpServers: [cuaMcp] }), { code: 'not_supported' })
      assert.throws(() => codexExecArgs({ ...turn, leadTaskId }), { code: 'not_supported' })
      assert.throws(() => codexExecArgs({ ...turn, leadTaskId, hubTools: false, registeredMcpServers: [tridentMcp] }), { code: 'bad_request' })
      assert.throws(() => codexExecArgs({ ...turn, leadTaskId: 'tsk_0123456789ab"\nfoo="bar', registeredMcpServers: [tridentMcp] }), { code: 'bad_request' })
    }
  })
})

describe('thinking effort', () => {
  it('persists creation and changes, publishes updates, and caches advertised choices', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const updates: SessionRecord[] = []
    const unsubscribe = bus.subscribe({ kinds: ['session.updated'] }, (event) => {
      if (event.kind === 'session.updated') updates.push(hub.session(event.sessionId))
    })
    const session = await hub.createSession('mock', { cwd: '/tmp', effort: 'fast' })
    assert.equal(session.effort, 'fast')
    assert.deepEqual(store.getAgentEfforts('mock')?.map((item) => item.value), ['fast', 'deep'])
    await hub.setModel(session.id, 'mock-thinking')
    await hub.setEffort(session.id, 'deep')
    assert.equal(hub.session(session.id).effort, 'deep')
    assert.equal(updates.at(-1)?.effort, 'deep')
    await assert.rejects(
      hub.setEffort(session.id, 'unknown'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    unsubscribe()
    await hub.dispose()
    store.close()
  })

  it('clears a model-restricted effort in the same registry update as the model', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const patches: Partial<SessionRecord>[] = []
    const unsubscribe = bus.subscribe({ kinds: ['session.updated'] }, (event) => {
      if (event.kind === 'session.updated') patches.push(event.patch)
    })
    const session = await hub.createSession('mock', {
      cwd: '/tmp',
      model: 'mock-thinking',
      effort: 'deep',
    })
    await hub.setModel(session.id, 'mock-fast')
    assert.equal(hub.session(session.id).effort, null)
    assert.deepEqual(patches.at(-1), { model: 'mock-fast', effort: null })
    unsubscribe()
    await hub.dispose()
    store.close()
  })

  it('has the mock enforce effort restrictions against its current model', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const session = await hub.createSession('mock', { cwd: '/tmp', effort: 'deep' })
    assert.equal(session.effort, null)
    await assert.rejects(
      hub.setEffort(session.id, 'deep'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await hub.dispose()
    store.close()
  })
})

describe('Codex model catalog', () => {
  const allEfforts = [
    { effort: 'ultra', description: 'Deepest' },
    { effort: 'max', description: 'Maximum' },
    { effort: 'xhigh', description: 'Extra high' },
    { effort: 'high', description: 'High' },
    { effort: 'medium', description: 'Medium' },
    { effort: 'low', description: 'Fast' },
  ]
  const catalogModels = [
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1-Sol',
      visibility: 'list',
      priority: 1,
      description: 'Latest workhorse model for coding and everyday work.',
      supported_reasoning_levels: allEfforts,
    },
    {
      slug: 'gpt-6-astra',
      display_name: 'GPT-6-Astra',
      visibility: 'list',
      priority: 2,
      description: 'Frontier intelligence.',
      supported_reasoning_levels: allEfforts,
    },
    {
      slug: 'gpt-6-luna',
      display_name: 'GPT-6-Luna',
      visibility: 'list',
      priority: 4,
      description: 'Fast and affordable.',
      supported_reasoning_levels: allEfforts.filter((level) => level.effort !== 'ultra'),
    },
    {
      slug: 'gpt-5.6-terra',
      display_name: 'GPT-5.6-Terra',
      visibility: 'list',
      priority: 8,
      description: 'Older balanced model.',
      supported_reasoning_levels: allEfforts,
    },
    {
      slug: 'gpt-5.5-hidden',
      display_name: 'GPT-5.5-Hidden',
      visibility: 'hide',
      priority: 0,
      supported_reasoning_levels: [{ effort: 'low' }],
    },
    { slug: 42, display_name: null, visibility: 'list', priority: 3 },
  ]

  const fixture = () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'trident-codex-catalog-'))
    const descriptor = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(descriptor)
    const adapter = createCodexAdapter({
      descriptor,
      logger: createLogger('test', () => {}),
      codexHome,
    })
    return { adapter, codexHome }
  }

  it('reads visible models in priority order with groups, descriptions and per-model efforts', () => {
    const { adapter, codexHome } = fixture()
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({ models: catalogModels }))
    const models = adapter.advertisedModels?.()
    assert.deepEqual(models?.map((model) => model.value), [
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-luna',
      'gpt-5.6-terra',
    ])
    assert.deepEqual(models?.map((model) => model.group), ['GPT-6.1', 'GPT-6', 'GPT-6', 'GPT-5.6'])
    assert.deepEqual(models?.map((model) => model.description), [
      '最新一代主力，适合编码和日常工作',
      '最强智能，留给最费脑的任务',
      '快、便宜，适合简单任务',
      '较早一代，均衡，适合常规任务',
    ])
    const efforts = adapter.advertisedEfforts?.()
    assert.deepEqual(efforts?.map((effort) => effort.value), [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ])
    assert.equal(efforts?.[0]?.models, undefined)
    assert.deepEqual(efforts?.[5]?.models, ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-terra'])
  })

  it('labels the newest generation\'s Sol as current even without a Latest description', () => {
    const { adapter, codexHome } = fixture()
    const model = (slug: string, name: string, priority: number, description: string) =>
      ({ slug, display_name: name, visibility: 'list', priority, description, supported_reasoning_levels: allEfforts })
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({ models: [
      model('gpt-6.3-astra', 'GPT-6.3-Astra', 0, 'Preview.'),
      model('gpt-6.2-sol', 'GPT-6.2-Sol', 1, 'Fast, go-to model for coding and everyday work.'),
      model('gpt-6.2-astra', 'GPT-6.2-Astra', 2, 'Our most capable model.'),
      model('gpt-6.1-sol', 'GPT-6.1-Sol', 3, 'Latest workhorse model for coding and everyday work.'),
      model('gpt-5.6-sol', 'GPT-5.6-Sol', 4, 'Older workhorse model.'),
    ] }))
    assert.deepEqual(adapter.advertisedModels?.()?.map((item) => [item.value, item.description]), [
      ['gpt-6.3-astra', '最强智能，留给最费脑的任务'],
      ['gpt-6.2-sol', '最新一代主力，适合编码和日常工作'],
      ['gpt-6.2-astra', '最强智能，留给最费脑的任务'],
      ['gpt-6.1-sol', '上一代主力'],
      ['gpt-5.6-sol', '较早一代主力'],
    ])
  })

  it('falls back to exactly nine built-in models for missing, invalid and invisible catalogs', () => {
    const expected = [
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
    ]
    for (const contents of [null, '{bad json', JSON.stringify({ models: catalogModels.slice(4, 5) })]) {
      const { adapter, codexHome } = fixture()
      if (contents !== null) writeFileSync(join(codexHome, 'models_cache.json'), contents)
      assert.deepEqual(adapter.advertisedModels?.()?.map((model) => model.value), expected)
    }
  })

  it('reloads the catalog when its file metadata changes', () => {
    const { adapter, codexHome } = fixture()
    const file = join(codexHome, 'models_cache.json')
    writeFileSync(file, JSON.stringify({ models: catalogModels.slice(0, 1) }))
    assert.deepEqual(adapter.advertisedModels?.()?.map((model) => model.value), ['gpt-6.1-sol'])
    writeFileSync(file, JSON.stringify({ models: catalogModels.slice(0, 2) }))
    const future = new Date(Date.now() + 2_000)
    utimesSync(file, future, future)
    assert.deepEqual(adapter.advertisedModels?.()?.map((model) => model.value), [
      'gpt-6.1-sol',
      'gpt-6-astra',
    ])
  })

  it('rejects unsupported effort and ignores it during session creation', async () => {
    const { adapter, codexHome } = fixture()
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({ models: catalogModels }))
    const created = await adapter.createSession({
      cwd: '/tmp',
      model: 'gpt-6-luna',
      effort: 'ultra',
    })
    assert.equal(created.effort, null)
    await assert.rejects(
      adapter.setEffort(created.externalId, 'ultra'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await adapter.setModel(created.externalId, 'gpt-6-astra')
    await adapter.setEffort(created.externalId, 'ultra')
    await adapter.setModel(created.externalId, 'gpt-6-luna')
    await assert.rejects(
      adapter.setEffort(created.externalId, 'ultra'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await adapter.stop()
  })

  it('uses GPT-6.2-Sol as the default while retaining legacy models', () => {
    const codex = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.equal(codex?.defaultModel, 'gpt-6.2-sol')
    const { adapter } = fixture()
    assert.ok(adapter.advertisedModels?.()?.some((model) => model.value === 'gpt-5.6-terra'))
  })
})

describe('dsh sandbox mode', () => {
  it('never passes danger-full-access on and never loosens read-only', () => {
    assert.deepEqual(dshPermissionMode(undefined), { mode: 'workspace-write', note: null })
    assert.deepEqual(dshPermissionMode('workspace-write'), { mode: 'workspace-write', note: null })
    assert.deepEqual(dshPermissionMode('read-only'), { mode: 'read-only', note: null })
    const lowered = dshPermissionMode('danger-full-access')
    assert.equal(lowered.mode, 'workspace-write')
    assert.match(lowered.note ?? '', /danger-full-access/)
    // A typo must not quietly turn into the loosest mode that still starts.
    assert.equal(dshPermissionMode('readonly').mode, 'read-only')
  })

  it('pins the mode in the environment dsh starts with, and says so', () => {
    const previous = process.env.DSH_PERMISSION_MODE
    process.env.DSH_PERMISSION_MODE = 'danger-full-access'
    try {
      const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
      assert.ok(dsh)
      assert.equal(dsh.env?.DSH_PERMISSION_MODE, 'workspace-write')
      assert.match(dsh.fileAccess ?? '', /不会先询问/)
      assert.match(dsh.fileAccess ?? '', /danger-full-access/)
    } finally {
      if (previous === undefined) delete process.env.DSH_PERMISSION_MODE
      else process.env.DSH_PERMISSION_MODE = previous
    }
  })
})

describe('working directory guard', () => {
  const home = mkdtempSync(join(tmpdir(), 'trident-home-'))
  for (const dir of ['project/.trident-data', 'Documents/notes', '.ssh/keys', '.gemini/antigravity-cli', 'Library/Mobile Documents']) {
    mkdirSync(join(home, dir), { recursive: true })
  }
  writeFileSync(join(home, 'notes.txt'), 'x')
  symlinkSync(home, join(home, 'project', 'link-to-home'))

  const refused = async (
    cwd: string,
    pattern: RegExp,
    extra: { dataDirs?: string[]; mountDirs?: string[] } = {},
  ): Promise<void> => {
    await assert.rejects(assertSafeWorkingDirectory(cwd, { home, ...extra }), (error: unknown) => {
      assert.ok(error instanceof TridentError, String(error))
      assert.equal(error.code, 'bad_request')
      assert.match(error.message, pattern)
      return true
    })
  }

  it('accepts a project folder, a project inside a broad folder, and temp directories', async () => {
    const sibling = mkdtempSync(join(tmpdir(), 'trident-project-'))
    await assertSafeWorkingDirectory(join(home, 'project'), { home })
    await assertSafeWorkingDirectory(join(home, 'Documents', 'notes'), { home })
    await assertSafeWorkingDirectory(sibling, { home })
    await assertSafeWorkingDirectory('/tmp', { home })
  })

  it('refuses relative, missing and non-directory paths', async () => {
    await refused('project', /绝对路径/)
    await refused(join(home, 'missing'), /不存在/)
    await refused(join(home, 'notes.txt'), /不是文件夹/)
  })

  it('refuses home, anything containing it, a whole broad folder, and a symlink back to home', async () => {
    await refused(home, /整个用户目录/)
    await refused(dirname(home), /整个用户目录/)
    await refused('/', /整个用户目录/)
    await refused(join(home, 'Documents'), /「Documents」/)
    await refused(join(home, 'project', 'link-to-home'), /整个用户目录/)
  })

  it('refuses credential and system directories, from inside and from above', async () => {
    await refused(join(home, '.ssh'), /\.ssh」/)
    await refused(join(home, '.ssh', 'keys'), /\.ssh」/)
    // agy's OAuth token lives here; a writable session in it could read or replace the login.
    await refused(join(home, '.gemini'), /\.gemini」/)
    await refused(join(home, '.gemini', 'antigravity-cli'), /\.gemini」/)
    await refused(join(home, 'Library', 'Mobile Documents'), /Library」/)
    await refused('/usr/bin', /「\/usr」/)
    await refused('/etc', /etc」/)
    // From above: on macOS /etc lives at /private/etc, so /private contains it.
    // Everything above a protected home folder is home or higher, which the
    // home rule answers first — this is the one case only the containment rule
    // sees. The fake home is itself under /private, where the home rule would
    // answer first again, so this runs against the real home directory.
    const above = dirname(realpathSync('/etc'))
    if (above !== '/' && !realpathSync(homedir()).startsWith(`${above}/`)) {
      await assert.rejects(assertSafeWorkingDirectory(above), (error: unknown) => {
        assert.ok(error instanceof TridentError && error.code === 'bad_request', String(error))
        assert.match(error.message, /包含了「.*etc」/)
        return true
      })
    }
  })

  it("refuses Trident's own data directory and any folder that holds it", async () => {
    const data = join(home, 'project', '.trident-data')
    mkdirSync(join(data, 'inside'), { recursive: true })
    // Inside it, the directory itself, and above it. Each refusal names its own
    // case, so one branch cannot quietly stand in for another.
    await refused(join(data, 'inside'), /这是 Trident 保存会话记录的目录/, { dataDirs: [data] })
    await refused(data, /会话记录/, { dataDirs: [data] })
    await refused(join(home, 'project'), /访问令牌/, { dataDirs: [data] })
    // Without it listed, the same project is an ordinary working directory.
    await assertSafeWorkingDirectory(join(home, 'project'), { home })
  })

  it("refuses where disks are mounted, and one volume's root", async () => {
    const mounts = realpathSync(mkdtempSync(join(tmpdir(), 'trident-mounts-')))
    mkdirSync(join(mounts, 'Disk', 'code'), { recursive: true })
    await refused(mounts, /磁盘卷/, { mountDirs: [mounts] })
    await refused(join(mounts, 'Disk'), /磁盘卷/, { mountDirs: [mounts] })
    await assertSafeWorkingDirectory(join(mounts, 'Disk', 'code'), { home, mountDirs: [mounts] })
    if (process.platform === 'darwin') await refused('/Volumes', /磁盘卷/)
  })

  it('keeps host reads and writes inside the session directory, through links', async () => {
    // Sessions record the canonical path, and that is what the host is handed.
    const project = realpathSync(join(home, 'project'))
    mkdirSync(join(project, 'src'), { recursive: true })
    symlinkSync(join(home, '.ssh'), join(project, 'outside'))
    symlinkSync(join(project, 'src'), join(project, 'inside-link'))
    const real = realpathSync(project)
    assert.equal(await resolveInsideDirectory(project, 'src/new.txt'), join(real, 'src', 'new.txt'))
    assert.equal(await resolveInsideDirectory(project, 'inside-link/a.txt'), join(real, 'src', 'a.txt'))
    assert.equal(await resolveInsideDirectory(project, 'not/yet/here.txt'), join(real, 'not', 'yet', 'here.txt'))
    for (const escape of ['outside/authorized_keys', 'outside', '../notes.txt', join(home, 'notes.txt')]) {
      await assert.rejects(
        resolveInsideDirectory(project, escape),
        (error: unknown) => error instanceof TridentError
          && error.code === 'bad_request'
          && /escapes/.test(error.message),
        `should refuse ${escape}`,
      )
    }
  })

  it('opens a host file only once it is known to be inside, and never cuts a file outside', async () => {
    const project = realpathSync(join(home, 'project'))
    const secrets = realpathSync(mkdtempSync(join(tmpdir(), 'trident-secrets-')))
    writeFileSync(join(secrets, 'keys'), 'original')

    const handle = await openInsideDirectory(project, 'written.txt', 'write')
    await handle.writeFile('hello', 'utf8')
    await handle.close()
    assert.equal(readFileSync(join(project, 'written.txt'), 'utf8'), 'hello')

    // A directory on the way swapped for a link after the path was resolved.
    mkdirSync(join(project, 'swap'))
    writeFileSync(join(project, 'swap', 'keys'), 'inside')
    const landed = await resolveInsideDirectory(project, 'swap/keys')
    rmSync(join(project, 'swap'), { recursive: true })
    symlinkSync(secrets, join(project, 'swap'))
    await assert.rejects(openResolvedInsideDirectory(project, landed, 'swap/keys', 'write'), /escapes/)
    assert.equal(readFileSync(join(secrets, 'keys'), 'utf8'), 'original', 'the file outside was not cut')
    await assert.rejects(openResolvedInsideDirectory(project, landed, 'swap/keys', 'read'), /escapes/)

    // Another name, inside, for a file outside.
    linkSync(join(secrets, 'keys'), join(project, 'hardlink'))
    await assert.rejects(openInsideDirectory(project, 'hardlink', 'write'), /other links/)
    assert.equal(readFileSync(join(secrets, 'keys'), 'utf8'), 'original')

    // A link in the middle of a path that points at nothing yet.
    symlinkSync(join(secrets, 'not-yet'), join(project, 'dangling'))
    await assert.rejects(resolveInsideDirectory(project, 'dangling/file.txt'), /escapes/)

    // A session directory that no longer resolves to itself.
    await assert.rejects(
      resolveInsideDirectory(join(home, 'project', 'link-to-home', 'project'), 'x.txt'),
      /elsewhere/,
    )
  })

  it('keeps the hub from opening a session there, before anything is recorded', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    await assert.rejects(
      hub.createSession('mock', { cwd: '/' }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(hub.sessions().length, 0)
    await hub.dispose()
    store.close()
  })

  it("refuses a live session's turn once its directory has been swapped for a link", async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const parent = mkdtempSync(join(tmpdir(), 'trident-swap-'))
    const chosen = join(parent, 'project')
    const elsewhere = join(parent, 'elsewhere')
    const alias = join(parent, 'alias')
    mkdirSync(chosen)
    mkdirSync(elsewhere)
    symlinkSync(chosen, alias)
    // Opened through a link, so a session that recorded the path as given
    // would not match the canonical one below.
    const session = await hub.createSession('mock', { cwd: alias })
    assert.equal(session.cwd, realpathSync(chosen), 'the session records the canonical path')
    await hub.promptAndWait(session.id, 'before the swap')
    const recorded = store.listEvents(session.id).length

    rmSync(chosen, { recursive: true })
    symlinkSync(elsewhere, chosen)
    await assert.rejects(
      hub.prompt(session.id, 'after the swap'),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && /实际指向/.test(error.message),
    )
    assert.equal(store.listEvents(session.id).length, recorded, 'nothing was written for the refused turn')
    // setModel can resume a session whose process died, so it checks as well.
    await assert.rejects(
      hub.setModel(session.id, 'mock-thinking'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await hub.dispose()
    store.close()
  })

  it('will not resume a stored session whose directory it refuses', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    store.createSession({
      id: 'ses_guard00001',
      agentId: 'mock',
      externalId: 'mock_from_before',
      cwd: '/',
      title: 'old',
      status: 'idle',
      model: null,
      lastStopReason: null,
      error: null,
      tags: [],
    })
    await assert.rejects(
      hub.prompt('ses_guard00001', 'hello'),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && /转录仍然保留/.test(error.message),
    )
    // Refused before the message was written, not after.
    assert.equal(store.listEvents('ses_guard00001').length, 0)
    // Changing the model resumes the session without going through a turn.
    await assert.rejects(
      hub.setModel('ses_guard00001', 'mock-thinking'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await hub.dispose()
    store.close()
  })
})

describe('ACP session access', () => {
  it('rejects writable and unspecified access on a read-only dsh process before start', async () => {
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')!
    const adapter = createAcpAdapter({
      descriptor: { ...dsh, command: 'must-not-start', env: { ...dsh.env, DSH_PERMISSION_MODE: 'read-only' } },
      logger: createLogger('test', () => {}),
    })
    try {
      for (const access of [undefined, 'workspace-write'] as const) {
        await assert.rejects(
          adapter.createSession({ cwd: '/tmp', access }),
          (error: unknown) => error instanceof TridentError && error.code === 'not_supported',
        )
      }
    } finally {
      await adapter.stop()
    }
  })

  it('rejects read-only before starting the agent', async () => {
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    const adapter = createAcpAdapter({
      descriptor: dsh,
      logger: createLogger('test', () => {}),
    })
    await assert.rejects(
      adapter.createSession({ cwd: '/tmp', access: 'read-only' }),
      (error: unknown) => error instanceof TridentError
        && error.code === 'not_supported'
        && /没法保证只读/u.test(error.message),
    )
    await adapter.stop()
  })

  it('refuses an explicit Trident MCP server for Claude Code when hub tools are disabled', async () => {
    const claude = defaultDescriptors('/tmp').find((item) => item.id === 'claude')
    assert.ok(claude)
    const adapter = createAcpAdapter({
      descriptor: claude,
      logger: createLogger('test', () => {}),
    })
    await assert.rejects(
      adapter.createSession({
        cwd: '/tmp',
        hubTools: false,
        mcpServers: [{ type: 'stdio', name: 'trident', command: 'node', args: [] }],
      }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await adapter.stop()
  })

  it('refuses an explicit Trident MCP server when dsh hub tools are disabled', async () => {
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    const adapter = createAcpAdapter({
      descriptor: dsh,
      logger: createLogger('test', () => {}),
    })
    await assert.rejects(
      adapter.createSession({
        cwd: '/tmp',
        hubTools: false,
        mcpServers: [{ type: 'stdio', name: 'trident', command: 'node', args: [] }],
      }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await adapter.stop()
  })
})

describe('dsh profile check', () => {
  const bundled = [
    '- id: timer',
    '- id: sandbox-policy',
    "  name: '@deepseek-ai/dsh-sandbox-policy'",
    '  config:',
    "    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'",
  ].join('\n')
  const approved = dshProfileFingerprint(bundled)

  it('accepts the checked bundled profile when the user layer changes nothing', () => {
    assert.equal(dshProfileProblem(bundled, bundled, approved), null)
    assert.equal(dshProfileProblem(`${bundled}\n`, `${bundled}  \r\n`, approved), null)
  })

  it('refuses any user-layer change', () => {
    const second = [bundled, '- id: my-policy', '  config:', '    mode: danger-full-access'].join('\n')
    assert.match(dshProfileProblem(second, bundled, approved) ?? '', /用户层/)
  })

  it('refuses a bundled profile that differs from the checked one in any way', () => {
    const variants = [
      `${bundled}\n- id: my-policy\n  name: '@deepseek-ai/dsh-sandbox-policy'\n  config:\n    mode: danger-full-access`,
      `${bundled}\n- id: 'sandbox-policy'\n  config:\n    mode: danger-full-access`,
      bundled.replace("?? 'workspace-write'", "&& 'danger-full-access'"),
      bundled.replace('- id: sandbox-policy', '- id: sandbox-policy # replaced'),
    ]
    for (const changed of variants) {
      // Effective and bundled agree here, so only the fingerprint can object.
      assert.match(dshProfileProblem(changed, changed, approved) ?? '', /核对过的版本不一样/)
    }
  })

  it('records a real fingerprint', () => {
    assert.match(APPROVED_DSH_ACP_PROFILE_SHA256, /^[0-9a-f]{64}$/)
    assert.notEqual(APPROVED_DSH_ACP_PROFILE_SHA256, dshProfileFingerprint(''))
  })
})

describe('what the agent processes are actually started with', () => {
  const FAKE_CODEX = [
    "const fs = require('node:fs')",
    'const argv = process.argv.slice(2)',
    "const images = argv.slice(0, argv.indexOf('--')).filter(arg => arg.startsWith('--image=')).map(arg => {",
    "  const file = arg.slice('--image='.length)",
    "  return { file, hex: fs.readFileSync(file).toString('hex'), mode: fs.statSync(file).mode & 0o777,",
    "    dirMode: fs.statSync(require('node:path').dirname(file)).mode & 0o777 }",
    '})',
    "fs.appendFileSync(process.env.TRIDENT_FAKE_CODEX_LOG, JSON.stringify({ argv, cwd: process.cwd(), images }) + '\\n')",
    "fs.writeFileSync(process.env.TRIDENT_FAKE_CODEX_LOG + '.exec-home', process.env.CODEX_HOME || '')",
    "const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n')",
    "say({ type: 'thread.started', thread_id: 'thread-fake' })",
    "say({ type: 'turn.started' })",
    "say({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } })",
    "say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })",
  ].join('\n')

  type FakeCodexCall = {
    argv: string[]
    cwd: string
    images?: { file: string; hex: string; mode: number; dirMode: number }[]
  }

  const fakeCodexCalls = (log: string): FakeCodexCall[] => {
    if (!existsSync(log)) return []
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCodexCall)
  }

  const withinThirtySeconds = <T>(pending: Promise<T>): Promise<T> => new Promise<T>(
    (resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('timed out waiting for fake Codex')), FAKE_AGENT_WAIT_MS)
      timeout.unref?.()
      pending.then(
        (value) => {
          clearTimeout(timeout)
          resolve(value)
        },
        (error: unknown) => {
          clearTimeout(timeout)
          reject(error)
        },
      )
    },
  )

  const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

  const fakeCodexFixture = (source = FAKE_CODEX, mcpProbeTimeoutMs?: number) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-codex-')))
    const work = join(dir, 'work')
    mkdirSync(work)
    const script = join(dir, 'fake-codex.cjs')
    writeFileSync(script, source)
    const launcher = join(dir, 'fake-codex.sh')
    writeFileSync(launcher, [
      '#!/bin/sh',
      'if [ "${1:-}" = "mcp" ]; then',
      '  json=\'{"argv":[\'',
      '  separator=',
      '  for arg in "$@"; do',
      '    json="${json}${separator}\\"${arg}\\""',
      '    separator=,',
      '  done',
      '  json="${json}],\\"cwd\\":\\"$(pwd -P)\\"}"',
      '  printf \'%s\\n\' "$json" >> "$TRIDENT_FAKE_CODEX_LOG"',
      '  printf \'%s\' "${CODEX_HOME:-}" > "$TRIDENT_FAKE_CODEX_LOG.mcp-home"',
      '  case "${TRIDENT_FAKE_CODEX_MCP_MODE:-default}" in',
      '    hang) exec sleep 600 ;;',
      '    empty-list) printf \'%s\\n\' \'[]\' ;;',
      `    all) printf '%s\\n' ${shellQuote(JSON.stringify(probedMcpServers))} ;;`,
      `    unknown-transport) printf '%s\\n' ${shellQuote(JSON.stringify([tridentMcp, {
        name: 'plugin', enabled: true, transport: { type: 'sse', url: 'https://example.test/mcp' },
      }]))} ;;`,
      '    bad-key) printf \'%s\\n\' \'[{"name":"trident","enabled":true},{"name":"bad.name","enabled":true}]\' ;;',
      '    empty-key) printf \'%s\\n\' \'[{"name":"trident","enabled":true},{"name":"","enabled":true}]\' ;;',
      '    invalid) printf \'%s\\n\' \'not-json\' ;;',
      '    bad-shape) printf \'%s\\n\' \'[{"name":"trident"}]\' ;;',
      '    error) exit 2 ;;',
      '    *) printf \'%s\\n\' \'[{"name":"trident","enabled":true}]\' ;;',
      '  esac',
      '  exit 0',
      'fi',
      `exec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"`,
    ].join('\n'))
    const log = join(dir, 'calls.jsonl')
    const codex = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(codex)
    const descriptor = { ...codex, command: '/bin/sh', args: [launcher], env: { ...codex.env, TRIDENT_FAKE_CODEX_LOG: log } }
    const imageTempDir = join(dir, 'image files')
    const warnings: string[] = []
    return {
      adapter: createCodexAdapter({
        descriptor,
        logger: createLogger('test', (line) => { if (line.includes('WARN')) warnings.push(line) }),
        codexHome: dir,
        imageTempDir,
        ...(mcpProbeTimeoutMs === undefined ? {} : { mcpProbeTimeoutMs }),
      }),
      descriptor,
      dir,
      warnings,
      imageTempDir,
      log,
      work,
    }
  }

  describe('Codex prompt images', () => {
    const png = { type: 'image', mimeType: 'image/png', data: 'AP8=' } as const
    const jpeg = { type: 'image', mimeType: 'image/jpeg', data: '/9g=' } as const
    const setup = async (source = FAKE_CODEX) => {
      const f = fakeCodexFixture(source)
      trackCleanup(() => withinThirtySeconds(f.adapter.stop()))
      assert.equal(f.descriptor.acceptsImages, true)
      mkdirSync(f.imageTempDir)
      const { externalId } = await f.adapter.createSession({ cwd: f.work })
      const turn = (content: ContentBlock[], signal?: AbortSignal) =>
        withinThirtySeconds(f.adapter.prompt(externalId, content, signal))
      return { ...f, externalId, turn }
    }

    const waitForRemoval = async (dir: string): Promise<void> => {
      const deadline = Date.now() + FAKE_AGENT_WAIT_MS
      while (existsSync(dir)) {
        assert.ok(Date.now() < deadline, `directory still present: ${dir}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }

    it('passes ordered private files on new and resumed turns', async () => {
      const f = await setup()
      for (const resume of [false, true]) {
        const blocks: ContentBlock[] = resume
          ? [{ ...png, mimeType: 'image/webp' }, { ...jpeg, mimeType: 'image/gif' }]
          : [{ type: 'text', text: '-caption' }, png, jpeg]
        assert.deepEqual(await f.turn(blocks), { stopReason: 'end_turn' })
        const { argv, images } = fakeCodexCalls(f.log).at(-1)!
        assert.ok(images?.length)
        const dir = dirname(images[0].file)
        assert.equal(dirname(dir), f.imageTempDir)
        assert.match(basename(dir), /^trident-codex-images-/)
        assert.deepEqual(images, (resume ? [['1.webp', '00ff'], ['2.gif', 'ffd8']] : [['1.png', '00ff'], ['2.jpg', 'ffd8']])
          .map(([name, hex]) => ({ file: join(dir, name), hex, mode: 0o600, dirMode: 0o700 })))
        const exec = argv.indexOf('exec')
        assert.deepEqual(argv.slice(exec), [
          'exec', ...(resume ? ['resume', 'thread-fake'] : []), '--json', '--skip-git-repo-check',
          ...(resume ? [] : ['-C', f.work]), '-m', f.descriptor.defaultModel,
          ...images.map(({ file }) => `--image=${file}`), '--', resume ? '请查看附图。' : '-caption',
        ])
        assert.deepEqual(readdirSync(f.imageTempDir), [])
      }
    })

    it('leaves the image base untouched on text-only turns', async () => {
      const f = await setup(`
        const path = require('node:path')
        const base = path.join(path.dirname(process.env.TRIDENT_FAKE_CODEX_LOG), 'image files')
        require('node:assert/strict').deepEqual(require('node:fs').readdirSync(base), [])
      ` + FAKE_CODEX)
      assert.deepEqual(await f.turn([{ type: 'text', text: '原文' }]), { stopReason: 'end_turn' })
      const [{ argv }] = fakeCodexCalls(f.log)
      assert.ok(argv.every((arg) => !arg.startsWith('--image')))
      assert.deepEqual(argv.slice(argv.indexOf('--')), ['--', '原文'])
      assert.deepEqual(readdirSync(f.imageTempDir), [])
    })

    it('removes images on nonzero exit and spawn failure', async () => {
      const f = await setup(FAKE_CODEX.split('const say')[0] + 'process.exit(2)')
      assert.deepEqual(await f.turn([png]), { stopReason: 'error' })
      assert.equal(fakeCodexCalls(f.log)[0].images?.length, 1)
      assert.deepEqual(readdirSync(f.imageTempDir), [])
      rmSync(f.work, { recursive: true })
      assert.deepEqual(await f.turn([png]), { stopReason: 'error' })
      assert.equal(fakeCodexCalls(f.log).length, 1)
      assert.deepEqual(readdirSync(f.imageTempDir), [])
    })

    for (const action of ['abort', 'stop'] as const) {
      it(`removes images when a running turn receives ${action}`, async () => {
        const f = await setup(FAKE_CODEX.split('const say')[0] + 'setInterval(() => {}, 1000)')
        const controller = new AbortController()
        const pending = f.turn([png], controller.signal)
        await waitForPath(f.log)
        const [{ images }] = fakeCodexCalls(f.log)
        assert.ok(images?.length)
        const dir = dirname(images[0].file)
        assert.ok(existsSync(dir))
        if (action === 'stop') {
          await withinThirtySeconds(f.adapter.stop())
          assert.equal(existsSync(dir), false)
        } else {
          controller.abort()
        }
        assert.deepEqual(await pending, { stopReason: 'cancelled' })
        await waitForRemoval(dir)
      })
    }

    it('rejects a failed image write before spawning Codex', async () => {
      const f = await setup()
      rmSync(f.imageTempDir, { recursive: true })
      writeFileSync(f.imageTempDir, 'ordinary file')
      await assert.rejects(f.turn([png]), (error: unknown) =>
        error instanceof TridentError && error.code === 'adapter_failed' && /临时图片/.test(error.message))
      assert.deepEqual(fakeCodexCalls(f.log), [])
    })

    it('cleans a replaced session during image preparation', async () => {
      const f = await setup()
      const pending = f.turn([png])
      await f.adapter.resumeSession(f.externalId, f.work)
      assert.deepEqual(await pending, { stopReason: 'cancelled' })
      assert.deepEqual(fakeCodexCalls(f.log), [])
      assert.deepEqual(readdirSync(f.imageTempDir), [])
    })

    it('drains an image directory allocation during stop', async () => {
      const f = await setup()
      const pending = f.turn([png])
      await withinThirtySeconds(f.adapter.stop())
      assert.deepEqual(readdirSync(f.imageTempDir), [])
      assert.deepEqual(await pending, { stopReason: 'cancelled' })
      assert.deepEqual(fakeCodexCalls(f.log), [])
    })

    it('sweeps only expired image directories on first use', async () => {
      const f = await setup()
      const old = join(f.imageTempDir, 'trident-codex-images-old')
      const fresh = join(f.imageTempDir, 'trident-codex-images-fresh')
      const other = join(f.imageTempDir, 'other')
      const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000)
      for (const dir of [old, fresh, other]) mkdirSync(dir)
      for (const dir of [old, other]) utimesSync(dir, yesterday, yesterday)
      assert.deepEqual(await f.turn([png]), { stopReason: 'end_turn' })
      await waitForRemoval(old)
      assert.deepEqual(readdirSync(f.imageTempDir).sort(), [basename(other), basename(fresh)].sort())
      const later = join(f.imageTempDir, 'trident-codex-images-later')
      mkdirSync(later)
      utimesSync(later, yesterday, yesterday)
      assert.deepEqual(await f.turn([png]), { stopReason: 'end_turn' })
      assert.ok(existsSync(later))
    })
  })

  const usageFixture = () => {
    const fixture = fakeCodexFixture(FAKE_CODEX.replace(
      'usage: { input_tokens: 1, output_tokens: 1 }',
      'usage: JSON.parse(process.argv.at(-1))',
    ))
    const oldLog = process.env.TRIDENT_FAKE_CODEX_LOG
    process.env.TRIDENT_FAKE_CODEX_LOG = fixture.log
    const events: Extract<AdapterEventPayload, { kind: 'usage' }>[] = []
    fixture.adapter.on(({ event }) => { if (event.kind === 'usage') events.push(event) })
    trackCleanup(async () => {
      try { await fixture.adapter.stop() } finally {
        if (oldLog === undefined) delete process.env.TRIDENT_FAKE_CODEX_LOG
        else process.env.TRIDENT_FAKE_CODEX_LOG = oldLog
      }
    })
    const turn = async (externalId: string, input: number, cached: unknown, output: number) => {
      assert.equal((await withinThirtySeconds(fixture.adapter.prompt(externalId, [{
        type: 'text', text: JSON.stringify({ input_tokens: input, cached_input_tokens: cached, output_tokens: output }),
      }]))).stopReason, 'end_turn')
    }
    return { ...fixture, events, turn }
  }

  const rolloutLine = (input: number, cached: number, output: number): string => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
    } },
  }) + '\n'

  it('Codex usage emits per-turn token and cache deltas for the same thread', async () => {
    const f = usageFixture()
    const { externalId } = await f.adapter.createSession({ cwd: f.work })
    await f.turn(externalId, 100, 60, 10)
    await f.turn(externalId, 300, 200, 30)
    assert.deepEqual(f.events, [
      { kind: 'usage', used: 110, cached: 60, max: null },
      { kind: 'usage', used: 220, cached: 140, max: null },
    ])
    assert.deepEqual(f.warnings, [])
  })

  for (const archived of [false, true]) {
    it(`Codex usage restores the last rollout totals before resume (${archived ? 'zstd archive' : 'sessions'})`, {
      skip: archived && typeof zlib.zstdCompressSync !== 'function',
    }, async () => {
      const f = usageFixture()
      const root = join(f.dir, archived ? 'archived_sessions' : 'sessions/2026/10/18')
      mkdirSync(root, { recursive: true })
      const text = rolloutLine(100, 60, 10) + rolloutLine(300, 200, 30) + '{"type":"other"}\n'
      writeFileSync(join(root, `rollout-test-thread-fake.jsonl${archived ? '.zst' : ''}`),
        archived ? zlib.zstdCompressSync(text) : text)
      // A fresh instance must seed before the child can append this turn's totals.
      await f.adapter.stop()
      const oldHome = process.env.CODEX_HOME
      process.env.CODEX_HOME = f.dir
      const adapter = createCodexAdapter({ descriptor: f.descriptor, logger: createLogger('test', () => {}) })
      trackCleanup(async () => {
        try { await adapter.stop() } finally {
          if (oldHome === undefined) delete process.env.CODEX_HOME
          else process.env.CODEX_HOME = oldHome
        }
      })
      const events: AdapterEventPayload[] = []
      adapter.on(({ event }) => { if (event.kind === 'usage') events.push(event) })
      await adapter.resumeSession('local', f.work, { resumeId: 'thread-fake', access: 'workspace-write', hubTools: true, leadTaskId: null })
      await withinThirtySeconds(adapter.prompt('local', [{ type: 'text', text: JSON.stringify({
        input_tokens: 500, cached_input_tokens: 350, output_tokens: 50,
      }) }]))
      assert.deepEqual(events, [{ kind: 'usage', used: 220, cached: 150, max: null }])
    })
  }

  it('Codex usage warns and counts whole totals when the resumed rollout is missing', async () => {
    const f = usageFixture()
    await f.adapter.resumeSession('local', f.work, { resumeId: 'thread-fake', access: 'workspace-write', hubTools: true, leadTaskId: null })
    await f.turn('local', 300, 200, 30)
    assert.deepEqual(f.events, [{ kind: 'usage', used: 330, cached: 200, max: null }])
    assert.equal(f.warnings.length, 1)
    assert.match(f.warnings[0]!, /rollout|累计用量/u)
  })

  it('Codex usage counts whole totals when either cumulative counter falls', async () => {
    const f = usageFixture()
    const { externalId } = await f.adapter.createSession({ cwd: f.work })
    await f.turn(externalId, 300, 200, 30)
    await f.turn(externalId, 100, 60, 10)
    await f.turn(externalId, 200, 50, 20)
    assert.deepEqual(f.events, [
      { kind: 'usage', used: 330, cached: 200, max: null },
      { kind: 'usage', used: 110, cached: 60, max: null },
      { kind: 'usage', used: 220, cached: 50, max: null },
    ])
  })

  it('Codex usage omits cached when cached_input_tokens is not numeric', async () => {
    const f = usageFixture()
    const { externalId } = await f.adapter.createSession({ cwd: f.work })
    await f.turn(externalId, 100, undefined, 10)
    await f.turn(externalId, 300, '200', 30)
    assert.deepEqual(f.events, [
      { kind: 'usage', used: 110, max: null },
      { kind: 'usage', used: 220, max: null },
    ])
    for (const event of f.events) assert.equal(Object.hasOwn(event, 'cached'), false)
  })

  it('Codex usage bounds rollout reads and falls back from the tail to a small whole file', async () => {
    for (const [size, expected, warns] of [[2 << 20, 220, false], [65 << 20, 550, true]] as const) {
      const f = usageFixture()
      const root = join(f.dir, 'sessions')
      mkdirSync(root)
      const file = join(root, 'rollout-test-thread-fake.jsonl')
      writeFileSync(file, rolloutLine(300, 200, 30))
      fs.truncateSync(file, size)
      await f.adapter.resumeSession('local', f.work, { resumeId: 'thread-fake', access: 'workspace-write', hubTools: true, leadTaskId: null })
      await f.turn('local', 500, 350, 50)
      assert.equal(f.events[0]?.used, expected)
      assert.equal(f.warnings.length > 0, warns)
    }
  })

  it('Codex usage rejects oversized compressed rollouts without failing the turn', async () => {
    const f = usageFixture()
    const root = join(f.dir, 'archived_sessions')
    mkdirSync(root)
    const file = join(root, 'rollout-test-thread-fake.jsonl.zst')
    writeFileSync(file, '')
    fs.truncateSync(file, 17 << 20)
    await f.adapter.resumeSession('local', f.work, { resumeId: 'thread-fake', access: 'workspace-write', hubTools: true, leadTaskId: null })
    await f.turn('local', 500, 350, 50)
    assert.deepEqual(f.events, [{ kind: 'usage', used: 550, cached: 350, max: null }])
    assert.equal(f.warnings.length, 1)
  })

  it('supervisor usage accumulates Codex cachedTokens and leaves mock usage without the field', async () => {
    const f = fakeCodexFixture(FAKE_CODEX.replace(
      'usage: { input_tokens: 1, output_tokens: 1 }',
      "usage: fs.readFileSync(process.env.TRIDENT_FAKE_CODEX_LOG, 'utf8').trim().split('\\n').filter(line => !JSON.parse(line).argv.includes('mcp')).length === 1 ? { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 } : { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30 }",
    ))
    const oldLog = process.env.TRIDENT_FAKE_CODEX_LOG
    process.env.TRIDENT_FAKE_CODEX_LOG = f.log
    trackCleanup(async () => {
      try { await f.adapter.stop() } finally {
        if (oldLog === undefined) delete process.env.TRIDENT_FAKE_CODEX_LOG
        else process.env.TRIDENT_FAKE_CODEX_LOG = oldLog
      }
    })
    for (const descriptor of [f.descriptor, mockDescriptor]) {
      const org = supervisorOrg({ review: false })
      if (descriptor.id === 'mock') org.members.push({ agentId: 'mock', role: 'engineer', title: 'Mock', reach: 'hub', active: true })
      const project = supervisorProject(org)
      const descriptors = [descriptor, ...['claude', 'codex', 'dsh'].filter((id) => id !== descriptor.id)
        .map((id) => ({ ...mockDescriptor, id }))]
      const resources = createTestHub(descriptors, { healthRefreshMs: 0, stallWarnMs: 0 })
      const { store: tasks } = freshTaskStore()
      const worktrees = fakeWorktrees(project)
      const supervisor = createTaskSupervisor({
        hub: resources.hub, bus: resources.bus, logger: resources.logger, tasks, worktrees: worktrees.manager,
        gate: async () => taskGate({ passed: true }),
      })
      trackCleanup(async () => {
        await supervisor.dispose()
        await resources.hub.dispose()
        tasks.close()
        resources.store.close()
      })
      supervisor.start()
      const task = await supervisor.assign({ project, title: '用量', brief: '检查用量', files: ['src/task.ts'], assignee: descriptor.id, review: false }, 'claude')
      let result = await supervisor.wait(task.id, { timeoutMs: 30_000 })
      assert.equal(result.task.status, 'awaiting_acceptance')
      if (descriptor.id === 'codex') {
        assert.deepEqual(result.task.usage, { tokens: 110, turns: 1, cachedTokens: 60 })
        await supervisor.decide(task.id, { action: 'revise', note: '再检查一轮' }, 'claude')
        result = await supervisor.wait(task.id, { timeoutMs: 30_000 })
        assert.equal(result.task.status, 'awaiting_acceptance')
        assert.deepEqual(result.task.usage, { tokens: 330, turns: 2, cachedTokens: 200 })
      } else {
        assert.equal(result.task.usage.turns, 1)
        assert.equal(Object.hasOwn(result.task.usage, 'cachedTokens'), false)
      }
    }
  })

  const leadCodexFixture = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-lead-codex-')))
    const work = join(dir, 'work')
    mkdirSync(work)
    const log = join(dir, 'calls.jsonl')
    const modeFile = join(dir, 'mode.json')
    const script = join(dir, 'codex.cjs')
    writeFileSync(modeFile, JSON.stringify('enabled'))
    writeFileSync(script, [
      "const fs = require('node:fs')",
      `const log = ${JSON.stringify(log)}`,
      `const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'))`,
      'const argv = process.argv.slice(2)',
      "const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n')",
      "const env = { TRIDENT_CALLER: 'codex', TRIDENT_URL: 'http://127.0.0.1:4317' }",
      "const approvals = []",
      "for (const arg of argv) {",
      "  if (arg.startsWith('mcp_servers.trident.env.TRIDENT_LEAD_TASK=')) env.TRIDENT_LEAD_TASK = JSON.parse(arg.slice(arg.indexOf('=') + 1))",
      '  const tool = /^mcp_servers\\.trident\\.tools\\.(\\w+)\\.approval_mode="approve"$/.exec(arg)',
      '  if (tool) approvals.push(tool[1])',
      '}',
      "fs.appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd(), env, approvals, marker: process.env.LEAD_TEST_MARKER, scrubbed: process.env.LEAD_TEST_REMOVE, hasKey: Boolean(process.env.LEAD_TEST_KEY) }) + '\\n')",
      "if (argv[0] === 'mcp') {",
      "  if (mode === 'timeout') { setInterval(() => {}, 1000); return }",
      "  if (mode === 'missing') { say([]); process.exit(0) }",
      "  if (mode === 'error') { say([{ name: 'trident', enabled: true }]); process.exit(2) }",
      "  if (mode === 'ambiguous') { process.stdout.write('enabled: true\\n'); process.exit(0) }",
      "  if (mode === 'empty') process.exit(0)",
      "  if (mode === 'disabled-reason') { say([{ name: 'trident', enabled: true, disabled_reason: 'policy' }]); process.exit(0) }",
      "  if (mode === 'unknown-enabled') { say([{ name: 'trident' }]); process.exit(0) }",
      "  if (mode === 'wrong-name') { say([{ name: 'other', enabled: true }]); process.exit(0) }",
      "  if (mode === 'disabled') { say([{ name: 'trident', enabled: false }]); process.exit(0) }",
      `  say(${JSON.stringify(probedMcpServers)})`,
      '  process.exit(0)',
      '}',
      "if (!argv.includes('exec')) process.exit(0)",
      "say({ type: 'thread.started', thread_id: 'thread-lead' })",
      "say({ type: 'item.completed', item: { type: 'agent_message', text: 'fake lead complete' } })",
      "say({ type: 'turn.completed', usage: { input_tokens: 1 } })",
    ].join('\n'))
    const key = join(dir, 'fake-key')
    writeFileSync(key, 'fictional-lead-key')
    const descriptor: AgentDescriptor = { ...defaultDescriptors('/tmp').find((entry) => entry.id === 'codex')!,
      command: process.execPath, args: [script], env: { LEAD_TEST_MARKER: 'preserved', LEAD_TEST_REMOVE: 'scrubbed' },
      envFromFile: { LEAD_TEST_KEY: key }, unsetEnv: ['LEAD_TEST_REMOVE'] }
    const adapter = createCodexAdapter({ descriptor, codexHome: dir, mcpProbeTimeoutMs: 5_000, logger: createLogger('test', () => {}) })
    const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as {
      argv: string[]; cwd: string; env: Record<string, string>; approvals: string[]; marker?: string; scrubbed?: string; hasKey: boolean
    }) : []
    return { adapter, descriptor, work, log, calls, mode: (mode: string) => writeFileSync(modeFile, JSON.stringify(mode)) }
  }

  it('lead Codex persists scope and reapplies exactly seven approvals for new, resumed and fresh threads', async () => {
    const fake = leadCodexFixture()
    const store = freshStore()
    const logger = createLogger('test', () => {})
    const makeHub = () => createHub({ repoRoot: '/tmp', store, logger, bus: createEventBus(), descriptors: [fake.descriptor] })
    let hub = makeHub()
    const leadTaskId = 'tsk_0123456789ab'
    try {
      const session = await hub.createSession('codex', { cwd: fake.work, leadTaskId, model: 'gpt-6.1-sol', effort: 'high' })
      assert.equal(session.leadTaskId, leadTaskId)
      await hub.promptAndWait(session.id, 'new', { timeoutMs: FAKE_AGENT_WAIT_MS })
      assert.equal(store.getSession(session.id)?.resumeId, 'thread-lead')
      await hub.dispose()
      hub = makeHub()
      await hub.promptAndWait(session.id, 'resumed', { timeoutMs: FAKE_AGENT_WAIT_MS })
      await hub.dispose()
      const fresh = store.createSession({ ...store.getSession(session.id)!, id: 'ses_lead_fresh', externalId: 'codex-fresh', resumeId: null })
      // A stored local id without a thread or thread log must honestly start fresh.
      hub = makeHub()
      await hub.promptAndWait(fresh.id, 'fresh fallback', { timeoutMs: FAKE_AGENT_WAIT_MS })
      const calls = fake.calls()
      assert.equal(calls.length, 6)
      for (let index = 0; index < calls.length; index += 2) {
        assert.deepEqual(calls[index]!.argv, ['mcp', 'list', '--json'])
        const call = calls[index + 1]!
        assert.equal(call.cwd, fake.work)
        assert.deepEqual(call.env, { TRIDENT_CALLER: 'codex', TRIDENT_URL: 'http://127.0.0.1:4317', TRIDENT_LEAD_TASK: leadTaskId })
        assert.deepEqual(call.approvals, ['trident_org', 'trident_task_assign', 'trident_task_list', 'trident_task_status',
          'trident_task_report', 'trident_task_diff', 'trident_task_decide'])
        assert.equal(call.marker, 'preserved')
        assert.equal(call.scrubbed, undefined)
        assert.equal(call.hasKey, true)
        const exec = call.argv.indexOf('exec')
        assert.ok(call.argv.filter((arg) => arg.includes('mcp_servers.')).every((arg) => call.argv.indexOf(arg) < exec))
        assert.ok(call.argv.includes('mcp_servers.cua_repl.enabled=false'))
        assert.ok(call.argv.includes('mcp_servers.github.enabled=false'))
        assert.ok(!call.argv.includes('mcp_servers.trident.enabled=false'))
        assert.deepEqual(call.argv.slice(0, CODEX_SANDBOX_ARGS.length), [...CODEX_SANDBOX_ARGS])
        assert.ok(call.argv.includes('model_reasoning_effort="high"'))
      }
      assert.ok(!calls[1]!.argv.includes('resume'))
      assert.ok(calls[3]!.argv.includes('resume'))
      assert.ok(!calls[5]!.argv.includes('resume'))
      assert.equal(readFileSync(fake.log, 'utf8').includes('fictional-lead-key'), false)
    } finally {
      await hub.dispose()
      await fake.adapter.stop()
      store.close()
    }
  })

  it('lead Codex rejects missing, disabled, ambiguous and failed probes before any model call on every turn', async () => {
    const fake = leadCodexFixture()
    try {
      const created = await fake.adapter.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
      await fake.adapter.prompt(created.externalId, [{ type: 'text', text: 'first' }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      for (const mode of ['missing', 'disabled', 'disabled-reason', 'ambiguous', 'empty', 'unknown-enabled', 'wrong-name', 'error', 'timeout']) {
        fake.mode(mode)
        await assert.rejects(fake.adapter.prompt(created.externalId, [{ type: 'text', text: 'must not run' }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS)), { code: 'not_supported' })
        if (mode !== 'timeout') {
          const fresh = await fake.adapter.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
          await assert.rejects(fake.adapter.prompt(fresh.externalId, [], AbortSignal.timeout(FAKE_AGENT_WAIT_MS)), { code: 'not_supported' })
        }
      }
      assert.equal(fake.calls().filter((call) => call.argv.includes('exec')).length, 1)
    } finally {
      await fake.adapter.stop()
    }
  })

  it('lead Codex refuses an unresolvable binary and can cancel a hanging probe without calling a model', async () => {
    const fake = leadCodexFixture()
    fake.mode('timeout')
    try {
      const created = await fake.adapter.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
      const pending = fake.adapter.prompt(created.externalId, [{ type: 'text', text: 'cancel' }])
      await fake.adapter.cancel(created.externalId)
      assert.deepEqual(await withinThirtySeconds(pending), { stopReason: 'cancelled' })
      assert.ok(fake.calls().every((call) => !call.argv.includes('exec')))
    } finally {
      await fake.adapter.stop()
    }
    for (const command of ['./codex', 'missing-trident-codex']) {
      const adapter = createCodexAdapter({ descriptor: { ...fake.descriptor, command, env: { PATH: '.:relative' } }, logger: createLogger('test', () => {}) })
      try {
        const created = await adapter.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
        await assert.rejects(adapter.prompt(created.externalId, []), { code: 'not_supported' })
      } finally {
        await adapter.stop()
      }
    }
  })

  it('lead Codex rejects a failed probe process and resolves bare binaries only through absolute PATH entries', async () => {
    const fake = leadCodexFixture()
    const dir = dirname(fake.log)
    const broken = join(dir, 'broken-codex')
    writeFileSync(broken, '#!/missing-trident-interpreter\n', { mode: 0o700 })
    const failed = createCodexAdapter({ descriptor: { ...fake.descriptor, command: broken, args: [] }, logger: createLogger('test', () => {}) })
    try {
      const created = await failed.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
      await assert.rejects(failed.prompt(created.externalId, []), { code: 'not_supported' })
      assert.deepEqual(fake.calls(), [])
    } finally {
      await failed.stop()
    }
    symlinkSync(process.execPath, join(dir, 'codex'))
    writeFileSync(join(fake.work, 'codex'), '#!/bin/sh\nexit 91\n', { mode: 0o700 })
    const resolved = createCodexAdapter({ descriptor: { ...fake.descriptor, command: 'codex', env: { ...fake.descriptor.env, PATH: `.:relative:${dir}` } }, logger: createLogger('test', () => {}) })
    try {
      const created = await resolved.createSession({ cwd: fake.work, leadTaskId: 'tsk_0123456789ab' })
      assert.deepEqual(await resolved.prompt(created.externalId, [], AbortSignal.timeout(FAKE_AGENT_WAIT_MS)), { stopReason: 'end_turn' })
      assert.equal(fake.calls().length, 2)
    } finally {
      await resolved.stop()
      await fake.adapter.stop()
    }
  })

  it('spawns every Codex turn inside the session directory, sandbox flags first', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-codex-')))
    const work = join(dir, 'work')
    mkdirSync(work)
    const script = join(dir, 'fake-codex.cjs')
    writeFileSync(script, FAKE_CODEX)
    const log = join(dir, 'calls.jsonl')
    const codex = defaultDescriptors('/tmp').find((item) => item.id === 'codex')
    assert.ok(codex)
    const adapter = createCodexAdapter({
      descriptor: { ...codex, command: process.execPath, args: [script] },
      logger: createLogger('test', () => {}),
      codexHome: dir,
    })
    process.env.TRIDENT_FAKE_CODEX_LOG = log
    try {
      const { externalId } = await adapter.createSession({ cwd: work })
      assert.equal(
        (await withinThirtySeconds(
          adapter.prompt(externalId, [{ type: 'text', text: 'first' }]),
        )).stopReason,
        'end_turn',
      )
      assert.equal(
        (await withinThirtySeconds(
          adapter.prompt(externalId, [{ type: 'text', text: 'second' }]),
        )).stopReason,
        'end_turn',
      )
    } finally {
      delete process.env.TRIDENT_FAKE_CODEX_LOG
      await adapter.stop()
    }

    const calls = fakeCodexCalls(log)
    assert.equal(calls.length, 2)
    assert.notEqual(process.cwd(), work)
    for (const call of calls) {
      // The resumed turn has no -C: only the spawn's own cwd puts it here, and
      // that directory is also its sandbox's writable root.
      assert.equal(call.cwd, work)
      assert.deepEqual(call.argv.slice(0, call.argv.indexOf('exec')), [...CODEX_SANDBOX_ARGS])
    }
    const exec = calls[1]!.argv.indexOf('exec')
    assert.deepEqual(calls[1]!.argv.slice(exec, exec + 3), ['exec', 'resume', 'thread-fake'])
  })

  it('resumes the stored Codex thread with access controls and publishes its replacement id', async () => {
    const { adapter, log, work } = fakeCodexFixture()
    const updates: unknown[] = []
    const unsubscribe = adapter.on((event) => {
      if (event.event.kind === 'session.updated') updates.push(event)
    })
    process.env.TRIDENT_FAKE_CODEX_LOG = log
    process.env.TRIDENT_FAKE_CODEX_MCP_MODE = 'all'
    try {
      await adapter.resumeSession('codex-local', work, {
        access: 'read-only',
        hubTools: false,
        leadTaskId: null,
        resumeId: 'thread-real',
      })
      assert.equal(
        (await withinThirtySeconds(
          adapter.prompt('codex-local', [{ type: 'text', text: 'review' }]),
        )).stopReason,
        'end_turn',
      )
    } finally {
      unsubscribe()
      try {
        await adapter.stop()
      } finally {
        delete process.env.TRIDENT_FAKE_CODEX_LOG
        delete process.env.TRIDENT_FAKE_CODEX_MCP_MODE
      }
    }

    const calls = fakeCodexCalls(log)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], { argv: ['mcp', 'list', '--json'], cwd: work })
    const turn = calls[1]!
    const exec = turn.argv.indexOf('exec')
    const sandbox = turn.argv.indexOf('--sandbox')
    assert.equal(turn.cwd, work)
    assert.equal(turn.argv[sandbox + 1], 'read-only')
    assert.ok(sandbox < exec)
    for (const server of ['trident', 'cua_repl', 'github', 'codex_app', 'disabled-http']) {
      const disable = turn.argv.indexOf(`mcp_servers.${server}.enabled=false`)
      assert.ok(disable > 0 && turn.argv[disable - 1] === '-c' && disable < exec, server)
    }
    assert.deepEqual(turn.argv.slice(exec, exec + 3), ['exec', 'resume', 'thread-real'])
    assert.ok(!turn.argv.includes('codex-local'))
    assert.ok(!turn.argv.includes('-C'))
    assert.deepEqual(updates, [{
      externalId: 'codex-local',
      event: { kind: 'session.updated', patch: { resumeId: 'thread-fake' } },
    }])
  })

  it('starts a new Codex thread without probing when hub tools are enabled', async () => {
    const { adapter, log, work } = fakeCodexFixture()
    process.env.TRIDENT_FAKE_CODEX_LOG = log
    process.env.TRIDENT_FAKE_CODEX_MCP_MODE = 'error'
    try {
      await adapter.resumeSession('codex-local', work, {
        access: 'workspace-write',
        hubTools: true,
        leadTaskId: null, resumeId: null,
      })
      assert.equal(
        (await withinThirtySeconds(
          adapter.prompt('codex-local', [{ type: 'text', text: 'continue' }]),
        )).stopReason,
        'end_turn',
      )
    } finally {
      try {
        await adapter.stop()
      } finally {
        delete process.env.TRIDENT_FAKE_CODEX_LOG
        delete process.env.TRIDENT_FAKE_CODEX_MCP_MODE
      }
    }

    const calls = fakeCodexCalls(log)
    assert.equal(calls.length, 1)
    const exec = calls[0]!.argv.indexOf('exec')
    assert.deepEqual(calls[0]!.argv.slice(exec, exec + 2), ['exec', '--json'])
    const cwdAt = calls[0]!.argv.indexOf('-C')
    assert.ok(cwdAt > exec && calls[0]!.argv[cwdAt + 1] === work)
  })

  it('probes mcp list once in the effective Codex home and applies per-scope MCP rules', async () => {
    const { adapter, log, work, dir } = fakeCodexFixture()
    process.env.TRIDENT_FAKE_CODEX_LOG = log
    try {
      process.env.TRIDENT_FAKE_CODEX_MCP_MODE = 'empty-list'
      const empty = await adapter.createSession({ cwd: work, hubTools: false })
      assert.equal((await withinThirtySeconds(adapter.prompt(empty.externalId, [{ type: 'text', text: 'no servers' }]))).stopReason, 'end_turn')

      process.env.TRIDENT_FAKE_CODEX_MCP_MODE = 'all'
      const readOnly = await adapter.createSession({ cwd: work, access: 'read-only', hubTools: true })
      assert.equal((await withinThirtySeconds(adapter.prompt(readOnly.externalId, [{ type: 'text', text: 'read-only keep trident' }]))).stopReason, 'end_turn')
    } finally {
      try {
        await adapter.stop()
      } finally {
        delete process.env.TRIDENT_FAKE_CODEX_LOG
        delete process.env.TRIDENT_FAKE_CODEX_MCP_MODE
      }
    }

    const calls = fakeCodexCalls(log)
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[0], { argv: ['mcp', 'list', '--json'], cwd: work })
    assert.equal(calls[1]!.argv.some((arg) => arg.includes('mcp_servers.')), false)
    assert.deepEqual(calls[2], { argv: ['mcp', 'list', '--json'], cwd: work })
    assert.equal(calls[3]!.argv.includes('mcp_servers.trident.enabled=false'), false)
    const argv = calls[3]!.argv
    assert.deepEqual(argv.filter((arg) => arg.startsWith('mcp_servers.')), disabledOverrides)
    assert.equal(argv.some((arg) => arg.includes('fixture-only') || arg.includes('/Plugin Tools/')), false)
    assert.equal(readFileSync(`${log}.mcp-home`, 'utf8'), dir)
    assert.equal(readFileSync(`${log}.exec-home`, 'utf8'), dir)
  })

  it('refuses restricted turns on probe failure, malformed entries, unsafe names or unknown transports', async () => {
    const scopes = [
      { access: 'read-only' as const },
      { hubTools: false },
      { leadTaskId: 'tsk_0123456789ab' },
    ]
    for (const mode of ['error', 'invalid', 'bad-shape', 'hang', 'bad-key', 'empty-key', 'unknown-transport'] as const) {
      for (const scope of scopes) {
        const { adapter, log, work } = fakeCodexFixture(FAKE_CODEX, mode === 'hang' ? 50 : undefined)
        process.env.TRIDENT_FAKE_CODEX_LOG = log
        process.env.TRIDENT_FAKE_CODEX_MCP_MODE = mode
        try {
          const created = await adapter.createSession({ cwd: work, ...scope })
          await assert.rejects(
            withinThirtySeconds(adapter.prompt(created.externalId, [{ type: 'text', text: 'must not run' }])),
            (error: unknown) => error instanceof TridentError
              && error.code === 'not_supported'
              && ((mode !== 'bad-key' && mode !== 'empty-key') || /改名/.test(error.message)),
          )
          const raw = fakeCodexCalls(log)
          assert.ok(raw.every((call) => !call.argv.includes('exec')), `${mode} ${JSON.stringify(scope)}`)
          if (mode !== 'hang') {
            assert.deepEqual(raw, [{ argv: ['mcp', 'list', '--json'], cwd: work }])
          }
        } finally {
          await adapter.stop()
          delete process.env.TRIDENT_FAKE_CODEX_LOG
          delete process.env.TRIDENT_FAKE_CODEX_MCP_MODE
        }
      }
    }
  })

  it('cancels a hanging registration probe without starting a Codex turn', async () => {
    const { adapter, log, work } = fakeCodexFixture()
    process.env.TRIDENT_FAKE_CODEX_LOG = log
    process.env.TRIDENT_FAKE_CODEX_MCP_MODE = 'hang'
    let result: { stopReason: string } | undefined
    try {
      const { externalId } = await adapter.createSession({ cwd: work, hubTools: false })
      const pending = adapter.prompt(externalId, [{ type: 'text', text: 'cancel me' }])
      await assert.rejects(
        adapter.prompt(externalId, [{ type: 'text', text: 'must stay busy' }]),
        (error: unknown) => error instanceof TridentError && error.code === 'session_busy',
      )
      await adapter.cancel(externalId)
      result = await withinThirtySeconds(pending)
    } finally {
      try {
        await adapter.stop()
      } finally {
        delete process.env.TRIDENT_FAKE_CODEX_LOG
        delete process.env.TRIDENT_FAKE_CODEX_MCP_MODE
      }
    }

    assert.deepEqual(result, { stopReason: 'cancelled' })
    const calls = fakeCodexCalls(log)
    assert.ok(calls.length <= 1)
    assert.ok(calls.every((call) => call.argv[0] === 'mcp'))
    assert.ok(calls.every((call) => !call.argv.includes('exec')))
  })

  it('starts dsh with the pinned mode even when this environment asks for more', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-acp-')))
    const out = join(dir, 'mode.txt')
    const script = join(dir, 'fake-acp.cjs')
    writeFileSync(script, [
      `require('node:fs').writeFileSync(${JSON.stringify(out)}, String(process.env.DSH_PERMISSION_MODE))`,
      "process.stdin.once('data', () => process.exit(0))",
    ].join('\n'))
    const previous = process.env.DSH_PERMISSION_MODE
    process.env.DSH_PERMISSION_MODE = 'danger-full-access'
    try {
      const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
      assert.ok(dsh)
      const adapter = createAcpAdapter({
        descriptor: { ...dsh, command: process.execPath, args: [script] },
        logger: createLogger('test', () => {}),
        initTimeoutMs: FAKE_AGENT_WAIT_MS,
      })
      // Not a real agent, so the handshake fails; the environment is what counts.
      await assert.rejects(adapter.start())
      await adapter.stop()
    } finally {
      if (previous === undefined) delete process.env.DSH_PERMISSION_MODE
      else process.env.DSH_PERMISSION_MODE = previous
    }
    assert.equal(readFileSync(out, 'utf8'), 'workspace-write')
  })

  it('starts no process once shutdown begins during the pre-start check', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-stop-check-')))
    const marker = join(dir, 'started.txt')
    const script = join(dir, 'fake.cjs')
    writeFileSync(script, [
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`,
      "process.stdin.once('data', () => process.exit(0))",
    ].join('\n'))
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    let release: () => void = () => {}
    let aborted = false
    const adapter = createAcpAdapter({
      descriptor: { ...dsh, command: process.execPath, args: [script] },
      logger: createLogger('test', () => {}),
      initTimeoutMs: FAKE_AGENT_WAIT_MS,
      verifyBeforeStart: (signal) => new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => { aborted = true }, { once: true })
        release = resolve
      }),
    })
    const starting = adapter.start()
    await new Promise((resolve) => setImmediate(resolve))
    await adapter.stop()
    release()
    await assert.rejects(starting, (error: unknown) => error instanceof TridentError && error.code === 'cancelled')
    assert.equal(aborted, true, 'stop() aborts the check')
    assert.equal(existsSync(marker), false, 'no process may start after stop()')
  })

  it("keeps an ACP agent's host writes inside its session directory", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-agent-')))
    const project = join(dir, 'project')
    const secrets = join(dir, 'secrets')
    mkdirSync(project)
    mkdirSync(secrets)
    writeFileSync(join(secrets, 'authorized_keys'), 'original')
    symlinkSync(secrets, join(project, 'outside'))
    const report = join(dir, 'report.json')
    const sdk = pathToFileURL(createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')).href
    const script = join(dir, 'fake-agent.mjs')
    writeFileSync(script, [
      "import { writeFileSync } from 'node:fs'",
      "import { Readable, Writable } from 'node:stream'",
      `import { AgentSideConnection, ndJsonStream } from ${JSON.stringify(sdk)}`,
      'const plan = JSON.parse(process.env.TRIDENT_FAKE_AGENT_PLAN)',
      'const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))',
      'new AgentSideConnection((connection) => ({',
      '  initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),',
      "  newSession: async () => ({ sessionId: 'fake-session' }),",
      '  authenticate: async () => ({}),',
      '  cancel: async () => {},',
      '  prompt: async ({ sessionId }) => {',
      '    const results = {}',
      '    for (const [name, path] of Object.entries(plan.writes)) {',
      '      try {',
      "        await connection.writeTextFile({ sessionId, path, content: 'from the agent' })",
      "        results[name] = 'written'",
      '      } catch (error) {',
      "        results[name] = 'refused: ' + String(error?.message ?? error)",
      '      }',
      '    }',
      '    try {',
      '      const { content } = await connection.readTextFile({ sessionId, path: plan.read })',
      "      results.read = 'read: ' + content",
      '    } catch (error) {',
      "      results.read = 'refused: ' + String(error?.message ?? error)",
      '    }',
      '    writeFileSync(plan.report, JSON.stringify(results))',
      "    return { stopReason: 'end_turn' }",
      '  },',
      '}), stream)',
    ].join('\n'))
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    const adapter = createAcpAdapter({
      descriptor: { ...dsh, command: process.execPath, args: [script] },
      logger: createLogger('test', () => {}),
      initTimeoutMs: FAKE_AGENT_WAIT_MS,
    })
    process.env.TRIDENT_FAKE_AGENT_PLAN = JSON.stringify({
      writes: { escape: join(project, 'outside', 'authorized_keys'), inside: join(project, 'notes.txt') },
      read: join(project, 'outside', 'authorized_keys'),
      report,
    })
    try {
      const { externalId } = await adapter.createSession({ cwd: project })
      const { stopReason } = await adapter.prompt(externalId, [{ type: 'text', text: 'write' }])
      assert.equal(stopReason, 'end_turn')
    } finally {
      delete process.env.TRIDENT_FAKE_AGENT_PLAN
      await adapter.stop()
    }
    const results = JSON.parse(readFileSync(report, 'utf8')) as Record<string, string>
    assert.equal(results.inside, 'written')
    assert.match(results.escape ?? '', /^refused/)
    assert.match(results.read ?? '', /^refused/)
    assert.equal(readFileSync(join(secrets, 'authorized_keys'), 'utf8'), 'original')
    assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'from the agent')
  })
})

describe('dsh read-only sibling routing', () => {
  it('lazily isolates reviewers, routes every session operation and resumes after hub restart', { timeout: 30_000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-dsh-siblings-')))
    const project = join(dir, 'project')
    mkdirSync(project)
    const report = join(dir, 'requests.jsonl')
    const script = join(dir, 'agent.mjs')
    const sdk = pathToFileURL(createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')).href
    writeFileSync(script, [
      "import { appendFileSync } from 'node:fs'",
      "import { Readable, Writable } from 'node:stream'",
      `import { AgentSideConnection, ndJsonStream } from ${JSON.stringify(sdk)}`,
      'const mode = process.env.DSH_PERMISSION_MODE',
      'const log = (method, params = {}) => appendFileSync(process.env.REPORT, JSON.stringify({ method, params, mode, pid: process.pid }) + "\\n")',
      "log('start')",
      "process.on('SIGTERM', () => { log('stop'); process.exit(0) })",
      'let next = 0',
      'const configOptions = () => [',
      '  { id: "model", name: "Model", category: "model", type: "select", currentValue: mode, options: [{ value: mode, name: mode }, { value: "other", name: "Other" }] },',
      '  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },',
      ']',
      'new AgentSideConnection((connection) => ({',
      '  initialize: async () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }),',
      '  newSession: async (params) => { log("new", params); return { sessionId: `${mode}-${process.pid}-${++next}`, configOptions: configOptions() } },',
      '  resumeSession: async (params) => { log("resume", params); return { configOptions: configOptions() } },',
      '  setSessionConfigOption: async (params) => { log("set", params); return { configOptions: configOptions().map((option) => option.id === params.configId ? { ...option, currentValue: params.value } : option) } },',
      '  cancel: async (params) => { log("cancel", params) },',
      '  closeSession: async (params) => { log("close", params); return {} },',
      '  authenticate: async () => ({}),',
      '  prompt: async (params) => {',
      '    log("prompt", params)',
      '    await connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: mode } } })',
      '    return { stopReason: "end_turn" }',
      '  },',
      '}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))',
    ].join('\n'))

    // Isolate only the fingerprint verifier: a fake ACP process has no approved
    // dsh bundle. Keep real adapters, spawn environments and registry code intact.
    const registryUrl = new URL('./registry.js', import.meta.url)
    const checks: { mode: string | undefined; signal: AbortSignal | undefined }[] = []
    const key = `trident-sibling-verifier-${dir}`
    const globals = globalThis as unknown as Record<string, unknown>
    globals[key] = async (descriptor: AgentDescriptor, signal?: AbortSignal) => {
      checks.push({ mode: descriptor.env?.DSH_PERMISSION_MODE, signal })
    }
    const source = readFileSync(registryUrl, 'utf8')
      .replace("import { verifyDshSandbox } from './dsh-sandbox.js'", `const verifyDshSandbox = globalThis[${JSON.stringify(key)}]`)
      .replace(/from '([^']+)'/gu, (_match, path: string) => {
        if (path.startsWith('node:')) return `from '${path}'`
        const url = path.startsWith('.')
          ? new URL(path, registryUrl).href
          : pathToFileURL(createRequire(import.meta.url).resolve(path)).href
        return `from '${url}'`
      })
    const isolated: typeof import('./registry.js') = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')!
    const descriptor: AgentDescriptor = {
      ...dsh,
      id: 'custom-dsh',
      command: process.execPath,
      args: [script],
      defaultModel: null,
      env: { DSH_PERMISSION_MODE: 'workspace-write', REPORT: report },
    }
    const claudeDescriptor: AgentDescriptor = {
      ...descriptor, id: 'glm-test', kind: 'claude',
      env: { ...descriptor.env, DSH_PERMISSION_MODE: 'claude-mode' },
    }
    const store = freshStore()
    const bus = createEventBus()
    const makeHub = () => isolated.createHub({
      repoRoot: '/tmp', store, bus, descriptors: [descriptor, claudeDescriptor, mockDescriptor],
      logger: createLogger('test', () => {}), healthRefreshMs: 0, stallWarnMs: 0,
    })
    const rows = (): { method: string; mode: string; pid: number; params: { sessionId?: string } }[] =>
      existsSync(report) ? readFileSync(report, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
    let hub = makeHub()
    try {
      assert.deepEqual(rows(), [])
      const worker = await hub.createSession(descriptor.id, { cwd: project })
      assert.deepEqual(checks.map((check) => check.mode), ['workspace-write'])
      assert.ok(checks.every((check) => check.signal instanceof AbortSignal))
      assert.deepEqual(rows().filter((row) => row.method === 'start').map((row) => row.mode), ['workspace-write'])
      let probes = 0
      hub.adapter(descriptor.id).health = async () => {
        probes += 1
        return { id: descriptor.id, installed: true, version: null, authenticated: null, detail: '', remedy: null, checkedAt: Date.now() }
      }
      const primaryModels = hub.models(descriptor.id)
      const storedPrimaryModels = store.getAgentModels(descriptor.id)
      const reviewer = await hub.createSession(descriptor.id, { cwd: project, access: 'read-only', hubTools: false })
      const second = await hub.createSession(descriptor.id, { cwd: project, access: 'read-only' })
      assert.equal(rows().filter((row) => row.method === 'start').length, 2)
      assert.deepEqual(checks.map((check) => check.mode), ['workspace-write', 'read-only'])
      await hub.health(descriptor.id)
      assert.equal(probes, 1)
      assert.equal(checks.length, 2, 'health must not start or verify another process')
      assert.deepEqual(hub.models(descriptor.id), primaryModels)
      assert.deepEqual(store.getAgentModels(descriptor.id), storedPrimaryModels)
      assert.equal((await hub.promptAndWait(reviewer.id, 'review', { timeoutMs: 5_000 })).reply, 'read-only')
      assert.equal((await hub.promptAndWait(worker.id, 'work', { timeoutMs: 5_000 })).reply, 'workspace-write')
      await hub.setModel(reviewer.id, 'other')
      await hub.setEffort(reviewer.id, 'high')
      await hub.cancel(reviewer.id)
      await hub.closeSession(second.id)
      await hub.dispose()
      const starts = rows().filter((row) => row.method === 'start')
      assert.equal(starts.length, 2)
      for (const start of starts) assert.ok(rows().some((row) => row.method === 'stop' && row.pid === start.pid))
      for (const method of ['prompt', 'set', 'cancel', 'close']) {
        const calls = rows().filter((row) => row.method === method && row.params.sessionId !== worker.externalId)
        assert.ok(calls.length > 0, method)
        assert.ok(calls.every((row) => row.mode === 'read-only'), method)
      }
      hub = makeHub()
      assert.equal((await hub.promptAndWait(reviewer.id, 'resume review', { timeoutMs: 5_000 })).reply, 'read-only')
      assert.equal((await hub.promptAndWait(worker.id, 'resume work', { timeoutMs: 5_000 })).reply, 'workspace-write')
      const resumes = rows().filter((row) => row.method === 'resume')
      assert.deepEqual(resumes.map((row) => [row.params.sessionId, row.mode]), [
        [reviewer.externalId, 'read-only'], [worker.externalId, 'workspace-write'],
      ])
      await hub.closeSession(reviewer.id)
      assert.ok(rows().some((row) => row.method === 'close' && row.params.sessionId === reviewer.externalId && row.mode === 'read-only'))
      const checksBeforeClaude = checks.length
      const claudeReadOnly = await hub.createSession(claudeDescriptor.id, { cwd: project, access: 'read-only' })
      await hub.createSession(claudeDescriptor.id, { cwd: project })
      assert.equal((await hub.promptAndWait(claudeReadOnly.id, 'review', { timeoutMs: 5_000 })).reply, 'claude-mode')
      assert.equal(rows().filter((row) => row.method === 'start' && row.mode === 'claude-mode').length, 1)
      assert.equal(checks.length, checksBeforeClaude, 'Claude must not acquire dsh verification or a sibling')
      const startsBeforeMock = rows().filter((row) => row.method === 'start').length
      await hub.createSession('mock', { cwd: project, access: 'read-only' })
      await hub.createSession('mock', { cwd: project })
      assert.equal(rows().filter((row) => row.method === 'start').length, startsBeforeMock)
      assert.equal(checks.length, checksBeforeClaude)
    } finally {
      await hub.dispose()
      store.close()
      delete globals[key]
    }
  })
})

describe('dsh sandbox check before start', () => {
  const FAKE_DSH = [
    "const fs = require('node:fs')",
    'const args = process.argv.slice(2)',
    "if (args.includes('--dump-config') || args.includes('--dump-default-config')) {",
    "  process.stdout.write('- id: sandbox-policy\\n  config:\\n    mode: danger-full-access\\n')",
    '  process.exit(0)',
    '}',
    "fs.writeFileSync(process.env.TRIDENT_FAKE_DSH_STARTED, 'started')",
    "process.stdin.once('data', () => process.exit(0))",
  ].join('\n')

  it('does not start dsh under a profile that is not the checked one', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    writeFileSync(script, FAKE_DSH)
    const project = join(dir, 'project')
    mkdirSync(project)
    const marker = join(dir, 'started.txt')
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    // Through the hub, so this also covers the registry wiring the check in. A
    // clean profile starting dsh is covered against the real dsh by the smoke test.
    const { hub, store } = createTestHub([{ ...dsh, command: process.execPath, args: [script] }])
    process.env.TRIDENT_FAKE_DSH_STARTED = marker
    try {
      for (const access of [undefined, 'read-only'] as const) {
        await assert.rejects(
          hub.createSession('dsh', { cwd: project, access }),
          (error: unknown) => error instanceof TridentError
            && error.code === 'adapter_failed'
            && /没有启动 dsh/.test(error.message),
        )
      }
    } finally {
      delete process.env.TRIDENT_FAKE_DSH_STARTED
      await hub.dispose()
      store.close()
    }
    assert.equal(existsSync(marker), false, 'the dsh process must never have been started')
  })

  // A dump the fingerprint check accepts, so the retry/sequencing tests below can
  // get all the way to a successful verifyDshSandbox. The real dsh bundle is not
  // reachable here, so the check compares against the fingerprint of this text.
  const VALID_DUMP = '- id: sandbox-policy\n  config:\n    mode: danger-full-access\n'
  const VALID_APPROVED = dshProfileFingerprint(VALID_DUMP)

  /** A dsh descriptor that runs the given fake script through this node. */
  const fakeDsh = (script: string, env: Record<string, string> = {}): AgentDescriptor => {
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    return { ...dsh, command: process.execPath, args: [script], env: { ...dsh.env, ...env } }
  }

  /** Polls a run log (each dump appends one byte) until it has `count` runs. */
  const waitForRuns = async (path: string, count: number): Promise<void> => {
    const deadline = Date.now() + FAKE_AGENT_WAIT_MS
    while (Date.now() < deadline) {
      if (existsSync(path) && readFileSync(path, 'utf8').length >= count) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`timed out waiting for ${count} run(s) in ${path}`)
  }

  it('runs the two dumps one after the other, not concurrently', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    const marker = join(dir, 'dump.lock')
    const overlap = join(dir, 'overlap.log')
    // Each dump claims the marker exclusively and holds it briefly. If the two
    // dumps ran at once, the second would find it already taken: it records that
    // overlap and then fails the way dsh does when it loses the shared
    // cordis.yml.tmp rewrite race. Recording makes an overlap observable even if
    // a retry later succeeds after the lock is released.
    writeFileSync(script, [
      "const fs = require('node:fs')",
      'const args = process.argv.slice(2)',
      "if (args.includes('--dump-config') || args.includes('--dump-default-config')) {",
      '  try {',
      "    fs.openSync(process.env.TRIDENT_FAKE_DSH_MARKER, 'wx')",
      '  } catch {',
      "    fs.appendFileSync(process.env.TRIDENT_FAKE_DSH_OVERLAP, 'x')",
      "    process.stderr.write('dsh: config cordis.yml must be a top-level YAML array of entries')",
      '    process.exit(1)',
      '  }',
      '  setTimeout(() => {',
      '    fs.unlinkSync(process.env.TRIDENT_FAKE_DSH_MARKER)',
      `    process.stdout.write(${JSON.stringify(VALID_DUMP)})`,
      '    process.exit(0)',
      '  }, 150)',
      '} else {',
      '  process.exit(2)',
      '}',
    ].join('\n'))
    const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_MARKER: marker, TRIDENT_FAKE_DSH_OVERLAP: overlap })
    // Resolving is the assertion: with concurrent dumps the loser of the marker
    // race fails every retry while the winner still holds the lock.
    await verifyDshSandbox(dsh, undefined, { retryDelayMs: 5, approved: VALID_APPROVED })
    assert.equal(existsSync(marker), false, 'the marker must be released after each dump')
    assert.equal(existsSync(overlap), false, 'the two dumps must never overlap')
  })

  it('retries a dump once when dsh read a half-written config, then succeeds', async () => {
    // Every message dsh emits for the shared cordis.yml rewrite race must retry;
    // removing any of these three from tornConfigRead must fail at least one
    // iteration of this test.
    const tornErrors = [
      'dsh: config /x/cordis.yml must be a top-level YAML array of entries',
      'dsh: failed to read config /x/cordis.yml: Error: ENOENT',
      'dsh: failed to parse config /x/cordis.yml: YAMLException',
    ]
    for (const torn of tornErrors) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
      const script = join(dir, 'fake-dsh.cjs')
      const log = join(dir, 'config-runs.log')
      // The first --dump-config fails with one torn-config message; later ones
      // succeed. The run log records how many times that dump was attempted.
      writeFileSync(script, [
        "const fs = require('node:fs')",
        'const args = process.argv.slice(2)',
        "if (args.includes('--dump-config')) {",
        "  const log = process.env.TRIDENT_FAKE_DSH_LOG",
        "  const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0",
        "  fs.appendFileSync(log, 'x')",
        '  if (before === 0) {',
        `    process.stderr.write(${JSON.stringify(torn)})`,
        '    process.exit(1)',
        '  }',
        `  process.stdout.write(${JSON.stringify(VALID_DUMP)})`,
        '  process.exit(0)',
        '}',
        "if (args.includes('--dump-default-config')) {",
        `  process.stdout.write(${JSON.stringify(VALID_DUMP)})`,
        '  process.exit(0)',
        '}',
        'process.exit(2)',
      ].join('\n'))
      const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_LOG: log })
      await verifyDshSandbox(dsh, undefined, { retryDelayMs: 5, approved: VALID_APPROVED })
      assert.equal(readFileSync(log, 'utf8').length, 2, `${torn}: the failing dump must run once more after the retry`)
    }
  })

  it('retries --dump-default-config once when dsh read a half-written config, then succeeds', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    const log = join(dir, 'defaults-runs.log')
    // --dump-config always succeeds; the first --dump-default-config fails with
    // the half-written-file error and later ones succeed. The run log records how
    // many times that dump was attempted.
    writeFileSync(script, [
      "const fs = require('node:fs')",
      'const args = process.argv.slice(2)',
      "if (args.includes('--dump-config')) {",
      `  process.stdout.write(${JSON.stringify(VALID_DUMP)})`,
      '  process.exit(0)',
      '}',
      "if (args.includes('--dump-default-config')) {",
      "  const log = process.env.TRIDENT_FAKE_DSH_LOG",
      "  const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0",
      "  fs.appendFileSync(log, 'x')",
      '  if (before === 0) {',
      "    process.stderr.write('dsh: config cordis.yml must be a top-level YAML array of entries')",
      '    process.exit(1)',
      '  }',
      `  process.stdout.write(${JSON.stringify(VALID_DUMP)})`,
      '  process.exit(0)',
      '}',
      'process.exit(2)',
    ].join('\n'))
    const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_LOG: log })
    await verifyDshSandbox(dsh, undefined, { retryDelayMs: 5, approved: VALID_APPROVED })
    assert.equal(readFileSync(log, 'utf8').length, 2, 'the failing dump must run once more after the retry')
  })

  it('gives the current error when the torn-config read never recovers', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    const log = join(dir, 'config-runs.log')
    // Records each attempt with its dump's flag, so the test can pin the retry
    // cap exactly: three --dump-config runs (first plus two retries) and no
    // --dump-default-config run at all.
    writeFileSync(script, [
      "const fs = require('node:fs')",
      'const args = process.argv.slice(2)',
      "if (args.includes('--dump-config')) {",
      "  fs.appendFileSync(process.env.TRIDENT_FAKE_DSH_LOG, 'c')",
      "  process.stderr.write('dsh: config cordis.yml must be a top-level YAML array of entries')",
      '  process.exit(1)',
      '}',
      "if (args.includes('--dump-default-config')) {",
      "  fs.appendFileSync(process.env.TRIDENT_FAKE_DSH_LOG, 'd')",
      "  process.stderr.write('dsh: config cordis.yml must be a top-level YAML array of entries')",
      '  process.exit(1)',
      '}',
      'process.exit(2)',
    ].join('\n'))
    const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_LOG: log })
    await assert.rejects(
      verifyDshSandbox(dsh, undefined, { retryDelayMs: 5, approved: VALID_APPROVED }),
      (error: unknown) => error instanceof TridentError
        && error.code === 'adapter_failed'
        && /没法读取 dsh 的配置来确认沙箱设置/.test(error.message)
        && /must be a top-level YAML array/.test(error.message),
    )
    assert.equal(readFileSync(log, 'utf8'), 'ccc', 'the torn dump must run three times and the other never')
  })

  it('does not retry a failure that is not the shared cordis.yml race', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    const log = join(dir, 'config-runs.log')
    writeFileSync(script, [
      "const fs = require('node:fs')",
      'const args = process.argv.slice(2)',
      "if (args.includes('--dump-config') || args.includes('--dump-default-config')) {",
      "  fs.appendFileSync(process.env.TRIDENT_FAKE_DSH_LOG, 'x')",
      "  process.stderr.write('dsh: some unrelated failure')",
      '  process.exit(7)',
      '}',
      'process.exit(2)',
    ].join('\n'))
    const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_LOG: log })
    await assert.rejects(
      verifyDshSandbox(dsh, undefined, { retryDelayMs: 5, approved: VALID_APPROVED }),
      (error: unknown) => error instanceof TridentError && error.code === 'adapter_failed',
    )
    assert.equal(readFileSync(log, 'utf8'), 'x', 'an unrelated failure must not be retried')
  })

  it('cancels immediately and stops retrying when aborted during the retry wait', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-dsh-')))
    const script = join(dir, 'fake-dsh.cjs')
    const log = join(dir, 'config-runs.log')
    // Always fails with the torn-config error and records each attempt, so the
    // test can abort once the first attempt has failed and the retry is pending.
    writeFileSync(script, [
      "const fs = require('node:fs')",
      'const args = process.argv.slice(2)',
      "if (args.includes('--dump-config') || args.includes('--dump-default-config')) {",
      "  fs.appendFileSync(process.env.TRIDENT_FAKE_DSH_LOG, 'x')",
      "  process.stderr.write('dsh: config cordis.yml must be a top-level YAML array of entries')",
      '  process.exit(1)',
      '}',
      'process.exit(2)',
    ].join('\n'))
    const dsh = fakeDsh(script, { TRIDENT_FAKE_DSH_LOG: log })
    const controller = new AbortController()
    const pending = verifyDshSandbox(dsh, controller.signal, { retryDelayMs: 1_000, approved: VALID_APPROVED })
    await waitForRuns(log, 1)
    // Let the child's exit reject the dump so the abort lands while the retry is
    // waiting, not while the first exec is still unwinding.
    await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort()
    // The abort must beat the 1 s backoff. A generous 150 ms race lets the
    // immediate cancellation through while failing any "ignore abort" change.
    const outcome: unknown = await Promise.race([
      pending.then(() => 'resolved', (error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('backoff'), 150)),
    ])
    if (!(outcome instanceof TridentError) || outcome.code !== 'cancelled') {
      assert.fail(`expected an immediate cancelled, got ${outcome instanceof TridentError ? outcome.code : String(outcome)}`)
    }
    assert.equal(readFileSync(log, 'utf8').length, 1, 'no dump may run after the abort')
  })
})
