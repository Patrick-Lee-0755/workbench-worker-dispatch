import { createHash, randomUUID } from "node:crypto";
import { constants as F } from "node:fs";
import { lstat, mkdir, open, rename, unlink, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { validateWebAgentUrl } from "./web-agent-gateway.js";

const MAX_FILE = 2 * 1024 * 1024;
const MAX_QUEUE = 4 * 1024 * 1024;
const MAX_WATCHES = 200;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const darwin = process.platform === "darwin";
// <sys/fcntl.h>; libuv passes numeric open flags to open(2). The kernel rejects
// symlinks in *every* component atomically, even across a concurrent rename.
const noLinks = darwin ? 0x20000000 /* O_NOFOLLOW_ANY; mutually exclusive with O_NOFOLLOW */ : F.O_NOFOLLOW;
const code = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

export interface ExternalWatchInput {
  workerThreadId: string;
  botThreadId?: string;
  taskId?: string;
  label?: string;
  watchFile: string;
  expect?: "json" | "any";
  timeoutSec?: number;
  acceptExisting?: boolean;
  cleanupEgoSpaceId?: number;
  keepSpaceOnBlock?: boolean;
  webAgentUrl?: string;
}
interface Baseline { size: number; mtimeMs: number; sha256: string }
interface Event { status: "completed" | "blocked"; summary: string; verdict?: "PASS" | "BLOCK" }
export interface ExternalFileWatchRecord extends ExternalWatchInput {
  generation: string;
  registeredAtMs: number;
  label: string;
  expect: "json" | "any";
  timeoutSec: number;
  acceptExisting: boolean;
  baseline: Baseline | null;
  attempts: number;
  nextRetryAtMs: number;
  lastError: string | null;
  pending?: Event;
}
export interface ExternalWatchReport extends Omit<Event, "verdict"> {
  workerThreadId: string;
  botThreadId?: string;
  taskId?: string;
  artifacts: string[];
  dedupeKey: string;
}

// Darwin's root-owned /tmp and /var are standard spellings of /private/{tmp,var}.
// No user-controlled symlink is resolved or treated as an authorized directory.
function physicalSpelling(p: string): string {
  return darwin && /^\/(tmp|var)(\/|$)/.test(p) ? "/private" + p : p;
}

export function validateExternalWatchInput(i: ExternalWatchInput): void {
  if (!UUID.test(i?.workerThreadId) || (i.botThreadId !== undefined &&
      (!UUID.test(i.botThreadId) || i.botThreadId.toLowerCase() === i.workerThreadId.toLowerCase())) ||
      (i.taskId !== undefined && !(typeof i.taskId === "string" && i.taskId.startsWith("item-") && UUID.test(i.taskId.slice(5))))) {
    throw Error("无效的 Worker、BOT 或任务 ID。");
  }
  if (typeof i.watchFile !== "string" || !isAbsolute(i.watchFile) || resolve(i.watchFile) !== i.watchFile ||
      /[\x00-\x1f\x7f]/u.test(i.watchFile) || i.watchFile.length > 240) {
    throw Error("watch-file 需要规范绝对路径，最长 240 字符。");
  }
  // A report artifact on the unchanged Relay wire is <=240, even if the browser accepts a longer URL.
  if (i.webAgentUrl !== undefined) {
    if (typeof i.webAgentUrl !== "string" || i.webAgentUrl.length > 240 || validateWebAgentUrl(i.webAgentUrl) !== i.webAgentUrl)
      throw Error("web-agent-url 必须是允许的规范 URL；回信附件最长 240 字符。");
  }
  if ((i.cleanupEgoSpaceId !== undefined && (!Number.isSafeInteger(i.cleanupEgoSpaceId) || i.cleanupEgoSpaceId < 1 || i.cleanupEgoSpaceId > 1_000_000)) ||
      (i.keepSpaceOnBlock !== undefined && typeof i.keepSpaceOnBlock !== "boolean")) throw Error("无效的 EGO 空间清理选项。");
  if ((i.expect !== undefined && !["any", "json"].includes(i.expect)) ||
      (i.label !== undefined && (typeof i.label !== "string" || i.label.length > 120)) ||
      (i.acceptExisting !== undefined && typeof i.acceptExisting !== "boolean") ||
      (i.timeoutSec !== undefined && (!Number.isInteger(i.timeoutSec) || i.timeoutSec < 30 || i.timeoutSec > 86400))) {
    throw Error("监控参数无效（expect: json/any；timeout-sec: 30–86400）。");
  }
}

// Check even the existing prefix of a not-yet-created path. All actual opens
// also use O_NONBLOCK (a swapped FIFO cannot hang the daemon) and O_NOFOLLOW.
async function assertSafeParent(p: string): Promise<void> {
  let parent = dirname(p);
  for (;;) {
    try {
      if (await realpath(parent) !== parent) throw Error("不允许符号链接父目录。");
      return;
    } catch (e) {
      if (code(e) !== "ENOENT" || dirname(parent) === parent) throw e;
      // realpath(dangling-symlink) is ENOENT too.
      if ((await lstat(parent).catch((err: unknown) => {
        if (code(err) !== "ENOENT") throw err;
        return null;
      }))?.isSymbolicLink()) throw Error("不允许符号链接父目录。");
      parent = dirname(parent);
    }
  }
}

async function snapshot(path: string, max: number): Promise<{ bytes: Buffer; mtimeMs: number } | null> {
  const p = physicalSpelling(path);
  await assertSafeParent(p);
  try {
    const before = await lstat(p);
    if (!before.isFile() || before.size > max) throw Error("仅接受限额内的普通文件，不接受符号链接。");
    const h = await open(p, F.O_RDONLY | F.O_NONBLOCK | noLinks);
    try {
      const s = await h.stat();
      if (!s.isFile() || s.size > max || before.dev !== s.dev || before.ino !== s.ino) throw Error("文件已变化或超限。");
      const bytes = Buffer.alloc(s.size);
      let n = 0;
      while (n < s.size) {
        const { bytesRead } = await h.read(bytes, n, s.size - n, n);
        if (!bytesRead) throw Error("文件仍在写入。");
        n += bytesRead;
      }
      const end = await h.stat();
      const current = await lstat(p);
      if (s.size !== end.size || s.ctimeMs !== end.ctimeMs || s.mtimeMs !== end.mtimeMs ||
          current.dev !== s.dev || current.ino !== s.ino || !current.isFile()) throw Error("文件仍在写入。");
      return { bytes, mtimeMs: s.mtimeMs };
    } finally { await h.close(); }
  } catch (e) {
    if (code(e) === "ENOENT") return null;
    throw e;
  }
}

const hash = (s: Buffer | string): string => createHash("sha256").update(s).digest("hex");
function preview(s: unknown, len: number): string {
  if (typeof s !== "string") return "";
  // Fail closed for a credential-bearing excerpt, including multi-line PEM,
  // authorization headers, cookie jars, URLs with credentials and opaque tokens.
  if (/-----BEGIN [^-]*PRIVATE KEY|authorization|bearer\s|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:gh[pousr]_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{8,}|(?:api[_. -]?key|access[_. -]?key|session[_. -]?id|credential|token|secret|password|passwd|cookie|密码|口令|密钥|令牌)["'\s]*[:=]|(?:https?|wss?):\/\/[^/\s]+@|[A-Za-z\d_+\/-]{32,}|[a-z\d]{8,}\.[a-z\d_-]{8,}\.[a-z\d_-]{8,}/i.test(s)) {
    return "[已脱敏]";
  }
  return s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, len);
}

export async function prepareExternalWatch(input: ExternalWatchInput): Promise<ExternalFileWatchRecord> {
  validateExternalWatchInput(input);
  const registeredAtMs = Date.now();
  const initial = await snapshot(input.watchFile, MAX_FILE);
  return { ...input, generation: randomUUID(), registeredAtMs, label: preview(input.label, 120) || "外部任务",
    expect: input.expect ?? "json", timeoutSec: input.timeoutSec ?? 5400, acceptExisting: input.acceptExisting ?? false,
    baseline: initial ? { size: initial.bytes.length, mtimeMs: initial.mtimeMs, sha256: hash(initial.bytes) } : null,
    attempts: 0, nextRetryAtMs: 0, lastError: null };
}

function checkRecord(r: ExternalFileWatchRecord): void {
  validateExternalWatchInput(r);
  if (!UUID.test(r.generation) || !integer(r.registeredAtMs) || !integer(r.attempts) || !integer(r.nextRetryAtMs) ||
      typeof r.label !== "string" || typeof r.acceptExisting !== "boolean" || !r.expect || !r.timeoutSec ||
      (r.lastError !== null && (typeof r.lastError !== "string" || r.lastError.length > 256)) ||
      (r.baseline !== null && (!plain(r.baseline) || !integer(r.baseline.size) || !Number.isFinite(r.baseline.mtimeMs) ||
        !/^[0-9a-f]{64}$/.test(r.baseline.sha256))) ||
      (r.pending !== undefined && (!plain(r.pending) || !["completed", "blocked"].includes(r.pending.status) ||
        (r.pending.verdict !== undefined && (!["PASS", "BLOCK"].includes(r.pending.verdict) || r.pending.status !== "completed")) ||
        typeof r.pending.summary !== "string" || r.pending.summary.length > 1024))) throw Error("本地监控清单无效。");
}

// Keyed kernel lock, separate from the inode replaced by atomic rename.
// No TTL stealing: a paused live writer keeps ownership; SIGKILL releases it.
// macOS ships BSD O_EXLOCK. On Linux use a process-lifetime abstract AF_UNIX
// listener, never a TCP socket or an on-disk lock that goes stale after a crash.
async function lock(p: string): Promise<() => Promise<void>> {
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      if (darwin) {
        const h = await open(p, F.O_RDWR | F.O_CREAT | F.O_NONBLOCK | noLinks | 0x20 /* O_EXLOCK */, 0o600);
        return () => h.close();
      }
      if (process.platform !== "linux") throw Error("此平台不支持本机监控锁。");
      const server = createServer(client => client.destroy());
      await new Promise<void>((ok, fail) => {
        server.once("error", fail);
        server.listen("\0ctd.watch." + hash(p), () => { server.off("error", fail); ok(); });
      });
      return () => new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok()));
    } catch (e) {
      if (!["EWOULDBLOCK", "EAGAIN", "EADDRINUSE"].includes(code(e) ?? "") || Date.now() >= until) throw e;
      await delay(10 + Math.floor(Math.random() * 20));
    }
  }
}

