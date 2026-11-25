import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  checkHubHealth,
  fetchStaleDecisions,
  isEntryPoint,
  runSessionCheck,
  sessionCheckMessage,
  staleDecisionsMessage,
} from '../plugins/trident/scripts/session-check.mjs'
import { resolveTridentRoot } from '../plugins/trident/scripts/mcp.mjs'

test('session health check falls back to health when ping is unavailable', async (t) => {
  const originalFetch = globalThis.fetch
  const paths = []
  globalThis.fetch = async (url) => {
    paths.push(new URL(url).pathname)
    return paths.length === 1
      ? new Response(null, { status: 404 })
      : new Response(null, { status: 200 })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  assert.equal(await checkHubHealth({ url: 'http://127.0.0.1:4317/', token: 'token' }), true)
  assert.deepEqual(paths, ['/api/ping', '/api/health'])
})

test('a refused connection reads as a stopped hub, while other failures still throw', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }) }
  assert.equal(await checkHubHealth({ url: 'http://127.0.0.1:4317', token: 'token' }), false)
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }) }
  await assert.rejects(checkHubHealth({ url: 'http://127.0.0.1:4317', token: 'token' }), TypeError)
})

test('a stopped hub produces the start hint instead of silence', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }) }
  const outputs = []
  const message = await runSessionCheck({
    env: { CLAUDE_PROJECT_DIR: '/project', TRIDENT_DATA_DIR: '/state', CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT: '/trident' },
    print: (text) => outputs.push(text),
    readFile: async () => 'token',
  })
  assert.equal(message, sessionCheckMessage({ projectHasConfig: true, hubHealthy: false, tridentRoot: '/trident' }))
  assert.deepEqual(outputs, [message])
})

test('entry detection compares real paths, so a symlinked plugin path still starts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trident-entry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'real.mjs')
  writeFileSync(target, '')
  symlinkSync(target, join(dir, 'link.mjs'))
  const url = pathToFileURL(target).href
  assert.equal(isEntryPoint(url, join(dir, 'link.mjs')), true)
  assert.equal(isEntryPoint(url, join(dir, 'missing.mjs')), false)
  assert.equal(isEntryPoint(url, undefined), false)
})

/** Runs the launcher against a fake checkout whose bridge is `bridgeSource`; resolves with how it ended. */
const runLauncher = (t, bridgeSource, { signalAfterStart } = {}) => {
  const fake = mkdtempSync(join(tmpdir(), 'trident-launcher-'))
  t.after(() => rmSync(fake, { recursive: true, force: true }))
  mkdirSync(join(fake, 'packages', 'mcp', 'dist'), { recursive: true })
  writeFileSync(join(fake, 'packages', 'mcp', 'dist', 'bin.js'), bridgeSource)
  const launcher = spawn(process.execPath, [join(root, 'plugins', 'trident', 'scripts', 'mcp.mjs')], {
    env: { ...process.env, TRIDENT_ROOT: fake, TRIDENT_DATA_DIR: join(fake, 'state') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return new Promise((resolve, reject) => {
    // Process start can queue behind macOS exec checks under load; only the outcome is asserted.
    const timer = setTimeout(() => { launcher.kill('SIGKILL'); reject(new Error('launcher did not finish')) }, 60_000)
    let stderr = ''
    launcher.stderr.on('data', (chunk) => {
      stderr += chunk
      if (signalAfterStart && stderr.includes('bridge-ready')) launcher.kill(signalAfterStart)
    })
    launcher.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }) })
  })
}

test('the launcher passes on the bridge exit code', async (t) => {
  const { code, signal } = await runLauncher(t, 'process.exit(3)\n')
  assert.equal(signal, null)
  assert.equal(code, 3)
})

test('a SIGTERM sent to the launcher ends the bridge, which dies of that signal', async (t) => {
  const bridge = "process.stderr.write('bridge-ready\\n'); setInterval(() => {}, 1000)\n"
  const { code, signal } = await runLauncher(t, bridge, { signalAfterStart: 'SIGTERM' })
  assert.equal(code, null)
  assert.equal(signal, 'SIGTERM')
})

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const readJson = async (relativePath) => JSON.parse(await readFile(join(root, relativePath), 'utf8'))

const frontMatter = (source) => {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(source)
  assert.ok(match, 'SKILL.md must start with YAML front matter')
  return match[1]
}

