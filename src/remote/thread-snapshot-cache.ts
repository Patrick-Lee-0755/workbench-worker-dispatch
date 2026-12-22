import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { isRecord, isRemoteDocumentId, isThreadId } from "./protocol.js";

export interface ThreadSnapshotCacheOptions {
  storageFile?: string | null;
  maxEntries?: number;
  maxMessagesPerThread?: number;
  maxTextChars?: number;
  maxBytes?: number;
  maxAgeMs?: number;
  persistDelayMs?: number;
  now?: () => number;
}

export interface CachedThreadModelMeta {
  model: string | null;
  reasoningEffort: string | null;
}

export interface CachedThreadSnapshot {
  threadId: string;
  title: string;
  status: string;
  messages: Record<string, unknown>[];
  turnErrors?: Array<{ turnId: string; message: string; errorCode?: string; createdAt: number | null }>;
  nextCursor: string | null;
  latestTurn?: { id: string; status: string; error: string | null; errorCode?: string | null } | null;
  remoteTurnId?: string | null;
  runtimeStatus?: string;
  machineId?: string;
  machineName?: string;
  cachedModel?: CachedThreadModelMeta;
  cachedAt: number;
  accessedAt: number;
  approxBytes: number;
  priorPrefix?: PriorPrefix;
  mediaLimit?: 2048;
  revision?: number;
}

type ImageCounts = [png: number, jpg: number, webp: number];
type PrefixImageProof = [at: number, ...counts: ImageCounts][];
interface PriorPrefix {
  count: number;
  hash: string;
  steps: number[];
  includesUser: boolean;
  v?: 2;
  documentProjection?: 2;
  images?: PrefixImageProof | undefined;
}

interface PersistedSnapshotPayload {
  version: 1;
  savedAt: number;
  entries: CachedThreadSnapshot[];
}

const DEFAULT_MAX_ENTRIES = 120;
const DEFAULT_MAX_MESSAGES_PER_THREAD = 80;
const DEFAULT_MAX_TEXT_CHARS = 24_000;
const CACHE_CLIPPED = "\n…[缓存截断，恢复连接后查看完整正文]";
const MEDIA_LIMIT = 2048;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PERSIST_DELAY_MS = 1_500;

/**
 * Scrub obvious secret literals and local user home paths before writing a
 * read-only snapshot cache to disk. Keep normal prose and code intact.
 */
export function sanitizeCachedText(text: string, maxChars = DEFAULT_MAX_TEXT_CHARS): string {
  let clean = text
    .replace(/td_(?:bot|join|bridge)_[A-Za-z0-9_-]{8,}/gu, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gu, "Bearer [REDACTED]")
    .replace(/\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/gu, "[REDACTED_KEY]")
    .replace(/\b(AIza[0-9A-Za-z_-]{28,})\b/gu, "[REDACTED_KEY]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{24,})\b/gu, "[REDACTED_KEY]")
    .replace(/\b(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})\b/gu, "[REDACTED_KEY]")
    .replace(/\b(xox[abprs]-[A-Za-z0-9-]{10,})\b/gu, "[REDACTED_KEY]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_JWT]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, "[REDACTED_PRIVATE_KEY]")
    .replace(
      /\b(TASK_DECK_(?:REMOTE|MANAGED)_[A-Z0-9_]*TOKEN\s*=\s*)['"]?[^\s'"]+['"]?/gu,
      "$1[REDACTED]",
    )
    .replace(
      /\b((?:password|passwd|pwd|secret|api_?key|access_?token|auth_?token|private_?key|client_?secret)\s*[:=]\s*)(?:['"][^'"\r\n]{4,}['"]|[^\s'",;)}\]]{4,})/giu,
      "$1[REDACTED]",
    )
    .replace(
      /((?:authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n]{12,}/giu,
      "$1[REDACTED]",
    )
    .replace(/(?:\/Users|\/home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>)}\]]+)?/gu, "[本地路径]");

  if (clean.length > maxChars) {
    clean = clean.slice(0, maxChars) + CACHE_CLIPPED;
  }
  return clean;
}

function identityHashV1(messages: unknown[]): string {
  const hash = createHash("sha256");
  for (const msg of messages) {
    if (!isRecord(msg) || typeof msg.id !== "string" || !msg.id) return "";
    hash.update(JSON.stringify([msg.id, msg.turnId, msg.role, msg.text, msg.imageIds, msg.documents, msg.errorCode]));
  }
  return hash.digest("hex");
}

