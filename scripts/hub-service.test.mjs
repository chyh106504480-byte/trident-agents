import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { confirmAntigravityRisk, RISK_FLAG } from './antigravity-risk.mjs'

// The existing project test script enumerates script test files explicitly.
import './doctor.test.mjs'
import {
  defaultBusyCheck,
  defaultHealthCheck,
  formatStatus,
  parseCliArgs,
  parseLaunchctlPrint,
  parsePlistEnvironment,
  planCommands,
  renderPlist,
  runHubService,
  sanitizePath,
  tailLines,
} from './hub-service.mjs'

test('PATH sanitizing removes unusable entries without changing command precedence', () => {
  const directories = new Set(['/user/bin', '/usr/bin', '/bin', '/a/node_modules/.bin', '/npm/@npmcli/run-script/lib/node-gyp-bin', '/npm/@npmcli/run-script/lib/node-gyp-bin/child'])
  const value = ':/user/bin::~/x:relative/bin:/a/node_modules/.bin:/npm/@npmcli/run-script/lib/node-gyp-bin:/missing:/file:/usr/bin:/user/bin:/bin:/usr/bin:/npm/@npmcli/run-script/lib/node-gyp-bin/child:'
  const checked = []
  assert.equal(sanitizePath(value, {
    isDirectory: (path) => {
      checked.push(path)
      return directories.has(path)
    },
  }), '/user/bin:/usr/bin:/bin')
  assert.deepEqual(checked, ['/user/bin', '/missing', '/file', '/usr/bin', '/bin'])
})

test('PATH sanitizing falls back when every entry is removed or PATH is absent', () => {
  for (const value of ['', undefined, ':~/x:relative:/a/node_modules/.bin:/npm/@npmcli/run-script/lib/node-gyp-bin:/missing:/file:']) {
    assert.equal(sanitizePath(value, { isDirectory: () => false }), '/usr/bin:/bin:/usr/sbin:/sbin')
  }
})

