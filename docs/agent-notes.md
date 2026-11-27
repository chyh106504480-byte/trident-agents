# Runtime notes — measured, not guessed

Sections 1–3 (dsh, Claude Code, Codex) were produced by actually running those three
runtimes on this machine (macOS 24.6, Node 24.17, 2026-09-09). The GLM employee,
Claude-class session restrictions, and Read-only reviewer processes sections were added
later, and each documents its own provenance. Prefer these facts over anything a model
remembers about these tools.

---

## GLM employee

`glm` uses the same Claude Code ACP adapter as `claude`, pointed at Zhipu's
Anthropic-compatible Coding Plan endpoint. Put the API key in `~/.trident/glm.key`
and run `chmod 600 ~/.trident/glm.key`. The key is read at process startup and
must not be put in the descriptor or repository. Opus and Sonnet map to `GLM-5.3`;
Haiku maps to `GLM-5.3-Flash`.

Zhipu's terms call for use in officially supported tools; driving it through
the Agent SDK is a gray area. The plan also has limits per 5 hours and per week.

### Claude-class session restrictions

Both `claude` and `glm` use the Claude ACP adapter. For read-only sessions,
Trident sends `_meta.claudeCode.options` with `tools: ['Read','Glob','Grep']`,
`settingSources: []`, `strictMcpConfig: true`, and a disallowed list covering
`Bash`, `Edit`, `Write`, `NotebookEdit`, `WebFetch`, and `WebSearch`. The built-in
tool whitelist means the model has no file-writing or command tool; this is an
adapter-level tool restriction, not a prompt asking the model to refrain.
For `hubTools: false`, the same metadata disables user, project, and local settings
and limits MCP servers to those explicitly passed with the session. Trident also
rejects a session that explicitly passes an MCP server named `trident`. These
options are sent on both new and resumed sessions.

Claude-class task executors (`kind: 'claude'`, `access: 'workspace-write'`,
`hubTools: false`) automatically approve only `edit` requests with nonempty
locations that all resolve inside the session worktree, including real paths of
existing ancestors. Outside paths, escaping `..`, external or dangling symlinks,
and requests without locations are rejected. Approval prefers `allow_once`, then
`allow_always`; without either it rejects with `reject_once`, or cancels if that
option is absent. All other tool kinds, including commands, are rejected even
when the global permission policy allows them. Claude has no system sandbox, so
unattended workers cannot safely receive unrestricted approval. Both request and
resolution events remain in the transcript with `decidedBy: 'policy'`. This rule
is retained on resume; ordinary chats and reviewers keep their existing policy.

## 1. DeepSeek Harness (`dsh`)

- Installed globally: `@deepseek-ai/dsh@0.1.2-rc.1` → binary `dsh`.
- Config root `$DSH_HOME` (default `~/.dsh`): `settings.yaml`, `.credentials.yaml`,
  `profiles/<name>/`, `sessions/`, `storages/`, `.agent-presets/`.
- A **profile** is a directory with `package.json` (`dsh.profile.bundles`), `cordis.yml`,
  `cordis.patch.yml`. `web` and `headless` auto-initialise; anything else must be created.
  `scripts/setup-dsh.mjs` creates the `acp` profile used by Trident.

### ACP surface — this is how Trident drives dsh

`dsh --profile acp` is a **standard ACP v1** JSON-RPC server on stdio
(`@agentclientprotocol/sdk@1.4.0`). Measured `initialize` response:

```json
{
  "protocolVersion": 1,
  "agentInfo": { "name": "deepseek-harness-acp", "version": "0.0.1" },
  "agentCapabilities": {
    "mcpCapabilities": { "http": true },
    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
    "sessionCapabilities": { "close": {}, "list": {}, "resume": {} }
  },
  "authMethods": []
}
```

`session/new` returns a `sessionId` **and** `configOptions`. Two options are advertised:

- `model` — `currentValue` is a JSON-encoded **two-element array string**, e.g.
  `"[\"deepseek-official\",\"deepseek-v4-flash\"]"`. Options are grouped by provider.
  Available: `deepseek-v4-flash`, `deepseek-v4-pro`, `deepseek-v4-flash-vision-exp`.
- `reasoning_effort` — `off | low | high | max`.

Set either with `session/set_config_option { sessionId, optionId, value }`.
**The model value must be passed back byte-identical** — it is opaque.

Supported: `session/new`, `session/list`, `session/resume`, `session/close`,
`session/set_config_option`, `session/prompt`, `session/cancel`.
Not supported (respond/expect method-not-found): `session/load`, fork, delete, modes,
commands, plans, terminals, elicitation, additional directories.

`stdout` is protocol-only. Everything human-readable arrives on **stderr** — surface it
as `log` events, never try to parse it as JSON-RPC.

### Read-only reviewer processes

DSH fixes its sandbox mode from `DSH_PERMISSION_MODE` when its process starts;
ACP session options cannot switch that process between `read-only` and
`workspace-write`. Trident therefore lazily creates a separate ACP sibling for
`kind: 'dsh'` agents other than `mock` when a read-only session first needs one.
The sibling inherits the descriptor with `DSH_PERMISSION_MODE: 'read-only'` and
runs the same `verifyDshSandbox` check against its own descriptor before every
start. Ordinary sessions continue to use the primary adapter.

The stored session's `access` selects the adapter for prompts, cancellation,
model/effort changes, close, and resume after a hub restart; missing access on
older records means `workspace-write`. Both processes retain the same agent id
and event/permission handling, and both are stopped at hub shutdown. Only the
primary supplies agent health and advertised model/effort lists. Each adapter
rejects session access incompatible with its process mode, so a read-only
process cannot accidentally be used as a writable worker.

### Credentials (the one thing that is not set up yet)

A prompt currently fails with:

```
llm-deepseek: no API key for provider route "deepseek-official";
store DEEPSEEK_API_KEY through the credentials service
(the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment
```

Three ways to fix, in order of preference:

1. `dsh web` → Settings → Models → paste the key (writes `~/.dsh/.credentials.yaml`).
2. Put `DEEPSEEK_API_KEY=sk-...` in `~/.dsh/.env` or the project `.env`.
3. `export DEEPSEEK_API_KEY=sk-...` before launching Trident — the adapter forwards the
   ambient environment, so this reaches `dsh --profile acp`.

Trident must treat "installed but unauthenticated" as a **first-class, visible state**,
not an error: everything else has to keep working while dsh is keyless.

---

## 2. Claude Code (`claude`) via `@agentclientprotocol/claude-agent-acp`

- `claude` 2.1.224 installed and logged in.
- Adapter installed locally: `./node_modules/.bin/claude-agent-acp` (v0.89.1; replaced `claude-code-acp` 0.16.2 on 2026-10-13).
- It reuses Claude Code's own credentials — no separate auth.

**Critical:** the adapter refuses to start a session when it detects a parent Claude Code
process:

```
Error: Claude Code cannot be launched inside another Claude Code session.
To bypass this check, unset the CLAUDECODE environment variable.
```

That guard is only the first of two problems, and the second one is subtler. A parent
Claude Code session exports roughly twenty `CLAUDE_CODE_*` variables — including
`CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH`, `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH`,
`CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN`. With `CLAUDECODE`
removed but those left in place, `session/new` succeeds and the first `session/prompt`
then fails with a bare **`Authentication required`**: the child believes its host will
supply credentials, and no host is listening.

The adapter spawn must therefore scrub the whole family, not three names. That is why
`AgentDescriptor.unsetEnv` accepts a trailing `*` as a prefix match; the shipped
descriptor uses `['CLAUDECODE', 'CLAUDE_CODE_*', 'CLAUDE_AGENT_SDK_VERSION',
'CLAUDE_PID', 'CLAUDE_EFFORT']`. Leave `ANTHROPIC_BASE_URL` alone — it is the user's own
routing choice and points at `api.anthropic.com`.