export function isEphemeralAssistantImageId(value: unknown): value is string {
  return typeof value === "string" && (value.length === 40 || value.length === 41) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp)$/iu.test(value);
}

export function ephemeralImageCounts(ids: string[]): ImageCounts {
  const counts: ImageCounts = [0, 0, 0];
  for (const id of ids) {
    const ext = id.slice(id.lastIndexOf(".") + 1).toLowerCase();
    counts[ext === "png" ? 0 : ext === "jpg" ? 1 : 2]++;
  }
  return counts;
}

// Mark code conservatively before scanning Markdown destinations. Unclosed
// code delimiters protect the remaining bytes rather than authorizing a rewrite.
function markdownCodeSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let offset = 0;
  let start = 0;
  let inlineWidth = 0;
  let fence = "";
  let htmlCode = "";
  for (const line of text.split("\n")) {
    const end = offset + line.length + 1;
    // Quoted and list fences can start after their block marker.
    const block = line.replace(/^(?: {0,3}> ?)+/u, "")
      .replace(/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/u, "");
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(block);
    if (fence) {
      if (delimiter?.[1]?.startsWith(fence) && /^\s*$/u.test(delimiter[2]!)) {
        spans.push([start, end]);
        fence = "";
      }
    } else if (!htmlCode && delimiter) {
      if (inlineWidth) spans.push([start, offset]);
      start = offset;
      inlineWidth = 0;
      fence = delimiter[1]!;
    } else if (!inlineWidth && !htmlCode && /^(?: {4}| {0,3}\t)/u.test(block)) {
      spans.push([offset, end]);
    } else {
      for (const tok of line.matchAll(/`+|<!--|-->|<(\/?)(code|pre)(?=[\s>/]|$)[^<>]*>?/giu)) {
        const value = tok[0];
        const at = offset + tok.index;
        if (htmlCode) {
          if ((htmlCode === "<!--" && value === "-->") ||
              (tok[1] === "/" && tok[2]?.toLowerCase() === htmlCode && value.endsWith(">"))) {
            spans.push([start, at + value.length]);
            htmlCode = "";
          }
        } else if (inlineWidth) {
          if (value[0] === "`" && value.length === inlineWidth) {
            spans.push([start, at + inlineWidth]);
            inlineWidth = 0;
          }
        } else if (value[0] === "`") {
          start = at;
          inlineWidth = value.length;
        } else if (value === "<!--" || tok[1] === "") {
          start = at;
          htmlCode = tok[2]?.toLowerCase() ?? "<!--";
        }
      }
    }
    offset = end;
  }
  if (fence || inlineWidth || htmlCode) spans.push([start, text.length]);
  return spans;
}

// Preserve the exact #406 V2 parser for already sealed prefix records.
function* legacyDocumentTargets(text: string) {
  const code = markdownCodeSpans(text);
  let inside = 0;
  for (const match of text.matchAll(/(?<![!\\])\[[^\[\]\r\n]+\]\((?:taskdeck-document:([A-Za-z0-9_-]{8,128})\)|<taskdeck-document:([A-Za-z0-9_-]{8,128})>\))/gu)) {
    while (code[inside] && code[inside]![1] <= match.index) inside++;
    if (code[inside] && code[inside]![0] < match.index + match[0].length) continue;
    const id = match[1] ?? match[2]!;
    yield { id, at: match.index + match[0].length - id.length - (match[2] === undefined ? 1 : 2), width: id.length };
  }
}

// The projector emits a compact target. Labels may contain nested redaction
// markers after sanitation, and backticks or a leading escape in raw output.
const REGISTERED_LABEL = String.raw`(?<!!)\[(?:(?:\[(?:本地路径|REDACTED(?:_(?:KEY|JWT|PRIVATE_KEY))?)\])|[^\[\]\r\n])+\]\(`;
const REGISTERED_TARGET = String.raw`(?:taskdeck-document:([A-Za-z0-9_-]{8,128})\)|<taskdeck-document:([A-Za-z0-9_-]{8,128})>\))`;
const CLIPPED_TARGET = String.raw`(<)?taskdeck-document:([0-9a-fA-F-]{1,36})$`;

