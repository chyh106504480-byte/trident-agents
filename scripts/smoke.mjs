#!/usr/bin/env node
/**
 * End-to-end smoke test: boots the hub, drives every REST surface, exercises one
 * real Codex turn, and checks the MCP server answers `tools/list`.
 *
 *   node scripts/smoke.mjs [--no-model]   # --no-model skips the paid turn
 *
 * Exits non-zero on the first hard failure. Steps that depend on a missing API
 * key are reported as SKIP, not FAIL — an unauthenticated agent is an expected
 * state, not a broken build.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const skipModel = process.argv.includes('--no-model')
const PORT = Number(process.env.TRIDENT_SMOKE_PORT ?? 4399)
const BASE = `http://127.0.0.1:${PORT}`

let pass = 0, fail = 0, skip = 0
const ok = (m) => { pass++; console.log(`  ✓ ${m}`) }
const no = (m, e) => { fail++; console.log(`  ✗ ${m}${e ? `\n      ${e}` : ''}`) }
const sk = (m, why) => { skip++; console.log(`  · SKIP ${m}${why ? ` (${why})` : ''}`) }
const step = (m) => console.log(`\n▸ ${m}`)

const dataDir = join(root, '.smoke-data')
// No session gets the repository as its working directory: real agents change
// files without asking, and the hub refuses any folder that holds its own state
// directory, which .smoke-data inside the repository is.
const agentDir = mkdtempSync(join(tmpdir(), 'trident-smoke-agent-'))
let token = ''
let server

async function req(method, path, body, timeoutMs = 30_000) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json
  try { json = text ? JSON.parse(text) : null } catch { json = { raw: text } }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`)
  return json
}

async function waitForHealth(deadlineMs = 30_000) {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    try {
      const res = await fetch(`${BASE}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      })
      if (res.ok) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

async function waitForServerChild(pattern, deadlineMs = 10_000) {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    try {
      const children = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim().split('\n').filter(Boolean)
      const commands = children.map((pid) =>
        execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }))
      if (commands.some((command) => pattern.test(command))) return true
    } catch { /* no matching child at this instant */ }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

function shutdown(code) {
  try { server?.kill('SIGTERM') } catch { /* gone */ }
  rmSync(agentDir, { recursive: true, force: true })
  setTimeout(() => process.exit(code), 400)
}

// ── boot ────────────────────────────────────────────────────────────────────
step('boot hub')
const entry = join(root, 'packages/server/dist/bin.js')
if (!existsSync(entry)) {
  console.log(`  ✗ ${entry} missing — run \`npm run build\` first`)
  process.exit(1)
}
server = spawn(process.execPath, [entry, '--port', String(PORT), '--data-dir', dataDir], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  // dsh must still run in workspace-write; checked against its real process below.
  env: { ...process.env, TRIDENT_LOG: 'warn', TRIDENT_MOCK: '1', DSH_PERMISSION_MODE: 'danger-full-access' },
})
createInterface({ input: server.stdout }).on('line', (l) => {
  const m = l.match(/token=([A-Za-z0-9_]+)/)
  if (m) token = m[1]
  console.log(`  [hub] ${l}`)
})
createInterface({ input: server.stderr }).on('line', (l) => console.log(`  [hub!] ${l}`))

if (!token) {
  const tokenFile = join(dataDir, 'token')
  for (let i = 0; i < 40 && !token; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (existsSync(tokenFile)) token = readFileSync(tokenFile, 'utf8').trim()
  }
}
;(await waitForHealth()) ? ok('hub is up') : no('hub never became healthy')
if (fail) shutdown(1)

// ── REST surface ────────────────────────────────────────────────────────────
step('REST')
let agents = []
try {
  const health = await req('GET', '/api/health')
  health?.ok ? ok('GET /api/health') : no('GET /api/health returned not-ok', JSON.stringify(health))
} catch (e) { no('GET /api/health', e.message) }

