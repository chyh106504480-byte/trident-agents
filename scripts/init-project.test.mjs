import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { parseOrg } from '../packages/core/dist/index.js'
import { TridentError } from '@trident/protocol'
import { publicOrg } from './export-public.mjs'
import {
  calculateGitignoreLines,
  createOrgSpec,
  detectProject,
  initProject,
  parseCliArgs,
  runBaselineCheck,
} from './init-project.mjs'

const SETUP_SCRIPT = fileURLToPath(new URL('./worktree-setup.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

const makeProject = async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), 'trident-init-project-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  return project
}

const addFile = async (project, name, contents = '') => {
  const target = path.join(project, name)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, contents)
}

const addDirectory = (project, name) => mkdir(path.join(project, name), { recursive: true })

const readJson = async (project, name) => JSON.parse(await readFile(path.join(project, name), 'utf8'))

const nodeManifest = (scripts) => `${JSON.stringify({ name: 'fixture', scripts }, null, 2)}\n`

const gateResult = (commands) => ({
  passed: commands.every((command) => command.exitCode === 0 && !command.timedOut),
  changedFiles: [],
  findings: [],
  commands,
  startedAt: Date.now(),
  endedAt: Date.now(),
})

const fakeWorktrees = (overrides = {}) => {
  const calls = []
  const manager = {
    async head(project) {
      calls.push(['head', project])
      return 'a'.repeat(40)
    },
    async create(options) {
      calls.push(['create', options])
      return {
        project: options.project,
        name: options.name,
        path: path.join(options.project, '.trident', 'worktrees', options.name),
        branch: `trident/${options.name}`,
        baseRef: options.baseRef,
      }
    },
    async remove(info) {
      calls.push(['remove', info])
    },
    async dispose() {
      calls.push(['dispose'])
    },
    ...overrides,
  }
  return { calls, manager, createWorktreeManager: () => manager }
}

const git = async (project, args) => {
  const { stdout } = await execFileAsync('git', ['-C', project, ...args], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  return stdout
}

test('Node npm detects real build and test scripts', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ build: 'node build.mjs', test: 'node --test' }))
  await addFile(project, 'package-lock.json', '{}\n')

  const result = await detectProject(project)

  assert.deepEqual(result.ecosystems.map((item) => item.label), ['Node (npm)'])
  assert.deepEqual(result.commands.map((item) => item.argv), [
    ['npm', 'run', 'build'],
    ['npm', 'test'],
  ])
  assert.ok(result.protectedFiles.includes('package-lock.json'))
})

test('Node lockfiles select pnpm before yarn and preserve command order', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ build: 'vite build', test: 'vitest' }))
  await addFile(project, 'pnpm-lock.yaml')
  await addFile(project, 'yarn.lock')

  const result = await detectProject(project)

  assert.equal(result.ecosystems[0].label, 'Node (pnpm)')
  assert.deepEqual(result.commands.map((item) => item.argv[0]), ['pnpm', 'pnpm'])
  assert.ok(result.protectedFiles.includes('pnpm-lock.yaml'))
  assert.equal(result.protectedFiles.includes('yarn.lock'), false)
})

test('Node yarn is detected and placeholder tests are not commands', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({
    build: 'tsc',
    test: 'echo "Error: no test specified" && exit 1',
  }))
  await addFile(project, 'yarn.lock')

  const result = await detectProject(project)

  assert.equal(result.ecosystems[0].label, 'Node (yarn)')
  assert.deepEqual(result.commands.map((item) => item.argv), [['yarn', 'run', 'build']])
})

test('Node without scripts generates no commands', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', '{"name":"fixture"}\n')

  const result = await detectProject(project)

  assert.deepEqual(result.commands, [])
})

test('Python src layout generates pytest then ruff commands from its venv', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'pyproject.toml', '[tool.pytest.ini_options]\naddopts = "-x"\n')
  await addDirectory(project, 'src')
  await addDirectory(project, 'tests')
  await addFile(project, '.venv/bin/python')
  await addFile(project, '.venv/bin/ruff')

  const result = await detectProject(project)

  assert.deepEqual(result.commands.map((item) => item.argv), [
    ['env', 'PYTHONPATH=src', '.venv/bin/python', '-m', 'pytest', '-q'],
    ['.venv/bin/ruff', 'check', '.'],
  ])
  assert.deepEqual(result.warnings, [])
})

test('Python without venv warns and emits no Python commands', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'requirements-dev.txt', 'pytest\n')
  await addDirectory(project, 'tests')

  const result = await detectProject(project)

  assert.deepEqual(result.commands, [])
  assert.match(result.warnings[0], /先在项目里建好环境（比如 uv sync），再重新运行/u)
})

