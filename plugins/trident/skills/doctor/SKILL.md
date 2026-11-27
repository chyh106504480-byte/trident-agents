---
name: doctor
description: 检查 Trident 运行环境、项目组织配置和忽略规则。
disable-model-invocation: true
---

# 诊断 Trident

先确定 Trident 仓库目录（下文记作 `<Trident>`）：插件设置里的 `${user_config.trident_root}` 是绝对路径时用它；为空或仍是占位符时，读 hub 数据目录里的 `repo-root`（hub 每次启动时写入）：数据目录是非空的 `TRIDENT_DATA_DIR`，否则 `$XDG_DATA_HOME/trident`（设了 `XDG_DATA_HOME` 时），否则 `~/.trident`。都没有时，请用户告诉你 Trident 仓库在哪。

依次检查下列项目，并把每个发现的问题连同修复方法列出来：

1. Hub 服务：运行 `node "<Trident>/scripts/hub-service.mjs" status`。服务还没装时，在 Trident 仓库目录执行 `npm run hub -- install`；装了但没在运行时，执行 `npm run hub -- start`。
2. Codex：运行 `codex --version`。找不到命令时，安装并完成 Codex 登录后重试。
3. 当前项目组织图：调用 `trident_org`。没有 `trident.org.json` 时，运行 `/trident:init`；配置报错时，按错误位置修正该文件。
4. Antigravity：运行 `node "<Trident>/scripts/doctor.mjs"` 检查是否可开启满血模式，以及启用后的专用 HOME 登录状态。若组织图中的 agy 为 `active: true`，核对 doctor 是否显示 agy 已启用。若 hub 开关未启用，说明当前组织图与 hub 配置不一致，并告知用户可在本人确认风险后运行 `npm run hub -- install --full`。
5. Git 忽略规则：确认当前项目的 `.gitignore` 忽略 `.trident/`。没有时添加这一行，避免任务运行产物进入版本控制。

没有发现问题时，明确说明检查通过。

只有用户明确要求满血模式时才使用 `--full`。请让用户本人确认 Google 条款风险，不得代输确认语或自行添加 `--i-understand-antigravity-risk`。
