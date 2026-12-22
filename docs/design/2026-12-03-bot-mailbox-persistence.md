# BotMailbox 持久化与异步回信状态机加固

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。

- **日期**：2026-12-03
- **工作分支**：`investigate-mailbox-persistence`（基于最新主线 `workbench/project-office` `832ad19` 快进合并，与 `TaskItemStore` / `center-floating-controls` 零冲突、零回退）
- **发布状态**：仅完成代码实施、全量自动化校验与分支提交；按要求暂缓 `fleet:release*` 线上发版，待统一错峰合版发布。

---

## 1. 背景、目标与非目标

### 背景
此前 `BotMailbox` 仅保存在中心 Relay 内存中，一旦 Relay 升级重启或 Mac Bridge 短暂断连：
- 正在等待子对话完工的 `watches` 与尚未发出（或尚在 2 秒合并窗口内）的回信全部丢失；
- 停机窗口期内已经完成的子对话因错过 `inProgress -> completed` 状态跃迁与 `thread.turn.completed` 事件而永远无法补发回信；
- 投递失败缺少指数退避与固定 `entryId` 端到端去重，`office.dispatch` 与无 watch 的 `reportDone` 链路存在回信盲区，同线程排队多轮也会互相覆盖。

### 目标
1. 将 `BotMailbox` 持久化至中心 Relay `STATE_DIRECTORY/bot-mailbox.json`（默认对应 `/var/lib/codex-task-deck-remote/bot-mailbox.json`，支持 `TASK_DECK_REMOTE_BOT_MAILBOX_FILE` 覆写），采用 `0700` 目录 + `0600` 临时文件原子 `rename` 写盘。
2. 串联 `sanitizeSummaryText` + `sanitizeCachedText` 在落盘和输出前脱敏本机路径与凭据，严格执行有界存储（`watches <= 256`、`outbox <= 128`、`delivered <= 512`、`maxFileBytes <= 1 MiB`）。
3. 全面加固状态机：启动同步恢复、指数退避重试（5s → 15s → 30s → 60s → 5m）、重启窗口期终态自动补发与 7 天 `delivered` 幂等去重、`deliverFallback` 两阶段落盘与优雅停机 `flushMailbox()`、端到端固定 `entryId` 透传、`reportDone` 查 `botSubtasks` 兜底、`office.dispatch` 自动补齐 `watch`、同线程多轮 `pendingRounds` 支持，以及 `workbench-dispatch-mcp.ts` 短暂闪断自动重试 1 次。
4. 顺手排查「重启后每轮夹带一条无关的 server restart 提醒」是否出自本仓库。

### 非目标
- 本次不执行任何 `fleet:release*` 线上发布，也不修改 `workbench/project-office` 分支，避免并发重启线上 Relay 影响正在运行的任务。
- 不修改现有 `REMOTE_PROTOCOL_VERSION`、不持久化完整对话正文或本机路径。

---

## 2. 实际代码改动

- ``src/remote/bot-mailbox.ts``
  - 新增 `version: 1` 持久化 Schema：`watches[]`（含 `watchId`、`workerThreadId`、`botThreadId`、`taskLabel`、`taskId`/`taskSeq`/`taskTitle`、`createdAt`、`expiresAt`、`sawInProgress`、`baselineUpdatedAtSec`、`pendingRounds`、`consumedRounds`）、`outbox[]`（固定 UUID `deliveryId`、24h 有效期、`attempts`、`nextAttemptAt`、脱敏 `lastError`）、`delivered[]`（7 天幂等去重表，含 `dedupKey`、`deliveryId`、`watchId`、`watchRound`、`workerUpdatedAtSec`）、`autoWakes`。
  - 落盘前串联 `sanitizeSummaryText` + `sanitizeCachedText` 脱敏本机路径与凭据，并做 `<= 1 MiB` 字节上限渐进裁剪；采用 `0700` 目录 + `0600` 临时文件原子 `rename` 写盘。
  - 构造时同步恢复并执行崩溃窗口期单/多轮对账；启动轻量动态指数退避重试定时器（`5s -> 15s -> 30s -> 60s -> 5m`），机器重连或快照上线立即触发 `flushOutbox`。
  - `onSnapshot` 在原 `prevStatus === "inProgress" || watch.sawInProgress` 外新增重启窗口期终态补发判定（`TERMINAL_STATUSES.has(status) && taskUpdatedAtSec > watch.baselineUpdatedAtSec && taskUpdatedAtSec >= Math.floor(watch.createdAt / 1000)`），并经 `outbox` 与 7 天 `delivered` 表幂等防重。
  - `deliverFallback` 改为两阶段落盘：先读最后回复 → 写入 `outbox` 并 `await persistNow()` → 再扣减/移除 `watch`（配合 `inFlightFallbacks` 防重入）；新增 `flushForShutdown()` 在停机前将所有 2s `coalesceBuckets` 转为持久化 `outbox` 并原子落盘。
  - 支持同线程多轮排队（`pendingRounds` / `consumedRounds` / `watchRound`），并通过 `enqueueBotNotice(botThreadId, text, entryId)` 透传固定 `deliveryId`。
- ``src/remote/fleet.ts``
  - `enqueueBotNotice` 将 `entryId` 直接透传至 `thread.queue.add`，命中 Mac 端 `SendQueue.seen` 端到端幂等去重。
  - `thread.turn.completed` 透传 `turnId` 至 `mailbox.onWorkerTurnCompleted`；`office.dispatch.watch` 透传 `baselineUpdatedAtSec`。
  - `office.dispatch.report` 在缺少显式 `botThreadId` 和活跃 `watch` 时，兜底查询 `this.botSubtasks.get(workerThreadId)` 补齐目标 BOT 与标签。
  - `office.dispatch` 自动补齐 `this.mailbox.watch(...)` 登记。
  - 新增 `fleet.flushMailbox()` 供 Relay 优雅停机调用。
