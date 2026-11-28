import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AgentDescriptor, AgentHealth, AgentId, ModelOption, QuotaHold, TridentEvent } from '@trident/protocol'
import { ANTIGRAVITY_LOGIN_REMEDY, antigravityEnabled, findAntigravityLogin } from './antigravity-sandbox.js'
import { mockDescriptor } from './mock-adapter.js'

const execFileAsync = promisify(execFile)
const defaultVersionTimeoutMs = 5_000

const dshRemedy = 'dsh web → Settings → Models 中粘贴 key（会写入 ~/.dsh/.credentials.yaml）。'

const claudeRemedy =
  'claude auth login —— 在终端走完浏览器登录，再用 `claude auth status` 确认显示 loggedIn: true。'
const fileKeyRemedy = '把智谱 Coding Plan 的 API key 写进 ~/.trident/glm.key，并执行 chmod 600 ~/.trident/glm.key'

const quotaMinute = 60_000
const quotaDay = 24 * 60 * quotaMinute
// Allow for late provider messages, then leave a short pause before retrying.
const quotaClockGraceMs = 15 * quotaMinute
const quotaClockRetryMs = quotaMinute

const quotaClock = (timeZone: string): Intl.DateTimeFormat => new Intl.DateTimeFormat('en-US', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

// A UTC-shaped civil time lets calendar arithmetic stay independent of DST offsets.
const quotaCivilTime = (at: number, clock: Intl.DateTimeFormat): number => {
  const parts = clock.formatToParts(at)
  const value = (name: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === name)?.value)
  return Date.UTC(value('year'), value('month') - 1, value('day'), value('hour'), value('minute'), value('second'))
}

const quotaInstants = (civil: number, clock: Intl.DateTimeFormat): number[] => {
  // Both offsets are needed on a clock-change day; round trips reject skipped hours.
  const offsets = new Set([-quotaDay, 0, quotaDay].map((delta) => {
    const sample = civil + delta
    return quotaCivilTime(sample, clock) - sample
  }))
  return [...offsets].map((offset) => civil - offset)
    .filter((at) => quotaCivilTime(at, clock) === civil)
    .sort((a, b) => a - b)
}

