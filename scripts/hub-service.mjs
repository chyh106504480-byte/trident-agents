#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { constants as fsConstants, statSync } from 'node:fs'
import { access, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PORT, TridentError } from '@trident/protocol'

import {
  antigravityLoginCommand, confirmAntigravityRisk, hasAntigravityLogin, prepareAntigravityLoginHome, RISK_FLAG,
} from './antigravity-risk.mjs'

const LABEL = 'com.trident.hub'
const COMMANDS = new Set(['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs'])
const USAGE = '用法：node scripts/hub-service.mjs <install|uninstall|start|stop|restart|status|logs> [--dry-run] [--force] [-f] [--full|--no-full] [--i-understand-antigravity-risk]'
/** Commands that stop or replace a running hub, and so interrupt whatever it is doing. */
const INTERRUPTING = new Set(['install', 'uninstall', 'stop', 'restart'])
const BUSY_TASK_STATUSES = ['preparing', 'implementing', 'gating', 'reviewing']
/** How long a running hub gets to say what it is doing before it is treated as busy. */
const BUSY_CHECK_TIMEOUT_MS = 5_000
/** The most `GET /api/tasks` returns in one page. */
const BUSY_TASK_LIMIT = 500

const scriptRepoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

/** Escapes a value for use as XML character data. */
export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function unescapeXml(value) {
  return String(value)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

/** Proxy variables the hub passes on to the agents it starts. */
export const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Keeps usable PATH entries in their original order so command precedence stays unchanged. */
export function sanitizePath(value, { isDirectory: directoryExists = isDirectory } = {}) {
  const directories = new Set()
  for (const path of (value ?? '').split(':')) {
    if (!isAbsolute(path) || path.endsWith('/node_modules/.bin') || path.includes('/@npmcli/run-script/lib/node-gyp-bin')) continue
    if (!directories.has(path) && directoryExists(path)) directories.add(path)
  }
  return [...directories].join(':') || '/usr/bin:/bin:/usr/sbin:/sbin'
}

/** Renders the launchd property list required by the service contract. */
export function renderPlist({ nodePath, repoRoot, home, env = {} }) {
  const entry = join(repoRoot, 'packages', 'server', 'dist', 'bin.js')
  const logPath = join(home, 'Library', 'Logs', 'Trident', 'hub.log')
  const environment = [
    ['PATH', env.PATH ?? ''],
    ...(env.TRIDENT_PORT !== undefined ? [['TRIDENT_PORT', env.TRIDENT_PORT]] : []),
    ...(env.TRIDENT_DATA_DIR !== undefined ? [['TRIDENT_DATA_DIR', env.TRIDENT_DATA_DIR]] : []),
    // The owner's opt-in to drive Antigravity travels with the service; absent means off.
    ...(env.TRIDENT_ANTIGRAVITY === '1' ? [['TRIDENT_ANTIGRAVITY', '1']] : []),
    // launchd starts the hub with none of the login shell's variables. On a machine that reaches
    // the internet through a local proxy, agents started without these wait for network
    // timeouts instead (dsh took 104 s to print its own config), so carry them over when set.
    // A proxy URL carrying credentials stays out: the plist is a readable file on disk.
    ...PROXY_VARIABLES.filter((name) => env[name] && !env[name].includes('@')).map((name) => [name, env[name]]),
  ]
  const environmentXml = environment
    .map(([name, value]) => `      <key>${escapeXml(name)}</key>\n      <string>${escapeXml(value)}</string>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(entry)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`
}

/** Reads the persisted environment variables from a generated service plist. */
export function parsePlistEnvironment(text) {
  const dict = /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/i.exec(text)?.[1]
  if (dict === undefined) return {}
  const environment = {}
  const pairs = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/gi
  let pair
  while ((pair = pairs.exec(dict)) !== null) {
    environment[unescapeXml(pair[1].trim())] = unescapeXml(pair[2])
  }
  return environment
}

/** Returns the launchctl argv sequence for a command and current service state. */
export function planCommands(command, { uid, plistPath, installed = false, loaded = false }) {
  const domain = `gui/${uid}`
  const target = `${domain}/${LABEL}`
  switch (command) {
    case 'install':
      return [
        ...((installed || loaded) ? [['bootout', target]] : []),
        ['bootstrap', domain, plistPath],
      ]
    case 'uninstall':
      return (installed || loaded) ? [['bootout', target]] : []
    case 'start':
      return [['kickstart', target]]
    case 'stop':
      return [['kill', 'SIGTERM', target]]
    case 'restart':
      return [['kickstart', '-k', target]]
    case 'status':
      return [['print', target]]
    default:
      return []
  }
}

/** Parses the state fields emitted by `launchctl print`. */
export function parseLaunchctlPrint(text) {
  const field = (name) => new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`, 'mi').exec(text)?.[1] ?? null
  const integer = (name) => {
    const value = field(name)
    return value !== null && /^-?\d+$/.test(value) ? Number(value) : null
  }
  return {
    state: field('state'),
    pid: integer('pid'),
    lastExitCode: field('last exit code') === '(never exited)' ? 'never' : integer('last exit code'),
  }
}

/** Formats the one-line status text and its process exit code. */
export function formatStatus({ installed, loaded, state = null, pid = null, lastExitCode = null, healthy = false }) {
  if (!installed) return { text: 'Trident hub：未安装', exitCode: 1 }
  if (!loaded) return { text: 'Trident hub：已安装，未加载', exitCode: 1 }

  const stateText = state === 'running'
    ? `运行中（pid ${pid ?? '未知'}）`
    : `已加载，${state ?? '未运行'}`
  const exitText = lastExitCode === 'never' ? '从未退出' : `最近退出码 ${lastExitCode ?? '未知'}`
  const healthText = healthy ? '健康' : '健康检查失败'
  return {
    text: `Trident hub：${stateText}，${exitText}，${healthText}`,
    exitCode: healthy ? 0 : 1,
  }
}

/** Returns at most the final `count` logical lines. */
export function tailLines(text, count = 100) {
  const trailingNewline = text.endsWith('\n')
  const lines = text.split(/\r?\n/)
  if (trailingNewline) lines.pop()
  const tail = lines.slice(-count).join('\n')
  return trailingNewline && tail ? `${tail}\n` : tail
}

/** Parses and validates the service command line. */
export function parseCliArgs(argv) {
  const command = argv[0]
  if (!COMMANDS.has(command)) {
    throw new TridentError('bad_request', '命令不正确。', { usage: true })
  }
  let dryRun = false
  let follow = false
  let force = false
  let full
  let acknowledged = false
  for (const arg of argv.slice(1)) {
    if (arg === '--dry-run' && !dryRun) dryRun = true
    else if (arg === '-f' && !follow) follow = true
    else if (arg === '--force' && !force) force = true
    else if ((arg === '--full' || arg === '--no-full') && full === undefined) full = arg === '--full'
    else if (arg === RISK_FLAG && !acknowledged) acknowledged = true
    else throw new TridentError('bad_request', `不认识参数：${arg}`, { usage: true })
  }
  if (dryRun && command !== 'install' && command !== 'uninstall') {
    throw new TridentError('bad_request', '--dry-run 只适用于 install 和 uninstall。', { usage: true })
  }
  if (follow && command !== 'logs') {
    throw new TridentError('bad_request', '-f 只适用于 logs。', { usage: true })
  }
  if (force && !INTERRUPTING.has(command)) {
    throw new TridentError('bad_request', '--force 只适用于 install、uninstall、stop 和 restart。', { usage: true })
  }
  if ((full !== undefined && command !== 'install') || (acknowledged && full !== true)) {
    throw new TridentError('bad_request', `--full 和 --no-full 只适用于 install，${RISK_FLAG} 只能与 --full 一起使用。`, { usage: true })
  }
  return { command, dryRun, follow, force, full, acknowledged }
}

function resolveDataDir(home, env) {
  if (env.TRIDENT_DATA_DIR) return env.TRIDENT_DATA_DIR
  return env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'trident') : join(home, '.trident')
}

function resolvePort(env) {
  const port = Number(env.TRIDENT_PORT ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TridentError('bad_request', `TRIDENT_PORT 必须是 0 到 65535 的整数，当前为 ${env.TRIDENT_PORT}。`)
  }
  return port
}

async function fileExists(files, path) {
  try {
    return await files.exists(path)
  } catch (error) {
    throw TridentError.from(error)
  }
}

async function inspectService(deps, paths) {
  const installed = await fileExists(deps.files, paths.plist)
  const result = await deps.launchctl(['print', paths.target], deps.signal)
  const loaded = result.code === 0
  return {
    installed,
    loaded,
    ...(loaded ? parseLaunchctlPrint(result.stdout) : { state: null, pid: null, lastExitCode: null }),
  }
}

function formatCommand(argv) {
  return `launchctl ${argv.map((value) => /[^A-Za-z0-9_./:-]/.test(value) ? JSON.stringify(value) : value).join(' ')}`
}

async function runCommands(deps, commands, { tolerateFirstFailure = false } = {}) {
  for (let index = 0; index < commands.length; index++) {
    const argv = commands[index]
    const result = await deps.launchctl(argv, deps.signal)
    if (result.code !== 0 && !(tolerateFirstFailure && index === 0)) {
      const detail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`
      throw new TridentError('adapter_failed', `${formatCommand(argv)} 失败：${detail}`)
    }
  }
}

