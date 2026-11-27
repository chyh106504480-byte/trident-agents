#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { lstat, stat, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { TridentError } from '@trident/protocol'
import {
  createLogger,
  createWorktreeManager,
  parseOrg,
  runGate,
} from '../packages/core/dist/index.js'
import { confirmAntigravityRisk, RISK_FLAG } from './antigravity-risk.mjs'
import { publicOrg } from './export-public.mjs'

const ORG_FILE = 'trident.org.json'
const GITIGNORE_FILE = '.gitignore'
const TRIDENT_COMMENT = '# Trident'
const COMMAND_TIMEOUT_MS = 900_000
const KNOWN_AGENTS = ['claude', 'codex', 'agy']
const WORKTREE_SETUP = fileURLToPath(new URL('./worktree-setup.mjs', import.meta.url))
const USAGE = '用法：node scripts/init-project.mjs <项目目录> [--dry-run] [--force] [--no-check] [--full] [--i-understand-antigravity-risk]'

const SOURCE_PATTERNS = {
  node: ['**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs', '**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
  python: ['**/*.py'],
  go: ['**/*.go'],
  rust: ['**/*.rs'],
}

const MEMBERS = [
  {
    agentId: 'claude',
    role: 'ceo',
    title: 'CEO',
    reach: 'external',
    active: true,
  },
  // The full roster, mirroring this repository's own organisation. New projects get publicOrg() of it:
  // Antigravity stays listed but inactive, because consumer plans may not be driven by third-party apps.
  {
    agentId: 'codex',
    role: 'director',
    title: '代码总监',
    reach: 'hub',
    active: true,
    reviewedBy: 'agy',
    reviewFallback: 'codex',
    models: { simple: 'gpt-6.2-sol', core: 'gpt-6.2-astra' },
    efforts: { simple: 'medium', core: 'high', review: 'high' },
    budget: { tasksPerDay: 30 },
    concurrency: 10,
  },
  {
    agentId: 'agy',
    role: 'engineer',
    title: '代码工程师',
    reach: 'hub',
    active: true,
    reviewedBy: 'codex',
    models: { simple: 'gemini-4-hydrogen', core: 'gemini-4-carbon' },
    efforts: { simple: 'high', core: 'high', review: 'high' },
    budget: { tasksPerDay: 40 },
    concurrency: 6,
  },
]

const CHECKLIST = [
  { id: 'A01', text: '只创建或修改了任务「可以改的文件」里列出的文件' },
  { id: 'A02', text: '没有引入任务没要求的新依赖' },
  { id: 'A03', text: '受保护文件只改了任务逐字点名的那些' },
  { id: 'A04', text: '错误路径有处理，没有吞掉异常' },
  { id: 'A05', text: '可能挂住的操作有超时或能被取消' },
  { id: 'A06', text: '没有留下 TODO、未实现分支或调试输出' },
  { id: 'A07', text: '命名与风格和周围代码一致' },
  { id: 'A08', text: '逐条满足任务验收标准' },
]

const defaultFiles = { lstat, stat, readdir, readFile, realpath, writeFile }

const unique = (values) => [...new Set(values)]

const checkAbort = (signal) => {
  if (signal?.aborted) throw new TridentError('cancelled', '初始化已取消。')
}

const exists = async (files, target) => {
  try {
    await files.stat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

const isDirectory = async (files, target) => {
  try {
    return (await files.stat(target)).isDirectory()
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

const readText = (files, target, signal) => files.readFile(target, { encoding: 'utf8', signal })

const command = (id, argv) => ({ id, argv, timeoutMs: COMMAND_TIMEOUT_MS })

const isPlaceholderTest = (script) => (
  /^\s*echo\s+(["'])Error: no test specified\1\s*&&\s*exit\s+1\s*$/.test(script)
)

const instructionPreamble = (instructionFiles) => [
  '你在这个项目里完成任务。',
  instructionFiles.length === 0
    ? '项目根目录没有发现 AGENTS.md、CLAUDE.md 或 README.md。'
    : `开工前先读项目根目录里已有的说明文件：${instructionFiles.map((file) => `\`${file}\``).join('、')}。`,
  '',
  '铁律：',
  '1. 只改任务「可以改的文件」里列出的文件。',
  '2. 不加任务没要求的依赖。',
  '3. 构建和测试由闸门在你之外执行。',
  '4. 风格随周围代码。',
]

async function inspectProject(project, options = {}) {
  const files = options.files ?? defaultFiles
  const signal = options.signal
  checkAbort(signal)
  const entries = await files.readdir(project, { withFileTypes: true })
  const names = new Set(entries.map((entry) => entry.name))
  const ecosystems = []
  const warnings = []

  if (names.has('package.json')) {
    let manifest
    try {
      manifest = JSON.parse(await readText(files, path.join(project, 'package.json'), signal))
    } catch (error) {
      throw new TridentError('bad_request', `package.json 无法解析：${error instanceof Error ? error.message : String(error)}`)
    }
    const packageManager = names.has('pnpm-lock.yaml')
      ? 'pnpm'
      : names.has('yarn.lock') ? 'yarn' : 'npm'
    const lockfile = packageManager === 'pnpm'
      ? 'pnpm-lock.yaml'
      : packageManager === 'yarn' ? 'yarn.lock' : 'package-lock.json'
    const scripts = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
      && manifest.scripts && typeof manifest.scripts === 'object' && !Array.isArray(manifest.scripts)
      ? manifest.scripts
      : {}
    const commands = []
    if (typeof scripts.build === 'string' && scripts.build.trim() !== '') {
      commands.push(command('node-build', [packageManager, 'run', 'build']))
    }
    if (typeof scripts.test === 'string' && scripts.test.trim() !== '' && !isPlaceholderTest(scripts.test)) {
      commands.push(command('node-test', [packageManager, 'test']))
    }
    ecosystems.push({
      id: 'node',
      label: `Node (${packageManager})`,
      found: unique(['package.json', ...(names.has(lockfile) ? [lockfile] : [])]),
      commands,
      protectedFiles: ['package.json', lockfile],
      ignoredDirectories: ['node_modules/'],
      include: SOURCE_PATTERNS.node,
    })
  }

  const requirements = [...names].filter((name) => /^requirements.*\.txt$/.test(name)).sort()
  const pythonMarkers = [
    ...(names.has('pyproject.toml') ? ['pyproject.toml'] : []),
    ...(names.has('setup.py') ? ['setup.py'] : []),
    ...requirements,
  ]
  if (pythonMarkers.length > 0) {
    const hasSrcLayout = await isDirectory(files, path.join(project, 'src'))
    const hasTestsDirectory = await isDirectory(files, path.join(project, 'tests'))
    let pytestConfig = null
    if (names.has('pyproject.toml')) {
      const text = await readText(files, path.join(project, 'pyproject.toml'), signal)
      if (/^\s*\[tool\.pytest\.ini_options\]\s*(?:[#;].*)?$/m.test(text)) pytestConfig = 'pyproject.toml'
    }
    if (pytestConfig === null && names.has('pytest.ini')) pytestConfig = 'pytest.ini'
    if (pytestConfig === null && names.has('setup.cfg')) {
      const text = await readText(files, path.join(project, 'setup.cfg'), signal)
      if (/^\s*\[tool:pytest\]\s*(?:[#;].*)?$/m.test(text)) pytestConfig = 'setup.cfg'
    }
    if (pytestConfig === null && names.has('conftest.py')) pytestConfig = 'conftest.py'

    const hasVenv = await isDirectory(files, path.join(project, '.venv'))
    const commands = []
    const found = [...pythonMarkers]
    if (hasSrcLayout) found.push('src/')
    if (hasTestsDirectory) found.push('tests/')
    if (pytestConfig !== null && !found.includes(pytestConfig)) found.push(pytestConfig)
    if (hasVenv) {
      found.push('.venv/')
      if (hasTestsDirectory || pytestConfig !== null) {
        commands.push(command('python-test', [
          ...(hasSrcLayout ? ['env', 'PYTHONPATH=src'] : []),
          '.venv/bin/python', '-m', 'pytest', '-q',
        ]))
      }
      if (await exists(files, path.join(project, '.venv', 'bin', 'ruff'))) {
        found.push('.venv/bin/ruff')
        commands.push(command('python-ruff', ['.venv/bin/ruff', 'check', '.']))
      }
    } else {
      warnings.push('识别到 Python 项目，但没有 .venv；先在项目里建好环境（比如 uv sync），再重新运行。')
    }
    ecosystems.push({
      id: 'python',
      label: 'Python',
      found,
      commands,
      protectedFiles: [
        'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements*.txt',
        'uv.lock', 'poetry.lock', '.python-version',
      ],
      ignoredDirectories: ['.venv/', '__pycache__/', '.pytest_cache/', '.ruff_cache/'],
      include: SOURCE_PATTERNS.python,
    })
  }

  if (names.has('go.mod')) {
    ecosystems.push({
      id: 'go',
      label: 'Go',
      found: ['go.mod', ...(names.has('go.sum') ? ['go.sum'] : [])],
      commands: [
        command('go-build', ['env', 'GOCACHE=.gocache', 'go', 'build', './...']),
        command('go-test', ['env', 'GOCACHE=.gocache', 'go', 'test', './...']),
      ],
      protectedFiles: ['go.mod', 'go.sum'],
      ignoredDirectories: ['.gocache/'],
      include: SOURCE_PATTERNS.go,
    })
  }

  if (names.has('Cargo.toml')) {
    ecosystems.push({
      id: 'rust',
      label: 'Rust',
      found: ['Cargo.toml', ...(names.has('Cargo.lock') ? ['Cargo.lock'] : [])],
      commands: [
        command('rust-build', ['cargo', 'build', '--offline']),
        command('rust-test', ['cargo', 'test', '--offline']),
      ],
      protectedFiles: ['Cargo.toml', 'Cargo.lock'],
      ignoredDirectories: ['target/'],
      include: SOURCE_PATTERNS.rust,
    })
  }

  const instructionFiles = ['AGENTS.md', 'CLAUDE.md', 'README.md'].filter((name) => names.has(name))
  const hasDependencies = await isDirectory(files, path.join(project, 'node_modules'))
    || await isDirectory(files, path.join(project, '.venv'))
  checkAbort(signal)
  return {
    ecosystems,
    commands: ecosystems.flatMap((ecosystem) => ecosystem.commands),
    protectedFiles: unique([
      ...ecosystems.flatMap((ecosystem) => ecosystem.protectedFiles),
      ORG_FILE,
      'AGENTS.md',
      'CLAUDE.md',
      '.github/**',
    ]),
    ignoredDirectories: unique(['.trident/', ...ecosystems.flatMap((ecosystem) => ecosystem.ignoredDirectories)]),
    include: unique(ecosystems.flatMap((ecosystem) => ecosystem.include)),
    instructionFiles,
    hasDependencies,
    warnings,
  }
}

/** Detects supported ecosystems and derives their gate settings in contract order. */
export async function detectProject(project, options = {}) {
  try {
    return await inspectProject(project, options)
  } catch (error) {
    if (error instanceof TridentError) throw error
    if (options.signal?.aborted) throw new TridentError('cancelled', '初始化已取消。')
    throw TridentError.from(error)
  }
}

/** Builds the organisation document from a project detection result. */
export function createOrgSpec(detection, options = {}) {
  const setupScript = options.setupScript ?? WORKTREE_SETUP
  const org = {
    version: 1,
    members: MEMBERS,
    project: {
      defaultAssignee: 'agy',
      review: true,
      limits: {
        maxRepairs: 2,
        maxReviewRounds: 2,
        turnTimeoutMs: 3_000_000,
        stallMs: 420_000,
      },
      setup: detection.hasDependencies ? [['node', setupScript]] : [],
      preamble: instructionPreamble(detection.instructionFiles),
      checklist: CHECKLIST,
      gate: {
        protectedFiles: detection.protectedFiles,
        include: detection.include,
        rules: [
          {
            id: 'G04',
            severity: 'warn',
            pattern: '\\bTODO\\b|\\bFIXME\\b',
            message: '别留 TODO，任务里没要求的就别开头',
          },
        ],
        commands: detection.commands,
      },
    },
  }
  return options.full ? org : publicOrg(org)
}

const normaliseIgnore = (line) => {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) return null
  return trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
}

/** Returns the exact comment and ignore entries that still need to be added. */
export function calculateGitignoreLines(existing, required) {
  const lines = existing.split(/\r?\n/)
  const ignored = new Set(lines.map(normaliseIgnore).filter((line) => line !== null))
  const missing = required.filter((entry) => !ignored.has(normaliseIgnore(entry)))
  if (missing.length === 0) return []
  return lines.some((line) => line.trim() === TRIDENT_COMMENT)
    ? missing
    : [TRIDENT_COMMENT, ...missing]
}

const renderGitignore = (existing, additions) => {
  if (additions.length === 0) return existing
  const hasComment = additions[0] !== TRIDENT_COMMENT
  if (hasComment) {
    const lines = existing.split(/\r?\n/)
    const index = lines.findIndex((line) => line.trim() === TRIDENT_COMMENT)
    lines.splice(index + 1, 0, ...additions)
    return lines.join('\n')
  }
  const block = `${additions.join('\n')}\n`
  if (existing === '') return block
  if (existing.endsWith('\n\n')) return `${existing}${block}`
  if (existing.endsWith('\n')) return `${existing}\n${block}`
  return `${existing}\n\n${block}`
}

const formatCommand = (argv) => argv.join(' ')

const outputTail = (output, count = 8) => {
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.slice(-count).join('\n')
}

const cannotResolveHead = async (error, project, files) => {
  if (!(error instanceof TridentError) || error.code !== 'internal') return false
  const unbornHead = /git rev-parse HEAD 失败：fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree/u.test(error.message)
  const missingRepository = /git rev-parse HEAD 失败：fatal: not a git repository(?:\s|$)/u.test(error.message)
  if (!unbornHead && !missingRepository) return false
  const gitMetadataExists = await exists(
    { stat: files.lstat ?? files.stat },
    path.join(project, '.git'),
  )
  return unbornHead ? gitMetadataExists : !gitMetadataExists
}

const printBaselineResult = (org, result, print) => {
  const commands = new Map(org.project.gate.commands.map((commandSpec) => [commandSpec.id, commandSpec]))
  for (const commandResult of result.commands) {
    const commandSpec = commands.get(commandResult.id)
    const commandText = commandSpec === undefined ? commandResult.id : formatCommand(commandSpec.argv)
    const exitText = commandResult.exitCode === null ? '无退出码' : `退出码 ${commandResult.exitCode}`
    print(`基线检查：${commandText} —— ${exitText}，${commandResult.timedOut ? '已超时' : '未超时'}。`)
  }

  const failedCommands = result.commands.filter((commandResult) => (
    commandResult.exitCode !== 0 || commandResult.timedOut
  ))
  const errorFindings = result.findings.filter((finding) => finding.severity === 'error')
  if (result.passed && errorFindings.length === 0) {
    print(result.commands.length === 0 ? '基线检查没有命令需要运行。' : '基线检查全部通过。')
    return
  }

  print('⚠ 基线检查发现起点失败：在修好以下错误（或将相应命令从 gate.commands 中去掉）之前，每个任务的闸门都会因此失败。')
  for (const commandResult of failedCommands) {
    const commandSpec = commands.get(commandResult.id)
    const commandText = commandSpec === undefined ? commandResult.id : formatCommand(commandSpec.argv)
    const tail = outputTail(commandResult.outputTail)
    print(`失败命令：${commandText}`)
    print(`输出最后几行：\n${tail === '' ? '（无输出）' : tail}`)
  }
  for (const finding of errorFindings) {
    const id = finding.id === null ? '' : ` [${finding.id}]`
    const location = finding.file === null
      ? ''
      : ` ${finding.file}${finding.line === null ? '' : `:${finding.line}`}`
    print(`错误项${id}${location}：${finding.message}`)
  }
  if (failedCommands.length === 0 && errorFindings.length === 0) {
    print('runGate 判定基线检查未通过。')
  }
}

/** Runs the generated gate against the project's current HEAD in a disposable worktree. */
export async function runBaselineCheck(options, dependencies = {}) {
  const makeWorktrees = dependencies.createWorktreeManager ?? createWorktreeManager
  const executeGate = dependencies.runGate ?? runGate
  const logger = dependencies.logger ?? createLogger('project:init')
  const print = dependencies.print ?? options.print ?? console.log
  const signal = dependencies.signal ?? options.signal
  const files = dependencies.files ?? defaultFiles
  const worktrees = makeWorktrees({ logger })
  let info = null
  try {
    let baseRef
    try {
      baseRef = await worktrees.head(options.project, signal)
    } catch (error) {
      if (!(await cannotResolveHead(error, options.project, files))) throw error
      print('无法执行基线检查：项目不是 Git 仓库或还没有提交，已跳过。')
      return null
    }

    const name = `init-check-${randomUUID().slice(0, 12)}`
    info = await worktrees.create({
      project: options.project,
      name,
      baseRef,
      setup: options.org.project.setup,
      signal,
    })
    const result = await executeGate({
      worktree: info.path,
      spec: options.org.project.gate,
      changedFiles: [],
      allowedFiles: [],
      logDir: path.join(info.path, '.trident', 'runs', name),
      logPrefix: 'baseline',
      signal,
    })
    printBaselineResult(options.org, result, print)
    return result
  } finally {
    try {
      if (info !== null) await worktrees.remove(info)
    } finally {
      await worktrees.dispose()
    }
  }
}

const printSummary = (plan, print) => {
  const labels = plan.detection.ecosystems.map((ecosystem) => ecosystem.label)
  print(labels.length === 0 ? '没有识别到已支持的项目类型。' : `识别到：${labels.join('、')}。`)
  for (const warning of plan.detection.warnings) print(`提示：${warning}`)
  if (plan.dryRun) {
    print('这是 dry-run，没有写入任何文件。')
  } else {
    const ignoreText = plan.gitignoreAdditions.length === 0 ? '.gitignore 无需修改' : '更新了 .gitignore'
    print(`已写入 ${ORG_FILE}，${ignoreText}。`)
  }
  if (plan.detection.commands.length === 0) {
    print('没有识别到构建或测试命令；闸门只检查文件范围、受保护文件和规则。')
    return
  }
  print(`闸门会运行：${plan.detection.commands.map((item) => formatCommand(item.argv)).join('；')}。`)
  if (!plan.detection.commands.some((item) => item.id.endsWith('-build'))) print('没有识别到构建命令。')
  if (!plan.detection.commands.some((item) => item.id.endsWith('-test'))) print('没有识别到测试命令。')
}

async function applyProjectInit(options, dependencies = {}) {
  const files = dependencies.files ?? defaultFiles
  const validateOrg = dependencies.parseOrg ?? parseOrg
  const print = dependencies.print ?? console.log
  const signal = dependencies.signal ?? options.signal
  checkAbort(signal)
  let project
  try {
    project = await files.realpath(options.projectDir)
    if (!(await files.stat(project)).isDirectory()) {
      throw new TridentError('bad_request', `项目路径不是目录：${options.projectDir}`)
    }
  } catch (error) {
    if (error instanceof TridentError) throw error
    throw new TridentError('bad_request', `项目目录不存在或无法读取：${options.projectDir}`)
  }

  const orgPath = path.join(project, ORG_FILE)
  const gitignorePath = path.join(project, GITIGNORE_FILE)
  if (await exists(files, orgPath) && !options.force) {
    throw new TridentError('conflict', `${ORG_FILE} 已存在；如果确定要覆盖，请加 --force。`)
  }

  const detection = await detectProject(project, { files, signal })
  const org = createOrgSpec(detection, { setupScript: dependencies.setupScript, full: options.full })
  const orgText = `${JSON.stringify(org, null, 2)}\n`
  const validation = validateOrg(orgText, KNOWN_AGENTS)
  if (validation.org === null || validation.problems.length > 0) {
    throw new TridentError('internal', `生成的 ${ORG_FILE} 没有通过校验：${validation.problems.join('；')}`)
  }

  if (options.full && !options.dryRun) {
    await confirmAntigravityRisk({
      home: dependencies.home,
      acknowledged: options.acknowledged,
      input: dependencies.input,
      print,
      signal,
    })
  }
  const gitignoreExists = await exists(files, gitignorePath)
  const existingGitignore = gitignoreExists ? await readText(files, gitignorePath, signal) : ''
  const gitignoreAdditions = calculateGitignoreLines(existingGitignore, detection.ignoredDirectories)
  const gitignoreText = renderGitignore(existingGitignore, gitignoreAdditions)
  const plan = {
    project,
    dryRun: options.dryRun ?? false,
    force: options.force ?? false,
    noCheck: options.noCheck ?? false,
    detection,
    org,
    orgText,
    gitignoreAdditions,
    gitignoreText,
  }

  checkAbort(signal)
  if (plan.dryRun) {
    print(`${ORG_FILE}：`)
    print(orgText.trimEnd())
    print(`${GITIGNORE_FILE} 要追加的行：`)
    print(gitignoreAdditions.length === 0 ? '（无）' : gitignoreAdditions.join('\n'))
  } else {
    try {
      await files.writeFile(orgPath, orgText, { encoding: 'utf8', signal, flag: options.force ? 'w' : 'wx' })
    } catch (error) {
      if (!options.force && error.code === 'EEXIST') {
        throw new TridentError('conflict', `${ORG_FILE} 已存在；如果确定要覆盖，请加 --force。`)
      }
      throw error
    }
    if (!gitignoreExists || gitignoreAdditions.length > 0) {
      await files.writeFile(gitignorePath, gitignoreText, { encoding: 'utf8', signal })
    }
  }
  printSummary(plan, print)
  if (!plan.dryRun && plan.noCheck) {
    print('已按 --no-check 跳过基线检查。')
    return plan
  }
  if (!plan.dryRun) {
    const baseline = await runBaselineCheck(
      { project, org, signal, print },
      {
        createWorktreeManager: dependencies.createWorktreeManager,
        runGate: dependencies.runGate,
        logger: dependencies.logger,
        files,
        signal,
        print,
      },
    )
    return { ...plan, baseline }
  }
  return plan
}

/** Plans, validates, and optionally writes a project's Trident configuration. */
export async function initProject(options, dependencies = {}) {
  try {
    return await applyProjectInit(options, dependencies)
  } catch (error) {
    if (error instanceof TridentError) throw error
    const signal = dependencies.signal ?? options.signal
    if (signal?.aborted) throw new TridentError('cancelled', '初始化已取消。')
    throw TridentError.from(error)
  }
}

/** Parses the project-init command line without touching the filesystem. */
export function parseCliArgs(argv) {
  const full = argv.includes('--full')
  const args = argv.filter((arg) => arg !== '--full' && arg !== RISK_FLAG)
  if (argv.length - args.length > Number(full) + Number(argv.includes(RISK_FLAG)) ||
      (argv.includes(RISK_FLAG) && !full)) {
    throw new TridentError('bad_request', '风险确认参数只能与 --full 一起使用，且参数不可重复。', { usage: true })
  }
  if ((!full && args.length === 0) || (!full && args[0].startsWith('--'))) {
    throw new TridentError('bad_request', '请指定项目目录。', { usage: true })
  }
  const hasProjectDir = args.length > 0 && !args[0].startsWith('--')
  const projectDir = hasProjectDir ? args[0] : '.'
  let dryRun = false
  let force = false
  let noCheck = false
  for (const arg of args.slice(hasProjectDir ? 1 : 0)) {
    if (arg === '--dry-run' && !dryRun) dryRun = true
    else if (arg === '--force' && !force) force = true
    else if (arg === '--no-check' && !noCheck) noCheck = true
    else throw new TridentError('bad_request', `不认识参数：${arg}`, { usage: true })
  }
  return { projectDir, dryRun, force, noCheck, ...(full ? { full, acknowledged: argv.includes(RISK_FLAG) } : {}) }
}

/** Runs the project-init CLI and returns its process exit code. */
export async function main(argv = process.argv.slice(2)) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await initProject({ ...parseCliArgs(argv), signal: controller.signal })
    return 0
  } catch (error) {
    const failure = error instanceof TridentError ? error : TridentError.from(error)
    console.error(failure.message)
    if (failure.detail?.usage) console.error(USAGE)
    return controller.signal.aborted ? 0 : 1
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
