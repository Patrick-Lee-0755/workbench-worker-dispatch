import { constants, readFileSync } from "node:fs";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { ActionPrincipal } from "./action-policy.js";

export interface AuditLogUsage {
  inputChars: number;
  outputChars: number;
  estimatedTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AskBotUsageSummary {
  totalAsks: number;
  successfulAsks: number;
  failedAsks: number;
  totalInputChars: number;
  totalOutputChars: number;
  totalEstimatedTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
}

export interface AuditLogEntry {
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
}

export interface AuditLogRecordInput {
  principal?: ActionPrincipal | null;
  principalKind?: "owner" | "bot" | "anonymous";
  principalId?: string;
  machineId?: string;
  botId?: string;
  action: string;
  targetId?: string;
  allowed: boolean;
  reason?: string;
  durationMs?: number;
  usage?: AuditLogUsage;
}

export interface AuditLogFilter {
  limit?: number;
  action?: string;
  allowed?: boolean;
  principalId?: string;
}

export interface AuditLogOptions {
  storageFile?: string | null;
  maxFileBytes?: number;
  maxRotations?: number;
  maxPendingWrites?: number;
  maxMemoryEntries?: number;
  now?: () => number;
  onRecord?: (entry: AuditLogEntry) => void;
}

const DEFAULT_MAX_AUDIT_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_MAX_ROTATIONS = 5;
const DEFAULT_MAX_PENDING_WRITES = 1_000;
const DEFAULT_MAX_MEMORY_ENTRIES = 500;
const MAX_QUERY_LIMIT = 200;

function sanitizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\r\n\x00-\x1f\x7f]+/gu, " ")
    .replace(/td_(?:bot|join|bridge)_[A-Za-z0-9_-]{8,}/gu, "[已脱敏令牌]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/giu, "Bearer [已脱敏]")
    .replace(/(?:\/Users|\/home|\/Volumes|\/private|\/var\/folders|\/opt|\/tmp)\/[^\s"']+/gu, "[本地路径]")
    .replace(/[A-Za-z]:\\[^\s"']+/gu, "[本地路径]")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;

function safeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeUsageCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function sanitizeAuditUsage(raw: unknown): AuditLogUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const inputChars = sanitizeUsageCount(record.inputChars);
  const outputChars = sanitizeUsageCount(record.outputChars);
  const estimatedTokens = sanitizeUsageCount(record.estimatedTokens);
  if (inputChars === undefined || outputChars === undefined || estimatedTokens === undefined) {
    return undefined;
  }
  const inputTokens = sanitizeUsageCount(record.inputTokens);
  const outputTokens = sanitizeUsageCount(record.outputTokens);
  const totalTokens = sanitizeUsageCount(record.totalTokens);
  return {
    inputChars,
    outputChars,
    estimatedTokens,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export function extractAuditTargetId(
  action: string,
  payload: Record<string, unknown> | null | undefined,
): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const candidateKeys =
    action === "office.dispatch.watch" || action === "office.dispatch.report"
      ? ["workerThreadId", "taskId", "botThreadId"]
      : action === "office.bot.ask"
        ? ["botId", "targetBot", "machineId"]
        : [
          "threadId",
          "taskId",
          "automationId",
          "tokenId",
          "nodeId",
          "botId",
          "projectId",
          "project",
          "folderId",
          "documentId",
          "imageId",
          "handle",
          "resultId",
          "sourceId",
          "id",
        ];
  for (const key of candidateKeys) {
    const id = safeId(payload[key]);
    if (id) return id;
  }
  return undefined;
}

export class AuditLog {
  private readonly storageFile: string | null;
  private readonly maxFileBytes: number;
  private readonly maxRotations: number;
  private readonly maxPendingWrites: number;
  private readonly maxMemoryEntries: number;
  private readonly now: () => number;
  private readonly onRecord: ((entry: AuditLogEntry) => void) | undefined;
  private readonly entries: AuditLogEntry[] = [];
  private readonly askBotTotals: AskBotUsageSummary = {
    totalAsks: 0,
    successfulAsks: 0,
    failedAsks: 0,
    totalInputChars: 0,
    totalOutputChars: 0,
    totalEstimatedTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
  };
  private writeChain: Promise<void> = Promise.resolve();
  private pendingWrites = 0;
  private droppedWrites = 0;
  private lastDropWarnAt = 0;
  private dirInitialized = false;
  private currentFileBytes: number | null = null;

  constructor(options: AuditLogOptions = {}) {
    this.storageFile = options.storageFile?.trim() || null;
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_AUDIT_BYTES);
    this.maxRotations = Math.max(1, Math.min(20, options.maxRotations ?? DEFAULT_MAX_ROTATIONS));
    this.maxPendingWrites = Math.max(32, options.maxPendingWrites ?? DEFAULT_MAX_PENDING_WRITES);
    this.maxMemoryEntries = Math.max(20, options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    this.now = options.now ?? (() => Date.now());
    this.onRecord = options.onRecord;
    this.loadTailSync();
  }

  private loadTailSync(): void {
    if (!this.storageFile) return;
    let raw: string;
    try {
      raw = readFileSync(this.storageFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        process.stderr.write(
          `[audit-log] failed to load ${this.storageFile}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      return;
    }
    const lines = raw.split(/\r?\n/u).filter(Boolean);
    const tailStart = Math.max(0, lines.length - this.maxMemoryEntries);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      try {
        const parsed = JSON.parse(line) as Partial<AuditLogEntry>;
        if (
          !parsed ||
          typeof parsed.at !== "number" ||
          typeof parsed.action !== "string" ||
          typeof parsed.allowed !== "boolean" ||
          typeof parsed.principalId !== "string"
        ) {
          continue;
        }
        const principalKind =
          parsed.principalKind === "owner" || parsed.principalKind === "bot" || parsed.principalKind === "anonymous"
            ? parsed.principalKind
            : "anonymous";
        const usage = sanitizeAuditUsage(parsed.usage);
        const entry: AuditLogEntry = {
          at: parsed.at,
          principalKind,
          principalId: parsed.principalId,
          ...(typeof parsed.machineId === "string" ? { machineId: parsed.machineId } : {}),
          ...(typeof parsed.botId === "string" ? { botId: parsed.botId } : {}),
          action: parsed.action,
          ...(typeof parsed.targetId === "string" ? { targetId: parsed.targetId } : {}),
          allowed: parsed.allowed,
          ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
          ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
          ...(usage ? { usage } : {}),
        };
        this.accumulateAskBotTotals(entry);
        if (idx >= tailStart) {
          this.entries.push(entry);
        }
      } catch {
        // Ignore malformed historical line.
      }
    }
  }

  private accumulateAskBotTotals(entry: AuditLogEntry): void {
    if (entry.action !== "office.bot.ask") return;
    this.askBotTotals.totalAsks += 1;
    const failed = !entry.allowed || (typeof entry.reason === "string" && entry.reason.startsWith("execution_"));
    if (failed) this.askBotTotals.failedAsks += 1;
    else this.askBotTotals.successfulAsks += 1;
    if (!entry.usage) return;
    this.askBotTotals.totalInputChars += entry.usage.inputChars;
    this.askBotTotals.totalOutputChars += entry.usage.outputChars;
    this.askBotTotals.totalEstimatedTokens += entry.usage.estimatedTokens;
    this.askBotTotals.totalInputTokens += entry.usage.inputTokens ?? 0;
    this.askBotTotals.totalOutputTokens += entry.usage.outputTokens ?? 0;
    this.askBotTotals.totalTokens += entry.usage.totalTokens ?? 0;
  }

  record(input: AuditLogRecordInput): AuditLogEntry {
    const principal = input.principal;
    const principalKind: AuditLogEntry["principalKind"] = principal
      ? principal.kind
      : input.principalKind ?? "anonymous";
    const principalId = principal
      ? principal.id
      : sanitizeText(input.principalId, 120) || "anonymous";
    const machineId = safeId(
      input.machineId ?? (principal?.kind === "bot" ? principal.machineId : undefined),
    );
    const botId = safeId(
      input.botId ?? (principal?.kind === "bot" ? principal.botId : undefined),
    );
    const targetId = safeId(input.targetId);
    const reason = sanitizeText(input.reason, 200);
    const action = sanitizeText(input.action, 80) || "unknown";
    const usage = sanitizeAuditUsage(input.usage);

    const entry: AuditLogEntry = {
      at: this.now(),
      principalKind,
      principalId,
      ...(machineId ? { machineId } : {}),
      ...(botId ? { botId } : {}),
      action,
      ...(targetId ? { targetId } : {}),
      allowed: Boolean(input.allowed),
      ...(reason ? { reason } : {}),
      ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
        ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      ...(usage ? { usage } : {}),
    };

    this.accumulateAskBotTotals(entry);
    this.entries.push(entry);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.splice(0, this.entries.length - this.maxMemoryEntries);
    }
    if (this.onRecord) {
      try {
        this.onRecord({ ...entry });
      } catch {
        // Never allow cold-archive or downstream hooks to affect audit hot path.
      }
    }

    if (this.storageFile) {
      if (this.pendingWrites >= this.maxPendingWrites) {
        this.droppedWrites += 1;
        const now = this.now();
        if (now - this.lastDropWarnAt >= 60_000) {
          this.lastDropWarnAt = now;
          process.stderr.write(
            `[audit-log] write queue saturated (pending=${this.pendingWrites}); dropped=${this.droppedWrites}\n`,
          );
        }
        return entry;
      }
      const target = this.storageFile;
      const line = `${JSON.stringify(entry)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      this.pendingWrites += 1;
      this.writeChain = this.writeChain
        .catch(() => undefined)
        .then(async () => {
          if (!this.dirInitialized) {
            const dir = path.dirname(target);
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await chmod(dir, 0o700).catch(() => undefined);
            this.dirInitialized = true;
          }
          if (this.currentFileBytes === null) {
            try {
              const st = await stat(target);
              this.currentFileBytes = st.size;
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                this.currentFileBytes = 0;
              } else {
                throw error;
              }
            }
          }
          let createdOrRotated = this.currentFileBytes === 0;
          if (this.currentFileBytes + lineBytes > this.maxFileBytes) {
            for (let gen = this.maxRotations; gen >= 1; gen -= 1) {
              const src = `${target}.${gen}`;
              if (gen === this.maxRotations) {
                await unlink(src).catch(() => undefined);
              } else {
                await rename(src, `${target}.${gen + 1}`).catch((error: NodeJS.ErrnoException) => {
                  if (error?.code !== "ENOENT") throw error;
                });
              }
            }
            await rename(target, `${target}.1`).catch((error: NodeJS.ErrnoException) => {
              if (error?.code !== "ENOENT") throw error;
            });
            this.currentFileBytes = 0;
            createdOrRotated = true;
          }
          const flags =
            constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_APPEND |
            (constants.O_NOFOLLOW ?? 0);
          const handle = await open(target, flags, 0o600);
          try {
            await handle.writeFile(line, "utf8");
            if (createdOrRotated) {
              await handle.chmod(0o600).catch(() => undefined);
            }
            this.currentFileBytes += lineBytes;
          } finally {
            await handle.close();
          }
        })
        .catch((error) => {
          this.dirInitialized = false;
          this.currentFileBytes = null;
          process.stderr.write(
            `[audit-log] failed to write ${target}: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        })
        .finally(() => {
          this.pendingWrites = Math.max(0, this.pendingWrites - 1);
        });
    }

    return entry;
  }

  listRecent(filter: AuditLogFilter = {}): AuditLogEntry[] {
    const limit = Math.min(
      MAX_QUERY_LIMIT,
      Math.max(1, Number.isInteger(filter.limit) ? Number(filter.limit) : 50),
    );
    const out: AuditLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const entry = this.entries[i]!;
      if (filter.action && entry.action !== filter.action) continue;
      if (filter.allowed !== undefined && entry.allowed !== filter.allowed) continue;
      if (filter.principalId && entry.principalId !== filter.principalId) continue;
      out.push({ ...entry });
    }
    return out;
  }

  summarizeAskBotUsage(): AskBotUsageSummary {
    return { ...this.askBotTotals };
  }

  stats(): { pendingWrites: number; droppedWrites: number; maxRotations: number } {
    return {
      pendingWrites: this.pendingWrites,
      droppedWrites: this.droppedWrites,
      maxRotations: this.maxRotations,
    };
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}