const quotaClockReset = (text: string, timeZone: string, now: number, graceMs = quotaClockGraceMs): number | null => {
  const match = /^(?:(\d{4})-(\d{2})-(\d{2})[T\s]+)?(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(text.trim())
  if (!match) return null
  let hour = Number(match[4])
  const minute = Number(match[5] ?? 0)
  if (minute > 59 || (match[6] ? hour < 1 || hour > 12 : hour > 23)) return null
  if (match[6]) hour = hour % 12 + (match[6].toUpperCase() === 'PM' ? 12 : 0)
  try {
    const clock = quotaClock(timeZone)
    const explicitDate = match[1] !== undefined
    const today = new Date(quotaCivilTime(now, clock))
    const year = explicitDate ? Number(match[1]) : today.getUTCFullYear()
    const month = explicitDate ? Number(match[2]) - 1 : today.getUTCMonth()
    const day = explicitDate ? Number(match[3]) : today.getUTCDate()
    const civil = Date.UTC(year, month, day, hour, minute)
    const checked = new Date(civil)
    if (checked.getUTCFullYear() !== year || checked.getUTCMonth() !== month || checked.getUTCDate() !== day) return null
    for (const delta of explicitDate ? [0] : [0, quotaDay]) {
      const instants = quotaInstants(civil + delta, clock)
      const next = instants.find((at) => at > now)
      if (next !== undefined) return next
      if (!explicitDate && delta === 0 && instants.some((at) => at <= now && now - at <= graceMs)) {
        return now + quotaClockRetryMs
      }
    }
  } catch {
    // An invalid provider zone must not prevent recognition or the backoff fallback.
  }
  return null
}

const quotaMessageReset = (kind: AgentDescriptor['kind'], message: string, localTimeZone: string, now: number): number | null => {
  if (kind === 'codex') {
    const match = /try again at\s+(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i.exec(message)
    return match ? quotaClockReset(match[1], localTimeZone, now) : null
  }
  if (kind === 'claude') {
    const match = /\bresets\s+([^\r\n()]+)\s*\(([^\r\n()]+)\)/i.exec(message)
    return match ? quotaClockReset(match[1], match[2].trim(), now) : null
  }
  if (kind === 'antigravity') {
    const match = /\bResets in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?=[.!?]?(?:\s|$))/i.exec(message)
    if (!match) return null
    const duration = (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000
    const until = now + duration
    return duration > 0 && Number.isFinite(until) && until > now && !Number.isNaN(new Date(until).getTime()) ? until : null
  }
  return null
}

/** Removes Antigravity effort suffixes so quota identity uses the base model. */
export function normalizeQuotaModel(model: string | null | undefined): string | null {
  return model?.replace(/-(?:low|medium|high|xhigh|max)$/, '') || null
}

/** Labels model holds without changing account-level messages. */
export function quotaHoldAgent(hold: Pick<QuotaHold, 'agentId' | 'model'>): string {
  return hold.model === null ? hold.agentId : `${hold.agentId}（${hold.model}）`
}

/** Pure whitelist recognition and reset/backoff calculation for one turn's own failure. */
export function quotaHoldForFailure(opts: {
  agent: Pick<AgentDescriptor, 'id' | 'kind'>
  taskId: string
  model?: string | null
  message: string
  quota?: Extract<TridentEvent, { kind: 'error' }>['quota']
  now: number
  localTimeZone: string
  previousHold?: QuotaHold | null
}): QuotaHold | null {
  const { agent, taskId, message, quota, now, localTimeZone, previousHold } = opts
  const balance = (agent.kind === 'dsh' && /Insufficient Balance/.test(message))
    || (agent.kind === 'claude' && message.includes('[1113]'))
  const wait = (agent.kind === 'codex' && /hit your usage limit/i.test(message))
    || (agent.kind === 'antigravity' && /RESOURCE_EXHAUSTED|quota exhausted|exhausted your (?:daily )?quota|Individual quota reached/i.test(message))
    || (agent.kind === 'gemini' && /exhausted your daily quota/i.test(message))
    || (agent.kind === 'claude' && (quota?.source === 'rate_limit_meta' || /hit your limit|usage limit reached/i.test(message)))
  if (!balance && !wait) return null

  const model = agent.kind === 'antigravity' ? normalizeQuotaModel(opts.model) : null
  const previous = previousHold?.agentId === agent.id && normalizeQuotaModel(previousHold.model) === model ? previousHold : null
  const strikes = previous && now - previous.until < 6 * 60 * quotaMinute ? previous.strikes + 1 : 1
  let until = now + Math.min(30 * 2 ** Math.min(strikes - 1, 2), 120) * quotaMinute
  let source: QuotaHold['source'] = 'backoff'
  if (!balance) {
    if (quota?.resetsAt != null && Number.isFinite(quota.resetsAt) && quota.resetsAt > now
      && !Number.isNaN(new Date(quota.resetsAt).getTime())) {
      until = quota.resetsAt
      source = 'adapter'
    } else {
      const messageReset = quotaMessageReset(agent.kind, message, localTimeZone, now)
      if (messageReset !== null) {
        until = messageReset
        source = 'message'
      } else if (agent.kind === 'gemini') {
        const policyReset = quotaClockReset('00:00', 'America/Los_Angeles', now, 0)
        if (policyReset !== null) {
          until = policyReset
          source = 'policy'
        }
      }
    }
  }
  return {
    agentId: agent.id, model, kind: balance ? 'balance' : 'wait',
    until: Math.max(until, previous?.until ?? until), source,
    reason: message.split(/\r?\n/, 1)[0], taskId, setAt: now, strikes,
  }
}

/** Includes the New York calendar date so recovery messages remain clear across midnight. */
export function formatQuotaRecoveryTime(until: number): string {
  const clock = quotaClock('America/New_York')
  const date = new Date(quotaCivilTime(until, clock)).toISOString()
  return `${date.slice(0, 10)} ${date.slice(11, 16)}（纽约时间）`
}

/** Keeps the recharge and retry instructions consistent wherever a hold is shown. */
export function formatQuotaHoldMessage(hold: QuotaHold): string {
  const time = formatQuotaRecoveryTime(hold.until)
  return hold.kind === 'balance'
    ? `${quotaHoldAgent(hold)} 余额不足，需要充值。充值后解除挂起或等到 ${time} 自动允许重试，再 revise。`
    : `${quotaHoldAgent(hold)} 额度用完，预计 ${time} 恢复（依据：${hold.source}）。到点后 revise 即可，不写 note 就是重试。`
}

/**
 * Expands a leading `~/` to the user's home directory; any other path is
 * returned unchanged. Kept in one place so the status probe and the spawned
 * process resolve `envFromFile` identically — two copies can drift into the UI
 * reporting a key that the process then starts without.
 */
export function expandHome(file: string): string {
  return file.startsWith('~/') ? path.join(homedir(), file.slice(2)) : file
}

/** Checks Gemini credential metadata without opening or reading its secret. */
export function hasGeminiKey(desc: AgentDescriptor): boolean {
  const files = Object.values(desc.envFromFile ?? {})
  return files.length > 0 && files.every((file) => {
    try {
      const stat = lstatSync(expandHome(file))
      return stat.isFile() && stat.size > 0 && (stat.mode & 0o7777) === 0o600
    } catch {
      return false
    }
  })
}

const hasFileCredentials = async (
  desc: AgentDescriptor,
  signal?: AbortSignal,
  readContents = readText,
): Promise<boolean> => {
  const files = Object.values(desc.envFromFile ?? {})
  return files.length > 0 && (await Promise.all(files.map(async (file) =>
    ((await readContents(expandHome(file), signal))?.trim().length ?? 0) > 0
  ))).every(Boolean)
}

const installRemedies: Record<AgentDescriptor['kind'], string> = {
  dsh: 'npm i -g @deepseek-ai/dsh',
  claude: 'npm i -g @anthropic-ai/claude-code',
  codex: 'npm i -g @openai/codex',
  gemini: 'npm i -g @google/gemini-cli',
  antigravity: '安装 Antigravity CLI（agy），确认 ~/.local/bin/agy 在 PATH 上',
}

const versionCommand: Record<AgentDescriptor['kind'], string> = {
  dsh: 'dsh',
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'agy',
}

const readText = async (file: string, signal?: AbortSignal): Promise<string | null> => {
  try {
    return await readFile(file, { encoding: 'utf8', signal })
  } catch {
    return null
  }
}

const exists = async (file: string, signal?: AbortSignal): Promise<boolean> => {
  return (await readText(file, signal)) !== null
}

const hasDshCredentials = async (signal?: AbortSignal): Promise<boolean> => {
  if (process.env.DEEPSEEK_API_KEY) return true

  const dshRoot = path.join(homedir(), '.dsh')
  const [credentials, envFile] = await Promise.all([
    readText(path.join(dshRoot, '.credentials.yaml'), signal),
    readText(path.join(dshRoot, '.env'), signal),
  ])

  return credentials?.toLowerCase().includes('deepseek') === true
    || envFile?.includes('DEEPSEEK_API_KEY') === true
}

/**
 * Environment with every `CLAUDE*` variable removed.
 *
 * A Trident hub can itself be running inside a Claude Code session, which
 * exports around twenty `CLAUDE_CODE_*` variables telling any child that its
 * host supplies authentication. Asking the CLI about the *user's* credentials
 * has to happen without them, or the answer describes the host instead.
 */
const withoutClaudeEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('CLAUDE')) delete env[key]
  return env
}

