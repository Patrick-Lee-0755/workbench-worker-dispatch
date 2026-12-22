# BOT 派完即停、异步邮箱回信、NO_REPLY 静默阀与 SOUL 增量同步设计

> 历史设计归档（仅供参考，当前接口与配置请以根目录 `README.md` 与 `ARCHITECTURE.md` 为准）。  
> 文中涉及的 `fleet.ts`、`managed-workbench.ts`、`bridge.ts`、`project-office.ts`、`web/*` 属于上游主仓库 `codex-task-deck`。  
> 本归档已移除所有实机部署记录与私有会话引用，仅保留通用架构设计。

## 1. 背景

在多项目并发协作下，协调型 BOT 若在主会话亲自排查或循环调用 `workbench_read_thread` 轮询，会导致主对话阻塞、浪费上下文且打断新提问；同时，子对话完工后缺少确定的合批回传与静默收口机制。

## 2. 核心设计

1. **Fire-and-Return 派单规范**：派单工具支持自动或显式传递 `notifyBotThreadId`，派发后立即返回，严禁轮询。
2. **异步邮箱 `BotMailbox`**（本仓 `src/remote/bot-mailbox.ts`）：
   - 2000ms 窗口内同 BOT 多条回执自动合批为 `[工作台异步回信]`；
   - 经目标会话现有 `thread.queue.add` 入队，不打断进行中的回合；
   - 支持 `workbench_report_done` 主动结构化摘要，以及宿主回合结束事件的脱敏 3 句话兜底摘要；
   - 支持离线退避补投，以及连续自动唤醒触顶熔断（用户发消息后清零）。
3. **前后端共享 `NO_REPLY` 静默阀**（本仓 `src/shared/bot-quiet.ts`）：
   - 仅当当前轮次确认为后台异步回信触发时，纯 `NO_REPLY` 输出才收起为静默状态条；
   - 用户亲自发送的提问轮次绝不静默吞没。
4. **Append-Only Prompt Cache 保护**（上游 `bot-context-delta.ts`）：
   - `SOUL.md` 未变化时追加 0 字节，变更时仅在当前轮次尾部追加增量块。

## 3. 风险与防护

- 摘要抽取剥离本机路径、URL 与过长日志；
- `office.dispatch.watch` 与 `office.dispatch.report` 严格校验字段并禁止 `workerThreadId === botThreadId` 自环投递；
- 所有定时器使用 `.unref()` 并在 `close()` 中清理。

## 4. 通用回滚原则

- 代码回退：按版本控制回滚对应提交；
- 中心服务与客户端：上线前备份旧产物与配置（`0o600`），保留独立回滚脚本与 SHA-256 校验清单；
- 持久化数据文件与代码产物分离，回滚代码时不覆盖既有业务数据。