test('plugin JSON files match the Claude Code plugin contract', async () => {
  assert.deepEqual(await readJson('.claude-plugin/marketplace.json'), {
    name: 'trident-local',
    owner: { name: 'Trident' },
    description: 'Trident：让 Claude Code 当 CEO，把开发工作派给 Codex 和 Antigravity',
    plugins: [
      { name: 'trident', source: './plugins/trident', description: '当 CEO：派任务、等结果、审改动、做决定' },
    ],
  })
  assert.deepEqual(await readJson('plugins/trident/.claude-plugin/plugin.json'), {
    name: 'trident',
    displayName: 'Trident',
    version: '0.7.0',
    description: '让 Claude Code 通过 Trident 统筹 Codex 和 Antigravity 开发工作。',
    author: { name: 'Trident' },
    userConfig: {
      trident_root: {
        type: 'directory',
        title: 'Trident 仓库目录',
        description: '可选。Trident 仓库的根目录，里面有 packages/ 和 scripts/。留空时使用 hub 启动时记下的目录。',
      },
    },
  })
  assert.deepEqual(await readJson('plugins/trident/.mcp.json'), {
    mcpServers: {
      trident: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs'],
        env: { TRIDENT_ROOT: '${user_config.trident_root}', TRIDENT_URL: 'http://127.0.0.1:4317', TRIDENT_CALLER: 'claude' },
      },
    },
  })
  assert.deepEqual(await readJson('plugins/trident/hooks/hooks.json'), {
    hooks: {
      SessionStart: [
        {
          matcher: 'startup',
          hooks: [
            {
              type: 'command',
              command: 'node',
              args: ['${CLAUDE_PLUGIN_ROOT}/scripts/session-check.mjs'],
              timeout: 10,
            },
          ],
        },
      ],
    },
  })
})

test('MCP launcher prefers a built trident_root, then the recorded root, then an in-place plugin', () => {
  const built = new Set(['/opt/option', '/opt/recorded', '/opt/inplace'].map((root) => join(root, 'packages', 'mcp', 'dist', 'bin.js')))
  const exists = (file) => built.has(file)
  const read = (file) => {
    if (file === join('/state', 'repo-root')) return '/opt/recorded\n'
    throw new Error('missing')
  }
  const resolveWith = (env, overrides = {}) => resolveTridentRoot({
    env: { TRIDENT_DATA_DIR: '/state', ...env }, exists, read, pluginRoot: '/opt/inplace/plugins/trident', ...overrides,
  })
  assert.equal(resolveWith({ TRIDENT_ROOT: '/opt/option' }), '/opt/option')
  assert.equal(resolveWith({ CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT: ' /opt/option ' }), '/opt/option')
  for (const unset of ['', '${user_config.trident_root}', 'relative/path', '/opt/not-built']) {
    assert.equal(resolveWith({ TRIDENT_ROOT: unset }), '/opt/recorded')
  }
  assert.equal(resolveWith({}, { read: () => { throw new Error('missing') } }), '/opt/inplace')
  assert.equal(resolveWith({}, { read: () => '/opt/not-built\n', pluginRoot: '/cache/trident/0.7.0' }), null)
})

test('skills declare the required front matter', async () => {
  for (const skill of ['ceo', 'init', 'tasks', 'doctor']) {
    const source = await readFile(join(root, 'plugins', 'trident', 'skills', skill, 'SKILL.md'), 'utf8')
    const yaml = frontMatter(source)
    assert.match(yaml, new RegExp(`^name: ${skill}$`, 'mu'))
    assert.match(yaml, /^description: .+$/mu)
  }

  for (const skill of ['init', 'tasks', 'doctor']) {
    const source = await readFile(join(root, 'plugins', 'trident', 'skills', skill, 'SKILL.md'), 'utf8')
    assert.match(frontMatter(source), /^disable-model-invocation: true$/mu)
  }

  const init = await readFile(join(root, 'plugins', 'trident', 'skills', 'init', 'SKILL.md'), 'utf8')
  assert.match(frontMatter(init), /^argument-hint: "\[项目目录\]"$/mu)
})

test('CEO skill is an exact copy of its task source', async () => {
  const [expected, actual] = await Promise.all([
    readFile(join(root, 'codex', 'tasks', 'T85-ceo-skill.md')),
    readFile(join(root, 'plugins', 'trident', 'skills', 'ceo', 'SKILL.md')),
  ])
  assert.deepEqual(actual, expected)
})

test('session check message is silent for unconfigured and healthy projects', () => {
  assert.equal(sessionCheckMessage({ projectHasConfig: false, hubHealthy: false, tridentRoot: '/trident' }), '')
  assert.equal(sessionCheckMessage({ projectHasConfig: true, hubHealthy: true, tridentRoot: '/trident' }), '')
})