test('default health check falls back to health when ping is unavailable', async (t) => {
  const originalFetch = globalThis.fetch
  const paths = []
  globalThis.fetch = async (url) => {
    paths.push(new URL(url).pathname)
    return paths.length === 1
      ? new Response(null, { status: 404 })
      : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  assert.equal(await defaultHealthCheck(4317, 'token', AbortSignal.timeout(1_000)), true)
  assert.deepEqual(paths, ['/api/ping', '/api/health'])
})

const makeFixture = async (options = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'trident-hub-service-'))
  const home = join(root, 'home')
  const repoRoot = join(root, 'repo')
  const entry = join(repoRoot, 'packages', 'server', 'dist', 'bin.js')
  await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  await mkdir(join(repoRoot, 'packages', 'server', 'dist'), { recursive: true })
  if (options.dist !== false) await writeFile(entry, 'built')

  const calls = []
  const output = []
  const errors = []
  const writes = []
  const probes = []
  const busyCalls = []
  const launchState = options.launchState ?? null
  const launchctl = async (argv) => {
    calls.push(argv)
    if (argv[0] === 'print') {
      return launchState === null
        ? { code: 3, stdout: '', stderr: 'not found' }
        : { code: 0, stdout: launchState, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const files = {
    exists: async (path) => {
      try {
        await readFile(path)
        return true
      } catch {
        return false
      }
    },
    mkdir: async (path) => {
      writes.push(['mkdir', path])
      await mkdir(path, { recursive: true })
    },
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: async (path, body) => {
      writes.push(['writeFile', path, body])
      await writeFile(path, body)
    },
    unlink: async (path) => {
      writes.push(['unlink', path])
      await rm(path, { force: true })
    },
  }
  const deps = {
    platform: options.platform ?? 'darwin',
    uid: 501,
    home,
    repoRoot,
    env: { PATH: '/opt/bin<&>"\'', ...(options.env ?? {}) },
    nodePath: '/opt/Node & Tools/bin/node',
    signal: AbortSignal.timeout(2_000),
    launchctl,
    files,
    probePort: async (port) => {
      probes.push(port)
      return options.portBusy ?? false
    },
    healthCheck: async (port, token) => options.health?.(port, token) ?? false,
    busyCheck: async (port, token) => {
      busyCalls.push([port, token])
      return options.busy ?? { busy: [] }
    },
    clock: { now: () => 0, sleep: () => Promise.reject(new Error('unexpected sleep')) },
    print: (text) => output.push(text),
    printError: (text) => errors.push(text),
  }
  return {
    root,
    home,
    repoRoot,
    entry,
    plist: join(home, 'Library', 'LaunchAgents', 'com.trident.hub.plist'),
    log: join(home, 'Library', 'Logs', 'Trident', 'hub.log'),
    calls,
    writes,
    probes,
    busyCalls,
    output,
    errors,
    deps,
  }
}

test('plist contains every contracted key, paths, environment and XML escaping', () => {
  const xml = renderPlist({
    nodePath: '/node<&>"\'',
    repoRoot: '/repo<&>"\'',
    home: '/home<&>"\'',
    env: {
      PATH: '/bin<&>"\'',
      TRIDENT_PORT: '5432<&',
      TRIDENT_DATA_DIR: '/data>"\'',
    },
  })
  for (const key of [
    'Label', 'ProgramArguments', 'WorkingDirectory', 'EnvironmentVariables', 'RunAtLoad',
    'KeepAlive', 'SuccessfulExit', 'ThrottleInterval', 'StandardOutPath', 'StandardErrorPath',
  ]) assert.match(xml, new RegExp(`<key>${key}</key>`))
  assert.match(xml, /<string>com\.trident\.hub<\/string>/)
  assert.match(xml, /packages\/server\/dist\/bin\.js/)
  assert.match(xml, /<true\/>/)
  assert.match(xml, /<key>SuccessfulExit<\/key>\s*<false\/>/)
  assert.match(xml, /<integer>10<\/integer>/)
  assert.match(xml, /Library\/Logs\/Trident\/hub\.log/)
  assert.match(xml, /<key>PATH<\/key>/)
  assert.match(xml, /<key>TRIDENT_PORT<\/key>/)
  assert.match(xml, /<key>TRIDENT_DATA_DIR<\/key>/)
  assert.match(xml, /&amp;/)
  assert.match(xml, /&lt;/)
  assert.match(xml, /&gt;/)
  assert.match(xml, /&quot;/)
  assert.match(xml, /&apos;/)

  const withoutOptional = renderPlist({ nodePath: '/node', repoRoot: '/repo', home: '/home', env: { PATH: '/bin' } })
  assert.doesNotMatch(withoutOptional, /PROXY|proxy/)
  const withProxy = renderPlist({ nodePath: '/node', repoRoot: '/repo', home: '/home', env: { PATH: '/bin', HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1', HTTP_PROXY: '' } })
  assert.match(withProxy, /<key>HTTPS_PROXY<\/key>\s*<string>http:\/\/127\.0\.0\.1:7890<\/string>/)
  assert.match(withProxy, /<key>NO_PROXY<\/key>\s*<string>localhost,127\.0\.0\.1<\/string>/)
  assert.doesNotMatch(withProxy, /<key>HTTP_PROXY<\/key>/)
  const withCredentials = renderPlist({ nodePath: '/node', repoRoot: '/repo', home: '/home', env: { PATH: '/bin', HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' } })
  assert.doesNotMatch(withCredentials, /secret|HTTPS_PROXY/)
  assert.doesNotMatch(withoutOptional, /TRIDENT_PORT|TRIDENT_DATA_DIR|TRIDENT_ANTIGRAVITY/)
  const withAntigravity = renderPlist({ nodePath: '/node', repoRoot: '/repo', home: '/home', env: { PATH: '/bin', TRIDENT_ANTIGRAVITY: '1' } })
  assert.match(withAntigravity, /<key>TRIDENT_ANTIGRAVITY<\/key>\s*<string>1<\/string>/)
  const notOne = renderPlist({ nodePath: '/node', repoRoot: '/repo', home: '/home', env: { PATH: '/bin', TRIDENT_ANTIGRAVITY: 'yes' } })
  assert.doesNotMatch(notOne, /TRIDENT_ANTIGRAVITY/)
  assert.deepEqual(parsePlistEnvironment(xml), {
    PATH: '/bin<&>"\'',
    TRIDENT_PORT: '5432<&',
    TRIDENT_DATA_DIR: '/data>"\'',
  })
})

test('pure command planning matches launchctl contract', () => {
  const state = { uid: 501, plistPath: '/p.plist', installed: true, loaded: true }
  assert.deepEqual(planCommands('install', state), [
    ['bootout', 'gui/501/com.trident.hub'],
    ['bootstrap', 'gui/501', '/p.plist'],
  ])
  assert.deepEqual(planCommands('uninstall', state), [['bootout', 'gui/501/com.trident.hub']])
  assert.deepEqual(planCommands('start', state), [['kickstart', 'gui/501/com.trident.hub']])
  assert.deepEqual(planCommands('stop', state), [['kill', 'SIGTERM', 'gui/501/com.trident.hub']])
  assert.deepEqual(planCommands('restart', state), [['kickstart', '-k', 'gui/501/com.trident.hub']])
})

test('launchctl parser and status formatter cover each state', () => {
  assert.deepEqual(parseLaunchctlPrint(`service = {\n state = running\n pid = 321\n last exit code = 7\n}`), {
    state: 'running', pid: 321, lastExitCode: 7,
  })
  assert.deepEqual(parseLaunchctlPrint(`service = {\n state = running\n last exit code = (never exited)\n}`), {
    state: 'running', pid: null, lastExitCode: 'never',
  })
  assert.deepEqual(formatStatus({ installed: false, loaded: false }), { text: 'Trident hub：未安装', exitCode: 1 })
  assert.deepEqual(formatStatus({ installed: true, loaded: false }), { text: 'Trident hub：已安装，未加载', exitCode: 1 })
  assert.equal(formatStatus({ installed: true, loaded: true, state: 'running', pid: 9, lastExitCode: 1, healthy: false }).exitCode, 1)
  const healthy = formatStatus({ installed: true, loaded: true, state: 'running', pid: 9, lastExitCode: 0, healthy: true })
  assert.equal(healthy.exitCode, 0)
  assert.match(healthy.text, /pid 9.*最近退出码 0.*健康/)
  assert.equal(
    formatStatus({ installed: true, loaded: true, state: 'running', lastExitCode: 'never' }).text,
    'Trident hub：运行中（pid 未知），从未退出，健康检查失败',
  )
})

test('install handles first install and replacement', async (t) => {
  const first = await makeFixture()
  t.after(() => rm(first.root, { recursive: true, force: true }))
  assert.equal(await runHubService(['install'], first.deps), 0)
  assert.deepEqual(first.calls, [
    ['print', 'gui/501/com.trident.hub'],
    ['bootstrap', 'gui/501', first.plist],
  ])
  assert.match(await readFile(first.plist, 'utf8'), /com\.trident\.hub/)

  const running = 'state = running\npid = 42\nlast exit code = 0\n'
  const replacement = await makeFixture({ launchState: running })
  t.after(() => rm(replacement.root, { recursive: true, force: true }))
  await writeFile(replacement.plist, 'old')
  assert.equal(await runHubService(['install'], replacement.deps), 0)
  assert.deepEqual(replacement.calls, [
    ['print', 'gui/501/com.trident.hub'],
    ['bootout', 'gui/501/com.trident.hub'],
    ['bootstrap', 'gui/501', replacement.plist],
  ])
  assert.deepEqual(replacement.probes, [])
})

test('install and replacement persist a sanitized PATH without mutating the supplied environment', { timeout: 5_000 }, async (t) => {
  for (const launchState of [null, 'state = running\npid = 42\nlast exit code = 0\n']) {
    const fixture = await makeFixture({ launchState })
    t.after(() => rm(fixture.root, { recursive: true, force: true }))
    const npmBin = join(fixture.repoRoot, 'node_modules', '.bin')
    const nodeGypBin = join(fixture.root, '@npmcli', 'run-script', 'lib', 'node-gyp-bin')
    await mkdir(npmBin, { recursive: true })
    await mkdir(nodeGypBin, { recursive: true })
    const path = ['', fixture.home, npmBin, '~/x', 'relative', nodeGypBin, fixture.entry,
      join(fixture.root, 'missing'), fixture.repoRoot, fixture.home, ''].join(':')
    fixture.deps.env = { PATH: path, TRIDENT_PORT: '5432', HTTPS_PROXY: 'http://127.0.0.1:7890' }
    if (launchState !== null) await writeFile(fixture.plist, 'old')

    assert.equal(await runHubService(['install'], fixture.deps), 0)
    assert.deepEqual(parsePlistEnvironment(await readFile(fixture.plist, 'utf8')), {
      PATH: `${fixture.home}:${fixture.repoRoot}`,
      TRIDENT_PORT: '5432',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    })
    assert.equal(fixture.deps.env.PATH, path)
    assert.deepEqual(fixture.calls.map((call) => call[0]), launchState === null
      ? ['print', 'bootstrap']
      : ['print', 'bootout', 'bootstrap'])
  }
})

test('install rejects missing build and a manual hub on the port', async (t) => {
  const missing = await makeFixture({ dist: false })
  t.after(() => rm(missing.root, { recursive: true, force: true }))
  await assert.rejects(runHubService(['install'], missing.deps), /请先运行 npm run build/)
  assert.equal(missing.writes.length, 0)

  const busy = await makeFixture({ portBusy: true })
  t.after(() => rm(busy.root, { recursive: true, force: true }))
  await assert.rejects(runHubService(['install'], busy.deps), /手动启动的 hub，请先停止它/)
  assert.equal(busy.writes.length, 0)
})

test('reinstall probes a changed target port before unloading the running agent', async (t) => {
  const running = 'state = running\npid = 42\nlast exit code = 0\n'
  const fixture = await makeFixture({
    launchState: running,
    env: { TRIDENT_PORT: '5000' },
    portBusy: true,
  })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await writeFile(fixture.plist, renderPlist({
    nodePath: fixture.deps.nodePath,
    repoRoot: fixture.repoRoot,
    home: fixture.home,
    env: { PATH: '/bin', TRIDENT_PORT: '4317' },
  }))

  await assert.rejects(runHubService(['install'], fixture.deps), /端口 5000 已有其他服务响应/)
  assert.deepEqual(fixture.calls, [['print', 'gui/501/com.trident.hub']])
  assert.deepEqual(fixture.probes, [5000])
  assert.equal(fixture.writes.length, 0)
})

test('uninstall unloads, removes only the plist, and keeps logs', async (t) => {
  const fixture = await makeFixture({ launchState: 'state = running\npid = 2\nlast exit code = 0\n' })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await writeFile(fixture.plist, 'old')
  await mkdir(join(fixture.home, 'Library', 'Logs', 'Trident'), { recursive: true })
  await writeFile(fixture.log, 'keep')
  assert.equal(await runHubService(['uninstall'], fixture.deps), 0)
  assert.deepEqual(fixture.calls, [
    ['print', 'gui/501/com.trident.hub'],
    ['bootout', 'gui/501/com.trident.hub'],
  ])
  assert.equal(await readFile(fixture.log, 'utf8'), 'keep')
  await assert.rejects(readFile(fixture.plist), { code: 'ENOENT' })
})

test('start, stop and restart emit their exact commands', async (t) => {
  for (const [command, expected] of [
    ['start', ['kickstart', 'gui/501/com.trident.hub']],
    ['stop', ['kill', 'SIGTERM', 'gui/501/com.trident.hub']],
    ['restart', ['kickstart', '-k', 'gui/501/com.trident.hub']],
  ]) {
    const fixture = await makeFixture()
    t.after(() => rm(fixture.root, { recursive: true, force: true }))
    assert.equal(await runHubService([command], fixture.deps), 0)
    assert.deepEqual(fixture.calls.at(-1), expected)
  }
})

test('status covers uninstalled, stopped, unhealthy and healthy', async (t) => {
  const uninstalled = await makeFixture()
  t.after(() => rm(uninstalled.root, { recursive: true, force: true }))
  assert.equal(await runHubService(['status'], uninstalled.deps), 1)
  assert.match(uninstalled.output[0], /未安装/)

  const stopped = await makeFixture()
  t.after(() => rm(stopped.root, { recursive: true, force: true }))
  await writeFile(stopped.plist, 'installed')
  assert.equal(await runHubService(['status'], stopped.deps), 1)
  assert.match(stopped.output[0], /未加载/)

  const running = 'state = running\npid = 77\nlast exit code = 5\n'
  const unhealthy = await makeFixture({ launchState: running, health: () => false })
  t.after(() => rm(unhealthy.root, { recursive: true, force: true }))
  await writeFile(unhealthy.plist, 'installed')
  await mkdir(join(unhealthy.home, '.trident'), { recursive: true })
  await writeFile(join(unhealthy.home, '.trident', 'token'), 'secret\n')
  assert.equal(await runHubService(['status'], unhealthy.deps), 1)
  assert.match(unhealthy.output[0], /pid 77.*最近退出码 5.*健康检查失败/)

  const healthy = await makeFixture({
    launchState: running,
    health: (port, token) => port === 5000 && token === 'good',
  })
  t.after(() => rm(healthy.root, { recursive: true, force: true }))
  assert.equal(healthy.deps.env.TRIDENT_PORT, undefined)
  assert.equal(healthy.deps.env.TRIDENT_DATA_DIR, undefined)
  const dataDir = join(healthy.root, 'persisted-data')
  await writeFile(healthy.plist, renderPlist({
    nodePath: healthy.deps.nodePath,
    repoRoot: healthy.repoRoot,
    home: healthy.home,
    env: { PATH: '/bin', TRIDENT_PORT: '5000', TRIDENT_DATA_DIR: dataDir },
  }))
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'token'), 'good\n')
  assert.equal(await runHubService(['status'], healthy.deps), 0)
  assert.match(healthy.output[0], /健康$/)
})

test('logs returns exactly the last 100 lines', async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await mkdir(join(fixture.home, 'Library', 'Logs', 'Trident'), { recursive: true })
  const text = Array.from({ length: 130 }, (_, index) => `line-${index + 1}`).join('\n') + '\n'
  await writeFile(fixture.log, text)
  assert.equal(tailLines(text), Array.from({ length: 100 }, (_, index) => `line-${index + 31}`).join('\n') + '\n')
  assert.equal(await runHubService(['logs'], fixture.deps), 0)
  assert.match(fixture.output[0], /^line-31\n/)
  assert.match(fixture.output[0], /line-130\n$/)
})

test('logs -f follows by polling until its signal is aborted', async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await mkdir(join(fixture.home, 'Library', 'Logs', 'Trident'), { recursive: true })
  await writeFile(fixture.log, 'first\n')
  const controller = new AbortController()
  let polls = 0
  fixture.deps.signal = controller.signal
  fixture.deps.clock.sleep = async () => {
    polls++
    if (polls === 1) await writeFile(fixture.log, 'first\nsecond\n')
    else controller.abort()
  }
  assert.equal(await runHubService(['logs', '-f'], fixture.deps), 0)
  assert.equal(polls, 2)
  assert.deepEqual(fixture.output, ['first\n', 'second\n'])
})

test('logs and logs -f use the real stdout path without adding blank lines', async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await mkdir(join(fixture.home, 'Library', 'Logs', 'Trident'), { recursive: true })
  await writeFile(fixture.log, 'one\ntwo\n')
  const chunks = []
  const controller = new AbortController()
  let polls = 0
  t.mock.method(process.stdout, 'write', (text) => {
    chunks.push(text)
    return true
  })
  const deps = { ...fixture.deps }
  delete deps.print
  deps.signal = controller.signal
  deps.clock = {
    ...deps.clock,
    sleep: async () => {
      polls++
      if (polls === 1) await writeFile(fixture.log, 'one\ntwo\nthree\n')
      else controller.abort()
    },
  }

  assert.equal(await runHubService(['logs', '-f'], deps), 0)
  assert.deepEqual(chunks, ['one\ntwo\n', 'three\n'])
})

test('dry-run install and uninstall perform no writes or mutating launchctl calls', async (t) => {
  for (const command of ['install', 'uninstall']) {
    const fixture = await makeFixture({ launchState: 'state = running\npid = 3\nlast exit code = 0\n' })
    t.after(() => rm(fixture.root, { recursive: true, force: true }))
    await writeFile(fixture.plist, 'old')
    assert.equal(await runHubService([command, '--dry-run'], fixture.deps), 0)
    assert.deepEqual(fixture.calls, [['print', 'gui/501/com.trident.hub']])
    assert.equal(fixture.writes.length, 0)
    assert.match(fixture.output.join('\n'), /<plist version="1\.0">/)
    assert.match(fixture.output.join('\n'), /\[dry-run\]/)
  }
})

test('dry-run install prints operations in execution order', async (t) => {
  const fixture = await makeFixture({ launchState: 'state = running\npid = 3\nlast exit code = 0\n' })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await writeFile(fixture.plist, 'old')

  assert.equal(await runHubService(['install', '--dry-run'], fixture.deps), 0)
  const output = fixture.output.join('\n')
  const bootout = output.indexOf('[dry-run] launchctl bootout gui/501/com.trident.hub')
  const logDir = output.indexOf(`[dry-run] 创建目录 ${join(fixture.home, 'Library', 'Logs', 'Trident')}`)
  const plist = output.indexOf(`将写入 ${fixture.plist}：`)
  const bootstrap = output.indexOf(`[dry-run] launchctl bootstrap gui/501 ${fixture.plist}`)
  assert.ok(bootout < logDir)
  assert.ok(logDir < plist)
  assert.ok(plist < bootstrap)
})

test('non-macOS, unknown commands and invalid flags return clear failures', async (t) => {
  const fixture = await makeFixture({ platform: 'linux' })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  assert.equal(await runHubService(['status'], fixture.deps), 1)
  assert.match(fixture.errors[0], /只支持 macOS/)
  assert.deepEqual(fixture.calls, [])
  assert.throws(() => parseCliArgs(['unknown']), /命令不正确/)
  assert.throws(() => parseCliArgs(['status', '--dry-run']), /只适用于 install 和 uninstall/)
  assert.throws(() => parseCliArgs(['start', '-f']), /只适用于 logs/)
})

const RUNNING = 'state = running\npid = 42\nlast exit code = 0\n'

/** A loaded, running agent with a token on disk, whose hub reports `busy`. */
const makeBusyFixture = async (t, busy) => {
  const fixture = await makeFixture({ launchState: RUNNING, busy })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await writeFile(fixture.plist, 'installed')
  await mkdir(join(fixture.home, '.trident'), { recursive: true })
  await writeFile(join(fixture.home, '.trident', 'token'), 'secret\n')
  return fixture
}

const WORKING = { busy: ['任务 tsk_aaaaaaaaaaaa「改接口」· implementing · codex', '会话 ses_bbbbbbbbbbbb「聊天」· 正在跑一轮 · dsh'] }

test('stop, restart, uninstall and install over a loaded agent refuse while the hub is working', async (t) => {
  for (const command of ['stop', 'restart', 'uninstall', 'install']) {
    const fixture = await makeBusyFixture(t, WORKING)
    assert.equal(await runHubService([command], fixture.deps), 1, command)
    assert.deepEqual(fixture.calls, [['print', 'gui/501/com.trident.hub']], `${command} must not run launchctl`)
    assert.equal(fixture.writes.length, 0, `${command} must not write`)
    assert.equal(await readFile(fixture.plist, 'utf8'), 'installed', `${command} must leave the plist alone`)
    assert.equal(fixture.errors[0], `Trident hub 正在工作，没有执行 ${command}：`)
    assert.ok(fixture.errors.includes('  任务 tsk_aaaaaaaaaaaa「改接口」· implementing · codex'))
    assert.ok(fixture.errors.includes('  会话 ses_bbbbbbbbbbbb「聊天」· 正在跑一轮 · dsh'))
    assert.match(fixture.errors.at(-1), /等它们结束后再重试.*--force/)
    assert.deepEqual(fixture.busyCalls, [[4317, 'secret']])
    assert.deepEqual(fixture.output, [])
  }
})

test('--force goes ahead after listing what it will interrupt', async (t) => {
  for (const [command, expected] of [
    ['stop', ['kill', 'SIGTERM', 'gui/501/com.trident.hub']],
    ['restart', ['kickstart', '-k', 'gui/501/com.trident.hub']],
  ]) {
    const fixture = await makeBusyFixture(t, WORKING)
    assert.equal(await runHubService([command, '--force'], fixture.deps), 0)
    assert.deepEqual(fixture.calls.at(-1), expected)
    assert.equal(fixture.errors[0], '警告：下面这些会被打断：')
    assert.equal(fixture.errors.length, 3)
  }
  const reinstall = await makeBusyFixture(t, WORKING)
  assert.equal(await runHubService(['install', '--force'], reinstall.deps), 0)
  assert.deepEqual(reinstall.calls.map((call) => call[0]), ['print', 'bootout', 'bootstrap'])
  const uninstall = await makeBusyFixture(t, WORKING)
  assert.equal(await runHubService(['uninstall', '--force'], uninstall.deps), 0)
  assert.deepEqual(uninstall.calls.map((call) => call[0]), ['print', 'bootout'])
})

test('a hub that does not answer is treated as busy until --force', async (t) => {
  const refused = await makeBusyFixture(t, { unknown: true })
  assert.equal(await runHubService(['restart'], refused.deps), 1)
  assert.deepEqual(refused.calls, [['print', 'gui/501/com.trident.hub']])
  assert.match(refused.errors.join('\n'), /5 秒内正常回答，无法确认有没有任务在跑/)
  assert.match(refused.errors.at(-1), /本来就卡住了.*--force/)

  const forced = await makeBusyFixture(t, { unknown: true })
  assert.equal(await runHubService(['restart', '--force'], forced.deps), 0)
  assert.deepEqual(forced.calls.at(-1), ['kickstart', '-k', 'gui/501/com.trident.hub'])
  assert.match(forced.errors.join('\n'), /警告.*5 秒内正常回答/s)
})

test('an idle hub is restarted without a word', async (t) => {
  const fixture = await makeBusyFixture(t, { busy: [] })
  assert.equal(await runHubService(['restart'], fixture.deps), 0)
  assert.deepEqual(fixture.calls.at(-1), ['kickstart', '-k', 'gui/501/com.trident.hub'])
  assert.deepEqual(fixture.errors, [])
  assert.equal(fixture.busyCalls.length, 1)
})

test('nothing running means nothing to ask', async (t) => {
  // No token on disk: the hub cannot be asked, and has nothing running to interrupt.
  const noToken = await makeFixture({ launchState: RUNNING, busy: WORKING })
  t.after(() => rm(noToken.root, { recursive: true, force: true }))
  await writeFile(noToken.plist, 'installed')
  assert.equal(await runHubService(['restart'], noToken.deps), 0)
  assert.deepEqual(noToken.busyCalls, [])

  // Agent not loaded.
  const unloaded = await makeFixture({ busy: WORKING })
  t.after(() => rm(unloaded.root, { recursive: true, force: true }))
  await mkdir(join(unloaded.home, '.trident'), { recursive: true })
  await writeFile(join(unloaded.home, '.trident', 'token'), 'secret\n')
  assert.equal(await runHubService(['install'], unloaded.deps), 0)
  assert.equal(await runHubService(['restart'], unloaded.deps), 0)
  assert.deepEqual(unloaded.busyCalls, [])

  // Loaded but not running (launchd keeps a stopped agent loaded).
  const stopped = await makeFixture({ launchState: 'state = waiting\npid = 0\nlast exit code = 0\n', busy: WORKING })
  t.after(() => rm(stopped.root, { recursive: true, force: true }))
  await writeFile(stopped.plist, 'installed')
  await mkdir(join(stopped.home, '.trident'), { recursive: true })
  await writeFile(join(stopped.home, '.trident', 'token'), 'secret\n')
  assert.equal(await runHubService(['restart'], stopped.deps), 0)
  assert.deepEqual(stopped.busyCalls, [])
})

test('dry-run, start, status and logs never ask the hub', async (t) => {
  // [argv, expected exit code]: status exits 1 here because the fixture's health check says unhealthy.
  for (const [argv, expected] of [[['install', '--dry-run'], 0], [['uninstall', '--dry-run'], 0], [['start'], 0], [['status'], 1], [['logs'], 0]]) {
    const fixture = await makeBusyFixture(t, WORKING)
    await mkdir(join(fixture.home, 'Library', 'Logs', 'Trident'), { recursive: true })
    await writeFile(fixture.log, 'log\n')
    assert.equal(await runHubService(argv, fixture.deps), expected, argv.join(' '))
    assert.deepEqual(fixture.busyCalls, [], argv.join(' '))
    assert.ok(!fixture.errors.some((line) => /正在工作|警告/.test(line)), argv.join(' '))
    assert.ok(!fixture.calls.some((call) => ['bootout', 'kill'].includes(call[0]) || (call[0] === 'kickstart' && call[1] === '-k')), argv.join(' '))
  }
})

test('--force is accepted where it matters and rejected elsewhere', () => {
  for (const command of ['install', 'uninstall', 'stop', 'restart']) {
    assert.equal(parseCliArgs([command, '--force']).force, true, command)
    assert.equal(parseCliArgs([command]).force, false, command)
  }
  for (const command of ['start', 'status', 'logs']) {
    assert.throws(() => parseCliArgs([command, '--force']), /--force 只适用于 install、uninstall、stop 和 restart/, command)
  }
  assert.throws(() => parseCliArgs(['restart', '--force', '--force']), /不认识参数/)
})

test('every busy item is listed, however many there are', async (t) => {
  const many = { busy: Array.from({ length: 13 }, (_, index) => `任务 tsk_${String(index).padStart(12, '0')}「t」· gating · codex`) }
  const fixture = await makeBusyFixture(t, many)
  assert.equal(await runHubService(['restart'], fixture.deps), 1)
  assert.equal(fixture.errors.filter((line) => line.startsWith('  任务 ')).length, 13)
  assert.ok(!fixture.errors.some((line) => line.includes('另有')))
})

test('a token that cannot be read, or is empty, means unknown — and --force still works', async (t) => {
  // Not "no token file": the file is there but unreadable, or has been truncated.
  const unreadable = await makeBusyFixture(t, { busy: [] })
  const realRead = unreadable.deps.files.readFile
  unreadable.deps.files = {
    ...unreadable.deps.files,
    readFile: (path) => path.endsWith(join('.trident', 'token'))
      ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
      : realRead(path),
  }
  assert.equal(await runHubService(['restart'], unreadable.deps), 1)
  assert.match(unreadable.errors.join('\n'), /读不了令牌文件.*EACCES.*无法确认有没有任务在跑/)
  assert.deepEqual(unreadable.calls, [['print', 'gui/501/com.trident.hub']])
  assert.deepEqual(unreadable.busyCalls, [])
  assert.equal(await runHubService(['restart', '--force'], unreadable.deps), 0)
  assert.deepEqual(unreadable.calls.at(-1), ['kickstart', '-k', 'gui/501/com.trident.hub'])

  const empty = await makeBusyFixture(t, { busy: [] })
  await writeFile(join(empty.home, '.trident', 'token'), '  \n')
  assert.equal(await runHubService(['restart'], empty.deps), 1)
  assert.match(empty.errors.join('\n'), /令牌文件是空的/)
  assert.deepEqual(empty.busyCalls, [])
  assert.equal(await runHubService(['restart', '--force'], empty.deps), 0)
})

test('only a loaded agent that launchd shows without a process is left alone', async (t) => {
  const ask = async (launchState) => {
    const fixture = await makeFixture({ launchState, busy: WORKING })
    t.after(() => rm(fixture.root, { recursive: true, force: true }))
    await writeFile(fixture.plist, 'installed')
    await mkdir(join(fixture.home, '.trident'), { recursive: true })
    await writeFile(join(fixture.home, '.trident', 'token'), 'secret\n')
    return { fixture, code: await runHubService(['restart'], fixture.deps) }
  }
  // A process exists (positive pid) in a state this script does not know: ask, and refuse.
  const spawning = await ask('state = xpcproxy\npid = 123\nlast exit code = 0\n')
  assert.equal(spawning.code, 1)
  assert.equal(spawning.fixture.busyCalls.length, 1)
  // Launchd output that cannot be parsed at all: could be a live hub, so ask.
  const unparsable = await ask('something unexpected\n')
  assert.equal(unparsable.code, 1)
  assert.equal(unparsable.fixture.busyCalls.length, 1)
  // No process, whatever the wording: nothing to interrupt.
  for (const stopped of ['state = waiting\nlast exit code = 0\n', 'state = spawn scheduled\npid = 0\nlast exit code = 0\n', 'state = not running\nlast exit code = 0\n']) {
    const idle = await ask(stopped)
    assert.equal(idle.code, 0, stopped)
    assert.deepEqual(idle.fixture.busyCalls, [], stopped)
  }
})

test('a port of 0 cannot be asked, so it is unknown until --force', async (t) => {
  const fixture = await makeBusyFixture(t, { busy: [] })
  await writeFile(fixture.plist, renderPlist({
    nodePath: fixture.deps.nodePath,
    repoRoot: fixture.repoRoot,
    home: fixture.home,
    env: { PATH: '/bin', TRIDENT_PORT: '0' },
  }))
  assert.equal(await runHubService(['restart'], fixture.deps), 1)
  assert.deepEqual(fixture.busyCalls, [])
  assert.match(fixture.errors.join('\n'), /无法确认有没有任务在跑/)
  assert.equal(await runHubService(['restart', '--force'], fixture.deps), 0)
})

test('the default busy check asks the hub for tasks, sessions and pipeline runs', async (t) => {
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url)
    seen.push({ path: parsed.pathname, query: parsed.searchParams, auth: init.headers.Authorization })
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (parsed.pathname === '/api/tasks') return json([{ id: 'tsk_1', title: '甲', status: 'gating', assignee: 'codex' }])
    if (parsed.pathname === '/api/sessions') return json([{ id: 'ses_1', title: '乙', agentId: 'claude', status: 'running' }])
    return json([
      { id: 'run_1', pipelineId: 'review', status: 'running' },
      { id: 'run_2', pipelineId: 'review', status: 'pending' },
      { id: 'run_3', pipelineId: 'review', status: 'succeeded' },
      { id: 'run_4', pipelineId: 'review', status: 'failed' },
    ])
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const result = await defaultBusyCheck(5000, 'tok', AbortSignal.timeout(2_000))
  assert.deepEqual(result, {
    busy: [
      '任务 tsk_1「甲」· gating · codex',
      '会话 ses_1「乙」· 正在跑一轮 · claude',
      '流水线 run_1（review）· running',
      '流水线 run_2（review）· pending',
    ],
  })
  assert.deepEqual(seen.map((request) => request.path).sort(), ['/api/pipelines/runs', '/api/sessions', '/api/tasks'])
  assert.ok(seen.every((request) => request.auth === 'Bearer tok'))
  const tasks = seen.find((request) => request.path === '/api/tasks')
  assert.deepEqual(tasks.query.getAll('status'), ['preparing', 'implementing', 'gating', 'reviewing'])
  assert.equal(tasks.query.get('limit'), '500')
  assert.equal(seen.find((request) => request.path === '/api/sessions').query.get('status'), 'running')
})

test('the default busy check: a refused connection is a hub that is not running, anything else is unknown', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const check = (...extra) => defaultBusyCheck(5000, 'tok', AbortSignal.timeout(2_000), ...extra)

  // Nothing listens on the port (Node reports it as a TypeError whose cause carries the code).
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) }
  assert.deepEqual(await check(), { busy: [] })

  // Everything else says nothing about whether work is in progress.
  globalThis.fetch = async () => new Response('no', { status: 500 })
  assert.deepEqual(await check(), { unknown: true })
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }) }
  assert.deepEqual(await check(), { unknown: true })
  // An answer that is not what the contract says is not an all-clear either.
  globalThis.fetch = async () => new Response(JSON.stringify({ not: 'a list' }), { status: 200, headers: { 'content-type': 'application/json' } })
  assert.deepEqual(await check(), { unknown: true })
  globalThis.fetch = async () => new Response('not json', { status: 200 })
  assert.deepEqual(await check(), { unknown: true })

  // A hub that accepts the connection and never answers: the (shortened) timeout decides.
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
  })
  const started = Date.now()
  assert.deepEqual(await check(50), { unknown: true })
  assert.ok(Date.now() - started < 1_500, 'must give up at its own timeout, not wait for the caller')
})

