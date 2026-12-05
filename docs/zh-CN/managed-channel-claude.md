[English](../managed-channel-claude.md) | 简体中文

# 受控通道 · Claude 侧（S1–S5）

本文说明桥接在角色模式（`managedChannel.rolesEnabled: true`）下怎样认定发送方、在哪些入口拦截、哪些只能事后检测，以及 S5 的 PreToolUse 钩子草案。控制库、授权索引和停工命令由外部的控制脚本（channel_control.py）负责，不在本仓库内。

## 运行规程

- **受管 Claude 工作线必须一直开着监听**（`/listen`，或在 Monitor 下运行 `agent-bridge wait --as claude --follow`）。派工单只投给“有它自己的活监听、且当前不忙”的会话。不在监听时，派工单只在桥接里排队，不做无头续跑，也不放进收件箱等用户下次发言时带出。秘书或用户负责让工作线保持监听。监听断了以后，排着的派工单会在监听恢复后再投。
- 秘书替别的会话代跑的监听，不算目标会话自己的监听。
- 用户在窗口里直接打字，以及 `channel_control.py stop` 停工，都不经过这里的路由检查，不受影响。
- 不登记 `user` 身份。角色模式下，命令行里身份不明的调用（`--from user`、不在 Claude 会话里运行、清空环境）一律拒绝。

## 发送方身份（S1）

桥接只认它自己能核实的身份。调用方自报的不算，包括 `my_session`、本可自行设置的环境变量，以及别的机器报来的会话号。

| 调用来源 | 怎样核实 | 核不到时 |
|---|---|---|
| Claude 会话的 MCP（bridge_session_send / bridge_send） | MCP 进程环境里的 `CLAUDE_CODE_SESSION_ID`，前提是它的父进程是受信的 claude.exe：该 claude.exe 由 Claude 桌面应用启动（`C:\Program Files\WindowsApps\Claude_*\app\Claude.exe`，用户写不了；其它安装位置须列入 `managedChannel.trustedClaudeParents`），且启动时间晚于桌面应用。进程以 pid 加操作系统启动时间认定，防 PID 复用。`my_session` 必须与之一致 | 拒绝 |
| Codex 应用的 MCP | 无法核实：Codex 应用的 MCP 进程由多个线程共用，环境里没有线程号（2026-11-28 本机实测，6 个进程均无 `CODEX_THREAD_ID`） | 一律拒绝，Codex 枢纽也不例外 |
| 命令行 `agent-bridge say …`、监听 `wait` | 沿进程树向上找到最近的受信 claude.exe，再从该 claude.exe 启动的那个 `agent-bridge serve --as claude` 进程的内存里读出它真实的 `CLAUDE_CODE_SESSION_ID`。不用任何可写的登记文件。环境变量必须与之一致 | 拒绝，并给出可读的提示 |
| 别的机器 | 发送方记为 `<代理>@<主机>:<会话>`（主机名由枢纽按加入令牌填写）。发送方节点必须已核实该会话，且它不能是本机的会话；查本机会话时出错按拒绝处理。角色登记里没有这种带主机的键时，路由会拒绝 | 拒绝，并给发送方回执 |
| 桥接自己写的通知（🔔、预期提醒、任务通知） | 按“目标发给自己”检查：可以进枢纽和服务线，不能进工作线 | 拒绝 |
| 桥接从目标会话收回的答复 | 由桥接从该会话自己的记录或监听里读出，发送方视为已核实 | 不适用 |

前提：各台机器本身是可信的（凭加入令牌）。防的是代理冒充，不是机器冒充。别的机器也要更新到同版桥接，才会附带核实标记；旧版节点发来的消息一律视为身份不明。

## 入口覆盖（S2）

**发送侧**
- `bridge_session_send` / `say`，包括投进监听和无头续跑两条路
- `bridge_send`，以及所有写进 Claude 会话收件箱的写入（`store.sendMessage`）
- 已入队的旧任务（`runTask` 预检，适用于各种代理）
- 跨主机接收端：由目的节点检查，拒绝时给发送方回执

**出口侧**
- `bridge_inbox`
- `wait` / 监听
- 提示词钩子，含等答复钩子文本

出口规则：
- 每次显示时都按当前角色重新检查，不保存许可（角色变了，旧消息也跟着变）。同一进程内，同一对发送方和目标只问一次。
- 只有桥接自己写的通知（带 `notice` 标记）按“目标发给自己”检查；没有发送方会话的消息不当作通知，一律需要核实过的发送方。
- 被拒的消息暂扣，记入 `route-held.json`，不会显示给会话。

