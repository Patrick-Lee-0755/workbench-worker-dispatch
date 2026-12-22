import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type * as NodeSqlite from "node:sqlite";
import {
  TASK_ITEM_STATUS_LABELS,
  isClosedTaskItemStatus,
  type TaskItem,
} from "../shared/task-items.js";
import type { AuditLogEntry, AuditLogUsage } from "./audit-log.js";
import { sanitizeKnowledgeText } from "./knowledge-search.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_DAYS = 365;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB
const DEFAULT_FLUSH_DELAY_MS = 250;
const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_MAX_PENDING_ITEMS = 4_000;
const DEFAULT_MAX_SHARD_BYTES = 512 * 1024; // 512 KiB per jsonl shard before rolling to .gz
const MAX_QUERY_LIMIT = 100;
const DEFAULT_QUERY_LIMIT = 20;
const MAX_OFFSET = 10_000;
const MAX_KNOWN_DEDUPE_KEYS = 50_000;
const SQLITE_FILENAME = "archive.sqlite";
const JSONL_SUBDIR = "archive";
const SHARD_FILE_RE = /^(conclusions|audit)-(\d{4}-\d{2}(?:-\d{2})?)(?:\.(\d{3}))?\.jsonl(\.gz)?$/u;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const QUERY_TOKEN_RE = /#(\d{1,8})|(\p{Script=Han}+)|([a-z0-9]+)/gu;
const ASCII_TOKEN_RE = /[a-z0-9]+/gu;

export type ColdArchiveBackendPreference = "auto" | "sqlite" | "jsonl";
export type ColdArchiveBackendKind = "sqlite" | "jsonl";
export type ColdArchiveRotation = "day" | "month";
export type ArchiveRecordKind = "conclusion" | "audit";

export interface ColdArchiveOptions {
  archiveDir?: string | null;
  backend?: ColdArchiveBackendPreference;
  rotation?: ColdArchiveRotation;
  maxAgeDays?: number;
  maxBytes?: number;
  maxShardBytes?: number;
  flushDelayMs?: number;
  batchSize?: number;
  maxPendingItems?: number;
  now?: () => number;
  resolveMachineName?: (machineId: string | undefined) => string | undefined;
  sqliteLoader?: () => Promise<typeof NodeSqlite | null>;
}

export interface ArchivedConclusionRecord {
  kind: "conclusion";
  dedupeKey: string;
  id: string;
  seq?: number;
  title: string;
  summary?: string;
  details?: string;
  status: string;
  statusLabel: string;
  projectId?: string;
  projectName?: string;
  botId?: string;
  botName?: string;
  botThreadId?: string;
  machineId?: string;
  machineName?: string;
  threadId?: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  createdAt: number;
  updatedAt: number;
  completedAt: number;
  archivedAt: number;
}

export interface ArchivedAuditRecord {
  kind: "audit";
  dedupeKey: string;
  id: string;
  at: number;
  principalKind: "owner" | "bot" | "anonymous";
  principalId: string;
  machineId?: string;
  botId?: string;
  action: string;
  targetId?: string;
  allowed: boolean;
  reason?: string;
  durationMs?: number;
  usage?: AuditLogUsage;
  archivedAt: number;
}

export type ArchivedRecord = ArchivedConclusionRecord | ArchivedAuditRecord;

export interface ArchiveSearchQuery {
  query?: string;
  kind?: ArchiveRecordKind | "all";
  botId?: string;
  botName?: string;
  machineId?: string;
  projectName?: string;
  action?: string;
  status?: string;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

export interface ArchiveSearchHit {
  id: string;
  kind: ArchiveRecordKind;
  archivedAt: number;
  timestamp: number;
  snippet: string;
  score: number;
  seq?: number;
  title?: string;
  summary?: string;
  status?: string;
  statusLabel?: string;
  projectName?: string;
  botId?: string;
  botName?: string;
  botThreadId?: string;
  machineId?: string;
  machineName?: string;
  threadId?: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number;
  at?: number;
  principalKind?: "owner" | "bot" | "anonymous";
  principalId?: string;
  action?: string;
  targetId?: string;
  allowed?: boolean;
  reason?: string;
  durationMs?: number;
  usage?: AuditLogUsage;
}

export interface ArchiveSearchResult {
  backend: ColdArchiveBackendKind;
  query: string;
  kind: ArchiveRecordKind | "all";
  totalMatched: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  tookMs: number;
  hits: ArchiveSearchHit[];
  serverTime: number;
}

export interface ArchiveStatsResult {
  backend: ColdArchiveBackendKind;
  enabled: boolean;
  conclusionsCount: number;
  auditCount: number;
  totalRecords: number;
  totalBytes: number;
  shardCount: number;
  oldestAt: number | null;
  newestAt: number | null;
  pendingWrites: number;
  droppedWrites: number;
  writeErrors: number;
  retention: {
    maxAgeDays: number;
    maxBytes: number;
    rotation: ColdArchiveRotation;
  };
  serverTime: number;
}

type QueryClause =
  | { kind: "seq"; seqNum: number; text: string; digits: string }
  | { kind: "han"; text: string; chars: string[]; bigrams: string[] }
  | { kind: "han1"; text: string }
  | { kind: "ascii"; text: string };

interface ShardDescriptor {
  fileName: string;
  fullPath: string;
  prefix: "conclusions" | "audit";
  bucket: string;
  part: number;
  compressed: boolean;
  startMs: number;
  endMs: number;
}

interface SqliteConclusionRow {
  dedupe_key: string;
  id: string;
  seq: number | null;
  title: string;
  summary: string | null;
  details: string | null;
  status: string;
  status_label: string;
  project_id: string | null;
  project_name: string | null;
  bot_id: string | null;
  bot_name: string | null;
  bot_thread_id: string | null;
  machine_id: string | null;
  machine_name: string | null;
  thread_id: string | null;
  commits_json: string | null;
  rollback: string | null;
  artifacts_json: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number;
  archived_at: number;
}

interface SqliteAuditRow {
  dedupe_key: string;
  id: string;
  at: number;
  principal_kind: string;
  principal_id: string;
  machine_id: string | null;
  bot_id: string | null;
  action: string;
  target_id: string | null;
  allowed: number;
  reason: string | null;
  duration_ms: number | null;
  usage_json: string | null;
  archived_at: number;
}

class SymlinkSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymlinkSecurityError";
  }
}

async function assertNotSymlink(targetPath: string, expected: "file" | "dir"): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new SymlinkSecurityError(`拒绝访问符号链接路径（${path.basename(targetPath)}）`);
    }
    if (expected === "dir" && !st.isDirectory()) {
      throw new SymlinkSecurityError(`冷归档目录路径不是普通目录（${path.basename(targetPath)}）`);
    }
    if (expected === "file" && !st.isFile()) {
      throw new SymlinkSecurityError(`冷归档文件路径不是普通文件（${path.basename(targetPath)}）`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function ensureSafeDirectory(dirPath: string): Promise<void> {
  await assertNotSymlink(dirPath, "dir");
  try {
    const st = await lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new SymlinkSecurityError(`冷归档目录路径无效（${path.basename(dirPath)}）`);
    }
    await chmod(dirPath, 0o700).catch(() => undefined);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const created = await lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new SymlinkSecurityError(`冷归档目录创建后校验失败（${path.basename(dirPath)}）`);
  }
  await chmod(dirPath, 0o700).catch(() => undefined);
}

export function isNodeSqliteVersionSupported(nodeVersion = process.versions.node): boolean {
  const clean = nodeVersion.replace(/^v/u, "");
  const parts = clean.split(".").map((segment) => Number.parseInt(segment, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  return major > 22 || (major === 22 && minor >= 13);
}

let cachedDefaultSqliteModule: typeof NodeSqlite | null | undefined;

async function defaultSqliteLoader(): Promise<typeof NodeSqlite | null> {
  if (cachedDefaultSqliteModule !== undefined) return cachedDefaultSqliteModule;
  if (!isNodeSqliteVersionSupported()) {
    cachedDefaultSqliteModule = null;
    return null;
  }
  try {
    const mod = await import("node:sqlite");
    if (typeof mod?.DatabaseSync === "function") {
      cachedDefaultSqliteModule = mod;
      return mod;
    }
  } catch {
    // Seamless fallback to jsonl-gzip when node:sqlite is unavailable.
  }
  cachedDefaultSqliteModule = null;
  return null;
}

export function sanitizeArchiveText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const extraScrubbed = raw
    .replace(/td_(?:bot|join|bridge)_[A-Za-z0-9_-]{8,}/gu, "[已脱敏令牌]")
    .replace(/\bbot_(?:ro_)?[A-Za-z0-9_-]{12,}\b/gu, "[已脱敏令牌]");
  return sanitizeKnowledgeText(extraScrubbed, maxChars);
}

function safeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeForSearch(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().trim();
}

function parseQueryClauses(rawQuery: string): QueryClause[] {
  const norm = normalizeForSearch(rawQuery);
  if (!norm) return [];
  const clauses: QueryClause[] = [];
  const seen = new Set<string>();
  QUERY_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUERY_TOKEN_RE.exec(norm)) !== null) {
    if (match[1]) {
      const digits = match[1];
      const text = `#${digits}`;
      const key = `seq:${digits}`;
      if (!seen.has(key)) {
        seen.add(key);
        clauses.push({ kind: "seq", seqNum: Number(digits), text, digits });
      }
    } else if (match[2]) {
      const run = match[2];
      const chars = Array.from(run);
      if (chars.length === 1) {
        const key = `han1:${chars[0]}`;
        if (!seen.has(key)) {
          seen.add(key);
          clauses.push({ kind: "han1", text: chars[0]! });
        }
      } else {
        const bigrams: string[] = [];
        for (let i = 0; i < chars.length - 1; i += 1) {
          bigrams.push(`${chars[i]}${chars[i + 1]}`);
        }
        const key = `han:${run}`;
        if (!seen.has(key)) {
          seen.add(key);
          clauses.push({ kind: "han", text: run, chars, bigrams });
        }
      }
    } else if (match[3]) {
      const token = match[3];
      const key = `ascii:${token}`;
      if (!seen.has(key)) {
        seen.add(key);
        clauses.push({ kind: "ascii", text: token });
      }
    }
  }
  return clauses;
}

