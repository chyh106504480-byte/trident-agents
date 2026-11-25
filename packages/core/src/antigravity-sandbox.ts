import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { TridentError } from '@trident/protocol'
import type { CreateSessionOptions } from '@trident/protocol'
import { PROXY_VARIABLES } from './gemini-sandbox.js'
import { awaitGroupExit, signalTree, whenGroupGone } from './process-tree.js'

/** Session identity keeps state and access stable across hub restarts. */
export type AntigravitySandboxSession = Pick<CreateSessionOptions, 'cwd' | 'access' | 'hubTools' | 'tags'> & { id: string }

/** Injectable login source lets tests use only fictional credentials; tests also widen the probe budget for their scripted codex. */
export type AntigravitySandboxOptions = { loginFile?: string; codexCommand?: string; probeTimeoutMs?: number }

/**
 * Whether this hub may drive Antigravity at all. Opt-in with `TRIDENT_ANTIGRAVITY=1`: Google's
 * Antigravity FAQ says consumer plans may not be driven by third-party applications, so a public
 * install must not touch agy, its catalog, its quota or the Antigravity App unless the owner asks.
 */
export const antigravityEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.TRIDENT_ANTIGRAVITY === '1'

/** Why Antigravity is off and how its owner turns it on; shared by every refusal. */
export const ANTIGRAVITY_DISABLED_REMEDY = 'Antigravity 默认不启用：Google 的 Antigravity FAQ 说消费者套餐不支持被第三方应用驱动。了解风险后仍要用，请以 TRIDENT_ANTIGRAVITY=1 启动 hub（npm run hub 安装服务时会带上它）。'

/** Subscription login remedy shared by sandbox failures and health probes. */
export const ANTIGRAVITY_LOGIN_REMEDY = 'agy 1.5.11 起把登录存进 macOS 钥匙串，Trident 的沙箱读不到。为 Trident 单独登录一次（令牌存成文件）：在终端运行 mkdir -p -m 700 ~/.trident/agy-login && HOME=~/.trident/agy-login agy，用 Google 账号登录（需要 Google AI Pro）后退出。'

/**
 * HOME for Trident's own agy login. The Security framework finds the login keychain
 * through HOME, so agy started with this HOME cannot reach a keychain and keeps the
 * token in its file store, which the sandbox can copy. The user's everyday login stays
 * in the keychain, and the sandbox never gains keychain access: opening it there would
 * let model-run commands read every item `/usr/bin/security` can, not just agy's.
 */
export const antigravityLoginHome = (): string => join(homedir(), '.trident', 'agy-login')

/** Token files a turn may copy, Trident's own login first; the second is agy's store before 1.5.11. */
export const antigravityLoginFiles = (): string[] => [
  join(antigravityLoginHome(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
  join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
]

/**
 * First usable login file, judged by metadata alone so health checks never open a
 * token. Shared by the health probe and the turn copy so the status can never be
 * green for a file the copy would refuse (empty, or a symbolic link).
 */
export function findAntigravityLogin(): string | null {
  for (const file of antigravityLoginFiles()) {
    try {
      const info = lstatSync(file)
      if (info.isFile() && info.size > 0) return file
    } catch {
      // A missing candidate only means the next one is tried.
    }
  }
  return null
}

/**
 * HOME for the agy commands the hub runs outside the sandbox (`agy models`, `/usage`): Trident's
 * own login when it has one, so the catalog and the quota describe the account turns run on.
 */
export const antigravityHostHome = (): string =>
  findAntigravityLogin() === antigravityLoginFiles()[0] ? antigravityLoginHome() : homedir()

const checkAbort = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new TridentError('cancelled', 'Antigravity 已取消。')
}

/** Runs an owned process group and never treats a result line as process completion. */
export async function runAntigravityProcess(opts: {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv
  signal?: AbortSignal; timeoutMs?: number; onLine?: (line: string) => void
}): Promise<{ stdout: string; stderr: string; code: number | null; clean: boolean }> {
  checkAbort(opts.signal)
  const child = spawn(opts.command, opts.args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  const stderr: string[] = []
  let spawnFailed = false
  let timedOut = false
  let groupGone = false
  let cleanup: Promise<unknown> | undefined
  const terminate = (): Promise<unknown> => {
    cleanup ??= (async () => {
      signalTree(child, 'SIGTERM')
      const outcome = await awaitGroupExit(child, 5_000)
      child.stdout?.destroy()
      child.stderr?.destroy()
      return outcome
    })()
    return cleanup
  }
  const onAbort = (): void => { void terminate() }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) onAbort()
  let timer: ReturnType<typeof setTimeout> | undefined
  if (opts.timeoutMs !== undefined) timer = setTimeout(() => { timedOut = true; void terminate() }, opts.timeoutMs)
  const lines = createInterface({ input: child.stdout! })
  const errors = createInterface({ input: child.stderr! })
  lines.on('line', (line) => {
    if (stdout.length < 1_048_576) stdout += line.slice(0, 1_048_576 - stdout.length) + '\n'
    opts.onLine?.(line)
  })
  errors.on('line', (line) => { stderr.push(line.slice(0, 4000)); if (stderr.length > 20) stderr.shift() })
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  const exited = new Promise<number | null>((done) => {
    child.once('error', () => { spawnFailed = true; done(null) })
    child.once('exit', (code) => done(code))
  })
  try {
    const code = await exited
    // A descendant may keep the pipes open after its parent exits. Bound that drain,
    // but retain ownership and fail the turn if it needs forced cleanup.
    let drained = false
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const drain = Promise.race([
      closed.then(() => { drained = true }),
      new Promise<void>((done) => { drainTimer = setTimeout(done, 30_000) }),
    ])
    const gone = await whenGroupGone(child, 30_000)
    groupGone = gone
    await drain
    if (drainTimer) clearTimeout(drainTimer)
    if (!gone || cleanup) await terminate()
    else if (!drained) { child.stdout?.destroy(); child.stderr?.destroy() }
    const clean = gone && drained && !spawnFailed
    if (opts.signal?.aborted && clean) throw new TridentError('cancelled', 'Antigravity 已取消。')
    if (timedOut) throw new TridentError('adapter_failed', 'Antigravity 命令超时。')
    return { stdout, stderr: stderr.join('\n'), code, clean }
  } finally {
    if (timer) clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    lines.close()
    errors.close()
    if (!groupGone || cleanup) await terminate()
  }
}

let hubPrivateRoot: string | null = null
const inside = (file: string, root: string): boolean => file === root || file.startsWith(root + sep)
const identifier = (value: string): string => {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(value)) throw new TridentError('bad_request', 'Antigravity 会话或任务标识不合法。')
  return value
}

