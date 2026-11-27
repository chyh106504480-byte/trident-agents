import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { findClaudePython } from './desktop-chat.mjs'

test('Claude desktop hook Python suite', t => {
  const python = findClaudePython()
  if (!python) return t.skip('Python 3.9+ unavailable. Set TRIDENT_PYTHON to its absolute path.')
  const result = spawnSync(python, ['-I', '-B', 'scripts/desktop-claude-hook.test.py'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
    // Each hook case may first wait for its python3 exec to clear the system's exec-check queue.
    timeout: 120_000,
    killSignal: 'SIGKILL',
  })
  assert.equal(result.status, 0, [
    result.error?.message ?? `Python exited with ${result.signal ?? result.status}`,
    result.stdout, result.stderr,
  ].join('\n'))
})