/**
 * Asks the Claude CLI whether it is logged in, or null when it cannot say.
 *
 * The file heuristic this replaced was wrong on any machine that keeps its
 * credentials in the macOS Keychain rather than `~/.claude/.credentials.json`:
 * it answered "authenticated" while `claude auth status` said `loggedIn: false`,
 * so the console showed a green dot next to an agent that failed every call.
 * The CLI is the only thing that actually knows.
 */
const claudeAuthStatus = async (signal?: AbortSignal): Promise<boolean | null> => {
  const readLoggedIn = (stdout: unknown): boolean | null => {
    if (typeof stdout !== 'string' || stdout.trim().length === 0) return null
    try {
      const parsed: unknown = JSON.parse(stdout)
      if (typeof parsed !== 'object' || parsed === null) return null
      const loggedIn = (parsed as { loggedIn?: unknown }).loggedIn
      return typeof loggedIn === 'boolean' ? loggedIn : null
    } catch {
      return null
    }
  }

  try {
    const { stdout } = await execFileAsync('claude', ['auth', 'status'], {
      env: withoutClaudeEnv(),
      timeout: 10_000,
      signal,
    })
    return readLoggedIn(stdout)
  } catch (error) {
    // `claude auth status` exits non-zero precisely when it is NOT logged in —
    // and still prints the JSON that says so. Throwing that away and falling
    // back to the file heuristic is exactly how the green dot survived a
    // logged-out account; the answer we want is in the rejection.
    return readLoggedIn((error as { stdout?: unknown }).stdout)
  }
}

