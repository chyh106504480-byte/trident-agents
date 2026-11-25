#!/usr/bin/env node
/**
 * Web-only build gate. Kept separate from `verify.mjs` so a web task and a
 * backend task can run concurrently without racing on the same `.tsbuildinfo`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function hasSources(dir) {
  if (!existsSync(dir)) return false
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (hasSources(p)) return true }
    else if (/\.tsx?$/.test(name)) return true
  }
  return false
}

if (!hasSources(join(root, 'packages', 'web', 'src'))) {
  console.log('▸ no web sources yet, nothing to check')
  process.exit(0)
}

console.log('▸ tsc --noEmit -p packages/web')
const r = spawnSync(join(root, 'node_modules', '.bin', 'tsc'),
  ['--noEmit', '--pretty', 'false', '-p', join('packages', 'web', 'tsconfig.json')],
  { cwd: root, stdio: 'inherit' })
if (r.status !== 0) {
  console.error('✗ 前端类型检查未通过。注意 `vite build` 不做类型检查，所以"构建成功"并不能证明类型正确。')
  process.exit(1)
}
process.exit(0)
