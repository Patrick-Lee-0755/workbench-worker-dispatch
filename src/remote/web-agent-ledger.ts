import { randomUUID } from "node:crypto";
import { constants as F } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateSpaceId, validateWebAgentUrl, type WebAgentTarget } from "./web-agent-gateway.js";

export interface WebAgentSessionRecord {
  id: string;
  target: WebAgentTarget;
  url: string;
  spaceId?: number;
  taskId?: string;
  taskSeq?: number;
  label?: string;
  title?: string;
  mode?: "task" | "chat";
  model?: string;
  workspace?: string;
  watchFile?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebAgentSessionUpsertInput {
  target: WebAgentTarget;
  url: string;
  spaceId?: number;
  taskId?: string;
  taskSeq?: number;
  label?: string;
  title?: string;
  mode?: "task" | "chat";
  model?: string;
  workspace?: string;
  watchFile?: string;
}

interface LedgerPayload {
  version: 1;
  nextId: number;
  sessions: WebAgentSessionRecord[];
}

const MAX_SESSIONS = 200;
const MAX_LEDGER_BYTES = 512 * 1024;
const MAX_META_CHARS = 120;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const CONTROL_GLOBAL_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;
const TASK_ID_RE = /^item-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_RE = /^wa-[1-9]\d*$/i;
const SEQ_RE = /^#?([1-9]\d{0,6})$/;
const noLinks = process.platform === "darwin" ? 0x20000000 : F.O_NOFOLLOW;

function physicalSpelling(p: string): string {
  return process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(p) ? "/private" + p : p;
}

function cleanMeta(value: unknown, max = MAX_META_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(CONTROL_GLOBAL_RE, " ").replace(/\s+/gu, " ").trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, max).join("");
}

function isLedgerPayload(raw: unknown): raw is LedgerPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return rec.version === 1
    && Number.isSafeInteger(rec.nextId) && (rec.nextId as number) >= 1
    && Array.isArray(rec.sessions) && rec.sessions.length <= MAX_SESSIONS;
}

async function assertSafeParent(p: string): Promise<void> {
  let parent = dirname(p);
  for (;;) {
    try {
      if (await realpath(parent) !== parent) throw Error("会话台账目录不能包含符号链接。");
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" || dirname(parent) === parent) throw err;
      const st = await lstat(parent).catch((e: unknown) => {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
        return null;
      });
      if (st?.isSymbolicLink()) throw Error("会话台账目录不能包含符号链接。");
      parent = dirname(parent);
    }
  }
}

export class WebAgentSessionLedger {
  readonly directory: string;
  readonly file: string;

  constructor(stateDir = join(homedir(), "Library", "Application Support", "Codex Task Deck Remote")) {
    this.directory = join(physicalSpelling(resolve(stateDir)), "WebAgentSessions");
    this.file = join(this.directory, "sessions.json");
  }

