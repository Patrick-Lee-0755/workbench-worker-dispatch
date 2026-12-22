import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BOT_MAIL_NOTICE_PREFIX } from "../shared/bot-quiet.js";
import { redactSensitiveUrls } from "./bot-subtasks.js";
import { isRecord, isThreadId, MAX_REMOTE_MESSAGE_CHARS } from "./protocol.js";
import { sanitizeCachedText } from "./thread-snapshot-cache.js";

const DEFAULT_COALESCE_MS = 2_000;
export const DEFAULT_MAX_CONSECUTIVE_AUTO_WAKES = 30;
const DEFAULT_OUTBOX_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_PAUSED_OUTBOX_MIN_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_WATCH_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_DELIVERED_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_WATCHES = 256;
const DEFAULT_MAX_OUTBOX = 128;
const DEFAULT_MAX_DELIVERED = 512;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_ENTRIES_PER_OUTBOX = 30;
const DEFAULT_MAX_PENDING_ROUNDS = 16;
const DEFAULT_MAX_AUTO_WAKES = 256;
const DEFAULT_REPORT_DEDUP_TTL_MS = 120_000;
const DEFAULT_SUPPRESSED_INTERRUPT_TTL_MS = 90_000;
const DEFAULT_PERSIST_DELAY_MS = 150;
const DEFAULT_RETRY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 300_000] as const;
const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted"]);

export const MAX_REPORT_COMMITS = 20;
export const MAX_REPORT_COMMIT_CHARS = 160;
export const MAX_REPORT_ROLLBACK_CHARS = 600;
export const MAX_REPORT_ARTIFACTS = 20;
export const MAX_REPORT_ARTIFACT_CHARS = 240;

export type MailboxWorkerStatus = "completed" | "failed" | "blocked" | "needs_you" | "interrupted";

export interface BotMailEntry {
  workerThreadId: string;
  watchId?: string;
  watchRound?: number;
  taskLabel?: string;
  taskId?: string;
  taskSeq?: number;
  taskTitle?: string;
  status: MailboxWorkerStatus;
  summary: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  reportedBy: "worker_tool" | "host_turn_completed" | "host_snapshot";
  createdAt: number;
  workerUpdatedAtSec?: number;
}

export interface SnapshotTaskLike {
  id?: unknown;
  status?: unknown;
  online?: unknown;
  updatedAt?: unknown;
  completionSource?: unknown;
  lastCompletedAt?: unknown;
}

export interface WatchEntry {
  watchId: string;
  workerThreadId: string;
  botThreadId: string;
  taskLabel?: string;
  taskId?: string;
  taskSeq?: number;
  taskTitle?: string;
  sawInProgress: boolean;
  createdAt: number;
  expiresAt: number;
  baselineUpdatedAtSec: number;
  pendingRounds: number;
  consumedRounds?: number;
}

export type OutboxPauseReason = "auto_wake_limit";

export interface OutboxEntry {
  deliveryId: string;
  botThreadId: string;
  entries: BotMailEntry[];
  createdAt: number;
  expiresAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  pausedReason?: OutboxPauseReason;
  pausedAt?: number;
}

export interface AutoWakePausedEvent {
  botThreadId: string;
  limit: number;
  heldCount: number;
  entryCount: number;
  taskIds: string[];
  workerThreadIds: string[];
}

export interface DeliveredEntry {
  dedupKey: string;
  deliveryId: string;
  workerThreadId: string;
  botThreadId: string;
  watchId?: string;
  watchRound?: number;
  workerUpdatedAtSec?: number;
  deliveredAt: number;
  expiresAt: number;
}

interface PersistedMailboxPayload {
  version: 1;
  savedAt: number;
  watches: WatchEntry[];
  outbox: OutboxEntry[];
  delivered: DeliveredEntry[];
  reports: [string, MailboxWorkerStatus, number][];
  autoWakes: Record<string, number>;
}

export interface BotMailboxOptions {
  storageFile?: string | null;
  coalesceMs?: number;
  maxConsecutiveAutoWakes?: number;
  offlineRetryMaxAgeMs?: number;
  outboxTtlMs?: number;
  watchTtlMs?: number;
  deliveredTtlMs?: number;
  maxWatches?: number;
  maxOutbox?: number;
  maxDelivered?: number;
  maxFileBytes?: number;
  persistDelayMs?: number;
  retryBackoffMs?: readonly number[];
  isBotOnline?: (botThreadId: string) => boolean;
  readWorkerLastReply?: (workerThreadId: string, turnId?: string) => Promise<string | null>;
  enqueueBotNotice: (botThreadId: string, text: string, entryId: string) => Promise<void>;
  onEntryRecorded?: (botThreadId: string, entry: BotMailEntry) => void;
  onDeliveryDelayed?: (botThreadId: string, taskIds: string[]) => void;
  onAutoWakePaused?: (event: AutoWakePausedEvent) => void;
  now?: () => number;
}

export function suppressReport(previous: string | undefined, next: string) {
  return previous === next || (!!previous && ["completed", "failed", "interrupted"].includes(previous)
    && !["completed", "failed", "interrupted"].includes(next));
}

interface RecentReportEntry {
  status: MailboxWorkerStatus;
  botThreadId: string;
  reportedAt: number;
  awaitingTurnCompleted: boolean;
  awaitingTerminalSnapshot: boolean;
  reportedUpdatedAtSec: number;
}

/**
 * Mask local Mac/Linux/Windows disk paths and obvious secrets so Relay mailbox notices never leak sensitive data.
 */
function maskPathsAndSecrets(text: string, maxChars: number): string {
  const pathMasked = redactSensitiveUrls(text)
    .replace(/(?:^|\s)\/(?:Users|home|private|var|tmp|opt|Volumes)\/[^\s,;)\]"'<>]+/gu, " [本机路径已脱敏]")
    .replace(/(?:^|\s)~\/[^\s,;)\]"'<>]+/gu, " [本机路径已脱敏]")
    .replace(/\b[A-Za-z]:\\[^\s,;)\]"'<>]+/gu, "[本机路径已脱敏]");
  return sanitizeCachedText(pathMasked, Math.max(maxChars * 2, 2048));
}

