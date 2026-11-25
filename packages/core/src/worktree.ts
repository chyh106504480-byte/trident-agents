import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TridentError } from '@trident/protocol'
import { matchGlob } from './glob.js'
import type { Logger } from './logger.js'
import { awaitGroupExit, signalTree, whenGroupGone } from './process-tree.js'

const GIT_TIMEOUT_MS = 60_000
const DEFAULT_SETUP_TIMEOUT_MS = 120_000
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024
const MAX_SETUP_OUTPUT_BYTES = 64 * 1024
const SETUP_CLOSE_GRACE_MS = 2_000
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const DOTS_ONLY = /^\.+$/
/** Limits automatic cleanup to hub-owned task and feasibility worktrees. */
const HUB_WORKTREE_NAME = /^tsk_[0-9a-f]{12}(?:-verify|-rebase)?$/
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
let gitPath: string | undefined

// Resolve without a child process: failed PATH probes otherwise queue macOS signature checks.
const resolveGitPath = (): string => {
  if (gitPath !== undefined) return gitPath
  for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter)) {
    const candidate = path.resolve(directory, 'git')
    try {
      accessSync(candidate, constants.X_OK)
      if (!statSync(candidate).isFile()) continue
      gitPath = candidate
      return candidate
    } catch {
      // Missing, inaccessible and non-executable entries do not stop PATH lookup.
    }
  }
  throw new TridentError('internal', '无法执行 git：PATH 中未找到可执行文件。')
}

type GitResult = { stdout: string; stderr: string; code: number }
type SetupEntry = { child: ChildProcess; closed: Promise<void> }

/** Where a worktree is and what it branched from. */
export type WorktreeInfo = { project: string; name: string; path: string; branch: string; baseRef: string }

/** Immutable complete target tree and the source state it was captured from. */
export type WorktreeSnapshot = { project: string; ref: string; commit: string; fingerprint: string }

/** Combines the unchanged target identity/index with verified integrated content. */
export const integratedFingerprint = (before: string, integrated: string): string => {
  try {
    const source: unknown = JSON.parse(before)
    const result: unknown = JSON.parse(integrated)
    if (!Array.isArray(source) || !Array.isArray(result) || source.length !== 3 || result.length !== 3
      || !source.every((value) => typeof value === 'string') || !result.every((value) => typeof value === 'string')) {
      throw new TridentError('internal', '目标指纹格式无效。')
    }
    return JSON.stringify([source[0], source[1], result[2]])
  } catch (error) {
    throw TridentError.from(error)
  }
}

