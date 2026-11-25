#!/usr/bin/env node
/**
 * `npm run doctor` — one screen that answers "what is missing and what do I type
 * to fix it". Never prompts, never blocks longer than a few seconds per check.
 */
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

const C = process.stdout.isTTY && !process.env.NO_COLOR
const g = (s) => (C ? `\x1b[32m${s}\x1b[0m` : s)
const y = (s) => (C ? `\x1b[33m${s}\x1b[0m` : s)
const r = (s) => (C ? `\x1b[31m${s}\x1b[0m` : s)
const d = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s)
const b = (s) => (C ? `\x1b[1m${s}\x1b[0m` : s)

const ok = (m, extra) => console.log(`${g('✓')} ${m}${extra ? d('  ' + extra) : ''}`)
const warn = (m, fix) => { console.log(`${y('!')} ${m}`); if (fix) console.log(`    ${d('→')} ${fix}`) }
const bad = (m, fix) => { console.log(`${r('✗')} ${m}`); if (fix) console.log(`    ${d('→')} ${fix}`) }

const read = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
async function version(bin, args = ['--version']) {
  try {
    const { stdout } = await exec(bin, args, { timeout: 5000, windowsHide: true })
    return stdout.trim().split('\n')[0].trim()
  } catch { return null }
}

console.log(b('\nTrident doctor\n'))

// ── toolchain ───────────────────────────────────────────────────────────────
console.log(b('工具链'))
const [major, minor] = process.versions.node.split('.').map(Number)
major > 22 || (major === 22 && minor >= 18)
  ? ok(`Node ${process.versions.node}`)
  : bad(`Node ${process.versions.node} 太旧`, '需要 Node >= 22.18（core 用到 node:sqlite，测试直接运行 .ts，靠默认开启的类型剥离）')

let sqliteOk = false
try { await import('node:sqlite'); sqliteOk = true } catch { /* older node */ }
sqliteOk ? ok('node:sqlite 可用') : bad('node:sqlite 不可用', '升级到 Node 22+')

// ── build state ─────────────────────────────────────────────────────────────
console.log(b('\n构建产物'))
for (const [pkg, entry] of [
  ['@trident/protocol', 'packages/protocol/dist/index.js'],
  ['@trident/core', 'packages/core/dist/index.js'],
  ['@trident/server', 'packages/server/dist/bin.js'],
  ['@trident/mcp', 'packages/mcp/dist/bin.js'],
  ['@trident/web', 'packages/web/dist/index.html'],
]) {
  existsSync(join(repoRoot, entry)) ? ok(pkg) : warn(`${pkg} 未构建`, 'npm run build')
}

// ── agents ──────────────────────────────────────────────────────────────────
console.log(b('\nAgent'))

const claudeV = await version('claude')
if (!claudeV) bad('claude 未安装', '装 Claude Code CLI')
else {
  ok(`claude ${claudeV}`)
  const acpBin = join(repoRoot, 'node_modules', '.bin', 'claude-agent-acp')
  existsSync(acpBin) ? ok('  claude-agent-acp 适配器已安装') : warn('  claude-agent-acp 缺失', 'npm install')
  // Ask the CLI instead of guessing from files: on a machine that keeps its
  // credentials in the macOS Keychain there is no ~/.claude/.credentials.json,
  // and the file heuristic below reported "authenticated" for an account that
  // was not logged in at all.
  const claudeEnv = { ...process.env }
  for (const key of Object.keys(claudeEnv)) if (key.startsWith('CLAUDE')) delete claudeEnv[key]
  let reported = null
  try {
    const out = spawnSync('claude', ['auth', 'status'], { encoding: 'utf8', env: claudeEnv, timeout: 10_000 }).stdout
    const parsed = JSON.parse(out ?? '')
    if (typeof parsed?.loggedIn === 'boolean') reported = parsed.loggedIn
  } catch {
    // Old CLI without the subcommand; fall through to the file heuristic.
  }
  const authed =
    reported ??
    (existsSync(join(homedir(), '.claude', '.credentials.json')) ||
      !!process.env.ANTHROPIC_API_KEY ||
      !!process.env.ANTHROPIC_AUTH_TOKEN ||
      read(join(homedir(), '.claude.json')).includes('oauthAccount'))
  if (authed) {
    reported === true
      ? ok('  Claude 已登录', 'claude auth status 说 loggedIn: true')
      : ok('  Claude 凭据存在', '磁盘上看不出 OAuth 是否过期')
    console.log(`    ${d('验证：')} claude -p "hi" ${d('—— 若报 "OAuth session expired"，跑 `claude auth login`')}`)
  } else {
    warn('  Claude 未登录', 'claude auth login —— 走完浏览器流程后用 claude auth status 确认')
  }
  if (process.env.CLAUDECODE) {
    ok('  CLAUDECODE 已设置（当前就在 Claude Code 里）', '适配器会在子进程里删掉它')
  }
}

const codexV = await version('codex')
if (!codexV) bad('codex 未安装', '装 Codex CLI')
else {
  ok(`codex ${codexV}`)
  existsSync(join(homedir(), '.codex', 'auth.json'))
    ? ok('  Codex 已登录')
    : warn('  未登录', 'codex login')
}