function sanitizeSummaryText(text: string): string {
  return maskPathsAndSecrets(
    text
      .replace(/```[\s\S]*?```/gu, "（已略去代码块）")
      .replace(/`([^`]+)`/gu, "$1"),
    2048,
  )
    .replace(/\r?\n+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function sanitizeStructuredValue(text: string, maxChars: number): string {
  const cleaned = maskPathsAndSecrets(text, maxChars)
    .replace(/[\x00-\x1f\x7f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

function sanitizeStructuredList(
  values: readonly string[] | undefined,
  maxItems: number,
  maxItemChars: number,
): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const item = sanitizeStructuredValue(raw, maxItemChars);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Chain path sanitization with credential redaction before persisting or emitting mailbox strings.
 */
function sanitizeMailboxText(text: string, maxChars: number): string {
  const pathMasked = sanitizeSummaryText(text);
  const cleaned = sanitizeCachedText(pathMasked, Math.max(maxChars * 4, 4096))
    .replace(/[\x00-\x1f\x7f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

/**
 * Extract up to 3 concise sentences from arbitrary worker output for BOT mailbox summaries.
 */
export function extractThreeSentenceSummary(
  rawText: string,
  fallback = "已完成本轮执行（详情请按需查看该子对话）。",
  maxChars = 420,
): string {
  const pathMasked = sanitizeSummaryText(rawText);
  const cleaned = sanitizeCachedText(pathMasked, Math.max(maxChars * 4, 4096))
    .replace(/\r?\n+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return fallback;
  }
  const sentences = cleaned
    .split(/(?<=[。！？])|(?<=[.!?])\s+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const picked = (sentences.length > 0 ? sentences.slice(0, 3) : [cleaned]).join(" ");
  if (picked.length <= maxChars) {
    return picked;
  }
  return `${picked.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

function normalizeStatus(status: unknown): MailboxWorkerStatus {
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  if (status === "needs_you") return "needs_you";
  if (status === "interrupted") return "interrupted";
  return "completed";
}

function normalizeReportedBy(value: unknown): BotMailEntry["reportedBy"] {
  if (value === "worker_tool" || value === "host_turn_completed" || value === "host_snapshot") {
    return value;
  }
  return "host_snapshot";
}

function normalizeEpochSec(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

function normalizePositiveInt(value: unknown, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeOptionalLabel(value: unknown, maxChars = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeMailboxText(value, maxChars);
  return cleaned || undefined;
}

function fallbackForStatus(status: MailboxWorkerStatus, errorText?: string | null): string {
  if (status === "failed") {
    const cleanErr = errorText ? extractThreeSentenceSummary(errorText, "", 200) : "";
    return cleanErr ? `子对话执行失败：${cleanErr}` : "子对话执行失败（未收到主动回信，请按需检查该对话）。";
  }
  if (status === "blocked") {
    return "子对话执行受阻（请查看阻塞原因并决定下一步）。";
  }
  if (status === "needs_you") {
    return "子对话需要确认或拍板（请查看详情后决定）。";
  }
  if (status === "interrupted") {
    return "子对话已中止。";
  }
  return "子对话已完成本轮执行（未主动上报摘要，请按需查看结果）。";
}

function statusBadgeLabel(status: MailboxWorkerStatus): string {
  if (status === "failed") return "失败";
  if (status === "blocked") return "受阻";
  if (status === "needs_you") return "待你拍板";
  if (status === "interrupted") return "已中止";
  return "已完成";
}

export function formatBotMailNotice(entries: readonly BotMailEntry[]): string {
  const lines = [
    BOT_MAIL_NOTICE_PREFIX,
    ...entries.map((item, index) => {
      const target = item.taskLabel ? `${item.taskLabel} (${item.workerThreadId})` : item.workerThreadId;
      const badge = statusBadgeLabel(item.status);
      const structuredBlocks: string[] = [];
      if (item.commits?.length) {
        structuredBlocks.push(`\n   关键提交：${item.commits.join("、")}`);
      }
      if (item.rollback) {
        structuredBlocks.push(`\n   回退方式：${item.rollback}`);
      }
      if (item.artifacts?.length) {
        structuredBlocks.push(`\n   关键产出：${item.artifacts.join("、")}`);
      }
      const taskHint = item.taskId
        ? `\n   关联任务：${item.taskSeq ? `#${item.taskSeq} ` : ""}${item.taskTitle || item.taskLabel || ""} (taskId: ${item.taskId}) — 汇总后请调用 workbench_task_update 更新结论与状态（done / needs_you / in_progress）。`
        : "";
      return `${index + 1}. [${badge}] ${target}\n   摘要：${item.summary}${structuredBlocks.join("")}${taskHint}`;
    }),
    "注：以上为工作台后台回信；若整理后无需打扰用户，可仅回复 NO_REPLY 保持静默。",
  ];
  return lines.join("\n");
}

function sanitizeEntryForPersist(entry: BotMailEntry): BotMailEntry {
  const taskLabel = normalizeOptionalLabel(entry.taskLabel, 80);
  const taskTitle = normalizeOptionalLabel(entry.taskTitle, 80);
  const summary = sanitizeMailboxText(entry.summary, 420) || fallbackForStatus(entry.status);
  const commits = sanitizeStructuredList(entry.commits, MAX_REPORT_COMMITS, MAX_REPORT_COMMIT_CHARS);
  const rollback = typeof entry.rollback === "string"
    ? sanitizeStructuredValue(entry.rollback, MAX_REPORT_ROLLBACK_CHARS) || undefined
    : undefined;
  const artifacts = sanitizeStructuredList(entry.artifacts, MAX_REPORT_ARTIFACTS, MAX_REPORT_ARTIFACT_CHARS);
  return {
    workerThreadId: entry.workerThreadId,
    ...(entry.watchId ? { watchId: entry.watchId } : {}),
    ...(entry.watchRound && entry.watchRound > 0 ? { watchRound: entry.watchRound } : {}),
    ...(taskLabel ? { taskLabel } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    ...(entry.taskSeq ? { taskSeq: entry.taskSeq } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    status: entry.status,
    summary,
    ...(commits ? { commits } : {}),
    ...(rollback ? { rollback } : {}),
    ...(artifacts ? { artifacts } : {}),
    reportedBy: entry.reportedBy,
    createdAt: entry.createdAt,
    ...(entry.workerUpdatedAtSec && entry.workerUpdatedAtSec > 0 ? { workerUpdatedAtSec: entry.workerUpdatedAtSec } : {}),
  };
}

function buildDeliveredDedupKey(botThreadId: string, entry: BotMailEntry, deliveryId: string, index: number): string {
  if (entry.workerUpdatedAtSec && entry.workerUpdatedAtSec > 0) {
    return `snap:${entry.workerThreadId}:${botThreadId}:${entry.workerUpdatedAtSec}`;
  }
  if (entry.watchId) {
    return `watch:${entry.watchId}:r${entry.watchRound ?? 1}:${entry.createdAt}:${index}`;
  }
  return `delivery:${deliveryId}:${entry.workerThreadId}:${index}`;
}

/**
 * Relay async callback mailbox with optional atomic disk persistence, 2s coalescing,
 * active report + host fallback, restart-window terminal recovery, 7-day idempotent dedup,
 * fixed deliveryId/entryId transport, exponential backoff retries, multi-round watches,
 * and configurable consecutive auto-wake pause guard (holds outbox without dropping).
 */
export class BotMailbox {
  private readonly storageFile: string | null;
  private readonly coalesceMs: number;
  private readonly maxConsecutiveAutoWakes: number;
  private readonly outboxTtlMs: number;
  private readonly watchTtlMs: number;
  private readonly deliveredTtlMs: number;
  private readonly maxWatches: number;
  private readonly maxOutbox: number;
  private readonly maxDelivered: number;
  private readonly maxFileBytes: number;
  private readonly persistDelayMs: number;
  private readonly retryBackoffMs: readonly number[];
  private readonly now: () => number;

  private readonly watches = new Map<string, WatchEntry>();
  private readonly outbox = new Map<string, OutboxEntry>();
  private readonly delivered = new Map<string, DeliveredEntry>();
  private readonly deliveredByDeliveryId = new Set<string>();
  private readonly reports = new Map<string, {status: MailboxWorkerStatus; expires: number}>();
  private readonly recentlyReported = new Map<string, RecentReportEntry>();
  private readonly consumedTurnIds = new Map<string, number>();
  private readonly suppressedInterrupts = new Map<string, {
    token: string;
    turnId: string | null;
    confirmed: boolean;
    watchIdAtSuppress: string | null;
    watchConsumed: boolean;
    expiresAt: number;
  }>();
  private readonly lastWorkerStatuses = new Map<string, string>();
  private readonly lastWorkerUpdatedAtSec = new Map<string, number>();
  private readonly lastOnlineBots = new Set<string>();

  private readonly autoWakes = new Map<string, number>();
  private readonly autoWakePauseNotified = new Set<string>();
  private readonly flushingBots = new Map<string, Promise<void>>();
  private readonly terminalReads = new Map<string, Promise<void>>();
  private readonly inFlightFallbacks = new Set<string>();
  private readonly inFlightOutboxIds = new Set<string>();

  private retryTimer: NodeJS.Timeout | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private dirty = false;
  private closed = false;

  constructor(private readonly options: BotMailboxOptions) {
    this.storageFile = options.storageFile?.trim() || null;
    this.coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
    this.maxConsecutiveAutoWakes = Math.max(1, options.maxConsecutiveAutoWakes ?? DEFAULT_MAX_CONSECUTIVE_AUTO_WAKES);
    this.outboxTtlMs = Math.max(1_000, options.outboxTtlMs ?? options.offlineRetryMaxAgeMs ?? DEFAULT_OUTBOX_TTL_MS);
    this.watchTtlMs = Math.max(1_000, options.watchTtlMs ?? DEFAULT_WATCH_TTL_MS);
    this.deliveredTtlMs = Math.max(1_000, options.deliveredTtlMs ?? DEFAULT_DELIVERED_TTL_MS);
    this.maxWatches = Math.max(8, options.maxWatches ?? DEFAULT_MAX_WATCHES);
    this.maxOutbox = Math.max(8, options.maxOutbox ?? DEFAULT_MAX_OUTBOX);
    this.maxDelivered = Math.max(16, options.maxDelivered ?? DEFAULT_MAX_DELIVERED);
    this.maxFileBytes = Math.max(16 * 1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.persistDelayMs = Math.max(0, options.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS);
    this.retryBackoffMs = options.retryBackoffMs && options.retryBackoffMs.length > 0
      ? options.retryBackoffMs.map((ms) => Math.max(10, Math.trunc(ms)))
      : DEFAULT_RETRY_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());

    if (this.storageFile) {
      this.loadSync();
    }
    if (this.outbox.size > 0) {
      this.scheduleRetryTimer();
    }
  }

  private backoffMs(attempt: number): number {
    const index = Math.min(Math.max(0, attempt - 1), this.retryBackoffMs.length - 1);
    return this.retryBackoffMs[index] ?? 300_000;
  }

  private loadSync(): void {
    if (!this.storageFile) return;
    try {
      const stat = lstatSync(this.storageFile);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > this.maxFileBytes) return;
      const raw = readFileSync(this.storageFile, "utf8");
      if (!raw || Buffer.byteLength(raw, "utf8") > this.maxFileBytes) return;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1) return;
      const now = this.now();

      if (Array.isArray(parsed.reports)) {
        for (const row of parsed.reports.slice(-this.maxDelivered)) {
          if (Array.isArray(row) && /^[0-9a-f]{64}$/u.test(row[0]) && typeof row[2] === "number" && row[2] > now)
            this.reports.set(row[0], { status: normalizeStatus(row[1]), expires: row[2] });
        }
      }
      if (Array.isArray(parsed.delivered)) {
        for (const item of parsed.delivered) {
          if (!isRecord(item)) continue;
          const dedupKey = typeof item.dedupKey === "string" ? item.dedupKey.trim() : "";
          const deliveryId = typeof item.deliveryId === "string" ? item.deliveryId.trim() : "";
          const workerThreadId = typeof item.workerThreadId === "string" ? item.workerThreadId.trim() : "";
          const botThreadId = typeof item.botThreadId === "string" ? item.botThreadId.trim() : "";
          if (!dedupKey || !deliveryId || !isThreadId(workerThreadId) || !isThreadId(botThreadId)) continue;
          const deliveredAt = normalizePositiveInt(item.deliveredAt, now, 1);
          const expiresAt = normalizePositiveInt(item.expiresAt, deliveredAt + this.deliveredTtlMs, 1);
          if (now >= expiresAt) continue;
          const watchId = typeof item.watchId === "string" && item.watchId.trim() ? item.watchId.trim() : undefined;
          const watchRound = typeof item.watchRound === "number" && Number.isInteger(item.watchRound) && item.watchRound > 0
            ? item.watchRound
            : undefined;
          const workerUpdatedAtSec = normalizeEpochSec(item.workerUpdatedAtSec);
          const entry: DeliveredEntry = {
            dedupKey,
            deliveryId,
            workerThreadId,
            botThreadId,
            ...(watchId ? { watchId } : {}),
            ...(watchRound ? { watchRound } : {}),
            ...(workerUpdatedAtSec > 0 ? { workerUpdatedAtSec } : {}),
            deliveredAt,
            expiresAt,
          };
          this.delivered.set(dedupKey, entry);
          this.deliveredByDeliveryId.add(deliveryId);
        }
      }

      if (Array.isArray(parsed.outbox)) {
        for (const item of parsed.outbox) {
          if (!isRecord(item)) continue;
          const deliveryId = typeof item.deliveryId === "string" ? item.deliveryId.trim() : "";
          const botThreadId = typeof item.botThreadId === "string" ? item.botThreadId.trim() : "";
          if (!deliveryId || !isThreadId(botThreadId) || !Array.isArray(item.entries)) continue;
          if (this.deliveredByDeliveryId.has(deliveryId)) continue;
          const createdAt = normalizePositiveInt(item.createdAt, now, 1);
          const expiresAt = normalizePositiveInt(item.expiresAt, createdAt + this.outboxTtlMs, 1);
          if (now >= expiresAt) continue;
          const entries: BotMailEntry[] = [];
          for (const rawEntry of item.entries) {
            if (!isRecord(rawEntry)) continue;
            const workerThreadId = typeof rawEntry.workerThreadId === "string" ? rawEntry.workerThreadId.trim() : "";
            if (!isThreadId(workerThreadId) || workerThreadId === botThreadId) continue;
            const status = normalizeStatus(rawEntry.status);
            const summary = typeof rawEntry.summary === "string"
              ? sanitizeMailboxText(rawEntry.summary, 420) || fallbackForStatus(status)
              : fallbackForStatus(status);
            const taskLabel = normalizeOptionalLabel(rawEntry.taskLabel, 80);
            const taskTitle = normalizeOptionalLabel(rawEntry.taskTitle, 80);
            const watchId = typeof rawEntry.watchId === "string" && rawEntry.watchId.trim() ? rawEntry.watchId.trim() : undefined;
            const watchRound = typeof rawEntry.watchRound === "number" && Number.isInteger(rawEntry.watchRound) && rawEntry.watchRound > 0
              ? rawEntry.watchRound
              : undefined;
            const taskId = typeof rawEntry.taskId === "string" && rawEntry.taskId.trim() ? rawEntry.taskId.trim() : undefined;
            const taskSeq = typeof rawEntry.taskSeq === "number" && Number.isInteger(rawEntry.taskSeq) && rawEntry.taskSeq > 0
              ? rawEntry.taskSeq
              : undefined;
            const commits = Array.isArray(rawEntry.commits)
              ? sanitizeStructuredList(
                  rawEntry.commits.filter((item): item is string => typeof item === "string"),
                  MAX_REPORT_COMMITS,
                  MAX_REPORT_COMMIT_CHARS,
                )
              : undefined;
            const rollback = typeof rawEntry.rollback === "string"
              ? sanitizeStructuredValue(rawEntry.rollback, MAX_REPORT_ROLLBACK_CHARS) || undefined
              : undefined;
            const artifacts = Array.isArray(rawEntry.artifacts)
              ? sanitizeStructuredList(
                  rawEntry.artifacts.filter((item): item is string => typeof item === "string"),
                  MAX_REPORT_ARTIFACTS,
                  MAX_REPORT_ARTIFACT_CHARS,
                )
              : undefined;
            const workerUpdatedAtSec = normalizeEpochSec(rawEntry.workerUpdatedAtSec);
            entries.push({
              workerThreadId,
              ...(watchId ? { watchId } : {}),
              ...(watchRound ? { watchRound } : {}),
              ...(taskLabel ? { taskLabel } : {}),
              ...(taskId ? { taskId } : {}),
              ...(taskSeq ? { taskSeq } : {}),
              ...(taskTitle ? { taskTitle } : {}),
              status,
              summary,
              ...(commits ? { commits } : {}),
              ...(rollback ? { rollback } : {}),
              ...(artifacts ? { artifacts } : {}),
              reportedBy: normalizeReportedBy(rawEntry.reportedBy),
              createdAt: normalizePositiveInt(rawEntry.createdAt, createdAt, 1),
              ...(workerUpdatedAtSec > 0 ? { workerUpdatedAtSec } : {}),
            });
          }
          if (!entries.length) continue;
          const attempts = normalizePositiveInt(item.attempts, 0, 0, 10_000);
          const nextAttemptAt = normalizePositiveInt(item.nextAttemptAt, now, 0);
          const lastError = normalizeOptionalLabel(item.lastError, 240);
          const pausedReason: OutboxPauseReason | undefined =
            item.pausedReason === "auto_wake_limit" ? "auto_wake_limit" : undefined;
          const pausedAt = pausedReason
            ? normalizePositiveInt(item.pausedAt, now, 1)
            : undefined;
          this.outbox.set(deliveryId, {
            deliveryId,
            botThreadId,
            entries: entries.slice(-DEFAULT_MAX_ENTRIES_PER_OUTBOX),
            createdAt,
            expiresAt,
            attempts,
            nextAttemptAt,
            ...(lastError ? { lastError } : {}),
            ...(pausedReason ? { pausedReason } : {}),
            ...(pausedAt ? { pausedAt } : {}),
          });
          if (pausedReason === "auto_wake_limit") {
            this.autoWakePauseNotified.add(botThreadId);
          }
        }
      }

      if (Array.isArray(parsed.watches)) {
        for (const item of parsed.watches) {
          if (!isRecord(item)) continue;
          const workerThreadId = typeof item.workerThreadId === "string" ? item.workerThreadId.trim() : "";
          const botThreadId = typeof item.botThreadId === "string" ? item.botThreadId.trim() : "";
          if (!isThreadId(workerThreadId) || !isThreadId(botThreadId) || workerThreadId === botThreadId) continue;
          const createdAt = normalizePositiveInt(item.createdAt, now, 1);
          const expiresAt = normalizePositiveInt(item.expiresAt, createdAt + this.watchTtlMs, 1);
          if (now >= expiresAt) continue;
          const watchId = typeof item.watchId === "string" && item.watchId.trim() ? item.watchId.trim() : randomUUID();
          const taskLabel = normalizeOptionalLabel(item.taskLabel, 80);
          const taskTitle = normalizeOptionalLabel(item.taskTitle, 80);
          const taskId = typeof item.taskId === "string" && item.taskId.trim() ? item.taskId.trim() : undefined;
          const taskSeq = typeof item.taskSeq === "number" && Number.isInteger(item.taskSeq) && item.taskSeq > 0
            ? item.taskSeq
            : undefined;
          const pendingRounds = normalizePositiveInt(item.pendingRounds, 1, 1, DEFAULT_MAX_PENDING_ROUNDS);
          const consumedRounds = normalizePositiveInt(item.consumedRounds, 0, 0, 1_000);
          const watch: WatchEntry = {
            watchId,
            workerThreadId,
            botThreadId,
            ...(taskLabel ? { taskLabel } : {}),
            ...(taskId ? { taskId } : {}),
            ...(taskSeq ? { taskSeq } : {}),
            ...(taskTitle ? { taskTitle } : {}),
            sawInProgress: item.sawInProgress === true,
            createdAt,
            expiresAt,
            baselineUpdatedAtSec: normalizeEpochSec(item.baselineUpdatedAtSec),
            pendingRounds,
            ...(consumedRounds > 0 ? { consumedRounds } : {}),
          };
          // Crash-window reconciliation: if Phase 1 already staged the next round into outbox or delivered
          // before Phase 2 decremented/removed the watch, reconcile cleanly on boot.
          while (watch.pendingRounds > 0 && this.hasStagedOrDeliveredWatchRound(watch.watchId, (watch.consumedRounds ?? 0) + 1)) {
            watch.pendingRounds -= 1;
            watch.consumedRounds = (watch.consumedRounds ?? 0) + 1;
          }
          if (watch.pendingRounds <= 0) {
            continue;
          }
          this.watches.set(workerThreadId, watch);
        }
      }

      if (isRecord(parsed.autoWakes)) {
        for (const [botId, count] of Object.entries(parsed.autoWakes)) {
          if (!isThreadId(botId)) continue;
          const normalized = normalizePositiveInt(count, 0, 0, 1_000);
          if (normalized > 0) {
            this.autoWakes.set(botId, normalized);
          }
        }
      }

      this.pruneAll(now);
    } catch {
      // Missing or malformed file starts clean; never block Relay boot.
    }
  }

  private hasStagedOrDeliveredWatchRound(watchId: string, round: number): boolean {
    for (const item of this.outbox.values()) {
      if (item.entries.some((entry) => entry.watchId === watchId && (entry.watchRound ?? 1) === round)) {
        return true;
      }
    }
    for (const item of this.delivered.values()) {
      if (item.watchId === watchId && (item.watchRound ?? 1) === round) {
        return true;
      }
    }
    return false;
  }

  private isAlreadyDeliveredOrQueued(watch: WatchEntry, taskUpdatedAtSec: number): boolean {
    const nextRound = (watch.consumedRounds ?? 0) + 1;
    for (const item of this.outbox.values()) {
      if (item.botThreadId !== watch.botThreadId) continue;
      for (const entry of item.entries) {
        if (entry.workerThreadId !== watch.workerThreadId) continue;
        const earlierRoundOfSameWatch = entry.watchId === watch.watchId && (entry.watchRound ?? 1) < nextRound;
        if (taskUpdatedAtSec > 0 && entry.workerUpdatedAtSec === taskUpdatedAtSec && !earlierRoundOfSameWatch) {
          return true;
        }
        if (entry.watchId === watch.watchId && (entry.watchRound ?? 1) === nextRound) return true;
      }
    }
    for (const item of this.delivered.values()) {
      if (item.botThreadId !== watch.botThreadId || item.workerThreadId !== watch.workerThreadId) continue;
      const earlierRoundOfSameWatch = item.watchId === watch.watchId && (item.watchRound ?? 1) < nextRound;
      if (taskUpdatedAtSec > 0 && item.workerUpdatedAtSec === taskUpdatedAtSec && !earlierRoundOfSameWatch) {
        return true;
      }
      if (item.watchId === watch.watchId && (item.watchRound ?? 1) === nextRound && item.deliveredAt >= watch.createdAt) {
        return true;
      }
    }
    return false;
  }

  private pruneWatches(now: number): boolean {
    let changed = false;
    for (const [workerId, watch] of this.watches) {
      if (now >= watch.expiresAt) {
        this.watches.delete(workerId);
        changed = true;
      }
    }
    while (this.watches.size > this.maxWatches) {
      const oldest = this.watches.keys().next().value;
      if (typeof oldest !== "string") break;
      this.watches.delete(oldest);
      changed = true;
    }
    for (const [workerId, recent] of this.recentlyReported) {
      if (now - recent.reportedAt >= DEFAULT_REPORT_DEDUP_TTL_MS) {
        this.recentlyReported.delete(workerId);
      }
    }
    for (const [turnKey, at] of this.consumedTurnIds) {
      if (now - at >= DEFAULT_REPORT_DEDUP_TTL_MS) {
        this.consumedTurnIds.delete(turnKey);
      }
    }
    for (const [workerId, suppressed] of this.suppressedInterrupts) {
      if (now >= suppressed.expiresAt) {
        this.suppressedInterrupts.delete(workerId);
      }
    }
    return changed;
  }

  private pruneOutbox(now: number): boolean {
    let changed = false;
    for (const [deliveryId, item] of this.outbox) {
      if (now >= item.expiresAt || item.entries.length === 0) {
        this.outbox.delete(deliveryId);
        changed = true;
      }
    }
    while (this.outbox.size > this.maxOutbox) {
      const oldest = this.outbox.keys().next().value;
      if (typeof oldest !== "string") break;
      this.outbox.delete(oldest);
      changed = true;
    }
    return changed;
  }

  private pruneDelivered(now: number): boolean {
    let changed = false;
    for (const [key, item] of this.delivered) {
      if (now >= item.expiresAt) {
        this.delivered.delete(key);
        changed = true;
      }
    }
    while (this.delivered.size > this.maxDelivered) {
      const oldest = this.delivered.keys().next().value;
      if (typeof oldest !== "string") break;
      this.delivered.delete(oldest);
      changed = true;
    }
    if (changed) {
      this.deliveredByDeliveryId.clear();
      for (const item of this.delivered.values()) {
        this.deliveredByDeliveryId.add(item.deliveryId);
      }
    }
    return changed;
  }

  private pruneAutoWakes(): boolean {
    let changed = false;
    while (this.autoWakes.size > DEFAULT_MAX_AUTO_WAKES) {
      const oldest = this.autoWakes.keys().next().value;
      if (typeof oldest !== "string") break;
      this.autoWakes.delete(oldest);
      changed = true;
    }
    return changed;
  }

  private pruneAll(now: number): boolean {
    const a = this.pruneWatches(now);
    const b = this.pruneOutbox(now);
    const c = this.pruneDelivered(now);
    const d = this.pruneAutoWakes();
    return a || b || c || d;
  }

  private buildSerializedPayload(): string {
    const now = this.now();
    this.pruneAll(now);
    const watches: WatchEntry[] = [...this.watches.values()].map((watch) => {
      const taskLabel = normalizeOptionalLabel(watch.taskLabel, 80);
      const taskTitle = normalizeOptionalLabel(watch.taskTitle, 80);
      return {
        watchId: watch.watchId,
        workerThreadId: watch.workerThreadId,
        botThreadId: watch.botThreadId,
        ...(taskLabel ? { taskLabel } : {}),
        ...(watch.taskId ? { taskId: watch.taskId } : {}),
        ...(watch.taskSeq ? { taskSeq: watch.taskSeq } : {}),
        ...(taskTitle ? { taskTitle } : {}),
        sawInProgress: watch.sawInProgress,
        createdAt: watch.createdAt,
        expiresAt: watch.expiresAt,
        baselineUpdatedAtSec: watch.baselineUpdatedAtSec,
        pendingRounds: watch.pendingRounds,
        ...(watch.consumedRounds && watch.consumedRounds > 0 ? { consumedRounds: watch.consumedRounds } : {}),
      };
    });
    const outbox: OutboxEntry[] = [...this.outbox.values()].map((item) => {
      const lastError = normalizeOptionalLabel(item.lastError, 240);
      return {
        deliveryId: item.deliveryId,
        botThreadId: item.botThreadId,
        entries: item.entries.map(sanitizeEntryForPersist),
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        attempts: item.attempts,
        nextAttemptAt: item.nextAttemptAt,
        ...(lastError ? { lastError } : {}),
        ...(item.pausedReason ? { pausedReason: item.pausedReason } : {}),
        ...(item.pausedAt && item.pausedAt > 0 ? { pausedAt: item.pausedAt } : {}),
      };
    });
    const delivered = [...this.delivered.values()];
    const reports: PersistedMailboxPayload["reports"] = [];
    for (const [key, value] of this.reports) {
      if (value.expires > now) reports.push([key, value.status, value.expires]);
    }
    const autoWakes = Object.fromEntries(this.autoWakes.entries());

    const encode = (): string => {
      const payload: PersistedMailboxPayload = {
        version: 1,
        savedAt: now,
        watches,
        outbox,
        delivered, reports,
        autoWakes,
      };
      return `${JSON.stringify(payload, null, 2)}\n`;
    };

    let serialized = encode();
    while (Buffer.byteLength(serialized, "utf8") > this.maxFileBytes) {
      if (reports.length > 0) reports.shift();
      else if (delivered.length > 0) {
        delivered.shift();
      } else if (watches.length > 0) {
        watches.shift();
      } else if (outbox.length > 0) {
        outbox.shift();
      } else {
        break;
      }
      serialized = encode();
    }
    return serialized;
  }

  private schedulePersist(): void {
    if (!this.storageFile || this.closed) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistNow();
    }, this.persistDelayMs);
    this.persistTimer.unref();
  }

  private persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.storageFile) {
      return this.persistChain;
    }
    this.dirty = false;
    const file = this.storageFile;
    const serialized = this.buildSerializedPayload();

    const next = this.persistChain.catch(() => undefined).then(async () => {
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
    this.persistChain = next.catch(() => undefined);
    return next;
  }

  private scheduleRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.closed || this.outbox.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const item of this.outbox.values()) {
      if (this.inFlightOutboxIds.has(item.deliveryId)) continue;
      if (item.pausedReason === "auto_wake_limit") continue;
      if (item.nextAttemptAt < earliest) earliest = item.nextAttemptAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - this.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flushOutbox();
    }, delay);
    this.retryTimer.unref();
  }

  private consumeWatchRound(workerThreadId: string, expectedWatchId: string, completedUpdatedAtSec?: number): void {
    const watch = this.watches.get(workerThreadId);
    if (!watch || watch.watchId !== expectedWatchId) return;
    if (watch.pendingRounds > 1) {
      watch.pendingRounds -= 1;
      watch.consumedRounds = (watch.consumedRounds ?? 0) + 1;
      watch.sawInProgress = false;
      const observedSec = completedUpdatedAtSec && completedUpdatedAtSec > 0
        ? completedUpdatedAtSec
        : this.lastWorkerUpdatedAtSec.get(workerThreadId) ?? 0;
      const fallbackSec = observedSec > 0 ? observedSec : Math.floor(this.now() / 1000);
      watch.baselineUpdatedAtSec = Math.max(watch.baselineUpdatedAtSec, fallbackSec);
    } else {
      this.watches.delete(workerThreadId);
    }
  }

  private stageToOutbox(
    botThreadId: string,
    entries: readonly BotMailEntry[],
    options?: { delayMs?: number; coalesceIntoPending?: boolean },
  ): OutboxEntry | null {
    if (!entries.length) return null;
    const now = this.now();
    this.pruneOutbox(now);
    const sanitized = entries.map(sanitizeEntryForPersist);

    if (options?.coalesceIntoPending && this.coalesceMs > 0) {
      let existingTarget: OutboxEntry | undefined;
      for (const candidate of this.outbox.values()) {
        if (
          candidate.botThreadId === botThreadId &&
          candidate.attempts === 0 &&
          !candidate.lastError &&
          !candidate.pausedReason &&
          now < candidate.nextAttemptAt &&
          !this.inFlightOutboxIds.has(candidate.deliveryId) &&
          candidate.entries.length + sanitized.length <= DEFAULT_MAX_ENTRIES_PER_OUTBOX &&
          formatBotMailNotice([...candidate.entries, ...sanitized]).length <= MAX_REMOTE_MESSAGE_CHARS &&
          now - candidate.createdAt <= this.coalesceMs
        ) {
          existingTarget = candidate;
        }
      }
      if (existingTarget) {
        existingTarget.entries.push(...sanitized);
        existingTarget.expiresAt = Math.max(existingTarget.expiresAt, now + this.outboxTtlMs);
        return existingTarget;
      }
    }

    const deliveryId = randomUUID();
    const item: OutboxEntry = {
      deliveryId,
      botThreadId,
      entries: sanitized.slice(-DEFAULT_MAX_ENTRIES_PER_OUTBOX),
      createdAt: now,
      expiresAt: now + this.outboxTtlMs,
      attempts: 0,
      nextAttemptAt: now + Math.max(0, options?.delayMs ?? 0),
    };
    this.outbox.set(deliveryId, item);
    this.pruneOutbox(now);
    return item;
  }

  private recordDelivered(item: OutboxEntry, deliveredAt: number): void {
    const expiresAt = deliveredAt + this.deliveredTtlMs;
    for (let i = 0; i < item.entries.length; i += 1) {
      const entry = item.entries[i]!;
      const dedupKey = buildDeliveredDedupKey(item.botThreadId, entry, item.deliveryId, i);
      if (this.delivered.has(dedupKey)) {
        this.delivered.delete(dedupKey);
      }
      this.delivered.set(dedupKey, {
        dedupKey,
        deliveryId: item.deliveryId,
        workerThreadId: entry.workerThreadId,
        botThreadId: item.botThreadId,
        ...(entry.watchId ? { watchId: entry.watchId } : {}),
        ...(entry.watchRound && entry.watchRound > 0 ? { watchRound: entry.watchRound } : {}),
        ...(entry.workerUpdatedAtSec && entry.workerUpdatedAtSec > 0 ? { workerUpdatedAtSec: entry.workerUpdatedAtSec } : {}),
        deliveredAt,
        expiresAt,
      });
    }
    this.deliveredByDeliveryId.add(item.deliveryId);
    this.pruneDelivered(deliveredAt);
  }

  watch(input: {
    workerThreadId: string;
    botThreadId: string;
    taskLabel?: string;
    taskId?: string;
    taskSeq?: number;
    taskTitle?: string;
    baselineUpdatedAtSec?: number;
    sameTurn?: boolean;
  }): { watching: boolean; watchId?: string; pendingRounds?: number } {
    if (this.closed) return { watching: false };
    const { workerThreadId, botThreadId } = input;
    if (!workerThreadId || !botThreadId || workerThreadId === botThreadId) {
      throw new Error("派单回信监视参数无效：子对话与 BOT 对话不能相同。");
    }
    const now = this.now();
    this.pruneWatches(now);
    const label = normalizeOptionalLabel(input.taskLabel, 80);
    const taskTitle = normalizeOptionalLabel(input.taskTitle, 80);
    const sawInProgressNow = this.lastWorkerStatuses.get(workerThreadId) === "inProgress";
    const providedBaseline = normalizeEpochSec(input.baselineUpdatedAtSec);
    const knownBaseline = this.lastWorkerUpdatedAtSec.get(workerThreadId) ?? 0;
    const baselineUpdatedAtSec = providedBaseline > 0 ? providedBaseline : knownBaseline;

    const existing = this.watches.get(workerThreadId);
    if (existing && existing.botThreadId === botThreadId && now < existing.expiresAt) {
      const nextRounds = input.sameTurn === true
        ? existing.pendingRounds
        : Math.min(DEFAULT_MAX_PENDING_ROUNDS, existing.pendingRounds + 1);
      const updated: WatchEntry = {
        ...existing,
        ...(label ? { taskLabel: label } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.taskSeq ? { taskSeq: input.taskSeq } : {}),
        ...(taskTitle ? { taskTitle } : {}),
        sawInProgress: existing.sawInProgress || sawInProgressNow,
        expiresAt: now + this.watchTtlMs,
        pendingRounds: nextRounds,
      };
      this.watches.delete(workerThreadId);
      this.watches.set(workerThreadId, updated);
      this.schedulePersist();
      return { watching: true, watchId: updated.watchId, pendingRounds: updated.pendingRounds };
    }

    if (existing) {
      this.watches.delete(workerThreadId);
    }
    this.recentlyReported.delete(workerThreadId);
    const watch: WatchEntry = {
      watchId: randomUUID(),
      workerThreadId,
      botThreadId,
      ...(label ? { taskLabel: label } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.taskSeq ? { taskSeq: input.taskSeq } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      sawInProgress: sawInProgressNow,
      createdAt: now,
      expiresAt: now + this.watchTtlMs,
      baselineUpdatedAtSec,
      pendingRounds: 1,
    };
    this.watches.set(workerThreadId, watch);
    this.pruneWatches(now);
    this.schedulePersist();
    return { watching: true, watchId: watch.watchId, pendingRounds: watch.pendingRounds };
  }

  reportDone(input: {
    turnId?: string;
    dedupeKey?: string;
    workerThreadId: string;
    summary: string;
    status?: "completed" | "failed" | "blocked" | "needs_you" | "interrupted";
    commits?: string[];
    rollback?: string;
    artifacts?: string[];
    botThreadId?: string;
    taskLabel?: string;
    taskId?: string;
    taskSeq?: number;
    taskTitle?: string;
  }): { accepted: boolean; coalesced: boolean; botThreadId: string | null; duplicate?: boolean } {
    if (this.closed) return { accepted: false, coalesced: false, botThreadId: null };
    const now = this.now();
    this.pruneWatches(now);
    const watch = this.watches.get(input.workerThreadId);
    const targetBotId = watch?.botThreadId ?? (input.botThreadId && input.botThreadId !== input.workerThreadId ? input.botThreadId : null);
    if (!targetBotId) {
      return { accepted: false, coalesced: false, botThreadId: null };
    }
    const status = normalizeStatus(input.status);
    const recent = this.recentlyReported.get(input.workerThreadId);
    const round = input.turnId || input.dedupeKey;
    const key = round && createHash("sha256").update(JSON.stringify([targetBotId,input.workerThreadId,round])).digest("hex");
    const recorded = key ? this.reports.get(key) : undefined;
    const previous = key ? (recorded && recorded.expires > now ? recorded.status : undefined)
      : (!watch && recent?.awaitingTurnCompleted && recent.botThreadId === targetBotId ? recent.status : undefined);
    if (suppressReport(previous, status)) {
      return { accepted: false, coalesced: false, botThreadId: targetBotId, duplicate: true };
    }
    const observedUpdatedAtSec = this.lastWorkerUpdatedAtSec.get(input.workerThreadId) ?? 0;
    const watchRound = watch ? (watch.consumedRounds ?? 0) + 1 : undefined;
    if (watch) {
      this.consumeWatchRound(input.workerThreadId, watch.watchId, observedUpdatedAtSec);
      this.schedulePersist();
    }
    if (key) {
      this.reports.delete(key);
      this.reports.set(key, { status, expires: now + this.deliveredTtlMs });
      if (this.reports.size > this.maxDelivered) this.reports.delete(this.reports.keys().next().value!);
    }
    this.recentlyReported.set(input.workerThreadId, {
      status, botThreadId: targetBotId,
      reportedAt: now,
      awaitingTurnCompleted: true,
      awaitingTerminalSnapshot: true,
      reportedUpdatedAtSec: observedUpdatedAtSec,
    });

    const summary = extractThreeSentenceSummary(input.summary, fallbackForStatus(status));
    const resolvedTaskLabel = normalizeOptionalLabel(input.taskLabel, 80) ?? watch?.taskLabel;
    const commits = sanitizeStructuredList(input.commits, MAX_REPORT_COMMITS, MAX_REPORT_COMMIT_CHARS);
    const rollback = typeof input.rollback === "string"
      ? sanitizeStructuredValue(input.rollback, MAX_REPORT_ROLLBACK_CHARS) || undefined
      : undefined;
    const artifacts = sanitizeStructuredList(input.artifacts, MAX_REPORT_ARTIFACTS, MAX_REPORT_ARTIFACT_CHARS);
    const resolvedTaskId = input.taskId ?? watch?.taskId;
    const resolvedTaskSeq = input.taskSeq ?? watch?.taskSeq;
    const resolvedTaskTitle = normalizeOptionalLabel(input.taskTitle, 80) ?? watch?.taskTitle;
    const entry: BotMailEntry = {
      workerThreadId: input.workerThreadId,
      ...(watch?.watchId ? { watchId: watch.watchId } : {}),
      ...(watchRound ? { watchRound } : {}),
      ...(resolvedTaskLabel ? { taskLabel: resolvedTaskLabel } : {}),
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      ...(resolvedTaskSeq ? { taskSeq: resolvedTaskSeq } : {}),
      ...(resolvedTaskTitle ? { taskTitle: resolvedTaskTitle } : {}),
      status,
      summary,
      ...(commits ? { commits } : {}),
      ...(rollback ? { rollback } : {}),
      ...(artifacts ? { artifacts } : {}),
      reportedBy: "worker_tool",
      createdAt: now,
      ...(observedUpdatedAtSec > 0 ? { workerUpdatedAtSec: observedUpdatedAtSec } : {}),
    };
    // Delay transport only. The watch consumption and complete report must
    // be in the same durable image even if Relay exits inside the merge window.
    this.stageToOutbox(targetBotId, [entry], { delayMs: this.coalesceMs, coalesceIntoPending: true });
    this.schedulePersist();
    this.scheduleRetryTimer();
    this.notifyEntryRecorded(targetBotId, entry);
    return { accepted: true, coalesced: true, botThreadId: targetBotId };
  }

  private notifyEntryRecorded(botThreadId: string, entry: BotMailEntry): void {
    try {
      this.options.onEntryRecorded?.(botThreadId, entry);
    } catch {
      // Never let external observer errors break mailbox buffering, persistence, or flushing.
    }
  }

  onUserMessage(botThreadId: string): void {
    if (!botThreadId || this.closed) return;
    let changed = this.autoWakes.delete(botThreadId);
    this.autoWakePauseNotified.delete(botThreadId);
    let resumedAny = false;
    const now = this.now();
    for (const item of this.outbox.values()) {
      if (item.botThreadId === botThreadId && item.pausedReason === "auto_wake_limit") {
        delete item.pausedReason;
        delete item.pausedAt;
        delete item.lastError;
        item.nextAttemptAt = now;
        resumedAny = true;
        changed = true;
      }
    }
    if (changed) {
      this.schedulePersist();
    }
    if (resumedAny) {
      void this.flushOutbox({ botThreadId, force: true, bypassCoalesce: true });
    }
  }

  getMaxConsecutiveAutoWakes(): number {
    return this.maxConsecutiveAutoWakes;
  }

  pausedOutboxCount(botThreadId?: string): number {
    this.pruneOutbox(this.now());
    let total = 0;
    for (const item of this.outbox.values()) {
      if (item.pausedReason !== "auto_wake_limit") continue;
      if (botThreadId && item.botThreadId !== botThreadId) continue;
      total += item.entries.length;
    }
    return total;
  }

  getConsecutiveAutoWakes(botThreadId: string): number {
    return this.autoWakes.get(botThreadId) ?? 0;
  }

  unwatch(workerThreadId: string, botThreadId: string): boolean {
    if (this.watches.get(workerThreadId)?.botThreadId !== botThreadId) return false;
    this.watches.delete(workerThreadId);
    this.schedulePersist();
    return true;
  }

  hasWatch(workerThreadId: string): boolean {
    return this.watches.has(workerThreadId);
  }

  getWatch(workerThreadId: string): WatchEntry | undefined {
    const watch = this.watches.get(workerThreadId);
    return watch ? { ...watch } : undefined;
  }

  pendingRetryCount(botThreadId: string): number {
    this.pruneOutbox(this.now());
    let total = 0;
    for (const item of this.outbox.values()) {
      if (item.botThreadId === botThreadId) {
        total += item.entries.length;
      }
    }
    return total;
  }

  outboxItems(botThreadId?: string): OutboxEntry[] {
    this.pruneOutbox(this.now());
    const result: OutboxEntry[] = [];
    for (const item of this.outbox.values()) {
      if (!botThreadId || item.botThreadId === botThreadId) {
        result.push({ ...item, entries: [...item.entries] });
      }
    }
    return result;
  }

  deliveredCount(): number {
    this.pruneDelivered(this.now());
    return this.delivered.size;
  }

  beginSuppressedInterrupt(workerThreadId: string, turnId?: string | null): string {
    const token = randomUUID();
    if (this.closed || !workerThreadId) return token;
    const now = this.now();
    this.pruneWatches(now);
    const existingWatch = this.watches.get(workerThreadId);
    this.suppressedInterrupts.set(workerThreadId, {
      token,
      turnId: typeof turnId === "string" && turnId.trim() ? turnId.trim() : null,
      confirmed: false,
      watchIdAtSuppress: existingWatch?.watchId ?? null,
      watchConsumed: false,
      expiresAt: now + DEFAULT_SUPPRESSED_INTERRUPT_TTL_MS,
    });
    return token;
  }

  confirmSuppressedInterrupt(workerThreadId: string, token: string, turnId?: string | null): void {
    if (this.closed || !workerThreadId) return;
    const now = this.now();
    const existing = this.suppressedInterrupts.get(workerThreadId);
    const cleanTurnId = typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    if (existing && existing.token === token) {
      existing.confirmed = true;
      if (cleanTurnId) existing.turnId = cleanTurnId;
      existing.expiresAt = now + DEFAULT_SUPPRESSED_INTERRUPT_TTL_MS;
      if (!existing.watchConsumed && existing.watchIdAtSuppress) {
        this.consumeWatchRound(workerThreadId, existing.watchIdAtSuppress);
        existing.watchConsumed = true;
        this.schedulePersist();
      }
      return;
    }
    const existingWatch = this.watches.get(workerThreadId);
    const watchIdAtSuppress = existingWatch?.watchId ?? null;
    if (watchIdAtSuppress) {
      this.consumeWatchRound(workerThreadId, watchIdAtSuppress);
      this.schedulePersist();
    }
    this.suppressedInterrupts.set(workerThreadId, {
      token,
      turnId: cleanTurnId,
      confirmed: true,
      watchIdAtSuppress,
      watchConsumed: Boolean(watchIdAtSuppress),
      expiresAt: now + DEFAULT_SUPPRESSED_INTERRUPT_TTL_MS,
    });
  }

  cancelSuppressedInterrupt(workerThreadId: string, token: string): void {
    const existing = this.suppressedInterrupts.get(workerThreadId);
    if (existing && existing.token === token && !existing.confirmed) {
      this.suppressedInterrupts.delete(workerThreadId);
    }
  }

  private matchSuppressedInterrupt(
    workerThreadId: string,
    turnId: string | null | undefined,
    now: number,
  ) {
    const entry = this.suppressedInterrupts.get(workerThreadId);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
      this.suppressedInterrupts.delete(workerThreadId);
      return null;
    }
    if (entry.turnId && turnId && entry.turnId !== turnId) {
      return null;
    }
    return entry;
  }

  async onWorkerTurnCompleted(input: {
    workerThreadId: string;
    status: string;
    errorText?: string | null;
    turnId?: string | null;
  }): Promise<void> {
    if (this.closed || !TERMINAL_STATUSES.has(input.status)) return;
    const id = input.workerThreadId;
    const prior = this.terminalReads.get(id);
    const watchId = this.watches.get(id)?.watchId;
    // A second terminal can arrive while the first turn's history is still in
    // flight. Serialize only this worker; never apply a late event to a new watch.
    const run = prior
      ? prior.then(() => {
          if (this.watches.get(id)?.watchId === watchId) return this.handleTerminal(input);
        })
      : this.handleTerminal(input);
    this.terminalReads.set(id, run);
    try { await run; }
    finally { if (this.terminalReads.get(id) === run) this.terminalReads.delete(id); }
  }

  private async handleTerminal(input: Parameters<BotMailbox["onWorkerTurnCompleted"]>[0]): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    this.pruneWatches(now);
    // A previously full / temporarily unavailable recipient may now accept mail.
    // Do not bypass merge windows or paused/uncertain Bridge queues.
    if ([...this.outbox.values()].some(item => item.botThreadId === input.workerThreadId && item.lastError && !item.pausedReason)) {
      void this.flushOutbox({ botThreadId: input.workerThreadId, force: true });
    }
    const turnKey = input.turnId ? `${input.workerThreadId}:${input.turnId}` : null;
    if (turnKey && this.consumedTurnIds.has(turnKey)) return;
    if (input.status === "interrupted") {
      const suppressed = this.matchSuppressedInterrupt(input.workerThreadId, input.turnId, now);
      if (suppressed) {
        if (turnKey) this.consumedTurnIds.set(turnKey, now);
        if (!suppressed.watchConsumed && suppressed.watchIdAtSuppress) {
          this.consumeWatchRound(input.workerThreadId, suppressed.watchIdAtSuppress);
          suppressed.watchConsumed = true;
          this.schedulePersist();
        }
        return;
      }
    }
    const recent = this.recentlyReported.get(input.workerThreadId);
    if (recent?.awaitingTurnCompleted) {
      // Consume only the turn-completed suppression for this round; retain terminal-snapshot
      // suppression while an active watch still needs it, or delete immediately if unwatched.
      recent.awaitingTurnCompleted = false;
      if (!recent.awaitingTerminalSnapshot || !this.watches.has(input.workerThreadId)) {
        this.recentlyReported.delete(input.workerThreadId);
      }
      if (turnKey) this.consumedTurnIds.set(turnKey, now);
      return;
    }
    const watch = this.watches.get(input.workerThreadId);
    if (!watch || this.inFlightFallbacks.has(input.workerThreadId)) return;
    if (input.status !== "interrupted") {
      this.suppressedInterrupts.delete(input.workerThreadId);
    }
    await this.deliverFallback(
      watch,
      normalizeStatus(input.status),
      "host_turn_completed",
      input.errorText,
      undefined,
      turnKey,
    );
  }

  async onSnapshot(tasks: readonly SnapshotTaskLike[]): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    const pruned = this.pruneAll(now);
    if (pruned) this.schedulePersist();

    const readyFallbacks: Array<{ watch: WatchEntry; status: MailboxWorkerStatus; updatedAtSec: number }> = [];
    const seenIds = new Set<string>();
    const newlyOnlineBots = new Set<string>();

    for (const task of tasks) {
      if (typeof task.id !== "string" || typeof task.status !== "string") continue;
      seenIds.add(task.id);
      const prevStatus = this.lastWorkerStatuses.get(task.id);
      this.lastWorkerStatuses.set(task.id, task.status);
      const taskUpdatedAtSec = normalizeEpochSec(task.updatedAt);
      if (taskUpdatedAtSec > 0) {
        this.lastWorkerUpdatedAtSec.set(task.id, taskUpdatedAtSec);
      }
      if (task.online === true) {
        if (!this.lastOnlineBots.has(task.id)) {
          this.lastOnlineBots.add(task.id);
          newlyOnlineBots.add(task.id);
        }
      } else if (task.online === false) {
        this.lastOnlineBots.delete(task.id);
      }

      const watch = this.watches.get(task.id);
      if (task.status === "inProgress") {
        const recent = this.recentlyReported.get(task.id);
        if (
          recent &&
          !recent.awaitingTerminalSnapshot &&
          prevStatus !== undefined &&
          TERMINAL_STATUSES.has(prevStatus)
        ) {
          this.recentlyReported.delete(task.id);
        }
        if (watch && !watch.sawInProgress) {
          watch.sawInProgress = true;
          this.schedulePersist();
        }
      } else if (TERMINAL_STATUSES.has(task.status)) {
        // Empty, initialized cards also use "completed". They have no terminal turn.
        if (task.status === "completed" && (task.completionSource === "missing" || task.lastCompletedAt === null)) continue;
        if (!watch) {
          const recent = this.recentlyReported.get(task.id);
          if (recent?.awaitingTerminalSnapshot) {
            recent.awaitingTerminalSnapshot = false;
            if (!recent.awaitingTurnCompleted) {
              this.recentlyReported.delete(task.id);
            }
          }
        } else if (!this.inFlightFallbacks.has(task.id)) {
          const sawTransition = prevStatus === "inProgress" || watch.sawInProgress;
          const restartWindowCompleted =
            taskUpdatedAtSec > 0 &&
            taskUpdatedAtSec > watch.baselineUpdatedAtSec &&
            taskUpdatedAtSec >= Math.floor(watch.createdAt / 1000);
          if (sawTransition || restartWindowCompleted) {
            const suppressed = task.status === "interrupted"
              ? this.matchSuppressedInterrupt(task.id, null, now)
              : null;
            const recent = this.recentlyReported.get(task.id);
            if (suppressed) {
              if (!suppressed.watchConsumed && suppressed.watchIdAtSuppress && watch.watchId === suppressed.watchIdAtSuppress) {
                this.consumeWatchRound(task.id, suppressed.watchIdAtSuppress, taskUpdatedAtSec > 0 ? taskUpdatedAtSec : undefined);
                suppressed.watchConsumed = true;
                this.schedulePersist();
              } else if (watch.sawInProgress || (taskUpdatedAtSec > 0 && taskUpdatedAtSec > watch.baselineUpdatedAtSec)) {
                watch.sawInProgress = false;
                if (taskUpdatedAtSec > watch.baselineUpdatedAtSec) {
                  watch.baselineUpdatedAtSec = taskUpdatedAtSec;
                }
                this.schedulePersist();
              }
            } else if (recent?.awaitingTerminalSnapshot) {
              // Suppress duplicate host fallback for a round already reported by worker_tool
              // without discarding awaitingTurnCompleted if turn.completed hasn't arrived yet.
              recent.awaitingTerminalSnapshot = false;
              if (!recent.awaitingTurnCompleted) {
                this.recentlyReported.delete(task.id);
              }
              let watchChanged = false;
              if (watch.sawInProgress) {
                watch.sawInProgress = false;
                watchChanged = true;
              }
              if (taskUpdatedAtSec > watch.baselineUpdatedAtSec) {
                watch.baselineUpdatedAtSec = taskUpdatedAtSec;
                watchChanged = true;
              }
              if (watchChanged) {
                this.schedulePersist();
              }
            } else if (this.isAlreadyDeliveredOrQueued(watch, taskUpdatedAtSec)) {
              if (watch.pendingRounds === 1) {
                this.watches.delete(task.id);
                this.schedulePersist();
              }
            } else {
              readyFallbacks.push({
                watch: { ...watch },
                status: normalizeStatus(task.status),
                updatedAtSec: taskUpdatedAtSec,
              });
            }
          }
        }
      }
    }

    while (this.lastWorkerStatuses.size > 2_000) {
      const oldest = this.lastWorkerStatuses.keys().next().value;
      if (typeof oldest !== "string") break;
      if (!seenIds.has(oldest)) {
        this.lastWorkerStatuses.delete(oldest);
        this.lastWorkerUpdatedAtSec.delete(oldest);
      } else {
        break;
      }
    }

    for (const { watch, status, updatedAtSec } of readyFallbacks) {
      await this.deliverFallback(watch, status, "host_snapshot", null, updatedAtSec > 0 ? updatedAtSec : undefined);
    }

    const outboxBots = new Set<string>();
    for (const item of this.outbox.values()) {
      if (
        item.pausedReason === "auto_wake_limit" &&
        (this.autoWakes.get(item.botThreadId) ?? 0) >= this.maxConsecutiveAutoWakes
      ) {
        continue;
      }
      outboxBots.add(item.botThreadId);
    }
    for (const botId of outboxBots) {
      if (!this.options.isBotOnline || this.options.isBotOnline(botId)) {
        const justCameOnline = newlyOnlineBots.has(botId) || !this.lastOnlineBots.has(botId);
        if (justCameOnline) this.lastOnlineBots.add(botId);
        void this.flushOutbox({ botThreadId: botId, force: justCameOnline });
      } else {
        this.lastOnlineBots.delete(botId);
      }
    }
  }

  onMachineConnected(): void {
    if (this.closed) return;
    if (this.pruneOutbox(this.now())) {
      this.schedulePersist();
    }
    void this.flushOutbox({ force: true });
  }

  private async deliverFallback(
    watch: WatchEntry,
    status: MailboxWorkerStatus,
    reportedBy: "host_turn_completed" | "host_snapshot",
    errorText?: string | null,
    workerUpdatedAtSec?: number,
    turnKey?: string | null,
  ): Promise<void> {
    if (this.closed || this.inFlightFallbacks.has(watch.workerThreadId)) return;
    this.inFlightFallbacks.add(watch.workerThreadId);
    const startedAt = this.now();
    try {
      let replyText: string | null = null;
      if (this.options.readWorkerLastReply) {
        try {
          replyText = await this.options.readWorkerLastReply(watch.workerThreadId, turnKey?.slice(watch.workerThreadId.length + 1));
        } catch {
          replyText = null;
        }
      }
      if (this.closed) return;
      const current = this.watches.get(watch.workerThreadId);
      if (!current || current.watchId !== watch.watchId) return;
      // Active worker report may have arrived while reading the worker thread.
      const recent = this.recentlyReported.get(watch.workerThreadId);
      if (recent !== undefined && recent.reportedAt >= startedAt) return;

      const resolvedUpdatedAtSec = workerUpdatedAtSec ?? this.lastWorkerUpdatedAtSec.get(watch.workerThreadId) ?? 0;
      if (this.isAlreadyDeliveredOrQueued(current, turnKey ? 0 : resolvedUpdatedAtSec)) {
        if (current.pendingRounds === 1) {
          this.watches.delete(watch.workerThreadId);
          this.schedulePersist();
        }
        return;
      }

      const fallback = fallbackForStatus(status, errorText);
      const summary = replyText && replyText.trim()
        ? extractThreeSentenceSummary(replyText, fallback)
        : fallback;

      const now = this.now();
      const entry: BotMailEntry = {
        workerThreadId: current.workerThreadId,
        watchId: current.watchId,
        watchRound: (current.consumedRounds ?? 0) + 1,
        ...(current.taskLabel ? { taskLabel: current.taskLabel } : {}),
        ...(current.taskId ? { taskId: current.taskId } : {}),
        ...(current.taskSeq ? { taskSeq: current.taskSeq } : {}),
        ...(current.taskTitle ? { taskTitle: current.taskTitle } : {}),
        status,
        summary,
        reportedBy,
        createdAt: now,
        ...(resolvedUpdatedAtSec > 0 ? { workerUpdatedAtSec: resolvedUpdatedAtSec } : {}),
      };
      // Phase 1: Stage into persistent outbox and commit to disk BEFORE modifying watch state.
      this.stageToOutbox(current.botThreadId, [entry], {
        delayMs: this.coalesceMs,
        coalesceIntoPending: this.coalesceMs > 0,
      });
      await this.persistNow().catch(() => undefined);
      if (this.closed) {
        this.notifyEntryRecorded(current.botThreadId, entry);
        return;
      }

      // Phase 2: Decrement or remove watch now that outbox is safely persisted,
      // then notify observers so Fleet.snapshot() observes the updated watch state.
      this.consumeWatchRound(current.workerThreadId, current.watchId, resolvedUpdatedAtSec);
      if (turnKey) {
        this.consumedTurnIds.set(turnKey, now);
      }
      this.schedulePersist();
      this.notifyEntryRecorded(current.botThreadId, entry);

      if (this.coalesceMs === 0) {
        await this.flushOutbox({ botThreadId: current.botThreadId, force: true });
      } else {
        this.scheduleRetryTimer();
      }
    } finally {
      this.inFlightFallbacks.delete(watch.workerThreadId);
    }
  }

  async checkpoint(): Promise<void> {
    if (this.storageFile && this.dirty) await this.persistNow();
    else await this.persistChain;
  }

  async flushBot(botThreadId: string): Promise<void> {
    if (this.closed) return;
    await this.checkpoint();
    await this.flushOutbox({ botThreadId, force: true, bypassCoalesce: true });
  }

  async flushOutbox(options: { botThreadId?: string; force?: boolean; bypassCoalesce?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    if (this.pruneAll(now)) {
      this.schedulePersist();
    }
    const targetBots = new Set<string>();
    for (const item of this.outbox.values()) {
      if (options.botThreadId && item.botThreadId !== options.botThreadId) continue;
      targetBots.add(item.botThreadId);
    }
    if (!targetBots.size) {
      this.scheduleRetryTimer();
      return;
    }
    await Promise.all(
      [...targetBots].map((botId) =>
        this.flushBotOutboxQueue(botId, options.force === true, options.bypassCoalesce === true),
      ),
    );
    this.scheduleRetryTimer();
  }

  private deferDelivery(item: OutboxEntry, reason: string): void {
    item.attempts += 1;
    item.lastError = reason;
    item.nextAttemptAt = this.now() + this.backoffMs(item.attempts);
    this.schedulePersist();
    if (item.attempts === 3) {
      const ids = [...new Set(item.entries.flatMap(entry => entry.taskId ? [entry.taskId] : []))];
      try { this.options.onDeliveryDelayed?.(item.botThreadId, ids); }
      catch { /* Notification failure must not stop transport retries. */ }
    }
  }

  private flushBotOutboxQueue(botThreadId: string, force: boolean, bypassCoalesce: boolean): Promise<void> {
    const prior = this.flushingBots.get(botThreadId);
    const execute = async (): Promise<void> => {
      if (this.closed) return;
      const candidateIds = [...this.outbox.values()]
        .filter((item) => item.botThreadId === botThreadId)
        .map((item) => item.deliveryId);

      for (const deliveryId of candidateIds) {
        if (this.closed) return;
        const item = this.outbox.get(deliveryId);
        if (!item || this.inFlightOutboxIds.has(deliveryId)) continue;
        const now = this.now();
        if (now >= item.expiresAt || !item.entries.length) {
          this.outbox.delete(deliveryId);
          this.schedulePersist();
          continue;
        }
        const inInitialCoalesceWindow = item.attempts === 0 && !item.lastError && now < item.nextAttemptAt;
        if (inInitialCoalesceWindow && !bypassCoalesce) {
          continue;
        }
        if (!force && now < item.nextAttemptAt) {
          continue;
        }
        if (this.deliveredByDeliveryId.has(deliveryId)) {
          this.outbox.delete(deliveryId);
          this.schedulePersist();
          continue;
        }
        const wakes = this.autoWakes.get(botThreadId) ?? 0;
        if (wakes >= this.maxConsecutiveAutoWakes) {
          if (item.pausedReason !== "auto_wake_limit") {
            const pauseTtl = Math.max(this.outboxTtlMs, DEFAULT_PAUSED_OUTBOX_MIN_TTL_MS);
            item.pausedReason = "auto_wake_limit";
            item.pausedAt = item.pausedAt ?? now;
            item.expiresAt = Math.max(item.expiresAt, now + pauseTtl);
            item.lastError = `已达连续自动唤醒上限（${this.maxConsecutiveAutoWakes} 次），等待用户回复后自动补发`;
            this.schedulePersist();
          }
          if (!this.autoWakePauseNotified.has(botThreadId)) {
            this.autoWakePauseNotified.add(botThreadId);
            this.notifyAutoWakePaused(botThreadId);
          }
          continue;
        }
        if (item.pausedReason === "auto_wake_limit") {
          delete item.pausedReason;
          delete item.pausedAt;
          delete item.lastError;
          this.schedulePersist();
        }
        if (this.options.isBotOnline && !this.options.isBotOnline(botThreadId)) {
          this.deferDelivery(item, "BOT 所在电脑当前离线");
          continue;
        }

        const noticeText = formatBotMailNotice(item.entries);
        // Legacy batches beyond the Bridge's hard limit could never be accepted.
        // Keep the original delivery ID for the first entry; persist the split
        // before transport so a restart cannot allocate a second set of IDs.
        if (noticeText.length > MAX_REMOTE_MESSAGE_CHARS && item.entries.length > 1) {
          const rest = item.entries.splice(1);
          for (const entry of rest) this.stageToOutbox(botThreadId, [entry]);
          item.nextAttemptAt = this.now();
          await this.persistNow();
          continue;
        }
        this.inFlightOutboxIds.add(deliveryId);
        try {
          await this.options.enqueueBotNotice(botThreadId, noticeText, deliveryId);
          const deliveredAt = this.now();
          this.outbox.delete(deliveryId);
          this.recordDelivered(item, deliveredAt);
          if (!this.closed) {
            this.autoWakes.set(botThreadId, wakes + 1);
            this.pruneAutoWakes();
          }
          this.schedulePersist();
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error ?? "投递失败");
          this.deferDelivery(item, sanitizeMailboxText(rawMsg, 240) || "投递失败");
        } finally {
          this.inFlightOutboxIds.delete(deliveryId);
        }
      }
    };
    const run = (prior ? prior.catch(() => undefined).then(execute) : execute()).finally(() => {
      if (this.flushingBots.get(botThreadId) === run) {
        this.flushingBots.delete(botThreadId);
      }
    });
    this.flushingBots.set(botThreadId, run);
    return run;
  }

  private notifyAutoWakePaused(botThreadId: string): void {
    let heldCount = 0;
    let entryCount = 0;
    const taskIdSet = new Set<string>();
    const workerIdSet = new Set<string>();
    for (const item of this.outbox.values()) {
      if (item.botThreadId !== botThreadId) continue;
      if (item.pausedReason !== "auto_wake_limit" && (this.autoWakes.get(botThreadId) ?? 0) < this.maxConsecutiveAutoWakes) {
        continue;
      }
      heldCount += 1;
      entryCount += item.entries.length;
      for (const entry of item.entries) {
        if (entry.taskId) taskIdSet.add(entry.taskId);
        if (entry.workerThreadId) workerIdSet.add(entry.workerThreadId);
      }
    }
    const event: AutoWakePausedEvent = {
      botThreadId,
      limit: this.maxConsecutiveAutoWakes,
      heldCount,
      entryCount,
      taskIds: [...taskIdSet],
      workerThreadIds: [...workerIdSet],
    };
    console.warn(
      `[bot-mailbox] auto-wake limit reached; pausing outbox bot=${botThreadId} limit=${event.limit} heldBatches=${event.heldCount} heldEntries=${event.entryCount} tasks=${event.taskIds.length}`,
    );
    try {
      this.options.onAutoWakePaused?.(event);
    } catch {
      // Never let observer failures disrupt mailbox persistence.
    }
  }

  /**
   * Flush pending persistence to disk without promoting active coalesce buckets.
   */
  async flush(): Promise<void> {
    if (!this.storageFile) return;
    if (this.dirty || this.persistTimer) {
      await this.persistNow();
    } else {
      await this.persistChain;
    }
  }

  /**
   * Graceful shutdown barrier: convert all pending 2s coalesce buckets into durable outbox
   * entries and atomically flush the mailbox file before sockets are torn down.
   */
  async flushForShutdown(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    // No remaining coalescing window across graceful shutdown.
    for (const item of this.outbox.values()) {
      if (!item.attempts && !item.lastError && !item.pausedReason) item.nextAttemptAt = this.now();
    }
    if (!this.storageFile) return;
    if (this.dirty || this.persistTimer || this.watches.size > 0 || this.outbox.size > 0 || this.delivered.size > 0) {
      await this.persistNow();
    } else {
      await this.persistChain;
    }
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.watches.clear();
    this.outbox.clear();
    this.delivered.clear();
    this.deliveredByDeliveryId.clear();
    this.recentlyReported.clear();
    this.reports.clear();
    this.consumedTurnIds.clear();
    this.suppressedInterrupts.clear();
    this.lastWorkerStatuses.clear();
    this.lastWorkerUpdatedAtSec.clear();
    this.lastOnlineBots.clear();
    this.autoWakes.clear();
    this.autoWakePauseNotified.clear();
    this.terminalReads.clear();
    this.inFlightFallbacks.clear();
    this.inFlightOutboxIds.clear();
  }
}
