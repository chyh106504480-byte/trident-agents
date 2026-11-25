/**
 * A scripted agent that needs no credentials, no network and no child process.
 *
 * It exists because the three real runtimes each need a human to log in, and
 * without at least one working agent nothing downstream — relay, broadcast,
 * pipelines, the live topology view — can be exercised or demonstrated. The
 * mock streams the same event vocabulary a real adapter does (thoughts, a tool
 * call that transitions, deltas, a committed message, usage), so anything built
 * against it behaves identically against a real one.
 *
 * Opt in with `TRIDENT_MOCK=1`; it is absent from the default roster.
 *
 * @module @trident/core/mock-adapter
 */
import { randomBytes } from 'node:crypto'
import { TridentError } from '@trident/protocol'
import type {
  AgentDescriptor,
  AgentHealth,
  ContentBlock,
  CreateSessionOptions,
  EffortOption,
  ModelOption,
  PermissionOption,
  SessionAccess,
} from '@trident/protocol'
import { assertSessionScope, createEmitter } from './adapter.js'
import type { AgentAdapter } from './adapter.js'
import type { Logger } from './logger.js'

/** Configuration for the scripted agent. */
export type MockAdapterOptions = {
  descriptor: AgentDescriptor
  logger: Logger
  /** Milliseconds between streamed chunks. Default 60. */
  chunkDelayMs?: number
  /**
   * Same callback the real adapters get. Supplied so the permission prompt —
   * the one interaction that hard-blocks a turn until a human answers — can be
   * exercised without any credentials.
   */
  askPermission?: (req: {
    externalId: string
    requestId: string
    title: string
    options: PermissionOption[]
  }) => Promise<string | null>
}

/** The descriptor the hub mounts when `TRIDENT_MOCK=1` is set. */
export const mockDescriptor: AgentDescriptor = {
  id: 'mock',
  // `AgentKind` is deliberately closed over the three real runtimes, so the mock
  // borrows one. The visible consequence is that the Flow view labels a mock
  // session's relay arrow as `dsh`. That is acceptable for an opt-in dev agent;
  // widening the union would mean giving the tri-agent diagram a fourth node.
  kind: 'dsh',
  label: 'Mock Agent',
  blurb: '本地脚本 agent，不需要任何凭据；用来演示与自测',
  fileAccess: '不会读写任何文件（脚本 agent，只回显你的问题）。',
  transport: 'acp',
  command: '(built-in)',
  args: [],
  defaultModel: 'mock-fast',
  enabled: true,
}

const MODELS: ModelOption[] = [
  { value: 'mock-fast', name: 'Mock Fast', description: '立刻回答，用于自测' },
  { value: 'mock-thinking', name: 'Mock Thinking', description: '多一段思考流，用于看 UI' },
]

const EFFORTS: EffortOption[] = [
  { value: 'fast', name: '快速', description: '快速完成脚本响应' },
  {
    value: 'deep',
    name: '深入',
    description: '模拟更深入的思考',
    models: ['mock-thinking'],
  },
]

