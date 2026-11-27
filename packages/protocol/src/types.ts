/**
 * The Trident wire vocabulary: agents, sessions, and the single normalised
 * event stream every adapter produces.
 *
 * @module @trident/protocol/types
 */

// ── agents ──────────────────────────────────────────────────────────────────

/** Stable agent identifier: 'dsh' | 'claude' | 'codex', or a user-defined one. */
export type AgentId = string

/** Which runtime family an agent belongs to. */
export type AgentKind = 'dsh' | 'claude' | 'codex' | 'gemini' | 'antigravity'

/** How Trident talks to the backing process. */
export type TransportKind = 'acp' | 'codex-exec' | 'antigravity-exec'

/** Everything needed to start and label one agent backend. */
export type AgentDescriptor = {
  id: AgentId
  kind: AgentKind
  label: string
  /** Short human blurb rendered under the agent chip. */
  blurb: string
  /**
   * What this agent can do to files in a session's working directory, in the
   * user's language, worded from how the runtime is actually configured rather
   * than what it could do in principle. The runtimes behave nothing alike here —
   * one edits without asking, one asks before every write, one cannot write at
   * all — and a single "ask" policy in the UI read as though they matched.
   */
  fileAccess?: string
  /** True when this backend accepts image blocks in user prompts. */
  acceptsImages?: boolean
  transport: TransportKind
  command: string
  args: string[]
  /** Extra env merged over the inherited environment. */
  env?: Record<string, string>
  /** Env var names removed before spawning (e.g. Claude Code's nesting guard). */
  unsetEnv?: string[]
  /**
   * Env var name → file path (`~/` allowed). The file's trimmed content becomes the
   * variable's value when the agent is spawned. For API keys, which must never sit
   * in a descriptor, the repo, logs or API responses; it overrides `env`. A missing
   * or empty file leaves the variable unset and the agent unauthenticated.
   */
  envFromFile?: Record<string, string>
  /** Working directory used when a session does not name one. */
  defaultCwd?: string
  /** Model id used for new sessions when the caller does not pick one. */
  defaultModel?: string | null
  enabled: boolean
}

/** Result of probing one agent's binary and credentials. */
export type AgentHealth = {
  id: AgentId
  installed: boolean
  version: string | null
  /** null when the runtime gives no cheap way to tell. */
  authenticated: boolean | null
  /** Human-readable one-liner; the UI shows this verbatim on hover. */
  detail: string
  /** Remediation hint shown when `installed` or `authenticated` is false. */
  remedy: string | null
  checkedAt: number
}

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

/** One provider usage snapshot; only Antigravity reports it today. */
export type QuotaUsage = {
  agentId: AgentId
  checkedAt: number
  groups: Array<{
    name: string
    /** Base model ids this group covers, resolved through the agent's catalog. */
    models: string[]
    buckets: Array<{ id: string; window: string; remainingFraction: number; resetsAt: number | null; disabled: boolean }>
  }>
}

/** One selectable model, flattened from whatever the runtime advertises. */
export type ModelOption = {
  /** Opaque value handed straight back to the runtime. */
  value: string
  name: string
  group?: string
  description?: string
}

/**
 * One selectable thinking effort ("low", "high", …), flattened from whatever the
 * runtime advertises. Mirrors `ModelOption`: the value is opaque and goes straight
 * back to the runtime, the name is what a person reads.
 */
export type EffortOption = {
  value: string
  name: string
  description?: string
  /**
   * The model values this effort is offered for. Absent means every model of the
   * agent. Codex needs it: its catalog lists, per model, which levels exist
   * (some models have no `ultra`, older ones stop at `xhigh`).
   */
  models?: string[]
}

// ── sessions ────────────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'running' | 'error' | 'closed'

/**
 * What a session's turns may do to its working directory. `read-only` exists
 * for task reviewers: a reviewer that could edit the code it is judging is not
 * an independent check.
 */
export type SessionAccess = 'workspace-write' | 'read-only'

