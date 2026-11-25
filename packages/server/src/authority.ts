import { stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { resolve } from 'node:path'
import { actorOf, canDirect, loadOrg, resolveCaller } from '@trident/core'
import type { Logger } from '@trident/core'
import { CALLER_HEADER, ORG_FILE, TridentError } from '@trident/protocol'
import type { AgentId, Caller, OrgSpec } from '@trident/protocol'

/** Who may do what on the session-level routes, per architecture §6.2. */
export interface Authority {
  /** Resolves the caller header against the hub's own chart. */
  caller(req: IncomingMessage): Promise<Caller>
  /** Throws `forbidden` unless the caller may make every agent in `agents` work. */
  requireDirect(caller: Caller, agents: readonly AgentId[]): Promise<void>
  /** Throws `forbidden` unless the caller may manage a session of `agentId` — same rule as directing it. */
  requireManage(caller: Caller, agentId: AgentId): Promise<void>
  /** Throws `forbidden` unless the caller is the owner. */
  requireOwner(caller: Caller, what: string): void
}

type CachedOrg = {
  mtimeMs: number | null
  org: OrgSpec | null
}

/** Reads the first caller header value so every route resolves identity identically. */
export const headerValue = (req: IncomingMessage): string | undefined => {
  const distinct = req.headersDistinct?.[CALLER_HEADER]
  if (distinct !== undefined) return distinct[0]
  const value = req.headers[CALLER_HEADER]
  return Array.isArray(value) ? value[0] : value
}

const describeCaller = (caller: Caller, org: OrgSpec | null): string => {
  if (caller.kind === 'owner') return '你本人'
  if (caller.kind === 'guest') return `访客（${caller.claimed}）`
  const member = org?.members.find((item) => item.agentId === caller.agentId)
  return member === undefined ? caller.agentId : `${caller.agentId}（${member.title}）`
}

const describeAgent = (agentId: AgentId, org: OrgSpec | null): string => {
  const member = org?.members.find((item) => item.agentId === agentId)
  return member === undefined ? agentId : `${agentId}（${member.title}）`
}

const spaced = (text: string): string => (text.endsWith('）') ? text : `${text} `)

const denialReason = (caller: Caller, agentId: AgentId, org: OrgSpec | null): string => {
  if (caller.kind === 'guest') return '访客只能读'
  const target = org?.members.find((item) => item.agentId === agentId)
  if (target !== undefined && !target.active) return '未启用的成员只能由你本人调度'
  if (target === undefined) return '没有组织席位的 agent 只能由你本人或 CEO 调度'
  return '工作只能从高往低派'
}

const permittedCallers = (
  agentId: AgentId,
  org: OrgSpec | null,
  knownAgents: readonly AgentId[],
): string => {
  const callers = ['你本人']
  const candidates = org === null
    ? knownAgents.map((id) => ({ kind: 'agent' as const, agentId: id }))
    : org.members.map((member) => ({ kind: 'agent' as const, agentId: member.agentId }))
  for (const candidate of candidates) {
    if (candidate.agentId !== agentId && canDirect(org, candidate, agentId)) {
      callers.push(describeCaller(candidate, org))
    }
  }
  return callers.join('、')
}

/** Creates the session-level authority guard backed by the hub's own chart. */
export function createAuthority(opts: {
  repoRoot: string
  knownAgents: readonly AgentId[]
  logger: Logger
}): Authority {
  const file = resolve(opts.repoRoot, ORG_FILE)
  let cached: CachedOrg | undefined
  const warned = new Set<string>()

  const warn = (problems: string[]): void => {
    const key = problems.join('\n')
    if (warned.has(key)) return
    warned.add(key)
    opts.logger.warn('Hub organisation chart is unusable; session-level calls remain available', {
      file,
      problems,
    })
  }

  const currentOrg = async (): Promise<OrgSpec | null> => {
    let mtimeMs: number | null
    let statFailed = false
    try {
      mtimeMs = (await stat(file)).mtimeMs
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error
        && (error as { code?: unknown }).code === 'ENOENT') {
        cached = { mtimeMs: null, org: null }
        return null
      }
      mtimeMs = null
      statFailed = true
    }

    if (!statFailed && cached !== undefined && cached.mtimeMs === mtimeMs) return cached.org
    const loaded = await loadOrg(opts.repoRoot, opts.knownAgents)
    cached = { mtimeMs, org: loaded.org }
    if (loaded.org === null) {
      // Session-level calls predate organisation files. A broken hub chart must
      // not lock the console, unlike project task charts which fail closed.
      warn(loaded.problems)
    }
    return loaded.org
  }

  const rejectDirect = (caller: Caller, agentId: AgentId, org: OrgSpec | null): never => {
    throw new TridentError(
      'forbidden',
      `${describeCaller(caller, org)}不能让 ${spaced(describeAgent(agentId, org))}干活：${denialReason(caller, agentId, org)}。`
        + `能让 ${agentId} 干活的是：${permittedCallers(agentId, org, opts.knownAgents)}。`,
    )
  }

  const requireDirect = async (caller: Caller, agents: readonly AgentId[]): Promise<void> => {
    const org = await currentOrg()
    try {
      actorOf(caller)
    } catch {
      if (agents.length === 0) {
        throw new TridentError('forbidden', `${describeCaller(caller, org)}不能让任何 agent 干活：访客只能读。`)
      }
      rejectDirect(caller, agents[0], org)
    }
    for (const agentId of agents) {
      if (!canDirect(org, caller, agentId)) rejectDirect(caller, agentId, org)
    }
  }

  return {
    async caller(req) {
      return resolveCaller(headerValue(req), await currentOrg())
    },
    requireDirect,
    async requireManage(caller, agentId) {
      await requireDirect(caller, [agentId])
    },
    requireOwner(caller, what) {
      if (caller.kind !== 'owner') {
        const reason = caller.kind === 'guest' ? '访客只能读，' : ''
        throw new TridentError(
          'forbidden',
          `${describeCaller(caller, cached?.org ?? null)}不能${what}：${reason}只有你本人可以。`,
        )
      }
    },
  }
}