type MockSession = {
  cwd: string
  model: string
  effort: string | null
  turns: number
  access: SessionAccess
  hubTools: boolean
  leadTaskId: string | null
  resumeId: string | null
  abort: AbortController | null
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TridentError('cancelled', 'mock turn cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new TridentError('cancelled', 'mock turn cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** Builds the scripted agent. Its answer echoes the prompt so tests can assert on it. */
export function createMockAdapter(opts: MockAdapterOptions): AgentAdapter {
  const { descriptor, logger } = opts
  const delay = opts.chunkDelayMs ?? 60
  const emitter = createEmitter()
  const sessions = new Map<string, MockSession>()

  /** In-flight turns, so `stop()` can cancel and await them like a real adapter. */
  const inFlight = new Set<Promise<unknown>>()
  let stopped = false

  const requireSession = (externalId: string): MockSession => {
    const state = sessions.get(externalId)
    if (!state) throw new TridentError('session_not_found', `unknown mock session ${externalId}`)
    return state
  }

  return {
    id: descriptor.id,
    descriptor,
    advertisedModels: () => [...MODELS],
    advertisedEfforts: () => [...EFFORTS],
    start: () => {
      if (stopped) {
        return Promise.reject(new TridentError('cancelled', 'Trident is shutting down.'))
      }
      return Promise.resolve()
    },
    async stop() {
      // The scripted agent gets the same lifecycle contract as a real one; if it
      // did not, the store's post-close no-op would be quietly hiding the gap.
      stopped = true
      for (const state of sessions.values()) state.abort?.abort()
      await Promise.allSettled([...inFlight])
      inFlight.clear()
    },
    health: (): Promise<AgentHealth> =>
      stopped
        ? Promise.reject(new TridentError('cancelled', 'Trident is shutting down.'))
        : Promise.resolve({
          id: descriptor.id,
          installed: true,
          version: 'built-in',
          authenticated: true,
          detail: '内置脚本 agent，不需要凭据。',
          remedy: null,
          checkedAt: Date.now(),
          }),

    createSession(createOpts: CreateSessionOptions, signal?: AbortSignal) {
      if (signal?.aborted) {
        return Promise.reject(new TridentError('cancelled', 'Creating a mock session was cancelled'))
      }
      assertSessionScope(createOpts)
      const externalId = `mock_${randomBytes(6).toString('hex')}`
      const model = createOpts.model ?? 'mock-fast'
      const effort = createOpts.effort
        && EFFORTS.some((option) => (
          option.value === createOpts.effort
          && (option.models === undefined || option.models.includes(model))
        ))
        ? createOpts.effort
        : null
      sessions.set(externalId, {
        cwd: createOpts.cwd,
        model,
        effort,
        turns: 0,
        access: createOpts.access ?? 'workspace-write',
        hubTools: createOpts.hubTools ?? true,
        leadTaskId: createOpts.leadTaskId ?? null,
        resumeId: null,
        abort: null,
      })
      return Promise.resolve({
        externalId,
        models: MODELS,
        model,
        efforts: EFFORTS,
        effort,
      })
    },

    resumeSession(externalId, cwd, resume) {
      assertSessionScope(resume ?? {})
      sessions.set(externalId, {
        cwd,
        model: 'mock-fast',
        effort: resume?.effort ?? null,
        turns: 0,
        access: resume?.access ?? 'workspace-write',
        hubTools: resume?.hubTools ?? true,
        leadTaskId: resume?.leadTaskId ?? null,
        resumeId: resume?.resumeId ?? null,
        abort: null,
      })
      return Promise.resolve()
    },

    async prompt(externalId, content: ContentBlock[], signal) {
      if (stopped) throw new TridentError('cancelled', 'Trident is shutting down; no new turns.')
      const state = requireSession(externalId)
      if (state.abort) throw new TridentError('session_busy', 'mock session already has a turn in flight')

      const controller = new AbortController()
      state.abort = controller
      let settle: () => void = () => {}
      const tracked = new Promise<void>((resolve) => { settle = resolve })
      inFlight.add(tracked)
      const onOuterAbort = (): void => controller.abort()
      signal?.addEventListener('abort', onOuterAbort, { once: true })

      const asked = content
        .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim()

      const emit = (event: Parameters<typeof emitter.emit>[0]['event']): void =>
        emitter.emit({ externalId, event })

      try {
        if (asked.includes('[session-update]')) {
          state.resumeId = 'mock_resume_1'
          emit({
            kind: 'session.updated',
            patch: { resumeId: state.resumeId, title: 'must stay event-only',
              leadTaskId: 'tsk_ffffffffffff', access: 'workspace-write', hubTools: true },
          })
        }

        if (asked.includes('[stall]')) {
          emit({ kind: 'message.delta', role: 'thought', text: '等待中…\n' })
          await new Promise<never>((_resolve, reject) => {
            const onAbort = (): void => reject(new TridentError('cancelled', 'mock turn cancelled'))
            if (controller.signal.aborted) onAbort()
            else controller.signal.addEventListener('abort', onAbort, { once: true })
          })
        }

        if (state.model === 'mock-thinking') {
          for (const thought of ['读题…', '想一下该怎么答…', 'organising the answer…']) {
            await sleep(delay, controller.signal)
            emit({ kind: 'message.delta', role: 'thought', text: `${thought}\n` })
          }
        }

        // Opt-in failure, for tests of what callers are handed when a turn errors
        // out after an earlier one succeeded.
        if (asked.includes('[fail]')) {
          throw new TridentError('adapter_failed', '脚本 agent 按要求失败了一次（自测用）')
        }

        // Opt-in marker rather than something every turn does: the scripted agent
        // is also what `npm run smoke` uses for relay, broadcast and pipelines,
        // and none of those want to stop for a prompt.
        if (asked.includes('[permission]') && opts.askPermission) {
          const requestId = `req_${randomBytes(6).toString('hex')}`
          const options: PermissionOption[] = [
            { optionId: 'allow_always', name: 'Always Allow', kind: 'allow_always' },
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ]
          emit({
            kind: 'permission.request',
            requestId,
            toolCallId: null,
            title: '脚本 agent 请求一次权限（自测用）',
            options,
          })
          // Racing the abort matters: a turn parked on a permission prompt is
          // exactly when a user reaches for 取消, and awaiting the answer alone
          // would leave the turn hanging until the request times out.
          const chosen = await Promise.race([
            opts.askPermission({
              externalId,
              requestId,
              title: '脚本 agent 请求一次权限（自测用）',
              options,
            }),
            new Promise<never>((_, reject) => {
              const onAbort = (): void => reject(new TridentError('cancelled', 'mock turn cancelled'))
              if (controller.signal.aborted) onAbort()
              else controller.signal.addEventListener('abort', onAbort, { once: true })
            }),
          ])
          emit({
            kind: 'permission.resolved',
            requestId,
            optionId: chosen,
            outcome: chosen === null ? 'cancelled' : 'selected',
            decidedBy: 'user',
          })
          const verdict = chosen === null || chosen === 'reject' ? 'REJECTED' : 'ALLOWED'
          emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: `PERMISSION ${verdict}` }] })
          emit({ kind: 'usage', used: 1, max: 128_000 })
          state.turns += 1
          return { stopReason: 'end_turn' }
        }

        const toolCallId = `tool_${randomBytes(4).toString('hex')}`
        emit({
          kind: 'tool.call',
          toolCallId,
          title: 'read_workspace',
          toolKind: 'read',
          status: 'in_progress',
          input: {
            cwd: state.cwd,
            access: state.access,
            hubTools: state.hubTools,
            leadTaskId: state.leadTaskId,
          },
        })
        await sleep(delay, controller.signal)
        emit({
          kind: 'tool.update',
          toolCallId,
          status: 'completed',
          content: [{ type: 'text', text: `cwd = ${state.cwd}` }],
        })

        // A real answer arrives as deltas first and one committed message last;
        // reproducing that shape is the whole point of the mock.
        const answer = asked.length > 0 ? `PONG: ${asked}` : 'PONG'
        for (const piece of answer.match(/.{1,12}/gs) ?? [answer]) {
          await sleep(delay, controller.signal)
          emit({ kind: 'message.delta', role: 'assistant', text: piece })
        }
        emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: answer }] })
        emit({ kind: 'usage', used: answer.length, max: 128_000 })

        state.turns += 1
        return { stopReason: 'end_turn' }
      } catch (error) {
        if (error instanceof TridentError && error.code === 'cancelled') {
          logger.debug('mock turn cancelled', { externalId })
          return { stopReason: 'cancelled' }
        }
        throw error
      } finally {
        signal?.removeEventListener('abort', onOuterAbort)
        state.abort = null
        settle()
        inFlight.delete(tracked)
      }
    },

    cancel(externalId) {
      sessions.get(externalId)?.abort?.abort()
      return Promise.resolve()
    },

    closeSession(externalId) {
      sessions.get(externalId)?.abort?.abort()
      sessions.delete(externalId)
      return Promise.resolve()
    },

    setModel(externalId, model) {
      const state = requireSession(externalId)
      state.model = model
      const selected = EFFORTS.find((option) => option.value === state.effort)
      if (selected?.models && !selected.models.includes(model)) state.effort = null
      return Promise.resolve()
    },

    setEffort(externalId, effort) {
      const state = requireSession(externalId)
      if (!EFFORTS.some((option) => (
        option.value === effort
        && (option.models === undefined || option.models.includes(state.model))
      ))) {
        return Promise.reject(new TridentError('bad_request', `unsupported mock effort ${effort}`))
      }
      state.effort = effort
      return Promise.resolve()
    },

    on: emitter.on,
  }
}