## 受控交接进 Claude 会话（S3）

**运行配置**：`managedChannel.config` 指向的 JSON 除 `python`、`script`、`db` 外，再加两项：
- `claude_queue_bin`：本仓库 `bin/claude-queue.cmd` 的绝对路径。
- `claude_read_key`：签名密钥的绝对路径。

这两项必须与控制库策略里的同名项一致。

**适配器**（`claude_queue_bin queue --session <原生会话号>`）：
- 正文从 stdin 读取（UTF-8 原字节）。
- 环境变量 `CHANNEL_BRIDGE_TASK_ID` 只用来定位任务，不作授权依据。
- 适配器会核对任务：`to=claude`、原生 `session.id`、`controlled.line=claude:<id>`、状态 `open`、已出队。还会核对正文里的派工号和本次尝试号。
- `.cmd` 包装器原样返回 Node 的退出码。

| 退出码 | 含义 |
|---|---|
| 75 | 现在不可投，什么都没写。原因可能是：没有目标会话自己的常驻监听（`wait --follow`）、监听是秘书代跑的、监听进程不属于目标会话，或目标会话正忙。 |
| 0 | 已写入目标收件箱，被它自己的监听读出，签名回执已存入任务。 |
| 2 | 已写入，但 15 秒内没有拿到有效回执。原件留在收件箱，监听恢复后只取这一件，迟到的回执由节点补签。同一尝试再次调用不会重复写入。 |
| 1 | 写入之前就出错了，什么都没写。 |

**桥接受控工作器**：
- 交接前，按 4、8、16 秒退避等待目标“有自己的常驻监听且不忙”，再核一次停工和配置。
- 调用 `bridge-handoff` 后，按返回的 JSON `state` 分流：`delivered` 记为 awaiting_report；`bridged` 加 `retryable` 则退避后重试；`uncertain` 记为 uncertain，不重投。
- 控制库日后转为 delivered 或 reported 时，查询结果会相应显示。

**监听**：
- `wait` 启动时沿进程树核出自己所在的会话，记入监听登记的 `reader`。
- 受控消息只由 `reader` 等于目标会话的常驻监听显示，而且显示全文、不截断。
- 显示后，监听在任务上记下未签名的读取事件 `read_event`（reader、reader_pid、read_at、尝试号）。
- 线路停工期间，或任务已撤销时，监听不显示受控消息。所以“写入之后、读出之前”落下的停工会把消息扣住，停工解除后才显示同一件。
- `bridge_inbox` 和提示词钩子永远不显示受控消息。

**签发**（`src/claude-queue.js` 的 `signPending`）：只有适配器（等待期间）和节点（补签迟到读取）会签。签之前核对：
- 读取事件的尝试号与写入一致；
- `reader` 等于目标会话；
- `reader_pid` 就是该会话登记的常驻监听；
- 该进程经进程树确实属于目标会话。

`read_mac` 按主线约定的 `claude-read-v1` 格式计算（紧凑 JSON 数组，HMAC-SHA256，小写十六进制）。正文摘要取写入收件箱时实际保存的字节。测试里由独立的 Python 代码验签。

**读取回执的定位（用户裁定：维持同一 Windows 账户运行）**：签名读取回执只用来证明“监听按规程读出了”，不作为防止本机同权限伪造的依据。联络线、秘书、各工作线、桥接节点和控制脚本都以同一个账户运行，任何这些进程都能读到密钥、改写任务文件，因此“同账户伪造读取回执”列在下面“只能检测”的清单里。

**签名密钥**：
- 位置：`C:\ProgramData\agent-bridge\keys\claude-read.key`（32 字节随机值），不放在用户目录或 `~/.agent-bridge` 下。
- 由谁读：签发方（桥接节点，以及由控制脚本调用的适配器）和验签方（`channel_control.py`）。监听和工作线会话的进程在代码上从不读它（测试里密钥被移走时，监听照常读出，只是签不出回执）。这是代码约定，不是访问控制。
- 生成示例（PowerShell）：
  `New-Item -ItemType Directory -Force C:\ProgramData\agent-bridge\keys; [IO.File]::WriteAllBytes('C:\ProgramData\agent-bridge\keys\claude-read.key', [Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`

## 复审修改（主线源码审查 P1-1 至 P2-2）

- **交接前对照控制库（P1-1）**：适配器写入任何东西之前，先只读控制库，核对以下各项，任何一项不符都在写入前拒绝（退出码 1，零写入）：
  - 这件派工处于 `intent` 状态，`bridge` 为本任务；
  - 尝试号与库里持久化的一致；
  - 正文等于已授权正文加上本次尝试号（逐字段比较），抬头正确。
