#!/usr/bin/env node
// Owner enrollment and endpoint-scoped communication. No model sessions are created.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TridentError } from '@trident/protocol'

const quote = value => `'${value.replace(/'/g, `'\\''`)}'`
/** Atomically writes a private 0600 JSON file without deleting another writer's temporary file. */
export const privateJson = (file, value, { suffix = randomBytes(6).toString('hex') } = {}) => {
  if (existsSync(file) && (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())) throw Error('Refusing non-regular binding/config file')
  const payload = JSON.stringify(value, null, 2) + '\n'
  const temporary = `${file}.${suffix}.tmp`
  let created = false
  let fd
  try {
    fd = openSync(temporary, 'wx', 0o600)
    created = true
    writeFileSync(fd, payload)
    closeSync(fd)
    fd = undefined
    chmodSync(temporary, 0o600)
    renameSync(temporary, file)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    if (created) {
      try { rmSync(temporary, { force: true }) } catch {}
    }
    throw error
  }
}

/** Uses standard MCP through an explicitly approved shell invocation when a host has no network access. */
export async function invokeDesktopMcp(binding, { method, path, body }) {
  const name = method === 'GET' ? ({ '/endpoints': 'members', '/rooms': 'rooms', '/inbox': 'inbox', '/status': 'status' }[path]
    ?? (path.startsWith('/messages/') ? 'status' : undefined)) : ({ '/send': 'send', '/ack': 'ack' }[path])
  if (!name) throw Error('MCP CLI only supports scoped communication operations')
  const { openDesktopMcp } = await import('./desktop-mcp-client.mjs')
  const client = await openDesktopMcp({ threadId: binding.endpoint.nativeId, surface: binding.endpoint.surface,
    homeDir: homedir(), dataDir: binding.dataDir, bindingFile: binding.file })
  try {
    const result = await client.callTool({ name: `trident_chat_${name}`,
      arguments: body ?? (path.startsWith('/messages/') ? { messageId: decodeURIComponent(path.slice('/messages/'.length)) } : {}) })
    if (result.isError) throw Error(result.content?.[0]?.text ?? 'MCP operation failed')
    return JSON.parse(result.content[0].text)
  } finally { await client.close() }
}

/** Saves the one-time endpoint capability privately and emits an MCP registration without inline secrets. */
export function saveDesktopBinding({ dataDir, baseUrl, repoRoot: root, result }) {
  if (!/^endpoint[_-][a-zA-Z0-9_-]+$/.test(result.endpoint.id)) throw Error('Invalid endpoint id')
  const directory = join(dataDir, 'desktop-endpoints', result.endpoint.id)
  for (const path of [join(dataDir, 'desktop-endpoints'), directory]) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw Error('Endpoint state cannot follow links')
    mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  const binding = { version: 1, baseUrl, repoRoot: root, dataDir, endpointId: result.endpoint.id,
    endpoint: result.endpoint, key: result.key, file: join(directory, 'binding.json'), directory }
  privateJson(binding.file, binding)
  privateJson(join(directory, 'mcp-registration.json'), { command: process.execPath, args: [join(root, 'packages/mcp/dist/bin.js')],
    env: { TRIDENT_DESKTOP_BINDING: binding.file } })
  return binding
}

function findPublishedBinding(dataDir, identity) {
  const root = join(dataDir, 'desktop-endpoints')
  let match = null
  try {
    if (!lstatSync(root).isDirectory()) return null
    for (const id of readdirSync(root)) {
      if (!/^endpoint[_-][a-zA-Z0-9_-]+$/.test(id)) continue
      const directory = join(root, id)
      if (!lstatSync(directory).isDirectory()) return null
      const bindingFile = join(directory, 'binding.json')
      if (!lstatSync(bindingFile, { throwIfNoEntry: false })) continue
      const fd = openSync(bindingFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) return null
        const binding = JSON.parse(readFileSync(fd, 'utf8'))
        const { endpoint } = binding
        if (endpoint.surface !== identity.surface || endpoint.nativeId !== identity.nativeId || endpoint.hostId !== identity.hostId) continue
        if (match || binding.version !== 1 || binding.endpointId !== id || endpoint.id !== id || typeof binding.key !== 'string' || !binding.key.trim()) return null
        match = { endpoint, bindingFile, mcpRegistration: join(directory, 'mcp-registration.json'), recovered: true }
      } finally { closeSync(fd) }
    }
  } catch { return null }
  return match
}

/**
 * What the experimental Claude listener still needs on this machine: Python 3 and the dialogue-pairing
 * runtime (peer_wake.py and the Mailbox in peer_bridge.py), which Trident does not ship. Empty when ready.
 */
export function claudeHookMissing({ legacyRoot, python, hookScript, exists = existsSync }) {
  const missing = exists(python) ? [] : [`Python 3（${python}）`]
  for (const file of ['runtime/peer_wake.py', 'runtime/peer_bridge.py']) {
    if (!exists(join(legacyRoot, file))) missing.push(join(legacyRoot, file))
  }
  if (hookScript !== undefined && !exists(hookScript)) missing.push(hookScript)
  return missing
}

// What the hook itself uses from the runtime; checked by importing with the real interpreter.
const RUNTIME_CHECK = 'import sys; sys.path.insert(0, sys.argv[1]); import peer_wake, peer_bridge; '
  + 'assert hasattr(peer_bridge, "Mailbox") and all(hasattr(peer_bridge.Mailbox, name) for name in ("bind_session", "close")) '
  + 'and all(hasattr(peer_wake, name) for name in ("EVENTS", "listen", "valid_scope"))'

/** Installs only this native session's hook, preserving every unrelated setting and hook. */
export function installClaudeHooks(binding, { initialize = true, legacyRoot = join(homedir(), 'Documents/Codex/dialogue-pairing'), python = join(homedir(), '.local/bin/python3'), maintenanceEndpointId, claudeUrl } = {}) {
  const endpoint = binding.endpoint
  if (endpoint.surface !== 'claude' || !endpoint.cwd || endpoint.hostId !== 'local') throw Error('Expected a local Claude endpoint with a workspace')
  // Checked before any file is written, so a machine without the runtime keeps its settings untouched.
  if (initialize) {
    const missing = claudeHookMissing({ legacyRoot, python, hookScript: join(binding.repoRoot, 'scripts/desktop-claude-hook.py') })
    if (!existsSync(join(binding.repoRoot, 'scripts/desktop-chat.mjs'))) missing.push(join(binding.repoRoot, 'scripts/desktop-chat.mjs'))
    if (missing.length === 0) {
      try {
        execFileSync(python, ['-I', '-B', '-c', RUNTIME_CHECK, join(legacyRoot, 'runtime')], { timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        missing.push(`能在 ${python} 里导入、带 Mailbox（bind_session/close）与 EVENTS/listen/valid_scope 的 peer_bridge 与 peer_wake`)
      }
    }
    if (missing.length > 0) {
      throw Error(`Claude Code Desktop 原会话接续是实验功能，这台机器还缺：${missing.join('、')}。Trident 的其他功能不受影响；详见 docs/desktop-conversations.md。`)
    }
  }
  const folder = join(endpoint.cwd, '.claude')
  if (existsSync(folder) && lstatSync(folder).isSymbolicLink()) throw Error('Claude settings directory cannot be a symlink')
  mkdirSync(folder, { recursive: true })
  const settingsFile = join(folder, 'settings.local.json')
  if (existsSync(settingsFile) && lstatSync(settingsFile).isSymbolicLink()) throw Error('Claude settings cannot be a symlink')
  const original = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {}
  const backup = join(binding.directory, 'claude-settings.before.json')
  if (!existsSync(backup)) privateJson(backup, { existed: existsSync(settingsFile), settings: original })
  const command = [python, join(binding.repoRoot, 'scripts/desktop-claude-hook.py'), '--state', binding.directory,
    '--native-id', endpoint.nativeId, '--cwd', endpoint.cwd, '--legacy-root', legacyRoot].map(quote).join(' ')
  const settings = structuredClone(original)
  settings.hooks ??= {}
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'ConfigChange', 'SessionEnd']) {
    const entries = settings.hooks[event] ?? []
    if (!entries.some(entry => entry.hooks?.some(hook => hook.command === command))) {
      entries.push({ ...(event === 'ConfigChange' ? { matcher: 'local_settings' } : {}), hooks: [event === 'SessionEnd'
        ? { type: 'command', command, async: true, timeout: 10 }
        : { type: 'command', command, asyncRewake: true, timeout: 86410 }] })
    }
    settings.hooks[event] = entries
  }
  if (initialize) {
    const code = `import sys,json; from pathlib import Path; sys.path.insert(0,sys.argv[1]); from peer_bridge import Mailbox; b=json.loads(sys.stdin.read()); root=Path(b['directory']); box=Mailbox(root,'claude'); box.bind_session(b['endpoint']['nativeId']); box.close(); c={'version':1,'enabled':True,'session_id':b['endpoint']['nativeId'],'claude_cwd':b['endpoint']['cwd'],'inbox_command':b['inboxCommand']}; (root/'.peer-mailbox/wake-control.json').write_text(json.dumps(c))`
    const inboxCommand = [process.execPath, join(binding.repoRoot, 'scripts/desktop-chat.mjs'), '--binding', binding.file, 'inbox'].map(quote).join(' ')
    execFileSync(python, ['-c', code, join(legacyRoot, 'runtime')], { input: JSON.stringify({ ...binding, inboxCommand }), timeout: 10_000, stdio: ['pipe', 'pipe', 'pipe'] })
  }
  privateJson(settingsFile, settings)
  if (maintenanceEndpointId !== undefined || claudeUrl !== undefined) {
    if (typeof maintenanceEndpointId !== 'string' || !/^endpoint[_-][a-zA-Z0-9_-]+$/.test(maintenanceEndpointId)
      || typeof claudeUrl !== 'string' || !/^claude\.ai\/epitaxy\/local_[0-9a-f-]{36}$/.test(claudeUrl)) throw Error('Expected a pinned maintenance endpoint and existing Claude conversation URL')
    privateJson(join(binding.directory, 'recovery-config.json'), { version: 1, endpointId: endpoint.id, nativeId: endpoint.nativeId,
      cwd: endpoint.cwd, maintenanceEndpointId, claudeUrl })
  }
  return { endpointId: binding.endpointId, settingsFile, requiresPreparationTurn: true }
}

function argumentsOf(args) {
  const flags = {}, positional = []
  for (let index = 0; index < args.length; index++) {
    if (args[index].startsWith('--')) {
      const key = args[index].slice(2)
      if (['mcp', 'help', 'resume'].includes(key) || !args[index + 1] || args[index + 1].startsWith('--')) flags[key] = true
      else flags[key] = args[++index]
    } else positional.push(args[index])
  }
  return { flags, positional }
}

/** Runs the local owner and endpoint commands with their usual credential scopes. */
export async function runDesktopChat(args) {
  const { flags, positional } = argumentsOf(args)
  const command = positional[0]
  if (!command || flags.help) {
    console.log('Trident existing chats: attach, create, duty set <project> <endpointId>, duty clear <project>, room, members, rooms, inbox, send, ack, status, probe, flush, pause-endpoint, pause-room, prepare-claude.\nUse --binding <private JSON> for scoped communication; send uses --body-file <UTF-8 file> and --request-id <stable id>.\ncreate (owner only) opens a new visible Antigravity or Codex chat and enrolls it: create [--surface antigravity|codex] --title <title> --prompt-file <UTF-8 file> [--model <model>] [--project <new folder under ~/Documents/Trident 项目> | --cwd <existing directory, Codex only>]; Codex needs one of them.')
    return
  }
  let binding = null
  if (flags.binding) {
    const stat = lstatSync(flags.binding)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw Error('Binding must be a private, user-owned regular file')
    binding = JSON.parse(readFileSync(flags.binding, 'utf8'))
    if (binding.version !== 1 || !binding.key || !binding.endpointId) throw Error('Invalid binding')
  }
  const dataDir = flags['data-dir'] ?? process.env.TRIDENT_DATA_DIR ?? join(homedir(), '.trident')
  const baseUrl = binding?.baseUrl ?? flags.url ?? process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317'
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) throw Error('Only a local Trident messaging endpoint is supported')
  let key
  const api = async (method, path, body) => {
    if (flags.mcp) {
      if (!binding) throw Error('MCP CLI mode requires an endpoint binding')
      return invokeDesktopMcp(binding, { method, path, body })
    }
    key ??= binding?.key ?? readFileSync(join(dataDir, 'token'), 'utf8').trim()
    let response
    try {
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/desktop${path}`, { method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
    } catch { throw new TridentError('agent_unavailable', 'Trident request failed or timed out. Keep the request-id; do not blindly submit a new one.') }
    let value
    // JSON parser diagnostics can quote a partial enrollment response containing the key.
    try { value = await response.json() }
    catch { throw new TridentError('adapter_failed', '无法读取 Trident 响应。') }
    if (!response.ok) throw new TridentError(value.error?.code ?? 'internal', typeof value.error === 'string' ? value.error : value.error?.message ?? `HTTP ${response.status}`)
    return value
  }
  let result
  if (command === 'attach') {
    const identity = { surface: flags.surface, nativeId: flags['native-id'], hostId: 'local' }
    try {
      const { endpoint, bindingFile } = await api('POST', '/endpoints', { ...identity, cwd: flags.cwd ?? null, title: flags.title })
      result = { endpoint, bindingFile, mcpRegistration: join(dirname(bindingFile), 'mcp-registration.json') }
    } catch (error) {
      if (error.code !== 'conflict') throw error
      result = findPublishedBinding(dataDir, identity)
      if (!result) throw error
    }
  } else if (command === 'create') {
    // The hub creates the chat, enrolls it and writes the binding; the key never reaches this process.
    if (binding || flags.mcp) throw Error('create is an owner command; do not pass --binding or --mcp')
    const surface = flags.surface ?? 'codex'
    if (surface !== 'antigravity' && surface !== 'codex') throw Error('Only Antigravity and Codex support creating a visible chat')
    if (typeof flags.title !== 'string' || typeof flags['prompt-file'] !== 'string') throw Error('create requires --title <title> and --prompt-file <UTF-8 file>')
    if (flags.model !== undefined && typeof flags.model !== 'string') throw Error('--model needs a value')
    if (flags.project !== undefined && typeof flags.project !== 'string') throw Error('--project needs a name')
    if (flags.project !== undefined && flags.cwd !== undefined) throw Error('Pass either --project <new folder name> or --cwd <existing directory>, not both')
    if (surface === 'codex' && typeof flags.cwd !== 'string' && typeof flags.project !== 'string') throw Error('Codex create requires --project <new folder name> or --cwd <existing directory>')
    if (surface === 'antigravity' && flags.cwd !== undefined) throw Error('Antigravity chats cannot use an existing directory; omit --cwd or use --project')
    const prompt = readFileSync(flags['prompt-file'], 'utf8')
    result = await api('POST', '/conversations', { surface, title: flags.title, prompt, ...(flags.model ? { model: flags.model } : {}),
      ...(typeof flags.project === 'string' ? { project: flags.project } : {}), ...(typeof flags.cwd === 'string' ? { cwd: resolve(flags.cwd) } : {}) })
  } else if (command === 'duty') {
    if (binding || flags.mcp) throw new TridentError('forbidden', '只有所有者可以设置值班会话。')
    const [, action, project, endpointId] = positional
    const isSet = action === 'set' && positional.length === 4
    const isClear = action === 'clear' && positional.length === 3
    if (!isSet && !isClear) throw new TridentError('bad_request', '用法：duty set <project> <endpointId> 或 duty clear <project>')
    if (!project || !isAbsolute(project)) throw new TridentError('bad_request', '项目必须是绝对路径。')
    result = isSet
      ? await api('PUT', '/duty', { project, endpointId })
      : await api('DELETE', `/duty?project=${encodeURIComponent(project)}`)
  } else if (command === 'room') result = await api('POST', '/rooms', { name: flags.name, members: String(flags.members ?? '').split(','), maxHops: flags['max-hops'] ? Number(flags['max-hops']) : undefined })
  else if (command === 'members') result = await api('GET', '/endpoints')
  else if (command === 'rooms') result = await api('GET', '/rooms')
  else if (command === 'inbox') result = await api('GET', '/inbox')
  else if (command === 'send') {
    if (!flags['body-file'] || !flags['request-id']) throw Error('send requires --body-file and --request-id')
    result = await api('POST', '/send', { roomId: flags.room, to: flags.to, body: readFileSync(flags['body-file'], 'utf8'), requestId: flags['request-id'], replyTo: flags['reply-to'] })
  } else if (command === 'ack') result = await api('POST', '/ack', { ids: positional.slice(1) })
  else if (command === 'status') result = await api('GET', positional[1] ? `/messages/${encodeURIComponent(positional[1])}` : '/status')
  else if (command === 'probe') result = await api('POST', `/endpoints/${encodeURIComponent(binding?.endpointId ?? flags.endpoint)}/probe`, {})
  else if (command === 'flush') result = await api('POST', '/flush', {})
  else if (command === 'pause-endpoint' || command === 'pause-room') result = await api('POST', `/${command === 'pause-room' ? 'rooms' : 'endpoints'}/${encodeURIComponent(positional[1])}/pause`, { paused: flags.resume !== true })
  else if (command === 'prepare-claude') {
    if (!binding) throw Error('prepare-claude requires --binding')
    const endpoints = await api('GET', '/endpoints')
    const actual = endpoints.find(endpoint => endpoint.id === binding.endpointId)
    if (!actual || actual.nativeId !== binding.endpoint.nativeId || actual.cwd !== binding.endpoint.cwd || actual.surface !== 'claude') throw Error('Pinned Claude binding no longer matches the hub')
    result = installClaudeHooks(binding, { maintenanceEndpointId: flags['maintenance-endpoint'], claudeUrl: flags['claude-url'] })
  } else throw Error('Unknown desktop chat command')
  console.log(JSON.stringify(result, null, 2))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runDesktopChat(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
