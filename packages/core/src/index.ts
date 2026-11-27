import { createCodexctlRunner } from './codexctl-runner.js'
import type { CodexctlRunner } from './codexctl-runner.js'
import { createEventBus } from './event-bus.js'
import type { EventBus } from './event-bus.js'
import { createLogger } from './logger.js'
import type { Logger } from './logger.js'
import { createOrchestrator } from './orchestrator.js'
import type { Orchestrator } from './orchestrator.js'
import { createHub } from './registry.js'
import type { Hub } from './registry.js'
import { createSessionStore } from './session-store.js'
import type { SessionStore } from './session-store.js'
import { createTaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import { proveQuiescence } from './quiescence.js'
import type { TaskSupervisor } from './task-supervisor.js'
import { createDesktopMessenger, createDesktopStore } from './desktop-messaging.js'
import { createNativeDesktopTransport } from './desktop-native.js'
import { createDesktopRecovery } from './desktop-recovery.js'
import type { DesktopMessenger } from './desktop-messaging.js'
import { createWorktreeManager } from './worktree.js'
import { TridentError } from '@trident/protocol'

export * from './logger.js'
export * from './event-bus.js'
export * from './session-store.js'
export * from './agents.js'
export * from './adapter.js'
export * from './acp-adapter.js'
export * from './codex-adapter.js'
export * from './antigravity-adapter.js'
export * from './antigravity-sandbox.js'
export * from './sandbox-policy.js'
export * from './mock-adapter.js'
export * from './claude-conversations.js'
export * from './registry.js'
export * from './codexctl-runner.js'
export * from './process-tree.js'
export * from './template.js'
export * from './orchestrator.js'
export * from './workspace-guard.js'
export * from './dsh-sandbox.js'
export * from './org.js'
export * from './task-state.js'
export * from './task-store.js'
export * from './task-supervisor.js'
export * from './quiescence.js'
export * from './desktop-messaging.js'
export * from './decision-notices.js'
export * from './desktop-native.js'
export * from './task-prompts.js'
export * from './glob.js'
export * from './worktree.js'
export {
  checkProtected,
  checkRules,
  checkScope,
  codexSandboxArgv,
  commandFindings,
  runGate,
} from './gate.js'
export type { GateRunOptions } from './gate.js'

/** The assembled local Trident control plane. */
export type TridentCore = {
  hub: Hub
  store: SessionStore
  bus: EventBus
  orchestrator: Orchestrator
  codexctl: CodexctlRunner
  tasks: TaskSupervisor
  desktop: DesktopMessenger
  logger: Logger
  dispose(): Promise<void>
}

/** Constructs the local store, event bus, agent hub, and orchestration services. */
export function createCore(opts: {
  repoRoot: string
  dataDir?: string
  permissionPolicy?: 'ask' | 'allow' | 'deny'
}): TridentCore {
  const logger = createLogger('trident')
  const store = createSessionStore({ dataDir: opts.dataDir })
  const bus = createEventBus()
  const hub = createHub({
    repoRoot: opts.repoRoot,
    store,
    bus,
    logger,
    permissionPolicy: opts.permissionPolicy,
    // Wherever the state ended up: --data-dir, XDG_DATA_HOME or ~/.trident.
    protectedPaths: [store.dataDir],
  })
  const orchestrator = createOrchestrator({ hub, store, bus, logger })
  const codexctl = createCodexctlRunner({ repoRoot: opts.repoRoot, bus, logger })
  const taskStore = createTaskStore({ dataDir: store.dataDir })
  const worktrees = createWorktreeManager({ logger })
  let dutyMessenger: DesktopMessenger | undefined
  const tasks = createTaskSupervisor({ hub, tasks: taskStore, worktrees, bus, logger, quiescence: proveQuiescence,
    decisionNotices: {
      ledger: (project, since) => dutyMessenger?.store.noticeLedger(project, since) ?? null,
      send: notice => { dutyMessenger?.sendNotice(notice) },
    },
  })
  const desktopStore = createDesktopStore(store.dataDir, () => tasks.rescanDecisionNotices?.())
  const nativeOptions = { dataDir: store.dataDir, repoRoot: opts.repoRoot }
  const desktopTransport = createNativeDesktopTransport(nativeOptions)
  const desktopRecovery = createDesktopRecovery({ store: desktopStore, nativeOptions })
  desktopTransport.recover = desktopRecovery
  const nativeProbe = desktopTransport.probe
  desktopTransport.probe = async (endpoint, signal) => {
    const readiness = await nativeProbe(endpoint, signal)
    if (!signal?.aborted && ['idle', 'busy'].includes(readiness.state)) {
      try { desktopRecovery.markHealthy(endpoint) }
      catch { logger.warn('Could not persist verified desktop readiness', { endpointId: endpoint.id }) }
    }
    return readiness
  }
  const desktop = createDesktopMessenger({ store: desktopStore, transport: desktopTransport, repoRoot: nativeOptions.repoRoot, logger })
  dutyMessenger = desktop
  tasks.start()
  void desktop.flush()

  return {
    hub,
    store,
    bus,
    orchestrator,
    codexctl,
    tasks,
    desktop,
    logger,
    async dispose() {
      // Two phases. First close admission everywhere SYNCHRONOUSLY, so there is
      // no window in which one subsystem is still taking jobs while another is
      // already draining. Only then wait for the work already in flight, and
      // close the database last, after every writer has finished.
      orchestrator.beginDispose()
      codexctl.beginDispose()
      tasks.beginDispose()
      dutyMessenger = undefined
      desktop.beginDispose()
      hub.beginDispose()

      // Best-effort, never fail-fast. An earlier failure used to skip the later
      // steps entirely — so a stuck codexctl child meant the AGENTS were never
      // stopped at all, which is far worse than the original failure. Every
      // stage runs, the store always closes, and the errors are reported after.
      const failures: unknown[] = []
      const attempt = async (label: string, run: () => Promise<void>): Promise<void> => {
        try {
          await run()
        } catch (error) {
          logger.error(`shutdown stage failed: ${label}`, {
            error: error instanceof Error ? error.message : String(error),
          })
          failures.push(error)
        }
      }

      await attempt('orchestrator', () => orchestrator.dispose())
      await attempt('codexctl', () => codexctl.dispose())
      await attempt('tasks', () => tasks.dispose())
      await attempt('desktop messaging', () => desktop.dispose())
      // The supervisor is the manager's only client, so closing it first admits
      // no new work while allowing in-flight decisions to finish.
      worktrees.beginDispose()
      await attempt('worktrees', () => worktrees.dispose())
      await attempt('hub', () => hub.dispose())
      try {
        taskStore.close()
      } catch (error) {
        logger.error('shutdown stage failed: task store', {
          error: error instanceof Error ? error.message : String(error),
        })
        failures.push(error)
      }
      try {
        store.close()
      } catch (error) {
        logger.error('shutdown stage failed: session store', {
          error: error instanceof Error ? error.message : String(error),
        })
        failures.push(error)
      }

      if (failures.length > 0) {
        const first = failures[0]
        throw first instanceof Error
          ? first
          : new TridentError('internal', `shutdown failed: ${String(first)}`)
      }
    },
  }
}
