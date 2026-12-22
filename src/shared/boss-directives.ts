import { createHash } from "node:crypto";
import { officeBotId } from "./project-office.js";

// The 1,200-unit allowance belongs to the ordinary SOP, independently of the anchor.
export const BOSS_DIRECTIVE_REDLINE_CHAR_LIMIT = 400;
export const BOSS_DIRECTIVE_GROUP_CHAR_LIMIT = 1_200;
export const BOSS_DIRECTIVE_MAX_GROUPS = 24;
export const BOSS_DIRECTIVE_HISTORY_LIMIT = 50;

export type BossDirectiveScope = "all" | "selected";

export interface BossDirectiveGroup {
  id: string;
  name: string;
  scope: BossDirectiveScope;
  enabled: boolean;
  builtin?: boolean;
  hardRedlines?: string;
  defaultGuidelines?: string;
  body?: string;
  botIds: string[];
  tags?: string[];
}

export interface GlobalBossDirectiveConfig {
  version: number;
  updatedAt: number;
  updatedBy?: string;
  note?: string;
  groups: BossDirectiveGroup[];
}

export interface BossDirectiveRevision {
  version: number;
  updatedAt: number;
  updatedBy?: string;
  note?: string;
  summary: string;
  config: GlobalBossDirectiveConfig;
}

export interface EffectiveBossDirective {
  version: number;
  hash: string;
  hasContent: boolean;
  matchedGroups: Array<{ id: string; name: string; scope: BossDirectiveScope }>;
  hardRedlines: string[];
  compactRedlines: string[];
  compactRedlineBlock: string;
  compactHash: string;
  defaultGuidelines: string[];
  groupEntries: Array<{ id: string; name: string; body: string }>;
  formattedBlock: string;
  totalChars: number;
}

export interface BossDirectiveBot {
  botId: string;
  botName: string;
  machineId: string;
  machineLabel: string;
}

export interface BossDirectivePreview {
  botId: string;
  botName: string;
  machineId: string;
  directiveVersion: number;
  effective: EffectiveBossDirective;
  soulText: string | null;
  soulChars: number;
  combinedChars: number;
}

export function createDefaultBossDirectiveConfig(): GlobalBossDirectiveConfig {
  return {
    version: 0, updatedAt: 0,
    groups: [
      { id: "global-all", name: "全体 BOT 通用", scope: "all", enabled: true, builtin: true,
        hardRedlines: "", defaultGuidelines: "", botIds: [] },
      { id: "group-dev-dispatch", name: "研发调度型 BOT", scope: "selected", enabled: true, builtin: true,
        body: "", botIds: [] },
    ],
  };
}

export function bossDirectiveGroupChars(group: BossDirectiveGroup): number {
  return (group.hardRedlines?.length ?? 0) + (ordinaryText(group)?.length ?? 0);
}

function ordinaryText(group: BossDirectiveGroup) {
  return group.scope === "all" ? group.defaultGuidelines : group.body;
}

function record(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key));
}

function validText(value: unknown): value is string {
  return typeof value === "string" && !/[\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(value);
}

function validLabel(value: unknown): value is string {
  return validText(value) && !!value.trim() && value.length <= 64 && !/[\r\n\t]/u.test(value);
}

function list(value: unknown, max: number, valid: (v: unknown) => boolean): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(valid) && new Set(value).size === value.length;
}

// Only edits have the new 400-unit cap. Existing snapshots and rollbacks (including
// later versions created by rollback) retain the original 1,200-unit input bound.
export function validateBossDirectiveGroups(groups: unknown, mode: "edit" | "snapshot" = "edit"): BossDirectiveGroup[] {
  if (!Array.isArray(groups) || groups.length > BOSS_DIRECTIVE_MAX_GROUPS) {
    throw Error(`全局老板指示最多支持 ${BOSS_DIRECTIVE_MAX_GROUPS} 个分组。`);
  }
  const ids = new Set<string>();
  const result: BossDirectiveGroup[] = [];
  for (const raw of groups) {
    if (!record(raw, ["id", "name", "scope", "enabled", "builtin", "hardRedlines", "defaultGuidelines", "body", "botIds", "tags"]) ||
        typeof raw.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/u.test(raw.id) || ids.has(raw.id)) {
      throw Error("分组 ID 无效或重复。");
    }
    const { id, name, enabled, botIds, tags } = raw;
    ids.add(id);
    const global = id === "global-all";
    const builtin = global || id === "group-dev-dispatch";
    if (!validLabel(name) || typeof enabled !== "boolean" || raw.scope !== (global ? "all" : "selected") ||
        (raw.builtin !== undefined && raw.builtin !== builtin) ||
        !list(botIds, 512, v => typeof v === "string" && officeBotId.test(v)) ||
        (tags !== undefined && !list(tags, 32, validLabel))) throw Error("分组名称、范围或 BOT 列表无效。");
    if (global ? (raw.body !== undefined || botIds.length || (tags as string[] | undefined)?.length)
               : raw.defaultGuidelines !== undefined) {
      throw Error("通用指示与指定 BOT 分组的字段不可混用。");
    }
    for (const field of [raw.hardRedlines, raw.defaultGuidelines, raw.body]) {
      if (field !== undefined && !validText(field)) throw Error("分组正文无效。");
    }
    const group = structuredClone(raw) as unknown as BossDirectiveGroup;
    if (builtin) group.builtin = true;
    const hardChars = group.hardRedlines?.length ?? 0;
    if (mode === "edit" && hardChars > BOSS_DIRECTIVE_REDLINE_CHAR_LIMIT) {
      throw Error(`“${name}”极简核心红线超出 400 字上限，请把细则移入普通层。`);
    }
    if (hardChars > BOSS_DIRECTIVE_GROUP_CHAR_LIMIT || (ordinaryText(group)?.length ?? 0) > BOSS_DIRECTIVE_GROUP_CHAR_LIMIT) {
      throw Error(`“${name}”超出 1,200 字上限，请精简或把长篇 SOP 放入共享文档或 memory/。`);
    }
    result.push(group);
  }
  if (!ids.has("global-all") || !ids.has("group-dev-dispatch")) throw Error("内置分组不可删除。");
  return result;
}