async function readLog(files, logPath) {
  try {
    return await files.readFile(logPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw TridentError.from(error)
  }
}

async function readServicePlist(path, signal) {
  const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) {
      throw new TridentError('bad_request', `Hub 服务 plist 必须是普通文件：${path}。`)
    }
    return await file.readFile({ encoding: 'utf8', signal })
  } finally {
    await file.close()
  }
}

async function readInstalledEnvironment(deps, plistPath) {
  try {
    return parsePlistEnvironment(await deps.files.readPlist(plistPath, AbortSignal.any([deps.signal, AbortSignal.timeout(2_000)])))
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw TridentError.from(error)
  }
}

async function followLog(deps, logPath, initialText) {
  let offset = initialText?.length ?? 0
  while (!deps.signal.aborted) {
    try {
      await deps.clock.sleep(500, deps.signal)
    } catch (error) {
      if (deps.signal.aborted) return
      throw error
    }
    const text = await readLog(deps.files, logPath)
    if (text === null) continue
    if (text.length < offset) offset = 0
    if (text.length > offset) deps.write(text.slice(offset))
    offset = text.length
  }
}

function pathsFor(deps) {
  const plist = join(deps.home, 'Library', 'LaunchAgents', `${LABEL}.plist`)
  const logDir = join(deps.home, 'Library', 'Logs', 'Trident')
  return {
    plist,
    logDir,
    log: join(logDir, 'hub.log'),
    entry: join(deps.repoRoot, 'packages', 'server', 'dist', 'bin.js'),
    target: `gui/${deps.uid}/${LABEL}`,
  }
}

