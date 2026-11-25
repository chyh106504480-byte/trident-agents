import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, it, mock } from 'node:test'
import type { AdapterEventPayload } from '@trident/protocol'
import { createAntigravityAdapter, parseAntigravityQuotaUsage } from './antigravity-adapter.js'
import { quotaUsageModels } from './agents.js'
import { createLogger } from './logger.js'
import { groupAlive } from './process-tree.js'
import { FAKE_PROCESS_START_WAIT_MS, modelOutput, usageOutput, baseModels, waitUntil, fixture } from './test-support.js'

describe('Antigravity quota usage', () => {
  const catalog = [...baseModels, { value: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator (Argon)' }]
  // Every read starts fresh fake-agy processes, and each exec can wait seconds in the OS exec-check
  // queue while npm test runs, so these bounds only catch hangs and never time the behaviour.
  const READ_WAIT_MS = FAKE_PROCESS_START_WAIT_MS
  const TEST_TIMEOUT_MS = 300_000
  // Distinct from every other timer delay in the adapter, so the test can recognise the usage timers.
  const USAGE_TIMEOUT_MS = 987_654

  it('reads only complete fixture NDJSON records while a child is writing', async () => {
    const f = fixture()
    try {
      writeFileSync(f.report, '')
      assert.deepEqual(f.rows(), [])
      writeFileSync(f.report, '{"type":"usage"}')
      assert.deepEqual(f.rows(), [])
      writeFileSync(f.report, '{"type":"usage"}\n{"type":')
      assert.deepEqual(f.rows(), [{ type: 'usage' }])
    } finally { await f.dispose() }
  })

  it('parses the observed usage JSON and resolves every pool through base display names', () => {
    const snapshot = parseAntigravityQuotaUsage(usageOutput, 'agy', 123, catalog)!
    assert.equal(snapshot.agentId, 'agy')
    assert.equal(snapshot.checkedAt, 123)
    assert.deepEqual(snapshot.groups.map((group) => group.models), [
      ['gemini-4-hydrogen', 'gemini-3.8-flash'],
      ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b'],
      ['gemini-4-argon', 'gemini-pro-orchestrator-g1-pro'],
    ])
    assert.deepEqual(snapshot.groups.map((group) => group.buckets), [
      [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8676994442939758, resetsAt: Date.parse('2026-11-21T14:47:24Z'), disabled: false },
        { id: 'gemini-5h', window: '5h', remainingFraction: 0.9107208251953125, resetsAt: Date.parse('2026-11-17T10:41:56Z'), disabled: false }],
      [{ id: '3p-weekly', window: 'weekly', remainingFraction: 0, resetsAt: Date.parse('2026-11-20T19:56:01Z'), disabled: false },
        { id: '3p-5h', window: '5h', remainingFraction: 1, resetsAt: null, disabled: true }],
      [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.4519237279891968, resetsAt: Date.parse('2026-11-21T14:44:50Z'), disabled: false }],
    ])
    assert.ok(parseAntigravityQuotaUsage(usageOutput, 'agy', 123, null)!.groups.every((group) => group.models.length === 0))
    for (const name of ['Unknown', 'Gemini SuperArgon', 'Gemini High']) {
      assert.deepEqual(quotaUsageModels({ name, description: '' }, [catalog.at(-1)!, { value: 'test-high', name: 'Test (High)' }]), [])
    }
    assert.deepEqual(quotaUsageModels({ name: 'Gemini 4 Argon', description: 'Models within this group: Gemini 4 Argon.' }, catalog),
      ['gemini-4-argon', 'gemini-pro-orchestrator-g1-pro'])
    for (const invalid of ['{', usageOutput.replace('command_result', 'result'), usageOutput.replace('"name":"usage"', '"name":"other"'),
      usageOutput.replace('"remaining_fraction":0,', '"remaining_fraction":"0",'),
      usageOutput.replace('"disabled":true', '"disabled":"true"')]) {
      assert.equal(parseAntigravityQuotaUsage(invalid, 'agy', 123, catalog), null)
    }
  })

  it('reads usage outside the sandbox with the hub HOME and no model turn', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    const priorHome = process.env.HOME
    // A fictional host without Trident's own agy login, so the everyday HOME is the one used.
    process.env.HOME = f.root
    try {
      f.setPlan({ modelsOutput: modelOutput + 'gemini-pro-orchestrator-g1-pro\tOrchestrator (Argon)\n' })
      const before = Date.now()
      const snapshot = await f.adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      assert.ok(snapshot && snapshot.checkedAt >= before && snapshot.checkedAt <= Date.now())
      assert.deepEqual(snapshot.groups, parseAntigravityQuotaUsage(usageOutput, 'agy', 0, catalog)!.groups)
      const row = f.rows().find((entry) => entry.type === 'usage')!
      assert.equal(row.env.HOME, homedir())
      assert.equal(row.env.HOME, f.root)
      assert.equal(row.env.GEMINI_API_KEY, undefined)
      assert.equal(row.env.GOOGLE_APPLICATION_CREDENTIALS, undefined)
      assert.deepEqual(row.argv, ['-p', '/usage', '--output-format', 'stream-json', '--print-timeout', '60s'])
      assert.ok(f.rows().every((entry) => ['usage', 'models'].includes(entry.type)))
      assert.equal(existsSync(f.home), false)
      assert.equal(f.events.some((event) => event.kind === 'usage' || event.kind === 'session.updated'), false)
    } finally {
      if (priorHome === undefined) delete process.env.HOME
      else process.env.HOME = priorHome
      await f.dispose()
    }
  })

  it('reads usage and the model list with Trident\'s own agy login when it exists', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    const priorHome = process.env.HOME
    process.env.HOME = f.root
    try {
      const loginDir = join(f.root, '.trident', 'agy-login', '.gemini', 'antigravity-cli')
      mkdirSync(loginDir, { recursive: true })
      writeFileSync(join(loginDir, 'antigravity-oauth-token'), 'fictional-trident-login')
      await f.adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      for (const type of ['usage', 'models']) {
        assert.equal(f.rows().find((entry) => entry.type === type)!.env.HOME, join(f.root, '.trident', 'agy-login'), type)
      }
    } finally {
      if (priorHome === undefined) delete process.env.HOME
      else process.env.HOME = priorHome
      await f.dispose()
    }
  })

  for (const mode of ['bad JSON', 'nonzero exit', 'timeout', 'abort', 'stop'] as const) {
    it(`returns null and warns once on usage ${mode}`, { timeout: TEST_TIMEOUT_MS }, async () => {
      const f = fixture()
      // The usage timeout expires by hand once /usage has started. A real short timer would also
      // count the exec queue in front of that start, which is not the behaviour under test.
      // Only timers the adapter still holds are fired, so a timer it wrongly cleared cannot pass.
      // Keyed by Node's timer id, so clearing by id or by handle is recognised alike.
      const armed = new Map<number, { handle: ReturnType<typeof setTimeout>; fire: () => void }>()
      const realSetTimeout = globalThis.setTimeout
      const realClearTimeout = globalThis.clearTimeout
      const adapter = mode === 'timeout'
        ? createAntigravityAdapter({
          descriptor: f.descriptor,
          logger: createLogger('agy-usage-timeout-test', (line) => f.logs.push(line)),
          session: f.session,
          loginFile: f.token,
          codexCommand: f.codex,
          usageTimeoutMs: USAGE_TIMEOUT_MS,
        })
        : f.adapter
      if (adapter !== f.adapter) adapter.on(({ event }) => f.events.push(event))
      try {
        if (mode === 'timeout') {
          globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
            const handle = realSetTimeout(callback, delay, ...args)
            if (delay === USAGE_TIMEOUT_MS) armed.set(Number(handle), { handle, fire: () => callback(...args) })
            return handle
          }) as typeof setTimeout
          globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
            armed.delete(Number(handle))
            realClearTimeout(handle)
          }) as typeof clearTimeout
        }
        f.setPlan({ usageOutput: mode === 'bad JSON' ? '{' : usageOutput, usageExit: mode === 'nonzero exit' ? 7 : 0,
          usageHang: ['timeout', 'abort', 'stop'].includes(mode) })
        const controller = new AbortController()
        const pending = adapter.readQuotaUsage!(controller.signal)
        let settled = false
        void pending.finally(() => { settled = true })
        await waitUntil(() => settled || f.rows().some((row) => row.type === 'usage'))
        if (mode === 'timeout') {
          assert.equal(settled, false)
          assert.ok(armed.size > 0, 'the usage read holds no armed timeout')
          // Same-delay timers fire in the order they were armed; one may clear a later one.
          for (const [id, { handle, fire }] of [...armed]) {
            if (!armed.delete(id)) continue
            realClearTimeout(handle)
            fire()
          }
        }
        if (mode === 'abort') controller.abort()
        if (mode === 'stop') await adapter.stop()
        assert.equal(await pending, null)
        assert.equal(f.events.filter((event) => event.kind === 'log' && event.level === 'warn' && event.text.includes('/usage')).length, 1)
        const usageRow = f.rows().find((row) => row.type === 'usage')
        assert.ok(usageRow, 'expected /usage child process to start before timeout')
        assert.equal(groupAlive(usageRow.pid), false)
      } finally {
        globalThis.setTimeout = realSetTimeout
        globalThis.clearTimeout = realClearTimeout
        if (adapter !== f.adapter) await adapter.stop()
        await f.dispose()
      }
    })
  }

  it('keeps pool data with no inferred models when the catalog fails', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    try {
      f.setPlan({ modelsFail: true })
      const snapshot = await f.adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      assert.equal(snapshot?.groups.length, 3)
      assert.ok(snapshot!.groups.every((group) => group.models.length === 0))
    } finally { await f.dispose() }
  })

  it('splits only known thinking efforts and maps Neon and Orchestrator (Neon) into the Gemini pool', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    try {
      const neonCatalogOutput = modelOutput + [
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
        'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
        'gemini-pro-orchestrator-g1-pro\tOrchestrator (Argon)',
      ].join('\n') + '\n'
      f.setPlan({ modelsOutput: neonCatalogOutput })
      await f.adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      const advertisedModels = f.adapter.advertisedModels!()!
      const advertisedEfforts = f.adapter.advertisedEfforts!()!
      assert.ok(advertisedModels.some((model) => model.value === 'gemini-4-neon' && model.name === 'Gemini 4 Neon'))
      assert.ok(advertisedModels.some((model) => model.value === 'gemini-pro-orchestrator-neon' && model.name === 'Orchestrator (Neon)'))
      assert.ok(advertisedModels.some((model) => model.value === 'gemini-pro-orchestrator-g1-pro' && model.name === 'Orchestrator (Argon)'))
      assert.equal(advertisedEfforts.some((effort) => effort.value === 'neon'), false)
      assert.ok(advertisedEfforts.find((effort) => effort.value === 'xhigh')?.models?.includes('gemini-4-neon'))

      const neonUsageOutput = usageOutput.replace(
        'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
        'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash',
      )
      const snapshot = parseAntigravityQuotaUsage(neonUsageOutput, 'agy', 456, advertisedModels)!
      assert.deepEqual(snapshot.groups[0]!.models, [
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-4-neon',
        'gemini-pro-orchestrator-neon',
      ])
    } finally { await f.dispose() }
  })

  it('refreshes the catalog after catalogTtlMs, shares one process and keeps existing sessions intact', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    const adapter = createAntigravityAdapter({
      descriptor: f.descriptor,
      logger: createLogger('agy-ttl-test', (line) => f.logs.push(line)),
      session: f.session,
      loginFile: f.token,
      codexCommand: f.codex,
      probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
      usageTimeoutMs: READ_WAIT_MS,
      catalogTimeoutMs: READ_WAIT_MS,
      catalogTtlMs: 60_000,
    })
    // Only Date is faked: expiry is driven by tick, while child processes keep real timers.
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    try {
      f.setPlan({ modelsOutput: modelOutput })
      await adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      const existing = await adapter.createSession({ cwd: f.project, access: 'workspace-write', hubTools: false, model: 'gemini-4-hydrogen', effort: 'xhigh' })
      assert.equal(existing.model, 'gemini-4-hydrogen')
      assert.equal(existing.effort, 'xhigh')
      assert.equal(f.rows().filter((row) => row.type === 'models').length, 1)

      mock.timers.tick(60_001)
      const refreshedOutput = modelOutput
        .replace('gpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n', '')
        + 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
      f.setPlan({ modelsOutput: refreshedOutput, modelsWaitCwd: f.project })
      const firstRefresh = adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      const secondRefresh = adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      // waitUntil measures its deadline with Date, which is frozen here.
      const deadline = performance.now() + FAKE_PROCESS_START_WAIT_MS
      while (f.rows().filter((row) => row.type === 'models').length !== 2) {
        assert.ok(performance.now() < deadline, 'the refresh did not start')
        await new Promise((done) => setTimeout(done, 20))
      }
      assert.deepEqual(adapter.advertisedModels!(), baseModels)
      assert.ok(adapter.advertisedEfforts!() !== null)
      f.setPlan({ modelsOutput: refreshedOutput })
      await Promise.all([firstRefresh, secondRefresh])

      assert.equal(f.rows().filter((row) => row.type === 'models').length, 2)
      assert.ok(adapter.advertisedModels!()!.some((model) => model.value === 'gemini-4-neon' && model.name === 'Gemini 4 Neon'))
      assert.equal(adapter.advertisedModels!()!.some((model) => model.value === 'gpt-oss-120b'), false)

      // Removed full ids are dropped from the mapping for later selections.
      const fresh = await adapter.createSession({ cwd: f.project, access: 'workspace-write', hubTools: false, model: 'gpt-oss-120b-medium' })
      assert.equal(fresh.model, 'gpt-oss-120b-medium')
      assert.equal(fresh.effort, null)

      // Existing sessions keep their previously chosen model and effort.
      if (process.platform === 'darwin') {
        await adapter.prompt(existing.externalId, [{ type: 'text', text: 'hello' }])
        const turn = f.rows().find((row) => row.type === 'turn')!
        assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], 'gemini-4-hydrogen-xhigh')
      }
    } finally {
      mock.timers.reset()
      await adapter.stop()
      await f.dispose()
    }
  })

  it('refreshes a stale catalog before an existing session switches to a newly released model', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    const adapter = createAntigravityAdapter({
      descriptor: f.descriptor,
      logger: createLogger('agy-ttl-switch-test', (line) => f.logs.push(line)),
      session: f.session,
      loginFile: f.token,
      codexCommand: f.codex,
      probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
      usageTimeoutMs: READ_WAIT_MS,
      catalogTimeoutMs: READ_WAIT_MS,
      catalogTtlMs: 60_000,
    })
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    try {
      f.setPlan({ modelsOutput: modelOutput })
      const existing = await adapter.createSession({ cwd: f.project, access: 'workspace-write', hubTools: false, model: 'gemini-4-hydrogen' })
      await assert.rejects(adapter.setEffort(existing.externalId, 'max'), { code: 'bad_request' })
      assert.equal(f.rows().filter((row) => row.type === 'models').length, 1)

      mock.timers.tick(60_001)
      f.setPlan({ modelsOutput: modelOutput + 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n' })
      await adapter.setModel(existing.externalId, 'gemini-4-neon')
      assert.equal(f.rows().filter((row) => row.type === 'models').length, 2)
      await adapter.setEffort(existing.externalId, 'xhigh')
      assert.equal(f.rows().filter((row) => row.type === 'models').length, 2)
      if (process.platform === 'darwin') {
        await adapter.prompt(existing.externalId, [{ type: 'text', text: 'hello' }])
        const turn = f.rows().find((row) => row.type === 'turn')!
        assert.equal(turn.argv[turn.argv.indexOf('--model') + 1], 'gemini-4-neon-xhigh')
      }
    } finally {
      mock.timers.reset()
      await adapter.stop()
      await f.dispose()
    }
  })

  it('keeps the previous catalog and warns when refresh fails, then retries on the next call', { timeout: TEST_TIMEOUT_MS }, async () => {
    const f = fixture()
    const events: AdapterEventPayload[] = []
    const adapter = createAntigravityAdapter({
      descriptor: f.descriptor,
      logger: createLogger('agy-ttl-fail-test', (line) => f.logs.push(line)),
      session: f.session,
      loginFile: f.token,
      codexCommand: f.codex,
      probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
      usageTimeoutMs: READ_WAIT_MS,
      catalogTimeoutMs: READ_WAIT_MS,
      catalogTtlMs: 60_000,
    })
    adapter.on(({ event }) => events.push(event))
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const reads = (): number => f.rows().filter((row) => row.type === 'models').length
    const warnings = (): number => events.filter((event) => event.kind === 'log' && event.level === 'warn').length
    try {
      f.setPlan({ modelsOutput: modelOutput })
      await adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      const previousModels = adapter.advertisedModels!()
      const previousEfforts = adapter.advertisedEfforts!()
      assert.deepEqual(previousModels, baseModels)

      mock.timers.tick(60_001)
      f.setPlan({ modelsFail: true })
      const snapshot = await adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      assert.ok(snapshot !== null)
      assert.deepEqual(snapshot.groups[0]!.models, ['gemini-4-hydrogen', 'gemini-3.8-flash'])
      assert.deepEqual(adapter.advertisedModels!(), previousModels)
      assert.deepEqual(adapter.advertisedEfforts!(), previousEfforts)
      assert.equal(reads(), 2)
      assert.equal(warnings(), 1)

      // A clean exit with nothing parseable is a failed refresh too, not an empty catalog.
      f.setPlan({ modelsOutput: 'Fetching available models...\n' })
      await adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      assert.deepEqual(adapter.advertisedModels!(), previousModels)
      assert.equal(reads(), 3)
      assert.equal(warnings(), 2)

      // A failed refresh does not advance the TTL, so the next call retries without waiting.
      f.setPlan({ modelsOutput: modelOutput + 'gemini-4-neon-max\tGemini 4 Neon (Max)\n' })
      await adapter.readQuotaUsage!(AbortSignal.timeout(READ_WAIT_MS))
      assert.equal(reads(), 4)
      assert.ok(adapter.advertisedModels!()!.some((model) => model.value === 'gemini-4-neon' && model.name === 'Gemini 4 Neon'))
      assert.deepEqual(adapter.advertisedEfforts!()!.map((effort) => effort.value), ['low', 'medium', 'high', 'xhigh', 'max'])
    } finally {
      mock.timers.reset()
      await adapter.stop()
      await f.dispose()
    }
  })
})