const claudeAuthentication = async (signal?: AbortSignal): Promise<boolean | null> => {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true

  // No file fallback on purpose. The heuristic that used to live here answered
  // "authenticated" from the presence of ~/.claude/.credentials.json or an
  // `oauthAccount` string in ~/.claude.json — neither of which means the session
  // is valid, and on a machine that keeps credentials in the Keychain the first
  // file does not exist at all while the second holds a stale trace. Falling
  // back to it whenever the CLI cannot answer would quietly restore exactly the
  // green-dot-on-a-dead-account bug this function replaced. "Cannot tell" is the
  // honest answer, and the UI already renders it as such.
  return claudeAuthStatus(signal)
}

const authenticated = async (
  desc: AgentDescriptor,
  signal?: AbortSignal,
  readContents = readText,
): Promise<boolean | null> => {
  // The keychain login of agy 1.5.11+ is deliberately not enough here: sandboxed
  // turns cannot reach the keychain, so only a login file they can copy counts.
  // Asking `agy models` would also exceed the probe budget and touch the network.
  if (desc.kind === 'antigravity') return findAntigravityLogin() !== null
  if (desc.kind === 'gemini') return hasGeminiKey(desc)
  if (desc.envFromFile) return hasFileCredentials(desc, signal, readContents)
  switch (desc.kind) {
    case 'dsh':
      return hasDshCredentials(signal)
    case 'claude':
      return claudeAuthentication(signal)
    case 'codex':
      return exists(path.join(homedir(), '.codex', 'auth.json'), signal)
  }
}

const detailFor = (
  desc: AgentDescriptor,
  installed: boolean,
  version: string | null,
  authentication: boolean | null,
): string => {
  if (!installed) return '未找到 agent 命令。'
  // null means the probe could not tell, same as for the kinds below — saying
  // "未检测到" would turn "don't know" into a definite no.
  if (desc.envFromFile && authentication === true) return `已安装（${version}），已检测到 key 文件。`
  if (desc.envFromFile && authentication === false) return `已安装（${version}），未检测到 key 文件。`
  // `true` for Claude now comes from `claude auth status`, not from files, so
  // the claim is about the session rather than about a file existing.
  if (authentication === true && desc.kind === 'claude') {
    return `已安装（${version}），claude auth status 报告已登录。`
  }
  if (authentication === true) return `已安装（${version}），已检测到凭据。`
  if (authentication === false) return `已安装（${version}），未检测到凭据。`
  return `已安装（${version}），凭据状态无法确定。`
}

const remedyFor = (desc: AgentDescriptor, authentication: boolean | null): string | null => {
  if (desc.kind === 'antigravity' && authentication === false) return ANTIGRAVITY_LOGIN_REMEDY
  if (desc.kind === 'gemini' && authentication === false) {
    return '把 Gemini API key 写进 ~/.trident/gemini.key，并执行 chmod 600 ~/.trident/gemini.key（非空常规文件，不支持符号链接）。'
  }
  if (desc.envFromFile && authentication === false) return fileKeyRemedy
  if (desc.kind === 'dsh' && authentication === false) return dshRemedy
  if (desc.kind === 'codex' && authentication === false) return 'codex login'
  // Reachable only since the probe started asking the CLI: the old file
  // heuristic could answer true or "cannot tell", never a definite no, so this
  // agent never had a remedy to offer.
  if (desc.kind === 'claude' && authentication === false) return claudeRemedy
  return null
}

