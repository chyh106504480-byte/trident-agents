import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { TridentCore } from '@trident/core'
import type { AgentDescriptor, AgentHealth, EffortOption, ModelOption, SessionRecord, StoredEvent } from '@trident/protocol'
import { isAllowedHost } from './http.js'

/** What `attachWebSocket` needs from the surrounding server. */
export type WsDeps = {
  core: TridentCore
  token: string
  server: Server
  version: string
  /**
   * Absolute path the UI offers as the working directory for a session created
   * before any session exists. Without it a first-run client has nothing to
   * pre-fill and the create call fails on an empty `cwd`.
   */
  cwdDefault: string
}

/** One agent as the UI wants it: what it is, plus how healthy it is right now. */
type AgentRow = {
  descriptor: AgentDescriptor
  health: AgentHealth | null
  /**
   * Must match what `GET /api/agents` sends (see http.ts). The client's `hello`
   * handler replaces its whole agent list, so a field the snapshot leaves out
   * is not merely absent here — it is erased from state the moment the socket
   * connects. That is exactly how the model switcher vanished: REST supplied
   * `models`, the snapshot did not, and the snapshot always arrives second.
   * This is the second time these two builders drifted (health was first).
   */
  models: ModelOption[] | null
  /** Same rule as `models`: the snapshot replaces the client's list, so it must carry efforts too. */
  efforts: EffortOption[] | null
}

/** The first frame every client receives, so it can render before any event arrives. */
type HelloMessage = {
  type: 'hello'
  agents: AgentRow[]
  sessions: SessionRecord[]
  version: string
  cwdDefault: string
}

const HEARTBEAT_MS = 30_000

/**
 * A socket that has missed two consecutive heartbeats is assumed dead. Counting
 * misses rather than terminating on the first one tolerates a client that is
 * briefly busy on the main thread.
 */
type Tracked = {
  socket: WebSocket
  missed: number
  unsubscribe: () => void
  /**
   * Events that arrived while the hello snapshot was still being assembled.
   * The client's contract is that `hello` is the first frame and everything
   * after it is strictly newer, so early events wait here rather than racing
   * ahead of — or being overwritten by — the snapshot.
   */
  buffer: StoredEvent[] | null
}

/**
 * Above this, a client is not keeping up and the incremental stream is no
 * longer worth preserving for it; dropping the socket is better than growing
 * the send queue without bound.
 */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024

/** Ceiling on events held while the hello snapshot is still being assembled. */
const MAX_PREHELLO_EVENTS = 2000

const send = (socket: WebSocket, payload: unknown): boolean => {
  if (socket.readyState !== socket.OPEN) return false
  try {
    socket.send(JSON.stringify(payload))
    return true
  } catch {
    // A send failure means the socket is going away; the close handler cleans up.
    return false
  }
}

/**
 * Serves `/ws`: a token-gated live feed of every event on the bus, opened with a
 * snapshot so a late-joining browser never has to guess the current state.
 *
 * @returns a function that closes every client and detaches the upgrade handler.
 */
