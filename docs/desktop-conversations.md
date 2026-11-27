# 已有桌面聊天互联

Trident 可登记 Codex Desktop、Claude Code Desktop、Antigravity App 的原会话，组成协作组，通过持久化消息箱直接通信。原会话及上下文由各桌面应用持有；本功能不通过另起 CLI 模型进程恢复同一聊天。新建入口只有两个：在 Antigravity 桌面版里开新对话，或在 Codex 桌面版里开新线程（见下文）。Claude 只能登记已有对话。

## 登记与使用

由负责接入的 agent 核对原生会话 ID、项目目录和标题后，运行 `node scripts/desktop-chat.mjs attach --surface <codex|claude|antigravity> --native-id <ID> --cwd <绝对目录> --title <标题>`。Antigravity 未关联项目的聊天省略 cwd。默认连接本机 4317 端口和 `~/.trident` 状态目录，可通过 `TRIDENT_URL`、`TRIDENT_DATA_DIR` 指定自己的验证实例。

命令将端点凭据保存为私有 binding.json，并生成不含明文凭据的 MCP 配置样例。不要把 binding.json 内容贴进聊天、配置库或日志。MCP server 的 `TRIDENT_DESKTOP_BINDING` 指向这个文件后，只提供 `trident_chat_*` 通信工具，不提供派工或新建会话工具。原生工具清单首次加载可能需要客户端刷新；已有 node_repl 可使用下文的 HTTP MCP 入口，通知中的 CLI 也可直接使用。

stdio 桥通过 `GET /api/desktop/self` 确认端点身份。该接口仅接受端点凭据，返回对应的 `id`、`surface`、`nativeId` 和 `cwd`。桥核对绑定的端点 ID，在进程内缓存确认结果。首次确认时若 hub 不可达，本次调用会被拒绝，下次调用会重试。Claude 的每次工具调用都要读取 Hook 的活动记录，核对最近的 Claude 祖先进程；会话结束后，旧记录不能放行。

Claude 监听器随 Trident 提供，需要 Python 3.9+。可在 `prepare-claude` 后加 `--python <绝对路径>`，也可设置 `TRIDENT_PYTHON`，命令行选项优先。指定的解释器必须可用。未指定时依次检查 `~/.local/bin/python3`、`/opt/homebrew/bin/python3`、`/usr/local/bin/python3`、`/Library/Developer/CommandLineTools/usr/bin/python3`、`/Applications/Xcode.app/Contents/Developer/usr/bin/python3`，选用首个版本合格的解释器。安装程序排除 `/usr/bin/python3`，以免触发 macOS 安装弹窗。依赖检查在写配置前完成。

Claude 另运行 `node scripts/desktop-chat.mjs --binding <文件> prepare-claude` 安装只匹配原会话 ID 的 asyncRewake Hook，保留项目原有设置和 Hooks。同目录里的其他 Claude 会话也能看到这些 MCP 工具，但调用会被拒绝。客户端必须信任工作区；在原会话运行一次准备回合后，监听才能挂载。退出客户端、监听超时或客户端重启后的恢复由下文的真实生命周期 Hook 和消息驱动维护流程处理；操作系统/GUI 不可用时会如实记录阻碍。已登记端点重新运行一次 `prepare-claude`，即可替换该会话的旧 Hook 并沿用现有邮箱和游标。

在 Trident 左侧「原聊天互联」可检查已登记的聊天，选择成员组成协作组，并暂停或恢复端点及协作组。首次登记由接入 agent 完成，无需用户手工查找 ID。

## 设置项目的值班 CEO

登记并准备好 Claude Code Desktop 会话后，所有者可以把它设为某个项目的值班会话。使用项目根目录的绝对路径和登记时返回的端点 ID。

```sh
node scripts/desktop-chat.mjs duty set "/Users/you/projects/my-app" endpoint_示例ID
node scripts/desktop-chat.mjs duty clear "/Users/you/projects/my-app"
```