/** The hub's token, or null when there is no token file. Any other failure to read it throws. */
async function readHubToken(deps, installedEnvironment) {
  const dataDir = resolveDataDir(deps.home, installedEnvironment)
  try {
    return (await deps.files.readFile(join(dataDir, 'token'))).trim()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw TridentError.from(error)
    return null
  }
}

/**
 * Whether a loaded agent may have a live hub. It is only known to be idle when launchd shows no
 * process; a state this script does not recognise could still be a running hub, and guessing
 * "idle" there is how a guard gets bypassed.
 */
const mayHaveProcess = (state) =>
  state.loaded && (state.state === 'running' || (state.pid ?? 0) > 0 || state.state === null)

/**
 * Asks a running hub what it is in the middle of: tasks being worked on, sessions mid-turn and
 * pipeline runs that have not ended. Returns `{ busy }` with one line per item (empty when the
 * hub is idle or not listening at all), or `{ unknown }` when it did not answer properly — which
 * the caller must treat as busy, or a slow machine would slip past the guard exactly when it matters.
 */
export async function defaultBusyCheck(port, token, signal, timeoutMs = BUSY_CHECK_TIMEOUT_MS) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: requestSignal,
    })
    if (!response.ok) throw new Error(`${path} 返回 ${response.status}`)
    return response.json()
  }
  try {
    const taskQuery = BUSY_TASK_STATUSES.map((status) => `status=${status}`).join('&')
    const [tasks, sessions, runs] = await Promise.all([
      get(`/api/tasks?${taskQuery}&limit=${BUSY_TASK_LIMIT}`),
      get('/api/sessions?status=running'),
      get('/api/pipelines/runs'),
    ])
    const busy = [
      ...tasks.map((task) => `任务 ${task.id}「${task.title}」· ${task.status} · ${task.assignee}`),
      ...sessions.map((session) => `会话 ${session.id}「${session.title}」· 正在跑一轮 · ${session.agentId}`),
      ...runs
        .filter((run) => run.status === 'pending' || run.status === 'running')
        .map((run) => `流水线 ${run.id}（${run.pipelineId}）· ${run.status}`),
    ]
    return { busy }
  } catch (error) {
    // Nothing listens on the port: the hub is not running, so there is nothing to interrupt.
    if ((error?.cause?.code ?? error?.code) === 'ECONNREFUSED') return { busy: [] }
    return { unknown: true }
  }
}

