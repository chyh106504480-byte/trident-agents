# Trident — architecture

Trident is a **local control plane** that connects multiple coding-agent runtimes,
normalises their event streams into one vocabulary, shows them in one web UI, and
organises them as a team in which no member can direct one ranked above it (§6). The org
chart holds Claude Code (CEO), Codex (director) and Antigravity (`agy`, engineer).
The `dsh` (DeepSeek) adapter stays registered but holds no seat, so no task can be assigned to it. The `glm` and `gemini` adapters bill a per-token API key and are off by default (§2.3b); even when an owner turns them on they hold no seat.

```
  Claude Code (CEO)                        browser · @trident/desktop
  external session                         (Electron; adopts or starts the hub)
        │ MCP stdio                                │ REST + WS
        ▼                                          ▼
  ┌──────────────┐  REST  ┌────────────────────────────────────────────────┐
  │ @trident/mcp │───────►│                @trident/server                 │
  │  trident_*   │        │    REST /api · WS /ws · static @trident/web    │
  └──────────────┘        │  ┌──────────────────────────────────────────┐  │
        ▲                 │  │              @trident/core               │  │
        │                 │  │ Registry · Bus · Store · Relay/Pipeline  │  │
        │                 │  │ Tasks: worktree → worker → gate → review │  │
        │                 │  │ Budgets · quota holds                    │  │
        │                 │  └─────┬───────────────┬───────────────┬────┘  │
        │                 └────────┼───────────────┼───────────────┼───────┘
        │                     AcpAdapter      CodexAdapter   AntigravityAdapter
        │                          │               │               │
        │                  claude-agent-acp  codex exec --json  agy -p --output-format
        │                          │               │            stream-json, one process
        │                          │               │            per turn, in codex sandbox
        │                     Claude Code        Codex             │
        │                    (hub sessions)        │          Antigravity
        └──────────────────────────────────────────┘
                  Codex's registered `trident` server
```

The MCP server is what makes the interconnect **bidirectional**: the hub drives the
agents through their native transports, and the CEO and Codex reach back into the hub (and
therefore into each other) through `@trident/mcp`. The CEO does so through the Claude Code
plugin (§9), and Codex through the `trident` server that `scripts/install-mcp.mjs`
registers, where that server is enabled. A task's worker gets no hub tools (§6.5); a lead's
worker keeps a restricted set (§6.12). Antigravity has no MCP bridge back; the hub only
drives it.

---

## Packages

| package | purpose |
|---|---|
| `@trident/protocol` | Wire types, unified event vocabulary, `TridentError`, zod-free runtime validators |
| `@trident/core` | Adapters, agent registry, event bus, session store, relay/pipeline runner |
| `@trident/server` | HTTP REST + WebSocket + static hosting of the web UI |
| `@trident/mcp` | MCP stdio server exposing the hub's operations as tools |
| `@trident/desktop` | Electron app: adopts the hub on the standard port or starts one, and shows the web UI in a window |
| `@trident/web` | React + Vite UI (the Studio) |

Build order is exactly that order. Nothing depends on `@trident/web` at build time; the
server serves its built files at run time.

---

## 1. `@trident/protocol`

Pure types + tiny runtime helpers. **No dependencies at all.**

### Agent identity

```ts
export type AgentId = string                      // 'dsh' | 'claude' | 'codex' | custom
export type AgentKind = 'dsh' | 'claude' | 'codex' | 'gemini' | 'antigravity'
export type TransportKind = 'acp' | 'codex-exec' | 'antigravity-exec'

export type AgentDescriptor = {
  id: AgentId
  kind: AgentKind
  label: string
  /** Defaults to false. */
  acceptsImages?: boolean
  transport: TransportKind
  /** shell command + args used to start the backing process */
  command: string
  args: string[]
  env?: Record<string, string>
  /**
   * What the agent can do to files in the session's working directory, worded
   * from its actual runtime configuration. The runtimes differ: dsh edits without
   * asking (workspace-write, pinned — danger-full-access is lowered to it), Claude
   * Code asks before every write, Codex edits without asking inside a
   * workspace-write sandbox with no network. Shown where a working directory is
   * chosen.
   */
  fileAccess?: string
  /** false when the binary is missing or not logged in */
  enabled: boolean
}

export type AgentHealth = {
  id: AgentId
  installed: boolean
  version: string | null
  authenticated: boolean | null   // null = unknown / not determinable
  detail: string
  checkedAt: number
}
```

### Sessions

```ts
export type SessionStatus = 'idle' | 'running' | 'error' | 'closed'

export type SessionRecord = {
  id: string                 // trident id, `ses_<12 hex>`
  agentId: AgentId
  externalId: string | null  // ACP sessionId / codex thread id
  cwd: string
  title: string
  status: SessionStatus
  model: string | null
  createdAt: number
  updatedAt: number
  lastStopReason: string | null
  error: string | null
  tags: string[]
}
```

**Opener tag.** The hub, not the caller, records who opened a session: one `opened-by:owner`
tag when the request came from the owner (no caller header), or `opened-by:<agentId>` when an
agent asked through its MCP bridge. `POST /api/sessions`, and relays, broadcasts and pipeline
runs that open a new session, add it (a relay into an existing session leaves that session's
opener alone); any `opened-by:` tag a request supplies is dropped first, and `PATCH` keeps the
recorded one whatever tags it is given, so a caller cannot claim another opener through tags.
The opener is only as good as the caller identity: a bearer request without a caller header is
the owner (§6.2). The tag is outside the caller's allowance of 20 tags of up to 40 characters. Task sessions are tagged `task:<id>` instead and carry no opener. Sessions stored
before this tag existed have none. The Studio roster lists only `opened-by:owner` sessions under
each employee and folds the employee's other visible sessions into a collapsed 「其他会话」 list;
task and archived sessions stay out of the roster as before. Because the
`session.created` event has no tags field, the hub follows it at once with a `session.updated`
whose patch is the new session's tags whenever there are any.

**Working directory rule.** `hub.createSession` checks `cwd` before the adapter is started
or told anything (`assertSafeWorkingDirectory` in `@trident/core/workspace-guard`), and the
session records — and the agent is given — the canonical path. The check runs again every
time a session's agent is about to be used — each turn and each model change, for live and
stored sessions alike: a recorded path that now resolves anywhere else was swapped for a
link after the session opened, and is refused. A refused
directory is a `bad_request` whose message says why, for a person in the UI or an agent
calling through MCP. After resolving symlinks and letter case, it refuses:

- a relative path, a path that does not exist, or a file;
- the home directory or anything containing it (`/`, `/Users`), and a whole `Desktop`,
  `Documents`, `Downloads`, `Movies`, `Music`, `Pictures` or `Public` folder — a project
  inside one is fine;
- system locations (`/System`, `/Library`, `/Applications`, `/usr`, `/bin`, `/sbin`,
  `/opt`, `/etc`, …) and credential or agent-configuration folders under home (`.ssh`,
  `.gnupg`, `.aws`, `.config`, `.local`, `.codex`, `.claude`, `.dsh`, `.trident`,
  `Library`, …), whether the directory is inside one or contains one;
- a disk mount point or one volume's root (`/Volumes`, `/Volumes/<disk>`, `/mnt`, `/media`);
- Trident's own data directory, anything inside it, and any folder that contains it.

This bounds scope; it is not isolation. What a turn may touch inside the directory is the
runtime's own sandbox's decision — except reads and writes an ACP agent asks the host to
perform (`fs/read_text_file`, `fs/write_text_file`), which run in Trident's own process,
outside every sandbox. Those go through `openInsideDirectory`: the session directory must
still resolve to the canonical path recorded for it; the requested path is resolved through
links, refused if a dangling link lies on the way, and must land inside; the file is opened
with `O_NOFOLLOW`, and must then be the file the path resolves to — same device and inode,
still inside — before a write truncates it. Files with more than one hard link are not
written. A well-timed swap can at most leave an empty file where a swapped link pointed; the
directory check itself still leaves a short window before the agent acts.

### The unified event vocabulary

Every adapter normalises into this. `seq` is monotonic **per session**, assigned by the
store, starting at 1.

```ts
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource_link'; name: string; uri: string }

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** Display/audit attribution; absent `from` means the owner or a legacy event. */
export type MessageFrom = {
  actor: TaskActor | 'hub'
  /** `task` is reserved for task prompts sent by the supervisor. */
  via: 'prompt' | 'relay' | 'broadcast' | 'task' | 'pipeline'
  /** Initiating session, present for relay. */
  sessionId?: string | null
}

export type TridentEvent =
  | { kind: 'session.created';  sessionId: string; agentId: AgentId; cwd: string; title: string }
  | { kind: 'session.updated';  sessionId: string; patch: Partial<SessionRecord> }
  | { kind: 'turn.start';       sessionId: string; promptId: string }
  | { kind: 'message.delta';    sessionId: string; role: 'assistant' | 'thought'; text: string }
  | { kind: 'message';          sessionId: string; role: 'user' | 'assistant' | 'thought'; content: ContentBlock[]; from?: MessageFrom }
  | { kind: 'tool.call';        sessionId: string; toolCallId: string; title: string; toolKind: string; status: ToolStatus; input?: unknown }
  | { kind: 'tool.update';      sessionId: string; toolCallId: string; status: ToolStatus; content?: ContentBlock[]; output?: unknown }
  | { kind: 'permission.request'; sessionId: string; requestId: string; toolCallId: string | null; title: string; options: PermissionOption[] }
  | { kind: 'permission.resolved'; sessionId: string; requestId: string; optionId: string | null; outcome: 'selected' | 'cancelled' }
  | { kind: 'usage';            sessionId: string; used: number | null; max: number | null; cached?: number }
  | { kind: 'turn.end';         sessionId: string; promptId: string; stopReason: string }
  | { kind: 'error';            sessionId: string | null; message: string; code?: string; quota?: { resetsAt: number | null; window: string | null; source: 'rollout' | 'rate_limit_meta' } }
  | { kind: 'log';              sessionId: string | null; agentId: AgentId | null; level: 'debug'|'info'|'warn'|'error'; text: string }
  | { kind: 'agent.health';     health: AgentHealth }
  | { kind: 'relay';            fromSessionId: string; toSessionId: string; summaryChars: number }
  | { kind: 'pipeline.update';  runId: string; patch: Record<string, unknown> }
  | { kind: 'turn.stall';       sessionId: string; promptId: string; idleMs: number; hint: string | null }
  | { kind: 'task.update';      taskId: string; task: TaskRecord }
  | { kind: 'task.step';        taskId: string; step: TaskStep }
  | { kind: 'quota.update';     agentId: AgentId; model: string | null; hold: QuotaHold | null }

export type StoredEvent = TridentEvent & { seq: number; ts: number }
```

`packages/protocol/src/types.ts` is the exact form of every type in this document; where
the two differ, the source wins. `turn.stall`, `task.update`, `task.step` and
`quota.update` are described in §6.

`message.from` optionally labels the sender for display and audit. Its absence means the
owner sent the message, or the event was stored before sender attribution existed.
`sessionId` is the initiating session (included for relay); `via: 'task'` is reserved for
task prompts sent by the supervisor. Pipeline steps always use
`{ actor: 'hub', via: 'pipeline' }`. Relay and broadcast omit `from` when their caller
context is absent or `by` is `'owner'`, preserving the current behaviour byte for byte.
The HTTP layer passes `from` or `by` only for `caller.kind === 'agent'`. This annotation
has the same trust level as the existing caller header; it is not proof of origin.

`usage.cached`, when present, is the part of `used` that was input read from the provider's
prompt cache. Only runtimes that report it set it — today the Codex adapter (§2.3).

`error.quota` is optional reset metadata from this turn's adapter, not an additional
error code or a generic rate-limit detector. `resetsAt` is epoch milliseconds or null;
`window` identifies the provider window or is null. Its sources are `rollout` (Codex,
§2.3) and `rate_limit_meta` (ACP, §2.2). Member holds use `QuotaHold` (§6.9).

`PermissionOption = { optionId: string; name: string; kind: 'allow_once'|'allow_always'|'reject_once'|'reject_always' }`

### Errors

```ts
export class TridentError extends Error {
  constructor(readonly code: TridentErrorCode, message: string, readonly detail?: unknown)
}
export type TridentErrorCode =
  | 'agent_unavailable' | 'session_not_found' | 'session_busy' | 'bad_request'
  | 'adapter_failed' | 'timeout' | 'cancelled' | 'internal'
```

---

## 2. `@trident/core`

### 2.1 `AgentAdapter`

```ts
export interface AgentAdapter {
  readonly id: AgentId
  readonly descriptor: AgentDescriptor
  /** Spawn/attach the backing process. Idempotent. */
  start(signal?: AbortSignal): Promise<void>
  stop(): Promise<void>
  health(): Promise<AgentHealth>
  createSession(opts: CreateSessionOptions): Promise<{ externalId: string; models?: ModelOption[]; efforts: EffortOption[]; effort: string | null }>
  resumeSession?(externalId: string, cwd: string): Promise<void>
  prompt(externalId: string, content: ContentBlock[], signal?: AbortSignal): Promise<{ stopReason: string }>
  cancel(externalId: string): Promise<void>
  closeSession(externalId: string): Promise<void>
  setModel?(externalId: string, model: string): Promise<void>
  /** Every adapter has it; one whose agent offers no choice (`efforts: []`) throws `not_supported`. */
  setEffort(externalId: string, effort: string): Promise<void>
  /** Adapter emits normalised events keyed by EXTERNAL id; the registry maps them. */
  on(listener: (e: AdapterEvent) => void): () => void
}
export type AdapterEvent = { externalId: string | null } & Omit<TridentEvent, 'sessionId'> & { sessionId?: never }
```

Adapters never know Trident session ids. `AgentRegistry` owns the
`externalId ⇄ sessionId` map and rewrites events before they reach the bus.

### 2.2 `AcpAdapter`

One long-lived child process per agent, speaking **ACP v1** (`@agentclientprotocol/sdk`,
version 1.4.0 — the same version `@deepseek-ai/dsh-acp` implements) over
newline-delimited JSON-RPC on stdin/stdout.

- `initialize` → capability negotiation, cache `agentCapabilities`.
- `session/new { cwd, mcpServers }` → `sessionId`.
- `session/prompt { sessionId, prompt: ContentBlock[] }` → `{ stopReason }`.
- `session/update` notifications → normalise:
  - `agent_message_chunk` → `message.delta` role `assistant`
  - `agent_thought_chunk` → `message.delta` role `thought`
  - `user_message_chunk` → `message` role `user`
  - `tool_call` → `tool.call`
  - `tool_call_update` → `tool.update`
  - `current_mode_update`, `available_commands_update`, `plan` → `log` (informational)
- `session/request_permission` (agent → client) → emit `permission.request` and await the
  answer from `PermissionBroker` (auto-answer policy configurable, default `allow_once`
  for read-only tool kinds and `ask` otherwise).
- `fs/read_text_file`, `fs/write_text_file` client methods: implement against the real FS,
  restricted to the session `cwd` subtree.
- `terminal/*`: not supported, respond with a JSON-RPC method-not-found error.

The adapter must survive an agent crash: on child exit it emits `error` + `agent.health`,
marks all its sessions `error`, and restarts lazily on the next call.

**DSH specifics.** `dsh --profile acp` — the `acp` profile must exist under
`$DSH_HOME/profiles/acp`; `scripts/setup-dsh.mjs` creates it. Stdout is protocol-only, so
anything DSH writes to stderr is surfaced as `log` events.

**Claude Code specifics.** `npx -y @agentclientprotocol/claude-agent-acp` (the successor of `@zed-industries/claude-code-acp`, which stopped at 0.16.2). It advertises `model`, `mode` and `effort` (category `thought_level`) as ACP config options, and emits `usage_update`. It reads Claude Code's
own credentials, so no extra auth is needed when `claude` is logged in.

Preserve `usage_update._meta["_claude/rateLimit"]` for each turn, including `status`,
`resetsAt` and `rateLimitType`; do not carry it over from an earlier turn or another
session. Each rate-limit update replaces the previous status for that turn, including
`allowed` and `allowed_warning`. A numeric `resetsAt < 1e12` is epoch seconds and is
multiplied by 1000; otherwise it is epoch milliseconds. At error emission, attach
`quota: { resetsAt, window: rateLimitType, source: 'rate_limit_meta' }` only when the
turn's latest rate-limit status is `rejected`, using its last rejected information and
null for unavailable reset/window values. Otherwise omit `quota`; an earlier rejection
must not survive a later allowed status as an error's quota signal. The presence of
`quota.source: 'rate_limit_meta'` therefore carries the latest-rejected predicate to
the recognition function without a separate status field or side channel. For the
sequence `rejected → allowed → error` with no whitelisted error text, recognition must
return no quota hold. Missing or malformed metadata must not prevent the ordinary
error from being reported and must not certify rejection. This does not make
context-occupancy usage updates into token consumption.

**dsh's sandbox is checked before every start.** Trident pins `DSH_PERMISSION_MODE` in
dsh's environment (`danger-full-access` becomes `workspace-write`, an unrecognised value
becomes `read-only`), and dsh accepts `DSH_*` variables only from its launch environment.
A profile's user layer is applied after the bundled layers, though, and could replace those
entries directly. So before each start of the dsh process, `verifyDshSandbox`
(`@trident/core/dsh-sandbox`, wired through `AcpAdapterOptions.verifyBeforeStart`) requires two
things of `dsh --profile acp`. Its `--dump-default-config` must have the SHA-256 fingerprint
Trident recorded when it checked that profile (`APPROVED_DSH_ACP_PROFILE_SHA256`, dsh
0.1.2-rc.1), and `--dump-config` must equal it, so the user layer changes nothing. The whole
profile is fingerprinted rather than selected entries: reviews kept finding ways past
entry-level checks — a look-alike expression, a second policy under another id, an id quoted
or followed by a comment — and each such check is a guess at how dsh composes its plugins.
Any change to what dsh ships keeps it from starting until the new profile has been checked
and its fingerprint recorded. `stop()` aborts a check still running, and nothing is spawned
once shutdown has begun.

The check and the start are separate runs of dsh, so a profile changed between them is not
seen. Only a process running as the user outside every sandbox can write there — the agents
Trident runs cannot, given the Codex sandbox, the working directory rule and the host file
checks above — and such a process could as well replace dsh itself, which no configuration
check defends against.

### 2.3 `CodexAdapter`

Codex has no ACP surface, so this adapter shells out per prompt:

- first prompt in a session:
  `codex <sandbox> exec --json --skip-git-repo-check -C <cwd> [-m <model>] -- <prompt>`
- later prompts:
  `codex <sandbox> exec resume <threadId> --json --skip-git-repo-check [-m <model>] -- <prompt>`.
  `exec resume` rejects `-C`, so every turn's process is spawned with its `cwd` set to the
  session directory — a resumed turn runs, and writes, wherever its process starts.
- the thread id is scraped from the `thread.started` / `session_configured` JSON event.

`<sandbox>` is `CODEX_SANDBOX_ARGS`, global flags that must come before `exec`:
`--sandbox workspace-write --ask-for-approval never -c sandbox_workspace_write.network_access=false -c sandbox_workspace_write.writable_roots=[]`.
A turn can write inside the session directory and the system temp directories; writes to
`.git` or anywhere else are denied and the network is off. Pinning the two `-c` keys keeps a
`~/.codex/config.toml` from reopening either. `danger-full-access` is never passed.

`codex exec --json` emits one JSON object per line. Map:

| codex event | trident event |
|---|---|
| `thread.started` / `session_configured` | store `externalId`, emit `session.created` |
| `item.started` with `item.type: 'reasoning'` | `message.delta` role `thought` |
| `item.completed` with `item.type: 'agent_message'` | `message` role `assistant` |
| `item.*` with `item.type: 'command_execution'` | `tool.call` / `tool.update` |
| `item.*` with `item.type: 'file_change'` | `tool.call` / `tool.update` |
| `turn.completed` | `usage` + `turn.end` |
| `turn.failed` / `error` | `error` |

**Usage is per turn.** On `turn.completed`, `codex exec --json` reports the thread's running
totals — `input_tokens` (which includes `cached_input_tokens`) and `output_tokens` — so on a
resumed thread they include every earlier turn. Adding them up per turn counted a thread
again on every resume. The adapter therefore emits `usage` with `used` = input + output minus
the same sum at the end of the thread's previous turn, and `cached` = cached input minus its
previous value, each floored at 0; `max` stays null. The previous totals are the last
`turn.completed` this adapter saw for the thread. When it has seen none — a resumed thread
after a hub restart — it reads, before spawning the turn, the last `token_count` event's
`total_token_usage` from the thread's rollout file:
`<codexHome>/sessions/**/rollout-*-<threadId>.jsonl`, or the same name under
`archived_sessions/`, including `.jsonl.zst` where the runtime can decompress zstd. A thread
this turn starts has previous totals 0. When neither source is available, or a running total
falls below the previous one (the runtime moved to a new thread), the turn's totals count
whole, and a missing source logs a `warn`. Reading the rollout file is bounded and never fails
a turn. Usage events stored before this rule hold running totals; the hub does not rewrite
them, and `scripts/efficiency-ledger.mjs` reports corrected history.

**Quota metadata.** On a usage-limit error matching §6.9's Codex whitelist, read the last
`rate_limits` snapshot in that thread's rollout. Identify windows by `window_minutes`,
never by their `primary`/`secondary` position: observed rollouts currently have only a
weekly window. For an exhausted window (`used_percent >= 100`), convert its `resets_at`
from epoch seconds to milliseconds and attach
`quota: { resetsAt, window, source: 'rollout' }` to the error; `window` is the string form
of `window_minutes`. If multiple windows are exhausted, recovery must wait for all of
them, using the latest reset. Unavailable values are null. Use bounded file discovery,
reads and decompression, honouring the turn's AbortSignal or a timeout; missing files,
unrecognised data and read failures never suppress or replace the original error. The
same bounded reader supports the model-free early-clear check of §6.9.

