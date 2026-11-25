# AGENTS.md — Trident

You are working inside **Trident**, a local tri-agent control plane that interconnects
Claude Code (CEO), Codex (director) and Antigravity (engineer):

| id | runtime | how Trident drives it |
|---|---|---|
| `claude` | Claude Code (`claude`) | ACP v1 over stdio via `@agentclientprotocol/claude-agent-acp` |
| `codex` | Codex CLI (`codex`) | `codex exec --json` / `codex exec resume <id> --json` |
| `agy` | Antigravity (`agy`) | One `agy -p --output-format stream-json` process per turn, resumed with `--conversation <id>`, inside `codex sandbox` |

The `dsh`, `glm` and `gemini` adapters remain in the code, but are not in the org chart and are not assigned work.

Read `docs/architecture.md` before writing code. It is the contract.

## Hard rules

1. **Only touch the files the task names.** Creating "helpful" extra files, renaming
   things, or refactoring neighbouring modules is the failure mode we care about most.
2. **Never add a dependency** that the task does not explicitly authorise. The
   dependency set of each package is already declared in its `package.json`.
3. **Check your work only through the project scripts.** Run `npm run build` (it includes
   type checking) and `npm test` before you report back; `npm test` runs the compiled
   output, so it proves nothing about your change until the build has run. Do not call
   `tsc` directly, do not `npm install`, do not start servers, and do not run
   `npm run smoke` or `npm run smoke:ui` — they start servers, open windows or spend model
   calls, and the person dispatching the task runs them.
4. **Never edit** `package.json`, `tsconfig*.json`, `codexctl.py`, `codex/**`,
   `AGENTS.md`, or `docs/architecture.md` unless the task names the exact file.
5. TypeScript, ESM, Node ≥ 22. `module: NodeNext` — **relative imports must carry the
   `.js` extension** (`import { x } from './y.js'`), even though the source is `.ts`.
6. No `console.log` in library code; use the injected logger. `console.*` is allowed in
   `packages/server/src/bin.ts`, `packages/mcp/src/bin.ts` and anything under `scripts/`.
7. Exported symbols get a one-line TSDoc. Keep comments about *why*, not *what*.
8. Prefer Node built-ins (`node:child_process`, `node:readline`, `node:sqlite`,
   `node:crypto`, `node:http`) over new packages.

## 派 Codex 任务之前（给人看的）

**先把契约文件的改动提交掉。** `codex/codexctl.config.json` 里 `contract_files`
列的那些文件（`package.json`、`tsconfig*`、`docs/architecture.md` …）一旦相对
HEAD 有改动，codexctl 的打回重修流程就会判定"受保护文件被改"，并指示 Codex
执行 `git checkout -- <file>` 还原它——**它分不清那是 Codex 改的还是你改的**。

代价是真的：`package.json` 里新加的 workspace 条目和三个 npm 脚本，就是这样
被静默还原掉的，直到构建报 "No workspaces found" 才被发现。

所以顺序永远是：**改契约文件 → 提交 → 再派任务。**

## 多个会话同时在这个仓库里干活（给 Claude / Codex 会话看的）

同一个仓库、同一个 hub 上常有好几个会话并行：界面、后端、测试修复，还有仓库主人自己另开的。
下面几条都是踩过坑才定的：

1. **重启 hub 用 `npm run hub -- restart`。** 它会先问 hub 有没有进行中的任务、正在跑的会话
   或流水线，有就拒绝并列出来。不要加 `--force` 绕过（除非仓库主人明说），也不要直接
   `launchctl kickstart -k` / `kill`：那会打断别人的任务，被打断的任务停在 `needs_attention`
   （原因是“被中断”），要靠 revise 重试。
2. **只提交自己改的文件，并写明路径**：`git commit -m … -- <文件…>`。不要 `git add .`、
   `git commit -a`，也不要还原（`git checkout` / `git restore` / `git stash`）你没动过的文件——
   工作区里别人未提交的改动是别人的。
3. **受保护文件有未提交的改动时，Codex 任务会被拦住**（见上一节）。改契约文件 → 立刻提交 →
   再派任务，别把契约改动留在工作区过夜，否则别的会话派不了任务。
4. **不要在 `.trident/worktrees/` 下手动放目录。** 需要临时工作目录就用系统临时目录或会话的
   scratchpad；hub 的启动清理只认 `tsk_*` 这类它自己建的目录，但别指望靠这个保命。
5. **构建会覆盖各包的 `dist/`**，测试跑的是 `dist/`。别人正在测试时别同时 `npm run build`
   整个仓库；只改了某个包就只构建那个包（`npm run build --workspace @trident/<包>`）。
6. 派出的任务停在 `needs_attention` 且原因是“被中断 / hub 重启”，不是代码问题，revise 重试即可。

## Style

- Match the surrounding code. 2-space indent, single quotes, no semicolon-free style —
  semicolons are omitted in this codebase (Prettier `semi: false` conventions).
- `type` over `interface` for unions and payloads; `interface` for service shapes.
- Errors: throw `TridentError` from `@trident/protocol` with a stable `code`.
- Everything async that can hang takes an `AbortSignal`.

## Worker self-check

- Web pure-logic changes need tests under `packages/web/src`; run only those with `node --import ./packages/web/src/test-setup.mjs --test packages/web/src/*.test.ts`.