export class ExternalWatchStore {
  readonly directory: string;
  readonly file: string;
  constructor(stateDir = join(homedir(), "Library", "Application Support", "Codex Task Deck Remote")) {
    this.directory = join(physicalSpelling(resolve(stateDir)), "ExternalWatches");
    this.file = join(this.directory, "watches.json");
  }
  async list(): Promise<ExternalFileWatchRecord[]> {
    // Fast idle path: do not create state, a daemon lock or read any artifacts.
    try { await lstat(this.file); } catch (e) { if (code(e) === "ENOENT") return []; throw e; }
    const file = await snapshot(this.file, MAX_QUEUE);
    if (!file) return [];
    const rows = JSON.parse(file.bytes.toString("utf8")) as ExternalFileWatchRecord[];
    if (!Array.isArray(rows) || rows.length > MAX_WATCHES) throw Error("本地监控清单无效。");
    const seen = new Set<string>();
    for (const row of rows) {
      checkRecord(row);
      if (seen.has(row.workerThreadId.toLowerCase())) throw Error("本地监控清单存在重复 Worker。");
      seen.add(row.workerThreadId.toLowerCase());
    }
    return rows;
  }
  private async change(fn: (rows: ExternalFileWatchRecord[]) => boolean): Promise<boolean> {
    await assertSafeParent(this.file);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const dir = await open(this.directory, F.O_RDONLY | F.O_DIRECTORY | noLinks);
    try { await dir.chmod(0o700); } finally { await dir.close(); }
    const release = await lock(join(this.directory, "queue.lock"));
    try {
      const rows = await this.list();
      if (!fn(rows)) return false;
      const tmp = join(this.directory, ".queue-" + randomUUID() + ".tmp");
      const f = await open(tmp, F.O_WRONLY | F.O_CREAT | F.O_EXCL | noLinks, 0o600);
      try {
        try { await f.writeFile(JSON.stringify(rows) + "\n"); await f.sync(); } finally { await f.close(); }
        await rename(tmp, this.file);
        const d = await open(this.directory, F.O_RDONLY | F.O_DIRECTORY | noLinks);
        try { await d.sync(); } finally { await d.close(); }
      } finally { await unlink(tmp).catch((e: unknown) => { if (code(e) !== "ENOENT") throw e; }); }
      return true;
    } finally { await release(); }
  }
  async add(input: ExternalWatchInput): Promise<ExternalFileWatchRecord> {
    return this.addPrepared(await prepareExternalWatch(input));
  }
  async addPrepared(record: ExternalFileWatchRecord): Promise<ExternalFileWatchRecord> {
    checkRecord(record);
    await this.change(rows => {
      if (rows.some(r => r.workerThreadId.toLowerCase() === record.workerThreadId.toLowerCase())) throw Error("此 Worker 已有文件监控；请先取消旧监控。");
      if (rows.length >= MAX_WATCHES) throw Error("最多支持 200 条活跃文件监控。");
      rows.push(record);
      return true;
    });
    return record;
  }
  async remove(worker: string, generation?: string): Promise<boolean> {
    return this.change(rows => {
      const at = rows.findIndex(r => r.workerThreadId.toLowerCase() === worker.toLowerCase() && (!generation || r.generation === generation));
      if (at === -1) return false;
      rows.splice(at, 1); return true;
    });
  }
  async stageEvent(record: ExternalFileWatchRecord, event: Event): Promise<boolean> {
    return this.change(rows => {
      const r = rows.find(r => r.generation === record.generation && r.workerThreadId === record.workerThreadId);
      if (!r || r.pending) return false;
      r.pending = event;
      return true;
    });
  }
  async updateRetryState(record: ExternalFileWatchRecord, now: number): Promise<boolean> {
    return this.change(rows => {
      const r = rows.find(r => r.generation === record.generation && r.workerThreadId === record.workerThreadId);
      if (!r || !r.pending || r.attempts !== record.attempts) return false;
      r.nextRetryAtMs = now + [5000, 15000, 30000, 60000][Math.min(3, r.attempts)]!;
      r.attempts++; r.lastError = "回信尚未确认，稍后重试。"; // never serialize RPC errors or credentials
      return true;
    });
  }
}

