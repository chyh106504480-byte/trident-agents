#!/usr/bin/env node
/**
 * The Trident hub: REST + WebSocket + the built web UI on one loopback port.
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '@trident/core'
import { DEFAULT_PORT, newAuthToken } from '@trident/protocol'
import { createHttpHandler } from './http.js'
import { attachWebSocket } from './ws.js'

const VERSION = '0.1.0'

/**
 * Whole-shutdown budget. Past this the process leaves rather than hanging on a
 * wedged child; the non-zero exit says the drain did not complete.
 *
 * It must exceed the sum of the layers' own worst cases, or a legitimate cleanup
 * gets truncated and leaves the very orphan the deadline was meant to avoid:
 * codexctl (5s grace + 3s kill) → hub probes (5s) → adapters (5s + 3s) ≈ 21s.
 */
const SHUTDOWN_DEADLINE_MS = 45_000

type Options = {
  host: string
  port: number
  dataDir: string | undefined
  permissionPolicy: 'ask' | 'allow' | 'deny'
}

const USAGE = `trident — tri-agent control plane

  trident-server [options]

  --port <n>                 listen port (default: $TRIDENT_PORT or ${DEFAULT_PORT})
  --host <addr>              bind address (default: 127.0.0.1; 0.0.0.0 is refused)
  --data-dir <path>          state directory (default: $TRIDENT_DATA_DIR or ~/.trident)
  --permission-policy <p>    ask | allow | deny   (default: ask)
  --help                     this text
`

/**
 * Whether an address is unambiguously loopback. Anything we cannot positively
 * classify is refused, because the failure mode of guessing wrong is publishing
 * the bearer token to the network.
 */
function isLoopback(host: string): boolean {
  const bare = host.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (bare === 'localhost') return true
  if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true
  // IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1
  const mapped = bare.startsWith('::ffff:') ? bare.slice(7) : bare
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(mapped)
  if (!v4) return false
  const octets = v4.slice(1).map(Number)
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return octets[0] === 127
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    host: '127.0.0.1',
    port: Number(process.env.TRIDENT_PORT ?? DEFAULT_PORT),
    dataDir: process.env.TRIDENT_DATA_DIR,
    permissionPolicy: 'ask',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = (): string => {
      const v = argv[++i]
      if (v === undefined) {
        console.error(`trident: ${arg} needs a value`)
        process.exit(1)
      }
      return v
    }
    switch (arg) {
      case '--help':
      case '-h':
        console.log(USAGE)
        process.exit(0)
        break
      case '--port':
        opts.port = Number(next())
        break
      case '--host':
        opts.host = next()
        break
      case '--data-dir':
        opts.dataDir = resolve(next())
        break
      case '--permission-policy': {
        const v = next()
        if (v !== 'ask' && v !== 'allow' && v !== 'deny') {
          console.error(`trident: --permission-policy must be ask|allow|deny, got ${v}`)
          process.exit(1)
        }
        opts.permissionPolicy = v
        break
      }
      default:
        console.error(`trident: unknown option ${arg}\n${USAGE}`)
        process.exit(1)
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    console.error(`trident: --port must be an integer between 0 and 65535`)
    process.exit(1)
  }
  // The API is token-gated but unencrypted, and `GET /` hands the token to any
  // caller so the SPA can boot. An allow-list is the only safe shape here: a
  // blacklist of wildcard addresses still let `--host 192.168.1.10` publish the
  // token — and therefore full agent control — to the LAN.
  if (!isLoopback(opts.host)) {
    console.error(`trident: refusing to bind ${opts.host} — the hub is loopback-only by design.`)
    console.error('         Allowed: 127.0.0.0/8, ::1, localhost.')
    console.error('         Front it with an authenticating reverse proxy if you need remote access.')
    process.exit(1)
  }
  return opts
}

/** Resolves the state directory the same way `@trident/core`'s store does. */
function resolveDataDir(explicit: string | undefined): string {
  if (explicit) return explicit
  const xdg = process.env.XDG_DATA_HOME
  return xdg ? join(xdg, 'trident') : join(homedir(), '.trident')
}