/**
 * The sandbox mode Trident starts dsh in, and a note when that is not what the
 * environment asked for.
 *
 * dsh's `acp` profile reads `DSH_PERMISSION_MODE` (`dsh --profile acp
 * --dump-config`), defaulting to `workspace-write`, and takes it only from the
 * environment it is launched with: its boot code refuses any `DSH_*` variable
 * in a `.env` file. So this process's value is the whole input, and passing the
 * result explicitly cannot override a stricter choice made somewhere else.
 *
 * `danger-full-access` is never passed on — it becomes `workspace-write`. A
 * value dsh would not recognise becomes `read-only`, not a guess at what was
 * meant.
 */
export function dshPermissionMode(requested = process.env.DSH_PERMISSION_MODE): {
  mode: 'read-only' | 'workspace-write'
  note: string | null
} {
  if (requested === undefined || requested === '' || requested === 'workspace-write') {
    return { mode: 'workspace-write', note: null }
  }
  if (requested === 'read-only') return { mode: 'read-only', note: null }
  if (requested === 'danger-full-access') {
    return {
      mode: 'workspace-write',
      note: 'DSH_PERMISSION_MODE 要求 danger-full-access，Trident 不允许，按 workspace-write 启动',
    }
  }
  return {
    mode: 'read-only',
    note: `DSH_PERMISSION_MODE=${requested} 不是 dsh 认识的模式，Trident 按最严的 read-only 启动`,
  }
}

/**
 * What dsh may do to the session directory under that mode. Its file tool never
 * routes through approval — workspace-write edits under the session directory
 * unprompted and read-only denies every write — so the mode alone says what to
 * expect. Measured, not assumed: under the default it wrote a file into the repo
 * without a single permission request; under read-only the same request
 * produced no prompt and no file.
 */
const dshFileAccess = ({ mode, note }: ReturnType<typeof dshPermissionMode>): string => {
  const base = mode === 'read-only'
    ? '只读：能看工作目录里的文件，但不能修改。'
    : '会直接修改工作目录里的文件，不会先询问。'
  return note === null ? base : `${base}（${note}。）`
}

/** Explains how to opt into a disabled API-key adapter or use a subscription instead. */
export function disabledAgentRemedy(agentId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (agentId === 'gemini' && env.TRIDENT_GEMINI_API !== '1') {
    return 'gemini（Gemini CLI，按 API key 计费）默认不启用。要用 Google 的模型，请改用 agentId "agy"，model 例如 gemini-4-neon。确实要用 API key，以 TRIDENT_GEMINI_API=1 启动 hub。'
  }
  if (agentId === 'glm' && env.TRIDENT_GLM !== '1') {
    return 'glm（智谱 GLM，按 API key 计费）默认不启用。确实要用，以 TRIDENT_GLM=1 启动 hub。'
  }
  return undefined
}

