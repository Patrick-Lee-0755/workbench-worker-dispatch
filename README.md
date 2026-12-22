# workbench-worker-dispatch

> 从 `codex-task-deck` 工作台中独立抽取的**外部 Worker 分发与零 Token 异步协作子系统**（Fire-and-Return 调度、CLI / MCP 双入口、独立文件回执守护进程、异步回信邮箱、网页 Agent 派发网关、跨 BOT 邮箱、中心云端零 Token 看门狗及本机辅助脚本）。

**English Summary**: Standalone extraction of the external worker dispatch subsystem from `codex-task-deck`. Coordinator AI agents fire work and return immediately (`Fire-and-Return`) instead of polling or sleeping. Sub-task completions, external artifact files, cross-BOT handoffs, and stalled-task reminders wake coordinators asynchronously through a persistent, deduplicated, strictly isolated callback mailbox.

- **License**: MIT (`Copyright (c) 2026 Patrick-Lee-0755`)
- **Node 版本**：**`>= 24`**（使用 Node 内置 `node:sqlite`；已在 Node 24 / 25 验证）
- **核心运行时依赖**：`@modelcontextprotocol/sdk`、`ws`、`zod`
- **额外系统前提（仅按需）**：
  - `extras/watchdog/task_watchdog.py` 需要 **Python 3** 与 POSIX **`fcntl`**；
  - `src/remote/memory-backup.ts` 在无在线备份 API 时可回退 `/usr/bin/python3`（`sqlite3`）或 `/usr/bin/sqlite3`；
  - `extras/scripts/cleanup-merged-worktrees.mjs` 需要 **Git**；
  - `extras/examples/run-workbench.example.sh` 需要 **zsh**；
  - `web-agent` 浏览器派发与 `extras/watchdog/probe_ego_prompts.mjs`（模板脚本，需由 Python 注入变量后交给 EGO 执行，不可直接 `node` 运行）需要可选的 **`ego-browser`**。
- **与 `codex-task-deck` 的关系**：本仓库**不包含**工作台前端 UI、Android 客户端或主服务端全量实现；仅抽取「外部分发、监控、异步回信与零 Token 巡检」所需的完整 **48 个 TypeScript 源码文件**（含独立 `artifact-watcher-daemon.ts`），配套 **7 套独立测试**、**最小 Relay 接线示例**、**本机守护/清理脚本**和 **7 篇已脱敏历史设计归档**。

---

## 核心设计理念（Fire-and-Return）

1. **派发秒退**：协调 BOT 通过 `workbench` CLI 或 `workbench-dispatch-mcp` 发起子任务 / 网页 Agent / 文件监控后，立即拿到关联回执并**结束本轮释放运行槽**，严禁 `sleep` / 定时器 / 循环轮询；
2. **后台持久追踪**：`workbench-artifact-watcher` 本地守护进程轮询 `ExternalWatchStore` 并上报 `office.dispatch.report`；中心 Relay 的 `BotMailbox` 持久追踪子线程与回执；
3. **自动异步唤醒**：子线程完工、产物 JSON 落盘、或跨 BOT 邮箱收到消息时，系统经固定 `entryId` 幂等去重、按所属 BOT 规范会话投递 `[工作台异步回信]`；
4. **零 Token 防漏单兜底**：云端 `CloudTaskWatchdog` 与本机 `task_watchdog.py` 分工明确、均纯代码执行（详见 [ARCHITECTURE.md](./ARCHITECTURE.md)）。

---

## 快速开始

### 1. 安装、检查、构建与测试（需 Node >= 24）

```bash
npm install
npm run check          # TypeScript 严格检查（strict + exactOptionalPropertyTypes）
npm run build          # 打包 dist/workbench-cli.mjs、dist/workbench-dispatch-mcp.mjs、dist/artifact-watcher-daemon.mjs
npm test               # 运行 7 套独立 Vitest 单测（已隔离宿主 BOT 环境变量）
npm run test:watchdog  # 运行本机 Python 看门狗单测
npm run demo:relay     # 运行 127.0.0.1 最小 Relay/Host 回环接线示例
```

### 2. 配置环境变量（区分普通模式与绑定模式）

复制 [extras/examples/workbench-dispatch.env.example](./extras/examples/workbench-dispatch.env.example)（保持 `0600` 权限，严禁提交真实令牌到 Git）：

| 变量名 | 必填 | 说明 |
| :--- | :--- | :--- |
| `TASK_DECK_REMOTE_RELAY_URL` | 是 | 中心 Relay WebSocket 入口（仅允许 `wss://`，或本机 `ws://127.0.0.1` / `ws://localhost`） |
| `TASK_DECK_DISPATCH_INSTANCE_ID` | 是 | 工作台实例 ID（亦兼容 `TASK_DECK_REMOTE_INSTANCE_ID`；**不要**与 `machineId` 或 `botThreadId` 混填） |
| `TASK_DECK_REMOTE_BOT_TOKEN` | 普通模式 | 独立 BOT 令牌（也会自动尝试 `~/.config/codex-task-deck/bot-token`、macOS Keychain） |
| `TASK_DECK_REMOTE_BOT_TOKEN_BOUND=1` + `TASK_DECK_REMOTE_BOT_TOKEN_FILE` | 绑定模式 | 严格校验正式 Office 目录与 `(botId, botThreadId)` 绑定关系 |
| `TASK_DECK_BOT_ID` / `TASK_DECK_BOT_THREAD_ID` | 绑定模式/自动回信 | 当前协调 BOT 身份与默认异步回信目标 |
| `TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES` | 否（默认 `0`） | 默认**不注册**记忆写工具；设为 `1` 才暴露 `remember`/`correct`/`revoke`/`checkpoint` |
| `WORKBENCH_WEB_AGENT_DOT_URL` | 按需 | Dot 网页 Agent 派发目标 URL（无内置硬编码地址） |
| `WORKBENCH_WEB_AGENT_WORKSPACES_JSON` | 否 | Gemini Workspace 别名 JSON 映射（如 `{"main":"My Workspace"}`） |