test('Python venv without tests or pytest config omits pytest', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'setup.py')
  await addFile(project, '.venv/bin/python')

  const result = await detectProject(project)

  assert.deepEqual(result.commands, [])
})

test('setup.cfg and conftest are recognised as pytest configuration', { timeout: 10_000 }, async (t) => {
  const setupProject = await makeProject(t)
  await addFile(setupProject, 'setup.py')
  await addFile(setupProject, 'setup.cfg', '[tool:pytest]\n')
  await addFile(setupProject, '.venv/bin/python')
  const conftestProject = await makeProject(t)
  await addFile(conftestProject, 'pyproject.toml', '[project]\nname = "fixture"\n')
  await addFile(conftestProject, 'conftest.py')
  await addFile(conftestProject, '.venv/bin/python')

  assert.equal((await detectProject(setupProject)).commands[0].id, 'python-test')
  assert.equal((await detectProject(conftestProject)).commands[0].id, 'python-test')
})

test('Go and Rust use offline-safe contracted commands', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'go.mod', 'module fixture\n')
  await addFile(project, 'Cargo.toml', '[package]\nname = "fixture"\nversion = "0.1.0"\n')

  const result = await detectProject(project)

  assert.deepEqual(result.ecosystems.map((item) => item.id), ['go', 'rust'])
  assert.deepEqual(result.commands.map((item) => item.argv), [
    ['env', 'GOCACHE=.gocache', 'go', 'build', './...'],
    ['env', 'GOCACHE=.gocache', 'go', 'test', './...'],
    ['cargo', 'build', '--offline'],
    ['cargo', 'test', '--offline'],
  ])
})

test('multiple ecosystems retain Node Python Go Rust table order', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  await addFile(project, 'pyproject.toml', '[tool.pytest.ini_options]\n')
  await addFile(project, '.venv/bin/python')
  await addFile(project, 'go.mod', 'module fixture\n')
  await addFile(project, 'Cargo.toml', '[package]\nname = "fixture"\nversion = "0.1.0"\n')

  const result = await detectProject(project)

  assert.deepEqual(result.ecosystems.map((item) => item.id), ['node', 'python', 'go', 'rust'])
  assert.deepEqual(result.commands.map((item) => item.id), [
    'node-test', 'python-test', 'go-build', 'go-test', 'rust-build', 'rust-test',
  ])
})

test('an unrecognised project has no commands but keeps universal protection and ignore', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'README.md', 'fixture\n')

  const result = await detectProject(project)

  assert.deepEqual(result.ecosystems, [])
  assert.deepEqual(result.commands, [])
  assert.ok(result.protectedFiles.includes('trident.org.json'))
  assert.deepEqual(result.ignoredDirectories, ['.trident/'])
})

test('gitignore additions create one block and normalise slash variants', () => {
  assert.deepEqual(calculateGitignoreLines('', ['.trident/', 'node_modules/']), [
    '# Trident', '.trident/', 'node_modules/',
  ])
  assert.deepEqual(
    calculateGitignoreLines('node_modules\n/.venv/\n/.trident\n', ['.trident/', 'node_modules/', '.venv/', 'target/']),
    ['# Trident', 'target/'],
  )
  assert.deepEqual(
    calculateGitignoreLines('# Trident\n/node_modules/\n', ['node_modules/', 'target/']),
    ['target/'],
  )
})

test('init creates and appends gitignore without duplicate equivalent entries', { timeout: 10_000 }, async (t) => {
  const created = await makeProject(t)
  await addFile(created, 'go.mod', 'module fixture\n')
  await initProject({ projectDir: created }, { print: () => {} })
  assert.equal(await readFile(path.join(created, '.gitignore'), 'utf8'), '# Trident\n.trident/\n.gocache/\n')

  const appended = await makeProject(t)
  await addFile(appended, 'package.json', nodeManifest({}))
  await addFile(appended, '.gitignore', 'dist/\n/node_modules\n')
  await initProject({ projectDir: appended }, { print: () => {} })
  assert.equal(
    await readFile(path.join(appended, '.gitignore'), 'utf8'),
    'dist/\n/node_modules\n\n# Trident\n.trident/\n',
  )
})

test('existing config is refused unless force is set', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'trident.org.json', '{"old":true}\n')

  await assert.rejects(
    initProject({ projectDir: project }, { print: () => {} }),
    (error) => error.code === 'conflict',
  )
  await initProject({ projectDir: project, force: true }, { print: () => {} })
  assert.equal((await readJson(project, 'trident.org.json')).version, 1)
})