  private async readPayload(): Promise<LedgerPayload> {
    try {
      await assertSafeParent(this.file);
      const before = await lstat(this.file);
      if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_LEDGER_BYTES) {
        throw Error("会话台账文件不安全或超限。");
      }
      const fd = await open(this.file, F.O_RDONLY | F.O_NONBLOCK | noLinks);
      try {
        const st = await fd.stat();
        if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.size > MAX_LEDGER_BYTES) {
          throw Error("会话台账文件已变化。");
        }
        const bytes = await fd.readFile("utf8");
        const parsed = JSON.parse(bytes) as unknown;
        if (!isLedgerPayload(parsed)) throw Error("会话台账格式无效。");
        return parsed;
      } finally {
        await fd.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { version: 1, nextId: 1, sessions: [] };
      }
      throw err;
    }
  }

  async list(options: { target?: WebAgentTarget; query?: string; limit?: number } = {}): Promise<WebAgentSessionRecord[]> {
    const payload = await this.readPayload();
    const term = options.query?.trim().toLowerCase() ?? "";
    const limit = Math.max(1, Math.min(MAX_SESSIONS, options.limit ?? 50));
    const filtered = payload.sessions
      .filter((row) => {
        if (options.target && row.target !== options.target) return false;
        if (!term) return true;
        return [
          row.id,
          row.label,
          row.title,
          row.taskId,
          row.taskSeq !== undefined ? `#${row.taskSeq}` : undefined,
          row.url,
        ].some((field) => field && field.toLowerCase().includes(term));
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return filtered.slice(0, limit);
  }

  async record(input: WebAgentSessionUpsertInput): Promise<WebAgentSessionRecord> {
    const url = validateWebAgentUrl(input.url, input.target);
    const spaceId = input.spaceId !== undefined ? validateSpaceId(input.spaceId) : undefined;
    const label = cleanMeta(input.label, 64);
    const title = cleanMeta(input.title, MAX_META_CHARS);
    const taskId = typeof input.taskId === "string" && TASK_ID_RE.test(input.taskId.trim())
      ? input.taskId.trim().toLowerCase()
      : undefined;
    const taskSeq = Number.isSafeInteger(input.taskSeq) && (input.taskSeq as number) > 0
      ? (input.taskSeq as number)
      : undefined;
    const workspace = cleanMeta(input.workspace, 80);
    const watchFile = typeof input.watchFile === "string" && input.watchFile.trim() && !CONTROL_RE.test(input.watchFile)
      ? input.watchFile.trim().slice(0, 400)
      : undefined;
    const now = new Date().toISOString();

    await assertSafeParent(this.file);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const dirHandle = await open(this.directory, F.O_RDONLY | F.O_DIRECTORY | noLinks);
    try { await dirHandle.chmod(0o700); } finally { await dirHandle.close(); }

    const lockPath = join(this.directory, "ledger.lock");
    const release = await this.acquireLock(lockPath);
    try {
      const payload = await this.readPayload();
      const idx = payload.sessions.findIndex((row) => row.target === input.target && row.url === url);
      let saved: WebAgentSessionRecord;
      if (idx >= 0) {
        const existing = payload.sessions[idx]!;
        saved = {
          ...existing,
          ...(spaceId !== undefined ? { spaceId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...(taskSeq !== undefined ? { taskSeq } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(watchFile !== undefined ? { watchFile } : {}),
          updatedAt: now,
        };
        payload.sessions[idx] = saved;
      } else {
        saved = {
          id: `wa-${payload.nextId++}`,
          target: input.target,
          url,
          ...(spaceId !== undefined ? { spaceId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...(taskSeq !== undefined ? { taskSeq } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(watchFile !== undefined ? { watchFile } : {}),
          createdAt: now,
          updatedAt: now,
        };
        payload.sessions.push(saved);
      }

      if (payload.sessions.length > MAX_SESSIONS) {
        payload.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        payload.sessions = payload.sessions.slice(0, MAX_SESSIONS);
      }

      const tmp = join(this.directory, `.ledger-${randomUUID()}.tmp`);
      const handle = await open(tmp, F.O_WRONLY | F.O_CREAT | F.O_EXCL | noLinks, 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(payload, null, 2) + "\n");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(tmp, this.file);
        const syncDir = await open(this.directory, F.O_RDONLY | F.O_DIRECTORY | noLinks);
        try { await syncDir.sync(); } finally { await syncDir.close(); }
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
      return saved;
    } finally {
      await release();
    }
  }

  async resolve(input: { ref?: string; title?: string; target?: WebAgentTarget }): Promise<WebAgentSessionRecord> {
    const payload = await this.readPayload();
    const pool = optionsFilter(payload.sessions, input.target);
    const formatCandidates = (rows: WebAgentSessionRecord[]) =>
      rows.slice(0, 5).map((r) => `${r.id}(${r.target}${r.taskSeq ? ` #${r.taskSeq}` : ""}${r.title ? ` ${r.title}` : ""})`).join("，");

    if (input.ref !== undefined) {
      const ref = input.ref.trim();
      if (!ref) throw Error("--resume 不能为空。");
      let matches: WebAgentSessionRecord[] = [];
      if (SESSION_ID_RE.test(ref)) {
        matches = pool.filter((r) => r.id.toLowerCase() === ref.toLowerCase());
      } else if (TASK_ID_RE.test(ref)) {
        matches = pool.filter((r) => r.taskId?.toLowerCase() === ref.toLowerCase());
      } else if (SEQ_RE.test(ref)) {
        const seq = Number(SEQ_RE.exec(ref)![1]);
        matches = pool.filter((r) => r.taskSeq === seq);
      }
      if (!matches.length) {
        matches = pool.filter((r) => r.label?.toLowerCase() === ref.toLowerCase());
      }
      if (matches.length === 1) return matches[0]!;
      if (matches.length === 0) throw Error(`未在会话台账中找到匹配的记录：${ref}`);
      throw Error(`命中多条会话记录（请改用精确内部编号 wa-*）：${formatCandidates(matches)}`);
    }

    if (input.title !== undefined) {
      const query = input.title.trim().toLowerCase();
      if (!query) throw Error("--resume-title 不能为空。");
      const exact = pool.filter((r) => r.title?.trim().toLowerCase() === query);
      if (exact.length === 1) return exact[0]!;
      if (exact.length > 1) throw Error(`存在多个同名标题会话（请改用 --resume wa-*）：${formatCandidates(exact)}`);
      const partial = pool.filter((r) => r.title?.toLowerCase().includes(query));
      if (partial.length === 1) return partial[0]!;
      if (partial.length === 0) throw Error(`未在会话台账中找到标题包含「${input.title.trim()}」的会话。`);
      throw Error(`标题关键词命中多条会话（请改用更精确标题或 --resume wa-*）：${formatCandidates(partial)}`);
    }

    throw Error("缺少 --resume 或 --resume-title。");
  }

  private async acquireLock(lockPath: string): Promise<() => Promise<void>> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        if (process.platform === "darwin") {
          const fd = await open(lockPath, F.O_RDWR | F.O_CREAT | F.O_NONBLOCK | noLinks | 0x20, 0o600);
          return () => fd.close();
        }
        return async () => {};
      } catch (err) {
        const c = (err as NodeJS.ErrnoException)?.code;
        if ((c !== "EAGAIN" && c !== "EWOULDBLOCK") || Date.now() >= deadline) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
}

function optionsFilter(sessions: WebAgentSessionRecord[], target?: WebAgentTarget): WebAgentSessionRecord[] {
  return target ? sessions.filter((s) => s.target === target) : sessions;
}