/**
 * Refuses a command that would stop or replace a running hub while it has work in progress.
 * Returns the exit code to stop with, or null to carry on. `--force` carries on after saying
 * what it is about to interrupt.
 */
async function guardAgainstInterruption(deps, options, state, paths) {
  if (!INTERRUPTING.has(options.command) || options.dryRun) return null
  // launchd shows no process, so nothing can be interrupted.
  if (!mayHaveProcess(state)) return null
  const installedEnvironment = await readInstalledEnvironment(deps, paths.plist)

  let result
  let reason = null
  let token = null
  try {
    token = await readHubToken(deps, installedEnvironment)
  } catch (error) {
    // A token that cannot be read is no reason to refuse `--force` too: say so and let it decide.
    reason = `读不了令牌文件（${error.message}），无法确认有没有任务在跑。`
  }
  if (reason === null && token === null) return null // no token file: this hub has never run here
  if (reason === null && token === '') reason = '令牌文件是空的，无法确认有没有任务在跑。'
  if (reason === null) {
    const port = resolvePort(installedEnvironment)
    result = port === 0 ? { unknown: true } : await deps.busyCheck(port, token, deps.signal)
    if (result.unknown) reason = 'hub 没有在 5 秒内正常回答，无法确认有没有任务在跑。'
  }
  const items = result?.busy ?? []
  if (reason === null && items.length === 0) return null

  const header = options.force ? '警告：下面这些会被打断：' : `Trident hub 正在工作，没有执行 ${options.command}：`
  deps.printError(header)
  if (reason !== null) deps.printError(`  ${reason}`)
  for (const item of items) deps.printError(`  ${item}`)
  if (options.force) return null
  deps.printError(reason !== null
    ? '如果 hub 本来就卡住了，确定要继续才加 --force。'
    : '等它们结束后再重试；确定要打断它们才加 --force。')
  return 1
}