test('CLI accepts --no-check with the existing flags', () => {
  assert.deepEqual(parseCliArgs(['/tmp/project', '--force', '--no-check', '--dry-run']), {
    projectDir: '/tmp/project',
    dryRun: true,
    force: true,
    noCheck: true,
  })
})

test('baseline check reports every passing command after writing the config', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ build: 'node build.mjs', test: 'node --test' }))
  const output = []
  const worktrees = fakeWorktrees()
  let gateOptions = null

  const plan = await initProject({ projectDir: project }, {
    createWorktreeManager: worktrees.createWorktreeManager,
    print: (line) => output.push(line),
    runGate: async (options) => {
      gateOptions = options
      assert.equal((await readJson(project, 'trident.org.json')).version, 1)
      return gateResult([
        { id: 'node-build', exitCode: 0, timedOut: false, durationMs: 12, outputTail: '', log: null },
        { id: 'node-test', exitCode: 0, timedOut: false, durationMs: 23, outputTail: 'ok', log: null },
      ])
    },
  })

  assert.equal(plan.baseline.passed, true)
  assert.deepEqual(gateOptions.changedFiles, [])
  assert.deepEqual(gateOptions.allowedFiles, [])
  assert.match(worktrees.calls[1][1].name, /^init-check-/u)
  assert.deepEqual(worktrees.calls.map(([operation]) => operation), [
    'head', 'create', 'remove', 'dispose',
  ])
  assert.match(output.join('\n'), /npm run build —— 退出码 0，未超时/u)
  assert.match(output.join('\n'), /npm test —— 退出码 0，未超时/u)
  assert.match(output.join('\n'), /基线检查全部通过/u)
})

test('a failing baseline command is prominent and does not remove the generated config', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  const output = []
  const worktrees = fakeWorktrees()

  const plan = await initProject({ projectDir: project }, {
    createWorktreeManager: worktrees.createWorktreeManager,
    print: (line) => output.push(line),
    runGate: async () => gateResult([{
      id: 'node-test',
      exitCode: 2,
      timedOut: false,
      durationMs: 30,
      outputTail: 'earlier\nlast useful line\n',
      log: null,
    }]),
  })

  assert.equal(plan.baseline.passed, false)
  assert.equal((await readJson(project, 'trident.org.json')).version, 1)
  assert.match(output.join('\n'), /⚠ 基线检查发现起点失败/u)
  assert.match(output.join('\n'), /每个任务的闸门都会因此失败/u)
  assert.match(output.join('\n'), /输出最后几行：\nearlier\nlast useful line/u)
  assert.deepEqual(worktrees.calls.map(([operation]) => operation), [
    'head', 'create', 'remove', 'dispose',
  ])
})

test('a gate failure with a zero command exit is reported from its error finding', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  const output = []
  const worktrees = fakeWorktrees()
  const result = gateResult([{
    id: 'node-test',
    exitCode: 0,
    timedOut: false,
    durationMs: 30,
    outputTail: 'tests passed\n',
    log: null,
  }])
  result.passed = false
  result.findings = [{
    source: 'command',
    severity: 'error',
    id: 'node-test',
    file: null,
    line: null,
    message: '命令退出后留下的进程组无法清理。',
  }]

  await initProject({ projectDir: project }, {
    createWorktreeManager: worktrees.createWorktreeManager,
    print: (line) => output.push(line),
    runGate: async () => result,
  })

  assert.match(output.join('\n'), /⚠ 基线检查发现起点失败/u)
  assert.match(output.join('\n'), /错误项 \[node-test\]：命令退出后留下的进程组无法清理/u)
  assert.doesNotMatch(output.join('\n'), /基线检查全部通过/u)
})

test('--no-check writes the config without creating a worktree', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  const output = []

  await initProject({ projectDir: project, noCheck: true }, {
    createWorktreeManager: () => assert.fail('baseline must not start'),
    print: (line) => output.push(line),
    runGate: () => assert.fail('gate must not run'),
  })

  assert.equal((await readJson(project, 'trident.org.json')).version, 1)
  assert.match(output.join('\n'), /--no-check 跳过基线检查/u)
})

test('dry-run prints both plans and writes nothing', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  const output = []

  await initProject({ projectDir: project, dryRun: true }, {
    createWorktreeManager: () => assert.fail('baseline must not start'),
    print: (line) => output.push(line),
    runGate: () => assert.fail('gate must not run'),
  })

  await assert.rejects(stat(path.join(project, 'trident.org.json')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(project, '.gitignore')), { code: 'ENOENT' })
  assert.match(output.join('\n'), /"version": 1/u)
  assert.match(output.join('\n'), /# Trident/u)
})