function extractAsciiTokens(normText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  ASCII_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASCII_TOKEN_RE.exec(normText)) !== null) {
    const tok = match[0];
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

function escapeSqlLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function dedupeSanitizedList(values: readonly string[] | undefined, limit: number, maxItemChars: number): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const clean = sanitizeArchiveText(val, maxItemChars);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out.length > 0 ? out : undefined;
}

function pickPrimaryWorkerThread(item: TaskItem): string | undefined {
  const worker = item.linkedThreads.find((t) => t.role === "worker");
  return safeId(worker?.threadId ?? item.linkedThreads[0]?.threadId ?? item.botThreadId);
}

function sanitizeUsage(raw: unknown): AuditLogUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const cleanCount = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : undefined;
  const inputChars = cleanCount(r.inputChars);
  const outputChars = cleanCount(r.outputChars);
  const estimatedTokens = cleanCount(r.estimatedTokens);
  if (inputChars === undefined || outputChars === undefined || estimatedTokens === undefined) {
    return undefined;
  }
  const inputTokens = cleanCount(r.inputTokens);
  const outputTokens = cleanCount(r.outputTokens);
  const totalTokens = cleanCount(r.totalTokens);
  return {
    inputChars,
    outputChars,
    estimatedTokens,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function bucketForTimestamp(ms: number, rotation: ColdArchiveRotation): string {
  const iso = new Date(ms).toISOString();
  return rotation === "month" ? iso.slice(0, 7) : iso.slice(0, 10);
}

function bucketBounds(bucket: string): { startMs: number; endMs: number } {
  if (bucket.length === 7) {
    const [yRaw, mRaw] = bucket.split("-");
    const year = Number.parseInt(yRaw ?? "1970", 10);
    const month = Number.parseInt(mRaw ?? "1", 10);
    const startMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
    const endMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - 1;
    return { startMs, endMs };
  }
  const [yRaw, mRaw, dRaw] = bucket.split("-");
  const year = Number.parseInt(yRaw ?? "1970", 10);
  const month = Number.parseInt(mRaw ?? "1", 10);
  const day = Number.parseInt(dRaw ?? "1", 10);
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const endMs = startMs + DAY_MS - 1;
  return { startMs, endMs };
}

function parseShardFilename(fileName: string, dirPath: string): ShardDescriptor | null {
  const match = SHARD_FILE_RE.exec(fileName);
  if (!match) return null;
  const prefix = match[1] as "conclusions" | "audit";
  const bucket = match[2]!;
  const part = match[3] ? Number.parseInt(match[3], 10) : 0;
  const compressed = Boolean(match[4]);
  const { startMs, endMs } = bucketBounds(bucket);
  return {
    fileName,
    fullPath: path.join(dirPath, fileName),
    prefix,
    bucket,
    part,
    compressed,
    startMs,
    endMs,
  };
}

function buildConclusionSearchText(rec: ArchivedConclusionRecord): string {
  return normalizeForSearch(
    [
      rec.seq !== undefined ? `#${rec.seq} ${rec.seq}` : "",
      rec.title,
      rec.summary ?? "",
      rec.details ?? "",
      rec.rollback ?? "",
      ...(rec.commits ?? []),
      ...(rec.artifacts ?? []),
      rec.projectName ?? "",
      rec.botName ?? "",
      rec.botId ?? "",
      rec.machineName ?? "",
      rec.machineId ?? "",
      rec.statusLabel,
      rec.status,
    ]
      .filter(Boolean)
      .join(" | "),
  );
}

function buildAuditSearchText(rec: ArchivedAuditRecord): string {
  return normalizeForSearch(
    [
      rec.action,
      rec.principalKind,
      rec.principalId,
      rec.botId ?? "",
      rec.machineId ?? "",
      rec.targetId ?? "",
      rec.reason ?? "",
      rec.allowed ? "allowed" : "denied",
    ]
      .filter(Boolean)
      .join(" | "),
  );
}

function buildConclusionSnippet(rec: ArchivedConclusionRecord, clauses: readonly QueryClause[]): string {
  const terms = clauses.flatMap((c) => (c.kind === "han" && c.chars.length >= 4 ? [c.text, ...c.bigrams] : [c.text]));
  const rawCandidate =
    rec.summary ||
    (rec.rollback ? `回滚：${rec.rollback}` : "") ||
    (rec.commits?.length ? `提交：${rec.commits.join("、")}` : "") ||
    rec.details ||
    rec.title;
  const clean = sanitizeArchiveText(rawCandidate, 600) || sanitizeArchiveText(rec.title, 120);
  if (clean.length <= 260) return clean;
  const norm = normalizeForSearch(clean);
  let pos = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = norm.indexOf(term);
    if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
  }
  if (pos <= 40) return `${clean.slice(0, 259).trimEnd()}…`;
  const start = Math.max(0, pos - 80);
  const end = Math.min(clean.length, start + 258);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end).trim()}${end < clean.length ? "…" : ""}`;
}

function buildAuditSnippet(rec: ArchivedAuditRecord): string {
  const parts = [
    `${rec.principalKind}:${sanitizeArchiveText(rec.principalId, 80) || rec.principalKind}`,
    rec.action,
    rec.allowed ? "允许" : "拒绝",
  ];
  if (rec.targetId) parts.push(`目标=${rec.targetId}`);
  if (rec.reason) parts.push(`原因=${sanitizeArchiveText(rec.reason, 160)}`);
  return parts.join(" · ");
}

function scoreRecordAgainstClauses(
  record: ArchivedRecord,
  clauses: readonly QueryClause[],
  normQuery: string,
  nowMs: number,
): number | null {
  const ts = record.kind === "conclusion" ? record.completedAt : record.at;
  if (clauses.length === 0) {
    return ts;
  }

  const fields: Array<{ name: string; weight: number; norm: string; tokens: string[] }> =
    record.kind === "conclusion"
      ? [
          ...(record.seq !== undefined
            ? [{ name: "seq", weight: 12, norm: `#${record.seq} ${record.seq}`, tokens: [`#${record.seq}`, String(record.seq)] }]
            : []),
          { name: "title", weight: 7, norm: normalizeForSearch(record.title), tokens: extractAsciiTokens(normalizeForSearch(record.title)) },
          ...(record.commits?.length
            ? [{ name: "commits", weight: 6, norm: normalizeForSearch(record.commits.join(" ")), tokens: extractAsciiTokens(normalizeForSearch(record.commits.join(" "))) }]
            : []),
          ...(record.summary
            ? [{ name: "summary", weight: 4.2, norm: normalizeForSearch(record.summary), tokens: extractAsciiTokens(normalizeForSearch(record.summary)) }]
            : []),
          ...(record.rollback
            ? [{ name: "rollback", weight: 3.6, norm: normalizeForSearch(record.rollback), tokens: extractAsciiTokens(normalizeForSearch(record.rollback)) }]
            : []),
          ...(record.artifacts?.length
            ? [{ name: "artifacts", weight: 3.4, norm: normalizeForSearch(record.artifacts.join(" ")), tokens: extractAsciiTokens(normalizeForSearch(record.artifacts.join(" "))) }]
            : []),
          ...(record.details
            ? [{ name: "details", weight: 3.0, norm: normalizeForSearch(record.details), tokens: extractAsciiTokens(normalizeForSearch(record.details)) }]
            : []),
          {
            name: "meta",
            weight: 2.4,
            norm: normalizeForSearch([record.projectName ?? "", record.botName ?? "", record.botId ?? "", record.machineName ?? "", record.machineId ?? "", record.statusLabel].join(" ")),
            tokens: extractAsciiTokens(normalizeForSearch([record.projectName ?? "", record.botName ?? "", record.botId ?? "", record.machineName ?? "", record.machineId ?? ""].join(" "))),
          },
        ]
      : [
          { name: "action", weight: 7, norm: normalizeForSearch(record.action), tokens: extractAsciiTokens(normalizeForSearch(record.action)) },
          ...(record.reason
            ? [{ name: "reason", weight: 4.5, norm: normalizeForSearch(record.reason), tokens: extractAsciiTokens(normalizeForSearch(record.reason)) }]
            : []),
          ...(record.targetId
            ? [{ name: "target", weight: 4.0, norm: normalizeForSearch(record.targetId), tokens: extractAsciiTokens(normalizeForSearch(record.targetId)) }]
            : []),
          {
            name: "meta",
            weight: 2.5,
            norm: normalizeForSearch([record.principalId, record.botId ?? "", record.machineId ?? "", record.principalKind].join(" ")),
            tokens: extractAsciiTokens(normalizeForSearch([record.principalId, record.botId ?? "", record.machineId ?? "", record.principalKind].join(" "))),
          },
        ];

  let totalScore = 0;
  for (const clause of clauses) {
    let bestClauseScore = 0;
    let matched = false;
    for (const field of fields) {
      let multiplier = 0;
      let bonus = 0;
      if (clause.kind === "seq") {
        if (record.kind === "conclusion" && field.name === "seq" && record.seq === clause.seqNum) {
          multiplier = 1.0;
          bonus = 20;
        } else if (field.tokens.includes(clause.digits) || field.norm.includes(clause.text)) {
          multiplier = 1.0;
        }
      } else if (clause.kind === "han" || clause.kind === "han1") {
        if (field.norm.includes(clause.text)) {
          multiplier = 1.0;
          if (field.name === "title" && (field.norm === normQuery || field.norm.startsWith(clause.text))) {
            bonus = 2.0;
          } else if (clause.kind === "han" && clause.chars.length >= 4) {
            bonus = 1.2;
          }
        }
      } else {
        if (field.tokens.includes(clause.text)) {
          multiplier = 1.0;
          if (field.name === "title" && field.norm === normQuery) bonus = 2.5;
        } else if (clause.text.length >= 3 && field.tokens.some((tok) => tok.startsWith(clause.text))) {
          multiplier = field.name === "commits" ? 0.95 : 0.85;
        }
      }
      if (multiplier > 0) {
        matched = true;
        const candidate = field.weight * multiplier + bonus;
        if (candidate > bestClauseScore) bestClauseScore = candidate;
      }
    }

    if (!matched && clause.kind === "han" && clause.chars.length >= 4) {
      const covered = new Uint8Array(clause.chars.length);
      let maxWeight = 0;
      for (const field of fields) {
        let hit = false;
        for (let i = 0; i < clause.bigrams.length; i += 1) {
          if (field.norm.includes(clause.bigrams[i]!)) {
            covered[i] = 1;
            covered[i + 1] = 1;
            hit = true;
          }
        }
        if (hit && field.weight > maxWeight) maxWeight = field.weight;
      }
      if (covered.every((f) => f === 1)) {
        matched = true;
        bestClauseScore = maxWeight * 0.72;
      }
    }

    if (!matched) return null;
    totalScore += bestClauseScore;
  }

  const ageDays = Math.max(0, (nowMs - ts) / DAY_MS);
  const timeFactor = 0.65 + 0.35 / (1 + ageDays / 30);
  return Math.round(totalScore * timeFactor * 100) / 100;
}

