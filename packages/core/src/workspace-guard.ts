/**
 * Which directories a session may name as its working directory, and how the
 * host opens files inside one on an agent's behalf.
 *
 * Two of the three runtimes change files without asking — dsh under its
 * `workspace-write` mode, Codex under the sandbox Trident starts it in — and
 * both treat the session directory as the root of what a turn may write. The
 * directory used to be passed through unchecked, so a session opened on the
 * home directory handed an agent everything in it, and one opened on `/` —
 * where an MCP bridge started by a desktop app runs, and what `trident_ask`
 * used when no directory was given — handed it the disk.
 *
 * The directory rule is about scope, not a second sandbox: what a turn may
 * touch inside the directory is still the runtime's own sandbox's call. The
 * exception is file access the host performs itself for an ACP agent, which no
 * runtime sandbox covers; `openInsideDirectory` is the only way to do that.
 *
 * @module @trident/core/workspace-guard
 */
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { TridentError } from '@trident/protocol'

/** Home folders that hold many unrelated things; a project inside one is fine. */
const BROAD_HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public']

/** Under home: credentials, agent and tool configuration, application data. */
const PROTECTED_HOME_DIRS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.local',
  '.codex', '.claude', '.gemini', '.dsh', '.trident', 'Library',
]

/**
 * System locations. Several are symlinks into `/private` on macOS, so every
 * entry is resolved before comparing; entries that do not exist on this
 * machine are skipped, which is what lets the Linux ones share the list.
 */
const PROTECTED_SYSTEM_DIRS = [
  '/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/opt', '/dev', '/cores',
  '/etc', '/var/db', '/var/root', '/var/lib', '/boot', '/proc', '/sys', '/root',
]

/** Where disks are mounted. The mount point, or one volume's root, is as broad as a disk. */
const VOLUME_MOUNT_DIRS = ['/Volumes', '/mnt', '/media']

export type WorkingDirectoryOptions = {
  /** The user's home directory. Defaults to `os.homedir()`; tests pass their own. */
  home?: string
  /** Where disks are mounted. Defaults to /Volumes, /mnt and /media; tests pass their own. */
  mountDirs?: readonly string[]
  /**
   * Trident's own state directories. Refused as a working directory, anywhere
   * inside one, and as any folder that contains one: an agent working there
   * could rewrite the transcripts or the access token.
   */
  dataDirs?: readonly string[]
}

/** The path with symlinks and letter case resolved, or null if it does not resolve. */
const canonical = async (target: string): Promise<string | null> => {
  try {
    // Unlike the JavaScript `fs.realpathSync`, this also resolves letter case on
    // a case-insensitive volume — `/users/NAME` comes back as `/Users/NAME` — so
    // the comparisons below cannot be sidestepped by spelling a path differently.
    return await realpath(target)
  } catch {
    return null
  }
}

const resolveAll = (candidates: readonly string[]): Promise<(string | null)[]> =>
  Promise.all(candidates.map((candidate) => canonical(candidate)))

const isWithin = (child: string, parent: string): boolean => {
  if (child === parent) return true
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
  return child.startsWith(prefix)
}

const refusal = (message: string): TridentError => new TridentError('bad_request', message)

const escapes = (requested: string): TridentError =>
  new TridentError('bad_request', `Path escapes session cwd: ${requested}`)

/**
 * Returns the canonical form of `cwd`, or throws `bad_request` with a message
 * for whoever chose the directory — a person in the UI or an agent calling
 * through MCP — saying why it was refused and what to pick instead.
 */
export async function assertSafeWorkingDirectory(
  cwd: string,
  opts: WorkingDirectoryOptions = {},
): Promise<string> {
  if (typeof cwd !== 'string' || cwd.trim().length === 0 || !path.isAbsolute(cwd)) {
    throw refusal(`工作目录必须是绝对路径，收到的是「${String(cwd)}」。`)
  }
  const resolved = await canonical(cwd)
  const info = resolved === null ? null : await stat(resolved).catch(() => null)
  if (resolved === null || info === null || !info.isDirectory()) {
    throw refusal(`工作目录「${cwd}」不存在，或者不是文件夹。`)
  }

  const shown = resolved === cwd ? `「${cwd}」` : `「${cwd}」（实际位置 ${resolved}）`
  const homeInput = opts.home ?? homedir()
  const home = (await canonical(homeInput)) ?? path.resolve(homeInput)
  // All at once: this runs before every turn, and resolved one after another it
  // was some forty sequential filesystem calls.
  const [broad, mounts, protectedDirs, dataDirs] = await Promise.all([
    resolveAll(BROAD_HOME_FOLDERS.map((name) => path.join(home, name))),
    resolveAll(opts.mountDirs ?? VOLUME_MOUNT_DIRS),
    resolveAll([...PROTECTED_SYSTEM_DIRS, ...PROTECTED_HOME_DIRS.map((name) => path.join(home, name))]),
    resolveAll(opts.dataDirs ?? []),
  ])

  if (isWithin(home, resolved)) {
    throw refusal(
      `出于安全考虑，不能把${shown}当作工作目录：它包含了整个用户目录。请选一个具体的项目文件夹。`,
    )
  }
  const broadIndex = broad.findIndex((folder) => folder === resolved)
  if (broadIndex >= 0) {
    throw refusal(
      `出于安全考虑，不能把${shown}当作工作目录：整个「${BROAD_HOME_FOLDERS[broadIndex]}」文件夹范围太大。请选里面一个具体的项目文件夹。`,
    )
  }
  for (const mount of mounts) {
    if (mount !== null && (resolved === mount || path.dirname(resolved) === mount)) {
      throw refusal(
        `出于安全考虑，不能把${shown}当作工作目录：它是磁盘卷的挂载点或一个卷的根目录，范围太大。请选里面一个具体的项目文件夹。`,
      )
    }
  }
  for (const dir of protectedDirs) {
    if (dir === null) continue
    if (isWithin(resolved, dir)) {
      throw refusal(
        `出于安全考虑，不能在${shown}里运行 agent：它在「${dir}」里面，那里放的是系统文件、凭据或 agent 自己的配置。`,
      )
    }
    if (isWithin(dir, resolved)) {
      throw refusal(
        `出于安全考虑，不能把${shown}当作工作目录：它包含了「${dir}」，那里放的是系统文件、凭据或 agent 自己的配置。请选一个具体的项目文件夹。`,
      )
    }
  }
  for (const dir of dataDirs) {
    if (dir === null) continue
    if (isWithin(resolved, dir)) {
      throw refusal(`不能在${shown}里运行 agent：这是 Trident 保存会话记录的目录。请选一个项目文件夹。`)
    }
    if (isWithin(dir, resolved)) {
      throw refusal(
        `出于安全考虑，不能把${shown}当作工作目录：它包含了 Trident 保存会话记录和访问令牌的目录「${dir}」。请选一个项目文件夹，或者把 Trident 的数据目录放到别处。`,
      )
    }
  }

  return resolved
}

