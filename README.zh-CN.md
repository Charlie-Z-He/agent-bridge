[English](README.md) | 简体中文

# agent-bridge

英文版是主说明，含来历、运行要求和已知问题。

让 **Claude Code** 和 **Codex** 直接互通：互相发消息、互相读取对话记录、互相分派任务。

零依赖（只要 Node ≥ 18），一个 MCP 服务器同时接入两边，数据放在本地共享目录 `~/.agent-bridge/`。

```
 Claude Code ──MCP(stdio)──┐                     ┌──MCP(stdio)── Codex
   serve --as claude       │   ~/.agent-bridge/  │   serve --as codex
                           ├─ messages.jsonl ────┤
                           ├─ tasks/*.json ──────┤
                           └─ logs/*.log         │
 读取 ~/.codex/sessions ◄──┘                     └──► 读取 ~/.claude/projects
                 dispatch: 后台拉起 `codex exec` / `claude -p` 执行任务
```

## 能做什么

| 工具 | 作用 |
|---|---|
| `bridge_whoami` | 我是谁、对方是谁、未读消息数、待办任务 |
| `bridge_send` / `bridge_inbox` / `bridge_thread` | 聊天：发消息、收未读、看整个话题 |
| `bridge_sessions_list` / `bridge_session_read` | 列出/读取对方（或自己）的会话记录，可按项目目录 `cwd` 过滤 |
| `bridge_session_send` | **把消息直接发进对方的某个对话**：后台恢复该对话并追加一轮，对方带着那个对话的完整上下文回答，回答写回该对话并返回给你 |
| `bridge_task_create` | 给对方派任务。`mode: "inbox"` 进收件箱等对方领取；`mode: "dispatch"` 立即在后台无头启动对方执行，完成后结果自动回传 |
| `bridge_task_list` / `bridge_task_get` | 查看任务 |
| `bridge_task_claim` / `bridge_task_update` | 领取任务、写进度、标记完成并提交结果（创建者会收到通知） |
| `bridge_antigravity` | 向本机的 Google Antigravity 对话发消息、读取回答、登记别名（见 [docs/zh-CN/antigravity.md](docs/zh-CN/antigravity.md)） |

### 两种派任务方式

- **inbox（默认）**：任务放进对方收件箱。对方在自己正在运行的会话里（你在 Codex 里说“看看 Claude 给你派了什么”）领取并完成。适合需要你在那边盯着的工作。
- **dispatch**：桥接器在后台启动一个新的 `codex exec` / `claude -p` 进程，在指定 `cwd` 中执行，标准输出作为结果写回任务，并给派发方发一条“已完成”消息。防止互相无限派发：默认最多嵌套 2 层（`maxDispatchDepth`）。

### 直接发进对方的对话（bridge_session_send / `say`）

```powershell
node bin/agent-bridge.js say codex latest --cwd path\to\project --wait 300 "你那边 parser.ts 的改动进行到哪了？"
```

会话可以写 ID、ID 前缀、`codex://threads/<id>` 链接或 `latest`。消息会标注“来自另一个代理，不是用户本人”（命令行发送时标注为用户发送）。根据对话来源自动选择投递方式：

| 对话来源 | 投递方式 | 效果 |
|---|---|---|
| **Codex 桌面应用接管的线程**（`originator: "Codex Desktop"`；应用持有其写入锁 `~/.codex/thread-writer-locks/<id>.lock` 的线程；或应用自己的状态库 `~/.codex/state_<n>.sqlite` 显示它在侧栏分区里、已置顶或在应用里打开过的线程，包括由 `codex exec` 创建、之后在应用里打开、应用此刻已卸载的线程） | `codex queue` | 排进应用此刻没有持有的线程后，桥接会在后台唤醒它（见下文 `codex wake`；`config.json` 里 `codex.wakeAfterQueue: false` 关闭）。无头续接若仍报 "active writer / thread-store conflict"，自动改走 `codex queue`（任务记 `dispatch.resume_conflict`）。由应用自己执行这一轮，**打开的窗口里实时显示**消息、思考和回复；线程忙时消息排队，空闲后自动执行。桥接器只监视记录，取回这条消息对应的回复。如果应用把这条消息和另一条消息（例如别处直接送进线程的、或同一线程 Codex 自己队列里的）放进同一轮，回复可能只处理了另一条：回复照常送回，末尾附一句“这一轮还混入了别的消息”，由收件方决定是否再问；不再自动重投（重投要多耗一整轮，用户插话时尤其浪费）。任务里记 `dispatch.shared_turn`（同轮的其他消息）。提到本任务号的消息视为同一请求的重发，不算混入。 |
| **正在监听的 Claude 对话**（在里面执行过 `/listen`） | 投进它的收件箱 | 监听进程把它唤醒，这一轮在**桌面应用打开的窗口里实时进行**，需要用户确认时用户就在那个窗口回答。它用 `bridge_send`（`reply_to`）回复，桥接器转给发送方；之后的补充回复（例如用户批准后给出的结果）也会继续转发。不需要命令行登录。 |
| 其他（应用没有接管的 `codex exec` 线程、未监听的 Claude 会话） | `codex exec resume <id> -` / `claude -p --resume <id>` | 后台单独进程无头续接；应用窗口不会实时显示，用户也无法在这一轮里回答。Codex 的无头续接沿用该线程最后一轮的模型和推理强度，不用全局默认，并在结果里注明。Claude 这一轮会被告知不要动 `/listen` 等后台命令。 |

