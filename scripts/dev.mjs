#!/usr/bin/env node
/**
 * `npm run dev` — the hub with a rebuild-on-change TypeScript watcher, plus the
 * Vite dev server. Ctrl-C stops both.
 */
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bin = (n) => join(root, 'node_modules', '.bin', n)
const children = []

function run(label, cmd, args, extraEnv = {}) {
  const child = spawn(cmd, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const tag = `[${label}]`
  const pipe = (stream, out) => {
    let buf = ''
    stream.on('data', (d) => {
      buf += d
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const l of lines) out.write(`${tag} ${l}\n`)
    })
  }
  pipe(child.stdout, process.stdout)
  pipe(child.stderr, process.stderr)
  child.on('exit', (code) => {
    process.stdout.write(`${tag} exited with ${code}\n`)
  })
  children.push(child)
  return child
}

// One tsc watcher covers all four node packages through project references.
run('tsc', bin('tsc'), ['-b', '--watch', '--preserveWatchOutput', 'packages/protocol', 'packages/core', 'packages/server', 'packages/mcp'])

// Give the first compile a moment before the server starts importing dist/.
setTimeout(() => {
  run('hub', process.execPath, ['--watch-path', join(root, 'packages'), join(root, 'packages/server/dist/bin.js')])
}, 4000)

run('web', bin('vite'), ['--config', join(root, 'packages/web/vite.config.ts')])

const stop = () => {
  for (const c of children) { try { c.kill('SIGTERM') } catch { /* already gone */ } }
  setTimeout(() => process.exit(0), 500)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
