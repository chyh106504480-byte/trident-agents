# codexctl

给 Codex 派任务的调度器。与语言、构建系统无关。

一条命令跑完：

```
读任务包 → 建分支 → codex exec 写代码 → 静态检查 → 构建验证
        → 把真实错误喂回同一个 codex 线程重修（≤2 轮） → 结构化自审 → 审查包
```

零第三方依赖，Python 3.9+（macOS 自带的就够）。

---

## 它比直接敲 `codex exec` 多给你什么

1. **留痕**。每次跑都落在 `<项目>/.codexctl/runs/<任务>/latest/`：
   实际发出的 prompt、原始事件流、diff、构建日志、自审 JSON、审查报告。
   事后能查「它当时到底看到了什么」，而不是只剩一段聊天记录。

2. **用机器事实打回重修**，不用你来回粘错误。喂回去的只有三类可证伪的东西：
   受保护文件被改、静态检查 error、构建错误。它自己修，最多两轮。

3. **自审强制成结构化 JSON**（`--output-schema`），可机读、可和静态检查交叉比对。
   Codex 说「合规」而静态检查说「error」时，以静态检查为准。

4. **护栏**。受保护文件被改直接打回；工作区不干净拒绝启动；自动开分支。

---

## 安装（一次）

```
~/codexctl/codexctl.py
```

就这一个文件。需要 `codex` CLI 已安装并登录：

```bash
codex --version
codex login          # 没登录的话
```

---

## 接入一个新项目（三步）

### 1. 在项目里建一个 `codex/` 目录

```
你的项目/
├── src/ ...
├── AGENTS.md                    ← 可选但建议：Codex 的常驻指令
└── codex/
    ├── codexctl.config.json
    └── tasks/
        └── T01.md
```

### 2. 写配置

```bash
cd 你的项目/codex
python3 ~/codexctl/codexctl.py init-config    # 吐一份默认配置出来
```

最少要改这几项：

```jsonc
{
  "project_root": "..",          // 相对**配置文件**解析，指向项目根
  "preamble": "你在一个 XX 项目里干活。\n1. 只改任务点名的文件。\n...\n\n---\n",
  "build": {
    "enabled": true,
    "command": ["npm", "run", "build"]   // 或 ["cargo","build"] / ["pytest","-q"] / ["make"]
  }
}
```

`preamble` 是**每次都会拼在任务正文前面**发给 Codex 的架构铁律。
不写就用内置的通用版（只改点名文件、不加依赖、不碰构建配置、不自己跑编译……）。

### 3. 写任务包并跑

```bash
cd 你的项目/codex
python3 ~/codexctl/codexctl.py doctor     # 先自检
python3 ~/codexctl/codexctl.py probe      # 真跑一次 codex（只读），验证调用约定
python3 ~/codexctl/codexctl.py run T01
```

在 `codex/` 目录下跑，配置和 `tasks/` 都会自动找到。
也可以在任何地方用 `--config /路径/codexctl.config.json`。

---

## 任务包

`tasks/*.md`，frontmatter + 正文。下划线开头的文件不算任务。

