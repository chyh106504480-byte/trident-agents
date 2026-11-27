import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { constants, type WriteStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { TridentError } from '@trident/protocol'
import type {
  GateCommand,
  GateCommandResult,
  GateFinding,
  GateResult,
  GateSpec,
} from '@trident/protocol'
import { sandboxDeniedDirectories } from './sandbox-policy.js'
import { matchGlob } from './glob.js'
import { awaitGroupExit, signalTree, whenGroupGone } from './process-tree.js'

const OUTPUT_TAIL_LINES = 40
const OUTPUT_TAIL_BYTES = 8 * 1024
const MAX_OUTPUT_TEXT_CHARS = 8 * 1024 * 1024
const CLOSE_GRACE_MS = 2_000
const EXIT_CHILD_GRACE_MS = 5_000

/** Options for one complete gate run over an existing task worktree. */
export type GateRunOptions = {
  /** Absolute worktree path; commands run here and rules read files from here. */
  worktree: string
  spec: GateSpec
  changedFiles: readonly string[]
  /** The task's `files`. */
  allowedFiles: readonly string[]
  /** Directory for the full command logs. */
  logDir: string
  /** Log names are `<logPrefix>-<commandId>.log`. */
  logPrefix: string
  /** Turns a command's argv into its sandboxed argv; defaults to `codexSandboxArgv`. */
  sandbox?: (argv: readonly string[]) => string[]
  signal?: AbortSignal
}

type CommandExecution = {
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  output: string
  spawnError: (Error & { code?: unknown }) | null
  sandboxProgram: string | null
  log: string | null
  logWarning: string | null
  processGroupId: number | null
  groupSurvived: boolean
  exitedBeforeTimeout: boolean
  directExitCode: number | null
  cleanedChildren: boolean
}

type CommandLog = {
  path: string
  stream: WriteStream | null
  closed: Promise<void> | null
  error: string | null
  onFailure: (() => void) | null
}

const cancelled = (): TridentError => new TridentError('cancelled', '闸门检查已取消。')

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw cancelled()
}

const normaliseLines = (output: string): string[] => {
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const byteLimitedTail = (output: string): string => {
  let tail = normaliseLines(output).slice(-OUTPUT_TAIL_LINES).join('\n')
  if (Buffer.byteLength(tail) <= OUTPUT_TAIL_BYTES) return tail
  const bytes = Buffer.from(tail)
  let start = bytes.byteLength - OUTPUT_TAIL_BYTES
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1
  return bytes.subarray(start).toString('utf8')
}

const createBoundedText = (): { append(text: string): void; value(): string } => {
  const chunks: string[] = []
  let head = 0
  let headOffset = 0
  let length = 0
  let droppingPartialLine = false

  const compact = (): void => {
    if (head < 1_024 || head * 2 < chunks.length) return
    chunks.splice(0, head)
    head = 0
  }

  const drop = (count: number): string | null => {
    let remaining = count
    let last: string | null = null
    while (remaining > 0 && head < chunks.length) {
      const available = chunks[head].length - headOffset
      const take = Math.min(available, remaining)
      last = chunks[head][headOffset + take - 1] ?? last
      headOffset += take
      length -= take
      remaining -= take
      if (headOffset === chunks[head].length) {
        head += 1
        headOffset = 0
      }
    }
    compact()
    return last
  }

  const dropPartialLine = (): void => {
    for (let index = head; index < chunks.length; index += 1) {
      const offset = index === head ? headOffset : 0
      const newline = chunks[index].indexOf('\n', offset)
      if (newline < 0) continue
      let count = newline - offset + 1
      for (let prior = head; prior < index; prior += 1) {
        count += chunks[prior].length - (prior === head ? headOffset : 0)
      }
      drop(count)
      droppingPartialLine = false
      return
    }
    drop(length)
    droppingPartialLine = true
  }

  return {
    append(text) {
      if (text.length === 0) return
      if (droppingPartialLine) {
        const newline = text.indexOf('\n')
        if (newline < 0) return
        text = text.slice(newline + 1)
        droppingPartialLine = false
        if (text.length === 0) return
      }
      chunks.push(text)
      length += text.length
      if (length <= MAX_OUTPUT_TEXT_CHARS) return
      const lastDropped = drop(length - MAX_OUTPUT_TEXT_CHARS)
      if (lastDropped !== '\n') dropPartialLine()
    },
    value() {
      if (head >= chunks.length) return ''
      return [chunks[head].slice(headOffset), ...chunks.slice(head + 1)].join('')
    },
  }
}

const commandLogWarning = (commandId: string, message: string): string =>
  `无法写入命令 ${commandId} 的完整日志：${message}`

const prepareCommandLog = async (commandId: string, opts: GateRunOptions): Promise<CommandLog> => {
  const path = join(opts.logDir, `${opts.logPrefix}-${commandId}.log`)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    await mkdir(opts.logDir, { recursive: true })
    handle = await open(path, 'w')
    const stream = handle.createWriteStream({ autoClose: true })
    const log: CommandLog = {
      path,
      stream,
      closed: null,
      error: null,
      onFailure: null,
    }
    stream.on('error', (error) => {
      if (log.error === null) log.error = error.message
      log.onFailure?.()
      if (!stream.destroyed) stream.destroy()
    })
    log.closed = new Promise<void>((resolve) => stream.once('close', () => resolve()))
    return log
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    return {
      path,
      stream: null,
      closed: null,
      error: error instanceof Error ? error.message : String(error),
      onFailure: null,
    }
  }
}