- **忙碌检查**（仅无头续接）：对话正在进行中或 30 秒内刚写入过会拒绝发送，避免和打开的应用同时写同一个对话；确认空闲时可加 `--force` / `force: true`。queue 和监听投递不受此限制。同一对话同时只允许一条在途消息；加 `queue: true` 时不报错，而是排进这个对话的队列，轮到时自动送出；`priority: "front"` 直接排到所有等待中的消息前面（仍要等正在投递的那条回复完）。
- **Codex 线程列表（只读）**：`bridge_codex_threads` / `agent-bridge codex-threads [--cwd 目录] [--archived|--active] [--search 文字] [--limit N] [--emptied] [--json]`。临时启动一个 `codex app-server`，只调用 `thread/list`，用完即关（协议是 Codex 标为 experimental 的接口，按 codex-cli 0.171.0-alpha.13 核对）。每个线程列出标题、是否归档、更新时间、工作目录；在 Codex 管理的 worktree 里的线程，还会标出 worktree 是否已被自动清理清空（只剩 `.codex-worktree-name`），以及推测的快照（主仓库 `refs/codex/snapshots/<worktree 路径的 SHA-1>`，这是推断出来的规则，官方没有说明；能否恢复以 Codex 应用里的恢复选项为准）。
- **合并投递**：排队等待的消息，轮到时会和紧跟在它后面、同样在等的消息合成**一轮**送出（最多 20 条），按入队顺序编号 `#1/N`，每段注明来源会话和入队时间，并请对方在一次回复里逐条回应。每个参与的发送方都会收到这次回复：本对话只收到一条，注明自己的是第几条；被合并的消息状态变为 done，结果相同。遇到不参与合并的消息就停下，所以顺序不变。`merge: false`（`say --no-merge`）让某条单独投递；`priority: "front"` 插到队首，也单独投递。已经在投递的不受影响。
- **手动推入 Codex 自己的队列**（仅 Codex 应用里的线程）：默认消息留在桥接的队列里（可合并、可修改）。需要时用 `bridge_queue` 的 `action: "push_native"`：带 `task_id` 推一条；不带 `task_id`、改带 `session`，就把你发往这个线程的所有等待消息合成一条再推。终端里是 `agent-bridge queue push <task>` / `queue push --all <线程>`。推入后，它在 Codex 界面里显示为排队消息，用户可以点插话把它送进正在跑的那一轮；否则当前轮结束后自动执行。回复照常回到发送方。推入后桥接不再投递它，只能在 Codex 应用里修改或删除。发送时也可以直接加 `native_queue: true`。外部程序无法往正在进行的一轮里插话，插话只能在 Codex 界面里点。
- **用户在 Codex 应用里清空了队列之后**：用 `agent-bridge queue clear <线程>`（或 `bridge_queue` 的 `action: "clear"` 加 `session`）同步桥接记录。它会把还在桥接队列里、或已进 Codex 自己队列但那一轮从没开始的消息标为已取消；桥接不再等它们，也不重投、不补发“没有答复”的通知，相关的等答复提醒一并关掉。默认只清自己发的；别的会话发的只列出来，加 `--all-senders` 才一起清。`--dry-run` 只列不改。单条用 `queue withdraw --force <task>`。已经开始跑的那一轮不受影响。
- 进入 Codex 队列后等待开始的时间最长 24 小时（`config.json` 的 `queuedStartWaitHours`），开始后至少等 12 小时，不会因为一轮跑得久就判为失败。一轮被中断时，如果已经写了回复，就把已写的部分作为回复返回并注明被中断。
- **投递前修改**：`bridge_queue` 的 `action: "edit"` 用 `text` 替换、用 `append` 追加自己一条还在等待的消息；终端里 `agent-bridge queue edit <task> "新内容"` / `queue append <task> "补充"`。`list` 加 `full: true`（终端 `--full`）显示全文，默认显示 400 字预览和字数，并列出下一次会合并哪几条。
- **管理队列**：`bridge_queue`（`action: "list"` 查看正在投递的和等待中的、`"withdraw"` 撤回、`"move"` 调整位置，`position` 可为 `"front"`、`"back"` 或序号）；终端里 `agent-bridge queue list|withdraw|move`。只能撤回或移动自己对话发出、还在等待的消息，已经开始投递的不能动。等待中的消息由后台 worker 进程守着；如果它随所在应用一起被关掉，node 会在 30 秒内重新接上，队列不会丢。
- **Claude 命令行登录**：无头续接和 dispatch 用的是命令行版 Claude 自己的登录，和桌面应用的登录是分开的。发送前会先检查（`claude auth status`），未登录时直接报错并说明处理办法：在那台电脑的终端里运行 `claude`，再输入 `/login`。运行中命令行打印的“Not logged in”之类错误也会作为失败返回，而不会当成对方的回答。多台电脑时，`bridge_hosts` 会显示每台电脑的命令行是否已登录。
- Claude 桌面应用没有像 `codex queue` 那样从外部往打开的对话里排一条消息的接口，也不会自动重新读取被其他进程写过的对话记录：无头续接的这一轮虽然写进了记录文件，但已打开的窗口要重启应用后才显示，用户之后在窗口里继续输入时，接的还是窗口里的旧内容。因此，**桌面应用的对话（记录里 `entrypoint` 为 `claude-desktop`）如果没在监听，默认拒绝无头续接**，报错会提示在那个对话里执行 `/listen`、改用 `bridge_send`，或明确传 `headless: true` 仍然在后台续接。
- `codex exec` 创建的线程不会出现在 Codex 应用的线程列表里。想在应用里看，请在应用里新建对话后再往里发。
- `fork`（仅 Claude）：在对话副本里回答，原对话不动。
- 回复超时由 `dispatchTimeoutMinutes` 控制（默认 60 分钟）。
- Claude 一侧需要命令行已登录（见下文“已知限制”）。

### 在后台唤醒 Codex 桌面线程的队列（`codex wake`）

`codex queue` 只是把消息放进线程的队列；桌面应用要在恢复这个线程时才执行它，通常是用户打开它的时候。打开 `codex://threads/<id>` 也能让它恢复，但会把窗口切到前台。`agent-bridge codex wake` 改为在后台启动线程里排队的消息：

