---
name: init
description: 为当前项目初始化 Trident 组织配置。
disable-model-invocation: true
argument-hint: "[项目目录]"
---

# 初始化 Trident 项目

先确定 Trident 仓库目录（下文记作 `<Trident>`）：插件设置里的 `${user_config.trident_root}` 是绝对路径时用它；为空或仍是占位符时，读 hub 数据目录里的 `repo-root`（hub 每次启动时写入）：数据目录是非空的 `TRIDENT_DATA_DIR`，否则 `$XDG_DATA_HOME/trident`（设了 `XDG_DATA_HOME` 时），否则 `~/.trident`。都没有时，请用户告诉你 Trident 仓库在哪。

1. 确定项目目录：有 `$ARGUMENTS` 时使用它，否则使用当前项目目录。
2. 先运行：`node "<Trident>/scripts/init-project.mjs" <项目目录> --dry-run`。
3. 向用户展示检测到的项目情况和将要写入的内容；只有得到明确同意后，才去掉 `--dry-run` 再运行一次。
4. 正式运行会执行基线检查。若它失败，说明失败的命令以及两种处理方式：先修复项目，或从 `trident.org.json` 的 `gate.commands` 中移除该命令。
5. 写入后提醒用户先检查、提交生成的 `trident.org.json` 和 `.gitignore` 改动：`trident.org.json` 是受保护文件，没提交时第一个任务会被拒绝。

只有用户明确要求满血模式时才使用 `--full`。请让用户本人确认 Google 条款风险，交由用户在自己的终端输入确认语或亲自传入 `--i-understand-antigravity-risk`，不得替用户输入或自行添加该参数。
