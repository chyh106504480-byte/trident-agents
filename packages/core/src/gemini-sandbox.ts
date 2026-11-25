import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { FileHandle } from 'node:fs/promises'
import { openInsideDirectory, resolveInsideDirectory } from './workspace-guard.js'
import { TridentError } from '@trident/protocol'
import type { CreateSessionOptions } from '@trident/protocol'
import { awaitGroupExit, signalTree } from './process-tree.js'

const run = promisify(execFile)
// Budget for each probe. The version probe execs codex and then the Gemini CLI, and every exec of a
// non-platform binary waits in syspolicyd's single exec-check queue. While one npm test ran, a single
// exec of the real codex or agy binary measured about 10 s, so a 10 s budget could be spent before
// the probe itself ran.
const PROBE_TIMEOUT_MS = 60_000
const probe = async (command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal): Promise<string> => {
  const options = { env, cwd, timeout: PROBE_TIMEOUT_MS, signal, detached: true }
  const pending = run(command, args, options)
  try { return (await pending).stdout } finally {
    signalTree(pending.child, 'SIGTERM')
    await awaitGroupExit(pending.child, 500, 500)
  }
}
/** Shared allowlist keeps Gemini's launch environment aligned with its sandbox. */
export const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
let hubPrivateRoot: string | null = null
const inside = (file: string, root: string): boolean => file === root || file.startsWith(root + sep)
const identifier = (value: string): string => {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(value)) {
    throw new TridentError('bad_request', 'Gemini 会话或任务标识不合法。')
  }
  return value
}