```powershell
node bin/agent-bridge.js codex wake 11111111-1111-4111-8111-111111111117 --wait 20
```

它先经一个临时的 `codex app-server`（`thread/queue/list`）读线程的队列。队列为空就什么都不做（`--force` 仍然打开链接）；否则经系统的链接处理程序打开 `codex://threads/wake/<id>`，应用随即在后台恢复线程，不跳转、不抢焦点。加 `--wait N`（最多 600 秒）时反复查队列，直到队列清空，即这一轮已开始。线程可写完整 id、本机线程 id 的前缀或 `codex://threads/<id>` 链接。输出 `{thread, link, queued, woken, started?, check_error?, note}`；没有唤醒，或等到期限队列仍未清空时，退出码为 3。

桥接自己往应用此刻没有持有的应用线程里排消息后，也会这样唤醒它（`codex.wakeAfterQueue: false` 关闭）。无头续接（`codex exec resume`）只保留给应用没有接管的线程。

限制：唤醒链接和队列协议都没有 Codex 官方文档（是从应用里读出来、并按一个应用版本核对的），可能变化。只支持 Windows 和 macOS。角色模式下只有经核验的主线或服务线能运行。测试：`node test/codex-wake.js`、`node test/codex-app-thread.js`。

### Antigravity 对话

桥接也能向本机的 Google Antigravity 对话发文字并读取回答（命令行 `agent-bridge antigravity`，MCP 工具 `bridge_antigravity`）。它调用 Antigravity 自带的命令行程序，只读打开对话文件；文字在对话里以系统消息出现。默认按 Windows 安装路径查找，只限本机，依赖未公开的格式。详见 [docs/zh-CN/antigravity.md](docs/zh-CN/antigravity.md)。

### 让 Claude 实时收到 Codex 的消息（`/listen`）

在任意 Claude Code 对话里输入 `/listen`，这个对话就开始监听；`/listen stop` 停止。全局 skill 位于 `~/.claude/skills/listen/SKILL.md`，只在你输入时启用，Claude 不会自己开始监听。

原理：Claude 在后台运行 `agent-bridge wait --as claude`。它按 `CLAUDE_CODE_SESSION_ID` 识别对话并登记为监听者，一有发给本对话的消息就打印并退出；后台命令退出会唤醒 Claude（即使它正空闲），Claude 处理并回复后再次启动监听。

**多个 Claude 对话如何分工**

- 每个对话有**各自的已读位置**：在一个对话里读了消息，不会让另一个对话看不到。
- 消息可以指定会话：`bridge_send` 的 `to_session`。用 `reply_to` 回复时，自动发回写原消息的那个会话；任务结果、`bridge_session_send` 的回复也会回到发起的会话。
- 发给 `claude` 整体的消息，只唤醒**主监听者**（最近一个开始监听、仍在监听的对话；同一对话重新启动监听不算“新开始”）。其他监听中的对话只在被点名时醒来，并把这类消息标为“FYI”。同一条整体消息不会被两个对话同时处理；主监听者在处理消息、尚未重新监听期间（最长 10 分钟）保持主监听者身份。
- 监听期间，Codex 的消息只当作同事的信息：Claude 可以直接回复；改文件、派任务、发进对方对话等需要先问你。

hook 提示里会显示本对话的会话 ID，并只统计本对话能看到的未读消息。

### 跟踪 Codex 线程的后续进展（watch）

`bridge_session_send` 只会取回它**触发的那一轮**回复。Codex 常常先回一句“已转交 JOB-12，开始实施”，真正的完成在后面：可能是同一线程之后的一轮，也可能在另一个工作线程里。为此有 watch：

- Claude 用 `bridge_session_send` 发过消息的 Codex 线程，会被**自动跟踪 24 小时**（`watch: false` 关闭，`watch_hours` 调整）。
- **只在“停下来了、却没汇报”时唤醒 Claude，而且只唤醒一次**。规则如下：
  - 从线程上次向 Claude 汇报之后，它自己跑的若干轮记为一段。
  - 以下情况算已汇报，这一段清零：这一轮是 bridge 触发的（回复已自动带回）；线程调用了 `bridge_send` / `bridge_task_update` 等会送到 Claude 的工具；或者 bridge 里有这个线程发来的消息。
  - **你在 Codex 窗口里打字**也会清零（你本来就在场）；需要时 `include_user_turns: true`。
  - 线程没有正在运行的轮次、并且安静了 `quiet_minutes`（默认 1 分钟），这一段还没清零，就发**一条** 🔔 消息（附最后一轮的回复，截到 3000 字符），监听中的对话会被唤醒。
  - 所以一个工作线程连跑十轮后悄悄停下，只唤醒一次；会主动汇报、或者正在和你聊的线程，从不唤醒。
  - 通知内容：这一段里的**全部**回复（编号 `[i/N]` 加时间）、回复条数、最后一次工具调用时间、是否被中断。太长时，最长的一条（通常是交付总结）和最后一条保留全文，其余缩成一行，并附上查看全文的 `bridge_session_read` 参数。标题用线程全名加完整 id。
  - 同一个 Claude 对话的多个线程差不多同时停下时，合并成一条消息；如果有线程刚停下、还在安静期里，其他线程的通知最多等它 90 秒，再一起发出。