export function attachWebSocket(deps: WsDeps): () => Promise<void> {
  const { core, token, server, version, cwdDefault } = deps
  const log = core.logger.child('ws')
  const wss = new WebSocketServer({ noServer: true })
  const clients = new Set<Tracked>()

  const snapshot = async (): Promise<HelloMessage> => {
    let agents: AgentRow[]
    try {
      const health = await core.hub.health()
      const byId = new Map(health.map((h) => [h.id, h]))
      agents = core.hub.descriptors.map((descriptor) => ({
        descriptor,
        health: byId.get(descriptor.id) ?? null,
        models: core.hub.models(descriptor.id),
        efforts: core.hub.efforts(descriptor.id),
      }))
    } catch (error) {
      // A probe failure must not cost the client its snapshot — it still needs
      // the session list to render anything at all.
      log.warn('agent probe failed while building the hello snapshot', {
        error: error instanceof Error ? error.message : String(error),
      })
      agents = core.hub.descriptors.map((descriptor) => ({
        descriptor,
        health: null,
        models: core.hub.models(descriptor.id),
        efforts: core.hub.efforts(descriptor.id),
      }))
    }
    return { type: 'hello', agents, sessions: core.hub.sessions(), version, cwdDefault }
  }

  const deliver = (tracked: Tracked, event: StoredEvent): void => {
    if (tracked.buffer) {
      // The snapshot can be slow, and a busy agent produces events faster than a
      // stalled probe finishes; cap the wait so a hung snapshot cannot grow this
      // without bound. Dropping the oldest keeps the newest state correct.
      tracked.buffer.push(event)
      if (tracked.buffer.length > MAX_PREHELLO_EVENTS) {
        tracked.buffer.splice(0, tracked.buffer.length - MAX_PREHELLO_EVENTS)
      }
      return
    }
    // A client that has stopped reading must not be allowed to grow the send
    // queue forever; agent turns can produce thousands of deltas a minute.
    if (tracked.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      log.warn('dropping a websocket client that stopped reading', {
        buffered: tracked.socket.bufferedAmount,
      })
      try { tracked.socket.close(1013, 'client too slow') } catch { /* already gone */ }
      tracked.unsubscribe()
      clients.delete(tracked)
      return
    }
    send(tracked.socket, { type: 'event', event })
  }

  const subscribeFor = (tracked: Tracked, sessionIds: string[] | null): void => {
    tracked.unsubscribe()
    const filter = sessionIds && sessionIds.length > 0 ? { sessionIds } : null
    tracked.unsubscribe = core.bus.subscribe(filter, (event: StoredEvent) => deliver(tracked, event))
  }

  wss.on('connection', (socket: WebSocket) => {
    const tracked: Tracked = { socket, missed: 0, unsubscribe: () => {}, buffer: [] }
    clients.add(tracked)
    // Subscribe before the snapshot so nothing that happens while it is being
    // assembled is lost; `buffer` holds those events until hello has gone out.
    subscribeFor(tracked, null)

    void snapshot().then(
      (hello) => {
        send(socket, hello)
        const queued = tracked.buffer ?? []
        tracked.buffer = null
        for (const event of queued) deliver(tracked, event)
      },
      (error: unknown) => {
        // Without a snapshot the client cannot render a correct baseline, and the
        // buffer would never drain. Close rather than stream into the void.
        log.error('failed to build the hello snapshot', {
          error: error instanceof Error ? error.message : String(error),
        })
        tracked.buffer = null
        tracked.unsubscribe()
        clients.delete(tracked)
        try { socket.close(1011, 'snapshot failed') } catch { /* already gone */ }
      },
    )

    socket.on('message', (raw) => {
      let msg: unknown
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (typeof msg !== 'object' || msg === null) return
      const { type } = msg as { type?: unknown }
      if (type === 'ping') {
        send(socket, { type: 'pong' })
      } else if (type === 'subscribe') {
        const { sessionIds } = msg as { sessionIds?: unknown }
        const ids = Array.isArray(sessionIds) ? sessionIds.filter((v): v is string => typeof v === 'string') : null
        subscribeFor(tracked, ids)
      }
    })

    socket.on('pong', () => {
      tracked.missed = 0
    })

    const cleanup = (): void => {
      tracked.unsubscribe()
      clients.delete(tracked)
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  const heartbeat = setInterval(() => {
    for (const tracked of [...clients]) {
      if (tracked.missed >= 2) {
        log.debug('terminating a socket that missed two heartbeats')
        try { tracked.socket.terminate() } catch { /* already gone */ }
        tracked.unsubscribe()
        clients.delete(tracked)
        continue
      }
      tracked.missed += 1
      try { tracked.socket.ping() } catch { /* close handler will clean up */ }
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!isAllowedHost(req)) {
      socket.write('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    } catch {
      socket.destroy()
      return
    }
    if (url.pathname !== '/ws') {
      // Registering an `upgrade` listener takes Node's default handling away, so
      // simply returning leaks the socket. This server speaks no other upgrade
      // protocol, so refuse explicitly.
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (url.searchParams.get('token') !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  }

  server.on('upgrade', onUpgrade)

  return async () => {
    clearInterval(heartbeat)
    server.off('upgrade', onUpgrade)
    for (const tracked of [...clients]) {
      tracked.unsubscribe()
      // `close()` waits for the peer's handshake reply, which a wedged client
      // never sends. Shutdown cannot depend on the goodwill of a browser tab.
      try { tracked.socket.close(1001, 'server shutting down') } catch { /* already gone */ }
      try { tracked.socket.terminate() } catch { /* already gone */ }
    }
    clients.clear()
    await new Promise<void>((done) => wss.close(() => done()))
  }
}