test('Antigravity risk rejects EOF and non-exact interactive answers, then remembers consent privately', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const dataDir = join(fixture.home, '.trident')
  const ack = join(dataDir, 'antigravity-risk-ack')
  const confirm = (answer) => {
    const input = new PassThrough()
    input.isTTY = true
    const output = new PassThrough()
    output.on('data', () => {})
    const pending = confirmAntigravityRisk({ home: fixture.home, input, output, acknowledged: true, signal: AbortSignal.timeout(2_000) })
    output.on('data', (chunk) => {
      if (chunk.toString().includes('请原样输入')) queueMicrotask(() => input.end(answer))
    })
    return pending
  }
  await assert.rejects(confirm(undefined), { code: 'cancelled' })
  await assert.rejects(confirm('我已了解 \n'), { code: 'cancelled' })
  await assert.rejects(stat(dataDir), { code: 'ENOENT' })
  await confirm('我已了解\n')
  assert.match(await readFile(ack, 'utf8'), /^\d{4}-\d\d-\d\dT.*Z\n$/)
  assert.equal((await stat(ack)).mode & 0o777, 0o600)
  await confirmAntigravityRisk({
    home: fixture.home, input: { isTTY: true }, print: () => assert.fail('already acknowledged'),
  })
  await rm(ack)
  await confirm('I understand\n')
})