function* registeredDocumentTargets(text: string, ids: Iterable<string>, clipped: boolean, uncut?: string) {
  const cut = clipped && text.length === DEFAULT_MAX_TEXT_CHARS + CACHE_CLIPPED.length && text.endsWith(CACHE_CLIPPED);
  const shown = cut ? text.slice(0, DEFAULT_MAX_TEXT_CHARS) : text;
  for (const match of shown.matchAll(new RegExp(REGISTERED_LABEL + REGISTERED_TARGET, "gu"))) {
    const id = match[1] ?? match[2]!;
    const at = match.index + match[0].length - id.length - (match[2] === undefined ? 1 : 2);
    yield { id, at, width: id.length, label: match[0].slice(1, match[0].lastIndexOf("](")) };
  }
  if (!cut) return;
  const match = new RegExp(REGISTERED_LABEL + CLIPPED_TARGET, "u").exec(shown);
  if (!match) return;
  const prefix = match[2]!;
  let id: string | undefined;
  for (const candidate of ids) {
    if (!candidate.startsWith(prefix)) continue;
    if (id !== undefined) return; // Ambiguous partial UUID: do not guess.
    id = candidate;
  }
  const at = shown.length - prefix.length;
  // For the new projection the complete sanitized target must actually
  // continue past the cut; a forged half-link can't acquire an alias.
  if (id && (!uncut || uncut.startsWith(id + (match[1] ? ">)" : ")"), at))) {
    yield { id, at, width: prefix.length, label: match[0].slice(1, match[0].lastIndexOf("](")) };
  }
}

export function legacyDocumentTailMatches(text: string, old: unknown, next: unknown): boolean {
  if (!Array.isArray(old) || old.length !== 16 || !Array.isArray(next) ||
      next.length <= 16 || next.length > MEDIA_LIMIT) return false;
  const retained = new Set(old.map(d => isRecord(d) ? d.documentId : undefined));
  const names = new Map<string, string>();
  for (const d of next) {
    if (!isRecord(d) || !isRemoteDocumentId(d.documentId) || typeof d.fileName !== "string" ||
        names.has(d.documentId)) return false;
    names.set(d.documentId, sanitizeCachedText(d.fileName, 200));
  }
  const literalNames = new Map<string, Set<string>>();
  for (const { id, label } of registeredDocumentTargets(text, [], false)) {
    if (retained.has(id) || !names.has(id)) continue;
    const labels = literalNames.get(id) ?? new Set<string>();
    let opening = 0, closing = label.length;
    while (label[opening] === "`") opening++;
    while (closing > opening && label[closing - 1] === "`") closing--;
    labels.add(opening && opening === label.length - closing && opening < closing
      ? label.slice(opening, closing) : label);
    literalNames.set(id, labels);
  }
  const tail = next.slice(16);
  return tail.every(d => !retained.has(d.documentId) && literalNames.get(d.documentId)?.has(names.get(d.documentId)!));
}

// Literal fragments are kept separate from alias indices, so no input text
// can impersonate a placeholder. Only actual listed UUID targets are eligible.
export function assistantDocumentIdentity(
  text: string, documents: unknown, fileName: (name: string) => string,
  options?: { legacy?: boolean; clipped?: boolean; uncut?: string },
): readonly unknown[] | null {
  if (documents !== undefined && !Array.isArray(documents)) return null;
  const byId = new Map<string, string>();
  for (const doc of documents ?? []) {
    if (!isRecord(doc) || !isRemoteDocumentId(doc.documentId) ||
        typeof doc.fileName !== "string" || byId.has(doc.documentId)) return null;
    byId.set(doc.documentId, fileName(doc.fileName));
  }
  const alias = new Map<string, number>();
  const literals: string[] = [];
  const targets: number[] = [];
  const linkedNames: string[] = [];
  let cursor = 0;
  if (byId.size) {
    const targetsInText = options?.legacy
      ? legacyDocumentTargets(text)
      : registeredDocumentTargets(text, byId.keys(), !!options?.clipped, options?.uncut);
    for (const { id, at, width } of targetsInText) {
      const name = byId.get(id);
      if (name === undefined) continue;
      literals.push(text.slice(cursor, at));
      cursor = at + width;
      let index = alias.get(id);
      if (index === undefined) {
        index = alias.size;
        alias.set(id, index);
        linkedNames.push(name);
      }
      targets.push(index);
    }
  }
  literals.push(text.slice(cursor));
  const unlinked = Array.from(byId).filter(([id]) => !alias.has(id)).map(([, name]) => name).sort();
  return [literals, targets, linkedNames, unlinked];
}

