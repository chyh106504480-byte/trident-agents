#!/usr/bin/env node
/**
 * Creates the `acp` dsh profile Trident drives, and reports what still needs a
 * human (an API key). Safe to re-run: it never overwrites an existing profile.
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = join(DSH_HOME, 'profiles', 'acp')

const files = {
  'package.json': JSON.stringify(
    {
      name: 'dsh-profile-acp',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    },
    null,
    2,
  ) + '\n',
  'cordis.yml': '# dsh profile root — composed from the bundles in package.json.\n[]\n',
  'cordis.patch.yml': '# Your patch layer for the acp profile, applied after every bundle layer.\n[]\n',
  'pnpm-workspace.yaml': 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
}

let created = false
if (!existsSync(profile)) {
  mkdirSync(profile, { recursive: true })
  created = true
}
for (const [name, body] of Object.entries(files)) {
  const p = join(profile, name)
  if (!existsSync(p)) {
    writeFileSync(p, body)
    created = true
  }
}
console.log(`${created ? '✓ created' : '· already present'}  ${profile}`)

try {
  const v = execFileSync('dsh', ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim()
  console.log(`✓ dsh ${v}`)
} catch {
  console.log('✗ dsh not found — install it with:  npm i -g @deepseek-ai/dsh')
  process.exit(1)
}

const credFile = join(DSH_HOME, '.credentials.yaml')
const envFile = join(DSH_HOME, '.env')
const read = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const authed =
  !!process.env.DEEPSEEK_API_KEY ||
  /deepseek/i.test(read(credFile)) ||
  /DEEPSEEK_API_KEY/.test(read(envFile))

if (authed) {
  console.log('✓ DeepSeek credentials found')
} else {
  console.log('')
  console.log('✗ No DeepSeek API key yet. dsh will start, create sessions and stream —')
  console.log('  it will only fail at the moment it calls the model. Pick one:')
  console.log('')
  console.log('    1)  dsh web        → Settings → Models → paste the key   (recommended)')
  console.log(`    2)  echo 'DEEPSEEK_API_KEY=sk-...' >> ${envFile}`)
  console.log('    3)  export DEEPSEEK_API_KEY=sk-...   before starting Trident')
  console.log('')
}
