import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { GateCommand } from '@trident/protocol'
import { createAntigravitySandbox } from './antigravity-sandbox.js'
import { runGate } from './gate.js'
import { sandboxDeniedDirectories } from './sandbox-policy.js'
import { emptyGateSpec, FAKE_PROCESS_START_WAIT_MS, fixture as agyFixture, git, waitForPath } from './test-support.js'

const fixture = (t: TestContext, parent = tmpdir()) => {
  const root = realpathSync(mkdtempSync(join(parent, 'trident-gate-policy-')))
  const home = join(root, 'home')
  const worktree = join(root, 'worktree')
  const temp = join(root, 'temp')
  for (const dir of [home, worktree, temp]) mkdirSync(dir)
  const previous = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH,
    TRIDENT_TEST_SECRET: process.env.TRIDENT_TEST_SECRET }
  Object.assign(process.env, { HOME: home, TMPDIR: temp, TRIDENT_TEST_SECRET: 'fictional-test-value' })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const run = (argv: string[], overrides: Partial<GateCommand> = {}, signal?: AbortSignal) => runGate({
    worktree, spec: emptyGateSpec({ commands: [{ id: 'probe', timeoutMs: 120_000, argv, ...overrides }] }),
    changedFiles: [], allowedFiles: [], logDir: join(root, 'logs'), logPrefix: 'gate', signal,
  })
  return { root, worktree, home, run }
}

const linkedCheckout = (root: string, worktree: string) => {
  const project = join(root, 'project')
  mkdirSync(project)
  // Keep Git's actual metadata in an otherwise writable temp root so dropping
  // either metadata exception would be observable, independently of the main repo.
  git(project, ['init', '-q', '--separate-git-dir', join(root, 'temp', 'git-metadata')])
  git(project, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'fixture'])
  git(project, ['worktree', 'add', '-q', '--detach', worktree, 'HEAD'])
  const gitDir = git(worktree, ['rev-parse', '--absolute-git-dir']).trimEnd()
  const commonDir = git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd()
  return { project, gitDir, commonDir }
}