function normalizedPrefixImages(value: unknown): ImageCounts | null {
  if (value === undefined) return [0, 0, 0];
  if (!Array.isArray(value) || !value.every(isEphemeralAssistantImageId) ||
      new Set(value.map(id => id.toLowerCase())).size !== value.length) return null;
  return ephemeralImageCounts(value);
}

function readImageProof(value: unknown, count: number): PrefixImageProof | undefined {
  if (!Array.isArray(value) || value.length > count) return undefined;
  const proof: PrefixImageProof = [];
  let last = -1;
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 4 || !row.every(Number.isSafeInteger) ||
        row[0] <= last || row[0] >= count || row.slice(1).some(n => n < 0) ||
        row[1] + row[2] + row[3] <= 0) return undefined;
    proof.push(row as PrefixImageProof[number]);
    last = row[0];
  }
  return proof;
}

function identityHashV2(messages: unknown[], proof: PrefixImageProof, documentProjection?: 2): string {
  const hash = createHash("sha256");
  hash.update(documentProjection === 2 ? "taskdeck:prior-prefix:v2:registered-links\n" : "taskdeck:prior-prefix:v2\n");
  let imageAt = 0;
  for (const [at, msg] of messages.entries()) {
    if (!isRecord(msg) || typeof msg.id !== "string" || !msg.id) return "";
    const tuple = [msg.id, msg.turnId, msg.role, msg.text, msg.imageIds, msg.documents, msg.errorCode];
    const cap = proof[imageAt]?.[0] === at ? proof[imageAt++] : undefined;
    if (msg.role === "assistant") {
      if (typeof msg.text !== "string") return "";
      const counts = normalizedPrefixImages(msg.imageIds);
      if (counts) {
        if (counts.some((n, ext) => n > (cap?.[ext + 1] ?? 0))) return "";
        tuple[4] = null;
      } else {
        if (cap) return "";
        tuple[4] = ["exact", msg.imageIds];
      }
      // Preserve complete, unsanitized file-name equality in the digest:
      // this hash does not persist the original names or transcript bytes.
      const canNormalize = !Array.isArray(msg.documents) ||
        msg.documents.every(d => isRecord(d) && Object.keys(d).length === 2);
      const docs = canNormalize ? assistantDocumentIdentity(msg.text, msg.documents, name => name, { legacy: documentProjection !== 2 }) : null;
      if (docs) {
        tuple[3] = docs;
        tuple[5] = null;
      }
    } else if (cap) {
      return "";
    }
    hash.update(JSON.stringify(tuple));
  }
  if (imageAt !== proof.length) return "";
  // Bind the sparse bounds as part of the stored identity digest.
  hash.update(JSON.stringify(proof));
  return hash.digest("hex");
}

function createImageProof(messages: unknown[]): PrefixImageProof {
  const proof: PrefixImageProof = [];
  for (const [at, msg] of messages.entries()) {
    if (!isRecord(msg) || msg.role !== "assistant") continue;
    const counts = normalizedPrefixImages(msg.imageIds);
    if (counts?.some(Boolean)) proof.push([at, ...counts]);
  }
  return proof;
}

