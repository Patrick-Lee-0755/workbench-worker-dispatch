import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, openSync, fsyncSync, closeSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { isClosedTaskItemStatus, type TaskItem } from "../shared/task-items.js";

export type CloudWatchdogFindingKind = "stalled" | "unblocked_planned" | "stale_backlog";

export interface CloudWatchdogFinding {
  kind: CloudWatchdogFindingKind;
  taskId: string;
  seq: number;
  title: string;
  botThreadId: string;
  fingerprint: string;
  detail: string;
}

export interface CloudTaskWatchdogState {
  version: 1;
  bootstrapped?: boolean;
  fingerprints: Record<string, { at: number; kind: CloudWatchdogFindingKind; seq: number }>;
}

export interface CloudTaskWatchdogOptions {
  enabled?: boolean;
  storageFile?: string | null;
  seedOnFirstBoot?: boolean;
  maxBotsPerTick?: number;
  tickIntervalMs?: number;
  stallThresholdMs?: number;
  unblockedGraceMs?: number;
  staleBacklogMs?: number;
  quietWindowMs?: number;
  maxFingerprints?: number;
  now?: () => number;
  listTasks: () => TaskItem[];
  resolveCanonicalBotThreadId: (item: TaskItem) => string | null;
  isBotDeliverable: (canonicalBotThreadId: string) => boolean;
  isThreadRunning: (threadId: string) => boolean;
  getLastOwnerActivityAt: (canonicalBotThreadId: string) => number;
  deliverNotice: (canonicalBotThreadId: string, entryId: string, text: string) => Promise<void>;
}

export const DEFAULT_WATCHDOG_TICK_MS = 5 * 60 * 1000;
export const DEFAULT_STALL_MS = 45 * 60 * 1000;
export const DEFAULT_UNBLOCKED_GRACE_MS = 10 * 60 * 1000;
export const DEFAULT_STALE_BACKLOG_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_QUIET_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_BOTS_PER_TICK = 3;
const MAX_FINGERPRINTS = 2048;

const KIND_PRIORITY: Record<CloudWatchdogFindingKind, number> = {
  stalled: 0,
  unblocked_planned: 1,
  stale_backlog: 2,
};

// Two-stage clause extraction prevents greedy regexes from dropping sibling deps or subtask tokens.
const DEP_BEFORE_CLAUSE_RE = /(?:依赖|排在|等待|前置(?:任务|为|是|有)?|待)([^。；;！!？?\n]{0,40})/gu;
const DEP_AFTER_CLAUSE_RE = /([^。；;！!？?\n]{0,36})(?:合入后|上线后|完成后|收口后|结单后|之后)/gu;
const SUBTASK_REF_RE = /#\d{2,4}-[A-Za-z0-9]+/u;
const DEP_SEQ_RE = /#(\d{2,4})\b(?!-[A-Za-z0-9])/gu;
const BOSS_PAUSED_RE = /(?:暂停|挂起|暂缓)/u;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function deterministicUuid(seed: string): string {
  const hex = sha256(seed).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function extractDeclaredDeps(item: TaskItem): number[] {
  const text = `${item.summary ?? ""}\n${item.description ?? ""}`;
  const deps = new Set<number>();
  const clauses = text.split(/[。；;！!？?\n]+/u);
  for (const clause of clauses) {
    if (!clause.includes("#")) continue;
    for (const re of [DEP_BEFORE_CLAUSE_RE, DEP_AFTER_CLAUSE_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(clause)) !== null) {
        const window = m[1] ?? "";
        if (!window.includes("#")) continue;
        // Never auto-unblock when the dependency clause references an unresolvable subtask like "#451-T1c".
        if (SUBTASK_REF_RE.test(window)) return [];
        DEP_SEQ_RE.lastIndex = 0;
        for (const seqMatch of window.matchAll(DEP_SEQ_RE)) {
          const n = Number(seqMatch[1]);
          if (Number.isInteger(n) && n > 0 && n !== item.seq) deps.add(n);
        }
      }
    }
  }
  return [...deps].sort((a, b) => a - b);
}

