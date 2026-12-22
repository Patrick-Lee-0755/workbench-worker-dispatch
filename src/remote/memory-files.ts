import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  unlinkSync,
  realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { officeBotId, officeProjectId } from "../shared/project-office.js";
import {
  botMemoryChange,
  applyBotMemoryChange,
  type BotMemoryChange,
  loadedBotMemoryLines,
} from "../shared/orca/bot-memory-lines.js";
import { atomic, digest, regular } from "./memory-mirror.js";
import { directory, dayOf } from "./memory-backup.js";
import {
  intro,
  type MemoryTier,
  isMemoryTier,
  key,
  single,
  clean,
  secret,
  snapshot,
  applyOps,
  propose,
  overlap,
  topicName,
  noise,
  isProtectedBotMemoryLine,
} from "./memory-ops.js";
import type {
  TaskCheckpointRecord,
  BotMemoryRecord,
  BotMemoryCallerIdentity,
} from "./bot-memory.js";

const day = 86400000;
type Kind = "chat" | "kept" | "owner" | "bot" | "undo" | "tidy-up";
type History = {
  id: string;
  at: number;
  by: { kind: Kind; of?: string; sessionId?: string };
  change: BotMemoryChange;
  undoable: boolean;
  expectedIndex?: string;
  file?: string;
  tierChange?: { id: string; before: MemoryTier; after: MemoryTier; version: number; pinned: boolean };
};
type Meta = {
  id: string;
  version: number;
  title?: string;
  projectId?: string;
  taskId?: string;
  dedupe?: string;
  tier?: MemoryTier;
  pinned?: boolean;
  hits?: number;
  lastHitAt?: number;
};
type State = {
  version: 258;
  tiered?: boolean;
  checkpoints: Record<string, TaskCheckpointRecord>;
  standingInstructions: string[];
  enabled: boolean;
  machine: string;
  blocked: string[];
  meta: Record<string, Meta>;
  through: string[];
  checkedAt: number;
  checkedDigest: string;
  recent: string[];
  turns: Record<
    string,
    { at: number; before: string; head: string | null; owner: string }
  >;
};
export const emptyState = (machine: string): State => ({
  version: 258,
  checkpoints: {},
  standingInstructions: [],
  enabled: true,
  machine,
  blocked: [],
  meta: {},
  through: [],
  checkedAt: 0,
  checkedDigest: "",
  recent: [],
  turns: {},
});
const lockScript =
  'import fcntl,os,sys,signal\nsignal.alarm(55)\nf=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)\ntry:fcntl.flock(f,fcntl.LOCK_EX|(0 if sys.argv[2]=="wait" else fcntl.LOCK_NB))\nexcept BlockingIOError:sys.exit(73)\nsignal.alarm(0)\nprint("locked",flush=True)\nsys.stdin.read()';