test('session check message tells the user how to start an unhealthy hub', () => {
  const message = sessionCheckMessage({ projectHasConfig: true, hubHealthy: false, tridentRoot: '/trident' })
  assert.match(message, /Hub 未运行/u)
  assert.match(message, /\/trident/u)
  assert.match(message, /npm run hub -- start/u)
})

test('session check stays silent when reads or health checks fail', async () => {
  const baseEnv = {
    CLAUDE_PROJECT_DIR: '/project',
    CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT: '/trident',
    TRIDENT_DATA_DIR: '/state',
  }
  const outputs = []
  const print = (message) => outputs.push(message)

  await assert.doesNotReject(runSessionCheck({
    env: baseEnv,
    print,
    readFile: async () => {
      throw new Error('read failed')
    },
  }))
  await assert.doesNotReject(runSessionCheck({
    env: baseEnv,
    print,
    readFile: async () => 'token',
    healthCheck: async () => {
      throw new Error('network failed')
    },
  }))
  assert.deepEqual(outputs, [])
})

test('unhealthy hub hint names the recorded root when the plugin option is unset', async () => {
  const outputs = []
  const message = await runSessionCheck({
    env: { CLAUDE_PROJECT_DIR: '/project', TRIDENT_DATA_DIR: '/state' },
    print: (text) => outputs.push(text),
    readFile: async (file) => (file === join('/state', 'repo-root') ? '/recorded/trident\n' : 'token'),
    healthCheck: async () => false,
  })
  assert.equal(message, sessionCheckMessage({ projectHasConfig: true, hubHealthy: false, tridentRoot: '/recorded/trident' }))
  assert.deepEqual(outputs, [message])
})

const hour = 60 * 60 * 1000
const now = 100 * hour
const decisionTask = (overrides = {}) => ({
  id: 'tsk_forgotten',
  title: '待处理的任务',
  status: 'awaiting_acceptance',
  updatedAt: now - 2 * hour,
  attention: null,
  ...overrides,
})

test('stale decisions are silent until the inclusive two-hour threshold', () => {
  assert.equal(staleDecisionsMessage([], now), '')
  assert.equal(staleDecisionsMessage([decisionTask({ updatedAt: now - 119 * 60 * 1000 })], now), '')
  assert.equal(staleDecisionsMessage([decisionTask()], now), [
    '有 1 个任务在等你决定，已经停了 2 小时以上：',
    'tsk_forgotten 待处理的任务（已等 2 小时，待验收）',
    '请用 trident_task_report 查看报告，再用 trident_task_decide 处理。',
  ].join('\n'))
})

test('stale decisions exclude other statuses and sort oldest first without mutating input', () => {
  for (const status of ['accepted', 'rejected', 'cancelled', 'queued', 'running', 'implementing', 'reviewing', 'quota_wait']) {
    assert.equal(staleDecisionsMessage([decisionTask({ status, updatedAt: 0 })], now), '')
  }
  const tasks = [
    decisionTask({ id: 'tsk_recent', updatedAt: now - 3 * hour }),
    decisionTask({ id: 'tsk_oldest', updatedAt: now - 9.9 * hour }),
  ]
  const original = structuredClone(tasks)
  const message = staleDecisionsMessage(tasks, now)
  assert.match(message, /^有 2 个任务/u)
  assert.match(message.split('\n')[1], /tsk_oldest.*已等 9 小时/u)
  assert.match(message.split('\n')[2], /tsk_recent.*已等 3 小时/u)
  assert.deepEqual(tasks, original)
})

test('stale decisions switch from hours to floored days at 48 hours', () => {
  for (const [hours, elapsed] of [[47, '47 小时'], [48, '2 天'], [71, '2 天'], [74, '3 天']]) {
    const message = staleDecisionsMessage([decisionTask({ updatedAt: now - hours * hour })], now)
    assert.ok(message.includes(`已等 ${elapsed}，待验收`))
  }
})

test('stale decisions show attention reasons without full messages or briefs', () => {
  const message = staleDecisionsMessage([
    decisionTask({ id: 'tsk_reason', status: 'needs_attention', attention: { reason: 'interrupted', message: 'private attention text' }, brief: 'private brief' }),
    decisionTask({ id: 'tsk_null', status: 'needs_attention' }),
    decisionTask({ id: 'tsk_missing', status: 'needs_attention', attention: undefined }),
  ], now)
  assert.match(message, /tsk_reason.*需要决定：interrupted/u)
  assert.match(message, /tsk_null.*需要决定）/u)
  assert.match(message, /tsk_missing.*需要决定）/u)
  assert.doesNotMatch(message, /private/u)
})

