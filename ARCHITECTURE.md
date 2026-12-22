# 系统架构与服务端接线契约（workbench-worker-dispatch）

本文档准确说明外部 Worker 分发机制的组件归属、消息流转、安全护栏以及如何在自有 Relay / Host 中完成最小闭环接线。

---

## 1. 整体架构图

```mermaid
flowchart LR
  subgraph Coordinator["协调 BOT（主会话）"]
    AI["Agent Runtime"]
  end

  subgraph Entry["双入口（零长等待）"]
    CLI["workbench CLI\n(workbench-cli.ts)"]
    MCP["workbench-dispatch MCP\n(workbench-dispatch-mcp.ts)"]
  end

  subgraph LocalDaemon["本机进程（每台执行机）"]
    WatchStore["ExternalWatchStore\n(external-artifact-watcher.ts)"]
    Watcher["workbench-artifact-watcher\n(artifact-watcher-daemon.ts)"]
    Ledger["WebAgentLedger\n(web-agent-ledger.ts)"]
    Gateway["WebAgentGateway\n(web-agent-gateway.ts)"]
    PyWD["extras/watchdog/task_watchdog.py\n(可选本机文件/弹窗兜底)"]
  end

  subgraph Relay["中心 Relay（自备 WebSocket 服务）"]
    Mailbox["BotMailbox\n(bot-mailbox.ts)"]
    CrossMail["CrossBotMailbox\n(cross-bot-mailbox.ts)"]
    Tasks["TaskItemStore\n(task-items.ts)"]
    CloudWD["CloudTaskWatchdog\n(cloud-task-watchdog.ts)"]
    Auth["ActionPolicy / BoundToken\n(action-policy.ts)"]
  end

  subgraph Workers["外部执行体"]
    SubThread["独立 Worker 子线程"]
    WebAgent["网页 Agent（Gemini / Dot）"]
    Script["后台构建/发布脚本"]
  end

  AI --> CLI
  AI --> MCP
  CLI --> Auth
  MCP --> Auth
  CLI --> WatchStore
  WatchStore --> Watcher
  Watcher -- "office.dispatch.report\n(dedupeKey 幂等)" --> Auth
  CLI --> Gateway
  Gateway --> Ledger
  Gateway --> WebAgent
  Auth --> Mailbox
  Auth --> CrossMail
  Auth --> Tasks
  Auth --> SubThread
  Script -. "原子写入回执 (.tmp -> mv)" .-> WatchStore
  WebAgent -. "原子写入回执 (.tmp -> mv)" .-> WatchStore
  SubThread -. "回合完成事件" .-> Mailbox
  CloudWD --> Tasks
  CloudWD -. "超时/解阻/搁置时\n按规范会话唤醒" .-> Mailbox
  Mailbox -- "[工作台异步回信]\n固定 entryId 幂等入队" --> AI
  PyWD -. "仅 --notify 且两步确认\n成功才记指纹" .-> CLI
```

---

## 2. Fire-and-Return 时序（注意本地与云端职责边界）

```mermaid
sequenceDiagram
  participant C as 协调 BOT
  participant CLI as workbench CLI/MCP
  participant WS as 本机 ExternalWatchStore
  participant D as 本机 workbench-artifact-watcher
  participant R as 中心 Relay / BotMailbox
  participant W as 外部脚本 / 网页 Agent

  C->>CLI: workbench watch --watch-file /abs/DONE.json
  CLI->>WS: 持久化写入监控记录（0600）
  CLI-->>C: 秒级返回 { watching: true, watchPersisted: true }
  Note over C: 立即回复用户并结束回合，释放运行槽

  W->>W: 独立执行
  W->>WS: 原子写入 DONE.json（.tmp -> mv）
  D->>WS: 轮询检测到终态 JSON
  D->>R: office.dispatch.report（含 dedupeKey="watch:<gen>"）
  R-->>D: { ok: true, accepted: true, duplicate: false|true }
  D->>WS: 仅在确认 accepted 或 duplicate 后删除监控记录
  R->>C: thread.queue.add（固定 entryId，投递 [工作台异步回信]）
```

---

## 3. 最小 Relay / Host 接线契约

本仓库**不包含** `codex-task-deck` 完整 `relay.ts` / `fleet.ts` 主服务，但提供可直接运行的最小回环示例 [extras/examples/minimal-relay-demo.mjs](./extras/examples/minimal-relay-demo.mjs)（执行 `npm run demo:relay`）：

1. **WebSocket 握手**：
   - 客户端发送：`{ type: "auth", protocolVersion: 5, role: "bot", instanceId, token }`
   - 服务端校验 `instanceId` 与 `token` 后返回：`{ type: "auth.ok", bridgeConnected: true, principal: { kind, role, machineId, botId, botThreadId } }`（绑定模式须包含合法 `machineId`、`botId` 与 `botThreadId`）；失败返回 `4401` 并关闭连接。
