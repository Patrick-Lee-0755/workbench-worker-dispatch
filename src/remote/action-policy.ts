import type { RemoteAction } from "./protocol.js";

export type ActionLevel = "L1" | "L2" | "L3";

export type ActionScope =
  | "read"
  | "dispatch"
  | "task_items"
  | "schedule_control"
  | "owner_only";

export const BOT_ALLOWED_SCOPES = [
  "read",
  "dispatch",
  "task_items",
  "schedule_control",
] as const satisfies readonly Exclude<ActionScope, "owner_only">[];

export type BotActionScope = (typeof BOT_ALLOWED_SCOPES)[number];

export type AuditRequirement = "never" | "sensitive_read" | "always";

export interface ActionPolicyEntry {
  level: ActionLevel;
  scope: ActionScope;
  audit: AuditRequirement;
  description: string;
}

export type ActionPrincipal =
  | {
      kind: "owner";
      id: "owner";
      role: "owner";
    }
  | {
      kind: "bot";
      id: string;
      tokenId: string;
      label?: string;
      role: "bot" | "readonly_bot";
      scopes: readonly ActionScope[];
      machineId?: string;
      botId?: string;
      botThreadId?: string;
    };

export const OWNER_PRINCIPAL: ActionPrincipal = Object.freeze({
  kind: "owner",
  id: "owner",
  role: "owner",
});

/**
 * Exhaustive L1 / L2 / L3 action policy table covering every RemoteAction.
 * TypeScript guarantees every RemoteAction member is mapped here; runtime
 * authorization fails closed for any unknown action.
 */