Unknown shapes must degrade to a `log` event, never throw. Codex's JSON schema drifts
between releases, so **parse defensively**: read `obj.type ?? obj.msg?.type`, and treat any
line that is not JSON as a `log`.

`cancel` sends `SIGINT` to the child. `codexctl.py` integration lives in the
`CodexCtlRunner` (see 2.6), not in this adapter.

### 2.3a `AntigravityAdapter`

The Antigravity CLI (`agy`, measured on 1.4.0) carries the owner's Google AI Pro subscription,
which Gemini CLI can no longer use. It has no ACP surface; like Codex it is driven **one
process per turn** (`transport: 'antigravity-exec'`, `kind: 'antigravity'`). The default
descriptor is id `agy`, label `Antigravity`, command `agy`, no args, `defaultModel: null`.

**Opt-in.** Google's Antigravity FAQ says consumer plans may not be driven by third-party
applications, so the descriptor's `enabled` is `antigravityEnabled()`: true only when the hub's
environment has `TRIDENT_ANTIGRAVITY=1`. While it is off the hub never starts the adapter or reads
its catalog, the supervisor reads no usage, and the native desktop transport (§10) refuses
Antigravity creation and delivery and probes Antigravity endpoints as `needs_setup`, all with
`ANTIGRAVITY_DISABLED_REMEDY`. The owner's opt-in survives a service install (§7).

**Every turn runs inside its own OS sandbox**, built by `packages/core/src/antigravity-sandbox.ts`
the way `gemini-sandbox.ts` builds Gemini's: a private `CODEX_HOME` holding two profiles, and
the turn spawned as

`codex sandbox -P <agy_worker|agy_reviewer> -C <cwd> -- /usr/bin/env -u CODEX_HOME agy -p <prompt> --output-format stream-json --dangerously-skip-permissions --disable-slash-commands [--model <m>] [--conversation <id>]`

with the process `cwd` set to the session directory. `--dangerously-skip-permissions` is
required, not a shortcut: in print mode agy auto-denies every tool that would need approval
and then ends the turn with **no output at all** (`result.denied_actions`), so a worker could
not edit and a reviewer could not run `git diff`. The OS sandbox is the boundary:

- both profiles extend `:read-only`, have network on (the model is remote), may write the
  session's state directory, and deny reads of the same sensitive list Gemini's does
  (`~/.trident`, `~/.ssh`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.dsh`, `~/.aws`,
  `~/.azure`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`,
  `~/Library/Keychains`, and the hub's private root), plus `.gemini` in the session directory
  and each of its ancestors;
- `agy_worker` (`access: 'workspace-write'`) may also write the session directory;
  `agy_reviewer` (`access: 'read-only'`) may not.
Measured: under the worker profile a turn read and wrote its workspace and ran a shell
command; reading a denied directory and writing `/tmp` failed. The guarantee is exactly the
listed paths: anything else on the machine stays readable, as it does for Codex. `agy`'s own `--sandbox` and
`--mode` are not used — neither restricts its native file tools.

**State and credentials.** Each session has a state directory —
`<project>/.trident/runs/<taskId>/agy/<sessionId>` for a task session (`task:<id>` tag, the
project found the way Gemini finds it), `<project>/.trident/runs/sessions/agy/<sessionId>`
otherwise — with `home/`, `tmp/` and `cache/` (mode 0700, no symbolic links on the path).
The child environment is only `PATH`, `HOME=<state>/home`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`,
`TMPDIR=<state>/tmp`, `XDG_CACHE_HOME=<state>/cache`, `CODEX_HOME` (removed again by `env -u`), `LANG` when set,
and the proxy variables of `PROXY_VARIABLES` without credentials in them. Nothing else from
the hub's environment passes, in particular no `GEMINI_API_KEY`, `GOOGLE_*` or ADC.

agy finds its login by `HOME`. The minimal login material is one file,
`.gemini/antigravity-cli/antigravity-oauth-token` under a home directory; copied alone to the
same relative path under the session `HOME`, agy signs in and refreshes it in place. From agy
1.5.11 the everyday login lives in the macOS keychain instead, which a sandboxed turn cannot
reach, and the sandbox is never given keychain access (any model-run command could then read
whatever `/usr/bin/security` can). So Trident keeps its **own** file login: the user runs agy
once with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~/.trident/agy-login`, and agy stores the
token as a file. Every agy process Trident starts (`agy models`, `/usage` and turns) gets
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` too (built by `antigravityEnv()`), so a refreshed token is
written back to the file without agy trying the keychain first. Without it, agy 1.5.16 tried the
keychain on each save: in the sandbox every try failed before agy fell back to the file, and the
system log showed keychain errors and SecurityAgent launches. The switch only reaches the processes
Trident starts; the hub's own environment and agy run by hand keep agy's default.
The source is the first non-empty regular file (judged by `lstat` alone, never opened
for the check) among `~/.trident/agy-login/.gemini/antigravity-cli/antigravity-oauth-token`
and `~/.gemini/antigravity-cli/antigravity-oauth-token` (agy before 1.5.11); the health probe
uses the same search, so it reports a login exactly when the copy finds a source by the same
metadata rules (a source the hub cannot open still fails the copy). agy offers no
supported way to inject a short-lived token (only API-key and ADC paths, which do not carry
the subscription), so before **every turn** the adapter copies the source there (mode 0600,
written to a temporary name and renamed) when the copy is missing, older than the source, or
was taken from a different source earlier in this sandbox's life (a refreshed copy is newer
than any source, so mtime alone would keep a stale account), or is empty. A sandbox rebuilt
after a hub restart copies once more, which is the same as a fresh session: refresh tokens are
not single-use, since many sessions already refresh their own copies of one source. The source must be a non-empty
regular file, checked with `lstat` (a symbolic link is refused), and the state directories are re-checked before each turn with the same
no-symbolic-link rule Gemini's use, because the model can write inside them. The hub reads the file only to copy it: its content never reaches a log, an event, an
error or an API response. A missing or empty host file fails the turn with `adapter_failed`
and the remedy below. *Accepted risk:* the copy sits inside a directory the model can read
and the network is on, so a prompt-injected turn could send that refresh token out. The
sandbox keeps every other credential unreadable.

Before **every turn** (agy reads its configuration at start-up, and the previous turn could
write in `HOME`) the hub, outside the sandbox, rewrites `<home>/.gemini/antigravity-cli/settings.json`
as exactly `{"useG1Credits": false}` — when the subscription quota runs out agy must stop,
not spend paid credits — and removes `<home>/.gemini/config` recursively without following
links: agy keeps MCP servers in `<home>/.gemini/config/mcp_config.json`, so the turn loads
none of the user's servers, plugins or skills, nor any a previous turn planted.
`hubTools: false` is therefore guaranteed by construction. `hubTools: true`
is accepted and simply provides no Trident tools in this version; a session with
`leadTaskId` throws `not_supported`.

Before spawning, the adapter probes (no model call, 10 s timeout, process group killed
afterwards) `codex sandbox … -- /usr/bin/true` and `codex sandbox … -- /usr/bin/env -u CODEX_HOME agy --version`.
Either failing fails the turn with `adapter_failed`; nothing ever falls back to an
unsandboxed launch, and a platform other than macOS throws `not_supported`. The version is
not pinned (agy updates itself), but it is logged at `info` once per adapter.

**Sessions.** The registry dispatches `transport: 'antigravity-exec'` to this adapter
explicitly (today every non-ACP transport falls to `CodexAdapter`). The sandbox needs the
Trident session id, `cwd`, `access`, `hubTools` and `tags` — the same record fields Gemini's
factory receives — and they come from the session record on create and on resume. `createSession` mints a local `externalId`, records
those fields and the model, and spawns nothing; it always returns a `models` array. The first turn prints
`{"event":"init","conversation_id":…}`; the adapter emits `session.updated { resumeId }` with
it at once and passes `--conversation <resumeId>` on every later turn (measured: a second
process recalled the first turn). `resumeSession` restores the same fields from the session
record, so a hub restart keeps the conversation, the access and the sandbox profile. Never
`--continue`. `setModel` and `setEffort` apply from the next turn.

**Models and efforts.** `agy models` (lines `<id>\t<label>`, run outside the sandbox with
the **host login HOME** and the file-store switch above, 30 s timeout: `~/.trident/agy-login` when the login search above picks
Trident's own file, otherwise the hub's own `HOME`, so the catalog and the quota below describe
the account turns run on) lists every model once per effort level, with the level
baked into the id: `claude-opus-5-5-high` is labelled `Claude Opus 5.5 (High)`. Trident
shows them the way it shows every other agent — a model and a separate effort.

The catalog is read when the adapter starts and again on the first use after the last
successful read is older than `catalogTtlMs` (adapter option, default one hour), because agy
updates itself and gains models while the hub keeps running. A use is a usage read, a new or
resumed session, or — only once a catalog has loaded — `setModel`/`setEffort`, which wait
for a stale or in-flight refresh before choosing. Only one read runs at a time.
A successful read replaces models, efforts and full ids together. A failed refresh keeps the
previous catalog and logs `warn`; a clean exit with no parseable model line counts as a
failure. A failure before any successful read gives no models,
logs `warn`, and is retried on the next use.

- An id whose label ends in ` (<Level>)` and whose id ends in `-<level>` (the label's word
  lower-cased, and one of the effort levels `low`, `medium`, `high`, `xhigh`, `max`) is
  split into a **base** (`claude-opus-5-5`) and a level. Ids that do not match keep their
  whole id as the base, their whole label as the name, and have no level: a label word that
  names a model is not an effort, so `gemini-pro-orchestrator-neon` labelled
  `Orchestrator (Neon)` is one base named `Orchestrator (Neon)`.
- `models` is one `ModelOption` per base, in the order the base first appears; `value` is the
  base and `name` the label without the ` (<Level>)` suffix (`Claude Opus 5.5`).
- `efforts` is one `EffortOption` per level seen, ordered `low`, `medium`, `high`, `xhigh`,
  `max`; `value` is the level, `name` its label word (`High`), and `models` the bases
  offered at that level. When the catalog is unavailable `models` and `efforts` are both
  `[]`.
- A session keeps a base model and an effort. The turn passes `--model <base>-<effort>` when
  the base offers that effort, `--model <base>` when the base has no levels, and otherwise the
  base's default effort: `high` if offered, else its highest offered level. No `--model` when
  the session has no model (agy's own default). `createSession` reports `effort` as the
  effort the first turn will use (null without a model).
- `setModel` accepts a base or a full catalog id; a full id (`gemini-3.8-flash-high`) sets
  both the base and the effort, so org files and sessions written before this split keep
  working. A value that is in neither form is passed through unchanged as a base with no
  level (the catalog may be stale; agy reports an unknown model itself).
- `setEffort` with a level the session's base does not offer throws `bad_request`; with no
  model chosen it is remembered and applied once a base offering it is chosen.

Org members of this kind name a base per tier in `models` and may name `efforts`
(`simple`/`core`/`review`) like any other member.

**Usage snapshots (no model call).** The optional adapter method
`readQuotaUsage(signal?: AbortSignal): Promise<QuotaUsage | null>` runs
`agy -p /usage --output-format stream-json --print-timeout 60s` outside the sandbox,
with the same host login HOME and restricted environment as `agy models`. The whole read
has a 30-second timeout and honours cancellation; parse failure, timeout or non-zero
exit returns null and logs one warn. Only the NDJSON `command_result` whose
`command.name === 'usage'` supplies data; never use the final `result` copy.
`QuotaUsage` in protocol carries `{ agentId, checkedAt, groups }`, with epoch-ms
`checkedAt` taken when the read starts (so a concurrent newer failure cannot be
cleared by an older observation). Each group has `name`, base-model `models` and
`buckets: { id, window, remainingFraction, resetsAt: number | null, disabled }[]`.
Fractions must be finite, missing resets become null, and missing disabled is false.
Malformed groups/buckets invalidate the read rather than imply recovery.

Resolve group models through the base catalog, in order: (a) exact display names in
`Models within this group: A, B` in the description; (b) an exact group-name/display-name
match; (c) display name `X (Y)` with Y not an effort level, if the group name ends
with the word Y (e.g. `Orchestrator (Argon)` belongs to `Gemini 4 Argon`). Unmatched
models belong to no group; an unavailable catalog yields empty model arrays. This
mapping is pure and does not hard-code provider model ids.

**Events.** `agy -p --output-format stream-json` writes one JSON object per line:

| agy line | trident event |
|---|---|
| `init` | `session.updated { resumeId: conversation_id }`; the model is logged |
| `step_update` with `step_type: 'agent_response'` and a `text_delta` | `message.delta` role `assistant` (chunks only, as the ACP adapters emit them; `promptAndWait` assembles the turn's text from them) |
| `step_update` with `step_type: 'tool'`, `state: 'ACTIVE'` | `tool.call`, id `<conversation_id>:<step_index>`, title `tool_name` plus its first path or command parameter, status `in_progress` |
| the same step `DONE` / `ERROR` | `tool.update` `completed` / `failed` |
| `result` with `status: 'SUCCESS'` | `usage` (`used` = `usage.total_tokens`, `cached` = `usage.cache_read_tokens`, `max` null) |
| `result` with non-empty `denied_actions` | additionally a `warn` `log` naming the actions; it does not fail the turn |
| `result` with any other status | `error` whose message is `result.error` (a string as-is, anything else JSON-encoded, cut to 500 characters), and the turn fails — even though agy exits 0 |
| no `result` before exit, or a non-zero exit | `error` with the last 20 stderr lines |

A sample turn, abridged:
`{"event":"init","conversation_id":"36bb…","init":{"model":"gemini-3.8-flash-low","cwd":"…","tools":[…],"permission_mode":"request-review"}}`,
`{"event":"step_update","step_update":{"conversation_id":"36bb…","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"P"}}`,
`{"event":"step_update","step_update":{…,"step_index":2,"state":"DONE","step_type":"tool","tool_name":"write_file","tool_info":{"name":"write_file","parameters":{"Path":"…"}}}}`,
`{"event":"result","result":{"conversation_id":"36bb…","status":"SUCCESS","response":"PONG\n","num_turns":1,"usage":{"input_tokens":6987,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":6989},"denied_actions":[]}}`.
`result.usage` covers this turn only (it is not a running total).

A `result` is only a candidate: the turn succeeds when it was `SUCCESS`, the process exited 0,
its output is drained and its process group is gone. Failures throw `TridentError`
`adapter_failed` with that message (the supervisor maps it to `agent_error`); §6.9's quota
recognition sees only that runtime error text, never tool output or stderr. Anything else, and any
line that is not JSON, becomes a `debug` `log`; nothing in the stream may throw.
`cancel`, a turn's `AbortSignal`, `closeSession` and `stop` abort a pending probe or copy
and send `SIGTERM` to the turn's process group, then `SIGKILL` after 5 s, and await the
group's exit (`process-tree.ts`). State directories follow the lifecycle of Gemini's.

**Health.** `installed` from `agy --version`; `authenticated` is null when that fails, and
otherwise true when the login search above finds a source (checked with `lstat`, never read),
false when it does not; a keychain-only login
deliberately counts as not logged in, and `agy models` is not asked (too slow for the probe,
and it uses the network). Remedies: install — `安装 Antigravity CLI（agy），确认
~/.local/bin/agy 在 PATH 上`; login — `ANTIGRAVITY_LOGIN_REMEDY`, which explains the keychain
and gives `mkdir -p -m 700 ~/.trident/agy-login && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~/.trident/agy-login agy`. `Eligibility check failed` is reported as an ordinary
`agent_error`, never as a quota signal.

### 2.3b API-key adapters are opt-in

`glm` and `gemini` bill a per-token API key (`~/.trident/glm.key`, `~/.trident/gemini.key`). Google's models on the owner's subscription run through `agy` (§2.3a) instead. `defaultDescriptors(repoRoot, env = process.env)` therefore includes `glm` only when `env.TRIDENT_GLM === '1'`, and `gemini` only when `env.TRIDENT_GEMINI_API === '1'`.

A descriptor that is not included is not registered at all:
- `GET /api/agents` and `GET /api/health` do not list it.
- The hub probes and refreshes nothing for it.
- Creating a session for it fails with `agent_unavailable`. So do prompting, resuming, or changing the model of a stored session that belongs to it. The error carries a Chinese remedy that names the variable; for `gemini` it also says to use `agy` for Google models.

Stored sessions and transcripts of such agents stay listed and readable, and the hub starts normally with them in the store.

### 2.4 `SessionStore`

`node:sqlite` (built into Node 22+) at `<dataDir>/trident.db`, `dataDir` defaults to
`$XDG_DATA_HOME/trident` or `~/.trident`.

Tables:
- `sessions(id TEXT PK, agent_id, external_id, cwd, title, status, model, created_at, updated_at, last_stop_reason, error, tags TEXT)`
- `events(session_id TEXT, seq INTEGER, ts INTEGER, kind TEXT, payload TEXT, PRIMARY KEY(session_id, seq))`
- `pipelines(id TEXT PK, name, spec TEXT, created_at)`
- `pipeline_runs(id TEXT PK, pipeline_id, status, vars TEXT, steps TEXT, started_at, ended_at)`

`appendEvent` assigns `seq` transactionally. `listEvents(sessionId, since?, limit?)` powers
both the UI's back-scroll and `trident_get_transcript`.

### 2.5 `EventBus`

In-process pub/sub, `subscribe(filter, cb) => unsubscribe`. Every event that reaches the
bus has already been stored. The WS layer and the MCP layer are both bus subscribers.

### 2.6 Orchestration

**Relay** — `relay({ fromSessionId, toAgentId, toSessionId?, instruction?, include })`:
collect the transcript slice from the source session (`include` selects
`last-assistant | last-turn | whole`), render it into a prompt with a short provenance
header, create/reuse a session on the target agent, prompt it, and emit a `relay` event.

**Pipeline** — a declarative multi-step run:

```jsonc
{
  "name": "plan-implement-review",
  "vars": ["task", "cwd"],
  "steps": [
    { "id": "plan",      "agent": "claude", "prompt": "Plan this task, do not write code:\n{{task}}" },
    { "id": "implement", "agent": "codex",  "prompt": "Implement this plan:\n{{steps.plan.output}}" },
    { "id": "review",    "agent": "dsh",    "prompt": "Review this diff for correctness:\n{{steps.implement.output}}" }
  ]
}
```

`{{...}}` resolves against `vars` and `steps.<id>.output` (the last assistant message of
that step). Steps run sequentially; a failed step aborts the run unless `continueOnError`.
Runs are persisted so the UI can replay them.

**Broadcast** — same prompt to N agents in parallel, results collected side by side.

### 2.7 `CodexCtlRunner`

Thin wrapper over the repo's own `codexctl.py`: `list`, `run <task> [--dry-run]`, `report`,
`gate --all`. Streams stdout as `log` events on a synthetic session so the UI can watch a
codexctl run live. Never invoked automatically — only from an explicit UI/MCP call.

---

## 3. `@trident/server`

Node `http` + `ws`. Binds `127.0.0.1:4317` by default (`TRIDENT_PORT`).

```
GET    /api/identity?nonce=<64 hex>     → { proof }   (the one unauthenticated /api/ route; see below)
GET    /api/ping                        → { ok: true, version, protocolVersion }   (authenticated like every other route; answers at once — it probes no agent)
GET    /api/health                      → { ok, version, cwdDefault, agents: AgentHealth[] }
GET    /api/agents                      → AgentRow[] where AgentRow = { descriptor: AgentDescriptor; health: AgentHealth | null; models: ModelOption[] | null; efforts: EffortOption[] | null }
POST   /api/agents/:id/probe            → AgentHealth
GET    /api/sessions?agent=&status=     → SessionRecord[]
POST   /api/sessions                    → { agentId, cwd, model?, effort?, title? } → SessionRecord
GET    /api/sessions/:id                → SessionRecord
PATCH  /api/sessions/:id                → { title } → SessionRecord   (rename; survives the first prompt)
GET    /api/sessions/:id/events?since=  → StoredEvent[]
POST   /api/sessions/:id/prompt         → { text, images?, wait?, timeoutMs? } → 202 { promptId } (200 with the reply when wait)
POST   /api/sessions/:id/cancel         → 204
POST   /api/sessions/:id/permission     → { requestId, optionId } → 204
POST   /api/sessions/:id/close          → 204   (stop work, keep the transcript)
DELETE /api/sessions/:id                → 204   (close, then forget it entirely)
POST   /api/relay                       → RelayResult
POST   /api/broadcast                   → { text, agentIds[], cwd, wait?, timeoutMs? } → BroadcastResult
GET    /api/pipelines                   → PipelineSpec[]
POST   /api/pipelines                   → PipelineSpec
POST   /api/pipelines/:id/run           → { vars } → { runId }
GET    /api/pipelines/runs/:runId       → PipelineRun
POST   /api/codexctl/:cmd               → { args[] } → { runId }
GET    /api/search?q=&agent=&limit=     → SearchHit[]
GET    /api/usage?agent=&since=         → UsageReport
GET    /api/sessions/:id/export?format= → text/markdown | application/json
GET    /api/org?project=                → OrgView                                   (§6.11)
GET    /api/tasks …                     → the task routes                           (§6.11)
*      /api/desktop/*                   → existing conversation routes and caller scopes (§10)
GET    /                                → the built web UI
WS     /ws                              → { type:'event', event: StoredEvent } stream
```

`/api/identity` lets a client prove that the server holds the hub token without sending
the token. The nonce must be exactly one `nonce` parameter of 64 lowercase hexadecimal
characters; anything else is a 400. `proof` is the lowercase hex
HMAC-SHA256 of `trident-identity-v1:<nonce>`, keyed with the hub token. The route passes
the same Host check and CORS rules as every `/api/` route. The desktop app uses it before it adopts whatever listens on the standard port:
1. It sends a fresh random nonce with no `authorization` header.
2. It compares the proof in constant time.
3. Only when the proof matches does it send `GET /api/ping` with the bearer token and check
   the reply's shape.

What each failure means:
- A wrong proof, a non-200 reply (including the 404 of a hub that predates the route), a
  redirect or a refused connection means "not our hub". The token is never sent.
- A timeout means "not confirmed yet". The app retries within its adoption budget instead
  of starting a second hub next to a slow one.

The hub accepts text, images, or both. The hub stores the same content it sends:
nonblank text first, then image blocks in attachment order. Session titles use text only.
Each image carries its declared MIME type (image/png, image/jpeg, image/webp or image/gif)
and raw base64 data. The hub accepts up to six images of up to 5 MB (5,000,000 bytes)
decoded each. Invalid input throws `bad_request` with the offending image number and
reason where applicable. An agent must declare `acceptsImages: true` to receive an
image, otherwise the hub throws `not_supported`.

The HTTP session prompt route takes optional `images` (an `ImageInput[]`) and passes
them, unfiltered, to `Hub.prompt` or `Hub.promptAndWait`; the hub alone validates them.
Only this route raises the body limit, to 44 MiB, enough for six base64 images plus
JSON overhead; every other route that reads a JSON body keeps the shared 4 MiB limit.
Invalid input answers 400, an agent that does not accept images 501, and an oversized
body 413 with a Chinese message and `Connection: close`. A client that pipelines
requests on one connection may lose an earlier pending response when an oversized
prompt is cut off; browsers and Node's HTTP client do not pipeline.

MCP `trident_prompt`, relay, broadcast, pipelines, task assignment and shared Claude
parked prompts accept text only. When Studio adds image attachments, it will report
“暂存只支持文字” if a draft with images is parked and keep its attachments.

Every `/api/` request may carry `X-Trident-Caller: <agentId>`; which calls a caller may
make is §6.2.

### Search, usage and export

```ts
/** One transcript match. `excerpt` is already trimmed for display. */
export type SearchHit = {
  sessionId: string
  agentId: AgentId
  title: string
  seq: number
  at: number
  role: 'user' | 'assistant' | 'thought' | 'tool' | 'system'
  excerpt: string
}

/** Token totals rolled up from `usage` events. Absent numbers are 0, never null. */
export type UsageReport = {
  since: number
  total: { used: number; turns: number }
  byAgent: { agentId: AgentId; used: number; turns: number; sessions: number }[]
}
```

`GET /api/search` matches case-insensitively against the text of stored `message` and
`message.delta` events plus session titles. `q` shorter than two characters is a
`bad_request`. `limit` defaults to 50 and is capped at 200.

`GET /api/usage` sums the `used` field of `usage` events. It reports what the agents
themselves reported and does not estimate anything it was not told. Codex events stored
before §2.3's per-turn rule hold running totals, so sums over those days overstate Codex.

`GET /api/sessions/:id/export` renders one transcript. `format=md` (default) produces
Markdown with a YAML front matter header; `format=json` returns the raw event array.

Auth: a random token minted at boot, written to `<dataDir>/token`, required as
`Authorization: Bearer <token>` **or** `?token=` on the WS upgrade. Loopback-only bind.
The UI receives the token by having it inlined into `index.html` at serve time, together with
the port and the OS login name (`owner`, empty when unavailable), which the roster shows as the
boss's name. Because `/` and the SPA fallback carry that bearer token in HTML, two request
boundaries protect it against cross-origin reads from other local servers and DNS rebinding:
every HTTP request (before CORS, `OPTIONS` or any route) and every WebSocket upgrade (before
checking the token) must present `Host` as `localhost`, an IPv4 loopback literal (`127.x.x.x`)
or `[::1]`, followed by `:<port>` (hostname case-insensitive, `<port>` from
`req.socket.localPort`; the port may be omitted only when it is 80, as browsers drop it). IP
literals are safe here because a rebinding page's `Host` is always the attacker's name. Otherwise
HTTP answers `421` `{"error":{"code":"bad_request","message":"host not allowed"}}` without
running any route and WS writes `HTTP/1.1 421 Misdirected Request` and destroys the socket;
and `Access-Control-Allow-*` headers (for `http://127.0.0.1:*` / `http://localhost:*` origins)
are set only on `/api/` paths — static files, `index.html`, the SPA fallback and non-`/api/`
`OPTIONS` preflights never carry CORS headers. The Vite dev server (`packages/web`) keeps the
same boundary: it sets `cors: false` and proxies exactly `^/api/` and `/ws` with
`changeOrigin`, because its own default CORS would let other localhost pages read the proxied
responses. Once listening, every boot also atomically
writes the checkout's absolute path to `<dataDir>/repo-root` for the Claude Code plugin (§9).

## 4. `@trident/mcp`

stdio MCP server (`@modelcontextprotocol/sdk`). Talks to the hub over its REST API using
the token from `<dataDir>/token`, so it works whether or not it shares a process.

Tools: `trident_status`, `trident_list_agents`, `trident_list_sessions`,
`trident_search`, `trident_new_session`, `trident_prompt` (with `wait` + `timeoutMs`), `trident_transcript`,
`trident_cancel`, `trident_close`, `trident_relay`, `trident_broadcast`,
`trident_run_pipeline`, `trident_pipeline_status`.

`trident_prompt` with `wait: true` blocks until `turn.end` and returns the assistant text —
this is the primitive that makes "Claude Code asks DSH a question" a single tool call.

Task tools for the CEO: `trident_org`, `trident_task_assign`, `trident_task_list`,
`trident_task_status`, `trident_task_report`, `trident_task_diff`, `trident_task_decide`
(§6.11). The bridge sends the `TRIDENT_CALLER` from its environment as
`X-Trident-Caller` on every request.

## 5. `@trident/web`

Vite + React 19 + TypeScript. No component library; hand-rolled CSS with CSS variables and
a dark/light theme. Layout:

- **Top bar** — hub status, three agent chips (installed/auth/version), global search.
- **Left rail** — sessions grouped by agent, with status dots; `+` per agent.
- **Centre** — transcript. Assistant text, collapsible thoughts, tool calls as cards with
  status pills, permission prompts as inline action rows. Composer at the bottom with a
  target-agent selector and a "relay to…" button.
- **Right rail** — tabs: *Pipelines* (spec editor + run history), *Broadcast* (one prompt,
  three answers side by side), *Events* (raw event log with filters).

State: one `useSyncExternalStore`-backed store fed by the WS stream, with REST used for
the initial snapshot and back-scroll.

---

## 6. Organisation and tasks

Trident's user is a coding agent leading a small team: Claude Code is the CEO, Codex the
code director, Antigravity the code engineer. Sections 1–5 connect the three; this
section makes them a hierarchy. Before it every agent held the same MCP tools and could
direct every other, and the chain of command existed only as a convention in the
coordinating agent's head.

The unit of delegated work is a **task**. The hub owns its whole life — an isolated
worktree, the worker's turns, the gate, the review — and the member who assigned it deals
with it again only when it needs a decision.

### 6.1 The org file

Each project carries `trident.org.json` at its root (`ORG_FILE`), typed as `OrgSpec`: the
chart (`members`) and how tasks run in this project (`project`). It lives in the
repository so it is versioned with the code it governs, and the gate protects it — no
worker can edit the rules it is judged by. This repository's own file is the reference; the
example below is its owner's copy, which enables agy (the public snapshot and new projects get
`publicOrg()` of it, §8).

```jsonc
{
  "version": 1,
  "members": [
    { "agentId": "claude", "role": "ceo",      "title": "CEO",       "reach": "external", "active": true },
    { "agentId": "codex",  "role": "director", "title": "代码总监",   "reach": "hub", "active": true,
      "reviewedBy": "agy", "reviewFallback": "codex",
      "models": { "simple": "gpt-6.2-sol", "core": "gpt-6.2-astra" },
      "efforts": { "simple": "medium", "core": "high", "review": "high" },
      "budget": { "tasksPerDay": 30 }, "concurrency": 10 },
    { "agentId": "agy",    "role": "engineer", "title": "代码工程师", "reach": "hub", "active": true,
      "reviewedBy": "codex",
      "models": { "simple": "gemini-4-hydrogen", "core": "gemini-4-carbon" },
      "efforts": { "simple": "high", "core": "high", "review": "high" },
      "budget": { "tasksPerDay": 40 }, "concurrency": 6 }
  ],
  "project": {
    "defaultAssignee": "agy", "review": true,
    "limits": { "maxRepairs": 2, "maxReviewRounds": 2, "turnTimeoutMs": 3000000, "stallMs": 420000 },
    "setup": [["node", "scripts/worktree-setup.mjs"]],
    "preamble": ["…"], "checklist": [{ "id": "A01", "text": "…" }],
    "gate": { "protectedFiles": ["…"], "include": ["…"], "rules": ["…"], "commands": ["…"] }
  }
}
```

Validation reports every problem at once, not just the first: `version` is 1; each
`agentId` is an agent the hub knows, appears once and is not `owner`; there is exactly one
`ceo` and it is `external`; `defaultAssignee`, every `reviewedBy` and every `finalReviewedBy` name an
active `hub` member, and a member with `finalReviewedBy` also has `reviewedBy`.
Optional `reviewFallback` names a known agent that is an active `hub` member, requires
`reviewedBy`, and must differ from `reviewedBy`. It is the assignee's backup for peer
review only, selected at review time under the conditions in §6.5;
it is not copied into `TaskRecord`. Limits
and timeouts are positive integers; `efforts` only has the keys `simple`, `core` and `review`, each a
non-empty string (which efforts exist is the agent's business, so the hub does not check the
value; one the runtime refuses fails that task's turn); `concurrency` is a positive integer (default 1),
`maxSubtasks` defaults to 8, `maxTreeTurns` to 64, `maxTaskTurns` to 6 and
`maxQuotaWaitMs` to 21600000 (6 hours). `maxQuotaWaitMs` is a positive integer, merged
like other limits: task-request override, then project value, then default; missing
values on old records use the same default. Every rule `pattern` and `errorPattern` compiles as a
JavaScript regular expression; every `setup` entry and `argv` is a non-empty array of
strings. A file with any problem is not used at all — tasks in that project are refused
with the whole list — because a half-applied chart is worse than none.

### 6.2 Callers and authority

The MCP bridge sends `X-Trident-Caller` (`CALLER_HEADER`) on **every** request: the id in
its `TRIDENT_CALLER` environment variable, or `unregistered` when that is unset. `npm run
mcp:install` writes the variable into each agent's registration and adds it to
registrations made before it existed. The hub resolves the header against a chart into a
`Caller`:

- no header → **owner**: the web UI, a script, the person at the machine. The owner may
  do everything. The bridge never sends a request without the header, so an agent whose
  registration lacks an identity is a guest, never the owner.
- a header naming a member of the chart → **agent**.
- any other header — `unregistered`, an agent without a seat, and `owner` itself, which is
  reserved and cannot be a member's `agentId` → **guest**, who may only read.

Ranks: `ceo` 3 > `director` 2 > `engineer` 1. **Directing** an agent is allowed for the
owner; for an agent directing itself; and for an agent directing an **active** member of
**lower** rank. An inactive member can be directed by the owner only; an agent without a
seat (the scripted `mock`, a custom agent) by the owner and the CEO only. Every route falls
in exactly one row:

| operation | routes | allowed for |
|---|---|---|
| read | every `GET`, `POST /api/agents/:id/probe` | everyone, guests included |
| make an agent work | `POST /api/sessions` (its agent), `POST /api/sessions/:id/prompt` (the session's agent), `POST /api/relay` (the target agent), `POST /api/broadcast` (every agent), `POST /api/pipelines/:id/run` (every step's agent) | whoever may direct each of those agents |
| manage a session | `POST /api/sessions/:id/cancel`, `/close`, `/model`, `/effort`, `PATCH` and `DELETE /api/sessions/:id` | whoever may direct the session's agent |
| clear a member quota hold | `DELETE /api/quota-holds/:agentId` | the owner or an agent who may direct that member under this section |
| answer a permission request | `POST /api/sessions/:id/permission` | the owner only: approving what a tool may do is the person's decision |
| define pipelines, run codexctl | `POST /api/pipelines`, `POST /api/codexctl/:cmd` and its cancel | the owner only |
| assign a task | `POST /api/tasks` | whoever may direct the assignee — which must be an active `hub` member even when the owner assigns, because the hub opens its sessions |
| decide on a task | `POST /api/tasks/:id/decision` | the owner; the task's creator; any agent ranked above the creator |

Work flows down. An engineer cannot put the director or the CEO to work, and a director
cannot put the CEO to work: the upward direction is how one delegated task turns into a
loop that spends everyone's quota. What travels up is a task in `needs_attention`, which
its assigner sees and decides on.

A task is governed by its project's file. Session-level calls, which belong to no project,
are governed by the hub's own `<repoRoot>/trident.org.json`; while that file is missing
they are not restricted beyond guests being read-only — the behaviour before
organisation existed. All of this is a guardrail against a model directing work it should
not. It is not a security boundary: whoever holds the bearer token and sends no header is
the owner.

### 6.3 Task lifecycle

`TaskStatus` moves only through this table; any other move is `invalid_transition`. The
table is one pure function in `@trident/core`, so every row is unit-tested without an agent.

| from | signal | to |
|---|---|---|
| `queued` | start | `preparing`; `implementing` (attempt 1) when the task already has a worktree |
| `preparing` | prepared | `implementing`, attempt 1 |
| `implementing` | worker done (solo, or lead with every sub-task final, intents drained and no integration conflict; otherwise wait) | `gating` |
| `implementing` | wait (a quiescent lead with non-final sub-tasks, §6.12) | `waiting` |
| `waiting` | worker done (deferred accepts drained, every sub-task final, no integration conflict, assignee reservation available) | `gating` |
| `waiting` | resume (every sub-task settled, decisions drained, and capacity available) | `implementing` (attempt +1, purpose `resume`) |
| `gating` | gate passed | `reviewing`, stage `peer` (review round +1); `awaiting_acceptance` when the task has no reviewer |
| `gating` | gate failed | `implementing` (repairs +1, attempt +1) while repairs < `maxRepairs`; otherwise `needs_attention` / `gate_exhausted` |
| `reviewing` | approved | stage `peer` with a `finalReviewer`: stays `reviewing`, stage `final` (review round unchanged); otherwise `awaiting_acceptance` |
| `reviewing` | changes requested (either stage) | `implementing` (attempt +1, repairs back to 0) while the review round < `maxReviewRounds`; otherwise `needs_attention` / `review_exhausted` |
| `implementing`, `reviewing` | quota_wait (eligible wait hold from a dispatched failure or runTurn precheck, §6.9) | `quota_wait`, saving `quotaResume` |
| `quota_wait` | quota_resume (executor recovered, schedule permits and capacity available) | `quotaResume.status`, restoring `reviewStage` for `reviewing`; same attempt, repairs and review round |
| `quota_wait` | stopped (reason) | `needs_attention` / reason |
| `queued`, `preparing`, `implementing`, `gating`, `reviewing`, `waiting` | stopped (reason) | `needs_attention` / reason |
| `awaiting_acceptance` | accept | `accepted` |
| `needs_attention` | bare revise after a reviewer agent error, timeout or stall, with a verified passing gate for the current patch | `reviewing` at the failed stage in a fresh session, cycle +1, review round 1 |
| `awaiting_acceptance`, `needs_attention` | other revise (including a note or `rebase: true`) | `queued`, cycle +1 |
| `awaiting_acceptance`, `needs_attention` | rebase failed after durable intent (§6.8) | `needs_attention` / `interrupted`, cycle unchanged |
| `awaiting_acceptance`, `needs_attention` | reject | `rejected` |
| every status that is not final | cancel | `cancelled` |

`attempt` counts worker turns in a cycle, `repairs` the gate failures fed back since the
last review, `reviewRound` the reviews in a cycle. A `revise` starts cycle n+1 with
`attempt` and `repairs` at 0. A review-only revise starts at review round 1 and keeps
the passing gate and any peer approval for that patch. Other revisions start at review
round 0. The next worker turn takes `attempt` to 1. Lifetime `maxSubtasks` and
`maxTreeTurns` still apply. Leaving `needs_attention` clears `attention`.
Rebase on revise (§6.8) starts that same next cycle only after a successful rebuild
(or the HEAD-equality no-op); a conflict or failed rebuild buys no new tries.
`quota_wait` (「等额度」) is a non-final, quiescent wait, not a decision or a settled
sub-task. Only `implementing` and `reviewing` can enter it. Its durable `quotaResume`
stores `{ status: 'implementing' | 'reviewing', reviewStage, purpose, waits }`:
implementing saves the original `ImplementPurpose` and a null review stage; reviewing
saves `peer`/`final` (legacy absence means `peer`) and a null purpose. The live
`reviewStage` is null while waiting and restored on `quota_resume`. `waits` counts
consecutive quota waits for this task, independently of the member hold's `strikes`;
retain it across continuation and restart, and reset it to 0 only when a resumed turn
successfully completes without a quota failure. Entry and continuation do not advance attempt,
repairs, reviewRound or cycle; the interrupted turn is retried in the same attempt/round.
Usage and turn-allowance accounting follow §6.9. `cancel` remains valid; `stopped` can
request a decision, while accept/revise/reject keep their existing source statuses.

Tasks run **in parallel, with capacity per agent across the whole hub**, not per
project. `concurrency` (default 1) caps simultaneous model turns, workers and reviewers
included. A task reserves one assignee slot from `start` through `preparing`,
`implementing`, `gating` and `reviewing`; it releases it on leaving those statuses.
`waiting` and `quota_wait` reserve none, including no reviewer slot while waiting.
A review by the assignee reuses that task's reservation, never
requests a second one. A review by another agent uses that reviewer's capacity. A review
may borrow only an idle reservation belonging to its own executing reviewer agent, never
another agent's reservation, and never for a new task. If the reservation's task needs a
turn while borrowed, it waits for this review turn to end, then resumes its original queue
position (at the head), without a new enqueue sequence or requeue. This preserves reservations without self-review
or cross-review deadlocks. Running turns always count against the executing agent's cap.
Conflicting project declarations of an agent's cap use the smallest value among the valid orgs
of projects that still have an unfinished task; a project whose tasks are all final no longer
constrains anyone, and an agent no such project declares gets 1. Lowering a cap does not kill
turns, but blocks dispatch until usage falls below it. Daily token ceilings follow the same rule.

A durable hub-wide monotonic `enqueueSeq` defines FIFO, with task id as tie-breaker.
Assignment and every `revise` allocate a fresh sequence; a waiting lead or quota-waiting task receives a new one
only when it becomes resume-ready, not on every scheduler scan. If it ceases to be ready,
its readiness entry is removed and a later readiness allocates a new sequence. Start and
resume (lead `resume` and `quota_resume` alike) share this queue; unavailable schedules or capacity do not block other agents.
Queued sub-tasks without a durable batch snapshot are ineligible. Only the scheduler sends
`start`/`resume`/`quota_resume`; the scheduler also reserves assignee capacity before a waiting lead
returns directly to gate. All capacity reservations happen atomically before dispatch. Different tasks have their
own worktrees; target-tree acceptance is serialized under §6.8.

**Restart policy.** First complete durable termination intents (§6.12) and reconcile
pending decisions before dispatch. A non-ending task in `reviewing` at stage `final` keeps that
state and resumes in a fresh final-review session with the recorded peer approval; every
other task left in `preparing`, `implementing`, `gating` or `reviewing` stops with
`interrupted`. Graceful shutdown uses the same policy after cancelling and draining turns.
A failure to prove process quiescence overrides automatic final-review recovery and
holds the workspace as interrupted until safe. A lead in `waiting` remains there; settled children and drained decisions are rescanned
before scheduling, so notifications lost during a crash cannot strand it.
A task in `quota_wait` persists unchanged across restart and graceful shutdown: it is
neither interrupted nor stopped for a decision. Restore its hold and `quotaResume`,
rebuild readiness, and continue through FIFO when recovery, schedule and capacity permit.
The existing quiescence/quarantine safety rules still apply before any dispatch.

**Abandoning a turn.** Waiting on a turn is not the turn: a timeout or an aborted wait
leaves the agent running. Every path that gives up on a turn — timeout, stall, cancel,
shutdown — calls `hub.cancel` on the session and waits, within a bound, for that turn's
`turn.end` and proves writing processes quiescent before its worktree is touched. If this cannot
be proved within 30 s, quarantine the worktree and mark interrupted; no snapshot, apply or
removal may run until those processes are confirmed gone. Quarantine is recoverable: on
startup and before an authorized decision on a quarantined task the hub tries a fresh, bounded
proof, and success clears the quarantine and its isolation message and releases the capacity
it held, without resuming the task. The proof inspects the machine's processes (their working
directories, open files and command lines) and fails closed: an error, a timeout or an
unavailable inspection never counts as quiescent, and production always wires such a prover.
A snapshot proves only what it observed; the worker sandbox bounding writes to the worktree is
what makes that enough. A task's transitions are applied one at a time.

**Task requests** are checked before anything is stored: `title` and `brief` are non-empty;
`files` is non-empty and every entry is a relative POSIX path or glob — not absolute, no
backslashes, no `.` or `..` segments, nothing under `.git/` or `.trident/`; limits in the
request, merged over the project's, are positive integers; the assignee is an active `hub`
member the caller may direct. `mode: 'lead'` needs an assignee with at least one active `hub`
member ranked below it and no `parentTaskId`. A `parentTaskId` must name a lead task of the
same project that is `implementing`, whose assignee is the caller, with fewer than
`maxSubtasks` sub-tasks so far; the assignee must rank below the caller — a lead does its own
part itself — and the sub-task is `solo` whatever the request says. The parent must not be ending.
Sub-task `files` accept explicit relative paths only (reject `*`, `?`, `[` and `]`), each
matched against the lead's scope at assign time; a protected path must be named exactly by
both. Checking the lifetime child count and inserting the child is one transaction.
New records normalize `mode` to `solo`, parent to null and limits to their defaults;
old records read the same defaults. New records also store `turnAllowance` equal to their
resolved `maxTaskTurns`; old records keep it absent and are never stopped by the turn fuse
(§6.9). Missing queue sequences are backfilled once, ordered
by `createdAt` then id, before dispatch.

### 6.4 Worktrees

Each task works in its own git worktree, `<project>/.trident/worktrees/<taskId>`, on branch
`trident/<taskId>`, created from the project's `HEAD`, which is recorded as `baseRef`.
`.trident/` is git-ignored; `<project>/.trident/runs/<taskId>/` holds the task's
artifacts — gate logs and the final patch.

Isolation is about writes and about the diff, not about reading. The worker cannot
disturb the main tree — its sandbox lets it write only inside the worktree — and nothing
uncommitted in the main tree leaks into its diff, so the diff against `baseRef` is exactly
what the worker did. It can still *read* anything its runtime's sandbox lets it read,
the main tree included; nothing here claims otherwise.

Before creating the worktree the hub refuses a project with **uncommitted changes to a
protected file** (`setup_failed`, naming the files). The worktree branches from `HEAD`, so a
contract edited but not committed would be invisible to the worker, which would build
against the old one — AGENTS.md's rule about committing contract files before dispatching
work, enforced.

A fresh worktree is a bare checkout. The `project.setup` commands run in it next, each as
argv without a shell, with `TRIDENT_PROJECT_ROOT`, `TRIDENT_WORKTREE` and `TRIDENT_TASK_ID`
in the environment; a non-zero exit is `setup_failed`. For this repository,
`scripts/worktree-setup.mjs` builds a `node_modules` overlay: every entry of the main
tree's `node_modules`, and of each `packages/*/node_modules`, is linked in, except the
workspace packages, which link to the worktree's own `packages/*`, and the cache
directories tools write into (`.vite`, `.cache`), which are created empty in the worktree —
linked, they would point outside the sandbox's writable root. Without the overlay,
`@trident/protocol` would resolve to the main tree's copy — the worktree sits inside the
main tree, so module resolution walks up into it — and the worker would be built and
tested against code it did not write. The script ends by checking that resolving each
workspace package from inside the worktree lands inside the worktree.

The ordinary worktree path branches at project HEAD; child batches and verification use
the snapshot path of §6.12/§6.8 and run setup after snapshot/patch materialization.
Revise with rebase uses a pinned project HEAD, without the main tree's uncommitted content,
and runs setup after applying the saved task patch (§6.8).

Creating a worktree is all or nothing: if anything after `git worktree add` fails, setup
included, the worktree and its branch are removed before the error is reported. A leftover
from a crashed hub — the task's directory still there, or its branch still checked out —
is removed before a new one is created, and when the hub starts it removes every worktree
under `.trident/worktrees/` that no unfinished task owns. Only paths under
`.trident/worktrees/` are ever removed.
Reconciliation recognizes `tsk_<12 hex>`, `tsk_<12 hex>-verify` and
`tsk_<12 hex>-rebase` as hub-owned names. The last is a disposable rebase feasibility
check, removed immediately after trial application; a crash can leave it for startup
cleanup. Recover decision journals before cleanup or dispatch, keeping worktrees/refs
owned by unfinished records or decisions. Other directory names are left alone and logged.

The hub never commits to a project's branches and never merges project branches: accepting a task applies its
patch to the project's working tree (§6.8), and committing is the owner's call, as for any
change. The hub may create private immutable snapshot commits for sub-task batches and acceptance
verification (§6.12 / §6.8); their refs are retained until no unfinished task or decision
needs them, then removed.
When a task reaches a final status, its diff is saved as `runs/<taskId>/final.patch`, then
the worktree and its branch are removed.

### 6.5 The sessions a task opens

- **Worker** — one session on the assignee for the whole task, `cwd` = the worktree,
  `access: 'workspace-write'`, `hubTools: false`, tags `task:<id>` and `worker`, titled
  `任务 · <task title>`, the model from the member's `models[tier]` unless the task names
  one, and the thinking effort from the member's `efforts[tier]` unless the task names one
  (`TaskRecord.effort` keeps what was chosen, so a resumed or reopened worker uses it again). Repairs, rework and revisions go to the same session, so the worker keeps its
  context, as codexctl's resumed thread did. If the session can no longer be used, the next
  turn opens a new one and gives it the brief and the current diff. A **lead**'s worker is the
  exception to `hubTools: false`: it keeps the bridge in lead mode (`leadTaskId`, §6.12).
- **Reviewer** — a fresh session every review round on the effective peer reviewer
  (the *peer* stage). Normally this is the saved `task.reviewer`. The scheduler
  substitutes the assignee member's `reviewFallback` from the current org
  when `task.reviewer` has an effective hold for its own `models[task.tier]`, the fallback
  is an active `hub` member, and the fallback has no effective hold for its own tier model.
  If the primary peer's session fails with `agent_error`, `turn_timeout` or `stalled`,
  the scheduler may dispatch that available fallback once per cycle, in the same round.
  The failed review step names both reviewers and the cause. If the replacement also
  fails, its failure follows the normal stop rules.
  Account holds count too, using §6.9's `effectiveHold(agentId, model)` semantics.
  Session agent, model, `efforts.review`, token checks, scheduler reviewer capacity,
  quota executor/model and quota continuation readiness all use this selection.
  Dispatch pins the selected peer in its capacity lease; opening the session uses that
  reserved member even if a hold expires/is cleared or the org changes during async reads.
  Each new dispatch selects again; the reserved member still undergoes normal validity,
  token-budget and turn-quota checks before work starts.
  Review steps record the actual agent and model; for quota substitutions their summaries retain
  「<original>额度挂起，改由 <fallback> 审查」, including in the task report.
  A running review that hits quota still enters `quota_wait` under the existing rules;
  readiness can immediately select the available fallback and open a fresh session in
  the same round and attempt. Quota accounting, refunds, persistence and the six-hour
  entry limit stay unchanged. Without an available fallback the existing wait applies.
  When the member also has `finalReviewedBy`, an approval there is followed
  by a second fresh session on that agent (the *final* stage), within the same review round: a
  round is one pass of the worker's change through all stages, so two stages do not use up two
  rounds. The final reviewer's prompt carries the peer reviewer's verdict, fenced as material to
  check, not instructions. A request for changes at either stage sends the task back to the worker
  with that reviewer's issues; the next round starts again at the peer stage. Every reviewer session is
  `access: 'read-only'`, `hubTools: false`, tagged `task:<id>` and `reviewer`, titled
  `审查 · <task title> · 第 n 轮` (the final stage adds ` · 终审`), with the model from the reviewer's
  own `models[tier]` and the effort from the reviewer's own `efforts.review` — a task's `effort`
  override never reaches its reviewers. Fresh,
  because a reviewer that remembers writing the code is not independent; read-only,
  because one that can change it is not a reviewer.

`hubTools: false` matters as much as the sandbox: a worker holding the Trident tools could
assign work of its own, and one task would grow into an unbounded tree. MCP server
subprocesses also run outside Codex's local sandbox, so any user-registered server left
enabled (`github`, `filesystem`, `fetch`, databases, `windows`, …) could bypass read-only
and no-network limits. On every restricted turn (`access: 'read-only'`, `hubTools: false`,
or `leadTaskId`), `CodexAdapter` runs one `codex mcp list --json` probe (30 s timeout) and
passes `-c mcp_servers.<name>.enabled=false` before `exec` for every registered server,
except `trident`: `trident` is kept with lead overrides on a `leadTaskId` turn (§6.12), kept
when `access: 'read-only'` and `hubTools` is not `false`, and disabled when
`hubTools: false`. Any server name that is not a TOML bare key (`^[A-Za-z0-9_-]+$`), or any
probe failure (timeout, non-zero exit, invalid JSON), fails closed with `not_supported`
before spawning the turn (stopping a task with `agent_error`), and `access: 'read-only'`
becomes `--sandbox read-only`. Ordinary (unrestricted) turns do not probe and pass no
`mcp_servers.*` overrides. An adapter that cannot guarantee an option throws `not_supported`,
and the task stops with `agent_error` rather than run unprotected. Both options are stored
on the session record and applied again when the session is resumed after a restart —
together with `resumeId`, the runtime's own id for resuming, which the Codex adapter reports
as soon as the first turn mints its thread id.

### 6.6 The gate

Runs in the worktree after every worker turn. The static checks (1–4) always run in full
so one round of feedback carries all of them; commands run in order and stop after the
first command that produces an `error` finding, recording a `warn` finding for each
skipped command:

1. **Changed files** — tracked changes against `baseRef` plus untracked files git does not
   ignore (`git add -N` first, as codexctl does). Nothing is excluded: the worktree holds
   only the worker's changes.
2. **Protected files** — a changed path matching `gate.protectedFiles` is an error, unless
   the task's `files` lists that exact path; a glob in `files` does not count.
3. **Scope** — a changed path that matches none of the task's `files` is an error.
4. **Rules** — each rule runs over the changed files that match `gate.include` and not its
   `exclude`, line by line, comments included: `@ts-ignore` and `TODO` only ever appear in
   comments.
5. **Commands** — each of `gate.commands` runs in the worktree within its timeout; on
   timeout the whole process group is killed. A non-zero exit is an error: each output
   line matching `errorPattern` becomes a finding with its file and line, and when none
   matches, the last 40 lines of output are the finding, so the worker always gets
   something it can act on. Commands run in order and stop after the first command with
   an `error` finding; later commands are skipped and each gets a `warn` finding. Full
   output goes to `runs/<taskId>/gate-c<cycle>-a<attempt>-<commandId>.log`.

   A build or test runs worker-written code, and a repair sends its output back to the
   worker. Every command therefore inherits only these hub environment variables when
   present: `PATH HOME USER LOGNAME SHELL TMPDIR LANG LC_ALL LC_CTYPE TERM`.
   A project can set additional variables in its command with `env NAME=value …`.

   Unless the command sets `sandbox: false`, the hub starts `codex sandbox -P trident_gate`
   in the worktree. The profile extends `:read-only`, disables networking, and grants
   writes to the canonical worktree, `:tmpdir` and `:slash_tmp`. Explicit read-only
   entries protect the worktree's `.git`, `.codex`, `.agents` and `.aws`. For a linked
   checkout they also protect the directory named by `gitdir:` and its shared Git
   directory named by `commondir`, including when either is in a writable temp root.
   Symlinked dependencies in the main checkout remain readable and governed by the
   permissions of the target. The profile denies reads and writes to these paths under the hub
   user's home, shared with the Antigravity sandbox:

   `.trident`, `.ssh`, `.codex`, `.claude`, `.gemini`, `.dsh`, `.aws`, `.azure`,
   `.gnupg`, `.kube`, `.docker`, `.config/gh`, `.config/gcloud`, `Library/Keychains`.

   Each sandboxed command gets a private Codex configuration under `~/.trident`
   (directory mode 0700, file mode 0600). The hub rejects a symlinked state directory
   and denies access to the canonical private configuration directory. The deny rules
   cover paths under the original and resolved home and the resolved credential directories.
   If two entries resolve to the same path, deny takes precedence over read, and read over write.
   Inside the sandbox, `/usr/bin/env -i`
   restores the allowlisted environment before executing the project argv, keeping
   the launcher's `CODEX_HOME` and any Codex-added variables out of the command.
   The hub removes the private directory after completion, startup failure, timeout,
   or cancellation. A sandbox startup failure fails the command.

   On macOS the real sandbox tests first check whether Seatbelt allows a second sandbox
   around `/usr/bin/true`. They report a skip with the reason when macOS denies nesting
   or access to the Codex executable. A missing Codex installation on an unrestricted
   host fails the test. The worker/reviewer directory probe also skips when none of its
   host directories are present and readable. The gate probe uses a temporary home and
   fictional credentials so it can run on a host with no credential directories.

For lead tasks, the hub additionally synthesizes the defensive finding
`source: 'rule'`, `id: 'subtasks'` described in §6.12; it does not correspond to an entry
in `gate.rules` and needs no additional GateFinding variant.

**One gate at a time.** Gate runs are the heavy part of a task: every one builds the whole
repository and runs the whole test suite. Several at once on one machine slowed process start-up
enough that timing-sensitive tests in each other's runs timed out, and tasks used up their
repairs on failures that were not theirs. So the hub runs gates one at a time, across all
projects, first come first served: a task's gate after a worker turn, and the gate of an
acceptance verification (§6.8). Worker and reviewer turns still run in parallel, within each
agent's `concurrency`. A task waiting for the gate stays `gating`; the wait counts against no
command's timeout and no stall timer, and cancelling or disposing while waiting gives up the
place in line without running anything.

`passed` means no finding of severity `error`. In globs, `**` spans any number of
directories including none, `*` stays within one path segment and `?` is one character;
paths are relative to the project root with `/` separators.

### 6.7 What workers and reviewers hand back

A worker's final message ends with a fenced `json` block, which becomes the step's
`WorkerReport`:

```json
{ "summary": "…", "filesChanged": ["…"],
  "checklist": [{ "id": "A01", "ok": true, "note": null }],
  "openIssues": ["…"] }
```

A missing or malformed block does not fail the task — the gate judges the work, not the
report — but the report is kept as `structured: false` with the raw message as its summary.

A reviewer's final message ends with:

```json
{ "verdict": "approve", "summary": "…",
  "issues": [{ "severity": "minor", "file": "packages/core/src/x.ts", "line": 12, "message": "…" }] }
```

`verdict` is `approve` or `request_changes`; `severity` is `blocker`, `major` or `minor`.
`request_changes` is for blocker and major issues; minor ones travel with an approval. A
review without a usable verdict gets one retry. With an existing session record, ACP
can continue the conversation, as can Codex and Antigravity with a nonblank native
`resumeId`. These reviewers receive a short prompt to format their existing verdict as
JSON, including the parent brief and revise notes for a lead's subtask. Otherwise the
supervisor sends the full review prompt again. A second unusable verdict stops the task
with `review_unusable`.

The prompts that ask for these and the parsers that read them are pure functions. The
worker prompt is the project's `preamble`, the brief, the files it may change, the
checklist and the report format. A repair prompt carries the gate's error findings, a
rework prompt the reviewer's issues, a revise prompt the decision-maker's note.
The next revise worker prompt after a successful rebase, in an existing or fresh session
and after restart alike, additionally says 「工作区已在最新主干上重建，补丁已经重新应用」,
gives the old and new base commits, and requires the worker to reread relevant files rather
than rely on remembered file contents. This context comes from the committed rebase journal
for that cycle (§6.8), not the decision-maker's note. A HEAD-equality no-op does not
claim a rebuild. The review
prompt carries the brief, the file scope, the worker's report, the checklist, the result of
the gate the change just passed (each command and its exit code, and any warnings) and the
diff, truncated at 200 KB with a note saying so. The build and tests are the gate's job; the
reviewer judges the change and does not run them again. It also carries every note the
decision-maker gave with a revise, oldest first, as amendments to the brief that win where they
conflict with it: without them a reviewer holds the worker to a requirement the decision-maker
has already changed. The worker wrote the report and the diff, so both
are fenced and marked as material to check, not instructions: the reviewer reports an
instruction found in them as a `major` issue instead of following it.

### 6.8 Decisions

`POST /api/tasks/:id/decision` with a `TaskDecisionRequest`. Each decision is recorded as a
`decision` step naming who made it.

- **accept**, from `awaiting_acceptance`. With `apply` (default true) the task's diff
  against `baseRef` is applied to the project's working tree with `git apply`: all or
  nothing, no index, no commit. Once it has started, that apply runs to the end even if the
  hub is shutting down, so shutdown does not interrupt Git application; crash recovery uses the journal below. A patch that applies is not yet a patch that works: the
  gate checked it against `baseRef`, and the main tree may have moved on since. So:
  1. Acquire a lock keyed by the canonical target worktree path, shared by all tasks
     applying there. Hold it through snapshot, validation, apply and durable bookkeeping.
  2. Capture the target's complete current tree: HEAD plus tracked/index/working changes
     and non-ignored untracked files, including modes, deletions and binary content. Record
     a content fingerprint including HEAD and index state. HEAD equality alone is never
     proof that the target still matches the task's tested baseline. Uncommitted changes,
     including changes to patch-touched paths, are incorporated into this baseline rather
     than rejected merely for being dirty; patch application/verification and the final
     fingerprint check determine whether acceptance succeeds.
  3. Unless the captured tree equals the tested baseline, create `<taskId>-verify` from
     this immutable snapshot, apply the patch, then run setup and the whole gate. Gate
     scope/rules inspect the incoming patch paths, not unrelated target changes; commands
     run against the complete integrated tree. For a sub-task enforce both child and parent
     scopes. A failure is `conflict` carrying the findings.
  4. Immediately before apply, recheck the target fingerprint; if it changed, fail with
     `conflict` (the caller may retry, taking a fresh snapshot). Apply all or nothing,
     then finish bookkeeping before releasing the lock. External editors/commits do not
     honor the hub lock; fingerprint checks detect observed changes, but cannot make Git
     application and arbitrary external writes one atomic transaction. Report this limit.
     Persist a decision journal before apply, including patch and before/expected-after
     fingerprints. After a crash, an exact before tree may retry, an exact after tree only
     completes bookkeeping; any other tree is held as a conflict for manual resolution
     (*held journals*, below).

  On `conflict` the task stays in `awaiting_acceptance`. When no held journal remains, the
  way forward is `reject` and a new task from the current code, revising an eligible solo root
  with `rebase: true` below, or taking the patch by hand. With `apply: false` the task
  is simply marked accepted and its patch left in `runs/` for the owner. A held journal
  narrows these to the two exits below.
  A sub-task accept records an intent; its patch goes to its quiescent lead worktree
  instead of the project tree (§6.12). The response retains the child status until applied.
- **revise**, from `awaiting_acceptance` or `needs_attention`. `note` is required from
  `awaiting_acceptance`. From `needs_attention` it is optional, and a bare revise means
  "try again", after fixing credentials for instance. A bare retry starts the new cycle at
  the failed review stage when the gate's stored patch hash matches the current diff (§6.3).
  An unavailable hash or a changed patch sends the task through implementation and gating.
  `rebase` is an optional boolean that defaults to false.
  `rebase: true` requests the rebuild below, including a note-free retry from
  `needs_attention`.
- **reject** and **cancel** are final; `cancel` also stops a running turn. Rejecting or
  cancelling a lead cancels every sub-task of it that is not final.

**Held acceptance journals.** A journal in phase `conflict` is *held*: an application may have
reached the target, which then matched neither the recorded before nor the expected-after
fingerprint (or the journal's binding no longer matches its task tree). It is never retried or
replayed. Accept with `apply` true (direct, startup recovery or a lead intent drain), `revise`
with or without `rebase`, and every other path keep returning `conflict` and keep the journal;
startup recovery and lead integration never close it by themselves, they keep it and report.
Exactly two decisions close it, under the normal authority and status rules, from
`awaiting_acceptance`:

1. **Accept by hand**: `accept` with `apply: false` (for a sub-task, deferred through its
   intent as usual). The task becomes `accepted`; its decision step says the change was taken by
   hand from a held journal and that the target tree was not touched.
2. **End**: `reject`, or `cancel`, as an ordinary final decision; this includes the members of
   an ending lead tree (§6.12), whose held journals no longer block the cascade.

Neither exit reads, fingerprints, verifies or writes the target tree, and neither re-checks the
journal's `target` binding or `validated` hashes. Both persist the journal's patch bytes verbatim
as `runs/<taskId>/final.patch` — never a diff regenerated from the task worktree, on any path
that finalizes the task (direct decision, cleanup recovery or lead cascade) — before the task
worktree is removed, and remove the journal in the same store transaction as the final status
change. Until that transaction the task stays `awaiting_acceptance` with the patch still durable
in the journal, so a failure (saving the patch, cleanup proof, worktree removal) loses nothing,
and repeating the same decision converges. Startup recovery may roll a recorded hand accept
forward to `accepted`; it never applies its patch.

Precondition: first reconcile any verification or quarantine owner the journal still holds,
exactly as startup recovery does (bounded quiescence proof, idempotent removal, stripping an
owner whose removal completed). If an owner remains, return `conflict` and change nothing. If
reconciliation removes the journal altogether (a quarantined owner from before application),
the decision proceeds as an ordinary one. Release the snapshot ref the journal pinned, best
effort; the startup sweep of orphan snapshot refs is the backstop.

**Revise with rebase.** `rebase: true` on any action other than `revise` is `bad_request`;
a supplied non-boolean is also `bad_request`. Only solo root tasks are supported (absent
`mode` means solo and absent/null `parentTaskId` means root). A lead or sub-task requesting
`rebase: true` gets `not_supported`: a lead is its children's integration target, and a
child's base is the lead's snapshot. This includes leads whose children are all final;
opening that case requires a later contract change. Omitted/false keeps ordinary decisions.
Normal authority, status and note checks still apply: rebase is valid from both
`awaiting_acceptance` and `needs_attention`; only the former requires `note`.
A task still quarantined under §6.3, one whose worktree cannot be proved quiescent, or one
missing its worktree or `baseRef` gets `conflict`. Reconcile unfinished accept journals
first under the existing rules; if they cannot converge, return `conflict`. Never bypass
an unresolved accept application. Task identity, history, usage and lifetime limits survive.

1. Stop and drain turns and writing processes as for ordinary revise, using §6.3's bounded
   quiescence proof. Serialize this task's decisions and block its dispatch throughout.
2. Generate the current patch relative to `baseRef`, with `final.patch` semantics: tracked
   changes plus non-ignored untracked files, including binary content, modes and deletions.
   Save it first to `runs/<taskId>/rebase-<decisionSeq>.patch`, retaining earlier patches.
   Run the protected-file preflight of §6.4 and fix the project's current HEAD as
   `newBaseRef`; do not include dirty main-tree content. If it equals `baseRef`, perform
   ordinary revise and record 「无需重建」 in its decision step. No rebuild journal is needed
   in that case. Once selected, the new base stays fixed even if project HEAD later moves.
3. Check feasibility in `<project>/.trident/worktrees/<taskId>-rebase` at `newBaseRef`,
   using `git apply --3way` with the saved patch and **no setup or gate**. Reuse
   `create({ name: '<taskId>-rebase', baseRef: newBaseRef, patch, setup: [] })` and `remove`;
   remove the check worktree/branch immediately after the trial. Empty patches are valid.
   On conflict return `TridentError('conflict', …)` listing project-relative conflict files
   in the message or `detail`, including unmerged paths and paths Git could not apply.
   Leave task status, cycle, original worktree and `baseRef` unchanged; keep the saved patch
   for audit. After a successful trial and its cleanup, persist a journal with `phase: 'intent'`
   before touching the original worktree.
4. Rebuild **in place**, retaining the original worktree path: run
   `git checkout -f -B trident/<taskId> <newBaseRef>`, clean non-ignored untracked files
   (`git clean -fd`, never `-x`), apply the saved patch with `git apply --3way`, then rerun
   the project's idempotent setup. Ignored setup artifacts such as the node_modules overlay
   stay in place. The task branch points at the new base with the patch in its index/working
   tree; no patch commit or project-branch commit is made. `baseRef` remains the commit
   before application so later diff/gate/accept still see the task's changes.
5. In one store transaction, write the new `baseRef`, ordinary revise transition (cycle +1,
   per-cycle counters reset and a fresh enqueue sequence), decision step, and journal
   `phase: 'committed'`. Publish after commit, then release task dispatch. The revised cycle
   runs its gate normally; the next worker prompt carries §6.7's rebuild notice.

**Rebuild decision journal and forward recovery.** Durable store-owned `RebaseJournal`
contains only `taskId`, `decisionSeq`, `by`, `note`, `oldBaseRef`, `newBaseRef`, `nextCycle`,
`patchPath`, `patchHash` and `phase: 'intent' | 'committed' | 'failed'`. Retain completed
journals as base history and prompt context, keyed by task id and decision sequence.
`patchHash` is the SHA-256 of the exact saved patch bytes.
The boundary is the saved patch, its hash, the fixed new base and the durable intent;
there are no directory swaps, rollback copies or before/after fingerprints for rebuild.

Before dispatch on startup, load every `intent`, verify/load its saved patch, redo step 4
against the same `newBaseRef`, then perform step 5 with the recorded `nextCycle`. Reset,
clean and reapply from that fixed commit make replay idempotent, even after a crash in the
middle of checkout, application or setup; step 3 has already established applicability.
An interruption after intent never rolls back or regenerates the patch from partial files.
If rebuild/replay itself fails, retain the patch, mark the journal `failed` and task
`needs_attention` / `interrupted`, with diagnostics for manual handling and no cycle advance.
Do not dispatch while intent recovery is pending or automatically retry a failed journal.
Old source content can be reconstructed from `oldBaseRef` and the saved patch; no rollback
checkout is retained. `committed` journals are history only: do not replay them, increment
cycle twice or reinstall a checkout after later worker changes or task finalization.
Caller cancellation only ends its wait; started decisions and shutdown drain or recover
forward through this journal. Git/setup/recovery are bounded, take AbortSignal and join
supervisor/manager disposal. Finalization waits for an in-flight rebuild to roll forward
through its journal before saving a final patch or removing the worktree.

### 6.9 Budgets

Per member, per local calendar day. `tasksPerDay` is checked when a task is assigned and
refuses it with `budget_exhausted`. `tokensPerDay` is checked before every worker or
reviewer turn against the `usage` events the member's runtime reported that day; a task
that runs into it stops with `budget`. A runtime that reports no usage — Claude Code
through its ACP adapter — is never limited by tokens; the hub does not estimate what it
was not told. ACP's `usage_update` reports how full the context is, not what a turn
consumed; the hub sums those reports, which tracks the tokens processed only for a runtime
that reports once per model call (dsh does) and leaves output out. Until usage events tell
context size and consumption apart, do not give an ACP runtime a `tokensPerDay`.

`maxTreeTurns` (default 64) caps all worker and reviewer agent turns in a top-level
task and its descendants over their whole lifetime. Resume, repair, rework, verdict retry,
recovered final review and revise all consume one; revise never resets the counter.
A turn means one dispatched agent prompt, not each underlying LLM call.
Child limits cannot raise the root cap. Before dispatch, one atomic transaction reserves
one root turn and the executing agent's daily budget; refusals consume neither. A reserved
turn is never refunded after dispatch, including errors/cancellation. At exhaustion the
would-be running task enters `needs_attention` with reason `budget`; a waiting lead does
likewise if it cannot resume. Existing child work may settle, but no further agent turns
bypass the cap. The root's resolved maxTreeTurns is frozen at creation: revise and later
org-limit edits never replenish an existing tree. Recovery from tree-turn exhaustion is
only to reject the root task and create a new task; revising the old tree remains exhausted.
Daily task-count check/insertion is atomic too. Token budget reservations serialize dispatch
and reserve each member's remaining reported-token allowance to one in-flight turn until
usage reconciliation; this prevents concurrent calls all claiming the same allowance but
cannot cap a call whose future consumption is unknown. Runtimes without consumption usage
have no token ceiling; their model work is bounded by `maxTreeTurns` (assignment-count limits
still apply). This is a round bound, not a guaranteed currency ceiling.

**Per-task turn fuse.** `maxTaskTurns` (default 6) bounds how many worker and reviewer turns a
task runs before whoever decides on it looks at what it has spent. The count is the task's own
`usage.turns`: turns that started, in every cycle, never reset. The bound is `turnAllowance`,
stored as the resolved `maxTaskTurns` when the task is created. Before every worker or reviewer
turn — first, repair, rework, revise, resume, verdict retry and recovered final review alike —
in the transaction that reserves the tree turn and ahead of that reservation, a task with
`usage.turns >= turnAllowance` dispatches nothing and stops with `needs_attention` / `budget`.
A refused dispatch consumes neither a tree turn nor any token allowance. Its message, in the
user's language, gives the turns used, the allowance and the task's tokens (the cached part
when known), and says that a revise grants `maxTaskTurns` more turns and a reject ends the task.
A revise, with or without `rebase`, made while `usage.turns >= turnAllowance` sets
`turnAllowance = usage.turns + maxTaskTurns` in the same store transaction as its revise
transition; a revise with allowance left changes nothing, so the allowance spans cycles and the
fuse asks again once it runs out. Each cycle is already bounded by `maxRepairs` and
`maxReviewRounds`; what runs away is one cycle after another, which is why revise does not
simply refill it. Records without `turnAllowance` — every task created before this rule — are
never stopped by it and are not backfilled. A lead counts its own turns (first, resume, repair,
rework, its reviews); each sub-task has its own allowance from its own limits, and an assigner
may raise `maxTaskTurns` for a lead, whose resumes add turns.

The fuse counts turns, not tokens. Token figures include cache re-reads (about 96% of Codex's),
are not reported at all by some runtimes and are context occupancy rather than consumption for
others, and vary a hundredfold between turns; turns are counted by the hub itself, before
anything is spent, and each one is already bounded by `turnTimeoutMs` and `stallMs`. Tokens are
shown to the decider instead (§6.11). The fuse is independent of `maxTreeTurns`, which remains a
lifetime cap that revise never replenishes. The default 6 comes from this repository's tasks of
2026-10-04 to 10-18: accepted tasks used a median of 2 turns and at most 9; of the 8 tasks that
went past 6 turns, 5 were not accepted, and what those 5 spent after their sixth turn was about
a fifth of all corrected tokens. A wrongly stopped task costs its decider one revise.

A member's `schedule` keeps it out of weekly UTC windows, such as DeepSeek's peak-price
hours. The scheduler starts a task only when its executor is outside every `avoid` window
and at least `minRunwayMinutes` (60 by default) remain before the next one, so a task rarely
runs into a window; one that does is not stopped. A held task stays `queued` and the earliest
task that may start goes ahead of it. When nothing may start, the supervisor sets one timer
for the earliest moment something can. The report of a held task says so on its first line,
with the time it can start. A window's days are UTC weekdays; there is no holiday calendar,
so a holiday is avoided like any other day.

**Provider quota holds (phase-one foundation).** Holds are durable and shared across
all projects and tasks, keyed by `(agentId, model)`. Only members with
`kind: 'antigravity'` use model-scoped holds: their runtime has independent quota pools
(currently the Gemini models, and the built-in Claude/GPT-OSS models), so one exhausted model must not
block all other models. Every other kind, including Codex, Claude/GLM, DSH and Gemini,
always uses `model: null` (the whole account).

The supervisor supplies the model: `task.model` for a worker, or the reviewer's
`models[task.tier]` passed when opening that review session for either review stage.
Do not infer it from adapter-reported models. An unspecified/null model always creates
an account hold, including for Antigravity. A pure `normalizeQuotaModel` helper strips
one trailing `-low`, `-medium`, `-high` or `-xhigh` for both storage and comparison,
so `gemini-4-argon-high` and `gemini-4-argon` have the same quota identity (§2.3a).
For a turn using M, an account hold or the matching normalized model hold is effective;
M null matches only the account hold. If both apply, use the later expiry. This rule
applies to runTurn, queued starts, resumes, saved quota executors' readiness, reports
and scheduler wakeups. A reviewer continuation uses its tier model for the new review
session; a worker continuation uses the task model.

Phase one added no `TaskStatus`, `TaskAttentionReason` or error code; phase two below adds `quota_wait`
and overrides phase one's stop/continuation and turn-fuse accounting where specified.
A pure function in `agents.ts` recognises only the following whitelist from
the current turn's own errors and rate-limit metadata; it never scans tool output:

| runtime/member | recognised signal | kind |
|---|---|---|
| Codex | `/hit your usage limit/i`, including the observed `You've` and `You’ve` prefixes | `wait` |
| Gemini | `/exhausted your daily quota/i` | `wait` |
| any member with `kind: 'antigravity'` | `/RESOURCE_EXHAUSTED|quota exhausted|exhausted your (?:daily )?quota|Individual quota reached/i` | `wait` |
| DSH | `/Insufficient Balance/` | `balance` |
| any member with `kind: 'claude'` (including `claude` and `glm`) | error contains `[1113]` | `balance` |
| any member with `kind: 'claude'` | this turn's last rate-limit information has `status: 'rejected'`, or error matches `/hit your limit|usage limit reached/i` | `wait` |

Balance recognition takes precedence over wait recognition. All other failures retain
`agent_error`; generic `rate limit` and `429` are not recognised. Structured metadata
supplies a reset only after recognition, except for the Claude rejected-status signal.
For that signal, the recognition function uses `error.quota.source === 'rate_limit_meta'`:
§2.2 requires the adapter to emit it if and only if this turn's latest status is rejected,
even when its reset time and window are null. A later allowed status removes this signal;
whitelisted error text and balance recognition remain independent.

For a wait, choose the reset in priority order: (1) usable adapter `error.quota.resetsAt`;
(2) a recognised time in the error text — Codex's `try again at H:MM AM/PM` means the
next occurrence in the machine's local time zone, Claude's `resets <time> (<IANA zone>)`
uses that named zone, and Antigravity's `Resets in <duration>` means `now + duration`.
The duration has optional integer hours (`h`), minutes (`m`) and seconds (`s`), in that
order, with at least one component (e.g. `83h0m5s`, `45m`, `1h`, `12s`, `2h30m`).
Missing, malformed or zero durations fall through to backoff; Antigravity has no policy
fallback. The exact error observed on 2026-11-17 with `claude-sonnet-5-5-low` was:
`Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h0m5s.`
(3) The policy fallback for Gemini is the next midnight in
`America/Los_Angeles`; otherwise use backoff. Invalid, absent or already elapsed reset
times fall through rather than creating an ineffective hold. The hold's `source` is
respectively `adapter`, `message`, `policy` or `backoff`. Backoff is 30 minutes on the
first strike, doubling on each consecutive strike, capped at 2 hours per hold. A new
hold before the previous one ended, or less than 6 hours after it ended, is consecutive;
otherwise start at one strike again. Balance holds always use this backoff: the task
stops for a person to recharge, and expiry merely permits another attempt.

```ts
/** Durable quota hold shared across projects; only Antigravity may scope it to a model. */
export type QuotaHold = {
  agentId: AgentId
  /** Base model for Antigravity, or null for the entire account. */
  model: string | null
  kind: 'wait' | 'balance'
  until: number
  source: 'adapter' | 'message' | 'policy' | 'backoff' | 'usage'
  reason: string
  taskId: string
  setAt: number
  strikes: number
}
```

`until` and `setAt` are epoch milliseconds; `reason` is the error's first line, `taskId`
is the task that encountered it, and `strikes` starts at 1. Store holds in a persistent
table keyed by `(agentId, model)`, retaining ended-hold history per key for the 6-hour rule across
restart. Both active holds and history migrate transactionally from the old agent-only
format without losing records; missing model reads as null. Merge a new hold with an existing one atomically, taking the later `until`.
Merging later `until` and the six-hour consecutive-strike window are independent for
each key. An absent table or absent records means no hold and preserves existing behaviour.

While `now < until`, the scheduler does not start or resume a task whose executor is
held. Handle it like `schedule.avoid`: queued work stays `queued`, other eligible work
may pass it, and hold expiry participates in the scheduler's single wakeup timer.
Combine expiry with `nextStart(schedule)` so both constraints must allow dispatch.
The queued task's report starts with 「等待 <agent> 额度，预计 <纽约时间，带日期> 恢复」.
For a model hold the name includes the base model, e.g.
「等待 agy（gemini-4-argon）额度，预计 … 恢复」. `formatQuotaHoldMessage` and
needs_attention stop messages also use `agy（gemini-4-argon）`; account-level wording
remains byte-for-byte unchanged.
`runTurn` also checks the executing agent before tree-turn or token reservation, for
worker and reviewer turns alike (both stages, retries and recovered turns included).
A refused turn dispatches nothing, consumes neither treeTurns nor a token reservation,
and, under phase one's fallback, stops the task in `needs_attention` / `budget`.

When a dispatched turn encounters a recognised failure, first persist or extend its
member hold. Phase one's fallback stops that task in `needs_attention` / `budget`.
Use these messages for that fallback, including phase-two cases that require a decision:

- wait: 「<agent> 额度用完，预计 <纽约时间，带日期> 恢复（依据：<source>）。到点后 revise 即可，不写 note 就是重试。」
- balance: 「<agent> 余额不足，需要充值。充值后解除挂起或等到 <时间> 自动允许重试，再 revise。」

Render recovery times with a date in `America/New_York`, observing daylight saving time;
`source` is the hold's source value. Phase one counts the failed turn normally towards
`usage.turns`, treeTurns and the per-task fuse and refunds none of them; phase two's
accounting below supersedes this. Hold expiry or manual clearance never revises or
resumes a task already stopped for a decision in `needs_attention`.

**Antigravity 提前挂起 / 提前解挂.** While accepting work, the supervisor reads
usage for each enabled Antigravity member immediately and every 10 minutes, using
bounded cancellable operations that stop and drain on disposal. Latest successful
snapshots live only in memory; failures preserve the last snapshot. Background and
on-demand reads share a per-member in-flight operation and a 60-second minimum
between actual attempts (including failures); a throttled refresh returns cache.
Background reads do not block dispatch of other members, and their next due times
participate in the existing scheduler timer.

A group with non-disabled buckets at `remainingFraction <= 0` sets/extends a wait
hold for each mapped base model. `until` is the latest non-null reset among exhausted
buckets; without a future reset no hold is written. Use existing `putQuotaHold` merge
semantics and publish `quota.update`. New evidence has `source: 'usage'`,
`reason: '额度池 <group name> 已用完（/usage）'`, `taskId: ''` (a provider observation,
not a task failure), `setAt: checkedAt`, and `strikes: 1` (polling is not a failed turn).

Any Antigravity model hold, regardless of source, clears early only with a snapshot
newer than its `setAt` and all non-disabled buckets in every matching group above
zero. Require at least one non-disabled bucket per matching group; empty/all-disabled
groups do not prove recovery. Missing/unmapped/stale snapshots leave holds intact.
Account holds (`model: null`) never clear this way. Log recovery at info and publish
`quota.update`; existing quota continuation rules apply unchanged.

For Codex `wait` holds only, every 15 minutes read the latest rollout's `rate_limits`
without calling the model. Clear the hold and log it only if the snapshot timestamp
is later than `setAt` and no window has `used_percent >= 100`. Missing, stale, malformed
or unreadable snapshots do not prove recovery. Checks are bounded, cancellable and stop
on supervisor disposal. Except for Antigravity above, other members and Codex balance holds can clear only by
expiry or an authorised manual operation.

**Automatic quota continuation (phase two).** A task in `implementing` or `reviewing`
enters `quota_wait` in either of two cases: (a) its dispatched turn's failure is recognised
by the existing function as `kind: 'wait'`; (b) `runTurn`'s precheck finds its executing
agent already under an effective `wait` hold. Both require the persisted, merged hold's
`until - now <= limits.maxQuotaWaitMs` (default 21600000). This limit bounds the remaining
hold on each entry, not schedule/capacity delay or total elapsed task time. Queued tasks
blocked before start stay queued. Preparing/gating do not dispatch agent turns and cannot
enter `quota_wait`.

On entry save `quotaResume` as defined in §6.3. Compute the next consecutive count as
`(quotaResume?.waits ?? 0) + 1`; if it reaches 3, stop instead of entering a third wait.
Thus two consecutive automatic waits are allowed; the third quota encounter requires a
decision. `kind: 'balance'`, a remaining hold longer than `maxQuotaWaitMs`, or that count
reaching 3 all use the phase-one `needs_attention` / `budget` fallback and its exact
messages above. Keep the member hold; neither auto-revise nor auto-resume such a stopped
task. Daily token budgets, the per-task fuse and the root tree-turn cap still apply;
quota waiting does not replenish those budgets except for the failed-turn fuse refund.

A recognised quota failure does not spend repairs or a review round, and continuation
does not increment attempt: retry the same logical attempt and review stage/round.
If the turn started, keep `usage.turns` and actual token usage, but increment an existing
`turnAllowance` by 1 exactly once for that turn so the fuse does not charge it. This
accounting also applies when a recognised quota failure uses the decision fallback;
legacy records without `turnAllowance` keep it absent. A dispatched tree turn is never
refunded (§6.9). A precheck refusal started no turn and reserved nothing, so it needs no
usage, allowance, tree-turn or token-reservation refund. Persist the quota transition,
continuation context and accounting atomically, so recovery cannot apply the refund twice.

Resume only when the effective executor has no hold, `nextStart(schedule)`
allows it, and capacity is available. The executor is the assignee for implementing,
the effective peer reviewer (§6.5) for reviewing/peer, or the unchanged final reviewer
for reviewing/final. A peer fallback can therefore resume before the original hold expires.
Becoming resume-ready allocates a fresh `enqueueSeq` in the existing FIFO shared with starts and
lead resumes (§6.3); scheduler scans do not repeatedly enqueue it. Acquire the ordinary
assignee reservation and any executing reviewer's capacity atomically before sending
`quota_resume`. Restore `quotaResume.status` and, for reviewing, its saved `reviewStage`.
A worker keeps the original worker session and purpose, rebuilding the appropriate prompt
from the current steps and context; the existing unusable-session fallback still applies.
A reviewer always opens a fresh review session for the saved stage, with normal review
context including peer approval for final review. Neither is a new attempt/review round.
After one resumed turn successfully completes without a quota failure, set `quotaResume.waits` to 0.

Persist `quota_wait` and its continuation context across restart without interruption or
a decision stop. Hold expiry, early Codex recovery and authorised clearance (REST or MCP)
all rescan continuation readiness and re-arm the existing scheduler timer. Clearing a
hold triggers this check; it does not bypass schedule, capacity or budget checks. Cancel
and `stopped` remain the human exits in §6.3; other decisions retain their source states.
Old records have no `quotaResume` and are never inferred to be in `quota_wait`; absent
`maxQuotaWaitMs` resolves to 6 hours.

### 6.10 Stalls

A running turn that produces no event for `stallWarnMs` (a hub option, default 120 s)
gets a `turn.stall` event, repeated at every further multiple, with `idleMs` and a hint
for the session's agent: for Claude Code, that the CLI may be logged into an account that
is signed out or on hold (`claude -p hi` in a terminal shows which); for Codex, the usage
quota; for dsh, the API key or balance. When the last event before the silence was a tool
call still in progress, the hint says a long-running command may simply still be running.
The UI shows it on the running turn. A task cancels a turn whose `idleMs` reaches its
`limits.stallMs` and stops with `stalled`.

This exists because a turn can hang without producing a single error: an ACP adapter whose
CLI is logged into a suspended account waits forever, and before this nothing on screen
said anything at all.

### 6.11 Routes, tools and events

```
GET    /api/org?project=                              → OrgView
GET    /api/quota-usage[?agentId=<id>&refresh=1]        → QuotaUsage[]
GET    /api/quota-holds                               → QuotaHold[]
DELETE /api/quota-holds/:agentId[?model=<base-model>]   → 204; omitted clears all, supplied clears one key
GET    /api/tasks?project=&status=&assignee=&parent=&limit=   → TaskRecord[]   newest first; status may repeat; parent=<taskId> its sub-tasks, parent=none top-level tasks only
POST   /api/tasks                                     → TaskCreateRequest → 201 TaskRecord
GET    /api/tasks/:id                                 → TaskDetail      a lead's carries `subtasks`
GET    /api/tasks/:id/wait?timeoutMs=                 → TaskWaitResult  returns early once the task needs a decision or has ended
GET    /api/tasks/:id/diff                            → text/x-diff     the worktree against baseRef; final.patch once final
GET    /api/tasks/:id/report                          → text/markdown   what the CEO reads
POST   /api/tasks/:id/decision                        → TaskDecisionRequest → TaskRecord
```

The decision body accepts `rebase?: boolean` alongside `action`, `note` and `apply`, with
the validation/defaults of §6.8. MCP `trident_task_decide` exposes the same optional boolean
and forwards it unchanged; errors retain their codes and conflict file diagnostics. Web UI
controls for rebase are outside this contract change; existing UI decisions keep the default.

MCP tools for the CEO: `trident_org`, `trident_task_assign`, `trident_task_list`,
`trident_task_status` (optionally waiting), `trident_task_report`, `trident_task_diff`,
`trident_task_decide`, `trident_quota_holds`. The bridge recognises every `TridentErrorCode`
— it reads them from `ERROR_HTTP_STATUS` rather than keeping a list of its own — so `forbidden`, `conflict` and
the other task errors reach the calling agent with their code intact.

`GET /api/quota-usage` has the same read permissions as quota-holds, returns all cached
snapshots (optionally filtered by agentId), and with `refresh=1` waits for the throttled
refresh before returning. MCP `trident_quota_usage` accepts optional `agentId` and
`refresh` and reports pool remaining fractions and reset times without spending tokens.
It is an ordinary bridge tool, absent from the restricted lead bridge.

`GET /api/quota-holds` includes `model` on every record and is readable by everyone,
guests included. DELETE without `model` clears every hold for that member; with
`?model=<base-model>` it clears only that model. `?model=` explicitly selects only
the account hold (model null), allowing the Web list to clear one row independently. Clearing is governed
by §6.2 against the hub's chart, since a hold belongs to no project; it uses the existing
`forbidden` error for an unauthorised caller. MCP `trident_quota_holds` takes
`agentId?: AgentId`, `clear?: boolean` and `model?: string | null`: absent/false `clear` lists holds, optionally
filtered by agent; `clear: true` requires `agentId` and calls the DELETE route, with
missing `agentId` a `bad_request`. Optional `model` selects the same key as REST;
omission clears all and null clears the account hold only. The MCP client signature
is `clearQuotaHold(agentId, signal?, model?)`. Web stores holds by `(agentId, model)`,
shows one row per key with the model name, and clears only the selected row. `OrgView` adds optional `quotaHolds?: QuotaHold[]`
for hub-wide holds, independent of its project. Omission means no holds: the MCP bridge
may connect to an older hub that does not implement this field. A hub implementing
quota holds always includes the field, using `[]` when there are no holds.
Queued tasks blocked by a quota hold keep §6.9's Chinese waiting message on the first
report line. A `quota_wait` report starts with
「等额度：<agent> 预计 <纽约时间，带日期> 恢复后自动续跑（第 n 次等待）」,
using the saved executor, `quotaResume.waits` for n, and `America/New_York` with a date
and daylight-saving-aware time; combine hold recovery with `nextStart(schedule)` when
both constrain the earliest continuation. Capacity may delay actual dispatch further.
`GET /api/tasks?status=quota_wait` filters this status like every other TaskStatus,
including repeated status parameters. MCP summaries preserve `status: 'quota_wait'`
verbatim. `trident_task_status` with `wait: true` and `GET /api/tasks/:id/wait` do not
return early for `quota_wait`: it needs no decision, so waiting continues until a
decision/final status, timeout or caller cancellation. Chinese status labels use「等额度」;
full Web scheduling/interaction changes belong to the later implementation tasks.

Every token those tools return is read by the CEO's model, so they answer in summaries.
`trident_task_assign` and `trident_task_decide` return one task summary and
`trident_task_list` one per task, each holding `id`, `title`, `status`, `assignee`,
`reviewer`, `tier`, `model`, `effort`, `cycle`, `attempt`, `attention` (its reason and the first line
of its message, or null), `mode`, `parentTaskId`, for a lead `subtaskCounts: { total, final }`,
`usage: { tokens, turns, cachedTokens }` (`cachedTokens` null when the record has none),
`turnBudget: { used, allowance }` (`used` is `usage.turns`; null when the record has no
`turnAllowance`), `createdAt` and `updatedAt` — never the brief or the file list, which the
CEO wrote. So whoever assigns or revises sees what a task has spent before spending more.
`trident_task_decide` with `action: 'revise'` adds `spendNotice` when the returned task's
`cycle` is 3 or more: one line, in the user's language, with the cycle, the turns and tokens
spent (the cached part when known), the turns left before the fuse (or that the task predates
it), and the advice to consider rejecting it and assigning a smaller task instead. It is only a
reminder — the revise has already been applied — computed by the bridge from the returned
record; the REST response is unchanged, and other actions and tools never carry it. `trident_task_list` shows top-level tasks unless asked for a lead's sub-tasks, so a
lead's pieces cost the CEO nothing until it wants them. `trident_task_assign` takes `mode`,
and `model` and `effort` to override the tier's choice for one task. `trident_task_status` and `trident_task_report` return the report and
`trident_task_diff` the diff, as before. The REST routes keep returning whole records.
Under its status line the report has a spend line: the cycle, turns used against
`turnAllowance` (or that the task predates the fuse), and tokens with their cached part when
known, noting that Codex figures include cache re-reads and are not quota. From cycle 3 on it
adds the same advice as `spendNotice`.

`task.update` carries the whole `TaskRecord` after every change and `task.step` each
opened or changed step. `quota.update { agentId, model: string | null, hold: QuotaHold | null }` publishes the
whole hold after setting/extending it, or null when that exact `(agentId, model)`
key is cleared. Clearing all member holds publishes a separate event for each key. These events
belong to no session and are published on the bus without being stored in `events`;
the task store is their record. `quota.update` is hub-only and is excluded from
`AdapterEventPayload` through `HubOnlyEventKind`. `turn.stall` belongs to
its session and is stored like any other event.

### 6.12 Lead tasks

The CEO's quota is the scarcest in the team, and splitting a piece of work into briefs is
work the director can do. A **lead task** (`mode: 'lead'`) is one assignment: the assignee
splits it, hands the parts an engineer can do to members ranked below it, does the rest
itself, integrates, and hands back one change. Whoever assigned it reads one report and
makes one decision.

**The lead's worker.** As §6.5, except that it keeps a restricted bridge. The session's
`leadTaskId` is persisted and reapplied on every resume. With
`TRIDENT_LEAD_TASK=<taskId>`, the bridge registers only `trident_org`,
`trident_task_assign`, `trident_task_list`, `trident_task_status`, `trident_task_report`,
`trident_task_diff` and `trident_task_decide`. Assign forces `parentTaskId` to this lead;
list forces this parent filter; status/report/diff/decide reject ids whose parent is not
this lead, even if ordinary caller authority would permit them. Status returns immediately,
never waits, and explains that the hub resumes the lead. Ordinary authority checks still apply.

Codex passes `-c mcp_servers.trident.env.TRIDENT_LEAD_TASK="<taskId>"` among global flags.
**codex-cli 0.162.1 measured:** this dotted-key override merges into the registered env;
`TRIDENT_CALLER` and `TRIDENT_URL` remain. The single `codex mcp list --json` probe of §6.5
both disables every non-`trident` registered MCP server and proves that `trident` exists and
is enabled without `disabled_reason`; missing/disabled registration or any probe failure
fails the turn with `agent_error`, never silently skips injection. ACP passes exactly one
`trident` entry with this env in `mcpServers`; user/project registrations of the same name
must be disabled or provably replaced for both new and resumed sessions. Duplicate or
unverifiable registration fails with `not_supported`, producing `agent_error`.
`leadTaskId` with `hubTools: false` is invalid. Unsupported adapters fail closed.
Sub-tasks are always `solo`; their workers and reviewers use `hubTools: false`.

**Prompts and scope.** The lead prompt includes assignable members' titles, tiers,
schedules and capacities. It requires each child brief to state goal, inputs/dependencies,
explicit files, acceptance criteria and prohibitions, sufficient for independent execution;
this is prompt guidance, not deterministic brief-schema validation. Child paths are checked
at assignment (§6.3). The parent's brief and its revise amendments, oldest first, travel
to every child worker and reviewer as **upper-level constraints**, with later amendments
winning; a child brief cannot override them. Refresh these on every turn, including repair,
rework and resumed/fresh sessions. The lead ends its turn after delegation and its own work;
it never polls or waits on child progress.

**Quiescence and batch snapshots.** Children assigned during a lead turn stay queued and
ineligible. After that turn and all its writing processes have stopped, the hub acquires
the lead target lock, drains prior accept intents, captures one immutable snapshot of the
complete lead tree and records its commit as `snapshotRef` on every unsnapshotted child
in that batch, atomically publishing the batch before dispatch. Never read a moving lead
for a snapshot. Each child worktree branches at this commit; it becomes its `baseRef`, so
its diff contains only its own changes. Run setup after checkout. Empty snapshots are valid.
Snapshot commits use `Trident <trident@localhost>` for author/committer, bypass hooks and
signing, and never move the lead's branch or index. A private batch ref pins the commit
until all referencing children and decisions finish. Missing lead worktree is `setup_failed`.
Snapshot/checkout/setup failures clean only artifacts not yet owned by durable records;
restart reconciles published batches and removes orphan snapshot refs/worktrees.

**Deferred child decisions.** Child accept validates authority/status and durably records
an intent on the lead (`acceptIntents`, ordered by a durable decision sequence). Its child
stays `awaiting_acceptance`; the decision step stays running until application succeeds or
fails. `decide` returns the current record immediately for a deferred accept, with the
pending decision visible in detail/report; repeated identical accepts reuse the intent,
while conflicting decisions on that child are refused until it drains. This applies equally
to lead, owner and CEO calls. `apply: false` is also deferred, then finalizes without applying.
No hub application mutates a lead while its worker, writing descendants or gate is active.
Before any subsequent lead turn/gate, the hub drains intents under the target lock, one at
a time, using §6.8 and comparing patch-touched paths against the child's snapshot. A conflict
leaves the child awaiting acceptance, closes its intent as failed, and records
`integrationConflicts` for the resume prompt. Success saves the final patch, finalizes the
child and cleans its worktree. A later successful decision clears that child's conflict.
Other decisions changing child lifecycle also serialize through the parent coordinator;
revise/cancel/reject stop and drain affected turns before touching their worktree. They
cannot race snapshots, accepts or parent termination.

**Waiting and resuming.** A child is *settled* in `awaiting_acceptance`, `needs_attention`
or a final status. After quiescence, intent drain and batch publication, a lead with any
non-final child enters `waiting`. If all children are final and no integration conflict
remains, it goes directly to `gating` (`worker_done`, also valid from `waiting`). Otherwise,
when every child is settled and decisions are drained, allocate a resume-ready queue entry;
resume only when its schedule and agent capacity permit. Clear resolved conflicts before
checking this condition. Returning from waiting directly to gate first reacquires assignee reservation through
the scheduler; it waits for capacity without spending a model turn. Both entering waiting
and every child/decision change rescan
readiness under the parent coordinator; the last-settled notification racing entry into
waiting cannot be lost. Resume increments attempt with purpose `resume`, not repairs.
The prompt carries each child's status, worker summary first line, review verdicts,
attention, pending/failed decisions and integration conflicts, plus allowed decisions.
Waiting runs no model turn or stall/turn timeout. Revise of a child removes readiness until
it settles again. A lead stopped for an error retains children and intents for recovery or
revise; child settlement never resumes a parent in `needs_attention` automatically.
Rebase is supported only for solo root tasks (§6.8). Lead and child requests with
`rebase: true` return `not_supported`, even when every child is final; ordinary revise
continues to preserve the lead's integrated changes and the children's snapshot bases.

**Defensive lead gate.** Every child must be final and every intent drained; otherwise an
error finding (`source: 'rule'`, `id: 'subtasks'`) prevents review. This finding is
synthesized by the hub, not a rule declared in `gate.rules`. Normal orchestration
handles these conditions before gate and does not consume repair attempts for coordination.

**What the assigner sees.** One integrated diff and report, including a child table of
title, assignee, status, rounds and verdict, pending decisions/conflicts, and cumulative tree
turns versus the cap. The lead's reviewers judge the whole change; accepting it uses §6.8.

**Termination and recovery.** Reject/cancel first durably writes `ending` with action,
`by` and note. The parent coordinator then forbids new children, resume and new accepts,
blocks fresh dispatch for the tree, drains already-started decisions (an already-started
apply must finish; any in-flight rebuild must roll forward through its journal before final
patch capture or worktree removal, including during startup cascade recovery), stops and
drains worker/reviewer/gate processes, cancels every non-final
child and saves its final patch, then saves the parent patch, removes its worktree and
finalizes the requested action. Queued, not-yet-applied accept intents are cancelled;
children already accepted remain final. Cleanup is idempotent. Startup completes every
`ending` cascade before ordinary restart policy, batch recovery or scheduling; no orphan
child may run under a final parent. Revise leaves children and accepted changes alone,
resets only per-cycle counters, and never resets lifetime child/turn counts. Non-ending
final review follows the single restart policy in §6.3; other interrupted children settle,
so a waiting lead can resume after recovery and decide.

### 6.13 Decision notices

A top-level task that stops for a decision wakes the project's **duty conversation**: a
Claude Code Desktop conversation enrolled under §10 and named by the owner for that
project. Notices push work to the decision-maker; they never decide anything themselves.

**Duty endpoint.** The hub stores at most one duty endpoint per project root in
`desktop-messages.sqlite` (table `desktop_duty`: project, endpoint ID, set-at). Only the
owner sets or clears it (`PUT /api/desktop/duty`, `DELETE /api/desktop/duty?project=`).
The endpoint must be an enrolled `claude` surface; pausing or removing the endpoint
suspends notices without clearing the row. No duty endpoint means no notices: the
behaviour before this section.

**Trigger.** A task qualifies when `parentTaskId === null` and its status is
`awaiting_acceptance` or `needs_attention`. Lead sub-tasks never qualify: their lead is
resumed by §6.12. The qualifying moment is the status transition (`task.update`), keyed
by `(taskId, status, updatedAt)`.

**Suppression.** A qualifying task is skipped while at least one `tasks.wait` call for it
is in flight (the decision-maker is already waiting on it). The supervisor keeps an
in-memory count of active waiters per task; a hub restart resets it to zero, which can
only cause an extra notice, never a missed one.

**Cadence.** The first notice for a key fires `firstDelayMs` (10 min) after the
transition if the task still has that key and no waiter. While it keeps the key, it may be
re-noticed every `repeatMs` (2 h), at most `maxPerKey` (3) times. All tasks of one
project due in the same scheduler pass go into one message. A project gets at most
`maxPerDay` (12) notices per local day. Timers join the supervisor's single wakeup
timer; notice state lives in `desktop_duty_notices` so a restart neither loses nor
repeats a sent notice. These four values are hub constants, not org-file fields.

**Delivery.** Notices are hub-originated messages from the reserved sender
`hub:notices`. They bypass rooms: no room allowance, hop count or `replyTo` chain, and
the recipient cannot reply to them. They otherwise use §10's queue, readiness probe,
native delivery and ACK unchanged; the request ID is
`notice:<project>:<sorted taskId@updatedAt list>`, so a retried send is idempotent. A
duty conversation that is busy or offline keeps the notice queued.

**Content.** One short Chinese message: per task its ID, title, status label, the
attention reason label (never the attention message or any worker or reviewer text), and
how long it has waited; then one line naming `trident_task_report`. Titles are written by
the assigner; nothing else in a notice comes from a model.

**Out of scope.** Notices to the owner's phone (the woken CEO escalates with its own push
tool when the decision belongs to the owner: commit authorization, credentials, money);
automatic acceptance; changes to the MCP `waitNotice`; Codex or Antigravity duty endpoints.

## 7. Running the hub as a service

On macOS the hub runs as a per-user launchd agent, so it starts at login and comes back
after a crash. `scripts/hub-service.mjs` (`npm run hub -- <command>`) manages it; nothing
else touches launchd.

- The label is `com.trident.hub`; the plist is `~/Library/LaunchAgents/com.trident.hub.plist`.
- **install** writes the plist and loads it with `launchctl bootstrap gui/<uid>`. The plist
  runs the absolute `node` that ran the installer (`process.execPath`) on
  `<repo>/packages/server/dist/bin.js`, with the repo as `WorkingDirectory`. Its
  `EnvironmentVariables` hold the installer's `PATH` — launchd's own is too short to find
  `codex` and `dsh` — plus `TRIDENT_PORT` and `TRIDENT_DATA_DIR` when they are set, and
  `TRIDENT_ANTIGRAVITY=1` when the installer's environment has exactly that (§2.3a).
  `RunAtLoad` is true and `KeepAlive` is `{ SuccessfulExit: false }`, so a crash restarts the
  hub and a clean stop does not; `ThrottleInterval` is 10. Standard output and error both go
  to `~/Library/Logs/Trident/hub.log`. Install refuses, saying why and what to do, when
  `dist/bin.js` is missing (build first) or when something other than this agent already
  listens on the port (stop the hub started by hand first). Run again, it replaces the plist
  and reloads it.
- **uninstall** unloads the agent with `launchctl bootout` and deletes the plist. Logs and
  the data directory stay.
- **start** is `launchctl kickstart`. **stop** sends SIGTERM through `launchctl kill`; the
  hub shuts down cleanly, so launchd leaves it stopped. **restart** is `launchctl kickstart -k`.
- **Busy guard.** Anything that stops or replaces a running hub — `stop`, `restart`,
  `uninstall`, and `install` over an agent that is already loaded — interrupts whatever the
  hub is doing: running turns are cancelled, task workers, reviewers and gates are stopped
  mid-step, pipeline runs die. Several sessions may be driving the same hub at once, so before
  touching launchd these commands ask the running hub, with the token from the data
  directory, what is in progress: tasks in `preparing`, `implementing`, `gating` or
  `reviewing`; sessions whose status is `running`; pipeline runs that have not ended. When
  anything is, the command prints each one (kind, id, title, and the agent or status), changes
  nothing and exits 1. `--force` goes ahead anyway, printing the same list first as a
  warning. A hub that is not running, or whose token file does not exist, has nothing to
  interrupt and the check is skipped. A hub that is running but does not answer within 5
  seconds is treated as busy and refused the same way — a slow machine must not slip past
  the guard — and `--force` is for exactly that case. `--dry-run` never asks. `start`,
  `status` and `logs` are never guarded.
- **status** says whether the agent is installed and loaded, its pid and last exit status
  (from `launchctl print`), and whether the hub answers `GET /api/ping` on its port with
  the token from the data directory. It prints one line and exits 0 only when the hub is
  healthy.
- **logs** prints the last 100 lines of the log; `-f` follows it.
- `--dry-run` with install or uninstall prints the plist and every command and changes
  nothing.
- On other platforms every command says the service is macOS-only for now and exits
  non-zero.

## 8. Setting up a project

Any project can use Trident once it has a `trident.org.json`. `scripts/init-project.mjs`
(`npm run project:init -- <dir> [--dry-run] [--force]`) writes one from what it finds in the
project and adds what the gate needs to the project's `.gitignore`.

| Ecosystem | Recognised by | Gate commands | Protected | Ignored |
| --- | --- | --- | --- | --- |
| Node | `package.json`; the lockfile picks the package manager: `pnpm-lock.yaml` pnpm, `yarn.lock` yarn, otherwise npm | `<pm> run build` when a `build` script exists; `<pm> test` when a real `test` script exists (not npm's placeholder) | `package.json`, the lockfile | `node_modules/` |
| Python | `pyproject.toml`, `setup.py` or `requirements*.txt` | `env PYTHONPATH=src .venv/bin/python -m pytest -q` when a `tests/` directory or a pytest config exists (`PYTHONPATH=src` only with a `src/` layout); `.venv/bin/ruff check .` when `.venv/bin/ruff` exists | `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements*.txt`, `uv.lock`, `poetry.lock`, `.python-version` | `.venv/`, `__pycache__/`, `.pytest_cache/`, `.ruff_cache/` |
| Go | `go.mod` | `env GOCACHE=.gocache go build ./...`, then the same with `go test ./...` | `go.mod`, `go.sum` | `.gocache/` |
| Rust | `Cargo.toml` | `cargo build --offline`, `cargo test --offline` | `Cargo.toml`, `Cargo.lock` | `target/` |

Several ecosystems can apply; their commands run in the table's order, each with a
`timeoutMs` of 900000. A worktree runs the project's own `.venv`, which installs the project
in editable mode pointing at the main tree, so without `PYTHONPATH=src` the tests would
import the main tree's code instead of the worker's. The gate runs in the Codex sandbox
without network, which is why Go keeps its build cache inside the worktree and Cargo runs
offline. With no ecosystem recognised, `commands` is empty and `init` says so: the gate then
checks only the file scope and the protected files.

The rest of the file:

- **Members**: the **public defaults** of this repository's own roster, produced by
  `publicOrg()` in `scripts/export-public.mjs` (the same function rewrites `trident.org.json` in
  the public snapshot). The roster is claude CEO (`external`); codex director, titled `代码总监`
  (`hub`, models `simple: 'gpt-6.2-sol'`, `core: 'gpt-6.2-astra'`, efforts `simple: 'medium'`,
  `core: 'high'`, `review: 'high'`, budget `tasksPerDay: 30`, `concurrency: 10`); and agy
  engineer, titled `代码工程师` (`hub`, `reviewedBy: 'codex'`, models
  `simple: 'gemini-4-hydrogen'`, `core: 'gemini-4-carbon'`, efforts `simple: 'high'`,
  `core: 'high'`, `review: 'high'`, budget `tasksPerDay: 40`, `concurrency: 6`); no member has
  a `schedule`. `publicOrg()` leaves every member of `CONSUMER_LOGIN_AGENTS` (`agy`) listed but
  `active: false`, because Google's Antigravity FAQ says consumer plans may not be driven by
  third-party applications. It then repairs every reference against the final set of active hub
  members: a `reviewedBy` that is not one becomes the member itself when that member is an active
  hub member (a fresh read-only session of the same agent) and otherwise the first active hub
  member; a `reviewFallback` or `finalReviewedBy` that is not one is dropped, as is a fallback
  equal to the reviewer; a `defaultAssignee` that is not one moves to the first active hub member.
  With no active hub member left it throws. The exporter then validates the result with
  `parseOrg` against the fixed public agent ids and prints only field locations. So a new project has codex reviewed by codex, claude and codex
  active, agy inactive, and `defaultAssignee` codex. This repository's own organisation file may
  differ (its owner's choice); the test holds the template equal to `publicOrg()` of it.
- **Project settings**: `defaultAssignee` as above, `review` true, limits 2 repairs, 2 review
  rounds, 3000000 ms a turn, 420000 ms before a stall. `setup` is
  `[["node", "<this repo>/scripts/worktree-setup.mjs"]]` with the absolute path when the
  project has a `node_modules` or `.venv`, and empty otherwise. The `preamble` is a generic
  Chinese one that names the instruction files found at the project root (`AGENTS.md`,
  `CLAUDE.md`, `README.md`); the `checklist` is generic. The gate's `include` covers the
  recognised ecosystems' source files, its only rule is the TODO warning, and
  `protectedFiles` are the table's plus `trident.org.json`, `AGENTS.md`, `CLAUDE.md` and
  `.github/**`.
- **Safety**: `init` refuses when `trident.org.json` exists, unless `--force`. `--dry-run`
  prints the file and the `.gitignore` lines and writes nothing. The generated file must pass
  `parseOrg` before it is written. `.gitignore` gets `.trident/` and the table's directories
  that are not ignored yet, appended once under a `# Trident` comment, never duplicated; the
  gate counts an untracked file as a change, so a cache it creates must be ignored.
- **Baseline check**: after writing the file, `init` runs the gate's commands once on the
  project's current `HEAD`, the way the gate will — in a temporary worktree made with the
  file's own `setup`, inside the Codex sandbox — and reports each command with its exit code.
  A command that already fails there is called out: every task's gate would fail on it until
  it is fixed or removed from `gate.commands`. The file is written either way, the temporary
  worktree is always removed, and `--no-check` skips the check; `--dry-run` never runs it.

`scripts/worktree-setup.mjs` is what `setup` runs. The worktree manager starts it in the new
worktree with `TRIDENT_PROJECT_ROOT` and `TRIDENT_WORKTREE` set. It makes the project's
dependency directories usable there without copying them: `node_modules` through the overlay
it already builds, which keeps workspace packages pointing into the worktree, and `.venv` as a
symlink to the project's. It never writes inside the project itself, and leaves anything else
alone.

## 9. The Claude Code plugin

The repository is also a local plugin marketplace, so Claude Code in any project can act as
CEO through Trident.

- **Marketplace**: `.claude-plugin/marketplace.json` at the repository root, with `name`
  `trident-local`, `owner.name` `Trident`, a `description`, and one plugin entry
  `{ "name": "trident", "source": "./plugins/trident", "description": … }`. It is added with
  `claude plugin marketplace add <repository>` and the plugin installed with
  `claude plugin install trident@trident-local`. For this local-directory marketplace Claude Code
  was measured running the plugin in place (`CLAUDE_PLUGIN_ROOT` is the repository's
  `plugins/trident`, although the install is recorded under its plugin cache), but a marketplace
  added from GitHub or a URL runs from Claude Code's own copy, which has no build. So nothing in
  the plugin may rely on a built checkout being next to it.
- **Manifest** `plugins/trident/.claude-plugin/plugin.json`: `name` `trident`, `displayName`
  `Trident`, `version`, `description`, `author.name` `Trident`, and one optional `userConfig`
  option, `trident_root`: type `directory`, title 「Trident 仓库目录」, described as the
  directory that holds `packages/` and `scripts/`, with no `default`. A plugin installed with
  the `claude plugin install` CLI is never shown the configuration dialog, so the option is
  usually unset and the plugin falls back to the **recorded root**: on every start, once it is
  listening, the hub's `bin.ts` writes its own checkout's absolute path, newline-terminated, to
  `repo-root` in its data directory (temporary file, then rename).
- **MCP** `plugins/trident/.mcp.json`: server `trident`, `command` `node`, `args`
  `["${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs"]`, `env` `TRIDENT_ROOT`
  `${user_config.trident_root}`, `TRIDENT_URL` `http://127.0.0.1:4317` and `TRIDENT_CALLER`
  `claude`. The launcher picks the first absolute directory that contains
  `packages/mcp/dist/bin.js` among `TRIDENT_ROOT`, `CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT`, the
  recorded root (data directory resolved exactly as the hub does), and the directory two levels
  above the plugin (a plugin loaded in place). An unset option arrives empty or as the literal
  placeholder and is skipped. It then replaces itself with that bridge through
  `process.execve`, so the pid the MCP client signals is the bridge's. Only when
  `process.execve` is missing, or throws before exec, does it run the bridge as a child sharing
  its stdio, forwarding SIGINT
  and SIGTERM (then SIGKILL to a child still alive 5 s later) and exiting with the child's code
  or dying of its signal. With no candidate it prints a Chinese fix-it line to stderr and exits
  1. Both plugin scripts decide they are the entry point by comparing real paths.
- **Skills** under `plugins/trident/skills/`:
  - `ceo/SKILL.md` is `codex/tasks/T85-ceo-skill.md` copied byte for byte: how to act as CEO
    with the task tools. Claude may load it on its own.
  - `init/SKILL.md` and `doctor/SKILL.md` first settle the Trident directory: the
    `${user_config.trident_root}` option when it is an absolute path, else the recorded root in
    the hub's data directory (non-empty `TRIDENT_DATA_DIR`, else `$XDG_DATA_HOME/trident`, else
    `~/.trident`), else they ask the user.
  - `init/SKILL.md` — `/trident:init`, `disable-model-invocation: true`,
    `argument-hint: [项目目录]`. Sets up the current project, or `$ARGUMENTS`: runs
    `node "<Trident>/scripts/init-project.mjs" <dir> --dry-run`, shows the
    user what it found and would write, and only after the user agrees runs it again without
    `--dry-run`, which also runs the baseline check. A failing baseline command is explained
    with its two ways out: fix it first, or remove it from `gate.commands`.
  - `tasks/SKILL.md` — `/trident:tasks`, `disable-model-invocation: true`. Lists the current
    project's tasks with `trident_task_list` and sums them up in a short table — id, title,
    status, executor, and for a task waiting on a decision its reason — with a suggested next
    decision for each waiting one.
  - `doctor/SKILL.md` — `/trident:doctor`, `disable-model-invocation: true`. Checks and lists,
    each problem with its fix: the hub service
    (`node "<Trident>/scripts/hub-service.mjs" status`), the `codex` command
    (`--version`), the current project's `trident.org.json` through `trident_org`, whether
    `.trident/` is git-ignored there, and `agy` only when the org has it active (reminding
    that the hub needs `TRIDENT_ANTIGRAVITY=1` and of Google's consumer-plan terms). The init
    skill also reminds the user to review and commit the generated `trident.org.json` and
    `.gitignore` before the first task, since the org file is protected.
- **Hook** `plugins/trident/hooks/hooks.json`: `SessionStart`, matcher `startup`, one
  exec-form command hook — `command` `node`, `args`
  `["${CLAUDE_PLUGIN_ROOT}/scripts/session-check.mjs"]`, `timeout` 10. The script prints
  nothing when the session's project (`CLAUDE_PROJECT_DIR`) has no `trident.org.json`. When
  the hub answers `GET /api/ping` with the token from its data directory, resolved exactly
  as the hub's `bin.ts` does, it prints only the project's decisions left waiting for two hours
  or more, if any. When the hub answers with an error or refuses the connection, it prints two
  Chinese lines: the hub is not running, and it is started with `npm run hub -- start` in the
  Trident directory, taken from
  `CLAUDE_PLUGIN_OPTION_TRIDENT_ROOT` when that is an absolute path, else from the recorded
  root, else named generically. It never fails a session: on any error it prints nothing and
  exits 0.

---

## 10. Existing desktop conversations

An endpoint registers an existing Codex Desktop, Claude Code Desktop or Antigravity App
conversation by surface, native ID and host. Its desktop application owns the
conversation, its context and its lifetime. Rooms connect selected endpoints through a
durable mailbox. Enrollment creates a Trident record only. Delivery uses the existing
native conversation without creating a chat or starting a second CLI model process.
Everything Antigravity here (probe, delivery, creation) is off unless the hub runs with
`TRIDENT_ANTIGRAVITY=1` (§2.3a). The one exception is an owner request to create a new visible
Antigravity conversation or Codex thread (see below): the desktop application owns it from the
start, and Trident enrolls it.

### Storage and ownership

`<dataDir>/desktop-messages.sqlite` uses WAL and contains five tables.

| Table | Contents |
|---|---|
| `desktop_owner` | One owner row with PID, process birth signature and a nonce used to release the matching claim on close. |
| `desktop_endpoints` | Endpoint records, pause flags, unique native identities and SHA-256 hashes of endpoint keys. |
| `desktop_rooms` | Room records with members, pause state, reply limit, message allowance and count sent. |
| `desktop_members` | Unique room/endpoint pairs linking both tables and scoping room queries. |
| `desktop_messages` | Sender, recipient, room, per-sender request ID, payload hash, state and message record including body, reply lineage and receipt. |

Only one open store may own the queue. During acquisition it checks the previous PID
against its recorded birth signature (OS start time and command, with Node's time origin
as a fallback for the current process). A matching live owner causes a conflict.
The store must also acquire a SQLite writer lock with `BEGIN IMMEDIATE` in the separate
`<dataDir>/desktop-owner.sqlite`. It holds that transaction for the store's lifetime,
including when process inspection is unavailable. Only after acquisition does it
reconcile interrupted dispatches. The separate lock lets the queue commit normally. The
claim, schema migration and interrupted-dispatch reconciliation commit in one
transaction. If it fails, the rollback also undoes this owner claim. Both connections
are then closed on a best-effort basis and the original error is rethrown, so the same
process can reopen once the fault is fixed.

Under `<dataDir>/desktop-endpoints/<id>/`, the hub writes `binding.json` mode
`0600` with the hub URL, endpoint identity and bearer key. It also writes
`mcp-registration.json` mode `0600` pointing the bridge at that file. Owner enrollment
and new conversation creation use the same publisher inside the SQLite enroll
transaction, before COMMIT.

`desktop-chat.mjs attach` uses the returned `bindingFile` without rewriting either file.
On `conflict`, it can recover one matching version-1 binding from the selected data
directory by surface, native ID and host. Recovery requires matching endpoint IDs, a
non-blank key and a current-user-owned regular file with mode exactly `0600`, opened
without following links. Missing, invalid or ambiguous evidence leaves the conflict.

For Claude, `activity.json` records the native ID, last hook event, busy/idle/offline
state and native parent identity. The hook timestamps the event at process startup, before waiting for the activity
lock. Under the lock, a real Stop advances `lastStopAt` only if its event time in
seconds is newer than the recorded Stop. Later events for that native ID retain it, including SessionEnd.
`listener.json` holds
the hook and parent process identities, heartbeat, expiry and listener status.
`recovery-config.json` pins the Claude identity, workspace, conversation URL and Codex
maintenance endpoint. `recovery.json` records attempts, outcomes and the next eligible time.

The session hook imports the bundled `scripts/desktop_claude_wake.py`. Before writing
configuration, `prepare-claude` checks for an absolute Python 3.9+ executable and
imports the runtime. It binds the native session in the endpoint's private
`.peer-mailbox/messages.sqlite3` and writes `wake-control.json` beside it. The singleton
listener resumes its `after_seq` cursor from `wake-state.json`. Its wake prompt lists
Trident mail IDs and directs Claude to the scoped inbox for the message bodies.

### Messages and native delivery

A send transaction inserts a `queued` message and charges the room once. The unique
key is `(from_id, request_id)`. Repeating it with the same room, recipient, body and
`replyTo` returns the stored message in its current state. A changed payload is a
`conflict`. A root has one hop. Only the recipient of a parent may continue its chain
in the same room. The new message persists the parent ID and incremented hop count.
The room defaults to 12 hops per chain and 128 new messages across all chains. Both
limits and the room's `sent` counter survive restart. Only the owner can renew an
exhausted room allowance by posting `paused: false` to its pause route.

Inbox reads select the oldest unhandled prefix in SQLite `rowid` order. A batch has
at most 100 messages. Before adding a message after the first, the store stops if the
encoded size would exceed `900 * 1024` UTF-8 bytes. The first pending message is always
returned, even if it exceeds the budget. One-row lookahead distinguishes a full final
batch from one with more pending messages. Reads do not mark messages handled or
advance a cursor. For a Claude recipient using its own credential, REST and HTTP MCP
exclude records with a `readAt` before applying the row and byte limits. They snapshot
all IDs on the returned page. The response `finish` callback samples the time in
milliseconds on entry and commits the first `readAt` for each ID still unhandled,
including queued and uncertain messages. An earlier `close` discards the snapshot,
so a retry can return the same page. Owner reads include all unhandled records and
do not record read receipts.
Only accepted, read messages are eligible for settlement. For the same native ID,
`Math.floor(lastStopAt * 1000)` must strictly exceed both `readAt` and the time of
acceptance (the accepted record’s `updatedAt`). A message read while queued therefore
waits for a Stop after acceptance. For older activity records without this field the
hub applies the same millisecond test to `updatedAt` only when the event is Stop. Settlement preserves the
native receipt and adds `handledBy: "turn-end-after-read"`. Automatic handling uses the
same durable native cleanup as explicit ACK. Other endpoints use explicit ACK.

REST counts the compact JSON array, including brackets and commas. It keeps the array
response and sets `X-Trident-Inbox-More` to `true` or `false`. HTTP MCP's
`trident_chat_inbox` keeps the JSON array in the first text block. If more remain, it
adds a second text block explaining how to process this batch and read again. For Claude,
the hint requests another inbox read immediately for the next page. The Claude CLI
prints the pagination hint on stderr and keeps its JSON array on stdout. The HTTP MCP
byte count includes the JSON-RPC envelope, request ID and that extra block,
reserved even for a final batch. It counts JSON escaping of each record inside the
text string as well as commas. The stdio bridge requests `GET /inbox?view=stdio`. For an authenticated
endpoint this JSON view includes the messages, the authenticated surface and a copy of
the response’s `X-Trident-Inbox-More` header. The bridge wraps the array in its first
text block and converts a true header to the same surface-specific hint as HTTP MCP
in a second block. The default REST representation remains an array. `DesktopStore.inbox(id)` remains an
array-returning wrapper over `inboxBatch(id).messages`.

A flush selects the oldest queued message per eligible recipient and probes readiness.
An idle or queue-ready endpoint can claim the message, moving it to `dispatching`.
The transport result is `accepted`, `uncertain` or `failed`. Acceptance records a
native receipt. A thrown delivery error or a dispatch left in progress when the store
reopens becomes `uncertain`. Only queued messages are eligible for automatic delivery.
A recipient may acknowledge a message from its inbox, including before delivery
finishes. The whole ACK batch is validated and marked `handled` transactionally.
Delivery completion only updates a still-dispatching row. For each message, native
ACK cleanup waits for delivery and concurrent cleanups share one promise. Native
mailbox cleanup gets up to three attempts per cleanup, with a 25-second deadline per
attempt. ACK does not send a reply or wake a model.

Every ACK sets `native_ack_pending` in the same transaction that marks the message
`handled`. The flag clears only after the transport's `acknowledge` succeeds. Without an
`acknowledge`, it stays set. Each messenger start reads a single snapshot of pending
messages and retries their cleanup under the same per-cleanup limits. It never
redelivers a message or changes its state. A failure keeps the flag for the next start.
Migrating an older database adds the column as `0`, so messages handled before the
migration are not backfilled.

| Local surface | Readiness and delivery |
|---|---|
| Codex | Pins the thread ID and cwd, checks the read-only thread metadata for the same workspace and a non-archived thread, then uses `codex queue --thread <nativeId> --message <notice>`. The queue can accept work during another turn. Output containing `Queued message` records acceptance. After acceptance it runs `open -g codex://threads/wake/<nativeId>` for a UUID thread ID; the desktop app resumes the thread itself only while its queue is non-empty, without bringing a window forward, and launches in the background if it was not running. The receipt records `wake: 'sent'` or `'failed'`; a failed wake leaves the message queued until the thread is opened and does not change acceptance. `codex queue --resume` is not used because it hands the thread to a standalone app-server daemon outside the desktop app. |
| Claude | Requires matching wake state, a fresh unexpired listener lease, live hook and parent identities, and idle activity for delivery. The hub uses Node SQLite to insert a wake row from codex to claude with the Trident mail ID as request ID. An identical retry returns the same native message ID. Changed content conflicts. Native ACK sets the matching row’s `read_at` idempotently. The session-scoped asyncRewake hook listens for mail. |
| Antigravity | Checks the original conversation, its workspace and idle state in the summaries database and resolves a live desktop daemon. It runs `agentapi send-message <nativeId> <notice>` and records acceptance when the returned recipient ID matches. |

An explicit probe combines the request's abort signal with the messenger's lifetime
signal. Client disconnect or hub shutdown can abort pending native checks. For Claude,
the signal reaches `readClaudeReadiness`, the hook and parent checks in
`nativeProcessMatches`, and their `/bin/ps` commands. After the transport returns, an
aborted probe throws `cancelled` before updating the readiness cache.

### Creating a visible conversation

`POST /conversations` takes `{ surface, title, prompt, model?, cwd?, project? }` from the
owner.
`surface` is `antigravity` or `codex`. Claude is `bad_request`: the owner opens Claude
conversations in the desktop app and enrolls them.

Validation:
- The title must be a non-blank string of 1–200 UTF-16 code units without NUL. It is
  kept as given.
- The prompt is trimmed and must then be 1–20000 code units without NUL.
- The model is an ID matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. For Antigravity
  that includes the tiers `flash_lite`, `flash` and `pro`.
- `project` names a new project folder. Trimmed, it is 1–80 Unicode code points and
  does not start with `.`. The raw value contains no `/`, `\` or Unicode `Cc` control
  character. `project` and `cwd` are mutually exclusive.
- Codex requires `project` or `cwd`, where `cwd` is an absolute path to an existing
  directory. Antigravity accepts `project` and requires `cwd` to be omitted or null.
- Invalid input is `bad_request`.
- Creation also needs the messenger's `repoRoot` and a transport with `create`.
  Without them the request is `agent_unavailable`.

Validation happens before anything native runs. Both surfaces send the prompt prefixed
with one fixed line saying Trident created and enrolled the conversation.

For Antigravity, the transport resolves the live desktop daemon as it does for delivery. It then runs `agentapi new-conversation
--title=<title> [--model=<model>] <prompt>` without a shell. The reply must
have the shape `{ response: { newConversation: { conversationId: '<UUID>' } } }`.
A missing daemon, a failed command or any other reply is `agent_unavailable`, noting
that the conversation may already exist.

The new conversation appears in the app's list and starts on the prompt at once, so
probes report it busy during its first turn. It has no workspace, so the endpoint's
`cwd` is null.

With `project`, the transport creates `<projectsRoot>/<project>` before anything else.
`projectsRoot` defaults to `~/Documents/Trident 项目`, is created if missing and must not
be a symlink. The project directory is created with a non-recursive mkdir, so an existing
name is `conflict` and nothing is reused or overwritten. It then runs `git init -q` there.
The opening gets one more line after the fixed one: the folder path, a note that Trident
created and initialised it, and a request to build the project there and push it forward
autonomously, stopping only for decisions that need the user. Any later failure names
the folder, which is never deleted.

A Codex project also gets `.codex/config.toml` (mode `0644`) with
`sandbox_mode = "workspace-write"` and `[sandbox_workspace_write] network_access = true`.
Before `thread/start`, the app-server's `config/value/write` upserts
`projects."<realpath>".trust_level = "trusted"` in the user's Codex config; a result
other than `ok` fails before any thread exists. The desktop wakes a thread with
`sandbox: null`, so its queued turns follow this trusted project config: the project is
writable and network access is on. This feature does not set an approval policy; the
user's Codex configuration decides it. In the 2026-11-20 test, trust on a parent directory
was not inherited, and with only one of the two pieces queued turns ran read-only. Only project
folders get this config and trust entry; an existing `cwd` is left untouched. The Codex
opening line adds that the directory is writable and networked. Before the opening is
queued or the wake sent, the realpath of the thread's non-archived metadata `cwd` must
equal that of the project folder, or of the requested existing `cwd`. A mismatch fails
with the thread ID, and nothing is queued or woken. Antigravity project chats keep a null `cwd`, because
`agentapi` cannot pin a workspace; the folder appears only in the opening.

For Codex, the transport starts a short-lived `codex app-server` over stdio in `cwd` or
the project folder. It sends `initialize` with client name `trident`, the `initialized`
notification, the trust write for a project, `thread/start { cwd, model? }` and `thread/name/set { threadId, name: title }`. No model
turn runs in that process, and the prompt is never sent to it. Non-JSON lines and
notifications are skipped while it waits for each reply. The process group then gets
SIGTERM, with SIGKILL after 500 ms. The whole exchange is limited to 30 seconds and
follows the request's abort signal.

Threads created this way have source `vscode`, so the desktop sidebar lists them.
`codex exec` threads are hidden there. The transport then runs `codex queue` with the
prefixed prompt and sends the same wake link as delivery, so the desktop app runs the
first turn in its own process. The endpoint's `cwd` is read back from the thread's
non-archived metadata row, the same field probes compare, so a symlinked path enrolls as
the stored real path.

Codex creation errors are `agent_unavailable`:
- Once the thread ID is known from the reply or a `thread/started` notification, every
  failure names it and suggests attaching by hand.
- An unanswered `thread/start` reports that creation is uncertain.
- A rejected `thread/start` or a failure before it reports that no thread was created.
- Some project preparation failures are wrapped as `agent_unavailable`: creating the
  folder, reading its real path, `git init` (via `gitCommand`, default `git`) and
  writing the Codex config. These name the step and say that no thread or conversation
  exists yet, whether the folder was left and its path.
- Some cases keep their own codes: an existing project name is `conflict`, a symlinked
  projects root is `bad_request`, and a cancellation before preparation is `cancelled`.
- Neither the prompt nor app-server output appears in errors.
- A failed wake is not an error.

The shared publisher writes `binding.json` and `mcp-registration.json` (mode `0600`)
to a temporary directory. Renaming it to
`desktop-endpoints/<id>/` publishes both files together. This happens inside the SQLite
enroll transaction, before COMMIT.

Failure handling:
- A failure to publish rolls the endpoint back.
- If COMMIT fails afterwards, the two files are removed on a best-effort basis. The
  directory itself stays.
- A crash between publication and COMMIT can leave files without an endpoint.
- The native conversation is never rolled back.
- Once the conversation exists, an enrollment failure keeps the code of a
  `TridentError` and maps any other error to `internal`.
- The error message names the Antigravity conversation or Codex thread ID so the owner
  can attach it by hand.

The binding's `baseUrl` is the loopback port that received the request.

The response is `{ endpoint }` and never carries the key. Shutdown aborts creations in
flight and waits for them to settle. A cancellation noticed before the native call is
`cancelled`. Once the native call has started, cancellation is reported as
`agent_unavailable`, and the conversation may already exist.

### HTTP routes

All paths below are relative to `/api/desktop`. **Owner** requires hub authentication
and an owner caller. **Endpoint** requires an enrolled endpoint's bearer key. An
endpoint key fixes the acting endpoint. JSON request bodies read by REST or MCP are
limited to 4 MiB (413). Malformed percent encoding in a decoded path parameter is a
`bad_request` (400).

| Method and path | Caller | Operation |
|---|---|---|
| `GET /self` | Endpoint | Return the authenticated endpoint's `id`, `surface`, `nativeId` and `cwd`. |
| `GET /endpoints` | Owner or endpoint | All endpoints for the owner, self and fellow room members for an endpoint. |
| `POST /endpoints` | Owner | Enroll an identity and publish its binding before COMMIT. Return `{ endpoint, key, bindingFile }`. |
| `POST /conversations` | Owner | Create a visible Antigravity conversation or Codex thread, enroll it and write its binding. Return the endpoint without its key. |
| `POST /endpoints/:id/pause` | Owner | Set the endpoint's `paused` flag. |
| `POST /endpoints/:id/probe` | Owner or endpoint | Probe any endpoint as owner, or the key's own endpoint. |
| `GET /rooms` | Owner or endpoint | All rooms for the owner, joined rooms for an endpoint. |
| `POST /rooms` | Owner | Create a room with selected members and optional budgets. |
| `POST /rooms/:id/pause` | Owner | Pause or resume the room and renew its allowance if exhausted on resume. |
| `GET /status` | Owner or endpoint | Return visible endpoints with their last readiness check, or null if unchecked. |
| `GET /inbox` | Owner or endpoint | Read a batch of up to 100 unhandled messages for the owner's `?endpoint=` or the key's own endpoint. Return an array and `X-Trident-Inbox-More`. |
| `POST /send` | Owner or endpoint | Enqueue from the owner's supplied `from` or the key's own endpoint. |
| `POST /ack` | Owner or endpoint | Acknowledge 1–100 IDs as the owner's supplied `endpoint` or the key's own endpoint. |
| `GET /messages/:id` | Owner or endpoint | Inspect any message as owner, or one the endpoint sent or received. |
| `POST /flush` | Owner | Run a delivery pass. |
| `POST /mcp` | Endpoint | Stateless JSON-RPC MCP transport for the six scoped chat tools. |

### Desktop MCP bridge

`TRIDENT_DESKTOP_BINDING` selects stdio bridge mode and names the private, user-owned
binding file. The bridge uses its endpoint key and loopback hub URL. A task lead cannot
combine this mode with its lead bridge. The tools are `trident_chat_members`,
`trident_chat_rooms`, `trident_chat_inbox`, `trident_chat_send`, `trident_chat_ack`
and `trident_chat_status`.

Claude's workspace-level `.mcp.json` can expose the registration to other conversations
in the same directory. Every stdio tool call therefore checks identity before forwarding
the operation. The bridge first reads local activity. For Claude it requires a matching
native ID and busy or idle activity. Offline activity is rejected. Like the hook, it
walks up to 12 processes starting at its parent, stopping at the nearest executable
whose basename is exactly `claude`. Its PID, start time and full command must match the
hook's native parent. Non-Claude endpoints may lack an activity file. When one exists
the same evidence checks apply.

After the local check, the bridge obtains the key's identity from `GET /self`, validates
the response and checks its endpoint ID against the binding. It caches the confirmed
identity in this process and checks the observed native ID against it on each call.
Missing required evidence, malformed records, mismatches and an unsuccessful initial
hub lookup all fail closed. The next call can retry an unsuccessful lookup.

### Claude listener recovery

Recovery runs on an offline probe during a delivery pass for queued mail to a local
Claude endpoint. The recipient, sender and room must be active. The private recovery
configuration must match the endpoint, native ID and cwd, pin a Claude conversation URL,
and name an active local Codex endpoint in the same room.

1. On the first attempt, a matching live Claude parent permits passive rearming. Before
   writing settings, recovery checks the settings directory and file, the existing
   `ConfigChange` hook for `local_settings` and the native ID, and the shape of `env`.
   It atomically changes `TRIDENT_LISTENER_REARM` in `.claude/settings.local.json`.
   The genuine hook checks event scope and preserves busy activity. This path can run
   while locked. A live busy parent suppresses subsequent maintenance attempts.
2. Otherwise recovery checks the macOS console before queuing GUI maintenance. A locked
   or unavailable desktop records `desktop_unavailable`, retains the queued message and
   defers the next check by five seconds without spending an attempt. When the console
   is available, `codex queue` sends a maintenance instruction to the pinned helper,
   omitting the peer message body. When the reply contains `Queued message`, the
   default queue sends the same background wake link as Codex delivery, so an unloaded
   helper thread starts at once. A failed wake is ignored. The instruction directs the helper to open
   the original Claude conversation and verify the visible title and pinned URL with fresh
   screenshot and accessibility evidence before typing. Disagreement requires stopping with
   drafts intact.
3. Before recording intent, and again before replacing settings or invoking the
   maintenance queue, recovery rereads current state. The message must still be queued
   for the same recipient in the same room. That room must not be paused and must still
   contain the recipient and the maintenance endpoint. The sender, recipient and
   maintenance endpoints must not be paused. A check that fails before intent is
   recorded returns at once. One that fails after the intent is written restores the
   previous recovery record, or removes the new one. Neither spends an attempt. Nothing
   is rechecked between a successful queue and the wake that follows it. After
   preflight, recovery checks cancellation, records `dispatching` intent and
   checks cancellation again before replacing settings or invoking the helper. An abort
   at this point restores the previous recovery record, or removes the new record if none
   existed. A failed atomic settings replacement also restores the prior state. Once a
   queue call may have taken effect, an error or unrecognised reply records `uncertain`.
   Neither `uncertain` nor interrupted `dispatching` intent is replayed.
4. An outage has at most three attempts. The persisted next-attempt delays are one, two
   and four minutes. A queued maintenance request records `maintenance_queued`. A later
   verified idle or busy listener resets the outage budget.

## 11. Claude Code conversations

Trident's `claude` employee and Claude Code desktop's Code tab store conversations the same
way: one transcript per conversation at `<claude config>/projects/<cwd slug>/<nativeId>.jsonl`
(`<claude config>` is `$CLAUDE_CONFIG_DIR`, else `~/.claude`). A Trident Claude session's
`externalId` is that `nativeId`. This section lets the owner see the machine's Claude
conversations in Trident, hand a Trident conversation to the desktop app, and continue a
desktop conversation in Trident, with both sides writing the one transcript.

Measured on 2026-11-25 (desktop 6.28899.6, SDK 0.3.293):

- The desktop sidebar lists only its own records
  (`~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`,
  each naming a `cliSessionId` and any `priorCliSessionIds`). A conversation the SDK started
  appears there only after `claude://resume?session=<nativeId>` imports it; the desktop then
  continues the same transcript under the same id. It refuses the import while a live process
  holds the conversation, and titles an import that only has an `ai-title` "Untitled".
- Every live Claude Code process registers `<claude config>/sessions/<pid>.json` with its
  `sessionId` and deletes it on exit. Idle desktop processes stay registered for hours (37 h
  seen), and so does a hub `claude` process until its session is closed.
- A process holding a conversation does not see turns another process appends. Its next turn
  forks the chain and the other turn drops out of the conversation for good: every later
  resume follows the newest leaf. Only prevention works.

### Reading

`@trident/core` reads through `@anthropic-ai/claude-agent-sdk` (the version
`@agentclientprotocol/claude-agent-acp` pins): `listSessions` for the list,
`getSessionMessages(…, { includeSystemMessages: true })` for history, `getSessionInfo` for
one conversation and `renameSession` for the title. It never parses transcripts itself and
never loads one through ACP: `session/load` starts a Claude process, which would then hold
the conversation.

- **Project.** Walking up from `cwd`, the first directory with a `.git` entry is the root; a
  `.git` file pointing into `<main>/.git/worktrees/<name>` makes `<main>` the root, so
  worktrees and sub-folders (the desktop opens this repository at `node_modules/@trident`)
  fold into their repository. A missing directory is walked from its nearest existing
  ancestor. No `.git` on the way: the root is `cwd` itself. `name` is the root's base name.
- **Desktop record.** Read-only and best-effort: every `local_*.json` under the store above
  maps its `cliSessionId` and `priorCliSessionIds` to `{ listed: true, archived: isArchived }`.
  Unreadable store or not macOS: `desktop` is null for every conversation; an unreadable
  record is skipped.
- **Holders.** Every `<claude config>/sessions/<pid>.json` whose `sessionId` is the
  conversation and whose `pid` is alive (`kill(pid, 0)` succeeds or fails with `EPERM`).
  Unparseable entries are ignored.
- **History.** Messages map to events in order: user text → `message` `user`; assistant
  text → `message` `assistant`; thinking with text → `message` `thought`; `tool_use` →
  `tool.call` (`toolCallId` = its id, `title` = tool name plus a one-line summary of the
  input, `toolKind` from the tool name, `status` `completed`, `input`); `tool_result` →
  `tool.update` (`completed`, or `failed` when `is_error`, `output` its text); an image →
  the text `[图片]`. Strings in `input` and `output` are cut at 4000 characters. Messages
  with `is_meta` and system messages are skipped. A message with `isCompactSummary` is not
  shown and sets `compacted` (the SDK returns only what follows the last compaction). An
  event's `ts` is the message's `timestamp` (0 when absent). At most the last 400 messages
  are converted; `omitted` counts the rest.

### Sharing mode

A `claude` session tagged `claude:shared` (`CLAUDE_SHARED_TAG`) is shared with Claude Code:

- Before every turn the hub releases the conversation if it still holds it, then refuses the
  turn with `conflict` while any other live process holds it, naming the holder (the desktop
  app, or another program and its pid). Once the resume has started Trident's own process,
  it reads the registry again before appending the user message: a holder that is not an SDK
  process (the desktop app, a CLI) means the desktop took it in between, and the turn is
  released and refused the same way.
- After every turn, whatever its outcome, the hub closes the adapter session (`session/close`,
  bounded to 10 s) and waits up to 5 s for the processes that held it to leave the registry.
  Each turn therefore resumes the transcript fresh and sees whatever the desktop wrote in
  between. A failed release is an `error` event (`adapter_failed`) before `turn.end`; the next
  turn retries it, and until then a remaining process blocks it like any other holder. A
  session closed or deleted while its turn ran is released all the same; close and delete wait
  for a turn that is being admitted.
- A model or effort change on a session the hub does not hold only updates the record; the
  next resume applies it.
- The tag belongs to the hub, like the opener tag: tags a request supplies never add or drop
  it, and `PATCH` keeps what the record has.

The desktop app does not check holders before its own turns in a conversation it already
lists. A message sent there while a Trident turn runs can still fork the transcript; the UI
says so next to the composer.

### Handing a session to the desktop

`hub.shareWithClaudeDesktop(sessionId)` (`POST /api/sessions/:id/share`): the session must be
a `claude` session that is not running, closed, a task's (`task:` tag) or a lead's
(`leadTaskId`), and its transcript must exist (`bad_request` "先聊一轮再交给桌面版" otherwise).
The hub tags it `claude:shared` (the same `session.updated` patch carries `externalId`, which
`session.created` does not, so every client can read the history), releases it as above, and —
when the desktop does not list the conversation yet — refuses with `conflict` while a holder
remains (the desktop would refuse the import), then writes the session title as the
transcript's custom title. Last it runs `/usr/bin/open -g claude://resume?session=<nativeId>`
on macOS. `openInClaudeDesktop` on a conversation bound to an open Trident session does all of
this through `share`, so the desktop never imports a conversation Trident still treats as its
own. It returns `ClaudeDesktopOpen`; elsewhere `opened` is false and the UI shows the
link. The session stays in Trident and keeps working in sharing mode.

### Continuing a conversation in Trident

`hub.adoptClaudeConversation(nativeId, openedBy)` (`POST /api/claude/conversations/:id/adopt`)
binds a conversation to a Trident session. An open Trident session whose `externalId` is that
id is returned with the tag added; a closed one is reopened (`idle`). Either is first held to
the same eligibility as `share` (not a task's or a lead's), its transcript must exist and its
directory must pass the working-directory rule. Otherwise a new record:
agent `claude`, `externalId` = `nativeId`, `cwd` = the conversation's directory after the
working-directory rule (§1 Sessions; a refused directory is `bad_request`), title = the
conversation's title, `status` `idle`, `model`/`effort` null, tags `claude:shared` and the
opener tag, `access` `workspace-write`, `hubTools` true. No process starts until the first
turn. The record publishes `session.created` and the tag update like any new session.

### HTTP routes

All owner-only (`forbidden` for an agent caller). `/api/claude/conversations/:id` takes the
native UUID; `/api/sessions/:id/share` and `/api/sessions/:id/park` a Trident session id
(`bad_request` otherwise).

| Route | Answer |
| --- | --- |
| `GET /api/claude/conversations` | `ClaudeConversation[]`, newest first |
| `GET /api/claude/conversations/:id` | `ClaudeConversationHistory`; unknown id `session_not_found` |
| `POST /api/claude/conversations/:id/adopt` | the bound `SessionRecord` |
| `POST /api/claude/conversations/:id/open` | `ClaudeDesktopOpen` (no state change in Trident) |
| `GET /api/claude/conversations/:id/holders` | `ClaudeHolder[]`: the registry only, no transcript read |
| `POST /api/sessions/:id/park` | the `SessionRecord` with its new `parkedPrompt` |
| `DELETE /api/sessions/:id/park` | `{ text: string \| null }` |
| `POST /api/sessions/:id/share` | `{ session: SessionRecord } & ClaudeDesktopOpen` |

The Studio lists conversations Trident does not have a session for under the `claude`
employee, in a folded 「桌面版对话」 group by project, hiding the ones the desktop archived;
the desktop's folder-less chats (`…/Claude/scratch-workspaces/…`) share one group. One opens
read-only with 「在 Trident 里接着聊」 and 「在桌面版打开」. A `claude:shared` session shows the
transcript's history (refreshed after each turn and every 15 s while visible) followed by
the running turn's live events; its 「⋯」 menu item 「在 Claude 桌面版继续」 (「在桌面版打开」
once shared) calls `share`.

While a shared session is visible and idle the Studio reads its holders every 5 s
(`/holders`, one read at a time per conversation; answers are ordered by request, so an older
one never replaces a newer one, and a history read's holders — or its failure — count too).
Each time the conversation is shown or the page becomes visible again, until the first answer
since then, and whenever the latest answer says another process holds it, the composer will not
send — neither will 「重试」 or a held queued prompt's 「现在发送」; nor while a park request is
on its way. When the latest read failed, sending is left to the hub's own check. A closed
session neither polls nor offers the two buttons that take the draft elsewhere, and while
Trident's own turn runs (its process is then the holder) they are not offered either:

- 「带到桌面版发」 copies the draft to the clipboard (the async clipboard API, else the older
  copy command) and calls `share` (which opens the conversation in the desktop app). The draft
  is cleared only when both the copy and the open succeeded; a failed copy still opens the
  conversation and asks the owner to copy by hand. 「等它空了再发」 is disabled while it runs.
- 「等它空了再发」 parks the draft on the session in the hub (see Parked prompts). The Studio
  takes the draft out of the composer before the request (and puts it back if the hub refuses),
  refuses a draft with an `@` relay, and shows the parked text with 「放回输入框」 (unpark, back
  into the composer). With a prompt already waiting, the button replaces it with the composer's
  text. Park and unpark never run at the same time; without a live connection the Studio
  refreshes the session list after either.

Concurrent `hub.claudeHolders` calls for one conversation share one read, and each caller waits
at most 10 s for it (`timeout`; the read stays shared until it settles). It first releases a
shared session that is neither running nor closed but
that the hub still holds (an after-turn release that failed), so the Studio never waits on
Trident's own process. That release runs inside the same per-conversation admission as
turns, share and adopt, so it can never close a turn being admitted. A close that outlives its
10 s deadline stays tracked until it settles; no second close starts against the same session
meanwhile.

### Parked prompts

`hub.parkPrompt(sessionId, text)` (`POST /api/sessions/:id/park`, body `{ text }`) stores one
message on a `claude:shared` session that is not closed, as `SessionRecord.parkedPrompt`
(`{ text, parkedAt, error: null }`, persisted with the record and published as a
`session.updated` patch, so every Studio window sees the same one). `text` must be non-blank
(`bad_request`); a newer park replaces a waiting one; parking while the hub is sending the
current one is `session_busy`. `hub.unparkPrompt(sessionId)` (`DELETE /api/sessions/:id/park`)
clears it and returns `{ text }` (`text` null when there was none), also `session_busy` while
sending. Both are owner-only.

The hub alone sends parked prompts, so no window, reload or lost response can send one twice.
Every 5 s, for each session with a waiting parked prompt (`error` null) and no attempt already
under way for it (attempts run per session, so a stalled conversation holds up no other), inside that
conversation's admission: the session must still be shared and `idle` (or `error`: a failed
last turn does not stop the next) with no turn of its own still settling, the hub asks for its
own hold to be released as above (a release that fails, or an earlier close still settling,
leaves the prompt waiting), and the registry must show no holder. The hub then starts the turn exactly
like `prompt` (all its checks apply). Once the turn is accepted the parked prompt is cleared;
`conflict` or `session_busy` leave it waiting; any other refusal stops it with that `error`.
Closing the session stops a waiting parked prompt with the error 「会话已关闭，没有发出」 (it is
kept, so the owner can take it back, and a later adopt will not send it); deleting the session
drops it. After a hub restart the stored parked prompts wait again.

Known limits: relays, exports and search read Trident's own event log, so turns the desktop
wrote (and history from before adoption) are not in them; the SDK hands back nothing from
before the last compaction; history `seq` restarts at 1 on every read, so an open fold can
attach to another row once the 400-message window moves. The tag was ordinary before this section;
stores that predate it must not carry it. Parked prompts assume one hub per data directory;
a foreign SDK process that attaches in the moment between resume and the post-resume check
passes as Trident's own; a park whose reply is lost and that the owner repeats after the first
was delivered is sent again; a hub crash between accepting a parked turn and handing it to the
adapter loses that turn (as for any prompt).