function matchesStructuredFilters(record: ArchivedRecord, query: ArchiveSearchQuery): boolean {
  if (query.kind && query.kind !== "all" && record.kind !== query.kind) return false;
  const ts = record.kind === "conclusion" ? record.completedAt : record.at;
  if (typeof query.since === "number" && Number.isFinite(query.since) && ts < query.since) return false;
  if (typeof query.until === "number" && Number.isFinite(query.until) && ts > query.until) return false;
  if (query.machineId?.trim() && record.machineId !== query.machineId.trim()) return false;
  if (query.botId?.trim() && record.botId !== query.botId.trim()) return false;

  if (record.kind === "conclusion") {
    if (query.action?.trim()) return false;
    if (query.botName?.trim()) {
      const target = normalizeForSearch(query.botName);
      if (!normalizeForSearch(record.botName ?? "").includes(target)) return false;
    }
    if (query.projectName?.trim()) {
      const target = normalizeForSearch(query.projectName);
      if (!normalizeForSearch(record.projectName ?? "").includes(target)) return false;
    }
    if (query.status?.trim() && query.status !== "all") {
      const st = query.status.trim();
      if (st === "closed") {
        if (record.status !== "done" && record.status !== "cancelled") return false;
      } else if (st === "active") {
        if (record.status === "done" || record.status === "cancelled") return false;
      } else if (record.status !== st) {
        return false;
      }
    }
  } else {
    if (query.projectName?.trim() || query.botName?.trim()) return false;
    if (query.action?.trim() && record.action !== query.action.trim()) return false;
    if (query.status?.trim() && query.status !== "all") {
      const st = query.status.trim().toLowerCase();
      if (st === "allowed" && !record.allowed) return false;
      if (st === "denied" && record.allowed) return false;
      if (st !== "allowed" && st !== "denied") return false;
    }
  }
  return true;
}

