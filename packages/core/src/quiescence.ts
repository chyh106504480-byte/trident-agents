/**
 * These snapshots prove only observed inactivity, not that a process cannot write later;
 * task processes start in the worktree, inherit its cwd, and are bounded by the worker sandbox.
 * Outward symlink targets (including the node_modules overlay) are outside that writable scope.
 */
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'

/** Evidence from a bounded, read-only process inspection. */
export type QuiescenceProof = { proven: boolean; detail: string }

/** Proves no observed process uses the worktree through cwd, open files or command arguments. */
export async function proveQuiescence(
  scope: { worktree: string | null },
  signal: AbortSignal,
  options: {
    command?: string; psCommand?: string; timeoutMs?: number
    /** Test seam: yields a listing in place of executing `command`, so fake listings never wait in the OS exec queue. */
    run?: (command: string, args: string[], signal: AbortSignal) => Promise<string>
  } = {},
): Promise<QuiescenceProof> {
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const timer = setTimeout(abort, options.timeoutMs ?? 20_000)
  const run = options.run
  const inspect = (command: string, args: string[]): Promise<string> => run ? run(command, args, controller.signal) : new Promise((resolve, reject) => {
    execFile(command, args, {
      signal: controller.signal, killSignal: 'SIGKILL', timeout: options.timeoutMs ?? 20_000,
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(command + ': ' + error.message))
      else if (stderr.trim()) reject(new Error(command + ': ' + stderr.trim()))
      else resolve(stdout)
    })
  })
  try {
    if (!scope.worktree) return { proven: false, detail: '缺少 worktree 路径' }
    const root = await realpath(scope.worktree)
    const prefix = root.endsWith(sep) ? root : root + sep
    const [files, processes] = await Promise.all([
      inspect(options.command ?? '/usr/sbin/lsof', ['-n', '-P', '-F0pfn']),
      inspect(options.psCommand ?? '/bin/ps', ['-ww', '-Ao', 'pid,command']),
    ])
    const processLines = processes.trim().split('\n')
    if (!/^PID\s+COMMAND$/u.test(processLines[0] ?? '')) return { proven: false, detail: '进程清单表头无效' }
    let sawSelf = false
    for (const line of processLines.slice(1)) {
      const match = /^\s*(\d+)\s+(.+)$/u.exec(line)
      if (!match) return { proven: false, detail: '无法解析进程清单中的记录' }
      if (match[1] === String(process.pid)) sawSelf = true
      if (match[2]!.includes(root) || match[2]!.includes(scope.worktree)) {
        return { proven: false, detail: `进程 ${match[1]} 的命令行引用 ${root}` }
      }
    }
    if (!sawSelf) return { proven: false, detail: '进程清单不完整' }
    // lsof reports the kernel's path for each vnode, so a raw prefix test finds every use of the
    // worktree. Paths elsewhere on the machine are skipped untouched: canonicalising them all is
    // slow, and one unreadable path in some unrelated process must not make every proof fail.
    const aliases = [...new Set([root, scope.worktree.replace(/\/+$/u, '')])]
    const inside = (path: string): boolean => aliases.some((alias) => path === alias || path.startsWith(alias + sep))
    let pid = ''
    let fd = ''
    let sawFile = false
    let sawOwnCwd = false
    for (const raw of files.split('\0')) {
      if (controller.signal.aborted) throw new Error('静止证明已取消或超时')
      const field = raw.replace(/^\n/u, '')
      if (field.startsWith('p')) { pid = field.slice(1); fd = '' }
      if (field.startsWith('f')) fd = field.slice(1)
      if (!field.startsWith('n')) continue
      const path = field.slice(1)
      if (!/^\d+$/u.test(pid) || !fd) return { proven: false, detail: '文件清单不完整' }
      // A cwd always has a path; any other nameless entry is a kernel object, never a worktree file.
      if (!path.startsWith('/')) {
        if (fd === 'cwd') return { proven: false, detail: `无法确认进程 ${pid} 的工作目录：${path}` }
        continue
      }
      sawFile = true
      if (pid === String(process.pid) && fd === 'cwd') sawOwnCwd = true
      if (inside(path)) return { proven: false, detail: `进程 ${pid} 正在使用 ${path}` }
    }
    if (!sawFile || !sawOwnCwd || controller.signal.aborted) return { proven: false, detail: '文件清单为空或证明已超时' }
    if (await realpath(scope.worktree) !== root) return { proven: false, detail: '证明期间 worktree 路径发生变化' }
    if (controller.signal.aborted) return { proven: false, detail: '静止证明已取消或超时' }
    return { proven: true, detail: '未发现使用 worktree 的进程' }
  } catch (error) {
    return { proven: false, detail: `静止检查失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    controller.abort()
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