function sanitizeMessage(
  raw: unknown,
  maxTextChars: number,
): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
  if (!role) return null;
  const turnId = typeof raw.turnId === "string" ? raw.turnId : "";
  const text = typeof raw.text === "string" ? sanitizeCachedText(raw.text, maxTextChars) : "";
  const phase = typeof raw.phase === "string" ? raw.phase : null;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
    ? raw.createdAt
    : null;
  const out: Record<string, unknown> = {
    id: raw.id,
    turnId,
    role,
    text,
    phase,
    createdAt,
  };
  // Do not turn malformed media/error metadata into a replaceable empty slot.
  const lineage = raw.managedLineage;
  if (isRecord(lineage) && lineage.version === 1 && role === "assistant") {
    if (lineage.kind === "placeholder" || lineage.kind === "final") {
      out.managedLineage = { version: 1, kind: lineage.kind };
    } else if (lineage.kind === "segment" && Number.isSafeInteger(lineage.step)) {
      out.managedLineage = { version: 1, kind: "segment", step: lineage.step };
    }
  }
  if (raw.recoveryProtected || typeof raw.text !== "string" || raw.error || raw.errorCode ||
      (lineage != null && !out.managedLineage) || raw.attachments ||
      [raw.imageIds, raw.documents].some(v => v != null && (!Array.isArray(v) || v.length))) {
    out.recoveryProtected = true;
  }
  if (Array.isArray(raw.imageIds)) {
    const ids = raw.imageIds.filter((item): item is string => typeof item === "string" && item.length <= 80).slice(0, role === "assistant" ? MEDIA_LIMIT : 16);
    if (ids.length) out.imageIds = ids;
  }
  if (Array.isArray(raw.documents)) {
    const docs = raw.documents
      .filter((doc): doc is Record<string, unknown> =>
        isRecord(doc) && typeof doc.documentId === "string" && typeof doc.fileName === "string")
      .slice(0, role === "assistant" ? MEDIA_LIMIT : 16)
      .map((doc) => ({
        documentId: doc.documentId,
        fileName: sanitizeCachedText(String(doc.fileName), 200),
      }));
    if (docs.length) out.documents = docs;
  }
  if (typeof raw.errorCode === "string" && raw.errorCode.trim() && raw.errorCode.length <= 64) {
    out.errorCode = raw.errorCode.trim();
  }
  if (typeof raw.executionLabel === "string" && raw.executionLabel.length <= 80) {
    out.executionLabel = raw.executionLabel;
  }
  if (isRecord(raw.subagent)) {
    out.subagent = raw.subagent;
  }
  return out;
}

function sanitizeTurnErrors(
  raw: unknown,
): Array<{ turnId: string; message: string; errorCode?: string; createdAt: number | null }> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<{ turnId: string; message: string; errorCode?: string; createdAt: number | null }> = [];
  for (const entry of raw.slice(-16)) {
    if (!isRecord(entry) || typeof entry.turnId !== "string" || !entry.turnId) continue;
    const message = typeof entry.message === "string" ? sanitizeCachedText(entry.message, 600) : "";
    if (!message) continue;
    const errorCode =
      typeof entry.errorCode === "string" && entry.errorCode.trim()
        ? entry.errorCode.trim().slice(0, 64)
        : undefined;
    const createdAt =
      typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
        ? entry.createdAt
        : null;
    out.push({
      turnId: entry.turnId,
      message,
      ...(errorCode ? { errorCode } : {}),
      createdAt,
    });
  }
  return out.length ? out : undefined;
}

function sanitizeLatestTurn(
  raw: unknown,
): { id: string; status: string; error: string | null; errorCode?: string | null } | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.status !== "string") return undefined;
  const errorCode =
    typeof raw.errorCode === "string" && raw.errorCode.trim()
      ? raw.errorCode.trim().slice(0, 64)
      : undefined;
  return {
    id: raw.id,
    status: raw.status,
    error: typeof raw.error === "string" ? sanitizeCachedText(raw.error, 600) : null,
    ...(errorCode ? { errorCode } : {}),
  };
}

export class ThreadSnapshotCache {
  private readonly storageFile: string | null;
  private readonly maxEntries: number;
  private readonly maxMessagesPerThread: number;
  private readonly maxTextChars: number;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly persistDelayMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedThreadSnapshot>();
  private totalBytes = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private loadPromise: Promise<void>;
  private closed = false;