- **原子、幂等入箱（P1-2）**：消息 ID 由“任务号 + 尝试号”确定性生成，写入在该任务的锁内完成，已存在就不再写。入箱前、入箱后强退，同一尝试重复调用，并发调用，都只会留下一件。监听读取不依赖任务上的登记字段，所以“先读后登记”也能完成。
- **按件消费（P1-3）**：受控件不走收件箱游标，也不受 24 小时窗口限制，由目标会话自己的监听逐件取走。普通读取（含 bridge_inbox）推进游标，不会让受控件失去读取机会。
- **线性化（P1-4）**：
  - 首次读取在该任务的锁内完成：先核对未撤销、线路未停工，记“已取”，然后打印，打印后再记“已打印”。签发只认已打印的读取。
  - 撤销（queue clear）也走同一把锁：已取走的件拒绝撤销，未取走的撤销后永不显示。所以不会既报“已撤销”又报“已展示”。
  - 签发不要求监听还活着：适配器在交接时对监听进程做证明（pid 加启动时间），节点也会定期为在线的常驻监听做证明。读取事件里的进程必须与证明相符。
- **其它入口（P1-5）**：
  - bridge_thread 只返回调用方自己发出或可以收到的消息，受控正文一律不显示。
  - 角色模式下，bridge_inbox 只能读调用方自己的收件箱。
  - 任务的创建、领取、更新只允许已核实的枢纽或服务线；任务通知按调用方身份发送，不再走通知通道。
  - 角色模式拒绝命令行 send、assign 和全局 log。消息历史使用按当前角色过滤的 bridge_thread。当前控制库只登记本机角色，其他机器的来源保持带主机的身份并拒绝角色授权；后续启用远端需另定登记和信任范围。
  - 🔔 线程停止通知和等答复提醒在角色模式下不再转录线程或答复的原文，以免成为绕过路由的通道。
- **身份（P1-6）**：见上表。去掉了可写的 MCP 登记文件和“第一次声称就绑定”的做法。
- **不保留许可（P1-7）**：去掉 `routed` 标记和持久的判定缓存（见出口规则）。单件和合批的答复中继都按每个收件人检查。
- **队列管理（P1-8）**：角色模式下，修改、撤销、清除、重排、推入原生队列都只认已核实的调用方，CLI 也一样（不认 `--session` 和环境变量）。清掉别的发送方的件（`all_senders` / `--all-senders`）需要调用方列在 `managedChannel.queueAdmins` 里。
- **异常超时（P2-1）**：bridge-handoff 调用本身出错（超时、崩溃）时，任务记为 uncertain，不记 failed；节点的补签也会扫描 uncertain 和 failed 的任务。
- **关闭时无持久副作用（P2-2）**：
  - 不再生成 MCP 登记文件；
  - `source_verified`、`source_agent`、`notice` 只在角色模式下写入；
  - 关闭时写入的消息与以前一致（测试有断言）。

## 主线复审之后（桥接负责的两处）

- **共享目录锁（src/store.js withLock）**：
  - 先写完整所有者记录，再原子发布非空世代目录。持有者存活、证据不可读或身份未确定时保留锁。只有 PID 已消失或核实为另一进程实例时才能清除原世代。排空升级和回退见文末。
- **监测管理权限（角色模式）**：
  - bridge_watch、bridge_expect 及对应 CLI（watch、expect、handed）只允许已核实的枢纽和服务线使用；工作线、身份不明一律拒绝。
  - 订阅和预期只能改自己名下的。
  - 改提醒去向（notify、secretary）、改别人登记的预期、查看或改别人的订阅，需要调用方列在 `managedChannel.monitorAdmins`（建议初始只放联络线会话）。

- **停工屏障（与控制端配合）**：
  - 监听的首次读取整段在该任务的锁内完成：核对未撤销；新开一次只读短读，确认控制库未停工（读失败即扣留）；记“已取”；把全部字节同步写入 stdout；记“已打印”。
  - `agent-bridge controlled-barrier --line <claude:ID|*> --control-seq N --db <控制库> --timeout-ms 10000` 先核对：控制库就是本桥接绑定的库、确有这笔停工记录、该范围仍在停工中。然后在停工提交之后枚举该范围所有受控的 Claude 任务（任何状态都算；读错任务文件即失败），在总预算内依次拿到并释放每个任务的锁，再分类：taken 为已完整打印，held 为未取走、停工期间不会显示，unknown 为已取但没有完整打印的证据。
  - 只有全部任务都在锁内核过，才返回 complete:true 并以 0 退出。预算用完、错库、错序号、停工已解除、读错文件，都以 1 退出且 complete:false；不强杀监听，也不破锁。
  - 监听输出管道无人读取时，写入会在锁内阻塞，屏障随之超时（测试已覆盖）。

