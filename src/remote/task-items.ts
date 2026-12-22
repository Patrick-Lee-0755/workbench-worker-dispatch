import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { officeBotId } from "../shared/project-office.js";
import {
  MAX_TASK_COMMENT_CHARS,
  MAX_TASK_DESCRIPTION_CHARS,
  MAX_TASK_DONE_MEANS_CHARS,
  MAX_TASK_ITEMS,
  MAX_TASK_ITEMS_FILE_BYTES,
  MAX_TASK_LINKED_THREADS,
  MAX_TASK_NEEDS_YOU_BUSINESS_IMPACT_CHARS,
  MAX_TASK_NEEDS_YOU_OPTIONS,
  MAX_TASK_NEEDS_YOU_QUESTION_CHARS,
  MAX_TASK_NEEDS_YOU_RISK_CHARS,
  MAX_TASK_NEEDS_YOU_ROLLBACK_CHARS,
  MAX_TASK_OPTION_LABEL_CHARS,
  MAX_TASK_OPTION_REPLY_CHARS,
  MAX_TASK_SUMMARY_CHARS,
  MAX_TASK_TITLE_CHARS,
  MAX_TASK_UPDATES_PER_ITEM,
  isClosedTaskItemStatus,
  isTaskItemId,
  isTaskItemStatus,
  matchesTaskItemBot,
  matchesTaskItemQuery,
  sortTaskItems,
  type TaskItem,
  type TaskItemActor,
  type TaskItemDecisionOption,
  type TaskItemLinkedThread,
  type TaskItemNeedsYou,
  type TaskItemSource,
  type TaskItemStatus,
  type TaskItemThreadRole,
  type TaskItemUpdate,
  type TaskItemUpdatedEvent,
} from "../shared/task-items.js";
import { extractThreeSentenceSummary } from "./bot-mailbox.js";
import { redactSensitiveUrls, type BotSubtaskBinding } from "./bot-subtasks.js";
import { isInstanceId, isRecord, isThreadId } from "./protocol.js";
import { sanitizeCachedText } from "./thread-snapshot-cache.js";

const DEFAULT_PERSIST_DELAY_MS = 400;
const DEDUP_WINDOW_MS = 60_000;
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u;
const PROJECT_COLOR_RE = /^#[0-9a-f]{3,8}$/iu;

export interface TaskItemStoreOptions {
  storageFile?: string | null;
  maxItems?: number;
  persistDelayMs?: number;
  now?: () => number;
  onChange?: (event: TaskItemUpdatedEvent) => void;
}

export interface TaskItemNeedsYouInput {
  question: string;
  businessImpact?: string;
  risk?: string;
  rollback?: string;
  options?: Array<{ id?: string; label: string; replyText?: string }>;
}

export interface TaskItemCreateInput {
  title: string;
  description?: string;
  doneMeans?: string;
  summary?: string;
  status?: TaskItemStatus;
  botThreadId?: string;
  botId?: string;
  botName?: string;
  machineId?: string;
  machineName?: string;
  projectId?: string;
  projectName?: string;
  projectColor?: string;
  linkedThreads?: Array<{ threadId: string; role?: TaskItemThreadRole; label?: string; machineId?: string; linkedAt?: number }>;
  needsYou?: TaskItemNeedsYouInput;
  source?: TaskItemSource;
  actor?: TaskItemActor;
  createdAt?: number;
  updatedAt?: number;
  deduplicate?: boolean;
}

export interface TaskItemUpdateInput {
  taskId: string;
  status?: TaskItemStatus;
  title?: string;
  description?: string | null;
  doneMeans?: string | null;
  summary?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectColor?: string | null;
  machineId?: string | null;
  machineName?: string | null;
  needsYou?: TaskItemNeedsYouInput | null;
  linkThread?: { threadId: string; role?: TaskItemThreadRole; label?: string; machineId?: string };
  unlinkThreadId?: string;
  comment?: string;
  actor?: TaskItemActor;
}

export interface TaskItemListFilter {
  botThreadId?: string;
  botId?: string;
  machineId?: string;
  status?: TaskItemStatus | "all" | "active" | "closed";
  query?: string;
  projectName?: string;
  limit?: number;
}

export interface DispatchEnsureInput {
  taskId?: string;
  workerThreadId: string;
  botThreadId: string;
  botId?: string;
  botName?: string;
  botMachineId?: string;
  machineId?: string;
  machineName?: string;
  projectId?: string;
  projectName?: string;
  projectColor?: string;
  label?: string;
  threadTitle?: string;
}

export interface WorkerReportRecordInput {
  terminal?: boolean;
  upgrade?: boolean;
  taskId?: string;
  workerThreadId: string;
  botThreadId?: string;
  status: "completed" | "failed" | "blocked" | "needs_you" | "interrupted";
  summary: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  reportedBy: "worker_tool" | "host_turn_completed" | "host_snapshot";
}

export interface BackfillSubtaskInput {
  binding: BotSubtaskBinding;
  threadTitle?: string;
  threadStatus?: string;
  waitingOnUser?: boolean;
  projectName?: string;
  projectColor?: string;
  machineId?: string;
  machineName?: string;
  updatedAtSec?: number;
  lastReplyText?: string | null;
}

interface PersistedTaskItemsPayload {
  version: 1;
  savedAt: number;
  nextSeq: number;
  items: TaskItem[];
}

/**
 * Scrub secrets, local host filesystem paths, and code blocks before persisting task metadata on Relay.
 */