test('a gate error still removes the temporary worktree', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  const worktrees = fakeWorktrees()

  await assert.rejects(
    initProject({ projectDir: project }, {
      createWorktreeManager: worktrees.createWorktreeManager,
      print: () => {},
      runGate: async () => {
        throw new TridentError('internal', 'fixture gate error')
      },
    }),
    (error) => error.code === 'internal' && /fixture gate error/u.test(error.message),
  )
  assert.deepEqual(worktrees.calls.map(([operation]) => operation), [
    'head', 'create', 'remove', 'dispose',
  ])
})

test('a repository without HEAD is explained and skipped', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  await addDirectory(project, '.git')
  const output = []
  const worktrees = fakeWorktrees()
  worktrees.manager.head = async (target) => {
    worktrees.calls.push(['head', target])
    throw new TridentError(
      'internal',
      "git rev-parse HEAD 失败：fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.",
    )
  }

  const plan = await initProject({ projectDir: project }, {
    createWorktreeManager: worktrees.createWorktreeManager,
    print: (line) => output.push(line),
    runGate: () => assert.fail('gate must not run'),
  })

  assert.equal(plan.baseline, null)
  assert.match(output.join('\n'), /不是 Git 仓库或还没有提交，已跳过/u)
  assert.deepEqual(worktrees.calls.map(([operation]) => operation), ['head', 'dispose'])
})

test('an unexpected rev-parse failure is not mistaken for a missing repository', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({ test: 'node --test' }))
  await addDirectory(project, '.git')
  const worktrees = fakeWorktrees()
  const failure = new TridentError(
    'internal',
    'git rev-parse HEAD 失败：fatal: not a git repository (or any of the parent directories): .git',
  )
  worktrees.manager.head = async (target) => {
    worktrees.calls.push(['head', target])
    throw failure
  }

  await assert.rejects(
    initProject({ projectDir: project }, {
      createWorktreeManager: worktrees.createWorktreeManager,
      print: () => {},
      runGate: () => assert.fail('gate must not run'),
    }),
    (error) => error === failure,
  )
  assert.equal((await readJson(project, 'trident.org.json')).version, 1)
  assert.deepEqual(worktrees.calls.map(([operation]) => operation), ['head', 'dispose'])
})

test('real baseline worktree runs an unsandboxed command and leaves no worktree or branch', { timeout: 120_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, '.gitignore', '.trident/\n')
  await addFile(project, 'tracked.txt', 'fixture\n')
  await git(project, ['init'])
  await git(project, ['config', 'user.name', 'Trident Test'])
  await git(project, ['config', 'user.email', 'trident@example.invalid'])
  await git(project, ['add', '.gitignore', 'tracked.txt'])
  await git(project, ['commit', '-m', 'fixture'])
  const org = {
    project: {
      setup: [],
      gate: {
        protectedFiles: [],
        include: [],
        rules: [],
        commands: [{
          id: 'baseline-real',
          argv: [process.execPath, '-e', "process.stdout.write('baseline ok\\n')"],
          // A fresh node exec can wait many seconds in the OS exec-check queue while npm test runs.
          timeoutMs: 60_000,
          sandbox: false,
        }],
      },
    },
  }

  const result = await runBaselineCheck({ project, org, print: () => {} })

  assert.equal(result.passed, true)
  assert.equal(result.commands[0].exitCode, 0)
  assert.equal(result.commands[0].timedOut, false)
  assert.match(result.commands[0].outputTail, /baseline ok/u)
  assert.deepEqual(await readdir(path.join(project, '.trident', 'worktrees')), [])
  assert.equal((await git(project, ['branch', '--list', 'trident/init-check-*'])).trim(), '')
  assert.doesNotMatch(await git(project, ['worktree', 'list', '--porcelain']), /\.trident\/worktrees/u)
})

test('validation failure occurs before either output file is written', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'README.md', 'fixture\n')

  await assert.rejects(
    initProject({ projectDir: project }, {
      parseOrg: () => ({ org: null, problems: ['fixture invalid'] }),
      print: () => {},
    }),
    (error) => error.code === 'internal' && /fixture invalid/u.test(error.message),
  )
  await assert.rejects(stat(path.join(project, 'trident.org.json')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(project, '.gitignore')), { code: 'ENOENT' })
})

