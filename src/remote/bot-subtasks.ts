import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BOT_MAIL_NOTICE_PREFIX } from "../shared/bot-quiet.js";
import { officeBotId } from "../shared/project-office.js";
import { isTaskItemId } from "../shared/task-items.js";
import { isInstanceId, isRecord, isThreadId } from "./protocol.js";
import { sanitizeCachedText } from "./thread-snapshot-cache.js";

export type BotSubtaskSource = "task_link" | "dispatch" | "report" | "office_dispatch" | "backfill";

export type BotSubtaskRecordedStatus =
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "needs_you"
  | "interrupted";

export type BotSubtaskProvider =
  | "gemini-mcp"
  | "codex"
  | "pi"
  | "antigravity"
  | "opencode"
  | "external"
  | "worker";

export interface BotSubtaskBinding {
  childThreadId: string;
  botThreadId: string;
  botId?: string;
  botName?: string;
  botMachineId?: string;
  label?: string;
  dispatchedAt: number;
  updatedAt: number;
  source: BotSubtaskSource;
  round?: number;
  roundStartedAt?: number;
  completedAt?: number;
  lastStatus?: BotSubtaskRecordedStatus;
  explicitReportStatus?: boolean;
  provider?: BotSubtaskProvider;
  model?: string;
  taskId?: string;
  taskSeq?: number;
  summary?: string;
  failureReason?: string;
  resultHint?: string;
}

export interface BotSubtaskBindInput {
  childThreadId: string;
  botThreadId: string;
  botId?: string;
  botName?: string;
  botMachineId?: string;
  label?: string;
  dispatchedAt?: number;
  updatedAt?: number;
  source: BotSubtaskSource;
  markRunning?: boolean;
  sameTurn?: boolean;
  lastStatus?: BotSubtaskRecordedStatus;
  explicitReportStatus?: boolean;
  provider?: BotSubtaskProvider;
  model?: string;
  taskId?: string;
  taskSeq?: number;
  summary?: string;
  failureReason?: string;
  resultHint?: string;
}

export interface BotSubtaskOutcomeInput {
  childThreadId: string;
  botThreadId?: string;
  status: Exclude<BotSubtaskRecordedStatus, "running">;
  summary?: string;
  artifacts?: readonly string[];
  explicitReportStatus?: boolean;
  taskId?: string;
  taskSeq?: number;
  label?: string;
  updatedAt?: number;
}

export interface BotMetadataSyncInput {
  previousThreadIds?: readonly string[];
  botThreadId: string;
  botId?: string;
  botName?: string;
  botMachineId?: string;
}

export interface BotSubtaskStoreOptions {
  storageFile?: string | null;
  maxBindings?: number;
  persistDelayMs?: number;
  now?: () => number;
}

interface PersistedBotSubtasksPayload {
  version: 1;
  savedAt: number;
  bindings: BotSubtaskBinding[];
  detached?: string[];
  botRounds?: Record<string, number>;
}

export interface ExtractedBotChildRef {
  childThreadId: string;
  label?: string;
  status?: Exclude<BotSubtaskRecordedStatus, "running">;
  summary?: string;
  timestampMs: number;
}

export interface ParsedSubtaskEvidence {
  cleanTitle?: string;
  provider?: BotSubtaskProvider;
  model?: string;
  cleanSummary?: string;
  resultHint?: string;
}

const DEFAULT_MAX_BINDINGS = 512;
const DEFAULT_MAX_BOT_ROUNDS = 256;
const DEFAULT_PERSIST_DELAY_MS = 400;
const MAX_PERSIST_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LABEL_CHARS = 120;
const MAX_BOT_NAME_CHARS = 64;
const MAX_MODEL_CHARS = 64;
const MAX_SUMMARY_CHARS = 360;
const MAX_FAILURE_CHARS = 280;
const MAX_RESULT_HINT_CHARS = 180;

const UUID_CORE = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const MAILBOX_LINE_RE = new RegExp(
  `^\\s*\\d+\\.\\s*\\[(已完成|失败|受阻|待你拍板|已中止)\\]\\s*(.+?)\\s*\\((${UUID_CORE})\\)`,
  "iu",
);
const MAILBOX_SUMMARY_LINE_RE = /^\s*摘要[:：]\s*(.+)$/iu;
const MARKDOWN_THREAD_LINK_RE = new RegExp(
  `\\[([^\\]\\r\\n]{1,140})\\]\\([^)\\s]*#thread\\/(${UUID_CORE})(?:[/?#][^)\\s]*)?\\)`,
  "giu",
);
const RAW_THREAD_HASH_RE = new RegExp(`#thread\\/(${UUID_CORE})\\b`, "giu");

const GEMINI_LABEL_PREFIX_RE = /^Gemini\s+Browser(?:\s+MCP)?(?:\s*\(([^()]{1,64})\))?\s*[·•—:-]\s*(.+)$/iu;
const GEMINI_SUMMARY_HEADER_RE = /^\[(gb_[a-z0-9_-]{4,48})\s*·\s*[^\]·]{1,80}\s*·\s*([^\]·]{1,64})\]\s*([\s\S]*)$/iu;
const TRUSTED_GEMINI_APP_PATH_RE = /^(?:\/u\/\d{1,2})?\/app\/([A-Za-z0-9_-]{8,128})$/u;

const VALID_PROVIDERS = new Set<BotSubtaskProvider>([
  "gemini-mcp",
  "codex",
  "pi",
  "antigravity",
  "opencode",
  "external",
  "worker",
]);

const VALID_STATUSES = new Set<BotSubtaskRecordedStatus>([
  "running",
  "completed",
  "failed",
  "blocked",
  "needs_you",
  "interrupted",
]);

/**
 * Redact sensitive/session URLs (including Gemini app session links, private/Tailscale/loopback URLs,
 * userinfo credentials, and token query parameters) so Relay never persists sensitive URLs to disk.
 * Preserves internal workbench `#thread/<uuid>` navigation anchors.
 */
