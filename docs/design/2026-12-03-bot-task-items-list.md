# 单 BOT 维度任务列表（Task Items）设计归档

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。  
> 文中涉及的前端界面、发布脚本、`fleet.ts`、`relay.ts` 属于上游主仓库 `codex-task-deck`。  
> 本归档已移除实机验收表、内部截图路径与真实节点/BOT 信息。

## 1. 产品边界

1. **按单 BOT 维度组织任务列表**：避免跨 BOT 混杂，在会话详情中提供实时搜索、状态筛选、新建与 `needs_you` 拍板分组（待你拍板 / 进行中 / 等待外部 / 已完成）。
2. **派单与回信自动联动**：
   - 派单（`office.dispatch.watch` / `workbench_create_thread` / `workbench_send_thread`）自动兜底建单或关联，返回 `{ taskId, taskSeq }`；
   - 回信（`office.dispatch.report` / `BotMailbox`）自动追加进展时间线与脱敏摘要，不盲目标记 `done`；
   - BOT 通过 MCP 工具（`workbench_task_list` / `workbench_task_create` / `workbench_task_update` / `workbench_task_comment`）维护任务生命周期；
   - 支持从历史子任务索引幂等回填并按晚到快照自动对账。

## 2. 数据与协议模型

- **共享模型**（本仓 `src/shared/task-items.ts`）：定义 6 态状态机（`planned` / `in_progress` / `waiting` / `needs_you` / `done` / `cancelled`）、排序、编号 `#seq` 与全文匹配规则。
- **中心持久化存储**（本仓 `src/remote/task-items.ts`）：`TaskItemStore` 以 `0o600` 原子写入 `task-items.json`，内置路径/凭据脱敏、60 秒防重、数量与字节上限（2000 条 / 30 条进展 / 8 MiB）。
- **协议动作**（本仓 `src/remote/protocol.ts`）：支持 `taskItems.list` / `create` / `update` / `comment` / `delete` 及派单/回信可选 `taskId` 透传。
- **MCP 工具**（本仓 `src/remote/workbench-dispatch-mcp.ts`）：向协调 BOT 暴露上述 4 个读写工具，并校验调用方归属权限。

## 3. 多节点对齐验证原则

- 在多节点发布时，按 `node-primary → node-worker-a → node-worker-b → node-worker-c` 顺序核验协议版本、产物 SHA-256、双通道在线状态与 `task-items.json` 持久化完整性；
- 使用合成测试数据覆盖桌面端与移动端视口，检查零横向溢出、零控制台报错与回滚清单校验。

## 4. 回滚原则

- 回滚代码与静态资源不影响中心 `STATE_DIRECTORY/task-items.json` 既有数据文件。
