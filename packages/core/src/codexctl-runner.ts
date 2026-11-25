import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { EventBus } from './event-bus.js'
import type { Logger } from './logger.js'
import { awaitGroupExit, signalTree, whenGroupGone } from './process-tree.js'
import { TridentError } from '@trident/protocol'

const MAX_OUTPUT_BYTES = 512 * 1024
const MAX_RUNS = 50

/** Commands exposed by the repository's codexctl utility. */
export type CodexctlCommand = 'list' | 'gate' | 'report' | 'doctor' | 'run'

/** One retained codexctl invocation and its streamed output. */
export type CodexctlRun = {
  id: string
  command: CodexctlCommand
  args: string[]
  status: 'running' | 'succeeded' | 'failed'
  output: string
  exitCode: number | null
  startedAt: number
  endedAt: number | null
}

/** Starts, tracks, and cancels explicit codexctl invocations. */
export interface CodexctlRunner {
  start(command: CodexctlCommand, args: string[]): CodexctlRun
  get(id: string): CodexctlRun | null
  list(): CodexctlRun[]
  cancel(id: string): void
  /** Terminate every live codexctl child and wait for them to exit. */
  /** Synchronously stop accepting new runs, before any draining begins. */
  beginDispose(): void
  dispose(): Promise<void>
}

const trimOutput = (output: string): string => {
  if (Buffer.byteLength(output) <= MAX_OUTPUT_BYTES) return output
  let trimmed = Buffer.from(output).subarray(-MAX_OUTPUT_BYTES).toString('utf8')
  while (Buffer.byteLength(trimmed) > MAX_OUTPUT_BYTES) trimmed = trimmed.slice(1)
  return trimmed
}

/** Creates a runner for the repository-local codexctl command surface. */
export function createCodexctlRunner(opts: {
  repoRoot: string
  bus: EventBus
  logger: Logger
}): CodexctlRunner {
  const runs: CodexctlRun[] = []
  const children = new Map<string, { child: ChildProcess; closed: Promise<void> }>()
  let disposing = false
  let nextSeq = 1

  const publishLine = (run: CodexctlRun, text: string): void => {
    run.output = trimOutput(`${run.output}${text}\n`)
    opts.bus.publish({
      kind: 'log',
      sessionId: null,
      agentId: 'codex',
      level: 'info',
      text,
      seq: nextSeq,
      ts: Date.now(),
    })
    nextSeq += 1
  }

  const retain = (run: CodexctlRun): void => {
    runs.unshift(run)
    while (runs.length > MAX_RUNS) {
      const removed = runs.pop()
      // History eviction must not forget a child that is still running, or
      // shutdown loses the handle it needs to terminate and await it.
      if (removed && removed.status !== 'running') children.delete(removed.id)
    }
  }

  return {
    start(command, args) {
      if (disposing) {
        throw new TridentError('cancelled', 'Trident is shutting down; no new codexctl runs are accepted.')
      }
      const run: CodexctlRun = {
        id: `ctl_${randomBytes(6).toString('hex')}`,
        command,
        args: [...args],
        status: 'running',
        output: '',
        exitCode: null,
        startedAt: Date.now(),
        endedAt: null,
      }
      retain(run)

      let child: ChildProcess
      try {
        child = spawn('python3', ['../codexctl.py', command, ...args], {
          // Own process group: codexctl is a Python wrapper that spawns
          // `codex exec` beneath it, and signalling only the wrapper leaves the
          // grandchild running and still editing the working tree.
          detached: true,
          cwd: path.join(opts.repoRoot, 'codex'),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        run.status = 'failed'
        run.endedAt = Date.now()
        const message = error instanceof Error ? error.message : String(error)
        opts.logger.error('Unable to start codexctl', { command, error: message })
        publishLine(run, message)
        return run
      }

      // The close promise is created here, at spawn, so shutdown never has to
      // infer completion from an exit status while stdio is still draining.
      // Tracking ends when the GROUP exits, not when the wrapper closes: Codex
      // can leave background work behind that a later dispose must still find.
      // The wait here does NOT signal — this is the normal completion path.
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
      const groupExited = closed.then(() => whenGroupGone(child)).then(() => undefined)
      children.set(run.id, { child, closed: groupExited })
      const stdout = createInterface({ input: child.stdout! })
      const stderr = createInterface({ input: child.stderr! })
      stdout.on('line', (line) => publishLine(run, line))
      stderr.on('line', (line) => publishLine(run, line))

      child.once('error', (error) => {
        run.status = 'failed'
        run.endedAt = Date.now()
        opts.logger.error('codexctl process error', { command, error: error.message })
      })
      child.once('close', (exitCode) => {
        // Forget the entry only once its whole group is really gone; a group that
        // outlives the wait stays tracked so `dispose()` can still terminate it.
        void closed
          .then(() => whenGroupGone(child))
          .then((gone) => {
            if (gone) children.delete(run.id)
            else opts.logger.warn('a codexctl process group is still alive after its wrapper exited', { id: run.id })
          })
        run.exitCode = exitCode
        run.status = exitCode === 0 ? 'succeeded' : 'failed'
        run.endedAt = Date.now()
      })

      return run
    },
    get(id) {
      return runs.find((run) => run.id === id) ?? null
    },
    list() {
      return [...runs]
    },
    cancel(id) {
      const entry = children.get(id)
      if (!entry) return
      const { child } = entry
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        signalTree(child, 'SIGTERM')
      } catch (error) {
        opts.logger.warn('Unable to cancel codexctl', {
          id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },

    beginDispose() {
      disposing = true
    },
    async dispose() {
      disposing = true
      // codexctl drives Codex, which writes to the working tree. An orphaned
      // child would keep editing the repo after the hub is gone. Waiting for the
      // exits also keeps their final output writes ahead of `store.close()`.
      // Entries are removed only as each group is confirmed gone, so a survivor
      // stays tracked instead of vanishing from the next attempt.
      const live = [...children.entries()]
      for (const [, { child }] of live) signalTree(child, 'SIGTERM')
      const survivors: number[] = []
      await Promise.all(
        live.map(async ([id, { closed, child }]) => {
          // The wrapper closing is NOT the same as its group dying; the group is
          // the unit of completion, and `awaitGroupExit` owns the escalation.
          const outcome = await awaitGroupExit(child)
          if (outcome === 'survived') {
            survivors.push(child.pid ?? -1)
            return
          }
          // Group gone: let stdio finish so the run's final output and status are
          // recorded before the caller tears anything else down.
          await closed
          children.delete(id)
        }),
      )
      if (survivors.length > 0) {
        opts.logger.error('codexctl process groups survived SIGKILL', { pids: survivors })
        // Failing here is the point: a clean report while something is still
        // editing the working tree is worse than a loud non-zero exit.
        throw new TridentError(
          'adapter_failed',
          `codexctl process group(s) survived SIGKILL: ${survivors.join(', ')}`,
        )
      }
    },
  }
}