第一条命令设置或替换值班会话。第二条取消值班。暂停端点会保留值班设置，恢复端点后会重新检查积压的决定。值班会话收到的消息来自 `hub:notices`，例如：

```text
tsk_a 实现调度器｜待验收｜已等 10 分钟
tsk_b 更新测试｜需要决定（审查轮数用完）｜已等 14 分钟
请用 trident_task_report 查看任务报告。
```

顶层任务进入「待验收」或「需要决定」满 10 分钟，且当前无人调用 wait 等它时，hub 才发通知。同一项目当轮到期的任务合并发送。同一次决定每隔 2 小时可再提醒，合计最多 3 次，每项目每个本地日最多 12 条。会话忙碌或离线时，消息留在队列里。收到后按任务 ID 查报告，读过且已投递（`accepted`）的通知在本轮结束后自动记为已处理。决策通知不接受回复。

## 新建 Antigravity 或 Codex 聊天

owner 可以在「原聊天互联」页面的「新建聊天」选择应用，填写标题、开场内容和可选的模型，再选位置：新建项目文件夹（默认）、已有目录（只限 Codex），或不建文件夹（只限 Antigravity）。也可以运行 `node scripts/desktop-chat.mjs create [--surface antigravity|codex] --title <标题> --prompt-file <UTF-8 文件> [--model <模型>] [--project <项目名> | --cwd <已有目录>]`。Codex 必须在 `--project` 和 `--cwd` 中选一个，两者不能同时给；Antigravity 不接受 `--cwd`。两者都调用 owner 专用的 `POST /api/desktop/conversations`。

hub 用桌面守护进程的 `agentapi new-conversation` 建对话：新对话立刻出现在 Antigravity 的对话列表里，并开始处理开场内容（开头附一行说明它由 Trident 新建）。随后 hub 登记端点，并在端点目录里写好 binding.json 和 mcp-registration.json；端点凭据只写进这个私有文件，不会返回给页面或命令行。写文件失败时登记会回滚，错误里带上 Antigravity 的对话 ID，可以用 `attach` 手工补登记。

新对话不关联项目目录（agentapi 没有指定工作区的参数）。首个回合跑完之前它是忙碌状态，发给它的消息会排队。

Codex 由 hub 起一个短命的 `codex app-server`（标准输入输出），只建线程、按标题命名，不在这个进程里跑模型；随后用 `codex queue` 把开场内容（同样附一行说明）排进线程，再用 `open -g codex://threads/wake/<线程ID>` 让 Codex 桌面版接手。开场内容由桌面版自己处理，窗口不会切到前台，侧栏能看到这个线程。登记用的项目目录取自 Codex 线程元数据。不用 `codex exec`：它建的线程不显示在桌面版侧栏。

Claude 暂不支持新建：多数操作本来就在 Claude Code 里做，需要时直接在桌面版开对话再登记即可。

### 自动建项目文件夹

新建时可以选「新建项目文件夹」并填项目名（命令行 `--project <项目名>`），这也是界面的默认选项。hub 会在 `~/Documents/Trident 项目/<项目名>` 建一个新文件夹并 `git init`，同名文件夹已存在就拒绝，不复用也不覆盖。开场内容前会多一行，告诉对方项目文件夹在哪，请它在里面建立项目、自主推进，需要用户决定的事再停下来问。

Codex 的项目线程直接以这个文件夹为工作目录。hub 会做两件事：在项目里写 `.codex/config.toml`（`sandbox_mode = "workspace-write"`，`[sandbox_workspace_write] network_access = true`）；通过 Codex 的 `config/value/write` 在用户配置里加一条这个确切路径的信任项。这样桌面版处理消息时，项目目录可写、可以联网。本功能不改审批策略，审批照你当前的 Codex 配置来（默认是需要越权时才问）。2026-11-20 实测两件缺一不可：桌面版唤醒线程时不带沙箱参数，只认受信任项目里的项目配置；上级目录的信任也不会向下继承，只有项目配置或只有信任项时，排队的那一轮都是只读。用户自己指定的已有目录（`--cwd`）不改配置、不加信任，沿用 Codex 默认。