test('Antigravity risk requires the explicit flag without a TTY', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const dataDir = join(fixture.home, '.trident')
  const options = { home: fixture.home, input: { isTTY: false }, print: () => {} }
  await assert.rejects(confirmAntigravityRisk(options), /--i-understand-antigravity-risk/)
  await assert.rejects(stat(dataDir), { code: 'ENOENT' })
  await confirmAntigravityRisk({ ...options, acknowledged: true })
  assert.equal((await stat(join(dataDir, 'antigravity-risk-ack'))).mode & 0o777, 0o600)
})

test('install --full waits for dedicated login and then enables agy', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const dataDir = join(fixture.home, '.trident')
  const loginHome = join(dataDir, 'agy-login')
  const hubDataDir = join(fixture.home, 'hub state')
  fixture.deps.env.TRIDENT_DATA_DIR = hubDataDir
  fixture.deps.env.XDG_DATA_HOME = join(fixture.home, 'xdg')
  fixture.deps.input = { isTTY: false }
  await assert.rejects(runHubService(['install', '--full'], fixture.deps), /--i-understand-antigravity-risk/)
  await assert.rejects(stat(dataDir), { code: 'ENOENT' })
  await mkdir(loginHome, { recursive: true, mode: 0o755 })
  await assert.rejects(runHubService(['install', '--full', RISK_FLAG], fixture.deps), (error) =>
    error.code === 'agent_unavailable' && error.message.includes('npm run hub -- install --full') &&
    error.message.includes(`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME='${loginHome}' agy`))
  assert.equal((await stat(loginHome)).mode & 0o777, 0o700)
  assert.deepEqual(fixture.writes, [])
  assert.ok(fixture.calls.every(([cmd]) => cmd === 'print'))

  const loginDir = join(loginHome, '.gemini', 'antigravity-cli')
  await mkdir(loginDir, { recursive: true })
  await writeFile(join(loginDir, 'antigravity-oauth-token'), 'fake login')
  assert.equal(await runHubService(['install', '--full'], fixture.deps), 0)
  const env = parsePlistEnvironment(await readFile(fixture.plist, 'utf8'))
  assert.equal(env.TRIDENT_ANTIGRAVITY, '1')
  assert.equal((await stat(join(dataDir, 'antigravity-risk-ack'))).mode & 0o777, 0o600)
  assert.ok(fixture.calls.some(([cmd]) => cmd === 'bootstrap'))
})