/** Reads the persisted bearer token, minting one on first boot. */
function resolveToken(dataDir: string): string {
  const file = join(dataDir, 'token')
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing) return existing
  }
  const token = newAuthToken()
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const dataDir = resolveDataDir(opts.dataDir)
  mkdirSync(dataDir, { recursive: true })
  const token = resolveToken(dataDir)

  const core = createCore({ repoRoot, dataDir, permissionPolicy: opts.permissionPolicy })

  const distDir = join(repoRoot, 'packages', 'web', 'dist')
  const webDist = existsSync(join(distDir, 'index.html')) ? distDir : null
  if (!webDist) {
    console.error('trident: the web UI is not built yet — run `npm run build`. The REST API still works.')
  }

  const handler = createHttpHandler({ core, token, webDist, version: VERSION, cwdDefault: repoRoot })
  const server = createServer((req, res) => {
    void handler(req, res).catch((error: unknown) => {
      core.logger.error('unhandled request failure', {
        error: error instanceof Error ? error.message : String(error),
      })
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: { code: 'internal', message: 'internal error' } }))
      } else {
        res.destroy()
      }
    })
  })

  const closeWs = attachWebSocket({ core, token, server, version: VERSION, cwdDefault: repoRoot })

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`trident: port ${opts.port} is already in use — pass --port <n> or stop the other process.`)
    } else {
      console.error(`trident: server error — ${error.message}`)
    }
    process.exit(1)
  })

  await new Promise<void>((ready) => server.listen(opts.port, opts.host, ready))
  // The Claude Code plugin runs from Claude's plugin cache and finds this checkout through this
  // file. Written only once listening, so a second hub that loses the port never claims it.
  const rootFile = join(dataDir, 'repo-root')
  writeFileSync(`${rootFile}.${process.pid}.tmp`, `${repoRoot}\n`)
  renameSync(`${rootFile}.${process.pid}.tmp`, rootFile)
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : opts.port
  console.log(`trident: http://${opts.host}:${port}/`)
  console.log(`trident: state in ${dataDir}`)

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      console.error(`trident: second ${signal}, exiting now`)
      process.exit(1)
    }
    shuttingDown = true
    console.error(`\ntrident: ${signal} — shutting down`)
    void (async () => {
      // One deadline for the whole sequence. A `wait=true` prompt holds its HTTP
      // connection open for as long as the agent runs, so waiting on
      // `server.close()` first would block the very dispose that cancels it:
      // stop accepting connections, tear the agents down, then drain.
      let timedOut = false
      const deadline = new Promise<'timeout'>((done) => {
        const timer = setTimeout(() => {
          timedOut = true
          done('timeout')
        }, SHUTDOWN_DEADLINE_MS)
        timer.unref?.()
      })

      const drain = (async () => {
        server.close()
        // Cut live request sockets loose: a long poll would otherwise keep the
        // process alive well past the point where its agents are gone.
        server.closeAllConnections?.()
        // The WebSocket drain runs ALONGSIDE the core teardown, never before it:
        // a client that never answers the close handshake would otherwise burn
        // the entire budget and the agents would never be told to stop at all.
        // `allSettled`, not `all` — a failing socket drain must not abandon a
        // core teardown that is still persisting work.
        const outcomes = await Promise.allSettled([closeWs(), core.dispose()])
        const rejected = outcomes.find(
          (o): o is PromiseRejectedResult => o.status === 'rejected',
        )
        if (rejected) throw rejected.reason
      })()

      let failure: unknown = null
      const outcome = await Promise.race([
        drain.then(() => 'done' as const).catch((error: unknown) => {
          failure = error
          return 'failed' as const
        }),
        deadline,
      ])

      if (outcome === 'timeout' || timedOut) {
        console.error(`trident: shutdown exceeded ${SHUTDOWN_DEADLINE_MS / 1000}s — forcing exit`)
        console.error('         work may not have finished persisting.')
        process.exit(1)
      }
      if (outcome === 'failed') {
        console.error(
          `trident: shutdown problem — ${failure instanceof Error ? failure.message : String(failure)}`,
        )
        process.exit(1)
      }
      process.exit(0)
    })()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error(`trident: failed to start — ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
})
