[English](../antigravity.md) | 简体中文

# Antigravity 对话

## 解决什么问题

除了 Claude Code 和 Codex，同一台电脑上可能还开着 Google Antigravity（Gemini）的对话。agent-bridge 可以往这样的对话里发文字、读取它的回答，既能在终端里用，也能让 Claude 或 Codex 经 MCP 工具 `bridge_antigravity` 使用，不必来回复制粘贴。

## 原理

- **发送**用的是 Antigravity 自带的命令行程序 `language_server.exe agentapi send-message <对话> <文字>`。它连接正在运行的 Antigravity 守护进程，守护进程的地址和本机 CSRF 令牌写在 `~/.gemini/antigravity/daemon/hub_<端口>.json`（Antigravity 重启后两者都会变）。令牌只放进子进程的环境变量，从不写日志、也不返回。文字以**系统消息**的身份出现在对话里，不是用户消息。
- **读取**以只读方式打开对话的 SQLite 文件 `~/.gemini/antigravity/conversations/<id>.db`，返回用户、系统和助手三类消息。文字位于未公开的 protobuf 记录的固定字段（按 Antigravity language server 2.37.0 核对）。模型自己的思考摘要和工具结果不返回。
- **别名**是对话号的短名，存在桥接自己的数据目录（`~/.agent-bridge/antigravity.json`）。

## 最小示例

下面的对话号是虚构的示例。

```powershell
node bin/agent-bridge.js antigravity alias demo 11111111-1111-4111-8111-111111111117
node bin/agent-bridge.js antigravity read demo --last 3
node bin/agent-bridge.js antigravity send demo "Sample request" --wait 5
node bin/agent-bridge.js antigravity aliases
```

每个命令都输出 JSON：

| 命令 | 输出 |
|---|---|
| `alias <名称> <uuid>` | `{alias, conversation}` |
| `aliases` | `{名称: uuid, …}` |
| `read <对象> [--last N] [--after 序号]` | `{conversation, last_idx, messages: [{idx, role, status, text}]}`；`--last` 默认 6（最多 200）；给 `--after` 时返回该步序号之后的全部消息 |
| `send <对象> <文字> [--wait N]` | `{conversation, sent, after_idx, reply}`。加 `--wait`（最多 600 秒）时每 5 秒查一次，回答在两次查询之间不再变化才返回；否则 `partial` 给出已看到的部分，`note` 提示稍后用 `--after <after_idx>` 再读 |

`<对象>` 是对话号或别名。MCP 工具用 `action`（`send`、`read`、`alias`、`aliases`），配合 `to`、`message`、`wait_seconds`、`after`、`last`、`name`。

测试离线运行，用隔离的对话文件和模拟的 `language_server` 程序：

```powershell
node test/antigravity.js
```

## 限制

- **默认按 Windows 安装路径查找**：程序位置为 `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`；其他安装方式请设 `AGENT_BRIDGE_ANTIGRAVITY_LS`（数据目录另设 `AGENT_BRIDGE_ANTIGRAVITY_ROOT`）。其他平台未测试。
- `send` 需要 Antigravity 应用正在运行。`read` 和 `send` 都要打开对话文件，需要 `node:sqlite`（Node ≥ 22.13）。
- 发送接口和记录格式都没有 Antigravity 官方文档，更新后可能变化；那时读取会少返回或不返回消息。
- 只限本机：没有 `host` 参数；Antigravity 对话不参与跟踪、队列、预期比对，也不参与受控通道的交接。
- 角色模式下只有经核验的主线或服务线能用（命令行和 MCP 工具相同），其他调用方被拒绝，不发送任何东西。
- 发送会到达另一个代理。与其他工具一样，先征得用户同意。