test('generated organisation passes parseOrg and setup is absolute only with dependencies', { timeout: 10_000 }, async (t) => {
  const withDependencies = await makeProject(t)
  await addFile(withDependencies, 'package.json', nodeManifest({}))
  await addDirectory(withDependencies, 'node_modules')
  await addFile(withDependencies, 'AGENTS.md', 'rules\n')
  const detection = await detectProject(withDependencies)
  const org = createOrgSpec(detection)
  const validation = parseOrg(JSON.stringify(org), ['claude', 'codex', 'agy'])

  assert.deepEqual(validation.problems, [])
  assert.notEqual(validation.org, null)
  assert.equal(path.isAbsolute(org.project.setup[0][1]), true)
  assert.equal(org.project.setup[0][1], SETUP_SCRIPT)
  assert.equal(org.members.find((member) => member.agentId === 'codex').budget.tasksPerDay, 30)
  assert.match(org.project.preamble.join('\n'), /AGENTS\.md/u)
  assert.equal(org.project.checklist.length, 8)
  assert.deepEqual(org.project.checklist.map((item) => item.id), [
    'A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08',
  ])

  const withoutDependencies = await makeProject(t)
  await addFile(withoutDependencies, 'package.json', nodeManifest({}))
  assert.deepEqual(createOrgSpec(await detectProject(withoutDependencies)).project.setup, [])
})

test('generated members mirror the repository organisation and stay valid', { timeout: 10_000 }, async (t) => {
  const project = await makeProject(t)
  await addFile(project, 'package.json', nodeManifest({}))
  const org = createOrgSpec(await detectProject(project))
  const repoOrg = JSON.parse(await readFile(
    fileURLToPath(new URL('../trident.org.json', import.meta.url)),
    'utf8',
  ))

  // New projects get the public defaults of the repository's own roster (agy listed but inactive).
  const publicRepoOrg = publicOrg(repoOrg)
  const ids = (members) => members.map((member) => member.agentId).sort()
  assert.deepEqual(ids(org.members), ids(publicRepoOrg.members))
  for (const generated of org.members) {
    const repository = publicRepoOrg.members.find((member) => member.agentId === generated.agentId)
    assert.deepEqual(generated, repository, generated.agentId)
  }
  assert.equal(org.members.find((member) => member.agentId === 'agy').active, false)
  assert.equal(org.project.defaultAssignee, 'codex')

  const validation = parseOrg(JSON.stringify(org), ['claude', 'codex', 'agy'])
  assert.deepEqual(validation.problems, [])
  assert.notEqual(validation.org, null)
})

test('init --full requires acknowledgement and writes the complete roster', { timeout: 5_000 }, async (t) => {
  const project = await makeProject(t)
  const output = []
  const run = (...args) => initProject({
    ...parseCliArgs([project, '--full', '--no-check', ...args]), signal: t.signal,
  }, {
    home: project,
    input: { isTTY: false },
    print: (message) => output.push(message),
  })
  await assert.rejects(run(), { code: 'bad_request', message: /--i-understand-antigravity-risk/ })
  assert.deepEqual(await readdir(project), [])
  await run('--i-understand-antigravity-risk')
  assert.match(output.join('\n'), /已写入 trident.org.json/)
  assert.equal((await stat(path.join(project, '.trident', 'antigravity-risk-ack'))).mode & 0o777, 0o600)
  const org = await readJson(project, 'trident.org.json')
  assert.equal(org.project.defaultAssignee, 'agy')
  assert.deepEqual(org.members.map(({ agentId, active, reviewedBy }) => [agentId, active, reviewedBy]), [
    ['claude', true, undefined], ['codex', true, 'agy'], ['agy', true, 'codex'],
  ])
})

test('full init preserves an org created during confirmation and uses the latest gitignore', { timeout: 5_000 }, async (t) => {
  for (const concurrentOrg of [true, false]) {
    const projectDir = await makeProject(t)
    const orgPath = path.join(projectDir, 'trident.org.json')
    const ignorePath = path.join(projectDir, '.gitignore')
    const run = initProject({
      projectDir, full: true, noCheck: true, acknowledged: true,
    }, {
      home: projectDir,
      input: { isTTY: false },
      print: (text) => {
        if (!text.includes('Google 的 Antigravity FAQ')) return
        writeFileSync(ignorePath, 'concurrent-entry/\n')
        if (concurrentOrg) writeFileSync(orgPath, 'concurrent org\n')
      },
    })
    if (concurrentOrg) {
      await assert.rejects(run, { code: 'conflict' })
      assert.equal(await readFile(orgPath, 'utf8'), 'concurrent org\n')
      assert.equal(await readFile(ignorePath, 'utf8'), 'concurrent-entry/\n')
    } else {
      await run
      assert.equal(await readFile(ignorePath, 'utf8'), 'concurrent-entry/\n\n# Trident\n.trident/\n')
    }
  }
})