/** One conversation with one agent, as Trident stores it. */
export type SessionRecord = {
  id: string
  agentId: AgentId
  /** The runtime's own session id; null until the backend has minted one. */
  externalId: string | null
  cwd: string
  title: string
  status: SessionStatus
  model: string | null
  /** Thinking effort the session runs with. Absent or null means the agent's own default. */
  effort?: string | null
  createdAt: number
  updatedAt: number
  lastStopReason: string | null
  error: string | null
  tags: string[]
  /** Absent on sessions stored before access modes existed, which means `workspace-write`. */
  access?: SessionAccess
  /** Whether the agent can reach the hub's MCP tools from this session. Absent means true. */
  hubTools?: boolean
  /**
   * Set on a lead task's worker session: its hub tools are cut down to directing that
   * lead's sub-tasks. Absent or null on every other session.
   */
  leadTaskId?: string | null
  /**
   * The runtime's own id for resuming, when it is not `externalId`. Codex mints
   * its thread id only during the first turn, and while that id lived only in
   * the adapter's memory, every Codex session from before a restart failed on
   * its next message.
   */
  resumeId?: string | null
  /**
   * A message the owner parked on a `claude:shared` session (「等它空了再发」): the hub sends it
   * once no other process holds the conversation (contract §11). Absent or null when none.
   */
  parkedPrompt?: ParkedPrompt | null
}

/** A message waiting on a shared Claude session until nobody else holds the conversation. */
export type ParkedPrompt = {
  text: string
  parkedAt: number
  /** Why the hub stopped trying to send it; null while it still waits. */
  error: string | null
}

/** Options accepted when opening a session on an agent. */
export type CreateSessionOptions = {
  cwd: string
  model?: string | null
  /** Thinking effort to start with; an agent that offers none ignores it. */
  effort?: string | null
  title?: string
  /** MCP servers handed to the agent at session creation (ACP transports only). */
  mcpServers?: McpServerSpec[]
  tags?: string[]
  /**
   * Default `workspace-write`. An adapter that cannot guarantee `read-only`
   * throws `not_supported` rather than opening a session that can write anyway.
   */
  access?: SessionAccess
  /**
   * `false` opens the session without the Trident MCP bridge, so the agent
   * cannot reach back into the hub. Task sessions use it: a worker that can
   * assign work of its own turns one task into an unbounded tree. An adapter
   * that cannot switch the bridge off throws `not_supported`. Default true.
   */
  hubTools?: boolean
  /**
   * Opens the bridge in lead mode for this lead task: only the task tools, every task it
   * assigns becomes one of that lead's sub-tasks, and waiting on a task is refused. Needs
   * `hubTools` true; an adapter that cannot pass it to the bridge throws `not_supported`.
   */
  leadTaskId?: string | null
}

/** An MCP server declaration passed through to an ACP agent. */
export type McpServerSpec =
  | { type: 'stdio'; name: string; command: string; args: string[]; env?: { name: string; value: string }[] }
  | { type: 'http'; name: string; url: string; headers?: { name: string; value: string }[] }

// ── content ─────────────────────────────────────────────────────────────────

/** An attached image with raw base64 data and no data URI prefix. */
export type ImageInput = { mimeType: string; data: string }

