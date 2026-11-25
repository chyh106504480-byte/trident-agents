# `@trident/web` — module contracts

Vite + React 19 + TypeScript, no UI library, no state library. Hand-rolled CSS with
custom properties and a `[data-theme]` switch. The bundle talks to the hub over
`fetch` + one WebSocket.

Boot data is injected by the server into `index.html`:

```ts
declare global { interface Window { __TRIDENT__?: { token: string; port: number; owner?: string } } }
```

In `vite dev` that global is absent — fall back to `import.meta.env.VITE_TRIDENT_TOKEN`
and `http://127.0.0.1:4317`.

---

## `src/api.ts`

```ts
import type { AgentDescriptor, AgentHealth, BroadcastResult, EffortOption, ModelOption, PipelineRun, PipelineSpec, RelayResult, SessionRecord, StoredEvent } from '@trident/protocol'

export type AgentRow = { descriptor: AgentDescriptor; health: AgentHealth | null; models: ModelOption[] | null; efforts: EffortOption[] | null }

export type HelloMessage = {
  type: 'hello'
  agents: AgentRow[]
  sessions: SessionRecord[]
  version: string
  /** 新建会话时的兜底工作目录：全新安装还没有任何会话可以借鉴时用它。 */
  cwdDefault: string
}
export type EventMessage = { type: 'event'; event: StoredEvent }
export type ServerMessage = HelloMessage | EventMessage | { type: 'pong' }

export const api: {
  baseUrl: string
  token: string
  health(): Promise<{ ok: boolean; version: string; cwdDefault: string; agents: AgentHealth[] }>
  agents(): Promise<AgentRow[]>
  probe(agentId: string): Promise<AgentHealth>
  sessions(filter?: { agentId?: string; status?: string }): Promise<SessionRecord[]>
  createSession(body: { agentId: string; cwd: string; model?: string | null; title?: string }): Promise<SessionRecord>
  session(id: string): Promise<SessionRecord>
  events(id: string, since?: number): Promise<StoredEvent[]>
  prompt(id: string, text: string): Promise<{ promptId: string }>
  cancel(id: string): Promise<void>
  close(id: string): Promise<void>
  setModel(id: string, model: string): Promise<void>
  setEffort(id: string, effort: string): Promise<void>
  answerPermission(id: string, requestId: string, optionId: string | null): Promise<void>
  relay(body: Record<string, unknown>): Promise<RelayResult>
  broadcast(body: Record<string, unknown>): Promise<BroadcastResult>
  pipelines(): Promise<PipelineSpec[]>
  savePipeline(spec: Record<string, unknown>): Promise<PipelineSpec>
  runPipeline(id: string, vars: Record<string, string>): Promise<{ runId: string }>
  run(runId: string): Promise<PipelineRun>
  codexctl(cmd: string, args?: string[]): Promise<unknown>
}

/** Auto-reconnecting WS with exponential backoff capped at 10 s. */
export function connect(onMessage: (m: ServerMessage) => void, onStatus: (s: 'connecting' | 'open' | 'closed') => void): () => void
```

---

## `src/store.ts`

A `useSyncExternalStore`-compatible store — plain module state plus a listener set.

```ts
import type { SessionRecord, StoredEvent } from '@trident/protocol'
import type { AgentRow } from './api'

export type PendingPermission = { sessionId: string; requestId: string; title: string; options: { optionId: string; name: string; kind: string }[] }

export type State = {
  connection: 'connecting' | 'open' | 'closed'
  version: string
  agents: AgentRow[]
  sessions: SessionRecord[]
  selectedId: string | null
  /** Per-session event log, capped at 2000 entries each. */
  events: Record<string, StoredEvent[]>
  /** Assistant/thought text currently streaming, keyed by session. */
  streaming: Record<string, { assistant: string; thought: string }>
  permissions: PendingPermission[]
  /** Process-level log lines (sessionId === null), capped at 500. */
  systemLog: StoredEvent[]
}

export function getState(): State
export function subscribe(fn: () => void): () => void
export function useStore<T>(select: (s: State) => T): T
export const actions: {
  applyMessage(m: ServerMessage): void
  setConnection(s: State['connection']): void
  select(id: string | null): void
  loadEvents(sessionId: string): Promise<void>
  refreshAgents(): Promise<void>
  refreshSessions(): Promise<void>
}
```

`applyMessage` folds a `hello` into agents/sessions, and an `event` into
`events[sessionId]` plus the derived slices:
- `message.delta` appends to `streaming[sessionId][role]`
- `message` / `turn.end` clears the matching streaming buffer
- `permission.request` pushes onto `permissions`; `permission.resolved` removes it
- `session.created` / `session.updated` upsert into `sessions`
- `agent.health` updates the matching `AgentRow.health`
- `sessionId === null` events append to `systemLog`

---

## `src/App.tsx`

Three-column shell:

```
┌──────────────────────────────────────────────────────────────┐
│ TopBar: logo · agent chips · connection dot · theme toggle   │
├────────────┬───────────────────────────────┬─────────────────┤
│ Sessions   │ Transcript                    │ Orchestrate     │
│ (left)     │   + Composer                  │ (right, tabs)   │
└────────────┴───────────────────────────────┴─────────────────┘
```

Left and right rails collapse below 1100 px. Keyboard: `⌘K` focuses the composer,
`⌘\` toggles the right rail.

## `src/components/Sessions.tsx`

Exports `Sessions` (left rail) and `AgentChips` (top bar).
- `AgentChips`: one chip per agent — coloured dot (green installed+auth, amber
  installed-only, red missing), label, version; `title` shows `health.detail`; clicking
  re-probes. Amber/red chips show `health.remedy` in a tooltip line underneath.
- `Sessions`: grouped by agent, each row shows title, status dot, relative time.
  A `+` button per group opens an inline form (cwd with a sensible default, optional
  model select fed from the agent's advertised models) and calls `api.createSession`.

## `src/components/Transcript.tsx`

Exports `Transcript` and `Composer`.
- Renders the selected session's events in order. Assistant text as markdown-ish plain
  text with preserved newlines (no markdown library — escape HTML, keep whitespace).
  Thoughts render in a collapsed `<details>`. Tool calls render as a card with a status
  pill and a collapsible body showing input/output JSON.
- Streaming text appends live below the last committed message.
- Pending permission requests render as an inline row of buttons that call
  `api.answerPermission`.
- Auto-scrolls to the bottom unless the user has scrolled up.
- `Composer`: textarea (Enter sends, Shift+Enter newline), a send button, a cancel button
  while the session is `running`, and a "→ relay" dropdown listing the other two agents.

## `src/components/Orchestrate.tsx`

Exports `Orchestrate` — the right rail, three tabs:
1. **Broadcast** — one textarea, agent checkboxes, a cwd field, and a three-column result
   grid.
2. **Pipelines** — list of specs, a JSON editor for a new spec, a run form driven by
   `spec.vars`, and a run history list that live-updates from `pipeline.update` events.
3. **Events** — the raw `systemLog` plus the selected session's events, with a kind filter.

## `src/styles.css`

CSS custom properties on `:root` (light) and `:root[data-theme='dark']`. Palette:
one neutral ramp plus three accents — dsh `#7c5cff`, claude `#d97757`, codex `#10a37f`.
Layout uses CSS grid; no fixed pixel widths outside the rails.
