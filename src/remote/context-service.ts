import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, opendir, readFile, realpath, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { probeDirectoryReadable } from "../server/fs-guard.js";
import { readLocalProjects, readRegisteredProjects } from "../server/workspace-catalog.js";
import { isBlockedContextSegment, isRecord, isSafeContextRelativePath } from "./protocol.js";
import { readDevelopmentProjects, type ProjectFolder } from "./development-projects.js";
import type { ContextCatalog, ContextContent, ContextEntry, ContextResult, ContextSearch, ContextSource, GitFreshness } from "./context-types.js";

const execFileAsync = promisify(execFile);

interface ProjectSource { id: string; projectId?: string; name: string; root: string; include: string[]; includeAll?: boolean }
export interface ContextConfig { projectSources?: ProjectSource[]; nasRoots?: Array<{ name: string; path: string }>; lark?: boolean; wechat?: boolean; wechatCli?: string; hostLauncher?: string }
type Runner = (command: string, args: string[]) => Promise<string>;
type Reference = {
  clientId: string;
  expires: number;
  result: ContextResult;
  text?: string;
  file?: string;
  root?: string;
  doc?: string;
  upstreamTruncated?: boolean;
  project?: string;
  projectId?: string;
  projectName?: string;
  includeAll?: boolean;
};
type WechatRows = { entries: Array<{ title: string; text: string; time: string | null; truncated: boolean }>; partial: boolean };
const MAX_CONTENT = 32_000;
const MIN_READ_CHARS = 100;
const MAX_READ_OFFSET = 2_000_000;
const READ_PROJECT_FILE_BYTES = 512 * 1024;
const REGISTERED_PROJECTS_CACHE_TTL_MS = 5_000;
const MAX_CONCURRENT_READS = 8;
const GIT_FRESHNESS_TTL_MS = 10_000;
const GIT_FRESHNESS_TIMEOUT_MS = 2_000;
const credentialDocument = "TI8adMNrWoSAR4xHEVxcHqGLn0f";

