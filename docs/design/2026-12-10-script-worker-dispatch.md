# BOT 派发 Worker 脚本化与异步自动回信（参考 Orca 模式）

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。

## 背景与问题
1. **工作台之前仅通过 19 工具 MCP 暴露派单能力**：`Codex Task Deck` 的协调 BOT 此前仅依赖 stdio MCP（`workbench-dispatch`）派发子任务，跨引擎（Antigravity ACP 重启恢复、Pi、OpenCode、Codex）存在额外握手与工具 schema 开销，缺乏像 `orca orchestration` 一样零握手、支持 `--spec-file` / `--body-file` 的命令行脚本入口。
2. **Gemini App 任务存在“套娃载体 Worker + 长时间占用运行状态”问题**：
   - 工作台 BOT 因旧版规则禁止直接调脚本，曾先派发一个 Pi / Codex 载体 Worker，再让该载体运行 `gemini-ultra wait` 阻塞等待 20+ 分钟，长时间占住工作台 `running` 执行状态；
   - `gemini-ultra submit` 虽支持后台脱离运行，但此前缺少完成后自动回调唤醒工作台 BOT（`[工作台异步回信]` / `BotMailbox`）或 Orca BOT 会话的闭环机制，导致调用方若不 `wait` 就收不到完成通知，若 `wait` 又一直占着运行状态。

## 落地实现
1. **工作台 `workbench` CLI 脚本（`src/remote/workbench-cli.ts` -> `dist/workbench-cli.mjs`）**：
   - 参考 `orca orchestration` 命令行语义，新增 `workbench`（兼容 `workbench orchestration <subcmd>`）：
     - Worker 编排：`worker-start`、`worker-send`（支持 `--delivery queue|steer|interrupt_and_send` 与 `--interrupt`）、`worker-list`、`worker-read`、`worker-stop`、`watch`、`report-done`
     - 任务条目管理：`task-list`、`task-create`、`task-update`、`task-comment`
     - 目录、检索与跨机协同：`projects`、`directory`、`search-code`、`read-file`、`search-knowledge`、`ask-bot`、`schedules`、`schedule-pause`、`schedule-resume`
   - 进程内通过 `InMemoryTransport` 直接复用 `createWorkbenchDispatchMcp` 与 `WorkbenchDispatchClient`（零鉴权/状态机分叉），支持 `--spec-file` / `--body-file` / `--summary-file` 避免多行转义与 heredoc 卡死，并通过 `writeStreamFully` + `process.exitCode` 保证 >128 KiB 大响应在非 TTY 管道下完整冲刷零截断。
   - 同步接入 `scripts/build.mjs` 与 `scripts/workbench-fleet-release.mjs`（随 `syncDispatchMcpToMachine` 自动同步 `workbench-cli.mjs`、`run-workbench` 与 `~/.local/bin/workbench`）。保留 `workbench-dispatch-mcp.mjs` 向后兼容。
2. **`gemini-ultra submit` 异步自动回信闭环（零 `wait`、零占用运行状态）**：
   - 工作台 BOT 调用 `gemini-ultra submit` 时：自动识别 `TASK_DECK_BOT_THREAD_ID` 或当前 BOT 目录 `SOUL.md + profile.json`（亦支持 `--notify-workbench-bot` / `--workbench-task-id`），派生确定性 UUIDv5 作为脚本 worker 标识，在 `submit` 阶段同步调用 `workbench watch` 绑定 `TaskItem` 与 `BotMailbox` 监视并秒级（实测 ~745ms）返回；后台 `_worker` 结束时自动落盘 `<job_id>.result.md` 并调用 `workbench report-done` 投递摘要、`gemini-ultra status <job_id> --full` 读取指令与会话链接，由 Relay `BotMailbox` 自动推送 `[工作台异步回信]` 唤醒 BOT。
   - Orca BOT / 终端会话调用 `gemini-ultra submit` 时：自动识别 `ORCA_TERMINAL_HANDLE` 或 `~/.orca/bots/*/bot.json` 当前最活跃聊天（亦支持 `--notify-orca` / `--orca-chat` / `--orca-item`），后台完成后自动通过 `orca orchestration send` 投递完成回信唤醒对应会话。
3. **升级工作台 BOT 角色规范与 4 台 Mac 线上 `SOUL.md`（`fire-and-return-tasks-v7`）**：
   - 更新 `src/remote/project-office.ts`、`src/remote/context-bridge.ts`、`src/remote/bot-context-delta.ts`；
   - 在不重启任何运行中 `Relay`、`Bridge`、`ManagedWorkbench` 的前提下，将 `workbench-cli.mjs` + `run-workbench` + `workbench` 命令部署至全部 4 台在线 Mac（`node-primary`、`node-worker-b`、`node-worker-a`、`node-worker-c`），备份并无损升级 6 个现役工作台 BOT 的 `SOUL.md`（完整保留 `示例桌面任务` 自定义模型与目标章节），同步更新本机与 `node-worker-b` 的 `gemini-ultra` 及规则文件。

## 真实测试与端到端运行态验收
- [x] `npm run check`、`npm run build`、全量 Vitest **129 个测试文件 / 966 项测试全部通过**（含新增 `tests/workbench-cli.test.ts`）。
- [x] 本机与 `node-worker-b` `gemini-ultra` Python 单测 **12/12 通过**，`runner.mjs` Node 单测全部通过。
- [x] 4 台 Mac 实机校验 `run-workbench projects --json` 均返回 `ok: true`（53 个项目），本机 `workbench directory --json` 完整输出 139,138 字节零截断（耗时 634ms）。
- [x] 生产 Relay 隔离全链路端到端闭环实测：
  1. `workbench worker-start --spec-file` 派发子任务：1,475ms 秒级退出，协调会话当即保持 `status=idle`（零运行态占用），子任务完成后 Relay 自动向协调会话投递 `[工作台异步回信]` 并自动唤醒标记任务完成；
  2. `gemini-ultra submit --prompt-file` 直派 Gemini App 后台脚本任务：745ms 秒级退出并自动注册 `workbench` 回调，协调会话保持 `idle`；后台 Gemini App 完成后自动调用 `workbench report-done`，Relay `BotMailbox` 自动将摘要、`gemini-ultra status <job_id> --full` 与会话 URL 投递至协调会话 `[工作台异步回信]`；
  3. 验收完毕后已通过所有者令牌删除 2 条临时测试 `TaskItem`，保持用户任务面板干净。

## 回撤路径
- 本机与远端 3 台 Mac 原始 `SOUL.md` 备份位于各机 `~/Library/Application Support/Codex Task Deck Remote/Deploy/20261210-script-worker/office-souls-backup/`；
- 本机与 `node-worker-b` 原始 `gemini_ultra.py` 备份位于 `~/.local/share/gemini-ultra-delegate/code-backups-20261210/gemini_ultra.py.bak`。