## 补缺方案 · 桥接部分

### 第 1 项：认出 Codex 线程（经应用自己写的调用记录）

**实测**（本机 140 个 Codex 线程的会话记录，只读）：
- 每次 MCP 工具调用，应用都只在调用线程自己的记录里写一条 `event_msg`，payload 为 `item_completed`，item 为 `McpToolCall`。字段有：`thread_id`、`turn_id`、item 的 `id`（`exec-…`）、`server`（`agent_bridge`）、`tool`、`arguments`、`status`、`result`、`started_at_ms`、`completed_at_ms`。
- 没有单独的“开始调用”记录。
- 949 条桥接调用记录全部带 `result`：成功的为 `{content:[{type:"text",text:…}]}`（927 条），`status:"failed"` 的另带 `isError`（22 条）。
- 记录写在调用返回的那一刻：记录时间减 `completed_at_ms` 为 0–3 毫秒。
- 没有发现一个线程的记录分散在多个文件里；949 条记录都在以该线程号命名的文件中。代码仍会检查所有以该线程号结尾的记录文件。
- `compacted` 等记录里会出现含工具名的模型上下文文字，这些不是结构化调用记录，不予采信。
- 另一台机器上未实测。角色模式下跨机发送本来就一律关闭（见上文），所以第 1 项只用于本机的 Codex 线程。

**做法**（`src/codex-verify.js`）：
- 角色模式下，Codex 线程调用 `bridge_send` / `bridge_session_send` 时，必须在 `my_session` 写明自己的线程号，否则当场拒绝。
- 桥接先收下，不投递，工具结果为 `{"status":"held_for_verification","pending_id":"pend_…"}`。
- 节点每 2 秒核对一次，到所写线程的记录里找应用写下的这次调用记录，要求全部符合：`item_completed`、`McpToolCall`、`server agent_bridge`、同一个工具、参数完全相同、`status completed`、结果里的 `pending_id` 是这一个、`thread_id` 就是所写的线程。同一条调用记录只用一次。
- 找到即认定发送方是该线程，按原调用照常执行（照常经过角色检查）。所以 Codex 工作线会被认成它自己，然后被拒绝。
- 限时（`managedChannel.codexVerifySeconds`，默认 120 秒）内找不到：扣下，记入 `route-held.json`，并给联络线（notify_session）和 Claude 侧秘书（secretary）各发一条固定文字的通知；不回头唤醒发送方。
- 只认应用写的结构化记录，模型输出的文字不算。已知局限照旧：同一账户的进程可以改记录文件。

### 第 2 项：同轮混入不再自动重投

答复照常送回，末尾附一句“这一轮还混入了别的消息，回复可能只针对那些消息；如需要请再问一次”。同轮的其他消息记在 `dispatch.shared_turn` 里。

### 第 3 项（桥接配合）：控制库指针

按主线约定的控制端接口实现，见 `src/pointers.js`，节点每 5 秒执行一次：
- 用 `pointer-list` 读待投指针，只读，不认领、不消耗。
- 收件方只能是枢纽或服务线：按桥接通知做路由检查（目标对目标），工作线一律不给。
- 正文永远是桥接自己的那一句“控制库有新动态，请查一次状态。”；控制端给的文本与之不同时拒绝，不转发。
- 指针不走受控派工队列，所以停工不会挡住它。
- Claude 收件方：在它的收件箱里放一条通知；以它自己读到为送达（bridge_inbox 或它自己的监听留下的读取凭证）。
- Codex 收件方：经普通会话队列投进线程。线程忙时排队、与等待中的消息合并，不打断当前轮次；回复不转发；以带这条通知的那一轮开始为送达。消息抬头注明“桥接发出的固定通知”。
- (收件方, ID) 持久记在 `pointers.json`：重启后或 ack 未成功时再次列出，也不会重发；ack 失败会重试；排队中、线程忙、结果不确定时一律不 ack。
- 送达后调用 `pointer-ack --recipient <身份> --id <原ID>`。

### 第 5 项：常驻监听能保持多久（实测）

