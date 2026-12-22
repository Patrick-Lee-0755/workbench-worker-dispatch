import { randomBytes } from "node:crypto";
import { formatScheduleLabel, type AutomationRecord, type AutomationRunRecord } from "../shared/automations.js";
import {
  TASK_ITEM_STATUS_LABELS,
  isClosedTaskItemStatus,
  type TaskItem,
} from "../shared/task-items.js";
import type { BotSubtaskBinding, BotSubtaskStore } from "./bot-subtasks.js";
import { sanitizeTaskText, type TaskItemStore } from "./task-items.js";

export type KnowledgeKind = "task_item" | "automation" | "subtask";

export const DEFAULT_KNOWLEDGE_LIMIT = 10;
export const MAX_KNOWLEDGE_LIMIT = 30;
const MAX_SNIPPET_CHARS = 260;
const MAX_SUMMARY_CHARS = 320;
const MAX_COMMITS_PER_HIT = 10;
const MAX_ARTIFACTS_PER_HIT = 8;
const MAX_ASCII_PREFIX_LEN = 16;
const DAY_MS = 86_400_000;

export interface KnowledgeSearchQuery {
  query: string;
  projectName?: string;
  botName?: string;
  machineId?: string;
  status?: string;
  kind?: KnowledgeKind | "all";
  limit?: number;
}

export interface KnowledgeSearchHit {
  id: string;
  kind: KnowledgeKind;
  seq?: number;
  title: string;
  snippet: string;
  summary?: string;
  status: string;
  statusLabel: string;
  projectName?: string;
  botName?: string;
  botThreadId?: string;
  machineId?: string;
  machineName?: string;
  threadId?: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  updatedAt: number;
  score: number;
  matchedFields: string[];
}

export interface KnowledgeSearchResult {
  query: string;
  totalMatched: number;
  indexedCount: number;
  tookMs: number;
  hits: KnowledgeSearchHit[];
  serverTime: number;
}

export interface KnowledgeAutomationSource {
  getVersion(): number;
  peekSnapshot(): { automations: AutomationRecord[]; runs: AutomationRunRecord[] };
}

export interface KnowledgeSearchIndexOptions {
  taskItems: Pick<TaskItemStore, "list" | "getVersion">;
  automations?: KnowledgeAutomationSource | null;
  botSubtasks?: Pick<BotSubtaskStore, "list" | "getVersion"> | null;
  resolveMachineName?: (machineId: string | undefined) => string | undefined;
  metaSignature?: () => string;
  now?: () => number;
}

type FieldName =
  | "seq"
  | "title"
  | "commits"
  | "summary"
  | "rollback"
  | "artifacts"
  | "details"
  | "meta"
  | "updates";

interface IndexedField {
  name: FieldName;
  weight: number;
  text: string;
  norm: string;
  tokens: string[];
}

interface IndexedDocument {
  id: string;
  kind: KnowledgeKind;
  seq?: number;
  title: string;
  summary?: string;
  status: string;
  statusLabel: string;
  projectName?: string;
  botName?: string;
  botThreadId?: string;
  machineId?: string;
  machineName?: string;
  threadId?: string;
  commits?: string[];
  rollback?: string;
  artifacts?: string[];
  updatedAt: number;
  fields: IndexedField[];
  updateTexts: string[];
}

type QueryClause =
  | { kind: "seq"; seqNum: number; text: string; digits: string }
  | { kind: "han"; text: string; chars: string[]; bigrams: string[] }
  | { kind: "han1"; text: string }
  | { kind: "ascii"; text: string };

const HAN_RUN_RE = /\p{Script=Han}+/gu;
const ASCII_TOKEN_RE = /[a-z0-9]+/gu;
const HASH_SEQ_RE = /#(\d{1,8})\b/gu;
const QUERY_TOKEN_RE = /#(\d{1,8})|(\p{Script=Han}+)|([a-z0-9]+)/gu;
const POSIX_PATH_RE =
  /(?<![A-Za-z0-9_./-])\/(?:Users|home|private|var|tmp|opt|Volumes|root|mnt|media|srv|Applications|Library|etc)\/[^\s,;)\]"'<>，。；！？]+/gu;
