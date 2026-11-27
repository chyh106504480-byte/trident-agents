# Trident

**Claude Code as the lead of a small team of coding agents.**

[中文说明](README.zh-CN.md)

> **Status: request for comments.** Trident is public so we can hear what you think, not
> because it is finished. It hit two problems that change what it should be, described below,
> and we would like your view before deciding. Please answer in GitHub Discussions or open an
> issue.

Trident is a local hub that lets Claude Code hand real coding work to other coding agents and get
it back isolated, tested and reviewed. You talk to one agent; it plans, delegates and decides,
and the hub makes sure every piece of delegated work went through the same checks before it
reaches your working tree.

```
                you
                 │
           Claude Code  ── lead: plans, assigns, accepts or sends back
                 │  MCP (trident_task_assign / status / decide …)
        ┌────────┴────────┐
        │   Trident hub   │  127.0.0.1:4317 · SQLite · web UI · launchd service
        └────────┬────────┘
                 │
               Codex  ── implements and reviews, each turn in an OS sandbox
                 │
     isolated git worktree per task → gate → fresh read-only review → accepted by the lead or you
```

## Why it is public now: two problems

**1. Connecting the agents is no longer the hard part.** Claude Code can already call Codex
through MCP, and a few rules in `CLAUDE.md` get you most of the way. What Trident adds sits behind
that call: every task runs in its own git worktree, the hub runs your build and tests itself and
feeds failures back, a fresh read-only session reviews the result, and nothing reaches your
working tree until it is accepted, by you or by the lead you delegated to. The hub never commits
to your branches. In its author's data for the 85 tasks created 4–18 October 2026, done by a mix
of agents before today's Codex-only default, 55 of 156 gate runs failed (35%, some of them on
flaky tests) and 36 of 98 reviews asked for changes (37%), problems that would otherwise have
reached the lead or the author. The question is whether that
is worth a hub, a service and a console to you, or whether MCP plus rules is enough.