test('stale decisions skip malformed entries', () => {
  const malformed = [null, undefined, false, 123, 'task', [], {},
    decisionTask({ updatedAt: undefined }), decisionTask({ updatedAt: '0' }),
    decisionTask({ updatedAt: NaN }), decisionTask({ updatedAt: Infinity }),
    decisionTask({ id: null }), decisionTask({ title: {} }),
  ]
  assert.equal(staleDecisionsMessage(malformed, now), '')
  assert.equal(staleDecisionsMessage([...malformed, decisionTask()], now), staleDecisionsMessage([decisionTask()], now))
  assert.equal(staleDecisionsMessage(null, now), '')
})

test('stale decision fetch scopes and authenticates the query and combines cancellation', async () => {
  const controller = new AbortController()
  const tasks = [decisionTask()]
  let calls = 0
  const message = await fetchStaleDecisions({
    url: 'http://127.0.0.1:4317/', token: 'secret', project: '/project with spaces/中文',
    signal: controller.signal, now,
    fetch: async (url, options) => {
      calls += 1
      const parsed = new URL(url)
      assert.equal(parsed.origin, 'http://127.0.0.1:4317')
      assert.equal(parsed.pathname, '/api/tasks')
      assert.equal(parsed.searchParams.get('project'), '/project with spaces/中文')
      assert.equal(parsed.searchParams.get('parent'), 'none')
      assert.equal(parsed.searchParams.get('limit'), '100')
      assert.deepEqual(parsed.searchParams.getAll('status'), ['awaiting_acceptance', 'needs_attention'])
      assert.equal(options.headers.Authorization, 'Bearer secret')
      assert.ok(options.signal instanceof AbortSignal)
      assert.notEqual(options.signal, controller.signal)
      assert.equal(options.signal.aborted, false)
      controller.abort()
      assert.equal(options.signal.aborted, true)
      return Response.json(tasks)
    },
  })
  assert.equal(calls, 1)
  assert.equal(message, staleDecisionsMessage(tasks, now))
})

test('stale decision fetch is silent on empty, non-array, unsuccessful and failed responses', async () => {
  for (const fetch of [
    async () => Response.json([]),
    async () => Response.json({ tasks: [decisionTask()] }),
    async () => new Response(null, { status: 503 }),
    async () => new Response('invalid json'),
    async () => { throw new Error('network failed') },
    async () => { throw new DOMException('timed out', 'TimeoutError') },
  ]) {
    assert.equal(await fetchStaleDecisions({ url: 'http://127.0.0.1:4317', token: 'token', project: '/project', now, fetch }), '')
  }
})

const sessionOptions = () => ({
  env: {
    CLAUDE_PROJECT_DIR: '/project',
    CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT: '/trident',
    TRIDENT_DATA_DIR: '/state',
    TRIDENT_URL: 'http://127.0.0.1:4317/',
  },
  readFile: async () => 'token',
  healthCheck: async () => true,
  now,
})

test('healthy session check prints stale decisions using the project and injected time', async () => {
  const outputs = []
  const controller = new AbortController()
  const expected = staleDecisionsMessage([decisionTask()], now)
  const message = await runSessionCheck({
    ...sessionOptions(), signal: controller.signal, print: (text) => outputs.push(text),
    fetch: async (url, options) => {
      assert.equal(new URL(url).searchParams.get('project'), '/project')
      assert.equal(options.headers.Authorization, 'Bearer token')
      return Response.json([decisionTask()])
    },
  })
  assert.equal(message, expected)
  assert.deepEqual(outputs, [expected])
})

test('unhealthy session check preserves the original warning without querying tasks', async () => {
  const outputs = []
  let queries = 0
  const message = await runSessionCheck({
    ...sessionOptions(), healthCheck: async () => false, print: (text) => outputs.push(text),
    listStaleDecisions: async () => { queries += 1; return 'unexpected' },
  })
  const expected = sessionCheckMessage({ projectHasConfig: true, hubHealthy: false, tridentRoot: '/trident' })
  assert.equal(message, expected)
  assert.deepEqual(outputs, [expected])
  assert.equal(queries, 0)
})

test('healthy session check stays silent for no stale tasks and query failures', async () => {
  const outputs = []
  for (const listStaleDecisions of [
    async () => staleDecisionsMessage([], now),
    async () => { throw new Error('query failed') },
    async () => { throw new DOMException('timed out', 'TimeoutError') },
  ]) {
    assert.equal(await runSessionCheck({
      ...sessionOptions(), listStaleDecisions, print: (text) => outputs.push(text),
    }), '')
  }
  assert.deepEqual(outputs, [])
})
