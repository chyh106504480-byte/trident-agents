import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, lstat, mkdir, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./worktree-setup.mjs', import.meta.url))
// The setup script only touches the filesystem, but each run is a fresh node exec, which can wait
// in the OS exec-check queue for many seconds while npm test runs. These bounds only catch hangs.
const SETUP_RUN_TIMEOUT_MS = 60_000
const TEST_TIMEOUT_MS = 150_000

async function makeFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'trident-worktree-setup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = await realpath(directory)
  const project = path.join(root, 'project')
  const worktree = path.join(project, '.trident', 'worktrees', 'task')
  await mkdir(worktree, { recursive: true })
  await writeFile(path.join(project, 'README.md'), 'project\n')
  await writeFile(path.join(worktree, 'README.md'), 'project\n')
  return { root, project, worktree }
}

async function addVenv(project, name = '.venv') {
  const venv = path.join(project, name)
  await mkdir(path.join(venv, 'bin'), { recursive: true })
  await writeFile(path.join(venv, 'bin', 'python'), 'fixture python\n')
  return venv
}

async function addNodeModules(project, worktree, workspaces) {
  const manifest = workspaces === undefined
    ? { name: 'fixture-project', private: true }
    : { name: 'fixture-project', private: true, workspaces }
  const body = `${JSON.stringify(manifest, null, 2)}\n`
  await writeFile(path.join(project, 'package.json'), body)
  await writeFile(path.join(worktree, 'package.json'), body)
  const dependency = path.join(project, 'node_modules', 'fixture-dep')
  await mkdir(dependency, { recursive: true })
  await writeFile(path.join(dependency, 'package.json'), '{"name":"fixture-dep","main":"index.js"}\n')
  await writeFile(path.join(dependency, 'index.js'), 'module.exports = 42\n')
  return dependency
}

async function snapshotTree(root, excludedTopLevel = []) {
  const snapshot = {}
  const excluded = new Set(excludedTopLevel)

  async function visit(directory, relativeDirectory = '') {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (relativeDirectory === '' && excluded.has(entry.name)) continue
      const relative = relativeDirectory === '' ? entry.name : `${relativeDirectory}/${entry.name}`
      const target = path.join(directory, entry.name)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) {
        snapshot[relative] = { type: 'symlink', target: await readlink(target) }
      } else if (stat.isDirectory()) {
        snapshot[relative] = { type: 'directory' }
        await visit(target, relative)
      } else if (stat.isFile()) {
        snapshot[relative] = { type: 'file', content: (await readFile(target)).toString('base64') }
      } else {
        snapshot[relative] = { type: 'special' }
      }
    }
  }

  await visit(root)
  return snapshot
}

async function runSetup(project, worktree) {
  const child = spawn(process.execPath, [SCRIPT], {
    cwd: worktree,
    env: {
      ...process.env,
      TRIDENT_PROJECT_ROOT: project,
      TRIDENT_WORKTREE: worktree,
    },
    signal: AbortSignal.timeout(SETUP_RUN_TIMEOUT_MS),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stdout = []
  const stderr = []
  child.stdout.on('data', (chunk) => stdout.push(chunk))
  child.stderr.on('data', (chunk) => stderr.push(chunk))

  return await new Promise((resolve, reject) => {
    // close follows error only after the child and its stdio have finished.
    let failure
    child.once('error', (error) => { failure = error })
    child.once('close', (code, signal) => failure ? reject(failure) : resolve({
      code,
      signal,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }))
  })
}

function assertSucceeded(result) {
  assert.equal(result.signal, null, result.stderr)
  assert.equal(result.code, 0, result.stderr)
}

test('a venv-only project links its real environment without changing the main tree', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  const venv = await addVenv(fixture.project)
  const before = await snapshotTree(fixture.project, ['.trident'])

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.equal((await lstat(path.join(fixture.worktree, '.venv'))).isSymbolicLink(), true)
  assert.equal(await readlink(path.join(fixture.worktree, '.venv')), await realpath(venv))
  assert.equal(await realpath(path.join(fixture.worktree, '.venv')), await realpath(venv))
  assert.deepEqual(await snapshotTree(fixture.project, ['.trident']), before)
})

test('a minimal node project keeps the node_modules overlay usable without workspaces', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  const dependency = await addNodeModules(fixture.project, fixture.worktree)
  const before = await snapshotTree(fixture.project, ['.trident'])

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.equal((await lstat(path.join(fixture.worktree, 'node_modules'))).isDirectory(), true)
  assert.equal(await realpath(path.join(fixture.worktree, 'node_modules', 'fixture-dep')), await realpath(dependency))
  const requireFrom = createRequire(path.join(fixture.worktree, 'package.json'))
  assert.equal(await realpath(requireFrom.resolve('fixture-dep')), path.join(await realpath(dependency), 'index.js'))
  assert.deepEqual(await snapshotTree(fixture.project, ['.trident']), before)
})