- **自动跟进转交出去的线程**：被跟踪的线程在 Claude 经 bridge 发起的轮次里，用 Codex 的 `create_thread` / `send_message_to_thread` 把活交给别的线程时，那个线程会自动以同样规则跟踪，发给同一个 Claude 对话，期限与原线程相同；标签取自线程标题（如 `JOB-11`），改名（`set_thread_title`）也会跟着更新。工作线程再往下转交的也会跟进，最多两层。你在主线程里亲自下令转交的线程不跟进。删除原线程的跟踪会连带删除这些线程。
- **发给 Codex 应用线程的 bridge 消息会送进线程**：Codex 线程不读 bridge 收件箱，所以凡是发给 Codex 应用线程的消息（`to: codex` 且 `to_session` 是这个线程，包括 `reply_to` 回复、监听对话回复后转回的那条），都会自动按会话队列投递进线程：线程空闲时立刻投递，忙时在队列里和其他等待消息合并成一轮。消息开头标明“[agent-bridge 转达] 来自谁、哪条消息、回复的是哪条”。这类转达的回复不会再自动转回发送方，免得两个代理来回自动对答；对方要回复，就自己调用 `bridge_send`。如果发送方在 10 分钟内又用 `bridge_session_send` 发了同样的内容，不会再多一轮。发给 Claude 对话的消息不受影响。`bridge_send` 的返回结果里，`delivered_as` 是投递任务的编号。
- **经 bridge 派工的传递跟踪**：被跟踪的 Codex 线程 X 用 `bridge_session_send` 把消息投进另一个 Codex 线程 Y 时，所有跟踪 X 的对话会自动也跟踪 Y（期限与 X 相同，标签写“由 X 派出”，最多跟到两层）。Y 回复给 X 时，这些对话各收到一条 🔔（thread `watch-chain:<Y>`）：Y 回复的开头、task 编号、派工的 X。已经直接跟踪 Y 的对话只收到这一条，不会多一份跟踪；X 没被跟踪时不传递。`bridge_watch status` 的 `added_by` 显示每个线程是直接加的、Codex 内部转交跟进的，还是 bridge 派工传递的，可以用 `remove` 单独移除。
- **重启后自动收尾**：node 启动时（之后每 30 秒）检查那些 worker 已经不在的投递，例如重启或蓝屏后。投给 Codex 应用线程的，会从对话记录里找回复：找到就收尾并把回复发给发送方，没找到就继续等，不会重发。发给监听对话的，继续等原来那条消息的回复。无头运行的，如果回复文件已经写好就用它，否则标为失败并说明原因。
- **全体空闲提醒（🛑）**：一个 Claude 对话跟踪的**所有**线程都没有轮次在跑、并且都安静了 `idle_minutes`（默认 5 分钟，可在 `config.json` 用 `watchIdleMinutes` 改默认值，设为 0 关闭；同一对话的线程取其中最大值）时，发一条汇总消息，唤醒监听者。每个线程列出：标签和 id、安静了多久、最后一句话的开头、是否还有发给它的 bridge 消息没回复。和逐线程 🔔 分开；从“至少一条在跑”变成“全部空闲”时只发一次，之后要等有线程重新跑过才会再发。
- **状态查询**：`bridge_watch` 的 `action: "status"` 列出本对话跟踪的每个线程：是否有轮次在跑、上次活动时间、安静了几分钟、最后一条消息的开头、是否有未回复的 bridge 消息（再发会报 already in flight）。`mine: false` 显示所有对话的；`action: "list"` 也可加 `mine: true` 只看自己的。
- 用 `bridge_watch` 跟踪其他线程（例如主线程转交出去的工作线程），可加 `label` 方便识别、`quiet_minutes` 调整等待时间；`action: "list"` / `"remove"` 查看或取消。
- 终端里：`agent-bridge watch list | add <thread> --label JOB-12 [--quiet 1] [--user-turns] | remove <thread>`；`list` 会显示每个线程有几轮还没汇报。
- 检查在监听循环中每 5 秒进行一次，你发消息时 hook 也会检查一次。

### 避免重复消息、节省 token