  constructor(options: ThreadSnapshotCacheOptions = {}) {
    this.storageFile = options.storageFile?.trim() || null;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxMessagesPerThread = Math.max(1, options.maxMessagesPerThread ?? DEFAULT_MAX_MESSAGES_PER_THREAD);
    this.maxTextChars = Math.max(256, options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS);
    this.maxBytes = Math.max(8_192, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxAgeMs = Math.max(1_000, options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    this.persistDelayMs = Math.max(0, options.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS);
    this.now = options.now ?? (() => Date.now());
    this.loadPromise = this.storageFile ? this.loadFromDisk() : Promise.resolve();
  }

  async ready(): Promise<void> {
    await this.loadPromise;
  }

  has(threadId: string): boolean {
    const entry = this.entries.get(threadId);
    if (!entry) return false;
    if (this.now() - entry.cachedAt > this.maxAgeMs) {
      this.removeEntry(threadId);
      return false;
    }
    return true;
  }

  stats(): { entries: number; totalBytes: number; maxEntries: number; maxBytes: number; persistent: boolean } {
    this.pruneExpired();
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      persistent: Boolean(this.storageFile),
    };
  }

  record(
    threadId: string,
    page: unknown,
    meta: { machineId?: string; machineName?: string } = {},
  ): boolean {
    if (!isThreadId(threadId) || !isRecord(page) || page.stale || page.authoritativeRead === false ||
        (page.threadId !== undefined && page.threadId !== threadId) || !Array.isArray(page.messages)) {
      return false;
    }
    const sanitizedMessages: Record<string, unknown>[] = [];
    const slice = page.messages.slice(-this.maxMessagesPerThread);
    for (const raw of slice) {
      const msg = sanitizeMessage(raw, this.maxTextChars);
      if (msg) sanitizedMessages.push(msg);
    }
    const now = this.now();
    const existing = this.entries.get(threadId);
    const revision = typeof page.authoritativeRevision === "number" ? page.authoritativeRevision : undefined;
    if (existing?.revision !== undefined && (revision === undefined || existing.revision >= revision)) return false;
    const latestTurn = sanitizeLatestTurn(page.latestTurn);
    const turnErrors = sanitizeTurnErrors(page.turnErrors);
    const snapshot: CachedThreadSnapshot = {
      threadId,
      title: typeof page.title === "string"
        ? sanitizeCachedText(page.title, 240)
        : (existing?.title ?? "对话"),
      status: typeof page.status === "string" ? page.status : "idle",
      messages: sanitizedMessages,
      mediaLimit: MEDIA_LIMIT,
      ...(turnErrors ? { turnErrors } : {}),
      nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null,
      ...(latestTurn !== undefined ? { latestTurn } : {}),
      ...(typeof page.remoteTurnId === "string" || page.remoteTurnId === null
        ? { remoteTurnId: page.remoteTurnId }
        : {}),
      ...(typeof page.runtimeStatus === "string" ? { runtimeStatus: page.runtimeStatus } : {}),
      ...(meta.machineId ? { machineId: meta.machineId } : existing?.machineId ? { machineId: existing.machineId } : {}),
      ...(meta.machineName ? { machineName: meta.machineName } : existing?.machineName ? { machineName: existing.machineName } : {}),
      ...(existing?.cachedModel ? { cachedModel: existing.cachedModel } : {}),
      ...(revision === undefined ? {} : { revision }),
      cachedAt: now,
      accessedAt: now,
      approxBytes: 0,
    };
    snapshot.approxBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    if (snapshot.approxBytes > this.maxBytes) {
      // Single thread snapshot exceeds the entire cache budget; keep only tail messages that fit.
      while (snapshot.messages.length > 1 && snapshot.approxBytes > Math.floor(this.maxBytes * 0.5)) {
        snapshot.messages.shift();
        snapshot.approxBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
      }
      if (snapshot.approxBytes > this.maxBytes) return false;
    }
    // Preserve proof of omitted *identities*, not their private transcript.
    const count = page.messages.length - snapshot.messages.length;
    if (count > 0) {
      const prefix = page.messages.slice(0, count);
      const steps: number[] = [];
      const active = latestTurn?.status === "inProgress" && snapshot.status === "active" &&
        !latestTurn.error && !latestTurn.errorCode ? latestTurn.id : null;
      const stable = prefix.filter(m => {
        if (!active || !isRecord(m) || m.role !== "assistant" || m.turnId !== active ||
            m.imageIds || m.documents || m.errorCode || m.error || m.attachments || m.subagent ||
            !isRecord(m.managedLineage) || m.managedLineage.kind !== "segment" || m.managedLineage.version !== 1 ||
            typeof m.managedLineage.step !== "number" || !Number.isSafeInteger(m.managedLineage.step) ||
            m.id !== `${active}-step-${m.managedLineage.step}`) return true;
        steps.push(m.managedLineage.step);
        return false;
      });
      const images = createImageProof(stable);
      snapshot.priorPrefix = { v: 2, documentProjection: 2, count: stable.length, hash: identityHashV2(stable, images, 2), steps, images,
        includesUser: Boolean(active && stable.some(m => m.role === "user" && m.turnId === active && m.id === `${active}-user`)) };
      snapshot.approxBytes = Buffer.byteLength(JSON.stringify(snapshot));
      if (snapshot.approxBytes > this.maxBytes) return false;
    }
    this.removeEntry(threadId);
    this.entries.set(threadId, snapshot);
    this.totalBytes += snapshot.approxBytes;
    this.enforceBounds();
    this.schedulePersist();
    return true;
  }

  allowsLegacyDocumentRecovery(threadId: string): boolean {
    return this.entries.get(threadId)?.mediaLimit === undefined && this.entries.has(threadId);
  }

  // This internal proof is never shipped in a read-only snapshot response.
  prefixProof(threadId: string, messages: unknown[]): { steps: number[]; includesUser: boolean } | null {
    const entry = this.entries.get(threadId);
    const prefix = entry?.priorPrefix;
    if (!prefix) return { steps: [], includesUser: false };
    const ids = new Set(prefix.steps.map(step => `${entry?.latestTurn?.id}-step-${step}`));
    const stable = messages.filter(m => !isRecord(m) || !ids.has(String(m.id)));
    if (!prefix.hash || !Number.isSafeInteger(prefix.count) || prefix.count < 0 || stable.length < prefix.count) return null;
    const head = stable.slice(0, prefix.count);
    const hash = prefix.v === 2
      ? (prefix.images ? identityHashV2(head, prefix.images, prefix.documentProjection) : "")
      : identityHashV1(head);
    if (hash !== prefix.hash) return null;
    return { steps: prefix.steps, includesUser: prefix.includesUser };
  }

  recordModel(threadId: string, model: string | null, reasoningEffort: string | null): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    const prevBytes = entry.approxBytes;
    entry.cachedModel = {
      model: typeof model === "string" && model.length <= 160 ? model : null,
      reasoningEffort: typeof reasoningEffort === "string" && reasoningEffort.length <= 40 ? reasoningEffort : null,
    };
    entry.accessedAt = this.now();
    entry.approxBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
    this.totalBytes += entry.approxBytes - prevBytes;
    this.entries.delete(threadId);
    this.entries.set(threadId, entry);
    this.enforceBounds();
    this.schedulePersist();
  }

