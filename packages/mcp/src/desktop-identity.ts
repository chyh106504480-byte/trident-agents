import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { TridentError } from '@trident/protocol'
import { z } from 'zod'
import type { HubClient } from './client.js'

const run = promisify(execFile)
const endpoint = z.object({
  id: z.string().min(1),
  surface: z.enum(['claude', 'codex', 'antigravity']),
  nativeId: z.string().min(1),
  cwd: z.string().nullable(),
})
const activity = z.object({
  nativeId: z.string().min(1),
  state: z.enum(['busy', 'idle']),
  nativeParent: z.object({ pid: z.number().int().gt(1), started: z.string(), command: z.string() }),
})
const denied = () => new TridentError('forbidden', '这个对话不是已登记的原会话。若你确实在原会话中，请先在原会话里发一条消息，让 Hook 刷新后再试。')

const localEvidence = {
  async readActivity(path: string, signal: AbortSignal): Promise<string | undefined> {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!file) return undefined
    try {
      if (!(await file.stat()).isFile()) throw denied()
      return await file.readFile({ encoding: 'utf8', signal })
    } finally {
      await file.close()
    }
  },
  async inspectProcess(pid: number, signal: AbortSignal): Promise<string> {
    const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,comm='], {
      env: { ...process.env, LC_ALL: 'C' }, signal, timeout: 3_000, encoding: 'utf8',
    })
    return stdout
  },
}

async function verifyNativeParent(
  parent: z.infer<typeof activity>['nativeParent'], evidence: typeof localEvidence, signal: AbortSignal,
): Promise<void> {
  let pid = process.ppid
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    signal.throwIfAborted()
    const output = await evidence.inspectProcess(pid, signal)
    // Match the hook's split(None, 7): five lstart fields, then the full command.
    const match = output.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/u)
    if (!match || Number(match[1]) !== pid) throw denied()
    const command = match[4]
    if (basename(command) === 'claude') {
      if (pid !== parent.pid || match[3].replace(/\s+/gu, ' ') !== parent.started || command !== parent.command) throw denied()
      return
    }
    pid = Number(match[2])
  }
  throw denied()
}

/** Pins the capability's identity in memory and samples local evidence on every tool call. */
export function createDesktopIdentityCheck(
  hub: HubClient, bindingFile: string, binding: { endpointId: string; endpoint?: unknown },
  evidence = localEvidence,
): (signal: AbortSignal) => Promise<void> {
  const path = join(dirname(bindingFile), 'activity.json')
  // A local Claude hint can demand evidence before discovery, never authorize a call.
  const hint = z.object({ surface: z.literal('claude'), nativeId: z.string().optional() }).safeParse(binding.endpoint)
  let confirmed: z.infer<typeof endpoint> | undefined
  return async signal => {
    const expected = confirmed ?? hint.data
    let nativeId: string | undefined
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)])
    try {
      const raw = await evidence.readActivity(path, deadline)
      if (raw !== undefined) {
        const record = activity.parse(JSON.parse(raw))
        if (expected?.nativeId !== undefined && record.nativeId !== expected.nativeId) throw denied()
        await verifyNativeParent(record.nativeParent, evidence, deadline)
        nativeId = record.nativeId
      } else if (expected?.surface === 'claude') {
        throw denied()
      }
      deadline.throwIfAborted()
    } catch {
      // Parser and OS errors may contain private file contents.
      throw denied()
    }

    if (!confirmed) {
      let response: unknown
      try {
        response = await hub.request('GET', '/api/desktop/self', undefined, 3_000, signal)
      } catch (error) {
        if (error instanceof TridentError && (error.code === 'forbidden' || error.code === 'bad_request')) throw denied()
        if (signal.aborted) throw new TridentError('cancelled', '身份核对已取消。')
        throw new TridentError('agent_unavailable', 'Hub 暂时不可达，无法确认端点身份，请稍后重试。')
      }
      const parsed = endpoint.safeParse(response)
      if (!parsed.success || parsed.data.id !== binding.endpointId) throw denied()
      confirmed = parsed.data
    }
    if (signal.aborted || ((confirmed.surface === 'claude' || nativeId !== undefined) && nativeId !== confirmed.nativeId)) throw denied()
  }
}
