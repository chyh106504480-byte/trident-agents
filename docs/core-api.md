# `@trident/core` — module contracts

Each module below is one delegated task. **The exported signatures here are fixed**: a
later module imports an earlier one exactly as written, so do not rename, widen, or
"improve" them. Everything is ESM with `.js` import specifiers.

Import types from `@trident/protocol`; never redeclare them.

---

## `logger.ts`

```ts
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(msg: string, meta?: unknown): void
  info(msg: string, meta?: unknown): void
  warn(msg: string, meta?: unknown): void
  error(msg: string, meta?: unknown): void
  child(scope: string): Logger
}

/**
 * Writes to stderr only — stdout belongs to whatever protocol the process speaks.
 * `TRIDENT_LOG` (debug|info|warn|error, default info) sets the threshold.
 */
export function createLogger(scope: string, sink?: (line: string) => void): Logger
```

Format: `2026-09-09T00:00:00.000Z INFO  [scope] message {json meta}`. `meta` is omitted
when undefined and rendered with a safe stringify that survives cycles and BigInt.

---

## `event-bus.ts`

```ts
import type { StoredEvent, TridentEventKind } from '@trident/protocol'

export type BusFilter = {
  sessionIds?: string[]
  kinds?: TridentEventKind[]
}

export interface EventBus {
  publish(event: StoredEvent): void
  subscribe(filter: BusFilter | null, listener: (e: StoredEvent) => void): () => void
  /** Resolves with the first event matching `filter`, or rejects on abort/timeout. */
  once(filter: BusFilter, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<StoredEvent>
  /** Live subscriber count — the server exposes it on /api/health. */
  readonly size: number
}

export function createEventBus(): EventBus
```

A listener that throws must be caught, logged to stderr, and must not stop delivery to the
remaining listeners. `once` with a `timeoutMs` rejects with `TridentError('timeout', …)`.

---

## `session-store.ts`

```ts
import type { PipelineRun, PipelineSpec, SessionRecord, SessionStatus, StoredEvent, TridentEvent } from '@trident/protocol'

export type StoreOptions = { dataDir?: string }

export interface SessionStore {
  readonly dataDir: string
  createSession(rec: Omit<SessionRecord, 'createdAt' | 'updatedAt'>): SessionRecord
  getSession(id: string): SessionRecord | null
  findByExternalId(agentId: string, externalId: string): SessionRecord | null
  listSessions(filter?: { agentId?: string; status?: SessionStatus; limit?: number }): SessionRecord[]
  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord
  deleteSession(id: string): void

  /** Assigns the next per-session `seq` transactionally and returns the stored form. */
  appendEvent(sessionId: string, event: TridentEvent): StoredEvent
  listEvents(sessionId: string, opts?: { since?: number; limit?: number }): StoredEvent[]
  lastAssistantText(sessionId: string): string | null
  /** Rendered transcript slice used by relay. */
  transcript(sessionId: string, include: 'last-assistant' | 'last-turn' | 'whole'): string

  savePipeline(spec: PipelineSpec): PipelineSpec
  getPipeline(id: string): PipelineSpec | null
  listPipelines(): PipelineSpec[]
  deletePipeline(id: string): void
  saveRun(run: PipelineRun): PipelineRun
  getRun(id: string): PipelineRun | null
  listRuns(pipelineId?: string, limit?: number): PipelineRun[]

  close(): void
}

export function createSessionStore(opts?: StoreOptions): SessionStore
```

Backed by `node:sqlite` (`DatabaseSync`), file `<dataDir>/trident.db`, `dataDir` =
`process.env.TRIDENT_DATA_DIR` ?? `$XDG_DATA_HOME/trident` ?? `~/.trident`. Create the
directory if missing. Enable `PRAGMA journal_mode = WAL` and `PRAGMA foreign_keys = ON`.
The base schema is described in `docs/architecture.md` §2.4. Both `tags` and event `payload` are JSON text.
Shared Claude sessions also store `parkedPrompt` as JSON in the nullable `sessions.parked_prompt`
TEXT column (§11). Opening an older database adds the column. Existing rows and malformed
parked prompt data read back as `null`.

`transcript` renders:
- `last-assistant` — the text of the most recent `message` with role `assistant`
  (falling back to concatenated `message.delta` of that role since the last `turn.start`).
- `last-turn` — every message/tool event since the most recent `turn.start`.
- `whole` — every message event in the session.

Rendering format, one block per event:
`### <role>\n<text>\n` for messages, `### tool: <title> (<status>)\n<text>\n` for tool
events. Skip `log`, `usage` and `session.*` events.

---

## `agents.ts`

```ts
import type { AgentDescriptor, AgentHealth, AgentId, QuotaHold, TridentEvent } from '@trident/protocol'

/** The agents Trident ships with, resolved against this machine. */
export function defaultDescriptors(repoRoot: string): AgentDescriptor[]

/** Cheap, non-blocking probe. Never prompts. Hard 5 s cap per command. */
export function probeAgent(desc: AgentDescriptor, signal?: AbortSignal): Promise<AgentHealth>

/** Normalizes Antigravity effort-qualified ids to base model names. */
export function normalizeQuotaModel(model: string | null | undefined): string | null

/** Formats a member name, including its model only for model-scoped holds. */
export function quotaHoldAgent(hold: Pick<QuotaHold, 'agentId' | 'model'>): string

/** Pure whitelist recognition and reset/backoff calculation for one turn's own failure. */
export function quotaHoldForFailure(opts: {
  agent: Pick<AgentDescriptor, 'id' | 'kind'>
  taskId: string
  model?: string | null
  message: string
  quota?: Extract<TridentEvent, { kind: 'error' }>['quota']
  now: number
  localTimeZone: string
  previousHold?: QuotaHold | null
}): QuotaHold | null
```

Descriptors, exactly:

| id | kind | transport | command | args |
|---|---|---|---|---|
| `dsh` | `dsh` | `acp` | `dsh` | `['--profile','acp']` |
| `claude` | `claude` | `acp` | `<repoRoot>/node_modules/.bin/claude-code-acp` | `[]` |
| `codex` | `codex` | `codex-exec` | `codex` | `[]` |

`claude` carries `unsetEnv: ['CLAUDECODE','CLAUDE_CODE_*','CLAUDE_AGENT_SDK_VERSION','CLAUDE_PID','CLAUDE_EFFORT']`
— a trailing `*` is a prefix match. Three names were not enough: see
`docs/agent-notes.md` §2 for the `Authentication required` failure that made the whole
family necessary.
`dsh` has `defaultModel: '["deepseek-official","deepseek-v4-flash"]'`,
`codex` has `defaultModel: 'gpt-6.2-sol'`, `claude` has `defaultModel: null`.

Probe rules and remedy strings come from `docs/agent-notes.md` §5. When a binary is
missing set `installed: false`, `enabled` stays whatever the descriptor said, and `remedy`
names the install command. When unauthenticated, `remedy` is the exact fix line from
§1/§2/§3 of that document.