  get(
    threadId: string,
    offlineReason?: string,
    staleKind?: "offline" | "timeout",
  ): Record<string, unknown> | null {
    const entry = this.entries.get(threadId);
    if (!entry) return null;
    const now = this.now();
    if (now - entry.cachedAt > this.maxAgeMs) {
      this.removeEntry(threadId);
      this.schedulePersist();
      return null;
    }
    entry.accessedAt = now;
    // Refresh LRU order.
    this.entries.delete(threadId);
    this.entries.set(threadId, entry);
    return {
      threadId: entry.threadId,
      title: entry.title,
      status: entry.status,
      messages: entry.messages,
      ...(entry.turnErrors ? { turnErrors: entry.turnErrors } : {}),
      nextCursor: entry.nextCursor,
      ...(entry.latestTurn !== undefined ? { latestTurn: entry.latestTurn } : {}),
      ...(entry.remoteTurnId !== undefined ? { remoteTurnId: entry.remoteTurnId } : {}),
      runtimeStatus: "unknown",
      stale: true,
      ...(staleKind ? { staleKind } : {}),
      cachedAt: entry.cachedAt,
      ...(entry.machineId ? { machineId: entry.machineId } : {}),
      ...(entry.machineName ? { machineName: entry.machineName } : {}),
      ...(entry.cachedModel ? { cachedModel: entry.cachedModel } : {}),
      ...(offlineReason ? { offlineReason } : {}),
    };
  }

  delete(threadId: string): boolean {
    if (!this.removeEntry(threadId)) return false;
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.loadPromise;
    if (!this.storageFile) return;
    await this.enqueuePersist();
  }

