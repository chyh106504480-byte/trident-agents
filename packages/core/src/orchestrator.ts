import { randomBytes } from 'node:crypto'
import { TridentError, newRunId } from '@trident/protocol'
import type {
  BroadcastRequest,
  BroadcastResult,
  PipelineRun,
  PipelineSpec,
  PipelineStepState,
  RelayRequest,
  RelayResult,
  TridentEvent,
} from '@trident/protocol'
import type { EventBus } from './event-bus.js'
import type { Logger } from './logger.js'
import { withOpener } from './registry.js'
import type { Hub } from './registry.js'
import type { SessionStore } from './session-store.js'
import { renderTemplate } from './template.js'

/** Dependencies used by the relay, broadcast, and pipeline orchestrator. */
export type OrchestratorOptions = {
  hub: Hub
  store: SessionStore
  bus: EventBus
  logger: Logger
}

/** Who asked for the work; sessions it opens carry the matching `opened-by:` tag. */
export type OrchestrationOrigin = { openedBy?: string | null }

const openerTags = (origin?: OrchestrationOrigin): { tags?: string[] } =>
  origin?.openedBy ? { tags: withOpener([], origin.openedBy) } : {}

/** Coordinates work across Trident sessions and persists pipeline progress. */
export interface Orchestrator {
  relay(req: RelayRequest, origin?: OrchestrationOrigin): Promise<RelayResult>
  broadcast(req: BroadcastRequest, origin?: OrchestrationOrigin): Promise<BroadcastResult>
  savePipeline(
    spec: Omit<PipelineSpec, 'id' | 'createdAt'> & { id?: string },
  ): PipelineSpec
  runPipeline(
    pipelineId: string,
    vars: Record<string, string>,
    signal?: AbortSignal,
    origin?: OrchestrationOrigin,
  ): Promise<PipelineRun>
  getRun(runId: string): PipelineRun | null
  cancelRun(runId: string): void
  /** Synchronously stop accepting new work; see {@link Hub.beginDispose}. */
  beginDispose(): void
  /**
   * Abort every in-flight run and wait for each to finish persisting. Async
   * because a cancelled run still writes its final state, and that write has to
   * land before the store closes.
   */
  dispose(): Promise<void>
}

const errorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : String(error)
)

const pipelineId = (): string => `pipe_${randomBytes(6).toString('hex')}`

/**
 * The reason a finished turn failed, or null when it did not fail.
 *
 * `promptAndWait` resolves for a turn that ended in an error — the turn really
 * did end, and the adapter already reported the reason as an `error` event and
 * on the session record. Without this, a broadcast to an agent whose credentials
 * expired comes back indistinguishable from success: no error, and a reply that
 * merely happens to be the empty string.
 */
export const turnFailure = (
  record: { error: string | null } | null,
  stopReason: string | undefined,
): string | null => {
  if (stopReason !== 'error') return null
  const reason = record?.error?.trim()
  return reason !== undefined && reason.length > 0 ? reason : '这一轮以错误结束，但 agent 没有说明原因。'
}

const titleExcerpt = (text: string): string | null => {
  const flattened = text.replace(/\s*[\r\n]+\s*/gu, ' ').trim()
  if (flattened.length === 0) return null
  const characters = [...flattened]
  return characters.length > 20
    ? `${characters.slice(0, 20).join('')}…`
    : flattened
}

const pipelineSteps = (spec: PipelineSpec): PipelineStepState[] => (
  spec.steps.map((step) => ({
    id: step.id,
    agentId: step.agentId,
    status: 'pending',
    sessionId: null,
    output: null,
    error: null,
    startedAt: null,
    endedAt: null,
  }))
)

