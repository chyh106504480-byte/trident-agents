#!/usr/bin/env node
// Focused desktop regression checks; the final gate remains npm run build && npm test.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const result = spawnSync(process.execPath, [
  '--import', './packages/web/src/test-setup.mjs', '--test',
  'packages/core/src/desktop-messaging.test.ts',
  'packages/core/src/desktop-native.test.ts',
  'packages/core/src/desktop-recovery.test.ts',
  'packages/server/src/desktop-http.test.ts',
  'packages/mcp/src/desktop-tools.test.ts',
  'scripts/desktop-chat.test.mjs',
  'scripts/desktop-mcp-client.test.mjs',
], { cwd: root, stdio: 'inherit' })
const hook = spawnSync('python3', ['scripts/desktop-claude-hook.test.py'], { cwd: root, stdio: 'inherit', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
process.exitCode = result.status || hook.status || 0