export const ACTION_POLICY: Readonly<Record<RemoteAction, ActionPolicyEntry>> = Object.freeze({
  // L1 — Read-only queries & live view subscriptions
  "context.catalog": { level: "L1", scope: "read", audit: "never", description: "列出跨设备个人资料目录" },
  "context.search": { level: "L1", scope: "read", audit: "sensitive_read", description: "检索个人资料" },
  "context.read": { level: "L1", scope: "read", audit: "sensitive_read", description: "读取个人资料正文" },
  "tasks.list": { level: "L1", scope: "read", audit: "never", description: "列出工作台任务快照" },
  "account.usage": { level: "L1", scope: "read", audit: "never", description: "查询账号用量配额" },
  "workspace.catalog": { level: "L1", scope: "read", audit: "never", description: "列出已登记项目与模型目录" },
  "office.delivery": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "只读查看 BOT 关联仓库交付摘要" },
  "office.catalog": { level: "L1", scope: "read", audit: "never", description: "列出项目办公室 BOT 目录" },
  "office.directory": { level: "L1", scope: "read", audit: "never", description: "查询全机群 BOT 通讯录与项目地图" },
  "office.bot.cloudProfiles": { level: "L1", scope: "read", audit: "never", description: "查询中心云端 BOT 档案库" },
  "botMail.send": {level:"L2",scope:"dispatch",audit:"always",description:"发送独立 BOT 邮件"},
  "botMail.reply": {level:"L2",scope:"dispatch",audit:"always",description:"回复本人已读 BOT 邮件"},
  "botMail.inbox": {level:"L2",scope:"dispatch",audit:"always",description:"领取本人 BOT 邮件并标为已读"},
  "botMail.list": {level:"L3",scope:"owner_only",audit:"sensitive_read",description:"交互式浏览器查看邮箱状态"},
  "botMail.cancel": {level:"L3",scope:"owner_only",audit:"always",description:"交互式浏览器取消未读邮件"},
  "office.bot.ask": { level: "L1", scope: "read", audit: "always", description: "跨机向指定 BOT 发起一次性只读单跳咨询" },
  "office.read": { level: "L1", scope: "read", audit: "never", description: "读取项目办公室对话记录" },
  "office.progress": { level: "L1", scope: "read", audit: "never", description: "读取项目办公室处理进度" },
  "thread.read": { level: "L1", scope: "read", audit: "never", description: "读取对话消息历史" },
  "thread.watch": { level: "L1", scope: "read", audit: "never", description: "订阅或取消对话实时更新" },
  "thread.questions.read": { level: "L1", scope: "read", audit: "never", description: "读取对话待答问题" },
  "thread.model.read": { level: "L1", scope: "read", audit: "never", description: "读取对话当前模型配置" },
  "thread.image.read": { level: "L1", scope: "read", audit: "sensitive_read", description: "按不透明 ID 读取对话图片" },
  "thread.document.read": { level: "L1", scope: "read", audit: "sensitive_read", description: "按不透明 ID 读取项目文本文件" },
  "thread.queue.read": { level: "L1", scope: "read", audit: "never", description: "读取对话待发送队列" },
  "automations.list": { level: "L1", scope: "read", audit: "never", description: "列出云端定时任务" },
  "automations.runs": { level: "L1", scope: "read", audit: "never", description: "查询定时任务运行历史" },
  "taskItems.list": { level: "L1", scope: "read", audit: "never", description: "列出 BOT 任务追踪条目" },
  "knowledge.search": { level: "L1", scope: "read", audit: "never", description: "检索中心任务结论、提交与回滚摘要" },
  "archive.search": { level: "L1", scope: "read", audit: "never", description: "只读检索历史冷归档结论与脱敏审计记录" },
  "archive.stats": { level: "L1", scope: "read", audit: "never", description: "查询历史冷归档统计信息与后端状态" },
  "fleet.health": { level: "L1", scope: "read", audit: "never", description: "查询多设备健康状态" },

  // L2 — Controlled BOT write operations (dispatch, task items, schedule toggle)
  "office.worker.read": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "读取对应BOT的Worker优先级" },
  "office.worker.save": { level: "L3", scope: "owner_only", audit: "always", description: "保存对应BOT的Worker优先级" },
  "system.worker.read": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "读取全局Worker设置" },
  "system.worker.save": { level: "L3", scope: "owner_only", audit: "always", description: "保存全局Worker优先级" },
  "worker.create": { level: "L2", scope: "dispatch", audit: "always", description: "按全局优先级创建Worker" },
  "thread.create": { level: "L2", scope: "dispatch", audit: "always", description: "在已登记项目中创建新对话" },
  "thread.provider.read": { level: "L1", scope: "read", audit: "never", description: "只读获取原通道及当前合法默认通道" },
  "thread.provider.switch": { level: "L3", scope: "owner_only", audit: "always", description: "明确确认后在同机当前默认通道带历史接续为新对话" },
  "thread.fork": { level: "L2", scope: "dispatch", audit: "always", description: "从指定回合分支新对话" },
  "thread.model.set": { level: "L2", scope: "dispatch", audit: "always", description: "设置对话下轮模型与速度档位" },
  "thread.file.upload": { level: "L2", scope: "dispatch", audit: "always", description: "上传受限对话附件分块" },
  "thread.send": { level: "L2", scope: "dispatch", audit: "always", description: "向对话发送指令或消息" },
  "thread.queue.add": { level: "L2", scope: "dispatch", audit: "always", description: "向对话排队队列追加消息" },
  "thread.queue.change": { level: "L2", scope: "dispatch", audit: "always", description: "变更对话排队队列（移除/清空/立即发送）" },
  "thread.interrupt": { level: "L2", scope: "dispatch", audit: "always", description: "中断对话当前执行回合" },
  "office.dispatch": { level: "L2", scope: "dispatch", audit: "always", description: "由项目办公室派发执行任务" },
  "botSubtask.unbind": { level: "L2", scope: "dispatch", audit: "always", description: "解除子对话归属" },
  "office.dispatch.watch": { level: "L2", scope: "dispatch", audit: "always", description: "登记子对话完成异步回信" },
  "office.dispatch.report": { level: "L2", scope: "dispatch", audit: "always", description: "提交子对话完成结构化报告" },
  "taskItems.create": { level: "L2", scope: "task_items", audit: "always", description: "创建结构化任务条目" },
  "taskItems.update": { level: "L2", scope: "task_items", audit: "always", description: "更新任务条目状态与结论" },
  "taskItems.comment": { level: "L2", scope: "task_items", audit: "always", description: "向任务条目追加进展备注" },
  "automations.toggle": { level: "L2", scope: "schedule_control", audit: "always", description: "暂停或恢复指定云端定时任务" },

  // L3 — Owner-only high-risk / destructive / administrative actions
  "bossDirectives.get": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "读取全局老板指示和历史" },
  "bossDirectives.previewForBot": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "只读预览当前 BOT 的生效指示" },
  "bossDirectives.save": { level: "L3", scope: "owner_only", audit: "always", description: "保存全局老板指示" },
  "bossDirectives.rollback": { level: "L3", scope: "owner_only", audit: "always", description: "回滚全局老板指示" },
  "thread.archive": { level: "L3", scope: "owner_only", audit: "always", description: "归档对话" },
  "thread.questions.answer": { level: "L3", scope: "owner_only", audit: "always", description: "代用户回答阻塞确认问题" },
  "workspace.project.browse": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "浏览宿主机项目目录树" },
  "workspace.project.select": { level: "L3", scope: "owner_only", audit: "always", description: "将宿主机目录注册为项目" },
  "office.bot.save": { level: "L3", scope: "owner_only", audit: "always", description: "创建或修改 BOT 档案" },
  "office.bot.delete": { level: "L3", scope: "owner_only", audit: "always", description: "删除 BOT 档案" },
  "office.bot.handoff": { level: "L3", scope: "owner_only", audit: "always", description: "跨机一键接力 BOT 到目标在线电脑" },
  "office.new": { level: "L3", scope: "owner_only", audit: "always", description: "为项目办公室 BOT 新建空白对话" },
  "office.open": { level: "L3", scope: "owner_only", audit: "always", description: "打开项目办公室主对话" },
  "office.chat": { level: "L3", scope: "owner_only", audit: "always", description: "以老板身份向项目办公室发送对话" },
  "office.file.save": { level: "L3", scope: "owner_only", audit: "always", description: "修改 BOT 核心设定文档" },
  "office.memory.read": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "读取当前 BOT 记忆管理视图与整理预览" },
  "office.memory.manage": { level: "L3", scope: "owner_only", audit: "always", description: "真实用户确认、纠正、停用、删除、撤销或整理当前 BOT 记忆" },
  "automations.save": { level: "L3", scope: "owner_only", audit: "always", description: "创建或修改云端定时任务定义" },
  "automations.delete": { level: "L3", scope: "owner_only", audit: "always", description: "删除云端定时任务" },
  "automations.run": { level: "L3", scope: "owner_only", audit: "always", description: "立即触发云端定时任务" },
  "automations.cancel": { level: "L3", scope: "owner_only", audit: "always", description: "停止正在运行的云端定时任务或流水线" },
  "taskItems.delete": { level: "L3", scope: "owner_only", audit: "always", description: "删除任务条目" },
  "botTokens.list": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "列出独立 BOT 令牌元数据" },
  "botTokens.issue": { level: "L3", scope: "owner_only", audit: "always", description: "签发独立 BOT 令牌" },
  "botTokens.revoke": { level: "L3", scope: "owner_only", audit: "always", description: "吊销独立 BOT 令牌" },
  "fleet.node.invite": { level: "L3", scope: "owner_only", audit: "always", description: "签发新电脑一次性入网邀请码" },
  "fleet.node.list": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "列出集群设备与入网邀请状态" },
  "fleet.node.revoke": { level: "L3", scope: "owner_only", audit: "always", description: "吊销动态接入设备及其令牌" },
  "audit.list": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "查询脱敏安全审计日志" },
  "notifications.status": { level: "L3", scope: "owner_only", audit: "sensitive_read", description: "查询待拍板通知通道状态" },
  "notifications.test": { level: "L3", scope: "owner_only", audit: "always", description: "发送待拍板测试通知" },
});