- **Monitor 工具**：每个 Monitor 最长存活 30 分钟，`timeout_ms` 超过 1800000 会被截到 1800000。到期时会话收到一条“[Monitor expired after 30m with no events delivered. Re-arm it…]”通知。
  - 秘书会话的实际记录：4 路监听共重启 129 次，重启间隔中位数 30.1 分钟（最小 30.0、最大 30.8，个别提前重启的除外），每次都在到期通知之后。
  - 也就是说，空闲会话的常驻监听最多保持 30 分钟；要继续监听，模型必须在到期通知那一轮重新启动它，每 30 分钟耗一轮。
- **应用重启或会话结束**：后台任务（Monitor 和后台 Bash）随会话进程结束，监听登记的 pid 不再存活。重新打开会话后，在模型重新启动之前都没有监听。现有的提示词钩子（`wait --status`）只会在用户发言时提醒“NOT LISTENING”。
- **不改用户设置的做法**：
  1. 开线开场白（主线写）要求工作线：第一件事用 Monitor 启动 `wait --as claude --follow`，`timeout_ms` 设为最大值；每次收到到期通知就立即重启。代价是每 30 分钟一轮。
  2. 秘书在派工前查 `agent-bridge wait --status`（或 `bridge_whoami` 的 listeners），目标不在监听就先用会话消息提醒它重启监听。受控交接本来就只投给有自己活监听的会话，不在监听时只是排队，不会丢件。
  3. 后台 Bash 运行 `wait`（一次性模式）没有 30 分钟上限，但每来一条消息就退出一次，需要重启；而且受控交接目前只认常驻（`--follow`）监听。如果要用这种方式省掉每 30 分钟一轮，需要桥接增加一次性模式接件，属于设计变更，未实现。
- **需要用户批准的草案（不改任何设置）**：在 Claude Code 设置里加一个 SessionStart 钩子，matcher 设为 `startup|resume`，命令为 `node <bridge>/bin/agent-bridge.js rules --session-start`（或一个只输出提示的命令）。它在会话启动或应用重启后恢复时，把“先启动常驻监听”的指令注入上下文，使会话一恢复就重启监听，而不必等用户发言。钩子不能自己启动 Monitor，只能提醒模型去启动。需在桌面应用里实测 resume 时钩子确实触发。

## 派工前由秘书唤醒 Claude 工作线（桥接部分，src/wake.js）

参数由主线确认（控制端的 channel_wake.py 负责审计）：
- **唤醒登记**：MCP 用 `bridge_wake {target, job, request_id}`，命令行用 `agent-bridge wake --target claude:<ID> --job <控制单号> --request <请求号>`。
  - 只有已登记的秘书能登记（控制库所钉策略里的 collaboration.secretary，身份经 S1 核实）。
  - 目标必须恰好有一件在等的受控派工：桥接任务处于 open，控制库中该件为 bridged 或 offering 且对应此任务。
  - 线路未停工，目标没有自己的活监听。
  - 每件派工单最多 3 次，相邻两次至少隔 10 分钟。
  - 在同一把写锁内先原子写入 `wakes.json`（`{"schema":1,"registrations":[{id, job, task_id, secretary, target, at, attempt, body_sha256, request_id, expires_at}]}`），再返回编号、5 分钟有效期和固定正文“请在本会话启动常驻监听，等待桥接受控派工，无需回复。”
  - 同一个请求号返回原登记，有效期不延长。
  - 登记文件不可读时，报警给联络线（只报一次），并暂停新登记。从未写过的登记文件按空清单处理，与“不可读”区分开。
- **等监听超时**：节点每 30 秒执行一次。记录每件 Claude 派工单首次开始等目标自己监听的时间（存在 `wake-watch.json`，重启后沿用）。
  - 等满 5 分钟，提醒秘书一次。
  - 第三次登记 5 分钟后仍在等，向联络线升级一次。
  - 每次通知前都复核：派工单仍有效、仍在等、未停工、目标没有自己的监听。
- **listen-status**：MCP 用 `bridge_listen_status {target}`，命令行用 `agent-bridge listen-status claude:<ID>`。
  - 只读，已核实的枢纽和服务线可查；工作线拒查；Codex 枢纽在这里无法核实身份，自然被拒。
  - 返回 target、measured_at、listening、own、listener（`own` 为目标自己的活监听，`proxy` 为他人代听，`none` 为没有监听，`unknown` 为状态未知）、since、busy、waiting_jobs（只含派工单号和等候起点）。
- 唤醒消息本身由秘书用桌面应用的跨会话消息发送，桥接发不了也看不到；控制端用 `audit-direct` 把这些调用与 `wakes.json` 逐条核对。

## 登记的远端会话（桥接部分，配控制端「远端会话」）