const SENSITIVE_LINE_ASSIGNMENT =
  /(?:(?:password|passwd|secret|token|api[_ -]?key|private[_ -]?key|access[_ -]?key|client[_ -]?secret|authorization|credential|cookie|session|(?<![A-Za-z0-9])auth(?![A-Za-z0-9]))[A-Za-z0-9_.-]{0,64}|(?:密码|口令|密钥))["']?\s*[:=：]/iu;

const PEM_BEGIN_STICKY = /-----BEGIN [A-Z0-9 _-]{0,40}PRIVATE KEY(?:\s+BLOCK)?-----/uy;
const PEM_END_STICKY = /-----END [A-Z0-9 _-]{0,40}PRIVATE KEY(?:\s+BLOCK)?-----/uy;

function redactPrivateKeyBlocks(text: string): string {
  if (!text.includes("-----BEGIN ")) return text;
  let cursor = 0;
  let result = "";
  while (cursor < text.length) {
    const beginIdx = text.indexOf("-----BEGIN ", cursor);
    if (beginIdx === -1) {
      result += text.slice(cursor);
      break;
    }
    PEM_BEGIN_STICKY.lastIndex = beginIdx;
    const beginMatch = PEM_BEGIN_STICKY.exec(text);
    if (!beginMatch) {
      result += text.slice(cursor, beginIdx + "-----BEGIN ".length);
      cursor = beginIdx + "-----BEGIN ".length;
      continue;
    }
    result += text.slice(cursor, beginIdx);
    let searchFrom = beginIdx + beginMatch[0].length;
    let endFinish = -1;
    while (searchFrom < text.length) {
      const endIdx = text.indexOf("-----END ", searchFrom);
      if (endIdx === -1) break;
      PEM_END_STICKY.lastIndex = endIdx;
      const endMatch = PEM_END_STICKY.exec(text);
      if (endMatch) {
        endFinish = endIdx + endMatch[0].length;
        break;
      }
      searchFrom = endIdx + "-----END ".length;
    }
    result += "[已隐藏私钥]";
    if (endFinish === -1) break;
    cursor = endFinish;
  }
  return result;
}

export function redactContext(text: string): string {
  const withoutKeys = redactPrivateKeyBlocks(text);
  return withoutKeys
    .replace(/[^\r\n]+/gu, (line) => (SENSITIVE_LINE_ASSIGNMENT.test(line) ? "[已隐藏敏感字段]" : line))
    .replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}/giu, "Bearer [已隐藏]")
    .replace(/\btd_bot_[A-Za-z0-9_-]{8,}/gu, "[已隐藏令牌]")
    .replace(/\bxox[abpors]-[A-Za-z0-9-]{10,}/gu, "[已隐藏密钥]")
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/gu, "[已隐藏密钥]")
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/gu, "[已隐藏密钥]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[已隐藏JWT]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/gu, "[已隐藏密钥]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/gu, "[已隐藏密钥]")
    .replace(/\bnpm_[A-Za-z0-9]{36}\b/gu, "[已隐藏密钥]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[已隐藏密钥]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/gu, "[已隐藏密钥]")
    .replace(/([a-z][a-z0-9+.-]{0,15}:\/\/[^\s:/@'"]{0,128}:)[^\s@'"]{1,256}@/giu, "$1[已隐藏]@")
    .replace(/([?&](?:token|key|secret|password|auth|signature)=)[^&\s)'"]{1,512}/giu, "$1[已隐藏]");
}

/** Fixed read commands only. Stderr is never returned: it may contain auth material. */
const contextChildren = new Set<number>();
process.once("exit", () => {
  for (const pid of contextChildren) try { process.kill(-pid, "SIGKILL"); } catch { /* Already exited. */ }
});
export const runContextCommand: Runner = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LARK_CLI_NO_PROXY: "1", LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" } });
  if (child.pid) contextChildren.add(child.pid);
  const parts: Buffer[] = []; let bytes = 0, stopped = false;
  const fail = () => {
    if (stopped) return; stopped = true; clearTimeout(timer);
    if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    reject(Error("来源查询失败或超时，请在来源设备核对登录和只读权限。"));
  };
  const timer = setTimeout(fail, 18_000);
  child.stdout.on("data", (data: Buffer) => { bytes += data.length; if (bytes > 1024 * 1024) fail(); else parts.push(data); });
  child.on("error", fail);
  child.on("close", code => { if (child.pid) contextChildren.delete(child.pid); if (stopped) return; if (code !== 0) { fail(); return; } stopped = true; clearTimeout(timer); resolve(Buffer.concat(parts).toString("utf8")); });
});

/** Incremental BFS of names only. At most one directory handle per source and no
 * repeated prefix scan on each query. Bounds keep large NAS shares responsive. */
class NasNameIndex {
  private indexed: string[] = [];
  private pending: Promise<void> | null = null;
  private finished = false;
  private walker: AsyncGenerator<string | null>;
  constructor(private readonly root: string) { this.walker = this.walk(); }
  private async *walk(): AsyncGenerator<string | null> {
    const queue = [this.root];
    while (queue.length) {
      const current = queue.shift()!;
      try {
        if (await realpath(current) !== current || (await lstat(current)).isSymbolicLink()) continue;
        const dir = await opendir(current);
        for await (const entry of dir) {
          yield null; // Budget directory and skipped entries too, not just matching files.
          if (isBlockedContextSegment(entry.name) || ["node_modules", "__pycache__", "$RECYCLE.BIN"].includes(entry.name) || entry.isSymbolicLink()) continue;
          const file = path.join(current, entry.name);
          if (entry.isDirectory()) { if (queue.length < 3000) queue.push(file); else this.inaccessible = true; }
          else if (entry.isFile()) yield file;
        }
      } catch { /* An inaccessible subtree makes completeness unknown. */ this.inaccessible = true; }
    }
  }
  private inaccessible = false;
  async search(query: string, limit: number) {
    if (!this.pending && !this.finished && this.indexed.length < 30_000) {
      this.pending = (async () => {
        const started = Date.now(); let count = 0;
        while (Date.now() - started < 400 && count++ < 1000 && this.indexed.length < 30_000) {
          const next = await this.walker.next();
          if (next.done) { this.finished = true; break; }
          if (next.value) this.indexed.push(next.value);
        }
      })().finally(() => { this.pending = null; });
    }
    await this.pending;
    return { files: this.indexed.filter(file => matches(path.basename(file), query)).slice(0, limit), partial: !this.finished || this.inaccessible };
  }
  async close() { await this.pending; await this.walker.return(undefined); }
}

const projectText = /(?:\.(?:md|markdown|txt|py|rs|go|[cm]?jsx?|tsx?|css|scss|less|html|sh|bash|zsh|sql|json|yaml|yml|toml|swift|kt|kts|java|rb|php|c|cc|cpp|h|hpp|cs|vue|svelte|astro|graphql|gql|proto|csv|diff|patch|xml|ini|conf)$|(?:^|[\/])(?:package\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod|Makefile|Dockerfile|Procfile)$)/iu;
const projectSkip = new Set(["node_modules", "__pycache__", "dist", "build", "out", "data", "logs", "public/assets", "vendor", "coverage", "target", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock"]);
const safeRelative = (value: string) => isSafeContextRelativePath(value) && value !== "public/assets" && !value.startsWith("public/assets/") &&
  value.split("/").every(part => !projectSkip.has(part));

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function isAllowedProjectRootPath(candidate: string, homes: readonly string[]): boolean {
  const normalized = path.resolve(candidate);
  if (normalized === path.parse(normalized).root) return false;
  if (normalized.split(path.sep).some(part => part.startsWith("."))) return false;
  if (["/Users", "/home", "/tmp", "/private", "/private/tmp", "/var", "/private/var", "/opt", "/usr", "/Applications", "/bin", "/sbin"].includes(normalized)) return false;
  for (const sysDir of ["/etc", "/private/etc", "/System", "/Library"]) {
    if (normalized === sysDir || normalized.startsWith(sysDir + path.sep)) return false;
  }
  if (normalized === "/Volumes" || normalized.startsWith("/Volumes/")) {
    const rest = normalized.slice("/Volumes".length).split("/").filter(Boolean);
    if (rest.length <= 1) return false;
  }
  for (const rawHome of homes) {
    const home = path.resolve(rawHome);
    if (normalized === home || home.startsWith(normalized + path.sep)) return false;
    const lib = path.join(home, "Library");
    if (normalized === lib || normalized.startsWith(lib + path.sep)) return false;
    for (const rootFolder of ["Documents", "Desktop", "Downloads"]) {
      if (normalized === path.join(home, rootFolder)) return false;
    }
  }
  return true;
}

function sourceIdForProject(projectId: string): string {
  if (/^[a-zA-Z0-9_-]{1,52}$/u.test(projectId)) {
    return projectId.startsWith("project-") ? projectId : `proj-${projectId}`;
  }
  return `proj-${createHash("sha256").update(projectId).digest("hex").slice(0, 24)}`;
}

function projectSources(config: ContextConfig): ProjectSource[] {
  const configured = Array.isArray(config.projectSources) ? config.projectSources : [];
  return configured.filter(p => p && /^project-[a-z0-9-]{1,42}$/u.test(p.id) && typeof p.name === "string" &&
    typeof p.root === "string" && path.isAbsolute(p.root) && p.root !== path.parse(p.root).root &&
    Array.isArray(p.include) && p.include.length <= 64 && p.include.every(f => typeof f === "string" && safeRelative(f))).slice(0, 20);
}

async function projectFile(root: string, relative: string, maxBytes = 160_000) {
  if (!safeRelative(relative) || !projectText.test(relative)) throw Error("文件不在登记范围。");
  const target = path.join(root, relative);
  const preStat = await lstat(target);
  if (preStat.isSymbolicLink() || !preStat.isFile()) throw Error("文件不在登记范围。");
  const resolved = await realpath(target);
  if (resolved !== target) throw Error("文件路径已改变。");
  const relCheck = path.relative(root, resolved);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) throw Error("文件不在登记范围。");
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const status = await handle.stat();
    if (!status.isFile() || status.nlink !== 1) throw Error("文件不可读。");
    const bytes = Buffer.alloc(Math.min(status.size, maxBytes));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const current = await lstat(target);
    if (current.isSymbolicLink() || await realpath(target) !== target || current.dev !== status.dev || current.ino !== status.ino ||
      current.size !== status.size || current.mtimeMs !== status.mtimeMs) throw Error("文件正在更新，请重新检索。");
    const truncated = bytesRead < status.size;
    const text = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes.subarray(0, bytesRead), { stream: truncated });
    if (text.includes("\0")) throw Error("文件不是受支持的文本。");
    return { text: redactContext(text), truncated, updatedAt: status.mtime.toISOString(), bytes: bytesRead };
  } finally { await handle.close(); }
}

function paginateContent(
  text: string,
  offset = 0,
  maxChars = MAX_CONTENT,
  upstreamTruncated = false,
): { text: string; offset: number; totalChars: number; truncated: boolean; sourceTruncated: boolean; nextOffset: number | null } {
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_READ_OFFSET) throw Error("分页偏移量无效。");
  if (!Number.isInteger(maxChars) || maxChars < MIN_READ_CHARS || maxChars > MAX_CONTENT) throw Error("读取长度限制无效。");
  const totalChars = text.length;
  let safeOffset = Math.min(offset, totalChars);
  if (safeOffset > 0 && safeOffset < totalChars && isLowSurrogate(text.charCodeAt(safeOffset))) {
    safeOffset += 1;
  }
  let end = Math.min(totalChars, safeOffset + maxChars);
  if (end < totalChars && end > safeOffset && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  const slice = text.slice(safeOffset, end);
  const hasMore = end < totalChars;
  return {
    text: slice,
    offset: safeOffset,
    totalChars,
    truncated: upstreamTruncated || hasMore,
    sourceTruncated: upstreamTruncated,
    nextOffset: hasMore ? end : null,
  };
}

function pickSnippet(text: string, query: string): string {
  const lines = text.split(/\r?\n/u);
  const exactLine = lines.find(line => matches(line, query));
  if (exactLine) return exactLine.trim();
  const tokens = query.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean);
  const tokenLine = tokens.length ? lines.find(line => {
    const normalized = line.normalize("NFKC").toLowerCase();
    return tokens.some(t => normalized.includes(t));
  }) : undefined;
  return tokenLine?.trim() || "项目文件 · 文件名或正文匹配";
}

