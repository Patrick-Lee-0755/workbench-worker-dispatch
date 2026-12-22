import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, watch, writeFileSync, type FSWatcher, type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { validOfficeProfile } from "../shared/project-office.js";
import { officeDataDirectory } from "./office-paths.js";
import { BOUND_BOT_ACTION, isRecord, isThreadId, parseBotBinding, type BotBinding } from "./protocol.js";

const signals = (home: string) => join(home, ".task-deck-bot-tokens");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const validToken = /^td_bot_[A-Za-z0-9_-]{43}$/u;
const unavailable = () => Error("专属 BOT 凭据不可用。");
const identity = (b: BotBinding) => b.botId + ":" + b.botThreadId;
const marker = (b: BotBinding) => "refresh-" + digest(identity(b));

export function boundTokenPath(binding: BotBinding, home = homedir()): string {
  if (!parseBotBinding(binding)) throw unavailable();
  return join(officeDataDirectory(home), "Office", binding.botId, ".bot-token");
}

function checkDirectory(dir: string, privateOnly = true) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || realpathSync.native(dir) !== dir ||
      (privateOnly ? (st.mode & 0o7777) !== 0o700 : (st.mode & 0o022) !== 0)) throw unavailable();
}

function checkedFile(path: string, st: Stats, limit: number) {
  const entry = lstatSync(path);
  if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 ||
      st.size > limit || entry.ino !== st.ino || entry.dev !== st.dev || realpathSync.native(path) !== path) throw unavailable();
}

function readPrivate(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkedFile(path, fstatSync(fd), limit);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

// Never create or repair an Office workspace based on a remote directory entry.
// Neither a copied profile, an inactive tab, nor a worker sharing cwd is a binding.
export function workspaceBinding(cwd: string, thread: string | undefined, home = homedir()): BotBinding | null {
  const binding = parseBotBinding({ botId: basename(cwd), botThreadId: thread });
  if (!binding || cwd !== dirname(boundTokenPath(binding, home))) return null;
  try {
    const support = officeDataDirectory(home);
    for (const dir of [home, dirname(dirname(support)), dirname(support)]) checkDirectory(dir, false);
    for (const dir of [support, dirname(cwd), cwd]) checkDirectory(dir);
    const profile = JSON.parse(readPrivate(join(cwd, "profile.json"), 45_000));
    if (!isRecord(profile) || !validOfficeProfile(profile) || !Number.isSafeInteger(profile.revision) ||
        profile.id !== binding.botId || profile.threadId !== thread) return null;
    const soul = join(cwd, "SOUL.md");
    checkedFile(soul, lstatSync(soul), 32 * 1024);
    const path = join(cwd, "native-thread.json");
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const link = JSON.parse(readPrivate(path, 512 * 1024));
      if (link.threadId !== thread || link.task?.id !== thread) return null;
      const history = link.previousThreadIds ?? [];
      const tabs = link.sessionTabs ?? [{ threadId: thread }];
      if (!Array.isArray(history) || !history.every(isThreadId) || !Array.isArray(tabs) ||
          !tabs.every(t => isThreadId(t?.threadId) && !history.includes(t.threadId)) ||
          !tabs.some(t => t.threadId === thread) || new Set(tabs.map(t => t.threadId)).size !== tabs.length) return null;
    }
    return binding;
  } catch { return null; }
}

function checkedPath(binding: BotBinding, home: string) {
  const file = boundTokenPath(binding, home);
  if (!workspaceBinding(dirname(file), binding.botThreadId, home)) throw unavailable();
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st) checkedFile(file, st, 256);
  return file;
}

export function readBoundToken(binding: BotBinding, home = homedir()): string {
  try {
    // Keep identity and credential in one atomic file. The path survives a thread change.
    const [key, token, ...extra] = readPrivate(checkedPath(binding, home), 256).split("\n");
    return key === identity(binding) && token && validToken.test(token) && !extra.length ? token : "";
  } catch { return ""; }
}

function storeToken(binding: BotBinding, token: string, home: string) {
  if (!validToken.test(token)) throw unavailable();
  const file = checkedPath(binding, home);
  const tmp = file + "." + randomUUID();
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    checkedFile(tmp, fstatSync(fd), 0);
    writeFileSync(fd, identity(binding) + "\n" + token);
    fsyncSync(fd);
    checkedPath(binding, home);
    checkedFile(tmp, fstatSync(fd), 256);
    renameSync(tmp, file);
  } finally {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* renamed */ }
  }
}