function jsonEvent(bytes: Buffer, label: string): Event | null {
  let obj: unknown;
  try { obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return null; }
  if (!plain(obj)) return null;
  const verdict = obj.verdict === "PASS" || obj.verdict === "BLOCK" ? obj.verdict : null;
  const state = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  // A progress record can have ok=true. Only a result without a status can use that shorthand.
  const useOk = !("status" in obj) && typeof obj.ok === "boolean";
  const status = verdict || ["completed", "done", "success", "ok", "passed", "partial"].includes(state)
    ? "completed" : ["blocked", "failed", "error", "timeout", "cancelled"].includes(state)
      ? "blocked" : useOk ? (obj.ok ? "completed" : "blocked") : null;
  if (!status) return null;
  const blockers = Array.isArray(obj.blockers) ? obj.blockers.length : integer(obj.blockers) ? Number(obj.blockers) : 0;
  const commit = obj.commit ?? obj.integrationCommit;
  const fields = [`[${label}]`, verdict ? `verdict=${verdict} blockers=${blockers}` : useOk ? `ok=${obj.ok}` : `status=${state}`];
  if (typeof commit === "string" && /^[a-f\d]{7,64}$/i.test(commit)) fields.push("commit=" + commit);
  fields.push("summary=" + (preview(obj.summary, 360) || "（未提供）"));
  return { status, summary: fields.join(" "), ...(verdict ? { verdict } : {}) };
}