```markdown
---
id: T01
title: 加一个求和函数
tier: simple
---

## 要做的文件
**`src/sum.ts`**（新建，只做这一个）
导出 `sum(a: number, b: number): number`。

## 明确不要做的
- 不要改其它已有文件
- 不要加依赖、不要建配置文件

## 验收标准
- `src/sum.ts` 存在且导出 `sum`
- 除它之外没有文件被改动
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 任务号，同时是运行目录名 |
| `title` | 是 | 一句话标题 |
| `branch` | 否 | 不写就按 `branch_prefix + id + slug` 生成 |
| `depends` | 否 | 逗号分隔，仅展示 |
| `build` | 否 | `false` 跳过这一轮的构建验证 |
| `tier` | 否 | `simple` / `core`，映射到 `codex.model_tiers` |
| `model` | 否 | 直接指定模型，优先级高于 `tier` |

**正文四段缺一不可**：要做的文件 / 明确不要做的 / 需要改受保护文件怎么办 / 验收标准。

第二段最重要——**Codex 最常见的失败模式是「顺手多做一点」**，把边界写死。

**一个任务只产出 1–2 个文件，大了就拆。**

---

## 配置字段

| 键 | 说明 |
|---|---|
| `project_root` | 项目根。相对路径按**配置文件所在目录**解析 |
| `preamble` | 拼在每个任务前面的架构铁律。字符串或字符串数组 |
| `build.command` | 构建/测试命令，数组形式。空 = 不做构建验证 |
| `build.error_pattern` | 可选正则，命名组 `file/line/code/msg`。不配就只看退出码 |
| `contract_files` | 「一个字都不许改」的文件。每轮硬查，命中直接打回。没有就留空 |
| `gate_rules` | 静态红线，见下 |
| `gate_include` | 静态检查扫哪些文件，glob（`**` = 任意层级） |
| `audit_checklist` | 自审清单。改这里，JSON Schema 自动跟着变 |
| `codex.model_tiers` | `{"simple": "...", "core": "..."}`，配合任务包的 `tier` |
| `repair.max_attempts` | 打回重修上限，默认 2。别调高，`resume` 会累积上下文 |
| `git.auto_branch` | 默认 true，每个任务自动开分支 |
| `git.auto_commit` | 默认 **false**。保持 false，让人来决定提交什么 |

### 静态规则

```jsonc
{
  "id": "G01",
  "severity": "error",           // error 触发打回重修；warn 只记录
  "pattern": "\\bconsole\\.log\\s*\\(",
  "message": "提交前清理调试输出",
  "exclude": ["**/scripts/**"]   // 可选，按路径豁免这条
}
```

**改规则前必须先在干净代码库上 `gate --all` 跑一遍。**
正则非法会被静默跳过（只在输出开头打一条警告，别用 `tail` 截掉）。
闸门的第一要求是**不冤枉人**——假阳性会让 `run` 在第 0 轮判死，
白烧两轮 resume 去「修」没坏的东西。

---

## 命令

```bash
python3 ~/codexctl/codexctl.py doctor          # 环境自检
python3 ~/codexctl/codexctl.py probe           # 验证 codex 调用约定（只读沙箱）
python3 ~/codexctl/codexctl.py list            # 任务包与状态
python3 ~/codexctl/codexctl.py run T01         # 完整链路
python3 ~/codexctl/codexctl.py run T01 --dry-run
python3 ~/codexctl/codexctl.py gate --all      # 只跑静态检查，秒出
python3 ~/codexctl/codexctl.py report T01      # 打印最近一次审查包
python3 ~/codexctl/codexctl.py init-config
```

`run` 的开关：`--allow-dirty` `--no-branch` `--no-repair` `--no-audit`

**配置查找顺序**：当前目录 → `codexctl.py` 所在目录 → `~/.config/codexctl/config.json`。

---

## 产出

```
<项目>/.codexctl/runs/T01/latest/
├── report.md          ← 审查包，人和 AI 都能看
├── context.json       ← 同样内容的结构化版
├── diff.patch         ← 本次改动完整 diff
├── impl.prompt.md     ← 实际发出去的 prompt（含前言）
├── impl.jsonl         ← 原始事件流
├── repair1.*          ← 打回重修
├── audit.json         ← 结构化自审
└── build-0.log        ← 构建日志
```

记得把 `.codexctl/` 加进 `.gitignore`。

---

## 踩过的坑

**没配 `build.command` 就没有构建验证。** 打回重修只剩静态检查一条来源，
工具价值大打折扣——它当初就是为了补「Codex 跑不了项目构建」这个缺口写的。
哪怕只是 `["npm","run","typecheck"]` 也比没有强。

**在任务包或 `preamble` 里明确写「构建由外部负责，你不要自己跑」。**
没写这句时，Codex 曾花掉一百多万 input token 反复找编译器、试图自己编译。

**`codex exec resume` 不接受 `--sandbox` 和 `-C`。** 只有开新会话能传。
`build_codex_cmd()` 已处理，改那个函数时别改回去。

**跑 `run` 期间不要往项目里写文件。** 它以启动时的干净树为基线算 diff，
中途新增的文件会混进那一轮的审查包。

**自审结果不参与「本地验证是否通过」的判定。** 自审判 fail 但静态检查和构建都过时，
工具仍会说「本地验证全绿」——那个绿是虚的，终审要自己看 `audit.json`。

**换模型会让 prompt cache 失效**，输入成本明显上升。别频繁换。

**默认屏蔽 `OPENAI_API_KEY`**，走 ChatGPT 订阅额度。
要用 API key 把 `codex.use_subscription_auth` 设成 `false`。

**「构建通过」只代表构建通过，不代表行为正确。** 行为验证列成清单交给人去点。