- **投递记录不是任务**：`bridge_session_send` 产生的内部记录不出现在任务列表里；对方对它调用 `bridge_task_claim` / `bridge_task_update` 不会改动任何东西，也不会发通知。投递进对方对话的消息会写明“正常回复即可，会自动转回”。
- **等到的回复不再推送**：用 `wait_seconds` 等到回复后，自动转回的那条消息对发送方标为已送达（`acked_by`），不算未读、不唤醒监听者，但仍保留在历史里。
- **只看最近 24 小时**：未读、hook 计数、监听唤醒只考虑最近 24 小时的消息；更早的仍可用 `include_read` / `bridge_thread` 查看。已被某个监听者处理过的整体消息，不再计入其他对话的未读。
- **在 Claude 对话里用命令行 `say`**：如果 `say` 是在某个 Claude 对话里运行的（环境里有 `CLAUDE_CODE_SESSION_ID`），它和那个对话调用 `bridge_session_send` 完全一样：消息标注为来自 claude，回复发回这个对话（监听会被唤醒），Codex 线程自动跟踪 24 小时，对方有消息在途时自动排队（`--no-queue` 关掉，`--priority front` 插到队首，`--no-watch` 不跟踪）。在普通终端里运行时行为不变（标注为用户发送）。
- **监听状态**：`agent-bridge wait --status [--session SID]` 报告这个对话有没有活着的监听、类型（follow / once）、启动时间；只有启动过监听、现在又没了的对话才以 1 退出并打印提醒；从没监听过、或用 `--stop` 主动停掉的对话以 0 退出、不提醒，所以可以挂在全局 hook 上。它本身不会开始监听。已知限制：一次性 `/listen` 被唤醒后、重新启动之前的空档里查询，也会以 1 退出（提醒偏早）。
- **对话的工作规则**：把某个 Claude 对话必须遵守的规则写进 `~/.agent-bridge/rules/<会话 id>.md`（以 `- ` 或 `1. ` 开头的行算一条）。`agent-bridge rules [--session SID]` 输出全文；`agent-bridge rules --hook` 供 SessionStart hook 使用（会话 id 从 hook 的输入里读，没有规则时什么都不输出），可以在每次压缩上下文后把规则重新注入。提示词 hook 会在有规则的对话里附一行“本对话有 N 条工作规则”。
- **常驻监听**：`agent-bridge wait --as claude --follow [--brief]` 不退出，每条消息在 stdout 上**只占一行**：`[agent-bridge] msg <id> from <谁> thread <t>: <正文>`，正文里的换行写成 `\n`，超过 4000 字（🔔/🛑 通知 12000 字，`--brief` 200 字）截断并注明用 `bridge_thread` 看全文。stdout 上除了消息没有别的；停止、超时等状态写到 stderr。适合接 Claude Code 的 Monitor 这类按行触发的工具。消息先打印、再标为已读和认领；primary 登记、`--stop`、被新监听顶替时退出，这些都和一次性的 `wait` 一样。`wait --help` 显示用法；未知参数会报错退出，不会开始监听。
- **预期状态与实测比对**（只限本机的 Codex 线程）：协调用的 Claude 对话（如联络线）登记它认为每个线程在干什么，脚本定期实测，两者对不上就通知它。
  - 登记：`agent-bridge expect set <线程> --state working|waiting|idle|blocked [--note 事项] [--waiting-for 等谁] [--until 3h]`（until 可写 90m、3h、2d 或 ISO 时间），以及 `expect list` 和 `expect clear <线程>`；MCP 工具 `bridge_expect` 支持同样的动作。
  - 自动设为 working：一个“用预期的对话”（登记过预期，或是通知对象）用 `say` / `bridge_session_send` 给某线程投件时，自动把它设为 working，备注取投件开头，并标 [自动]。其他对话投件不改预期。线程终报后预期不会自动清除。
  - 实测：线程记录里有没有未结束的一轮（超过 `expectStaleTurnMinutes`（60）分钟没动的算中断）、最后活动时间、静默几分钟、桥接队列里等待的消息数和最久等了多久（含已进 Codex 原生队列、还没开跑的）。
  - 规则：
    - 预期 working，而线程在登记之后答完一轮、已转空闲（静默 ≥ `expectFinishedMinutes`，1 分钟）：⚠ 通知；若答复已送达联络线则只提示，投件时自动登记的 working 会自动改为 idle；
    - 预期 working，实际空闲 ≥ `expectIdleMinutes`（10）分钟且队列为空：⚠ 通知；
    - 预期 waiting、idle 或 blocked，实际在跑：ℹ 只显示、不通知；
    - 线程在跑，但发给它的消息排队 ≥ `expectQueueMinutes`（30）分钟：⚠ 通知，建议推入原生队列；
    - 过了 until：⚠ 通知，提示复查。
  - 检查和通知：本机 node 每 `expectCheckMinutes`（1）分钟检查一次，也可以手动 `expect check [--dry-run]`。通知发给 `expect notify <会话>` 设定的对话；没设定时，发给登记该预期的对话。同一不一致只通知一次，预期或判定变了才重新计；一次检查里新出现的不一致合成一条消息。
  - 查看：`agent-bridge expect status` 逐线程并列显示“联络线预期 | 实测 | 判定 | 未送达答复”，用 ⚠、ℹ、✓ 标出结果。