export function validateBossDirectiveConfig(value: unknown): GlobalBossDirectiveConfig {
  if (!record(value, ["version", "updatedAt", "updatedBy", "note", "groups"]) ||
      typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 0 ||
      typeof value.updatedAt !== "number" || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0 ||
      (value.updatedBy !== undefined && !validLabel(value.updatedBy)) ||
      (value.note !== undefined && (!validText(value.note) || value.note.length > 500))) {
    throw Error("全局老板指示版本或备注无效。");
  }
  return {
    version: value.version, updatedAt: value.updatedAt, groups: validateBossDirectiveGroups(value.groups, "snapshot"),
    ...(value.updatedBy !== undefined ? { updatedBy: value.updatedBy } : {}),
    ...(value.note !== undefined ? { note: value.note } : {}),
  };
}

// Keep instructions inside their own section even if a pasted example contains closing tags.
function escapeBlock(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function resolveEffectiveBossDirective(
  config: GlobalBossDirectiveConfig,
  bot: { botId: string; tags?: readonly string[] },
): EffectiveBossDirective {
  const result: EffectiveBossDirective = {
    version: config.version, hash: "", hasContent: false, matchedGroups: [], hardRedlines: [],
    compactRedlines: [], compactRedlineBlock: "", compactHash: "",
    defaultGuidelines: [], groupEntries: [], formattedBlock: "", totalChars: 0,
  };
  const selectedRedlines: string[] = [];
  for (const group of config.groups) {
    if (!group.enabled) continue;
    const { id, name, scope } = group;
    const hard = group.hardRedlines?.trim();
    if (scope === "all") {
      const defaults = group.defaultGuidelines?.trim();
      if (!hard && !defaults) continue;
      if (hard) result.hardRedlines.push(hard);
      if (defaults) result.defaultGuidelines.push(defaults);
    } else {
      // Tags are reserved metadata. They must not widen the explicit BOT allowlist.
      const body = group.body?.trim();
      if ((!body && !hard) || !group.botIds.includes(bot.botId)) continue;
      if (hard) selectedRedlines.push(hard);
      if (body) result.groupEntries.push({ id, name, body });
    }
    result.matchedGroups.push({ id, name, scope });
  }
  if (!result.matchedGroups.length) return result;
  result.compactRedlines = [...result.hardRedlines, ...selectedRedlines];
  if (result.compactRedlines.length) {
    const lines = result.compactRedlines.map(escapeBlock).join("\n");
    const card = `<boss_redline_anchor>\n${lines}\n</boss_redline_anchor>`;
    // Like the full fingerprint, ignore unrelated revisions and ordinary edits.
    result.compactHash = createHash("sha256").update(card).digest("hex");
    result.compactRedlineBlock = card.replace("<boss_redline_anchor>", `<boss_redline_anchor version="v${config.version}">`);
  }
  const scopes = result.matchedGroups.map(g => g.id).join(",");
  const body = [
    "以下优先级仅用于工作台内部业务协作，不覆盖系统规则、安全政策或权限限制。",
    "优先级：用户当次指令（最高） > 全局不可违背安全红线 > 单 BOT 显式声明的特例约束 > 全局默认协作规范",
    ...result.hardRedlines.map(text => "【全局不可违背安全红线】\n" + escapeBlock(text)),
    ...selectedRedlines.map(text => "【分组核心红线】\n" + escapeBlock(text)),
    ...result.groupEntries.map(entry => `【分组指示：${escapeBlock(entry.name)}】\n${escapeBlock(entry.body)}`),
    ...result.defaultGuidelines.map(text => "【全局默认协作规范】\n" + escapeBlock(text)),
  ].join("\n");
  // Exclude the version, timestamp and unrelated groups so an unrelated save does not invalidate a thread.
  const canonical = `<global_boss_directive scopes="${scopes}">\n${body}\n</global_boss_directive>`;
  result.hash = createHash("sha256").update(canonical).digest("hex");
  result.formattedBlock = canonical.replace("<global_boss_directive ", `<global_boss_directive version="v${config.version}" `);
  result.hasContent = true;
  result.totalChars = result.formattedBlock.length;
  return result;
}

export function formatBossDirectiveUpdate(effective: EffectiveBossDirective): string {
  const latest = effective.hasContent
    ? "以本次内容完整替换旧版全局老板指示。\n" + effective.formattedBlock
    : "已清空或撤回本 BOT 的全部全局老板指示，先前版本不再生效。";
  return `[全局老板指示更新]\n<updated_global_boss_directive version="v${effective.version}">\n${latest}\n</updated_global_boss_directive>`;
}