function shortTitle(title: string): string {
  const cleaned = title.replace(/[\r\n\t]+/gu, " ").trim();
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

export function evaluateCloudTaskWatchdog(params: {
  items: readonly TaskItem[];
  knownFingerprints: Readonly<Record<string, unknown>>;
  now: number;
  stallThresholdMs?: number;
  unblockedGraceMs?: number;
  staleBacklogMs?: number;
  resolveCanonicalBotThreadId: (item: TaskItem) => string | null;
  isThreadRunning: (threadId: string) => boolean;
}): CloudWatchdogFinding[] {
  const stallMs = params.stallThresholdMs ?? DEFAULT_STALL_MS;
  const unblockedMs = params.unblockedGraceMs ?? DEFAULT_UNBLOCKED_GRACE_MS;
  const staleMs = params.staleBacklogMs ?? DEFAULT_STALE_BACKLOG_MS;

  const bySeq = new Map<number, TaskItem[]>();
  for (const item of params.items) {
    const arr = bySeq.get(item.seq);
    if (arr) arr.push(item);
    else bySeq.set(item.seq, [item]);
  }

  const findings: CloudWatchdogFinding[] = [];
  for (const item of params.items) {
    if (isClosedTaskItemStatus(item.status) || item.status === "needs_you") continue;
    if (!item.botThreadId && !item.botId) continue;
    let canonical: string | null = null;
    try {
      canonical = params.resolveCanonicalBotThreadId(item);
    } catch {
      continue;
    }
    if (!canonical) continue;

    const ageMs = params.now - item.updatedAt;
    const title = shortTitle(item.title);

    if (item.status === "in_progress") {
      if (ageMs < stallMs) continue;
      const hasRunning = item.linkedThreads.some(link => {
        try { return params.isThreadRunning(link.threadId); } catch { return false; }
      });
      if (hasRunning) continue;
      const fp = sha256(`stalled|${item.id}|${item.updatedAt}`);
      if (Object.hasOwn(params.knownFingerprints, fp)) continue;
      const mins = Math.max(1, Math.floor(ageMs / 60_000));
      findings.push({
        kind: "stalled",
        taskId: item.id,
        seq: item.seq,
        title,
        botThreadId: canonical,
        fingerprint: fp,
        detail: `#${item.seq}「${title}」已进行中 ${mins} 分钟无更新且无活跃子线程，请核查是否卡住或遗漏收口。`,
      });
      continue;
    }

    if (item.status === "planned" && ageMs >= unblockedMs) {
      const deps = extractDeclaredDeps(item);
      if (deps.length > 0) {
        const allDepsClosed = deps.every(seq => {
          const targets = bySeq.get(seq);
          return Boolean(targets?.length) && targets!.every(t => isClosedTaskItemStatus(t.status));
        });
        if (allDepsClosed) {
          const fp = sha256(`unblocked_planned|${item.id}|${item.updatedAt}|${deps.join(",")}`);
          if (!Object.hasOwn(params.knownFingerprints, fp)) {
            findings.push({
              kind: "unblocked_planned",
              taskId: item.id,
              seq: item.seq,
              title,
              botThreadId: canonical,
              fingerprint: fp,
              detail: `#${item.seq}「${title}」标注的前置 ${deps.map(d => `#${d}`).join("、")} 已全部结单，请评估开工或更新真实依赖。`,
            });
          }
          continue;
        }
      }
    }

    if ((item.status === "planned" || item.status === "waiting") && ageMs >= staleMs) {
      const note = `${item.summary ?? ""}\n${item.description ?? ""}`;
      if (item.status === "waiting" && BOSS_PAUSED_RE.test(note)) continue;
      const fp = sha256(`stale_backlog|${item.id}|${item.status}|${item.updatedAt}`);
      if (!Object.hasOwn(params.knownFingerprints, fp)) {
        const days = Math.max(7, Math.floor(ageMs / 86_400_000));
        findings.push({
          kind: "stale_backlog",
          taskId: item.id,
          seq: item.seq,
          title,
          botThreadId: canonical,
          fingerprint: fp,
          detail: `#${item.seq}「${title}」（${item.status === "waiting" ? "等待中" : "待开始"}）已搁置 ${days} 天，请评估开工或归档清理。`,
        });
      }
    }
  }
  return findings;
}

export class CloudTaskWatchdog {
  private readonly enabled: boolean;
  private readonly storageFile: string | null;
  private readonly seedOnFirstBoot: boolean;
  private readonly maxBotsPerTick: number;
  private readonly tickIntervalMs: number;
  private readonly quietWindowMs: number;
  private readonly maxFingerprints: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private disposed = false;
  private state: CloudTaskWatchdogState;

  constructor(private readonly options: CloudTaskWatchdogOptions) {
    this.enabled = options.enabled === true;
    this.storageFile = options.storageFile ?? null;
    this.seedOnFirstBoot = options.seedOnFirstBoot === true;
    this.maxBotsPerTick = Math.max(1, options.maxBotsPerTick ?? DEFAULT_MAX_BOTS_PER_TICK);
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_WATCHDOG_TICK_MS;
    this.quietWindowMs = options.quietWindowMs ?? DEFAULT_QUIET_WINDOW_MS;
    this.maxFingerprints = options.maxFingerprints ?? MAX_FINGERPRINTS;
    this.now = options.now ?? (() => Date.now());
    this.state = this.loadState();
  }

  start(): void {
    if (!this.enabled || this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.tickIntervalMs);
    this.timer.unref();
  }

  close(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(): Promise<{ delivered: number; skippedQuiet: number; skippedOffline: number; seeded: number }> {
    if (!this.enabled || this.disposed || this.running) {
      return { delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 };
    }
    this.running = true;
    let delivered = 0;
    let skippedQuiet = 0;
    let skippedOffline = 0;
    let seeded = 0;
    try {
      const now = this.now();
      const items = this.options.listTasks();
      const findings = evaluateCloudTaskWatchdog({
        items,
        knownFingerprints: this.state.fingerprints,
        now,
        ...(this.options.stallThresholdMs !== undefined ? { stallThresholdMs: this.options.stallThresholdMs } : {}),
        ...(this.options.unblockedGraceMs !== undefined ? { unblockedGraceMs: this.options.unblockedGraceMs } : {}),
        ...(this.options.staleBacklogMs !== undefined ? { staleBacklogMs: this.options.staleBacklogMs } : {}),
        resolveCanonicalBotThreadId: this.options.resolveCanonicalBotThreadId,
        isThreadRunning: this.options.isThreadRunning,
      });

      // Seed historical backlog silently on first boot so enabling watchdog never blasts 33 BOTs.
      if (this.seedOnFirstBoot && !this.state.bootstrapped) {
        if (items.length === 0) {
          return { delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 };
        }
        for (const f of findings) {
          this.state.fingerprints[f.fingerprint] = { at: now, kind: f.kind, seq: f.seq };
        }
        this.state.bootstrapped = true;
        seeded = findings.length;
        this.pruneState();
        try {
          this.saveState();
        } catch {
          // Keep bootstrapped=true in memory so transient disk failure never unleashes a wakeup storm.
        }
        return { delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded };
      }

      if (!findings.length) return { delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 };

      // Strictly group by owning BOT's canonical public threadId so no cross-BOT leakage occurs.
      const byBot = new Map<string, CloudWatchdogFinding[]>();
      for (const f of findings) {
        const list = byBot.get(f.botThreadId);
        if (list) list.push(f);
        else byBot.set(f.botThreadId, [f]);
      }

      const groups = [...byBot.entries()].map(([botThreadId, group]) => {
        group.sort((a, b) => (KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind]) || (a.seq - b.seq));
        return { botThreadId, group, priority: KIND_PRIORITY[group[0]!.kind], firstSeq: group[0]!.seq };
      });
      groups.sort((a, b) => (a.priority - b.priority) || (a.firstSeq - b.firstSeq));

      let dirty = false;
      let deliveredBots = 0;
      for (const { botThreadId, group } of groups) {
        if (this.disposed) break;
        if (deliveredBots >= this.maxBotsPerTick) break;
        let lastHumanAt = 0;
        let deliverable = false;
        try {
          lastHumanAt = this.options.getLastOwnerActivityAt(botThreadId);
        } catch {
          continue;
        }
        if (lastHumanAt > 0 && now - lastHumanAt < this.quietWindowMs) {
          skippedQuiet += group.length;
          continue;
        }
        try {
          deliverable = this.options.isBotDeliverable(botThreadId);
        } catch {
          deliverable = false;
        }
        if (!deliverable) {
          skippedOffline += group.length;
          continue;
        }
        const batch = group.slice(0, 6);
        const lines = ["[云端零Token防漏单提醒] 以下任务请核查处理（本提醒不会修改任何任务状态）："];
        batch.forEach((f, idx) => lines.push(`${idx + 1}. ${f.detail}`));
        const text = lines.join("\n").slice(0, 900);
        const entryId = deterministicUuid(`cloud-watchdog|${botThreadId}|${batch.map(f => f.fingerprint).sort().join(",")}`);
        try {
          await this.options.deliverNotice(botThreadId, entryId, text);
          for (const f of batch) {
            this.state.fingerprints[f.fingerprint] = { at: now, kind: f.kind, seq: f.seq };
          }
          delivered += batch.length;
          deliveredBots += 1;
          dirty = true;
        } catch {
          // Transient enqueue failure: leave fingerprints unrecorded so next tick retries safely.
        }
      }

      if (dirty) {
        this.pruneState();
        try {
          this.saveState();
        } catch {
          // Disk persistence errors must never crash central Relay.
        }
      }
      return { delivered, skippedQuiet, skippedOffline, seeded };
    } catch {
      return { delivered, skippedQuiet, skippedOffline, seeded };
    } finally {
      this.running = false;
    }
  }

  private loadState(): CloudTaskWatchdogState {
    if (!this.storageFile) return { version: 1, bootstrapped: false, fingerprints: {} };
    try {
      const raw = readFileSync(this.storageFile, "utf8");
      if (raw.length > 4_000_000) return { version: 1, bootstrapped: false, fingerprints: {} };
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).fingerprints &&
        typeof (parsed as Record<string, unknown>).fingerprints === "object" &&
        !Array.isArray((parsed as Record<string, unknown>).fingerprints)
      ) {
        const rec = parsed as CloudTaskWatchdogState;
        const fingerprints = { ...rec.fingerprints };
        return {
          version: 1,
          bootstrapped: rec.bootstrapped === true || Object.keys(fingerprints).length > 0,
          fingerprints,
        };
      }
    } catch {
      // Missing or corrupt state file safely starts clean without crashing Relay.
    }
    return { version: 1, bootstrapped: false, fingerprints: {} };
  }

  private pruneState(): void {
    const entries = Object.entries(this.state.fingerprints);
    if (entries.length <= this.maxFingerprints) return;
    entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0));
    this.state.fingerprints = Object.fromEntries(entries.slice(0, this.maxFingerprints));
  }

  private saveState(): void {
    if (!this.storageFile) return;
    const dir = path.dirname(this.storageFile);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.storageFile}.${process.pid}.${Date.now()}.tmp`;
    const body = Buffer.from(JSON.stringify(this.state, null, 2) + "\n", "utf8");
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    try {
      renameSync(tmp, this.storageFile);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
  }
}