/** Git worktrees for tasks; every git and setup process it starts, it also stops. */
export interface WorktreeManager {
  /** Checks that the pinned snapshot still names its original commit and content tree. */
  verifySnapshot(snapshot: WorktreeSnapshot, signal?: AbortSignal): Promise<void>
  /** Serializes target mutations through durable bookkeeping. */
  withTargetLock<T>(target: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>
  /** Includes HEAD, index and complete working content. */
  fingerprint(target: string, signal?: AbortSignal): Promise<string>
  /** Pins complete content without changing the target index or branch. */
  snapshot(opts: { project: string; target: string; name: string; signal?: AbortSignal }): Promise<WorktreeSnapshot>
  /** Materializes the patch before setup so commands see the integrated tree. */
  createFromSnapshot(opts: { snapshot: WorktreeSnapshot; name: string; patch?: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Deletes a private snapshot reference. */
  removeSnapshot(snapshot: WorktreeSnapshot): Promise<void>
  /** Refuses with `bad_request` unless `project` is a git repository root whose `.trident/` is ignored and whose protected files have no uncommitted changes. Returns HEAD. */
  preflight(project: string, protectedFiles: readonly string[], signal?: AbortSignal): Promise<{ baseRef: string }>
  /** The project's current HEAD commit. */
  head(project: string, signal?: AbortSignal): Promise<string>
  /** Relative paths with uncommitted changes in the project's main tree, untracked files git does not ignore included. */
  dirtyFiles(project: string, signal?: AbortSignal): Promise<string[]>
  /**
   * `<project>/.trident/worktrees/<name>` on `trident/<name>` at `baseRef`, then the setup
   * commands. All or nothing: on any failure what was created is removed before the error.
   */
  create(opts: { project: string; name: string; baseRef: string; patch?: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Replays a durable rebuild without moving the task path or deleting ignored setup artifacts. */
  rebuildInPlace(info: WorktreeInfo, opts: { baseRef: string; patch: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Relative paths changed against `baseRef`, untracked files included, sorted. */
  changedFiles(info: WorktreeInfo, signal?: AbortSignal): Promise<string[]>
  /** `git diff --binary` against `baseRef`, untracked files included. */
  diff(info: WorktreeInfo, signal?: AbortSignal): Promise<string>
  /** A summary of changes against `baseRef`. */
  diffStat(info: WorktreeInfo, signal?: AbortSignal): Promise<string>
  /** `git apply` onto the working tree at `dir` — the project or a worktree — all or nothing; `conflict` when it does not apply. Never commits. */
  applyPatch(dir: string, patch: string, signal?: AbortSignal): Promise<void>
  /**
   * `applyPatch` onto the project's own working tree, for accept. Once started it is never
   * aborted by `beginDispose` — a killed apply would leave the tree half-patched — and
   * `dispose` waits for it, bounded by the git timeout. After `beginDispose` it refuses to start.
   */
  applyToProject(project: string, patch: string): Promise<void>
  /** Removes the worktree and deletes its branch. Idempotent. */
  remove(info: WorktreeInfo): Promise<void>
  /**
   * Removes every worktree the hub itself made under `<project>/.trident/worktrees/` — a directory
   * named `tsk_<12 hex>`, `tsk_<12 hex>-verify` or `tsk_<12 hex>-rebase` — whose name is not in `keep`, and prunes git's records
   * of them. Any other directory is somebody else's (a person's or another session's scratch checkout):
   * it is left alone and only logged, never removed.
   */
  reconcile(project: string, keep: readonly string[], signal?: AbortSignal, keepSnapshotRefs?: readonly string[]): Promise<void>
  /** `<project>/.trident/runs/<taskId>`, created on demand. */
  runDir(project: string, taskId: string): Promise<string>
  /** Synchronously refuses new work and cancels active processes. */
  beginDispose(): void
  /** Cancels and awaits all git and setup processes owned by the manager. */
  dispose(): Promise<void>
}

const cancelled = (): TridentError => new TridentError('cancelled', 'worktree 管理器正在关闭，不能再接受新操作。')

const errorText = (result: GitResult): string => {
  const text = `${result.stderr}${result.stdout}`.trim()
  return text.length > 0 ? text : `git 退出码 ${result.code}`
}

const scalar = (output: string): string => output.replace(/[\0\r\n]+$/u, '')

const nulFields = (output: string): string[] => {
  const fields = output.split('\0')
  if (fields.at(-1) === '') fields.pop()
  return fields
}

const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort()

const tailLines = (output: string, count: number): string => {
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.slice(-count).join('\n')
}

const appendOutput = (output: string, chunk: Buffer | string): string => {
  const combined = Buffer.from(output + chunk.toString())
  return combined.byteLength <= MAX_SETUP_OUTPUT_BYTES
    ? combined.toString()
    : combined.subarray(combined.byteLength - MAX_SETUP_OUTPUT_BYTES).toString()
}

const statusPaths = (output: string): string[] => {
  const fields = nulFields(output)
  const found: string[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field.length < 4 || field[2] !== ' ') continue
    found.push(field.slice(3))
    if (field[0] === 'R' || field[1] === 'R' || field[0] === 'C' || field[1] === 'C') {
      const other = fields[index + 1]
      if (other !== undefined) {
        found.push(other)
        index += 1
      }
    }
  }
  return sortedUnique(found)
}

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return false
    throw error
  }
}

const awaitCloseGrace = async (child: ChildProcess, closed: Promise<void>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const closedInTime = await Promise.race([
    closed.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SETUP_CLOSE_GRACE_MS)
      timer.unref?.()
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (!closedInTime) {
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

/** Creates a manager for isolated task worktrees. */
export function createWorktreeManager(opts: { logger: Logger; setupTimeoutMs?: number }): WorktreeManager {
  const setupTimeoutMs = opts.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS
  const gitControllers = new Set<AbortController>()
  const gitCalls = new Set<Promise<unknown>>()
  const setups = new Set<SetupEntry>()
  const operations = new Set<Promise<unknown>>()
  const shutdown = new AbortController()
  const targetLocks = new Map<string, Promise<void>>()
  let disposing = false

  const ensureOpen = (): void => {
    if (disposing) throw cancelled()
  }

  const validateName = (name: string, label = 'worktree 名称'): void => {
    if (!SAFE_NAME.test(name) || DOTS_ONLY.test(name)) {
      throw new TridentError('bad_request', `${label}只能包含英文字母、数字、点、下划线和短横线，且不能全部由点组成。`)
    }
  }

  const validateBaseRef = (baseRef: string): void => {
    if (!FULL_COMMIT.test(baseRef)) {
      throw new TridentError('bad_request', 'baseRef 必须是完整的 40 位或 64 位十六进制提交号。')
    }
  }

  const runGit = (
    dir: string,
    args: readonly string[],
    signal?: AbortSignal,
    allowDisposing = false,
    env?: NodeJS.ProcessEnv,
  ): Promise<GitResult> => {
    if (!allowDisposing) ensureOpen()
    if (signal?.aborted) return Promise.reject(cancelled())

    const controller = new AbortController()
    if (!allowDisposing) gitControllers.add(controller)
    const onAbort = (): void => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })

    const call = new Promise<GitResult>((resolve, reject) => {
      execFile(
        resolveGitPath(),
        ['-C', dir, ...args],
        {
          encoding: 'utf8',
          env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
          maxBuffer: MAX_GIT_OUTPUT_BYTES,
          signal: controller.signal,
          timeout: GIT_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, code: 0 })
            return
          }
          if (controller.signal.aborted || signal?.aborted) {
            reject(cancelled())
            return
          }
          const failure = error as Error & { code?: unknown; killed?: boolean }
          if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new TridentError('internal', `git ${args.join(' ')} 的输出超过 64 MB 上限。`))
            return
          }
          if (failure.killed) {
            reject(new TridentError('timeout', `git ${args.join(' ')} 超过 ${GIT_TIMEOUT_MS}ms，已终止。`))
            return
          }
          if (typeof failure.code === 'number') {
            resolve({ stdout, stderr, code: failure.code })
            return
          }
          reject(new TridentError('internal', `无法执行 git ${args.join(' ')}：${failure.message}`))
        },
      )
    })
    gitCalls.add(call)
    void call.then(
      () => gitCalls.delete(call),
      () => gitCalls.delete(call),
    )
    void call.finally(() => {
      signal?.removeEventListener('abort', onAbort)
      if (!allowDisposing) gitControllers.delete(controller)
    }).catch(() => {})
    return call
  }