`quotaHoldForFailure` performs no I/O, reads no tool output and mutates no input.
The caller supplies only this turn's error/metadata, the machine's local IANA zone,
the current epoch milliseconds, the supervisor-specified model and the last hold for
that `(agentId, model)` (including an ended one for strike history). Only antigravity
can return a non-null model, because its models use independent quota pools. Other
kinds always return null, and Antigravity with no specified model does too. The model
comes from task.model for workers and the reviewer's models[task.tier] supplied to
createSession for reviews, never from the adapter's model response.
`normalizeQuotaModel` removes a trailing -low/-medium/-high/-xhigh; storage, matching,
merge and strike history all use this base name. A previous hold for another key is ignored.
An executing model is blocked by its matching hold or an account hold, with the later
expiry governing recovery; a null execution model matches only account holds.
Return null for anything outside architecture §6.9's whitelist:
Codex `/hit your usage limit/i` (straight/curly apostrophe prefixes both work), Gemini
`/exhausted your daily quota/i`, members of kind `antigravity` with
`/RESOURCE_EXHAUSTED|quota exhausted|exhausted your (?:daily )?quota|Individual quota reached/i`
(wait, no policy fallback), DSH `/Insufficient Balance/`, and members of kind
`claude` (including GLM) with `[1113]` (balance), `quota.source === 'rate_limit_meta'`
(certifying this turn's latest rate-limit status is `rejected`), or
`/hit your limit|usage limit reached/i` (wait). Balance wins if both match; generic
`rate limit` and `429` remain ordinary `agent_error` failures.
The supervisor passes the error event's `quota` unchanged; no separate status parameter
or adapter-state lookup is needed. `rejected → allowed → error` without whitelisted text
has no `rate_limit_meta` quota and returns null. A latest rejected status with no reset
time still carries `quota` with null reset/window values and recognises a wait via backoff.

For wait resets prefer usable adapter metadata, then the error's Codex
`try again at H:MM AM/PM` (next local occurrence) or Claude
`resets <time> (<IANA zone>)` or Antigravity's `Resets in <duration>` (`now + duration`),
then Gemini's next `America/Los_Angeles` midnight,
otherwise backoff. Invalid/elapsed times fall through. Sources are `adapter`, `message`,
`policy` and `backoff` respectively. Balance always uses backoff. Strikes start at 1,
increment while a previous hold is active or ended less than 6 hours ago, otherwise
restart at 1; backoff is `min(30 minutes * 2^(strikes - 1), 2 hours)`. The result uses
the error's first line as `reason`, `now` as `setAt`, the triggering `taskId`, and
`until = max(calculated reset, previousHold.until)` when merging. All timestamps are
epoch milliseconds; no task counters or status are changed by this helper.

Antigravity durations consist of optional integer `<number>h`, `<number>m`, `<number>s`
components in that order, at least one required: `83h0m5s`, `45m`, `1h`, `12s`, `2h30m`.
A missing, malformed or zero duration falls back to backoff; a valid duration uses
`source: 'message'`. The exact error observed on 2026-11-17 with `claude-sonnet-5-5-low`
was `Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h0m5s.`

---

## `adapter.ts`

```ts
import type { AdapterEvent, AgentDescriptor, AgentHealth, AgentId, ContentBlock, CreateSessionOptions, EffortOption, ModelOption, QuotaUsage } from '@trident/protocol'

export interface AgentAdapter {
  readonly id: AgentId
  readonly descriptor: AgentDescriptor
  /** Reads provider quota pools without a model turn; unsupported adapters omit it. */
  readQuotaUsage?(signal?: AbortSignal): Promise<QuotaUsage | null>
  start(signal?: AbortSignal): Promise<void>
  stop(): Promise<void>
  health(signal?: AbortSignal): Promise<AgentHealth>
  createSession(opts: CreateSessionOptions): Promise<{ externalId: string; models: ModelOption[]; model: string | null; efforts: EffortOption[]; effort: string | null }>
  resumeSession(externalId: string, cwd: string, resume?: SessionResume): Promise<void>
  prompt(externalId: string, content: ContentBlock[], signal?: AbortSignal): Promise<{ stopReason: string }>
  cancel(externalId: string): Promise<void>
  closeSession(externalId: string): Promise<void>
  setModel(externalId: string, model: string): Promise<void>
  /** An agent with no effort choice reports `efforts: []` and throws `not_supported` here. */
  setEffort(externalId: string, effort: string): Promise<void>
  on(listener: (e: AdapterEvent) => void): () => void
}
```

An effort may carry `models` (see `EffortOption`): it is offered only for those model values. `setEffort` then
throws `bad_request` for a value the session's current model does not offer, and `setModel` clears an
effort the new model does not offer, so a session never sits on a combination the agent would refuse.

Plus a shared helper both adapters use:

```ts
/** Fan-out list with throw-isolation, used by every adapter's `on`. */
export function createEmitter(): {
  on(listener: (e: AdapterEvent) => void): () => void
  emit(e: AdapterEvent): void
}
```

---

## `acp-adapter.ts`

```ts
import type { AgentDescriptor } from '@trident/protocol'
import type { AgentAdapter } from './adapter.js'
import type { Logger } from './logger.js'

export type AcpAdapterOptions = {
  descriptor: AgentDescriptor
  logger: Logger
  /** Answer permission requests without a human. Default 'ask'. */
  permissionPolicy?: 'ask' | 'allow' | 'deny'
  /** Called when policy is 'ask'; resolve with an optionId or null to reject. */
  askPermission?: (req: { externalId: string; requestId: string; title: string; options: PermissionOption[] }) => Promise<string | null>
  /** Startup timeout for `initialize`. Default 30_000. */
  initTimeoutMs?: number
}

export function createAcpAdapter(opts: AcpAdapterOptions): AgentAdapter
```

Implementation contract:

- Spawn with `stdio: ['pipe','pipe','pipe']`; build the child env as
  `{...process.env, ...descriptor.env}`, then set each `descriptor.envFromFile` entry to the trimmed
  content of its file (skipped when the file is missing or empty; the value is never logged), then
  `delete` every name in `descriptor.unsetEnv`.
- `ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))` and
  `new ClientSideConnection(() => clientHandlers, stream)` from `@agentclientprotocol/sdk`.
- Every stderr line becomes `{ externalId: null, event: { kind:'log', agentId, level:'info', text } }`.
- `initialize({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } })`.
- `sessionUpdate` mapping — `params.update.sessionUpdate` is the discriminant:

  | ACP | Trident |
  |---|---|
  | `agent_message_chunk` | `message.delta` role `assistant` (text from `content.text`) |
  | `agent_thought_chunk` | `message.delta` role `thought` |
  | `user_message_chunk` | `message` role `user` |
  | `tool_call` | `tool.call` (`toolCallId`, `title`, `toolKind: update.kind ?? 'other'`, `status`, `input: update.rawInput`) |
  | `tool_call_update` | `tool.update` (`content` mapped through `toContentBlocks`) |
  | `usage_update` | existing `usage` mapping, plus retain this turn's `_meta["_claude/rateLimit"]` |
  | anything else | `log` level `debug`, text = `sessionUpdate` name |

- Preserve rate-limit metadata's `status`, `resetsAt` and `rateLimitType`, isolated by
  session and prompt turn. Each update replaces that turn's latest status, including
  `allowed` and `allowed_warning`; never keep a sticky rejected flag. A numeric
  `resetsAt < 1e12` is seconds and is converted to milliseconds; otherwise it is already
  milliseconds. On error, attach this turn's last rejected information as
  `quota: { resetsAt, window: rateLimitType, source: 'rate_limit_meta' }` if and only if
  the latest status is `rejected`, using null for an unavailable reset/window. Otherwise
  omit `quota`, including after `rejected → allowed`; without whitelisted error text
  that sequence must not trigger a quota hold. Thus the metadata's presence transports
  the latest-rejected predicate to `quotaHoldForFailure` without a separate status field
  or side channel. Missing/malformed metadata must not suppress the original error or
  certify rejection; no previous turn's rejection may leak into this one. This preserves
  metadata without changing the existing context-occupancy accounting semantics.

- `requestPermission`: emit `permission.request`, then resolve per policy —
  `allow` picks the first `allow_always ?? allow_once` option, `deny` the first
  `reject_once`, `ask` calls `askPermission`. Emit `permission.resolved` with the
  decision and `decidedBy`. Return
  `{ outcome: { outcome: 'selected', optionId } }` or `{ outcome: { outcome: 'cancelled' } }`.
- `readTextFile` / `writeTextFile`: real FS, but reject with `TridentError('bad_request')`
  when the resolved path escapes the session's `cwd` (compare `path.resolve` prefixes).
- Terminal methods are not implemented — omit them from the client object so the SDK
  reports method-not-found.
- `createSession` calls `session/new` with `{ cwd, mcpServers }`, then flattens
  `configOptions` into `ModelOption[]` (walk `options[].options[]` groups) and returns the
  `currentValue` as `model`.
- `setModel` → `setSessionConfigOption({ sessionId, optionId: 'model', value })`.
- `resumeSession` → `resumeSession({ sessionId, cwd })` when the agent advertised
  `sessionCapabilities.resume`, otherwise throw `TridentError('not_supported', …)`.
- `closeSession` → `closeSession({ sessionId })` guarded by the same capability check;
  when unsupported, resolve silently.
- `cancel` → `cancel({ sessionId })` (a notification, so it never rejects).
- Child exit: emit `error` + `log`, drop the connection, mark the adapter stopped. The
  next call to `start()` respawns. `start()` is idempotent while a child is alive and
  must serialise concurrent callers behind one in-flight promise.

---

## `codex-adapter.ts`

```ts
export type CodexAdapterOptions = { descriptor: AgentDescriptor; logger: Logger }
export function createCodexAdapter(opts: CodexAdapterOptions): AgentAdapter
```

- `start`/`stop` are no-ops beyond bookkeeping — Codex runs one process per turn.
- `createSession` mints a **local** external id `codex_<12 hex>` and records `{cwd, model}`
  in memory; the real `thread_id` is learned from the first turn's `thread.started` event
  and stored alongside. Models and efforts come from Codex's own
  `~/.codex/models_cache.json` catalog (`CODEX_HOME` changes the directory): entries with
  `visibility: "list"` are ordered by `priority`, and efforts are reported per model. If
  the catalog cannot be read, the adapter falls back to its built-in nine-model list:
  GPT-6.2-Sol, GPT-6.2-Astra, GPT-6.1-Sol, GPT-6-Astra, GPT-6-Sol, GPT-6-Luna, GPT-5.6-Sol, GPT-5.6-Terra and
  GPT-5.6-Luna.
- `prompt` spawns `codex` with the argv from `codexExecArgs` — the source's doc comment is
  the exact layout. Global flags come first (`CODEX_SANDBOX_ARGS`, and the T76a session
  access and MCP-disabling flags derived from a single `codex mcp list --json` probe on
  restricted turns), because `exec resume` rejects `--sandbox` and `--ask-for-approval` as
  options of its own. A new thread is `exec --json --skip-git-repo-check -C <cwd> [-m <model>] --
  <text>`; a resumed one is `exec resume <threadId> --json --skip-git-repo-check [-m
  <model>] -- <text>`, **without** `-C`, which `exec resume` does not accept. Every turn's
  process is spawned with `cwd` set to the session directory, so a resumed turn writes
  where its session lives. `stdio: ['ignore','pipe','pipe']`; stdout goes through
  `node:readline` and is mapped per `docs/agent-notes.md` §3. Resolve `{ stopReason }`:
  `'end_turn'` on `turn.completed`, `'refusal'` on `turn.failed`, `'cancelled'` when the
  signal aborted.
- Track the live child per external id so `cancel` can `SIGINT` it.
- `usage` is per turn (architecture §2.3): keep each thread's last running totals
  (input + output, and cached input) in memory, keyed by thread id. Before spawning a resumed
  turn whose thread has no entry, read them from the thread's rollout file under the Codex home
  (`CODEX_HOME` or `~/.codex`; `sessions/**` then `archived_sessions/`, `.jsonl.zst` via
  `zlib.zstdDecompressSync` when it exists), the last `token_count` event's
  `total_token_usage`; a read failure, timeout or missing file leaves no entry and logs `warn`.
  On `turn.completed` emit `used` and `cached` as the differences from the entry (floored at 0;
  the whole totals when there is no entry or a total went down), then store the new totals.
  `cached` is emitted only when `cached_input_tokens` is a number.
- On a usage-limit error matching the Codex whitelist in architecture §6.9, use the
  thread's last rollout `rate_limits` snapshot. Identify windows by `window_minutes`,
  not `primary`/`secondary` position (the observed window is weekly). For windows with
  `used_percent >= 100`, take the latest `resets_at`, converting seconds to milliseconds,
  and emit `quota: { resetsAt, window, source: 'rollout' }`; `window` is that window's
  `window_minutes` as a string. Unavailable reset/window values are null. Bound discovery,
  reads and decompression with the turn's AbortSignal or a timeout; failures never alter
  or suppress the original error. The same bounded reader supplies the latest snapshot
  and its timestamp to the supervisor's 15-minute model-free Codex recovery check (§6.9).
- Unknown/unparseable lines → `log` events. Never throw from the parser.
- `closeSession` kills any live child and forgets the entry. `setModel` updates the stored
  model. `resumeSession` is described under "Session access (T76a)": until then it wrongly
  takes the external id for the thread id, so a session from before a restart cannot
  continue.

---

## `claude-conversations.ts`

```ts
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ClaudeConversation, ClaudeConversationHistory, ClaudeHolder, SessionRecord } from '@trident/protocol'

export type ClaudeSdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'),
  'listSessions' | 'getSessionMessages' | 'getSessionInfo' | 'renameSession'>
export type ClaudeEnvironment = {
  sdk: ClaudeSdk
  configDir: string
  desktopStoreDir: string | null
  openUrl(url: string): Promise<boolean>
  isAlive(pid: number): boolean
}
export type ClaudeHistoryMessage = Pick<SessionMessage, 'type' | 'uuid' | 'message'> & {
  timestamp?: string | number
  is_meta?: boolean
  isCompactSummary?: boolean
}

export function defaultClaudeEnvironment(): ClaudeEnvironment
export function isClaudeNativeId(id: string): boolean
export function readClaudeHolders(env: ClaudeEnvironment): Promise<Map<string, ClaudeHolder[]>>
export function readClaudeHolders(env: ClaudeEnvironment, nativeId: string): Promise<ClaudeHolder[]>
export function readDesktopRecords(env: ClaudeEnvironment): Promise<Map<string, { listed: true; archived: boolean }> | null>
export function projectOf(cwd: string | null): Promise<ClaudeConversation['project']>
export function conversationTitle(info: Pick<SDKSessionInfo, 'customTitle' | 'summary'>): string
export function describeClaudeConversations(env: ClaudeEnvironment, infos: readonly SDKSessionInfo[], sessions: readonly SessionRecord[]): Promise<ClaudeConversation[]>
export function historyEvents(nativeId: string, messages: readonly ClaudeHistoryMessage[], limit?: number): Omit<ClaudeConversationHistory, 'conversation'>
```

The SDK reads the transcript. The holder registry uses `$CLAUDE_CONFIG_DIR/sessions`,
falling back to `~/.claude/sessions`. The macOS desktop sidebar supplies the current and
prior CLI IDs and archive state. An unavailable sidebar yields `desktop: null`.
`describeClaudeConversations` takes the Claude agent's session records and returns the
newest native conversations first. History keeps the last 400 SDK messages by default,
including when one message contains several tool or text blocks. Each tool input has an
8000-character budget across field names and string values, with at most 4000 characters
per string. Deeper values (below depth 6) and exhausted budgets are marked with `…`.
Tool output is plain text. Collection stops at 4000 characters, including line breaks
between result blocks.

---

## `registry.ts`

```ts
import type { AgentDescriptor, AgentHealth, AgentId, ClaudeConversation, ClaudeConversationHistory, ClaudeDesktopOpen, ClaudeHolder, ContentBlock, CreateSessionOptions, ImageInput, MessageFrom, SessionRecord, StoredEvent } from '@trident/protocol'
import type { AgentAdapter } from './adapter.js'
import type { ClaudeEnvironment } from './claude-conversations.js'
import type { EventBus } from './event-bus.js'
import type { Logger } from './logger.js'
import type { SessionStore } from './session-store.js'

export type HubOptions = {
  repoRoot: string
  store: SessionStore
  bus: EventBus
  logger: Logger
  descriptors?: AgentDescriptor[]
  permissionPolicy?: 'ask' | 'allow' | 'deny'
  claude?: Partial<ClaudeEnvironment> & { releaseWaitMs?: number; parkedPollMs?: number }
}

export interface Hub {
  readonly descriptors: AgentDescriptor[]
  adapter(agentId: AgentId): AgentAdapter
  health(agentId?: AgentId, signal?: AbortSignal): Promise<AgentHealth[]>
  createSession(agentId: AgentId, opts: CreateSessionOptions): Promise<SessionRecord>
  claudeConversations(): Promise<ClaudeConversation[]>
  claudeConversation(nativeId: string, opts?: { limit?: number }): Promise<ClaudeConversationHistory>
  claudeHolders(nativeId: string): Promise<ClaudeHolder[]>  // registry read; first releases a shared session the hub still holds while idle
  adoptClaudeConversation(nativeId: string, openedBy: string | null): Promise<SessionRecord>
  openInClaudeDesktop(nativeId: string): Promise<ClaudeDesktopOpen>
  shareWithClaudeDesktop(sessionId: string): Promise<{ session: SessionRecord } & ClaudeDesktopOpen>
  parkPrompt(sessionId: string, text: string): Promise<SessionRecord>
  unparkPrompt(sessionId: string): Promise<{ text: string | null }>
  sendParkedPrompts(): Promise<void>
  /** Fire-and-forget: returns as soon as the turn is accepted. */
  prompt(sessionId: string, text: string, opts?: { from?: MessageFrom; images?: ImageInput[] }): Promise<{ promptId: string }>
  /** Waits for `turn.end`, returns the assistant reply. */
  promptAndWait(sessionId: string, text: string, opts?: { timeoutMs?: number; signal?: AbortSignal; from?: MessageFrom; images?: ImageInput[] }): Promise<{ promptId: string; reply: string; stopReason: string }>
  cancel(sessionId: string): Promise<void>
  closeSession(sessionId: string): Promise<void>
  setModel(sessionId: string, model: string): Promise<void>
  setEffort(sessionId: string, effort: string): Promise<void>
  answerPermission(sessionId: string, requestId: string, optionId: string | null): void
  events(sessionId: string, since?: number): StoredEvent[]
  sessions(filter?: { agentId?: AgentId; status?: SessionRecord['status'] }): SessionRecord[]
  session(id: string): SessionRecord
  dispose(): Promise<void>
}

export function createHub(opts: HubOptions): Hub
```

The owner can adopt a native Claude UUID or share an existing Trident session by its
`ses_…` ID. Both operations set the hub-owned `claude:shared` tag and publish the
native `externalId` in the same tag update. Task and lead sessions are ineligible.
Adoption requires a transcript and validates the existing binding's stored directory
before tagging or reopening it. New bindings use the transcript's validated directory.
Opening a native UUID requires a transcript and hands off any open Claude binding through
the same share operation. After release, a live holder blocks a desktop import unless the
sidebar confirms the conversation is already listed. Sharing writes the Trident title
for a confirmed new import. Both desktop actions return the resume URL and whether macOS
accepted the open request.

A shared prompt refuses any live holder before resuming. After resume it checks again
before recording the user message. At that point an SDK (`sdk-*`) or unlabelled holder
can belong to the resumed adapter. Any other holder causes release and a `conflict`.
Close and delete wait for prompt admission on the same native ID.

After every shared turn the hub gives the adapter 10 seconds to close and then waits up
to 5 seconds for the previous holders to leave the registry. It logs any remaining PIDs.
Each live registration blocks the next turn until it disappears. A failed or timed-out
close emits an `adapter_failed` error before `turn.end` and preserves the turn's stop
reason. A timed-out close stays tracked until ACP settles it. A subsequent holder read
or turn can retry a failed release. Holder reads check for the hub's own idle hold inside
the same per-conversation admission used by turns, sharing and adoption. A released
session records model and effort selections for its next resume. A model must appear in
the advertised or stored catalog when one is available.

The owner can `POST /api/sessions/:id/park` with `{ text }` to park one message on an open
`claude:shared` session. The hub requires non-blank text, preserves its whitespace, and
returns the updated record. A new park replaces the previous draft. `DELETE` on the same
route clears the draft and returns `{ text }`, with `null` when empty. Both methods require
a `ses_<12 hex>` ID and report `session_busy` during admission of the parked turn.
Changes to `parkedPrompt` are published in `session.updated`. Repeating the POST after
delivery creates a new draft, even when the text is identical.

The hub rebuilds its waiting set from the session store at startup. Its unreferenced
timer calls `sendParkedPrompts()` every `claude.parkedPollMs` milliseconds (default 5000,
0 disables the timer). Concurrent calls share a pass. For each idle shared session,
the hub checks the draft under conversation admission, releases its idle hold, checks
holders and starts a normal turn when free. Acceptance clears the draft before the adapter
receives the message. A holder, `conflict` or `session_busy` leaves it waiting.
Other refusals keep the text and store
the refusal message in `parkedPrompt.error`. Closing stops a waiting draft with
`会话已关闭，没有发出`. It remains available to unpark after closing or readoption.
Deleting the session removes the draft along with its record.

The hub owns the `externalId ⇄ sessionId` map: it subscribes to every adapter, rewrites
`AdapterEvent` into `TridentEvent`, stores it (`store.appendEvent`) and publishes the
stored form on the bus. Events with `externalId: null` become `log`/`error` events with
`sessionId: null` and are published but not stored.

It also maintains session status: `running` between `turn.start` and `turn.end`, `error`
on an `error` event, `closed` after `closeSession`. `session()` throws
`TridentError('session_not_found')`. `prompt` on a `running` session throws
`TridentError('session_busy')`.

Both prompt methods accept text, images, or both. The hub sends and persists the same
ordered blocks: nonblank text first, then one image per input. An image carries
`{ mimeType: string; data: string }` with raw base64 data. Before starting the turn,
the hub checks the declared MIME type against the PNG/JPEG/WebP/GIF whitelist,
the base64 encoding, the six-image limit and the 5 MB (5,000,000 bytes) decoded
limit per image. Image file contents are outside this validation. Invalid input throws
`TridentError('bad_request')` with a Chinese reason and a one-based image number
where applicable. An image sent to a descriptor without `acceptsImages: true`
throws `TridentError('not_supported')` identifying the employee in Chinese.

`prompt` and `promptAndWait` attach `opts.from`, when supplied, to the stored user
`message` event. When it is absent, omit the `from` field entirely, preserving the
current behaviour byte for byte. Missing `from` means an owner message or an event stored
before attribution existed. `MessageFrom.sessionId` identifies the initiating session
(included for relay); `via: 'task'` is reserved for task prompts sent by the supervisor.
The HTTP layer passes `from` to the hub or `by` to the orchestrator only when
`caller.kind === 'agent'`: direct prompts use `{ actor: caller.agentId, via: 'prompt' }`,
and relay/broadcast use `{ by: caller.agentId }`. Owner requests pass neither.
`from` is only a display/audit annotation, with the same trust level as the existing
caller header; it is not proof of origin.

`answerPermission` resolves the promise the ACP adapter is waiting on; an unknown
`requestId` is ignored (the turn may already have been cancelled).

---

## `template.ts`

```ts
/** `{{vars.x}}` / `{{steps.<id>.output}}` substitution. Unknown keys render as ''. */
export function renderTemplate(tpl: string, scope: { vars: Record<string, string>; steps: Record<string, { output: string }> }): string
```

Whitespace inside the braces is tolerated. `{{` with no closing `}}` is left verbatim.

---

## `orchestrator.ts`

```ts
import type { BroadcastRequest, BroadcastResult, PipelineRun, PipelineSpec, RelayRequest, RelayResult, TaskActor } from '@trident/protocol'
import type { Hub } from './registry.js'
import type { SessionStore } from './session-store.js'
import type { EventBus } from './event-bus.js'
import type { Logger } from './logger.js'

export type OrchestratorOptions = { hub: Hub; store: SessionStore; bus: EventBus; logger: Logger }

/** Who asked for the work; sessions it opens carry the matching `opened-by:` tag (architecture §Sessions). */
export type OrchestrationOrigin = { openedBy?: string | null }

export interface Orchestrator {
  relay(req: RelayRequest, origin?: OrchestrationOrigin): Promise<RelayResult>
  broadcast(req: BroadcastRequest, origin?: OrchestrationOrigin): Promise<BroadcastResult>
  savePipeline(spec: Omit<PipelineSpec, 'id' | 'createdAt'> & { id?: string }): PipelineSpec
  runPipeline(pipelineId: string, vars: Record<string, string>, signal?: AbortSignal, origin?: OrchestrationOrigin): Promise<PipelineRun>
  getRun(runId: string): PipelineRun | null
  cancelRun(runId: string): void
  /** Abort every in-flight run and await its final persistence. */
  dispose(): Promise<void>
}

export function createOrchestrator(opts: OrchestratorOptions): Orchestrator
```

`origin.openedBy` is the opener the HTTP routes resolve from the caller (`owner`, or the
calling agent's id); every session relay, broadcast or a pipeline run opens gets the matching
`opened-by:` tag (architecture §Sessions, *Opener tag*). Without it the sessions carry no opener
tag. Sender attribution (`MessageFrom`, described under the hub above) is specified but not
wired in yet: neither the HTTP layer nor the orchestrator attaches `from`, so no message carries
it today, whoever sent it.

`relay` builds the prompt as:

```
<instruction, or "Continue this work.">

--- context from {agentLabel} session {shortId} ({include}) ---
{transcript}
--- end of context ---
```

**How the orchestrator emits events.** It owns no event plumbing of its own: it uses the
same two-step the hub uses — `store.appendEvent(sessionId, event)` to get a `StoredEvent`
with a sequence number, then `bus.publish(stored)`. A `relay` event is stored on the
**target** session. A `pipeline.update` event has no natural session, so it is stored on
the session of the step that is currently running (or, before the first step opens one,
published on the bus with a synthetic `seq` of 0 and `ts` of `Date.now()` without being
stored — the run itself is already durable through `store.saveRun`).

`runPipeline` executes steps in order, publishing a `pipeline.update` event after every
step transition, and persisting the run through `store.saveRun` at the same points. A step failure sets the run to `failed` and stops, unless the step sets
`continueOnError`. Each step opens its own session (reusing one per agent within the run)
and calls `hub.promptAndWait` with `from: { actor: 'hub', via: 'pipeline' }` for every
step, regardless of who started the run.

---

## `codexctl-runner.ts`

```ts
export type CodexctlCommand = 'list' | 'gate' | 'report' | 'doctor' | 'run'
export type CodexctlRun = { id: string; command: CodexctlCommand; args: string[]; status: 'running'|'succeeded'|'failed'; output: string; exitCode: number | null; startedAt: number; endedAt: number | null }

export interface CodexctlRunner {
  start(command: CodexctlCommand, args: string[]): CodexctlRun
  get(id: string): CodexctlRun | null
  list(): CodexctlRun[]
  cancel(id: string): void
  /** Terminate every live child and wait for it to exit. */
  dispose(): Promise<void>
}

export function createCodexctlRunner(opts: { repoRoot: string; bus: EventBus; logger: Logger }): CodexctlRunner
```

Runs `python3 codexctl.py <command> [...args]` with cwd `<repoRoot>/codex`. Streams
combined stdout+stderr into the run's `output` **and** publishes each line as a `log`
event with `sessionId: null`, so the UI can tail it live. Caps `output` at 512 KiB by
dropping from the front.

---

## `decision-notices.ts`

`planDecisionNotices(tasks, waiters, ledgers, now)` is pure. It accepts task records
(or their `id`, `title`, `project`, `parentTaskId`, `status`, `updatedAt` and
`attention` fields), active waiter counts by task ID and a ledger by active duty
project. It returns `{ notices: DecisionNotice[], wakeAt: number | null }`.
Each notice carries the ledger delta for one queued message. Apply it only on
successful enqueue. The deadline assumes these enqueues commit. A missing ledger
disables the project. Missing counters start at zero.

```ts
export const firstDelayMs = 600_000
export const repeatMs = 7_200_000
export const maxPerKey = 3
export const maxPerDay = 12
/** Epoch milliseconds at the start of the timestamp's local calendar day. */
export function noticeDay(timestamp: number): number
export type DecisionNoticeLedger = {
  keys: Map<string, { count: number; lastSentAt: number }>
  days: Map<number, number>
}
export type DecisionNotice = {
  project: string
  requestId: string
  body: string
  sentAt: number
  day: number
  entries: { key: string; count: number }[]
}
```

The ledger key is the JSON tuple `[taskId, status, updatedAt]`. Each entry
contains the new count. The project day is charged once for the entire batch.
The public request ID uses comma-separated, sorted `taskId@updatedAt` values.
The counts distinguish a scheduled repeat from a retry of an existing batch.

## `desktop-messaging.ts`

```ts
import type { Logger } from './logger.js'

/** Identifies an existing conversation owned by its native desktop application. */
export type DesktopEndpoint = {
  id: string
  surface: 'codex' | 'claude' | 'antigravity'
  nativeId: string
  hostId: string
  cwd: string | null
  title: string
  paused: boolean
  createdAt: number
}
/** Explicitly selected conversations that may communicate with each other. */
export type DesktopRoom = { id: string; name: string; members: string[]; maxHops: number; maxMessages: number; sent: number; paused: boolean }
/** Tracks the message body, reply lineage, dispatch outcome and recipient acknowledgement. */
export type DesktopMessage = {
  id: string; from: string; to: string; roomId: string; body: string; requestId: string
  replyTo: string | null; hops: number; createdAt: number; updatedAt: number; readAt?: number
  state: 'queued' | 'dispatching' | 'accepted' | 'handled' | 'uncertain' | 'failed'
  receipt: unknown
}
/** A stable request id is required so interrupted clients can safely repeat a send. */
export type DesktopSend = { roomId: string; to: string; body: string; requestId: string; replyTo?: string | null }
/** Owner input for a new conversation in its native desktop application. */
export type DesktopConversationInput = { surface: 'antigravity' | 'codex'; title: string; prompt: string; model?: string; cwd?: string | null; project?: string | null }
/** Readiness is checked before a durable dispatch is claimed. */
export type DesktopReadiness = { state: 'idle' | 'queue_ready' | 'busy' | 'offline' | 'needs_setup'; detail?: string }
/** Connects the durable queue to an existing native client for probing, delivery and optional cleanup or recovery. */
export type DesktopTransport = {
  /** Returns the native identity needed to enroll a newly visible chat. */
  /** surface may be omitted, meaning antigravity, for callers predating Codex creation. */
  create?(input: Omit<DesktopConversationInput, 'surface'> & { surface?: DesktopConversationInput['surface'] }, signal?: AbortSignal): Promise<
    ({ surface: 'codex'; nativeId: string; cwd: string } | { surface?: 'antigravity'; nativeId: string; cwd: null }) & { projectPath?: string }
  >
  probe(endpoint: DesktopEndpoint, signal?: AbortSignal): Promise<DesktopReadiness>
  deliver(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<{ state: 'accepted' | 'uncertain' | 'failed'; receipt: unknown }>
  turnEndedSince?(endpoint: DesktopEndpoint, sinceMs: number, signal?: AbortSignal): Promise<boolean>
  acknowledge?(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<void>
  recover?(endpoint: DesktopEndpoint, message: DesktopMessage, signal?: AbortSignal): Promise<void>
}

/** The store factory's return type covers enrollment, membership and the transactional queue. */
export type DesktopStore = {
  dataDir: string
  endpoint: (id: string) => DesktopEndpoint
  room: (id: string) => DesktopRoom
  message: (id: string) => DesktopMessage
  /** Resolves an active duty recipient, or null for an absent, paused or removed endpoint. */
  duty(project: string): string | null
  setDuty(project: string, endpointId: string): void
  clearDuty(project: string): void
  /** Use a lower bound covering both today's midnight and the earliest qualifying transition. */
  noticeLedger(project: string, since: number): DecisionNoticeLedger | null
  /** Commits the queue record and ledger entries in one transaction, or returns null without active duty. */
  enqueueNotice(notice: DecisionNotice): DesktopMessage | null
  /** beforeCommit runs inside the insert transaction; throwing rolls the endpoint back. */
  enroll(input: Omit<DesktopEndpoint, 'id' | 'paused' | 'createdAt'>, beforeCommit?: (result: {
    endpoint: DesktopEndpoint
    key: string
  }) => undefined): {
    endpoint: DesktopEndpoint
    key: string
  }
  authenticate(key: string): DesktopEndpoint
  endpoints(): DesktopEndpoint[]
  rooms(endpointId?: string): DesktopRoom[]
  createRoom(input: {
    name: string
    members: string[]
    maxHops?: number
    maxMessages?: number
  }): DesktopRoom
  pauseEndpoint(id: string, paused: boolean): DesktopEndpoint
  pauseRoom(id: string, paused: boolean): DesktopRoom
  send(from: string, input: DesktopSend): DesktopMessage
  /** Limits the unhandled prefix by count and encoded bytes. hideRead excludes records with a readAt before paging. */
  inboxBatch(id: string, emptyBytes?: number, recordBytes?: (record: string) => number, hideRead?: boolean): { messages: DesktopMessage[]; more: boolean }
  /** Returns inboxBatch(id).messages for array-based callers. */
  inbox(id: string): DesktopMessage[]
  /** Stamps still-unhandled Claude mail from a completed page with its first response-finish time in milliseconds. */
  markInboxRead(id: string, ids: string[], readAt: number): void
  /** Lists accepted Claude messages with a durable readAt awaiting a later Stop. */
  awaitingTurnEnd(): DesktopMessage[]
  /** Marks a still-eligible message handled and queues native cleanup after the caller verifies the Stop. */
  handleAfterTurn(id: string): boolean
  ack(id: string, ids: string[]): void
  /** Message IDs whose native mailbox cleanup has not yet succeeded. */
  pendingNativeAckIds(): string[]
  /** Clears the pending native cleanup flag after a successful cleanup. */
  finishNativeAck(id: string): void
  queued(): DesktopMessage[]
  claim(id: string): boolean
  finish(id: string, state: DesktopMessage['state'], receipt: unknown): void
  close(): void
}
/** Opens the queue under an exclusive owner lease and reconciles interrupted dispatches. */
export function createDesktopStore(dataDir: string, onDutyChange?: () => void): DesktopStore

/** The messenger factory's return type includes native readiness, delivery and shutdown. */
export type DesktopMessenger = {
  store: DesktopStore
  /** Returns a recipient page. Call onFinish only after successfully writing the whole response. */
  readInbox(id: string, emptyBytes?: number, recordBytes?: (record: string) => number): {
    messages: DesktopMessage[]; more: boolean; onFinish: (() => void) | undefined
  }
  /** Publishes both binding files before commit; needs repoRoot; returns the endpoint, key and path. */
  enroll(input: Parameters<DesktopStore['enroll']>[0], baseUrl: string): {
    endpoint: DesktopEndpoint
    key: string
    bindingFile: string
  }
  /** Owner operations trigger a supervisor rescan after the store change. */
  setDuty(project: string, endpointId: string): void
  clearDuty(project: string): void
  /** Internal hub sender. Enqueues and schedules a flush, returning null after shutdown or without active duty. */
  sendNotice(notice: DecisionNotice): DesktopMessage | null
  flush(): Promise<void>
  health(endpointId: string): DesktopReadiness | null
  /** Combines request and lifetime signals; checks cancellation before caching readiness. */
  probe(endpointId: string, signal?: AbortSignal): Promise<DesktopReadiness>
  /** Creates, enrolls and binds a visible Antigravity chat; needs repoRoot; the key stays in the binding file. */
  createConversation(input: Omit<DesktopConversationInput, 'surface'> & { surface?: DesktopConversationInput['surface'] }, baseUrl: string, signal?: AbortSignal): Promise<DesktopEndpoint>
  send(from: string, input: DesktopSend): DesktopMessage
  ack(endpointId: string, ids: string[]): Promise<void>
  beginDispose(): void
  dispose(): Promise<void>
}
/** Connects the durable store to a native transport and schedules pending deliveries. */
export function createDesktopMessenger(opts: {
  store: DesktopStore; transport: DesktopTransport; repoRoot?: string; retryMs?: number; logger?: Logger
}): DesktopMessenger
```

Each project has one owner-selected, enrolled Claude duty endpoint. Set and clear
require an absolute project path. Existing paths resolve to the same canonical
root as task assignment. Invalid inputs and unknown or non-Claude endpoints
raise `bad_request`. The reserved sender `hub:notices` has no credential or room
membership. Notice records expose `roomId: ''`, `hops: 0` and `replyTo: null`.
The public send path rejects both impersonation and replies to a notice with
`forbidden`. A retry of the same notice occurrence returns the stored message.
Changed content for that occurrence raises `conflict`.

---

## `desktop-native.ts`

```ts
import type { DesktopEndpoint, DesktopMessage, DesktopReadiness, DesktopTransport } from './desktop-messaging.js'

/** Local native clients are configurable for hermetic process-level tests. */
export type NativeDesktopOptions = {
  dataDir: string; repoRoot: string; python?: string; node?: string
  codexCommand?: string; codexRoot?: string; openCommand?: string; antigravityRoot?: string
  projectsRoot?: string; gitCommand?: string
}
/** Validates the project/cwd choice and returns the trimmed project name, or null when no folder is created. */
export function desktopConversationProject(input: Pick<Partial<DesktopConversationInput>, 'surface' | 'cwd' | 'project'>): string | null
/** Validates the ID, rejects symlinks at the endpoint root or directory and creates the root, plus the directory unless create is false. */
export function desktopEndpointDirectory(dataDir: string, endpointId: string, create?: boolean): string
/** Formats a collaborator notice with provenance, content and endpoint-specific inbox, reply and ACK commands. */
export function desktopNotification(endpoint: DesktopEndpoint, message: DesktopMessage, opts: NativeDesktopOptions): string
/** Executes a native command without a shell and returns stdout under a 25-second timeout. */
export function runDesktopCommand(command: string, args: string[], opts?: {
  env?: NodeJS.ProcessEnv; cwd?: string; input?: string; signal?: AbortSignal; killSignal?: NodeJS.Signals
}): Promise<string>
/** Runs `open -g codex://threads/wake/<id>` for a UUID thread ID (openCommand overrides `/usr/bin/open`); returns 'failed' instead of throwing. */
export function wakeCodexThread(id: string, opts: Pick<NativeDesktopOptions, 'openCommand'>, signal?: AbortSignal): Promise<'sent' | 'failed'>
/** Reads the OS start time and command synchronously for the owner check, returning null if unavailable. */
export function nativeBirthSignature(pid: number): string | null
/** Verifies a recorded PID, start time and command against the live OS process. */
export function nativeProcessMatches(value: unknown, signal?: AbortSignal): Promise<boolean>
/** Checks wake state, activity, lease freshness and both process identities to report offline, idle or busy. */
export function readClaudeReadiness(directory: string, nativeId: string, now?: number, alive?: (value: any, signal?: AbortSignal) => Promise<boolean>, signal?: AbortSignal): Promise<DesktopReadiness>
/** Builds the local Codex queue, Claude mailbox and Antigravity agentapi connectors. */
export function createNativeDesktopTransport(opts: NativeDesktopOptions): DesktopTransport
```

---

## `index.ts`

Re-export everything above, plus:

```ts
export type TridentCore = { hub: Hub; store: SessionStore; bus: EventBus; orchestrator: Orchestrator; codexctl: CodexctlRunner; desktop: DesktopMessenger; logger: Logger; dispose(): Promise<void> }
export function createCore(opts: { repoRoot: string; dataDir?: string; permissionPolicy?: 'ask'|'allow'|'deny' }): TridentCore
```

`TridentCore.desktop` exposes the assembled messenger, which flushes pending mail at
startup and drains delivery and acknowledgement work on disposal.

Once the task supervisor exists (T76), `TridentCore` also carries `tasks: TaskSupervisor`,
and `dispose()` closes its admission together with the others', drains it before the hub
(so a running task turn is cancelled while its agent still exists) and closes the task
store together with the session store.

---

# Organisation and tasks

The modules below implement `docs/architecture.md` §6, one delegated task per heading.
The same rule holds as above: the signatures are fixed, and a later task imports an earlier
one exactly as written. Text a person or the CEO reads — validation problems, attention
messages, reports, prompts — is Chinese; code comments are English.

---

## `registry.ts` — stall notice (T72)

`HubOptions` gains `stallWarnMs?: number` (default `120_000`; `0` turns it off).

```ts
/** What usually causes a silent turn on this agent, given the last event the session produced. */
export function stallHint(descriptor: AgentDescriptor, last: TridentEvent | null): string | null
```

While a turn is running, the hub tracks when the session last showed **progress**: any
event stored on it except `turn.stall` itself and `session.updated` (the hub changing a
status is not the agent working). If the notice counted as progress it would reset its own
clock and every `idleMs` would be wrong. Each time another `stallWarnMs` passes without
progress, it appends and publishes
`{ kind: 'turn.stall', sessionId, promptId, idleMs, hint: stallHint(...) }` on that session,
with `idleMs` always measured from the last progress, not from the previous notice.
Tracking stops at `turn.end`, on dispose, and when the session is closed or deleted; the
timer is `unref`'d. The hint follows §6.10: a tool call still pending or in progress comes first
(the command may simply still be running), then per agent kind — `claude`, the CLI's
account (`claude -p hi`); `codex`, the usage quota; `dsh`, the API key or balance.
`isAuthFailure` also recognises an account that is on hold or suspended.

---

## `org.ts` (T73)

```ts
import type { AgentId, Caller, OrgRole, OrgSchedule, OrgSpec, TaskActor } from '@trident/protocol'

/** Parses and validates the text of a `trident.org.json`; reports every problem, throws none. */
export function parseOrg(text: string, knownAgents: readonly AgentId[]): { org: OrgSpec | null; problems: string[] }

/** Reads `<project>/trident.org.json`. A missing or unreadable file is a problem, not a throw. */
export function loadOrg(project: string, knownAgents: readonly AgentId[]): Promise<{ file: string; org: OrgSpec | null; problems: string[] }>

/**
 * The caller header, resolved against a chart (§6.2). No header is the owner; `owner` and
 * `unregistered` are always guests; with no chart, any other name is taken at its word.
 */
export function resolveCaller(header: string | null | undefined, org: OrgSpec | null): Caller

/** ceo 3, director 2, engineer 1. */
export function rankOf(role: OrgRole): number

/** Whether `caller` may make `target` do work. A null chart restricts nothing but guests. */
export function canDirect(org: OrgSpec | null, caller: Caller, target: AgentId): boolean

/** Whether `caller` may accept, revise, reject or cancel a task created by `createdBy`. */
export function canDecide(org: OrgSpec, caller: Caller, createdBy: TaskActor): boolean

/** The actor recorded for a caller: its agent id, or 'owner'. Guests throw `forbidden`. */
export function actorOf(caller: Caller): TaskActor

/**
 * The earliest time at or after `now` when a member with this schedule may be started on a
 * task: outside every `avoid` window with `minRunwayMinutes` to spare before the next. `now`
 * itself when it may start at once; no schedule always means `now`.
 */
export function nextStart(schedule: OrgSchedule | undefined, now: number): number
```

A member's `schedule` is an object with `avoid`, an array of windows, and an optional
`minRunwayMinutes`, a positive integer of at most 1440. Each window has `days`, a non-empty
array of distinct `Weekday` values, and `from` and `to` in 24-hour `HH:MM` form, with `from`
before `to` and `24:00` allowed only as `to`. Unknown keys, a malformed time or an empty
`days` are problems like any other, and so is a schedule that leaves no moment in the week to
start, for which `nextStart` would have no answer.

`project.limits` accepts the optional `maxTaskTurns` next to `maxSubtasks` and `maxTreeTurns`:
a positive integer when present, filled in as 6 in the parsed spec when absent.
It also accepts `maxQuotaWaitMs`, a positive integer defaulting to 21600000 (6 hours).
Resolve it like other limits: task-request override, then project value, then default;
validate supplied values in both org parsing and task assignment. Old stored limits
without it resolve to the same default. `nextStart` keeps its existing schedule-only
contract; the supervisor combines it with quota-hold recovery and capacity (§6.9).

`org` is non-null only when `problems` is empty. Each problem names its field path, e.g.
`members[1].reviewedBy：…` or `members[1].finalReviewedBy：…`. `finalReviewedBy` must be a non-empty string naming an active hub member and requires `reviewedBy`. The rules are §6.1; unknown keys are problems too, because a
misspelt `reviewdBy` silently meaning "no review" is exactly the failure a chart exists to
prevent. `canDirect` is the "directing" rule of §6.2 and is also what decides who may
manage a session; the owner-only operations of that table need no function, only
`caller.kind === 'owner'`.

Optional `reviewFallback` must be a non-empty string naming a known agent and an active
hub member, requires `reviewedBy`, and must differ from `reviewedBy`. Problems use the
same field-path style, e.g. `members[1].reviewFallback：…`. It is read from the current
assignee member at review time, never persisted on `TaskRecord`. The supervisor's single
effective-peer selection uses it only while the saved `task.reviewer` has an effective
hold on its tier model (including an account hold) and the fallback has none on its own
tier model. Session options, token checks, capacity and quota continuation use that actual
reviewer; steps retain its agent/model and the substitution reason. Final review and quota
entry/accounting rules are unchanged; fallback continuation keeps the round and attempt.
Peer dispatch pins that selection in the capacity lease. Session creation uses the reserved
member, rather than selecting again after async org reads or quota recovery, and retains
normal member-validity, token-budget and turn-quota checks. A new dispatch selects anew.

---

## `task-state.ts` (T73)

```ts
import type { ImplementPurpose, TaskAttentionReason, TaskRecord, TaskStatus } from '@trident/protocol'

/** Everything that moves a task. */
export type TaskSignal =
  | { type: 'start' }
  | { type: 'prepared'; baseRef: string; branch: string; worktree: string }
  | { type: 'worker_done' } // implementing -> gating; waiting -> gating after integration
  | { type: 'wait' }
  | { type: 'resume' }
  | { type: 'quota_wait'; purpose: ImplementPurpose | null }
  | { type: 'quota_resume' }
  | { type: 'gate_passed' }
  | { type: 'gate_failed'; message: string }
  | { type: 'review_approved' }
  | { type: 'review_changes'; message: string }
  | { type: 'stopped'; reason: TaskAttentionReason; message: string }
  | { type: 'accept' }
  | { type: 'revise' }
  | { type: 'rebase_failed'; message: string }
  | { type: 'reject' }
  | { type: 'cancel' }

/** accepted, rejected, cancelled. */
export const FINAL_STATUSES: readonly TaskStatus[]
/** preparing, implementing, gating, reviewing — a process is working on the task. */
export const ACTIVE_STATUSES: readonly TaskStatus[]
/** awaiting_acceptance, needs_attention — waiting on a decision. */
export const DECISION_STATUSES: readonly TaskStatus[]
/** DECISION_STATUSES plus FINAL_STATUSES — a sub-task its lead no longer waits for. */
export const SETTLED_STATUSES: readonly TaskStatus[]

/** The task after `signal`, per the table in architecture §6.3. Pure; throws `invalid_transition`. */
export function applySignal(task: TaskRecord, signal: TaskSignal, now: number): TaskRecord
```

`message` on `gate_failed` and `review_changes` becomes the attention message when the
limit is used up. `updatedAt` is always `now`; `endedAt` is set on entering a final status.
`revise` goes back to `queued` with `cycle` +1 and `attempt`, `repairs`, `reviewRound` at 0;
`start` then goes to `preparing` when `worktree` is null and otherwise straight to
`implementing` with `attempt` 1. `wait` is only valid from `implementing` on a lead task;
`resume` only from `waiting`, to `implementing` with `attempt` +1 and purpose `resume`.
`worker_done` also permits a lead in `waiting` to enter `gating` after all children are
final, intents drained and conflicts cleared; the supervisor checks these cross-task
preconditions, while the pure function checks status/mode. `waiting` is in none of
`ACTIVE_STATUSES`, `DECISION_STATUSES` or `FINAL_STATUSES`; no turn runs there. Readiness
and deferred decisions are coordinated separately, not represented by repair failures.
`rebase_failed` is valid only for a solo root in `awaiting_acceptance` or `needs_attention`;
it sets `needs_attention` / `interrupted` with the failure message and leaves cycle/counters
unchanged. The supervisor requires a durable rebuild intent before issuing this signal.

`quota_wait` is valid only from `implementing`/`reviewing`, after the supervisor checks
architecture §6.9's wait-kind, remaining-duration and consecutive-wait conditions for
either a dispatched quota failure or an effective hold found by `runTurn`'s precheck.
The pure transition saves `TaskRecord.quotaResume`: the source status, review stage
(`peer` for legacy reviewing records, null for implementing), original worker purpose
(null for reviewing), and the previous consecutive `waits` +1. The supervisor supplies
the original `ImplementPurpose`; it does not replace it with the lead's `resume` purpose.
The live `reviewStage` becomes null outside reviewing. `quota_resume` is valid only from
`quota_wait` with a saved context; restore its status and reviewing stage, with no increment
to cycle, attempt, repairs or reviewRound. Readiness/capacity remain supervisor preconditions.
Retain `quotaResume` across this transition so another quota failure continues its count;
one successfully completed resumed turn without quota failure resets `waits` to 0 in the supervisor.
`quota_wait`, like `waiting`, is in none of `ACTIVE_STATUSES`, `DECISION_STATUSES`,
`FINAL_STATUSES` or `SETTLED_STATUSES`; it holds no member capacity and does not settle a
child for its lead. `stopped` also accepts `quota_wait`; `cancel` works as for every
non-final status. Accept/revise/reject source statuses remain unchanged. Balance holds,
remaining waits over the limit, and a next consecutive count reaching 3 use `stopped`
with reason `budget` and the phase-one message instead of a third wait.

---

## `task-store.ts` (T73)

```ts
import type { AgentId, QuotaHold, TaskActor, TaskDetail, TaskRecord, TaskStatus, TaskStep } from '@trident/protocol'

/** Filters for listing tasks. */
export type TaskListFilter = {
  project?: string
  status?: TaskStatus[]
  assignee?: AgentId
  /** A task id: its sub-tasks. `null`: top-level tasks only. Absent: both. */
  parent?: string | null
  limit?: number
}

/** Durable forward-only rebuild intent and retained base history, keyed by task and decision sequence. */
export type RebaseJournal = {
  taskId: string
  decisionSeq: number
  by: TaskActor
  note: string | null
  oldBaseRef: string
  newBaseRef: string
  nextCycle: number
  patchPath: string
  patchHash: string
  phase: 'intent' | 'committed' | 'failed'
}

/** Durable task records and their timelines. */
export interface TaskStore {
  /** Durable member holds, independent of project/task filters. */
  quotaHolds(): QuotaHold[]
  /** Retains history for one normalized key; omitted model selects the account. */
  lastQuotaHold(agentId: AgentId, model?: string | null): QuotaHold | null
  /** Atomically merges by member and model, retaining the later until. */
  putQuotaHold(hold: QuotaHold): QuotaHold
  /** Removes a member hold after expiry, early recovery or authorised manual clearance. */
  clearQuotaHold(agentId: AgentId, endedAt?: number, model?: string | null): void
  /** Persists intent or its terminal outcome in the current transaction, retaining completed history. */
  putRebaseJournal(journal: RebaseJournal): void
  /** Includes completed journals for history/prompts; ordered by decision sequence, optionally for one task. */
  rebaseJournals(taskId?: string): RebaseJournal[]
  create(task: TaskRecord): TaskRecord
  /** Synchronous SQLite transaction; no await/network/process work in the callback. */
  transaction<T>(operation: () => T): T
  /** Allocates a durable hub-wide monotonic FIFO/decision sequence in the current transaction. */
  nextSequence(): number
  get(id: string): TaskRecord | null
  detail(id: string): TaskDetail | null
  /** Newest first; `limit` defaults to 100. */
  list(filter?: TaskListFilter): TaskRecord[]
  /** Replaces the whole record; throws `task_not_found`. */
  update(task: TaskRecord): TaskRecord
  /** Opens a step with the next per-task `seq`, starting at 1. */
  appendStep(taskId: string, step: Omit<TaskStep, 'seq'>): TaskStep
  /** Replaces the step with the same `seq`. */
  updateStep(taskId: string, step: TaskStep): TaskStep
  steps(taskId: string): TaskStep[]
  /** Tasks assigned to `assignee` created at or after `since` — for `tasksPerDay`. */
  countAssigned(assignee: AgentId, since: number): number
  close(): void
}

export function createTaskStore(opts: { dataDir: string }): TaskStore
```

Its own `DatabaseSync` connection on `<dataDir>/trident.db` (WAL), tables
`tasks(id TEXT PK, project TEXT, status TEXT, assignee TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER, record TEXT)`
and `task_steps(task_id TEXT, seq INTEGER, step TEXT, PRIMARY KEY(task_id, seq))`, with the
record and step as JSON. After `close()` every call is a no-op that logs once, like
`SessionStore`. Lead tasks add a `parent_task_id TEXT` column to `tasks` (added to an existing
database with `ALTER TABLE`, NULL for everything stored before), indexed, so listing a lead's
sub-tasks does not parse every record; `detail` fills `subtasks` for a lead, oldest first.
A durable sequence table backs `nextSequence`. Record JSON persists `enqueueSeq`, batch
`snapshotRef`, root `treeTurns`, parent `ending`, `acceptIntents`, `integrationConflicts`
and optional `quotaResume` (status, reviewStage, purpose and consecutive waits).
Old records default mode to solo, parent/snapshot/ending to null, intent/conflict arrays to
empty, concurrency to 1, maxSubtasks to 8, maxTreeTurns to 64, maxTaskTurns to 6 and
maxQuotaWaitMs to 21600000. New records write these
normalized values. `turnAllowance` and `usage.cachedTokens` are never backfilled: an old record
without `turnAllowance` is not subject to the turn fuse (architecture §6.9). Startup backfills missing enqueue sequences once by createdAt/id;
root treeTurns is reconstructed from all existing worker/reviewer turns, including verdict
retries and descendants, before any new reservation. Where old logs cannot prove a count,
stop that tree with `budget` for owner inspection instead of granting a fresh allowance.
Assign's parent-state/scope/child-count/task-budget checks and child insertion share one
transaction. Turn reservation, root cumulative counter and daily token reservation likewise
share one transaction; async dispatch follows only after commit. Budget reservations and
acceptance journals are durable store-owned tables, not process-local maps.
Quota holds and history use durable `quota_holds`/`quota_hold_history` tables keyed
by `(agent_id, model)`, storing `QuotaHold` as JSON. The SQL model key is non-null text
with an empty string representing account-level null. Both legacy agent-only tables
are migrated atomically, preserving every row; absent model in old JSON reads as null.
`clearQuotaHold` with omitted model clears all keys for that member, explicit null
clears only its account hold, and a string selects its normalized model. `endedAt`
defaults to Date.now() and ends only the cleared keys' strike windows. `putQuotaHold` merges atomically with the later `until`, including concurrent
failures from different tasks/projects. Preserve ended-hold history sufficient to
calculate consecutive strikes for less than 6 hours after the previous end, including
across restart. A hold is effective only while `now < until`; an absent table/record
means no hold and must preserve old behaviour. Hold mutations participate in store
transactions; publish `quota.update` only after commit, never store it in `events`.
Persist `quota_wait` and all `quotaResume` fields unchanged across restart; old records
have no context and must not be inferred to be quota-waiting. No dedicated continuation
table or column is required: the existing record JSON and status column suffice, and
`list({ status: ['quota_wait'] })` filters normally. Retain context/count across resume
until a resumed turn successfully completes without quota failure and resets waits to 0. Commit the
quota transition, context and any one-time failed-turn allowance refund in one transaction;
only started quota-failed turns add 1 to an existing `turnAllowance`. Never backfill a
missing allowance or refund a dispatched tree turn. Precheck refusals reserve nothing
and need no refund. Allocate a new durable `enqueueSeq` when the wait becomes resume-ready,
using the same FIFO machinery as lead resumes, not on every readiness scan. If readiness
is lost, discard that entry and allocate a new sequence at the next readiness (§6.3).
Rebuild decisions persist only RebaseJournal's fields (architecture §6.8). Save the patch
before intent; after successful in-place rebuilding, the new baseRef, ordinary revise
transition/counters/queue sequence, decision step and `committed` marker share one transaction.
`putRebaseJournal` upserts by `(taskId, decisionSeq)`, advancing `intent` to `committed` or
`failed`, without replacing earlier decisions or reopening terminal journals.
`rebaseJournals` includes all phases, ordered by decision sequence and optionally filtered
by task. Startup replays only `intent`; `failed` waits for manual handling and `committed`
is history/prompt context only. Retain completed journals; no TaskRecord field migration
is required. Acceptance journals retain their existing lifecycle.

---

## `glob.ts` (T74)

```ts
/** `**`, `*` and `?` over `/`-separated relative paths (architecture §6.6). */
export function matchGlob(glob: string, path: string): boolean
```

`**` spans any number of directories including none, `*` stays within one path segment, `?`
is one character, everything else matches literally. It lives on its own because the
worktree manager needs it for protected files before the gate exists; `gate.ts` re-exports
it rather than keeping a second copy.

---

## `worktree.ts` and `scripts/worktree-setup.mjs` (T74)

```ts
import type { Logger } from './logger.js'

/** Where a worktree is and what it branched from. */
export type WorktreeInfo = { project: string; name: string; path: string; branch: string; baseRef: string }

/** Immutable complete target tree and the source state it was captured from. */
export type WorktreeSnapshot = { project: string; ref: string; commit: string; fingerprint: string }

/** Git worktrees for tasks; every git and setup process it starts, it also stops. */
export interface WorktreeManager {
  /** Serializes all hub mutations of a canonical target, through caller bookkeeping; callback must not reacquire this lock. */
  withTargetLock<T>(target: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>
  /** HEAD, index and complete tracked/non-ignored working-tree content, including modes/deletions/binaries. */
  fingerprint(target: string, signal?: AbortSignal): Promise<string>
  /** Captures a quiescent target into a pinned private ref without changing its index/branch; caller holds target lock. */
  snapshot(opts: { project: string; target: string; name: string; signal?: AbortSignal }): Promise<WorktreeSnapshot>
  /** Creates a checkout at snapshot.commit, optionally applies patch, then runs setup; all or nothing. */
  createFromSnapshot(opts: { snapshot: WorktreeSnapshot; name: string; patch?: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Removes only this private snapshot ref once durable owners no longer need it; idempotent. */
  removeSnapshot(snapshot: WorktreeSnapshot): Promise<void>
  /** Refuses with `bad_request` unless `project` is a git repository root whose `.trident/` is ignored and whose protected files have no uncommitted changes. Returns HEAD. */
  preflight(project: string, protectedFiles: readonly string[], signal?: AbortSignal): Promise<{ baseRef: string }>
  /** The project's current HEAD commit. */
  head(project: string, signal?: AbortSignal): Promise<string>
  /** Relative dirty paths for diagnostics/preflight, including non-ignored untracked files; acceptance incorporates them into snapshots rather than rejecting dirty paths. */
  dirtyFiles(project: string, signal?: AbortSignal): Promise<string[]>
  /**
   * `<project>/.trident/worktrees/<name>` on `trident/<name>` at `baseRef`, then the setup
   * commands. An optional patch uses `git apply --3way` before setup, reusing snapshot
   * verification's materialization path. All or nothing: failures remove created artifacts.
   */
  create(opts: { project: string; name: string; baseRef: string; patch?: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Idempotently resets the existing task path to a fixed base, cleans non-ignored files, reapplies patch and reruns setup. */
  rebuildInPlace(info: WorktreeInfo, opts: { baseRef: string; patch: string; setup: readonly string[][]; env?: Record<string, string>; signal?: AbortSignal }): Promise<WorktreeInfo>
  /** Relative paths changed against `baseRef`, untracked files included, sorted. */
  changedFiles(info: WorktreeInfo, signal?: AbortSignal): Promise<string[]>
  /** `git diff --binary` against `baseRef`, untracked files included. */
  diff(info: WorktreeInfo, signal?: AbortSignal): Promise<string>
  diffStat(info: WorktreeInfo, signal?: AbortSignal): Promise<string>
  /** `git apply` onto the working tree at `dir` — the project or a worktree — all or nothing; `conflict` when it does not apply. Never commits. */
  applyPatch(dir: string, patch: string, signal?: AbortSignal): Promise<void>
  /**
   * `applyPatch` onto canonical `target` (project main tree or quiescent lead worktree), for accept. Once started it is never
   * aborted by `beginDispose` — a killed apply would leave the tree half-patched — and
   * `dispose` waits for it, bounded by the git timeout. After `beginDispose` it refuses to start.
   */
  applyToProject(target: string, patch: string): Promise<void>
  /** Removes the worktree and deletes its branch. Idempotent. */
  remove(info: WorktreeInfo): Promise<void>
  /**
   * Removes every worktree the hub itself made under `<project>/.trident/worktrees/` — a directory
   * named `tsk_<12 hex>`, `tsk_<12 hex>-verify` or `tsk_<12 hex>-rebase` — whose name
   * is not in `keep`, and prunes git's records
   * of them. Any other directory is somebody else's (a person's or another session's scratch checkout):
   * it is left alone and only logged, never removed.
   */
  reconcile(project: string, keep: readonly string[], signal?: AbortSignal, keepSnapshotRefs?: readonly string[]): Promise<void>
  /** `<project>/.trident/runs/<taskId>`, created on demand. */
  runDir(project: string, taskId: string): Promise<string>
  beginDispose(): void
  dispose(): Promise<void>
}

export function createWorktreeManager(opts: { logger: Logger; setupTimeoutMs?: number }): WorktreeManager
```

`snapshot` is called only while the source lead is quiescent (or while main-tree acceptance
holds its target lock), and checks its fingerprint before/after capture; changes fail with
`conflict`. It captures staged plus unstaged content without touching the source index,
using a private temporary index, and pins an immutable commit under a private ref.
Author/committer are `Trident <trident@localhost>`; hooks and signing are bypassed. A shared
batch ref is retained until every referencing child/decision is final. `createFromSnapshot`
sets baseRef to snapshot.commit and runs setup after any patch application; verify scope
uses incoming patch paths, not all changes inherited from the captured target. Empty trees,
untracked files, modes and binaries obey architecture §6.8/§6.12. Failures remove unpublished
artifacts; published refs survive until durable reconciliation says they are unowned.
Rebase feasibility reuses `create({ project, baseRef: newBaseRef, name: '<taskId>-rebase',
patch, setup: [] })` and `remove`: trial `git apply --3way` at the fixed committed HEAD,
without setup or gate, then immediately remove the check worktree/branch. With no patch,
existing `create` behavior is unchanged; an explicitly empty patch is valid. Application
conflicts throw `TridentError('conflict', …)` with project-relative conflict paths in the
message or `detail`, and clean the check artifacts. The original worktree stays untouched.
Existing `applyPatch`, `applyToProject` and acceptance snapshot application keep their behavior.

`rebuildInPlace` requires durable intent, ordinary revise quiescence and blocked task
dispatch. At the unchanged `info.path`, run `git checkout -f -B trident/<taskId> <baseRef>`,
`git clean -fd` (never `-x`), `git apply --3way` with the saved patch, then the idempotent
setup with the usual environment plus `env`. Ignored setup artifacts remain; no worktree
is moved or backed up. Return the same path/name/branch with `baseRef` set to opts.baseRef;
the supervisor persists the record separately. Repeating the entire operation with the same
base and patch is safe after partial checkout/application/setup; do not regenerate the patch
from partially rebuilt files. Git operations have timeouts, setup uses setupTimeoutMs, all
accept the supplied AbortSignal and are drained during manager disposal. On failure preserve
the saved patch and intent for supervisor forward recovery; never attempt rollback.
`withTargetLock` is keyed by canonical worktree path across tasks; it is not a security or
filesystem lock against external writers. Before target apply the supervisor rechecks the
fingerprint and fails on change. `applyToProject(target, patch)` applies to either target kind with the same
non-abortable apply guarantee. Snapshot, verification and cleanup processes all take
signals/timeouts and are included in manager disposal.

Git runs as `git -C <dir> …` through `execFile`, never a shell, each call with a timeout and
the caller's signal. The supervisor names a task's worktree after the task id, the
acceptance check's after the task id plus `-verify`, and the rebase feasibility check's
with `-rebase`. A leftover of the same name not owned by a record or journal — the
directory still there, or the branch still checked out from a crashed run — is removed
before `create` adds a new one, and the branch is created with `-B`. Nothing outside
`<project>/.trident/worktrees/` is ever removed. Setup commands run in their own process
group with the environment of §6.4 plus `env`, and `setupTimeoutMs` (default 120 s) each;
`dispose()` kills and awaits them with `process-tree.ts`. `scripts/worktree-setup.mjs` is
the overlay of §6.4, cache directories included, and exits non-zero, saying which package
resolved where, when its final check fails.

---

## `sandbox-policy.ts`

```ts
/** Absolute credential and agent-state paths denied to both gate commands and Antigravity. */
export function sandboxDeniedDirectories(home?: string): string[]
```

Defaults to `os.homedir()`. Each call returns a fresh list in the order given in §6.6.

## `gate.ts` (T75)

```ts
import type { GateFinding, GateResult, GateSpec } from '@trident/protocol'

export type GateRunOptions = {
  /** Absolute worktree path; commands run here and rules read files from here. */
  worktree: string
  spec: GateSpec
  changedFiles: readonly string[]
  /** The task's `files`. */
  allowedFiles: readonly string[]
  /** Directory for the full command logs. */
  logDir: string
  /** Log names are `<logPrefix>-<commandId>.log`. */
  logPrefix: string
  /**
   * Turns a command's argv into the argv that runs it sandboxed. Defaults to
   * `codexSandboxArgv`; tests pass their own.
   */
  sandbox?: (argv: readonly string[]) => string[]
  signal?: AbortSignal
}

/** Runs every check of §6.6. A failing check is a finding, never a throw; aborting throws `cancelled`. */
export function runGate(opts: GateRunOptions): Promise<GateResult>

/** Selects the trident_gate profile and restores the allowlisted environment before argv (§6.6). */
export function codexSandboxArgv(argv: readonly string[]): string[]

/** Re-exported from `glob.ts`. */
export { matchGlob } from './glob.js'
export function checkProtected(changed: readonly string[], protectedFiles: readonly string[], allowed: readonly string[]): GateFinding[]
export function checkScope(changed: readonly string[], allowed: readonly string[]): GateFinding[]
export function checkRules(files: readonly { path: string; text: string }[], spec: GateSpec): GateFinding[]
/** Findings for one finished command: parsed errors, or the output tail when none parse. */
export function commandFindings(commandId: string, output: string, exitCode: number | null, timedOut: boolean, errorPattern?: string): GateFinding[]
```

The default launcher prepares a private `CODEX_HOME` containing the `trident_gate`
profile for each command and removes it when the process finishes or is cancelled.
`codexSandboxArgv` builds the argv for that profile. All gate spawns use the environment
allowlist in §6.6, including custom sandbox wrappers and `sandbox: false` commands.

Rules skip deleted and binary files. Command output is captured whole into the log file;
`outputTail` is its last 40 lines, at most 8 KiB. A command runs sandboxed unless it sets
`sandbox: false`; when the sandbox cannot be started (`codex` missing) that command is an
error finding saying so, never an unsandboxed run. Commands stop after the first command
with an `error` finding: skipped commands do not appear in `commands`, only as one `warn`
finding each.

---

## Session access (T76a)

`adapter.ts`:

```ts
/** What a stored session needs to be picked up again after a restart. */
export type SessionResume = { access: SessionAccess; hubTools: boolean; leadTaskId: string | null; resumeId: string | null }
```

`AgentAdapter.createSession` honours `opts.access` / `opts.hubTools`, and
`resumeSession(externalId, cwd, resume?: SessionResume)` re-applies them and continues from
`resumeId` when the runtime needs one.

- **Codex**: `codexExecArgs` takes `access?`, `hubTools?`, `leadTaskId?` and
  `registeredMcpServers?`. `read-only` replaces `--sandbox workspace-write` with
  `--sandbox read-only`. Because MCP server subprocesses run outside Codex's local sandbox,
  every restricted turn (`access === 'read-only'`, `hubTools === false`, or `leadTaskId`)
  probes `codex mcp list --json` once (30 s timeout, `mcpProbeTimeoutMs` override) in the
  turn runtime to obtain `registeredMcpServers` while keeping `codexExecArgs` pure and free
  of processes. A direct caller building a restricted turn must pass the list: omitting it
  throws `not_supported`, while `[]` means the probe confirmed no servers (a lead still needs
  an enabled `trident` in it). `codexExecArgs` adds `-c mcp_servers.<name>.enabled=false` among the global
  flags before `exec` for every listed server except `trident`: `trident` is disabled only
  when `hubTools === false`, kept when `access === 'read-only'` and `hubTools` is not
  `false`, and kept with lead env and tool-approval overrides when `leadTaskId` is set.
  Measured: Codex refuses to start ("failed to load bootstrap configuration") when that key
  names an unregistered server, so only servers returned by the probe are disabled. Any
  non-`trident` server whose name is not a TOML bare key (`^[A-Za-z0-9_-]+$`) throws
  `TridentError('not_supported', …)` asking the user to rename it, and any probe failure
  (timeout, non-zero exit, invalid or malformed JSON) fails closed with `not_supported`
  before spawning `codex exec`. Ordinary (unrestricted) turns do not probe and add no
  `mcp_servers.*` flags. When
  `thread.started` gives it the thread id, the adapter emits
  `{ kind: 'session.updated', patch: { resumeId: threadId } }`. `resumeSession` takes the
  thread id from `resume.resumeId` — **not** from `externalId`, which is only its local key;
  confusing the two is the bug that keeps every Codex session from before a restart from
  continuing. For a session stored before `resume_id` existed, the registry recovers the id
  from the session's own `log` event `Codex thread started: <id>`; with neither, the next
  turn starts a new thread, which is honest — the old one cannot be found.
- **ACP**: `read-only` is `not_supported`. `hubTools: false` is accepted for dsh: the
  fingerprint check in `dsh-sandbox.ts` already refuses to start dsh when its `acp` profile has
  any user-layer change, so no Trident bridge can be registered there — the adapter only has
  to refuse (`bad_request`) an `mcpServers` entry named `trident` in the same request. For
  Claude Code it is `not_supported`: it also loads project and user MCP settings, which the
  adapter cannot switch off. ACP resumes by `externalId`; `resumeId` stays null.
- **Mock**: accepts both options and remembers them, so tests can assert on them.

`opts.leadTaskId` (architecture §6.12) is persisted at create, defaults to null on old
sessions, and is passed through registry resume to every adapter:

```ts
/** Options rebuilt for every Codex turn, including resumed threads. */
export type CodexTurnOptions = {
  threadId: string | null
  cwd: string
  model: string | null
  effort?: string | null
  text: string
  access?: SessionAccess
  hubTools?: boolean
  leadTaskId?: string | null
  registeredMcpServers?: readonly string[]
}
export function codexExecArgs(turn: CodexTurnOptions): string[]
```

Codex adds `-c mcp_servers.trident.env.TRIDENT_LEAD_TASK="<id>"` and the seven lead tool
`approval_mode="approve"` overrides before `exec`, while disabling every other server in
`registeredMcpServers`. **codex-cli 0.162.1 measured:** the nested key merges with the
registered env, retaining TRIDENT_CALLER and TRIDENT_URL. A lead requires the single
`codex mcp list --json` probe to prove that `trident` is registered and enabled without
`disabled_reason` (`codexExecArgs` also throws `not_supported` when `'trident'` is absent
from `registeredMcpServers`); absent, disabled or failed/ambiguous probe throws before any
model call (`agent_error` on the task). `leadTaskId` with `hubTools: false` is `bad_request`.

ACP constructs exactly one restricted `trident` mcpServers entry and reapplies it for both
new/resumed sessions. It must prove user/project same-name registrations are disabled or
replaced; duplicates or inability to guarantee this throw `not_supported` before a turn.
If resume cannot reapply the restriction, open a fresh compliant session with full context,
or fail; never continue an unrestricted resumed session. Mock remembers all session options.
Lead MCP summaries use `subtaskCounts: { total, final }`; only TaskDetail uses the
`subtasks` array. The MCP bridge checks the parent for status/report/diff/decide, forces assign/list parent,
and refuses attempts to override it (architecture §6.12).

`session-store.ts` adds `access TEXT NOT NULL DEFAULT 'workspace-write'`,
`hub_tools INTEGER NOT NULL DEFAULT 1`, `lead_task_id TEXT` and `resume_id TEXT` to
`sessions` using ALTER TABLE for existing databases, and returns all four on every record.
`registry.ts` passes create options through, stores the lead id from those options, and
passes `{ access, hubTools, leadTaskId, resumeId }` to `resumeSession`. Only resumeId from
an adapter's `session.updated` patch changes stored identity; no event may change lead scope.

---

## `task-prompts.ts` (T76b)

```ts
import type { GateResult, OrgView, ProjectTaskSettings, QuotaHold, ReviewVerdict, TaskAction, TaskAttentionReason, TaskDetail, TaskRecord, TaskStatus, WorkerReport } from '@trident/protocol'

/** Context for parent constraints, lead tools and a cycle's completed rebuild. */
export type TaskPromptContext = {
  parent: { brief: string; notes: readonly string[] } | null
  leadOrg?: OrgView
  /** Only the next revise turn after a committed rebuild. */
  rebase?: { oldBaseRef: string; newBaseRef: string }
}
/** A decision or integration problem the lead must resolve. */
export type LeadResumeContext = {
  subtasks: readonly TaskDetail[]
  pendingAccepts: NonNullable<TaskRecord['acceptIntents']>
  conflicts: NonNullable<TaskRecord['integrationConflicts']>
  allowedActions: readonly { taskId: string; actions: readonly TaskAction[] }[]
}
export function workerPrompt(task: TaskRecord, settings: ProjectTaskSettings, context?: TaskPromptContext): string
/** Complete lead context, safe for a new session as well as an existing one. */
export function resumePrompt(task: TaskRecord, settings: ProjectTaskSettings, resume: LeadResumeContext, context?: TaskPromptContext): string
export function repairPrompt(task: TaskRecord, gate: GateResult, context?: TaskPromptContext): string
export function reworkPrompt(task: TaskRecord, verdict: ReviewVerdict, context?: TaskPromptContext): string
/**
 * `diff` is given when the turn goes to a new session that has to be told where the work stands.
 * That session never saw the worker prompt, so it gets the whole of it, built from `settings`.
 */
export function revisePrompt(task: TaskRecord, settings: ProjectTaskSettings, note: string | null, diff: string | null, context?: TaskPromptContext): string
/**
 * `gate` is the gate result the change just passed, so the reviewer is not left asking for proof
 * of a build and tests that already ran. `notes` are the decision-maker's revise notes, oldest
 * first: they amend the brief, and a later note wins where they conflict.
 */
export function reviewPrompt(task: TaskRecord, settings: ProjectTaskSettings, diff: string, report: WorkerReport | null, gate: GateResult | null, notes: readonly string[], peer?: ReviewVerdict | null, context?: TaskPromptContext): string
/** Asks a continuing reviewer to format its verdict as JSON with any parent constraints. */
export function reviewRetryPrompt(context?: TaskPromptContext): string
/** Never throws; without a JSON block the report is `structured: false`. */
export function parseWorkerReport(message: string): WorkerReport
/** null unless the last JSON block has a valid `verdict`. */
export function parseReviewVerdict(message: string): ReviewVerdict | null
/** The Markdown report the CEO reads (`GET /api/tasks/:id/report`). */
export function renderTaskReport(detail: TaskDetail, diffStat: string | null, quotaHold?: QuotaHold | null): string
/** Chinese names of the statuses and attention reasons, shared by the report and (copied) the web board. */
export const TASK_STATUS_LABELS: Record<TaskStatus, string>
export const ATTENTION_REASON_LABELS: Record<TaskAttentionReason, string>
```

Every child prompt carries the latest parent brief/revise notes as upper-level constraints,
including repair/rework/revise and fresh sessions; notes are oldest first and later wins.
`revisePrompt` uses `context.rebase` to include architecture §6.7's Chinese rebuild notice,
old/new commits and instruction to reread files, for existing and fresh worker sessions.
The supervisor reconstructs it from the committed journal matching this cycle on restart.
HEAD-equality decisions record 「无需重建」 and supply no rebuild context. Historical rebuilds do
not trigger the notice on later ordinary revisions. With no context field prompts behave
as before; this helper performs no store or filesystem reads.
A lead prompt requires self-contained briefs with goal, inputs/dependencies, explicit paths,
acceptance criteria and prohibitions, without deterministic schema validation. `resumePrompt`
includes summaries, verdicts, attention, allowed actions and integration conflicts, and
states any recorded accept remains pending until quiescent drain. Formats are §6.7. The parsers read the last fenced block tagged `json`, or else the last
fenced block that parses as a JSON object, or else, with every fenced block removed, the text
from a `{` to the last `}`: each `{` is tried in order, at most 64 of them, and the first span
that parses as a JSON object wins. The last rule catches a bare JSON reply, with or without
words around it, even when those words contain a brace. Missing optional fields get their empty values;
an issue with a missing or unknown severity counts as `major`, erring towards another look.
The report states status and attention first, then the spend line of architecture §6.11
(plus its advice from cycle 3 on), then the timeline, the latest gate findings
(errors first, at most 30), the latest review, the worker's report and the diff stat, and
ends with the decisions available from the current status. Text an agent wrote never shapes
the report: a timeline summary is folded onto one line, and any other agent-written text that
runs past one line continues in a fenced block, as gate findings already do.

For queued work blocked by its executor's quota hold, the caller supplies the effective
hold and the report starts with 「等待 <agent> 额度，预计 <纽约时间，带日期> 恢复」.
Use `America/New_York` with a date and daylight-saving-aware time. Combine the hold with
the schedule's next eligible start when both apply (architecture §6.9); this helper
performs no store reads. For `quota_wait`, its first line is
「等额度：<agent> 预计 <纽约时间，带日期> 恢复后自动续跑（第 n 次等待）」;
the agent is the saved worker/peer/final executor and n is `quotaResume.waits`.
The caller supplies the effective recovery/start time after combining the hold and
schedule; this report never suggests that capacity is guaranteed then. `TASK_STATUS_LABELS`
maps `quota_wait` to「等额度」in both core and the Web copy. Non-quota-waiting tasks
without a hold retain their existing first line. Stopped fallback tasks show the exact
wait/balance attention messages of §6.9 and remain
`needs_attention` / `budget`; a note-less revise after quota recovery is a retry.

For quota continuation, regenerate the worker prompt from current steps/context using
the saved purpose: `first` uses `workerPrompt`, `repair` uses `repairPrompt`, `rework`
uses `reworkPrompt`, `revise` uses `revisePrompt`, and lead `resume` uses `resumePrompt`.
Keep the original worker session under the existing unusable-session fallback. Review
continuation uses a fresh session and full `reviewPrompt` for the saved stage, with peer
approval for final review; a bare verdict-retry prompt is insufficient in a new session.
The prompt helpers perform no quota scheduling, counter changes or store reads.

Chinese wording: 负责人 is whoever directs and decides on the task (§6.2). The agent doing the
work is 执行者 (worker in prompts and section titles), alongside 审查者 for the reviewer; 负责人
never names it. The prompts, the report, the MCP tool texts and the board all keep to this.

---

## `task-supervisor.ts` (T76; budgets T79)

```ts
import type { AgentId, GateResult, OrgView, QuotaHold, QuotaUsage, TaskCreateRequest, TaskDecisionRequest, TaskDetail, TaskRecord, TaskWaitResult } from '@trident/protocol'
import type { EventBus } from './event-bus.js'
import type { GateRunOptions } from './gate.js'
import type { Logger } from './logger.js'
import type { Hub } from './registry.js'
import type { TaskListFilter, TaskStore } from './task-store.js'
import type { WorktreeManager } from './worktree.js'

export type TaskSupervisorOptions = {
  hub: Hub
  tasks: TaskStore
  worktrees: WorktreeManager
  bus: EventBus
  logger: Logger
  /** Defaults to `runGate`; tests inject their own. */
  gate?: (opts: GateRunOptions) => Promise<GateResult>
  /** Optional synchronous local desktop queue adapter. */
  decisionNotices?: {
    ledger(project: string, since: number): DecisionNoticeLedger | null
    send(notice: DecisionNotice): undefined
  }
  now?: () => number
  /** Defaults to `setTimeout`; tests inject their own to fire the schedule timer at once. */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void }
}

/** Runs tasks end to end and answers the task routes. `caller` is the raw caller header, null for the owner. */
export interface TaskSupervisor {
  org(project: string, caller: string | null): Promise<OrgView>
  /** Readable by every caller, including guests. */
  quotaHolds(agentId?: AgentId): QuotaHold[]
  /** Lists cached provider snapshots, optionally performing a throttled refresh. */
  quotaUsage(agentId?: AgentId, refresh?: boolean, signal?: AbortSignal): Promise<QuotaUsage[]>
  /** Authorises against the hub chart's directing rules before clearing a member hold. */
  clearQuotaHold(agentId: AgentId, caller: string | null, signal?: AbortSignal, model?: string | null): Promise<void>
  assign(req: TaskCreateRequest, caller: string | null, signal?: AbortSignal): Promise<TaskRecord>
  decide(taskId: string, req: TaskDecisionRequest, caller: string | null, signal?: AbortSignal): Promise<TaskRecord>
  get(taskId: string): TaskDetail
  list(filter?: TaskListFilter): TaskRecord[]
  wait(taskId: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<TaskWaitResult>
  diff(taskId: string, signal?: AbortSignal): Promise<string>
  report(taskId: string, signal?: AbortSignal): Promise<string>
  /** Reconciles restart state per §6.3, preserving quota waits, then starts the queue; called once by `createCore`. */
  start(): void
  /** Re-arm the single scheduler timer when duty configuration changes. */
  rescanDecisionNotices?(): void
  beginDispose(): void
  dispose(): Promise<void>
}

export function createTaskSupervisor(opts: TaskSupervisorOptions): TaskSupervisor
```

`assign` validates architecture §6.3 before storing anything, normalizes defaults, allocates
`enqueueSeq` and commits checks/insertion atomically. Child paths are explicit and inside
the parent's scope, the parent is implementing and not ending, and the lifetime child count
is below maxSubtasks. It returns queued immediately; a child without snapshotRef cannot
start. At lead quiescence, drain intents, create one shared immutable batch snapshot and
publish refs for all unsnapshotted queued children in one store transaction.

Scheduling follows architecture §6.3: global agent capacities across projects, worker and
reviewer turns counted, assignee reservations through reviewing, own review reusing its
reservation. A reviewer may borrow only its own agent's idle reservations, never another
agent's. If the owning task needs a turn during borrowing, it waits for that review to end,
then retains its original head-of-queue position and enqueue sequence; it is not requeued.
The minimum declared cap across the valid orgs of projects with an unfinished task governs
each agent (1 when none declares it); dormant projects, whose tasks are all final, do not count.
`tokensPerDay` is combined the same way. Reservations are
allocated before async dispatch. Review readiness allocates a durable sequence in a
store-owned dispatch queue; task start/resume and review readiness share FIFO ordering; revise and newly resume-ready allocate fresh sequences. Changes rescan all
eligible tasks, not only the task that emitted an event. Schedule holds use one timer for
the earliest eligible nextStart; capacity-blocked work wakes on slot release, not busy polling.
Report schedule-only held start/resume tasks with executor and next eligible time in UTC/local time.

Provider quota holds follow architecture §6.9 and are shared by all projects/tasks for
the `(agentId, model)` key, with model null for every non-antigravity kind.
Antigravity alone scopes holds to its independent model quotas. `OrgView.quotaHolds?: QuotaHold[]` is optional because the MCP bridge may
connect to an older hub that does not implement this field. Omission means no holds.
A hub implementing quota holds always includes the field in `org`, using `[]` when
there are no holds.
Do not dispatch start/resume to a held executor; queued work stays queued, like
`schedule.avoid`. Incorporate expiry and schedule eligibility into the existing single
scheduler timer, with other eligible agents free to proceed. Pass the effective hold
to the report for its Chinese first-line wait notice and New York recovery date/time.

`runTurn` checks the executing member plus the explicitly supplied worker/reviewer model
against account and matching model holds before any tree-turn/token reservation,
including every worker and both reviewer stages, verdict retries and recovered final
review. If the task is implementing/reviewing and the effective hold is `wait` with
`until - now <= (limits.maxQuotaWaitMs ?? 21600000)` and next consecutive waits < 3,
send `quota_wait`, saving its original purpose/stage and releasing assignee/reviewer
capacity. Otherwise use the existing `budget_exhausted` fallback to `needs_attention` /
`budget` with §6.9's phase-one wait/balance message. A precheck refusal started/reserved
nothing and refunds nothing. For a recognised error in an already dispatched turn,
first persist/extend the hold from `quotaHoldForFailure`, then apply the same eligibility
rules against the merged hold. Balance, excessive remaining wait, or a next count of 3
requires a decision. The next count is `(quotaResume?.waits ?? 0) + 1`, independent of
member `strikes`; only the first two consecutive waits are automatic. Unrecognised
errors retain `agent_error`.

A quota-failed turn does not consume another repair/review round; quota entry/continuation
does not change cycle or attempt, and retries replay the same attempt/round. If it started,
keep `usage.turns` and reported tokens, but add 1 exactly once to existing `turnAllowance`
so the turn fuse does not charge it, including decision-fallback quota failures. Legacy
absent allowances stay absent. Never refund dispatched treeTurns. Persist context, quota
transition and allowance accounting atomically; precheck refusals need none of these refunds.

`quota_wait` holds no assignee or reviewer capacity. Resume readiness requires no effective
hold for the executor and `nextStart(schedule)` allowing dispatch; the executor is the
assignee, the effective peer reviewer (including `reviewFallback`), or the saved final
reviewer according to the saved stage. An available peer fallback need not wait for the
original reviewer's hold to expire. Allocate a fresh enqueueSeq
on becoming ready and use the existing FIFO shared with starts and lead resumes. Capacity
blocking retains this readiness entry; readiness loss removes it as in §6.3. Reserve
ordinary assignee and executing-reviewer capacity atomically before `quota_resume`, then
restore saved status/stage without adding an attempt/round. Regenerate the saved-purpose
worker prompt from current steps and reuse its session (normal unusable-session fallback
applies); always open a fresh review session for review continuation. One resumed turn
successfully completed without quota failure resets `quotaResume.waits` to 0. Daily budgets, the task
fuse and the lifetime tree cap still apply to continuation; waiting is no budget override.

Every 15 minutes while a Codex wait hold exists, read the latest rollout rate-limit
snapshot without a model call. A snapshot newer than setAt with no exhausted window
clears the hold and logs recovery; missing/stale/malformed data or bounded-read failure
does not. Except for Antigravity model holds below, other agents and balance holds permit retry only after expiry or authorised
manual clearance. `clearQuotaHold` applies §6.2's directing rule using the hub chart;
unauthorised callers get existing `forbidden`. Omitted model clears all member holds;
explicit null clears only the account and a string selects one normalized model. Publish `quota.update` after committed
set/extension/clear, including `model`, with hold null for clearance of that exact key; it is not an events-table record. Rescan
dispatch readiness and re-arm the one scheduler timer after changes. Expiry, early Codex
recovery and authorised `clearQuotaHold` (including REST/MCP calls) all trigger quota
continuation checks, never automatically revising a task stopped in `needs_attention`.
Startup restores persisted holds/history and `quota_wait` contexts before dispatch;
quota waits remain unchanged, neither interrupted nor stopped, and resume through FIFO
when eligible. Disposal cancels pending recovery checks and wakeups without converting
quota waits to decisions. Existing quiescence/quarantine rules still govern safe dispatch.
`wait()` and MCP `trident_task_status` with wait=true do not return early for `quota_wait`
because it needs no decision; only a decision/final status, timeout or abort ends the wait.
Task listing accepts the quota_wait filter and MCP summaries return this raw status.
Cancel remains available and `stopped` can request a decision; accept/revise/reject
source states are unchanged.

Each agent turn (one dispatched prompt, not each underlying LLM call) atomically reserves
root maxTreeTurns (default 64, lifetime across all
descendants/revisions) and member daily budget before dispatch, including reviewer verdict
retry and restart recovery. Unknown future token use cannot be a strict token ceiling:
serialize each token-limited member's calls with a durable remaining-allowance reservation,
reconcile reported consumption on completion, and do not permit concurrent overbooking.
No consumption usage means no token ceiling, but the tree turn cap still applies. Exhaustion
puts the affected task in needs_attention / budget. The root's resolved maxTreeTurns is
frozen at creation; no retry/revise or later org edit changes it or resets root treeTurns.
The only recovery from tree-turn exhaustion is rejecting the root and creating a new task. Count every
reserved/dispatched call even on failure/cancellation; release only reservations proven
never dispatched. Startup treats ambiguous dispatches as spent.

The per-task turn fuse (architecture §6.9) is checked in that same transaction, before the
tree turn is reserved: `turnAllowance` present and `usage.turns >= turnAllowance` refuses the
turn with `budget_exhausted` (so the task stops with `budget`) and releases any token
reservation made for it. `assign` stores `turnAllowance` = the resolved `maxTaskTurns`. The
revise transaction — ordinary, rebase commit and the HEAD-equality no-op alike — raises it to
`usage.turns + limits.maxTaskTurns` when `usage.turns >= turnAllowance`, and leaves it
otherwise. `usage.turns` keeps counting started turns as before; a turn's `cached` figures, when
any usage event of that turn carried one, add to `usage.cachedTokens` (created at 0 on the first
such turn) in the same update that adds its tokens and turn.

Every task transition is serialized and stored/published as task.update/task.step.
A parent coordinator serializes parent/child readiness, batch publication, deferred decisions
and termination; acquire parent coordination before target-tree locks and never invert that
order. A model turn does not hold either lock across its lifetime (its own MCP calls need
the coordinator). Quiescence is an explicit coordinator-owned state: no next lead turn or
gate may start while snapshots or deferred mutations are draining. Non-final children send
a quiescent lead to waiting. When all settled, intents drained and conflicts resolved or
reported, allocate resume readiness; all final with no conflict goes directly to gating.
Waiting-to-gate also waits for the scheduler to reacquire assignee reservation, without
a model turn. Both waiting entry and every child/intent completion rescan readiness. Gate's subtasks
finding (`source: 'rule'`, `id: 'subtasks'`) is synthesized by the hub, not an entry in
gate.rules; it is a defensive assertion, not ordinary repair-based orchestration.

`decide` checks canDecide and serializes decisions per child and parent coordinator. A child
accept creates a durable acceptIntents entry and a running decision step, returns its current
record without waiting for parent quiescence, and reports the pending intent. Identical
retries reuse it; conflicting child decisions are refused until drain. All callers, including
owner/CEO, follow this rule, even apply:false. Drain while lead is quiescent, serially under
its target lock; success finalizes the child, failure leaves it awaiting_acceptance and
records integrationConflicts for resume. Other child lifecycle decisions also pass through
the coordinator and stop/drain affected processes before workspace changes. An ending
parent refuses new assignments/resume/accepts.

Root accept and deferred child application follow architecture §6.8 under a lock keyed by
canonical target path. Snapshot the full current target, including dirty/untracked content,
include dirty patch-touched paths in that baseline (dirtyFiles is not an acceptance veto),
verify the integrated tree when changed,
and recheck fingerprint immediately before applying. Use createFromSnapshot with patch so
setup and the gate see the complete integrated tree; scope/rules use incoming patch paths.
Hold the lock through application and durable bookkeeping. Record patch, source/expected
fingerprints and decision phase in a durable journal before apply; startup retries an exact
before tree, completes bookkeeping for an exact after tree, and holds anything ambiguous
as conflict for manual resolution. Such a held journal closes only through §6.8's two exits,
`accept` with `apply: false` or `reject`/`cancel`: neither touches the target tree, both save
the journal's patch verbatim as final.patch and drop the journal in the transaction that
writes the final status. Never blindly apply twice. Main-tree external writers
remain outside this lock; fingerprint checks cannot eliminate a concurrent external write.
Final patch is saved before normal worktree/ref cleanup.

`decide` keeps its signature and accepts `TaskDecisionRequest.rebase?: boolean`.
Only solo roots support true: lead and child revise requests with true return `not_supported`,
regardless of child completion; true on another action is `bad_request`. Omitted/false
preserves ordinary behavior. Authority/status checks remain; both revise statuses allow
rebase and `needs_attention` requires no note. Quarantine, unproven quiescence or missing
worktree/baseRef is `conflict`. Reconcile unfinished accept journals first under the existing
rules; unresolved application is `conflict`.
Follow architecture §6.8: block task dispatch, stop/drain as for revise, save `diff` with
final.patch semantics, preflight protected files and pin newBaseRef. Equal bases perform
ordinary revise with 「无需重建」. Otherwise trial `create` with patch and setup: [], then
`remove`; conflicts list files and leave the original task/worktree/base unchanged. Persist
intent only after the trial succeeds and is removed; then call `rebuildInPlace`. No parent
coordinator, additional fingerprint proof or HEAD recheck is needed for this solo-root path.
In one transaction commit baseRef, revise transition/counters/fresh queue sequence, decision
step and committed journal; publish and release dispatch afterward. No extra gate runs here.
Startup loads each intent's saved patch, verifies patchHash, repeats rebuildInPlace at the
recorded newBaseRef and commits the recorded nextCycle before dispatch. Never choose a newer
HEAD or recapture a patch during replay. If rebuild/replay fails, atomically mark the journal
failed and task needs_attention / interrupted via rebase_failed, keep the patch and report
diagnostics for manual handling without advancing cycle. Committed journals are not replayed;
failed journals are not automatically retried. Reconstruct the next revise prompt's rebase
context only from the committed journal matching that cycle. Shutdown and task finalization
must let an in-flight rebuild roll forward through its journal before removing its worktree.

Thinking effort (architecture §6.1, §6.5): `parseOrg` accepts `efforts` with only the keys
`simple`, `core` and `review`, each a non-empty string, and reports anything else as a problem.
`assign` stores `effort = req.effort ?? member.efforts?.[tier] ?? null` on the record next to
`model`, and every worker session (created, reopened or resumed) gets `effort: task.effort`.
Reviewer sessions of either stage get the reviewer member's `efforts?.review ?? null`; a task's
`effort` never applies to them. The report and the MCP task summary show `effort` beside `model`.
Records stored before this have no `effort` and run with the agent's default, as before.

Gate runs are serialized hub-wide (architecture §6.6): the supervisor holds one FIFO gate
mutex, acquired around every `gate(...)` call — task gates and acceptance-verification gates —
and released in `finally`. Waiting for it honours the run's AbortSignal (cancel and dispose
leave the queue without running the gate), is not a stall, and starts no command timeout.
Each running task/turn, gate and verification owns an AbortController; model abandonment
calls hub.cancel and waits at most 30 s for turn.end **and writing-process quiescence**.
If that cannot be proved, quarantine the workspace, stop with interrupted, and perform no
snapshot/apply/removal until the processes are confirmed gone. Quarantine is recoverable. On
startup and before an authorized decision on a quarantined task, obtain a fresh, bounded proof
of worktree quiescence. Success clears quarantine and its persisted isolation message and
releases the retained capacity lease, without automatically resuming the task; the requested
decision then follows ordinary status and acceptance-journal rules. An unsuccessful,
unavailable, aborted or timed-out proof retains quarantine and the lease; decisions fail with
conflict identifying the blocking PID and path, or the inspection failure. `createCore` wires
`quiescence.ts` (`proveQuiescence`: one `lsof -F0pfn` snapshot plus `ps -ww` command lines,
matched against the worktree's raw and canonical prefixes); absence of a prover never
establishes quiescence. `beginDispose` refuses new
assignments/decisions/dispatch, cancels scheduled wakeups and initiates cancellation of all
running turns/gates/verification, not just one active task. `decide` caller cancellation
only ends its wait: persisted deferred intents and started decisions continue safely.
An application already started is non-abortable; dispose drains its apply/bookkeeping.
Dispose waits for all cancellation drains, parent coordinators, decisions, snapshots and
cleanup; close WorktreeManager and stores only after the supervisor drains.

Reject/cancel of a lead durably records ending first, blocks tree dispatch and new decisions,
drains already-started decisions, cancels queued intents, stops and drains all affected
processes, finalizes/cleans non-final children, then saves/removes/finalizes the parent.
Startup completes these idempotent cascades first, then recovers decision journals and
published batch refs before reconcile; any in-flight rebuild must roll forward through its
journal before saving final patches or removing worktrees, including during cascade recovery.
Keep all refs/worktrees still owned by unfinished records or journals. Only then apply the
single restart policy of architecture §6.3:
a non-ending task in `reviewing` at stage `final` remains in that state and resumes in a fresh final session;
all other active tasks stop with interrupted; waiting leads remain waiting and
quota_wait tasks retain their durable continuation context for automatic FIFO recovery. Failure to
prove process quiescence overrides final-review recovery and quarantines that workspace. Close orphan
running steps, rebuild capacity/readiness/budgets, rescan waiting parents and only then
start scheduler dispatch. A parent stopped with needs_attention is never auto-resumed by
child settlement. Pending child accepts under an interrupted parent may drain only after
quiescence; parent recovery remains an explicit revise. Reports expose intents/conflicts,
ending progress and cumulative tree turns, so the owner can resolve held recovery.

### Two-stage task review

Org validation accepts `finalReviewedBy` only alongside `reviewedBy`;
both must name active hub members. Project review disabled or request `review: false`
sets both task reviewers to null. A passed gate starts `reviewStage: 'peer'` and increments
`reviewRound`. Peer approval with `finalReviewer` advances to `final` without incrementing
the round; final approval (or peer approval without a final reviewer) awaits acceptance.
Either stage may request rework; the next gate starts peer again. Leaving reviewing clears
the live `reviewStage`; entering quota_wait first saves it in `quotaResume` and restores
it on quota_resume, with a fresh review session in the same round. Final-stage records resume after restart in a fresh final-review session;
other active records retain the interruption policy. Graceful shutdown first cancels and
drains the final turn and closes its session, then preserves `reviewing` at stage `final` for
startup recovery instead of applying `stopped`. The cancelled final step remains in the
timeline; recovery opens a fresh final session with the recorded peer approval.

`reviewPrompt` defaults `peer` to null for peer review. Final review receives the peer
verdict, summary and issues in a collision-safe fence as untrusted material, with explicit
independent-judgment and instruction-injection guidance. Task reports list both stages
and their reviewers. JSON task storage defaults absent `finalReviewer` and `reviewStage`
to null, and absent review-step `stage` to peer; no database migration is needed.


## Antigravity usage snapshots

`AgentAdapter.readQuotaUsage?(signal?: AbortSignal): Promise<QuotaUsage | null>` is
optional; only Antigravity implements it. It runs `/usage` outside the sandbox with
hub HOME, a 30-second cap and cancellation; failures warn and return null. Only the
usage command_result is parsed. `checkedAt` is read-start time. The base catalog is
loaded, or refreshed when stale (architecture §2.3a), within the same deadline; a
failure before any successful catalog read leaves group models empty, and a failed
refresh keeps the previous catalog.

`antigravity-adapter.ts` exports the pure
`parseAntigravityQuotaUsage(stdout: string, agentId: AgentId, checkedAt: number, models: ModelOption[] | null): QuotaUsage | null`.
It validates groups/buckets and delegates catalog matching to the pure `agents.ts`
`quotaUsageModels(group: { name: string; description: string }, models: ModelOption[] | null): string[]`.
Matching follows architecture §2.3a, with no guessed ids or fallback model invocation.

`TaskSupervisor.quotaUsage(agentId?, refresh?, signal?)` returns cached snapshots,
filtered by member; refresh shares in-flight work and at most one actual attempt per
member per 60 seconds, including failed attempts. Reads start immediately while
accepting work and recur every 10 minutes through the scheduler timer, without blocking
other dispatch. Cache is memory-only. Disposal cancels and drains reads. Failures retain
cache but never reapply old observations as fresh evidence. Architecture §6.9 governs
usage wait holds (`source: 'usage'`, `taskId: ''`) and early clearance of any source's
model hold using a strictly newer snapshot. Empty/all-disabled groups and account
holds never prove recovery. Mutations use existing merge/clear paths and quota.update.
