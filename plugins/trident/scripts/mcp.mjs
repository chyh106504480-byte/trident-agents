import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEntryPoint, resolveDataDir } from './session-check.mjs'

const MCP_ENTRY = join('packages', 'mcp', 'dist', 'bin.js')
const KILL_GRACE_MS = 5_000

/**
 * Finds the Trident checkout whose MCP bridge this plugin should run. Claude Code copies the plugin
 * into its cache, so the checkout cannot be found relative to this file in a normal install: the
 * `trident_root` option wins when it names a built checkout, then the root the hub records on every
 * start, then the directory two levels up for a plugin loaded in place (`--plugin-dir`).
 */
export function resolveTridentRoot({
  env = process.env,
  home = homedir(),
  pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  exists = existsSync,
  read = (file) => readFileSync(file, 'utf8'),
} = {}) {
  const built = (root) => typeof root === 'string' && isAbsolute(root) && exists(join(root, MCP_ENTRY))
  // An unset option reaches us as an empty string or the literal placeholder; `built` rejects both.
  for (const option of [env.TRIDENT_ROOT, env.CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT]) {
    if (built(option?.trim())) return option.trim()
  }
  try {
    const recorded = read(join(resolveDataDir(env, home), 'repo-root')).trim()
    if (built(recorded)) return recorded
  } catch {
    // No hub has started on this machine yet.
  }
  const inPlace = resolve(pluginRoot, '..', '..')
  return built(inPlace) ? inPlace : null
}

/**
 * Turns this process into the bridge. Replacing the image keeps one process behind the pid the
 * MCP client watches, so its SIGTERM-then-SIGKILL reaches the bridge itself and nothing can be
 * left holding the stdio pipes. Only where `process.execve` does not exist, or rejects its
 * arguments before exec, does the bridge run as a child instead; a failed exec(2) itself aborts.
 */
function run() {
  const root = resolveTridentRoot()
  if (!root) {
    process.stderr.write(
      'trident-mcp: 找不到已构建的 Trident 仓库。请在 Trident 仓库里运行 npm run build 和 npm run hub -- install（hub 启动时会记下仓库位置），'
      + '或在插件设置里填写 trident_root。\n',
    )
    process.exit(1)
  }
  const bridge = join(root, MCP_ENTRY)
  if (typeof process.execve === 'function') {
    try {
      process.execve(process.execPath, [process.execPath, bridge], process.env)
    } catch (error) {
      process.stderr.write(`trident-mcp: exec failed, running the bridge as a child — ${error.message}\n`)
    }
  }
  const child = spawn(process.execPath, [bridge], { stdio: 'inherit', env: process.env })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      child.kill(signal)
      // A bridge that ignores the signal must not keep the client's stdio pipes open forever.
      setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref()
    })
  }
  child.on('error', (error) => {
    process.stderr.write(`trident-mcp: failed to start — ${error.message}\n`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (code !== null) process.exit(code)
    // Die of the same signal so the client sees how the bridge ended.
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
  })
}

if (isEntryPoint(import.meta.url)) run()
