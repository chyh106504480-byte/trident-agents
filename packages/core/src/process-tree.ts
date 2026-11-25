/**
 * Process-group lifecycle helpers shared by every spawner in the hub.
 *
 * Each agent runtime is a supervisor, not a leaf: `codexctl.py` spawns
 * `codex exec`; `codex exec` spawns the shell commands the model asks for; a
 * `dsh`/`claude-code-acp` process spawns its own tool subprocesses. Signalling
 * only the direct child therefore leaves grandchildren running — still editing
 * the working tree — after Trident believes it has shut down.
 *
 * The unit of completion is the process GROUP. Spawn with `detached: true` so
 * the child leads its own group, then signal and wait on that group.
 *
 * Gemini additionally watches descendants by parent PID and birth identity, so
 * observed children remain owned after setsid()/setpgid(). Sampling cannot observe
 * a short-lived double-fork between snapshots. Cleanup is best effort: OS sandbox
 * permissions bound Gemini writes even when lineage cannot be recovered.
 * Other runtimes retain their existing process-group lifecycle.
 *
 * @module @trident/core/process-tree
 */
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/** Node reports "no such process" this way; anything else is a real failure. */
const isNoSuchProcess = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ESRCH'

/**
 * Whether the process group led by `pid` still has a member alive.
 *
 * Only `ESRCH` proves absence. `EPERM` means the group exists but is not ours to
 * signal, and swallowing it would report a live group as gone.
 */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (isNoSuchProcess(error)) return false
    return true
  }
}

/**
 * Signals a child and everything it spawned. Falls back to the direct child when
 * no group formed (a spawn that failed before `setsid`, or a platform without
 * process groups).
 */
export function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (trees.has(child)) {
    void signalTracked(child, signal)
    // A lost identity is not permission to fall back to a possibly reused PGID.
    // Only members whose birth identity still matches may receive a signal.
    return
  }
  const pid = child.pid
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Either no such group (the child never became a group leader) or the
      // group refused the signal. Both fall through to the direct child, which
      // is a no-op when the process is already gone.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Already gone.
  }
}

/** Outcome of waiting for a process group to disappear. */
export type GroupExit = 'exited' | 'killed' | 'survived'

/**
 * Waits for a child's whole process group to disappear, escalating to SIGKILL.
 *
 * @param graceMs - how long the group may take to honour the polite signal.
 * @param killMs - how long to wait after SIGKILL before giving up.
 * @returns `exited` when it left on its own, `killed` when SIGKILL was needed,
 *   `survived` when an untracked group outlives both deadlines. Tracked Gemini
 *   descendants are reclaimed best effort without requiring proof of absence.
 */
export async function awaitGroupExit(
  child: ChildProcess,
  graceMs = 5_000,
  killMs = 3_000,
): Promise<GroupExit> {
  const pid = child.pid
  if (pid === undefined) return 'exited'

  const poll = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50))

  await signalTracked(child, 'SIGTERM')
  const tracked = trees.has(child)
  const alive = async (): Promise<boolean> => tracked
    ? await trackedAlive(child)
    : groupAlive(pid)
  const graceDeadline = Date.now() + graceMs
  while (await alive()) {
    if (Date.now() > graceDeadline) break
    await poll()
  }
  if (!await alive()) {
    releaseTree(child)
    return 'exited'
  }

  signalTree(child, 'SIGKILL')
  await signalTracked(child, 'SIGKILL')
  const killDeadline = Date.now() + killMs
  while (await alive()) {
    if (Date.now() > killDeadline) {
      if (!tracked) return 'survived'
      releaseTree(child)
      return 'killed'
    }
    await poll()
  }
  releaseTree(child)
  return 'killed'
}

/**
 * Waits for a group to disappear **without signalling it**. Used on the happy
 * path, where the child has exited normally and we only need to know when the
 * background work it left behind is finished, so a tracker can stop watching.
 *
 * @returns true when the group is gone, false when it outlived `budgetMs`.
 */
export async function whenGroupGone(child: ChildProcess, budgetMs = 30_000): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined) return true
  const deadline = Date.now() + budgetMs
  while (groupAlive(pid) || await trackedAlive(child)) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  releaseTree(child)
  return true
}

const execFileAsync = (command: string, args: string[], options: { timeout: number }): Promise<{ stdout: string }> =>
  new Promise((resolve, reject) => {
    execFile(command, args, { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error)
      else resolve({ stdout })
    })
  })