export interface ActionAuthorizationResult {
  allowed: boolean;
  status: 200 | 403;
  code?:
    | "FORBIDDEN_OWNER_ONLY"
    | "FORBIDDEN_INSUFFICIENT_SCOPE"
    | "FORBIDDEN_UNKNOWN_ACTION";
  level?: ActionLevel;
  requiredScope?: ActionScope;
  reason?: string;
}

export function getActionPolicy(action: string): ActionPolicyEntry | undefined {
  if (typeof action !== "string" || !Object.hasOwn(ACTION_POLICY, action)) {
    return undefined;
  }
  return ACTION_POLICY[action as RemoteAction];
}

export function shouldAuditAction(action: string, allowed: boolean): boolean {
  if (!allowed) return true;
  const policy = getActionPolicy(action);
  if (!policy) return true;
  return policy.audit !== "never";
}

export function authorizeAction(
  principal: ActionPrincipal | null | undefined,
  action: string,
): ActionAuthorizationResult {
  const policy = getActionPolicy(action);
  if (!policy) {
    return {
      allowed: false,
      status: 403,
      code: "FORBIDDEN_UNKNOWN_ACTION",
      reason: `403 权限拒绝：未登记或未授权的动作 ${String(action)}。`,
    };
  }

  if (!principal) {
    return {
      allowed: false,
      status: 403,
      code: "FORBIDDEN_INSUFFICIENT_SCOPE",
      level: policy.level,
      requiredScope: policy.scope,
      reason: `403 权限拒绝：未通过身份认证，禁止执行 ${action}。`,
    };
  }

  if (principal.kind === "owner" && principal.role === "owner") {
    return {
      allowed: true,
      status: 200,
      level: policy.level,
      requiredScope: policy.scope,
    };
  }

  // Hard technical barrier: non-owner principals can NEVER invoke L3 / owner_only
  // actions, even if scopes were tampered with.
  if (policy.level === "L3" || policy.scope === "owner_only") {
    return {
      allowed: false,
      status: 403,
      code: "FORBIDDEN_OWNER_ONLY",
      level: policy.level,
      requiredScope: policy.scope,
      reason: `403 权限拒绝：动作 ${action} 属于高危管理操作（仅限工作台所有者），当前 BOT 令牌无权执行。`,
    };
  }

  if (principal.role === "readonly_bot" && policy.level !== "L1") {
    return {
      allowed: false,
      status: 403,
      code: "FORBIDDEN_INSUFFICIENT_SCOPE",
      level: policy.level,
      requiredScope: policy.scope,
      reason: `403 权限拒绝：只读 BOT 令牌仅允许 L1 只读查询，禁止执行 ${action}。`,
    };
  }

  if (principal.kind !== "bot" || !Array.isArray(principal.scopes) || !principal.scopes.includes(policy.scope)) {
    return {
      allowed: false,
      status: 403,
      code: "FORBIDDEN_INSUFFICIENT_SCOPE",
      level: policy.level,
      requiredScope: policy.scope,
      reason: `403 权限拒绝：当前 BOT 令牌缺少 ${policy.scope} 权限，禁止执行 ${action}。`,
    };
  }

  return {
    allowed: true,
    status: 200,
    level: policy.level,
    requiredScope: policy.scope,
  };
}