export async function flock<T>(
  file: string,
  fn: () => T | Promise<T>,
  wait = false,
): Promise<T> {
  const child = spawn(
    "/usr/bin/python3",
    ["-c", lockScript, file, wait ? "wait" : "try"],
    { stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" } },
  );
  const end = new Promise<number | null>((done, reject) => {
    child.once("exit", done);
    child.once("error", reject);
  });
  child.stdin.on("error", () => {});
  try {
    const acquired = await Promise.race([
      new Promise<boolean>((ok) =>
        child.stdout.once("data", (v) => ok(String(v).trim() === "locked")),
      ),
      end.then((code) => {
        throw Error(code === 73 ? "memory busy" : "lock unavailable");
      }),
    ]);
    if (!acquired) throw Error("lock unavailable");
    return await fn();
  } finally {
    child.stdin.end();
    await end;
  }
}
export function journalLine(t: {
  seq: number;
  title: string;
  status: string;
  completedAt?: number | null;
  updatedAt: number;
}) {
  if (t.status !== "done" || !Number.isSafeInteger(t.seq) || t.seq < 1) return;
  const date = dayOf(t.completedAt || t.updatedAt),
    prefix = "- " + date + " | item #" + t.seq + " | ";
  return {
    file: "journal/" + date.slice(0, 7) + ".md",
    prefix,
    line:
      prefix + "done | " + clean(t.title.replace(/\s+/gu, " ")).slice(0, 240),
  };
}
const validNote = (name: string) =>
  /^(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*|journal\/\d{4}-(?:0[1-9]|1[012]))\.md$/u.test(
    name,
  ) && name.length <= 80;
const hashKey = (line: string) => digest(key(line));
const normalize = (s: string) => s.trimEnd() + "\n";
const lines = (s: string) => s.split(/\r?\n/u);
export function chatWindow(text: string) {
  return text
    .split(/^## /mu)
    .filter((b) =>
      /<!-- native-work: (?:[0-9a-f-]{36} )?[0-9a-f-]{36} -->/u.test(b),
    )
    .map((block) => {
      const owner = clean(block.match(/^- 事项：(.*)$/mu)?.[1] ?? "");
      const answer = clean(block.match(/^- 进展：(.*)$/mu)?.[1] ?? "");
      const skip =
        /异步回信|自动通知|外部|派单|工具输出|代发|转述|网页|https?:|已脱敏/iu.test(
          owner,
        );
      return {
        id: digest(block.trim()),
        owner: skip ? "" : owner,
        dialog: skip ? "" : "主人 " + owner + "\n答复 " + answer,
      };
    });
}
export function makeLine(text: string, now = Date.now(), kind = "Fact") {
  const t = single(text);
  return (
    "- " +
    dayOf(now) +
    " " +
    (/^(?:Fact|Decided|Lesson|Rule|Prefers):\s*\S/u.test(t)
      ? t
      : kind + ": " + t)
  );
}
export function validRoot(path: string) {
  const st = lstatSync(path);
  if (
    !st.isDirectory() ||
    st.uid !== process.getuid?.() ||
    realpathSync(path) !== resolve(path)
  )
    throw Error("不安全的记忆目录");
}
export class FileMemory {
  readonly folder: string;
  readonly id: string;
  readonly root: string;
  readonly stateFile: string;
  readonly historyFile: string;
  readonly home: string;
  state!: State;
  history: History[] = [];
  text = "";
  original = "";
  notes = new Map<string, string>();
  private reads = new Map<string, string>();
  constructor(
    readonly dir: string,
    office: string,
    readonly caller: BotMemoryCallerIdentity,
    readonly now = Date.now(),
  ) {
    this.id = caller.botId;
    if (!officeBotId.test(this.id) && !officeProjectId.test(this.id))
      throw Error("invalid bot");
    this.folder = join(office, this.id);
    this.home = join(this.folder, "memory");
    this.root = join(dir, "file-memory", this.id);
    this.stateFile = join(this.root, "state.json");
    this.historyFile = join(dir, "bot-memory-history", this.id + ".json");
  }
  get active() {
    return existsSync(this.stateFile);
  }
  get activated() {
    const marker = regular(join(this.dir, "files-enabled"));
    if (!marker) return null;
    const cfg = JSON.parse(marker) as {
      version: number;
      machine: string;
      ids: string[];
    };
    if (
      cfg.version !== 258 ||
      !cfg.machine ||
      !Array.isArray(cfg.ids) ||
      (this.caller.machineId && cfg.machine !== this.caller.machineId)
    )
      throw Error("记忆目录绑定异常");
    return cfg;
  }
  get index() {
    return join(this.folder, "MEMORY.md");
  }
  init() {
    validRoot(this.folder);
    for (const path of [
      this.dir,
      join(this.dir, "file-memory"),
      this.root,
      join(this.dir, "bot-memory-history"),
      this.home,
      join(this.home, "journal"),
    ])
      directory(path);
  }
  notePath(name: string) {
    if (!validNote(name)) throw Error("invalid note");
    validRoot(this.home);
    if (name.startsWith("journal/")) validRoot(join(this.home, "journal"));
    return join(this.home, name);
  }
  note(name: string) {
    if (this.notes.has(name)) return this.notes.get(name)!;
    const raw = regular(this.notePath(name));
    this.reads.set(name, raw);
    return clean(raw);
  }
  setNote(name: string, text: string) {
    const old = this.note(name);
    if (old === text) return;
    if (secret(text) || clean(text) !== text) throw Error("敏感内容不可写入");
    this.notes.set(name, text);
  }
  append(name: string, entries: string[]) {
    if (!entries.length) return;
    const old = this.note(name),
      seen = new Set(lines(old));
    const more = entries.map(clean).filter((x) => {
      if (seen.has(x)) return false;
      seen.add(x);
      return true;
    });
    if (more.length)
      this.setNote(name, (old ? normalize(old) : "") + more.join("\n") + "\n");
  }
  journal(item: Parameters<typeof journalLine>[0]) {
    const j = journalLine(item);
    if (!j) return;
    if (!lines(this.note(j.file)).some((x) => x.startsWith(j.prefix)))
      this.append(j.file, [j.line]);
  }
  private recover() {
    const wal = join(this.root, "pending.json");
    if (!existsSync(wal)) return;
    const jobs = JSON.parse(regular(wal)) as {
      name: string;
      before: string;
      data: string;
    }[];
    for (const { name, before, data } of jobs) {
      const path =
        name === "index"
          ? this.index
          : name === "state"
            ? this.stateFile
            : name === "history"
              ? this.historyFile
              : this.notePath(name);
      const old = regular(path);
      if (old === data) continue;
      if (digest(old) !== before)
        throw Error("记忆文件同时修改，已保留恢复记录");
      atomic(path, data);
    }
    unlinkSync(wal);
  }
  async locked<T>(
    body: (mem: this) => Promise<T> | T,
    options: { init?: boolean; readonly?: boolean } = {},
  ): Promise<T> {
    const config = this.activated;
    if (!this.active && !options.init && !config) throw Error("尚未迁移");
    this.init();
    return flock(
      join(this.root, "memory.lock"),
      async () => {
        if (options.readonly && existsSync(join(this.root, "pending.json")))
          throw Error("等待恢复");
        if (!options.readonly) this.recover();
        this.notes.clear();
        this.reads.clear();
        this.original = regular(this.index);
        this.text = clean(this.original);
        const state = regular(this.stateFile),
          history = regular(this.historyFile);
        const machine = config?.machine ?? this.caller.machineId ?? "";
        this.state = state ? JSON.parse(state) : emptyState(machine);
        if (
          this.state.version !== 258 ||
          this.state.machine !== machine ||
          !Array.isArray(this.state.blocked)
        )
          throw Error("记忆身份或状态异常");
        if (!state && !options.init) {
          if (
            !config ||
            config.ids.includes(this.id) ||
            history ||
            !["", "# 记忆", intro].includes(this.text.trim())
          )
            throw Error("记忆状态缺失");
          this.text = intro + "\n";
        }
        this.history = history ? JSON.parse(history) : [];
        if (!Array.isArray(this.history)) throw Error("history unavailable");
        this.history = this.history.filter((h) => h.at >= this.now - 90 * day);
        if (this.original !== clean(this.original))
          this.log(
            "chat",
            { added: [{ line: "[已脱敏]", after: null }], removed: [] },
            false,
          );
        // Import legacy owner rules once. After this checkpoint, a free-form
        // edit (including a BOT writing a Rule: prefix) cannot grant itself L0.
        if (!this.state.tiered) {
          this.state.meta ??= {};
          const untrusted = new Set(this.history
            .filter(h => h.by.kind !== "owner")
            .flatMap(h => h.change.added.map(x => x.line)));
          for (const r of snapshot(this.text)) {
            if (!/^Rule:/iu.test(r.text) || (r.source && r.source !== "owner")
              || untrusted.has(r.raw) || this.blocked(r.raw)) continue;
            const k = digest(r.raw), prev = this.state.meta[k];
            if (!prev?.dedupe && !prev?.tier)
              this.state.meta[k] = { id: r.id, version: 1, ...prev, tier: "must", pinned: true };
          }
          this.state.tiered = true;
        }
        const res = await body(this);
        if (options.readonly) return res;
        this.history = this.history.filter((h) => h.at >= this.now - 90 * day);
        const jobs: { name: string; before: string; data: string }[] = [];
        function stage(name: string, old: string, data: string) {
          if (old !== data) jobs.push({ name, before: digest(old), data });
        }
        for (const [n, data] of this.notes) stage(n, this.reads.get(n)!, data);
        stage("index", this.original, this.text);
        stage("history", history, JSON.stringify(this.history));
        stage("state", state, JSON.stringify(this.state));
        if (jobs.length) {
          if (
            regular(this.index) !== this.original ||
            [...this.reads].some(([n, s]) => regular(this.notePath(n)) !== s)
          )
            throw Error("文件已更新，请刷新");
          atomic(join(this.root, "pending.json"), JSON.stringify(jobs));
          this.recover();
        }
        return res;
      },
      !options.readonly,
    );
  }
  log(
    kind: Kind,
    change: BotMemoryChange,
    undoable = true,
    extra: Partial<History["by"]> = {},
    file?: string,
  ) {
    const redacted = [...change.added, ...change.removed].some(
      (x) =>
        secret(x.line) || x.line.includes("[已脱敏]") || secret(x.after ?? ""),
    );
    const sanitize = (a: BotMemoryChange["added"]) =>
      a.map((x) => ({
        line: clean(x.line),
        after: x.after ? clean(x.after) : null,
      }));
    const row: History = {
      id: randomUUID(),
      at: this.now,
      by: { kind, ...extra },
      change: {
        added: sanitize(change.added),
        removed: sanitize(change.removed),
      },
      undoable: undoable && !redacted,
      ...(file ? { file } : {}),
    };
    this.history.unshift(row);
    return row.id;
  }
  change(next: string, kind: Kind, extra: Partial<History["by"]> = {}) {
    if (next === this.text) return;
    if (clean(next) !== next) throw Error("敏感内容不可写入");
    const delta = botMemoryChange(this.text, next);
    this.text = next;
    if (!delta.added.length && !delta.removed.length) return;
    return this.log(kind, delta, kind !== "kept" && kind !== "undo", extra);
  }
  block(raw: string) {
    const k = hashKey(raw);
    if (!this.state.blocked.includes(k)) this.state.blocked.push(k);
  }
  blocked(raw: string, owner = "") {
    if (this.state.blocked.includes(hashKey(raw))) return true;
    return this.history.some(
      (h) =>
        h.by.kind === "tidy-up" &&
        h.at >= this.now - 14 * day &&
        h.change.removed.some(
          (x) => overlap(x.line, raw) >= 0.8 && overlap(x.line, owner) < 0.5,
        ),
    );
  }
  insert(raw: string, kind: Kind, meta?: Meta) {
    const same = snapshot(this.text).find((r) => key(r.raw) === key(raw));
    if (same) return same;
    if (kind !== "owner" && this.blocked(raw))
      throw Error("该条记忆已忘记或近期已归档");
    if (kind === "owner")
      this.state.blocked = this.state.blocked.filter((k) => k !== hashKey(raw));
    const item = snapshot(raw)[0];
    if (!item) throw Error("记忆格式无效");
    if (kind === "owner" && /^Rule:/iu.test(item.text)) {
      this.state.meta[digest(raw)] = { id: item.id, version: 1, ...meta, tier: "must", pinned: true };
    } else if (meta) this.state.meta[digest(raw)] = meta;
    else delete this.state.meta[digest(raw)];
    const list = lines(this.text);
    list.splice(list[0] === intro ? 1 : 0, 0, raw);
    this.change(normalize(list.join("\n")), kind);
    return snapshot(this.text).find((r) => r.raw === raw)!;
  }
  records() {
    const blocked = new Set(this.state.blocked);
    return snapshot(this.text)
      .filter(r => !blocked.has(hashKey(r.raw)))
      .map((r) => {
        const m = this.state.meta[digest(r.raw)];
        const content = r.text.replace(
          /^(?:Rule|Prefers|Decided|Lesson|Fact):\s*/u,
          "",
        );
        const pref = /^(Rule|Prefers|Decided):/u.test(r.text);
        const at = Date.parse(r.date ?? "") || 0;
        const hits = m?.hits && Number.isSafeInteger(m.hits) && m.hits > 0 ? m.hits : 0;
        const lastHitAt = m?.lastHitAt && Number.isSafeInteger(m.lastHitAt) && m.lastHitAt > 0 ? m.lastHitAt : 0;
        const ageDays = Math.max(0, this.now - (lastHitAt || at || this.now)) / day;
        const heat = (1 + Math.log2(1 + hits)) * Math.pow(0.5, ageDays / 30);
        const external = !!r.source && r.source !== "owner";
        const tier: MemoryTier = m?.pinned && isMemoryTier(m.tier)
          ? m.tier
          : external || /^Rule:/iu.test(r.text) || (/^(?:Fact|Lesson):/iu.test(r.text) && heat < 0.25)
            ? "cold" : "hot";
        const record: BotMemoryRecord = {
          tier, hits, lastHitAt,
          id: m?.id ?? r.id,
          version: m?.version ?? 1,
          memoryType: pref ? "preference" : "project_knowledge",
          scopeType: m?.projectId ? "project" : "bot",
          botId: this.id,
          title: m?.title ?? content.slice(0, 80),
          content,
          sourceKind: pref ? "user_explicit" : "verified_task",
          verificationStatus: "verified",
          lifecycleStatus: "active",
          contentDigest: digest(r.raw),
          createdAt: at,
          updatedAt: at,
          ...(m?.projectId ? { projectId: m.projectId } : {}),
          ...(m?.taskId ? { taskId: m.taskId } : {}),
        };
        return { ...r, keep: r.keep || tier === "must", record, tier, heat, hits, lastHitAt };
      })
      .filter(
        (r) =>
          !r.record.projectId ||
          this.caller.allowedProjects?.includes(r.record.projectId),
      );
  }
  // Metadata lives under the raw-line digest; reads never reorder or rewrite MEMORY.md.
  ranked() {
    const order = { must: 0, hot: 1, cold: 2 };
    return this.records().sort((a,b) => order[a.tier] - order[b.tier] ||
      (a.tier === "must" ? 0 : b.heat - a.heat) || a.line - b.line);
  }
  hit(row: ReturnType<FileMemory["records"]>[number]) {
    const k = row.record.contentDigest;
    const hits = Math.min(Number.MAX_SAFE_INTEGER, row.hits + 1);
    const previous = this.state.meta[k];
    const tier = !previous?.pinned && !row.source && !/^Rule:/iu.test(row.text)
      ? "hot" : row.tier;
    this.state.meta[k] = {
      id: row.record.id, version: row.record.version, ...previous,
      tier, hits, lastHitAt: this.now,
    };
    Object.assign(row.record, { hits, lastHitAt: this.now, tier });
  }
  setTier(id: string, tier: unknown) {
    if (!isMemoryTier(tier)) throw Error("记忆层级无效");
    const row = this.records().find(r => r.record.id === id);
    if (!row || this.state.blocked.includes(hashKey(row.raw))) throw Error("记忆已变化，请刷新");
    const k = row.record.contentDigest, prev = this.state.meta[k];
    if (prev?.pinned && row.tier === tier) return;
    const version = row.record.version + 1;
    this.state.meta[k] = { id, ...prev, tier, version, pinned: true };
    this.log("owner", { added: [], removed: [] });
    this.history[0]!.tierChange = { id, before: row.tier, after: tier, version, pinned: !!prev?.pinned };
  }
  replace(
    id: string,
    value: string | null,
    kind: "owner" | "bot",
    version?: number,
  ) {
    const all = this.records(),
      target = all.find((r) => r.record.id === id);
    if (!target || (version !== undefined && version !== target.record.version))
      throw Error("记忆已变化，请刷新");
    if (kind === "bot" && target.keep) throw Error("主人规则仅可由主人修改");
    const list = lines(this.text);
    if (value !== null) {
      const raw = makeLine(value, this.now);
      if (kind === "bot" && isProtectedBotMemoryLine(raw))
        throw Error("不能修改为主人规则");
      if (raw === target.raw) return target.record;
      if (
        this.blocked(raw) ||
        all.some((x) => x !== target && key(x.raw) === key(raw))
      )
        throw Error("内容重复或已被忘记");
      list[target.line] = raw;
      this.state.meta[digest(raw)] = {
        ...this.state.meta[digest(target.raw)],
        id,
        version: target.record.version + 1,
        ...(kind === "owner" && /^Rule:/iu.test(snapshot(raw)[0]?.text ?? "") && !this.state.meta[digest(target.raw)]?.pinned
           ? { tier: "must" as const, pinned: true } : {}),
      };
    } else list.splice(target.line, 1);
    if (!value || key(target.raw) !== key(list[target.line] ?? ""))
      this.block(target.raw);
    this.change(list.join("\n"), kind);
    return target.record;
  }
  undo(id: string) {
    const row = this.history.find((h) => h.id === id);
    if (!row?.undoable) throw Error("变更无法撤销");
    const diff = row.change;
    if (row.tierChange) {
      const t = row.tierChange;
      const target = this.records().find(r => r.record.id === t.id);
      if (!target || target.record.version !== t.version || target.tier !== t.after)
        throw Error("该层级已变化，无法撤销");
      const meta = this.state.meta[target.record.contentDigest]!;
      Object.assign(meta, { tier: t.before, pinned: t.pinned, version: t.version + 1 });
      this.log("undo", { added: [], removed: [] }, false, { of: id });
    } else if (row.file) {
      if (this.note(row.file) !== diff.added[0]!.line)
        throw Error("笔记已变化");
      this.setNote(row.file, diff.removed[0]!.line);
      this.log(
        "undo",
        { added: diff.removed, removed: diff.added },
        false,
        { of: id },
        row.file,
      );
    } else if (row.expectedIndex) {
      if (digest(this.text) !== row.expectedIndex)
        throw Error("整理后内容已变化，请按历史逐条核对");
      const list = lines(this.text);
      for (const { line } of diff.added) {
        const ix = list.indexOf(line);
        if (ix < 0) throw Error("新增行已变化");
        list.splice(ix, 1);
        this.block(line);
      }
      for (const { line, after } of diff.removed) {
        list.splice(after === null ? 0 : list.lastIndexOf(after) + 1, 0, line);
      }
      this.text = list.join("\n");
      this.log("undo", { added: diff.removed, removed: diff.added }, false, {
        of: id,
      });
    } else {
      if (
        diff.added.some((x) => !lines(this.text).includes(x.line)) ||
        diff.removed.some((x) =>
          snapshot(this.text).some((v) => key(v.raw) === key(x.line)),
        )
      )
        throw Error("相关行已变化，无法覆盖");
      for (const x of diff.added) this.block(x.line);
      for (const x of diff.removed)
        this.state.blocked = this.state.blocked.filter(
          (k) => k !== hashKey(x.line),
        );
      this.change(
        applyBotMemoryChange(this.text, {
          added: diff.removed,
          removed: diff.added,
        }),
        "undo",
        { of: id },
      );
    }
    row.undoable = false;
  }
  begin(session: string, owner: string) {
    const at = this.now;
    for (const [s, t] of Object.entries(this.state.turns))
      if (t.at < at - 7 * day) delete this.state.turns[s];
    this.state.turns[digest(session)] = {
      at,
      head: this.history[0]?.id ?? null,
      before: this.text,
      owner: clean(owner).slice(0, 1600),
    };
  }
  finish(session: string) {
    const t = this.state.turns[digest(session)];
    if (!t) return;
    delete this.state.turns[digest(session)];
    const delta = botMemoryChange(t.before, this.text),
      cursor = this.history.findIndex((x) => x.id === t.head),
      recent = this.history
        .slice(0, cursor < 0 ? undefined : cursor)
        .filter((h) => h.at >= t.at && !h.file);
    const known = (line: string, kind: "added" | "removed") =>
      recent.some((h) => h.change[kind].some((x) => x.line === line));
    const dropped = delta.removed.filter(
      (x) =>
        !known(x.line, "removed") &&
        !this.state.blocked.includes(hashKey(x.line)),
    );
    const denied = delta.added.filter(
      (x) =>
        !known(x.line, "added") &&
        (this.blocked(x.line, t.owner) ||
          noise(x.line) ||
          (isProtectedBotMemoryLine(x.line) && overlap(x.line, t.owner) < 0.5)),
    );
    this.append(
      "archive.md",
      denied.map((x) => x.line),
    );
    const accepted = delta.added.filter(
      (x) => !known(x.line, "added") && !denied.includes(x),
    );
    if (accepted.length)
      this.log("chat", { added: accepted, removed: [] }, true, {
        sessionId: session,
      });
    this.text = applyBotMemoryChange(this.text, { added: [], removed: denied });
    this.change(
      applyBotMemoryChange(this.text, { added: dropped, removed: [] }),
      "kept",
      { sessionId: session },
    );
    if (!this.text.startsWith(intro)) this.text = intro + "\n" + this.text;
  }
  pending() {
    const chats = chatWindow(regular(join(this.folder, "WORK.md"))),
      seen = new Set(this.state.through);
    const fresh = chats.filter((c) => !seen.has(c.id) && c.dialog);
    return {
      chats,
      fresh,
      due:
        this.state.enabled &&
        (!!fresh.length ||
          (snapshot(this.text).length > 60 &&
            digest(this.text) !== this.state.checkedDigest)),
    };
  }
  async tidy(manual = false) {
    const { chats, fresh, due } = this.pending();
    if (!manual && !this.state.enabled) return false;
    const dialog = fresh
        .map((c) => c.dialog)
        .join("\n")
        .slice(-6000),
      owner = fresh
        .map((c) => c.owner)
        .join("\n")
        .slice(-6000);
    const ops = await propose(
      this.text,
      dialog,
      due ? (process.env.TASK_DECK_MEMORY_LOCAL_URL ?? "") : "",
    );
    const result = applyOps(this.text, ops, dialog, owner, this.now,
      (s) => this.blocked(s, owner),
      (s) => this.state.meta[digest(s)]?.tier === "must",
    );
    for (const [name, rows] of result.notes) this.append(name, rows);
    this.append("archive.md", result.archive);
    // Exact duplicate retirement does not change the upstream normalized key set.
    // Preserve individual removals so that owner undo restores their multiplicity.
    const removed = [
      ...result.archive,
      ...Array.from(result.notes.values()).flat(),
    ];
    if (removed.length) {
      const rows = lines(this.text);
      const change = botMemoryChange(this.text, result.text);
      const retired = new Set<number>();
      for (const line of removed) {
        let i = rows.lastIndexOf(line);
        while (i > 0 && retired.has(i)) i = rows.lastIndexOf(line, i - 1);
        if (i < 0 || retired.has(i)) throw Error("整理行已变化");
        retired.add(i);
      }
      change.removed = [...retired]
        .sort((a, b) => a - b)
        .map((at) => ({
          line: rows[at]!,
          after: at > 0 ? rows[at - 1]! : null,
        }));
      this.log("tidy-up", change);
      this.history[0]!.expectedIndex = digest(result.text);
      this.text = result.text;
    } else this.change(result.text, "tidy-up");
    this.state.checkedAt = this.now;
    this.state.through = chats.map((c) => c.id);
    this.state.checkedDigest = digest(this.text);
    return true;
  }
  names() {
    const topics = readdirSync(this.home).filter(
      (n) => validNote(n) && topicName.test(n.slice(0, -3)),
    );
    const months = readdirSync(join(this.home, "journal"))
      .map((n) => "journal/" + n)
      .filter(validNote);
    return [...new Set([...topics, ...months, ...this.notes.keys()])].sort();
  }
  view() {
    return {
      format: 258,
      enabled: this.state.enabled,
      checkedAt: this.state.checkedAt,
      cap: 200,
      count:
        loadedBotMemoryLines(this.text).lines.length +
        loadedBotMemoryLines(this.text).omitted,
      facts: this.ranked().map((r) => ({
        tier: r.tier, hits: r.hits, lastHitAt: r.lastHitAt,
        id: r.record.id,
        text: r.text,
        date: r.date,
        source: r.source,
      })),
      notes: this.names(),
      history: this.history.slice(0, 100),
    };
  }
}
