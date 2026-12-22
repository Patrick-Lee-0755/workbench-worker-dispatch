# BOT 派完即停（Fire-and-Return）与异步回信全链路加固设计

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。  
> 文中涉及的 `fleet.ts`、`managed-workbench.ts`、`bridge.ts`、`project-office.ts` 等属于上游主仓库 `codex-task-deck` 服务端/宿主组件，不在本独立抽取仓内。  
> 所有会话 UUID、BOT ID 与节点名均为合成占位符。

## 1. 背景

在多 Agent 协调场景中，早期版本曾出现协调 BOT 派发子任务后继续创建定时器反复轮询 `workbench_read_thread`（单轮阻塞数十分钟）的问题。复盘确认 4 个关键根因（及 1 个跨端路由隐患）：

1. 存量 BOT 本地角色文件仍保留旧版规则（主动要求轮询跟进进度）；
2. 既有热会话走增量续聊路径时跳过初始角色注入，导致规则更新未触达热会话；
3. `workbench_create_thread` / `workbench_send_thread` 未自动补全当前 BOT 的 `notifyBotThreadId`，未注册 watch 时静默跳过，且返回体缺少禁止定时器/`sleep`/轮询的强指令，单执行槽繁忙时也缺少排队回退；
4. Relay 在 MCP/浏览器断连清理 `eventRoutes` 后，若先做浏览器路由过滤再捕获 `thread.turn.completed`，会导致完成回调无法送达 `BotMailbox`，且次节点原始 `nativeId` 需统一映射为 `publicId`。

## 2. 加固方案

1. **完成事件捕获前移**（上游 `src/remote/fleet.ts`）：在浏览器 `eventRoutes` 过滤前捕获 `thread.turn.completed` 并交给 `BotMailbox.onWorkerTurnCompleted`，在 `office.dispatch.watch` / `office.dispatch.report` 中统一映射次节点 `nativeId` 且防范自环。
2. **自动登记异步回信与强指令返回**（本仓 `src/remote/workbench-dispatch-mcp.ts`）：自动识别 `TASK_DECK_BOT_THREAD_ID` 或经校验的常规文件 `SOUL.md + profile.json` 中的 `threadId` 自动登记回信监视，返回体明确给出 `fireAndReturn: true`、`autoDetectedBotThreadId` 与禁止定时器/`sleep`/轮询的 `nextAction` 强指令；托管单槽繁忙时自动回退至 `thread.queue.add`。
3. **热会话增量策略升级**（上游 `bot-context-delta.ts` / `managed-workbench.ts` / `bridge.ts`）：使用 `0o600` 原子持久化基线（仅记录线程 ID、哈希与策略版本号），在策略升级时一次性于热会话尾部追加规则增量，未变更时保持 0 字节以保护 Prompt Cache。
4. **温和升级默认角色模板**（上游 `context-bridge.ts` / `project-office.ts`）：严禁覆盖用户自定义改写过的 `SOUL.md`，仅升级未改动的旧默认模板。

## 3. 安全边界

- 读取本地 `SOUL.md` / `profile.json` 必须使用 `lstat` 拒绝符号链接并限制大小；
- 持久化基线仅保存线程 ID、SHA-256 哈希与策略版本号，权限 `0o600`，不保存路径或对话正文；
- Relay 层禁止存储明文凭据或无脱敏对话正文。

## 4. 合成验证时序示例

1. 协调 BOT（示例 ID `00000000-0000-7000-8000-000000000001`）调用 `workbench_create_thread` 在 `node-primary` 启动 Worker（示例 ID `00000000-0000-7000-8000-000000000010`）；
2. MCP 自动识别调用方 BOT 线程并登记 `office.dispatch.watch`，立即返回 `fireAndReturn: true` 与禁轮询 `nextAction`；
3. 协调 BOT 简短回复用户后结束本轮并断开 MCP 连接；
4. Worker 完成后触发 `thread.turn.completed` 或 `office.dispatch.report`，Relay 在 2 秒合并窗口后以固定 `entryId` 将 `[工作台异步回信]` 投递至协调 BOT 主会话队列；
5. 若目标 BOT 处于单执行槽忙碌状态，新消息自动排队并在当前回合结束后拉起。