**2. The three-vendor team ran into a terms-of-service wall.** Trident was built around three
vendors checking each other: Claude leads, Codex directs, and Google's Antigravity CLI (`agy`)
did most of the implementation on a Google AI Pro subscription. Google's
[Antigravity FAQ](https://antigravity.google/docs/faq) says using third-party software to access
Antigravity with your login violates its terms, and that wrapping `agy` in third-party agents or
applications is not supported on consumer plans. So **by default Trident now runs Codex alone**:
Codex implements and a fresh Codex session reviews, which is a same-vendor review. `agy` is still
listed but disabled. Vendors with pay-per-token APIs (DeepSeek's API, or Gemini with an API key)
could bring cross-vendor review back, at a per-token cost.

## What we would like to hear

- Would you use enforced delegation (worktree, gate, review, acceptance) instead of MCP plus
  rules? For what kind of work?
- Is cross-vendor review worth paying per token for, or is a fresh same-vendor session enough?
- Which agents and which billing would you want to plug in?
- Should Trident be only a Claude Code plugin and a hub, without the web console and desktop app?
- Is macOS-only a blocker for you?
- What broke when you tried to set it up?

## What it does today

- **An org chart per project.** `trident.org.json` says who leads and who works, which models
  each uses for simple and core work, budgets and concurrency. Work may only be directed
  downwards.
- **Tasks with a real pipeline.** A task carries a brief, acceptance criteria and the files it may
  touch. The hub creates an isolated git worktree, runs the worker inside an OS sandbox, then runs
  the **gate** (changed files, protected files, scope, and whatever build and test commands your
  org file lists) and feeds failures back for repair. A passing task is reviewed in a fresh
  read-only session unless the task was assigned without review; changes requested go back to
  the worker.
- **You stay in charge of your repository.** Accepting a task applies its patch to your working
  tree with `git apply`; the lead may accept on its own, within the rights your org file gives it.
  The hub never commits to your branches and never pushes (it keeps private snapshot refs to
  recover interrupted acceptances).
- **Subscription quota awareness.** Quota errors put a member on hold; tasks wait and resume, or
  fall back to another reviewer.
- **The hub as MCP tools.** `@trident/mcp` lets Claude Code and Codex assign work and ask
  questions within the chain of command.
- **A console.** A conversation-style web UI and an Electron desktop app show the team, sessions,
  tasks, diffs and quota holds. The UI is in Chinese.
- **A Claude Code plugin.** The lead's skill plus `/trident:init`, `/trident:tasks` and
  `/trident:doctor`.

## Known limits

- macOS only (Apple Silicon tested); the UI and most messages are in Chinese.
- Not yet tested from a clean Mac by someone without the author's setup.
- The listener for existing Claude Code Desktop conversations ships with Trident. It requires Python 3.9+
  and accepts an absolute interpreter path via `prepare-claude --python`. See [docs/desktop-conversations.md](docs/desktop-conversations.md).
- `docs/architecture.md` is the contract the code is held to, and the internals move fast.

## Requirements

- macOS, Node.js 22.18 or newer, git
- [Claude Code](https://claude.com/claude-code) (`claude`), logged in
- [Codex CLI](https://github.com/openai/codex) (`codex`) 0.170 or newer, logged in
- Optional, disabled by default: Antigravity CLI (`agy`). Read the terms section below before
  turning it on.

## Install

```bash
git clone <this repository> trident
cd trident
npm install
npm run build
npm run hub -- install   # runs the hub as a per-user launchd agent
npm run doctor           # agents, logins, MCP registration and the hub, each with its fix
```

Open the console at <http://127.0.0.1:4317/>, or run the desktop app with `npm run app`
(`npm run app:bundle` makes `dist-app/Trident.app`). Manage the hub with
`npm run hub -- status | start | stop | restart | logs`; `restart` refuses while tasks or
sessions are running.

## Use it from Claude Code

```bash
claude plugin marketplace add /path/to/trident
claude plugin install trident@trident-local
```

The plugin finds the Trident checkout through the hub, which records its location every time it
starts; you can also set the plugin's `trident_root` option. Then, inside any git project:

1. Run `/trident:init`. It detects the project (Node, Python, Go, Rust), shows the
   `trident.org.json` it would write and the gate commands it found, and writes it after you
   agree. `.trident/` is added to `.gitignore`.
2. Review and commit `trident.org.json` and the `.gitignore` change. The org file is protected,
   so tasks are refused while it has uncommitted changes.
3. Ask Claude Code for work as usual. With the lead skill it decides what to delegate, assigns
   tasks, waits, reads the report and diff, and accepts, revises or rejects.
4. `/trident:tasks` lists the project's tasks; `/trident:doctor` checks the setup.

## Safety model

- Workers run inside an OS sandbox. Codex uses its own workspace-write sandbox, which can write
  the task worktree and temporary directories.
- Reviewers get a fresh, read-only session. In the default org chart Codex reviews Codex; an org
  file can name another member as reviewer.
- The gate's verdict comes from commands the hub runs itself, not from what a worker says.
- Treat `trident.org.json` like code you run: its `setup` commands run with the hub's own
  permissions, and a gate command can be configured to run outside the sandbox.
- The hub applies accepted work without committing; commits and pushes stay yours.
- The hub binds to loopback only, and its API requires the token in `~/.trident/token`. The
  console page carries that token, so every process and user on the Mac that can reach
  `127.0.0.1:4317` can open the console. Do not run Trident on a shared machine.

## Third-party services and terms

Trident drives the official `claude` and `codex` command-line tools with your own logins. It is
not affiliated with or endorsed by Anthropic, OpenAI or Google. Check each provider's terms for
automated use of your plan.

For Antigravity the terms are explicit: Google's [FAQ](https://antigravity.google/docs/faq) says
consumer plans (Google AI Pro/Ultra) may not be driven by third-party applications and that doing
so can get the account suspended. That is why `agy` is disabled by default: unless the hub runs
with `TRIDENT_ANTIGRAVITY=1`, Trident does not start `agy`, read its models or quota, or drive the
Antigravity App. Trident's `agy` adapter only supports the subscription login today; API-key
support is on the roadmap.

## Full mode

Full mode lets Antigravity take engineering tasks, with Codex and agy reviewing each other’s
work. It requires an active Claude subscription with Claude Code access, a ChatGPT subscription
with Codex access, and a Google AI Pro or Ultra subscription for Antigravity. Sign in to Claude
Code (`claude auth login`) and Codex (`codex login`), then run these from the Trident checkout.

```sh
node scripts/init-project.mjs /path/to/project --full
npm run hub -- install --full
```

The first command writes the full roster. Add `--force` if you intend to replace an existing
`trident.org.json`. The first full-mode change asks you to type `I understand` or `我已了解`.
If there is no terminal and no saved acknowledgement, pass `--i-understand-antigravity-risk`
yourself after reading the risk notice. Both commands share the private acknowledgement file `~/.trident/antigravity-risk-ack`.

Google says consumer plans do not support third-party control of Antigravity. Using agy through
Trident violates Google’s terms and can lead to suspension or termination of your own Google
account. Your account bears that risk. Trident cannot change Google’s terms or authorize this use.
[Google Antigravity FAQ](https://antigravity.google/docs/faq)

If the installer asks you to sign in, run its printed command in your terminal. The dedicated login lives in
`~/.trident/agy-login` regardless of the hub data directory.

```sh
mkdir -p -m 700 ~/.trident/agy-login && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~/.trident/agy-login agy
```

Sign in to your Google account, exit agy, and rerun `npm run hub -- install --full`. Trident
copies the OAuth refresh token into agy’s sandbox home, and agy turns have network access.

To turn off full mode, run `npm run hub -- install --no-full`. Then set agy’s `active` to
`false`, change the default assignee and Codex reviewer to `codex`, and remove Codex’s
duplicate `reviewFallback`. You can also regenerate the default roster by rerunning
`node scripts/init-project.mjs /path/to/project --force` without `--full`.

## Repository layout

| Path | What it is |
| --- | --- |
| `packages/protocol` | Wire types, the unified event vocabulary, `TridentError` |
| `packages/core` | Agent adapters, hub, SQLite store, org and task engine, gate, worktrees |
| `packages/server` | REST + WebSocket server, serves the web UI, the hub's entry point |
| `packages/mcp` | The hub as MCP tools for Claude Code and Codex |
| `packages/web` | React console |
| `packages/desktop` | Electron shell |
| `plugins/trident` | The Claude Code plugin |
| `scripts/` | Service manager, project init, doctor, app bundler, worktree setup, public export |
| `docs/` | Architecture contract, module APIs, measured agent behaviour |

Adapters for DeepSeek Harness (`dsh`), GLM and Gemini CLI are still in the code but are not on the
default org chart and are not maintained.

## Development

```bash
npm run build      # type checks, then builds every package
npm test           # runs the compiled tests, so build first
npm run dev        # hub plus the Vite dev server
```

Contributors, human or agent, should read [`AGENTS.md`](AGENTS.md) and
[`docs/architecture.md`](docs/architecture.md) first. A few process-start tests are timing
sensitive and can fail when the machine is heavily loaded; rerun before digging in.

## License

[MIT](LICENSE)