// Optional: Google's Antigravity FAQ says consumer plans may not be driven by third-party apps, so
// agy only matters when the hub runs with TRIDENT_ANTIGRAVITY=1, read from the service's own plist.
let agyOn = process.env.TRIDENT_ANTIGRAVITY === '1'
try {
  const plist = read(join(homedir(), 'Library', 'LaunchAgents', 'com.trident.hub.plist'))
  if (plist) agyOn = (await import('./hub-service.mjs')).parsePlistEnvironment(plist).TRIDENT_ANTIGRAVITY === '1'
} catch { /* an unreadable plist leaves the shell's value */ }
const agyV = await version('agy')
if (!agyOn) ok(`agy 未启用（可选；hub 没有 TRIDENT_ANTIGRAVITY=1）${agyV ? `，已安装 ${agyV}` : ''}`)
else if (!agyV) bad('hub 启用了 agy，但找不到 agy 命令', '安装 Antigravity CLI，或去掉 TRIDENT_ANTIGRAVITY=1 后重装 hub 服务')
else {
  ok(`agy ${agyV}（已启用）`)
  console.log(`    ${d('注意：')}Google 的 Antigravity FAQ 说，消费者套餐（Google AI Pro/Ultra）不支持被第三方应用驱动，用个人订阅启用它可能违反服务条款。`)
  // Trident copies a login file into each sandbox; a keychain-only login is invisible there.
  const loginFile = [
    join(homedir(), '.trident', 'agy-login', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
  ].find((file) => existsSync(file))
  loginFile
    ? ok('  Antigravity 登录文件已就绪', loginFile)
    : warn('  没找到 Antigravity 的登录文件，Trident 的沙箱用不了 agy',
        'mkdir -p -m 700 ~/.trident/agy-login && HOME=~/.trident/agy-login agy —— 用 Google 账号登录后退出')
}

// ── MCP registration ────────────────────────────────────────────────────────
console.log(b('\nMCP 注册'))
const mcpEntry = join(repoRoot, 'packages', 'mcp', 'dist', 'bin.js')
const claudeMcp = read(join(repoRoot, '.mcp.json'))
let claudeTrident = null
try { claudeTrident = JSON.parse(claudeMcp)?.mcpServers?.trident ?? null } catch { /* invalid config is handled by Claude */ }
let tridentPlugin = null
try {
  const installed = JSON.parse(read(join(homedir(), '.claude', 'plugins', 'installed_plugins.json')))
  tridentPlugin = Object.hasOwn(installed?.plugins ?? {}, 'trident@trident-local') ? 'trident@trident-local' : null
} catch { /* no plugins installed */ }
if (tridentPlugin) {
  ok('Claude Code 插件已安装', `${tridentPlugin}；在 Claude Code 里用 /plugin 确认它已启用`)
} else if (claudeTrident) {
  ok('Claude Code → trident')
  claudeTrident.env?.TRIDENT_CALLER
    ? ok('  调用方身份已配置', `TRIDENT_CALLER=${claudeTrident.env.TRIDENT_CALLER}`)
    : warn('  已注册但没有调用方身份：会被 hub 当成访客，只能读。', '修：npm run mcp:install')
} else {
  warn('Claude Code 未接入', `claude plugin marketplace add "${repoRoot}" && claude plugin install trident@trident-local`)
}
const codexToml = read(join(homedir(), '.codex', 'config.toml'))
const codexHasTrident = codexToml.includes('[mcp_servers.trident]')
if (codexHasTrident) {
  ok('Codex → trident')
  const envHeader = /^\[mcp_servers\.trident\.env\]\s*$/m.exec(codexToml)
  const afterEnvHeader = envHeader === null ? '' : codexToml.slice(envHeader.index + envHeader[0].length)
  const nextHeader = /^\[/m.exec(afterEnvHeader)
  const envSection = nextHeader === null ? afterEnvHeader : afterEnvHeader.slice(0, nextHeader.index)
  const codexHasCaller = /(^|\n)\s*TRIDENT_CALLER\s*=/.test(envSection)
  codexHasCaller
    ? ok('  调用方身份已配置')
    : warn('  已注册但没有调用方身份：会被 hub 当成访客，只能读。', '修：npm run mcp:install')
} else {
  warn('Codex 未注册', 'npm run mcp:install')
}
if (!existsSync(mcpEntry)) console.log(`    ${d('注：注册指向')} ${mcpEntry}${d('，构建后才真正可用')}`)

// ── hub ─────────────────────────────────────────────────────────────────────
console.log(b('\nHub'))
const hubUrl = process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317'
const dataDir = process.env.TRIDENT_DATA_DIR
  || (process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, 'trident') : join(homedir(), '.trident'))
const hubToken = process.env.TRIDENT_TOKEN ?? read(join(dataDir, 'token')).trim()
try {
  const res = await fetch(`${hubUrl}/api/health`, {
    headers: hubToken ? { Authorization: `Bearer ${hubToken}` } : {},
    signal: AbortSignal.timeout(2500),
  })
  if (res.ok) {
    const body = await res.json().catch(() => null)
    ok(`hub 在线 ${hubUrl}`, body?.version ? `v${body.version}` : undefined)
  } else if (res.status === 401) {
    warn(`hub 在线但 token 不匹配`, `检查 ${join(dataDir, 'token')}，或重启 hub`)
  } else {
    warn(`hub 有响应但返回 ${res.status}`)
  }
} catch {
  warn(`hub 未运行 ${hubUrl}`, 'npm run hub -- install（第一次）或 npm run hub -- start')
}

console.log('')
