/**
 * Shared types, status metadata, sorting, and search helpers for BOT Task Items.
 * Must stay dependency-free of Node.js built-ins so browser bundles can import it directly.
 */

export const TASK_ITEM_ID_RE = /^item-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export const TASK_ITEM_STATUSES = [
  "planned",
  "in_progress",
  "waiting",
  "needs_you",
  "done",
  "cancelled",
] as const;

export type TaskItemStatus = (typeof TASK_ITEM_STATUSES)[number];
export type TaskItemSource = "bot_tool" | "auto_dispatch" | "user" | "backfill";
export type TaskItemThreadRole = "bot" | "worker" | "reference";
export type TaskItemUpdateKind = "created" | "status" | "comment" | "dispatch" | "report" | "user_action";
export type TaskItemActor = "bot" | "worker" | "system" | "user";

export const MAX_TASK_ITEMS = 2_000;
export const MAX_TASK_UPDATES_PER_ITEM = 30;
export const MAX_TASK_LINKED_THREADS = 24;
export const MAX_TASK_TITLE_CHARS = 120;
export const MAX_TASK_DESCRIPTION_CHARS = 1_000;
export const MAX_TASK_DONE_MEANS_CHARS = 600;
export const MAX_TASK_SUMMARY_CHARS = 600;
export const MAX_TASK_COMMENT_CHARS = 800;
export const MAX_TASK_NEEDS_YOU_QUESTION_CHARS = 400;
export const MAX_TASK_NEEDS_YOU_BUSINESS_IMPACT_CHARS = 400;
export const MAX_TASK_NEEDS_YOU_RISK_CHARS = 400;
export const MAX_TASK_NEEDS_YOU_ROLLBACK_CHARS = 400;
export const MAX_TASK_NEEDS_YOU_OPTIONS = 5;
export const MAX_TASK_OPTION_LABEL_CHARS = 60;
export const MAX_TASK_OPTION_REPLY_CHARS = 400;
export const MAX_TASK_ITEMS_FILE_BYTES = 8 * 1024 * 1024;

export interface TaskItemLinkedThread {
  threadId: string;
  role: TaskItemThreadRole;
  label?: string;
  machineId?: string;
  linkedAt: number;
}

export interface TaskItemDecisionOption {
  id: string;
  label: string;
  replyText?: string;
}

export interface TaskItemNeedsYou {
  question: string;
  businessImpact?: string;
  risk?: string;
  rollback?: string;
  options?: TaskItemDecisionOption[];
  askedAt: number;
}

export interface TaskItemUpdate {
  id: string;
  at: number;
  kind: TaskItemUpdateKind;
  actor: TaskItemActor;
  text: string;
  status?: TaskItemStatus;
  threadId?: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
}

export interface TaskItem {
  id: string;
  seq: number;
  title: string;
  description?: string;
  doneMeans?: string;
  summary?: string;
  status: TaskItemStatus;
  botThreadId?: string;
  botId?: string;
  botName?: string;
  machineId?: string;
  machineName?: string;
  projectId?: string;
  projectName?: string;
  projectColor?: string;
  linkedThreads: TaskItemLinkedThread[];
  needsYou?: TaskItemNeedsYou;
  updates: TaskItemUpdate[];
  source: TaskItemSource;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface TaskItemUpdatedEvent {
  op: "upsert" | "delete" | "sync";
  item?: TaskItem;
  taskId?: string;
  items?: TaskItem[];
  serverTime: number;
}

export const TASK_ITEM_STATUS_LABELS: Record<TaskItemStatus, string> = {
  needs_you: "待你拍板",
  in_progress: "进行中",
  waiting: "等待外部",
  planned: "待开始",
  done: "已完成",
  cancelled: "已取消",
};

export const TASK_ITEM_STATUS_PRIORITY: Record<TaskItemStatus, number> = {
  needs_you: 0,
  in_progress: 1,
  waiting: 2,
  planned: 3,
  done: 4,
  cancelled: 5,
};

export function isTaskItemId(value: unknown): value is string {
  return typeof value === "string" && TASK_ITEM_ID_RE.test(value.trim());
}

export function isTaskItemStatus(value: unknown): value is TaskItemStatus {
  return typeof value === "string" && (TASK_ITEM_STATUSES as readonly string[]).includes(value);
}

export function isClosedTaskItemStatus(status: TaskItemStatus): boolean {
  return status === "done" || status === "cancelled";
}

export function formatTaskItemSeq(seq: number): string {
  return `#${seq}`;
}

export function sortTaskItems(items: readonly TaskItem[]): TaskItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = TASK_ITEM_STATUS_PRIORITY[a.status] - TASK_ITEM_STATUS_PRIORITY[b.status];
    if (rankDiff !== 0) return rankDiff;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return b.seq - a.seq;
  });
}

export function matchesTaskItemBot(
  item: Pick<TaskItem, "botThreadId" | "botId" | "machineId">,
  selector: { botThreadId?: string | null | undefined; botId?: string | null | undefined; machineId?: string | null | undefined },
): boolean {
  // machineId can be the worker's machine. BOT UUIDs remain stable across
  // dispatches and handoffs. Only legacy items need a thread fallback.
  const targetBotId = selector.botId?.trim();
  if (targetBotId && item.botId) return item.botId === targetBotId;
  const targetThread = selector.botThreadId?.trim().toLowerCase();
  return Boolean(targetThread && item.botThreadId?.trim().toLowerCase() === targetThread);
}

export function matchesTaskItemQuery(item: TaskItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const seqNum = `#${item.seq}`;
  if (q === seqNum || q === String(item.seq)) return true;
  const parts: string[] = [
    seqNum,
    item.title,
    item.description ?? "",
    item.doneMeans ?? "",
    item.summary ?? "",
    item.botName ?? "",
    item.projectName ?? "",
    item.machineName ?? "",
    item.needsYou?.question ?? "",
    item.needsYou?.businessImpact ?? "",
    item.needsYou?.risk ?? "",
    item.needsYou?.rollback ?? "",
    TASK_ITEM_STATUS_LABELS[item.status],
    ...item.linkedThreads.map((t) => t.label ?? ""),
    ...item.updates.slice(-8).flatMap((u) => [
      u.text,
      ...(u.commits ?? []),
      u.rollback ?? "",
      ...(u.artifacts ?? []),
    ]),
  ];
  const hay = parts.join("\n").toLowerCase();
  return hay.includes(q);
}

export type BotTaskGroupKey = "needs_you" | "in_progress" | "waiting" | "done";

export const BOT_TASK_GROUP_LABELS: Record<BotTaskGroupKey, string> = {
  needs_you: "待你拍板",
  in_progress: "进行中",
  waiting: "等待外部",
  done: "已完成",
};

export function taskItemGroupKey(status: TaskItemStatus): BotTaskGroupKey {
  if (status === "needs_you") return "needs_you";
  if (status === "in_progress") return "in_progress";
  if (status === "waiting" || status === "planned") return "waiting";
  return "done";
}