(Debugging note: `env -u A -u B node …` does **not** work from zsh when the flag list
comes from an unquoted variable — zsh does not word-split parameter expansions, so `env`
receives one long argument and silently scrubs nothing. Test scrubbing in JS, or spell
the flags out literally.)

Measured capabilities: `promptCapabilities.image/embeddedContext: true`,
`loadSession: true`, `sessionCapabilities: { fork, list, resume }`, `mcpCapabilities:
{ http: true, sse: true }`. It advertises `authMethods: [{ id: 'claude-login' }]`.

It sends `current_mode_update` (modes: `default`, `acceptEdits`, `plan`, `dontAsk`,
`bypassPermissions`) and a large `available_commands_update` right after `session/new`.
Both are informational for Trident — map them to `log` events and do not fail on them.

Its first prompt can take well over 90 s to settle. Any default timeout below ~5 min will
produce false failures.

---

## 3. Codex CLI (`codex`)

- `codex-cli 0.149.1`, logged in via ChatGPT subscription (`~/.codex/auth.json`).
- No ACP surface. Trident drives it with `codex exec --json`.

Measured `codex exec --json --skip-git-repo-check -m gpt-5.6-terra "Reply with exactly: PONG"`:

```
{"type":"thread.started","thread_id":"01a081f3-8c1d-7232-bd25-276a092c6bc3"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"PONG"}}
{"type":"turn.completed","usage":{"input_tokens":24492,"cached_input_tokens":6912,
  "cache_write_input_tokens":0,"output_tokens":6,"reasoning_output_tokens":0}}
```

Rules learned:

- **Close the child's stdin** (`stdio: ['ignore','pipe','pipe']`). With an open pipe the
  CLI prints `Reading additional input from stdin...` and waits forever.
- One JSON object per line on stdout. A line that does not parse as JSON is a `log`, never
  a fatal error.
- Read the discriminant as `obj.type ?? obj.msg?.type` — older builds nest under `msg`.
- Item types seen in the wild: `agent_message`, `reasoning`, `command_execution`,
  `file_change`, `mcp_tool_call`, `web_search`, `todo_list`, `error`.
- Session continuity: `codex exec resume <thread_id> --json ... "next prompt"`.
- `-C <dir>` sets the working directory. `--skip-git-repo-check` is required outside a
  git repo.
- Model tiers used by this project: `gpt-5.6-terra` (cheap/simple) and `gpt-5.6-sol`
  (core/hard). `-m <model>` selects one.
- Cancel = `SIGINT` to the child; it flushes and exits.

`codex exec` is one process **per turn**, so the CodexAdapter is stateless between turns
and rebuilds context through `resume`.

---

## 4. Quick reference — spawn commands Trident uses

| agent | command |
|---|---|
| `dsh` | `dsh --profile acp` |
| `claude` | `<repo>/node_modules/.bin/claude-code-acp` with `CLAUDECODE` unset |
| `codex` | `codex exec --json --skip-git-repo-check -C <cwd> [-m <model>] <prompt>` |
| `codex` (resume) | `codex exec resume <threadId> --json --skip-git-repo-check -C <cwd> <prompt>` |

## 5. Health probes

| agent | installed | version | authenticated |
|---|---|---|---|
| `dsh` | `which dsh` | `dsh --version` | `DEEPSEEK_API_KEY` in env, or a `deepseek` key inside `~/.dsh/.credentials.yaml`, or `~/.dsh/.env` |
| `claude` | `which claude` | `claude --version` | `~/.claude/.credentials.json`, or `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`, or `oauthAccount` inside `~/.claude.json` (this machine keeps the token in the macOS keychain, so that field is the only on-disk evidence). None of them → report `null`, not `false`. |
| `codex` | `which codex` | `codex --version` | `~/.codex/auth.json` exists |
| `agy` | `agy --version` succeeds | `agy --version` | `lstat` of the first of `~/.trident/agy-login/.gemini/antigravity-cli/antigravity-oauth-token` and `~/.gemini/antigravity-cli/antigravity-oauth-token`: non-empty regular file; never read contents. agy 1.5.11+ keeps its everyday login in the keychain, which does not count |

