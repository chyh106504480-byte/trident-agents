import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'

const cmd = process.argv[2] || 'dsh'
const args = process.argv.slice(3)
const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
child.stderr.on('data', d => process.stderr.write('[stderr] ' + d))
child.on('exit', (c, s) => console.log('[child exit]', c, s))

const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
const conn = new ClientSideConnection(() => ({
  async requestPermission(p) {
    console.log('[permission]', JSON.stringify(p).slice(0, 400))
    const opt = p.options?.find(o => o.kind === 'allow_always') || p.options?.find(o => o.kind === 'allow_once') || p.options?.[0]
    return { outcome: { outcome: 'selected', optionId: opt.optionId } }
  },
  async sessionUpdate(p) {
    const u = p.update
    console.log('[update]', u.sessionUpdate, JSON.stringify(u).slice(0, 300))
  },
  async readTextFile(p) { const fs = await import('node:fs/promises'); return { content: await fs.readFile(p.path, 'utf8') } },
  async writeTextFile(p) { const fs = await import('node:fs/promises'); await fs.writeFile(p.path, p.content); return {} },
}), stream)

const t = setTimeout(() => { console.log('TIMEOUT'); child.kill('SIGKILL'); process.exit(3) }, 90000)
try {
  const init = await conn.initialize({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } })
  console.log('INIT =>', JSON.stringify(init, null, 2))
  const s = await conn.newSession({ cwd: process.cwd(), mcpServers: [] })
  console.log('NEW SESSION =>', JSON.stringify(s, null, 2))
  const r = await conn.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'Reply with exactly: PONG' }] })
  console.log('PROMPT =>', JSON.stringify(r))
} catch (e) {
  console.log('ERROR =>', e && (e.stack || e.message || String(e)), JSON.stringify(e))
} finally {
  clearTimeout(t); child.kill('SIGTERM'); setTimeout(() => process.exit(0), 500)
}
