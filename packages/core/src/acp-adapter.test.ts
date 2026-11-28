import assert from 'node:assert/strict'
import childProcess, { ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { AdapterEventPayload, AgentDescriptor, CreateSessionOptions, PermissionOption } from '@trident/protocol'
import { createAcpAdapter } from './acp-adapter.js'
import type { AcpAdapterOptions } from './acp-adapter.js'
import { defaultDescriptors } from './agents.js'
import { createEventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import { mockDescriptor } from './mock-adapter.js'
import { createHub } from './registry.js'
import { createTaskSupervisor } from './task-supervisor.js'
import {
  trackCleanup,
  FAKE_AGENT_WAIT_MS,
  freshStore,
  createTestHub,
  taskGate,
  freshTaskStore,
  supervisorOrg,
  supervisorProject,
  fakeWorktrees,
  killTestProcesses,
} from './test-support.js'

describe('hub cancellable session creation', () => {
  it('does not start an adapter when the signal was already aborted', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const adapter = hub.adapter('mock')
    let starts = 0
    let creates = 0
    adapter.start = async () => { starts += 1 }
    adapter.createSession = async () => {
      creates += 1
      return { externalId: 'mock-never', models: [], model: null, efforts: [], effort: null }
    }
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(
      hub.createSession('mock', { cwd: '/tmp' }, controller.signal),
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
    assert.equal(starts, 0)
    assert.equal(creates, 0)
    assert.equal(hub.sessions().length, 0)

    await hub.dispose()
    store.close()
  })

  it('closes an adapter session cancelled after creation without recording or publishing it', async () => {
    const { bus, hub, store } = createTestHub([mockDescriptor])
    const adapter = hub.adapter('mock')
    const controller = new AbortController()
    let enteredCreate: () => void = () => {}
    const entered = new Promise<void>((resolve) => { enteredCreate = resolve })
    let releaseCreate: () => void = () => {}
    const release = new Promise<void>((resolve) => { releaseCreate = resolve })
    const closed: string[] = []
    let createdEvents = 0
    adapter.createSession = async () => {
      enteredCreate()
      await release
      return { externalId: 'mock-cancelled', models: [], model: null, efforts: [], effort: null }
    }
    adapter.closeSession = async (externalId) => { closed.push(externalId) }
    const unsubscribe = bus.subscribe({ kinds: ['session.created'] }, () => {
      createdEvents += 1
    })

    const pending = hub.createSession('mock', { cwd: '/tmp' }, controller.signal)
    await entered
    controller.abort()
    releaseCreate()

    await assert.rejects(
      pending,
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
    assert.deepEqual(closed, ['mock-cancelled'])
    assert.equal(hub.sessions().length, 0)
    assert.equal(createdEvents, 0)

    unsubscribe()
    await hub.dispose()
    store.close()
  })

  it('stops waiting for a pending agent start as soon as the caller aborts', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const adapter = hub.adapter('mock')
    const controller = new AbortController()
    let enteredStart: () => void = () => {}
    const entered = new Promise<void>((resolve) => { enteredStart = resolve })
    let finishStart: () => void = () => {}
    let creates = 0
    // A shared start that is still running: only an abortable wait lets this
    // caller leave before it finishes.
    adapter.start = () => new Promise<void>((resolve) => {
      finishStart = resolve
      enteredStart()
    })
    adapter.createSession = async () => {
      creates += 1
      return { externalId: 'mock-never', models: [], model: null, efforts: [], effort: null }
    }

    const pending = hub.createSession('mock', { cwd: '/tmp' }, controller.signal)
    await entered
    controller.abort()
    const outcome: unknown = await Promise.race([
      pending.then(() => 'resolved', (error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('still pending'), 100)),
    ])
    finishStart()
    assert.ok(
      outcome instanceof TridentError && outcome.code === 'cancelled',
      `expected the create to be cancelled while start was pending, got ${String(outcome)}`,
    )
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(creates, 0)
    assert.equal(hub.sessions().length, 0)

    await hub.dispose()
    store.close()
  })

  it('hands the caller signal to the adapter so a pending create stops waiting', async () => {
    const { hub, store } = createTestHub([mockDescriptor])
    const adapter = hub.adapter('mock')
    const controller = new AbortController()
    let received: AbortSignal | undefined
    let enteredCreate: () => void = () => {}
    const entered = new Promise<void>((resolve) => { enteredCreate = resolve })
    // Like the ACP adapter waiting on session/new: it settles only when the
    // signal it was handed aborts.
    adapter.createSession = (_opts, signal) =>
      new Promise<{ externalId: string; models: never[]; model: null; efforts: never[]; effort: null }>((_resolve, reject) => {
        received = signal
        signal?.addEventListener('abort', () => {
          reject(new TridentError('cancelled', 'the adapter saw the abort'))
        }, { once: true })
        enteredCreate()
      })

    const pending = hub.createSession('mock', { cwd: '/tmp' }, controller.signal)
    await entered
    controller.abort()
    const outcome: unknown = await Promise.race([
      pending.then(() => 'resolved', (error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('still pending'), 100)),
    ])
    assert.ok(
      outcome instanceof TridentError && outcome.code === 'cancelled',
      `expected the adapter to see the abort, got ${String(outcome)}`,
    )
    assert.equal(received?.aborted, true)
    assert.equal(hub.sessions().length, 0)

    await hub.dispose()
    store.close()
  })
})

describe('ACP model selection and cancellable creation', () => {
  const MODEL_OPTION = {
    id: 'model',
    name: '模型',
    type: 'select',
    currentValue: 'A',
    options: [
      { value: 'A', name: '模型 A' },
      { value: 'B', name: '模型 B' },
    ],
  }
  const EFFORT_OPTION = {
    id: 'reasoning-depth',
    category: 'thought_level',
    name: '思考强度',
    type: 'select',
    currentValue: 'medium',
    options: [
      { value: 'medium', name: '中' },
      { value: 'high', name: '高' },
    ],
  }

  const startFakeAgent = (plan: {
    modelOption?: unknown
    effortOption?: unknown
    rejectSet?: boolean
    initializeDelayMs?: number
    newSessionDelayMs?: number
    setDelayMs?: number
  }) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-model-')))
    const project = join(dir, 'project')
    mkdirSync(project)
    const report = join(dir, 'report.jsonl')
    const marker = join(dir, 'marker')
    const started = join(dir, 'started')
    const sdk = pathToFileURL(createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')).href
    const script = join(dir, 'fake-agent.mjs')
    writeFileSync(script, [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs'",
      "import { Readable, Writable } from 'node:stream'",
      `import { AgentSideConnection, ndJsonStream } from ${JSON.stringify(sdk)}`,
      'const plan = JSON.parse(process.env.TRIDENT_FAKE_AGENT_PLAN)',
      "writeFileSync(plan.started, 'started')",
      'const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms ?? 0))',
      'let nextSession = 0',
      'const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))',
      'new AgentSideConnection((connection) => ({',
      '  initialize: async () => {',
      "    appendFileSync(plan.report, JSON.stringify({ method: 'initialize', params: {} }) + '\\n')",
      '    await delay(plan.initializeDelayMs)',
      '    return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }',
      '  },',
      '  newSession: async (params) => {',
      "    const sessionId = `fake-session-${++nextSession}`",
      "    appendFileSync(plan.report, JSON.stringify({ method: 'newSession', params }) + '\\n')",
      '    await delay(plan.newSessionDelayMs)',
      '    const response = { sessionId }',
      '    response.configOptions = [plan.modelOption, plan.effortOption].filter(Boolean)',
      '    return response',
      '  },',
      '  resumeSession: async (params) => {',
      "    appendFileSync(plan.report, JSON.stringify({ method: 'resumeSession', params }) + '\\n')",
      '    return { configOptions: [plan.modelOption, plan.effortOption].filter(Boolean) }',
      '  },',
      '  authenticate: async () => ({}),',
      '  cancel: async () => {},',
      '  prompt: async () => {',
      '    if (!existsSync(plan.marker)) {',
      "      writeFileSync(plan.marker, 'crashed')",
      '      process.exit(0)',
      '    }',
      "    return { stopReason: 'end_turn' }",
      '  },',
      '  setSessionConfigOption: async (params) => {',
      "    appendFileSync(plan.report, JSON.stringify({ method: 'setSessionConfigOption', params }) + '\\n')",
      '    await delay(plan.setDelayMs)',
      "    if (plan.rejectSet) throw new Error('agent refuses to switch model')",
      '    return { configOptions: [{ ...plan.modelOption, currentValue: params.value }] }',
      '  },',
      '  closeSession: async (params) => {',
      "    appendFileSync(plan.report, JSON.stringify({ method: 'closeSession', params }) + '\\n')",
      '    return {}',
      '  },',
      '}), stream)',
    ].join('\n'))
    const dsh = defaultDescriptors('/tmp').find((item) => item.id === 'dsh')
    assert.ok(dsh)
    const adapter = createAcpAdapter({
      descriptor: {
        ...dsh,
        command: process.execPath,
        args: [script],
        // The plan reaches the fake agent through the adapter's own spawn env,
        // not through the test process's environment.
        env: {
          ...dsh.env,
          TRIDENT_FAKE_AGENT_PLAN: JSON.stringify({ ...plan, report, marker, started }),
        },
      },
      logger: createLogger('test', () => {}),
      initTimeoutMs: FAKE_AGENT_WAIT_MS,
    })
    const stop = trackCleanup(() => adapter.stop())
    return { adapter, project, report, started, stop }
  }

  type FixtureProcess = { pid: number; ppid: number }
  // Only process-information commands are mocked. Spawns, signals and exit checks stay real.
  const mockProcessInformation = (owned: () => FixtureProcess[]): (() => void) => {
    const original = childProcess.execFile
    const live = (pid: number): boolean => {
      try { process.kill(pid, 0); return true } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
        throw error
      }
    }
    const patched = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
      const command = values[0]
      if (command !== '/bin/ps' && command !== '/usr/bin/pgrep') return Reflect.apply(original, childProcess, values)
      const args = values[1] as string[]
      const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      void (async () => {
        const pid = Number(args[1])
        let rows = owned()
        const deadline = Date.now() + 500
        while (command === '/bin/ps' && live(pid) && !rows.some((row) => row.pid === pid) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5))
          rows = owned()
        }
        const result = command === '/bin/ps'
          ? rows.some((row) => row.pid === pid && live(pid)) ? `fixture-birth-${pid} S\n` : ''
          : rows.filter((row) => row.ppid === pid && live(row.pid)).map((row) => row.pid).join('\n')
        callback(result ? null : Object.assign(new Error('No owned process'), { code: 1, stderr: '' }), result, '')
      })().catch((error: Error) => callback(error, '', 'fixture inspection failed'))
      return new ChildProcess()
    })
    syncBuiltinESMExports()
    return () => { patched.mock.restore(); syncBuiltinESMExports() }
  }

  const startLegacyFakeAgent = (
    plan: { crashOnce?: boolean; agentId?: string; agentKind?: AgentDescriptor['kind']; permissions?: boolean; rejectSet?: boolean; noResume?: boolean; hangPrompt?: boolean; loadSession?: boolean; captureArgs?: boolean; uniqueSessions?: boolean; descendant?: boolean; replyText?: string } = {},
    permissionOpts: Pick<AcpAdapterOptions, 'permissionPolicy' | 'askPermission' | 'windowsMcpFile'> = {},
  ) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-fake-legacy-model-')))
    const project = join(dir, 'project')
    mkdirSync(project)
    const report = join(dir, 'report.jsonl')
    const marker = join(dir, 'marker')
    const script = join(dir, 'fake-agent.mjs')
    writeFileSync(script, [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const plan = ${JSON.stringify({ ...plan, report, marker })}`,
      "import { spawn } from 'node:child_process'",
      "const descendant = plan.descendant ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true }) : null",
      "if (descendant) process.on('SIGTERM', () => { if (descendant.exitCode !== null || descendant.signalCode !== null) process.exit(0); descendant.once('exit', () => process.exit(0)); descendant.kill('SIGTERM') })",
      "if (plan.captureArgs || plan.agentKind === 'gemini') appendFileSync(plan.report, JSON.stringify({ method: 'spawn', params: { args: process.argv.slice(2), pid: process.pid, childPid: descendant?.pid } }) + '\\n')",
      "const sessionId = plan.uniqueSessions ? `fake-session-${process.pid}` : 'fake-session'",
      "let currentModel = 'A'",
      'let pendingPrompt = null',
      'const models = () => ({',
      "  availableModels: [",
      "    { modelId: 'A', name: '模型 A', description: 'A description' },",
      "    { modelId: 'B', name: '模型 B', description: 'B description' },",
      '  ],',
      '  currentModelId: currentModel,',
      '})',
      "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')",
      "const fail = (id, method) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }) + '\\n')",
      'const lines = createInterface({ input: process.stdin })',
      "lines.on('line', (line) => {",
      '  const request = JSON.parse(line)',
      "  if (request.method === 'session/cancel' && pendingPrompt !== null) {",
      "    reply(pendingPrompt, { stopReason: 'cancelled' })",
      '    pendingPrompt = null',
      '    return',
      '  }',
      "  if (!('id' in request)) return",
      "  if (request.id === 'permission-test' && !request.method) {",
      "    appendFileSync(plan.report, JSON.stringify({ method: 'permissionResult', params: request.result }) + '\\n')",
      "    reply(pendingPrompt, { stopReason: 'end_turn' })",
      '    pendingPrompt = null',
      "  } else if (request.method === 'initialize') {",
      "    reply(request.id, { protocolVersion: 1, agentCapabilities: { loadSession: Boolean(plan.loadSession), sessionCapabilities: { ...(plan.noResume || plan.loadSession ? {} : { resume: {} }), close: {} } } })",
      "  } else if (request.method === 'session/new') {",
      "    appendFileSync(plan.report, JSON.stringify({ method: 'newSession', params: request.params }) + '\\n')",
      "    reply(request.id, { sessionId, models: models() })",
      "  } else if (request.method === 'session/resume' || request.method === 'session/load') {",
      "    appendFileSync(plan.report, JSON.stringify({ method: request.method === 'session/load' ? 'loadSession' : 'resumeSession', params: request.params }) + '\\n')",
      "    if (request.method === 'session/load') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old history' } } } }) + '\\n')",
      '    reply(request.id, { models: models() })',
      "  } else if (request.method === 'session/set_model') {",
      "    appendFileSync(plan.report, JSON.stringify({ method: 'setSessionModel', params: request.params }) + '\\n')",
      "    if (plan.rejectSet && request.params.modelId === 'bad') { fail(request.id, request.method); return }",
      '    currentModel = request.params.modelId',
      '    reply(request.id, {})',
      "  } else if (request.method === 'session/prompt') {",
      "    if (request.params.prompt.some(block => block.type === 'image')) appendFileSync(plan.report, JSON.stringify({ method: 'imagePrompt', params: request.params }) + '\\n')",
      '    if (plan.crashOnce && !existsSync(plan.marker)) {',
      "      writeFileSync(plan.marker, 'crashed')",
      '      process.exit(0)',
      '    }',
      "    if (plan.hangPrompt) { pendingPrompt = request.id; appendFileSync(plan.report, JSON.stringify({ method: 'pendingPrompt', params: {} }) + '\\n'); return }",
      '    if (plan.permissions) {',
      '      pendingPrompt = request.id',
      '      const spec = JSON.parse(request.params.prompt[0].text)',
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'permission-test', method: 'session/request_permission', params: { sessionId: request.params.sessionId, toolCall: { toolCallId: 'edit-test', title: '权限测试', ...spec.toolCall }, options: spec.options } }) + '\\n')",
      '    } else {',
      "      if (plan.replyText) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: plan.replyText } } } }) + '\\n')",
      "      reply(request.id, { stopReason: 'end_turn' })",
      '    }',
      "  } else if (request.method === 'session/close') {",
      "    appendFileSync(plan.report, JSON.stringify({ method: 'closeSession', params: request.params }) + '\\n')",
      '    reply(request.id, {})',
      '  } else {',
      '    fail(request.id, request.method)',
      '  }',
      '})',
    ].join('\n'))
    const claude = defaultDescriptors('/tmp').find((item) => item.id === 'claude')
    assert.ok(claude)
    const key = join(dir, 'fake-key')
    writeFileSync(key, 'fictional-gemini-key', { mode: 0o600 })
    const gemini = plan.agentKind === 'gemini'
    const binary = join(dir, 'gemini')
    const codex = join(dir, 'codex')
    const quote = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'"
    const launches: FixtureProcess[] = []
    const wrappedLaunches: { args: string[]; env: NodeJS.ProcessEnv; config: string }[] = []
    const previousPath = process.env.PATH
    let restoreInspector = () => {}
    let restoreSpawn = () => {}
    if (gemini) {
      process.env.PATH = `${dir}:${previousPath ?? '/usr/bin:/bin'}`
      writeFileSync(binary, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(script)} "$@"
`, { mode: 0o700 })
      writeFileSync(codex, `#!/bin/sh
case "$*" in
  *--version) printf '0.64.0\\n'; exit 0 ;;
  */usr/bin/true) exit 0 ;;
esac
while [ "$1" != '--' ]; do shift; done
shift
# Run the Gemini wrapper through the platform shell: executing the script file itself would also
# wait in the OS exec-check queue, and the whole launch must fit the adapter's initialize bound.
if [ "$1" = /usr/bin/env ] && [ "$2" = -u ] && [ "$4" = ${quote(binary)} ]; then
  unset_name=$3
  shift 4
  exec /usr/bin/env -u "$unset_name" /bin/sh ${quote(binary)} "$@"
fi
exec "$@"
`, { mode: 0o700 })
      restoreInspector = mockProcessInformation(() => [...launches, ...recorded(report)
        .filter((row) => row.method === 'spawn')
        .flatMap((row) => [{ pid: row.params.pid as number, ppid: process.pid },
          ...(row.params.childPid ? [{ pid: row.params.childPid as number, ppid: row.params.pid as number }] : [])])])
      const original = childProcess.spawn
      const patched = mock.method(childProcess, 'spawn', (...values: unknown[]) => {
        if (values[0] === 'codex') {
          const args = values[1] as string[]
          const env = (values[2] as { env: NodeJS.ProcessEnv }).env
          assert.equal(args[0], 'sandbox')
          assert.equal(args[1], '-P')
          assert.ok(['gemini_worker', 'gemini_reviewer'].includes(args[2]!))
          assert.equal(args[3], '-C')
          assert.equal(args[5], '--')
          // Proxy variables pass through when the hub has them; nothing else beyond this list may.
          const proxyNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
          assert.deepEqual(Object.keys(env).filter((name) => !proxyNames.includes(name)).sort(), ['PATH', 'HOME', 'GEMINI_CLI_HOME', 'TMPDIR', 'XDG_CACHE_HOME', 'GEMINI_API_KEY', 'CODEX_HOME'].sort())
          for (const name of proxyNames.filter((name) => name in env)) assert.equal(env[name], process.env[name])
          assert.equal(env.GEMINI_API_KEY, 'fictional-gemini-key')
          const { GEMINI_API_KEY: _secret, ...safeEnv } = env
          const config = readFileSync(join(env.CODEX_HOME!, 'config.toml'), 'utf8')
          // Codex refuses the whole config when a table repeats a key, so no generated profile may.
          const keysByTable = new Map<string, Set<string>>()
          let table = ''
          for (const line of config.split('\n')) {
            const header = /^\[(.+)\]$/u.exec(line)
            if (header) { table = header[1]!; continue }
            const key = /^("(?:[^"\\]|\\.)*"|[\w.-]+)\s*=/u.exec(line)?.[1]
            if (!key) continue
            const keys = keysByTable.get(table) ?? new Set<string>()
            assert.ok(!keys.has(key), `duplicate key ${key} in [${table}]`)
            keys.add(key)
            keysByTable.set(table, keys)
          }
          wrappedLaunches.push({ args, env: safeEnv, config })
        }
        // Running the scripted codex under the platform shell keeps its own exec out of the OS exec-check queue.
        const launch = values[0] === 'codex' ? ['/bin/sh', [codex, ...(values[1] as string[])], ...values.slice(2)] : values
        const child = Reflect.apply(original, childProcess, launch) as ChildProcess
        if (values[0] === 'codex' && child.pid) launches.push({ pid: child.pid, ppid: process.pid })
        return child
      })
      syncBuiltinESMExports()
      restoreSpawn = () => { patched.mock.restore(); syncBuiltinESMExports() }
    }
    const adapter = createAcpAdapter({
      ...(gemini && { geminiSession: { id: 'ses_fixture', cwd: project, access: 'workspace-write' as const, hubTools: true } }),
      descriptor: {
        ...claude,
        id: plan.agentId ?? claude.id,
        kind: plan.agentKind ?? claude.kind,
        ...(plan.agentKind === 'gemini' && { envFromFile: { GEMINI_API_KEY: key } }),
        command: gemini ? binary : process.execPath,
        args: gemini ? ['--acp'] : [script],
        env: { ...claude.env, PATH: `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      },
      logger: createLogger('test', () => {}),
      initTimeoutMs: FAKE_AGENT_WAIT_MS,
      ...permissionOpts,
    })
    const stop = trackCleanup(async () => {
      try { await adapter.stop() } finally {
        try {
          // Detached descendants may outlive an adapter that failed during teardown.
          if (existsSync(report)) {
            const pids = readFileSync(report, 'utf8').trim().split('\n').filter(Boolean)
              .map((line) => JSON.parse(line) as { method: string; params: { childPid?: number } })
              .filter((entry) => entry.method === 'spawn')
              .flatMap((entry) => entry.params.childPid ? [entry.params.childPid] : [])
            await killTestProcesses(pids)
          }
        } finally {
          restoreSpawn()
          restoreInspector()
          if (gemini) {
            if (previousPath === undefined) delete process.env.PATH
            else process.env.PATH = previousPath
          }
        }
      }
    })
    return { adapter, project, report, wrappedLaunches, stop }
  }

  const recorded = (report: string): { method: string; params: Record<string, unknown> }[] => {
    if (!existsSync(report)) return []
    return readFileSync(report, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
  }

  it('forwards ordered image prompts from the hub to Claude ACP and stores identical user content', { timeout: FAKE_AGENT_WAIT_MS * 4 }, async () => {
    const fake = startLegacyFakeAgent()
    const { hub, store } = createTestHub([fake.adapter.descriptor], { healthRefreshMs: 0 })
    try {
      const record = await hub.createSession('claude', { cwd: fake.project }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      const images = [{ mimeType: 'image/png', data: 'AQ==' }, { mimeType: 'image/webp', data: 'Ag==' }]
      const blocks = images.map(image => ({ type: 'image', ...image }))
      const from = { actor: 'hub', via: 'prompt' } as const
      for (const text of ['caption', '']) {
        const turn = await hub.promptAndWait(record.id, text, { images, from, timeoutMs: FAKE_AGENT_WAIT_MS })
        assert.equal(turn.stopReason, 'end_turn')
        const expected = text ? [{ type: 'text', text }, ...blocks] : blocks
        assert.deepEqual(recorded(fake.report).filter(entry => entry.method === 'imagePrompt').at(-1)?.params.prompt, expected)
        const message = hub.events(record.id).filter(event => event.kind === 'message' && event.role === 'user').at(-1)
        assert.ok(message?.kind === 'message')
        assert.deepEqual(message.content, expected)
        assert.deepEqual(message.from, from)
      }
    } finally {
      await hub.dispose()
      store.close()
      await fake.stop()
    }
  })

  describe('Gemini isolated adapter lifecycle', () => {
    const spawns = (report: string) => recorded(report).filter((entry) => entry.method === 'spawn')
    const assertGone = (report: string): void => {
      const started = spawns(report)
      assert.ok(started.length > 0)
      for (const { params } of started) {
        const pid = params.pid as number
        const childPid = params.childPid as number
        assert.ok(Number.isSafeInteger(pid) && pid > 0)
        assert.ok(Number.isSafeInteger(childPid) && childPid > 0)
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
        assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
        if (process.platform !== 'win32') {
          assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })
          assert.throws(() => process.kill(-childPid, 0), { code: 'ESRCH' })
        }
      }
    }

    it('releases closed Gemini sessions and refuses all work without spawning or appending turns', async () => {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini',
        uniqueSessions: true, loadSession: true, descendant: true })
      const { hub, store } = createTestHub([fake.adapter.descriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
      try {
        const record = await hub.createSession('gemini', { cwd: fake.project })
        assert.equal(spawns(fake.report).length, 1)
        assert.doesNotThrow(() => process.kill(spawns(fake.report)[0]!.params.pid as number, 0))
        await hub.closeSession(record.id)
        assert.equal(hub.session(record.id).status, 'closed')
        assertGone(fake.report)

        const transcript = hub.events(record.id)
        await assert.rejects(hub.prompt(record.id, 'must not be recorded'), { code: 'session_not_found' })
        await assert.rejects(hub.setModel(record.id, 'B'), { code: 'session_not_found' })
        await assert.rejects(hub.setEffort(record.id, 'high'), { code: 'session_not_found' })
        assert.deepEqual(hub.events(record.id), transcript)
        await hub.cancel(record.id)
        await hub.closeSession(record.id)
        await hub.deleteSession(record.id)
        assert.equal(store.getSession(record.id), null)
        assert.equal(spawns(fake.report).length, 1)
        assertGone(fake.report)
      } finally {
        await hub.dispose()
        await fake.stop()
        store.close()
      }
    })

    it('reaps a failed Gemini recovery before rejecting and deletes without another spawn', async () => {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini',
        uniqueSessions: true, noResume: true, descendant: true })
      const store = freshStore()
      const bus = createEventBus()
      const logger = createLogger('test', () => {})
      const makeHub = () => createHub({ repoRoot: '/tmp', store, bus, logger,
        descriptors: [fake.adapter.descriptor], healthRefreshMs: 0, stallWarnMs: 0 })
      let hub = makeHub()
      try {
        const record = await hub.createSession('gemini', { cwd: fake.project })
        await hub.dispose()
        assertGone(fake.report)
        hub = makeHub()
        const transcript = hub.events(record.id)
        await assert.rejects(hub.prompt(record.id, 'cannot resume'), { code: 'not_supported' })
        assert.equal(spawns(fake.report).length, 2)
        // Check before any close, delete or dispose can hide a leaked recovery process.
        assertGone(fake.report)
        assert.deepEqual(hub.events(record.id), transcript)
        await hub.deleteSession(record.id)
        assert.equal(store.getSession(record.id), null)
        assert.equal(spawns(fake.report).length, 2)
        assertGone(fake.report)
      } finally {
        await hub.dispose()
        await fake.stop()
        store.close()
      }
    })

    it('refuses Gemini sessions closed before restart without starting an adapter', async () => {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini',
        uniqueSessions: true, loadSession: true, descendant: true })
      const store = freshStore()
      const bus = createEventBus()
      const logger = createLogger('test', () => {})
      const makeHub = () => createHub({ repoRoot: '/tmp', store, bus, logger,
        descriptors: [fake.adapter.descriptor], healthRefreshMs: 0, stallWarnMs: 0 })
      let hub = makeHub()
      try {
        const record = await hub.createSession('gemini', { cwd: fake.project })
        await hub.closeSession(record.id)
        await hub.dispose()
        assertGone(fake.report)
        hub = makeHub()
        const transcript = hub.events(record.id)
        await assert.rejects(hub.prompt(record.id, 'cannot reopen'), { code: 'session_not_found' })
        await assert.rejects(hub.setModel(record.id, 'B'), { code: 'session_not_found' })
        await assert.rejects(hub.setEffort(record.id, 'high'), { code: 'session_not_found' })
        assert.deepEqual(hub.events(record.id), transcript)
        await hub.cancel(record.id)
        await hub.closeSession(record.id)
        await hub.deleteSession(record.id)
        assert.equal(spawns(fake.report).length, 1)
        assertGone(fake.report)
      } finally {
        await hub.dispose()
        await fake.stop()
        store.close()
      }
    })

    it('preserves Gemini creation errors and reaps every started process before rejecting', async () => {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini',
        uniqueSessions: true, rejectSet: true, descendant: true })
      const { hub, store } = createTestHub([fake.adapter.descriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
      try {
        await assert.rejects(hub.createSession('gemini', { cwd: fake.project, model: 'bad' }), (error: unknown) => {
          assert.ok(error instanceof TridentError)
          assert.equal(error.code, 'adapter_failed')
          assert.equal(error.message, 'gemini 新建会话后没能把模型切到「bad」。')
          assert.match(String(error.detail), /Method not found: session\/set_model/u)
          return true
        })
        assert.equal(spawns(fake.report).length, 1)
        assert.equal(hub.sessions().length, 0)
        assertGone(fake.report)
      } finally {
        await hub.dispose()
        await fake.stop()
        store.close()
      }
    })

    it('skips non-Gemini adapters when cancelling, closing or deleting an already closed session', async () => {
      const { hub, store } = createTestHub([mockDescriptor], { healthRefreshMs: 0, stallWarnMs: 0 })
      const adapter = hub.adapter('mock')
      const close = mock.method(adapter, 'closeSession')
      const cancel = mock.method(adapter, 'cancel')
      try {
        const record = await hub.createSession('mock', { cwd: '/tmp' })
        await hub.closeSession(record.id)
        const cancels = cancel.mock.callCount()
        await hub.cancel(record.id)
        await hub.closeSession(record.id)
        await hub.deleteSession(record.id)
        assert.equal(close.mock.callCount(), 1)
        assert.equal(cancel.mock.callCount(), cancels)
        assert.equal(store.getSession(record.id), null)
      } finally {
        close.mock.restore()
        cancel.mock.restore()
        await hub.dispose()
        store.close()
      }
    })
  })

  it('automatically bounds Claude task executor permissions on new and resumed sessions', async () => {
    const options: PermissionOption[] = [
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
      { optionId: 'once', name: 'Once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ]
    for (const policy of ['ask', 'allow', 'deny'] as const) {
      let asked = 0
      const { adapter, project, report, stop } = startLegacyFakeAgent(
        { permissions: true, agentId: 'glm' },
        { permissionPolicy: policy, askPermission: async () => { asked++; return 'always' } },
      )
      const events: AdapterEventPayload[] = []
      adapter.on(({ event }) => events.push(event))
      const outside = join(dirname(project), 'outside')
      mkdirSync(outside)
      symlinkSync(outside, join(project, 'external'))
      symlinkSync(join(outside, 'missing'), join(project, 'dangling'))
      symlinkSync(project, join(project, 'internal'))
      writeFileSync(join(project, 'existing.ts'), '')
      const sibling = project + '-sibling'
      mkdirSync(sibling)
      const check = async (
        toolCall: Record<string, unknown>,
        expected: string | null,
        offered = options,
      ): Promise<void> => {
        events.length = 0
        await adapter.prompt('fake-session', [{ type: 'text', text: JSON.stringify({ toolCall, options: offered }) }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
        const result = recorded(report).filter((entry) => entry.method === 'permissionResult').at(-1)
        assert.deepEqual(result?.params, { outcome: expected === null
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: expected } })
        assert.equal(events[0]?.kind, 'permission.request')
        const request = events[0]
        const resolved = events[1]
        assert.ok(request?.kind === 'permission.request' && resolved?.kind === 'permission.resolved')
        assert.equal(resolved.requestId, request.requestId)
        assert.equal(resolved.optionId, expected)
        assert.equal(resolved.outcome, expected === null ? 'cancelled' : 'selected')
        assert.equal(resolved.decidedBy, 'policy')
      }
      try {
        await adapter.createSession({ cwd: project, access: 'workspace-write', hubTools: false }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
        for (const path of ['existing.ts', 'new/deep/file.ts', project, join(project, 'absolute.ts'), 'internal/new.ts']) {
          await check({ kind: 'edit', locations: [{ path }] }, 'once')
        }
        for (const path of [join(outside, 'file.ts'), '../outside/file.ts', 'external/new/deep/file.ts', 'dangling', 'dangling/file.ts', join(sibling, 'file.ts')]) {
          await check({ kind: 'edit', locations: [{ path }] }, 'reject')
        }
        await check({ kind: 'edit', locations: [{ path: 'existing.ts' }, { path: '../outside/file.ts' }] }, 'reject')
        for (const kind of ['execute', 'fetch', 'delete', 'move', 'other']) {
          await check({ kind, locations: [{ path: 'existing.ts' }] }, 'reject')
        }
        await check({ locations: [{ path: 'new.ts' }] }, 'reject')
        await check({ kind: 'edit' }, 'reject')
        await check({ kind: 'edit', locations: [] }, 'reject')
        await check({ kind: 'edit', locations: [{ path: '' }] }, 'reject')
        await check({ kind: 'edit', locations: [{ path: 'new.ts' }] }, 'always', options.filter((option) => option.kind !== 'allow_once'))
        await check({ kind: 'edit', locations: [{ path: 'new.ts' }] }, 'reject', [options[2]!])
        await check({ kind: 'edit', locations: [{ path: 'new.ts' }] }, null, [])
        await check({ kind: 'execute' }, null, options.slice(0, 2))
        await adapter.resumeSession('fake-session', project)
        await check({ kind: 'execute' }, 'reject')
        await check({ kind: 'edit', locations: [{ path: 'new.ts' }] }, 'once')
        await adapter.closeSession('fake-session')
        await adapter.resumeSession('fake-session', project, { access: 'workspace-write', hubTools: false, leadTaskId: null, resumeId: null })
        await check({ kind: 'edit', locations: [{ path: 'new.ts' }] }, 'once')
        await check({ kind: 'execute' }, 'reject')
        assert.equal(asked, 0)
      } finally {
        await stop()
      }
    }
  })

  it('retains task executor permissions when a crashed Claude process is revived', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({ permissions: true, crashOnce: true })
    try {
      await adapter.createSession({ cwd: project, access: 'workspace-write', hubTools: false }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      const prompt = [{ type: 'text' as const, text: JSON.stringify({
        toolCall: { kind: 'edit', locations: [{ path: 'new.ts' }] },
        options: [
          { optionId: 'once', name: 'Once', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      }) }]
      await assert.rejects(adapter.prompt('fake-session', prompt, AbortSignal.timeout(FAKE_AGENT_WAIT_MS)))
      await adapter.prompt('fake-session', prompt, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      assert.ok(recorded(report).some((entry) => entry.method === 'resumeSession'))
      assert.deepEqual(recorded(report).find((entry) => entry.method === 'permissionResult')?.params,
        { outcome: { outcome: 'selected', optionId: 'once' } })
    } finally {
      await stop()
    }
  })

  it('leaves non-Claude task executors on their existing permission policy', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent(
      { permissions: true, agentId: 'dsh', agentKind: 'dsh' },
      { permissionPolicy: 'allow' },
    )
    try {
      await adapter.createSession({ cwd: project, access: 'workspace-write', hubTools: false }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      await adapter.prompt('fake-session', [{ type: 'text', text: JSON.stringify({
        toolCall: { kind: 'execute' },
        options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }],
      }) }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      assert.deepEqual(recorded(report).find((entry) => entry.method === 'permissionResult')?.params,
        { outcome: { outcome: 'selected', optionId: 'always' } })
    } finally {
      await stop()
    }
  })

  it('keeps ordinary Claude chats and read-only reviewer permission handling unchanged', async () => {
    let asked = 0
    const { adapter, project, report, stop } = startLegacyFakeAgent(
      { permissions: true },
      { askPermission: async () => { asked++; return 'always' } },
    )
    const events: AdapterEventPayload[] = []
    adapter.on(({ event }) => events.push(event))
    try {
      for (const sessionOptions of [
        { access: 'workspace-write' as const },
        { access: 'read-only' as const, hubTools: false },
        { hubTools: false },
      ]) {
        await adapter.createSession({ cwd: project, ...sessionOptions }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
        events.length = 0
        await adapter.prompt('fake-session', [{ type: 'text', text: JSON.stringify({
          toolCall: { kind: 'execute' },
          options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }],
        }) }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
        const resolved = events.find((event) => event.kind === 'permission.resolved')
        assert.ok(resolved?.kind === 'permission.resolved')
        assert.equal(resolved.decidedBy, 'user')
        assert.equal(resolved.optionId, 'always')
        assert.deepEqual(recorded(report).filter((entry) => entry.method === 'permissionResult').at(-1)?.params,
          { outcome: { outcome: 'selected', optionId: 'always' } })
      }
      assert.equal(asked, 3)
    } finally {
      await stop()
    }
  })

  it('injects the owner Windows declaration only into ordinary DSH sessions and reapplies scope on resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trident-windows-mcp-'))
    const config = join(dir, 'windows-mcp.json')
    const declaration = { type: 'stdio', name: 'windows', command: process.execPath, args: ['shared-windows.mjs'] }
    writeFileSync(config, JSON.stringify(declaration))
    const { adapter, project, report, stop } = startLegacyFakeAgent(
      { agentId: 'dsh', agentKind: 'dsh', uniqueSessions: true }, { windowsMcpFile: config },
    )
    try {
      const normal = await adapter.createSession({ cwd: project })
      await adapter.resumeSession(normal.externalId, project)
      const isolated = await adapter.createSession({ cwd: project, hubTools: false })
      await adapter.resumeSession(isolated.externalId, project)
      await assert.rejects(adapter.resumeSession(isolated.externalId, project, {
        access: 'workspace-write', hubTools: true, leadTaskId: null, resumeId: null,
      }), { code: 'bad_request' })
      const calls = recorded(report)
      const news = calls.filter((entry) => entry.method === 'newSession')
      const resumes = calls.filter((entry) => entry.method === 'resumeSession')
      const expected = [{ name: 'windows', command: process.execPath, args: ['shared-windows.mjs'], env: [] }]
      assert.deepEqual(news[0]?.params.mcpServers, expected)
      assert.deepEqual(resumes[0]?.params.mcpServers, expected)
      assert.deepEqual(news[1]?.params.mcpServers, [])
      assert.deepEqual(resumes[1]?.params.mcpServers, [])
    } finally {
      await stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves custom DSH MCP registrations on same-scope resume and removes remote bridges when scope tightens', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent(
      { agentId: 'dsh', agentKind: 'dsh', uniqueSessions: true },
      { windowsMcpFile: join(tmpdir(), `absent-windows-mcp-${process.pid}-${Date.now()}.json`) },
    )
    const registrations: NonNullable<CreateSessionOptions['mcpServers']> = [
      { type: 'stdio', name: 'custom', command: process.execPath, args: ['custom.mjs'], env: [{ name: 'CUSTOM', value: 'preserved' }] },
      { type: 'stdio', name: 'windows', command: process.execPath, args: ['explicit-windows.mjs'] },
      { type: 'stdio', name: 'trident', command: process.execPath, args: ['custom-trident.mjs'] },
    ]
    try {
      const created = await adapter.createSession({ cwd: project, mcpServers: registrations })
      await adapter.resumeSession(created.externalId, project)
      await adapter.resumeSession(created.externalId, project, {
        access: 'workspace-write', hubTools: false, leadTaskId: null, resumeId: null,
      })
      const calls = recorded(report)
      const original = calls.find((entry) => entry.method === 'newSession')?.params.mcpServers
      const resumes = calls.filter((entry) => entry.method === 'resumeSession')
      assert.deepEqual(resumes[0]?.params.mcpServers, original)
      assert.deepEqual(resumes[1]?.params.mcpServers, [{ name: 'custom', command: process.execPath,
        args: ['custom.mjs'], env: [{ name: 'CUSTOM', value: 'preserved' }] }])
      assert.deepEqual(registrations.map((server) => server.name), ['custom', 'windows', 'trident'])
    } finally { await stop() }
  })

  it('refuses explicit Windows registration in read-only, isolated and lead ACP sessions before starting', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    const windows = { type: 'stdio' as const, name: 'windows', command: process.execPath, args: [] }
    try {
      for (const scope of [{ access: 'read-only' as const }, { hubTools: false }, { leadTaskId: 'tsk_0123456789ab' }]) {
        await assert.rejects(adapter.createSession({ cwd: project, mcpServers: [windows], ...scope }), { code: 'bad_request' })
      }
      assert.deepEqual(recorded(report), [])
    } finally { await stop() }
  })

  it('lead ACP injects one Claude bridge with original identity and refuses unsafe resume before fresh recreation', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    const leadTaskId = 'tsk_0123456789ab'
    const bridge: NonNullable<CreateSessionOptions['mcpServers']>[number] = {
      type: 'stdio', name: 'trident', command: process.execPath, args: ['fake-bridge.cjs'],
      env: [{ name: 'TRIDENT_CALLER', value: 'claude' }, { name: 'TRIDENT_URL', value: 'http://127.0.0.1:4317' },
        { name: 'TRIDENT_LEAD_TASK', value: 'tsk_ffffffffffff' }],
    }
    try {
      const created = await adapter.createSession({ cwd: project, leadTaskId, mcpServers: [bridge] }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      await adapter.prompt(created.externalId, [{ type: 'text', text: 'fake lead' }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      for (const resume of [{ access: 'workspace-write' as const, hubTools: true, leadTaskId, resumeId: null }, undefined]) {
        await assert.rejects(adapter.resumeSession(created.externalId, project, resume), { code: 'not_supported' })
      }
      await adapter.createSession({ cwd: project, leadTaskId, mcpServers: [bridge] }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      const calls = recorded(report)
      const news = calls.filter((entry) => entry.method === 'newSession')
      assert.equal(news.length, 2)
      assert.equal(calls.some((entry) => entry.method === 'resumeSession'), false)
      for (const entry of news) {
        assert.deepEqual(entry.params.mcpServers, [{ name: 'trident', command: process.execPath, args: ['fake-bridge.cjs'],
          env: [{ name: 'TRIDENT_CALLER', value: 'claude' }, { name: 'TRIDENT_URL', value: 'http://127.0.0.1:4317' },
            { name: 'TRIDENT_LEAD_TASK', value: leadTaskId }] }])
        assert.deepEqual(entry.params._meta, { claudeCode: { options: { settingSources: [], strictMcpConfig: true } } })
      }
      assert.equal(bridge.env?.at(-1)?.value, 'tsk_ffffffffffff')
    } finally {
      await stop()
    }
  })

  it('lead ACP refuses missing, duplicate, non-stdio and unidentified bridges before session creation', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    const bridge = { type: 'stdio' as const, name: 'trident', command: process.execPath, args: [],
      env: [{ name: 'TRIDENT_CALLER', value: 'claude' }, { name: 'TRIDENT_URL', value: 'http://127.0.0.1:4317' }] }
    try {
      const configurations: CreateSessionOptions['mcpServers'][] = [
        undefined, [], [bridge, bridge], [{ type: 'http', name: 'trident', url: 'http://127.0.0.1' }],
        [{ ...bridge, env: [] }], [{ ...bridge, env: [...bridge.env, bridge.env[0]!] }],
        [{ ...bridge, env: [{ name: 'TRIDENT_CALLER', value: 'owner' }, bridge.env[1]!] }],
        [bridge, { ...bridge, name: 'unrestricted-alias' }],
      ]
      for (const mcpServers of configurations) {
        await assert.rejects(adapter.createSession({ cwd: project, leadTaskId: 'tsk_0123456789ab', mcpServers }), { code: 'not_supported' })
      }
      await assert.rejects(adapter.createSession({ cwd: project, leadTaskId: 'tsk_0123456789ab', hubTools: false }), { code: 'bad_request' })
      await assert.rejects(adapter.resumeSession('old', project, { access: 'workspace-write', hubTools: true, leadTaskId: 'invalid', resumeId: null }), { code: 'bad_request' })
      assert.deepEqual(recorded(report), [])
    } finally {
      await stop()
    }
    for (const kind of ['dsh', 'gemini'] as const) {
      const descriptor = defaultDescriptors('/tmp', { TRIDENT_GEMINI_API: '1' }).find((entry) => entry.kind === kind)!
      const unsupported = createAcpAdapter({ descriptor: { ...descriptor, command: '/must-not-start' }, logger: createLogger('test', () => {}), verifyBeforeStart: async () => {} })
      try {
        await assert.rejects(unsupported.createSession({ cwd: project, leadTaskId: 'tsk_0123456789ab', mcpServers: [bridge] }), { code: 'not_supported' })
        await assert.rejects(unsupported.resumeSession('old', project, { access: 'workspace-write', hubTools: true, leadTaskId: 'tsk_0123456789ab', resumeId: null }), { code: 'not_supported' })
      } finally {
        await unsupported.stop()
      }
    }
  })

  it('lead ACP cannot silently restore an orphaned session with an unrestricted bridge', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({ crashOnce: true })
    try {
      const created = await adapter.createSession({ cwd: project, leadTaskId: 'tsk_0123456789ab', mcpServers: [{
        type: 'stdio', name: 'trident', command: process.execPath, args: [],
        env: [{ name: 'TRIDENT_CALLER', value: 'claude' }, { name: 'TRIDENT_URL', value: 'http://127.0.0.1:4317' }],
      }] }, AbortSignal.timeout(FAKE_AGENT_WAIT_MS))
      await adapter.prompt(created.externalId, [{ type: 'text', text: 'crash' }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS)).catch(() => undefined)
      await assert.rejects(adapter.prompt(created.externalId, [{ type: 'text', text: 'must not resume' }], AbortSignal.timeout(FAKE_AGENT_WAIT_MS)), { code: 'not_supported' })
      assert.equal(recorded(report).some((entry) => entry.method === 'resumeSession'), false)
    } finally {
      await stop()
    }
  })

  it('sends Claude read-only and hub isolation options on new and resumed sessions', async () => {
    for (const agentId of ['claude', 'glm']) {
      const { adapter, project, report, stop } = startLegacyFakeAgent({ agentId })
      const readOnly = {
        tools: ['Read', 'Glob', 'Grep'],
        disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'],
        settingSources: [],
        strictMcpConfig: true,
      }
      const isolated = { settingSources: [], strictMcpConfig: true }
      try {
        await adapter.createSession({ cwd: project, access: 'read-only' })
        await adapter.createSession({ cwd: project, hubTools: false,
          mcpServers: [{ type: 'stdio', name: 'allowed', command: 'node', args: [] }] })
        await adapter.createSession({ cwd: project, access: 'read-only', hubTools: false })
        await adapter.createSession({ cwd: project })
        const news = recorded(report).filter((entry) => entry.method === 'newSession')
        assert.deepEqual((news[0]?.params._meta as { claudeCode: { options: unknown } }).claudeCode.options, readOnly)
        assert.deepEqual((news[1]?.params._meta as { claudeCode: { options: unknown } }).claudeCode.options, isolated)
        assert.deepEqual(news[1]?.params.mcpServers, [{ name: 'allowed', command: 'node', args: [], env: [] }])
        assert.deepEqual((news[2]?.params._meta as { claudeCode: { options: unknown } }).claudeCode.options, readOnly)
        assert.equal(Object.hasOwn(news[3]?.params ?? {}, '_meta'), false)

        await adapter.resumeSession('fake-session', project, {
          access: 'read-only',
          hubTools: false,
          leadTaskId: null, resumeId: null,
        })
        const resume = recorded(report).find((entry) => entry.method === 'resumeSession')
        assert.deepEqual((resume?.params._meta as { claudeCode: { options: unknown } }).claudeCode.options, readOnly)
      } finally {
        await stop()
      }
    }
  })

  const waitForRecorded = async (
    report: string,
    predicate: (entries: { method: string; params: Record<string, unknown> }[]) => boolean,
  ): Promise<void> => {
    const deadline = Date.now() + FAKE_AGENT_WAIT_MS
    while (Date.now() < deadline) {
      if (predicate(recorded(report))) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`timed out waiting for an ACP call in ${report}`)
  }

  const assertCancelledSoon = async (pending: Promise<unknown>): Promise<void> => {
    const outcome: unknown = await Promise.race([
      pending.then(() => 'resolved', (error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('still pending'), 100)),
    ])
    assert.ok(
      outcome instanceof TridentError && outcome.code === 'cancelled',
      `expected immediate cancellation, got ${String(outcome)}`,
    )
  }

  it('cancels session/new immediately and closes the session when its late reply arrives', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ newSessionDelayMs: 250 })
    const controller = new AbortController()
    try {
      const pending = adapter.createSession({ cwd: project }, controller.signal)
      await waitForRecorded(report, (entries) => entries.some((entry) => entry.method === 'newSession'))
      controller.abort()

      await assertCancelledSoon(pending)
      await waitForRecorded(
        report,
        (entries) => entries.some((entry) => entry.method === 'closeSession'),
      )
      assert.deepEqual(
        recorded(report).filter((entry) => entry.method === 'closeSession')[0]?.params,
        { sessionId: 'fake-session-1' },
      )

      const created = await adapter.createSession({ cwd: project })
      assert.equal(created.externalId, 'fake-session-2')
    } finally {
      await stop()
    }
  })

  it('does not start the ACP process for a session whose signal is already aborted', async () => {
    const { adapter, project, report, started, stop } = startFakeAgent({})
    const controller = new AbortController()
    controller.abort()
    try {
      await assert.rejects(
        adapter.createSession({ cwd: project }, controller.signal),
        (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
      )
      assert.equal(existsSync(started), false)
      assert.equal(recorded(report).some((entry) => entry.method === 'newSession'), false)
    } finally {
      await stop()
    }
  })

  it('lets one caller abandon shared startup without breaking another session create', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ initializeDelayMs: 250 })
    const controller = new AbortController()
    try {
      const cancelledCreate = adapter.createSession({ cwd: project }, controller.signal)
      await waitForRecorded(report, (entries) => entries.some((entry) => entry.method === 'initialize'))
      const survivingCreate = adapter.createSession({ cwd: project })
      controller.abort()

      await assertCancelledSoon(cancelledCreate)
      const created = await survivingCreate
      assert.equal(created.externalId, 'fake-session-1')
      assert.equal(
        recorded(report).filter((entry) => entry.method === 'newSession').length,
        1,
      )
    } finally {
      await stop()
    }
  })

  it('cancels while switching the new session model and closes that session', async () => {
    const { adapter, project, report, stop } = startFakeAgent({
      modelOption: MODEL_OPTION,
      setDelayMs: 250,
    })
    const controller = new AbortController()
    try {
      const pending = adapter.createSession({ cwd: project, model: 'B' }, controller.signal)
      await waitForRecorded(
        report,
        (entries) => entries.some((entry) => entry.method === 'setSessionConfigOption'),
      )
      controller.abort()

      await assertCancelledSoon(pending)
      await waitForRecorded(
        report,
        (entries) => entries.some((entry) => entry.method === 'closeSession'),
      )
      assert.equal(recorded(report).filter((entry) => entry.method === 'closeSession').length, 1)
    } finally {
      await stop()
    }
  })

  it('applies a requested model that differs from the session default', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION })
    try {
      const created = await adapter.createSession({ cwd: project, model: 'B' })
      assert.equal(created.model, 'B')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionConfigOption')
      assert.equal(sets.length, 1)
      assert.equal(sets[0]!.params.configId, 'model')
      assert.equal(sets[0]!.params.value, 'B')
    } finally {
      await stop()
    }
  })

  it('restores ordinary Gemini sessions and disposes their PIDs, descendants and process groups', async () => {
    const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini', captureArgs: true,
      uniqueSessions: true, loadSession: true, descendant: true })
    const store = freshStore()
    const bus = createEventBus()
    const logger = createLogger('test', () => {})
    const descriptors = [fake.adapter.descriptor, { ...fake.adapter.descriptor, id: 'gemini-secondary' }]
    const makeHub = () => createHub({ repoRoot: '/tmp', store, bus, logger, descriptors, healthRefreshMs: 0 })
    let hub = makeHub()
    const assertGone = (): void => {
      const spawns = recorded(fake.report).filter((entry) => entry.method === 'spawn')
      assert.ok(spawns.length >= 2)
      for (const { params } of spawns) {
        const pid = params.pid as number
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
        assert.throws(() => process.kill(params.childPid as number, 0), { code: 'ESRCH' })
        if (process.platform !== 'win32') assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })
      }
    }
    try {
      const ordinary = await hub.createSession('gemini', { cwd: fake.project })
      await hub.createSession('gemini-secondary', { cwd: fake.project })
      const isolated = await hub.createSession('gemini', { cwd: fake.project, hubTools: false })
      assert.equal(isolated.hubTools, false)
      const initial = recorded(fake.report).filter((entry) => entry.method === 'spawn')
      assert.equal(initial.length, 3)
      await hub.cancel(ordinary.id)
      assert.throws(() => process.kill(initial[0]!.params.pid as number, 0), { code: 'ESRCH' })
      assert.throws(() => process.kill(initial[0]!.params.childPid as number, 0), { code: 'ESRCH' })
      assert.doesNotThrow(() => process.kill(initial[1]!.params.pid as number, 0))
      assert.doesNotThrow(() => process.kill(initial[1]!.params.childPid as number, 0))
      await hub.closeSession(isolated.id)
      assert.throws(() => process.kill(initial[2]!.params.pid as number, 0), { code: 'ESRCH' })
      assert.throws(() => process.kill(initial[2]!.params.childPid as number, 0), { code: 'ESRCH' })
      await hub.dispose()
      assertGone()
      hub = makeHub()
      await hub.setModel(ordinary.id, 'B')
      assert.equal(recorded(fake.report).filter((entry) => entry.method === 'loadSession').length, 1)
      assert.equal(store.listEvents(ordinary.id).some((event) => event.kind === 'message.delta' && event.text === 'old history'), false)
      await hub.promptAndWait(ordinary.id, 'continue', { timeoutMs: FAKE_AGENT_WAIT_MS })
      await hub.dispose()
      assertGone()
    } finally {
      await hub.dispose()
      await fake.stop()
      store.close()
    }
  })

  it('refuses uncontrolled Gemini arguments and persisted recovery before startup', async () => {
    for (const scenario of ['extra-script', 'yolo']) {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini', captureArgs: true, loadSession: true })
      const desc = { ...fake.adapter.descriptor,
        args: [...fake.adapter.descriptor.args, scenario === 'yolo' ? '--yolo' : 'uncontrolled.js'],
        // Refusal must precede credential loading as well as child startup.
        envFromFile: { GEMINI_API_KEY: join(fake.project, 'missing-key') } }
      const store = freshStore()
      const bus = createEventBus()
      const logger = createLogger('test', () => {})
      const makeHub = () => createHub({ repoRoot: '/tmp', store, bus, logger, descriptors: [desc], healthRefreshMs: 0 })
      const adapter = createAcpAdapter({ descriptor: desc, logger, permissionPolicy: 'allow' })
      let hub = makeHub()
      try {
        await assert.rejects(adapter.createSession({ cwd: fake.project, access: 'workspace-write', hubTools: false }), { code: 'not_supported' })
        await assert.rejects(adapter.resumeSession('old', fake.project, { access: 'workspace-write', hubTools: false, leadTaskId: null, resumeId: null }), { code: 'not_supported' })
        await assert.rejects(hub.createSession('gemini', { cwd: fake.project, access: 'workspace-write', hubTools: false }), { code: 'not_supported' })
        const record = store.createSession({ id: 'old-worker', agentId: 'gemini', externalId: 'old', cwd: fake.project,
          title: scenario, status: 'idle', model: null, effort: null, lastStopReason: null, error: null,
          tags: ['worker'], access: 'workspace-write', hubTools: false, leadTaskId: null, resumeId: null })
        await hub.dispose()
        hub = makeHub()
        await assert.rejects(hub.setModel(record.id, 'B'), { code: 'not_supported' })
        await assert.rejects(hub.prompt(record.id, 'run without asking ACP'), { code: 'not_supported' })
        assert.equal(existsSync(fake.report), false)
      } finally {
        await adapter.stop()
        await hub.dispose()
        await fake.stop()
        store.close()
      }
    }
  })

  it('runs supervisor Gemini workers and reviewers through isolated profiles', async () => {
    for (const reviewer of [false, true]) {
      const fake = startLegacyFakeAgent({ agentId: 'gemini', agentKind: 'gemini', captureArgs: true,
        replyText: JSON.stringify({ verdict: 'approve', summary: 'Checked', issues: [] }) })
      const org = supervisorOrg({ review: reviewer })
      org.members = [org.members[0]!,
        { agentId: 'gemini', role: 'engineer', title: 'Gemini', reach: 'hub', active: true },
        { agentId: 'mock', role: 'director', title: 'Mock', reach: 'hub', active: true,
          ...(reviewer && { reviewedBy: 'gemini' }) }]
      org.project.defaultAssignee = reviewer ? 'mock' : 'gemini'
      const project = supervisorProject(org)
      const sessions = freshStore()
      const { store: tasks } = freshTaskStore()
      const bus = createEventBus()
      const logger = createLogger('test', () => {})
      const hub = createHub({ repoRoot: project, store: sessions, bus, logger,
        descriptors: [fake.adapter.descriptor, mockDescriptor, defaultDescriptors('/tmp').find((item) => item.id === 'claude')!], healthRefreshMs: 0 })
      const worktrees = fakeWorktrees(project)
      const supervisor = createTaskSupervisor({ hub, tasks, bus, logger, worktrees: worktrees.manager,
        gate: async () => taskGate({ passed: true, changedFiles: ['src/task.ts'] }) })
      try {
        supervisor.start()
        const task = await supervisor.assign({ project, title: 'Gemini worker integration', brief: 'Implement in the assigned worktree.', files: ['src/task.ts'] }, null)
        // Worker and reviewer each probe and launch scripted processes; every exec can queue for seconds under npm test.
        const result = await supervisor.wait(task.id, { timeoutMs: 120_000 })
        assert.equal(result.task.status, 'awaiting_acceptance', JSON.stringify(result.task.attention))
        const geminiSessions = sessions.listSessions().filter((session) => session.agentId === 'gemini')
        assert.ok(geminiSessions.length > 0)
        assert.equal(geminiSessions.every((session) => session.access === (reviewer ? 'read-only' : 'workspace-write') && session.hubTools === false), true)
        assert.ok(recorded(fake.report).some((entry) => entry.method === 'spawn'))
        const launch = fake.wrappedLaunches.at(-1)!
        assert.equal(launch.args[2], reviewer ? 'gemini_reviewer' : 'gemini_worker')
        assert.ok(launch.args.includes('--allowed-mcp-server-names'))
        assert.ok(launch.args.includes('none'))
        assert.equal(recorded(fake.report).filter((entry) => entry.method === 'newSession').every((entry) => (entry.params.mcpServers as unknown[]).length === 0), true)
        assert.equal(JSON.stringify(fake.wrappedLaunches).includes('fictional-gemini-key'), false)
      } finally {
        await supervisor.dispose()
        await hub.dispose()
        tasks.close()
        sessions.close()
        await fake.stop()
      }
    }
  })

  it('supports Gemini legacy model changes, recovery and failed switches honestly', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({
      agentId: 'gemini', agentKind: 'gemini', rejectSet: true, crashOnce: true,
    })
    const events: AdapterEventPayload[] = []
    adapter.on(({ event }) => events.push(event))
    try {
      const created = await adapter.createSession({ cwd: project, hubTools: true, model: 'B' })
      assert.deepEqual(created.models.map((item) => item.value), ['A', 'B'])
      assert.equal(created.model, 'B')
      await assert.rejects(adapter.setModel(created.externalId, 'bad'), { code: 'adapter_failed' })
      assert.equal(events.some((event) => event.kind === 'session.updated' && event.patch.model === 'bad'), false)
      await assert.rejects(adapter.prompt(created.externalId, [{ type: 'text', text: 'crash' }]))
      assert.equal((await adapter.prompt(created.externalId, [{ type: 'text', text: 'recover' }])).stopReason, 'end_turn')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionModel')
      assert.deepEqual(sets.map((entry) => entry.params.modelId), ['B', 'bad', 'B'])
      assert.equal(recorded(report).filter((entry) => entry.method === 'resumeSession').length, 1)
      await adapter.closeSession(created.externalId)
      for (const entry of recorded(report).filter((entry) => entry.method === 'spawn')) {
        assert.throws(() => process.kill(entry.params.pid as number, 0), { code: 'ESRCH' })
      }
    } finally { await stop() }
  })

  it('closes a failed Gemini create, resumes fresh metadata and cancels a pending prompt', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({
      agentId: 'gemini', agentKind: 'gemini', rejectSet: true, hangPrompt: true,
    })
    try {
      await assert.rejects(adapter.createSession({ cwd: project, model: 'bad' }), { code: 'adapter_failed' })
      for (const entry of recorded(report).filter((entry) => entry.method === 'spawn')) {
        assert.throws(() => process.kill(entry.params.pid as number, 0), { code: 'ESRCH' })
      }
      await adapter.resumeSession('fake-session', project)
      await adapter.setModel('fake-session', 'B')
      assert.deepEqual(adapter.advertisedModels?.()?.map((item) => item.value), ['A', 'B'])
      const controller = new AbortController()
      const pending = adapter.prompt('fake-session', [{ type: 'text', text: 'wait' }], controller.signal)
      await waitForRecorded(report, (entries) => entries.some((entry) => entry.method === 'pendingPrompt'))
      controller.abort()
      assert.equal((await pending).stopReason, 'cancelled')
      await adapter.closeSession('fake-session')
      await assert.rejects(adapter.setModel('fake-session', 'A'), { code: 'session_not_found' })
    } finally { await stop() }
  })

  it('refuses Gemini recovery without a real resume capability', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({
      agentId: 'gemini', agentKind: 'gemini', noResume: true,
    })
    try {
      await assert.rejects(adapter.resumeSession('old', project), { code: 'not_supported' })
      assert.equal(recorded(report).filter((entry) => entry.method !== 'spawn').length, 0)
    } finally { await stop() }
  })

  it('maps Gemini ask and deny to the offered option ids without task auto-approval', async () => {
    const options = [
      { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'proceed_always', name: 'Always', kind: 'allow_always' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ]
    for (const policy of ['ask', 'deny'] as const) {
      let asked = 0
      const { adapter, project, report, stop } = startLegacyFakeAgent(
        { agentId: 'gemini', agentKind: 'gemini', permissions: true },
        { permissionPolicy: policy, askPermission: async () => { asked++; return 'proceed_once' } },
      )
      try {
        const { externalId } = await adapter.createSession({ cwd: project, hubTools: true })
        await adapter.prompt(externalId, [{ type: 'text', text: JSON.stringify({ options,
          toolCall: { kind: 'execute', rawInput: { command: 'example' } } }) }])
        assert.equal(asked, policy === 'ask' ? 1 : 0)
        assert.deepEqual(recorded(report).find((entry) => entry.method === 'permissionResult')?.params.outcome,
          { outcome: 'selected', optionId: policy === 'ask' ? 'proceed_once' : 'cancel' })
      } finally { await stop() }
    }
  })

  it('reads legacy models and applies a requested model with session/set_model', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    try {
      const created = await adapter.createSession({ cwd: project, model: 'B' })
      assert.deepEqual(created.models, [
        { value: 'A', name: '模型 A', description: 'A description' },
        { value: 'B', name: '模型 B', description: 'B description' },
      ])
      assert.deepEqual(adapter.advertisedModels?.(), created.models)
      assert.equal(created.model, 'B')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionModel')
      assert.equal(sets.length, 1)
      assert.equal(sets[0]!.params.sessionId, 'fake-session')
      assert.equal(sets[0]!.params.modelId, 'B')
    } finally {
      await stop()
    }
  })

  it('does not switch when no model is requested', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION })
    try {
      const created = await adapter.createSession({ cwd: project })
      assert.equal(created.model, 'A')
      assert.equal(recorded(report).filter((entry) => entry.method === 'setSessionConfigOption').length, 0)
    } finally {
      await stop()
    }
  })

  it('does not switch when the requested model matches the current one', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION })
    try {
      const created = await adapter.createSession({ cwd: project, model: 'A' })
      assert.equal(created.model, 'A')
      assert.equal(recorded(report).filter((entry) => entry.method === 'setSessionConfigOption').length, 0)
    } finally {
      await stop()
    }
  })

  it('setModel sends configId and value, not optionId', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION })
    try {
      const { externalId } = await adapter.createSession({ cwd: project })
      await adapter.setModel(externalId, 'B')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionConfigOption')
      assert.equal(sets.length, 1)
      assert.equal(sets[0]!.params.configId, 'model')
      assert.equal(sets[0]!.params.value, 'B')
    } finally {
      await stop()
    }
  })

  it('discovers thought_level effort and sends the discovered config id', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ effortOption: EFFORT_OPTION })
    try {
      const created = await adapter.createSession({ cwd: project })
      assert.deepEqual(created.efforts, [
        { value: 'medium', name: '中', description: undefined },
        { value: 'high', name: '高', description: undefined },
      ])
      assert.equal(created.effort, 'medium')
      await adapter.setEffort(created.externalId, 'high')
      const set = recorded(report).find((entry) => (
        entry.method === 'setSessionConfigOption' && entry.params.value === 'high'
      ))
      assert.deepEqual(set?.params, {
        sessionId: created.externalId,
        configId: 'reasoning-depth',
        value: 'high',
      })
    } finally {
      await stop()
    }
  })

  it('reports not_supported when an ACP session has no effort option', async () => {
    const { adapter, project, stop } = startFakeAgent({})
    try {
      const created = await adapter.createSession({ cwd: project })
      assert.deepEqual(created.efforts, [])
      await assert.rejects(
        adapter.setEffort(created.externalId, 'high'),
        (error: unknown) => error instanceof TridentError && error.code === 'not_supported',
      )
    } finally {
      await stop()
    }
  })

  it('re-applies effort after the ACP process restarts', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ effortOption: EFFORT_OPTION })
    try {
      const created = await adapter.createSession({ cwd: project, effort: 'high' })
      await assert.rejects(adapter.prompt(created.externalId, [{ type: 'text', text: 'crash' }]))
      assert.equal(
        (await adapter.prompt(created.externalId, [{ type: 'text', text: 'again' }])).stopReason,
        'end_turn',
      )
      const sets = recorded(report).filter((entry) => (
        entry.method === 'setSessionConfigOption' && entry.params.value === 'high'
      ))
      assert.equal(sets.length, 2)
      assert.ok(sets.every((entry) => entry.params.configId === 'reasoning-depth'))
    } finally {
      await stop()
    }
  })

  it('setModel uses session/set_model for a legacy-model session', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    try {
      const { externalId } = await adapter.createSession({ cwd: project })
      await adapter.setModel(externalId, 'B')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionModel')
      assert.equal(sets.length, 1)
      assert.deepEqual(sets[0]!.params, { sessionId: externalId, modelId: 'B' })
    } finally {
      await stop()
    }
  })

  it('rediscovers the legacy model mechanism when a fresh adapter resumes', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent()
    try {
      await adapter.resumeSession('fake-session', project)
      await adapter.setModel('fake-session', 'B')
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionModel')
      assert.equal(sets.length, 1)
      assert.deepEqual(sets[0]!.params, { sessionId: 'fake-session', modelId: 'B' })
    } finally {
      await stop()
    }
  })

  it('fails the create and closes the session when the agent refuses the switch', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION, rejectSet: true })
    try {
      await assert.rejects(
        adapter.createSession({ cwd: project, model: 'B' }),
        (error: unknown) => error instanceof TridentError && error.message.includes('「B」'),
      )
      const closes = recorded(report).filter((entry) => entry.method === 'closeSession')
      assert.equal(closes.length, 1)
    } finally {
      await stop()
    }
  })

  it('fails the create when the agent advertises no model option but a model is requested', async () => {
    const { adapter, project, report, stop } = startFakeAgent({})
    try {
      await assert.rejects(
        adapter.createSession({ cwd: project, model: 'B' }),
        (error: unknown) => error instanceof TridentError
          && error.code === 'not_supported'
          && /不支持选择模型/.test(error.message),
      )
      const closes = recorded(report).filter((entry) => entry.method === 'closeSession')
      assert.equal(closes.length, 1)
    } finally {
      await stop()
    }
  })

  it('re-applies the recorded model after the agent process restarts', async () => {
    const { adapter, project, report, stop } = startFakeAgent({ modelOption: MODEL_OPTION })
    try {
      const { externalId } = await adapter.createSession({ cwd: project, model: 'B' })
      // The first prompt crashes the fake agent process; the adapter reports that.
      await assert.rejects(adapter.prompt(externalId, [{ type: 'text', text: 'crash' }]))
      // The next prompt revives the session in a fresh process and re-applies B.
      const { stopReason } = await adapter.prompt(externalId, [{ type: 'text', text: 'again' }])
      assert.equal(stopReason, 'end_turn')

      const resumes = recorded(report).filter((entry) => entry.method === 'resumeSession')
      assert.equal(resumes.length, 1)
      const sets = recorded(report).filter((entry) => entry.method === 'setSessionConfigOption')
      assert.equal(sets.length, 2)
      for (const entry of sets) {
        assert.equal(entry.params.configId, 'model')
        assert.equal(entry.params.value, 'B')
      }
    } finally {
      await stop()
    }
  })

  it('keeps the legacy model mechanism after the agent process restarts', async () => {
    const { adapter, project, report, stop } = startLegacyFakeAgent({ crashOnce: true })
    try {
      const { externalId } = await adapter.createSession({ cwd: project, model: 'B' })
      await assert.rejects(adapter.prompt(externalId, [{ type: 'text', text: 'crash' }]))
      const { stopReason } = await adapter.prompt(externalId, [{ type: 'text', text: 'again' }])
      assert.equal(stopReason, 'end_turn')

      const sets = recorded(report).filter((entry) => entry.method === 'setSessionModel')
      assert.equal(sets.length, 2)
      for (const entry of sets) assert.equal(entry.params.modelId, 'B')
      assert.equal(recorded(report).filter((entry) => entry.method === 'resumeSession').length, 1)
    } finally {
      await stop()
    }
  })
})