async function searchProject(source: ProjectSource, query: string, limit: number, deadline = Date.now() + 2500) {
  const rootInfo = await lstat(source.root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw Error("项目目录暂不可用。");
  const root = await realpath(source.root);
  if (root !== source.root) throw Error("项目目录暂不可用。");
  const queue: string[] = [];
  if (source.includeAll) {
    for await (const entry of await opendir(root)) {
      if (entry.isSymbolicLink()) continue;
      if (!safeRelative(entry.name)) continue;
      if (entry.isDirectory() || (entry.isFile() && projectText.test(entry.name))) {
        queue.push(entry.name);
      }
    }
  } else {
    queue.push(...new Set(source.include));
  }
  const seen = new Set<string>();
  const hits: Array<{ relative: string; snippet: string; updatedAt: string; score: number }> = [];
  let partial = false, bytes = 0, scanned = 0;
  for (let index = 0; index < queue.length; index++) {
    if (scanned >= 1000 || bytes >= 16 * 1024 * 1024 || Date.now() > deadline) { partial = true; break; }
    const relative = queue[index]!;
    if (seen.has(relative) || !safeRelative(relative)) continue;
    seen.add(relative);
    scanned++;
    const target = path.join(root, relative);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory() && await realpath(target) === target) {
        for await (const entry of await opendir(target)) {
          if (queue.length >= 2000 || Date.now() > deadline) { partial = true; break; }
          if (entry.isSymbolicLink()) continue;
          const child = `${relative}/${entry.name}`;
          if (safeRelative(child) && (entry.isDirectory() || (entry.isFile() && projectText.test(child)))) queue.push(child);
        }
      } else if (info.isFile() && projectText.test(relative)) {
        const file = await projectFile(root, relative);
        partial ||= file.truncated;
        bytes += file.bytes;
        if (!matches(`${relative}\n${file.text}`, query)) continue;
        const snippet = pickSnippet(file.text, query);
        hits.push({ relative, snippet, updatedAt: file.updatedAt, score: matches(relative, query) ? 2 : 1 });
      }
    } catch { partial = true; }
  }
  hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.relative.localeCompare(b.relative));
  return { hits: hits.slice(0, limit), partial, root };
}

function rows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const k of ["items", "messages", "results", "data", "docs_entities"]) {
    if (Array.isArray(value[k])) return (value[k] as unknown[]).filter(isRecord);
    if (isRecord(value[k])) { const nested = rows(value[k]); if (nested.length) return nested; }
  }
  return [];
}
const string = (v: unknown): string => typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
const visible = (v: unknown, max = 200) => redactContext(string(v).replace(/<[^>]*>/gu, "")).slice(0, max);
const entryKindName = (kind: ContextEntry["kind"]) => ({ project: "项目", "work-project": "开发项目", device: "设备", credential: "凭据入口", software: "软件", service: "服务" })[kind];
const profileIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const matches = (text: string, query: string) => query.normalize("NFKC").toLowerCase().split(/\s+/u).every(t => text.normalize("NFKC").toLowerCase().includes(t));

function normalizeWechat(raw: unknown): WechatRows {
  const invalid = () => Error("微信查询返回格式未识别，请在来源设备核对CLI版本。");
  if (isRecord(raw) && (raw.ok === false || raw.error || (raw.code !== undefined && raw.code !== 0))) throw Error("微信查询未成功，请在来源设备核对现有配置。");
  let partial = false;
  function collection(value: unknown): unknown[] | null {
    if (Array.isArray(value)) return value;
    if (!isRecord(value)) return null;
    const failures = value.failures;
    partial ||= Array.isArray(failures) ? failures.length > 0 : isRecord(failures) ? Object.keys(failures).length > 0 : Boolean(failures);
    for (const key of ["items", "messages", "results", "data"]) {
      if (value[key] === undefined) continue;
      const found = collection(value[key]);
      if (found) return found;
    }
    return null;
  }
  const found = collection(raw);
  if (!found || (isRecord(raw) && raw.count !== undefined && (!Number.isInteger(raw.count) || Number(raw.count) < 0 || (Number(raw.count) > 0 && !found.length)))) throw invalid();
  const entries = found.map(row => {
    if (typeof row === "string") {
      const match = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\] \[([^\r\n]+?)\] ([\s\S]+)$/u.exec(row);
      if (!match) throw invalid();
      // The upstream string schema supplies only a 300-character body preview.
      // An ending ellipsis is conservatively retained as incomplete, never expanded.
      return { title: match[2]!, text: redactContext(match[3]!), time: match[1]!, truncated: match[3]!.endsWith("...") };
    }
    if (!isRecord(row)) throw invalid();
    const text = row.content ?? row.text ?? row.message;
    if (typeof text !== "string") throw invalid();
    return { title: string(row.chat_name ?? row.session_name ?? row.sender_name ?? row.talker) || "微信消息", text: redactContext(text), time: string(row.time ?? row.create_time ?? row.timestamp) || null, truncated: row.truncated === true || text.endsWith("...") };
  });
  return { entries, partial };
}