// Empty, per-binding signals only. No caller-supplied path or credential.
export async function refreshBoundToken(binding: BotBinding, previous: string, home = homedir()) {
  try {
    checkedPath(binding, home);
    const changed = () => {
      const next = readBoundToken(binding, home);
      return !!next && next !== previous;
    };
    if (changed()) return true;
    checkDirectory(signals(home));
    const signal = join(signals(home), marker(binding));
    try { writeFileSync(signal, "", { flag: "wx", mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false; }
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      if (changed()) return true;
    }
  } catch { /* fail closed */ }
  return false;
}

/** One instance per authenticated socket. No state or responses cross a reconnect. */
export class BridgeTokenCache {
  private watcher?: FSWatcher;
  private bindings = new Map<string, BotBinding>();
  private confirmed = new Map<string, string>();
  private pending = new Map<string, { binding: BotBinding; timer: NodeJS.Timeout; cachedHash?: string }>();
  constructor(private send: (frame: unknown) => void, private home = homedir()) {}

  private ensure(binding: BotBinding, refresh = false) {
    const key = marker(binding);
    if ([...this.pending.values()].some(p => marker(p.binding) === key)) return;
    checkedPath(binding, this.home);
    const token = readBoundToken(binding, this.home);
    const cache = token ? { cachedHash: digest(token) } : {};
    if (!refresh && token && this.confirmed.get(key) === cache.cachedHash) return;
    const requestId = "binding-" + randomUUID();
    const timer = setTimeout(() => this.pending.delete(requestId), 15_000);
    timer.unref();
    this.pending.set(requestId, { binding, timer, ...cache });
    this.send({ type: "request", action: BOUND_BOT_ACTION, requestId, payload: { ...binding, ...cache } });
  }

  handle(frame: Record<string, unknown>): boolean {
    if (frame.type === "response" && typeof frame.requestId === "string" && frame.requestId.startsWith("binding-")) {
      const p = this.pending.get(frame.requestId);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(frame.requestId);
        const key = marker(p.binding);
        if (this.bindings.has(key) && frame.ok === true && isRecord(frame.data)) {
          try {
            const issued = frame.data.token;
            if (typeof issued === "string") storeToken(p.binding, issued, this.home);
            const token = readBoundToken(p.binding, this.home);
            if (token && (token === issued || digest(token) === p.cachedHash)) this.confirmed.set(key, digest(token));
          } catch { /* unsafe cache, no fallback */ }
        }
      }
      return true;
    }
    if (frame.type !== "event" || frame.event !== "botToken.bindings") return false;
    this.bindings.clear();
    const rows = Array.isArray(frame.data) ? frame.data.map(parseBotBinding).filter(b => b !== null) : [];
    for (const binding of rows) this.bindings.set(marker(binding), binding);
    for (const key of this.confirmed.keys()) if (!this.bindings.has(key)) this.confirmed.delete(key);
    for (const [id, p] of this.pending) if (!this.bindings.has(marker(p.binding))) {
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
    if (!rows.length) return true;
    try {
      checkDirectory(this.home, false);
      const dir = signals(this.home);
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
      checkDirectory(dir);
      if (!this.watcher) {
        this.watcher = watch(dir, { persistent: false }, (_, name) => {
          const binding = name && this.bindings.get(name);
          if (!binding) return;
          try {
            checkDirectory(dir);
            unlinkSync(join(dir, name));
            this.ensure(binding, true);
          } catch { /* removed or unsafe */ }
        });
        this.watcher.on("error", () => this.watcher?.close());
      }
      for (const [name, binding] of this.bindings) {
        let refresh = false;
        try { unlinkSync(join(dir, name)); refresh = true; } catch { /* no outstanding signal */ }
        try { this.ensure(binding, refresh); } catch { /* isolate a broken cache from other BOTs */ }
      }
    } catch { /* no trusted private directory */ }
    return true;
  }

  close() {
    this.watcher?.close();
    this.confirmed.clear();
    this.bindings.clear();
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}

export function stripDispatchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== "CODEX_THREAD_ID" &&
    !/^TASK_DECK_(?:BOT_(?:ID|THREAD_ID)|REMOTE_(?:BOT_TOKEN.*|ACCESS_TOKEN|BRIDGE_TOKEN)|MANAGED_.*TOKEN)$/iu.test(k)));
}