const TILDE_PATH_RE = /(?<![A-Za-z0-9_.\/~-])~\/[^\s,;)\]"'<>，。；！？]+/gu;
const WIN_DRIVE_PATH_RE = /(?<![A-Za-z0-9_./-])[A-Za-z]:[\\/][^\s,;)\]"'<>，。；！？]+/gu;
const WIN_UNC_PATH_RE = /(?<![A-Za-z0-9_\\])\\\\[A-Za-z0-9._-]+\\[^\s,;)\]"'<>，。；！？]+/gu;
const FILE_URL_PATH_RE = /\bfile:\/\/\/[^\s,;)\]"'<>，。；！？]+/giu;

// RFC 3986 ASCII URL characters only — never swallow CJK characters or full-width punctuation after a URL.
const REMOTE_URL_PRESERVE_RE = /\b(?:https?|wss?):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/giu;
// Truncate inside a URL match if a delimiter punctuation (excluding ?, &, =) immediately precedes a local path root.
const URL_LOCAL_PATH_BOUNDARY_RE =
  /[)'(\],;!*+](?=\/(?:Users|home|private|var|tmp|opt|Volumes|root|mnt|media|srv|Applications|Library|etc)\/|~\/|[A-Za-z]:[\\/]|\\\\)/gu;

function buildMatchedParens(url: string): Uint8Array {
  const matchedParen = new Uint8Array(url.length);
  const openStack: number[] = [];
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code === 40 /* ( */) {
      openStack.push(i);
    } else if (code === 41 /* ) */ && openStack.length > 0) {
      const openIdx = openStack.pop()!;
      matchedParen[openIdx] = 1;
      matchedParen[i] = 1;
    }
  }
  return matchedParen;
}

function findLocalPathBoundaryIndex(rawUrl: string): number {
  const matchedParen = buildMatchedParens(rawUrl);
  for (const match of rawUrl.matchAll(URL_LOCAL_PATH_BOUNDARY_RE)) {
    const idx = match.index;
    const ch = match[0];
    if (ch === ")" && matchedParen[idx] === 1) continue;
    if (ch === "(") {
      if (matchedParen[idx] === 1) continue;
      const prev = idx > 0 ? rawUrl[idx - 1] : "";
      if (prev === "?" || prev === "=" || prev === "&") continue;
    }
    return idx;
  }
  return -1;
}

function splitTrailingUrlPunctuation(rawUrl: string): { url: string; suffix: string } {
  const boundaryIdx = findLocalPathBoundaryIndex(rawUrl);
  const capped = boundaryIdx >= 0 ? rawUrl.slice(0, boundaryIdx) : rawUrl;
  const boundaryTail = boundaryIdx >= 0 ? rawUrl.slice(boundaryIdx) : "";
  let end = capped.length;
  let open = 0;
  let close = 0;
  for (let i = 0; i < end; i += 1) {
    const code = capped.charCodeAt(i);
    if (code === 40 /* ( */) open += 1;
    else if (code === 41 /* ) */) close += 1;
  }
  while (end > 0) {
    const ch = capped[end - 1]!;
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?" || ch === "'" || ch === '"') {
      end -= 1;
      continue;
    }
    if (ch === ")" && close > open) {
      close -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return {
    url: capped.slice(0, end),
    suffix: `${capped.slice(end)}${boundaryTail}`,
  };
}

/**
 * Scrub secrets and local host filesystem paths before indexing or returning knowledge snippets.
 * Never touches raw chat logs; operates strictly on centralized conclusions and summaries.
 */
export function sanitizeKnowledgeText(raw: string, maxChars: number): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const preservedUrls: string[] = [];
  const nonce = randomBytes(8).toString("hex");
  const placeholderRe = new RegExp(`\u0000KS_${nonce}_(\\d+)\u0000`, "gu");
  const withPlaceholders = raw.replace(REMOTE_URL_PRESERVE_RE, (matched) => {
    const { url, suffix } = splitTrailingUrlPunctuation(matched);
    if (!url) return matched;
    const token = `\u0000KS_${nonce}_${preservedUrls.length}\u0000`;
    preservedUrls.push(url);
    return `${token}${suffix}`;
  });
  const scrubbedPaths = withPlaceholders
    .replace(FILE_URL_PATH_RE, "[本地路径]")
    .replace(POSIX_PATH_RE, "[本地路径]")
    .replace(TILDE_PATH_RE, "[本地路径]")
    .replace(WIN_UNC_PATH_RE, "[本地路径]")
    .replace(WIN_DRIVE_PATH_RE, "[本地路径]")
    .replace(placeholderRe, (_m, idx) => preservedUrls[Number(idx)] ?? "");
  return sanitizeTaskText(scrubbedPaths, maxChars);
}