test('workspace packages still resolve to the worktree while external packages use the project', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  const dependency = await addNodeModules(fixture.project, fixture.worktree, ['packages/*'])
  const projectPackage = path.join(fixture.project, 'packages', 'core')
  const worktreePackage = path.join(fixture.worktree, 'packages', 'core')
  await mkdir(projectPackage, { recursive: true })
  await mkdir(worktreePackage, { recursive: true })
  await writeFile(path.join(projectPackage, 'package.json'), '{"name":"@fixture/core","main":"index.js"}\n')
  await writeFile(path.join(projectPackage, 'index.js'), 'module.exports = "project"\n')
  await writeFile(path.join(worktreePackage, 'package.json'), '{"name":"@fixture/core","main":"index.js"}\n')
  await writeFile(path.join(worktreePackage, 'index.js'), 'module.exports = "worktree"\n')
  await mkdir(path.join(fixture.project, 'node_modules', '@fixture'), { recursive: true })
  await symlink(projectPackage, path.join(fixture.project, 'node_modules', '@fixture', 'core'))

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.equal(await realpath(path.join(fixture.worktree, 'node_modules', '@fixture', 'core')), await realpath(worktreePackage))
  assert.equal(await realpath(path.join(fixture.worktree, 'node_modules', 'fixture-dep')), await realpath(dependency))
})

test('a project with both dependency directories prepares both', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  const venv = await addVenv(fixture.project, 'shared-venv')
  await symlink(venv, path.join(fixture.project, '.venv'))
  const dependency = await addNodeModules(fixture.project, fixture.worktree)

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.equal(await realpath(path.join(fixture.worktree, '.venv')), await realpath(venv))
  assert.equal(await realpath(path.join(fixture.worktree, 'node_modules', 'fixture-dep')), await realpath(dependency))
})

test('a project with neither dependency directory exits without changing anything', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  const before = await snapshotTree(fixture.worktree)

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.deepEqual(await snapshotTree(fixture.worktree), before)
})

test('repeated setup is idempotent and keeps an existing correct venv link', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t)
  await addVenv(fixture.project)
  await addNodeModules(fixture.project, fixture.worktree)
  assertSucceeded(await runSetup(fixture.project, fixture.worktree))
  const before = await snapshotTree(fixture.worktree)
  const venvInode = (await lstat(path.join(fixture.worktree, '.venv'))).ino

  const result = await runSetup(fixture.project, fixture.worktree)

  assertSucceeded(result)
  assert.deepEqual(await snapshotTree(fixture.worktree), before)
  assert.equal((await lstat(path.join(fixture.worktree, '.venv'))).ino, venvInode)
})

for (const conflict of ['directory', 'file', 'symlink']) {
  test(`an existing conflicting venv ${conflict} is reported and left unchanged`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const fixture = await makeFixture(t)
    await addVenv(fixture.project)
    await addNodeModules(fixture.project, fixture.worktree)
    const destination = path.join(fixture.worktree, '.venv')
    if (conflict === 'directory') {
      await mkdir(destination)
      await writeFile(path.join(destination, 'keep.txt'), 'keep\n')
    } else if (conflict === 'file') {
      await writeFile(destination, 'keep\n')
    } else {
      const other = await addVenv(fixture.project, 'other-venv')
      await symlink(other, destination)
    }
    await mkdir(path.join(fixture.worktree, 'node_modules'))
    await symlink(path.join(fixture.project, 'node_modules', 'fixture-dep'), path.join(fixture.worktree, 'node_modules', 'keep'))
    const before = await snapshotTree(fixture.worktree)

    const result = await runSetup(fixture.project, fixture.worktree)

    assert.equal(result.code, 1)
    assert.equal(result.signal, null)
    assert.match(result.stderr, /worktree 依赖接入失败：.*\.venv.*拒绝覆盖/u)
    assert.deepEqual(await snapshotTree(fixture.worktree), before)
  })
}