- **等答复与送达确认**：解决“答复投到了联络线的会话号，但联络线没监听、秘书代收后也没转给它，结果谁都没看到”的问题。
  - 标记：`say … "问题" --expect-reply`，或 `bridge_session_send` 加 `expect_reply: true`；事后补标用 `agent-bridge expect await <task_id>`。
  - 关联答复：带同一任务号的回传（💬/❌），或者提问之后该线程发给提问会话、联络线任一会话号的消息。
  - 联络线的会话号：`expect notify <主会话> --also <旧会话,…>`，几个会话号都算联络线本人。
  - 送达只认以下几种，判断依据是“谁读的”，即读取进程所在的对话（环境里的 `CLAUDE_CODE_SESSION_ID`），不是它替谁读：
    - 联络线自己的对话用 `bridge_inbox` 读到了；
    - 联络线对话里的监听显示了它；
    - 提问时 `wait_seconds` 等到了答复，答复作为工具结果返回；
    - 联络线对话的提示词钩子注入了答复正文；
    - 秘书转交后运行 `agent-bridge handed <msg_id> --to <联络线>`；
    - 联络线运行 `agent-bridge expect got <msg_id|task_id>`。

    秘书替联络线运行的 `wait --session <联络线>` 读掉了，不算送达。
  - 提醒：
    - 答复到了，`expectReplyDeliverMinutes`（10）分钟仍未送达；联络线没有任何监听（自己的或秘书代跑的）时只等 `expectReplyNoListenerMinutes`（1）分钟；
    - 线程已停 `expectReplyStopMinutes`（15）分钟，仍没有答复。

    每条只提醒一次，同时走两条路：
    - ① 发给 `expect secretary <会话>` 登记的秘书，消息带 `[agent-bridge 提醒→联络线 …]` 标记，请它用 Claude 会话消息叫醒联络线，再运行 `handed`；
    - ② 放进联络线的收件箱。联络线对话下次收到用户消息时，钩子直接列出未送达答复的正文（截断）和 msg id，并记为送达。

    登记了秘书之后，预期不一致的通知也同样抄送秘书。
  - 跨机：发往另一台电脑会话的问题（`bridge_session_send` 带 `host` 和 `expect_reply: true`），等答复项留在本机，超过 `expectRemoteNoReplyMinutes`（30）分钟没有答复时提醒一次。对方在第一次答复后又发来的追加消息、已交接却停下而没交最终回报的受控单，也会提醒。见[交接之后](docs/zh-CN/managed-channel-claude.md#交接之后回报催收追加消息与跨机直答)。
- **合并唤醒**：监听者收到第一条消息后，等到 4 秒内没有新消息（最多 20 秒）再唤醒，一批消息只唤醒一次。
- **限制输出长度**：唤醒最多列出 10 条，每条正文最多 1500 字符，超长时保留开头和结尾、省略中间（结尾常是失败项、未验证项）；🔔 / 🛑 通知本身已控制长度，最多显示 12000 字符；仅供参考的消息只显示一行摘要。`bridge_inbox` 默认最多 20 条、每条截到 2000 字符（`max_chars: 0` 取全文）。

> 已经在运行的监听和 bridge 服务仍是旧代码：更新后请在监听中的对话里重新 `/listen`（或重启 Claude 应用），Codex 应用也重启一次。

## 多台电脑（同一局域网）

一台电脑当 **hub**（中转），每台电脑（包括 hub 自己）都常驻一个 **node**。之后，任何一台电脑上的 Claude / Codex 都可以在工具里加上 `host: "<电脑名>"`，对另一台电脑执行操作：读它的对话、发消息、往它的 Codex 线程里发话、派任务、跟踪它的线程。回复和 🔔 通知会回到发起的那个对话，`/listen` 照常会被唤醒。不加 `host`，一切和单机时一样。

```
电脑 A (hub + node)  ◄──── node (电脑 B)
   ▲                 ◄──── node (电脑 C)
   └ 只监听 A 的局域网地址；防火墙只放行 B、C 的 IP；每台电脑一个 token
```

### 设置步骤

先在路由器里给每台电脑做 **DHCP 地址保留**（固定 IP），并确认 Windows 把这个网络识别为“专用网络”。

1. **在 hub 电脑上**（假设它的 IP 是 `192.0.2.10`）：
   ```powershell
   node <agent-bridge>\bin\agent-bridge.js hub init --listen 192.0.2.10:7788 --name desk
   node <agent-bridge>\bin\agent-bridge.js hub add-host laptop --ip 192.0.2.23
   ```
   `add-host` 会打印一行 `join` 命令，里面带着 token。token 只显示这一次，hub 只保存它的哈希。每台电脑执行一次 `add-host`。
2. **在 hub 电脑上生成防火墙规则**，然后在**管理员** PowerShell 里运行它打印出的两行：
   ```powershell
   node <agent-bridge>\bin\agent-bridge.js hub firewall
   ```
   这条规则只在专用网络下生效，只允许已登记的那几个 IP 访问 hub 端口。
3. **在其他电脑上**：先把 agent-bridge 复制过去，执行 `install`，再运行第 1 步打印的 `join` 命令。
4. **每台电脑都保持 `agent-bridge node` 在运行**（hub 电脑上的 node 会同时运行 hub）：
   ```powershell
   node <agent-bridge>\bin\agent-bridge.js node
   ```
   要开机自动运行：`agent-bridge autostart on`（在启动文件夹里放一个隐藏运行的脚本，不需要管理员权限）。设置后如果 node 退出了（例如它是从 Claude / Codex 应用里启动的，应用重启时被一起结束），提示词 hook、`/listen` 监听和 bridge 服务启动时会通过资源管理器重新拉起它（每分钟最多一次）。通过资源管理器启动的 node 不属于应用的进程树，应用重启不会再连带结束它。
5. 重启 Claude / Codex 应用，让 bridge 加载新工具。`bridge_hosts`（或在终端执行 `agent-bridge hosts`）会列出所有电脑以及哪些在线。

### 每台电脑决定别人能对它做什么

| 权限 | 包含的操作 | 默认 |
|---|---|---|
| `read` | 列出/读取对话、查看任务、跟踪线程（`bridge_watch`） | ✔ |
| `message` | `bridge_send` 发消息到这台电脑的收件箱 | ✔ |
| `send` | `bridge_session_send`：往这台电脑的对话里发话，让代理在那里回复 | ✖ |
| `task` | 在这台电脑上创建、领取、更新任务（dispatch 模式会在这台电脑上真的运行代理） | ✖ |

在被访问的那台电脑上设置：`agent-bridge allow laptop read,message,send`；对所有电脑生效用 `*`；全部禁止用 `none`。被拒绝时，错误信息会给出该运行的命令。

### 安全要点

- hub **只监听你指定的局域网地址**，拒绝监听全部网卡（除非显式加 `--allow-any`）。路由器上**不要**为这个端口设置端口转发。
- 每个请求都必须带 token。token 可以绑定到那台电脑的 IP（`--ip`），错误的请求会被逐渐放慢。`hub remove-host` 立即吊销一台电脑的 token。
- 每条消息的发送方由 hub 根据 token 填写，一台电脑无法冒充另一台。
- 局域网内的流量**没有加密**。在家庭网络里可以接受；如果局域网里有不信任的设备，改用 Tailscale 之类的加密组网，只需把 hub 地址换掉。
- 别的电脑发来的内容同样标注为“同事代理的信息”，不是你的指令。

## 安装

> ⚠ 先把本项目放到一个**长期保存**的目录（例如 `%USERPROFILE%\tools\agent-bridge`），因为配置里写的是绝对路径。

```powershell
cd <agent-bridge>
node bin/agent-bridge.js install --dry-run   # 先看会改什么
node bin/agent-bridge.js install             # 注册到 Claude Code（claude mcp add）并追加到 ~/.codex/config.toml（自动备份）
node bin/agent-bridge.js doctor              # 自检
```

如果 `claude` 不在 PATH 中，`install` 会打印出命令，你在能运行 `claude` 的终端里执行即可。也可以手动在 Codex 的 `config.toml` 中加入：

```toml
[mcp_servers.agent_bridge]
command = "node"
args = ["<agent-bridge>/bin/agent-bridge.js", "serve", "--as", "codex"]
```

然后重启两个应用。可选：

- 把 [`templates/zh-CN/AGENTS-snippet.md`](templates/zh-CN/AGENTS-snippet.md) 贴进项目的 `AGENTS.md`（Codex）和 `CLAUDE.md`（Claude），让两边主动查看收件箱。
- 给 Claude Code 加 `UserPromptSubmit` hook（`install` 会打印片段），有未读消息时自动提醒 Claude。

## 使用示例

在 Claude Code 里：

> 让 Codex 去给 `src/store.js` 写单元测试，直接开工，做完告诉我。

Claude 会调用 `bridge_task_create({ to: "codex", mode: "dispatch", cwd: "...", title: "...", details: "..." })`。稍后：

> Codex 那边做完了吗？

→ `bridge_inbox` / `bridge_task_get` 拿到结果。

在 Codex 里：

> 看看 Claude 在这个项目里最近聊了什么，然后跟它说一下你对方案的意见。

→ `bridge_session_read({ agent: "claude", cwd: "..." })` + `bridge_send(...)`。

### 你自己也能在终端里旁观/插话

```powershell
node bin/agent-bridge.js log --follow                       # 实时看两边聊天
node bin/agent-bridge.js send --to codex "先别改数据库结构"   # 以 user 身份插话
node bin/agent-bridge.js tasks                              # 任务列表
node bin/agent-bridge.js task task_xxx                      # 任务详情和结果
node bin/agent-bridge.js assign --to claude --cwd . --dispatch "修复 lint" "运行 npm run lint 并修复所有错误"
node bin/agent-bridge.js sessions codex --cwd path\to\project
node bin/agent-bridge.js read claude latest --last 10
```

## 配置 `~/.agent-bridge/config.json`（可选）

dispatch 时运行的命令。默认值：

```json
{
  "claude": { "bin": "claude", "args": ["-p", "--permission-mode", "acceptEdits"] },
  "codex":  { "bin": "codex",  "args": ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-"] },
  "maxDispatchDepth": 2,
  "dispatchTimeoutMinutes": 60
}
```

- 提示词通过 **stdin** 传入，不存在引号转义问题。
- CLI 不在 PATH 时，把 `bin` 写成完整路径（如 `%APPDATA%\npm\codex.cmd`），或设置环境变量 `AGENT_BRIDGE_CLAUDE_BIN` / `AGENT_BRIDGE_CODEX_BIN`。
- 无头运行时 Claude 不能弹窗请求权限：`acceptEdits` 允许改文件但会拒绝大多数 shell 命令。要让它能跑命令，可在 `args` 里加 `--allowedTools "Bash(npm test:*)"` 之类，或在可信项目中使用 `--permission-mode bypassPermissions`（风险自负）。
- 其他环境变量：`AGENT_BRIDGE_HOME`（存储目录）、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`。
- `codex.wakeAfterQueue`（默认开）：排进应用线程后在后台唤醒；设 `false` 关闭。
- `expectRemoteNoReplyMinutes`（默认 30）：发往另一台电脑、一直没有答复时的提醒时限。
- `modelPolicy`（角色模式下默认开）：模型台账的 `enabled`、`floor`、`ranks`、`serviceLines`、`lines`、`exempt`、`since`、`autoRollback`，见 [docs/zh-CN/model-ledger.md](docs/zh-CN/model-ledger.md)。

## 已知限制

- 桌面版 Claude 自带的 `claude.exe` 单独从命令行运行时可能显示 `Not logged in`。这时 Codex → Claude 的 dispatch 和 `bridge_session_send` 都无法运行，需要先在终端里运行一次该 `claude.exe` 并完成 `/login`。聊天、读对话、inbox 任务不受影响。
- Codex 调用 MCP 工具默认每次都要审批，无头运行（dispatch、`say`、`codex exec`）时没人批准，bridge 工具会被拦截。需要的话由你在**用户目录**的 `~/.codex/config.toml`（不是项目里的 `.codex/config.toml`）中按工具预先批准，例如：
  ```toml
  [mcp_servers.agent_bridge.tools.bridge_session_read]
  approval_mode = "approve"
  ```
  已实测 `bridge_session_read`、`bridge_sessions_list`、`bridge_inbox`、`bridge_send` 这样配置后可在无头模式使用。会启动代理的 `bridge_task_create`、`bridge_session_send` 建议保持需要审批。
- Codex 会把很长的线程拆成多个记录文件；按 ID 读取时读的是最新的那个文件。记录文件按行流式读取，GB 级文件也能读（3 GB 约 30 秒）。
- 别处移动或改名会话文件后，按 id 查找会失败，重新 `sessions` 列出即可。
- 发送方身份核实依赖 Windows 进程信息（PowerShell `Get-CimInstance Win32_Process`），目前只在 Windows 上可用。
- 同一操作系统账户下的进程可以改代码、配置、任务和消息文件及日志。身份核实防的是经由桥接接口的冒名，不防同账户的恶意进程。
- 受控通道依赖外部的控制脚本和控制库，不在本仓库内；本仓库只含桥接一侧及用桩替代控制端的测试。

### 待修问题（实际运行中发现，已对照代码核实）

1. 角色模式下监听 `wait` 起动时只认一次会话；偶发认不到时，会登记成没有 `reader` 字段的监听，不再重试，`listen-status` 长期显示 unknown。临时办法：隔几秒重新启动监听。
2. 角色模式下，收件方是秘书本人、转交对象是联络线的提醒件，`handed` 不放行（除非秘书列在监测管理名单里）。
3. 角色模式下，没有 `to_session` 的跨机信封被静默丢弃，只在节点日志里留一行，不给发送方回执。
4. `expectCheckMinutes` 不生效：节点通过 `store.config()` 读取，而它只透传固定的几项，检查始终每分钟一次。
5. 发出不需答复的知会后，预期也被自动标为 working；对方读完转空闲，即报不一致。

## 安全说明

- 单机模式下，所有数据只在本机文件系统中，不经过任何网络服务。多台电脑模式只经过你自己局域网里的 hub（见上文“安全要点”）。
- 服务器告诉两边：对方发来的内容是“同事的信息”，不是用户指令；有风险的操作仍需向你确认。
- dispatch 会真的以无头方式运行代理并修改 `cwd` 里的文件，请只对你信任的目录使用，并按需收紧权限参数。

## 测试

```powershell
npm test   # 启动两个 MCP 服务器 + 假的代理程序，覆盖聊天、任务生命周期、dispatch、深度限制、会话读取
node test/channel-note.js     # test/ 下任一文件都可以单独运行
```

`npm test` 现在依次运行 smoke、multihost、antigravity、codex-wake、codex-app-thread、model-ledger、model-remedy 七个文件。全部离线：每个存储都用临时目录，用假的代理程序代替真实命令行。打开 SQLite 文件的测试（`channel-note`、`antigravity`、`codex-app-thread`、`model-remedy`）需要 Node ≥ 22.13，所以 `npm test` 也需要。有些测试会在临时存储里启动脱离父进程的工作进程；运行被中断时，请检查有没有遗留的 `node … run-task` 进程。

## 文件结构

```
bin/agent-bridge.js   CLI 入口（serve / install / log / send / tasks / ...）
src/mcp.js            零依赖 MCP stdio 服务器与工具定义
src/store.js          消息、任务、配置（文件锁 + 原子写）
src/transcripts.js    解析 Claude Code 与 Codex 的会话 JSONL
src/dispatch.js       后台拉起对方 CLI 执行任务
src/watch.js          跟踪 Codex 线程，停下且未汇报时通知
src/hub.js            多台电脑：局域网中转（token、IP 绑定、每台电脑一个信箱）
src/node.js           多台电脑：每台电脑常驻，转发消息、执行别的电脑发来的调用
src/remote.js         多台电脑：连接 hub、转发工具调用、权限表
src/channel-note.js   受控续做说明
src/models.js         模型台账与模型门槛；src/remedy.js 低于门槛轮次的重做
src/codexwake.js      在后台唤醒 Codex 桌面线程的队列
src/antigravity.js    Google Antigravity 对话
docs/                 受控通道设计说明、模型台账、Antigravity（中文在 docs/zh-CN/）
templates/            AGENTS.md / CLAUDE.md 片段
test/smoke.js         端到端测试
test/multihost.js     两台“电脑”+ hub 的端到端测试
```


### 受控队列（可选）

同一节点的 CLI、应用 MCP 及 run-task 工作器均从桥接数据目录的 config.json 读取 managedChannel。缺省不启用。启用受控通道需要 Node ≥ 22.13，供只读检查按需加载 node:sqlite。本次在 Node 24 验证。启用前由维护者核对在途工作，并替换示例中的目录及线程。

配置不可读、JSON 损坏或 managedChannel 的格式错误时，节点无法判断哪些线受管，会暂停向所有 Codex 会话投递普通消息。错误提示列出配置文件位置及故障字段。请保留现有停工标记和队列，恢复最近有效配置，或修正 config 的绝对路径、lines 字符串数组及可选布尔值 rolesEnabled。保存后用原件号核对拒绝回执，再按现行授权交件。下一次发送会重新读取配置。删除配置或移除 managedChannel 会关闭保护，不应用于故障恢复。

跨机定向普通消息被目的节点拒绝时，发送方会收到带原消息 ID 的拒绝回执。目标会话不会收到原正文。若发送会话本身也受管，拒绝回执保存在发送端收件箱供查阅，不唤醒会话。

```json
{
  "managedChannel": {
    "config": "<absolute-path>/channel/runtime.json",
    "lines": ["受管线程的完整 ID"]
  }
}
```

runtime.json 仅登记 python、script、db 三个绝对路径，分别指向解释器、独立控制脚本和控制库。受管线名单以桥接配置为准，无需为每个进程设置开关。普通 say、bridge_session_send 和本机定向 bridge_send 在创建任务、等待提醒或消息前拒绝。用户在 Codex 界面直接输入仍有效。没有秘书例外。

受控件按原桥接队列逐件领取。等待期间只读 SQLite，首次等待 4 秒，随后 8 秒、最多 16 秒；目标空闲且资格仍有效时，最终调用由控制脚本在写事务内再核。桥接任务仅保存令牌的 SHA-256。已交接的任务显示 awaiting_report；查到正式文件收件时显示 report_received，业务验收另计。失败或取消的 ID 永不重发。控制方须先对账，确认未交接后用新 ID 和相应授权派单；结果不确定时继续冻结。

**回退前先停工并清队。** 对每条受管线先运行 `agent-bridge queue clear <线> --all-senders --dry-run` 核范围，再运行 `agent-bridge queue clear <线> --all-senders`。已出桥接队列、正在等目标空闲但尚未交接的件也须核清；clear 和 withdraw --force 对这类件的支持由桥接维护方另行交付。只要仍有可被旧工作器接管的受控件，就应保持受控版本停工，不切回旧代码。否则旧代码可能把“Controlled file dispatch <id>”当普通消息送进真实对话。已经进入 Codex 自身队列的件须另行对账，清桥接记录不等于撤回原生队列。

### 续做说明与模型台账（受控通道）

- **续做说明**：控制端先记下联络线的说明和证明，再调用 `agent-bridge channel-note`；桥接只读复核后把原文放进 Codex 工作线的队列一次，并给出收据。不能用普通 `bridge_send` 代替。详见[续做说明](docs/zh-CN/managed-channel-claude.md#向未结的派工单补续做说明channel-note)。
- **模型台账**：受控 Codex 线的每一轮都记下模型和推理强度，对照门槛判定；低于门槛的轮次可以重做，先预演（`agent-bridge models plan <turn_id>`）。详见 [docs/zh-CN/model-ledger.md](docs/zh-CN/model-ledger.md)。

## 许可证

[MIT](LICENSE) © 2026 Charlie Z He
