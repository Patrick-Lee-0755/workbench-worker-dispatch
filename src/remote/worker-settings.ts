import { readFileSync } from "node:fs";
import { mkdir, writeFile, rename, lstat } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isReasoningEffort } from "../shared/types.js";

export interface WorkerPair { providerId: string; modelId: string; reasoningEffort: string | null }
export interface WorkerPreferences { version: 1; revision: number; configured: boolean; pairs: WorkerPair[] }
export interface WorkerModel { id: string; providerId?: string; supportedReasoningEfforts?: string[]; defaultReasoningEffort?: string | null; isDefault?: boolean }
export function providerOf(m: WorkerModel): string { return m.providerId || (m.id.includes(":") ? m.id.split(":")[0]! : "codex"); }
export function pairKey(p: WorkerPair): string { return JSON.stringify([p.providerId, p.modelId, p.reasoningEffort]); }
export function validatePairs(value: unknown): WorkerPair[] {
  if (!Array.isArray(value) || value.length > 64) throw Error("优先级必须为最多64项的数组。");
  const seen = new Set<string>();
  return value.map(p => {
    if (!p || typeof p !== "object" || Object.keys(p).sort().join() !== "modelId,providerId,reasoningEffort" ||
        typeof p.providerId !== "string" || !/^[\w.-]{1,80}$/u.test(p.providerId) ||
        typeof p.modelId !== "string" || !/^[\w./:@+-]{1,160}$/u.test(p.modelId) ||
        !(p.reasoningEffort === null || isReasoningEffort(p.reasoningEffort))) throw Error("模型/通道/强度配对无效。");
    const clean: WorkerPair = { providerId: p.providerId, modelId: p.modelId, reasoningEffort: p.reasoningEffort };
    const key = pairKey(clean); if (seen.has(key)) throw Error("不能重复添加同一配对。"); seen.add(key); return clean;
  });
}
export function compatible(p: WorkerPair, models: WorkerModel[]): boolean {
  const m = models.find(m => m.id === p.modelId && providerOf(m) === p.providerId);
  return !!m && (p.reasoningEffort === null ? !(m.supportedReasoningEfforts?.length) : !!m.supportedReasoningEfforts?.includes(p.reasoningEffort));
}
export function selectWorkerPair(settings: WorkerPreferences, models: WorkerModel[], constraint: { modelId?: string; reasoningEffort?: string }, allowed: (p: WorkerPair) => boolean = () => true) {
  const skipped: Array<{ pair: WorkerPair; reason: string }> = [];
  if (!settings.configured && !constraint.reasoningEffort) return { pair: null, skipped, mode: "legacy-default" };
  const candidates: WorkerPair[] = settings.configured ? settings.pairs : models.flatMap(m => (m.supportedReasoningEfforts?.length ? m.supportedReasoningEfforts : [null]).map(e => ({ providerId: providerOf(m), modelId: m.id, reasoningEffort: e })));
  // Both explicit fields are an intentional override, never silently downgrade.
  if (constraint.modelId && constraint.reasoningEffort) {
    const m = models.find(m => m.id === constraint.modelId);
    const pair = { providerId: m ? providerOf(m) : "unknown", modelId: constraint.modelId, reasoningEffort: constraint.reasoningEffort };
    if (!compatible(pair, models) || !allowed(pair)) throw Error("本次明确指定的模型与强度不受目标设备/执行器支持。");
    return { pair, skipped, mode: "explicit" };
  }
  for (const pair of candidates) {
    let reason = "";
    if (constraint.modelId && pair.modelId !== constraint.modelId) reason = "与本次指定模型不符";
    else if (constraint.reasoningEffort && pair.reasoningEffort !== constraint.reasoningEffort) reason = "与本次指定强度不符";
    else if (!compatible(pair, models)) reason = "目标模型目录不支持此通道/模型/强度";
    else if (!allowed(pair)) reason = "目标执行器离线或无权限";
    if (!reason) return { pair, skipped, mode: "priority" };
    skipped.push({ pair, reason });
  }
  throw Error("没有可用的 Worker 配对：请在该 BOT 设置添加目标机支持的模型/强度，或明确指定完整配对。" + skipped.map(s => `${s.pair.modelId} · ${s.pair.reasoningEffort ?? "固定/默认"}: ${s.reason}`).join("；"));
}
export class WorkerSettingsStore {
  private state: WorkerPreferences = { version: 1, revision: 0, configured: false, pairs: [] };
  private writes: Promise<unknown> = Promise.resolve();
  constructor(readonly file: string | null = null) {
    if (file) try { const p = JSON.parse(readFileSync(file, "utf8")); if (p.version !== 1 || !Number.isSafeInteger(p.revision) || typeof p.configured !== "boolean") throw Error("invalid"); this.state = { version: 1, revision: p.revision, configured: p.configured, pairs: validatePairs(p.pairs) }; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Worker系统设置文件无效，请恢复有效备份；不会静默回退默认模型。"); }
  }
  read(): WorkerPreferences { return structuredClone(this.state); }
  save(pairs: unknown, revision: unknown, configured = true): Promise<WorkerPreferences> {
    const next = this.writes.then(async () => {
      if (revision !== this.state.revision) throw Error("设置已被另一端修改，请重新打开后保存。");
      const value: WorkerPreferences = { version: 1, revision: this.state.revision + 1, configured, pairs: validatePairs(pairs) };
      if (this.file) {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const stat = await lstat(this.file).catch(e => { if (e.code === "ENOENT") return null; throw e; });
        if (stat && !stat.isFile()) throw Error("设置路径不是普通文件。");
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" }); await rename(temporary, this.file);
      }
      this.state = value; return this.read();
    });
    this.writes = next.catch(() => undefined); return next;
  }
}

/** Independent scope files; the old global worker-settings.json is never migrated or removed. */
export class BotWorkerSettingsStore {
  private stores = new Map<string, WorkerSettingsStore>();
  constructor(private directory: string | null = null) {}
  forBot(machineId: string, botId: string): WorkerSettingsStore {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(machineId) || !/^bot-[0-9a-f-]{36}$/i.test(botId)) throw Error("BOT唯一身份无效。");
    const key = JSON.stringify([machineId, botId.toLowerCase()]);
    let store = this.stores.get(key);
    if (!store) {
      const file = this.directory ? path.join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`) : null;
      store = new WorkerSettingsStore(file); this.stores.set(key, store);
    }
    return store;
  }
}