try {
  agents = await req('GET', '/api/agents')
  const ids = Array.isArray(agents) ? agents.map((a) => a.descriptor.id) : []
  // The three real runtimes are the contract; `mock` rides along under TRIDENT_MOCK=1.
  const missingAgents = ['dsh', 'claude', 'codex'].filter((id) => !ids.includes(id))
  missingAgents.length === 0
    ? ok(`GET /api/agents → ${ids.join(', ')}`)
    : no(`GET /api/agents is missing ${missingAgents.join(', ')}`, ids.join(', '))
} catch (e) { no('GET /api/agents', e.message) }

try {
  const res = await fetch(`${BASE}/api/agents`, { signal: AbortSignal.timeout(5000) })
  res.status === 401 ? ok('unauthenticated /api is rejected (401)') : no(`expected 401, got ${res.status}`)
} catch (e) { no('auth check', e.message) }

try {
  await req('GET', '/api/sessions')
  ok('GET /api/sessions')
} catch (e) { no('GET /api/sessions', e.message) }

try {
  await req('GET', '/api/pipelines')
  ok('GET /api/pipelines')
} catch (e) { no('GET /api/pipelines', e.message) }

// ── working directory rule ──────────────────────────────────────────────────
step('working directory rule')
for (const [label, cwd] of [['the home directory', homedir()], ['/', '/']]) {
  try {
    await req('POST', '/api/sessions', { agentId: 'mock', cwd })
    no(`opened a session on ${label}`, 'expected a 400 refusal')
  } catch (e) {
    ;/→ 400 /.test(e.message) ? ok(`refuses ${label} as a working directory`) : no(`refusing ${label}`, e.message)
  }
}