const closeCommandLog = async (
  commandId: string,
  log: CommandLog,
): Promise<{ log: string | null; warning: string | null }> => {
  if (log.stream !== null) {
    if (!log.stream.destroyed) log.stream.end()
    await log.closed
  }
  return {
    log: log.error === null ? log.path : null,
    warning: log.error === null ? null : commandLogWarning(commandId, log.error),
  }
}

const awaitCloseGrace = async (child: ChildProcess, closed: Promise<void>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const didClose = await Promise.race([
    closed.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), CLOSE_GRACE_MS)
      timer.unref?.()
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (!didClose) {
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

const processGroupMembers = (groupId: number | null): Promise<string> => {
  if (groupId === null) return Promise.resolve('没能列出')
  return new Promise((resolve) => {
    try {
      execFile(
        '/bin/ps',
        ['-A', '-o', 'pid=,pgid='],
        { encoding: 'utf8', timeout: 5_000 },
        (error, stdout) => {
          if (error) {
            resolve('没能列出')
            return
          }
          const pids = stdout
            .split(/\r?\n/u)
            .map((line) => {
              const fields = line.trim().split(/\s+/u)
              const pid = Number(fields[0])
              const pgid = Number(fields[1])
              return pgid === groupId && Number.isSafeInteger(pid) ? pid : null
            })
            .filter((pid): pid is number => pid !== null)
            .map(String)
          resolve(pids.length > 0 ? pids.join(', ') : '没能列出')
        },
      )
    } catch {
      resolve('没能列出')
    }
  })
}

const gateEnvironment = (): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM']) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

const gateProfile = 'trident_gate'

const canonicalIfPresent = async (path: string): Promise<string> => {
  try { return await realpath(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return path
  }
}

// Git's worktree indirections are small regular files. Never wait on a FIFO or
// copy the contents of an invalid pointer into a finding returned to a worker.
const gitPointer = async (path: string, signal?: AbortSignal): Promise<string | null> => {
  throwIfAborted(signal)
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (info === null || info.isDirectory()) return null
  const invalid = () => new TridentError('bad_request', '闸门无法解析 Git 元数据路径。')
  if (!info.isFile()) throw invalid()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const maxBytes = 8192
    const opened = await file.stat()
    if (!opened.isFile() || opened.size === 0 || opened.size > maxBytes) throw invalid()
    const data = Buffer.alloc(opened.size)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    if (bytesRead !== data.length) throw invalid()
    return data.toString('utf8').replace(/\r?\n$/u, '')
  } finally { await file.close() }
}

const gateFilesystem = async (worktree: string, home: string, privateHome: string, signal?: AbortSignal): Promise<string[]> => {
  const cwd = await realpath(worktree)
  const sensitive = sandboxDeniedDirectories(home)
  const credentialRoots = await Promise.all(sensitive.map(canonicalIfPresent))
  const denied = new Set([...sensitive, ...sandboxDeniedDirectories(), ...credentialRoots, privateHome])
  const protectedPath = (path: string): boolean =>
    [...denied].some((root) => path === root || path.startsWith(root + sep))
  if (protectedPath(cwd)) throw new TridentError('forbidden', '闸门工作目录位于凭据目录内。')

  const readOnly = new Set<string>()
  const protect = async (path: string): Promise<string | null> => {
    const canonical = await canonicalIfPresent(path)
    // A more specific read rule could reopen a credential subtree behind a symlink.
    if (protectedPath(path) || protectedPath(canonical)) {
      denied.add(path)
      return null
    }
    readOnly.add(path)
    readOnly.add(canonical)
    return canonical
  }
  const protectGitDirectory = async (base: string, pointer: string): Promise<string | null> => {
    // A pointer is worker-controlled. Only render an existing directory as a literal
    // policy key, and keep malformed pointer text out of configuration diagnostics.
    try {
      const dir = await realpath(resolve(base, pointer))
      if (pointer && !/[*?\[\]{}]/u.test(dir) && (await lstat(dir)).isDirectory()) return await protect(dir)
    } catch {
      // The finding below intentionally contains no filesystem error or path.
    }
    throw new TridentError('bad_request', '闸门无法解析 Git 元数据目录。')
  }
  let gitDir = await protect(join(cwd, '.git'))
  if (gitDir !== null) {
    const pointer = await gitPointer(gitDir, signal)
    if (pointer !== null) {
      if (!pointer.startsWith('gitdir: ')) throw new TridentError('bad_request', '闸门无法解析 worktree 的 .git 指针。')
      gitDir = await protectGitDirectory(cwd, pointer.slice(8))
    }
  }
  if (gitDir !== null) {
    const common = await gitPointer(join(gitDir, 'commondir'), signal)
    if (common !== null) await protectGitDirectory(gitDir, common)
  }
  for (const name of ['.codex', '.agents', '.aws']) await protect(join(cwd, name))

  // As in agy's profiles, start from :read-only. Codex filesystem rules admit
  // explicit write roots and more specific read-only exceptions inside them.
  // Metadata symlinks can resolve to an existing policy key. Keep the strictest permission.
  const permissions = new Map<string, string>([[':tmpdir', 'write'], [':slash_tmp', 'write'], [cwd, 'write']])
  for (const path of readOnly) permissions.set(path, 'read')
  for (const path of denied) permissions.set(path, 'deny')
  return [...permissions].map(([path, permission]) => `${JSON.stringify(path)} = "${permission}"`)
}

/** Selects the gate profile in the launcher's private CODEX_HOME and resets the command environment. */
export function codexSandboxArgv(argv: readonly string[]): string[] {
  // Codex may augment PATH and set variables of its own while starting the sandbox.
  const assignments = Object.entries(gateEnvironment()).map(([key, value]) => `${key}=${value}`)
  return ['codex', 'sandbox', '-P', gateProfile, '--', '/usr/bin/env', '-i', ...assignments, ...argv]
}

/** Re-export the shared project-relative glob matcher. */
export { matchGlob } from './glob.js'

/** Reports protected changed paths unless the task names the path exactly. */
export function checkProtected(
  changed: readonly string[],
  protectedFiles: readonly string[],
  allowed: readonly string[],
): GateFinding[] {
  const exactAllowed = new Set(allowed)
  return changed
    .filter((file) => !exactAllowed.has(file) && protectedFiles.some((glob) => matchGlob(glob, file)))
    .map((file) => ({
      source: 'protected',
      severity: 'error',
      id: null,
      file,
      line: null,
      message: `受保护文件 ${file} 不能修改；只有任务在 files 中逐字点名该路径时才允许修改。`,
    }))
}

/** Reports changed paths outside every task file glob. */
export function checkScope(changed: readonly string[], allowed: readonly string[]): GateFinding[] {
  return changed
    .filter((file) => !allowed.some((glob) => matchGlob(glob, file)))
    .map((file) => ({
      source: 'scope',
      severity: 'error',
      id: null,
      file,
      line: null,
      message: `文件 ${file} 不在任务允许修改的 files 范围内。`,
    }))
}

/** Runs configured line rules over included, non-excluded changed text files. */
export function checkRules(
  files: readonly { path: string; text: string }[],
  spec: GateSpec,
): GateFinding[] {
  const findings: GateFinding[] = []
  const compiled = spec.rules.map((rule) => {
    try {
      return { rule, pattern: new RegExp(rule.pattern, 'u') }
    } catch (error) {
      findings.push({
        source: 'rule',
        severity: 'error',
        id: rule.id,
        file: null,
        line: null,
        message: `规则 ${rule.id} 的正则表达式无效：${error instanceof Error ? error.message : String(error)}`,
      })
      return { rule, pattern: null }
    }
  })

  for (const file of files) {
    if (!spec.include.some((glob) => matchGlob(glob, file.path))) continue
    const lines = file.text.replace(/\r\n/g, '\n').split('\n')
    for (const { rule, pattern } of compiled) {
      if (pattern === null) continue
      if (rule.exclude?.some((glob) => matchGlob(glob, file.path))) continue
      for (let index = 0; index < lines.length; index += 1) {
        if (!pattern.test(lines[index])) continue
        findings.push({
          source: 'rule',
          severity: rule.severity,
          id: rule.id,
          file: file.path,
          line: index + 1,
          message: rule.message,
        })
      }
    }
  }
  return findings
}

/** Converts one command failure into parsed diagnostics or an actionable output tail. */
export function commandFindings(
  commandId: string,
  output: string,
  exitCode: number | null,
  timedOut: boolean,
  errorPattern?: string,
): GateFinding[] {
  if (!timedOut && exitCode === 0) return []
  if (timedOut) {
    return [{
      source: 'command',
      severity: 'error',
      id: commandId,
      file: null,
      line: null,
      message: `命令 ${commandId} 执行超时，进程组已终止。`,
    }]
  }

  if (errorPattern !== undefined) {
    try {
      const pattern = new RegExp(errorPattern, 'mu')
      const findings: GateFinding[] = []
      const seen = new Set<string>()
      for (const outputLine of normaliseLines(output)) {
        const match = pattern.exec(outputLine)
        if (match === null) continue
        const file = match.groups?.file?.trim() || null
        const parsedLine = Number(match.groups?.line)
        const line = Number.isSafeInteger(parsedLine) && parsedLine > 0 ? parsedLine : null
        const detail = match.groups?.msg?.trim() || match[0].trim()
        const code = match.groups?.code?.trim()
        const message = code ? `${code}: ${detail}` : detail
        const key = `${file ?? ''}\0${line ?? ''}\0${message}`
        if (seen.has(key)) continue
        seen.add(key)
        findings.push({
          source: 'command',
          severity: 'error',
          id: commandId,
          file,
          line,
          message,
        })
      }
      if (findings.length > 0) return findings
    } catch {
      // Organisation loading validates patterns; the output tail remains useful if that invariant breaks.
    }
  }

  const tail = byteLimitedTail(output)
  const reason = exitCode === null ? '无法取得退出码' : `退出码 ${exitCode}`
  return [{
    source: 'command',
    severity: 'error',
    id: commandId,
    file: null,
    line: null,
    message: tail.length > 0
      ? `命令 ${commandId} 失败（${reason}）：\n${tail}`
      : `命令 ${commandId} 失败（${reason}），且没有输出。`,
  }]
}

const executeCommand = async (
  command: GateCommand,
  opts: GateRunOptions,
): Promise<CommandExecution> => {
  const startedAt = Date.now()
  const commandLog = await prepareCommandLog(command.id, opts)
  const finishWithoutChild = async (
    patch: Pick<CommandExecution, 'cancelled' | 'spawnError' | 'sandboxProgram'>,
  ): Promise<CommandExecution> => {
    const logResult = await closeCommandLog(command.id, commandLog)
    return {
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      output: '',
      processGroupId: null,
      groupSurvived: false,
      exitedBeforeTimeout: false,
      directExitCode: null,
      cleanedChildren: false,
      log: logResult.log,
      logWarning: logResult.warning,
      ...patch,
    }
  }

  if (opts.signal?.aborted) {
    return finishWithoutChild({ cancelled: true, spawnError: null, sandboxProgram: null })
  }

  const env = gateEnvironment()
  let sandboxProgram: string | null = null
  const launch = (argv: string[]): Promise<CommandExecution> => {
    throwIfAborted(opts.signal)
    if (!argv[0]) throw new TridentError('bad_request', '命令 argv 不能为空。')
    sandboxProgram = command.sandbox === false ? null : argv[0]
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.worktree,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return superviseCommand(child, command, opts, commandLog, sandboxProgram, startedAt)
  }

  try {
    if (!command.argv[0]) throw new TridentError('bad_request', '命令 argv 不能为空。')
    if (command.sandbox === false) return await launch(command.argv)
    if (opts.sandbox && opts.sandbox !== codexSandboxArgv) return await launch(opts.sandbox(command.argv))

    // Other gate processes can write to TMPDIR. All gate and agy profiles deny ~/.trident.
    const argv = codexSandboxArgv(command.argv)
    const home = await realpath(homedir())
    const state = join(home, '.trident')
    await mkdir(state, { recursive: true, mode: 0o700 })
    if (!(await lstat(state)).isDirectory() || await realpath(state) !== state) {
      throw new TridentError('forbidden', '闸门的私有配置父目录必须是真实目录。')
    }
    const privateHome = await mkdtemp(join(state, 'gate-codex-'))
    try {
      const canonical = await realpath(privateHome)
      if (privateHome !== canonical) throw new TridentError('forbidden', '闸门的私有配置目录已改变。')
      await chmod(canonical, 0o700)
      const profile = [
        `[permissions.${gateProfile}]`, 'extends = ":read-only"',
        `[permissions.${gateProfile}.network]`, 'enabled = false',
        `[permissions.${gateProfile}.filesystem]`,
        ...await gateFilesystem(opts.worktree, home, canonical, opts.signal),
        '',
      ].join('\n')
      await writeFile(join(privateHome, 'config.toml'), profile, { flag: 'wx', mode: 0o600, signal: opts.signal })
      env.CODEX_HOME = privateHome
      return await launch(argv)
    } finally {
      await rm(privateHome, { recursive: true, force: true, maxRetries: 3 })
    }
  } catch (error) {
    return finishWithoutChild({
      cancelled: opts.signal?.aborted === true,
      spawnError: error instanceof Error ? error : TridentError.from(error),
      sandboxProgram,
    })
  }
}

const superviseCommand = async (
  child: ChildProcess,
  command: GateCommand,
  opts: GateRunOptions,
  commandLog: CommandLog,
  sandboxProgram: string | null,
  startedAt: number,
): Promise<CommandExecution> => {
  const processGroupId = child.pid ?? null
  const outputText = createBoundedText()
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')
  const pausedSources = new Set<Readable>()
  let waitingForDrain = false
  let outputFinalized = false
  let spawnError: (Error & { code?: unknown }) | null = null
  let directExited = false
  let directExitCode: number | null = null

  const resumePausedSources = (): void => {
    waitingForDrain = false
    for (const source of pausedSources) source.resume()
    pausedSources.clear()
  }
  commandLog.onFailure = resumePausedSources

  const writeChunk = (source: Readable, decoder: StringDecoder, chunk: Buffer | string): void => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    outputText.append(decoder.write(bytes))
    const stream = commandLog.stream
    if (stream === null || commandLog.error !== null || stream.destroyed) return
    try {
      if (stream.write(bytes)) return
      source.pause()
      pausedSources.add(source)
      if (!waitingForDrain) {
        waitingForDrain = true
        stream.once('drain', resumePausedSources)
      }
    } catch (error) {
      if (commandLog.error === null) {
        commandLog.error = error instanceof Error ? error.message : String(error)
      }
      commandLog.onFailure?.()
      if (!stream.destroyed) stream.destroy()
    }
  }

  if (child.stdout !== null) {
    child.stdout.on('data', (chunk: Buffer | string) => writeChunk(child.stdout!, stdoutDecoder, chunk))
  }
  if (child.stderr !== null) {
    child.stderr.on('data', (chunk: Buffer | string) => writeChunk(child.stderr!, stderrDecoder, chunk))
  }
  let resolveDirectExit: (code: number | null) => void = () => {}
  const directExit = new Promise<number | null>((resolve) => { resolveDirectExit = resolve })
  let directSettled = false
  child.on('error', (error) => {
    spawnError = error
    if (!directSettled) {
      directSettled = true
      resolveDirectExit(null)
    }
  })
  child.once('exit', (code) => {
    directExited = true
    directExitCode = code
    if (!directSettled) {
      directSettled = true
      resolveDirectExit(code)
    }
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const deadline = startedAt + command.timeoutMs

  const finalizeOutputAndLog = async (): Promise<{
    output: string
    log: string | null
    logWarning: string | null
  }> => {
    if (!outputFinalized) {
      outputFinalized = true
      outputText.append(stdoutDecoder.end())
      outputText.append(stderrDecoder.end())
    }
    resumePausedSources()
    const logResult = await closeCommandLog(command.id, commandLog)
    return { output: outputText.value(), log: logResult.log, logWarning: logResult.warning }
  }

  type Outcome =
    | { kind: 'completed'; exitCode: number | null; cleanedChildren: boolean; groupSurvived: boolean }
    | { kind: 'timeout'; exitedBeforeTimeout: boolean; exitCode: number | null }
    | { kind: 'cancelled' }

  const completed = directExit.then(async (exitCode): Promise<Outcome> => {
    const remaining = Math.max(0, deadline - Date.now())
    const groupGone = await whenGroupGone(child, Math.min(EXIT_CHILD_GRACE_MS, remaining))
    if (groupGone) {
      await awaitCloseGrace(child, closed)
      return { kind: 'completed', exitCode, cleanedChildren: false, groupSurvived: false }
    }
    // The command's own deadline wins over the child-cleanup grace period.
    if (Date.now() >= deadline) {
      return { kind: 'timeout', exitedBeforeTimeout: true, exitCode }
    }
    signalTree(child, 'SIGTERM')
    const groupExit = await awaitGroupExit(child)
    await awaitCloseGrace(child, closed)
    return {
      kind: 'completed',
      exitCode,
      cleanedChildren: groupExit !== 'survived',
      groupSurvived: groupExit === 'survived',
    }
  })
  let resolveTimeout: (outcome: Outcome) => void = () => {}
  const timeout = new Promise<Outcome>((resolve) => { resolveTimeout = resolve })
  const timer = setTimeout(
    () => resolveTimeout({ kind: 'timeout', exitedBeforeTimeout: directExited, exitCode: directExitCode }),
    Math.max(0, deadline - Date.now()),
  )
  timer.unref?.()
  let resolveCancellation: (outcome: Outcome) => void = () => {}
  const cancellation = new Promise<Outcome>((resolve) => { resolveCancellation = resolve })
  const onAbort = (): void => resolveCancellation({ kind: 'cancelled' })
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) onAbort()

  try {
    const outcome = await Promise.race([completed, timeout, cancellation])
    if (outcome.kind === 'completed') {
      const finalized = await finalizeOutputAndLog()
      return {
        exitCode: spawnError === null ? outcome.exitCode : null,
        timedOut: false,
        cancelled: false,
        durationMs: Date.now() - startedAt,
        output: finalized.output,
        spawnError,
        sandboxProgram,
        log: finalized.log,
        logWarning: finalized.logWarning,
        processGroupId,
        groupSurvived: outcome.groupSurvived,
        exitedBeforeTimeout: false,
        directExitCode,
        cleanedChildren: outcome.cleanedChildren,
      }
    }

    signalTree(child, 'SIGTERM')
    const groupExit = await awaitGroupExit(child)
    await awaitCloseGrace(child, closed)
    const finalized = await finalizeOutputAndLog()
    return {
      exitCode: null,
      timedOut: outcome.kind === 'timeout',
      cancelled: outcome.kind === 'cancelled',
      durationMs: Date.now() - startedAt,
      output: finalized.output,
      spawnError,
      sandboxProgram,
      log: finalized.log,
      logWarning: finalized.logWarning,
      processGroupId,
      groupSurvived: groupExit === 'survived',
      exitedBeforeTimeout: outcome.kind === 'timeout' && outcome.exitedBeforeTimeout,
      directExitCode: outcome.kind === 'timeout' ? outcome.exitCode : directExitCode,
      cleanedChildren: false,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

const startupFinding = (
  command: GateCommand,
  execution: CommandExecution,
): GateFinding => {
  const missingSandbox = execution.spawnError?.code === 'ENOENT'
    && execution.sandboxProgram !== null
  const sandboxProgram = execution.sandboxProgram
  return {
    source: 'command',
    severity: 'error',
    id: command.id,
    file: null,
    line: null,
    message: missingSandbox
      ? `命令 ${command.id} 需要在 codex 的沙箱里运行，但没有找到 ${sandboxProgram}；要么安装 codex，要么在组织配置里给这条命令写 sandbox: false。`
      : `无法启动命令 ${command.id}：${execution.spawnError?.message ?? '未知错误'}`,
  }
}

/** Runs every gate check from architecture §6.6; only cancellation rejects. */
export async function runGate(opts: GateRunOptions): Promise<GateResult> {
  const startedAt = Date.now()
  const changedFiles = [...opts.changedFiles]
  const findings: GateFinding[] = [
    ...checkProtected(changedFiles, opts.spec.protectedFiles, opts.allowedFiles),
    ...checkScope(changedFiles, opts.allowedFiles),
  ]
  const commands: GateCommandResult[] = []

  throwIfAborted(opts.signal)
  const textFiles: { path: string; text: string }[] = []
  for (const file of changedFiles) {
    if (!opts.spec.include.some((glob) => matchGlob(glob, file))) continue
    throwIfAborted(opts.signal)
    try {
      const status = await lstat(join(opts.worktree, file))
      if (!status.isFile()) continue
      const bytes = await readFile(join(opts.worktree, file), { signal: opts.signal })
      if (!bytes.includes(0)) textFiles.push({ path: file, text: bytes.toString('utf8') })
    } catch (error) {
      if (opts.signal?.aborted) throw cancelled()
      if ((error as { code?: unknown }).code === 'ENOENT') continue
      findings.push({
        source: 'rule',
        severity: 'error',
        id: null,
        file,
        line: null,
        message: `无法读取改动文件 ${file} 以执行规则检查：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  findings.push(...checkRules(textFiles, opts.spec))

  for (let index = 0; index < opts.spec.commands.length; index += 1) {
    const command = opts.spec.commands[index]
    const findingsStart = findings.length
    throwIfAborted(opts.signal)
    const execution = await executeCommand(command, opts)
    if (execution.logWarning !== null) {
      findings.push({
        source: 'command',
        severity: 'warn',
        id: command.id,
        file: null,
        line: null,
        message: execution.logWarning,
      })
    }
    if (execution.cleanedChildren) {
      findings.push({
        source: 'command',
        severity: 'warn',
        id: command.id,
        file: null,
        line: null,
        message: '命令退出后还有子进程没有结束，已清理',
      })
    }

    commands.push({
      id: command.id,
      exitCode: execution.exitCode,
      timedOut: execution.timedOut,
      durationMs: execution.durationMs,
      outputTail: byteLimitedTail(execution.output),
      log: execution.log,
    })

    if (execution.cancelled) {
      if (execution.groupSurvived) {
        throw new TridentError(
          'cancelled',
          `闸门检查已取消，但进程组 ${execution.processGroupId ?? 'unknown'} 在 SIGKILL 之后仍未退出；这些进程可能还在修改 worktree。`,
        )
      }
      throw cancelled()
    }
    if (opts.signal?.aborted) {
      if (execution.groupSurvived) {
        throw new TridentError(
          'cancelled',
          `闸门检查已取消，但进程组 ${execution.processGroupId ?? 'unknown'} 在 SIGKILL 之后仍未退出；这些进程可能还在修改 worktree。`,
        )
      }
      throw cancelled()
    }
    if (execution.spawnError !== null && !execution.timedOut) findings.push(startupFinding(command, execution))
    else {
      const commandIssues = commandFindings(
        command.id,
        execution.output,
        execution.exitCode,
        execution.timedOut,
        command.errorPattern,
      )
      if (execution.timedOut && execution.exitedBeforeTimeout) {
        commandIssues[0] = {
          source: 'command',
          severity: 'error',
          id: command.id,
          file: null,
          line: null,
          message: `命令 ${command.id} 本身已退出（退出码 ${execution.directExitCode ?? 'unknown'}），但它启动的进程到超时仍未退出，已整组终止。`,
        }
      }
      findings.push(...commandIssues)
      if (execution.groupSurvived && execution.timedOut) {
        findings.push({
          source: 'command',
          severity: 'error',
          id: command.id,
          file: null,
          line: null,
          message: `命令 ${command.id} 的进程组 ${execution.processGroupId ?? 'unknown'} 在 SIGKILL 之后仍未退出；这些进程可能还在修改 worktree。`,
        })
      } else if (execution.groupSurvived) {
        const members = await processGroupMembers(execution.processGroupId)
        findings.push({
          source: 'command',
          severity: 'error',
          id: command.id,
          file: null,
          line: null,
          message: `命令 ${command.id} 退出后留下的子进程组 ${execution.processGroupId ?? 'unknown'} 杀不掉，还剩这些进程：${members}`,
        })
      }
    }

    if (findings.slice(findingsStart).some((finding) => finding.severity === 'error')) {
      for (const skipped of opts.spec.commands.slice(index + 1)) {
        findings.push({
          source: 'command',
          severity: 'warn',
          id: skipped.id,
          file: null,
          line: null,
          message: `命令 ${command.id} 失败，跳过了 ${skipped.id}`,
        })
      }
      break
    }
  }

  return {
    passed: !findings.some((finding) => finding.severity === 'error'),
    changedFiles,
    findings,
    commands,
    startedAt,
    endedAt: Date.now(),
  }
}