it('selects a private gate profile with every shared denial and removes it on exit or cancellation', async (t) => {
  const { root, home, worktree, run } = fixture(t)
  const { gitDir, commonDir } = linkedCheckout(root, worktree)
  const names = ['.trident', '.ssh', '.codex', '.claude', '.gemini', '.dsh', '.aws', '.azure',
    '.gnupg', '.kube', '.docker', '.config/gh', '.config/gcloud', 'Library/Keychains']
  const denied = names.map((name) => join(home, name))
  assert.deepEqual(sandboxDeniedDirectories(home), denied)
  assert.deepEqual(sandboxDeniedDirectories(), denied)

  const bin = join(root, 'bin')
  mkdirSync(bin)
  process.env.PATH = bin + ':' + process.env.PATH
  const capture = join(worktree, 'capture')
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs')
const dir = process.env.CODEX_HOME
const config = dir + '/config.toml'
fs.writeFileSync('capture', JSON.stringify({ args: process.argv.slice(2), dir,
  dirMode: fs.statSync(dir).mode & 0o777, fileMode: fs.statSync(config).mode & 0o777,
  profile: fs.readFileSync(config, 'utf8'), secret: process.env.TRIDENT_TEST_SECRET }))
if (process.argv.at(-1) === 'wait') setInterval(() => {}, 1000)
else {
  const args = process.argv.slice(process.argv.indexOf('--') + 1)
  const child = require('node:child_process').spawnSync(args[0], args.slice(1), {
    stdio: 'inherit', env: { ...process.env, CODEX_LAUNCHER_ONLY: 'probe' }
  })
  process.exitCode = child.status ?? 1
}
`, { mode: 0o700 })
  const result = await run(['/usr/bin/env', 'PROJECT_SETTING=from-command', '/usr/bin/env'])
  assert.ok(result.passed, JSON.stringify(result.findings))
  const { args, dir, dirMode, fileMode, profile, secret } = JSON.parse(readFileSync(capture, 'utf8'))
  const output = readFileSync(result.commands[0].log!, 'utf8').split('\n')
  assert.ok(output.includes('HOME=' + home))
  assert.ok(output.includes('PATH=' + process.env.PATH))
  assert.ok(output.includes('PROJECT_SETTING=from-command'))
  assert.ok(!output.some((line) => /^(TRIDENT_TEST_SECRET|CODEX_HOME|CODEX_LAUNCHER_ONLY)=/.test(line)))
  assert.equal(secret, undefined)
  assert.deepEqual(args.slice(0, 4), ['sandbox', '-P', 'trident_gate', '--'])
  assert.equal(dirMode, 0o700)
  assert.equal(fileMode, 0o600)
  assert.equal(profile, [
    '[permissions.trident_gate]', 'extends = ":read-only"',
    '[permissions.trident_gate.network]', 'enabled = false', '[permissions.trident_gate.filesystem]',
    '":tmpdir" = "write"', '":slash_tmp" = "write"', `${JSON.stringify(worktree)} = "write"`,
    ...[join(worktree, '.git'), gitDir, commonDir, ...['.codex', '.agents', '.aws'].map((name) => join(worktree, name))]
      .map((path) => `${JSON.stringify(path)} = "read"`),
    ...[...denied, dir].map((path) => `${JSON.stringify(path)} = "deny"`), '',
  ].join('\n'))
  assert.equal(existsSync(dir), false)

  rmSync(capture)
  const controller = new AbortController()
  const stopped = assert.rejects(run(['wait'], {}, controller.signal), { code: 'cancelled' })
  try {
    await waitForPath(capture)
  } finally { controller.abort() }
  await stopped
  assert.deepEqual(readdirSync(join(home, '.trident')), [])
})

it('reports invalid inner commands and profile setup failures before starting the sandbox', async (t) => {
  const { home, root, run } = fixture(t)
  for (const argv of [[], ['']]) {
    const empty = await run(argv)
    assert.equal(empty.passed, false)
    assert.match(empty.findings[0].message, /argv 不能为空/)
  }
  assert.equal(existsSync(join(home, '.trident')), false)

  const target = join(root, 'linked-state')
  mkdirSync(target)
  symlinkSync(target, join(home, '.trident'))
  const linked = await run(['/usr/bin/true'])
  assert.equal(linked.passed, false)
  assert.match(linked.findings[0].message, /真实目录/)
  assert.deepEqual(readdirSync(target), [])

  process.env.HOME = join(root, 'missing-home')
  const missing = await run(['/usr/bin/true'])
  assert.equal(missing.passed, false)
  assert.match(missing.findings[0].message, /ENOENT/)
  assert.doesNotMatch(missing.findings[0].message, /没有找到 codex/)
})

it('fails the gate and removes the private profile when Codex is missing from PATH', async (t) => {
  const { root, home, run } = fixture(t)
  process.env.PATH = root
  const result = await run(['/usr/bin/true'])
  assert.equal(result.passed, false)
  assert.match(result.findings[0].message, /没有找到 codex/)
  assert.deepEqual(readdirSync(join(home, '.trident')), [])
})

it('keeps the strictest permission for metadata links and denies both spellings of home', async (t) => {
  const { root, home, worktree, run } = fixture(t)
  const alias = join(root, 'home-link')
  symlinkSync(home, alias)
  process.env.HOME = alias
  const credentials = join(root, 'credential-dir')
  mkdirSync(credentials)
  symlinkSync(credentials, join(home, '.ssh'))
  symlinkSync(worktree, join(worktree, '.agents'))
  symlinkSync(join(alias, '.ssh'), join(worktree, '.aws'))
  process.env.PATH = root
  writeFileSync(join(root, 'codex'), '#!/bin/sh\nexec /bin/cat "$CODEX_HOME/config.toml"\n', { mode: 0o700 })

  const result = await run(['/usr/bin/true'])
  assert.ok(result.passed, JSON.stringify(result.findings))
  const entries = readFileSync(result.commands[0].log!, 'utf8').split('\n')
    .filter((line) => line.startsWith('"')).map((line) => line.split(' = '))
  const permissions = new Map(entries.map(([key, permission]) => [JSON.parse(key) as string, permission]))
  assert.equal(permissions.size, entries.length)
  assert.equal(permissions.get(worktree), '"read"')
  for (const path of [...sandboxDeniedDirectories(home), ...sandboxDeniedDirectories(alias), credentials, join(worktree, '.aws')]) {
    assert.equal(permissions.get(path), '"deny"', path)
  }
})

it('preserves both Antigravity profiles after sharing the credential list', { skip: process.platform !== 'darwin' }, async (t) => {
  fixture(t)
  const agy = agyFixture()
  try {
    const sandbox = createAntigravitySandbox(agy.session, {
      loginFile: agy.token, codexCommand: agy.codex, probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
    })
    const launch = await sandbox.prepare(process.env, agy.agy, [])
    const profile = readFileSync(join(launch.env.CODEX_HOME!, 'config.toml'), 'utf8')
    const denied = [...sandboxDeniedDirectories(), dirname(launch.env.CODEX_HOME!)]
    for (let dir = agy.project; ; dir = dirname(dir)) {
      denied.push(join(dir, '.gemini'))
      if (dir === dirname(dir)) break
    }
    const expected = ['agy_worker', 'agy_reviewer'].flatMap((name) => [
      `[permissions.${name}]`, 'extends = ":read-only"', `[permissions.${name}.network]`, 'enabled = true',
      `[permissions.${name}.filesystem]`, `${JSON.stringify(dirname(agy.home))} = "write"`,
      ...(name === 'agy_worker' ? [`${JSON.stringify(agy.project)} = "write"`] : []),
      ...[...new Set(denied)].map((dir) => `${JSON.stringify(dir)} = "deny"`),
    ])
    assert.equal(profile, expected.join('\n') + '\n')
  } finally { await agy.dispose() }
})

it('filters the environment even for commands configured with sandbox false', async (t) => {
  const { run, home } = fixture(t)
  const result = await run(['/usr/bin/env'], { sandbox: false })
  assert.ok(result.passed, JSON.stringify(result.findings))
  const lines = result.commands[0].outputTail.split('\n')
  assert.ok(lines.includes('HOME=' + home))
  assert.ok(lines.includes('PATH=' + process.env.PATH))
  assert.ok(!lines.some((line) => /^(TRIDENT_TEST_SECRET|CODEX_HOME)=/.test(line)))
})

it('enforces the gate profile with real codex sandbox on macOS', { skip: process.platform !== 'darwin' }, async (t) => {
  // The outer gate strips sandbox markers and may hide the Codex executable itself.
  const control = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'],
    { encoding: 'utf8', timeout: FAKE_PROCESS_START_WAIT_MS })
  if (control.status === 71 && /sandbox_apply: (Operation not permitted|Permission denied)/u.test(control.stderr)) {
    t.skip('The outer macOS sandbox denied sandbox_apply before Codex lookup.')
    return
  }
  assert.equal(control.status, 0, control.error?.message ?? control.stderr)
  const tempRoots = [realpathSync('/tmp'), realpathSync(tmpdir())]
  const parent = [process.cwd(), homedir()].map((dir) => realpathSync(dir)).find((dir) =>
    tempRoots.every((temp) => dir !== temp && !dir.startsWith(temp + sep)))
  assert.ok(parent, 'The real gate probe requires a fixture outside the system temp roots')
  const { root, home, worktree, run } = fixture(t, parent)
  const { project, gitDir, commonDir } = linkedCheckout(root, worktree)
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'secret'), 'fictional ssh fixture')
  symlinkSync(join(home, '.ssh'), join(worktree, 'linked-ssh'))
  const modules = join(project, 'node_modules')
  mkdirSync(modules)
  writeFileSync(join(modules, 'fixture'), 'linked dependency')
  symlinkSync(modules, join(worktree, 'node_modules'))
  for (const name of ['.agents', '.codex']) {
    mkdirSync(join(worktree, name))
    writeFileSync(join(worktree, name, 'fixture'), 'metadata')
  }
  const probe = `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const denied = e => ['EPERM', 'EACCES'].includes(e.code)
    for (const path of [process.env.HOME + '/.ssh/secret', 'linked-ssh/secret']) {
      assert.throws(() => fs.readFileSync(path), denied)
      assert.throws(() => fs.writeFileSync(path, 'modified'), denied)
    }
    fs.writeFileSync('probe.env', require('node:child_process').execFileSync('/usr/bin/env', { timeout: 30000 }))
    fs.writeFileSync('built', 'ok')
    fs.writeFileSync(process.env.TMPDIR + '/temp-file', 'ok')
    assert.equal(fs.readFileSync('node_modules/fixture', 'utf8'), 'linked dependency')
    for (const path of ['.git', '.agents/fixture', '.codex/fixture', 'node_modules/fixture',
      ${JSON.stringify(join(gitDir, 'HEAD'))}, ${JSON.stringify(join(commonDir, 'config'))}]) {
      assert.ok(fs.readFileSync(path).length > 0)
      assert.throws(() => fs.closeSync(fs.openSync(path, 'r+')), denied)
    }
    assert.throws(() => fs.writeFileSync(${JSON.stringify(join(project, 'outside'))}, 'modified'), denied)
    const socket = require('node:net').connect({host: '127.0.0.1', port: 9})
    socket.once('connect', () => { socket.destroy(); assert.fail('unexpected network access') })
    socket.once('error', err => assert.ok(denied(err), err.code))
    socket.setTimeout(3000, () => { socket.destroy(); assert.fail('network probe timed out') })
  `
  const result = await run(['/usr/bin/env', 'PROJECT_SETTING=from-command', process.execPath, '-e', probe])
  if (result.commands[0].exitCode === null && result.findings.some(({ message }) => /spawn codex (EPERM|EACCES)$/u.test(message))) {
    t.skip('Access to the Codex executable was denied before the gate profile could run.')
    return
  }
  assert.ok(result.passed, JSON.stringify(result.findings))
  assert.equal(existsSync(join(project, 'outside')), false)
  assert.equal(readFileSync(join(modules, 'fixture'), 'utf8'), 'linked dependency')
  const output = readFileSync(join(worktree, 'probe.env'), 'utf8')
  const lines = output.split('\n')
  assert.ok(lines.includes('HOME=' + home))
  assert.ok(lines.includes('PATH=' + process.env.PATH))
  assert.ok(lines.includes('PROJECT_SETTING=from-command'))
  assert.ok(!lines.some((line) => /^(TRIDENT_TEST_SECRET|CODEX_HOME)=/.test(line)))
  assert.equal(readFileSync(join(worktree, 'built'), 'utf8'), 'ok')
  assert.equal(readFileSync(join(home, '.ssh', 'secret'), 'utf8'), 'fictional ssh fixture')
})
