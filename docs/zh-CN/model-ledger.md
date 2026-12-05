[English](../model-ledger.md) | 简体中文

# 模型台账与模型门槛

## 解决什么问题

Codex 线程跑的不一定是你以为的模型：无头续接以前用的是 `~/.codex/config.toml` 的全局默认，桌面应用里的线程用的是应用里给它设的模型。弱一档的模型做出的活照样以正常回报交回来，事后也无从知道哪一轮用了什么。模型台账为受控通道所知的每条 Codex 线的每一轮，记下它用的模型和推理强度、是否达到项目设的门槛；对低于门槛的轮次，它能算出一套重做方案，并先以预演给出。

它属于受控通道：只在角色模式（`managedChannel.rolesEnabled: true`）下工作，重做里的作废一步需要外部控制脚本。

## 记什么

角色模式开启时，node 每 30 秒扫描被监视各线的对话记录（`modelPolicy.enabled: false` 关闭）。被监视的线是控制策略角色里的 Codex 线和经控制端开设的线，加上 `modelPolicy.lines`。每结束一轮，就向 `~/.agent-bridge/model-ledger.jsonl` 追加一条记录（只追加）。仍在进行的一轮在首次看到时记一次、结束时再记一次；查询时每轮取最新一条。

| 字段 | 含义 |
|---|---|
| `line`、`thread`、`role`、`service` | 哪条线、角色、是否服务线 |
| `turn_id`、`started`、`ended`、`outcome` | 轮次及其结束方式（`complete`、`aborted`、`unfinished`、`running`） |
| `model`、`effort` | 取自该轮自己的 `turn_context` 记录 |
| `trigger` | `resume`（无头续接）、`queue`（`codex queue`／桥接）或 `user`（用户在应用里输入） |
| `task`、`job` | 所属的桥接任务和受控单（有的话） |
| `verdict` | `ok`、`below`、`unknown`（模型不在档位表里）或 `exempt` |
| `redo_of` | 重做轮才有：它重做的是哪一轮 |

**门槛**：`modelPolicy.floor`（默认模型 `gpt-6.2-sol`、强度 `high`）适用于服务线以外的所有线；服务线（`role: service`，加上 `modelPolicy.serviceLines`）可用任何模型。在 `modelPolicy.ranks` 里档位高于门槛模型的通过；同一模型须达到门槛强度；更低的判 `below`。`modelPolicy.since` 之前（或审计首次运行之前）的轮次只记账、不提醒；`modelPolicy.exempt`（`[{line, from, to, reason}]`）把对应轮次标为 `exempt`。每个 `below` 或 `unknown` 轮次给联络线和秘书各发一条通知。

## 查账

```powershell
node bin/agent-bridge.js models --below --since 2031-03-01T00:00:00Z --json
node bin/agent-bridge.js models codex:<线程号>      # 单条线，文本表
```

`models [线程 | codex:<id> | 前缀] [--below] [--since ISO] [--scan] [--json]`。`--below` 只留 `below` 与 `unknown`；`--since` 不带时区时按 UTC 计；`--scan` 先扫描一次再查。不加 `--json` 时先打一行门槛说明，再每轮一行。

## 重做低于门槛的一轮：先预演

```powershell
node bin/agent-bridge.js models plan <turn_id>          # 只说会做什么，不改任何东西
node bin/agent-bridge.js models drill [线程]            # 对全部低于门槛或豁免的轮次预演
node bin/agent-bridge.js models plan <turn_id> --run    # 执行
```

`plan` 与 `drill` 只打印 `{dry_run: true, steps, blocked, …}`。一套方案最多三步：

1. **作废**：控制脚本（`model-void`）作废该轮里交的受控回报，相应派工回到“待回报”；
2. **回滚**：把该线的任务分支退回该轮开始时的位置；
3. **重投**：把该轮的原输入加固定前言重新排进线程，并在后台唤醒线程。

每一步都先核对，不安全的不做，原因写进 `blocked`。具体而言：

- **回滚**须同时满足：该轮已结束，线程空闲且之后没有新轮次；工作树只归本线使用；处在有名字的分支上，不是 `main`、`master` 或默认分支，也没有在别的工作树检出；轮前 HEAD 取自 reflog，且是当前 HEAD 的祖先，当前 HEAD 自该轮结束后没再动过；该轮的提交不在任何其他引用里，也没被其他回报引用。重置前，旧 HEAD 留作 `refs/agent-bridge/rollback/<turn_id>`，提交（补丁）、未提交改动（diff）和该轮新建的文件存档到 `~/.agent-bridge/model-remedy/<线程>/<turn_id>/`。
- **重投**只针对经桥接送来的轮次，且目标须是 Codex 应用线程、应用里给它设的模型达到门槛。用户在应用里手动输入的轮次只报告。重做轮仍低于门槛时不再自动重做。
- 已有办理记录的回报不作废。

`--run` 一次只处理一轮，只处理判为 `below` 的；角色模式下调用方须经身份核验、且控制端允许（与 `codex wake` 同一道检查）。重置前会再核一遍回滚条件，任何一步失败即停止。

**自动重做**：角色模式下，node 会对 `since` 之后新结束的工作线 `below` 轮次自动执行上述重做。设 `modelPolicy.autoRollback: false` 只保留台账和提醒；在你确认这些条件适合自己的仓库之前，建议先这样设，用 `plan`／`drill` 预演。

## 离线试一下

```powershell
node test/model-ledger.js
node test/model-remedy.js
```

两者都用临时目录、构造的对话记录和控制脚本替身。`model-remedy.js` 建一个临时 git 仓库和夹具轮次 `turn-low`，先给出预演（作废、任务分支退回两个提交、重新排单），再执行，然后逐一核对必须放着不动的情形。两者都在 `npm test` 里。

## 限制

- 只针对 Codex 线，且只在角色模式下。作废一步要靠外部控制脚本，它不在本仓库里。
- 读取的轮次记录（`task_started`、`turn_context`）是 Codex 自己的对话记录格式，没有公开文档，可能变化。
- 默认档位表反映的是作者的环境；请按自己的情况设 `modelPolicy.ranks` 与 `modelPolicy.floor`。不在表里的模型判 `unknown`：只提醒，从不重做。
- 回滚会改写任务分支。存档和留档引用让它可以恢复，但只覆盖上面列出的那些内容。