function sanitizeConclusionRecordForOutput(rec: ArchivedConclusionRecord): ArchivedConclusionRecord {
  const cleanTitle = sanitizeArchiveText(rec.title, 120) || (rec.seq !== undefined ? `#${rec.seq}` : rec.id);
  const cleanSummary = rec.summary ? sanitizeArchiveText(rec.summary, 600) || undefined : undefined;
  const cleanDetails = rec.details ? sanitizeArchiveText(rec.details, 1200) || undefined : undefined;
  const cleanRollback = rec.rollback ? sanitizeArchiveText(rec.rollback, 300) || undefined : undefined;
  const cleanProjectName = rec.projectName ? sanitizeArchiveText(rec.projectName, 120) || undefined : undefined;
  const cleanBotName = rec.botName ? sanitizeArchiveText(rec.botName, 64) || undefined : undefined;
  const cleanMachineName = rec.machineName ? sanitizeArchiveText(rec.machineName, 64) || undefined : undefined;
  const commits = dedupeSanitizedList(rec.commits, 10, 160);
  const artifacts = dedupeSanitizedList(rec.artifacts, 8, 180);
  const botId = safeId(rec.botId);
  const machineId = safeId(rec.machineId);
  const projectId = safeId(rec.projectId);
  const botThreadId = safeId(rec.botThreadId);
  const threadId = safeId(rec.threadId);
  return {
    kind: "conclusion",
    dedupeKey: rec.dedupeKey,
    id: rec.id,
    ...(rec.seq !== undefined ? { seq: rec.seq } : {}),
    title: cleanTitle,
    ...(cleanSummary ? { summary: cleanSummary } : {}),
    ...(cleanDetails ? { details: cleanDetails } : {}),
    status: rec.status,
    statusLabel: rec.statusLabel,
    ...(projectId ? { projectId } : {}),
    ...(cleanProjectName ? { projectName: cleanProjectName } : {}),
    ...(botId ? { botId } : {}),
    ...(cleanBotName ? { botName: cleanBotName } : {}),
    ...(botThreadId ? { botThreadId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(cleanMachineName ? { machineName: cleanMachineName } : {}),
    ...(threadId ? { threadId } : {}),
    ...(commits ? { commits } : {}),
    ...(cleanRollback ? { rollback: cleanRollback } : {}),
    ...(artifacts ? { artifacts } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    completedAt: rec.completedAt,
    archivedAt: rec.archivedAt,
  };
}

function sanitizeAuditRecordForOutput(rec: ArchivedAuditRecord): ArchivedAuditRecord {
  const principalId = sanitizeArchiveText(rec.principalId, 120) || rec.principalKind;
  const action = sanitizeArchiveText(rec.action, 80) || "unknown";
  const reason = rec.reason ? sanitizeArchiveText(rec.reason, 200) || undefined : undefined;
  const machineId = safeId(rec.machineId);
  const botId = safeId(rec.botId);
  const targetId = safeId(rec.targetId);
  const usage = sanitizeUsage(rec.usage);
  return {
    kind: "audit",
    dedupeKey: rec.dedupeKey,
    id: rec.id,
    at: rec.at,
    principalKind: rec.principalKind,
    principalId,
    ...(machineId ? { machineId } : {}),
    ...(botId ? { botId } : {}),
    action,
    ...(targetId ? { targetId } : {}),
    allowed: rec.allowed,
    ...(reason ? { reason } : {}),
    ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
    ...(usage ? { usage } : {}),
    archivedAt: rec.archivedAt,
  };
}

function toSearchHit(record: ArchivedRecord, score: number, clauses: readonly QueryClause[]): ArchiveSearchHit {
  if (record.kind === "conclusion") {
    const clean = sanitizeConclusionRecordForOutput(record);
    return {
      id: clean.id,
      kind: "conclusion",
      archivedAt: clean.archivedAt,
      timestamp: clean.completedAt,
      snippet: buildConclusionSnippet(clean, clauses),
      score,
      ...(clean.seq !== undefined ? { seq: clean.seq } : {}),
      title: clean.title,
      ...(clean.summary ? { summary: clean.summary } : {}),
      status: clean.status,
      statusLabel: clean.statusLabel,
      ...(clean.projectName ? { projectName: clean.projectName } : {}),
      ...(clean.botId ? { botId: clean.botId } : {}),
      ...(clean.botName ? { botName: clean.botName } : {}),
      ...(clean.botThreadId ? { botThreadId: clean.botThreadId } : {}),
      ...(clean.machineId ? { machineId: clean.machineId } : {}),
      ...(clean.machineName ? { machineName: clean.machineName } : {}),
      ...(clean.threadId ? { threadId: clean.threadId } : {}),
      ...(clean.commits ? { commits: clean.commits } : {}),
      ...(clean.rollback ? { rollback: clean.rollback } : {}),
      ...(clean.artifacts ? { artifacts: clean.artifacts } : {}),
      createdAt: clean.createdAt,
      updatedAt: clean.updatedAt,
      completedAt: clean.completedAt,
    };
  }
  const clean = sanitizeAuditRecordForOutput(record);
  return {
    id: clean.id,
    kind: "audit",
    archivedAt: clean.archivedAt,
    timestamp: clean.at,
    snippet: buildAuditSnippet(clean),
    score,
    at: clean.at,
    principalKind: clean.principalKind,
    principalId: clean.principalId,
    ...(clean.machineId ? { machineId: clean.machineId } : {}),
    ...(clean.botId ? { botId: clean.botId } : {}),
    action: clean.action,
    ...(clean.targetId ? { targetId: clean.targetId } : {}),
    allowed: clean.allowed,
    ...(clean.reason ? { reason: clean.reason } : {}),
    ...(clean.durationMs !== undefined ? { durationMs: clean.durationMs } : {}),
    ...(clean.usage ? { usage: clean.usage } : {}),
  };
}

/**
 * Adaptive dual-backend read-only cold archive for completed TaskItem conclusions
 * and sanitized AuditLog records.
 *
 * - Never touches live hot-path JSON/JSONL files or in-memory indices.
 * - Zero native C++ dependencies: prefers Node's built-in `node:sqlite` (>=22.13)
 *   via safe dynamic import, and seamlessly falls back to `jsonl-gzip` rotated shards.
 */
export class ColdArchive {
  private readonly archiveDir: string | null;
  private readonly backendPref: ColdArchiveBackendPreference;
  private readonly rotation: ColdArchiveRotation;
  private readonly maxAgeDays: number;
  private readonly maxBytes: number;
  private readonly maxShardBytes: number;
  private readonly flushDelayMs: number;
  private readonly batchSize: number;
  private readonly maxPendingItems: number;
  private readonly now: () => number;
  private readonly resolveMachineName: ((machineId: string | undefined) => string | undefined) | undefined;
  private readonly sqliteLoader: () => Promise<typeof NodeSqlite | null>;

  private resolvedBackend: ColdArchiveBackendKind = "jsonl";
  private sqliteDb: NodeSqlite.DatabaseSync | null = null;
  private sqlitePath: string | null = null;
  private jsonlDir: string | null = null;
  private knownDedupeKeys = new Set<string>();
  private queue: ArchivedRecord[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private initPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;
  private droppedWrites = 0;
  private writeErrors = 0;
  private lastDropWarnAt = 0;
  private lastPrunedAt = 0;

  constructor(options: ColdArchiveOptions = {}) {
    this.archiveDir = options.archiveDir?.trim() ? path.resolve(options.archiveDir.trim()) : null;
    this.backendPref = options.backend ?? "auto";
    this.rotation = options.rotation ?? "day";
    this.maxAgeDays = Math.max(1, Math.trunc(options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS));
    this.maxBytes = Math.max(4_096, Math.trunc(options.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxShardBytes = Math.max(1_024, Math.trunc(options.maxShardBytes ?? DEFAULT_MAX_SHARD_BYTES));
    this.flushDelayMs = Math.max(0, Math.trunc(options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS));
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE));
    this.maxPendingItems = Math.max(16, Math.trunc(options.maxPendingItems ?? DEFAULT_MAX_PENDING_ITEMS));
    this.now = options.now ?? (() => Date.now());
    this.resolveMachineName = options.resolveMachineName;
    this.sqliteLoader = options.sqliteLoader ?? defaultSqliteLoader;

    if (this.backendPref === "jsonl") {
      this.resolvedBackend = "jsonl";
    } else if (this.backendPref === "sqlite" || isNodeSqliteVersionSupported()) {
      this.resolvedBackend = "sqlite";
    } else {
      this.resolvedBackend = "jsonl";
    }

    if (this.archiveDir) {
      this.initPromise = this.initialize().catch((error) => {
        this.writeErrors += 1;
        const msg = sanitizeArchiveText(error instanceof Error ? error.message : String(error), 200) || "init error";
        process.stderr.write(`[cold-archive] init failed: ${msg}\n`);
      });
    }
  }

  getBackend(): ColdArchiveBackendKind {
    return this.resolvedBackend;
  }

  isEnabled(): boolean {
    return Boolean(this.archiveDir);
  }

  async ready(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
    }
  }

  private async initialize(): Promise<void> {
    if (!this.archiveDir) return;
    await ensureSafeDirectory(this.archiveDir);

    if (this.backendPref !== "jsonl") {
      const sqliteMod = await this.sqliteLoader();
      if (sqliteMod) {
        const dbPath = path.join(this.archiveDir, SQLITE_FILENAME);
        await assertNotSymlink(dbPath, "file");
        await assertNotSymlink(`${dbPath}-wal`, "file");
        await assertNotSymlink(`${dbPath}-shm`, "file");
        try {
          const db = new sqliteMod.DatabaseSync(dbPath, { timeout: 3_000 });
          db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 3000;
            PRAGMA temp_store = MEMORY;
            CREATE TABLE IF NOT EXISTS archived_conclusions (
              seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
              dedupe_key TEXT NOT NULL UNIQUE,
              id TEXT NOT NULL,
              seq INTEGER,
              title TEXT NOT NULL,
              summary TEXT,
              details TEXT,
              status TEXT NOT NULL,
              status_label TEXT NOT NULL,
              project_id TEXT,
              project_name TEXT,
              bot_id TEXT,
              bot_name TEXT,
              bot_thread_id TEXT,
              machine_id TEXT,
              machine_name TEXT,
              thread_id TEXT,
              commits_json TEXT,
              rollback TEXT,
              artifacts_json TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              completed_at INTEGER NOT NULL,
              archived_at INTEGER NOT NULL,
              search_text TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_conclusions_completed_at ON archived_conclusions(completed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_conclusions_bot_id ON archived_conclusions(bot_id, completed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_conclusions_machine_id ON archived_conclusions(machine_id, completed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_conclusions_id ON archived_conclusions(id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS archived_audit (
              seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
              dedupe_key TEXT NOT NULL UNIQUE,
              id TEXT NOT NULL,
              at INTEGER NOT NULL,
              principal_kind TEXT NOT NULL,
              principal_id TEXT NOT NULL,
              machine_id TEXT,
              bot_id TEXT,
              action TEXT NOT NULL,
              target_id TEXT,
              allowed INTEGER NOT NULL,
              reason TEXT,
              duration_ms INTEGER,
              usage_json TEXT,
              archived_at INTEGER NOT NULL,
              search_text TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_audit_at ON archived_audit(at DESC);
            CREATE INDEX IF NOT EXISTS idx_audit_bot_id ON archived_audit(bot_id, at DESC);
            CREATE INDEX IF NOT EXISTS idx_audit_machine_id ON archived_audit(machine_id, at DESC);
            CREATE INDEX IF NOT EXISTS idx_audit_action ON archived_audit(action, at DESC);
          `);
          await this.ensureSqlitePermissions(dbPath);
          this.sqliteDb = db;
          this.sqlitePath = dbPath;
          this.resolvedBackend = "sqlite";
          return;
        } catch (error) {
          if (error instanceof SymlinkSecurityError) {
            throw error;
          }
          const msg = sanitizeArchiveText(error instanceof Error ? error.message : String(error), 200) || "sqlite init error";
          process.stderr.write(
            `[cold-archive] sqlite init failed, falling back to jsonl-gzip: ${msg}\n`,
          );
        }
      }
    }

    // Fallback or explicit jsonl-gzip backend
    await ensureSafeDirectory(this.archiveDir);
    const jDir = path.join(this.archiveDir, JSONL_SUBDIR);
    await ensureSafeDirectory(jDir);
    this.resolvedBackend = "jsonl";
    this.jsonlDir = jDir;
    await this.hydrateJsonlDedupeKeys(jDir);
  }

  private async ensureSqlitePermissions(dbPath: string): Promise<void> {
    for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      const st = await lstat(candidate).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new SymlinkSecurityError(`拒绝操作符号链接或非文件目标（${path.basename(candidate)}）`);
      }
      await chmod(candidate, 0o600).catch(() => undefined);
    }
  }

  private async hydrateJsonlDedupeKeys(jDir: string): Promise<void> {
    const shards = await this.listJsonlShards(jDir);
    for (const shard of shards) {
      if (this.knownDedupeKeys.size >= MAX_KNOWN_DEDUPE_KEYS) break;
      const records = await this.readJsonlShard(shard);
      for (const rec of records) {
        this.rememberDedupeKey(rec.dedupeKey);
        if (this.knownDedupeKeys.size >= MAX_KNOWN_DEDUPE_KEYS) break;
      }
    }
  }

  private rememberDedupeKey(key: string): void {
    if (this.knownDedupeKeys.size >= MAX_KNOWN_DEDUPE_KEYS) {
      const oldest = this.knownDedupeKeys.values().next().value;
      if (typeof oldest === "string") this.knownDedupeKeys.delete(oldest);
    }
    this.knownDedupeKeys.add(key);
  }

  /**
   * Non-blocking synchronous enqueue for completed/closed TaskItems.
   * Never reads raw chat transcripts and never throws on caller's hot path.
   */
  enqueueConclusion(item: TaskItem): boolean {
    if (this.closed || !this.archiveDir) return false;
    if (!item || !isClosedTaskItemStatus(item.status)) return false;

    const record = this.buildConclusionRecord(item);
    if (!record) return false;
    return this.enqueueRecord(record);
  }

  /**
   * Non-blocking synchronous enqueue for sanitized AuditLog entries.
   */
  enqueueAudit(entry: AuditLogEntry): boolean {
    if (this.closed || !this.archiveDir) return false;
    if (!entry || typeof entry.action !== "string") return false;

    const record = this.buildAuditRecord(entry);
    if (!record) return false;
    return this.enqueueRecord(record);
  }

  /**
   * Seed closed TaskItems already loaded on Relay boot without blocking startup.
   */
  seedClosedTaskItems(items: readonly TaskItem[]): number {
    if (this.closed || !this.archiveDir) return 0;
    let queued = 0;
    for (const item of items) {
      if (isClosedTaskItemStatus(item.status) && this.enqueueConclusion(item)) {
        queued += 1;
      }
    }
    return queued;
  }

  private buildConclusionRecord(item: TaskItem): ArchivedConclusionRecord | null {
    const id = safeId(item.id);
    if (!id) return null;
    const title = sanitizeArchiveText(item.title, 120) || `#${item.seq}`;
    const summary = item.summary ? sanitizeArchiveText(item.summary, 600) || undefined : undefined;
    const commits = dedupeSanitizedList(
      item.updates.flatMap((u) => u.commits ?? []),
      10,
      160,
    );
    const artifacts = dedupeSanitizedList(
      item.updates.flatMap((u) => u.artifacts ?? []),
      8,
      180,
    );
    let latestRollback: string | undefined;
    for (let i = item.updates.length - 1; i >= 0; i -= 1) {
      const rb = item.updates[i]?.rollback;
      if (rb && rb.trim()) {
        latestRollback = sanitizeArchiveText(rb, 300) || undefined;
        if (latestRollback) break;
      }
    }
    if (!latestRollback && item.needsYou?.rollback) {
      latestRollback = sanitizeArchiveText(item.needsYou.rollback, 300) || undefined;
    }

    const detailParts = [
      item.doneMeans ? sanitizeArchiveText(item.doneMeans, 400) : "",
      item.description ? sanitizeArchiveText(item.description, 400) : "",
      ...item.updates.slice(-5).map((u) => sanitizeArchiveText(u.text, 300)),
    ].filter(Boolean);
    const details = detailParts.length > 0 ? sanitizeArchiveText(detailParts.join(" | "), 1200) || undefined : undefined;

    const machineId = safeId(item.machineId);
    const resolvedMachine = item.machineName ?? this.resolveMachineName?.(machineId);
    const machineName = resolvedMachine ? sanitizeArchiveText(resolvedMachine, 64) || undefined : undefined;
    const botId = safeId(item.botId);
    const botName = item.botName ? sanitizeArchiveText(item.botName, 64) || undefined : undefined;
    const botThreadId = safeId(item.botThreadId);
    const projectId = safeId(item.projectId);
    const projectName = item.projectName ? sanitizeArchiveText(item.projectName, 120) || undefined : undefined;
    const threadId = pickPrimaryWorkerThread(item);
    const createdAt = Number.isFinite(item.createdAt) && item.createdAt > 0 ? Math.trunc(item.createdAt) : this.now();
    const updatedAt = Number.isFinite(item.updatedAt) && item.updatedAt > 0 ? Math.trunc(item.updatedAt) : createdAt;
    const completedAt =
      typeof item.completedAt === "number" && Number.isFinite(item.completedAt) && item.completedAt > 0
        ? Math.trunc(item.completedAt)
        : updatedAt;
    const archivedAt = this.now();
    const statusLabel = TASK_ITEM_STATUS_LABELS[item.status] ?? item.status;

    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          id,
          status: item.status,
          title,
          summary: summary ?? "",
          rollback: latestRollback ?? "",
          commits: commits ?? [],
          artifacts: artifacts ?? [],
          updatedAt,
          completedAt,
        }),
      )
      .digest("hex")
      .slice(0, 20);
    const dedupeKey = `conclusion:${id}:${updatedAt}:${digest}`;

    return {
      kind: "conclusion",
      dedupeKey,
      id,
      ...(Number.isSafeInteger(item.seq) && item.seq > 0 ? { seq: item.seq } : {}),
      title,
      ...(summary ? { summary } : {}),
      ...(details ? { details } : {}),
      status: item.status,
      statusLabel,
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(botId ? { botId } : {}),
      ...(botName ? { botName } : {}),
      ...(botThreadId ? { botThreadId } : {}),
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
      ...(threadId ? { threadId } : {}),
      ...(commits ? { commits } : {}),
      ...(latestRollback ? { rollback: latestRollback } : {}),
      ...(artifacts ? { artifacts } : {}),
      createdAt,
      updatedAt,
      completedAt,
      archivedAt,
    };
  }

  private buildAuditRecord(entry: AuditLogEntry): ArchivedAuditRecord | null {
    const at = Number.isFinite(entry.at) && entry.at > 0 ? Math.trunc(entry.at) : this.now();
    const principalKind =
      entry.principalKind === "owner" || entry.principalKind === "bot" || entry.principalKind === "anonymous"
        ? entry.principalKind
        : "anonymous";
    const principalId = sanitizeArchiveText(entry.principalId, 120) || principalKind;
    const machineId = safeId(entry.machineId);
    const botId = safeId(entry.botId);
    const action = sanitizeArchiveText(entry.action, 80) || "unknown";
    const targetId = safeId(entry.targetId);
    const allowed = Boolean(entry.allowed);
    const reason = entry.reason ? sanitizeArchiveText(entry.reason, 200) || undefined : undefined;
    const durationMs =
      typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? Math.max(0, Math.round(entry.durationMs))
        : undefined;
    const usage = sanitizeUsage(entry.usage);

    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          at,
          principalKind,
          principalId,
          machineId: machineId ?? "",
          botId: botId ?? "",
          action,
          targetId: targetId ?? "",
          allowed,
          reason: reason ?? "",
          durationMs: durationMs ?? null,
        }),
      )
      .digest("hex")
      .slice(0, 24);
    const dedupeKey = `audit:${at}:${hash}`;
    const id = `aud-${hash}`;

    return {
      kind: "audit",
      dedupeKey,
      id,
      at,
      principalKind,
      principalId,
      ...(machineId ? { machineId } : {}),
      ...(botId ? { botId } : {}),
      action,
      ...(targetId ? { targetId } : {}),
      allowed,
      ...(reason ? { reason } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(usage ? { usage } : {}),
      archivedAt: this.now(),
    };
  }

  private enqueueRecord(record: ArchivedRecord): boolean {
    if (this.queue.length >= this.maxPendingItems) {
      this.droppedWrites += 1;
      const now = this.now();
      if (now - this.lastDropWarnAt >= 60_000) {
        this.lastDropWarnAt = now;
        process.stderr.write(
          `[cold-archive] queue saturated (pending=${this.queue.length}); dropped=${this.droppedWrites}\n`,
        );
      }
      return false;
    }
    this.queue.push(record);
    this.scheduleFlush();
    return true;
  }

  private scheduleFlush(): void {
    if (this.closed || !this.archiveDir) return;
    if (this.queue.length >= this.batchSize) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.triggerBackgroundFlush();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.triggerBackgroundFlush();
    }, this.flushDelayMs);
    this.flushTimer.unref();
  }

  private triggerBackgroundFlush(): void {
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.drainQueue())
      .catch((error) => {
        this.writeErrors += 1;
        const msg = sanitizeArchiveText(error instanceof Error ? error.message : String(error), 200) || "flush error";
        process.stderr.write(`[cold-archive] background flush failed: ${msg}\n`);
      });
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.ready();
    this.triggerBackgroundFlush();
    await this.writeChain;
  }

  private async drainQueue(): Promise<void> {
    await this.ready();
    if (!this.archiveDir || this.queue.length === 0) return;

    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      if (this.resolvedBackend === "sqlite" && this.sqliteDb && this.sqlitePath) {
        await ensureSafeDirectory(this.archiveDir);
        await assertNotSymlink(this.sqlitePath, "file");
        await assertNotSymlink(`${this.sqlitePath}-wal`, "file");
        await assertNotSymlink(`${this.sqlitePath}-shm`, "file");
        this.writeBatchSqlite(this.sqliteDb, batch);
        await this.ensureSqlitePermissions(this.sqlitePath);
      } else if (this.jsonlDir) {
        await this.writeBatchJsonl(this.jsonlDir, batch);
      }
    }

    await this.maybePruneAfterFlush();
  }

  private writeBatchSqlite(db: NodeSqlite.DatabaseSync, batch: readonly ArchivedRecord[]): void {
    const insertConclusion = db.prepare(`
      INSERT OR IGNORE INTO archived_conclusions (
        dedupe_key, id, seq, title, summary, details, status, status_label,
        project_id, project_name, bot_id, bot_name, bot_thread_id,
        machine_id, machine_name, thread_id, commits_json, rollback, artifacts_json,
        created_at, updated_at, completed_at, archived_at, search_text
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);
    const insertAudit = db.prepare(`
      INSERT OR IGNORE INTO archived_audit (
        dedupe_key, id, at, principal_kind, principal_id, machine_id, bot_id,
        action, target_id, allowed, reason, duration_ms, usage_json, archived_at, search_text
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);

    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const rec of batch) {
        if (rec.kind === "conclusion") {
          insertConclusion.run(
            rec.dedupeKey,
            rec.id,
            rec.seq ?? null,
            rec.title,
            rec.summary ?? null,
            rec.details ?? null,
            rec.status,
            rec.statusLabel,
            rec.projectId ?? null,
            rec.projectName ?? null,
            rec.botId ?? null,
            rec.botName ?? null,
            rec.botThreadId ?? null,
            rec.machineId ?? null,
            rec.machineName ?? null,
            rec.threadId ?? null,
            rec.commits ? JSON.stringify(rec.commits) : null,
            rec.rollback ?? null,
            rec.artifacts ? JSON.stringify(rec.artifacts) : null,
            rec.createdAt,
            rec.updatedAt,
            rec.completedAt,
            rec.archivedAt,
            buildConclusionSearchText(rec),
          );
        } else {
          insertAudit.run(
            rec.dedupeKey,
            rec.id,
            rec.at,
            rec.principalKind,
            rec.principalId,
            rec.machineId ?? null,
            rec.botId ?? null,
            rec.action,
            rec.targetId ?? null,
            rec.allowed ? 1 : 0,
            rec.reason ?? null,
            rec.durationMs ?? null,
            rec.usage ? JSON.stringify(rec.usage) : null,
            rec.archivedAt,
            buildAuditSearchText(rec),
          );
        }
      }
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  private async writeBatchJsonl(jDir: string, batch: readonly ArchivedRecord[]): Promise<void> {
    if (!this.archiveDir) return;
    await ensureSafeDirectory(this.archiveDir);
    await ensureSafeDirectory(jDir);

    const currentBucket = bucketForTimestamp(this.now(), this.rotation);
    const grouped = new Map<string, { prefix: "conclusions" | "audit"; bucket: string; lines: string[] }>();

    for (const rec of batch) {
      if (this.knownDedupeKeys.has(rec.dedupeKey)) continue;
      this.rememberDedupeKey(rec.dedupeKey);
      const prefix = rec.kind === "conclusion" ? "conclusions" : "audit";
      const ts = rec.kind === "conclusion" ? rec.completedAt : rec.at;
      const bucket = bucketForTimestamp(ts, this.rotation);
      const groupKey = `${prefix}:${bucket}`;
      let group = grouped.get(groupKey);
      if (!group) {
        group = { prefix, bucket, lines: [] };
        grouped.set(groupKey, group);
      }
      group.lines.push(JSON.stringify(rec));
    }

    for (const group of grouped.values()) {
      if (group.lines.length === 0) continue;
      const appendText = `${group.lines.join("\n")}\n`;
      if (group.bucket === currentBucket) {
        const activePath = path.join(jDir, `${group.prefix}-${group.bucket}.jsonl`);
        await assertNotSymlink(activePath, "file");
        const existing = await readFile(activePath, "utf8").catch(() => "");
        const combined = existing + appendText;
        const combinedBytes = Buffer.byteLength(combined, "utf8");
        if (combinedBytes > this.maxShardBytes && existing.length > 0) {
          await this.rollShardToGzip(jDir, group.prefix, group.bucket, Buffer.from(existing, "utf8"));
          await this.writeFileAtomicRestricted(activePath, appendText);
        } else {
          await this.writeFileAtomicRestricted(activePath, combined);
        }
      } else {
        // Historical bucket: store directly as gzipped rotated shard part.
        await this.rollShardToGzip(jDir, group.prefix, group.bucket, Buffer.from(appendText, "utf8"));
      }
    }

    // Compress any leftover uncompressed shards from earlier buckets.
    await this.compressHistoricalShards(jDir, currentBucket);
  }

  private async rollShardToGzip(
    jDir: string,
    prefix: "conclusions" | "audit",
    bucket: string,
    content: Buffer,
  ): Promise<void> {
    const existing = await this.listJsonlShards(jDir);
    let maxPart = -1;
    let hasBaseGz = false;
    for (const shard of existing) {
      if (shard.prefix !== prefix || shard.bucket !== bucket || !shard.compressed) continue;
      if (shard.part === 0 && !shard.fileName.includes(".000.")) {
        hasBaseGz = true;
        maxPart = Math.max(maxPart, 0);
      } else {
        maxPart = Math.max(maxPart, shard.part);
      }
    }
    const targetName =
      !hasBaseGz && maxPart < 0
        ? `${prefix}-${bucket}.jsonl.gz`
        : `${prefix}-${bucket}.${String(maxPart + 1).padStart(3, "0")}.jsonl.gz`;
    const gzBuffer = await gzipAsync(content);
    await this.writeFileAtomicRestricted(path.join(jDir, targetName), gzBuffer);
  }

  private async compressHistoricalShards(jDir: string, currentBucket: string): Promise<void> {
    const shards = await this.listJsonlShards(jDir);
    for (const shard of shards) {
      if (shard.compressed || shard.bucket >= currentBucket) continue;
      try {
        await assertNotSymlink(shard.fullPath, "file");
        const raw = await readFile(shard.fullPath);
        if (raw.length > 0) {
          await this.rollShardToGzip(jDir, shard.prefix, shard.bucket, raw);
        }
        await unlink(shard.fullPath).catch(() => undefined);
      } catch {
        // Best effort compression of historical shard.
      }
    }
  }

  private async writeFileAtomicRestricted(targetPath: string, data: string | Buffer): Promise<void> {
    const dir = path.dirname(targetPath);
    await ensureSafeDirectory(dir);
    await assertNotSymlink(targetPath, "file");
    const tmp = path.join(dir, `.tmp-${path.basename(targetPath)}-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
      const handle = await open(tmp, flags, 0o600);
      try {
        await handle.writeFile(data);
        await handle.chmod(0o600).catch(() => undefined);
      } finally {
        await handle.close();
      }
      await assertNotSymlink(targetPath, "file");
      await rename(tmp, targetPath);
      await assertNotSymlink(targetPath, "file");
      await chmod(targetPath, 0o600);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  private async maybePruneAfterFlush(): Promise<void> {
    const nowMs = this.now();
    let needsSizePrune = false;
    if (this.resolvedBackend === "sqlite" && this.sqlitePath) {
      const bytes = await this.sqliteTotalBytes(this.sqlitePath);
      if (bytes > this.maxBytes) needsSizePrune = true;
    } else if (this.jsonlDir) {
      const shards = await this.listJsonlShards(this.jsonlDir);
      let bytes = 0;
      for (const s of shards) {
        const st = await stat(s.fullPath).catch(() => null);
        if (st) bytes += st.size;
      }
      if (bytes > this.maxBytes) needsSizePrune = true;
    }
    if (needsSizePrune || nowMs - this.lastPrunedAt >= 60_000) {
      await this.prune();
    }
  }

  async prune(): Promise<{ removedRecords: number; removedShards: number }> {
    await this.ready();
    if (!this.archiveDir) return { removedRecords: 0, removedShards: 0 };
    const nowMs = this.now();
    this.lastPrunedAt = nowMs;
    const cutoffMs = nowMs - this.maxAgeDays * DAY_MS;

    if (this.resolvedBackend === "sqlite" && this.sqliteDb && this.sqlitePath) {
      await ensureSafeDirectory(this.archiveDir);
      await assertNotSymlink(this.sqlitePath, "file");
      await assertNotSymlink(`${this.sqlitePath}-wal`, "file");
      await assertNotSymlink(`${this.sqlitePath}-shm`, "file");
      return this.pruneSqlite(this.sqliteDb, this.sqlitePath, cutoffMs);
    }
    if (this.jsonlDir) {
      await ensureSafeDirectory(this.archiveDir);
      await ensureSafeDirectory(this.jsonlDir);
      return this.pruneJsonl(this.jsonlDir, cutoffMs);
    }
    return { removedRecords: 0, removedShards: 0 };
  }

  private async sqliteTotalBytes(dbPath: string): Promise<number> {
    let total = 0;
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      const st = await lstat(p).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink()) total += st.size;
    }
    return total;
  }

  private async pruneSqlite(
    db: NodeSqlite.DatabaseSync,
    dbPath: string,
    cutoffMs: number,
  ): Promise<{ removedRecords: number; removedShards: number }> {
    let removedRecords = 0;
    const delCon = db.prepare("DELETE FROM archived_conclusions WHERE completed_at < ?").run(cutoffMs);
    const delAud = db.prepare("DELETE FROM archived_audit WHERE at < ?").run(cutoffMs);
    removedRecords += Number(delCon.changes) + Number(delAud.changes);

    if (removedRecords > 0) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    let currentBytes = await this.sqliteTotalBytes(dbPath);
    if (currentBytes > this.maxBytes) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      currentBytes = await this.sqliteTotalBytes(dbPath);

      for (let round = 0; round < 10 && currentBytes > this.maxBytes; round += 1) {
        const countRow = db
          .prepare(
            "SELECT (SELECT COUNT(*) FROM archived_conclusions) AS c_cnt, (SELECT COUNT(*) FROM archived_audit) AS a_cnt",
          )
          .get() as { c_cnt?: number; a_cnt?: number } | undefined;
        const cCount = Number(countRow?.c_cnt ?? 0);
        const aCount = Number(countRow?.a_cnt ?? 0);
        if (cCount + aCount === 0) break;

        let deletedThisRound = 0;
        if (aCount > 0) {
          const dropAudit = Math.max(1, Math.ceil(aCount * 0.35));
          const r = db
            .prepare(
              "DELETE FROM archived_audit WHERE seq_id IN (SELECT seq_id FROM archived_audit ORDER BY at ASC, seq_id ASC LIMIT ?)",
            )
            .run(dropAudit);
          deletedThisRound += Number(r.changes);
        }
        if (cCount > 0 && (aCount === 0 || round >= 2)) {
          const dropCon = Math.max(1, Math.ceil(cCount * 0.3));
          const r = db
            .prepare(
              "DELETE FROM archived_conclusions WHERE seq_id IN (SELECT seq_id FROM archived_conclusions ORDER BY completed_at ASC, seq_id ASC LIMIT ?)",
            )
            .run(dropCon);
          deletedThisRound += Number(r.changes);
        }
        removedRecords += deletedThisRound;
        db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
        await this.ensureSqlitePermissions(dbPath);
        currentBytes = await this.sqliteTotalBytes(dbPath);
        if (deletedThisRound === 0) break;
      }
    } else if (removedRecords > 0) {
      db.exec("VACUUM;");
      await this.ensureSqlitePermissions(dbPath);
    }

    return { removedRecords, removedShards: 0 };
  }

  private async pruneJsonl(
    jDir: string,
    cutoffMs: number,
  ): Promise<{ removedRecords: number; removedShards: number }> {
    let removedRecords = 0;
    let removedShards = 0;
    const shards = await this.listJsonlShards(jDir);

    // 1. Age-based pruning (oldest shards first)
    const remaining: Array<{ shard: ShardDescriptor; size: number }> = [];
    for (const shard of shards) {
      if (shard.endMs < cutoffMs) {
        await unlink(shard.fullPath).catch(() => undefined);
        removedShards += 1;
        continue;
      }
      if (shard.startMs < cutoffMs && cutoffMs <= shard.endMs) {
        const records = await this.readJsonlShard(shard);
        const kept = records.filter((rec) => {
          const ts = rec.kind === "conclusion" ? rec.completedAt : rec.at;
          if (ts < cutoffMs) {
            removedRecords += 1;
            return false;
          }
          return true;
        });
        if (kept.length === 0) {
          await unlink(shard.fullPath).catch(() => undefined);
          removedShards += 1;
          continue;
        }
        if (kept.length !== records.length) {
          const text = kept.map((r) => JSON.stringify(r)).join("\n") + "\n";
          const payload = shard.compressed ? await gzipAsync(Buffer.from(text, "utf8")) : Buffer.from(text, "utf8");
          await this.writeFileAtomicRestricted(shard.fullPath, payload);
        }
      }
      const st = await stat(shard.fullPath).catch(() => null);
      if (st) remaining.push({ shard, size: st.size });
    }

    // 2. Size-based pruning (oldest bucket / part first, preferring audit shards before conclusions on same bucket)
    remaining.sort((a, b) => {
      if (a.shard.bucket !== b.shard.bucket) return a.shard.bucket.localeCompare(b.shard.bucket);
      if (a.shard.prefix !== b.shard.prefix) return a.shard.prefix === "audit" ? -1 : 1;
      if (a.shard.part !== b.shard.part) return a.shard.part - b.shard.part;
      return a.shard.compressed === b.shard.compressed ? 0 : a.shard.compressed ? -1 : 1;
    });

    let totalBytes = remaining.reduce((acc, item) => acc + item.size, 0);
    while (totalBytes > this.maxBytes && remaining.length > 1) {
      const oldest = remaining.shift()!;
      await unlink(oldest.shard.fullPath).catch(() => undefined);
      totalBytes -= oldest.size;
      removedShards += 1;
    }

    // If a single remaining shard still exceeds maxBytes, trim oldest lines atomically.
    if (totalBytes > this.maxBytes && remaining.length === 1) {
      const only = remaining[0]!;
      const records = await this.readJsonlShard(only.shard);
      let kept = [...records];
      while (kept.length > 0) {
        const dropCount = Math.max(1, Math.ceil(kept.length * 0.35));
        kept = kept.slice(dropCount);
        removedRecords += dropCount;
        const text = kept.length > 0 ? kept.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
        const payload = only.shard.compressed
          ? (text ? await gzipAsync(Buffer.from(text, "utf8")) : Buffer.alloc(0))
          : Buffer.from(text, "utf8");
        if (payload.length <= this.maxBytes || kept.length === 0) {
          if (kept.length === 0) {
            await unlink(only.shard.fullPath).catch(() => undefined);
            removedShards += 1;
          } else {
            await this.writeFileAtomicRestricted(only.shard.fullPath, payload);
          }
          break;
        }
      }
    }

    return { removedRecords, removedShards };
  }

  private async listJsonlShards(jDir: string): Promise<ShardDescriptor[]> {
    const dirStat = await lstat(jDir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }
    const names = await readdir(jDir).catch(() => [] as string[]);
    const out: ShardDescriptor[] = [];
    for (const name of names) {
      if (name.startsWith(".tmp-")) continue;
      const fullPath = path.join(jDir, name);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      const desc = parseShardFilename(name, jDir);
      if (desc) out.push(desc);
    }
    out.sort((a, b) => {
      if (a.bucket !== b.bucket) return a.bucket.localeCompare(b.bucket);
      if (a.part !== b.part) return a.part - b.part;
      return a.fileName.localeCompare(b.fileName);
    });
    return out;
  }

  private async readJsonlShard(shard: ShardDescriptor): Promise<ArchivedRecord[]> {
    let raw: Buffer;
    try {
      await assertNotSymlink(shard.fullPath, "file");
      raw = await readFile(shard.fullPath);
    } catch {
      return [];
    }
    let text: string;
    try {
      text = shard.compressed ? (await gunzipAsync(raw)).toString("utf8") : raw.toString("utf8");
    } catch {
      return [];
    }
    const out: ArchivedRecord[] = [];
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<ArchivedRecord>;
        if (!parsed || typeof parsed !== "object") continue;
        if (parsed.kind === "conclusion" && typeof parsed.id === "string" && typeof parsed.title === "string") {
          out.push(sanitizeConclusionRecordForOutput(parsed as ArchivedConclusionRecord));
        } else if (parsed.kind === "audit" && typeof parsed.id === "string" && typeof parsed.action === "string") {
          out.push(sanitizeAuditRecordForOutput(parsed as ArchivedAuditRecord));
        }
      } catch {
        // Ignore malformed line defensively.
      }
    }
    return out;
  }

  async search(rawQuery: ArchiveSearchQuery = {}): Promise<ArchiveSearchResult> {
    const startNs = process.hrtime.bigint();
    await this.flush();

    const nowMs = this.now();
    const queryText = typeof rawQuery.query === "string" ? rawQuery.query.trim() : "";
    const kind: ArchiveRecordKind | "all" =
      rawQuery.kind === "conclusion" || rawQuery.kind === "audit" ? rawQuery.kind : "all";
    const limit =
      typeof rawQuery.limit === "number" && Number.isInteger(rawQuery.limit) && rawQuery.limit > 0
        ? Math.min(rawQuery.limit, MAX_QUERY_LIMIT)
        : DEFAULT_QUERY_LIMIT;
    const offset =
      typeof rawQuery.offset === "number" && Number.isInteger(rawQuery.offset) && rawQuery.offset >= 0
        ? Math.min(rawQuery.offset, MAX_OFFSET)
        : 0;

    const clauses = parseQueryClauses(queryText);
    const normQuery = normalizeForSearch(queryText);

    if (!this.archiveDir || (queryText.length > 0 && clauses.length === 0)) {
      return {
        backend: this.resolvedBackend,
        query: queryText,
        kind,
        totalMatched: 0,
        limit,
        offset,
        hasMore: false,
        nextOffset: null,
        tookMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100,
        hits: [],
        serverTime: nowMs,
      };
    }

    const candidates =
      this.resolvedBackend === "sqlite" && this.sqliteDb
        ? this.fetchCandidatesSqlite(this.sqliteDb, { ...rawQuery, kind }, clauses)
        : this.jsonlDir
          ? await this.fetchCandidatesJsonl(this.jsonlDir, { ...rawQuery, kind })
          : [];

    // Deduplicate identical records by dedupeKey and collapse conclusions by source id (keeping latest).
    const dedupedByKey = new Map<string, ArchivedRecord>();
    for (const rec of candidates) {
      if (!matchesStructuredFilters(rec, { ...rawQuery, kind })) continue;
      if (!dedupedByKey.has(rec.dedupeKey)) {
        dedupedByKey.set(rec.dedupeKey, rec);
      }
    }

    const latestConclusionsById = new Map<string, ArchivedConclusionRecord>();
    const auditRecords: ArchivedAuditRecord[] = [];
    for (const rec of dedupedByKey.values()) {
      if (rec.kind === "conclusion") {
        const prev = latestConclusionsById.get(rec.id);
        if (!prev || rec.updatedAt > prev.updatedAt || (rec.updatedAt === prev.updatedAt && rec.archivedAt > prev.archivedAt)) {
          latestConclusionsById.set(rec.id, rec);
        }
      } else {
        auditRecords.push(rec);
      }
    }

    const scored: Array<{ record: ArchivedRecord; score: number; ts: number }> = [];
    for (const rec of [...latestConclusionsById.values(), ...auditRecords]) {
      const score = scoreRecordAgainstClauses(rec, clauses, normQuery, nowMs);
      if (score === null) continue;
      const ts = rec.kind === "conclusion" ? rec.completedAt : rec.at;
      scored.push({ record: rec, score, ts });
    }

    scored.sort((a, b) => {
      if (clauses.length > 0 && b.score !== a.score) return b.score - a.score;
      if (b.ts !== a.ts) return b.ts - a.ts;
      return a.record.id.localeCompare(b.record.id);
    });

    const page = scored.slice(offset, offset + limit);
    const hasMore = offset + page.length < scored.length;
    return {
      backend: this.resolvedBackend,
      query: queryText,
      kind,
      totalMatched: scored.length,
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
      tookMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100,
      hits: page.map(({ record, score }) => toSearchHit(record, score, clauses)),
      serverTime: nowMs,
    };
  }

  private buildSqliteSearchClause(clauses: readonly QueryClause[]): { sql: string; params: Array<string | number> } {
    if (clauses.length === 0) return { sql: "", params: [] };
    const parts: string[] = [];
    const params: Array<string | number> = [];

    for (const clause of clauses) {
      if (clause.kind === "seq") {
        parts.push("(search_text LIKE ? ESCAPE '\\' OR search_text LIKE ? ESCAPE '\\')");
        params.push(`%${escapeSqlLike(clause.text)}%`, `%${escapeSqlLike(clause.digits)}%`);
      } else if (clause.kind === "han1") {
        parts.push("search_text LIKE ? ESCAPE '\\'");
        params.push(`%${escapeSqlLike(clause.text)}%`);
      } else if (clause.kind === "han") {
        if (clause.chars.length < 4) {
          for (const bg of clause.bigrams) {
            parts.push("search_text LIKE ? ESCAPE '\\'");
            params.push(`%${escapeSqlLike(bg)}%`);
          }
        } else {
          const orParts = clause.bigrams.map(() => "search_text LIKE ? ESCAPE '\\'");
          parts.push(`(${orParts.join(" OR ")})`);
          for (const bg of clause.bigrams) {
            params.push(`%${escapeSqlLike(bg)}%`);
          }
        }
      } else {
        const needle = clause.text.length >= 3 ? clause.text : clause.text;
        parts.push("search_text LIKE ? ESCAPE '\\'");
        params.push(`%${escapeSqlLike(needle)}%`);
      }
    }

    return {
      sql: parts.length > 0 ? ` AND ${parts.join(" AND ")}` : "",
      params,
    };
  }

  private fetchCandidatesSqlite(
    db: NodeSqlite.DatabaseSync,
    query: ArchiveSearchQuery,
    clauses: readonly QueryClause[],
  ): ArchivedRecord[] {
    const out: ArchivedRecord[] = [];
    const clauseSql = this.buildSqliteSearchClause(clauses);

    if (query.kind !== "audit" && !query.action?.trim()) {
      const where: string[] = ["1=1"];
      const params: Array<string | number> = [];
      if (query.botId?.trim()) {
        where.push("bot_id = ?");
        params.push(query.botId.trim());
      }
      if (query.machineId?.trim()) {
        where.push("machine_id = ?");
        params.push(query.machineId.trim());
      }
      if (typeof query.since === "number" && Number.isFinite(query.since)) {
        where.push("completed_at >= ?");
        params.push(Math.trunc(query.since));
      }
      if (typeof query.until === "number" && Number.isFinite(query.until)) {
        where.push("completed_at <= ?");
        params.push(Math.trunc(query.until));
      }
      const sql = `SELECT * FROM archived_conclusions WHERE ${where.join(" AND ")}${clauseSql.sql} ORDER BY completed_at DESC, seq_id DESC LIMIT 2000`;
      const rows = db.prepare(sql).all(...params, ...clauseSql.params) as unknown as SqliteConclusionRow[];
      for (const row of rows) {
        out.push(this.rowToConclusion(row));
      }
    }

    if (query.kind !== "conclusion" && !query.projectName?.trim() && !query.botName?.trim()) {
      const where: string[] = ["1=1"];
      const params: Array<string | number> = [];
      if (query.botId?.trim()) {
        where.push("bot_id = ?");
        params.push(query.botId.trim());
      }
      if (query.machineId?.trim()) {
        where.push("machine_id = ?");
        params.push(query.machineId.trim());
      }
      if (query.action?.trim()) {
        where.push("action = ?");
        params.push(query.action.trim());
      }
      if (typeof query.since === "number" && Number.isFinite(query.since)) {
        where.push("at >= ?");
        params.push(Math.trunc(query.since));
      }
      if (typeof query.until === "number" && Number.isFinite(query.until)) {
        where.push("at <= ?");
        params.push(Math.trunc(query.until));
      }
      const sql = `SELECT * FROM archived_audit WHERE ${where.join(" AND ")}${clauseSql.sql} ORDER BY at DESC, seq_id DESC LIMIT 2000`;
      const rows = db.prepare(sql).all(...params, ...clauseSql.params) as unknown as SqliteAuditRow[];
      for (const row of rows) {
        out.push(this.rowToAudit(row));
      }
    }

    return out;
  }

  private rowToConclusion(row: SqliteConclusionRow): ArchivedConclusionRecord {
    const parseArray = (raw: string | null): string[] | undefined => {
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : undefined;
      } catch {
        return undefined;
      }
    };
    return sanitizeConclusionRecordForOutput({
      kind: "conclusion",
      dedupeKey: row.dedupe_key,
      id: row.id,
      ...(typeof row.seq === "number" ? { seq: row.seq } : {}),
      title: row.title,
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.details ? { details: row.details } : {}),
      status: row.status,
      statusLabel: row.status_label,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.project_name ? { projectName: row.project_name } : {}),
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      ...(row.bot_name ? { botName: row.bot_name } : {}),
      ...(row.bot_thread_id ? { botThreadId: row.bot_thread_id } : {}),
      ...(row.machine_id ? { machineId: row.machine_id } : {}),
      ...(row.machine_name ? { machineName: row.machine_name } : {}),
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      ...(parseArray(row.commits_json) ? { commits: parseArray(row.commits_json)! } : {}),
      ...(row.rollback ? { rollback: row.rollback } : {}),
      ...(parseArray(row.artifacts_json) ? { artifacts: parseArray(row.artifacts_json)! } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      archivedAt: row.archived_at,
    });
  }

  private rowToAudit(row: SqliteAuditRow): ArchivedAuditRecord {
    let usage: AuditLogUsage | undefined;
    if (row.usage_json) {
      try {
        usage = sanitizeUsage(JSON.parse(row.usage_json));
      } catch {
        usage = undefined;
      }
    }
    const principalKind =
      row.principal_kind === "owner" || row.principal_kind === "bot" || row.principal_kind === "anonymous"
        ? row.principal_kind
        : "anonymous";
    return sanitizeAuditRecordForOutput({
      kind: "audit",
      dedupeKey: row.dedupe_key,
      id: row.id,
      at: row.at,
      principalKind,
      principalId: row.principal_id,
      ...(row.machine_id ? { machineId: row.machine_id } : {}),
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      action: row.action,
      ...(row.target_id ? { targetId: row.target_id } : {}),
      allowed: row.allowed === 1,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(typeof row.duration_ms === "number" ? { durationMs: row.duration_ms } : {}),
      ...(usage ? { usage } : {}),
      archivedAt: row.archived_at,
    });
  }

  private async fetchCandidatesJsonl(jDir: string, query: ArchiveSearchQuery): Promise<ArchivedRecord[]> {
    const shards = await this.listJsonlShards(jDir);
    const out: ArchivedRecord[] = [];
    // Read newest shards first
    for (let i = shards.length - 1; i >= 0; i -= 1) {
      const shard = shards[i]!;
      if (query.kind === "conclusion" && shard.prefix !== "conclusions") continue;
      if (query.kind === "audit" && shard.prefix !== "audit") continue;
      if (query.action?.trim() && shard.prefix !== "audit") continue;
      if ((query.projectName?.trim() || query.botName?.trim()) && shard.prefix !== "conclusions") continue;
      if (typeof query.since === "number" && Number.isFinite(query.since) && shard.endMs < query.since) continue;
      if (typeof query.until === "number" && Number.isFinite(query.until) && shard.startMs > query.until) continue;

      const records = await this.readJsonlShard(shard);
      for (const rec of records) {
        out.push(rec);
      }
    }
    return out;
  }

  async stats(): Promise<ArchiveStatsResult> {
    await this.flush();
    const nowMs = this.now();
    const baseRetention = {
      maxAgeDays: this.maxAgeDays,
      maxBytes: this.maxBytes,
      rotation: this.rotation,
    };

    if (!this.archiveDir) {
      return {
        backend: this.resolvedBackend,
        enabled: false,
        conclusionsCount: 0,
        auditCount: 0,
        totalRecords: 0,
        totalBytes: 0,
        shardCount: 0,
        oldestAt: null,
        newestAt: null,
        pendingWrites: this.queue.length,
        droppedWrites: this.droppedWrites,
        writeErrors: this.writeErrors,
        retention: baseRetention,
        serverTime: nowMs,
      };
    }

    if (this.resolvedBackend === "sqlite" && this.sqliteDb && this.sqlitePath) {
      const cRow = this.sqliteDb
        .prepare("SELECT COUNT(*) AS cnt, MIN(completed_at) AS min_at, MAX(completed_at) AS max_at FROM archived_conclusions")
        .get() as { cnt?: number; min_at?: number | null; max_at?: number | null } | undefined;
      const aRow = this.sqliteDb
        .prepare("SELECT COUNT(*) AS cnt, MIN(at) AS min_at, MAX(at) AS max_at FROM archived_audit")
        .get() as { cnt?: number; min_at?: number | null; max_at?: number | null } | undefined;
      const conclusionsCount = Number(cRow?.cnt ?? 0);
      const auditCount = Number(aRow?.cnt ?? 0);
      const minCandidates = [cRow?.min_at, aRow?.min_at].filter((v): v is number => typeof v === "number" && v > 0);
      const maxCandidates = [cRow?.max_at, aRow?.max_at].filter((v): v is number => typeof v === "number" && v > 0);
      const totalBytes = await this.sqliteTotalBytes(this.sqlitePath);
      return {
        backend: "sqlite",
        enabled: true,
        conclusionsCount,
        auditCount,
        totalRecords: conclusionsCount + auditCount,
        totalBytes,
        shardCount: totalBytes > 0 ? 1 : 0,
        oldestAt: minCandidates.length > 0 ? Math.min(...minCandidates) : null,
        newestAt: maxCandidates.length > 0 ? Math.max(...maxCandidates) : null,
        pendingWrites: this.queue.length,
        droppedWrites: this.droppedWrites,
        writeErrors: this.writeErrors,
        retention: baseRetention,
        serverTime: nowMs,
      };
    }

    if (this.jsonlDir) {
      const shards = await this.listJsonlShards(this.jsonlDir);
      const conclusionKeys = new Set<string>();
      const auditKeys = new Set<string>();
      let totalBytes = 0;
      let oldestAt: number | null = null;
      let newestAt: number | null = null;

      for (const shard of shards) {
        const st = await stat(shard.fullPath).catch(() => null);
        if (st) totalBytes += st.size;
        const records = await this.readJsonlShard(shard);
        for (const rec of records) {
          const ts = rec.kind === "conclusion" ? rec.completedAt : rec.at;
          if (oldestAt === null || ts < oldestAt) oldestAt = ts;
          if (newestAt === null || ts > newestAt) newestAt = ts;
          if (rec.kind === "conclusion") conclusionKeys.add(rec.dedupeKey);
          else auditKeys.add(rec.dedupeKey);
        }
      }

      return {
        backend: "jsonl",
        enabled: true,
        conclusionsCount: conclusionKeys.size,
        auditCount: auditKeys.size,
        totalRecords: conclusionKeys.size + auditKeys.size,
        totalBytes,
        shardCount: shards.length,
        oldestAt,
        newestAt,
        pendingWrites: this.queue.length,
        droppedWrites: this.droppedWrites,
        writeErrors: this.writeErrors,
        retention: baseRetention,
        serverTime: nowMs,
      };
    }

    return {
      backend: this.resolvedBackend,
      enabled: false,
      conclusionsCount: 0,
      auditCount: 0,
      totalRecords: 0,
      totalBytes: 0,
      shardCount: 0,
      oldestAt: null,
      newestAt: null,
      pendingWrites: this.queue.length,
      droppedWrites: this.droppedWrites,
      writeErrors: this.writeErrors,
      retention: baseRetention,
      serverTime: nowMs,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flush().catch(() => undefined);
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.sqliteDb) {
      try {
        this.sqliteDb.close();
      } catch {
        // Ignore close error.
      }
      this.sqliteDb = null;
    }
  }
}
