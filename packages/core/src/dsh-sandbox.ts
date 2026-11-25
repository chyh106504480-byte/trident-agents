/**
 * Confirms, before dsh is started, that the profile it will run is exactly the
 * one Trident checked.
 *
 * Trident sets and explains dsh's file access through `DSH_PERMISSION_MODE`,
 * the variable its bundled `acp` profile reads. A profile's user layer is
 * applied after the bundled layers and can change that — replace the policy
 * entry, disable the sandbox, or leave those entries alone and add a second
 * policy under another id — and then both the pinned variable and the sentence
 * in the UI would be false while dsh wrote wherever it liked. A dsh release can
 * change the bundled profile in the same ways.
 *
 * dsh prints its composed profile with and without the user layer
 * (`--dump-config`, `--dump-default-config`). Trident starts dsh only when the
 * bundled profile has the fingerprint recorded when it was checked, and the
 * effective profile is identical to it.
 *
 * @module @trident/core/dsh-sandbox
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { TridentError } from '@trident/protocol'
import type { AgentDescriptor } from '@trident/protocol'
import { agentEnvironment } from './acp-adapter.js'

const execFileAsync = promisify(execFile)

/**
 * SHA-256 of `dsh --profile acp --dump-default-config` as Trident checked it
 * (dsh 0.1.2-rc.1), normalised as in `dshProfileFingerprint`. The dump holds no
 * machine paths, and the same value came back from different working
 * directories.
 *
 * The whole profile rather than selected entries. Reviews kept finding ways past
 * entry-level checks — an expression that starts like the approved one and
 * means the opposite, a second policy under another id, an id quoted or followed
 * by a comment — and every such check is a guess at how dsh composes its
 * plugins. A fingerprint makes no guess: when dsh ships a different acp profile,
 * Trident does not start dsh until the new profile has been checked and its
 * fingerprint recorded here.
 */
export const APPROVED_DSH_ACP_PROFILE_SHA256 =
  'a75ee93e8d225153078cfa6b8450500d94397383ca93b139516ca1c33459f1a7'

const normalise = (dump: string): string =>
  dump.split(/\r?\n/).map((line) => line.trimEnd()).join('\n').trim()

/** The fingerprint that `APPROVED_DSH_ACP_PROFILE_SHA256` is compared against. */
export function dshProfileFingerprint(dump: string): string {
  return createHash('sha256').update(normalise(dump)).digest('hex')
}

/**
 * Why dsh cannot be started under this profile, as a sentence for the user, or
 * null when the bundled profile is the checked one and the user layer changes
 * nothing.
 */
export function dshProfileProblem(
  effective: string,
  defaults: string,
  approved: string = APPROVED_DSH_ACP_PROFILE_SHA256,
): string | null {
  const bundled = dshProfileFingerprint(defaults)
  if (bundled !== approved) {
    return `dsh 自带的 acp 配置和 Trident 核对过的版本不一样（指纹 ${bundled.slice(0, 12)}…，核对过的是 ${approved.slice(0, 12)}…，可能是 dsh 升级了）。` +
      '需要先确认新配置里的沙箱设置，再更新 Trident 记录的指纹。'
  }
  if (normalise(effective) !== normalise(defaults)) {
    return 'dsh 的 acp profile 有用户层改动（--dump-config 和 --dump-default-config 的输出不一致）。' +
      'Trident 只在它保持自带配置时启动 dsh，这样钉死的沙箱模式和界面上的说明才靠得住；' +
      '请去掉 profiles/acp/cordis.patch.yml 里的改动，或者在 Trident 之外使用 dsh。'
  }
  return null
}

/** Knobs `verifyDshSandbox` exposes so tests can run it against a fake dsh. */
export type VerifyDshSandboxOptions = {
  /** Pause before retrying a torn config read. Default 300 ms. */
  retryDelayMs?: number
  /** Fingerprint the bundled dump is checked against; default the recorded one. */
  approved?: string
}

/** Throws instead of letting dsh start under a profile Trident cannot vouch for. */
export async function verifyDshSandbox(
  descriptor: AgentDescriptor,
  signal?: AbortSignal,
  options: VerifyDshSandboxOptions = {},
): Promise<void> {
  const retryDelayMs = options.retryDelayMs ?? 300
  const approved = options.approved ?? APPROVED_DSH_ACP_PROFILE_SHA256

  const dump = async (flag: string): Promise<string> => {
    const { stdout } = await execFileAsync(descriptor.command, [...descriptor.args, flag], {
      // Exactly what the real process will see, pinned mode included.
      env: agentEnvironment(descriptor),
      cwd: descriptor.defaultCwd ?? process.cwd(),
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
      windowsHide: true,
    })
    return stdout
  }

  // dsh rewrites cordis.yml on every start — even a dump-only one — by writing
  // a shared cordis.yml.tmp and renaming it over the target with no lock. Two
  // processes starting at once can leave one reading an empty or half-written
  // file, which surfaces as one of these messages. Only those are worth
  // retrying; any other failure (missing command, timeout, a real config error)
  // must surface exactly as it did before.
  const tornConfigRead = (error: unknown): boolean => {
    const text = error instanceof Error ? error.message : String(error)
    return text.includes('must be a top-level YAML array')
      || text.includes('failed to read config')
      || text.includes('failed to parse config')
  }

  // An abortable pause so the competing dsh's write-and-rename can finish. If
  // the signal fires while waiting there is no point retrying: report the
  // cancellation now rather than leaving Trident's shutdown hanging for the
  // backoff.
  const waitForRetry = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new TridentError('cancelled', 'Starting dsh was cancelled'))
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(new TridentError('cancelled', 'Starting dsh was cancelled'))
      }
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, retryDelayMs)
      signal?.addEventListener('abort', onAbort, { once: true })
    })

  const dumpWithRetry = async (flag: string): Promise<string> => {
    const maxRetries = 2
    for (let attempt = 0; ; attempt++) {
      try {
        return await dump(flag)
      } catch (error) {
        // The competing write-and-rename is quick, so one backoff is usually
        // enough; the cap keeps a permanently broken profile failing fast.
        if (attempt >= maxRetries || !tornConfigRead(error)) throw error
        await waitForRetry()
      }
    }
  }

  let effective: string
  let defaults: string
  try {
    // One dump at a time. Running both at once is exactly the race this check
    // exists to survive: two dsh starts rewriting cordis.yml through the same
    // .tmp file, with the loser reading it mid-write.
    effective = await dumpWithRetry('--dump-config')
    defaults = await dumpWithRetry('--dump-default-config')
  } catch (error) {
    if (signal?.aborted) throw new TridentError('cancelled', 'Starting dsh was cancelled')
    throw new TridentError(
      'adapter_failed',
      `没法读取 dsh 的配置来确认沙箱设置（${error instanceof Error ? error.message : String(error)}），所以没有启动 dsh。`,
    )
  }

  const problem = dshProfileProblem(effective, defaults, approved)
  if (problem !== null) {
    throw new TridentError('adapter_failed', `没有启动 dsh：${problem}`)
  }
}