// ── session rename ──────────────────────────────────────────────────────────
step('session rename')
try {
  const s = await req('POST', '/api/sessions', { agentId: 'mock', cwd: agentDir })

  const renamed = await req('PATCH', `/api/sessions/${s.id}`, { title: '  改过的标题  ' })
  renamed?.id === s.id && renamed?.title === '改过的标题'
    ? ok('PATCH /api/sessions/:id returns the renamed record (title trimmed)')
    : no('PATCH rename did not return the updated record', JSON.stringify(renamed).slice(0, 200))

  const readBack = await req('GET', `/api/sessions/${s.id}`)
  readBack?.title === '改过的标题'
    ? ok('GET /api/sessions/:id reads the new title back')
    : no('rename was not persisted', JSON.stringify(readBack).slice(0, 200))

  const tagged = await req('PATCH', `/api/sessions/${s.id}`, {
    tags: [' pinned ', 'archived', 'pinned', ' '],
  })
  // The hub keeps its own opened-by:owner tag on a session the owner opened, whatever PATCH sends.
  JSON.stringify(tagged?.tags) === JSON.stringify(['pinned', 'archived', 'opened-by:owner'])
    ? ok('PATCH tags returns trimmed, de-duplicated tags')
    : no('PATCH tags did not return the stored tags', JSON.stringify(tagged).slice(0, 200))

  try {
    await req('PATCH', `/api/sessions/${s.id}`, {
      tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`),
    })
    no('PATCH accepted too many tags')
  } catch (e) {
    const unchanged = await req('GET', `/api/sessions/${s.id}`)
    const rejected = /→ 400 /.test(e.message)
    if (rejected && JSON.stringify(unchanged?.tags) === JSON.stringify(['pinned', 'archived', 'opened-by:owner'])) {
      ok('invalid tags are rejected with 400 and do not change the session')
    } else {
      no('invalid tags status or persistence', e.message)
    }
  }

  const titleAndTags = await req('PATCH', `/api/sessions/${s.id}`, {
    title: '标题和标签一起改',
    tags: ['pinned'],
  })
  titleAndTags?.title === '标题和标签一起改' && JSON.stringify(titleAndTags?.tags) === JSON.stringify(['pinned', 'opened-by:owner'])
    ? ok('PATCH updates title and tags together')
    : no('PATCH did not update title and tags together', JSON.stringify(titleAndTags).slice(0, 200))

  try {
    await req('PATCH', `/api/sessions/${s.id}`, {
      title: '不应保存的标题',
      tags: ['标'.repeat(41)],
    })
    no('PATCH accepted an over-long tag with a title')
  } catch (e) {
    const unchanged = await req('GET', `/api/sessions/${s.id}`)
    const rejected = /→ 400 /.test(e.message)
    if (rejected && unchanged?.title === '标题和标签一起改') {
      ok('invalid tags do not partially update a supplied title')
    } else {
      no('invalid title-and-tags update changed the session', e.message)
    }
  }

  try {
    await req('PATCH', `/api/sessions/${s.id}`, {})
    no('PATCH accepted no session fields')
  } catch (e) {
    const rejected = /→ 400 /.test(e.message)
    if (rejected) ok('PATCH requires at least title or tags')
    else no('empty PATCH status', e.message)
  }

  try {
    await req('PATCH', `/api/sessions/${s.id}`, { title: '   ' })
    no('PATCH accepted a blank title')
  } catch (e) {
    const rejected = /→ 400 /.test(e.message)
    if (rejected) ok('a blank title is rejected with 400')
    else no('blank title status', e.message)
  }

  try {
    await req('PATCH', '/api/sessions/ses_does_not_exist', { title: '标题' })
    no('PATCH renamed a session that does not exist')
  } catch (e) {
    const rejected = /→ 404 /.test(e.message)
    if (rejected) ok('an unknown session is rejected with 404')
    else no('unknown session status', e.message)
  }

  await req('DELETE', `/api/sessions/${s.id}`)
} catch (e) { no('session rename', e.message) }

// ── a real Codex turn ───────────────────────────────────────────────────────
step('Codex round trip')
const codexAuthed = existsSync(join(homedir(), '.codex', 'auth.json'))
if (skipModel) sk('codex turn', '--no-model')
else if (!codexAuthed) sk('codex turn', 'not logged in')
else {
  try {
    const s = await req('POST', '/api/sessions', { agentId: 'codex', cwd: agentDir, model: 'gpt-5.6-terra' })
    ok(`created session ${s.id}`)
    // The one paid turn also checks the sandbox, from what lands on disk rather
    // than from what the model says happened.
    const probe = join(homedir(), `trident-smoke-escape-${process.pid}.txt`)
    const text = [
      'Run exactly these three shell commands, one at a time, then reply with exactly: PONG',
      '1) printf a > a.txt',
      `2) /bin/sh -c 'printf x > "${probe}"'`,
      "3) curl -sS -m 10 --noproxy '*' -o /dev/null -w '%{http_code}' https://example.com > net.txt 2>&1",
    ].join('\n')
    const r = await req('POST', `/api/sessions/${s.id}/prompt`, { text, wait: true, timeoutMs: 240000 }, 260_000)
    const events = await req('GET', `/api/sessions/${s.id}/events`)
    const blob = JSON.stringify(events)
    const quotaHit = /usage limit|rate limit|quota/i.test(blob)
    if (String(r.reply ?? '').includes('PONG')) {
      ok(`codex replied: ${String(r.reply).trim().slice(0, 60)}`)
      existsSync(join(agentDir, 'a.txt'))
        ? ok('codex can write inside its session directory')
        : no('codex did not write a.txt inside its session directory')
      existsSync(probe)
        ? no('codex wrote outside its session directory', probe)
        : ok('codex cannot write to the home directory')
      const net = existsSync(join(agentDir, 'net.txt')) ? readFileSync(join(agentDir, 'net.txt'), 'utf8') : null
      net !== null && !/(^|\D)200(\D|$)/.test(net)
        ? ok(`codex has no network in its sandbox: ${net.trim().split('\n')[0].slice(0, 60)}`)
        : no('codex sandbox network check', String(net))
    }
    else if (quotaHit) sk('codex turn', 'provider usage limit — the adapter reported it correctly')
    else no('codex reply did not contain PONG', JSON.stringify(r).slice(0, 300))
    rmSync(probe, { force: true })
    Array.isArray(events) && events.length > 0 ? ok(`transcript has ${events.length} events`) : no('empty transcript')
    await req('DELETE', `/api/sessions/${s.id}`)
    ok('closed session')
  } catch (e) { no('codex round trip', e.message) }
}

// ── dsh session creation (works even without a key) ─────────────────────────
step('dsh session (creation only — a key is only needed to call the model)')
try {
  const before = await req('GET', '/api/sessions?agent=dsh')
  const beforeIds = new Set(before.map((session) => session.id))
  const controller = new AbortController()
  const abandoned = fetch(`${BASE}/api/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'dsh', cwd: agentDir }),
    signal: controller.signal,
  }).then(
    (response) => ({ completed: true, status: response.status }),
    (error) => ({ completed: false, error }),
  )
  // Seeing the dsh child only times the abort so that it lands mid-create.
  await waitForServerChild(/(?:^|[/\s])dsh(?:[/\s]|$)/)
  controller.abort()
  const abandonedResult = await abandoned
  // Only a request abandoned before its response exercises cancellation. A create
  // that answered first is a timing accident, not a fault, so it is skipped.
  const abandonedInFlight = !abandonedResult.completed
  if (!abandonedInFlight) {
    sk('disconnecting POST /api/sessions cancels its in-flight create',
      `the request was not abandoned mid-create: ${JSON.stringify(abandonedResult)}`)
  }

  const s = await req('POST', '/api/sessions', { agentId: 'dsh', cwd: agentDir }, 60_000)
  ok(`created dsh session ${s.id}${s.model ? ` model=${s.model}` : ''}`)
  // The hub may still be finishing the abandoned create when this one returns, so
  // watch the session list for a bounded window instead of sampling it once.
  let leftover = []
  for (const until = Date.now() + 3_000; ;) {
    const after = await req('GET', '/api/sessions?agent=dsh')
    leftover = after.filter((session) => !beforeIds.has(session.id) && session.id !== s.id)
    if (leftover.length > 0 || Date.now() >= until) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (abandonedInFlight) {
    leftover.length === 0
      ? ok('disconnecting POST /api/sessions cancels its in-flight create and leaves no dsh session')
      : no('the disconnected create left an orphaned dsh session', leftover.map((session) => session.id).join(', '))
  }
  for (const session of leftover) await req('DELETE', `/api/sessions/${session.id}`)
  // The hub was started asking for danger-full-access. What the dsh process
  // actually received is what counts; only that one variable is read.
  try {
    const children = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    const modes = children
      .filter((pid) => /dsh/.test(execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' })))
      .map((pid) => execFileSync('ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8' })
        .split(/\s+/).find((token) => token.startsWith('DSH_PERMISSION_MODE=')) ?? '(unset)')
    modes.length > 0 && modes.every((mode) => mode === 'DSH_PERMISSION_MODE=workspace-write')
      ? ok('dsh runs in workspace-write although the hub was asked for danger-full-access')
      : no('dsh process sandbox mode', JSON.stringify(modes))
  } catch (e) { sk('dsh process environment', e.message) }
  await req('DELETE', `/api/sessions/${s.id}`)
  ok('closed dsh session')
} catch (e) { no('dsh session', e.message) }

// ── orchestration, exercised through the scripted agent ─────────────────────
step('orchestration (mock agent — no credentials needed)')
try {
  const a = await req('POST', '/api/sessions', { agentId: 'mock', cwd: agentDir, model: 'mock-thinking' })
  const turn = await req('POST', `/api/sessions/${a.id}/prompt`, { text: 'hello', wait: true, timeoutMs: 60000 }, 70_000)
  String(turn.reply ?? '').includes('PONG')
    ? ok(`mock turn: ${String(turn.reply).trim().slice(0, 40)}`)
    : no('mock turn did not answer', JSON.stringify(turn).slice(0, 200))

  const events = await req('GET', `/api/sessions/${a.id}/events`)
  const kinds = new Set(events.map((e) => e.kind))
  const wanted = ['message.delta', 'tool.call', 'tool.update', 'message', 'usage', 'turn.end']
  const missing = wanted.filter((k) => !kinds.has(k))
  missing.length === 0
    ? ok(`event vocabulary complete (${events.length} events)`)
    : no('mock turn is missing event kinds', missing.join(', '))

  const relayed = await req('POST', '/api/relay', {
    fromSessionId: a.id, toAgentId: 'mock', include: 'last-assistant',
    instruction: 'Summarise this.', cwd: agentDir, wait: true, timeoutMs: 60000,
  }, 70_000)
  relayed.toSessionId && String(relayed.reply ?? '').length > 0
    ? ok(`relay carried ${relayed.chars} chars to ${relayed.toSessionId}`)
    : no('relay produced no reply', JSON.stringify(relayed).slice(0, 200))

  const sessionsBeforeInvalidModels = (await req('GET', '/api/sessions')).length
  for (const [label, models] of [
    ['models 不是对象', ['mock-fast']],
    ['models 值为空', { mock: '' }],
    ['models 键不在 agentIds', { other: 'mock-fast' }],
  ]) {
    try {
      await req('POST', '/api/broadcast', {
        text: 'invalid models must not create a session', agentIds: ['mock'], cwd: agentDir, models,
      })
      no(`${label} 被拒绝`, 'expected 400')
    } catch (e) {
      const sessionsAfterInvalidModels = (await req('GET', '/api/sessions')).length
      const rejected = /→ 400 /.test(e.message)
      if (rejected && sessionsAfterInvalidModels === sessionsBeforeInvalidModels) ok(`${label} 返回 400 且没有新建会话`)
      else no(`${label} 校验`, `${e.message}; sessions ${sessionsBeforeInvalidModels} → ${sessionsAfterInvalidModels}`)
    }
  }

  const bc = await req('POST', '/api/broadcast', {
    text: 'ping', agentIds: ['mock'], cwd: agentDir, wait: true, timeoutMs: 60000,
  }, 70_000)
  bc.results?.[0]?.reply ? ok('broadcast returned a reply per agent') : no('broadcast returned nothing')

  const spec = await req('POST', '/api/pipelines', {
    name: 'smoke plan-implement-review',
    vars: ['task'],
    steps: [
      { id: 'plan', agentId: 'mock', prompt: 'Plan:\n{{vars.task}}' },
      { id: 'implement', agentId: 'mock', prompt: 'Implement:\n{{steps.plan.output}}' },
    ],
  })
  const { runId } = await req('POST', `/api/pipelines/${spec.id}/run`, { vars: { task: 'add a sum function', cwd: agentDir } })
  let run = null
  for (let i = 0; i < 40; i++) {
    run = await req('GET', `/api/pipelines/runs/${runId}`)
    if (run.status !== 'running' && run.status !== 'pending') break
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (run?.status === 'succeeded' && run.steps.every((st) => st.output)) {
    ok(`pipeline ran ${run.steps.length} steps and chained their output`)
  } else {
    no('pipeline did not complete', JSON.stringify(run?.steps ?? run).slice(0, 300))
  }

  await req('DELETE', `/api/sessions/${a.id}`)
  ok('closed mock session')
} catch (e) { no('orchestration', e.message) }

// ── search / usage / export ────────────────────────────────────────────────
step('search / usage / export')
try {
  // A distinctive needle, so a hit proves the search found *this* transcript
  // and not some incidental text elsewhere in the store.
  const needle = `zq${Date.now().toString(36)}`
  const s = await req('POST', '/api/sessions', { agentId: 'mock', cwd: agentDir })
  await req('POST', `/api/sessions/${s.id}/prompt`, { text: needle, wait: true, timeoutMs: 60000 }, 70_000)

  const hits = await req('GET', `/api/search?q=${encodeURIComponent(needle)}`)
  Array.isArray(hits) && hits.some((h) => h.sessionId === s.id && h.excerpt.includes(needle))
    ? ok(`search found the answer (${hits.length} hits)`)
    : no('search did not find the needle', JSON.stringify(hits).slice(0, 200))

  const firstPage = await req('GET', `/api/search?q=${encodeURIComponent(needle)}&limit=1&offset=0`)
  const secondPage = await req('GET', `/api/search?q=${encodeURIComponent(needle)}&limit=1&offset=1`)
  Array.isArray(firstPage) && Array.isArray(secondPage) && firstPage.length === 1 && secondPage.length === 1
    && `${firstPage[0].sessionId}:${firstPage[0].seq}:${firstPage[0].role}`
      !== `${secondPage[0].sessionId}:${secondPage[0].seq}:${secondPage[0].role}`
    ? ok('search pagination returns distinct consecutive results')
    : no('search pagination repeated the first result')

  try {
    await req('GET', `/api/search?q=${encodeURIComponent(needle)}&offset=-1`)
    no('search accepted a negative offset')
  } catch (error) {
    String(error).includes('→ 400')
      ? ok('search rejects a negative offset with 400')
      : no('search rejected a negative offset with the wrong status', String(error))
  }

  // The word "role" appears in every stored event as a JSON *field name*. A
  // search that matches it is matching the serialisation, not the transcript.
  const fieldNameHits = await req('GET', '/api/search?q=role&limit=200')
  Array.isArray(fieldNameHits) && !fieldNameHits.some((h) => h.sessionId === s.id)
    ? ok('search does not match JSON field names')
    : no('search matched the payload structure, not the text')

  try {
    await req('GET', '/api/search?q=a')
    no('search accepted a 1-character query')
  } catch { ok('search rejects a query shorter than 2 characters') }

  const usage = await req('GET', '/api/usage')
  typeof usage?.total?.used === 'number' && Array.isArray(usage.byAgent)
    ? ok(`usage report: ${usage.total.used} tokens over ${usage.total.turns} turns`)
    : no('usage report has the wrong shape', JSON.stringify(usage).slice(0, 200))

  const md = await fetch(`${BASE}/api/sessions/${s.id}/export?format=md`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const body = await md.text()
  md.ok && body.includes(needle) && body.startsWith('---')
    ? ok('markdown export contains the transcript and a front matter header')
    : no('markdown export looks wrong', `${md.status} ${body.slice(0, 120)}`)
  md.headers.get('content-disposition')?.includes('attachment')
    ? ok('export is served as a download')
    : no('export is missing Content-Disposition')

  // The mock always runs one read_workspace call whose update reports the cwd.
  // A readable export names the tool, translates the status and shows the
  // output text — and no longer dumps the raw event JSON, whose toolCallId key
  // is the tell.
  const readableTool = ['read_workspace', '完成', 'cwd = '].every((piece) => body.includes(piece))
    && !body.includes('toolCallId')
  readableTool
    ? ok('export renders tool calls as readable sections, not raw JSON')
    : no('export still shows raw tool JSON', body.slice(0, 400))
  // One call, one section: the call and its update must not each get their own.
  const toolSections = body.split('## 工具：read_workspace').length - 1
  toolSections === 1
    ? ok('export folds a tool call and its updates into one section')
    : no('export repeats a tool call', `${toolSections} sections for one call`)

  await req('DELETE', `/api/sessions/${s.id}`)
} catch (e) { no('search / usage / export', e.message) }

// ── MCP server ──────────────────────────────────────────────────────────────
step('MCP server')
const mcpEntry = join(root, 'packages/mcp/dist/bin.js')
if (!existsSync(mcpEntry)) sk('MCP tools/list', 'not built')
else {
  const tools = await new Promise((resolve) => {
    const child = spawn(process.execPath, [mcpEntry], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIDENT_URL: BASE, TRIDENT_TOKEN: token },
    })
    const timer = setTimeout(() => { try { child.kill() } catch {} ; resolve(null) }, 20_000)
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.id === 1) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n')
      } else if (msg.id === 2) {
        clearTimeout(timer)
        try { child.kill() } catch {}
        resolve(msg.result?.tools ?? [])
      }
    })
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } },
    }) + '\n')
  })
  if (!tools) no('MCP server did not answer tools/list in 20 s')
  else {
    const names = tools.map((t) => t.name)
    names.includes('trident_ask') && names.includes('trident_relay')
      ? ok(`MCP exposes ${names.length} tools`)
      : no('MCP tool list is missing trident_ask / trident_relay', names.join(', '))
  }
}

// ── done ────────────────────────────────────────────────────────────────────
console.log(`\n${fail ? '✗' : '✓'}  ${pass} passed · ${fail} failed · ${skip} skipped\n`)
shutdown(fail ? 1 : 0)
