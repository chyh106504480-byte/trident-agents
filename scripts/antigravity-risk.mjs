import { createInterface } from 'node:readline/promises'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TridentError } from '@trident/protocol'

/** Lets a user explicitly acknowledge the risk when a terminal is unavailable. */
export const RISK_FLAG = '--i-understand-antigravity-risk'

const FAQ = 'https://antigravity.google/docs/faq'
const RISK_ZH = `Google 的 Antigravity FAQ 说明，消费者套餐（Google AI Pro/Ultra）不支持由第三方应用驱动。用 Trident 驱动 agy 违反 Google 服务条款，可能导致你自己的 Google 账号被暂停或终止。风险由你自己的 Google 账号承担；Trident 无法改变 Google 条款或授权这种用法。FAQ：${FAQ}`
const RISK_EN = `Google’s Antigravity FAQ says consumer plans (Google AI Pro/Ultra) do not support use through third-party applications. Driving agy through Trident violates Google’s terms and can lead to suspension or termination of your own Google account. Your Google account bears this risk. Trident cannot change Google’s terms or authorize this use. FAQ: ${FAQ}`

/** Mirrors the fixed credential location used by the Antigravity runtime. */
export const antigravityLoginHome = (home) => join(home, '.trident', 'agy-login')

const invalidLoginHome = (path) => new TridentError(
  'bad_request', `Antigravity 专用 HOME 必须是目录，且不能是符号链接：${path}。`,
)

/** Sets permissions on the opened directory so a symlink cannot redirect chmod. */
export async function prepareAntigravityLoginHome(home) {
  const path = antigravityLoginHome(home)
  try {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      await directory.chmod(0o700)
    } finally {
      await directory.close()
    }
  } catch (error) {
    if (['EEXIST', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw invalidLoginHome(path)
    throw TridentError.from(error)
  }
}

/** Applies core's metadata-only rule to the dedicated login, without the legacy HOME fallback. */
export async function hasAntigravityLogin(home) {
  const path = antigravityLoginHome(home)
  try {
    if (!(await lstat(path)).isDirectory()) throw invalidLoginHome(path)
    const file = join(path, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    const info = await lstat(file)
    return info.isFile() && info.size > 0
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw TridentError.from(error)
  }
}

/** Quotes the dedicated HOME so the printed command works with spaces and shell metacharacters. */
export function antigravityLoginCommand(home) {
  const quotedHome = "'" + antigravityLoginHome(home).replaceAll("'", "'\\''") + "'"
  return `(umask 077 && mkdir -p ${quotedHome} && chmod 700 ${quotedHome}) && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=${quotedHome} agy`
}

/** Records the user's acknowledgement under their home. */
export async function confirmAntigravityRisk({
  home = homedir(), acknowledged = false, input = process.stdin, output = process.stdout, signal,
  print = (message) => output.write(`${message}\n`),
}) {
  const consentDir = join(home, '.trident')
  const ack = join(consentDir, 'antigravity-risk-ack')
  const waiting = AbortSignal.timeout(120_000)
  const promptSignal = signal ? AbortSignal.any([signal, waiting]) : waiting
  try {
    try {
      const file = await open(ack, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (info.isFile() && info.size === 25 && (info.mode & 0o777) === 0o600) {
          const line = await file.readFile({ encoding: 'utf8', signal: promptSignal })
          const stamp = new Date(line.trimEnd())
          if (Number.isFinite(stamp.valueOf()) && `${stamp.toISOString()}\n` === line) return
        }
      } finally {
        await file.close()
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error
    }
    print(`${RISK_ZH}\n\n${RISK_EN}`)
    if (input.isTTY) {
      const terminal = createInterface({ input, output, crlfDelay: Infinity })
      terminal.once('SIGINT', () => terminal.close())
      try {
        const closed = new Promise((resolve) => terminal.once('close', () => resolve(null)))
        const answer = await Promise.race([
          terminal.question('请原样输入「我已了解」或「I understand」继续：', { signal: promptSignal }),
          closed,
        ])
        if (answer !== '我已了解' && answer !== 'I understand') {
          throw new TridentError('cancelled', '未确认 Antigravity 条款风险，已中止。')
        }
      } finally {
        terminal.close()
      }
    } else if (!acknowledged) {
      throw new TridentError('bad_request', `非交互终端需要由用户阅读并确认风险后传入 ${RISK_FLAG}。`)
    }

    if (signal?.aborted) throw new TridentError('cancelled', 'Antigravity 风险确认已取消。')
    await mkdir(consentDir, { recursive: true, mode: 0o700 })
    const temp = `${ack}.${randomUUID()}`
    try {
      await writeFile(temp, `${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o600, signal })
      await chmod(temp, 0o600)
      if (signal?.aborted) throw new TridentError('cancelled', 'Antigravity 风险确认已取消。')
      await rename(temp, ack)
    } finally {
      await rm(temp, { force: true })
    }
  } catch (error) {
    if (signal?.aborted || error.code === 'ABORT_ERR') {
      throw waiting.aborted
        ? new TridentError('timeout', 'Antigravity 风险确认超时，已中止。')
        : new TridentError('cancelled', 'Antigravity 风险确认已取消。')
    }
    throw TridentError.from(error)
  }
}
