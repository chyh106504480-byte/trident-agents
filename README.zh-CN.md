# Trident · 三叉戟

**让 Claude Code 当组长，带一支编码 agent 小团队。**

[English](README.md)

> **现状：征集意见。** 把 Trident 公开，是想听听大家的看法，不代表它已经做完了。它碰到了两个
> 会改变方向的难题（见下文），我们想先听意见再做决定。欢迎在 GitHub Discussions 留言或者提 issue。

Trident 是一个本地 hub：Claude Code 可以把真正的开发工作派给别的编码 agent，拿回来的改动都经过
隔离、测试和审查。你只和一个 agent 说话，它来规划、派活、做决定；hub 保证每一份派出去的活，
在进入你的工作区之前都走过同样的检查。

```
                 你
                 │
           Claude Code  ── 组长：规划、派活、验收或打回
                 │  MCP（trident_task_assign / status / decide …）
        ┌────────┴────────┐
        │   Trident hub   │  127.0.0.1:4317 · SQLite · Web 界面 · launchd 服务
        └────────┬────────┘
                 │
               Codex  ── 实现和审查，每一轮都在系统沙箱里跑
                 │
     每个任务一个独立 git worktree → 闸门 → 全新只读审查 → 组长或你来验收
```

## 为什么现在公开：两个难题

**1. 把 agent 连起来已经不难了。** Claude Code 本来就能通过 MCP 调用 Codex，再在 `CLAUDE.md`
里写几条规则，就能走完大半路。Trident 多做的事在这次调用背后：
- 每个任务在独立的 git worktree 里做；
- hub 自己跑你的构建和测试，失败就喂回去让它修；
- 一个全新的只读会话审查结果；
- 验收之前（由你验收，或由你授权的组长验收），什么都不进你的工作区，hub 也从不往你的分支上提交。

作者 2026 年 10 月 4 日到 18 日创建的 85 个任务里（当时由好几家 agent 执行，还不是现在只用
Codex 的默认配置），156 次闸门有 55 次没过（35%，其中一部分是测试本身不稳定），98 次审查有
36 次要求修改（37%）。这些问题不拦下来，就会落到组长或者作者头上。问题在于：这值不值得你为它装一个 hub、
一个后台服务和一个控制台？还是 MCP 加规则就够了？