type TrackedTree = {
  members: Map<number, string>
  unidentifiedRoot: boolean
  sampling: Promise<void> | null
  timer: ReturnType<typeof setInterval>
}
const trees = new WeakMap<ChildProcess, TrackedTree>()
const birth = async (pid: number): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-p', String(pid), '-o', 'lstart=,stat='], { timeout: 1_000 })
    const value = stdout.trim()
    return !value || /\bZ\S*$/u.test(value) ? null : value.replace(/\s+\S+$/u, '')
  } catch (error) {
    if ((error as { code?: unknown; stderr?: string }).code === 1
      && !(error as { stderr?: string }).stderr?.trim()) return null
    throw error
  }
}
const sampleTree = (tree: TrackedTree): Promise<void> => {
  if (tree.sampling) return tree.sampling
  const work = (async () => {
    const deadline = Date.now() + 2_000
    const pending = [...tree.members.keys()]
    const seen = new Set<number>()
    while (pending.length > 0) {
      if (Date.now() > deadline || seen.size >= 4_096) {
        return
      }
      const pid = pending.shift()!
      if (seen.has(pid)) continue
      seen.add(pid)
      const current = await birth(pid)
      if (!current || current !== tree.members.get(pid)) {
        // Never signal a recycled PID; previously observed descendants stay tracked.
        tree.members.delete(pid)
        continue
      }
      let children: string
      try {
        children = (await execFileAsync('/usr/bin/pgrep', ['-P', String(pid)], { timeout: 1_000 })).stdout
      } catch (error) {
        if ((error as { code?: unknown; stderr?: string }).code === 1
          && !(error as { stderr?: string }).stderr?.trim()) continue
        throw error
      }
      for (const value of children.trim().split(/\s+/u)) {
        if (Date.now() > deadline || tree.members.size >= 4_096) {
          return
        }
        const child = Number(value)
        if (!Number.isSafeInteger(child) || child <= 0 || seen.has(child)) continue
        const identity = await birth(child)
        if (!identity) {
          // A child that vanished during enumeration may already have orphaned
          // another process outside the original group.
          continue
        }
        tree.members.set(child, identity)
        pending.push(child)
      }
    }
  })().catch(() => { /* A later snapshot may recover after transient inspection errors. */ })
  tree.sampling = work
  void work.finally(() => {
    tree.sampling = null
    if (tree.members.size === 0) clearInterval(tree.timer)
  })
  return work
}

/** Tracks descendants by birth identity, including those that leave the original process group. */
export async function trackProcessTree(child: ChildProcess): Promise<void> {
  if (trees.has(child) || child.pid === undefined) return
  let identity: string | null = null
  try { identity = await birth(child.pid) } catch { /* Enumeration is best effort; sandbox permissions remain in force. */ }
  const tree: TrackedTree = {
    members: new Map(identity ? [[child.pid, identity]] : []),
    unidentifiedRoot: identity === null,
    sampling: null,
    timer: setInterval(() => { void sampleTree(tree) }, 25),
  }
  tree.timer.unref()
  trees.set(child, tree)
  await sampleTree(tree)
}

const trackedAlive = async (child: ChildProcess): Promise<boolean> => {
  const tree = trees.get(child)
  if (!tree) return false
  await sampleTree(tree)
  return tree.members.size > 0
    || (tree.unidentifiedRoot && child.exitCode === null && child.signalCode === null)
}
const signalTracked = async (child: ChildProcess, signal: NodeJS.Signals): Promise<void> => {
  const tree = trees.get(child)
  if (!tree) return
  await sampleTree(tree)
  // A failed initial inspection must still allow cleanup of our live child handle.
  if (tree.unidentifiedRoot && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid!, signal) } catch { /* The group may not have formed. */ }
    try { child.kill(signal) } catch { /* The child may already have exited. */ }
  }
  const deadline = Date.now() + 5_000
  for (const [pid, identity] of [...tree.members].reverse()) {
    if (Date.now() > deadline) return
    try {
      if (await birth(pid) !== identity) continue
      // A shell may have become its own group leader after leaving the parent group.
      try { process.kill(-pid, signal) } catch { /* Not every descendant leads a group. */ }
      process.kill(pid, signal)
    } catch {
      // Exit races and permission errors do not prevent the remaining cleanup attempts.
    }
  }
}
const releaseTree = (child: ChildProcess): void => {
  const tree = trees.get(child)
  if (tree) clearInterval(tree.timer)
  trees.delete(child)
}