Probes must never block for more than ~5 s and must never prompt.


## Antigravity (`agy`)

The measurements recorded in architecture §2.3a used Antigravity CLI 1.4.0 at
`~/.local/bin/agy`. This implementation used fake processes for verification; it did
not repeat those model calls or inspect the host login. Antigravity carries the
Google AI Pro subscription, unlike the Gemini CLI subscription path that stopped
working. It has no ACP surface and Trident uses one process per turn.

- Print mode: `agy -p <prompt> --output-format stream-json
  --dangerously-skip-permissions --disable-slash-commands`. Without permission
  skipping, print mode auto-denies approval-dependent tools and may return no text.
  The OS sandbox supplies the boundary: both profiles extend `:read-only`, permit
  network and session-state writes, and deny the sensitive paths listed in §2.3a.
  `agy_worker` also permits workspace writes; `agy_reviewer` does not.
- Measurements showed workspace reading/writing and shell execution under the worker
  profile; sensitive reads and writes to `/tmp` failed. Other unlisted paths remain
  readable. Native `--sandbox` and `--mode` do not restrict all native file tools.
- `init.conversation_id` is emitted as a durable `resumeId` immediately; later turns
  use `--conversation <id>`. A separate second process recalled the first turn in
  the original measurement. `--continue` is never used. Model effort is encoded in
  model ids; separate effort settings are unsupported. `agy models` returns tab-separated
  ids and labels, read outside the sandbox with a 30-second timeout.
- The minimal subscription login is the single `antigravity-oauth-token` file at the
  path in §5 (Trident's own `~/.trident/agy-login` home first, because agy 1.5.11+ keeps
  the everyday login in the keychain). Every agy process Trident starts (`agy models`,
  `/usage`, turns) gets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, so refreshes write the file
  back and never try the keychain; the hub's own environment is not changed. Each turn copies it atomically, mode 0600, only
  when missing, older than the source, or taken from a different source; source symlinks
  are refused. Tokens refreshed by agy remain
  usable on the next turn. No API key or ADC is forwarded.
- Each turn rewrites private `settings.json` to exactly `{"useG1Credits": false}`,
  preventing paid-credit fallback, and removes private `.gemini/config` without
  following links. No user/planted MCP servers, plugins or skills are loaded.
  `hubTools: true` currently supplies no Trident tools; lead sessions are unsupported.
- A `SUCCESS` result is provisional until exit 0, drained output and group exit.
  `ERROR` fails even when agy exits 0. `denied_actions` only warns. Eligibility
  failures stay ordinary agent errors; only the §6.9 whitelist creates a quota wait,
  using backoff without a daily-reset policy.
- Accepted risk from §2.3a: the session token is model-readable and network is on,
  so an injected prompt could exfiltrate this copy. Every other listed credential
  directory remains denied. State follows Gemini's lifecycle under `.trident/runs`.

Health remedies (§5):

- Install: `安装 Antigravity CLI（agy），确认 ~/.local/bin/agy 在 PATH 上`
- Login: `ANTIGRAVITY_LOGIN_REMEDY` — agy 1.5.11+ keeps its login in the keychain, so log in
  once for Trident with `mkdir -p -m 700 ~/.trident/agy-login && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~/.trident/agy-login agy`

Health checks use credential metadata only. A missing/empty token reports
`authenticated: false`; `Eligibility check failed` does not indicate quota exhaustion.

- 2026-11-15 经 hub 任务流程冒烟通过。