2. **登记监听（`office.dispatch.watch`）**：
   - 请求参数：`{ workerThreadId, botThreadId?, botId?, taskId?, taskLabel?, sameTurn? }`（CLI 与 MCP 统一发送 `botThreadId`，由中心回传实际确认的 `botThreadId`）
   - 服务端校验授权并禁止 `workerThreadId === botThreadId` 自环，目标不适用时明确拒绝；通过后持久化到 `BotMailbox`。
3. **回执上报（`office.dispatch.report`）**：
   - 请求参数：`{ workerThreadId, status, summary, dedupeKey?, botThreadId?, taskId?, artifacts?, commits?, rollback? }`
   - 服务端按 `dedupeKey` 幂等去重，返回 `{ ok: true, accepted: true, duplicate: boolean, entryId }`；
   - `workbench-artifact-watcher` 仅在收到 `accepted: true` 或 `duplicate: true` 时移除本地记录。
4. **投递回主会话（`thread.queue.add`）**：
   - 服务端通过确定性 `entryId` 将 `[工作台异步回信]` 压入所属协调 BOT 当前活跃主会话队列。
5. **中心云端看门狗接线（`CloudTaskWatchdog`）**：
   - `src/remote/cloud-task-watchdog.ts` 本身是纯库类，**不会**自动读环境变量启动；需要由您的 Relay 显式实例化并管理生命周期：
   ```ts
   import { CloudTaskWatchdog } from "./src/remote/cloud-task-watchdog.js";

   const watchdog = new CloudTaskWatchdog({
     enabled: process.env.TASK_DECK_CLOUD_WATCHDOG !== "0",
     seedOnFirstBoot: process.env.TASK_DECK_CLOUD_WATCHDOG_SEED_FIRST_BOOT !== "0",
     storageFile: "/var/lib/workbench/cloud-task-watchdog-state.json",
     maxBotsPerTick: 3,
     listTasks: () => taskItems.list({ status: "all" }),
     resolveCanonicalBotThreadId: (item) => /* 仅按 BOT 主机映射至活跃主会话 */,
     isBotDeliverable: (botThreadId) => /* 检查目标节点在线且 ready */,
     isThreadRunning: (threadId) => /* 检查关联子线程是否运行中 */,
     getLastOwnerActivityAt: (botThreadId) => /* 规范小写键记录的人工发消息时间戳 */,
     deliverNotice: async (botThreadId, entryId, text) => { /* 调用 thread.queue.add */ },
   });
   watchdog.start();
   // 停机时调用 watchdog.close();
   ```

---

## 4. 云端看门狗与本机脚本保障对比（切勿混淆）

| 能力 | 云端 `CloudTaskWatchdog`（`src/remote/cloud-task-watchdog.ts`） | 本机 `extras/watchdog/task_watchdog.py` |
| :--- | :--- | :--- |
| 运行位置 | 中心 Relay（覆盖所有主机全部 BOT） | 单台协调机（仅监控该机 `ReleasePreparation/` 与可选 EGO 弹窗） |
| 消费 `ExternalWatchStore` | 否 | 否（消费方是 `workbench-artifact-watcher`） |
| 默认运行行为 | `enabled: true` 时每 5 分钟扫描并投递 | **默认 dry-run / `--precheck-only` 不发消息不写指纹**；只有显式传 `--notify` 且 `watch` + `report-done` 双步成功才记账 |
| 首启基线静默 | 支持（`seedOnFirstBoot` 落盘 `bootstrapped: true`） | 不适用（按文件 24h 窗口 + 指纹去重） |
| 人工热聊 5 分钟静音窗 | 支持（`getLastOwnerActivityAt`） | 无（依赖调用方或指纹去重） |
| 单轮 BOT 限流 | 支持（`maxBotsPerTick`，默认 3） | 无 |
| `EGO` 网页弹窗探针 | 无 | 支持（调用模板 `probe_ego_prompts.mjs`，需由 Python 替换变量后交给 `ego-browser`） |
| 目标 BOT 身份 | 由中心任务与 `resolveCanonicalBotThreadId` 解析 | 必须通过 `--bot-thread-id` 或 `WATCHDOG_BOT_THREAD_ID` 显式提供非占位 UUID |

---

## 5. 协作红线与安全约定

- **独立工作树开发**：修改代码优先在独立 `git worktree` 进行；清理脚本 `extras/scripts/cleanup-merged-worktrees.mjs` 需显式传 `--repo` 与 `--worktree-root`，仅清理已严格 `merge-base --is-ancestor` 合入 `main` 且干净的目录。
- **外部审核最多 2 轮上限**：第 1 轮一次性收敛所有 P0/P1 阻断，集中修完后第 2 轮仅复核闭环与新回归。
- **原子回执契约**：后台任务与发布单完成后必须先写 `.tmp` 再 `mv`，JSON 终态使用 `"status": "completed"`。
- **最小权限令牌**：绑定模式强制校验 `(machineId, botId, botThreadId)`；记忆写工具默认关闭（需显式设 `TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES=1`）。