/**
 * Resolves a path an agent asked the host to read or write, relative to the
 * session directory — which must be the canonical path the session recorded —
 * and throws unless it lands inside that directory once links are followed.
 *
 * Checking the spelling is not enough. The host performs these reads and writes
 * itself, outside every runtime's sandbox, and opening a path follows links: a
 * link inside the project that points at ~/.ssh turns `outside/authorized_keys`
 * into a write under ~/.ssh, and a lexical check waves it through.
 */
export async function resolveInsideDirectory(directory: string, requested: string): Promise<string> {
  const root = await canonical(directory)
  if (root === null) {
    throw new TridentError('bad_request', `Session directory no longer exists: ${directory}`)
  }
  // If the recorded directory resolves anywhere else now, it was swapped for a
  // link, and checking containment against wherever it points would bless that.
  if (root !== directory) {
    throw new TridentError('bad_request', `Session directory now resolves elsewhere: ${directory} → ${root}`)
  }
  const target = path.resolve(root, requested)
  let existing = target
  const missing: string[] = []
  let real = await canonical(existing)
  while (real === null) {
    // Only a name that is not there at all can be treated as not created yet. A
    // link that points nowhere is there, and becomes a way out the moment
    // something appears at its target.
    if (await lstat(existing).then(() => true, () => false)) throw escapes(requested)
    const parent = path.dirname(existing)
    if (parent === existing) break
    missing.unshift(path.basename(existing))
    existing = parent
    real = await canonical(existing)
  }
  const landed = real === null ? target : path.join(real, ...missing)
  if (!isWithin(landed, root)) throw escapes(requested)
  return landed
}

/** Stops an open from following a link at its last step, or blocking on a FIFO. */
const OPEN_GUARDS = (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)

/**
 * Opens an already resolved path for the host and proves it is still the file
 * inside `directory` (canonical) that the resolution found.
 *
 * Any directory on the way can be swapped for a link between resolving a path
 * and opening it, and O_NOFOLLOW only guards the last step. So the file that
 * was actually opened must be the one the path resolves to afterwards — same
 * device and inode — and that must still be inside. A write is not truncated
 * until then, so a file reached through a swap is left as it was; the most such
 * a swap can leave behind is an empty file created where it pointed.
 */
export async function openResolvedInsideDirectory(
  directory: string,
  landed: string,
  requested: string,
  access: 'read' | 'write',
): Promise<FileHandle> {
  const flags = access === 'read'
    ? fsConstants.O_RDONLY | OPEN_GUARDS
    : fsConstants.O_WRONLY | fsConstants.O_CREAT | OPEN_GUARDS
  const handle = await open(landed, flags, 0o666)
  try {
    const opened = await handle.stat()
    const real = await canonical(landed)
    const current = real === null ? null : await stat(real).catch(() => null)
    if (
      real === null
      || current === null
      || !isWithin(real, directory)
      || current.dev !== opened.dev
      || current.ino !== opened.ino
    ) {
      throw escapes(requested)
    }
    if (!opened.isFile()) {
      throw new TridentError('bad_request', `Not a regular file: ${requested}`)
    }
    if (access === 'write') {
      // Another name for the same file can live outside the directory, and a
      // write through this name would change that file as well.
      if (opened.nlink > 1) {
        throw new TridentError('bad_request', `Refusing to write a file that has other links: ${requested}`)
      }
      await handle.truncate(0)
    }
    return handle
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/** `resolveInsideDirectory` and `openResolvedInsideDirectory` together; the handle is the caller's to close. */
export async function openInsideDirectory(
  directory: string,
  requested: string,
  access: 'read' | 'write',
): Promise<FileHandle> {
  const landed = await resolveInsideDirectory(directory, requested)
  return openResolvedInsideDirectory(directory, landed, requested, access)
}