// Recursive mkdir alone would follow links planted by a previous turn.
const privateDirectory = (directory: string): void => {
  const parent = dirname(directory)
  if (parent !== directory) {
    try {
      const info = lstatSync(parent)
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(parent) !== parent) {
        throw new TridentError('adapter_failed', 'Antigravity 状态目录包含符号链接。')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      privateDirectory(parent)
    }
  }
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory) !== directory) {
    throw new TridentError('adapter_failed', 'Antigravity 状态目录不安全。')
  }
}

/** Constructs private OS profiles and repairs model-writable settings before every turn. */
export function createAntigravitySandbox(session: AntigravitySandboxSession, opts: AntigravitySandboxOptions = {}): {
  prepare(env: NodeJS.ProcessEnv, command: string, args: string[], signal?: AbortSignal): Promise<{
    command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; version: string
  }>
} {
  try {
    const id = identifier(session.id)
    const cwd = realpathSync(session.cwd)
    if (!isAbsolute(session.cwd) || cwd !== session.cwd) throw new TridentError('bad_request', 'Antigravity 工作目录必须是 canonical path。')
    const taskTags = session.tags?.filter((tag) => tag.startsWith('task:')) ?? []
    if (taskTags.length > 1) throw new TridentError('bad_request', 'Antigravity 只能属于一个任务。')
    const taskId = taskTags[0] ? identifier(taskTags[0].slice(5)) : null
    let project = cwd
    if (taskId) {
      const index = cwd.lastIndexOf(`${sep}.trident${sep}worktrees${sep}`)
      if (index < 0) throw new TridentError('bad_request', 'Antigravity 任务目录不是项目 worktree。')
      project = cwd.slice(0, index)
    }
    const state = taskId ? join(project, '.trident', 'runs', taskId, 'agy', id) : join(project, '.trident', 'runs', 'sessions', 'agy', id)
    const home = join(state, 'home')
    const temp = join(state, 'tmp')
    const cache = join(state, 'cache')
    const gemini = join(home, '.gemini')
    const loginDir = join(gemini, 'antigravity-cli')
    const login = join(loginDir, 'antigravity-oauth-token')
    hubPrivateRoot ??= realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'trident-agy-')))
    const privateRoot = realpathSync(mkdtempSync(join(hubPrivateRoot, 'session-')))
    chmodSync(privateRoot, 0o700)
    const denied = ['.trident', '.ssh', '.codex', '.claude', '.gemini', '.dsh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.config/gh', '.config/gcloud', 'Library/Keychains'].map((name) => resolve(homedir(), name))
    denied.push(hubPrivateRoot)
    for (let dir = cwd; ; dir = dirname(dir)) {
      denied.push(join(dir, '.gemini'))
      if (dirname(dir) === dir) break
    }
    const toml = ['agy_worker', 'agy_reviewer'].map((name) => [
      `[permissions.${name}]`, 'extends = ":read-only"',
      `[permissions.${name}.network]`, 'enabled = true',
      `[permissions.${name}.filesystem]`,
      ...[state, ...(name === 'agy_worker' ? [cwd] : [])].map((root) => `${JSON.stringify(root)} = "write"`),
      ...[...new Set(denied)].map((root) => `${JSON.stringify(root)} = "deny"`),
    ].join('\n')).join('\n') + '\n'
    // This root is never writable by the model, unlike the session HOME.
    const config = join(privateRoot, 'config.toml')
    writeFileSync(join(privateRoot, 'config.tmp'), toml, { mode: 0o600, flag: 'wx' })
    renameSync(join(privateRoot, 'config.tmp'), config)
    const profile = session.access === 'read-only' ? 'agy_reviewer' : 'agy_worker'
    // A copy agy refreshed is newer than any source, so mtime alone would keep a login
    // taken from a different source forever; null forces one copy per sandbox lifetime.
    let copiedFrom: string | null = null
    return {
      async prepare(env, command, args, signal) {
        checkAbort(signal)
        if (process.platform !== 'darwin') throw new TridentError('not_supported', 'Antigravity 沙箱目前仅支持 macOS。')
        try {
          if (realpathSync(cwd) !== cwd || denied.some((root) => inside(cwd, root))) {
            throw new TridentError('adapter_failed', 'Antigravity 工作目录已改变或位于敏感目录内。')
          }
          for (const dir of [state, home, temp, cache, gemini, loginDir]) { privateDirectory(dir); chmodSync(dir, 0o700) }
          // Never include source-file errors: credential contents must stay out of diagnostics.
          try {
            const source = opts.loginFile ?? findAntigravityLogin()
            if (source === null) throw new TridentError('adapter_failed', ANTIGRAVITY_LOGIN_REMEDY)
            const info = await lstat(source)
            if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new TridentError('adapter_failed', ANTIGRAVITY_LOGIN_REMEDY)
            const target = await lstat(login).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null })
            if (target && (!target.isFile() || target.isSymbolicLink() || target.nlink !== 1)) throw new TridentError('adapter_failed', ANTIGRAVITY_LOGIN_REMEDY)
            checkAbort(signal)
            if (!target || target.size === 0 || copiedFrom !== source || target.mtimeMs < info.mtimeMs) {
              const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
              const draft = join(loginDir, `token-${randomUUID()}.tmp`)
              try {
                const opened = await handle.stat()
                if (!opened.isFile() || opened.size === 0 || opened.ino !== info.ino || opened.dev !== info.dev) throw new TridentError('adapter_failed', ANTIGRAVITY_LOGIN_REMEDY)
                const data = await handle.readFile({ signal })
                checkAbort(signal)
                await writeFile(draft, data, { mode: 0o600, flag: 'wx', signal })
                checkAbort(signal)
                await rename(draft, login)
              } finally { await handle.close(); await rm(draft, { force: true }) }
            }
            chmodSync(login, 0o600)
            copiedFrom = source
          } catch {
            checkAbort(signal)
            throw new TridentError('adapter_failed', ANTIGRAVITY_LOGIN_REMEDY)
          }
          checkAbort(signal)
          const draft = join(loginDir, `settings-${randomUUID()}.tmp`)
          try {
            await writeFile(draft, '{"useG1Credits": false}', { mode: 0o600, flag: 'wx', signal })
            checkAbort(signal)
            await rename(draft, join(loginDir, 'settings.json'))
          } finally { await rm(draft, { force: true }) }
          // rm removes a symlink itself, never the directory it points to.
          await rm(join(gemini, 'config'), { recursive: true, force: true })
          checkAbort(signal)
          const childEnv: NodeJS.ProcessEnv = {
            PATH: env.PATH, HOME: home, TMPDIR: temp, XDG_CACHE_HOME: cache, CODEX_HOME: privateRoot,
            ...(env.LANG ? { LANG: env.LANG } : {}),
            ...Object.fromEntries(PROXY_VARIABLES.filter((name) => env[name] && !env[name]!.includes('@')).map((name) => [name, env[name]])),
          }
          const prefix = ['sandbox', '-P', profile, '-C', cwd, '--']
          const codex = opts.codexCommand ?? 'codex'
          const probe = async (probeArgs: string[]): Promise<string> => {
            const result = await runAntigravityProcess({ command: codex, args: [...prefix, ...probeArgs], cwd, env: childEnv, signal, timeoutMs: opts.probeTimeoutMs ?? 10_000 })
            if (!result.clean || result.code !== 0) throw new TridentError('adapter_failed', 'Antigravity OS 沙箱预检失败，未启动模型进程。')
            return result.stdout.trim()
          }
          await probe(['/usr/bin/true'])
          const version = await probe(['/usr/bin/env', '-u', 'CODEX_HOME', command, '--version'])
          return { command: codex, args: [...prefix, '/usr/bin/env', '-u', 'CODEX_HOME', command, ...args], env: childEnv, cwd, version }
        } catch (error) { throw TridentError.from(error, 'adapter_failed') }
      },
    }
  } catch (error) { throw TridentError.from(error, 'adapter_failed') }
}