  const requireGit = async (
    dir: string,
    args: readonly string[],
    signal?: AbortSignal,
    allowDisposing = false,
  ): Promise<GitResult> => {
    const result = await runGit(dir, args, signal, allowDisposing)
    if (result.code !== 0) {
      throw new TridentError('internal', `git ${args.join(' ')} 失败：${errorText(result)}`)
    }
    return result
  }

  const canonicalProject = async (project: string): Promise<string> => {
    try {
      return await realpath(project)
    } catch (error) {
      throw new TridentError('bad_request', `项目目录不存在或无法访问：${project}`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const managedRoot = async (project: string, create: boolean): Promise<string> => {
    const canonical = await canonicalProject(project)
    const root = path.join(canonical, '.trident', 'worktrees')
    if (create) await mkdir(root, { recursive: true })
    if (await pathExists(root)) {
      const actual = await realpath(root)
      if (actual !== root) {
        throw new TridentError('bad_request', `拒绝使用不在项目内的 worktree 根目录：${actual}`)
      }
    }
    return root
  }

  const assertManagedPath = async (project: string, target: string): Promise<string> => {
    const root = await managedRoot(project, false)
    const absolute = path.resolve(target)
    if (path.dirname(absolute) !== root) {
      throw new TridentError('bad_request', `拒绝删除 worktree 根目录以外的路径：${target}`)
    }
    if (await pathExists(absolute)) {
      const actual = await realpath(absolute)
      if (path.dirname(actual) !== root) {
        throw new TridentError('bad_request', `拒绝删除真实路径不在 worktree 根目录内的目录：${actual}`)
      }
    }
    return absolute
  }

  const removeManagedPath = async (
    project: string,
    name: string,
    target: string,
    allowDisposing: boolean,
    signal?: AbortSignal,
  ): Promise<void> => {
    const safePath = await assertManagedPath(project, target)
    const failures: string[] = []
    const attempt = async (label: string, args: readonly string[]): Promise<GitResult | null> => {
      try {
        const result = await runGit(project, args, signal, allowDisposing)
        if (result.code !== 0) failures.push(`${label}：${errorText(result)}`)
        return result
      } catch (error) {
        if (error instanceof TridentError && error.code === 'cancelled') throw error
        failures.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    }

    await attempt('git worktree remove', ['worktree', 'remove', '--force', '--force', safePath])
    if (await pathExists(safePath)) {
      await assertManagedPath(project, safePath)
      try {
        await rm(safePath, { recursive: true, force: true })
      } catch (error) {
        failures.push(`删除目录：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await attempt('git worktree prune', ['worktree', 'prune'])
    await attempt('git branch -D', ['branch', '-D', `trident/${name}`])

    const residuals: string[] = []
    if (await pathExists(safePath)) residuals.push(`目录仍存在：${safePath}`)

    const listed = await attempt('检查 worktree 记录', ['worktree', 'list', '--porcelain', '-z'])
    if (listed === null || listed.code !== 0) {
      residuals.push('无法确认 worktree 记录是否已删除')
    } else {
      const paths = nulFields(listed.stdout)
        .filter((field) => field.startsWith('worktree '))
        .map((field) => path.resolve(field.slice('worktree '.length)))
      if (paths.includes(safePath)) residuals.push(`worktree 记录仍存在：${safePath}`)
    }

    const branch = await attempt('检查任务分支', [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/trident/${name}`,
    ])
    if (branch === null) {
      residuals.push(`无法确认分支是否已删除：trident/${name}`)
    } else if (branch.code === 0) {
      residuals.push(`分支仍存在：trident/${name}`)
    }

    if (residuals.length > 0) {
      const detail = failures.length > 0 ? `\nGit/文件系统错误：\n${failures.join('\n')}` : ''
      throw new TridentError('internal', `worktree 清理不完整：\n${residuals.join('\n')}${detail}`)
    }
  }

  const removeAt = async (
    info: WorktreeInfo,
    allowDisposing: boolean,
    signal?: AbortSignal,
  ): Promise<void> => {
    validateName(info.name)
    const project = await canonicalProject(info.project)
    const expected = path.join(await managedRoot(project, false), info.name)
    if (path.resolve(info.path) !== expected) {
      throw new TridentError('bad_request', `worktree 路径与名称不一致，拒绝删除：${info.path}`)
    }
    await removeManagedPath(project, info.name, expected, allowDisposing, signal)
  }

  const worktreesForBranch = async (project: string, branch: string, signal?: AbortSignal): Promise<string[]> => {
    const result = await requireGit(project, ['worktree', 'list', '--porcelain', '-z'], signal)
    const matches: string[] = []
    let worktree: string | null = null
    for (const field of result.stdout.split('\0')) {
      if (field === '') {
        worktree = null
      } else if (field.startsWith('worktree ')) {
        worktree = field.slice('worktree '.length)
      } else if (field === `branch refs/heads/${branch}` && worktree !== null) {
        matches.push(worktree)
      }
    }
    return matches
  }

  const removeResidual = async (project: string, name: string, baseRef: string, signal?: AbortSignal): Promise<void> => {
    const root = await managedRoot(project, true)
    const expected = path.join(root, name)
    const branch = `trident/${name}`
    const attached = await worktreesForBranch(project, branch, signal)
    for (const attachedPath of attached) {
      await removeManagedPath(project, name, attachedPath, false, signal)
    }
    await removeAt({ project, name, path: expected, branch, baseRef }, false, signal)
  }

  const runSetup = async (
    argv: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (argv.length === 0 || argv[0].length === 0) {
      throw new TridentError('bad_request', 'setup 命令不能为空。')
    }
    ensureOpen()
    if (signal?.aborted) throw cancelled()

    let child: ChildProcess
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        detached: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      throw new TridentError('adapter_failed', `无法启动 setup 命令 ${argv.join(' ')}：${error instanceof Error ? error.message : String(error)}`)
    }

    const deadline = Date.now() + setupTimeoutMs
    let output = ''
    child.stdout?.on('data', (chunk: Buffer | string) => { output = appendOutput(output, chunk) })
    child.stderr?.on('data', (chunk: Buffer | string) => { output = appendOutput(output, chunk) })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const entry = { child, closed }
    setups.add(entry)

    type Outcome =
      | { kind: 'succeeded' }
      | { kind: 'failed'; code: number | null; spawnError: Error | null }
      | { kind: 'cancelled' }
      | { kind: 'timeout' }

    const exited = new Promise<{ code: number | null; spawnError: Error | null }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, spawnError: error }))
      child.once('exit', (code) => resolve({ code, spawnError: null }))
    }).then(async ({ code, spawnError }): Promise<Outcome> => {
      if (spawnError || code !== 0) return { kind: 'failed', code, spawnError }
      return await whenGroupGone(child, Math.max(0, deadline - Date.now()))
        ? { kind: 'succeeded' }
        : { kind: 'timeout' }
    })
    let resolveTimeout: (outcome: Outcome) => void = () => {}
    const timeout = new Promise<Outcome>((resolve) => { resolveTimeout = resolve })
    const timer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), Math.max(0, deadline - Date.now()))
    timer.unref?.()
    let resolveCancellation: (outcome: Outcome) => void = () => {}
    const cancellation = new Promise<Outcome>((resolve) => { resolveCancellation = resolve })
    const onAbort = (): void => resolveCancellation({ kind: 'cancelled' })
    signal?.addEventListener('abort', onAbort, { once: true })
    shutdown.signal.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted || shutdown.signal.aborted) onAbort()

    const stopGroup = async (): Promise<'stopped' | 'survived'> => {
      signalTree(child, 'SIGTERM')
      const groupExit = await awaitGroupExit(child)
      if (groupExit === 'survived') return 'survived'
      await awaitCloseGrace(child, closed)
      return 'stopped'
    }

    const failureMessage = (prefix: string): string => {
      const tail = tailLines(output, 20)
      return `${prefix}：${argv.join(' ')}${tail ? `\n${tail}` : ''}`
    }

    try {
      const outcome = await Promise.race([exited, timeout, cancellation])
      if (outcome.kind === 'succeeded') {
        await awaitCloseGrace(child, closed)
        return
      }

      const stopped = await stopGroup()
      if (stopped === 'survived') {
        throw new TridentError('adapter_failed', failureMessage('setup 进程组在 SIGKILL 后仍未退出'))
      }
      if (outcome.kind === 'timeout') {
        throw new TridentError('timeout', failureMessage(`setup 命令超时（${setupTimeoutMs}ms）`))
      }
      if (outcome.kind === 'cancelled') {
        throw new TridentError('cancelled', failureMessage('setup 命令已取消'))
      }
      const reason = outcome.spawnError?.message ?? `退出码 ${outcome.code ?? 'unknown'}`
      throw new TridentError('adapter_failed', failureMessage(`setup 命令失败（${reason}）`))
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      shutdown.signal.removeEventListener('abort', onAbort)
      setups.delete(entry)
    }
  }

  const dirtyFilesImpl = async (project: string, signal?: AbortSignal): Promise<string[]> => {
    const result = await requireGit(project, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal)
    return statusPaths(result.stdout)
  }

  const createImpl = async (createOpts: {
    project: string
    name: string
    baseRef: string
    setup: readonly string[][]
    env?: Record<string, string>
    signal?: AbortSignal
    patch?: string
    threeWay?: boolean
  }): Promise<WorktreeInfo> => {
    ensureOpen()
    validateName(createOpts.name)
    validateBaseRef(createOpts.baseRef)
    const project = await canonicalProject(createOpts.project)
    const root = await managedRoot(project, true)
    const info: WorktreeInfo = {
      project,
      name: createOpts.name,
      path: path.join(root, createOpts.name),
      branch: `trident/${createOpts.name}`,
      baseRef: createOpts.baseRef,
    }
    await removeResidual(project, info.name, info.baseRef, createOpts.signal)

    let addAttempted = false
    try {
      addAttempted = true
      await requireGit(project, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-B', info.branch, info.path, info.baseRef], createOpts.signal)
      if (createOpts.patch !== undefined) {
        if (createOpts.threeWay) await applyRebasePatch(info.path, createOpts.patch, createOpts.signal)
        else await applyPatchImpl(info.path, createOpts.patch, createOpts.signal)
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TRIDENT_PROJECT_ROOT: project,
        TRIDENT_WORKTREE: info.path,
        TRIDENT_TASK_ID: info.name,
        ...createOpts.env,
      }
      for (const command of createOpts.setup) await runSetup(command, info.path, env, createOpts.signal)
      return info
    } catch (error) {
      if (error instanceof TridentError && /SIGKILL.*仍未退出/u.test(error.message)) {
        throw new TridentError('adapter_failed', error.message, { quarantinedWorktree: info })
      }
      if (addAttempted) {
        try {
          await removeAt(info, true)
        } catch (cleanupError) {
          opts.logger.error('worktree 创建失败后的清理也失败', {
            path: info.path,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          })
          throw new TridentError('internal', `worktree 创建失败，且残留无法清理：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`, {
            cause: error instanceof Error ? error.message : String(error),
          })
        }
      }
      throw error instanceof TridentError
        ? error
        : new TridentError('internal', error instanceof Error ? error.message : String(error))
    }
  }

  const applyRebasePatch = async (dir: string, patch: string, signal?: AbortSignal): Promise<void> => {
    if (patch.length === 0) return
    const temp = await mkdtemp(path.join(tmpdir(), 'trident-rebase-'))
    try {
      const file = path.join(temp, 'change.patch')
      await writeFile(file, patch)
      const result = await runGit(dir, ['apply', '--3way', '--binary', file], signal)
      if (result.code === 0) return
      const unmerged = await requireGit(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], signal)
      const files = nulFields(unmerged.stdout)
      // Git also reports failures that never created an unmerged index entry.
      for (const line of `${result.stderr}\n${result.stdout}`.split('\n')) {
        const failed = /^error: patch failed: (.+):\d+$/u.exec(line)
          ?? /^error: (.+): (?:patch does not apply|already exists|does not exist|does not match|cannot read)/u.exec(line)
        if (failed?.[1]) files.push(failed[1])
      }
      const conflicts = sortedUnique(files)
      throw new TridentError('conflict', `补丁重建冲突：${conflicts.join('、')}\n${errorText(result)}`, { files: conflicts })
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  const applyPatchImpl = async (
    dir: string,
    patch: string,
    signal?: AbortSignal,
    allowDisposing = false,
  ): Promise<void> => {
    if (!allowDisposing) ensureOpen()
    if (patch.length === 0) return
    const temp = await mkdtemp(path.join(tmpdir(), 'trident-patch-'))
    const file = path.join(temp, 'change.patch')
    try {
      await writeFile(file, patch)
      const checked = await runGit(dir, ['apply', '--check', '--binary', file], signal, allowDisposing)
      if (checked.code !== 0) {
        throw new TridentError('conflict', `补丁无法应用，工作区未作修改：${errorText(checked)}`)
      }
      const applied = await runGit(dir, ['apply', '--binary', file], signal, allowDisposing)
      if (applied.code !== 0) {
        throw new TridentError('conflict', `补丁应用失败：${errorText(applied)}`)
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  const trackOperation = <T>(operation: Promise<T>): Promise<T> => {
    const tracked = operation.catch((error: unknown) => { throw TridentError.from(error) })
    operations.add(tracked)
    void tracked.then(
      () => operations.delete(tracked),
      () => operations.delete(tracked),
    )
    return tracked
  }

  const privateGit = async (target: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> => {
    const result = await runGit(target, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], signal, false, env)
    if (result.code !== 0) throw new TridentError('conflict', `无法捕获目标树：${errorText(result)}`)
    return scalar(result.stdout)
  }

  const capture = async (target: string, signal?: AbortSignal): Promise<{ fingerprint: string; tree: string; head: string }> => {
    ensureOpen()
    const temp = await mkdtemp(path.join(tmpdir(), 'trident-index-'))
    const index = path.join(temp, 'index')
    const env = { GIT_INDEX_FILE: index }
    try {
      const head = scalar((await requireGit(target, ['rev-parse', 'HEAD'], signal)).stdout)
      const indexPath = scalar((await requireGit(target, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], signal)).stdout)
      if (await pathExists(indexPath)) await copyFile(indexPath, index)
      else await privateGit(target, ['read-tree', head], env, signal)
      const staged = await pathExists(indexPath) ? await readFile(indexPath) : Buffer.alloc(0)
      const tracked = nulFields(await privateGit(target, ['ls-files', '--cached', '-z'], env, signal))
      // Source index hints must not hide working content from a verification snapshot.
      for (let offset = 0; offset < tracked.length; offset += 128) {
        await privateGit(target, ['update-index', '--no-assume-unchanged', '--no-skip-worktree', '--', ...tracked.slice(offset, offset + 128)], env, signal)
      }
      await privateGit(target, ['-c', 'core.filemode=true', 'add', '-A', '--', '.'], env, signal)
      const tree = await privateGit(target, ['write-tree'], env, signal)
      const indexHash = createHash('sha256').update(staged).digest('hex')
      const raw = createHash('sha256')
      const files = sortedUnique(nulFields((await requireGit(target, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], signal)).stdout))
      for (const file of files) {
        if (signal?.aborted) throw cancelled()
        const absolute = path.join(target, file)
        let entry
        try { entry = await lstat(absolute) }
        catch (error) { if ((error as { code?: string }).code === 'ENOENT') continue; throw error }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue
        const content = entry.isSymbolicLink() ? Buffer.from(await readlink(absolute)) : await readFile(absolute)
        raw.update(JSON.stringify([file, entry.isSymbolicLink() ? 'link' : entry.mode & 0o111, content.length]))
        raw.update(content)
      }
      return { fingerprint: JSON.stringify([head, indexHash, JSON.stringify([tree, raw.digest('hex')])]), tree, head }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  const beginDisposal = (): void => {
    if (disposing) return
    disposing = true
    shutdown.abort()
    for (const controller of gitControllers) controller.abort()
    for (const { child } of setups) signalTree(child, 'SIGTERM')
  }

  const disposeImpl = async (): Promise<void> => {
    beginDisposal()
    const setupEntries = [...setups]
    for (const { child } of setupEntries) signalTree(child, 'SIGTERM')
    const survivors: number[] = []
    await Promise.all(setupEntries.map(async ({ child, closed }) => {
      const outcome = await awaitGroupExit(child)
      if (outcome === 'survived') {
        survivors.push(child.pid ?? -1)
        return
      }
      await awaitCloseGrace(child, closed)
    }))
    await Promise.allSettled([...gitCalls])
    await Promise.allSettled([...operations])
    if (survivors.length > 0) {
      throw new TridentError('adapter_failed', `setup 进程组在 SIGKILL 后仍未退出：${survivors.join(', ')}`)
    }
  }

  return {
    verifySnapshot(snapshot, signal) {
      return trackOperation((async () => {
        try {
          const ref = scalar((await requireGit(snapshot.project, ['rev-parse', '--verify', `${snapshot.ref}^{commit}`], signal)).stdout)
          const tree = scalar((await requireGit(snapshot.project, ['rev-parse', `${snapshot.commit}^{tree}`], signal)).stdout)
          const expected = JSON.parse((JSON.parse(snapshot.fingerprint) as string[])[2]) as string[]
          if (ref !== snapshot.commit || tree !== expected[0]) throw new TridentError('conflict', '验证快照身份已变化，禁止应用。')
        } catch (error) {
          const failure = TridentError.from(error)
          if (failure.code === 'cancelled') throw failure
          throw new TridentError('conflict', `无法确认原始快照身份：${failure.message}`)
        }
      })())
    },
    withTargetLock(target, operation, signal) {
      return trackOperation((async () => {
        ensureOpen()
        const key = await canonicalProject(target)
        const previous = targetLocks.get(key) ?? Promise.resolve()
        let release = (): void => {}
        const held = new Promise<void>((resolve) => { release = resolve })
        const tail = previous.catch(() => {}).then(() => held)
        targetLocks.set(key, tail)
        try {
          const waiting = AbortSignal.any([shutdown.signal, ...(signal ? [signal] : [])])
          await new Promise<void>((resolve, reject) => {
            const onAbort = (): void => { cleanup(); reject(cancelled()) }
            const cleanup = (): void => waiting.removeEventListener('abort', onAbort)
            waiting.addEventListener('abort', onAbort, { once: true })
            if (waiting.aborted) onAbort()
            else void previous.then(() => { cleanup(); resolve() }, (error: unknown) => { cleanup(); reject(error) })
          })
          ensureOpen()
          if (signal?.aborted) throw cancelled()
          return await operation()
        } finally {
          release()
          void tail.then(() => { if (targetLocks.get(key) === tail) targetLocks.delete(key) })
        }
      })())
    },
    fingerprint(target, signal) {
      return trackOperation(capture(target, signal).then((result) => result.fingerprint))
    },
    snapshot(snapshotOpts) {
      return trackOperation((async () => {
        validateName(snapshotOpts.name)
        const project = await canonicalProject(snapshotOpts.project)
        const before = await capture(snapshotOpts.target, snapshotOpts.signal)
        const ref = `refs/trident/snapshots/${snapshotOpts.name}-${randomUUID()}`
        const env = {
          GIT_AUTHOR_NAME: 'Trident', GIT_AUTHOR_EMAIL: 'trident@localhost',
          GIT_COMMITTER_NAME: 'Trident', GIT_COMMITTER_EMAIL: 'trident@localhost',
        }
        const commit = await privateGit(snapshotOpts.target, ['commit-tree', before.tree, '-p', before.head, '-m', 'Trident verification snapshot'], env, snapshotOpts.signal)
        if ((await capture(snapshotOpts.target, snapshotOpts.signal)).fingerprint !== before.fingerprint) {
          throw new TridentError('conflict', '捕获快照期间目标树已变化，请重试。')
        }
        try {
          await requireGit(project, ['-c', 'core.hooksPath=/dev/null', 'update-ref', ref, commit], snapshotOpts.signal)
        } catch (error) {
          await requireGit(project, ['-c', 'core.hooksPath=/dev/null', 'update-ref', '-d', ref], undefined, true)
          throw error
        }
        return { project, ref, commit, fingerprint: before.fingerprint }
      })())
    },
    createFromSnapshot(options) {
      return trackOperation(createImpl({ ...options, project: options.snapshot.project, baseRef: options.snapshot.commit }))
    },
    async removeSnapshot(snapshot) {
      if (!snapshot.ref.startsWith('refs/trident/snapshots/')) throw new TridentError('bad_request', '拒绝删除非私有快照引用。')
      await requireGit(snapshot.project, ['-c', 'core.hooksPath=/dev/null', 'update-ref', '-d', snapshot.ref], undefined, true)
    },
    async preflight(project, protectedFiles, signal) {
      ensureOpen()
      const canonical = await canonicalProject(project)
      const topResult = await runGit(canonical, ['rev-parse', '--show-toplevel'], signal)
      if (topResult.code !== 0) {
        throw new TridentError('bad_request', `项目不是 Git 仓库：${errorText(topResult)}。请传入仓库根目录。`)
      }
      const top = await canonicalProject(scalar(topResult.stdout))
      if (top !== canonical) {
        throw new TridentError('bad_request', `项目路径必须是 Git 仓库根目录；当前仓库根目录是 ${top}。`)
      }

      const ignored = await runGit(canonical, ['check-ignore', '-q', '.trident/worktrees/probe'], signal)
      if (ignored.code !== 0) {
        throw new TridentError('bad_request', '`.trident/` 没有被 .gitignore 忽略。请先加入忽略规则并提交，避免主仓库把嵌套 worktree 收进去。')
      }

      const dirty = await dirtyFilesImpl(canonical, signal)
      const protectedDirty = dirty.filter((file) => protectedFiles.some((glob) => matchGlob(glob, file)))
      if (protectedDirty.length > 0) {
        throw new TridentError('bad_request', `以下受保护文件有未提交改动，请先提交或还原后再派发任务：\n${protectedDirty.join('\n')}`)
      }
      const headResult = await requireGit(canonical, ['rev-parse', 'HEAD'], signal)
      return { baseRef: scalar(headResult.stdout) }
    },

    async head(project, signal) {
      ensureOpen()
      const result = await requireGit(project, ['rev-parse', 'HEAD'], signal)
      return scalar(result.stdout)
    },

    async dirtyFiles(project, signal) {
      ensureOpen()
      return dirtyFilesImpl(project, signal)
    },

    create(createOpts) {
      return trackOperation(createImpl({ ...createOpts, threeWay: true }))
    },

    rebuildInPlace(info, options) {
      return trackOperation((async () => {
        ensureOpen()
        validateName(info.name)
        validateBaseRef(options.baseRef)
        const root = await managedRoot(info.project, false)
        if (info.path !== path.join(root, info.name) || info.branch !== `trident/${info.name}`
          || await realpath(info.path) !== info.path) {
          throw new TridentError('conflict', '重建工作区的路径或分支不匹配。')
        }
        await requireGit(info.path, ['-c', 'core.hooksPath=/dev/null', 'checkout', '-f', '-B', info.branch, options.baseRef], options.signal)
        await requireGit(info.path, ['clean', '-fd'], options.signal)
        await applyRebasePatch(info.path, options.patch, options.signal)
        const env = { ...process.env, TRIDENT_PROJECT_ROOT: info.project, TRIDENT_WORKTREE: info.path,
          TRIDENT_TASK_ID: info.name, ...options.env }
        for (const command of options.setup) await runSetup(command, info.path, env, options.signal)
        return { ...info, baseRef: options.baseRef }
      })())
    },

    async changedFiles(info, signal) {
      ensureOpen()
      validateBaseRef(info.baseRef)
      await requireGit(info.path, ['add', '-N', '-A'], signal)
      const result = await requireGit(info.path, ['diff', '--name-only', '--no-renames', '-z', info.baseRef], signal)
      return sortedUnique(nulFields(result.stdout))
    },

    async diff(info, signal) {
      ensureOpen()
      validateBaseRef(info.baseRef)
      await requireGit(info.path, ['add', '-N', '-A'], signal)
      const result = await requireGit(info.path, ['diff', '--binary', '--no-renames', info.baseRef], signal)
      return result.stdout
    },

    async diffStat(info, signal) {
      ensureOpen()
      validateBaseRef(info.baseRef)
      await requireGit(info.path, ['add', '-N', '-A'], signal)
      const result = await requireGit(info.path, ['diff', '--stat', '--no-renames', info.baseRef], signal)
      return result.stdout
    },

    applyPatch(dir, patch, signal) {
      return trackOperation(applyPatchImpl(dir, patch, signal))
    },

    applyToProject(project, patch) {
      return trackOperation((async () => {
        ensureOpen()
        await applyPatchImpl(project, patch, undefined, true)
      })())
    },

    async remove(info) {
      ensureOpen()
      await removeAt(info, false)
    },

    async reconcile(project, keep, signal, keepSnapshotRefs = []) {
      ensureOpen()
      const canonical = await canonicalProject(project)
      const root = await managedRoot(canonical, true)
      const kept = new Set(keep)
      const failures: string[] = []
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || kept.has(entry.name)) continue
        if (!SAFE_NAME.test(entry.name) || DOTS_ONLY.test(entry.name)) {
          opts.logger.warn('跳过名称不合法的 worktree 残留', { name: entry.name })
          continue
        }
        if (!HUB_WORKTREE_NAME.test(entry.name)) {
          // Not ours to judge: a person or another session put it there, so "no task owns it" says nothing.
          opts.logger.info('不是 hub 创建的 worktree 目录，已保留', { name: entry.name })
          continue
        }
        try {
          await removeAt({
            project: canonical,
            name: entry.name,
            path: path.join(root, entry.name),
            branch: `trident/${entry.name}`,
            baseRef: '',
          }, false, signal)
        } catch (error) {
          if (error instanceof TridentError && error.code === 'cancelled') throw error
          const message = error instanceof Error ? error.message : String(error)
          failures.push(`${entry.name}：${message}`)
          opts.logger.warn('无法清理 worktree 残留，继续处理其它条目', {
            name: entry.name,
            error: message,
          })
        }
      }
      try {
        await requireGit(canonical, ['worktree', 'prune'], signal)
      } catch (error) {
        if (error instanceof TridentError && error.code === 'cancelled') throw error
        failures.push(`最终 prune：${error instanceof Error ? error.message : String(error)}`)
      }
      const refs = await requireGit(canonical, ['for-each-ref', '--format=%(refname)', 'refs/trident/snapshots/'], signal)
      for (const ref of refs.stdout.trim().split('\n').filter(Boolean)) {
        if (!keepSnapshotRefs.includes(ref)) await requireGit(canonical, ['-c', 'core.hooksPath=/dev/null', 'update-ref', '-d', ref], signal)
      }
      if (failures.length > 0) {
        throw new TridentError('internal', `以下 worktree 残留无法清理：\n${failures.join('\n')}`)
      }
    },

    async runDir(project, taskId) {
      ensureOpen()
      validateName(taskId, 'taskId')
      const canonical = await canonicalProject(project)
      const dir = path.join(canonical, '.trident', 'runs', taskId)
      await mkdir(dir, { recursive: true })
      return dir
    },

    beginDispose() {
      beginDisposal()
    },

    async dispose() {
      await disposeImpl()
    },
  }
}