async function runHubServiceInner(argv, overrides = {}) {
  const defaults = createDefaultDependencies()
  const deps = { ...defaults, ...overrides }
  deps.files = { ...defaults.files, ...(overrides.files ?? {}) }
  deps.clock = { ...defaults.clock, ...(overrides.clock ?? {}) }
  if (overrides.write === undefined && overrides.print !== undefined) deps.write = overrides.print
  const options = parseCliArgs(argv)
  if (deps.platform !== 'darwin') {
    deps.printError('Trident hub 服务目前只支持 macOS。')
    return 1
  }

  const paths = pathsFor(deps)
  if (options.command === 'install' && !await fileExists(deps.files, paths.entry)) {
    throw new TridentError('bad_request', `未找到 ${paths.entry}。请先运行 npm run build。`)
  }
  // Risk confirmation can take minutes. Inspect and guard the service after it finishes.
  let confirmed = false
  const fullFromEnv = options.command === 'install' && options.full === undefined && deps.env.TRIDENT_ANTIGRAVITY === '1'
  if (!options.dryRun && (options.full || fullFromEnv)) {
    const installedEnvironment = await readInstalledEnvironment(deps, paths.plist)
    if (options.full || installedEnvironment.TRIDENT_ANTIGRAVITY !== '1') {
      try {
        await confirmAntigravityRisk({
          home: deps.home,
          acknowledged: options.acknowledged,
          input: deps.input,
          output: deps.output,
          print: deps.print,
          signal: deps.signal,
        })
      } catch (error) {
        if (error instanceof TridentError && error.code === 'bad_request') {
          throw new TridentError(error.code, `${error.message} 请运行 npm run hub -- install --full ${RISK_FLAG}。`)
        }
        throw error
      }
      await prepareAntigravityLoginHome(deps.home)
      if (!await hasAntigravityLogin(deps.home)) {
        throw new TridentError('agent_unavailable', [
          'Antigravity 专用 HOME 尚未登录。请在终端运行：',
          antigravityLoginCommand(deps.home),
          '用 Google 账号登录后退出，再运行 npm run hub -- install --full。',
        ].join('\n'))
      }
      confirmed = true
    }
  }
  const plist = renderPlist(deps)
  const state = await inspectService(deps, paths)
  const plan = planCommands(options.command, {
    uid: deps.uid,
    plistPath: paths.plist,
    installed: state.installed,
    loaded: state.loaded,
  })

  if (options.command === 'install') {
    const port = resolvePort(deps.env)
    const agentRunning = state.loaded && state.state === 'running'
    const installedEnvironment = state.installed
      ? await readInstalledEnvironment(deps, paths.plist)
      : {}
    const alreadyEnabled = installedEnvironment.TRIDENT_ANTIGRAVITY === '1'
    if (fullFromEnv && !options.dryRun && !confirmed && !alreadyEnabled) {
      throw new TridentError('conflict', '安装期间 agy 开关已被关闭。请重新运行 npm run hub -- install --full 确认后启用。')
    }
    const enabled = options.full ?? (confirmed || (options.dryRun && fullFromEnv) || alreadyEnabled)
    const env = { ...deps.env, PATH: sanitizePath(deps.env.PATH) }
    if (enabled) env.TRIDENT_ANTIGRAVITY = '1'
    else delete env.TRIDENT_ANTIGRAVITY
    const plist = renderPlist({ ...deps, env })
    const runningAgentOwnsPort = agentRunning && resolvePort(installedEnvironment) === port
    if (!runningAgentOwnsPort && port > 0 && await deps.probePort(port, deps.signal)) {
      throw new TridentError('bad_request', `端口 ${port} 已有其他服务响应。请先停止占用该端口的服务；如果是手动启动的 hub，请先停止它。`)
    }
    const blocked = await guardAgainstInterruption(deps, options, state, paths)
    if (blocked !== null) return blocked
    if (options.dryRun) {
      if (plan[0]?.[0] === 'bootout') deps.print(`[dry-run] ${formatCommand(plan[0])}`)
      deps.print(`[dry-run] 创建目录 ${paths.logDir}`)
      deps.print(`将写入 ${paths.plist}：\n${plist}`)
      for (const command of plan[0]?.[0] === 'bootout' ? plan.slice(1) : plan) {
        deps.print(`[dry-run] ${formatCommand(command)}`)
      }
      deps.print('[dry-run] 未做任何修改。')
      return 0
    }
    if (plan[0]?.[0] === 'bootout') {
      await runCommands(deps, [plan[0]], { tolerateFirstFailure: !state.loaded })
    }
    await deps.files.mkdir(paths.logDir)
    await deps.files.mkdir(dirname(paths.plist))
    await deps.files.writeFile(paths.plist, plist)
    await runCommands(deps, plan[0]?.[0] === 'bootout' ? plan.slice(1) : plan)
    deps.print('Trident hub 服务已安装并加载。')
    return 0
  }

  if (options.command === 'uninstall') {
    const blocked = await guardAgainstInterruption(deps, options, state, paths)
    if (blocked !== null) return blocked
    if (options.dryRun) {
      deps.print(`当前服务 plist：\n${plist}`)
      for (const command of plan) deps.print(`[dry-run] ${formatCommand(command)}`)
      deps.print(`[dry-run] 删除 ${paths.plist}`)
      deps.print('[dry-run] 未做任何修改。')
      return 0
    }
    await runCommands(deps, plan, { tolerateFirstFailure: !state.loaded })
    await deps.files.unlink(paths.plist)
    deps.print('Trident hub 服务已卸载；日志和数据已保留。')
    return 0
  }

  if (options.command === 'status') {
    let healthy = false
    if (state.loaded && state.state === 'running') {
      const installedEnvironment = await readInstalledEnvironment(deps, paths.plist)
      const token = (await readHubToken(deps, installedEnvironment)) ?? ''
      healthy = token !== '' && await deps.healthCheck(resolvePort(installedEnvironment), token, deps.signal)
    }
    const status = formatStatus({ ...state, healthy })
    deps.print(status.text)
    return status.exitCode
  }

  if (options.command === 'logs') {
    const text = await readLog(deps.files, paths.log)
    if (text === null) deps.print(`暂无日志：${paths.log}`)
    else deps.write(tailLines(text))
    if (options.follow) await followLog(deps, paths.log, text)
    return 0
  }

  const blocked = await guardAgainstInterruption(deps, options, state, paths)
  if (blocked !== null) return blocked
  await runCommands(deps, plan)
  const messages = {
    start: 'Trident hub 已启动。',
    stop: 'Trident hub 已停止。',
    restart: 'Trident hub 已重启。',
  }
  deps.print(messages[options.command])
  return 0
}

