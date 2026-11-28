import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSessionStore } from './session-store.js'
import { createTaskStore } from './task-store.js'

const deadlineMs = 10_000
const lockHolder = `
  import { DatabaseSync } from 'node:sqlite'
  import { setTimeout as delay } from 'node:timers/promises'
  const db = new DatabaseSync(process.argv[1])
  db.exec('BEGIN IMMEDIATE')
  process.once('message', async () => {
    await delay(300)
    db.exec('COMMIT')
    db.close()
    process.disconnect()
  })
  process.send('locked')
`

async function writeWhileLocked(dataDir: string, write: () => void): Promise<void> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', lockHolder, join(dataDir, 'trident.db')], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    timeout: deadlineMs,
    killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  try {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(deadlineMs) })
    assert.equal(message, 'locked')
    // Start the hold interval only when the parent is ready to attempt its synchronous write.
    child.send('start')
    write()
    const [code, signal] = await closed
    assert.equal(signal, null)
    assert.equal(code, 0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}

test('session and task stores wait for a competing SQLite writer', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'trident-busy-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const sessions = createSessionStore({ dataDir })
  try {
    const tasks = createTaskStore({ dataDir })
    try {
      await t.test('session event', async () => {
        await writeWhileLocked(dataDir, () => {
          const event = sessions.appendEvent('ses_busy', { kind: 'turn.start', sessionId: 'ses_busy', promptId: 'prm_busy' })
          assert.deepEqual(sessions.listEvents('ses_busy'), [event])
        })
      })
      await t.test('task step', async () => {
        await writeWhileLocked(dataDir, () => {
          const step = tasks.appendStep('tsk_busy', {
            kind: 'prepare', cycle: 1, attempt: 0, agentId: null, model: null, sessionId: null,
            status: 'running', summary: '准备中', startedAt: Date.now(), endedAt: null,
          })
          assert.deepEqual(tasks.steps('tsk_busy'), [step])
        })
      })
    } finally {
      tasks.close()
    }
  } finally {
    sessions.close()
  }
})