test('ordinary install keeps the plist opt-in or accepts the environment, and --no-full overrides both', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const installedFlag = async () => parsePlistEnvironment(await readFile(fixture.plist, 'utf8')).TRIDENT_ANTIGRAVITY
  await runHubService(['install'], fixture.deps)
  assert.equal(await installedFlag(), undefined)
  fixture.deps.env.TRIDENT_ANTIGRAVITY = '1'
  fixture.deps.input = { isTTY: false }
  const originalPlist = await readFile(fixture.plist, 'utf8')
  const writesBefore = fixture.writes.length
  const callsBefore = fixture.calls.length
  await assert.rejects(runHubService(['install'], fixture.deps), {
    code: 'bad_request',
    message: /npm run hub -- install --full --i-understand-antigravity-risk/,
  })
  assert.equal(await readFile(fixture.plist, 'utf8'), originalPlist)
  assert.equal(fixture.writes.length, writesBefore)
  assert.equal(fixture.calls.length, callsBefore)

  const dataDir = join(fixture.home, '.trident')
  await confirmAntigravityRisk({
    home: fixture.home, input: fixture.deps.input, acknowledged: true, print: () => {},
  })
  await assert.rejects(runHubService(['install'], fixture.deps), { code: 'agent_unavailable' })
  assert.equal(await readFile(fixture.plist, 'utf8'), originalPlist)
  assert.equal(fixture.writes.length, writesBefore)
  assert.equal(fixture.calls.length, callsBefore)
  const loginDir = join(dataDir, 'agy-login', '.gemini', 'antigravity-cli')
  await mkdir(loginDir, { recursive: true })
  await writeFile(join(loginDir, 'antigravity-oauth-token'), 'fake login')
  await runHubService(['install'], fixture.deps)
  assert.equal(await installedFlag(), '1')
  await rm(dataDir, { recursive: true })
  delete fixture.deps.env.TRIDENT_ANTIGRAVITY
  await runHubService(['install'], fixture.deps)
  assert.equal(await installedFlag(), '1')
  fixture.deps.env.TRIDENT_ANTIGRAVITY = '1'
  await runHubService(['install', '--no-full'], fixture.deps)
  assert.equal(await installedFlag(), undefined)
  assert.throws(() => parseCliArgs(['install', '--full', '--no-full']), { code: 'bad_request' })
  assert.throws(() => parseCliArgs(['restart', '--full']), { code: 'bad_request' })
})