**2. 三家互审的团队撞上了服务条款。** Trident 原本围绕三家互相检查来设计：Claude 当组长，
Codex 当总监，Google 的 Antigravity 命令行（`agy`）用 Google AI Pro 订阅承担大部分实现。
Google 的 [Antigravity FAQ](https://antigravity.google/docs/faq) 写明：用第三方软件借你的登录访问
Antigravity 违反服务条款；消费者套餐不支持把 `agy` 包进第三方 agent 或应用。所以 **Trident
现在默认只用 Codex**：Codex 实现，由全新的 Codex 会话审查，这算同一家审查自己。`agy` 还留在
名单里，但默认不启用。可以探索用按 token 计费的 API（DeepSeek 的 API，或者带 API key 的
Gemini）恢复异家审查，代价是按 token 付费。

## 想听你的意见

- 和 MCP 加规则比，你会用这种强制的派活流程（worktree、闸门、审查、验收）吗？用在什么样的活上？
- 异家审查值得按 token 付费吗？还是全新会话的同家审查就够了？
- 你想接入哪些 agent，用哪种计费方式？
- Trident 是不是只做成 Claude Code 插件加 hub 就够了，不要 Web 控制台和桌面程序？
- 只支持 macOS 对你来说是不是硬伤？
- 安装时哪里坏了？

## 现在能做什么

- **每个项目一张组织图。** `trident.org.json` 写明谁带队、谁干活，简单活和核心活各用什么模型，
  预算和并发多少。活只能往下派。
- **真正的任务流水线。** 任务带说明、验收标准和允许改动的文件。hub 建独立的 git worktree，
  在系统沙箱里跑执行者，然后跑**闸门**（改了哪些文件、有没有碰受保护文件、有没有越界，以及
  组织文件里列出的构建和测试命令），失败就把结果喂回去让它修。闸门通过后在全新的只读会话里
  审查（派任务时关掉审查的除外），要求修改就退回执行者。
- **仓库始终由你掌控。** 验收时用 `git apply` 把补丁打进你的工作区；组长也可以在组织文件给它的
  权限内自己验收。hub 从不往你的分支上提交，也从不推送（它只保留私有的快照引用，用来恢复被打断
  的验收）。
- **感知订阅额度。** 撞到额度就挂起对应成员，任务等额度恢复后自动续跑，或改由备用审查员审。
- **把 hub 暴露成 MCP 工具。** `@trident/mcp` 让 Claude Code 和 Codex 能在上下级关系允许的
  范围内派活、提问。
- **控制台。** 员工对话式的 Web 界面和 Electron 桌面程序，能看团队、会话、任务、diff 和额度挂起。
- **Claude Code 插件。** 组长技能，加上 `/trident:init`、`/trident:tasks`、`/trident:doctor`。

## 已知限制

- 只支持 macOS（在 Apple Silicon 上测过），界面和大部分提示是中文。
- 还没有让一个不带作者本机配置的人，在干净的 Mac 上从头装过。
- Claude Code Desktop 原会话监听模块随仓库提供，只需 Python 3.9+。可用 `prepare-claude --python <绝对路径>` 指定解释器，
  见 [docs/desktop-conversations.md](docs/desktop-conversations.md)。
- 代码以 `docs/architecture.md` 这份契约为准，内部变化很快。

## 需要准备

- macOS、Node.js 22.18 或更新、git
- [Claude Code](https://claude.com/claude-code)（`claude`），已登录
- [Codex CLI](https://github.com/openai/codex)（`codex`）0.170 或更新，已登录
- 可选、默认不启用：Antigravity 命令行（`agy`）。启用前请先看下面「第三方服务和条款」一节。

## 安装

```bash
git clone <本仓库地址> trident
cd trident
npm install
npm run build
npm run hub -- install   # 把 hub 装成当前用户的 launchd 服务
npm run doctor           # 检查 agent、登录、MCP 注册和 hub，每个问题都附修法
```

浏览器打开 <http://127.0.0.1:4317/>，或者用 `npm run app` 打开桌面程序（`npm run app:bundle` 会生成
`dist-app/Trident.app`）。hub 服务用 `npm run hub -- status | start | stop | restart | logs` 管理；
有任务或会话在跑时，`restart` 会拒绝。

## 在 Claude Code 里用

```bash
claude plugin marketplace add /path/to/trident
claude plugin install trident@trident-local
```

插件通过 hub 找到 Trident 仓库：hub 每次启动都会记下自己的位置。也可以在插件设置里自己填
`trident_root`。然后在任意一个 git 项目里：

1. 运行 `/trident:init`。它识别项目类型（Node、Python、Go、Rust），先给你看将要写入的
   `trident.org.json` 和找到的闸门命令，你同意后才写入，并把 `.trident/` 加进 `.gitignore`。
2. 检查并提交 `trident.org.json` 和 `.gitignore` 的改动。组织文件是受保护文件，它有未提交的改动时，
   任务会被拒绝。
3. 像平常一样让 Claude Code 干活。有了组长技能，它会自己判断哪些活该派出去，派任务、等结果、
   读报告和 diff，然后验收、打回或拒绝。
4. `/trident:tasks` 列出项目的任务，`/trident:doctor` 检查环境。

## 安全模型

- 执行者在系统沙箱里跑。Codex 用自己的 workspace-write 沙箱，能写任务 worktree 和临时目录。
- 审查员每轮都是全新的只读会话。默认组织图里由 Codex 审 Codex，组织文件也可以指定别的成员审查。
- 闸门的结论来自 hub 自己跑的命令，不看执行者怎么说。
- 把 `trident.org.json` 当成你要运行的代码看待：它的 `setup` 命令以 hub 自己的权限运行，闸门命令
  也可以配置成在沙箱外运行。
- 验收只把改动打进工作区，不提交；提交和推送始终由你来做。
- hub 只监听本机回环地址，API 要用 `~/.trident/token` 里的令牌才能访问。但控制台页面里带着这个
  令牌，所以这台 Mac 上能连到 `127.0.0.1:4317` 的进程和用户都能打开控制台。不要在多人共用的机器
  上跑 Trident。

## 第三方服务和条款

Trident 用你自己的登录驱动官方的 `claude` 和 `codex` 命令行工具，和 Anthropic、OpenAI、Google
都没有关系，也没有得到它们的认可。自动化地使用你的订阅是否符合各家条款，请自己查。

Antigravity 的条款写得很明确：Google 的 [FAQ](https://antigravity.google/docs/faq) 说，消费者
套餐（Google AI Pro/Ultra）不支持被第三方应用驱动，这样做可能导致账号被暂停。这就是 `agy`
默认不启用的原因：hub 没有以 `TRIDENT_ANTIGRAVITY=1` 启动时，Trident 不会启动 `agy`、不读它的
模型和额度，也不驱动 Antigravity 桌面版。Trident 的 `agy` 适配器目前只支持订阅登录，API key 接入
在路线图上。

## 满血模式

满血模式由 agy 接工程任务，Codex 和 agy 互审。需要能使用 Claude Code 的 Claude 订阅、能使用
Codex 的 ChatGPT 订阅，以及用于 Antigravity 的 Google AI Pro 或 Ultra 订阅。先用
`claude auth login` 和 `codex login` 登录，再在 Trident 仓库目录运行：

```sh
node scripts/init-project.mjs /项目路径 --full
npm run hub -- install --full
```

第一条生成完整组织图。确实要覆盖已有的 `trident.org.json` 时加 `--force`。首次开启时，终端会要求
你原样输入「我已了解」或「I understand」。无交互终端且尚无确认记录时，请本人阅读风险说明后
传入 `--i-understand-antigravity-risk`。两条命令共用 `~/.trident/antigravity-risk-ack` 中的私有确认记录。

Google 说明，消费者套餐不支持由第三方应用驱动 Antigravity。用 Trident 驱动 agy 违反 Google
服务条款，可能导致你自己的 Google 账号被暂停或终止。风险由你自己的 Google 账号承担，
Trident 无法改变 Google 条款或授权这种用法。[Google Antigravity FAQ](https://antigravity.google/docs/faq)

安装器提示尚未登录时，请在终端执行它打印的登录命令。专用登录固定在
`~/.trident/agy-login`，与 hub 数据目录无关。

```sh
mkdir -p -m 700 ~/.trident/agy-login && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME=~/.trident/agy-login agy
```

登录 Google 账号、退出 agy，再运行一次 `npm run hub -- install --full`。Trident 会把 OAuth 刷新令牌
复制到 agy 的沙箱目录，agy 的回合可以联网。

关闭时运行 `npm run hub -- install --no-full`，再把组织图里 agy 的 `active` 改成 `false`，默认接活人
和 Codex 的评审人改回 `codex`，并移除 Codex 重复的 `reviewFallback`。也可以执行
`node scripts/init-project.mjs /项目路径 --force` 重新生成默认组织图。

## 目录

| 路径 | 是什么 |
| --- | --- |
| `packages/protocol` | 线上类型、统一事件词汇表、`TridentError` |
| `packages/core` | agent 适配器、hub、SQLite 存储、组织与任务引擎、闸门、worktree |
| `packages/server` | REST + WebSocket 服务，提供 Web 界面，hub 的入口 |
| `packages/mcp` | 把 hub 暴露成 MCP 工具，给 Claude Code 和 Codex 用 |
| `packages/web` | React 控制台 |
| `packages/desktop` | Electron 外壳 |
| `plugins/trident` | Claude Code 插件 |
| `scripts/` | 服务管理、项目初始化、doctor、打包桌面程序、worktree 准备、公开版导出 |
| `docs/` | 架构契约、各模块接口、各家 agent 的实测行为 |

DeepSeek Harness（`dsh`）、GLM 和 Gemini CLI 的适配器还留在代码里，但不在默认组织图上，也不再维护。

## 开发

```bash
npm run build      # 先做类型检查，再构建所有包
npm test           # 测试跑的是编译产物，所以先构建
npm run dev        # hub 加 Vite 开发服务器
```

参与开发的人和 agent 都请先读 [`AGENTS.md`](AGENTS.md) 和
[`docs/architecture.md`](docs/architecture.md)。少数涉及进程启动的测试对时间敏感，机器负载很高
时可能失败，先重跑一次再排查。

## 许可证

[MIT](LICENSE)