**发端（如 host-b，角色模式关）**：config.json 顶层 `outboundVerify: true` 开启“出站会话身份核实”，与 `managedChannel.rolesEnabled` 无关。开启后，凡发往另一台机器的 Claude/Codex 会话消息与远端调用（`bridge_send`、`bridge_session_send`，含经 `host` 的远端调用和按会话号投到别机的消息），本机先核发送方。默认 WindowsApps 之外的安装仅在核过桌面父程序绝对路径后登记。只启用出站核实时可以设置顶层 trustedClaudeParents 数组，无须创建 managedChannel 或控制库。

- Claude 会话：与 S1 同一套（MCP 进程由受信 Claude 应用的会话直接启动，或 CLI 走进程树）；核不到就拒，报「出站核实：发送方未核实（原因），……未发往 <主机>」，什么也不存、不发。
- Codex 线程：照第 1 项先扣下（held_for_verification），核到应用自己的调用记录后再投；目标在别机时以核实过的线程转发。
- 桥接自己的答复中继（会话任务的回复）：发送方即目标会话本身，按构造视为已核实，并带 `reply_relay` 标记。
- 已核实的消息带上 `source_verified`（及 `source_agent`、`reply_relay`）；未开 `outboundVerify` 且未开角色模式时，桥接照旧，不写这些标记。

**收端（如 host-a，角色模式开）**：

- 发送方身份由收端重建：代理取自信封并限 `codex|claude`，主机取自枢纽按令牌认证的连接（不取载荷），会话号须为发端核实过的，且不能是本机会话；路由键为 `代理@主机:会话`，主机、会话号一律小写。载荷里自报的标记先剥掉。
- 收件（节点收信、远端调用）、展示/出口（每次按当前策略复核）三处问控制端，附 `remote:{direction:"inbound",host,source_verified,operation}`；`operation` 只有 `message` 与 `reply`（答复中继）。
- 本机发往另一台机器（远端调用或按会话号投递）时，同样问控制端：`source` 为本机会话，`target` 为 `代理@主机:会话`，`direction:"outbound"`；须写明对方完整会话号，被拒则不发。
- 会话所在主机的记忆（sessions-hosts.json）在角色模式下只从核实过的发送方学，不再由未核实的信覆盖。

**等答复（与本节同轮）**：问题任务已 cancelled 的等答复项只留历史：线程停了不报 no_reply，先前缓存过的答复也不报“未送达”，check/remind 与提示钩子都不提；同线程的其他等答复项仍按 task_id 各自判断。

**秘书登记已送达（与本节同轮）**：角色模式下，登记的秘书（固定控制库策略 collaboration.secretary）可对它服务的会话（notify_session 及 also）名下的条目运行 `agent-bridge handed`（转达后登记送达），`--to` 也只能是这些会话；其他会话照旧要监测管理权限。只放开 handed：秘书仍不能改、清联络线的预期，也不能改提醒去向（expect notify/secretary 仍须监测管理权限）。

测试：`test/secretary-handed.js`、`test/remote-sessions.js`（两节点和回环枢纽；默认用记录载荷的桩，验证器另以 CHANNEL_REMOTE_CONTROL 指定真实控制脚本、新建隔离 SQLite 并核答复、撤销与显示）、`test/await-cancelled.js`。

## 向未结的派工单补续做说明（`channel-note`）

**解决什么问题**：一张受控派工单已投给 Codex 工作线、尚无回报，工作线在等某件事（环境、决定）。联络线需要补一句简短说明，例如“环境已恢复，请按原单继续”，而不另开新单。普通的 `bridge_send` 或 `say` 发给工作线不能替代它：那样的消息和控制库里的这张单没有关联，也不带证明。续做说明就是为此设的桥接路径。

**流程（协议 `controlled-continuation-v1`）**：控制脚本先把联络线的意图记进控制库（`history` 里一行，类型 `continuation-note`，含发送方、目标线、正文和 `proof_sha256`），然后仍在自己的写事务里调用：

```powershell
node bin/agent-bridge.js channel-note-capabilities        # 输出 {"protocol":"controlled-continuation-v1"}
node bin/agent-bridge.js channel-note < packet.json       # 标准输入收固定包，标准输出给收据
```

