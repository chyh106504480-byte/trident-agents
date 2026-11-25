import { TridentError } from '@trident/protocol'
import type {
  AdapterEvent,
  AgentDescriptor,
  AgentHealth,
  AgentId,
  ContentBlock,
  CreateSessionOptions,
  EffortOption,
  ModelOption,
  QuotaUsage,
  SessionAccess,
} from '@trident/protocol'

/** What a stored session needs to be picked up again after a restart. */
export type SessionResume = {
  access: SessionAccess
  hubTools: boolean
  leadTaskId: string | null
  resumeId: string | null
  effort?: string | null
}

/** Rejects malformed session scope before an adapter can start any work. */
export function assertSessionScope(opts: Pick<CreateSessionOptions, 'access' | 'hubTools' | 'leadTaskId'>): void {
  if (opts.access !== undefined && opts.access !== 'workspace-write' && opts.access !== 'read-only') {
    throw new TridentError('bad_request', '无效的会话访问权限。')
  }
  if (opts.hubTools !== undefined && typeof opts.hubTools !== 'boolean') {
    throw new TridentError('bad_request', 'hubTools 必须是布尔值。')
  }
  if (opts.leadTaskId === undefined || opts.leadTaskId === null) return
  if (typeof opts.leadTaskId !== 'string' || !/^tsk_[0-9a-f]{12}$/u.test(opts.leadTaskId)) {
    throw new TridentError('bad_request', 'leadTaskId 必须是有效的任务 id。')
  }
  if (opts.hubTools === false) {
    throw new TridentError('bad_request', 'leadTaskId 需要启用 hubTools。')
  }
}

/** Common lifecycle and session surface implemented by every agent transport. */
export interface AgentAdapter {
  readonly id: AgentId
  readonly descriptor: AgentDescriptor
  /** Models known without opening a session, or null until the adapter learns them. */
  advertisedModels?(): ModelOption[] | null
  /** Efforts known without opening a session, or null until the adapter learns them. */
  advertisedEfforts?(): EffortOption[] | null
  /** Reads provider quota pools without a model turn; unsupported adapters omit it. */
  readQuotaUsage?(signal?: AbortSignal): Promise<QuotaUsage | null>
  start(signal?: AbortSignal): Promise<void>
  stop(): Promise<void>
  health(signal?: AbortSignal): Promise<AgentHealth>
  createSession(opts: CreateSessionOptions, signal?: AbortSignal): Promise<{
    externalId: string
    models: ModelOption[]
    model: string | null
    efforts: EffortOption[]
    effort: string | null
  }>
  resumeSession(externalId: string, cwd: string, resume?: SessionResume): Promise<void>
  prompt(
    externalId: string,
    content: ContentBlock[],
    signal?: AbortSignal,
  ): Promise<{ stopReason: string }>
  cancel(externalId: string): Promise<void>
  closeSession(externalId: string): Promise<void>
  setModel(externalId: string, model: string): Promise<void>
  setEffort(externalId: string, effort: string): Promise<void>
  on(listener: (e: AdapterEvent) => void): () => void
}

/** Fan-out list with throw-isolation, used by every adapter's `on`. */
export function createEmitter(): {
  on(listener: (e: AdapterEvent) => void): () => void
  emit(e: AdapterEvent): void
} {
  const listeners = new Set<(event: AdapterEvent) => void>()

  return {
    on(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(event) {
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch {
          // One consumer must not interrupt delivery to the remaining consumers.
        }
      }
    },
  }
}
