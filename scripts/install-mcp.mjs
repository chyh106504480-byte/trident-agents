#!/usr/bin/env node
/**
 * Registers the Trident MCP server into all three agents so each one can call
 * the hub — and therefore the other two.
 *
 *   node scripts/install-mcp.mjs [--dry-run] [--only claude,codex,dsh] [--url http://127.0.0.1:4317]
 *
 * Every step is idempotent: existing registrations are upgraded with their
 * caller identity when that can be done without losing configuration.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const urlIdx = args.indexOf('--url')
const hubUrl = urlIdx >= 0 ? args[urlIdx + 1] : (process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317')
const onlyIdx = args.indexOf('--only')
const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? '').split(',').filter(Boolean) : null
const wants = (name) => !only || only.includes(name)

const mcpEntry = join(repoRoot, 'packages', 'mcp', 'dist', 'bin.js')
if (!existsSync(mcpEntry)) {
  console.log(`! ${mcpEntry} does not exist yet — run \`npm run build\` first.`)
  console.log('  Continuing anyway; the path is what gets registered, not the file.')
}

const run = (cmd, argv, writes = false) => {
  if (dryRun && writes) {
    console.log(`  [dry-run] ${cmd} ${argv.join(' ')}`)
    return { ok: true, out: '' }
  }
  try {
    const out = execFileSync(cmd, argv, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, out }
  } catch (err) {
    return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || String(err) }
  }
}

const write = (file, body) => {
  if (dryRun) console.log(`  [dry-run] would update ${file}`)
  else writeFileSync(file, body)
}

const parseJson = (text) => {
  try { return JSON.parse(text) } catch { return null }
}

const jsonIndent = (text) => (/\n(\s+)"/.exec(text)?.[1] ?? '  ')

const codexAddArgv = (command, commandArgs, env) => [
  'mcp', 'add', 'trident',
  ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
  '--', command, ...commandArgs,
]

const addCodex = (command, commandArgs, env) => run(
  'codex', codexAddArgv(command, commandArgs, env), true,
)

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`

const formatCodexAdd = (command, commandArgs, env) => [
  'codex', ...codexAddArgv(command, commandArgs, env),
].map(shellQuote).join(' ')

const dshTridentBlock = (text) => {
  const start = /^([ \t]*)- id: mcp-trident[ \t]*$/m.exec(text)
  if (start === null) return null
  const afterStart = start.index + start[0].length
  const lines = /^[ \t]*(?=\S).*$/gm
  const rest = text.slice(afterStart)
  let end = text.length
  let line
  while ((line = lines.exec(rest)) !== null) {
    const indentation = /^[ \t]*/.exec(line[0])?.[0] ?? ''
    if (indentation.length <= start[1].length) {
      end = afterStart + line.index
      break
    }
  }
  return { start: start.index, end, block: text.slice(start.index, end) }
}

// ── Claude Code ─────────────────────────────────────────────────────────────
if (wants('claude')) {
  console.log('▸ Claude Code')
  const projectFile = join(repoRoot, '.mcp.json')
  const projectText = existsSync(projectFile) ? readFileSync(projectFile, 'utf8') : ''
  const project = parseJson(projectText)
  const trident = project?.mcpServers?.trident
  if (trident !== undefined) {
    if (trident?.env?.TRIDENT_CALLER) {
      console.log('  · already registered with caller identity')
    } else if (project === null || typeof trident !== 'object' || trident === null) {
      console.log(`  ! ${projectFile} cannot be safely migrated; add TRIDENT_CALLER=claude manually`)
    } else {
      trident.env = { ...(trident.env ?? {}), TRIDENT_CALLER: 'claude' }
      const suffix = projectText.endsWith('\n') ? '\n' : ''
      write(projectFile, `${JSON.stringify(project, null, jsonIndent(projectText))}${suffix}`)
      console.log(dryRun ? '  · would add TRIDENT_CALLER=claude to project .mcp.json' : '  ✓ added caller identity to project .mcp.json')
    }
  } else {
    const existing = run('claude', ['mcp', 'get', 'trident'])
    if (existing.ok) {
      console.log('  ! trident is registered outside project scope; add TRIDENT_CALLER=claude manually there')
      console.log('    project .mcp.json has no trident entry, so it was left unchanged')
    } else {
      const r = run('claude', [
        'mcp', 'add', 'trident',
        '-s', 'project',
        '-e', `TRIDENT_URL=${hubUrl}`,
        '-e', 'TRIDENT_CALLER=claude',
        '--', 'node', mcpEntry,
      ], true)
      console.log(r.ok ? '  ✓ registered (project scope → .mcp.json)' : `  ✗ ${r.out}`)
    }
  }
}