包里恰好是这些字段：`protocol`、`dispatch_id`、`sequence`（`history` 行号）、`sender`、`line`、`message`、`sha256`（`message` 的摘要）和 `proof`。写任何东西之前，桥接以只读方式对照控制库核对：发送方是绑定的主联络线；目标是登记的工作线；`sequence` 那一行是本单的续做意图，发送方和目标线一致；`proof` 的 SHA-256 等于登记的 `proof_sha256`；`message` 恰为固定抬头（`【受控续做说明｜来源 <发送方>｜原单 <单号>｜控制库序号 <序号>】`）加登记的正文；原单属于该线、已投递、尚无回报；该线、联络线和 `*` 都没有停工。任何一项不符，命令失败，什么都不写。

**投递与收据**：只投给 Codex 工作线：把这条消息原样放进线程的 Codex 原生队列一次，且线程须是桌面队列线程、当时不忙。Claude 线以及忙碌或不合适的线程回 `not-written` 并说明原因。收据为 `{protocol, dispatch_id, sequence, line, sha256, status, receipt_id | reason}`，`status` 为 `accepted`（`receipt_id` 形如 `codex-queue:<id>`）或 `not-written`。桥接从不写控制库，也不在后台延后投递。

**每个序号只投一次**：每个（控制库, 序号）在调用队列**之前**先在 `~/.agent-bridge/channel-notes.json` 写一条本地记录。同一个包再调用一次，返回同一张收据，不再排队；同一序号不能换正文再用。队列调用结果不明（可能写了也可能没写）时，记录停在 `sending`，命令失败，之后也不会自动重发，改为按本地记录对账：

```powershell
node bin/agent-bridge.js channel-note-receipt 12          # 序号 12 的本地记录，没有则为 null
```

证明本身从不保存。

**试一下**：`node test/channel-note.js` 建一个隔离的控制库并替换队列调用，覆盖正常投递、幂等、结果不明和各种拒绝情形。需要 Node ≥ 22.13。

**限制**：只投 Codex 工作线（Claude 线还没有续做说明的投递路径）。需要角色模式、已配置的控制运行时，以及负责记录意图并调用这些命令的外部控制脚本；这些都不在本仓库里。

## 交接之后：回报催收、追加消息与跨机直答

- **回报催收**：持有已交接受控单的线程（任务状态 `awaiting_report`）即使没人登记预期也会被检查。它在交接之后答完一轮、静默达到 `expectFinishedMinutes`，而控制库仍没有最终回报时，每张单提醒一次（`report_due:<单号>`），请联络线到该线登记的证据目录收件，没有回报文件则按未交回报处理。
- **追加消息**：对话在第一次答复之后还可能再发消息（“sent a follow-up”，例如做完的结果）。这类消息不在任何等答复项里，以前会一直没人看。现在提示词钩子会把发给本对话、尚未送达的追加消息列出来（联络线的几个会话号都算本人）；发给联络线的追加消息过了 `expectReplyDeliverMinutes` 仍未送达时提醒一次。
- **跨机直答**：正在监听的 Claude 对话收到另一台电脑投来的消息后，可以用 `bridge_send`（`host` 为那台电脑、`reply_to` 为原消息）直接回答。答复直接送到那台电脑；本机 MCP 服务器记一条收据，把这次投递的任务收尾，对话的队列因此继续往下走，答复也不会被再转发一次。只适用于这次投递经核验的目标会话，回给提问的那台电脑和那个会话。
- **跨机等答复**：`bridge_session_send` 带 `host` 和 `expect_reply: true` 时，等答复项留在提问这台电脑上（答复也送到这里），按任务号和发送方主机匹配。从这里看不到对方电脑上的线程，所以超过 `expectRemoteNoReplyMinutes`（30）分钟仍没有答复时提醒一次。
- 线程是否“在一轮中”现在只看最后一个轮次事件，开始了却没写结束的一轮不会再让受控交接永远等下去。

测试：`test/report-due.js`、`test/followup-hook.js`、`test/direct-reply.js`、`test/await-remote.js`、`test/open-turn.js`。

## 仍然只能检测、桥接拦不住的路径

1. Claude 桌面应用自带的跨会话消息与开会话：`SendMessage`、`mcp__ccd_session_mgmt__send_message`、`mcp__ccd_session__start_session` 等。它们不经过桥接，只能从会话记录事后检测；要硬拦只能靠下面 S5 的钩子。
2. Codex 原生的 `send_message_to_thread`：同上，只能检测。Codex 侧是否有类似钩子的拦截点，尚不清楚。
3. 代理自己执行命令绕过桥接：直接运行 `codex queue`、`claude -p --resume`，自己另起一个桥接 MCP 进程并伪造环境，或直接改写 `~/.agent-bridge` 下的文件。桥接的检查只约束守规矩的调用；要拦这些，只能靠钩子拦 Bash（按命令匹配，覆盖面有限）或操作系统权限。
4. 同一会话内的临时子代理：没有可寻址的会话，按归属父线处理。
5. 同一 Windows 账户下的进程伪造读取回执、改写任务或消息文件、修改桥接代码或配置：桥接拦不住，只能事后核对（回执签名只证明监听按规程读出）。