export function redactSensitiveUrls(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\bhttps?:\/\/[^\s"'`<>)\]]+/giu, (matched) => {
      try {
        const parsed = new URL(matched);
        const host = parsed.hostname.toLowerCase();
        if (parsed.username || parsed.password) {
          return "[敏感链接已省略]";
        }
        if (host === "gemini.google.com") {
          return "[Gemini会话链接已省略]";
        }
        if (
          host === "localhost" ||
          host === "127.0.0.1" ||
          host === "0.0.0.0" ||
          host === "[::1]" || host === "::1" ||
          host.endsWith(".local") ||
          host.endsWith(".lan") ||
          host.endsWith(".ts.net") ||
          /^10\.\d+\.\d+\.\d+$/u.test(host) ||
          /^192\.168\.\d+\.\d+$/u.test(host) ||
          /^172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+$/u.test(host) ||
          /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/u.test(host)
        ) {
          return "[私有链接已省略]";
        }
        if (parsed.search || (parsed.hash && !/^#thread\/[0-9a-f-]{36}$/iu.test(parsed.hash))) {
          return (parsed.origin + parsed.pathname) + "?[参数已脱敏]";
        }
      } catch {
        return "[链接已省略]";
      }
      return matched;
    })
    .replace(/\bwss?:\/\/[^\s"'`<>)\]]+/giu, "[连接地址已省略]");
}

/**
 * Validate and normalize an exact, trustworthy Gemini Web conversation URL.
 * Rejects bare `/app`, guessed IDs, non-HTTPS schemes, credentials, ports, query tokens, or non-Gemini hosts.
 */
export function extractTrustedGeminiConversationUrl(candidates: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 240 || !trimmed.startsWith("https://gemini.google.com/")) continue;
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname.toLowerCase() !== "gemini.google.com" ||
        parsed.port !== "" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        continue;
      }
      const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
      if (!TRUSTED_GEMINI_APP_PATH_RE.test(normalizedPath)) continue;
      return `https://gemini.google.com${normalizedPath}`;
    } catch {
      continue;
    }
  }
  return null;
}

