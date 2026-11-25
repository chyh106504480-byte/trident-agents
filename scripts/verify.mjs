#!/usr/bin/env node
/**
 * Trident build verification, run OUTSIDE the Codex session by codexctl.
 *
 * Type-checks only the packages that actually have sources yet, so the gate is
 * meaningful from the very first task instead of failing on empty directories.
 * Emits plain `file(line,col): error TSxxxx: message` lines so codexctl's
 * error_pattern can feed real compiler errors back to Codex.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tsc = join(root, 'node_modules', '.bin', 'tsc')

/** Recursively test whether a directory contains at least one .ts/.tsx file. */
function hasSources(dir) {
  if (!existsSync(dir)) return false
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (hasSources(p)) return true
    } else if (/\.tsx?$/.test(name)) return true
  }
  return false
}

const nodePackages = ['protocol', 'core', 'server', 'mcp', 'desktop']
const targets = nodePackages
  .map((p) => join('packages', p))
  .filter((p) => hasSources(join(root, p, 'src')))

let failed = false

if (targets.length) {
  console.log(`▸ tsc -b ${targets.join(' ')}`)
  const r = spawnSync(tsc, ['-b', '--pretty', 'false', ...targets], { cwd: root, stdio: 'inherit' })
  if (r.status !== 0) failed = true
} else {
  console.log('▸ no TypeScript sources yet, skipping node build')
}

// The web package is deliberately NOT checked here: `scripts/verify-web.mjs` owns it,
// so a backend task and a web task can run concurrently without one going red on the
// other's half-written file.

// Tests run against the freshly built output, so a green tsc is a precondition
// rather than a separate concern.
const builtTestDir = join(root, 'packages', 'core', 'dist')
// The task gate runs `npm test` right after this build, and that runs these same files again;
// running it here as well doubled every gate. Only the gate's build command in trident.org.json
// sets TRIDENT_SKIP_CORE_TESTS=1, so a plain `npm run build` still runs the tests here.
const skipCoreTests = process.env.TRIDENT_SKIP_CORE_TESTS === '1'
if (!failed && skipCoreTests) console.log('▸ 跳过 core 测试：闸门紧接着的 npm test 会跑同一份测试')
if (!failed && !skipCoreTests) {
  const builtTests = existsSync(builtTestDir)
    ? readdirSync(builtTestDir).filter((name) => name.endsWith('.test.js')).sort().map((name) => join(builtTestDir, name))
    : []
  console.log(`▸ node --test --test-concurrency=6 packages/core/dist/*.test.js (${builtTests.length} files)`)
  // Pass every file explicitly, not the directory. `node --test <dir>` reported
  // "1 test, 1 pass" here while discovering nothing at all — so for a long time
  // this gate was green because it ran no tests, which is worse than having no
  // gate. The count check below makes that failure mode impossible to repeat.
  // Never let an empty list fall back to Node's unrelated default discovery.
  const r = builtTests.length ? spawnSync(process.execPath, ['--test', '--test-concurrency=6', '--test-reporter=spec', ...builtTests], {
    cwd: root,
    encoding: 'utf8',
  }) : { status: 1, stdout: '', stderr: '✗ 没有找到 core 测试文件。\n' }
  process.stdout.write(r.stdout ?? '')
  process.stderr.write(r.stderr ?? '')
  const ran = Number(/^ℹ tests (\d+)$/m.exec(r.stdout ?? '')?.[1] ?? '0')
  if (r.status !== 0) failed = true
  // Core has more than 700 cases; a tiny shard alone must not count as the suite.
  else if (ran < 700) {
    console.error(`✗ 只跑了 ${ran} 个测试——测试发现坏了，当作失败处理。`)
    failed = true
  }
}

process.exit(failed ? 1 : 0)