/** Creates an orchestrator backed by the shared Hub event bus and store. */
export function createOrchestrator(opts: OrchestratorOptions): Orchestrator {
  const controllers = new Map<string, AbortController>()
  /** Live run promises, so shutdown can wait for their final persistence. */
  const running = new Set<Promise<unknown>>()
  let disposing = false

  const appendAndPublish = (sessionId: string, event: TridentEvent): void => {
    const stored = opts.store.appendEvent(sessionId, event)
    opts.bus.publish(stored)
  }

  const publishPipeline = (run: PipelineRun, sessionId?: string): void => {
    const event: Extract<TridentEvent, { kind: 'pipeline.update' }> = {
      kind: 'pipeline.update',
      runId: run.id,
      status: run.status,
      steps: run.steps.map((step) => ({ ...step })),
    }
    if (sessionId === undefined) {
      opts.bus.publish({ ...event, seq: 0, ts: Date.now() })
      return
    }
    appendAndPublish(sessionId, event)
  }

  const persistPipeline = (run: PipelineRun, sessionId?: string): void => {
    opts.store.saveRun(run)
    publishPipeline(run, sessionId)
  }

  const executeRun = async (
    selectedPipelineId: string,
    vars: Record<string, string>,
    signal?: AbortSignal,
    origin?: OrchestrationOrigin,
  ): Promise<PipelineRun> => {
      const spec = opts.store.getPipeline(selectedPipelineId)
      if (!spec) {
        throw new TridentError(
          'bad_request',
          `Pipeline not found: ${selectedPipelineId}`,
        )
      }

      const missing = spec.vars.filter((name) => !Object.hasOwn(vars, name))
      if (missing.length > 0) {
        throw new TridentError(
          'bad_request',
          `Missing pipeline variables: ${missing.join(', ')}`,
          { missing },
        )
      }

      const run: PipelineRun = {
        id: newRunId(),
        pipelineId: spec.id,
        status: 'running',
        vars: { ...vars },
        steps: pipelineSteps(spec),
        startedAt: Date.now(),
        endedAt: null,
        error: null,
      }
      const controller = new AbortController()
      const onAbort = (): void => controller.abort(signal?.reason)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      controllers.set(run.id, controller)
      persistPipeline(run)

      const sessions = new Map<string, string>()
      const outputs: Record<string, { output: string }> = {}
      let currentSessionId: string | undefined

      try {
        for (let index = 0; index < spec.steps.length; index += 1) {
          const step = spec.steps[index]
          const state = run.steps[index]
          currentSessionId = undefined

          if (controller.signal.aborted) {
            run.status = 'cancelled'
            run.endedAt = Date.now()
            persistPipeline(run)
            return run
          }

          try {
            let sessionId = sessions.get(step.agentId)
            if (sessionId === undefined) {
              const session = await opts.hub.createSession(step.agentId, {
                cwd: step.cwd ?? vars.cwd ?? process.cwd(),
                model: step.model,
                ...openerTags(origin),
              })
              sessionId = session.id
              sessions.set(step.agentId, sessionId)
            }
            currentSessionId = sessionId
            state.sessionId = sessionId

            if (controller.signal.aborted) {
              state.status = 'cancelled'
              state.endedAt = Date.now()
              run.status = 'cancelled'
              run.endedAt = state.endedAt
              persistPipeline(run, currentSessionId)
              return run
            }

            state.status = 'running'
            state.startedAt = Date.now()
            persistPipeline(run, currentSessionId)

            const prompt = renderTemplate(step.prompt, {
              vars,
              steps: outputs,
            })
            const completed = await opts.hub.promptAndWait(sessionId, prompt, {
              timeoutMs: step.timeoutMs ?? 900_000,
              signal: controller.signal,
            })

            if (controller.signal.aborted) {
              state.status = 'cancelled'
              state.endedAt = Date.now()
              run.status = 'cancelled'
              run.endedAt = state.endedAt
              persistPipeline(run, currentSessionId)
              return run
            }

            state.status = 'succeeded'
            state.output = completed.reply
            state.endedAt = Date.now()
            outputs[step.id] = { output: completed.reply }
            persistPipeline(run, currentSessionId)
          } catch (error) {
            const message = errorMessage(error)
            state.endedAt = Date.now()

            if (controller.signal.aborted) {
              state.status = 'cancelled'
              run.status = 'cancelled'
              run.endedAt = state.endedAt
              persistPipeline(run, currentSessionId)
              return run
            }

            state.status = 'failed'
            state.error = message
            if (!step.continueOnError) {
              run.status = 'failed'
              run.error = message
              run.endedAt = state.endedAt
            }
            persistPipeline(run, currentSessionId)
            opts.logger.warn('Pipeline step failed', {
              runId: run.id,
              stepId: step.id,
              error: message,
            })
            if (!step.continueOnError) return run
          }
        }

        if (controller.signal.aborted) {
          run.status = 'cancelled'
          run.endedAt = Date.now()
          persistPipeline(run, currentSessionId)
          return run
        }

        run.status = 'succeeded'
        run.endedAt = Date.now()
        persistPipeline(run, currentSessionId)
        return run
      } finally {
        signal?.removeEventListener('abort', onAbort)
        controllers.delete(run.id)
      }
    }

  /** The single admission gate every write entry point shares. */
  const assertAccepting = (what: string): void => {
    if (disposing) {
      throw new TridentError('cancelled', `Trident is shutting down; ${what} is not accepted.`)
    }
  }

  return {
    async relay(req, origin) {
      assertAccepting('a relay')
      const source = opts.store.getSession(req.fromSessionId)
      if (!source) {
        throw new TridentError(
          'session_not_found',
          `Session not found: ${req.fromSessionId}`,
        )
      }
      if (req.toSessionId === undefined && req.toAgentId === undefined) {
        throw new TridentError(
          'bad_request',
          'Relay requires toSessionId or toAgentId',
        )
      }

      const agentLabel = opts.hub.descriptors.find(
        (descriptor) => descriptor.id === source.agentId,
      )?.label ?? source.agentId

      let targetSessionId: string
      if (req.toSessionId !== undefined) {
        const target = opts.store.getSession(req.toSessionId)
        if (!target) {
          throw new TridentError(
            'session_not_found',
            `Session not found: ${req.toSessionId}`,
          )
        }
        targetSessionId = target.id
      } else {
        const target = await opts.hub.createSession(req.toAgentId!, {
          cwd: req.cwd ?? source.cwd,
          title: `转交自 ${agentLabel}`,
          ...openerTags(origin),
        })
        targetSessionId = target.id
      }

      const include = req.include ?? 'last-assistant'
      const transcript = opts.store.transcript(req.fromSessionId, include)
      const instruction = req.instruction ?? 'Continue this work.'
      const prompt = `${instruction}\n\n--- context from ${agentLabel} session ${source.id.slice(-6)} (${include}) ---\n${transcript}\n--- end of context ---`

      let result: RelayResult
      if (req.wait) {
        const completed = await opts.hub.promptAndWait(targetSessionId, prompt, {
          timeoutMs: req.timeoutMs,
        })
        const failure = turnFailure(
          opts.store.getSession(targetSessionId),
          completed.stopReason,
        )
        result = {
          fromSessionId: req.fromSessionId,
          toSessionId: targetSessionId,
          promptId: completed.promptId,
          chars: transcript.length,
          reply: completed.reply,
          stopReason: completed.stopReason,
          ...(failure === null ? {} : { error: failure }),
        }
      } else {
        const accepted = await opts.hub.prompt(targetSessionId, prompt)
        result = {
          fromSessionId: req.fromSessionId,
          toSessionId: targetSessionId,
          promptId: accepted.promptId,
          chars: transcript.length,
        }
      }

      appendAndPublish(targetSessionId, {
        kind: 'relay',
        fromSessionId: req.fromSessionId,
        toSessionId: targetSessionId,
        chars: transcript.length,
        note: instruction,
      })
      return result
    },

    async broadcast(req, origin) {
      assertAccepting('a broadcast')
      const excerpt = titleExcerpt(req.text)
      const sessionIds: (string | undefined)[] = []
      const tasks = req.agentIds.map(async (agentId, index) => {
        const model = req.models?.[agentId]
        const session = await opts.hub.createSession(agentId, {
          cwd: req.cwd,
          ...(model === undefined ? {} : { model }),
          ...(excerpt === null ? {} : { title: `广播 · ${excerpt}` }),
          ...openerTags(origin),
        })
        sessionIds[index] = session.id

        if (req.wait) {
          const completed = await opts.hub.promptAndWait(session.id, req.text, {
            timeoutMs: req.timeoutMs,
          })
          const failure = turnFailure(
            opts.store.getSession(session.id),
            completed.stopReason,
          )
          return {
            agentId,
            sessionId: session.id,
            reply: completed.reply,
            stopReason: completed.stopReason,
            ...(failure === null ? {} : { error: failure }),
          }
        }

        await opts.hub.prompt(session.id, req.text)
        return { agentId, sessionId: session.id }
      })
      const settled = await Promise.allSettled(tasks)

      return {
        results: settled.map((result, index) => {
          if (result.status === 'fulfilled') return result.value
          return {
            agentId: req.agentIds[index],
            sessionId: sessionIds[index] ?? '',
            error: errorMessage(result.reason),
          }
        }),
      }
    },

    savePipeline(spec) {
      assertAccepting('a pipeline change')
      const saved: PipelineSpec = {
        ...spec,
        id: spec.id ?? pipelineId(),
        createdAt: Date.now(),
      }
      return opts.store.savePipeline(saved)
    },

    runPipeline(selectedPipelineId, vars, signal, origin) {
      // Admission closes before `dispose()` snapshots the pending set; otherwise
      // a request already inside the HTTP layer could start a run that shutdown
      // never learns about and never waits for.
      if (disposing) {
        return Promise.reject(
          new TridentError('cancelled', 'Trident is shutting down; a new pipeline run is not accepted.'),
        )
      }
      // Registered so `dispose()` can wait for the run's final persistence
      // instead of racing `store.close()`.
      const promise = executeRun(selectedPipelineId, vars, signal, origin)
      running.add(promise)
      void promise.catch(() => undefined).finally(() => running.delete(promise))
      return promise
    },

    getRun(runId) {
      return opts.store.getRun(runId)
    },

    cancelRun(runId) {
      controllers.get(runId)?.abort()
    },

    beginDispose() {
      disposing = true
    },
    async dispose() {
      disposing = true
      // A pipeline step drives a real agent that edits real files. Leaving one
      // running after the hub is gone means the repo keeps changing with nobody
      // watching, so shutdown aborts every controller it owns — and then waits,
      // because an aborted run still has a final `saveRun()` to perform and the
      // store must not close underneath it.
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      const pending = [...running]
      running.clear()
      await Promise.allSettled(pending)
    },
  }
}