function sanitizeInlineText(raw: string, maxChars: number): string {
  const pathMasked = redactSensitiveUrls(raw)
    .replace(/```[\s\S]*?```/gu, "")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/(?:^|\s)\/(?:Users|home|private|var|tmp|opt|Volumes)\/[^\s,;)\]"'<>]+/gu, " [本地路径]")
    .replace(/(?:^|\s)~\/[^\s,;)\]"'<>]+/gu, " [本地路径]")
    .replace(/\b[A-Za-z]:\\[^\s,;)\]"'<>]+/gu, "[本地路径]");
  const cleaned = sanitizeCachedText(pathMasked, Math.max(maxChars * 2, 1024))
    .replace(/[\x00-\x1f\x7f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(8, maxChars - 1)).trimEnd()}…`;
}

function normalizeModelToken(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = sanitizeInlineText(raw, MAX_MODEL_CHARS);
  if (!cleaned) return undefined;
  if (/^(?:unknown|undefined|null|none|n\/a|-|—)$/iu.test(cleaned)) return undefined;
  cleaned = cleaned.replace(/^(?:codex|pi|agy|antigravity|opencode|gemini-web|codex-cli):/iu, "").trim();
  if (!cleaned || /^(?:unknown|undefined|null|none)$/iu.test(cleaned)) return undefined;
  return cleaned;
}

export function inferProviderFromModelId(rawModelId: unknown): { provider?: BotSubtaskProvider; model?: string } {
  if (typeof rawModelId !== "string" || !rawModelId.trim()) return {};
  const trimmed = rawModelId.trim();
  const lower = trimmed.toLowerCase();
  const model = normalizeModelToken(trimmed);
  if (lower.startsWith("pi:")) return { provider: "pi", ...(model ? { model } : {}) };
  if (lower.startsWith("agy:") || lower.startsWith("antigravity:")) return { provider: "antigravity", ...(model ? { model } : {}) };
  if (lower.startsWith("opencode:")) return { provider: "opencode", ...(model ? { model } : {}) };
  if (lower.startsWith("gemini-web:")) return { provider: "gemini-mcp", ...(model ? { model } : {}) };
  if (lower.startsWith("codex:") || lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
    return { provider: "codex", ...(model ? { model } : {}) };
  }
  return model ? { model } : {};
}

export function parseSubtaskEvidence(input: {
  label?: string | undefined;
  summary?: string | undefined;
  artifacts?: readonly string[] | undefined;
  selectedModel?: string | undefined;
}): ParsedSubtaskEvidence {
  let provider: BotSubtaskProvider | undefined;
  let model: string | undefined;
  let cleanTitle: string | undefined;
  let cleanSummary: string | undefined;
  let resultHint: string | undefined;

  if (input.selectedModel) {
    const fromModel = inferProviderFromModelId(input.selectedModel);
    provider = fromModel.provider;
    model = fromModel.model;
  }

  if (typeof input.label === "string" && input.label.trim()) {
    const rawLabel = input.label.trim();
    const geminiLabelMatch = GEMINI_LABEL_PREFIX_RE.exec(rawLabel);
    if (geminiLabelMatch) {
      provider = "gemini-mcp";
      const labelModel = normalizeModelToken(geminiLabelMatch[1]);
      if (labelModel) model = labelModel;
      const strippedTitle = sanitizeInlineText(geminiLabelMatch[2] ?? "", MAX_LABEL_CHARS);
      cleanTitle = strippedTitle || sanitizeInlineText(rawLabel, MAX_LABEL_CHARS);
    } else {
      cleanTitle = sanitizeInlineText(rawLabel, MAX_LABEL_CHARS);
    }
  }

  if (typeof input.summary === "string" && input.summary.trim()) {
    const rawSummary = input.summary.trim();
    const geminiSummaryMatch = GEMINI_SUMMARY_HEADER_RE.exec(rawSummary);
    if (geminiSummaryMatch) {
      provider = "gemini-mcp";
      const summaryModel = normalizeModelToken(geminiSummaryMatch[2]);
      if (summaryModel) model = summaryModel;
      const body = sanitizeInlineText(geminiSummaryMatch[3] ?? "", MAX_SUMMARY_CHARS);
      cleanSummary = body || undefined;
    } else {
      cleanSummary = sanitizeInlineText(rawSummary, MAX_SUMMARY_CHARS) || undefined;
    }
  }

  if (Array.isArray(input.artifacts)) {
    for (const art of input.artifacts) {
      if (typeof art !== "string") continue;
      const trimmed = art.trim();
      if (!trimmed || /^https?:\/\//iu.test(trimmed)) continue;
      if (/gemini-browser\s+status\s+gb_[a-z0-9_-]+/iu.test(trimmed)) {
        provider ??= "gemini-mcp";
      }
      const sanitized = sanitizeInlineText(trimmed, MAX_RESULT_HINT_CHARS);
      if (sanitized && sanitized !== "[Gemini会话链接已省略]" && sanitized !== "[私有链接已省略]") {
        resultHint = sanitized;
        break;
      }
    }
  }

  return {
    ...(cleanTitle ? { cleanTitle } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(cleanSummary ? { cleanSummary } : {}),
    ...(resultHint ? { resultHint } : {}),
  };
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

function normalizeBotName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeInlineText(value, MAX_BOT_NAME_CHARS);
  return cleaned || undefined;
}

function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeInlineText(value, MAX_LABEL_CHARS);
  return cleaned || undefined;
}

function normalizeSummary(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeInlineText(value, MAX_SUMMARY_CHARS);
  return cleaned || undefined;
}

function normalizeFailureReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeInlineText(value, MAX_FAILURE_CHARS);
  return cleaned || undefined;
}

function normalizeResultHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = sanitizeInlineText(value, MAX_RESULT_HINT_CHARS);
  if (!cleaned || cleaned === "[Gemini会话链接已省略]" || cleaned === "[私有链接已省略]") return undefined;
  return cleaned;
}

function normalizeProvider(value: unknown): BotSubtaskProvider | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_PROVIDERS.has(value as BotSubtaskProvider) ? (value as BotSubtaskProvider) : undefined;
}

function normalizeRecordedStatus(value: unknown): BotSubtaskRecordedStatus | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_STATUSES.has(value as BotSubtaskRecordedStatus) ? (value as BotSubtaskRecordedStatus) : undefined;
}

function normalizeTaskId(value: unknown): string | undefined {
  if (!isTaskItemId(value)) return undefined;
  return value.trim().toLowerCase();
}

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.trunc(value);
}

function normalizeTimestamp(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.trunc(value);
}

function normalizeSource(value: unknown): BotSubtaskSource {
  if (value === "task_link" || value === "dispatch" || value === "report" || value === "office_dispatch" || value === "backfill") {
    return value;
  }
  return "dispatch";
}

function isTerminalRecordedStatus(status: BotSubtaskRecordedStatus | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "blocked" ||
    status === "interrupted"
  );
}

function mailboxBadgeToStatus(badge: string): Exclude<BotSubtaskRecordedStatus, "running"> {
  if (badge === "失败") return "failed";
  if (badge === "受阻") return "blocked";
  if (badge === "待你拍板") return "needs_you";
  if (badge === "已中止") return "interrupted";
  return "completed";
}

function sameBinding(a: BotSubtaskBinding, b: BotSubtaskBinding): boolean {
  return (
    a.childThreadId === b.childThreadId &&
    a.botThreadId === b.botThreadId &&
    a.botId === b.botId &&
    a.botName === b.botName &&
    a.botMachineId === b.botMachineId &&
    a.label === b.label &&
    a.dispatchedAt === b.dispatchedAt &&
    a.updatedAt === b.updatedAt &&
    a.source === b.source &&
    a.round === b.round &&
    a.roundStartedAt === b.roundStartedAt &&
    a.completedAt === b.completedAt &&
    a.lastStatus === b.lastStatus &&
    a.explicitReportStatus === b.explicitReportStatus &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.taskId === b.taskId &&
    a.taskSeq === b.taskSeq &&
    a.summary === b.summary &&
    a.failureReason === b.failureReason &&
    a.resultHint === b.resultHint
  );
}

/**
 * Extract the latest non-mailbox human user message timestamp (ms) from a BOT conversation's messages.
 * Ignores `[工作台异步回信]` automatic wake notices so callback handling never resets round failure state.
 */
export function extractLatestHumanRoundFromMessages(
  messages: ReadonlyArray<{ role?: unknown; text?: unknown; createdAt?: unknown }>,
): number {
  let latestMs = 0;
  for (const msg of messages) {
    if (!msg || msg.role !== "user" || typeof msg.text !== "string") continue;
    const text = msg.text.trim();
    if (!text || text.includes(BOT_MAIL_NOTICE_PREFIX)) continue;
    const created = typeof msg.createdAt === "number" && Number.isFinite(msg.createdAt) && msg.createdAt > 0
      ? Math.trunc(msg.createdAt < 1e12 ? msg.createdAt * 1000 : msg.createdAt)
      : 0;
    if (created > latestMs) latestMs = created;
  }
  return latestMs;
}

/**
 * Extract legacy/existing dispatched child thread references from a BOT conversation's messages.
 * Only trusts high-confidence evidence:
 * 1. `[工作台异步回信]` callback lines containing `(<uuid>)` (plus status badge & summary line)
 * 2. Assistant messages containing explicit `#thread/<uuid>` workbench links
 * Never matches `taskdeck-document:<uuid>` or self-references.
 */