function normalizeForSearch(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().trim();
}

function extractAsciiTokens(normText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  ASCII_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASCII_TOKEN_RE.exec(normText)) !== null) {
    const tok = match[0];
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  HASH_SEQ_RE.lastIndex = 0;
  while ((match = HASH_SEQ_RE.exec(normText)) !== null) {
    const tag = `#${match[1]}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

function addPosting(map: Map<string, Set<number>>, key: string, docIdx: number): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<number>();
    map.set(key, set);
  }
  set.add(docIdx);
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

function dedupeSanitizedList(values: readonly string[], limit: number, maxItemChars: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const clean = sanitizeKnowledgeText(val, maxItemChars);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function pickPrimaryWorkerThread(item: TaskItem): string | undefined {
  const worker = item.linkedThreads.find((t) => t.role === "worker");
  return worker?.threadId ?? item.linkedThreads[0]?.threadId ?? item.botThreadId;
}

function clipWindowAroundMatch(text: string, terms: readonly string[], maxChars: number): string {
  const clean = sanitizeKnowledgeText(text, Math.max(maxChars * 2, 600));
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const lower = clean.normalize("NFKC").toLowerCase();
  let matchPos = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = lower.indexOf(term);
    if (idx >= 0 && (matchPos < 0 || idx < matchPos)) {
      matchPos = idx;
    }
  }
  if (matchPos <= 40) {
    return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
  }
  const start = Math.max(0, matchPos - Math.floor(maxChars / 3));
  const end = Math.min(clean.length, start + maxChars - 2);
  const slice = clean.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${slice}${end < clean.length ? "…" : ""}`;
}

/**
 * In-memory 2-gram Chinese + ASCII/prefix conclusion & summary search engine.
 * Rebuilds automatically via store revision checks whenever task items, automations,
 * or subtask labels change. Never indexes or persists raw conversation transcripts.
 */
export class KnowledgeSearchIndex {
  private readonly taskItems: Pick<TaskItemStore, "list" | "getVersion">;
  private readonly automations: KnowledgeAutomationSource | null;
  private readonly botSubtasks: Pick<BotSubtaskStore, "list" | "getVersion"> | null;
  private readonly resolveMachineName: ((machineId: string | undefined) => string | undefined) | undefined;
  private readonly metaSignature: (() => string) | undefined;
  private readonly now: () => number;

  private docs: IndexedDocument[] = [];
  private han2Index = new Map<string, Set<number>>();
  private han1Index = new Map<string, Set<number>>();
  private asciiExactIndex = new Map<string, Set<number>>();
  private asciiPrefixIndex = new Map<string, Set<number>>();
  private indexedSignature = "";
  private dirty = true;

  constructor(options: KnowledgeSearchIndexOptions) {
    this.taskItems = options.taskItems;
    this.automations = options.automations ?? null;
    this.botSubtasks = options.botSubtasks ?? null;
    this.resolveMachineName = options.resolveMachineName;
    this.metaSignature = options.metaSignature;
    this.now = options.now ?? (() => Date.now());
  }

  markDirty(): void {
    this.dirty = true;
  }

  private currentSignature(): string {
    const meta = this.metaSignature ? this.metaSignature() : "";
    return `${this.taskItems.getVersion()}:${this.automations?.getVersion() ?? 0}:${this.botSubtasks?.getVersion() ?? 0}:${meta}`;
  }

  private ensureIndex(): void {
    const signature = this.currentSignature();
    if (!this.dirty && signature === this.indexedSignature) return;
    this.rebuild(signature);
  }

  rebuild(signature = this.currentSignature()): void {
    const docs: IndexedDocument[] = [];
    const han2Index = new Map<string, Set<number>>();
    const han1Index = new Map<string, Set<number>>();
    const asciiExactIndex = new Map<string, Set<number>>();
    const asciiPrefixIndex = new Map<string, Set<number>>();

    const makeField = (name: FieldName, weight: number, raw: string | undefined): IndexedField | null => {
      if (!raw) return null;
      const clean = sanitizeKnowledgeText(raw, 1200);
      if (!clean) return null;
      const norm = normalizeForSearch(clean);
      if (!norm) return null;
      return {
        name,
        weight,
        text: clean,
        norm,
        tokens: extractAsciiTokens(norm),
      };
    };

    const indexDocument = (doc: IndexedDocument): void => {
      const idx = docs.length;
      docs.push(doc);
      for (const field of doc.fields) {
        HAN_RUN_RE.lastIndex = 0;
        let hanMatch: RegExpExecArray | null;
        while ((hanMatch = HAN_RUN_RE.exec(field.norm)) !== null) {
          const chars = Array.from(hanMatch[0]);
          for (const ch of chars) {
            addPosting(han1Index, ch, idx);
          }
          for (let i = 0; i < chars.length - 1; i += 1) {
            addPosting(han2Index, `${chars[i]}${chars[i + 1]}`, idx);
          }
        }
        for (const token of field.tokens) {
          addPosting(asciiExactIndex, token, idx);
          const cleanTok = token.startsWith("#") ? token.slice(1) : token;
          if (cleanTok.length >= 3) {
            const maxLen = Math.min(cleanTok.length, MAX_ASCII_PREFIX_LEN);
            for (let len = 3; len <= maxLen; len += 1) {
              addPosting(asciiPrefixIndex, cleanTok.slice(0, len), idx);
            }
          }
        }
      }
    };

    // 1. TaskItemStore (structured tasks, summaries, commits, rollback, artifacts, updates)
    for (const item of this.taskItems.list()) {
      const commits = dedupeSanitizedList(
        item.updates.flatMap((u) => u.commits ?? []),
        MAX_COMMITS_PER_HIT,
        160,
      );
      const artifacts = dedupeSanitizedList(
        item.updates.flatMap((u) => u.artifacts ?? []),
        MAX_ARTIFACTS_PER_HIT,
        180,
      );
      let latestRollback: string | undefined;
      for (let i = item.updates.length - 1; i >= 0; i -= 1) {
        const rb = item.updates[i]?.rollback;
        if (rb && rb.trim()) {
          latestRollback = sanitizeKnowledgeText(rb, 300) || undefined;
          if (latestRollback) break;
        }
      }
      if (!latestRollback && item.needsYou?.rollback) {
        latestRollback = sanitizeKnowledgeText(item.needsYou.rollback, 300) || undefined;
      }
      const allRollbacks = [
        ...item.updates.map((u) => u.rollback ?? ""),
        item.needsYou?.rollback ?? "",
      ].filter(Boolean);
      const updateTexts = item.updates
        .map((u) => sanitizeKnowledgeText(u.text, 800))
        .filter(Boolean);

      const detailsText = [
        item.doneMeans ?? "",
        item.description ?? "",
        item.needsYou?.question ?? "",
        item.needsYou?.businessImpact ?? "",
        item.needsYou?.risk ?? "",
        ...item.linkedThreads.map((t) => t.label ?? ""),
      ]
        .filter(Boolean)
        .join(" | ");

      const statusLabel = TASK_ITEM_STATUS_LABELS[item.status];
      const metaText = [
        item.projectName ?? "",
        item.botName ?? "",
        item.machineName ?? this.resolveMachineName?.(item.machineId) ?? "",
        statusLabel,
      ]
        .filter(Boolean)
        .join(" | ");

      const cleanTitle = sanitizeKnowledgeText(item.title, 120) || `#${item.seq}`;
      const cleanSummary = item.summary ? sanitizeKnowledgeText(item.summary, MAX_SUMMARY_CHARS) || undefined : undefined;
      const resolvedMachineName = item.machineName ?? this.resolveMachineName?.(item.machineId);
      const cleanMachineName = resolvedMachineName ? sanitizeKnowledgeText(resolvedMachineName, 64) : undefined;
      const primaryThreadId = pickPrimaryWorkerThread(item);

      const fields = [
        makeField("seq", 12, `#${item.seq} ${item.seq}`),
        makeField("title", 7, cleanTitle),
        makeField("commits", 6, commits.join(" ")),
        makeField("summary", 4.2, cleanSummary),
        makeField("rollback", 3.6, allRollbacks.join(" | ")),
        makeField("artifacts", 3.4, artifacts.join(" ")),
        makeField("details", 3.0, detailsText),
        makeField("meta", 2.4, metaText),
        makeField("updates", 1.5, updateTexts.join("\n")),
      ].filter((f): f is IndexedField => f !== null);

      indexDocument({
        id: item.id,
        kind: "task_item",
        seq: item.seq,
        title: cleanTitle,
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        status: item.status,
        statusLabel,
        ...(item.projectName ? { projectName: sanitizeKnowledgeText(item.projectName, 80) } : {}),
        ...(item.botName ? { botName: sanitizeKnowledgeText(item.botName, 64) } : {}),
        ...(item.botThreadId ? { botThreadId: item.botThreadId } : {}),
        ...(item.machineId ? { machineId: item.machineId } : {}),
        ...(cleanMachineName ? { machineName: cleanMachineName } : {}),
        ...(primaryThreadId ? { threadId: primaryThreadId } : {}),
        ...(commits.length ? { commits } : {}),
        ...(latestRollback ? { rollback: latestRollback } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        updatedAt: item.updatedAt,
        fields,
        updateTexts,
      });
    }

    // 2. Optional Automations (name, schedule, status, and recent run summaries/errors — never raw prompts or chat logs)
    if (this.automations) {
      const snap = this.automations.peekSnapshot();
      const runsByAuto = new Map<string, AutomationRunRecord[]>();
      for (const run of snap.runs) {
        const list = runsByAuto.get(run.automationId) ?? [];
        if (list.length < 5) {
          list.push(run);
          runsByAuto.set(run.automationId, list);
        }
      }
      for (const auto of snap.automations) {
        const recentRuns = runsByAuto.get(auto.id) ?? [];
        const latestSummary = recentRuns.find((r) => r.summary && r.summary.trim())?.summary
          ?? auto.lastRunError
          ?? recentRuns.find((r) => r.error && r.error.trim())?.error
          ?? undefined;
        const cleanTitle = sanitizeKnowledgeText(auto.name, 120) || auto.id;
        const cleanSummary = latestSummary ? sanitizeKnowledgeText(latestSummary, MAX_SUMMARY_CHARS) || undefined : undefined;
        const status = auto.running ? "running" : auto.enabled ? "enabled" : "paused";
        const statusLabel = auto.running ? "定时运行中" : auto.enabled ? "定时已启用" : "定时已暂停";
        const scheduleLabel = formatScheduleLabel(auto.schedule);
        const machineName = auto.machineName ?? this.resolveMachineName?.(auto.machineId);
        const runSnippets = recentRuns
          .map((r) => [r.summary ?? "", r.error ?? ""].filter(Boolean).join(" · "))
          .filter(Boolean);
        const threadId = auto.lastRunThreadId ?? auto.targetThreadId ?? undefined;

        const fields = [
          makeField("title", 7, cleanTitle),
          makeField("summary", 4.2, cleanSummary),
          makeField("details", 3.0, [auto.id, scheduleLabel, auto.lastRunStatus ?? "", auto.lastRunError ?? ""].filter(Boolean).join(" | ")),
          makeField("meta", 2.4, [auto.projectName ?? "", machineName ?? "", auto.modelName ?? "", statusLabel].filter(Boolean).join(" | ")),
          makeField("updates", 1.5, runSnippets.join("\n")),
        ].filter((f): f is IndexedField => f !== null);

        indexDocument({
          id: `automation:${auto.id}`,
          kind: "automation",
          title: cleanTitle,
          ...(cleanSummary ? { summary: cleanSummary } : {}),
          status,
          statusLabel,
          ...(auto.projectName ? { projectName: sanitizeKnowledgeText(auto.projectName, 80) } : {}),
          machineId: auto.machineId,
          ...(machineName ? { machineName: sanitizeKnowledgeText(machineName, 64) } : {}),
          ...(threadId ? { threadId } : {}),
          updatedAt: auto.lastRunAt ?? auto.updatedAt,
          fields,
          updateTexts: runSnippets.map((s) => sanitizeKnowledgeText(s, 300)).filter(Boolean),
        });
      }
    }

    // 3. Optional BotSubtaskStore (dispatchLabel & BOT metadata only)
    if (this.botSubtasks) {
      for (const binding of this.botSubtasks.list()) {
        const label = sanitizeKnowledgeText(binding.label ?? "", 120);
        const title = label || `子任务 ${binding.childThreadId.slice(0, 8)}`;
        const machineName = this.resolveMachineName?.(binding.botMachineId);
        const statusLabel = "子任务派发";
        const summary = label ? `派发子任务：${label}` : undefined;

        const fields = [
          makeField("title", 6.5, title),
          makeField("summary", 3.5, summary),
          makeField("meta", 2.4, [binding.botName ?? "", machineName ?? "", statusLabel].filter(Boolean).join(" | ")),
        ].filter((f): f is IndexedField => f !== null);

        indexDocument({
          id: `subtask:${binding.childThreadId}`,
          kind: "subtask",
          title,
          ...(summary ? { summary } : {}),
          status: binding.source,
          statusLabel,
          ...(binding.botName ? { botName: sanitizeKnowledgeText(binding.botName, 64) } : {}),
          botThreadId: binding.botThreadId,
          ...(binding.botMachineId ? { machineId: binding.botMachineId } : {}),
          ...(machineName ? { machineName: sanitizeKnowledgeText(machineName, 64) } : {}),
          threadId: binding.childThreadId,
          updatedAt: binding.updatedAt,
          fields,
          updateTexts: [],
        });
      }
    }

    this.docs = docs;
    this.han2Index = han2Index;
    this.han1Index = han1Index;
    this.asciiExactIndex = asciiExactIndex;
    this.asciiPrefixIndex = asciiPrefixIndex;
    this.indexedSignature = signature;
    this.dirty = false;
  }

  private postingForClause(clause: QueryClause): Set<number> | null {
    if (clause.kind === "seq") {
      const a = this.asciiExactIndex.get(clause.text);
      const b = this.asciiExactIndex.get(clause.digits);
      if (!a && !b) return null;
      const merged = new Set<number>(a);
      if (b) for (const idx of b) merged.add(idx);
      return merged;
    }
    if (clause.kind === "han1") {
      return this.han1Index.get(clause.text) ?? null;
    }
    if (clause.kind === "han") {
      if (clause.chars.length < 4) {
        let result: Set<number> | null = null;
        for (const bigram of clause.bigrams) {
          const set = this.han2Index.get(bigram);
          if (!set || set.size === 0) return null;
          if (!result) {
            result = new Set(set);
          } else {
            for (const idx of result) {
              if (!set.has(idx)) result.delete(idx);
            }
            if (result.size === 0) return null;
          }
        }
        return result;
      }
      // For compound Han queries (>= 4 chars), allow bigram decomposition so "发版回滚" matches "发版后回滚".
      // Require at least ceil(chars.length / 2) bigrams to hit as a fast candidate filter.
      const hitCounts = new Map<number, number>();
      for (const bigram of clause.bigrams) {
        const set = this.han2Index.get(bigram);
        if (!set) continue;
        for (const idx of set) {
          hitCounts.set(idx, (hitCounts.get(idx) ?? 0) + 1);
        }
      }
      const minBigrams = Math.ceil(clause.chars.length / 2);
      const candidates = new Set<number>();
      for (const [idx, count] of hitCounts) {
        if (count >= minBigrams) candidates.add(idx);
      }
      return candidates.size > 0 ? candidates : null;
    }
    // ascii
    const exact = this.asciiExactIndex.get(clause.text);
    const prefixKey = clause.text.length >= 3
      ? clause.text.slice(0, Math.min(clause.text.length, MAX_ASCII_PREFIX_LEN))
      : "";
    const prefix = prefixKey ? this.asciiPrefixIndex.get(prefixKey) : undefined;
    if (!exact && !prefix) return null;
    if (exact && !prefix) return exact;
    if (!exact && prefix) return prefix;
    const merged = new Set<number>(exact);
    if (prefix) for (const idx of prefix) merged.add(idx);
    return merged;
  }

  private matchesFilters(doc: IndexedDocument, query: KnowledgeSearchQuery): boolean {
    if (query.kind && query.kind !== "all" && doc.kind !== query.kind) {
      return false;
    }
    if (query.machineId?.trim() && doc.machineId !== query.machineId.trim()) {
      return false;
    }
    if (query.projectName?.trim()) {
      const target = normalizeForSearch(query.projectName);
      if (!normalizeForSearch(doc.projectName ?? "").includes(target)) return false;
    }
    if (query.botName?.trim()) {
      const target = normalizeForSearch(query.botName);
      if (!normalizeForSearch(doc.botName ?? "").includes(target)) return false;
    }
    if (query.status?.trim() && query.status !== "all") {
      const statusFilter = query.status.trim();
      if (statusFilter === "active") {
        if (doc.kind === "task_item" && isClosedTaskItemStatus(doc.status as TaskItem["status"])) return false;
        if (doc.kind === "automation" && doc.status === "paused") return false;
      } else if (statusFilter === "closed") {
        if (doc.kind === "task_item" && !isClosedTaskItemStatus(doc.status as TaskItem["status"])) return false;
        if (doc.kind === "automation" && doc.status !== "paused") return false;
      } else if (doc.status !== statusFilter) {
        return false;
      }
    }
    return true;
  }

  private scoreDocument(
    doc: IndexedDocument,
    clauses: readonly QueryClause[],
    normQuery: string,
    nowMs: number,
  ): { score: number; matchedFields: FieldName[] } | null {
    let totalScore = 0;
    const matchedFieldsSet = new Set<FieldName>();

    for (const clause of clauses) {
      let bestClauseScore = 0;
      let clauseMatched = false;

      for (const field of doc.fields) {
        let multiplier = 0;
        let bonus = 0;

        if (clause.kind === "seq") {
          if (field.name === "seq" && doc.seq === clause.seqNum) {
            multiplier = 1.0;
            bonus = 20;
          } else if (field.tokens.includes(clause.text) || field.tokens.includes(clause.digits)) {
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
          // ascii
          if (field.tokens.includes(clause.text)) {
            multiplier = 1.0;
            if (field.name === "title" && field.norm === normQuery) {
              bonus = 2.5;
            }
          } else if (clause.text.length >= 3 && field.tokens.some((tok) => tok.startsWith(clause.text))) {
            multiplier = field.name === "commits" ? 0.95 : 0.85;
          }
        }

        if (multiplier > 0) {
          clauseMatched = true;
          matchedFieldsSet.add(field.name);
          const candidateScore = field.weight * multiplier + bonus;
          if (candidateScore > bestClauseScore) {
            bestClauseScore = candidateScore;
          }
        }
      }

      // Compound Han fallback (>= 4 chars): verify 100% character coverage by matched bigrams across document fields.
      if (!clauseMatched && clause.kind === "han" && clause.chars.length >= 4) {
        const covered = new Uint8Array(clause.chars.length);
        let maxMatchedFieldWeight = 0;
        const matchedCompoundFields: FieldName[] = [];
        for (const field of doc.fields) {
          let fieldHasBigram = false;
          for (let i = 0; i < clause.bigrams.length; i += 1) {
            if (field.norm.includes(clause.bigrams[i]!)) {
              covered[i] = 1;
              covered[i + 1] = 1;
              fieldHasBigram = true;
            }
          }
          if (fieldHasBigram) {
            matchedCompoundFields.push(field.name);
            if (field.weight > maxMatchedFieldWeight) maxMatchedFieldWeight = field.weight;
          }
        }
        if (covered.every((flag) => flag === 1)) {
          clauseMatched = true;
          for (const fname of matchedCompoundFields) matchedFieldsSet.add(fname);
          bestClauseScore = maxMatchedFieldWeight * 0.72;
        }
      }

      if (!clauseMatched) return null;
      totalScore += bestClauseScore;
    }

    if (matchedFieldsSet.size > 1) {
      totalScore += Math.min(3, (matchedFieldsSet.size - 1) * 0.4);
    }

    const ageDays = Math.max(0, (nowMs - doc.updatedAt) / DAY_MS);
    const timeFactor = 0.65 + 0.35 / (1 + ageDays / 30);
    return {
      score: Math.round(totalScore * timeFactor * 100) / 100,
      matchedFields: [...matchedFieldsSet],
    };
  }

  private buildSnippet(doc: IndexedDocument, matchedFields: readonly FieldName[], clauses: readonly QueryClause[]): string {
    const terms = clauses.flatMap((c) => (c.kind === "han" && c.chars.length >= 4 ? [c.text, ...c.bigrams] : [c.text]));
    const checkHasTerm = (raw: string): boolean => {
      const norm = normalizeForSearch(raw);
      return terms.some((t) => norm.includes(t));
    };

    if (doc.summary && (matchedFields.includes("summary") || !matchedFields.includes("updates"))) {
      return clipWindowAroundMatch(doc.summary, terms, MAX_SNIPPET_CHARS);
    }
    if (doc.rollback && matchedFields.includes("rollback")) {
      return clipWindowAroundMatch(`回滚：${doc.rollback}`, terms, MAX_SNIPPET_CHARS);
    }
    if (matchedFields.includes("updates")) {
      for (let i = doc.updateTexts.length - 1; i >= 0; i -= 1) {
        const text = doc.updateTexts[i]!;
        if (checkHasTerm(text)) {
          return clipWindowAroundMatch(text, terms, MAX_SNIPPET_CHARS);
        }
      }
    }
    if (doc.commits?.length && matchedFields.includes("commits")) {
      return clipWindowAroundMatch(`提交：${doc.commits.join("、")}${doc.summary ? ` · ${doc.summary}` : ""}`, terms, MAX_SNIPPET_CHARS);
    }
    if (doc.summary) {
      return clipWindowAroundMatch(doc.summary, terms, MAX_SNIPPET_CHARS);
    }
    const detail = doc.fields.find((f) => f.name === "details")?.text;
    if (detail) {
      return clipWindowAroundMatch(detail, terms, MAX_SNIPPET_CHARS);
    }
    return clipWindowAroundMatch(doc.title, terms, MAX_SNIPPET_CHARS);
  }

  search(rawInput: KnowledgeSearchQuery): KnowledgeSearchResult {
    const startNs = process.hrtime.bigint();
    this.ensureIndex();

    const queryText = typeof rawInput.query === "string" ? rawInput.query.trim() : "";
    const nowMs = this.now();
    const limit = typeof rawInput.limit === "number" && Number.isInteger(rawInput.limit) && rawInput.limit > 0
      ? Math.min(rawInput.limit, MAX_KNOWLEDGE_LIMIT)
      : DEFAULT_KNOWLEDGE_LIMIT;

    const clauses = parseQueryClauses(queryText);
    if (clauses.length === 0) {
      return {
        query: queryText,
        totalMatched: 0,
        indexedCount: this.docs.length,
        tookMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100,
        hits: [],
        serverTime: nowMs,
      };
    }

    const postingSets: Set<number>[] = [];
    for (const clause of clauses) {
      const set = this.postingForClause(clause);
      if (!set || set.size === 0) {
        return {
          query: queryText,
          totalMatched: 0,
          indexedCount: this.docs.length,
          tookMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100,
          hits: [],
          serverTime: nowMs,
        };
      }
      postingSets.push(set);
    }

    postingSets.sort((a, b) => a.size - b.size);
    const [smallest, ...rest] = postingSets;
    const candidateIndices: number[] = [];
    for (const docIdx of smallest!) {
      let inAll = true;
      for (const other of rest) {
        if (!other.has(docIdx)) {
          inAll = false;
          break;
        }
      }
      if (inAll) candidateIndices.push(docIdx);
    }

    const normQuery = normalizeForSearch(queryText);
    const scored: Array<{ doc: IndexedDocument; score: number; matchedFields: FieldName[] }> = [];
    for (const idx of candidateIndices) {
      const doc = this.docs[idx]!;
      if (!this.matchesFilters(doc, rawInput)) continue;
      const result = this.scoreDocument(doc, clauses, normQuery, nowMs);
      if (!result) continue;
      scored.push({ doc, score: result.score, matchedFields: result.matchedFields });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.doc.updatedAt !== a.doc.updatedAt) return b.doc.updatedAt - a.doc.updatedAt;
      if ((b.doc.seq ?? 0) !== (a.doc.seq ?? 0)) return (b.doc.seq ?? 0) - (a.doc.seq ?? 0);
      return a.doc.id.localeCompare(b.doc.id);
    });

    const hits: KnowledgeSearchHit[] = scored.slice(0, limit).map(({ doc, score, matchedFields }) => ({
      id: doc.id,
      kind: doc.kind,
      ...(doc.seq !== undefined ? { seq: doc.seq } : {}),
      title: doc.title,
      snippet: this.buildSnippet(doc, matchedFields, clauses),
      ...(doc.summary ? { summary: doc.summary } : {}),
      status: doc.status,
      statusLabel: doc.statusLabel,
      ...(doc.projectName ? { projectName: doc.projectName } : {}),
      ...(doc.botName ? { botName: doc.botName } : {}),
      ...(doc.botThreadId ? { botThreadId: doc.botThreadId } : {}),
      ...(doc.machineId ? { machineId: doc.machineId } : {}),
      ...(doc.machineName ? { machineName: doc.machineName } : {}),
      ...(doc.threadId ? { threadId: doc.threadId } : {}),
      ...(doc.commits?.length ? { commits: doc.commits } : {}),
      ...(doc.rollback ? { rollback: doc.rollback } : {}),
      ...(doc.artifacts?.length ? { artifacts: doc.artifacts } : {}),
      updatedAt: doc.updatedAt,
      score,
      matchedFields,
    }));

    return {
      query: queryText,
      totalMatched: scored.length,
      indexedCount: this.docs.length,
      tookMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100,
      hits,
      serverTime: nowMs,
    };
  }
}