test('full install rejects a plist FIFO without waiting for a writer', { timeout: 15_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await mkdir(join(fixture.home, 'Library', 'LaunchAgents'), { recursive: true })
  await promisify(execFile)('mkfifo', [fixture.plist], { timeout: 4_000, killSignal: 'SIGKILL' })
  fixture.deps.signal = AbortSignal.timeout(3_000)
  await assert.rejects(runHubService(['install', '--full'], fixture.deps), {
    code: 'bad_request', message: /plist 必须是普通文件/,
  })
  assert.deepEqual(fixture.calls, [])
  assert.deepEqual(fixture.writes, [])
})

test('full install refuses a symlinked login HOME before changing target permissions', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const target = join(fixture.home, 'daily-home')
  await mkdir(target, { mode: 0o755 })
  await chmod(target, 0o755)
  const configDir = join(fixture.home, '.trident')
  await mkdir(configDir)
  await symlink(target, join(configDir, 'agy-login'))
  fixture.deps.input = { isTTY: false }
  await assert.rejects(runHubService(['install', '--full', RISK_FLAG], fixture.deps), {
    code: 'bad_request', message: /专用 HOME.*不能是符号链接/,
  })
  assert.equal((await stat(target)).mode & 0o777, 0o755)
  assert.deepEqual(fixture.calls, [])
  assert.deepEqual(fixture.writes, [])
})