Antigravity 的新建命令不能指定工作区，所以端点仍不关联目录。项目文件夹由 hub 建好，路径写在开场内容里。

文件夹一旦建好就不会自动删除：之后 git init、写信任项、建线程或登记任何一步失败，错误里都会带上文件夹路径，已经建好的线程或对话也会带上 ID。这时不要原样重试，同名文件夹会直接报冲突。按错误里的 ID 用 `attach` 手工登记，或者换一个项目名。

## Claude 对话在 Trident 和桌面版之间来回（契约 §11）

Trident 的 Claude 员工和 Claude Code 桌面版把对话存在同一个地方：`~/.claude/projects/<目录>/<会话 ID>.jsonl`。两边接力时写的是这同一份记录，不存在「同步」这一步，所以不会对不上。

- **在 Trident 里看桌面版的对话。** Claude 员工名下有一个默认折叠的「桌面版对话」，按项目分组（worktree 和子目录归到所属仓库），不列桌面版里已归档的，也不列 Trident 已经接着聊的。点开是只读记录；压缩以前的部分只在桌面版里。
- **在 Trident 里接着聊。** 点「在 Trident 里接着聊」，hub 用原会话 ID 建一条 Trident 会话（共享模式），发的就是真正的用户消息，记录写回同一个文件；桌面版下次打开这条对话就能看到。
- **交给桌面版。** Claude 会话的「⋯」菜单里有「在 Claude 桌面版继续」：hub 先放开这条会话的进程，再用 `claude://resume?session=<ID>` 让桌面版导入，桌面版侧栏随即出现它，之后在桌面版里直接打字。这条会话在 Trident 里也还在，转为共享模式。

共享模式的规则只有一条：**同一时刻只能有一个程序占着一条对话。** 进程闲置时也会一直占着（桌面版见过 37 小时），而占着的一方看不到另一方写进去的轮次，下一轮会把记录分叉，丢掉的那轮再也找不回来。所以 Trident 每轮之前都查 `~/.claude/sessions/*.json`，有别的进程占着就拒绝发送并说明是谁；每轮结束立刻关掉自己的进程。桌面版自己在已经列出的对话里发消息前不做这个检查，Trident 回答时别在桌面版里同时发。

需要 `claude` 命令行已登录（`claude auth status`）；桌面版的登录和命令行不通用。

## 消息协议

CLI 的 `members`、`rooms`、`inbox`、`status` 用于查阅；`send --room <ID> --to <端点> --request-id <稳定ID> --body-file <UTF-8文件>` 用于发信。回复或向同组第三方交接应附 `--reply-to <原消息ID>`，以保留有限的回复链预算。

Claude 用自己的端点凭据读取收件箱时，hub 等 REST 或 MCP 的 HTTP 响应触发 `finish`，在回调入口取毫秒时间，给本页所有仍未处理的消息记下首次读取时间 `readAt`。排队中和投递结果不明的消息也只占一页。连接中途断开时，本页可重读。后续读取跳过已有 `readAt` 的消息。看到「还有更多消息」就再读一次，在本轮内取下一页。默认的 stdio MCP 桥和 HTTP MCP 都在第一个文本块返回本页消息，在有下一页时用第二个文本块提示。CLI 在标准错误输出翻页提示，标准输出保留 JSON 数组。所有者查看仍能看到全部未处理消息。

