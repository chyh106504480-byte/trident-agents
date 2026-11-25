import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_HUB_URL = 'http://127.0.0.1:4317'
const HEALTH_TIMEOUT_MS = 3_000
// Ledger waits beyond two hours are almost always forgotten decisions.
const STALE_DECISION_MS = 2 * 60 * 60 * 1000

/** Keeps SessionStart reminders focused on decisions likely to have been forgotten. */
export function staleDecisionsMessage(tasks, now) {
  if (!Array.isArray(tasks) || !Number.isFinite(now)) return ''
  const stale = tasks.filter((task) => (
    task !== null && typeof task === 'object' && !Array.isArray(task)
    && typeof task.id === 'string' && typeof task.title === 'string'
    && Number.isFinite(task.updatedAt)
    && (task.status === 'awaiting_acceptance' || task.status === 'needs_attention')
    && now - task.updatedAt >= STALE_DECISION_MS
  )).sort((a, b) => a.updatedAt - b.updatedAt)
  if (!stale.length) return ''

  const lines = stale.map((task) => {
    const hours = Math.floor((now - task.updatedAt) / (60 * 60 * 1000))
    const elapsed = hours < 48 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`
    const reason = task.status === 'awaiting_acceptance'
      ? '待验收'
      : `需要决定${typeof task.attention?.reason === 'string' ? `：${task.attention.reason}` : ''}`
    return `${task.id} ${task.title}（已等 ${elapsed}，${reason}）`.replace(/[\r\n]+/gu, ' ')
  })
  return [
    `有 ${stale.length} 个任务在等你决定，已经停了 2 小时以上：`,
    ...lines,
    '请用 trident_task_report 查看报告，再用 trident_task_decide 处理。',
  ].join('\n')
}

/** Bounds the optional reminder query so it cannot delay session startup indefinitely. */
export async function fetchStaleDecisions({ url, token, project, signal, now = Date.now(), fetch: request = globalThis.fetch }) {
  try {
    const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const query = new URLSearchParams({ project, parent: 'none', limit: '100' })
    query.append('status', 'awaiting_acceptance')
    query.append('status', 'needs_attention')
    const response = await request(`${url.replace(/\/+$/, '')}/api/tasks?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: requestSignal,
    })
    if (!response.ok) return ''
    return staleDecisionsMessage(await response.json(), now)
  } catch {
    return ''
  }
}

/** Resolves Trident state storage with the same environment precedence as the hub. */
export function resolveDataDir(env = process.env, home = homedir()) {
  if (env.TRIDENT_DATA_DIR) return env.TRIDENT_DATA_DIR
  return env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'trident') : join(home, '.trident')
}

/** Names the checkout to start the hub from: the plugin option, else the root the hub last recorded. */
async function tridentRootFor(env, dataDir, read) {
  const option = env.CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT?.trim()
  if (option && isAbsolute(option)) return option
  try {
    const recorded = (await read(join(dataDir, 'repo-root'), 'utf8')).trim()
    if (recorded && isAbsolute(recorded)) return recorded
  } catch {
    // Fall through to a generic hint.
  }
  return 'Trident 仓库目录'
}

/** Returns the silent-or-actionable message for the SessionStart hook state. */
export function sessionCheckMessage({ projectHasConfig, hubHealthy, tridentRoot }) {
  if (!projectHasConfig || hubHealthy) return ''
  return `Trident Hub 未运行。\n请在 ${tridentRoot} 中运行 npm run hub -- start`
}

/** Checks the lightweight hub endpoint, falling back for older hub versions. */
export async function checkHubHealth({ url, token, signal }) {
  const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    let response = await fetch(`${url.replace(/\/+$/, '')}/api/ping`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: requestSignal,
    })
    if (response.status === 404) {
      response = await fetch(`${url.replace(/\/+$/, '')}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: requestSignal,
      })
    }
    return response.ok
  } catch (error) {
    // A refused connection is the usual shape of a stopped hub; anything else stays an error.
    if (error?.cause?.code === 'ECONNREFUSED') return false
    throw error
  }
}

/** Runs the hook while allowing tests to replace environment, filesystem and network access. */
export async function runSessionCheck(options = {}) {
  const env = options.env ?? process.env
  const read = options.readFile ?? readFile
  const healthCheck = options.healthCheck ?? checkHubHealth
  const listStaleDecisions = options.listStaleDecisions ?? fetchStaleDecisions
  const print = options.print ?? ((message) => process.stdout.write(`${message}\n`))

  try {
    const projectDir = env.CLAUDE_PROJECT_DIR
    if (!projectDir) return ''

    await read(join(projectDir, 'trident.org.json'), 'utf8')
    const dataDir = resolveDataDir(env, options.home)
    const token = (await read(join(dataDir, 'token'), 'utf8')).trim()
    if (!token) return ''

    const hubHealthy = await healthCheck({
      url: env.TRIDENT_URL ?? DEFAULT_HUB_URL,
      token,
      signal: options.signal,
    })
    const message = hubHealthy
      ? await listStaleDecisions({
        url: env.TRIDENT_URL ?? DEFAULT_HUB_URL,
        token,
        project: projectDir,
        signal: options.signal,
        now: options.now ?? Date.now(),
        fetch: options.fetch,
      })
      : sessionCheckMessage({ projectHasConfig: true, hubHealthy, tridentRoot: await tridentRootFor(env, dataDir, read) })
    if (message) print(message)
    return message
  } catch {
    return ''
  }
}

/** True when the module at `moduleUrl` is the process entry; real paths, since /tmp and /private/tmp are one place. */
export function isEntryPoint(moduleUrl, entry = process.argv[1]) {
  try {
    return entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

if (isEntryPoint(import.meta.url)) {
  void runSessionCheck()
}