export function sanitizeTaskText(raw: string, maxChars: number, preserveNewlines = false): string {
  if (typeof raw !== "string") return "";
  let cleaned = sanitizeCachedText(redactSensitiveUrls(raw), Math.max(maxChars * 2, 1024))
    .replace(/```[\s\S]*?```/gu, "（已略去代码块）")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/(?:^|\s)~\/[^\s,;)\]"'<>]+/gu, " [本地路径]")
    .replace(/\b[A-Za-z]:\\[^\s,;)\]"'<>]+/gu, "[本地路径]")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/gu, " ");
  if (preserveNewlines) {
    cleaned = cleaned
      .replace(/\r\n/gu, "\n")
      .replace(/[ \t]+/gu, " ")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
  } else {
    cleaned = cleaned.replace(/\s+/gu, " ").trim();
  }
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(8, maxChars - 1)).trimEnd()}…`;
}

function normalizeThreadId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return isThreadId(trimmed) ? trimmed : undefined;
}

function normalizeBotId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return officeBotId.test(trimmed) ? trimmed : undefined;
}

function normalizeMachineId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isInstanceId(trimmed) ? trimmed : undefined;
}

function normalizeProjectId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return PROJECT_ID_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeProjectColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return PROJECT_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeSource(value: unknown): TaskItemSource {
  if (value === "bot_tool" || value === "auto_dispatch" || value === "user" || value === "backfill") {
    return value;
  }
  return "bot_tool";
}

function normalizeThreadRole(value: unknown): TaskItemThreadRole {
  if (value === "bot" || value === "worker" || value === "reference") return value;
  return "worker";
}

function normalizeActor(value: unknown, fallback: TaskItemActor = "system"): TaskItemActor {
  if (value === "bot" || value === "worker" || value === "system" || value === "user") return value;
  return fallback;
}

function normalizeNeedsYou(
  input: (TaskItemNeedsYouInput & { askedAt?: number }) | undefined | null,
  now: number,
): TaskItemNeedsYou | undefined {
  if (!input || typeof input !== "object") return undefined;
  const question = sanitizeTaskText(input.question, MAX_TASK_NEEDS_YOU_QUESTION_CHARS);
  if (!question) return undefined;
  const businessImpact = typeof input.businessImpact === "string"
    ? sanitizeTaskText(input.businessImpact, MAX_TASK_NEEDS_YOU_BUSINESS_IMPACT_CHARS)
    : undefined;
  const risk = typeof input.risk === "string"
    ? sanitizeTaskText(input.risk, MAX_TASK_NEEDS_YOU_RISK_CHARS)
    : undefined;
  const rollback = typeof input.rollback === "string"
    ? sanitizeTaskText(input.rollback, MAX_TASK_NEEDS_YOU_ROLLBACK_CHARS)
    : undefined;
  const options: TaskItemDecisionOption[] = [];
  if (Array.isArray(input.options)) {
    for (let i = 0; i < input.options.length && options.length < MAX_TASK_NEEDS_YOU_OPTIONS; i += 1) {
      const opt = input.options[i];
      if (!opt || typeof opt !== "object" || typeof opt.label !== "string") continue;
      const label = sanitizeTaskText(opt.label, MAX_TASK_OPTION_LABEL_CHARS);
      if (!label) continue;
      const rawId = typeof opt.id === "string" && /^[a-zA-Z0-9_-]{1,32}$/u.test(opt.id.trim())
        ? opt.id.trim()
        : `opt-${options.length + 1}`;
      const replyText = typeof opt.replyText === "string"
        ? sanitizeTaskText(opt.replyText, MAX_TASK_OPTION_REPLY_CHARS)
        : undefined;
      options.push({ id: rawId, label, ...(replyText ? { replyText } : {}) });
    }
  }
  const askedAt = typeof input.askedAt === "number" && Number.isFinite(input.askedAt) && input.askedAt > 0
    ? Math.trunc(input.askedAt)
    : now;
  return {
    question,
    ...(businessImpact ? { businessImpact } : {}),
    ...(risk ? { risk } : {}),
    ...(rollback ? { rollback } : {}),
    ...(options.length ? { options } : {}),
    askedAt,
  };
}

function normalizeLinkedThreads(
  entries: ReadonlyArray<{ threadId?: unknown; role?: unknown; label?: unknown; machineId?: unknown; linkedAt?: unknown }> | undefined,
  fallbackNow: number,
): TaskItemLinkedThread[] {
  if (!Array.isArray(entries)) return [];
  const byId = new Map<string, TaskItemLinkedThread>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const threadId = normalizeThreadId(raw.threadId);
    if (!threadId) continue;
    const role = normalizeThreadRole(raw.role);
    const label = typeof raw.label === "string" ? sanitizeTaskText(raw.label, MAX_TASK_TITLE_CHARS) : undefined;
    const machineId = normalizeMachineId(raw.machineId);
    const linkedAt = typeof raw.linkedAt === "number" && Number.isFinite(raw.linkedAt) && raw.linkedAt > 0
      ? Math.trunc(raw.linkedAt)
      : fallbackNow;
    const existing = byId.get(threadId);
    if (!existing) {
      byId.set(threadId, {
        threadId,
        role,
        ...(label ? { label } : {}),
        ...(machineId ? { machineId } : {}),
        linkedAt,
      });
    } else {
      byId.set(threadId, {
        threadId,
        role: existing.role === "bot" ? "bot" : role,
        ...(label || existing.label ? { label: label ?? existing.label } : {}),
        ...(machineId || existing.machineId ? { machineId: machineId ?? existing.machineId } : {}),
        linkedAt: Math.min(existing.linkedAt, linkedAt),
      });
    }
    if (byId.size >= MAX_TASK_LINKED_THREADS) break;
  }
  return [...byId.values()];
}

function sanitizeStructuredList(values: unknown, maxItems: number, maxItemChars: number): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const clean = sanitizeTaskText(raw, maxItemChars);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out.length ? out : undefined;
}

function composeBoundedWithStructuredSuffix(
  prefix: string,
  suffix: string,
  separator: string,
  maxChars: number,
): string {
  if (!suffix) {
    return prefix.length <= maxChars ? prefix : `${prefix.slice(0, Math.max(8, maxChars - 1)).trimEnd()}…`;
  }
  if (!prefix) {
    return suffix.length <= maxChars ? suffix : `${suffix.slice(0, Math.max(8, maxChars - 1)).trimEnd()}…`;
  }
  const combined = `${prefix}${separator}${suffix}`;
  if (combined.length <= maxChars) return combined;
  const suffixCap = Math.min(suffix.length, Math.max(120, maxChars - 80 - separator.length));
  const boundedSuffix = suffix.length <= suffixCap
    ? suffix
    : `${suffix.slice(0, Math.max(16, suffixCap - 1)).trimEnd()}…`;
  const prefixCap = Math.max(16, maxChars - boundedSuffix.length - separator.length);
  const boundedPrefix = prefix.length <= prefixCap
    ? prefix
    : `${prefix.slice(0, Math.max(8, prefixCap - 1)).trimEnd()}…`;
  return `${boundedPrefix}${separator}${boundedSuffix}`;
}

function normalizeUpdates(entries: unknown, fallbackNow: number): TaskItemUpdate[] {
  if (!Array.isArray(entries)) return [];
  const out: TaskItemUpdate[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const text = typeof raw.text === "string" ? sanitizeTaskText(raw.text, MAX_TASK_COMMENT_CHARS, true) : "";
    if (!text) continue;
    const id = typeof raw.id === "string" && raw.id.trim().length > 0 && raw.id.length <= 64
      ? raw.id.trim()
      : `upd-${randomUUID()}`;
    const at = typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at > 0
      ? Math.trunc(raw.at)
      : fallbackNow;
    const kind = raw.kind === "created" || raw.kind === "status" || raw.kind === "comment" || raw.kind === "dispatch" || raw.kind === "report" || raw.kind === "user_action"
      ? raw.kind
      : "comment";
    const actor = normalizeActor(raw.actor, "system");
    const status = isTaskItemStatus(raw.status) ? raw.status : undefined;
    const threadId = normalizeThreadId(raw.threadId);
    const commits = sanitizeStructuredList(raw.commits, 20, 160);
    const rollback = typeof raw.rollback === "string" ? sanitizeTaskText(raw.rollback, 300) || undefined : undefined;
    const artifacts = sanitizeStructuredList(raw.artifacts, 20, 180);
    out.push({
      id,
      at,
      kind,
      actor,
      text,
      ...(status ? { status } : {}),
      ...(threadId ? { threadId } : {}),
      ...(commits ? { commits } : {}),
      ...(rollback ? { rollback } : {}),
      ...(artifacts ? { artifacts } : {}),
    });
  }
  return out.slice(-MAX_TASK_UPDATES_PER_ITEM);
}

function titleKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/gu, " ");
}

/**
 * Single source of truth for BOT Task Items persisted atomically on the Central Relay.
 * Stores sanitized metadata and short summaries only (never raw transcripts or secrets).
 */
export class TaskItemStore {
  private readonly storageFile: string | null;
  private readonly maxItems: number;
  private readonly persistDelayMs: number;
  private readonly now: () => number;
  private readonly onChange: ((event: TaskItemUpdatedEvent) => void) | undefined;
  private readonly items = new Map<string, TaskItem>();
  private nextSeq = 1;
  private persistTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private dirty = false;
  private closed = false;
  private revision = 0;

  constructor(options: TaskItemStoreOptions = {}) {
    this.storageFile = options.storageFile?.trim() || null;
    this.maxItems = Math.max(16, Math.min(MAX_TASK_ITEMS, options.maxItems ?? MAX_TASK_ITEMS));
    this.persistDelayMs = Math.max(0, options.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS);
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    if (this.storageFile) {
      this.loadSync();
    }
  }

  private loadSync(): void {
    if (!this.storageFile) return;
    try {
      const raw = readFileSync(this.storageFile, "utf8");
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_TASK_ITEMS_FILE_BYTES) return;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.items)) return;
      const now = this.now();
      let maxSeq = 0;
      for (const entry of parsed.items) {
        if (!isRecord(entry) || !isTaskItemId(entry.id)) continue;
        const id = entry.id.trim().toLowerCase();
        const title = typeof entry.title === "string" ? sanitizeTaskText(entry.title, MAX_TASK_TITLE_CHARS) : "";
        if (!title) continue;
        const seq = typeof entry.seq === "number" && Number.isSafeInteger(entry.seq) && entry.seq > 0
          ? entry.seq
          : maxSeq + 1;
        if (seq > maxSeq) maxSeq = seq;
        const status: TaskItemStatus = isTaskItemStatus(entry.status) ? entry.status : "planned";
        const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) && entry.createdAt > 0
          ? Math.trunc(entry.createdAt)
          : now;
        const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
          ? Math.max(createdAt, Math.trunc(entry.updatedAt))
          : createdAt;
        const completedAt = typeof entry.completedAt === "number" && Number.isFinite(entry.completedAt) && entry.completedAt > 0
          ? Math.trunc(entry.completedAt)
          : isClosedTaskItemStatus(status)
            ? updatedAt
            : null;
        const description = typeof entry.description === "string" ? sanitizeTaskText(entry.description, MAX_TASK_DESCRIPTION_CHARS, true) : undefined;
        const doneMeans = typeof entry.doneMeans === "string" ? sanitizeTaskText(entry.doneMeans, MAX_TASK_DONE_MEANS_CHARS, true) : undefined;
        const summary = typeof entry.summary === "string" ? sanitizeTaskText(entry.summary, MAX_TASK_SUMMARY_CHARS) : undefined;
        const botThreadId = normalizeThreadId(entry.botThreadId);
        const botId = normalizeBotId(entry.botId);
        const botName = typeof entry.botName === "string" ? sanitizeTaskText(entry.botName, 64) : undefined;
        const machineId = normalizeMachineId(entry.machineId);
        const machineName = typeof entry.machineName === "string" ? sanitizeTaskText(entry.machineName, 64) : undefined;
        const projectId = normalizeProjectId(entry.projectId);
        const projectName = typeof entry.projectName === "string" ? sanitizeTaskText(entry.projectName, 120) : undefined;
        const projectColor = normalizeProjectColor(entry.projectColor);
        const linkedThreads = normalizeLinkedThreads(entry.linkedThreads as ReadonlyArray<Record<string, unknown>>, createdAt);
        const needsYou = status === "needs_you" && isRecord(entry.needsYou)
          ? normalizeNeedsYou(entry.needsYou as unknown as TaskItemNeedsYou, updatedAt)
          : undefined;
        const updates = normalizeUpdates(entry.updates, updatedAt);
        this.items.set(id, {
          id,
          seq,
          title,
          ...(description ? { description } : {}),
          ...(doneMeans ? { doneMeans } : {}),
          ...(summary ? { summary } : {}),
          status,
          ...(botThreadId ? { botThreadId } : {}),
          ...(botId ? { botId } : {}),
          ...(botName ? { botName } : {}),
          ...(machineId ? { machineId } : {}),
          ...(machineName ? { machineName } : {}),
          ...(projectId ? { projectId } : {}),
          ...(projectName ? { projectName } : {}),
          ...(projectColor ? { projectColor } : {}),
          linkedThreads,
          ...(needsYou ? { needsYou } : {}),
          updates,
          source: normalizeSource(entry.source),
          createdAt,
          updatedAt,
          completedAt,
        });
      }
      const persistedNextSeq = typeof parsed.nextSeq === "number" && Number.isSafeInteger(parsed.nextSeq) && parsed.nextSeq > 0
        ? parsed.nextSeq
        : 1;
      this.nextSeq = Math.max(persistedNextSeq, maxSeq + 1);
      this.prune();
      this.revision += 1;
    } catch {
      // Missing or corrupted file starts clean; never block Relay boot.
    }
  }

  getVersion(): number {
    return this.revision;
  }

  private emit(op: "upsert" | "delete", item?: TaskItem, taskId?: string): void {
    this.revision += 1;
    if (!this.onChange) return;
    this.onChange({
      op,
      ...(item ? { item: structuredClone(item) } : {}),
      ...(taskId ? { taskId } : {}),
      serverTime: this.now(),
    });
  }

  private prune(): void {
    if (this.items.size <= this.maxItems) return;
    const all = [...this.items.values()];
    // Prefer evicting oldest closed items first, then oldest overall.
    all.sort((a, b) => {
      const aClosed = isClosedTaskItemStatus(a.status) ? 0 : 1;
      const bClosed = isClosedTaskItemStatus(b.status) ? 0 : 1;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return a.updatedAt - b.updatedAt || a.seq - b.seq;
    });
    const excess = this.items.size - this.maxItems;
    for (let i = 0; i < excess; i += 1) {
      const victim = all[i];
      if (victim) this.items.delete(victim.id);
    }
  }

  private schedulePersist(): void {
    if (!this.storageFile || this.closed) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flush();
    }, this.persistDelayMs);
    this.persistTimer.unref();
  }

  private pushUpdate(item: TaskItem, update: Omit<TaskItemUpdate, "id">): void {
    const cleanText = sanitizeTaskText(update.text, MAX_TASK_COMMENT_CHARS, true);
    if (!cleanText) return;
    item.updates.push({
      id: `upd-${randomUUID()}`,
      ...update,
      text: cleanText,
    });
    if (item.updates.length > MAX_TASK_UPDATES_PER_ITEM) {
      item.updates.splice(0, item.updates.length - MAX_TASK_UPDATES_PER_ITEM);
    }
  }

  private attachThread(
    item: TaskItem,
    input: { threadId: string; role?: TaskItemThreadRole; label?: string; machineId?: string; linkedAt?: number },
    now: number,
  ): boolean {
    const threadId = normalizeThreadId(input.threadId);
    if (!threadId) return false;
    const role = normalizeThreadRole(input.role);
    const label = typeof input.label === "string" ? sanitizeTaskText(input.label, MAX_TASK_TITLE_CHARS) : undefined;
    const machineId = normalizeMachineId(input.machineId);
    const existing = item.linkedThreads.find((t) => t.threadId === threadId);
    if (existing) {
      let changed = false;
      if (label && label !== existing.label) {
        existing.label = label;
        changed = true;
      }
      if (machineId && machineId !== existing.machineId) {
        existing.machineId = machineId;
        changed = true;
      }
      if (role === "worker" && existing.role === "reference") {
        existing.role = "worker";
        changed = true;
      }
      return changed;
    }
    if (item.linkedThreads.length >= MAX_TASK_LINKED_THREADS) return false;
    item.linkedThreads.push({
      threadId,
      role,
      ...(label ? { label } : {}),
      ...(machineId ? { machineId } : {}),
      linkedAt: input.linkedAt ?? now,
    });
    return true;
  }

  get(taskId: string): TaskItem | undefined {
    const key = taskId.trim().toLowerCase();
    const item = this.items.get(key);
    return item ? structuredClone(item) : undefined;
  }

  size(): number {
    return this.items.size;
  }

  list(filter: TaskItemListFilter = {}): TaskItem[] {
    let rows = [...this.items.values()];
    if (filter.botThreadId || filter.botId) {
      rows = rows.filter((item) =>
        matchesTaskItemBot(item, {
          botThreadId: filter.botThreadId,
          botId: filter.botId,
          machineId: filter.machineId,
        }),
      );
    } else if (filter.machineId) {
      rows = rows.filter((item) => item.machineId === filter.machineId);
    }
    if (filter.status && filter.status !== "all") {
      if (filter.status === "active") {
        rows = rows.filter((item) => !isClosedTaskItemStatus(item.status));
      } else if (filter.status === "closed") {
        rows = rows.filter((item) => isClosedTaskItemStatus(item.status));
      } else {
        rows = rows.filter((item) => item.status === filter.status);
      }
    }
    if (filter.projectName?.trim()) {
      const target = filter.projectName.trim().toLowerCase();
      rows = rows.filter((item) => (item.projectName ?? "").toLowerCase().includes(target));
    }
    if (filter.query?.trim()) {
      rows = rows.filter((item) => matchesTaskItemQuery(item, filter.query!));
    }
    const sorted = sortTaskItems(rows);
    const limit = typeof filter.limit === "number" && Number.isInteger(filter.limit) && filter.limit > 0
      ? Math.min(filter.limit, MAX_TASK_ITEMS)
      : sorted.length;
    return sorted.slice(0, limit).map((item) => structuredClone(item));
  }

  linkedTo(threadId: string): TaskItem[] {
    return [...this.items.values()].filter(item => item.linkedThreads.some(t => t.threadId === threadId))
      .map(item => structuredClone(item));
  }

  findByThreadId(threadId: string, options: { openOnly?: boolean; botThreadId?: string } = {}): TaskItem | undefined {
    const target = normalizeThreadId(threadId);
    if (!target) return undefined;
    const botFilter = normalizeThreadId(options.botThreadId);
    const candidates: TaskItem[] = [];
    for (const item of this.items.values()) {
      if (botFilter && item.botThreadId && item.botThreadId !== botFilter) continue;
      if (item.linkedThreads.some((t) => t.threadId === target)) {
        if (options.openOnly && isClosedTaskItemStatus(item.status)) continue;
        candidates.push(item);
      }
    }
    if (!candidates.length) return undefined;
    // Prefer open items first, then most recently updated.
    candidates.sort((a, b) => {
      const aOpen = isClosedTaskItemStatus(a.status) ? 1 : 0;
      const bOpen = isClosedTaskItemStatus(b.status) ? 1 : 0;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.updatedAt - a.updatedAt || b.seq - a.seq;
    });
    return candidates[0];
  }

  create(input: TaskItemCreateInput, reservedId?: string): { item: TaskItem; deduplicated: boolean } {
    if (this.closed) throw new Error("任务存储已关闭。");
    // Internal mailbox reservation only; no request schema accepts a client-supplied task ID.
    if (reservedId !== undefined && (!isTaskItemId(reservedId) || this.items.has(reservedId))) throw Error("内部任务标识冲突。");
    const title = sanitizeTaskText(input.title, MAX_TASK_TITLE_CHARS);
    if (!title) throw new Error("任务标题不能为空。");

    const now = this.now();
    const createdAt = typeof input.createdAt === "number" && Number.isFinite(input.createdAt) && input.createdAt > 0
      ? Math.trunc(input.createdAt)
      : now;
    const updatedAt = typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) && input.updatedAt > 0
      ? Math.max(createdAt, Math.trunc(input.updatedAt))
      : createdAt;

    const botThreadId = normalizeThreadId(input.botThreadId);
    const botId = normalizeBotId(input.botId);
    const botName = typeof input.botName === "string" ? sanitizeTaskText(input.botName, 64) : undefined;
    const machineId = normalizeMachineId(input.machineId);
    const machineName = typeof input.machineName === "string" ? sanitizeTaskText(input.machineName, 64) : undefined;
    const projectId = normalizeProjectId(input.projectId);
    const projectName = typeof input.projectName === "string" ? sanitizeTaskText(input.projectName, 120) : undefined;
    const projectColor = normalizeProjectColor(input.projectColor);
    const source = normalizeSource(input.source);

    // 60s idempotent dedup for same BOT + same normalized title on open tasks.
    if (input.deduplicate !== false && (botThreadId || botId)) {
      const key = titleKey(title);
      for (const existing of this.items.values()) {
        if (isClosedTaskItemStatus(existing.status)) continue;
        if (!matchesTaskItemBot(existing, { botThreadId, botId, machineId })) continue;
        if (titleKey(existing.title) !== key) continue;
        if (Math.abs(now - existing.createdAt) <= DEDUP_WINDOW_MS) {
          let changed = false;
          if (input.linkedThreads?.length) {
            for (const link of input.linkedThreads) {
              if (this.attachThread(existing, link, now)) changed = true;
            }
          }
          if (changed) {
            existing.updatedAt = now;
            this.schedulePersist();
            this.emit("upsert", existing);
          }
          return { item: structuredClone(existing), deduplicated: true };
        }
      }
    }

    const status: TaskItemStatus = isTaskItemStatus(input.status) ? input.status : "in_progress";
    const description = typeof input.description === "string" ? sanitizeTaskText(input.description, MAX_TASK_DESCRIPTION_CHARS, true) : undefined;
    const doneMeans = typeof input.doneMeans === "string" ? sanitizeTaskText(input.doneMeans, MAX_TASK_DONE_MEANS_CHARS, true) : undefined;
    const summary = typeof input.summary === "string" ? sanitizeTaskText(input.summary, MAX_TASK_SUMMARY_CHARS) : undefined;
    const needsYou = status === "needs_you" ? normalizeNeedsYou(input.needsYou, updatedAt) : undefined;
    const linkedThreads = normalizeLinkedThreads(input.linkedThreads, createdAt);
    const actor = input.actor ?? (source === "user" ? "user" : source === "bot_tool" ? "bot" : "system");

    const item: TaskItem = {
      id: reservedId ?? `item-${randomUUID()}`,
      seq: this.nextSeq++,
      title,
      ...(description ? { description } : {}),
      ...(doneMeans ? { doneMeans } : {}),
      ...(summary ? { summary } : {}),
      status,
      ...(botThreadId ? { botThreadId } : {}),
      ...(botId ? { botId } : {}),
      ...(botName ? { botName } : {}),
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(projectColor ? { projectColor } : {}),
      linkedThreads,
      ...(needsYou ? { needsYou } : {}),
      updates: [],
      source,
      createdAt,
      updatedAt,
      completedAt: isClosedTaskItemStatus(status) ? updatedAt : null,
    };

    const createdText = source === "auto_dispatch"
      ? `派发子线程时自动创建任务「${title}」`
      : source === "backfill"
        ? `从历史派发记录自动整理任务「${title}」`
        : summary || `创建任务「${title}」`;
    this.pushUpdate(item, {
      at: createdAt,
      kind: "created",
      actor,
      text: createdText,
      status,
      ...(linkedThreads[0]?.threadId ? { threadId: linkedThreads[0].threadId } : {}),
    });

    this.items.set(item.id, item);
    this.prune();
    this.schedulePersist();
    this.emit("upsert", item);
    return { item: structuredClone(item), deduplicated: false };
  }

  update(input: TaskItemUpdateInput): TaskItem {
    if (this.closed) throw new Error("任务存储已关闭。");
    const key = input.taskId.trim().toLowerCase();
    const item = this.items.get(key);
    if (!item) throw new Error("任务不存在或已删除。");

    const now = this.now();
    const actor = input.actor ?? "bot";
    let changed = false;

    if (typeof input.title === "string") {
      const title = sanitizeTaskText(input.title, MAX_TASK_TITLE_CHARS);
      if (!title) throw new Error("任务标题不能为空。");
      if (title !== item.title) {
        item.title = title;
        changed = true;
      }
    }
    if (input.description !== undefined) {
      const next = input.description === null ? undefined : sanitizeTaskText(input.description, MAX_TASK_DESCRIPTION_CHARS, true) || undefined;
      if (next !== item.description) {
        if (next) item.description = next;
        else delete item.description;
        changed = true;
      }
    }
    if (input.doneMeans !== undefined) {
      const next = input.doneMeans === null ? undefined : sanitizeTaskText(input.doneMeans, MAX_TASK_DONE_MEANS_CHARS, true) || undefined;
      if (next !== item.doneMeans) {
        if (next) item.doneMeans = next;
        else delete item.doneMeans;
        changed = true;
      }
    }
    if (input.summary !== undefined) {
      const next = input.summary === null ? undefined : sanitizeTaskText(input.summary, MAX_TASK_SUMMARY_CHARS) || undefined;
      if (next !== item.summary) {
        if (next) item.summary = next;
        else delete item.summary;
        changed = true;
      }
    }
    if (input.projectId !== undefined) {
      const next = input.projectId === null ? undefined : normalizeProjectId(input.projectId);
      if (next !== item.projectId) {
        if (next) item.projectId = next;
        else delete item.projectId;
        changed = true;
      }
    }
    if (input.projectName !== undefined) {
      const next = input.projectName === null ? undefined : sanitizeTaskText(input.projectName, 120) || undefined;
      if (next !== item.projectName) {
        if (next) item.projectName = next;
        else delete item.projectName;
        changed = true;
      }
    }
    if (input.projectColor !== undefined) {
      const next = input.projectColor === null ? undefined : normalizeProjectColor(input.projectColor);
      if (next !== item.projectColor) {
        if (next) item.projectColor = next;
        else delete item.projectColor;
        changed = true;
      }
    }
    if (input.machineId !== undefined) {
      const next = input.machineId === null ? undefined : normalizeMachineId(input.machineId);
      if (next !== item.machineId) {
        if (next) item.machineId = next;
        else delete item.machineId;
        changed = true;
      }
    }
    if (input.machineName !== undefined) {
      const next = input.machineName === null ? undefined : sanitizeTaskText(input.machineName, 64) || undefined;
      if (next !== item.machineName) {
        if (next) item.machineName = next;
        else delete item.machineName;
        changed = true;
      }
    }

    const prevStatus = item.status;
    if (input.status !== undefined) {
      if (!isTaskItemStatus(input.status)) throw new Error("任务状态无效。");
      if (input.status !== item.status) {
        item.status = input.status;
        if (isClosedTaskItemStatus(input.status)) {
          item.completedAt = now;
          delete item.needsYou;
        } else {
          item.completedAt = null;
          if (input.status !== "needs_you") {
            delete item.needsYou;
          }
        }
        changed = true;
      }
    }

    if (input.needsYou !== undefined) {
      if (input.needsYou === null) {
        if (item.needsYou) {
          delete item.needsYou;
          changed = true;
        }
      } else {
        const normalized = normalizeNeedsYou(input.needsYou, now);
        if (normalized) {
          item.needsYou = normalized;
          if (input.status === undefined && !isClosedTaskItemStatus(item.status)) {
            item.status = "needs_you";
            item.completedAt = null;
          }
          changed = true;
        }
      }
    }

    if (input.linkThread) {
      if (this.attachThread(item, input.linkThread, now)) {
        changed = true;
      }
    }
    if (input.unlinkThreadId) {
      const target = normalizeThreadId(input.unlinkThreadId);
      if (target) {
        const before = item.linkedThreads.length;
        item.linkedThreads = item.linkedThreads.filter((t) => t.threadId !== target);
        if (item.linkedThreads.length !== before) changed = true;
      }
    }

    const statusChanged = item.status !== prevStatus;
    const comment = typeof input.comment === "string" ? sanitizeTaskText(input.comment, MAX_TASK_COMMENT_CHARS, true) : "";
    if (comment || statusChanged) {
      const noteText = comment
        || (item.status === "needs_you" && item.needsYou?.question
          ? `等待拍板：${item.needsYou.question}`
          : item.status === "done"
            ? (item.summary ? `已完成：${item.summary}` : "已标记为已完成")
            : item.status === "cancelled"
              ? "已取消任务"
              : item.status === "in_progress"
                ? "状态更新为进行中"
                : item.status === "waiting"
                  ? "状态更新为等待外部"
                  : "状态更新为待开始");
      const linkedThreadId = input.linkThread?.threadId ? normalizeThreadId(input.linkThread.threadId) : undefined;
      this.pushUpdate(item, {
        at: now,
        kind: statusChanged ? (actor === "user" ? "user_action" : "status") : "comment",
        actor,
        text: noteText,
        ...(statusChanged ? { status: item.status } : {}),
        ...(linkedThreadId ? { threadId: linkedThreadId } : {}),
      });
      changed = true;
    }

    if (changed) {
      item.updatedAt = now;
      this.schedulePersist();
      this.emit("upsert", item);
    }
    return structuredClone(item);
  }

  comment(input: { taskId: string; comment: string; summary?: string; actor?: TaskItemActor; threadId?: string }): TaskItem {
    if (this.closed) throw new Error("任务存储已关闭。");
    const key = input.taskId.trim().toLowerCase();
    const item = this.items.get(key);
    if (!item) throw new Error("任务不存在或已删除。");
    const text = sanitizeTaskText(input.comment, MAX_TASK_COMMENT_CHARS, true);
    if (!text) throw new Error("进展备注不能为空。");
    const now = this.now();
    if (typeof input.summary === "string") {
      const cleanSummary = sanitizeTaskText(input.summary, MAX_TASK_SUMMARY_CHARS);
      if (cleanSummary) item.summary = cleanSummary;
    }
    const threadId = normalizeThreadId(input.threadId);
    this.pushUpdate(item, {
      at: now,
      kind: "comment",
      actor: input.actor ?? "bot",
      text,
      ...(threadId ? { threadId } : {}),
    });
    item.updatedAt = now;
    this.schedulePersist();
    this.emit("upsert", item);
    return structuredClone(item);
  }

  remove(taskId: string): { deleted: true; taskId: string } {
    if (this.closed) throw new Error("任务存储已关闭。");
    const key = taskId.trim().toLowerCase();
    if (!this.items.delete(key)) {
      throw new Error("任务不存在或已删除。");
    }
    this.schedulePersist();
    this.emit("delete", undefined, key);
    return { deleted: true, taskId: key };
  }

  /**
   * Automatic fallback when a BOT dispatches a worker thread:
   * - If `taskId` is provided and exists, bind the worker thread and move planned/needs_you -> in_progress.
   * - Else if an open TaskItem already links `workerThreadId`, reuse and update it.
   * - Else auto-create a TaskItem (`source: "auto_dispatch"`) so no dispatched work is ever lost.
   */
  ensureForDispatch(input: DispatchEnsureInput): { item: TaskItem; created: boolean } | null {
    if (this.closed) return null;
    const workerThreadId = normalizeThreadId(input.workerThreadId);
    const botThreadId = normalizeThreadId(input.botThreadId);
    if (!workerThreadId || !botThreadId || workerThreadId === botThreadId) return null;

    const now = this.now();
    const label = typeof input.label === "string" ? sanitizeTaskText(input.label, MAX_TASK_TITLE_CHARS) : undefined;
    const threadTitle = typeof input.threadTitle === "string" ? sanitizeTaskText(input.threadTitle, MAX_TASK_TITLE_CHARS) : undefined;

    let target: TaskItem | undefined;
    if (input.taskId && isTaskItemId(input.taskId)) {
      target = this.items.get(input.taskId.trim().toLowerCase());
    }
    if (!target) {
      target = this.findByThreadId(workerThreadId, { openOnly: true, botThreadId });
    }

    if (target) {
      const resolvedLabel = label ?? threadTitle;
      const linked = this.attachThread(target, {
        threadId: workerThreadId,
        role: "worker",
        ...(resolvedLabel ? { label: resolvedLabel } : {}),
        ...(input.machineId ? { machineId: input.machineId } : {}),
      }, now);
      let statusChanged = false;
      if (target.status === "planned" || target.status === "needs_you" || target.status === "waiting") {
        target.status = "in_progress";
        target.completedAt = null;
        delete target.needsYou;
        statusChanged = true;
      }
      if (!target.botThreadId) target.botThreadId = botThreadId;
      if (!target.botId && input.botId) {
        const clean = normalizeBotId(input.botId);
        if (clean) target.botId = clean;
      }
      if (!target.botName && input.botName) {
        const clean = sanitizeTaskText(input.botName, 64);
        if (clean) target.botName = clean;
      }
      if (!target.projectName && input.projectName) {
        const clean = sanitizeTaskText(input.projectName, 120);
        if (clean) target.projectName = clean;
      }
      if (!target.projectColor && input.projectColor) {
        const clean = normalizeProjectColor(input.projectColor);
        if (clean) target.projectColor = clean;
      }
      if (!target.machineId && input.machineId) {
        const clean = normalizeMachineId(input.machineId);
        if (clean) target.machineId = clean;
      }
      if (!target.machineName && input.machineName) {
        const clean = sanitizeTaskText(input.machineName, 64);
        if (clean) target.machineName = clean;
      }

      this.pushUpdate(target, {
        at: now,
        kind: "dispatch",
        actor: "system",
        text: linked
          ? `已派发并关联执行线程「${label || threadTitle || workerThreadId.slice(0, 8)}」`
          : `已向关联执行线程「${label || threadTitle || workerThreadId.slice(0, 8)}」派发新指令`,
        ...(statusChanged ? { status: target.status } : {}),
        threadId: workerThreadId,
      });
      target.updatedAt = now;
      this.schedulePersist();
      this.emit("upsert", target);
      return { item: structuredClone(target), created: false };
    }

    const title = label || threadTitle || `子任务 ${workerThreadId.slice(0, 8)}`;
    const resolvedLabel = label ?? threadTitle;
    const { item } = this.create({
      title,
      status: "in_progress",
      botThreadId,
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.botName ? { botName: input.botName } : {}),
      ...(input.machineId ?? input.botMachineId ? { machineId: input.machineId ?? input.botMachineId } : {}),
      ...(input.machineName ? { machineName: input.machineName } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(input.projectColor ? { projectColor: input.projectColor } : {}),
      linkedThreads: [
        {
          threadId: workerThreadId,
          role: "worker",
          ...(resolvedLabel ? { label: resolvedLabel } : {}),
          ...(input.machineId ? { machineId: input.machineId } : {}),
          linkedAt: now,
        },
      ],
      source: "auto_dispatch",
      actor: "system",
      deduplicate: false,
    });
    return { item, created: true };
  }

  // A worker finishing does not prove the owner accepted the result. Do not
  // close a parent project or override a user decision / multiple workers.
  private singleDispatch(item: TaskItem, workerId: string): boolean {
    const workers = item.linkedThreads.filter(link => link.role === "worker");
    return item.source === "auto_dispatch" && item.status === "in_progress" &&
      workers.length === 1 && workers[0]?.threadId === workerId;
  }

  awaitWorkerReview(id: string, workerId: string): void {
    const item = this.items.get(id);
    if (!item || this.closed || !this.singleDispatch(item, workerId)) return;
    item.status = "waiting";
    item.updatedAt = this.now();
    this.schedulePersist();
    this.emit("upsert", item);
  }

  /**
   * Append worker progress report onto the linked TaskItem without blindly closing it.
   */
  recordWorkerReport(input: WorkerReportRecordInput): TaskItem | null {
    if (this.closed) return null;
    const workerThreadId = normalizeThreadId(input.workerThreadId);
    if (!workerThreadId) return null;

    let target: TaskItem | undefined;
    if (input.taskId && isTaskItemId(input.taskId)) {
      target = this.items.get(input.taskId.trim().toLowerCase());
    }
    if (!target) {
      target = this.findByThreadId(workerThreadId, { ...(input.botThreadId ? { botThreadId: input.botThreadId } : {}) });
    }
    if (!target) return null;

    const now = this.now();
    const cleanSummary = sanitizeTaskText(input.summary, MAX_TASK_SUMMARY_CHARS);
    const cleanCommits = sanitizeStructuredList(input.commits, 20, 160);
    const cleanRollback = typeof input.rollback === "string"
      ? sanitizeTaskText(input.rollback, 300) || undefined
      : undefined;
    const cleanArtifacts = sanitizeStructuredList(input.artifacts, 20, 180);
    const hasStructured = Boolean(cleanCommits?.length || cleanRollback || cleanArtifacts?.length);
    const badge = input.status === "failed"
      ? "[子线程失败]"
      : input.status === "blocked"
        ? "[子线程受阻]"
        : input.status === "needs_you"
          ? "[子线程待拍板]"
          : input.status === "interrupted"
            ? "[子线程已中断]"
            : "[子线程回报]";
    const structuredLines: string[] = [];
    if (cleanCommits?.length) structuredLines.push(`提交：${cleanCommits.join("、")}`);
    if (cleanRollback) structuredLines.push(`回退：${cleanRollback}`);
    if (cleanArtifacts?.length) structuredLines.push(`产出：${cleanArtifacts.join("、")}`);
    const baseUpdatePrefix = cleanSummary ? `${badge} ${cleanSummary}` : `${badge} 子线程本轮执行结束`;
    const updateText = composeBoundedWithStructuredSuffix(
      baseUpdatePrefix,
      structuredLines.join("\n"),
      "\n",
      MAX_TASK_COMMENT_CHARS,
    );
    this.pushUpdate(target, {
      at: now,
      kind: "report",
      actor: input.reportedBy === "worker_tool" ? "worker" : "system",
      text: updateText,
      threadId: workerThreadId,
      ...(cleanCommits ? { commits: cleanCommits } : {}),
      ...(cleanRollback ? { rollback: cleanRollback } : {}),
      ...(cleanArtifacts ? { artifacts: cleanArtifacts } : {}),
    });

    const summaryStructuredParts: string[] = [];
    if (cleanCommits?.length) summaryStructuredParts.push(`提交：${cleanCommits.join("、")}`);
    if (cleanRollback) summaryStructuredParts.push(`回退：${cleanRollback}`);
    if (cleanArtifacts?.length) summaryStructuredParts.push(`产出：${cleanArtifacts.join("、")}`);
    const shouldRefreshSummary = Boolean(
      (cleanSummary || hasStructured) &&
      (input.upgrade || hasStructured || !target.summary || target.source === "auto_dispatch" || target.source === "backfill" || input.status !== "completed"),
    );
    if (shouldRefreshSummary) {
      const baseSummary = cleanSummary
        ? (input.status === "completed" ? cleanSummary : `${badge} ${cleanSummary}`)
        : badge;
      target.summary = composeBoundedWithStructuredSuffix(
        baseSummary,
        summaryStructuredParts.join(" | "),
        " | ",
        MAX_TASK_SUMMARY_CHARS,
      );
    }
    if (target.status === "planned") {
      target.status = "in_progress";
    }
    const workers = target.linkedThreads.filter(link => link.role === "worker");
    if (input.upgrade && target.source === "auto_dispatch" && workers.length === 1 &&
        workers[0]?.threadId === workerThreadId && !isClosedTaskItemStatus(target.status) && !target.needsYou) {
      // TaskItems has no failed state. Preserve failures for the coordinator to handle.
      target.status = input.status === "completed" ? "done" : input.status === "interrupted" ? "cancelled" : "waiting";
      target.completedAt = isClosedTaskItemStatus(target.status) ? now : null;
    } else if (input.terminal && this.singleDispatch(target, workerThreadId)) {
      target.status = input.status === "needs_you" ? "needs_you" : "waiting";
    }
    target.updatedAt = now;
    this.schedulePersist();
    this.emit("upsert", target);
    return structuredClone(target);
  }

  /**
   * Idempotently backfill historical BotSubtaskBindings into TaskItems on startup/backfill
   * so existing BOT tasks are immediately searchable on first launch.
   */
  backfillFromSubtask(input: BackfillSubtaskInput): { changed: boolean; item: TaskItem | null } {
    if (this.closed) return { changed: false, item: null };
    const childThreadId = normalizeThreadId(input.binding.childThreadId);
    const botThreadId = normalizeThreadId(input.binding.botThreadId);
    if (!childThreadId || !botThreadId || childThreadId === botThreadId) {
      return { changed: false, item: null };
    }

    const existing = this.findByThreadId(childThreadId);
    const cleanTitle = sanitizeTaskText(input.binding.label || input.threadTitle || "", MAX_TASK_TITLE_CHARS);
    const cleanProjectName = typeof input.projectName === "string" ? sanitizeTaskText(input.projectName, 120) : undefined;
    const cleanProjectColor = normalizeProjectColor(input.projectColor);
    const cleanMachineId = normalizeMachineId(input.machineId ?? input.binding.botMachineId);
    const cleanMachineName = typeof input.machineName === "string" ? sanitizeTaskText(input.machineName, 64) : undefined;
    const cleanBotId = normalizeBotId(input.binding.botId);
    const cleanBotName = typeof input.binding.botName === "string" ? sanitizeTaskText(input.binding.botName, 64) : undefined;
    const replySummary = input.lastReplyText?.trim()
      ? sanitizeTaskText(extractThreeSentenceSummary(input.lastReplyText, "", MAX_TASK_SUMMARY_CHARS), MAX_TASK_SUMMARY_CHARS)
      : undefined;

    if (existing) {
      let changed = false;
      if (!existing.botId && cleanBotId) { existing.botId = cleanBotId; changed = true; }
      if (!existing.botName && cleanBotName) { existing.botName = cleanBotName; changed = true; }
      if (!existing.projectName && cleanProjectName) { existing.projectName = cleanProjectName; changed = true; }
      if (!existing.projectColor && cleanProjectColor) { existing.projectColor = cleanProjectColor; changed = true; }
      if (!existing.machineId && cleanMachineId) { existing.machineId = cleanMachineId; changed = true; }
      if (!existing.machineName && cleanMachineName) { existing.machineName = cleanMachineName; changed = true; }
      if (!existing.summary && replySummary) { existing.summary = replySummary; changed = true; }
      if (existing.source === "backfill" && cleanTitle && /^子任务 [0-9a-f]{8}$/iu.test(existing.title)) {
        existing.title = cleanTitle;
        changed = true;
      }
      // Reconcile status for untouched backfilled items once live Mac snapshots arrive after Relay boot.
      if (existing.source === "backfill" && existing.updates.length <= 1 && (input.threadStatus || input.waitingOnUser)) {
        const reconciled: TaskItemStatus = input.waitingOnUser
          ? "needs_you"
          : input.threadStatus === "inProgress"
            ? "in_progress"
            : input.threadStatus === "failed" || input.threadStatus === "interrupted"
              ? "waiting"
              : "done";
        if (reconciled !== existing.status) {
          existing.status = reconciled;
          existing.completedAt = isClosedTaskItemStatus(reconciled) ? existing.updatedAt : null;
          if (reconciled === "needs_you" && !existing.needsYou) {
            existing.needsYou = { question: "关联子线程正在等待确认，请查看并处理。", askedAt: existing.updatedAt };
          } else if (reconciled !== "needs_you") {
            delete existing.needsYou;
          }
          changed = true;
        }
      }
      if (changed) {
        this.schedulePersist();
        this.emit("upsert", existing);
      }
      return { changed, item: structuredClone(existing) };
    }

    const snapshotUpdatedMs = typeof input.updatedAtSec === "number" && Number.isFinite(input.updatedAtSec) && input.updatedAtSec > 0
      ? Math.trunc(input.updatedAtSec < 1e12 ? input.updatedAtSec * 1000 : input.updatedAtSec)
      : 0;
    const createdAt = input.binding.dispatchedAt || snapshotUpdatedMs || this.now();
    const updatedAt = Math.max(createdAt, input.binding.updatedAt || 0, snapshotUpdatedMs);

    let status: TaskItemStatus = "done";
    if (input.waitingOnUser) {
      status = "needs_you";
    } else if (input.threadStatus === "inProgress") {
      status = "in_progress";
    } else if (input.threadStatus === "failed" || input.threadStatus === "interrupted") {
      status = "waiting";
    } else {
      status = "done";
    }

    const title = cleanTitle || `子任务 ${childThreadId.slice(0, 8)}`;
    const { item } = this.create({
      title,
      ...(replySummary ? { summary: replySummary } : {}),
      status,
      botThreadId,
      ...(cleanBotId ? { botId: cleanBotId } : {}),
      ...(cleanBotName ? { botName: cleanBotName } : {}),
      ...(cleanMachineId ? { machineId: cleanMachineId } : {}),
      ...(cleanMachineName ? { machineName: cleanMachineName } : {}),
      ...(cleanProjectName ? { projectName: cleanProjectName } : {}),
      ...(cleanProjectColor ? { projectColor: cleanProjectColor } : {}),
      linkedThreads: [
        {
          threadId: childThreadId,
          role: "worker",
          ...(cleanTitle ? { label: cleanTitle } : {}),
          ...(cleanMachineId ? { machineId: cleanMachineId } : {}),
          linkedAt: createdAt,
        },
      ],
      ...(status === "needs_you" ? { needsYou: { question: "关联子线程正在等待确认，请查看并处理。" } } : {}),
      source: "backfill",
      actor: "system",
      createdAt,
      updatedAt,
      deduplicate: false,
    });
    return { changed: true, item };
  }

  syncBotMetadata(input: { previousThreadIds?: readonly string[]; botThreadId: string; botId?: string; botName?: string; machineId?: string; machineName?: string }): boolean {
    const botThreadId = normalizeThreadId(input.botThreadId);
    if (!botThreadId) return false;
    const botId = normalizeBotId(input.botId);
    const botName = typeof input.botName === "string" ? sanitizeTaskText(input.botName, 64) : undefined;
    const machineId = normalizeMachineId(input.machineId);
    const machineName = typeof input.machineName === "string" ? sanitizeTaskText(input.machineName, 64) : undefined;
    let changed = false;
    for (const item of this.items.values()) {
      if (botId && item.botId && item.botId !== botId) continue;
      const historical = item.botThreadId && input.previousThreadIds?.includes(item.botThreadId);
      if (!historical && item.botThreadId !== botThreadId && (!botId || item.botId !== botId)) continue;
      let itemChanged = false;
      if (!historical && item.botThreadId !== botThreadId) { item.botThreadId = botThreadId; itemChanged = true; }
      if (botId && item.botId !== botId) { item.botId = botId; itemChanged = true; }
      if (botName && item.botName !== botName) { item.botName = botName; itemChanged = true; }
      if (machineId && !item.machineId) { item.machineId = machineId; itemChanged = true; }
      if (machineName && !item.machineName) { item.machineName = machineName; itemChanged = true; }
      if (itemChanged) {
        changed = true;
        this.emit("upsert", item);
      }
    }
    if (changed) this.schedulePersist();
    return changed;
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.storageFile || !this.dirty) {
      await this.persistChain;
      return;
    }
    this.dirty = false;
    const payload: PersistedTaskItemsPayload = {
      version: 1,
      savedAt: this.now(),
      nextSeq: this.nextSeq,
      items: sortTaskItems([...this.items.values()]),
    };
    const file = this.storageFile;
    const serialized = JSON.stringify(payload, null, 2) + "\n";

    this.persistChain = this.persistChain.catch(() => undefined).then(async () => {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        await writeFile(tmp, serialized, { mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, file);
      } catch (error) {
        await unlink(tmp).catch(() => undefined);
        throw error;
      }
    });
    await this.persistChain;
  }

  close(): void {
    this.closed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
  }
}