/** The agents Trident ships with, resolved against this machine. */
export function defaultDescriptors(repoRoot: string, env: NodeJS.ProcessEnv = process.env): AgentDescriptor[] {
  const dshMode = dshPermissionMode(env.DSH_PERMISSION_MODE ?? '')
  const list: AgentDescriptor[] = [
    {
      id: 'dsh',
      kind: 'dsh',
      label: 'DeepSeek Harness',
      blurb: 'DeepSeek 官方 agent 运行时，通过 ACP 驱动',
      fileAccess: dshFileAccess(dshMode),
      transport: 'acp',
      command: 'dsh',
      args: ['--profile', 'acp'],
      // Always explicit, so what dsh runs under is exactly what fileAccess says.
      env: { DSH_PERMISSION_MODE: dshMode.mode },
      defaultModel: '["deepseek-official","deepseek-v4-flash"]',
      enabled: true,
    },
    {
      id: 'claude',
      acceptsImages: true,
      kind: 'claude',
      label: 'Claude Code',
      blurb: 'Anthropic 官方 agent 运行时，通过 ACP 驱动',
      fileAccess: '每次写文件或执行命令之前，都会在转录里弹出权限提示等你决定。',
      transport: 'acp',
      command: path.join(repoRoot, 'node_modules', '.bin', 'claude-agent-acp'),
      args: [],
      unsetEnv: ['CLAUDECODE', 'CLAUDE_CODE_*', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_PID', 'CLAUDE_EFFORT'],
      defaultModel: null,
      enabled: true,
    },
    {
      id: 'glm',
      kind: 'claude',
      label: 'GLM',
      blurb: '智谱 GLM，经 Claude Code 适配器驱动',
      fileAccess: '每次写文件或执行命令之前，都会在转录里弹出权限提示等你决定。',
      transport: 'acp',
      command: path.join(repoRoot, 'node_modules', '.bin', 'claude-agent-acp'),
      args: [],
      env: {
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'GLM-5.3',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'GLM-5.3',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'GLM-5.3-Flash',
      },
      envFromFile: { ANTHROPIC_AUTH_TOKEN: '~/.trident/glm.key' },
      unsetEnv: ['CLAUDECODE', 'CLAUDE_CODE_*', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'ANTHROPIC_API_KEY'],
      defaultModel: null,
      enabled: true,
    },
    {
      id: 'codex',
      acceptsImages: true,
      kind: 'codex',
      label: 'Codex',
      blurb: 'OpenAI 官方 agent 运行时，通过命令行驱动',
      // Tied to CODEX_SANDBOX_ARGS. Measured under that sandbox: a turn wrote a
      // file in its working directory, while writing to the home directory or
      // into .git was denied and curl could not resolve a host.
      fileAccess: '会直接修改工作目录里的文件，不会先询问。沙箱只允许写这个目录和系统临时目录，不能改 .git，不能联网。',
      transport: 'codex-exec',
      command: 'codex',
      args: [],
      defaultModel: 'gpt-6.2-sol',
      enabled: true,
    },
    {
      id: 'gemini',
      kind: 'gemini',
      label: 'Gemini',
      blurb: 'Gemini CLI，通过独立 OS 沙箱和 ACP 驱动会话。',
      fileAccess: '独立沙箱：执行者仅能写工作目录和专用状态目录；审查员仅能写专用状态目录。可联网，敏感目录不可读。',
      transport: 'acp',
      command: 'gemini',
      args: ['--acp'],
      defaultModel: null,
      envFromFile: { GEMINI_API_KEY: '~/.trident/gemini.key' },
      enabled: true,
    },
    {
      id: 'agy',
      acceptsImages: false,
      kind: 'antigravity',
      label: 'Antigravity',
      blurb: 'Antigravity CLI，通过独立 OS 沙箱使用 Google AI Pro 订阅。',
      fileAccess: '独立沙箱：执行者仅能写工作目录和专用状态目录；审查员仅能写专用状态目录。可联网，敏感目录不可读。',
      transport: 'antigravity-exec',
      command: 'agy',
      args: [],
      defaultModel: null,
      // Off unless the owner opts in: no catalog, quota reads or turns for a public install.
      enabled: antigravityEnabled(env),
    },
  ]
  // The scripted agent is opt-in: it is the only agent that works with no
  // credentials at all, which makes it the right thing for demos and tests and
  // the wrong thing to show by default in a product about three real runtimes.
  if (env.TRIDENT_MOCK === '1') list.push(mockDescriptor)
  return list.filter(({ id }) => disabledAgentRemedy(id, env) === undefined)
}

/** 这条报错是不是“凭据不行”，而不是别的运行期错误。 */
export function isAuthFailure(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('authentication required')
    || lower.includes('oauth session expired')
    || lower.includes('no api key')
    || lower.includes('not logged in')
    || lower.includes('unauthorized')
    || lower.includes('account is on hold')
    || lower.includes('account has been suspended')
    || lower.includes('account has been disabled')
    || lower.includes('claude.ai/restricted')
}

/**
 * Turns a runtime's bare authentication failure into something a person (or a
 * model reading the transcript) can act on. Every one of these strings was
 * produced by an actual failing run on this machine, not guessed.
 */
export function explainAuthFailure(agentId: AgentId, message: string): string {
  const lower = message.toLowerCase()
  const isQuota = lower.includes('usage limit') || lower.includes('rate limit') || lower.includes('quota')

  if (agentId === 'glm' && (isQuota || isAuthFailure(message))) {
    return `${message}\n→ 检查 ~/.trident/glm.key 与智谱 Coding Plan 套餐额度（每 5 小时/每周）。`
  }

  if (isQuota) {
    return `${message}\n→ ${agentId} 已达额度或调用频率上限，等限额刷新后再试一次。`
  }
  if (
    agentId === 'claude'
    && (lower.includes('on hold') || lower.includes('claude.ai/restricted'))
  ) {
    return `${message}\n→ 本机 claude 命令行登录的账号被停用了。先 \`claude auth logout\`，再 \`claude auth login\` 换一个能用的账号，最后用 \`claude -p hi\` 确认。`
  }
  if (!isAuthFailure(message)) return message

  switch (agentId) {
    case 'dsh':
      return `${message}\n→ 在 dsh 的 Settings → Models 里粘贴 API key（写入 ~/.dsh/.credentials.yaml），或写进 ~/.dsh/.env。`
    case 'claude':
      return `${message}\n→ Claude Code 没有登录或 OAuth 会话过期了。在终端跑 \`claude auth login\` 走完浏览器登录，再用 \`claude auth status\` 确认显示 loggedIn: true。`
    case 'agy':
      return `${message}\n→ ${ANTIGRAVITY_LOGIN_REMEDY}`
    case 'codex':
      return `${message}\n→ 跑 \`codex login\` 重新登录。`
    default:
      return message
  }
}

/** Checks installation and authentication without prompting. The version check defaults to five seconds. */
export async function probeAgent(
  desc: AgentDescriptor,
  signal?: AbortSignal,
  options: { readText?: typeof readText; versionTimeoutMs?: number } = {},
): Promise<AgentHealth> {
  const checkedAt = Date.now()
  const { versionTimeoutMs = defaultVersionTimeoutMs } = options
  let version: string

  try {
    const result = await execFileAsync(versionCommand[desc.kind], ['--version'], {
      timeout: Number.isSafeInteger(versionTimeoutMs) && versionTimeoutMs > 0 ? versionTimeoutMs : defaultVersionTimeoutMs,
      windowsHide: true,
      ...((desc.kind === 'gemini' || desc.kind === 'antigravity') ? { env: { PATH: process.env.PATH } } : {}),
      signal,
    })
    version = result.stdout.split(/\r?\n/, 1)[0].trim()
  } catch {
    return {
      id: desc.id,
      installed: false,
      version: null,
      authenticated: null,
      detail: '未找到 agent 命令。',
      remedy: installRemedies[desc.kind],
      checkedAt,
    }
  }

  const authentication = await authenticated(desc, signal, options.readText)
  return {
    id: desc.id,
    installed: true,
    version,
    authenticated: authentication,
    detail: detailFor(desc, true, version, authentication),
    remedy: remedyFor(desc, authentication),
    checkedAt,
  }
}

/** Resolves provider pool membership through exact base-catalog labels, never guessed ids. */
export function quotaUsageModels(group: { name: string; description: string }, models: ModelOption[] | null): string[] {
  const listed = /Models within this group:\s*([^\r\n]+)/u.exec(group.description)?.[1]
    ?.replace(/\.\s*$/u, '').split(',').map((name) => name.trim()) ?? []
  return [...new Set((models ?? []).filter((model) => {
    if (listed.includes(model.name)) return true
    if (group.name === model.name) return true
    const suffix = /^.+ \(([^()]+)\)$/u.exec(model.name)?.[1]
    if (!suffix || /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/iu.test(suffix)) return false
    return group.name === suffix || (group.name.endsWith(suffix)
      && /\W/u.test(group.name[group.name.length - suffix.length - 1]!))
  }).map((model) => model.value))]
}