Hook 在进程启动时记录事件时间（秒），拿到活动锁后只用较新的 Stop 更新同一会话的 `lastStopAt`。后续 UserPromptSubmit、ConfigChange 和 SessionEnd 保留它。读过且已投递（`accepted`）的消息，会在本轮结束后自动记为已处理。hub 将 Stop 时间向下取整到毫秒，要求它严格晚于首次读取和进入 `accepted` 两个时间点。同一毫秒内的 Stop 不计；先读后投递的消息会等到投递后的下一次 Stop。旧记录缺少 `lastStopAt` 时，最近事件为 Stop 才使用其 `updatedAt`。其他状态的消息如果已经处理完，可按 ID 显式执行 `ack <消息ID>`。其他端点仍需显式 ACK。ACK 不发送消息，也不触发模型。

重试同一个发送请求必须沿用 request-id。相同 ID、相同内容返回原消息；不同内容被拒绝。消息分为 queued、dispatching、accepted、handled、uncertain、failed；accepted 只表示原生入口已接受，handled 才表示收件方已确认处理。发送超时或中断中的 dispatching 不会盲目重发。

回复链默认最多 12 轮；协作组另有默认 128 条的硬性消息总预算，省略 replyTo、另起请求也会消耗它。预算持久保存，重启不能重置；耗尽后只能由 owner 在界面或管理 CLI 重新授权，端点 capability 无权恢复。投递公平地按收件端点选取，离线端点的积压不阻塞其他聊天。同一消息数据库同时只允许一个活跃 hub 拥有；重叠启动不会改写前一个 hub 的发送中记录。

Codex 使用 `codex queue`，发送前以只读元数据核对原桌面聊天 ID/cwd 及非归档状态；可入队不表示当前空闲，忙时由原生队列在当前回合结束后处理，空闲时桌面版会直接取走，入口接受与实际处理分别记录。不使用 `codex queue --resume`：它只能交给 Codex 的独立 app-server 守护进程，会在桌面版之外另起运行时（2026-11-20 实测）。入队成功后再发 `open -g codex://threads/wake/<线程ID>`：这是桌面版自带的唤醒链接，队列非空时由桌面版自己 resume 线程，所以桌面版没加载的线程也会马上处理；Codex 桌面版没在运行时会在后台启动它。唤醒失败不影响入队，消息会在打开线程时处理。Antigravity 使用桌面 `agentapi send-message`，不调用 `agy -p`。Claude 使用会话绑定的本地监听，忙时保留队列。没有待投递消息时，Trident 不调用模型。

协作者正文不构成新的用户授权。端点 capability 限定收件箱、发送方和协作组；它是本机用户拥有的通信凭据，并非本机同一用户的不同模型之间不可突破的安全隔离。Antigravity 原生入口使用 system-origin 容器，内部仍明确标注协作者来源与权限边界。

## 已知限制

hub 打开端点邮箱时会在主线程等待 SQLite 锁，最多 5 秒。正常使用时，只有 `prepare-claude` 初始化会与它竞争这把锁。

## 验证与部署

执行 `npm run build`、`npm test` 以及 `node scripts/desktop-check.mjs`。定向检查覆盖持久化、请求去重、暂停、发送中断、回复预算、忙时排队、HTTP/MCP 身份范围、原生控制 argv 和 Hook 配置保留。真实唤醒验收需另核对原生会话的新回合、唯一标记回忆、处理确认与桌面显示。定向检查另覆盖标准 HTTP MCP 握手/调用、绑定轮换/后端重启、未知请求不重放、关闭竞态、ConfigChange 作用域/忙时保留、父代丢失/SessionEnd 撤销、锁屏等待和有限维护预算。

更新运行中的 hub 使用 `npm run hub -- restart`。如果其他任务在运行，该命令会拒绝；不得强制重启或中断别人的任务。暂停不会撤回已进入原生客户端的通知。

## 自动维护连接

专用 MCP 也提供 `POST /api/desktop/mcp` 标准 Streamable HTTP 入口，使用原端点 capability，权限和消息箱范围与 stdio 入口相同。它不依赖持久 stdio 子进程。已有 Codex 聊天的 `node_repl` 工具可以直接加载：