export function extractDispatchedChildrenFromMessages(
  messages: ReadonlyArray<{ role?: unknown; text?: unknown; createdAt?: unknown }>,
  botThreadId: string,
  fallbackNowMs = Date.now(),
): ExtractedBotChildRef[] {
  const byChild = new Map<string, ExtractedBotChildRef>();
  const botIdLower = botThreadId.toLowerCase();

  const record = (
    rawId: string,
    timestampMs: number,
    rawLabel?: string,
    status?: Exclude<BotSubtaskRecordedStatus, "running">,
    rawSummary?: string,
  ): void => {
    const childId = rawId.toLowerCase();
    if (!isThreadId(childId) || childId === botIdLower) return;
    const label = rawLabel ? normalizeLabel(rawLabel) : undefined;
    const summary = rawSummary ? normalizeSummary(rawSummary) : undefined;
    const existing = byChild.get(childId);
    if (!existing) {
      byChild.set(childId, {
        childThreadId: childId,
        ...(label ? { label } : {}),
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
        timestampMs,
      });
      return;
    }
    const isNewer = timestampMs >= existing.timestampMs;
    const nextTimestamp = Math.max(existing.timestampMs, timestampMs);
    const nextLabel = isNewer ? (label ?? existing.label) : (existing.label ?? label);
    const nextStatus = isNewer ? (status ?? existing.status) : (existing.status ?? status);
    const nextSummary = isNewer ? (summary ?? existing.summary) : (existing.summary ?? summary);
    byChild.set(childId, {
      childThreadId: childId,
      ...(nextLabel ? { label: nextLabel } : {}),
      ...(nextStatus ? { status: nextStatus } : {}),
      ...(nextSummary ? { summary: nextSummary } : {}),
      timestampMs: nextTimestamp,
    });
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg.text !== "string" || !msg.text) continue;
    const role = msg.role;
    const createdSec = typeof msg.createdAt === "number" && Number.isFinite(msg.createdAt) && msg.createdAt > 0
      ? msg.createdAt
      : null;
    const timestampMs = createdSec !== null
      ? Math.trunc(createdSec < 1e12 ? createdSec * 1000 : createdSec)
      : fallbackNowMs - (messages.length - i);
    const text = msg.text;

    if (role === "user" && text.includes(BOT_MAIL_NOTICE_PREFIX)) {
      const lines = text.split(/\r?\n/u);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const line = lines[lineIdx]!;
        const match = MAILBOX_LINE_RE.exec(line);
        if (!match) continue;
        const badge = match[1] ?? "已完成";
        const rawLabel = match[2]?.trim();
        const uuid = match[3];
        let entrySummary: string | undefined;
        const nextLine = lines[lineIdx + 1];
        if (nextLine) {
          const sumMatch = MAILBOX_SUMMARY_LINE_RE.exec(nextLine);
          if (sumMatch?.[1]) entrySummary = sumMatch[1].trim();
        }
        if (uuid) {
          record(
            uuid,
            timestampMs,
            rawLabel && rawLabel.toLowerCase() !== uuid.toLowerCase() ? rawLabel : undefined,
            mailboxBadgeToStatus(badge),
            entrySummary,
          );
        }
      }
      continue;
    }

    if (role === "assistant") {
      MARKDOWN_THREAD_LINK_RE.lastIndex = 0;
      let mdMatch: RegExpExecArray | null;
      while ((mdMatch = MARKDOWN_THREAD_LINK_RE.exec(text)) !== null) {
        const label = mdMatch[1]?.trim();
        const uuid = mdMatch[2];
        if (uuid) record(uuid, timestampMs, label);
      }

      RAW_THREAD_HASH_RE.lastIndex = 0;
      let rawMatch: RegExpExecArray | null;
      while ((rawMatch = RAW_THREAD_HASH_RE.exec(text)) !== null) {
        const uuid = rawMatch[1];
        if (uuid) record(uuid, timestampMs);
      }
    }
  }

  return [...byChild.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

/**
 * Persistent Relay-side registry mapping dispatched child threads and external watch jobs
 * to their owning BOT conversation. Stores sanitized metadata only (0600 atomic writes,
 * never persisting transcripts, local paths, secrets, or sensitive session URLs).
 */
export class BotSubtaskStore {
  private readonly storageFile: string | null;
  private readonly maxBindings: number;
  private readonly persistDelayMs: number;
  private readonly now: () => number;
  private readonly detached = new Set<string>();
  private readonly bindings = new Map<string, BotSubtaskBinding>();
  private readonly botRounds = new Map<string, number>();
  private persistTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private dirty = false;
  private closed = false;
  private revision = 0;

  constructor(options: BotSubtaskStoreOptions = {}) {
    this.storageFile = options.storageFile?.trim() || null;
    this.maxBindings = Math.max(16, options.maxBindings ?? DEFAULT_MAX_BINDINGS);
    this.persistDelayMs = Math.max(0, options.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS);
    this.now = options.now ?? (() => Date.now());
    if (this.storageFile) {
      this.loadSync();
    }
  }

  private loadSync(): void {
    if (!this.storageFile) return;
    try {
      const raw = readFileSync(this.storageFile, "utf8");
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PERSIST_FILE_BYTES) return;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.bindings)) return;
      const now = this.now();
      if (Array.isArray(parsed.detached)) {
        for (const id of parsed.detached) if (isThreadId(id)) this.detached.add(id.toLowerCase());
      }
      for (const entry of parsed.bindings) {
        if (!isRecord(entry)) continue;
        const childThreadId = typeof entry.childThreadId === "string" ? entry.childThreadId.trim().toLowerCase() : "";
        const botThreadId = typeof entry.botThreadId === "string" ? entry.botThreadId.trim().toLowerCase() : "";
        if (!isThreadId(childThreadId) || !isThreadId(botThreadId) || childThreadId === botThreadId) continue;
        const source = normalizeSource(entry.source);
        const botId = normalizeBotId(entry.botId);
        const botName = normalizeBotName(entry.botName);
        const botMachineId = normalizeMachineId(entry.botMachineId);
        const label = normalizeLabel(entry.label);
        const dispatchedAt = normalizeTimestamp(entry.dispatchedAt, now);
        const updatedAt = Math.max(dispatchedAt, normalizeTimestamp(entry.updatedAt, dispatchedAt));
        const round = normalizePositiveInt(entry.round);
        const roundStartedAt = source === "backfill" ? undefined : normalizePositiveInt(entry.roundStartedAt);
        const completedAt = normalizePositiveInt(entry.completedAt);
        const lastStatus = normalizeRecordedStatus(entry.lastStatus);
        const explicitReportStatus = entry.explicitReportStatus === true ? true : undefined;
        const evidence = parseSubtaskEvidence({
          label: typeof entry.label === "string" ? entry.label : undefined,
          summary: typeof entry.summary === "string" ? entry.summary : undefined,
        });
        const provider = normalizeProvider(entry.provider) ?? evidence.provider;
        const model = normalizeModelToken(entry.model) ?? evidence.model;
        const taskId = normalizeTaskId(entry.taskId);
        const taskSeq = normalizePositiveInt(entry.taskSeq);
        const summary = normalizeSummary(entry.summary);
        const failureReason = normalizeFailureReason(entry.failureReason);
        const resultHint = normalizeResultHint(entry.resultHint);

        this.bindings.set(childThreadId, {
          childThreadId,
          botThreadId,
          ...(botId ? { botId } : {}),
          ...(botName ? { botName } : {}),
          ...(botMachineId ? { botMachineId } : {}),
          ...(label ? { label } : {}),
          dispatchedAt,
          updatedAt,
          source,
          ...(round ? { round } : {}),
          ...(roundStartedAt ? { roundStartedAt } : {}),
          ...(completedAt ? { completedAt } : {}),
          ...(lastStatus ? { lastStatus } : {}),
          ...(explicitReportStatus ? { explicitReportStatus } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(taskId ? { taskId } : {}),
          ...(taskSeq ? { taskSeq } : {}),
          ...(summary ? { summary } : {}),
          ...(failureReason ? { failureReason } : {}),
          ...(resultHint ? { resultHint } : {}),
        });
      }

      if (isRecord(parsed.botRounds)) {
        for (const [rawBotThreadId, rawAt] of Object.entries(parsed.botRounds)) {
          const cleanThreadId = rawBotThreadId.trim().toLowerCase();
          const cleanAt = normalizePositiveInt(rawAt);
          if (isThreadId(cleanThreadId) && cleanAt) {
            this.botRounds.set(cleanThreadId, cleanAt);
          }
        }
      }
      this.prune();
      this.revision += 1;
    } catch {
      // Missing or corrupted file starts clean; never block Relay boot.
    }
  }

  getVersion(): number {
    return this.revision;
  }

  private prune(): void {
    if (this.bindings.size > this.maxBindings) {
      const sorted = [...this.bindings.values()].sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = this.bindings.size - this.maxBindings;
      for (let i = 0; i < excess; i += 1) {
        const target = sorted[i];
        if (target) this.bindings.delete(target.childThreadId);
      }
    }
    while (this.botRounds.size > DEFAULT_MAX_BOT_ROUNDS) {
      const oldest = this.botRounds.keys().next().value;
      if (typeof oldest !== "string") break;
      this.botRounds.delete(oldest);
    }
  }

  private schedulePersist(): void {
    this.revision += 1;
    if (!this.storageFile || this.closed) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flush();
    }, this.persistDelayMs);
    this.persistTimer.unref();
  }

  recordBotHumanRound(botThreadId: string, atMs?: number): boolean {
    if (this.closed) return false;
    const clean = botThreadId.trim().toLowerCase();
    if (!isThreadId(clean)) return false;
    const timestamp = normalizeTimestamp(atMs, this.now());
    const prev = this.botRounds.get(clean) ?? 0;
    if (timestamp <= prev) return false;
    this.botRounds.delete(clean);
    this.botRounds.set(clean, timestamp);
    this.prune();
    this.schedulePersist();
    return true;
  }

  getBotHumanRound(botThreadId: string): number {
    return this.botRounds.get(botThreadId.trim().toLowerCase()) ?? 0;
  }

  listBotHumanRounds(): Record<string, number> {
    return Object.fromEntries(this.botRounds.entries());
  }

  bind(input: BotSubtaskBindInput): { changed: boolean; binding: BotSubtaskBinding | null } {
    if (this.closed) return { changed: false, binding: null };
    const childThreadId = input.childThreadId.trim().toLowerCase();
    const botThreadId = input.botThreadId.trim().toLowerCase();
    if (!isThreadId(childThreadId) || !isThreadId(botThreadId) || childThreadId === botThreadId) {
      return { changed: false, binding: null };
    }

    const now = this.now();
    // Old messages are rescanned on catalog refresh. Only a fresh dispatch or explicit task link may
    // adopt a detached conversation again, never a history hit or a late report.
    if (this.detached.has(childThreadId)) {
      if (input.source !== "task_link" && input.source !== "dispatch" && input.source !== "office_dispatch") return { changed: false, binding: null };
      this.detached.delete(childThreadId);
    }
    const updatedAt = normalizeTimestamp(input.updatedAt, now);
    const dispatchedAt = normalizeTimestamp(input.dispatchedAt, updatedAt);
    const botId = normalizeBotId(input.botId);
    const botName = normalizeBotName(input.botName);
    const botMachineId = normalizeMachineId(input.botMachineId);
    const label = normalizeLabel(input.label);
    const evidence = parseSubtaskEvidence({
      label: input.label,
      summary: input.summary,
      selectedModel: input.model,
    });
    const provider = normalizeProvider(input.provider) ?? evidence.provider;
    const model = normalizeModelToken(input.model) ?? evidence.model;
    const taskId = normalizeTaskId(input.taskId);
    const taskSeq = normalizePositiveInt(input.taskSeq);
    const summary = evidence.cleanSummary ?? normalizeSummary(input.summary);
    const failureReason = normalizeFailureReason(input.failureReason);
    const resultHint = normalizeResultHint(input.resultHint);
    const inputStatus = normalizeRecordedStatus(input.lastStatus);
    const existing = this.bindings.get(childThreadId);

    if (existing) {
      if (existing.source === "task_link" && input.source === "backfill") return { changed: false, binding: existing };
      // Explicit dispatch/report bindings take precedence over older backfill scans.
      if (input.source === "backfill" && existing.source !== "backfill") {
        if (existing.botThreadId !== botThreadId) {
          return { changed: false, binding: existing };
        }
        const mergedBotId = existing.botId ?? botId;
        const mergedBotName = existing.botName ?? botName;
        const mergedBotMachineId = existing.botMachineId ?? botMachineId;
        const mergedLabel = existing.label ?? label;
        const mergedProvider = existing.provider ?? provider;
        const mergedModel = existing.model ?? model;
        const mergedStatus = existing.lastStatus ?? inputStatus;
        const mergedSummary = existing.summary ?? summary;
        const mergedFailure =
          existing.failureReason ??
          ((mergedStatus === "failed" || mergedStatus === "blocked") ? (failureReason ?? mergedSummary) : undefined);
        const enriched: BotSubtaskBinding = {
          ...existing,
          ...(mergedBotId ? { botId: mergedBotId } : {}),
          ...(mergedBotName ? { botName: mergedBotName } : {}),
          ...(mergedBotMachineId ? { botMachineId: mergedBotMachineId } : {}),
          ...(mergedLabel ? { label: mergedLabel } : {}),
          ...(mergedProvider ? { provider: mergedProvider } : {}),
          ...(mergedModel ? { model: mergedModel } : {}),
          ...(mergedStatus ? { lastStatus: mergedStatus } : {}),
          ...(mergedSummary ? { summary: mergedSummary } : {}),
          ...(mergedFailure ? { failureReason: mergedFailure } : {}),
        };
        if (sameBinding(existing, enriched)) return { changed: false, binding: existing };
        this.bindings.set(childThreadId, enriched);
        this.schedulePersist();
        return { changed: true, binding: enriched };
      }

      if (input.source === "backfill" && existing.source === "backfill" && existing.botThreadId !== botThreadId) {
        if (updatedAt < existing.updatedAt) {
          return { changed: false, binding: existing };
        }
      }

      const sameOwner = existing.botThreadId === botThreadId;
      const nextBotId = botId ?? (sameOwner ? existing.botId : undefined);
      const nextBotName = botName ?? (sameOwner ? existing.botName : undefined);
      const nextBotMachineId = botMachineId ?? (sameOwner ? existing.botMachineId : undefined);
      const nextLabel = label ?? (sameOwner ? existing.label : undefined);
      const nextProvider = provider ?? (sameOwner ? existing.provider : undefined);
      const nextModel = model ?? (sameOwner ? existing.model : undefined);
      const nextTaskId = taskId ?? (sameOwner ? existing.taskId : undefined);
      const nextTaskSeq = taskSeq ?? (sameOwner ? existing.taskSeq : undefined);

      let nextRound = sameOwner ? (existing.round ?? 1) : 1;
      let nextRoundStartedAt = sameOwner ? existing.roundStartedAt : undefined;
      let nextCompletedAt = sameOwner ? existing.completedAt : undefined;
      let nextLastStatus = inputStatus ?? (sameOwner ? existing.lastStatus : undefined);
      let nextExplicitReportStatus = input.explicitReportStatus ?? (sameOwner ? existing.explicitReportStatus : undefined);
      let nextSummary = summary ?? (sameOwner ? existing.summary : undefined);
      let nextFailureReason = failureReason ?? (sameOwner ? existing.failureReason : undefined);
      let nextResultHint = resultHint ?? (sameOwner ? existing.resultHint : undefined);

      if (input.markRunning) {
        const startingFreshRound =
          !sameOwner ||
          (existing.lastStatus !== "running" && isTerminalRecordedStatus(existing.lastStatus)) ||
          (existing.lastStatus === "needs_you" && !input.sameTurn) ||
          (existing.completedAt !== undefined && !input.sameTurn);
        if (startingFreshRound) {
          nextRound = sameOwner ? (existing.round ?? 1) + 1 : 1;
          nextRoundStartedAt = updatedAt;
          nextCompletedAt = undefined;
          nextExplicitReportStatus = undefined;
          nextFailureReason = undefined;
        } else if (!nextRoundStartedAt && input.source !== "backfill") {
          nextRoundStartedAt = updatedAt;
        }
        nextLastStatus = "running";
      } else if (inputStatus && inputStatus !== "running") {
        if (input.source !== "backfill") {
          nextCompletedAt = updatedAt;
        }
        if (inputStatus === "failed" || inputStatus === "blocked") {
          nextFailureReason = failureReason ?? summary ?? nextFailureReason;
        } else if (inputStatus === "completed") {
          nextFailureReason = undefined;
        }
      }

      const next: BotSubtaskBinding = {
        childThreadId,
        botThreadId,
        ...(nextBotId ? { botId: nextBotId } : {}),
        ...(nextBotName ? { botName: nextBotName } : {}),
        ...(nextBotMachineId ? { botMachineId: nextBotMachineId } : {}),
        ...(nextLabel ? { label: nextLabel } : {}),
        dispatchedAt: sameOwner ? Math.min(existing.dispatchedAt, dispatchedAt) : dispatchedAt,
        updatedAt: sameOwner ? Math.max(existing.updatedAt, updatedAt) : updatedAt,
        source: existing.source !== "backfill" && input.source === "backfill" ? existing.source : input.source,
        ...(nextRound > 0 ? { round: nextRound } : {}),
        ...(nextRoundStartedAt ? { roundStartedAt: nextRoundStartedAt } : {}),
        ...(nextCompletedAt ? { completedAt: nextCompletedAt } : {}),
        ...(nextLastStatus ? { lastStatus: nextLastStatus } : {}),
        ...(nextExplicitReportStatus ? { explicitReportStatus: true } : {}),
        ...(nextProvider ? { provider: nextProvider } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextTaskId ? { taskId: nextTaskId } : {}),
        ...(nextTaskSeq ? { taskSeq: nextTaskSeq } : {}),
        ...(nextSummary ? { summary: nextSummary } : {}),
        ...(nextFailureReason ? { failureReason: nextFailureReason } : {}),
        ...(nextResultHint ? { resultHint: nextResultHint } : {}),
      };
      if (sameBinding(existing, next)) return { changed: false, binding: existing };
      this.bindings.set(childThreadId, next);
      this.prune();
      this.schedulePersist();
      return { changed: true, binding: next };
    }

    const initialStatus = input.markRunning ? "running" : inputStatus;
    const initialRoundStartedAt = input.source === "backfill"
      ? undefined
      : input.markRunning
        ? dispatchedAt
        : undefined;
    const initialCompletedAt =
      input.source !== "backfill" && initialStatus && initialStatus !== "running"
        ? Math.max(dispatchedAt, updatedAt)
        : undefined;
    const initialFailure =
      initialStatus === "failed" || initialStatus === "blocked"
        ? (failureReason ?? summary)
        : failureReason;

    const created: BotSubtaskBinding = {
      childThreadId,
      botThreadId,
      ...(botId ? { botId } : {}),
      ...(botName ? { botName } : {}),
      ...(botMachineId ? { botMachineId } : {}),
      ...(label ? { label } : {}),
      dispatchedAt,
      updatedAt: Math.max(dispatchedAt, updatedAt),
      source: input.source,
      round: 1,
      ...(initialRoundStartedAt ? { roundStartedAt: initialRoundStartedAt } : {}),
      ...(initialCompletedAt ? { completedAt: initialCompletedAt } : {}),
      ...(initialStatus ? { lastStatus: initialStatus } : {}),
      ...(input.explicitReportStatus ? { explicitReportStatus: true } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(taskId ? { taskId } : {}),
      ...(taskSeq ? { taskSeq } : {}),
      ...(summary ? { summary } : {}),
      ...(initialFailure ? { failureReason: initialFailure } : {}),
      ...(resultHint ? { resultHint } : {}),
    };
    this.bindings.set(childThreadId, created);
    this.prune();
    this.schedulePersist();
    return { changed: true, binding: created };
  }

  recordOutcome(input: BotSubtaskOutcomeInput): { changed: boolean; binding: BotSubtaskBinding | null } {
    if (this.closed) return { changed: false, binding: null };
    const childThreadId = input.childThreadId.trim().toLowerCase();
    if (!isThreadId(childThreadId)) return { changed: false, binding: null };
    const existing = this.bindings.get(childThreadId);
    const botThreadId = (input.botThreadId?.trim().toLowerCase()) || existing?.botThreadId || "";
    if (!isThreadId(botThreadId) || botThreadId === childThreadId) {
      return { changed: false, binding: existing ?? null };
    }

    // Do not let a host turn-completed "completed" event overwrite an explicit business failure/needs_you
    // reported by worker_tool during the exact same round.
    if (
      existing &&
      existing.botThreadId === botThreadId &&
      existing.explicitReportStatus === true &&
      !input.explicitReportStatus &&
      input.status === "completed" &&
      (existing.lastStatus === "failed" || existing.lastStatus === "blocked" || existing.lastStatus === "needs_you" || existing.lastStatus === "interrupted")
    ) {
      return { changed: false, binding: existing };
    }

    const now = normalizeTimestamp(input.updatedAt, this.now());
    const evidence = parseSubtaskEvidence({
      label: input.label ?? existing?.label,
      summary: input.summary,
      artifacts: input.artifacts,
    });
    const cleanSummary = evidence.cleanSummary ?? normalizeSummary(input.summary);
    const failureReason =
      input.status === "failed" || input.status === "blocked"
        ? normalizeFailureReason(cleanSummary ?? input.summary)
        : undefined;

    if (!existing) {
      return this.bind({
        childThreadId,
        botThreadId,
        ...(input.label ? { label: input.label } : {}),
        dispatchedAt: now,
        updatedAt: now,
        source: "report",
        lastStatus: input.status,
        ...(input.explicitReportStatus ? { explicitReportStatus: true } : {}),
        ...(evidence.provider ? { provider: evidence.provider } : {}),
        ...(evidence.model ? { model: evidence.model } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.taskSeq ? { taskSeq: input.taskSeq } : {}),
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        ...(failureReason ? { failureReason } : {}),
        ...(evidence.resultHint ? { resultHint: evidence.resultHint } : {}),
      });
    }

    const sameOwner = existing.botThreadId === botThreadId;
    const nextLabel = normalizeLabel(input.label) ?? (sameOwner ? existing.label : undefined);
    const nextProvider = evidence.provider ?? (sameOwner ? existing.provider : undefined);
    const nextModel = evidence.model ?? (sameOwner ? existing.model : undefined);
    const nextTaskId = normalizeTaskId(input.taskId) ?? (sameOwner ? existing.taskId : undefined);
    const nextTaskSeq = normalizePositiveInt(input.taskSeq) ?? (sameOwner ? existing.taskSeq : undefined);
    const nextSummary = cleanSummary ?? (sameOwner ? existing.summary : undefined);
    const nextResultHint = evidence.resultHint ?? (sameOwner ? existing.resultHint : undefined);
    const nextExplicit = Boolean(input.explicitReportStatus || (sameOwner && existing.explicitReportStatus && input.status === existing.lastStatus));
    const nextCompletedAt = input.status === "needs_you" ? existing.completedAt : now;
    const nextFailureReason =
      input.status === "failed" || input.status === "blocked"
        ? (failureReason ?? existing.failureReason)
        : input.status === "completed"
          ? undefined
          : existing.failureReason;

    const next: BotSubtaskBinding = {
      ...existing,
      botThreadId,
      ...(nextLabel ? { label: nextLabel } : {}),
      updatedAt: Math.max(existing.updatedAt, now),
      source: existing.source === "backfill" ? "report" : existing.source,
      round: sameOwner ? (existing.round ?? 1) : 1,
      ...(nextCompletedAt ? { completedAt: nextCompletedAt } : {}),
      lastStatus: input.status,
      ...(nextExplicit ? { explicitReportStatus: true } : {}),
      ...(nextProvider ? { provider: nextProvider } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextTaskId ? { taskId: nextTaskId } : {}),
      ...(nextTaskSeq ? { taskSeq: nextTaskSeq } : {}),
      ...(nextSummary ? { summary: nextSummary } : {}),
      ...(nextFailureReason ? { failureReason: nextFailureReason } : {}),
      ...(nextResultHint ? { resultHint: nextResultHint } : {}),
    };
    if (!nextCompletedAt) delete next.completedAt;
    if (!nextExplicit) delete next.explicitReportStatus;
    if (!nextFailureReason) delete next.failureReason;

    if (sameBinding(existing, next)) return { changed: false, binding: existing };
    this.bindings.set(childThreadId, next);
    this.schedulePersist();
    return { changed: true, binding: next };
  }

  /**
   * Observe a live `inProgress` native/managed worker snapshot.
   * If the subtask previously reached a terminal state and now resumed running after `completedAt`,
   * advance its round and clear stale failure/explicit-report flags.
   */
  observeNativeRunning(childThreadId: string, selectedModel?: string, nowMs?: number): boolean {
    if (this.closed) return false;
    const key = childThreadId.trim().toLowerCase();
    const existing = this.bindings.get(key);
    if (!existing) return false;
    const now = normalizeTimestamp(nowMs, this.now());
    const modelInfo = inferProviderFromModelId(selectedModel);
    const wasTerminal = existing.lastStatus !== undefined && existing.lastStatus !== "running";
    // A delayed inProgress snapshot is not evidence of a retry. A new dispatch
    // explicitly starts the next round, even when the previous worker failed.
    if (wasTerminal && existing.explicitReportStatus &&
        (existing.lastStatus !== "completed" || (existing.completedAt && now - existing.completedAt < 3_000))) {
      return false;
    }
    const nextRound = wasTerminal ? (existing.round ?? 1) + 1 : (existing.round ?? 1);
    const nextRoundStartedAt = wasTerminal || !existing.roundStartedAt ? now : existing.roundStartedAt;
    const nextProvider = modelInfo.provider ?? existing.provider;
    const nextModel = modelInfo.model ?? existing.model;
    const next: BotSubtaskBinding = {
      ...existing,
      updatedAt: Math.max(existing.updatedAt, now),
      round: nextRound,
      roundStartedAt: nextRoundStartedAt,
      lastStatus: "running",
      ...(nextProvider ? { provider: nextProvider } : {}),
      ...(nextModel ? { model: nextModel } : {}),
    };
    delete next.completedAt;
    delete next.explicitReportStatus;
    delete next.failureReason;
    if (sameBinding(existing, next)) return false;
    this.bindings.set(key, next);
    this.schedulePersist();
    return true;
  }

  syncBotMetadata(input: BotMetadataSyncInput): boolean {
    const botThreadId = input.botThreadId.trim().toLowerCase();
    if (!isThreadId(botThreadId)) return false;
    const botId = normalizeBotId(input.botId);
    const botName = normalizeBotName(input.botName);
    const botMachineId = normalizeMachineId(input.botMachineId);
    const prevLower = new Set((input.previousThreadIds ?? []).map((id) => id.trim().toLowerCase()));
    let changed = false;
    for (const [childId, entry] of this.bindings) {
      const historical = prevLower.has(entry.botThreadId);
      if (!historical && entry.botThreadId !== botThreadId) continue;
      const next: BotSubtaskBinding = {
        ...entry,
        botThreadId: historical ? entry.botThreadId : botThreadId,
        ...(botId ?? entry.botId ? { botId: botId ?? entry.botId } : {}),
        ...(botName ?? entry.botName ? { botName: botName ?? entry.botName } : {}),
        ...(botMachineId ?? entry.botMachineId ? { botMachineId: botMachineId ?? entry.botMachineId } : {}),
      };
      if (!sameBinding(entry, next)) {
        this.bindings.set(childId, next);
        changed = true;
      }
    }
    if (changed) this.schedulePersist();
    return changed;
  }

  removeBot(selector: { botThreadId?: string; botId?: string }): boolean {
    const targetThread = selector.botThreadId?.trim().toLowerCase();
    const targetBotId = normalizeBotId(selector.botId);
    if (!targetThread && !targetBotId) return false;
    let changed = false;
    for (const [childId, entry] of this.bindings) {
      if ((targetThread && entry.botThreadId === targetThread) || (targetBotId && entry.botId === targetBotId)) {
        this.bindings.delete(childId);
        changed = true;
      }
    }
    if (targetThread && this.botRounds.delete(targetThread)) {
      changed = true;
    }
    if (changed) this.schedulePersist();
    return changed;
  }

  isDetached(childThreadId: string): boolean {
    return this.detached.has(childThreadId.trim().toLowerCase());
  }

  unbind(childThreadId: string): boolean {
    if (!this.removeChild(childThreadId)) return false;
    this.detached.add(childThreadId.trim().toLowerCase());
    return true;
  }

  removeChild(childThreadId: string): boolean {
    const key = childThreadId.trim().toLowerCase();
    if (!this.bindings.delete(key)) return false;
    this.schedulePersist();
    return true;
  }

  get(childThreadId: string): BotSubtaskBinding | undefined {
    return this.bindings.get(childThreadId.trim().toLowerCase());
  }

  list(): BotSubtaskBinding[] {
    return [...this.bindings.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  listByBotThread(botThreadId: string): BotSubtaskBinding[] {
    const key = botThreadId.trim().toLowerCase();
    return this.list().filter((item) => item.botThreadId === key);
  }

  size(): number {
    return this.bindings.size;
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
    const botRounds = this.listBotHumanRounds();
    const payload: PersistedBotSubtasksPayload = {
      version: 1,
      savedAt: this.now(),
      bindings: this.list(),
      ...(this.detached.size ? { detached: [...this.detached] } : {}),
      ...(Object.keys(botRounds).length > 0 ? { botRounds } : {}),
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