/** The content shapes Trident carries between agents. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource_link'; name: string; uri: string }

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** One choice offered when an agent asks permission to run a tool. */
export type PermissionOption = {
  optionId: string
  name: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

// ── the unified event stream ────────────────────────────────────────────────

/** Display/audit attribution; absent `from` means the owner or an event stored before attribution existed. */
export type MessageFrom = {
  actor: TaskActor | 'hub'
  /** `task` is reserved for task prompts sent by the supervisor. */
  via: 'prompt' | 'relay' | 'broadcast' | 'task' | 'pipeline'
  /** Initiating session, present for relay. */
  sessionId?: string | null
}

/**
 * Every adapter normalises its runtime's output into these events. `sessionId`
 * is always a Trident id — adapters emit external ids and the registry rewrites
 * them before anything reaches the bus.
 */
export type TridentEvent =
  | { kind: 'session.created'; sessionId: string; agentId: AgentId; cwd: string; title: string }
  | { kind: 'session.updated'; sessionId: string; patch: Partial<SessionRecord> }
  | { kind: 'turn.start'; sessionId: string; promptId: string }
  | { kind: 'message.delta'; sessionId: string; role: 'assistant' | 'thought'; text: string }
  | {
      kind: 'message'
      sessionId: string
      role: 'user' | 'assistant' | 'thought'
      content: ContentBlock[]
      /** Optional display/audit attribution; omitted for owner or legacy messages. */
      from?: MessageFrom
    }
  | {
      kind: 'tool.call'
      sessionId: string
      toolCallId: string
      title: string
      toolKind: string
      status: ToolStatus
      input?: unknown
    }
  | {
      kind: 'tool.update'
      sessionId: string
      toolCallId: string
      status: ToolStatus
      title?: string
      content?: ContentBlock[]
      output?: unknown
    }
  | {
      kind: 'permission.request'
      sessionId: string
      requestId: string
      toolCallId: string | null
      title: string
      options: PermissionOption[]
    }
  | {
      kind: 'permission.resolved'
      sessionId: string
      requestId: string
      optionId: string | null
      outcome: 'selected' | 'cancelled'
      decidedBy: 'user' | 'policy'
    }
  | {
      kind: 'usage'
      sessionId: string
      used: number | null
      max: number | null
      /** The part of `used` that was input read from the provider's prompt cache; only runtimes that report it set it. */
      cached?: number
    }
  | {
      /**
       * Raised by the hub, never by an adapter: a running turn has produced no
       * event for `idleMs`. Repeats each time another threshold passes without
       * one; any later event on the session means the turn is moving again,
       * except `session.updated`, which changes the record, not the turn.
       */
      kind: 'turn.stall'
      sessionId: string
      promptId: string
      idleMs: number
      /** What usually causes this for the session's agent, in the user's language. */
      hint: string | null
    }
  | { kind: 'turn.end'; sessionId: string; promptId: string; stopReason: string }
  | {
      kind: 'error'
      sessionId: string | null
      message: string
      code?: string
      /** This turn's reset metadata in epoch milliseconds; rate_limit_meta certifies its latest status is rejected. */
      quota?: { resetsAt: number | null; window: string | null; source: 'rollout' | 'rate_limit_meta' }
    }
  | {
      kind: 'log'
      sessionId: string | null
      agentId: AgentId | null
      level: 'debug' | 'info' | 'warn' | 'error'
      text: string
    }
  | { kind: 'agent.health'; health: AgentHealth }
  | { kind: 'relay'; fromSessionId: string; toSessionId: string; chars: number; note: string }
  | { kind: 'pipeline.update'; runId: string; status: PipelineRunStatus; steps: PipelineStepState[] }
  /** The whole record after every change; tasks are few and small, so no patches. */
  | { kind: 'task.update'; taskId: string; task: TaskRecord }
  /** A step was opened or changed. */
  | { kind: 'task.step'; taskId: string; step: TaskStep }
  /** Published after one member/model hold changes; hold null clears only that key. */
  | { kind: 'quota.update'; agentId: AgentId; model: string | null; hold: QuotaHold | null }

/** Discriminant union tag of {@link TridentEvent}. */
export type TridentEventKind = TridentEvent['kind']

/** A {@link TridentEvent} after the store has given it a per-session sequence. */
export type StoredEvent = TridentEvent & { seq: number; ts: number }

/** `Omit` that distributes over a union instead of collapsing it. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Events only the hub raises. An adapter emitting one would have it filed under a session as if the agent had said it. */
export type HubOnlyEventKind = 'turn.stall' | 'task.update' | 'task.step' | 'quota.update'

/** A {@link TridentEvent} an adapter may emit, with its Trident session id stripped off. */
export type AdapterEventPayload = DistributiveOmit<
  Exclude<TridentEvent, { kind: HubOnlyEventKind }>,
  'sessionId'
>

/**
 * What an adapter emits: a payload keyed by the runtime's OWN session id.
 * `externalId: null` means the event is not attributable to one session
 * (process-level logs, health, spawn failures). The registry rewrites
 * `externalId` into a Trident `sessionId` before the event reaches the bus.
 */
export type AdapterEvent = { externalId: string | null; event: AdapterEventPayload }

// ── orchestration ───────────────────────────────────────────────────────────

/** Which slice of a source transcript a relay carries. */
export type RelayInclude = 'last-assistant' | 'last-turn' | 'whole'

export type RelayRequest = {
  fromSessionId: string
  /** Reuse this session on the target agent; otherwise a new one is opened. */
  toSessionId?: string
  toAgentId?: AgentId
  include?: RelayInclude
  /** Prepended to the carried transcript as the actual instruction. */
  instruction?: string
  cwd?: string
  /** Block until the target agent finishes its turn. */
  wait?: boolean
  timeoutMs?: number
}

export type RelayResult = {
  fromSessionId: string
  toSessionId: string
  promptId: string
  chars: number
  /** Present only when `wait` was true. */
  reply?: string
  stopReason?: string
  /**
   * Why the turn failed, when it did. A turn that ends in an error still ends
   * normally as far as the caller is concerned — without this the caller sees a
   * successful relay whose reply happens to be empty.
   */
  error?: string
}

export type PipelineStep = {
  id: string
  agentId: AgentId
  /** Mustache-lite template: `{{vars.x}}` and `{{steps.<id>.output}}`. */
  prompt: string
  cwd?: string
  model?: string | null
  continueOnError?: boolean
  timeoutMs?: number
}

export type PipelineSpec = {
  id: string
  name: string
  description?: string
  /** Variable names the run must supply. */
  vars: string[]
  steps: PipelineStep[]
  createdAt: number
}

export type PipelineRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export type PipelineStepState = {
  id: string
  agentId: AgentId
  status: PipelineRunStatus
  sessionId: string | null
  output: string | null
  error: string | null
  startedAt: number | null
  endedAt: number | null
}

export type PipelineRun = {
  id: string
  pipelineId: string
  status: PipelineRunStatus
  vars: Record<string, string>
  steps: PipelineStepState[]
  startedAt: number
  endedAt: number | null
  error: string | null
}

export type BroadcastRequest = {
  text: string
  agentIds: AgentId[]
  cwd: string
  /** Optional per-agent model overrides; agents not listed use their default model. */
  models?: Record<AgentId, string>
  wait?: boolean
  timeoutMs?: number
}

export type BroadcastResult = {
  results: { agentId: AgentId; sessionId: string; reply?: string; error?: string; stopReason?: string }[]
}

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

/**
 * Tag the hub keeps on a Claude session it shares with Claude Code desktop: the hub never
 * holds its process between turns and refuses a turn while another process holds it.
 */
export const CLAUDE_SHARED_TAG = 'claude:shared'

/** A live Claude Code process holding a conversation, from `~/.claude/sessions/<pid>.json`. */
export type ClaudeHolder = {
  pid: number
  /** `claude-desktop`, `sdk-ts`, `cli`, …; null when the entry does not say. */
  entrypoint: string | null
  /** `idle` or `busy` as the process last wrote it; null when absent. */
  status: string | null
}

/** One Claude Code conversation stored on this machine (`~/.claude/projects`), whoever started it. */
export type ClaudeConversation = {
  /** Claude's own session id: the transcript's file name and the id `resume` takes. */
  nativeId: string
  title: string
  /** Working directory the transcript records; null when it records none. */
  cwd: string | null
  /** The repository the directory belongs to (worktrees and sub-folders fold in); null without `cwd`. */
  project: { root: string; name: string } | null
  createdAt: number | null
  updatedAt: number
  /** Claude Code desktop's own record of it; null when that store cannot be read (not macOS, moved, changed). */
  desktop: { listed: boolean; archived: boolean } | null
  /** Live processes holding it right now; empty when none. */
  holders: ClaudeHolder[]
  /** The Trident session bound to it (its `externalId`), if one exists and is not closed. */
  sessionId: string | null
}

/** A Claude conversation's history, normalised into Trident events (see contract §11). */
export type ClaudeConversationHistory = {
  conversation: ClaudeConversation
  /** `message` / `tool.call` / `tool.update` events; `sessionId` is the native id, `seq` counts from 1, `ts` is the message time or 0. */
  events: StoredEvent[]
  /** The transcript was compacted: everything before the last compaction is only in Claude Code itself. */
  compacted: boolean
  /** Messages left out at the start because of the size limit (after compaction). */
  omitted: number
}

/** What `POST /api/sessions/:id/share` and `POST /api/claude/conversations/:id/open` report. */
export type ClaudeDesktopOpen = {
  /** `claude://resume?session=<nativeId>`. */
  url: string
  /** Whether the hub asked macOS to open it; false when it cannot (not macOS). */
  opened: boolean
}

/** Token totals rolled up from `usage` events. Absent numbers are 0, never null. */
export type UsageReport = {
  since: number
  total: { used: number; turns: number }
  byAgent: { agentId: AgentId; used: number; turns: number; sessions: number }[]
}

// ── organisation ────────────────────────────────────────────────────────────
//
// A project's `trident.org.json` says who is who: which agent is the CEO, the
// director, the engineer, and how their work is checked. The hub enforces it —
// before this, the hierarchy existed only as a convention the coordinating
// agent kept in its head, and every agent could direct every other.

/** A level in the org chart. Work flows from higher to lower ranks only. */
export type OrgRole = 'ceo' | 'director' | 'engineer'

/** How hard a task is; picks the member's model for it. */
export type TaskTier = 'simple' | 'core'

/**
 * How a task is carried out. `solo`: the assignee does all of it. `lead`: the assignee
 * may split it into sub-tasks for members ranked below it, does the rest itself, and
 * hands back one integrated change — so the member who assigned it reads one report
 * instead of one per piece.
 */
export type TaskMode = 'solo' | 'lead'

/** Per-member spending limits, counted per local calendar day. */
export type OrgBudget = {
  /** Most tasks this member may be assigned per day. */
  tasksPerDay?: number
  /** Token ceiling per day, from the `usage` events its runtime reports. Runtimes that report none are never limited by it. */
  tokensPerDay?: number
}

/** One seat in the org chart. */
/** A day of the week, for {@link ScheduleWindow}. */
export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

/** A weekly stretch of time in UTC, from `from` (inclusive) to `to` (exclusive) on each of `days`. */
export type ScheduleWindow = {
  days: Weekday[]
  /** `HH:MM`, UTC. */
  from: string
  /** `HH:MM`, UTC, after `from`; `24:00` ends the day. */
  to: string
}

/** When the hub may start a member on a task. */
export type OrgSchedule = {
  /** Windows to stay out of, such as a provider's peak-price hours. */
  avoid: ScheduleWindow[]
  /** Minutes that must be left before the next window for a task to start. Defaults to 60. */
  minRunwayMinutes?: number
}

export type OrgMember = {
  agentId: AgentId
  role: OrgRole
  /** Shown in the UI, in the user's language, e.g. 「代码总监」. */
  title: string
  /**
   * `external` members call into the hub over MCP and are never started by it
   * — the CEO is the agent the user is talking to. `hub` members are the ones
   * the hub opens task sessions on.
   */
  reach: 'external' | 'hub'
  /** An inactive member keeps its seat but is given no work. */
  active: boolean
  /** Who reviews the tasks this member implements first (the peer review): an active `hub` member. Omitted means no review. */
  reviewedBy?: AgentId
  /** Peer reviewer used instead of `reviewedBy` while that reviewer is under an effective quota hold for the model it would review with. Requires `reviewedBy`; an active `hub` member different from it. */
  reviewFallback?: AgentId
  /**
   * Who reviews them second, after `reviewedBy` has approved: an active `hub` member. It sees
   * the first reviewer's verdict. Only allowed together with `reviewedBy`; omitted means the
   * review ends with the first reviewer.
   */
  finalReviewedBy?: AgentId
  /** Model per task tier; a tier left out uses the agent's default model. */
  models?: Partial<Record<TaskTier, string>>
  /**
   * Thinking effort per task tier for this member's worker turns, and under `review` for every
   * turn it runs as a reviewer (either stage). An entry left out uses the agent's own default.
   */
  efforts?: Partial<Record<TaskTier | 'review', string>>
  budget?: OrgBudget
  /** When it may be started on a task; omitted means any time. */
  schedule?: OrgSchedule
  /** Positive integer: hub-wide concurrent worker/reviewer turns for this agent. Default 1; active tasks reserve capacity. */
  concurrency?: number
}

/** A line-level check the gate runs over changed source files. */
export type GateRule = {
  id: string
  severity: 'error' | 'warn'
  /** JavaScript regular expression source, tested against each line. */
  pattern: string
  message: string
  /** Globs, relative to the project root, this rule does not apply to. */
  exclude?: string[]
}

/** A command the gate runs inside the task's worktree; a non-zero exit fails it. */
export type GateCommand = {
  id: string
  /** Program and arguments. Run without a shell. */
  argv: string[]
  timeoutMs: number
  /**
   * JavaScript regular expression with named groups `file`, `line`, `code`,
   * `msg`, matched per line of output to turn compiler errors into findings.
   * Without it, or when nothing matches, the tail of the output is the finding.
   */
  errorPattern?: string
  /**
   * Default true: run inside the same sandbox as the worker — writes only in
   * the worktree and the temp directories, no network. A build or test runs
   * code the worker wrote; outside a sandbox it would run with the hub's full
   * rights. Set false only for a command that cannot work sandboxed.
   */
  sandbox?: boolean
}

/** Everything the gate checks, in order. */
export type GateSpec = {
  /** Paths or globs no worker may change, unless the task's `files` names that exact path. */
  protectedFiles: string[]
  /** Globs of the files `rules` apply to. */
  include: string[]
  rules: GateRule[]
  commands: GateCommand[]
}

/** How many tries a task gets before it stops and asks for a decision. */
export type TaskLimits = {
  /** Gate failures fed back to the worker per review round before the task needs attention. */
  maxRepairs: number
  /** Review rounds that may request changes per cycle before the task needs attention. */
  maxReviewRounds: number
  /** Longest a single worker or reviewer turn may run. */
  turnTimeoutMs: number
  /** Longest a turn may go without any event before it is cancelled as stalled. */
  stallMs: number
  /** Most sub-tasks one lead task may assign over its whole life. Default 8. */
  maxSubtasks?: number
  /** Most dispatched worker/reviewer agent turns over the whole task tree, across revisions. Default 64; the root cap is frozen at creation. */
  maxTreeTurns?: number
  /** Worker/reviewer turns this task may start, over all its cycles, before it stops with `budget` for a decision; a revise from there grants as many more. Default 6. */
  maxTaskTurns?: number
  /** Longest remaining provider quota hold eligible for automatic continuation, in milliseconds. Default 21600000 (6 hours). */
  maxQuotaWaitMs?: number
}

/** One item a worker answers in its report and a reviewer checks. */
export type ChecklistItem = { id: string; text: string }

/** How tasks run in one project. */
export type ProjectTaskSettings = {
  /** Assignee when a task names none. */
  defaultAssignee: AgentId
  /** Whether tasks are reviewed when the request does not say. */
  review: boolean
  limits: TaskLimits
  /**
   * Commands run inside a fresh worktree before the first turn, each as
   * program + arguments, no shell. A worktree is a bare checkout — no
   * `node_modules`, nothing built — so the project says how to make it usable.
   */
  setup: string[][]
  /** Project rules, placed at the top of every worker prompt. */
  preamble: string[]
  checklist: ChecklistItem[]
  gate: GateSpec
}

/** The parsed `trident.org.json`. */
export type OrgSpec = {
  version: 1
  members: OrgMember[]
  project: ProjectTaskSettings
}

/**
 * Who is calling the hub. Requests without the caller header come from the
 * owner — the web UI, a script, the person at the machine. A header naming an
 * agent the chart does not know makes a guest, who may only read.
 */
export type Caller =
  | { kind: 'owner' }
  | { kind: 'agent'; agentId: AgentId }
  | { kind: 'guest'; claimed: string }

/** `GET /api/org`: a project's chart, what is wrong with it, and where the caller sits. */
export type OrgView = {
  project: string
  file: string
  /** null when the file is missing or has a fatal problem. */
  org: OrgSpec | null
  problems: string[]
  caller: Caller
  /** The caller's role in this chart; null for the owner, guests and agents without a seat. */
  role: OrgRole | null
  /** Absent means no holds for legacy hubs; quota-aware hubs always include this array, empty when none exist. */
  quotaHolds?: QuotaHold[]
}

// ── tasks ───────────────────────────────────────────────────────────────────

/**
 * Where a task is. Only `accepted`, `rejected` and `cancelled` are final;
 * recoverable quota exhaustion waits in `quota_wait`; other failures land in
 * `needs_attention`, where the member who assigned the task decides what happens next.
 */
export type TaskStatus =
  | 'queued'
  | 'preparing'
  | 'implementing'
  | 'gating'
  | 'reviewing'
  /** A quiescent lead with non-final sub-tasks; pending decisions are drained before resume or gate. */
  | 'waiting'
  /** Waiting for provider quota recovery without holding member capacity or requiring a decision. */
  | 'quota_wait'
  | 'awaiting_acceptance'
  | 'needs_attention'
  | 'accepted'
  | 'rejected'
  | 'cancelled'

/** Why a task stopped and needs a decision. */
export type TaskAttentionReason =
  | 'setup_failed'
  | 'gate_exhausted'
  | 'review_exhausted'
  | 'review_unusable'
  | 'agent_error'
  | 'stalled'
  | 'turn_timeout'
  | 'budget'
  | 'interrupted'

/** Who did something to a task: an agent id, or `'owner'` for a request without a caller header. */
export type TaskActor = AgentId

/** A decision on a task. */
export type TaskAction = 'accept' | 'revise' | 'reject' | 'cancel'

/** Why a worker turn happened. `resume` is a lead's turn after its sub-tasks settled. */
export type ImplementPurpose = 'first' | 'repair' | 'rework' | 'revise' | 'resume'

/** One thing the gate found. */
export type GateFinding = {
  source: 'protected' | 'scope' | 'rule' | 'command'
  severity: 'error' | 'warn'
  /** The rule or command id; null for protected-file and scope findings. */
  id: string | null
  file: string | null
  line: number | null
  message: string
}

/** How one gate command went. */
export type GateCommandResult = {
  id: string
  /** null when the command could not start or was killed. */
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  /** The last lines of combined output; the full output is in `log`. */
  outputTail: string
  /** Path of the full output under the project's `.trident/runs/`, or null when none was written. */
  log: string | null
}

/** One gate run over a task's worktree. `passed` means no error-severity finding. */
export type GateResult = {
  passed: boolean
  /** Paths relative to the project root, as git reports them against the task's base. */
  changedFiles: string[]
  findings: GateFinding[]
  commands: GateCommandResult[]
  startedAt: number
  endedAt: number
}

/** One problem a reviewer raised. */
export type ReviewIssue = {
  severity: 'blocker' | 'major' | 'minor'
  file: string | null
  line: number | null
  message: string
}

/** A reviewer's structured answer. */
export type ReviewVerdict = {
  verdict: 'approve' | 'request_changes'
  summary: string
  issues: ReviewIssue[]
}

/**
 * What a worker says it did, parsed from the JSON block that ends its final
 * message. The gate's `changedFiles` is what actually changed; this is the
 * worker's account, kept for the reviewer and the CEO to compare against.
 */
export type WorkerReport = {
  summary: string
  filesChanged: string[]
  checklist: { id: string; ok: boolean; note: string | null }[]
  openIssues: string[]
  /** false when no JSON block was found and `summary` is the raw final message. */
  structured: boolean
}

/** One entry in a task's timeline. */
export type TaskStep = {
  /** 1-based, per task. */
  seq: number
  kind: 'prepare' | 'implement' | 'gate' | 'review' | 'decision'
  cycle: number
  /** The worker turn this step belongs to; 0 before the first. */
  attempt: number
  /** Set on `implement` steps. */
  purpose?: ImplementPurpose
  /** Set on `review` steps: which stage the review was. Absent means `peer`. */
  stage?: 'peer' | 'final'
  /** The agent that ran the step; null for steps the hub runs itself. */
  agentId: AgentId | null
  model: string | null
  sessionId: string | null
  status: 'running' | 'passed' | 'failed' | 'cancelled'
  /** One line for the timeline, in the user's language. */
  summary: string
  startedAt: number
  endedAt: number | null
  gate?: GateResult
  review?: ReviewVerdict
  report?: WorkerReport
  decision?: { by: TaskActor; action: TaskAction; note: string | null }
  error?: string
}

/** A unit of delegated work, as the hub stores it. */
export type TaskRecord = {
  /** `tsk_<12 hex>`. */
  id: string
  title: string
  /** The task package: what to do and why, in Markdown. */
  brief: string
  /** Canonical path of the project root — the main worktree the task branches from. */
  project: string
  /** Paths or globs, relative to the project root, the worker may change. */
  files: string[]
  tier: TaskTier
  /** The model the assignee runs with. */
  model: string | null
  /** Thinking effort the assignee's worker turns run with; absent or null means the agent's default. */
  effort?: string | null
  assignee: AgentId
  /** null when the task is not reviewed. */
  reviewer: AgentId | null
  /** The second-stage reviewer; absent or null when the review ends with `reviewer`. */
  finalReviewer?: AgentId | null
  /** While `reviewing`: which stage the task is in. Absent or null in every other status. */
  reviewStage?: 'peer' | 'final' | null
  /** Durable quota continuation context; consecutive waits survive resume/restart and reset after a resumed turn succeeds without quota failure. */
  quotaResume?: {
    status: 'implementing' | 'reviewing'
    reviewStage: 'peer' | 'final' | null
    purpose: ImplementPurpose | null
    waits: number
  }
  createdBy: TaskActor
  /** Absent means `solo`. */
  mode?: TaskMode
  /** The lead task this is a sub-task of; absent or null for a top-level task. */
  parentTaskId?: string | null
  /** Durable hub-wide FIFO sequence on assign, revise or becoming resume-ready; absent on legacy records. */
  enqueueSeq?: number
  /** Shared immutable batch snapshot; absent/null until this sub-task may start. */
  snapshotRef?: string | null
  /** Durable lead termination intent; blocks dispatch and new decisions until cascade completes. */
  ending?: { action: 'reject' | 'cancel'; by: TaskActor; note: string | null } | null
  /** Cumulative dispatched worker/reviewer turns across this tree; root tasks only, never reset by revise. */
  treeTurns?: number
  /** Queued sub-task accepts, applied only while the lead is quiescent; absent means none. */
  acceptIntents?: { taskId: string; by: TaskActor; apply: boolean; note: string | null; seq: number }[]
  /** Integration conflicts carried into the next lead resume prompt; absent means none. */
  integrationConflicts?: { taskId: string; message: string }[]
  status: TaskStatus
  attention: { reason: TaskAttentionReason; message: string } | null
  limits: TaskLimits
  /** 1-based; every `revise` resets per-cycle counters, not tree limits. */
  cycle: number
  /** Worker turns so far in this cycle. */
  attempt: number
  /** Gate failures fed back in the current review round. */
  repairs: number
  /** Review rounds so far in this cycle. */
  reviewRound: number
  /** Commit the worktree was created from. */
  baseRef: string | null
  branch: string | null
  worktree: string | null
  workerSessionId: string | null
  /**
   * Rolled up from the task's own sessions. `turns` counts the turns that started, in every
   * cycle. `cachedTokens` is the part of `tokens` read from a prompt cache; absent until a turn
   * reports it, and on records from before it was counted.
   */
  usage: { tokens: number; turns: number; cachedTokens?: number }
  /** `usage.turns` at which the task stops with `budget` for a decision (§6.9); absent on records created before the fuse, which it never stops. */
  turnAllowance?: number
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

/** A task together with its timeline. */
export type TaskDetail = TaskRecord & {
  steps: TaskStep[]
  /** A lead's sub-tasks, oldest first. Absent on a solo task. */
  subtasks?: TaskRecord[]
}

/** `POST /api/tasks`. */
export type TaskCreateRequest = {
  /** Absolute path of the project root. It must hold a valid `trident.org.json`. */
  project: string
  title: string
  brief: string
  /** Only sub-tasks require explicit paths within the lead scope (no globs); solo and lead tasks may use globs. */
  files: string[]
  /** Defaults to the project's `defaultAssignee`. */
  assignee?: AgentId
  /** Default `simple`. */
  tier?: TaskTier
  /** Overrides the model the tier would pick. */
  model?: string
  /** Overrides the thinking effort the tier would pick, for the worker's turns only. */
  effort?: string
  /** Defaults to the project's `review` setting. */
  review?: boolean
  limits?: Partial<TaskLimits>
  /** Default `solo`. `lead` needs an assignee with at least one active `hub` member ranked below it. */
  mode?: TaskMode
  /**
   * Makes this a sub-task of that lead task: same project, the lead `implementing`, the
   * caller its assignee, the assignee ranked below the caller, and the lead not ending.
   * A sub-task is always `solo`; it starts only after its batch snapshot is durable.
   */
  parentTaskId?: string
}

/** `POST /api/tasks/:id/decision`. */
export type TaskDecisionRequest = {
  action: TaskAction
  /** Required for `revise`: what the worker should change. Optional otherwise. */
  note?: string
  /** For `accept`: apply to the project tree, or queue application to the parent lead's quiescent worktree. Default true. */
  apply?: boolean
  /** For `revise` only: rebuild on the project's latest HEAD while preserving the task patch; default false. */
  rebase?: boolean
}

/** `GET /api/tasks/:id/wait`: the task once it needs a decision or has ended, or as it stood at the deadline. */
export type TaskWaitResult = { task: TaskDetail; timedOut: boolean }