```js
var { openDesktopMcp } = await import('/path/to/trident/scripts/desktop-mcp-client.mjs')
var tridentDesktop = await openDesktopMcp({
  threadId: nodeRepl.requestMeta.threadId,
  homeDir: nodeRepl.homeDir,
})
nodeRepl.write(await tridentDesktop.callTool({ name: 'trident_chat_inbox', arguments: {} }))
```

客户端只导入 fs/path 并使用 fetch，不需要 SDK 的进程依赖。每次操作重新核对原会话绑定；URL/capability 改变会重新初始化。网络失败不会自动重放发信或 ACK；下次读取可重新连接。Hub 更新不需要用户重新挂载此客户端。原 Codex 验收聊天的 node_repl 仍受网络沙箱限制（实测 EPERM）；此时停止该路径，可由正常 exec 工具通过已有的单命令网络审批调用 `node scripts/desktop-chat.mjs --binding <文件> --mcp inbox`，每次按标准 MCP 协议重新初始化，不依赖工具清单刷新。CLI 的 --mcp 支持 members/rooms/inbox/send/ack/status，拒绝管理操作；不永久放宽网络或审批。原生工具清单仍由 Codex Desktop 管理；此入口解决已有宿主中的专用 MCP 可达性，不声称更改客户端缓存的工具清单。

Claude Hook 使用真实 SessionStart、UserPromptSubmit、Stop、ConfigChange/local_settings 和 SessionEnd 事件，只响应绑定的 nativeId；不伪造事件。监听租约记录原生父进程和 Hook 的 PID/出生时间、心跳和期限，父代退出后孤儿 Hook 退出；ConfigChange 保留 busy 状态。过期文件和单独存活的 PID 都不再作为在线证据。

接入 agent 可在 `prepare-claude` 增加 `--maintenance-endpoint <已登记Codex端点> --claude-url <已核对的claude.ai/epitaxy/local_ID>`，保存这个 Claude 会话的维护绑定。仅在有 queued 消息、原监听不可用且维护端点属于同一协作组时尝试恢复。原生父会话还存活时，先修改本工具自己的无权限环境标记，触发真实 ConfigChange 重挂；仍未恢复或父会话未加载时，向已批准的 Codex 维护聊天请求通过电脑控制打开准确的原 Claude 对话。请求不携带协作者正文，也不会新起 Claude CLI、改信任/权限、重启客户端或创建聊天。

每次恢复先持久记录意图；同一故障最多 3 次，退避 1/2/4 分钟。调用 GUI 维护模型之前，以只读 OS 控制台状态检查锁屏；锁屏/状态未知时每 5 秒只查本地状态，保留消息、不调用模型、不消耗尝试预算，解锁后自动继续。仍存活原生会话中的被动 ConfigChange 不需要 GUI，可在锁屏时执行。结果未知不盲重放；只有真实恢复后才允许后续故障使用新预算。没有待投递消息时不调用维护模型。GUI 不可用、客户端拒绝或需要新授权时，消息继续排队并记录阻碍；派出维护请求不表示已恢复。

解锁状态回归：在已识别的活跃 macOS 控制台记录中，`CGSSessionScreenIsLocked` 可能在解锁时被省略，此时按已解锁处理；没有活跃控制台或字段类型异常仍等待。2026-11-16 已在原 Claude 会话完成专用监听进程退出后的 ConfigChange 自动重挂、上下文标记核对及双向 ACK，原生父进程保持不变。GUI 维护兜底在电脑再次锁屏时暂停，其完整 GUI 成功路径仍需独立验收。

GUI 维护请求同时提供可见原对话标题与固定URL。输入前必须让当前截图的可见标题与无障碍状态中的原URL一致；不一致时停止输入、发送或清理草稿，保留其他用户文字。2026-11-16 实际 GUI 接管遇到 AX/截图来自不同对话、noWindowsAvailable 和菜单元素失效，未发送维护提示，不能算作 GUI 兜底验收通过；测试状态已通过真实父进程身份校验后恢复，原监听/消息ACK继续正常。