export class LocalContextService {
  private refs = new Map<string, Reference>();
  private verified = new Map<string, number>();
  private catalogCache: { expires: number; value: ContextCatalog } | null = null;
  private catalogPending: Promise<ContextCatalog> | null = null;
  private pendingSearches = new Map<string, Promise<ContextSearch>>();
  private wechatPending: { key: string; request: Promise<WechatRows> } | null = null;
  private active = 0;
  private activeReads = 0;
  private nasIndexes = new Map<string, { index: NasNameIndex; expires: number }>();
  private gitCache = new Map<string, { expires: number; value: GitFreshness }>();
  private gitPending = new Map<string, Promise<GitFreshness>>();
  private registeredProjectsCache: { expires: number; items: Array<{ source: ProjectSource; available: boolean }> } | null = null;
  private registeredProjectsPending: Promise<Array<{ source: ProjectSource; available: boolean }>> | null = null;
  constructor(private readonly options: {
    home?: string; config?: ContextConfig; run?: Runner; projects?: () => Promise<ProjectFolder[]>;
    tools?: { lark?: string; wechat?: string }; now?: () => number;
    mode?: "personal" | "projects";
    gitFreshness?: (root: string) => Promise<GitFreshness>;
    gitExec?: (args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
  } = {}) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  private get home() { return this.options.home ?? homedir(); }
  private async execGit(args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }): Promise<{ stdout: string }> {
    if (this.options.gitExec) {
      return await this.options.gitExec(args, options);
    }
    return await execFileAsync("git", args, { ...options, killSignal: "SIGKILL" });
  }
  private async readGitFreshness(root: string, timeoutMs = GIT_FRESHNESS_TIMEOUT_MS): Promise<GitFreshness> {
    if (this.options.gitFreshness) {
      return await this.options.gitFreshness(root).catch(() => ({}));
    }
    const cached = this.gitCache.get(root);
    if (cached && cached.expires > this.now()) return cached.value;
    const existing = this.gitPending.get(root);
    if (existing) return existing;
    const effectiveTimeoutMs = Math.max(250, Math.min(GIT_FRESHNESS_TIMEOUT_MS, timeoutMs));
    const budgetDeadline = Date.now() + effectiveTimeoutMs;
    const fallbackReserveMs = effectiveTimeoutMs >= 600 ? Math.min(400, Math.floor(effectiveTimeoutMs * 0.25)) : 0;
    const statusTimeoutMs = Math.max(200, effectiveTimeoutMs - fallbackReserveMs);
    const promise = (async (): Promise<GitFreshness> => {
      const env = sanitizedGitEnv();
      try {
        const { stdout } = await this.execGit(
          [
            "-C",
            root,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "--ignore-submodules=all",
          ],
          { timeout: statusTimeoutMs, maxBuffer: 512 * 1024, env },
        );
        let branch: string | undefined;
        let commitSha: string | undefined;
        let dirty = false;
        for (const line of stdout.split(/\r?\n/u)) {
          if (!line) continue;
          if (line.startsWith("# branch.head ")) {
            const head = line.slice("# branch.head ".length).trim();
            if (head) branch = head === "(detached)" ? "HEAD" : head;
          } else if (line.startsWith("# branch.oid ")) {
            const oid = line.slice("# branch.oid ".length).trim();
            if (/^[0-9a-f]{7,64}$/iu.test(oid)) commitSha = oid;
          } else if (!line.startsWith("#")) {
            dirty = true;
          }
        }
        const value: GitFreshness = {
          ...(branch ? { branch } : {}),
          ...(commitSha ? { commitSha } : {}),
          ...(branch || commitSha ? { dirty } : {}),
        };
        this.cacheGitFreshness(root, value);
        return value;
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (e.killed || e.signal || e.code === "ETIMEDOUT") {
          const remainingBudgetMs = budgetDeadline - Date.now();
          if (remainingBudgetMs < 100) {
            return {};
          }
          const fallbackTimeout = Math.min(800, remainingBudgetMs);
          try {
            const [headRes, shaRes] = await Promise.all([
              this.execGit(
                ["-C", root, "-c", "core.fsmonitor=false", "--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"],
                { timeout: fallbackTimeout, maxBuffer: 64 * 1024, env },
              ),
              this.execGit(
                ["-C", root, "-c", "core.fsmonitor=false", "--no-optional-locks", "rev-parse", "HEAD"],
                { timeout: fallbackTimeout, maxBuffer: 64 * 1024, env },
              ),
            ]);
            const branch = headRes.stdout.trim();
            const oid = shaRes.stdout.trim();
            const value: GitFreshness = {
              ...(branch ? { branch } : {}),
              ...(/^[0-9a-f]{7,64}$/iu.test(oid) ? { commitSha: oid } : {}),
            };
            this.cacheGitFreshness(root, value);
            return value;
          } catch {
            return {};
          }
        }
        this.cacheGitFreshness(root, {});
        return {};
      }
    })().finally(() => {
      if (this.gitPending.get(root) === promise) this.gitPending.delete(root);
    });
    this.gitPending.set(root, promise);
    return promise;
  }
  private cacheGitFreshness(root: string, value: GitFreshness): void {
    this.gitCache.set(root, { expires: this.now() + GIT_FRESHNESS_TTL_MS, value });
    while (this.gitCache.size > 128) this.gitCache.delete(this.gitCache.keys().next().value!);
  }
  private async scanDiscoveredProjects(): Promise<Array<{ source: ProjectSource; available: boolean }>> {
    if (this.registeredProjectsCache && this.registeredProjectsCache.expires > this.now()) {
      return this.registeredProjectsCache.items;
    }
    if (this.registeredProjectsPending) return this.registeredProjectsPending;
    const pending = (async () => {
      const codexHome = (this.options.home ? undefined : process.env.CODEX_HOME) || path.join(this.home, ".codex");
      const folders = await (this.options.projects?.() ?? readLocalProjects(codexHome).then(v => v.projects)).catch(() => []);
      const projects = folders.length ? folders : await readRegisteredProjects(codexHome);
      const homeCandidates = [...new Set([
        path.resolve(this.home),
        await realpath(this.home).catch(() => path.resolve(this.home)),
        path.resolve(homedir()),
        await realpath(homedir()).catch(() => path.resolve(homedir())),
      ])];
      const seenRoots = new Set<string>();
      const items: Array<{ source: ProjectSource; available: boolean }> = [];
      for (const p of projects.slice(0, 200)) {
        if (!p.cwd || !path.isAbsolute(p.cwd) || !isAllowedProjectRootPath(p.cwd, homeCandidates)) continue;
        try {
          if (!(await probeDirectoryReadable(p.cwd, { timeoutMs: 1_500, home: this.home }))) {
            items.push({ source: { id: sourceIdForProject(p.id), projectId: p.id, name: p.name, root: p.cwd, include: [], includeAll: true }, available: false });
            continue;
          }
          const info = await lstat(p.cwd);
          if (info.isSymbolicLink() || !info.isDirectory()) continue;
          const canonical = await realpath(p.cwd);
          if (!isAllowedProjectRootPath(canonical, homeCandidates)) continue;
          const realInfo = await lstat(canonical);
          if (realInfo.isSymbolicLink() || !realInfo.isDirectory()) continue;
          if (seenRoots.has(canonical)) continue;
          seenRoots.add(canonical);
          items.push({
            source: { id: sourceIdForProject(p.id), projectId: p.id, name: p.name, root: canonical, include: [], includeAll: true },
            available: true,
          });
        } catch {
          items.push({ source: { id: sourceIdForProject(p.id), projectId: p.id, name: p.name, root: p.cwd, include: [], includeAll: true }, available: false });
        }
      }
      this.registeredProjectsCache = { expires: this.now() + REGISTERED_PROJECTS_CACHE_TTL_MS, items };
      return items;
    })().finally(() => {
      if (this.registeredProjectsPending === pending) this.registeredProjectsPending = null;
    });
    this.registeredProjectsPending = pending;
    return pending;
  }
  private async resolveRegisteredProjects(config: ContextConfig): Promise<Array<{ source: ProjectSource; available: boolean }>> {
    const out: Array<{ source: ProjectSource; available: boolean }> = [];
    const seenRoots = new Set<string>();
    for (const configured of projectSources(config)) {
      const available = await probeDirectoryReadable(configured.root, { timeoutMs: 1_500, home: this.home })
        .then(async ok => ok && !(await lstat(configured.root)).isSymbolicLink() &&
          (await realpath(configured.root)) === configured.root &&
          (await lstat(configured.root)).isDirectory())
        .catch(() => false);
      seenRoots.add(configured.root);
      out.push({ source: { ...configured, projectId: configured.id, includeAll: false }, available });
    }
    const discovered = await this.scanDiscoveredProjects();
    for (const item of discovered) {
      if (seenRoots.has(item.source.root)) continue;
      seenRoots.add(item.source.root);
      out.push(item);
    }
    return out;
  }
  private async config(): Promise<ContextConfig> {
    if (this.options.config) return this.options.config;
    try { return JSON.parse(await readFile(path.join(this.home, "Library/Application Support/Codex Task Deck Remote/Context/config.json"), "utf8")) as ContextConfig; }
    catch { return {}; }
  }
  private async tool(kind: "lark" | "wechat"): Promise<string | null> {
    const explicit = this.options.tools?.[kind] ?? (kind === "wechat" ? (await this.config()).wechatCli : undefined);
    if (explicit !== undefined && (typeof explicit !== "string" || !path.isAbsolute(explicit) || /[\x00-\x1f]/u.test(explicit))) return null;
    const name = kind === "lark" ? "lark-cli" : "wechat-cli";
    for (const file of explicit ? [explicit] : ["/opt/homebrew/bin/", "/usr/local/bin/"].map(d => d + name)) {
      if (await stat(file).then(s => s.isFile(), () => false) && await access(file, constants.X_OK).then(() => true, () => false)) {
        if (kind === "wechat" && !explicit) {
          const wrapper = await realpath(file);
          const native = path.join(path.dirname(path.dirname(wrapper)), "node_modules", `@canghe_ai/wechat-cli-${process.platform}-${process.arch}`, "bin/wechat-cli");
          if (await stat(native).then(s => s.isFile(), () => false) && await access(native, constants.X_OK).then(() => true, () => false)) return native;
        }
        return file;
      }
    }
    return null;
  }
  private async searchWechat(command: string, args: string[]): Promise<WechatRows> {
    const key = JSON.stringify([command, args]);
    if (this.wechatPending) {
      if (this.wechatPending.key === key) return this.wechatPending.request;
      throw Error("微信正在查询其他关键词，请稍后重试。");
    }
    const request = Promise.resolve().then(() => (this.options.run ?? runContextCommand)(command, args)).then(output => normalizeWechat(JSON.parse(output))).finally(() => {
      if (this.wechatPending?.request === request) this.wechatPending = null;
    });
    this.wechatPending = { key, request };
    return request;
  }
  async catalog(): Promise<ContextCatalog> {
    if (this.catalogCache && this.catalogCache.expires > this.now()) return this.catalogCache.value;
    return this.catalogPending ??= this.buildCatalog().finally(() => { this.catalogPending = null; });
  }
  private async buildCatalog(): Promise<ContextCatalog> {
    const config = await this.config();
    if (this.options.mode === "projects") {
      const resolved = await this.resolveRegisteredProjects(config);
      const sources: ContextSource[] = resolved.map(({ source, available }) => ({
        id: source.id,
        name: visible(source.name),
        kind: "project",
        status: available ? "available" : "offline",
        description: "本机已注册项目源代码与文档，按相对路径与正文只读检索。内容保留在来源设备。",
      }));
      const entries: ContextEntry[] = resolved.map(({ source }) => ({
        id: source.projectId ?? source.id,
        name: visible(source.name),
        kind: "project",
      }));
      const value: ContextCatalog = { sources, entries, fetchedAt: this.now() };
      this.catalogCache = { expires: this.now() + 30_000, value };
      return value;
    }
    const sources: ContextSource[] = [{ id: "inventory", name: "设备、项目与软件", kind: "inventory", status: "available", description: "登记目录；登记不代表设备或服务当前在线" }];
    const profiles = path.join(this.home, ".codex/server-access/profiles");
    const profileNames = (await readdir(profiles).catch(() => []))
      .filter(name => name.endsWith(".json"))
      .map(name => name.slice(0, -5))
      .filter(name => profileIdPattern.test(name))
      .slice(0, 200);
    sources.push({ id: "credentials", name: "受控凭据入口", kind: "credentials",
      status: profileNames.length ? "available" : "unconfigured",
      description: "仅提供 profile 定位和调用方式；秘密材料留在 server-access 受控凭据存储中" });
    for (const kind of ["lark", "wechat"] as const) {
      const installed = config[kind] !== false && Boolean(await this.tool(kind));
      const checkedAt = this.verified.get(kind);
      sources.push({ id: kind, name: kind === "lark" ? "飞书" : "微信", kind,
        status: !installed ? "unconfigured" : checkedAt ? "available" : "unverified",
        description: kind === "lark" ? "文档和知识库关键词检索，使用来源设备的用户身份" : "文本消息关键词检索，使用来源设备现有配置",
        ...(checkedAt ? { checkedAt } : {}) });
    }
    for (const [i, root] of (config.nasRoots ?? []).slice(0, 8).entries()) {
      sources.push({ id: `nas-${i}`, name: visible(root.name), kind: "nas", status: await lstat(root.path).then(s => s.isDirectory() && !s.isSymbolicLink() ? "available" as const : "unconfigured" as const, () => "unconfigured" as const), description: "文件名称检索；按需、有界扫描，原文仅限安全文本格式" });
    }
    for (const project of projectSources(config)) {
      const available = await realpath(project.root).then(async root => root === project.root && (await lstat(root)).isDirectory()).catch(() => false);
      sources.push({ id: project.id, name: visible(project.name), kind: "project", status: available ? "available" : "offline",
        description: "已登记文档和源代码，按名称与正文检索。内容保留在来源设备。" });
    }
    const entries: ContextEntry[] = [];
    const codexHome = (this.options.home ? undefined : process.env.CODEX_HOME) || path.join(this.home, ".codex");
    const folders = await (this.options.projects?.() ?? readLocalProjects(codexHome).then(v => v.projects)).catch(() => []);
    const projects = folders.length ? folders : await readRegisteredProjects(codexHome);
    for (const p of projects.slice(0, 200)) entries.push({ id: p.id, name: visible(p.name), kind: "project" });
    const projectRegistry = path.join(this.home, "Library/Application Support/Codex Task Deck Remote/Context/projects.json");
    const discovery = await readDevelopmentProjects(projectRegistry, projects, visible, {
      home: this.home,
      codexHome,
      sourceRoots: projectSources(config).map(project => project.root),
    });
    sources[0]!.projectDiscovery = discovery.partial ? "partial" : "ready";
    entries.push(...discovery.entries);
    for (const name of profileNames.map(profile => `${profile}.json`)) {
      // Only the registered ID: never serialize host, password, key paths, notes or credential providers.
      const profileId = name.slice(0, -5);
      entries.push({ id: `device-${profileId}`, name: visible(profileId), kind: "device" });
      entries.push({ id: `credential-${profileId}`, name: visible(profileId), kind: "credential", access: {
        profileId,
        transport: "ssh",
        entrypoint: "server_access.py",
        invocation: "probe profile-id",
        credentialProvider: "server-access profile",
        verification: "fresh identity and host-key probe required",
      } });
    }
    for (const name of (await readdir("/Applications").catch(() => [])).filter(n => n.endsWith(".app")).slice(0, 200)) entries.push({ id: `app-${name}`, name: visible(name.slice(0, -4)), kind: "software" });
    for (const s of sources.filter(s => s.status !== "unconfigured")) entries.push({ id: `service-${s.id}`, name: s.name, kind: "service" });
    const value: ContextCatalog = { sources, entries, fetchedAt: this.now() };
    this.catalogCache = { expires: this.now() + 30_000, value };
    return value;
  }
  private register(
    clientId: string,
    sourceId: string,
    title: string,
    snippet: string,
    extra: Partial<Reference> = {},
    updatedAt: string | null = null,
    meta: Partial<ContextResult> = {},
  ): ContextResult {
    for (const [id, ref] of this.refs) if (ref.expires <= this.now()) this.refs.delete(id);
    const id = randomUUID();
    const result: ContextResult = { id, sourceId, title: visible(title), snippet: visible(snippet, 500), updatedAt, retrievedAt: this.now(), ...meta };
    this.refs.set(id, { ...extra, clientId, result, expires: this.now() + 15 * 60_000 });
    while (this.refs.size > 512) this.refs.delete(this.refs.keys().next().value!);
    return result;
  }
  async search(clientId: string, query: string, sourceId?: string, limit = 10, options?: { project?: string }): Promise<ContextSearch> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error("结果数量应为1至20。");
    const project = options?.project?.trim() || undefined;
    const key = JSON.stringify([clientId, query, sourceId, project, limit]);
    const pending = this.pendingSearches.get(key); if (pending) return pending;
    if (this.pendingSearches.size >= 8) throw Error("当前查询较多，请稍后重试。");
    const request = this.searchSources(clientId, query, sourceId, limit, project).finally(() => { this.pendingSearches.delete(key); });
    this.pendingSearches.set(key, request); return request;
  }
  private filterProjectsByQuery<T extends { source: ProjectSource }>(items: T[], projectQuery: string): T[] {
    const q = projectQuery.trim().toLowerCase();
    const exact = items.filter(({ source }) =>
      source.id.toLowerCase() === q ||
      (source.projectId && source.projectId.toLowerCase() === q) ||
      source.name.toLowerCase() === q,
    );
    if (exact.length > 0) return exact;
    return items.filter(({ source }) => source.name.toLowerCase().includes(q));
  }
  private async searchProjectsMode(
    clientId: string,
    query: string,
    sourceId: string | undefined,
    limit: number,
    projectFilter: string | undefined,
    config: ContextConfig,
  ): Promise<ContextSearch> {
    const deadline = Date.now() + 4_500;
    const scanDeadline = deadline - 700;
    const resolved = await this.resolveRegisteredProjects(config);
    let selected = resolved;
    if (sourceId) {
      selected = selected.filter(item => item.source.id === sourceId);
      if (!selected.length) throw Error("来源未配置或不可用。");
    }
    if (projectFilter) {
      selected = this.filterProjectsByQuery(selected, projectFilter);
      if (!selected.length) return { results: [], failures: [], partial: false, fetchedAt: this.now() };
    }
    if (!selected.length) return { results: [], failures: [], partial: false, fetchedAt: this.now() };
    const rawHits: Array<{
      score: number;
      updatedAt: string;
      relative: string;
      snippet: string;
      source: ProjectSource;
      root: string;
    }> = [];
    const failures: ContextSearch["failures"] = [];
    let partial = false;
    const availableTargets = selected.filter(item => {
      if (!item.available) {
        failures.push({ sourceId: item.source.id, error: "项目目录暂不可用。" });
        partial = true;
        return false;
      }
      return true;
    });
    const queue = [...availableTargets];
    const worker = async () => {
      while (queue.length && Date.now() < scanDeadline) {
        const item = queue.shift()!;
        try {
          const remaining = scanDeadline - Date.now();
          if (remaining <= 50) { partial = true; break; }
          const found = await searchProject(item.source, query, limit, Math.min(scanDeadline, Date.now() + 2_500));
          partial ||= found.partial;
          for (const hit of found.hits) {
            rawHits.push({
              score: hit.score,
              updatedAt: hit.updatedAt,
              relative: hit.relative,
              snippet: hit.snippet,
              source: item.source,
              root: found.root,
            });
          }
        } catch {
          partial = true;
          failures.push({ sourceId: item.source.id, error: "项目目录查询失败，请核对本机项目路径。" });
        }
      }
      if (queue.length > 0) partial = true;
    };
    await Promise.all([worker(), worker(), worker()]);

    const gitByRoot = new Map<string, GitFreshness>();
    const gitBudgetMs = deadline - Date.now();
    if (rawHits.length > 0 && gitBudgetMs >= 250) {
      const uniqueRoots = [...new Set(rawHits.map(hit => hit.root))];
      await Promise.all(uniqueRoots.map(async root => {
        gitByRoot.set(root, await this.readGitFreshness(root, gitBudgetMs));
      }));
    }

    const collected = rawHits.map(hit => {
      const projectId = hit.source.projectId ?? hit.source.id;
      const projectName = visible(hit.source.name);
      const git = gitByRoot.get(hit.root) ?? {};
      const result = this.register(
        clientId,
        hit.source.id,
        hit.relative,
        hit.snippet,
        {
          project: hit.relative,
          root: hit.root,
          projectId,
          projectName,
          ...(hit.source.includeAll !== undefined ? { includeAll: hit.source.includeAll } : {}),
        },
        hit.updatedAt,
        {
          projectId,
          projectName,
          relPath: hit.relative,
          ...git,
        },
      );
      return { score: hit.score, updatedAt: hit.updatedAt, result };
    });
    collected.sort((a, b) =>
      b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.result.title.localeCompare(b.result.title),
    );
    return {
      results: collected.slice(0, limit).map(entry => entry.result),
      failures,
      partial: partial || failures.length > 0,
      fetchedAt: this.now(),
    };
  }
  private async searchSources(clientId: string, query: string, sourceId?: string, limit = 10, projectFilter?: string): Promise<ContextSearch> {
    if (!query.trim() || [...query].length > 120 || /[\x00-\x1f]/u.test(query)) throw Error("请输入1至120字的查询关键词。");
    if (this.active >= 3) throw Error("当前查询较多，请稍后重试。");
    this.active++;
    try {
      const config = await this.config();
      if (this.options.mode === "projects") {
        return await this.searchProjectsMode(clientId, query, sourceId, limit, projectFilter, config);
      }
      const catalog = await this.catalog();
      const selected = catalog.sources.filter(s => (!sourceId || s.id === sourceId) && s.status !== "unconfigured");
      if (!selected.length) throw Error("来源未配置或不可用。");
      const results: ContextResult[] = [], failures: ContextSearch["failures"] = []; let partial = false;
      for (const source of selected) {
        try {
          const previousFailures = failures.length;
          if (source.kind === "inventory") {
            const matched = catalog.entries.filter(entry => matches([entry.name, ...(entry.project?.aliases ?? [])].join(" "), query));
            for (const entry of matched.slice(0, limit)) {
              const type = entryKindName(entry.kind);
              const state = entry.project?.status === "candidate" ? "待确认归属" : "已登记";
              const text = [entry.name, `类型：${type}`, `状态：${state}`,
                entry.project ? `工作区：${entry.project.workspace}` : "执行前需重新核对。", entry.project?.description].filter(Boolean).join("\n");
              results.push(this.register(clientId, source.id, entry.name, `${type}目录 · ${state}`, { text }));
            }
          } else if (source.kind === "credentials") {
            for (const e of catalog.entries.filter(e => e.kind === "credential" && matches(e.name, query)).slice(0, limit)) {
              const access = e.access!;
              results.push(this.register(clientId, source.id, e.name, `profile=${access.profileId} · ${access.entrypoint} ${access.invocation} · ${access.verification}`, {
                text: `${e.name}\n入口：${access.entrypoint} ${access.invocation}\n传输：${access.transport}\n凭据提供方：${access.credentialProvider}\n验证：${access.verification}\n秘密材料：未返回。`,
              }));
            }
          } else if (source.kind === "lark") {
            if ([...query].length > 30) throw Error("飞书查询关键词最多30字，请缩短关键词。");
            const raw = JSON.parse(await (this.options.run ?? runContextCommand)((await this.tool("lark"))!, ["drive", "+search", "--query", query, "--as", "user", "--page-size", String(Math.min(limit, 20)), "--json"]));
            if (isRecord(raw) && (raw.ok === false || (raw.code !== undefined && raw.code !== 0) || raw.error)) throw Error("飞书查询未成功，请在来源设备核对授权。");
            for (const row of rows(raw).slice(0, limit)) {
              const meta = isRecord(row.result_meta) ? row.result_meta : row;
              const token = string(meta.token ?? row.doc_token ?? row.obj_token);
              if (!/^[a-zA-Z0-9_-]{8,80}$/u.test(token) || token === credentialDocument || string(meta.url).includes(credentialDocument)) continue;
              const type = string(row.doc_type ?? row.type).toLowerCase();
              const url = string(meta.url);
              const doc = url.match(/^https:\/\/[a-zA-Z0-9.-]+\/(?:docx|wiki)\/[a-zA-Z0-9_-]+$/u)?.[0] ?? (type === "docx" ? token : undefined);
              results.push(this.register(clientId, source.id, string(row.title_highlighted ?? row.title ?? row.name), string(row.summary_highlighted ?? row.summary), doc ? { doc } : { text: "此来源当前仅提供目录信息。" }, string(meta.update_time_iso ?? meta.update_time) || null));
            }
          } else if (source.kind === "wechat") {
            const data = await this.searchWechat((await this.tool("wechat"))!, ["search", "--limit", String(limit), "--format", "json", "--type", "text", "--", query]);
            for (const row of data.entries.slice(0, limit)) {
              results.push(this.register(clientId, source.id, row.title, row.text, { text: row.text.slice(0, MAX_CONTENT), upstreamTruncated: row.truncated || row.text.length > MAX_CONTENT }, row.time));
            }
            if (data.partial) failures.push({ sourceId: source.id, error: "微信部分数据源查询失败，结果可能不完整；请在来源设备核对权限或配置。" });
          } else if (source.kind === "project") {
            const project = projectSources(config).find(p => p.id === source.id);
            if (!project) throw Error("项目来源未登记。");
            const found = await searchProject(project, query, limit);
            partial ||= found.partial;
            const git = found.hits.length ? await this.readGitFreshness(found.root) : {};
            const projectName = visible(project.name);
            for (const hit of found.hits) results.push(this.register(
              clientId,
              source.id,
              hit.relative,
              hit.snippet,
              { project: hit.relative, root: found.root, projectId: project.id, projectName },
              hit.updatedAt,
              { projectId: project.id, projectName, relPath: hit.relative, ...git },
            ));
          } else {
            const root = config.nasRoots?.[Number(source.id.slice(4))];
            if (!root) throw Error("NAS来源未配置。");
            const scanned = await this.searchFiles(root.path, query, limit);
            partial ||= scanned.partial;
            for (const file of scanned.files) results.push(this.register(clientId, source.id, path.basename(file), "NAS文件 · 名称匹配", { file, root: await realpath(root.path) }));
          }
          if (failures.length === previousFailures) this.verified.set(source.id, this.now()); else this.verified.delete(source.id);
          this.catalogCache = null;
        } catch (e) { this.verified.delete(source.id); this.catalogCache = null; failures.push({ sourceId: source.id, error: source.kind === "nas" ? "NAS当前无法读取，请核对来源设备上的挂载状态。" : e instanceof Error && !/[/\\]|JSON|Unexpected/u.test(e.message) ? e.message : "来源查询失败，请在来源设备核对连接、登录和只读权限。" }); }
      }
      return { results: results.slice(0, 40), failures, partial: partial || failures.length > 0, fetchedAt: this.now() };
    } finally { this.active--; }
  }
  private async searchFiles(root: string, query: string, limit: number) {
    const canonical = await realpath(root); if ((await lstat(root)).isSymbolicLink()) throw Error("NAS根目录无效。");
    let entry = this.nasIndexes.get(canonical);
    if (entry && entry.expires <= this.now()) { await entry.index.close(); this.nasIndexes.delete(canonical); entry = undefined; }
    if (!entry) { entry = { index: new NasNameIndex(canonical), expires: this.now() + 10 * 60_000 }; this.nasIndexes.set(canonical, entry); }
    return entry.index.search(query, limit);
  }
  async close() { await Promise.all([...this.nasIndexes.values()].map(v => v.index.close())); this.nasIndexes.clear(); }
  async read(clientId: string, id: string, options: { offset?: number; maxChars?: number } = {}): Promise<ContextContent> {
    if (this.activeReads >= MAX_CONCURRENT_READS) throw Error("当前读取请求较多，请稍后重试。");
    this.activeReads++;
    try { return await this.readResult(clientId, id, options); }
    catch (e) { if (e instanceof Error && !/[/\\]|JSON|Unexpected|ENOENT|EACCES/u.test(e.message)) throw e; throw Error("来源正文暂时无法读取，请核对来源设备后重新检索。"); }
    finally { this.activeReads--; }
  }
  async readProjectFile(
    projectQuery: string,
    relPath: string,
    options: { offset?: number; maxChars?: number; clientId?: string } = {},
  ): Promise<ContextContent> {
    if (this.activeReads >= MAX_CONCURRENT_READS) throw Error("当前读取请求较多，请稍后重试。");
    this.activeReads++;
    try {
      const cleanProject = projectQuery.trim();
      if (!cleanProject || cleanProject.length > 160 || /[/\\\x00-\x1f]/u.test(cleanProject)) {
        throw Error("目标项目名称或标识无效。");
      }
      if (!safeRelative(relPath) || !projectText.test(relPath)) {
        throw Error("文件路径不在允许范围。");
      }
      const config = await this.config();
      const resolved = await this.resolveRegisteredProjects(config);
      const exact = resolved.filter(({ source }) =>
        source.id === cleanProject ||
        source.projectId === cleanProject ||
        source.name === cleanProject ||
        source.name.toLowerCase() === cleanProject.toLowerCase(),
      );
      if (exact.length !== 1) {
        throw Error(exact.length > 1 ? "存在多个同名已注册项目，请改用 projectId。" : "目标项目未在本机登记或当前不可用。");
      }
      const target = exact[0]!;
      if (!target.available) throw Error("项目目录暂不可用。");
      if (!target.source.includeAll && !target.source.include.some(f => relPath === f || relPath.startsWith(f + "/"))) {
        throw Error("项目文件不在登记范围。");
      }
      const file = await projectFile(target.source.root, relPath, READ_PROJECT_FILE_BYTES);
      const git = await this.readGitFreshness(target.source.root);
      const page = paginateContent(file.text, options.offset ?? 0, options.maxChars ?? 12_000, file.truncated);
      const projectId = target.source.projectId ?? target.source.id;
      const projectName = visible(target.source.name);
      const snippet = page.text.split(/\r?\n/u).find(line => line.trim())?.trim() ?? relPath;
      const registeredId = options.clientId
        ? this.register(
            options.clientId,
            target.source.id,
            relPath,
            snippet,
            {
              project: relPath,
              root: target.source.root,
              projectId,
              projectName,
              ...(target.source.includeAll !== undefined ? { includeAll: target.source.includeAll } : {}),
            },
            file.updatedAt,
            { projectId, projectName, relPath, ...git },
          ).id
        : undefined;
      return {
        id: registeredId ?? randomUUID(),
        title: visible(relPath),
        sourceId: target.source.id,
        text: page.text,
        retrievedAt: this.now(),
        truncated: page.truncated,
        sourceTruncated: page.sourceTruncated,
        offset: page.offset,
        totalChars: page.totalChars,
        nextOffset: page.nextOffset,
        projectId,
        projectName,
        relPath,
        ...git,
      };
    } catch (e) {
      if (e instanceof Error && !/[/\\]|JSON|Unexpected|ENOENT|EACCES/u.test(e.message)) throw e;
      throw Error("来源正文暂时无法读取，请核对来源设备后重新检索。");
    } finally {
      this.activeReads--;
    }
  }
  private async readResult(clientId: string, id: string, options: { offset?: number; maxChars?: number } = {}): Promise<ContextContent> {
    const ref = this.refs.get(id);
    if (!ref || ref.clientId !== clientId || ref.expires <= this.now()) throw Error("结果已过期或不属于本次检索，请重新查询。");
    let text = ref.text ?? ""; let truncated = ref.upstreamTruncated ?? false;
    let git: GitFreshness = {};
    if (ref.doc) {
      const raw = await (this.options.run ?? runContextCommand)((await this.tool("lark"))!, ["docs", "+fetch", "--doc", ref.doc, "--as", "user", "--scope", "full", "--doc-format", "markdown", "--json"]);
      const data = JSON.parse(raw); if (data.ok === false || data.error || (data.code !== undefined && data.code !== 0)) throw Error("文档读取失败，请核对来源权限。");
      const body = data.data ?? data;
      text = string(body.document?.content ?? body.content ?? body.markdown ?? body.doc?.content);
      if (!text) throw Error("此文档格式暂未提供可读正文。");
    }
    if (ref.project && ref.root) {
      const config = await this.config();
      if (ref.includeAll) {
        const registered = await this.resolveRegisteredProjects(config);
        const matched = registered.find(({ source, available }) =>
          available && source.id === ref.result.sourceId && source.root === ref.root,
        );
        if (!matched) throw Error("项目文件已移出登记范围。");
      } else {
        const source = projectSources(config).find(p => p.id === ref.result.sourceId && p.root === ref.root);
        if (!source || !source.include.some(f => ref.project === f || ref.project!.startsWith(f + "/"))) throw Error("项目文件已移出登记范围。");
      }
      const file = await projectFile(ref.root, ref.project, READ_PROJECT_FILE_BYTES);
      text = file.text;
      truncated = file.truncated;
      git = await this.readGitFreshness(ref.root);
    }
    if (ref.file && ref.root) {
      const relative = path.relative(ref.root, ref.file);
      if (relative.split(path.sep).some(p => isBlockedContextSegment(p) || p === "..") || path.isAbsolute(relative)) throw Error("文件不在允许范围。");
      const safeRoot = await realpath(ref.root), safe = await realpath(ref.file);
      if (safe !== path.join(safeRoot, relative)) throw Error("文件路径已改变。");
      if (!/\.(?:md|txt|csv|markdown)$/iu.test(safe)) text = "此文件已定位；第一期仅支持读取 Markdown、TXT 和 CSV 正文。";
      else {
        const file = await open(safe, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await file.stat(); if (!stat.isFile()) throw Error("文件不可读。");
          const bytes = Buffer.alloc(Math.min(stat.size, MAX_CONTENT * 4)); const got = await file.read(bytes, 0, bytes.length, 0);
          truncated = stat.size > bytes.length;
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, got.bytesRead), { stream: truncated });
          const after = await file.stat(), current = await lstat(ref.file);
          if (await realpath(ref.file) !== safe || current.isSymbolicLink() || current.ino !== stat.ino || current.dev !== stat.dev || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw Error("文件正在更新，请重新检索。");
        } finally { await file.close(); }
      }
    }
    const redacted = redactContext(text);
    const page = paginateContent(redacted, options.offset ?? 0, options.maxChars ?? MAX_CONTENT, truncated);
    return {
      id,
      title: ref.result.title,
      sourceId: ref.result.sourceId,
      text: page.text,
      retrievedAt: this.now(),
      truncated: page.truncated,
      sourceTruncated: page.sourceTruncated,
      offset: page.offset,
      totalChars: page.totalChars,
      nextOffset: page.nextOffset,
      ...(ref.projectId ? { projectId: ref.projectId } : {}),
      ...(ref.projectName ? { projectName: ref.projectName } : {}),
      ...(ref.project ? { relPath: ref.project } : {}),
      ...git,
    };
  }
}