/** Runs one hub service command using injected system capabilities. */
export async function runHubService(argv, overrides = {}) {
  try {
    return await runHubServiceInner(argv, overrides)
  } catch (error) {
    throw TridentError.from(error)
  }
}

function defaultLaunchctl(argv, signal) {
  return new Promise((resolvePromise) => {
    execFile('launchctl', argv, { encoding: 'utf8', timeout: 10_000, signal }, (error, stdout, stderr) => {
      resolvePromise({
        code: typeof error?.code === 'number' ? error.code : (error ? 1 : 0),
        stdout: stdout ?? '',
        stderr: stderr ?? error?.message ?? '',
      })
    })
  })
}

function defaultProbePort(port, signal) {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false
    let timer
    const onAbort = () => finish(false)
    const finish = (answer) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.destroy()
      resolvePromise(answer)
    }
    timer = setTimeout(() => finish(false), 2_000)
    timer.unref()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    if (signal.aborted) finish(false)
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Checks the lightweight hub endpoint, falling back for older hub versions. */
export async function defaultHealthCheck(port, token, signal) {
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2_500)])
    let response = await fetch(`http://127.0.0.1:${port}/api/ping`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: requestSignal,
    })
    if (response.status === 404) {
      response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: requestSignal,
      })
    }
    if (!response.ok) return false
    const body = await response.json().catch(() => null)
    return body?.ok === true
  } catch {
    return false
  }
}

/** Creates the real system capabilities used by the command-line entry point. */
export function createDefaultDependencies() {
  const controller = new AbortController()
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    home: homedir(),
    repoRoot: scriptRepoRoot,
    env: process.env,
    nodePath: process.execPath,
    signal: controller.signal,
    launchctl: defaultLaunchctl,
    files: {
      exists: async (path) => access(path, fsConstants.F_OK).then(
        () => true,
        (error) => {
          if (error?.code === 'ENOENT') return false
          throw error
        },
      ),
      mkdir: (path) => mkdir(path, { recursive: true }),
      readFile: (path) => readFile(path, 'utf8'),
      readPlist: readServicePlist,
      writeFile: (path, body) => writeFile(path, body, 'utf8'),
      unlink: (path) => unlink(path).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      }),
    },
    probePort: defaultProbePort,
    healthCheck: defaultHealthCheck,
    busyCheck: defaultBusyCheck,
    clock: {
      now: () => Date.now(),
      sleep: (ms, signal) => delay(ms, undefined, { signal }),
    },
    print: (text) => console.log(text),
    printError: (text) => console.error(text),
    write: (text) => process.stdout.write(text),
  }
}

/** Runs the CLI and converts expected failures into concise Chinese output. */
export async function main(argv = process.argv.slice(2)) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    return await runHubService(argv, { signal: controller.signal })
  } catch (error) {
    const failure = TridentError.from(error)
    console.error(failure.message)
    if (failure.detail?.usage) console.error(USAGE)
    return controller.signal.aborted ? 0 : 1
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