- ``src/remote/relay.ts``
  - `RelayConfig` 新增 `botMailboxFile`，`loadConfig()` 支持 `TASK_DECK_REMOTE_BOT_MAILBOX_FILE` 覆写并默认推导至 `STATE_DIRECTORY/bot-mailbox.json`（systemd 下即 `/var/lib/codex-task-deck-remote/bot-mailbox.json`）。
  - `relay.close()` 在关闭连接前执行 `await fleet?.flushMailbox()`。
- ``src/remote/workbench-dispatch-mcp.ts``
  - `registerDispatchWatch` 在非参数校验类的短暂连接闪断异常时，短暂退避 150ms 后自动重试 1 次。
- ``dist/remote/relay.mjs``、``dist/workbench-dispatch-mcp.mjs``
  - 同步通过 `npm run build` 重新生成受控运行产物。

---

## 3. 「重启后每轮夹带无关 server restart 提醒」排查结论

对本仓库全量 `src/` 与 `skills/` 进行了不区分大小写的关键词检索（`server restart`、`restart`、`重启`、`提醒`、`提示` 及全部 prompt 拼接入口）：
1. **本仓库不存在向 BOT 或执行器注入 `server restart` 提醒的代码**：全仓无任何 `"server restart"` 文案或重启提示注入逻辑。
2. **已核对仓库内全部 4 处向模型注入/拼接上下文的机制，均不会在重启后每轮重复刷屏**：
   - `BotSoulDeltaTracker`（`src/remote/bot-context-delta.ts`）：持久化 `{ soulHash, policyVersion }` 至 `bot-context-baselines.json`（Bridge 与 Managed 各自独立目录、`0600` 原子写），仅在策略升级或 `SOUL.md` 哈希实际变更时尾部注入 1 次 `[BOT 规则与 SOUL 更新]` / `[SOUL 更新]`，重启后基线保留，不会重复注入。
   - `ANTIGRAVITY_COMMENTARY_GUIDANCE`（`src/remote/managed-workbench.ts`）：由持久化的 `turn.commentaryGuided` 门控，每个 Antigravity `nativeId` 仅注入 1 次。
   - `src/remote/automations.ts`（`"服务重启导致该轮状态中断..."`）与 `src/remote/managed-store.ts`（`"连接曾中断，执行结果待核对..."`）：仅写入运行记录的 `error` 字段供 UI 展示，`managedContextChunks` 不会把 `error` 拼入后续 prompt。
   - `BotMailbox`（本次加固）：通过 7 天 `delivered` 去重表与固定 `entryId` 保证 Relay 重启不会重复投递历史异步回信。
3. **结论**：若线上对话在重启后出现每轮夹带 `server restart` 提醒，其来源并非 `codex-task-deck` 仓库代码，而是上游执行器 CLI / 语言服务或外部运行宿主自身的会话恢复提示，无需也不应在本仓库添加硬编码过滤。

---

## 4. 自动化测试与全量校验结果

新增测试覆盖（全部通过）：
- ``tests/bot-mailbox.test.ts``（14/14）：
  - `0700`/`0600` 权限、路径与凭据双层脱敏（`/Users/...`、`Bearer`、`sk-...`、`TASK_DECK_REMOTE_ACCESS_TOKEN`）及重启恢复；
  - 停机窗口内完成补发（`updatedAt > baselineUpdatedAtSec && >= createdAtSec`）与重启后 7 天幂等防重（不重复轰炸，但新一轮正常送达）；
  - `5s -> 15s -> 30s -> 60s -> 5m` 指数退避重试、脱敏 `lastError` 与固定 `entryId` 全程透传；
  - 2s 合并桶 `flushForShutdown` 落盘与两阶段崩溃残留 `watch` 自动对账；
  - 同线程多轮排队 `pendingRounds` 逐轮精确回执与重复 `turnId` 去重；
  - `Fleet` 内 `reportDone` 兜底查 `botSubtasks`、`office.dispatch` 自动补齐 `watch`、重试固定 `entryId` 透传。
- ``tests/remote-fleet.test.ts``（9/9）：
  - 真实 WebSocket `startRelay` 跨 3 次连续重启端到端测试：验证优雅停机将 2s 合并桶落盘并固定 `entryId` 送达、停机窗口内完成任务自动补发、第 3 次重启零重复轰炸。
- ``tests/workbench-dispatch-mcp.test.ts``（9/9）：
  - `registerDispatchWatch` 遇到连接中断异常自动重试 1 次并成功登记。

全量校验命令及结果：
- `npm run check`（`tsc --noEmit`）：通过（0 error）。
- `TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) npm test -- --maxWorkers=2`：**94/94 测试文件、622/622 用例全部通过**。
- `npm run build`：通过（`Built plugin and companion runtime assets.`）。

---

## 5. 未验证项与回滚方案

- **未验证项**：按排期要求暂未执行线上 `fleet:release*` 发版与公网中心真实 systemd `bot-mailbox.json` 验收，待后续统一错峰合入 `workbench/project-office` 并发布后补充公网验收。
- **回滚方案**：若合并发布后出现异常，直接回退本分支提交或使用 `npm run fleet:rollback -- --latest` 回滚；中心落盘文件 `/var/lib/codex-task-deck-remote/bot-mailbox.json` 可独立删除或保留，不影响 `task-items.json` 与 `bot-subtasks.json`。