  close(): void {
    this.closed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      if (this.storageFile) void this.enqueuePersist();
    }
  }

  private removeEntry(threadId: string): boolean {
    const existing = this.entries.get(threadId);
    if (!existing) return false;
    this.entries.delete(threadId);
    this.totalBytes = Math.max(0, this.totalBytes - existing.approxBytes);
    return true;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (now - entry.cachedAt > this.maxAgeMs) {
        this.removeEntry(id);
      }
    }
  }

  private enforceBounds(): void {
    this.pruneExpired();
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (typeof oldestKey !== "string") break;
      this.removeEntry(oldestKey);
    }
  }

  private schedulePersist(): void {
    if (!this.storageFile || this.closed) return;
    if (this.persistDelayMs === 0) {
      void this.enqueuePersist();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.enqueuePersist();
    }, this.persistDelayMs);
    this.persistTimer.unref();
  }

  private enqueuePersist(): Promise<void> {
    if (!this.storageFile) return Promise.resolve();
    const file = this.storageFile;
    this.persistChain = this.persistChain.then(async () => {
      this.pruneExpired();
      const dir = path.dirname(file);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const payload: PersistedSnapshotPayload = {
        version: 1,
        savedAt: this.now(),
        entries: [...this.entries.values()],
      };
      const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, file);
      } catch {
        await unlink(tmp).catch(() => undefined);
      }
    }).catch(() => undefined);
    return this.persistChain;
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.storageFile) return;
    try {
      const raw = await readFile(this.storageFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) return;
      const now = this.now();
      for (const item of parsed.entries) {
        if (!isRecord(item) || !isThreadId(item.threadId) || !Array.isArray(item.messages)) continue;
        const cachedAt = typeof item.cachedAt === "number" && Number.isFinite(item.cachedAt) ? item.cachedAt : 0;
        if (!cachedAt || now - cachedAt > this.maxAgeMs) continue;
        if (this.entries.has(item.threadId)) continue;
        const sanitizedMessages = item.messages
          .slice(-this.maxMessagesPerThread)
          .map((m) => sanitizeMessage(m, this.maxTextChars))
          .filter((m): m is Record<string, unknown> => m !== null);
        const latestTurn = sanitizeLatestTurn(item.latestTurn);
        const turnErrors = sanitizeTurnErrors(item.turnErrors);
        const cachedModel = isRecord(item.cachedModel)
          ? {
              model: typeof item.cachedModel.model === "string" ? item.cachedModel.model : null,
              reasoningEffort: typeof item.cachedModel.reasoningEffort === "string" ? item.cachedModel.reasoningEffort : null,
            }
          : undefined;
        const snapshot: CachedThreadSnapshot = {
          threadId: item.threadId,
          title: typeof item.title === "string" ? sanitizeCachedText(item.title, 240) : "对话",
          status: typeof item.status === "string" ? item.status : "idle",
          messages: sanitizedMessages,
          ...(item.mediaLimit === undefined ? {} : { mediaLimit: MEDIA_LIMIT }),
          ...(turnErrors ? { turnErrors } : {}),
          nextCursor: typeof item.nextCursor === "string" ? item.nextCursor : null,
          ...(latestTurn !== undefined ? { latestTurn } : {}),
          ...(typeof item.remoteTurnId === "string" || item.remoteTurnId === null ? { remoteTurnId: item.remoteTurnId } : {}),
          ...(typeof item.runtimeStatus === "string" ? { runtimeStatus: item.runtimeStatus } : {}),
          ...(typeof item.machineId === "string" ? { machineId: item.machineId } : {}),
          ...(typeof item.machineName === "string" ? { machineName: item.machineName } : {}),
          ...(cachedModel ? { cachedModel } : {}),
          ...(isRecord(item.priorPrefix) && typeof item.priorPrefix.count === "number" && typeof item.priorPrefix.hash === "string"
            ? { priorPrefix: { count: item.priorPrefix.count, hash: item.priorPrefix.hash,
              steps: Array.isArray(item.priorPrefix.steps) ? item.priorPrefix.steps.filter(Number.isSafeInteger) : [],
              includesUser: item.priorPrefix.includesUser === true,
              ...(item.priorPrefix.v === undefined ? {} : item.priorPrefix.v === 2
                ? { v: 2 as const, images: readImageProof(item.priorPrefix.images, item.priorPrefix.count),
                  ...(item.priorPrefix.documentProjection === 2 ? { documentProjection: 2 as const }
                    : item.priorPrefix.documentProjection === undefined ? {} : { hash: "" }) }
                : { hash: "" }),
            } } : item.priorPrefix === undefined ? {} : {
              priorPrefix: { count: 0, hash: "", steps: [], includesUser: false },
            }),
          cachedAt,
          accessedAt: typeof item.accessedAt === "number" && Number.isFinite(item.accessedAt) ? item.accessedAt : cachedAt,
          approxBytes: 0,
        };
        snapshot.approxBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
        this.entries.set(snapshot.threadId, snapshot);
        this.totalBytes += snapshot.approxBytes;
      }
      this.enforceBounds();
    } catch {
      // Missing or corrupted cache file starts cleanly without blocking Relay startup.
    }
  }
}