## S5 · PreToolUse 钩子草案（只是草案，未改任何设置）

**目的**：在 Claude Code 内部拦截上面第 1 类原生跨会话工具，以及（可选）第 3 类命令。钩子输入里的 `session_id` 由 Claude Code 提供，是可信身份。

**候选配置**：写在用户或管理员控制的设置里。要防止工作线自己改掉，应放在托管设置里（Windows 上为 `C:\Program Files\ClaudeCode\managed-settings.json`），并开启 `allowManagedHooksOnly`。路径和开关都需要按当前 Claude Code 版本核实。

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "SendMessage|mcp__ccd_session_mgmt__send_message|mcp__ccd_session__start_session|mcp__ccd_session__hand_off_to_session|mcp__agent-bridge__bridge_session_send|mcp__agent-bridge__bridge_send",
        "hooks": [{ "type": "command", "command": "node <agent-bridge>/bin/agent-bridge.js gate-tool", "timeout": 30 }]
      },
      {
        "matcher": "Bash|PowerShell",
        "hooks": [{ "type": "command", "command": "node <agent-bridge>/bin/agent-bridge.js gate-tool --shell", "timeout": 30 }]
      }
    ]
  }
}
```

**gate-tool 的判定**（待实现，本轮不做）：
- 从 stdin 读 `{session_id, tool_name, tool_input}`。
- 身份取 `claude:<session_id>`；目标从 `tool_input` 里取（例如 `to` / `session_id`）。
- 调用 `channel_control.py bridge-route`，或者查角色和停工标记，判断是否放行。
- 工作线一律拒绝原生跨会话发送；持有派工单也只能走受控适配器。
- 开新会话（`start_session`）只允许秘书执行。
- `--shell` 模式：命令里出现 `codex queue`、`claude -p`/`--resume`、写 `.agent-bridge` 路径、`agent-bridge serve` 时拒绝。按文本匹配，只能挡住明显的写法。
- 状态读不到、工具别名不认识或身份不明时，一律拒绝。
- 拒绝时输出 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`，并写一条结构化记录。

**实测方案**（每项都核对：消息、唤醒、任务、提醒四项计数为零，并有拒绝记录）：
1. 桌面应用：在一个登记为工作线的测试会话里调用 `SendMessage` 和 `mcp__ccd_session_mgmt__send_message` 发往另一个测试会话，确认钩子被触发并拒绝，目标会话没有收到。
2. 桌面应用：`start_session` 由工作线发起时被拒，由秘书发起时放行。
3. 命令行版 `claude`（终端）：同样的工具调用，确认钩子也会触发。
4. 无头 `claude -p`（桥接续跑的场景）：确认钩子同样生效。
5. 子代理（Agent 工具）内部调用上述工具：确认钩子覆盖子代理，记录 `session_id` 归属。
6. 失败路径：控制库不可读、角色登记缺失、工具名不在名单里（新别名）时，都按拒绝处理。
7. Bash 匹配：`codex queue …`、`claude -p --resume …`、`echo … > ~/.agent-bridge/…` 被拒；普通命令不受影响（误拦率抽样）。
8. 篡改：工作线尝试修改自己的 `.claude/settings.json` 来去掉钩子，确认托管设置仍然生效。

上述配置写入和实测都需要用户批准后由用户执行，或在用户授权下执行。
# 复审补记：启用和回退

升级前由部署人停用并排空旧节点、MCP 和在途工作器，再统一切换版本。共享锁采用非空的 `.lock-v2` 目录，先在独有候选目录写完整持有证据，再原子发布；每代只有一个随机命名的所有者文件。释放或接管只删除该世代的文件，最后仅尝试移除空目录。未发布候选不持锁。损坏或无法确认的持有记录按忙处理，旧 `.lock` 存在时须先核对。新旧二进制不得混跑；回退也要先排空。

控制库 meta 固定授权策略的路径和 SHA-256，策略内的 bridge_tasks 是任务目录的权威登记。举例：节点 B 的 config 指向节点 A 的控制库，即使 B 有一个合法但空的 tasks 目录，也不能据此证明 A 的任务已排空。受控入队、读资格和屏障都核对本机实际 tasks 目录与该登记。任务文件身份须与文件名、代理及会话相符，文件消失或未读全按屏障失败。