// Every component is checked, including existing ancestors: recursive mkdir follows links.
const privateDirectory = (directory: string): void => {
  const parent = dirname(directory)
  if (parent !== directory) {
    try {
      const info = lstatSync(parent)
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(parent) !== parent) {
        throw new TridentError('bad_request', 'Gemini 状态目录包含符号链接。')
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
    throw new TridentError('bad_request', 'Gemini 状态目录不安全。')
  }
}

/** Session-scoped launch constraints, retained across process restarts. */
export type GeminiSandboxSession = Pick<CreateSessionOptions, 'cwd' | 'access' | 'hubTools' | 'tags'> & { id: string }

/** Creates immutable per-session Codex profiles without reading the user's Codex configuration. */
function buildGeminiSandbox(session: GeminiSandboxSession): {
  openHostFile(requested: string, access: 'read' | 'write'): Promise<FileHandle>
  prepare(env: NodeJS.ProcessEnv, command: string, args: string[], signal?: AbortSignal): Promise<{
    command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string
  }>
} {
  const id = identifier(session.id)
  const cwd = realpathSync(session.cwd)
  if (!isAbsolute(session.cwd) || cwd !== session.cwd) {
    throw new TridentError('bad_request', 'Gemini 工作目录必须是 canonical path。')
  }
  const taskTags = session.tags?.filter((tag) => tag.startsWith('task:')) ?? []
  if (taskTags.length > 1) throw new TridentError('bad_request', 'Gemini 只能属于一个任务。')
  const taskId = taskTags[0] ? identifier(taskTags[0].slice(5)) : null
  let project = cwd
  if (taskId) {
    // Task worktrees and review snapshots live under the project's .trident/worktrees.
    const marker = `${sep}.trident${sep}worktrees${sep}`
    const index = cwd.lastIndexOf(marker)
    if (index < 0) throw new TridentError('bad_request', 'Gemini 任务目录不是项目 worktree。')
    project = cwd.slice(0, index)
  }
  const state = taskId
    ? join(project, '.trident', 'runs', taskId, 'gemini', id)
    : join(project, '.trident', 'runs', 'sessions', 'gemini', id)
  const home = join(state, 'home')
  const temp = join(state, 'tmp')
  const cache = join(state, 'cache')
  hubPrivateRoot ??= realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'trident-gemini-')))
  const privateRoot = realpathSync(mkdtempSync(join(hubPrivateRoot, 'session-')))
  chmodSync(privateRoot, 0o700)
  const denied = ['.trident', '.ssh', '.codex', '.claude', '.gemini', '.dsh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.config/gh', '.config/gcloud', 'Library/Keychains']
    .map((name) => resolve(homedir(), name))
  denied.push(hubPrivateRoot)
  // Project settings cannot introduce a server matching our nonempty allowlist.
  if (session.hubTools === false) {
    // The agent can write its state but cannot register our sentinel in user settings.
    denied.push(join(home, '.gemini', 'settings.json'))
    for (let dir = cwd; ; dir = dirname(dir)) {
      denied.push(join(dir, '.gemini'))
      if (dirname(dir) === dir) break
    }
  }
  // The walk above reaches ~/.gemini again whenever the worktree lies under HOME, and Codex
  // refuses a config whose table repeats a key, so each path is written once.
  const deniedPaths = [...new Set(denied)]
  const sentinel = `trident-disabled-${randomUUID()}`
  // Gemini 0.64.0 ExtensionEnablementManager treats exactly ['none'] as disabled.
  // Its MCP allowlist uses exact includes(name), and project settings are unreadable here.
  const toml = ['gemini_worker', 'gemini_reviewer'].map((name) => {
    const roots = [state, ...(name === 'gemini_worker' ? [cwd] : [])]
    return [
      `[permissions.${name}]`, 'extends = ":read-only"',
      `[permissions.${name}.network]`, 'enabled = true',
      `[permissions.${name}.filesystem]`,
      ...roots.map((root) => `${JSON.stringify(root)} = "write"`),
      ...deniedPaths.map((root) => `${JSON.stringify(root)} = "deny"`),
    ].join('\n')
  }).join('\n') + '\n'
  const draft = join(privateRoot, 'config.tmp')
  writeFileSync(draft, toml, { mode: 0o600, flag: 'wx' })
  renameSync(draft, join(privateRoot, 'config.toml'))
  const profile = session.access === 'read-only' ? 'gemini_reviewer' : 'gemini_worker'
  return {
    async openHostFile(requested, access) {
      if (access === 'write' && session.access === 'read-only') {
        throw new TridentError('bad_request', 'Gemini 审查员不能写文件。')
      }
      const landed = await resolveInsideDirectory(cwd, requested)
      if (denied.some((root) => inside(landed, root))) {
        throw new TridentError('bad_request', 'Gemini 不能通过 host 访问沙箱禁止的路径。')
      }
      // Anchoring the open to the resolved parent also rejects an in-workspace
      // directory swapped for a link into a denied subtree before truncation.
      return openInsideDirectory(dirname(landed), landed, access)
    },
    async prepare(env, command, args, signal) {
      if (args.length !== 1 || args[0] !== '--acp') {
        throw new TridentError('not_supported', 'Gemini 沙箱仅支持受控的 --acp 启动参数。')
      }
      if (process.platform !== 'darwin') {
        throw new TridentError('not_supported', 'Gemini 沙箱目前仅验收过 macOS。')
      }
      if (realpathSync(cwd) !== cwd || denied.some((root) => inside(cwd, root))) {
        throw new TridentError('bad_request', 'Gemini 工作目录已改变或位于敏感目录内。')
      }
      for (const dir of [state, home, temp, cache]) {
        privateDirectory(dir)
        chmodSync(dir, 0o700)
      }
      const childEnv: NodeJS.ProcessEnv = {
        PATH: env.PATH,
        HOME: home,
        GEMINI_CLI_HOME: home,
        TMPDIR: temp,
        XDG_CACHE_HOME: cache,
        GEMINI_API_KEY: env.GEMINI_API_KEY,
        CODEX_HOME: privateRoot,
        // Reaching the model API can depend on the user's local proxy; nothing else from the hub's
        // environment is passed on.
        ...Object.fromEntries(PROXY_VARIABLES.filter((name) => env[name] && !env[name]!.includes('@')).map((name) => [name, env[name]])),
      }
      const prefix = ['sandbox', '-P', profile, '-C', cwd, '--']
      // The probe never authenticates or invokes a model. A rejected sandbox never falls back.
      try {
        const version = await probe('codex', [...prefix, '/usr/bin/env', '-u', 'CODEX_HOME', command, '--version'], childEnv, cwd, signal)
        if (version.trim() !== '0.64.0') {
          throw new TridentError('not_supported', 'Gemini CLI 版本未经沙箱隔离验收（需要 0.64.0）。')
        }
        await probe('codex', [...prefix, '/usr/bin/true'], childEnv, cwd, signal)
      } catch (error) {
        if (error instanceof TridentError) throw error
        throw new TridentError('adapter_failed', 'Gemini OS 沙箱预检失败，未启动模型进程。')
      }
      return {
        command: 'codex', cwd, env: childEnv,
        args: [...prefix, '/usr/bin/env', '-u', 'CODEX_HOME', command, ...args,
          '-e', 'none', ...(session.hubTools === false ? ['--allowed-mcp-server-names', sentinel] : [])],
      }
    },
  }
}

/** Wraps filesystem setup errors in the adapter's stable failure vocabulary. */
export function createGeminiSandbox(session: GeminiSandboxSession): ReturnType<typeof buildGeminiSandbox> {
  try { return buildGeminiSandbox(session) } catch (error) {
    throw TridentError.from(error, 'adapter_failed')
  }
}