// ── Codex ───────────────────────────────────────────────────────────────────
if (wants('codex')) {
  console.log('▸ Codex')
  const existing = run('codex', ['mcp', 'get', 'trident', '--json'])
  if (!existing.ok && !existing.out.includes('No MCP server named')) {
    console.log(`  ✗ could not inspect existing registration: ${existing.out}`)
  } else if (!existing.ok) {
    const r = addCodex('node', [mcpEntry], {
      TRIDENT_URL: hubUrl,
      TRIDENT_CALLER: 'codex',
    })
    console.log(r.ok ? '  ✓ registered (~/.codex/config.toml)' : `  ✗ ${r.out}`)
  } else {
    const entry = parseJson(existing.out)
    const transport = entry?.transport
    if (entry === null || typeof transport !== 'object' || transport === null) {
      console.log('  ! existing trident registration could not be read; add TRIDENT_CALLER=codex manually')
    } else if (transport.env?.TRIDENT_CALLER) {
      console.log('  · already registered with caller identity')
    } else {
      const nonEmptyArray = (value) => Array.isArray(value) && value.length > 0
      const isSet = (value) => value !== undefined && value !== null
      const unsupported = transport.type !== 'stdio'
        || entry.enabled === false
        || nonEmptyArray(entry.enabled_tools)
        || nonEmptyArray(entry.disabled_tools)
        || isSet(entry.startup_timeout_sec)
        || isSet(entry.tool_timeout_sec)
        || isSet(entry.cwd)
        || nonEmptyArray(entry.env_vars)
        || isSet(transport.cwd)
        || nonEmptyArray(transport.env_vars)
      if (unsupported || typeof transport.command !== 'string' || !Array.isArray(transport.args)
        || !transport.args.every((value) => typeof value === 'string')) {
        console.log('  ! existing trident registration has settings codex mcp add cannot preserve; add TRIDENT_CALLER=codex manually')
      } else {
        const originalEnv = { ...(transport.env ?? {}) }
        const env = { ...originalEnv, TRIDENT_CALLER: 'codex' }
        const removed = run('codex', ['mcp', 'remove', 'trident'], true)
        if (!removed.ok) {
          console.log(`  ✗ ${removed.out}`)
        } else {
          const added = addCodex(transport.command, transport.args, env)
          if (added.ok) {
            console.log(dryRun ? '  · would add caller identity to existing registration' : '  ✓ added caller identity to existing registration')
          } else {
            console.log(`  ✗ ${added.out}`)
            const restored = addCodex(transport.command, transport.args, originalEnv)
            if (restored.ok) {
              console.log('  ✓ restored the original Codex registration')
            } else {
              console.log(`  ✗ failed to restore the original Codex registration: ${restored.out}`)
              console.log(`  ! Restore manually: ${formatCodexAdd(transport.command, transport.args, originalEnv)}`)
            }
          }
        }
      }
    }
  }
}

// ── DeepSeek Harness ────────────────────────────────────────────────────────
if (wants('dsh')) {
  console.log('▸ DeepSeek Harness')
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  // `acp` is the profile Trident itself drives. Registering the hub there lets a
  // Trident-created dsh session call back into Trident, which can recurse, so it
  // is opt-in via --include-acp.
  const profiles = args.includes('--include-acp') ? ['web', 'acp'] : ['web']
  for (const profile of profiles) {
    const patch = join(dshHome, 'profiles', profile, 'cordis.patch.yml')
    if (!existsSync(patch)) {
      console.log(`  · profile "${profile}" not present, skipping`)
      continue
    }
    const body = readFileSync(patch, 'utf8')
    const tridentBlock = dshTridentBlock(body)
    if (tridentBlock !== null) {
      const { start, end, block } = tridentBlock
      if (/^[ \t]*TRIDENT_CALLER:/m.test(block)) {
        console.log(`  · ${profile}: already registered with caller identity`)
        continue
      }
      const urlLine = /^([ \t]*)TRIDENT_URL:.*$/m.exec(block)
      if (!urlLine) {
        console.log(`  ! ${profile}: mcp-trident has no TRIDENT_URL line; add TRIDENT_CALLER: 'dsh' manually`)
        continue
      }
      const insertion = `${urlLine[0]}\n${urlLine[1]}TRIDENT_CALLER: 'dsh'`
      const urlEnd = urlLine.index + urlLine[0].length
      const updatedBlock = `${block.slice(0, urlLine.index)}${insertion}${block.slice(urlEnd)}`
      const nextBody = `${body.slice(0, start)}${updatedBlock}${body.slice(end)}`
      write(patch, nextBody)
      console.log(dryRun ? `  · ${profile}: would add TRIDENT_CALLER=dsh` : `  ✓ ${profile}: added caller identity`)
      continue
    }
    const block = [
      '',
      '# Trident — the tri-agent hub, so dsh can drive Claude Code and Codex.',
      '- insert:',
      '    - id: mcp-trident',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: trident',
      '        transport: stdio',
      '        command: node',
      `        args: ['${mcpEntry}']`,
      '        env:',
      `          TRIDENT_URL: '${hubUrl}'`,
      "          TRIDENT_CALLER: 'dsh'",
      '        toolCallTimeoutMs: 900000',
      '',
    ].join('\n')
    // An empty patch layer ships as the literal `[]`; a real entry replaces it.
    const next = body.replace(/^\s*\[\]\s*$/m, '').trimEnd() + '\n' + block
    if (dryRun) {
      console.log(`  [dry-run] would append to ${patch}:`)
      console.log(block.split('\n').map((l) => `      ${l}`).join('\n'))
    } else {
      write(patch, next)
      console.log(`  ✓ ${profile}: appended to ${patch}`)
    }
  }
}

console.log('')
console.log(dryRun ? 'dry run — nothing was written.' : 'done. Restart any running agent to pick the server up.')
if (wants('dsh') && !args.includes('--include-acp')) {
  console.log('note: the dsh `acp` profile was left alone (pass --include-acp to register there too).')
}