test('environment opt-in reports a conflict if a concurrent install disabled agy', { timeout: 5_000 }, async (t) => {
  const fixture = await makeFixture({ env: { TRIDENT_ANTIGRAVITY: '1' } })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await mkdir(join(fixture.home, 'Library', 'LaunchAgents'), { recursive: true })
  await writeFile(fixture.plist, renderPlist(fixture.deps))
  const disabled = renderPlist({ ...fixture.deps, env: {} })
  const launchctl = fixture.deps.launchctl
  fixture.deps.input = { isTTY: false }
  fixture.deps.launchctl = async (argv) => {
    if (argv[0] === 'print') await writeFile(fixture.plist, disabled)
    return launchctl(argv)
  }

  await assert.rejects(runHubService(['install'], fixture.deps), {
    code: 'conflict', message: /安装期间 agy 开关已被关闭/,
  })
  assert.equal(await readFile(fixture.plist, 'utf8'), disabled)
  assert.deepEqual(fixture.calls.map(([command]) => command), ['print'])
  assert.deepEqual(fixture.writes, [])
})

test('Antigravity risk ignores a FIFO acknowledgement without waiting for a writer', { timeout: 15_000 }, async (t) => {
  const fixture = await makeFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const configDir = join(fixture.home, '.trident')
  await mkdir(configDir)
  const ack = join(configDir, 'antigravity-risk-ack')
  await promisify(execFile)('mkfifo', [ack], { timeout: 4_000, killSignal: 'SIGKILL' })
  await assert.rejects(confirmAntigravityRisk({
    home: fixture.home, input: { isTTY: false }, print: () => {}, signal: t.signal,
  }), { code: 'bad_request', message: /--i-understand-antigravity-risk/ })
  assert.ok((await stat(ack)).isFIFO())
})