export class ExternalArtifactWatcher {
  private readonly stable = new Map<string, string>();
  private epoch = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy: Promise<void> | undefined;
  constructor(private readonly options: {
    store: ExternalWatchStore;
    deliverReport: (report: ExternalWatchReport) => Promise<unknown>;
    onCleanupEgoSpace?: (spaceId: number, record: ExternalFileWatchRecord) => Promise<void>;
    pollIntervalMs?: number;
    now?: () => number;
  }) {}
  start(): void {
    if (this.timer) return;
    const tick = () => { void this.pollOnce().catch(() => { /* retain state on disk/lock failure */ }); };
    this.timer = setInterval(tick, this.options.pollIntervalMs ?? 5000);
    this.timer.unref();
    tick();
  }
  async stop(): Promise<void> {
    this.epoch++;
    clearInterval(this.timer); this.timer = undefined;
    try { await this.busy; } finally { this.stable.clear(); }
  }
  pollOnce(): Promise<void> {
    if (!this.busy) this.busy = this.poll(this.epoch).finally(() => { this.busy = undefined; });
    return this.busy;
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private async detect(r: ExternalFileWatchRecord): Promise<Event | null> {
    const snap = await snapshot(r.watchFile, MAX_FILE).catch(() => null);
    if (!snap || !snap.bytes.length || (!r.acceptExisting && r.baseline?.size === snap.bytes.length &&
        r.baseline.sha256 === hash(snap.bytes))) {
      this.stable.delete(r.generation); return null;
    }
    if (r.expect === "json") return jsonEvent(snap.bytes, r.label);
    const mark = snap.bytes.length + ":" + snap.mtimeMs + ":" + hash(snap.bytes);
    const previous = this.stable.get(r.generation);
    this.stable.set(r.generation, mark);
    if (previous !== mark) return null;
    let excerpt: string;
    try { excerpt = preview(new TextDecoder("utf-8", { fatal: true }).decode(snap.bytes), 200); }
    catch { excerpt = "（二进制文件）"; }
    return { status: "completed", summary: `[${r.label}] ${excerpt || "文件已稳定落盘。"}` };
  }
  private async poll(epoch: number): Promise<void> {
    const rows = await this.options.store.list();
    const active = new Set(rows.map(r => r.generation));
    for (const key of this.stable.keys()) if (!active.has(key)) this.stable.delete(key);
    for (const r of rows) {
      if (epoch !== this.epoch) return;
      if (r.nextRetryAtMs > this.now()) continue;
      let event = r.pending;
      if (!event) {
        event = await this.detect(r) ?? undefined;
        if (!event && this.now() >= r.registeredAtMs + r.timeoutSec * 1000) {
          event = { status: "blocked", summary: `[${r.label}] 文件监控超时（${r.timeoutSec} 秒），未收到可确认的终态产物。` };
        }
        if (!event || !await this.options.store.stageEvent(r, event)) continue;
      }
      // Re-read before dispatch: an earlier slow RPC may have allowed cancellation
      // or re-registration. Already in-flight RPCs cannot be recalled.
      if (!(await this.options.store.list()).some(row => row.generation === r.generation && row.attempts === r.attempts)) continue;
      if (epoch !== this.epoch) return;
      // Persist before the RPC. A crash after acknowledgement but before removal
      // replays exactly the same payload/dedupeKey, never a later timeout instead.
      try {
        const res = await this.options.deliverReport({ status: event.status, summary: event.summary, workerThreadId: r.workerThreadId,
          ...(r.botThreadId ? { botThreadId: r.botThreadId } : {}), ...(r.taskId ? { taskId: r.taskId } : {}),
          artifacts: [r.watchFile, ...(r.webAgentUrl ? [r.webAgentUrl] : [])], dedupeKey: "watch:" + r.generation });
        if (res === null || res === false || (plain(res) && res.duplicate !== true && (res.accepted === false || res.ok === false || res.delivered === false))) {
          throw Error("未确认投递。");
        }
      } catch {
        await this.options.store.updateRetryState(r, this.now()); continue;
      }
      const removed = await this.options.store.remove(r.workerThreadId, r.generation);
      const close = this.options.onCleanupEgoSpace;
      const id = r.cleanupEgoSpaceId;
      if (removed && close && id !== undefined && event.status === "completed" &&
          !(event.verdict === "BLOCK" && r.keepSpaceOnBlock !== false)) {
        // Remove first; cleanup is never a reason to retry delivery or delay the next report.
        void Promise.resolve().then(() => close(id, r)).catch(() => {});
      }
      this.stable.delete(r.generation);
    }
  }
}