### 3. 启动独立本地产物监控守护进程

```bash
workbench watch --watch-file /abs/path/to/DONE.json --expect json --timeout-sec 1800
npm run watcher   # 或全局安装后运行 workbench-artifact-watcher
```

> `workbench-artifact-watcher` 与 `workbench watch` 共用同一 `ExternalWatchStore` 状态目录；仅在 Relay 确认返回 `accepted` 或 `duplicate` 后才清除监控记录，断线或失败会自动保留并退避重试。

---

## MCP 工具清单与权限说明

默认注册 **24 个核心工具**（`workbench_memory_remember` / `correct` / `revoke` / `checkpoint` 默认**关闭**，仅在 `TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES=1` 时额外注册，合计 28 个）：

| 类别 | 工具名 | 权限 |
| :--- | :--- | :--- |
| 只读检索 | `workbench_list_threads`、`workbench_directory`、`workbench_list_projects`、`workbench_search_code`、`workbench_read_project_file`、`workbench_read_thread`、`workbench_list_schedules`、`workbench_search_knowledge` | 只读 |
| 调度与控制 | `workbench_create_thread`、`workbench_send_thread`、`workbench_interrupt_thread`、`workbench_report_done`、`workbench_pause_schedule`、`workbench_resume_schedule` | 写/控制 |
| 任务条目 | `workbench_task_list`（只读）、`workbench_task_create`、`workbench_task_update`、`workbench_task_comment` | 读写 |
| 跨 BOT 协作 | `workbench_bot_send`、`workbench_bot_inbox`（只读）、`workbench_bot_reply`、`workbench_ask_bot`（只读单跳） | 读写 |
| 记忆查询（默认） | `workbench_memory_query`、`workbench_memory_export` | 只读 |
| 记忆写入（默认关闭） | `workbench_memory_remember`、`workbench_memory_correct`、`workbench_memory_revoke`（含删除）、`workbench_memory_checkpoint` | 写/删（需 `TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES=1`） |

---

## 常用 CLI 命令

| 命令 | 用途 |
| :--- | :--- |
| `workbench worker-start --project <id> --spec-file <path> [--machine <id>] [--model <m>] [--task <taskId>]` | 启动独立 Worker 并自动登记异步回信 |
| `workbench worker-send --worker <tid> --body-file <path> [--delivery queue\|steer\|interrupt_and_send]` | 向既有 Worker 追加/纠偏/中断重派 |
| `workbench worker-list` / `worker-read` / `worker-stop` | 列表、分段读取、独立中断 |
| `workbench watch --watch-file <absPath> --expect json\|any --timeout-sec 1800` | 向本地 `ExternalWatchStore` 登记零 Token 文件回执监控 |
| `workbench web-agent dispatch --target gemini\|dot --prompt-file <path> [--url <url>] [--watch-file <abs>]` | 派发或复用网页 Agent 会话（Dot 必须传 `--url` 或配 `WORKBENCH_WEB_AGENT_DOT_URL`） |
| `workbench-artifact-watcher [--watch-dir <dir>] [--poll-ms <ms>]` | 启动独立本地产物监控守护，向 Relay 上报 `office.dispatch.report` |
| `workbench task-list` / `task-create` / `task-update` / `task-comment` | 管理任务条目与 `needs_you` 拍板 |
| `workbench bot-send` / `bot-inbox` / `bot-reply` / `ask-bot` | 跨 BOT 内部邮件与单跳咨询 |

---

## 历史设计归档（`docs/design/`）

> 以下 7 篇为演进过程中的历史设计归档（均已脱敏并移除不可移植本地链接），当前命令、环境变量与接线契约请以本 README 及 `ARCHITECTURE.md` 为准：

- [2026-11-29-bot-fire-and-return-mailbox.md](./docs/design/2026-11-29-bot-fire-and-return-mailbox.md)
- [2026-11-29-bot-fire-and-return-hardening.md](./docs/design/2026-11-29-bot-fire-and-return-hardening.md)
- [2026-12-03-bot-mailbox-persistence.md](./docs/design/2026-12-03-bot-mailbox-persistence.md)
- [2026-12-03-bot-task-items-list.md](./docs/design/2026-12-03-bot-task-items-list.md)
- [2026-12-10-script-worker-dispatch.md](./docs/design/2026-12-10-script-worker-dispatch.md)
- [2026-12-19-task397-native-artifact-watcher-release.md](./docs/design/2026-12-19-task397-native-artifact-watcher-release.md)
- [2026-12-21-426a-bound-bot.md](./docs/design/2026-12-21-426a-bound-bot.md)

---

## 安全声明

- 全仓采用全新单提交干净历史，不含真实域名、IP、用户路径、设备别名、会话 URL、密钥或业务数据；
- 请将 `*.env`、令牌文件及状态 JSON 设为 `0600` 权限，切勿提交到 Git；
- 中心端 Relay 接线示例见 [extras/examples/minimal-relay-demo.mjs](./extras/examples/minimal-relay-demo.mjs) 与 [ARCHITECTURE.md](./ARCHITECTURE.md)。
