import assert from 'node:assert/strict'
import { chmodSync, closeSync, existsSync, fstatSync, mkdtempSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('desktop enrollment files preserve other Claude hooks and do not install global MCP credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-desktop-enroll-'))
  try {
    const { saveDesktopBinding, installClaudeHooks } = await import('./desktop-chat.mjs')
    const cwd = join(root, 'project'); mkdirSync(join(cwd, '.claude'), { recursive: true })
    const original = { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing-hook' }] }] } }
    const state = join(root, "Alice's state", 'desktop-endpoints', 'endpoint-test')
    const old = `"/old/python" "/old path/desktop-claude-hook.py" --state "${state}" --native-id 'native-id' --cwd "${cwd}" --legacy-root '/old'`
    const retained = [old.replace("'native-id'", "'native-id-2'"), old.replace('desktop-claude-hook.py', 'audit-desktop-claude-hook.py'),
      old.replace(state, state + '-other'), old.replace('/old/python', '/bin/echo'),
      old.replace(`--cwd "${cwd}"`, `--cwd "${cwd}-other"`)].map(command => ({ type: 'command', command }))
    original.hooks.Stop[0].hooks.push({ type: 'command', command: old }, ...retained)
    writeFileSync(join(cwd, '.claude/settings.local.json'), JSON.stringify(original))
    const binding = saveDesktopBinding({ dataDir: join(root, "Alice's state"), baseUrl: 'http://127.0.0.1:4317', repoRoot: root,
      result: { endpoint: { id: 'endpoint-test', nativeId: 'native-id', surface: 'claude', cwd, title: 'test', hostId: 'local' }, key: 'private-test-key' } })
    assert.equal(statSync(binding.file).mode & 0o777, 0o600)
    installClaudeHooks(binding, { initialize: false })
    installClaudeHooks(binding, { initialize: false })
    const settings = JSON.parse(readFileSync(join(cwd, '.claude/settings.local.json'), 'utf8'))
    assert.deepEqual(settings.permissions, original.permissions)
    assert.equal(settings.hooks.Stop.length, 2)
    assert.deepEqual(settings.hooks.Stop[0].hooks, [original.hooks.Stop[0].hooks[0], ...retained])
    assert.ok(!settings.hooks.Stop[1].hooks[0].command.includes('--legacy-root'))
    assert.ok(settings.hooks.Stop[1].hooks[0].command.includes('desktop-claude-hook.py'))
    assert.ok(!JSON.stringify(settings).includes('private-test-key'))
    const registration = JSON.parse(readFileSync(join(binding.directory, 'mcp-registration.json'), 'utf8'))
    assert.equal(registration.env.TRIDENT_DESKTOP_BINDING, binding.file)
    assert.ok(!JSON.stringify(registration).includes('private-test-key'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('prepare replaces the recorded custom interpreter command when reinstalling all Claude hooks', async t => {
  const { saveDesktopBinding, installClaudeHooks, findClaudePython } = await import('./desktop-chat.mjs')
  const python = findClaudePython()
  if (!python) return t.skip('No eligible Python 3.9+ interpreter for prepare')
  const root = mkdtempSync(join(tmpdir(), 'trident-change-interpreter-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = join(root, 'custom interpreter'), next = join(root, 'replacement interpreter')
  symlinkSync(python, first)
  symlinkSync(python, next)
  const binding = saveDesktopBinding({ dataDir: join(root, 'state'), baseUrl: 'http://127.0.0.1:4317',
    repoRoot: fileURLToPath(new URL('../', import.meta.url)),
    result: { endpoint: { id: 'endpoint-test', nativeId: 'native', surface: 'claude', cwd: root, hostId: 'local' }, key: 'test-key' } })
  const record = join(binding.directory, 'claude-hook-command.json')
  for (const interpreter of [first, next, next]) {
    const { settingsFile } = installClaudeHooks(binding, { python: interpreter })
    const commands = JSON.parse(readFileSync(record, 'utf8'))
    const [command] = commands
    assert.ok(command.startsWith(`'${interpreter}' `))
    assert.deepEqual(commands, [command])
    assert.equal(statSync(record).mode & 0o777, 0o600)
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'))
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'ConfigChange', 'SessionEnd']) {
      assert.deepEqual(settings.hooks[event].flatMap(entry => entry.hooks.map(hook => hook.command)), [command])
    }
  }
})

test('Claude enrollment installs real scoped ConfigChange and SessionEnd hooks idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-hooks-rearm-'))
  try {
    const { saveDesktopBinding, installClaudeHooks } = await import('./desktop-chat.mjs')
    const cwd = join(root, 'project'); mkdirSync(cwd)
    const binding = saveDesktopBinding({ dataDir: join(root, 'state'), baseUrl: 'http://127.0.0.1:4317', repoRoot: root,
      result: { endpoint: { id: 'endpoint-test', nativeId: 'native-id', surface: 'claude', cwd, hostId: 'local' }, key: 'private-test-key' } })
    const options = { initialize: false, maintenanceEndpointId: 'endpoint-helper', claudeUrl: 'claude.ai/epitaxy/local_00000000-0000-4000-8000-000000000001' }
    installClaudeHooks(binding, options); installClaudeHooks(binding, options)
    const settings = JSON.parse(readFileSync(join(cwd, '.claude/settings.local.json'), 'utf8'))
    assert.equal(settings.hooks.ConfigChange.length, 1)
    assert.equal(settings.hooks.ConfigChange[0].matcher, 'local_settings')
    assert.equal(settings.hooks.ConfigChange[0].hooks[0].asyncRewake, true)
    assert.equal(settings.hooks.SessionEnd.length, 1)
    assert.ok(!settings.hooks.SessionEnd[0].hooks[0].asyncRewake)
    const recovery = JSON.parse(readFileSync(join(binding.directory, 'recovery-config.json'), 'utf8'))
    assert.equal(recovery.maintenanceEndpointId, options.maintenanceEndpointId)
    assert.equal(recovery.nativeId, binding.endpoint.nativeId)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('scoped CLI MCP mode speaks initialize/notifications/tools protocol and retains inbox identity', async t => {
  const { invokeDesktopMcp, saveDesktopBinding } = await import('./desktop-chat.mjs')
  const root = mkdtempSync(join(tmpdir(), 'trident-cli-mcp-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  // Preload the transport in the child so the actual CLI parses --binding and --mcp.
  const preload = join(root, 'fetch.mjs')
  writeFileSync(preload, `
    import assert from 'node:assert/strict'
    const methods = []
    globalThis.fetch = async (url, init) => {
      const request = new Request(url, init)
      assert.equal(request.headers.get('authorization'), 'Bearer test-private-key')
      // The HTTP MCP client confirms the key's identity with the hub before its first call.
      if (request.url === 'http://127.0.0.1:4317/api/desktop/self') {
        assert.equal(request.method, 'GET')
        return Response.json({ id: 'endpoint_test', surface: 'codex', nativeId: 'native-id', cwd: ${JSON.stringify(root)} })
      }
      assert.equal(request.url, 'http://127.0.0.1:4317/api/desktop/mcp')
      assert.equal(request.method, 'POST')
      const message = await request.json()
      methods.push(message.method)
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
      const result = message.method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } }
        : { content: [{ type: 'text', text: JSON.stringify({ methods, tool: message.params.name, inbox: 'own-only' }) }] }
      return Response.json({ jsonrpc: '2.0', id: message.id, result })
    }
  `)
  const binding = saveDesktopBinding({ dataDir: join(root, 'state'), baseUrl: 'http://127.0.0.1:4317', repoRoot: root,
    result: { endpoint: { id: 'endpoint_test', nativeId: 'native-id', surface: 'codex', cwd: root, title: 'test', hostId: 'local' }, key: 'test-private-key' } })
  const { execFile } = await import('node:child_process')
  const stdout = await new Promise((resolve, reject) => execFile(
    process.execPath,
    ['--import', preload, fileURLToPath(new URL('./desktop-chat.mjs', import.meta.url)), '--binding', binding.file, '--mcp', 'inbox'],
    { timeout: 5000, killSignal: 'SIGKILL' },
    (error, output) => error ? reject(error) : resolve(output)
  ))
  assert.deepEqual(JSON.parse(stdout), {
    methods: ['initialize', 'notifications/initialized', 'tools/call'],
    tool: 'trident_chat_inbox',
    inbox: 'own-only',
  })
  await assert.rejects(invokeDesktopMcp(binding, { method: 'POST', path: '/endpoints', body: {} }), /scoped/)
})

test('Claude CLI keeps inbox JSON on stdout and reports the next page for REST and MCP', async t => {
  const { saveDesktopBinding, runDesktopChat } = await import('./desktop-chat.mjs')
  const root = mkdtempSync(join(tmpdir(), 'trident-cli-pages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const endpoint = { id: 'endpoint_reader', nativeId: 'reader', surface: 'claude', cwd: root, hostId: 'local' }
  const binding = saveDesktopBinding({ dataDir: root, baseUrl: 'http://127.0.0.1:4317', repoRoot: root, result: { endpoint, key: 'key' } })
  const page = [{ id: 'mail-1' }]
  const out = t.mock.method(console, 'log', () => {})
  const hints = t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const req = new Request(url, init)
    if (req.url.endsWith('/inbox')) return Response.json(page, { headers: { 'X-Trident-Inbox-More': 'true' } })
    if (req.url.endsWith('/self')) return Response.json(endpoint)
    const rpc = await req.json()
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } }
      : { content: [{ type: 'text', text: JSON.stringify(page) }, { type: 'text', text: '还有更多消息。' }] }
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
  })
  for (const mode of [[], ['--mcp']]) {
    await runDesktopChat(['--binding', binding.file, ...mode, 'inbox'])
    assert.deepEqual(JSON.parse(out.mock.calls.at(-1).arguments[0]), page)
    assert.match(hints.mock.calls.at(-1).arguments[0], /再次运行 inbox，获取下一页/u)
  }
  assert.equal(hints.mock.callCount(), 2)
})

test('installClaudeHooks atomically replaces settings.local.json via rename with 0600 permissions and no leftover tmp files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-atomic-settings-'))
  try {
    const { saveDesktopBinding, installClaudeHooks } = await import('./desktop-chat.mjs')
    const cwd = join(root, 'project')
    const claudeDir = join(cwd, '.claude')
    mkdirSync(claudeDir, { recursive: true })
    const settingsFile = join(claudeDir, 'settings.local.json')
    const oldContent = JSON.stringify({ permissions: { allow: ['Read'] } })
    writeFileSync(settingsFile, oldContent, { mode: 0o644 })
    writeFileSync(join(claudeDir, 'settings.local.json.stale.tmp'), 'stale')
    const binding = saveDesktopBinding({
      dataDir: join(root, 'state'),
      baseUrl: 'http://127.0.0.1:4317',
      repoRoot: root,
      result: { endpoint: { id: 'endpoint-atomic', nativeId: 'native-atomic', surface: 'claude', cwd, title: 'test', hostId: 'local' }, key: 'private-test-key' }
    })

    const oldFd = openSync(settingsFile, 'r')
    try {
      const oldIno = fstatSync(oldFd).ino
      installClaudeHooks(binding, { initialize: false })
      const buffer = Buffer.alloc(Buffer.byteLength(oldContent) + 64)
      const bytesRead = readSync(oldFd, buffer, 0, buffer.length, 0)
      assert.equal(buffer.subarray(0, bytesRead).toString('utf8'), oldContent)
      assert.notEqual(statSync(settingsFile).ino, oldIno)
      const updated = JSON.parse(readFileSync(settingsFile, 'utf8'))
      assert.ok(Array.isArray(updated.hooks?.Stop))
    } finally {
      closeSync(oldFd)
    }

    assert.equal(statSync(settingsFile).mode & 0o777, 0o600)
    const files = readdirSync(claudeDir)
    assert.deepEqual(files.sort(), ['settings.local.json', 'settings.local.json.stale.tmp'])
    assert.deepEqual(readdirSync(binding.directory).filter(name => name.endsWith('.tmp')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('privateJson preserves a pre-existing same-named temporary file when wx fails with EEXIST', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trident-private-json-eexist-'))
  try {
    const { privateJson } = await import('./desktop-chat.mjs')
    const target = join(root, 'binding.json')
    const existingTmp = `${target}.collision.tmp`
    writeFileSync(existingTmp, 'other-writer')
    assert.throws(
      () => privateJson(target, { ok: true }, { suffix: 'collision' }),
      error => error?.code === 'EEXIST'
    )
    assert.equal(readFileSync(existingTmp, 'utf8'), 'other-writer')
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('owner create posts new Antigravity and Codex chat requests with the owner token and never needs a binding', async t => {
  const root = mkdtempSync(join(tmpdir(), 'trident-cli-create-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state'); mkdirSync(state)
  writeFileSync(join(state, 'token'), 'owner-test-token\n')
  const promptFile = join(root, 'prompt.txt'); writeFileSync(promptFile, '帮我梳理这周的计划\n第二行')
  const preload = join(root, 'fetch.mjs')
  writeFileSync(preload, `
    import assert from 'node:assert/strict'
    globalThis.fetch = async (url, init) => {
      const request = new Request(url, init)
      assert.equal(request.url, 'http://127.0.0.1:4317/api/desktop/conversations')
      assert.equal(request.method, 'POST')
      assert.equal(request.headers.get('authorization'), 'Bearer owner-test-token')
      const body = await request.json()
      const expected = body.project
        ? { surface: 'codex', title: '项目', prompt: '帮我梳理这周的计划\\n第二行', project: '记账应用' }
        : body.surface === 'codex'
        ? { surface: 'codex', title: '周计划', prompt: '帮我梳理这周的计划\\n第二行', model: 'gpt-6.2-astra', cwd: ${JSON.stringify(root)} }
        : { surface: 'antigravity', title: '周计划', prompt: '帮我梳理这周的计划\\n第二行', model: 'flash' }
      assert.deepEqual(body, expected)
      return Response.json({ endpoint: { id: 'endpoint_new', surface: 'antigravity', nativeId: '2f7058a5-0a44-4dc7-9a49-b0fc262271a3', cwd: null, title: '周计划' } })
    }
  `)
  const { execFile } = await import('node:child_process')
  const run = args => new Promise(resolve => execFile(process.execPath,
    ['--import', preload, fileURLToPath(new URL('./desktop-chat.mjs', import.meta.url)), '--data-dir', state, ...args],
    { timeout: 5000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })))
  const created = await run(['create', '--surface', 'antigravity', '--title', '周计划', '--prompt-file', promptFile, '--model', 'flash'])
  assert.equal(created.code, 0, created.stderr)
  assert.equal(JSON.parse(created.stdout).endpoint.id, 'endpoint_new')
  const claude = await run(['create', '--surface', 'claude', '--title', 'x', '--prompt-file', promptFile])
  assert.notEqual(claude.code, 0)
  assert.match(claude.stderr, /Only Antigravity and Codex/)
  const codexWithoutCwd = await run(['create', '--surface', 'codex', '--title', 'x', '--prompt-file', promptFile])
  assert.notEqual(codexWithoutCwd.code, 0)
  assert.match(codexWithoutCwd.stderr, /--project <new folder name> or --cwd/)
  const agyWithCwd = await run(['create', '--surface', 'antigravity', '--title', 'x', '--prompt-file', promptFile, '--cwd', root])
  assert.notEqual(agyWithCwd.code, 0)
  assert.match(agyWithCwd.stderr, /omit --cwd/)
  const both = await run(['create', '--surface', 'codex', '--title', 'x', '--prompt-file', promptFile, '--cwd', root, '--project', 'p'])
  assert.notEqual(both.code, 0)
  assert.match(both.stderr, /not both/)
  const project = await run(['create', '--surface', 'codex', '--title', '项目', '--prompt-file', promptFile, '--project', '记账应用'])
  assert.equal(project.code, 0, project.stderr)
  const codex = await run(['create', '--surface', 'codex', '--title', '周计划', '--prompt-file', promptFile, '--model', 'gpt-6.2-astra', '--cwd', root])
  assert.equal(codex.code, 0, codex.stderr)
  const missing = await run(['create', '--title', 'x'])
  assert.notEqual(missing.code, 0)
  assert.match(missing.stderr, /--prompt-file/)
})

test('owner attach uses the hub binding and recovers a lost response only for a unique private identity', async t => {
  const { runDesktopChat } = await import('./desktop-chat.mjs')
  const { ERROR_HTTP_STATUS } = await import('@trident/protocol')
  const { createDesktopStore, createDesktopMessenger } = await import('@trident/core')
  const { handleDesktopRoute } = await import('../packages/server/dist/desktop-http.js')
  const root = mkdtempSync(join(tmpdir(), 'trident-attach-'))
  const baseUrl = 'http://127.0.0.1:5444'
  const store = createDesktopStore(root)
  const messenger = createDesktopMessenger({ repoRoot: root, store, transport: { probe: assert.fail, deliver: assert.fail } })
  t.after(async () => { await messenger.dispose(); rmSync(root, { recursive: true, force: true }) })
  writeFileSync(join(root, 'token'), 'owner-test')
  let published, inode, loseResponse = false, truncated = false
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, baseUrl + '/api/desktop/endpoints')
    try {
      await handleDesktopRoute({ req: { headers: {} }, method: init.method, body: JSON.parse(init.body),
        res: { writeHead() {}, end(body) { published = JSON.parse(body) } }, url: new URL(url), baseUrl, messenger,
        owner: init.headers.Authorization === 'Bearer owner-test' })
    } catch (error) { return Response.json(error.toJSON(), { status: ERROR_HTTP_STATUS[error.code] }) }
    inode = statSync(published.bindingFile).ino
    if (truncated) return new Response(published.key)
    if (loseResponse) throw Error('Response dropped after commit')
    return Response.json(published)
  })
  const output = []
  t.mock.method(console, 'log', value => output.push(value))
  const attach = nativeId => runDesktopChat(['attach', '--surface', 'claude', '--native-id', nativeId,
    '--cwd', root, '--title', '讨论', '--data-dir', root, '--url', baseUrl])
  const parent = join(root, 'desktop-endpoints')
  writeFileSync(parent, 'occupied')
  await assert.rejects(attach('first'), { code: 'internal' })
  assert.deepEqual(store.endpoints(), [])
  rmSync(parent)
  await attach('first')
  const first = JSON.parse(output.pop())
  assert.equal(first.bindingFile, published.bindingFile)
  assert.equal(statSync(first.bindingFile).ino, inode)
  const binding = JSON.parse(readFileSync(first.bindingFile, 'utf8'))
  assert.equal(binding.baseUrl, baseUrl)
  assert.ok(binding.key === published.key && store.authenticate(binding.key).id === first.endpoint.id)
  assert.ok(!JSON.stringify(first).includes(binding.key))
  assert.equal(JSON.parse(readFileSync(first.mcpRegistration, 'utf8')).env.TRIDENT_DESKTOP_BINDING, first.bindingFile)

  loseResponse = true
  await assert.rejects(attach('lost'), /request failed or timed out/)
  await attach('lost')
  assert.equal(store.endpoints().length, 2)
  const recovered = JSON.parse(output.pop())
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.bindingFile, published.bindingFile)
  assert.ok(!JSON.stringify(recovered).includes(published.key))
  assert.equal(statSync(recovered.bindingFile).ino, inode)

  truncated = true
  await assert.rejects(attach('truncated'), error => error.code === 'adapter_failed' && !error.message.includes(published.key))
  await attach('truncated')
  assert.equal(JSON.parse(output.pop()).bindingFile, published.bindingFile)

  const conflict = { code: 'conflict', message: 'Native conversation already enrolled' }
  const duplicate = join(root, 'desktop-endpoints', 'endpoint_duplicate')
  mkdirSync(duplicate, { mode: 0o700 })
  const original = JSON.parse(readFileSync(recovered.bindingFile, 'utf8'))
  writeFileSync(join(duplicate, 'binding.json'), JSON.stringify({ ...original, endpointId: 'endpoint_duplicate',
    endpoint: { ...original.endpoint, id: 'endpoint_duplicate' } }), { mode: 0o600 })
  await assert.rejects(attach('lost'), conflict)
  for (const other of [{ surface: 'codex' }, { hostId: 'remote' }]) {
    writeFileSync(join(duplicate, 'binding.json'), JSON.stringify({ ...original, endpointId: 'endpoint_duplicate',
      endpoint: { ...original.endpoint, id: 'endpoint_duplicate', ...other } }))
    await attach('lost')
    assert.equal(JSON.parse(output.pop()).bindingFile, recovered.bindingFile)
  }
  rmSync(duplicate, { recursive: true })
  for (const mode of [0o644, 0o400]) {
    chmodSync(recovered.bindingFile, mode)
    await assert.rejects(attach('lost'), conflict)
  }
  chmodSync(recovered.bindingFile, 0o600)
  const uid = process.getuid()
  const owner = t.mock.method(process, 'getuid', () => uid + 1)
  try { await assert.rejects(attach('lost'), conflict) } finally { owner.mock.restore() }
  renameSync(recovered.bindingFile, join(root, 'moved'))
  symlinkSync(join(root, 'moved'), recovered.bindingFile)
  await assert.rejects(attach('lost'), conflict)
  assert.deepEqual(output, [])
})

test('duty CLI sets and clears the project with owner credentials', async t => {
  const { runDesktopChat } = await import('./desktop-chat.mjs')
  const root = mkdtempSync(join(tmpdir(), 'trident-duty-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'token'), 'owner-test')
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.method, init.body, init.headers.Authorization])
    return Response.json({})
  })
  t.mock.method(console, 'log', () => {})
  const project = '/work/项目 A&B'
  const base = 'http://localhost:4317'
  const args = ['--data-dir', root, '--url', base, 'duty']
  await runDesktopChat([...args, 'set', project, 'endpoint_ceo'])
  await runDesktopChat([...args, 'clear', project])
  assert.deepEqual(calls, [
    [base + '/api/desktop/duty', 'PUT', JSON.stringify({ project, endpointId: 'endpoint_ceo' }), 'Bearer owner-test'],
    [base + '/api/desktop/duty?project=' + encodeURIComponent(project), 'DELETE', undefined, 'Bearer owner-test'],
  ])
  calls.length = 0
  await assert.rejects(runDesktopChat(args), { code: 'bad_request', message: /用法：duty set/ })
  await assert.rejects(runDesktopChat([...args, 'bogus', '/abs']), { code: 'bad_request', message: /用法：duty set/ })
  await assert.rejects(runDesktopChat([...args, 'set', 'relative', 'id']), { code: 'bad_request', message: /绝对路径/ })
  const uninitialized = mkdtempSync(join(tmpdir(), 'trident-duty-no-token-'))
  t.after(() => rmSync(uninitialized, { recursive: true, force: true }))
  const noTokenArgs = ['--data-dir', uninitialized, '--url', base, 'duty']
  await assert.rejects(runDesktopChat(noTokenArgs), { code: 'bad_request', message: /用法：duty set/ })
  await assert.rejects(runDesktopChat([...noTokenArgs, 'bogus', '/abs']), { code: 'bad_request', message: /用法：duty set/ })
  await assert.rejects(runDesktopChat([...noTokenArgs, 'set', 'relative', 'id']), { code: 'bad_request', message: /绝对路径/ })
  assert.deepEqual(calls, [])
})

test('Claude Python discovery skips missing, old and installer executables in order', async t => {
  const { claudePythonCandidates, findClaudePython } = await import('./desktop-chat.mjs')
  assert.deepEqual(claudePythonCandidates(), [join(homedir(), '.local/bin/python3'), '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3', '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3'])
  const root = mkdtempSync(join(tmpdir(), 'trident-python-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const candidates = ['missing', 'old', 'first', 'second'].map(name => join(root, name))
  for (const [i, path] of candidates.entries()) {
    if (i) writeFileSync(path, `#!/bin/sh\necho ${i} >> "${root}/calls"\nexit ${i === 1 ? 1 : 0}\n`, { mode: 0o700 })
  }
  const shim = join(root, 'shim')
  symlinkSync('/usr/bin/python3', shim)
  const previous = process.env.TRIDENT_PYTHON
  try {
    delete process.env.TRIDENT_PYTHON
    assert.equal(findClaudePython(undefined, ['/usr/bin/python3', shim, ...candidates]), candidates[2])
    assert.equal(readFileSync(join(root, 'calls'), 'utf8'), '1\n2\n')
    process.env.TRIDENT_PYTHON = candidates[3]
    assert.equal(findClaudePython(undefined, candidates), candidates[3])
    assert.equal(findClaudePython(candidates[2], candidates), candidates[2])
    for (const invalid of ['python3', '/usr/bin/python3', shim, candidates[0], candidates[1]]) {
      assert.equal(findClaudePython(invalid, candidates), null)
    }
  } finally {
    if (previous === undefined) delete process.env.TRIDENT_PYTHON
    else process.env.TRIDENT_PYTHON = previous
  }
})

test('Claude prepare names missing prerequisites before touching settings', async () => {
  const { installClaudeHooks, saveDesktopBinding } = await import('./desktop-chat.mjs')
  const root = mkdtempSync(join(tmpdir(), 'trident-hook-missing-'))
  try {
    const cwd = join(root, 'project'); mkdirSync(cwd)
    const binding = saveDesktopBinding({ dataDir: join(root, 'state'), baseUrl: 'http://127.0.0.1:4317', repoRoot: root,
      result: { endpoint: { id: 'endpoint-test', nativeId: 'native-id', surface: 'claude', cwd, hostId: 'local' }, key: 'private-test-key' } })
    assert.throws(() => installClaudeHooks(binding, { python: join(root, 'missing-python') }),
      (error) => /Python 3.9\+/u.test(error.message) && error.message.includes('desktop_claude_wake.py') && error.message.includes('--python'))
    assert.equal(existsSync(join(cwd, '.claude')), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Claude prepare checks the bundled module and binds the original session', async t => {
  const { findClaudePython, installClaudeHooks, saveDesktopBinding } = await import('./desktop-chat.mjs')
  const python = findClaudePython()
  if (!python) return t.skip('No eligible absolute Python 3.9+ executable')
  const root = mkdtempSync(join(tmpdir(), 'trident-hook-import-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts')
  mkdirSync(scripts)
  for (const name of ['desktop-claude-hook.py', 'desktop-chat.mjs']) writeFileSync(join(scripts, name), '')
  const module = join(scripts, 'desktop_claude_wake.py')
  writeFileSync(module, 'raise ImportError("invalid runtime")')
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const binding = saveDesktopBinding({ dataDir: join(root, 'state'), baseUrl: 'http://127.0.0.1:4317', repoRoot: root,
    result: { endpoint: { id: 'endpoint-test', nativeId: 'native-id', surface: 'claude', cwd, hostId: 'local' }, key: 'private-test-key' } })
  assert.throws(() => installClaudeHooks(binding, { python }), /无法导入 desktop_claude_wake/u)
  assert.equal(existsSync(join(cwd, '.claude')), false)
  writeFileSync(module, readFileSync(new URL('./desktop_claude_wake.py', import.meta.url)))
  installClaudeHooks(binding, { python })
  const control = JSON.parse(readFileSync(join(binding.directory, '.peer-mailbox/wake-control.json'), 'utf8'))
  assert.equal(control.session_id, binding.endpoint.nativeId)
  assert.ok(control.inbox_command.includes(binding.file))
})
