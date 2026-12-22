/**
 * Shared types, timezone-accurate scheduler, Chinese formatters, and quiet-heartbeat parser
 * for Codex Workbench Automations.
 * Must stay dependency-free of Node.js built-ins so browser bundles can import it directly.
 */

import { stripQuietMarker } from "./bot-quiet.js";

export const DEFAULT_AUTOMATION_TIMEZONE = "Asia/Shanghai";
export const MAX_AUTOMATION_PROMPT_CHARS = 12_000;
export const MAX_AUTOMATION_NAME_CHARS = 120;
export const MAX_AUTOMATIONS_COUNT = 200;
export const MAX_RUNS_PER_AUTOMATION = 50;
export const MAX_TOTAL_RUNS = 2_000;
export const MAX_AUTOMATION_STEPS = 8;
export const MAX_AUTOMATION_STEP_ID_CHARS = 64;
export const MAX_AUTOMATION_STEP_NAME_CHARS = 80;
export const MAX_AUTOMATION_STEP_PROMPT_CHARS = 4_000;
export const MAX_AUTOMATION_STEP_SUMMARY_CHARS = 600;
export const MIN_AUTOMATION_STEP_TIMEOUT_SEC = 10;
export const MAX_AUTOMATION_STEP_TIMEOUT_SEC = 3_600;

export const AUTOMATION_STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const STEP_MACHINE_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/u;
const STEP_ALLOWED_KEYS = new Set(["id", "name", "prompt", "machineId", "onError", "timeoutSec"]);
const STEP_PLACEHOLDER_RE = /\{\{\s*(prev\.summary|steps\.([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.summary)\s*\}\}/gu;

export type AutomationStepErrorPolicy = "stop" | "continue";
export type AutomationStepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";

export interface AutomationStep {
  id: string;
  name: string;
  prompt: string;
  machineId?: string;
  onError?: AutomationStepErrorPolicy;
  timeoutSec?: number;
}

export interface AutomationRunStepRecord {
  stepId: string;
  name: string;
  machineId: string;
  status: AutomationStepStatus;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  threadId?: string | null;
  turnId?: string | null;
  summary?: string | null;
  error?: string | null;
}

export type AutomationScheduleMode = "preset" | "cron" | "rrule";
export type AutomationPresetKind =
  | "hourly"
  | "every_n_hours"
  | "daily"
  | "weekdays"
  | "weekly"
  | "interval_minutes";

export interface AutomationSchedule {
  mode: AutomationScheduleMode;
  preset?: AutomationPresetKind;
  /** Hour interval (1..24) for every_n_hours, or minute interval (1..180) for interval_minutes. */
  interval?: number;
  /** Minute within the hour (0..59) for hourly / every_n_hours. */
  minute?: number;
  /** Wall-clock time "HH:MM" for daily / weekdays / weekly. */
  time?: string;
  /** Days of week (0=Sunday .. 6=Saturday) for weekly. */
  days?: number[];
  /** Standard 5-field cron expression: min hour dom month dow. */
  cron?: string;
  /** RFC 5545 RRULE string (with optional DTSTART line and optional RRULE: prefix). */
  rrule?: string;
}

export type AutomationSessionMode = "fresh" | "reuse";
export type AutomationRunTrigger = "scheduled" | "manual";
export type AutomationRunStatus =
  | "running"
  | "succeeded"
  | "silent"
  | "failed"
  | "offline"
  | "skipped_busy"
  | "interrupted";

export interface AutomationRecord {
  id: string;
  name: string;
  enabled: boolean;
  machineId: string;
  machineName?: string;
  projectId: string;
  projectName?: string;
  modelId: string;
  modelName?: string;
  reasoningEffort?: string | null;
  schedule: AutomationSchedule;
  timezone: string;
  sessionMode: AutomationSessionMode;
  targetThreadId?: string | null;
  prompt: string;
  steps?: AutomationStep[];
  /** Optional short slug of a migrated native Codex automation (for ~/.codex/automations/<id>/memory.md). */
  nativeAutomationId?: string | null;
  hasMemory?: boolean;
  quietHeartbeat?: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number | null;
  lastRunStatus?: AutomationRunStatus | null;
  lastRunThreadId?: string | null;
  lastRunError?: string | null;
  lastScheduledSlot?: string | null;
  nextRunAt?: number | null;
  /** Ephemeral live flag injected by backend when serializing. */
  running?: boolean;
}

export interface AutomationRunRecord {
  id: string;
  automationId: string;
  automationName?: string;
  machineId: string;
  threadId: string | null;
  turnId?: string | null;
  trigger: AutomationRunTrigger;
  status: AutomationRunStatus;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  modelId: string;
  modelName?: string;
  reasoningEffort?: string | null;
  decision?: "notify" | "dont_notify" | null;
  summary?: string | null;
  error?: string | null;
  slotKey?: string | null;
  steps?: AutomationRunStepRecord[];
}

export interface AutomationSaveInput {
  id?: string;
  name: string;
  enabled: boolean;
  machineId: string;
  machineName?: string;
  projectId: string;
  projectName?: string;
  modelId: string;
  modelName?: string;
  reasoningEffort?: string | null;
  schedule: AutomationSchedule;
  timezone?: string;
  sessionMode: AutomationSessionMode;
  targetThreadId?: string | null;
  prompt: string;
  steps?: AutomationStep[];
  nativeAutomationId?: string | null;
  hasMemory?: boolean;
  quietHeartbeat?: boolean;
}

const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const RRULE_BYDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sun..6=Sat
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    if (formatterCache.size > 64) {
      const oldest = formatterCache.keys().next().value;
      if (oldest) formatterCache.delete(oldest);
    }
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimezone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || !timeZone.trim() || timeZone.length > 64) return false;
  try {
    getFormatter(timeZone.trim());
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(ms: number, timeZone = DEFAULT_AUTOMATION_TIMEZONE): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") weekday = WEEKDAY_SHORT_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

export function zonedSlotKey(ms: number, timeZone = DEFAULT_AUTOMATION_TIMEZONE): string {
  const p = getZonedParts(ms, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

interface ParsedScheduleSpec {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number> | null; // null = wildcard
  months: Set<number> | null; // null = wildcard (1..12)
  dows: Set<number> | null; // null = wildcard (0..6, 0=Sun)
  /** For minute intervals like FREQ=MINUTELY;INTERVAL=30 or INTERVAL=180 */
  minuteStep?: number;
  untilMs?: number | null;
  dtstartMs?: number | null;
}

function parseCronField(raw: string, min: number, max: number, mapSevenToZero = false): Set<number> | null {
  const field = raw.trim();
  if (!field) return null;
  const out = new Set<number>();
  for (const token of field.split(",")) {
    const part = token.trim();
    if (!part) return null;
    const stepParts = part.split("/");
    if (stepParts.length > 2) return null;
    const rangeStr = stepParts[0]!;
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;

    let start: number;
    let end: number;
    if (rangeStr === "*") {
      start = min;
      end = max;
    } else if (rangeStr.includes("-")) {
      const bounds = rangeStr.split("-");
      if (bounds.length !== 2) return null;
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    } else {
      start = Number(rangeStr);
      end = stepParts.length === 2 ? max : start;
      if (!Number.isInteger(start)) return null;
    }
    const maxBound = mapSevenToZero ? Math.max(max, 7) : max;
    if (start < min || end > maxBound) return null;
    for (let v = start; v <= end; v += step) {
      out.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

function parseRruleDateUtc(value: string): number | null {
  // Format: YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/iu.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s, z] = match;
  if (z) {
    return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  }
  // Treat floating local RRULE timestamp as Asia/Shanghai (+08:00) fallback
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h) - 8, Number(mi), Number(s));
}

function parseRruleSpec(raw: string): { spec?: ParsedScheduleSpec; error?: string } {
  const lines = raw.trim().split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { error: "RRULE 不能为空。" };
  let rruleLine = "";
  let dtstartMs: number | null = null;
  for (const line of lines) {
    if (/^DTSTART[:;]/iu.test(line)) {
      const idx = line.indexOf(":");
      if (idx > 0) dtstartMs = parseRruleDateUtc(line.slice(idx + 1));
      continue;
    }
    if (/^RRULE:/iu.test(line)) {
      rruleLine = line.slice(6).trim();
    } else if (/^FREQ=/iu.test(line)) {
      rruleLine = line;
    }
  }
  if (!rruleLine) return { error: "RRULE 必须包含 FREQ=MINUTELY|HOURLY|DAILY|WEEKLY。" };

  const kv = new Map<string, string>();
  for (const pair of rruleLine.split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return { error: `RRULE 片段格式无效：${trimmed}` };
    kv.set(trimmed.slice(0, eq).toUpperCase(), trimmed.slice(eq + 1).trim());
  }

  const freq = kv.get("FREQ")?.toUpperCase();
  if (!freq || !["MINUTELY", "HOURLY", "DAILY", "WEEKLY"].includes(freq)) {
    return { error: "RRULE 仅支持 FREQ=MINUTELY、HOURLY、DAILY 或 WEEKLY。" };
  }

  let interval = 1;
  if (kv.has("INTERVAL")) {
    const n = Number(kv.get("INTERVAL"));
    if (!Number.isInteger(n) || n < 1 || n > 1440) return { error: "RRULE INTERVAL 必须为正整数。" };
    interval = n;
  }

  let untilMs: number | null = null;
  if (kv.has("UNTIL")) {
    untilMs = parseRruleDateUtc(kv.get("UNTIL")!);
    if (untilMs === null) return { error: "RRULE UNTIL 时间格式无效。" };
  }

  let byHour: Set<number> | null = null;
  if (kv.has("BYHOUR")) {
    byHour = new Set<number>();
    for (const part of kv.get("BYHOUR")!.split(",")) {
      const h = Number(part.trim());
      if (!Number.isInteger(h) || h < 0 || h > 23) return { error: "RRULE BYHOUR 取值应为 0-23。" };
      byHour.add(h);
    }
    if (!byHour.size) return { error: "RRULE BYHOUR 不能为空。" };
  }

  let byMinute: Set<number> | null = null;
  if (kv.has("BYMINUTE")) {
    byMinute = new Set<number>();
    for (const part of kv.get("BYMINUTE")!.split(",")) {
      const m = Number(part.trim());
      if (!Number.isInteger(m) || m < 0 || m > 59) return { error: "RRULE BYMINUTE 取值应为 0-59。" };
      byMinute.add(m);
    }
    if (!byMinute.size) return { error: "RRULE BYMINUTE 不能为空。" };
  }

  let byDay: Set<number> | null = null;
  if (kv.has("BYDAY")) {
    byDay = new Set<number>();
    for (const part of kv.get("BYDAY")!.split(",")) {
      const code = part.trim().toUpperCase();
      if (!(code in RRULE_BYDAY_MAP)) return { error: `RRULE BYDAY 不支持：${part}` };
      byDay.add(RRULE_BYDAY_MAP[code]!);
    }
    if (!byDay.size) return { error: "RRULE BYDAY 不能为空。" };
  }

  if (freq === "MINUTELY") {
    if (interval > 180) return { error: "MINUTELY 间隔最大支持 180 分钟。" };
    const minutes = new Set<number>();
    const hours = new Set<number>();
    for (let h = 0; h < 24; h++) hours.add(h);
    for (let m = 0; m < 60; m++) minutes.add(m);
    return {
      spec: {
        minutes: byMinute ?? minutes,
        hours: byHour ?? hours,
        doms: null,
        months: null,
        dows: byDay,
        minuteStep: interval,
        untilMs,
        dtstartMs,
      },
    };
  }

  if (freq === "HOURLY") {
    if (interval > 24) return { error: "HOURLY 间隔最大支持 24 小时。" };
    const hours = byHour ?? new Set(Array.from({ length: 24 }, (_, h) => h).filter((h) => h % interval === 0));
    const minutes = byMinute ?? new Set([0]);
    return {
      spec: {
        minutes,
        hours,
        doms: null,
        months: null,
        dows: byDay,
        untilMs,
        dtstartMs,
      },
    };
  }

  // DAILY or WEEKLY
  const hours = byHour ?? new Set([9]);
  const minutes = byMinute ?? new Set([0]);
  const dows = freq === "WEEKLY" ? (byDay ?? new Set([1])) : byDay;
  return {
    spec: {
      minutes,
      hours,
      doms: null,
      months: null,
      dows,
      untilMs,
      dtstartMs,
    },
  };
}

function compileSchedule(schedule: AutomationSchedule): { spec?: ParsedScheduleSpec; error?: string } {
  if (!schedule || typeof schedule !== "object") return { error: "调度规则不能为空。" };
  if (schedule.mode === "cron") {
    const expr = (schedule.cron ?? "").trim();
    const parts = expr.split(/\s+/u);
    if (parts.length !== 5) return { error: "Cron 表达式必须为 5 段（分 时 日 月 周）。" };
    const minutes = parseCronField(parts[0]!, 0, 59);
    const hours = parseCronField(parts[1]!, 0, 23);
    const doms = parts[2] === "*" ? null : parseCronField(parts[2]!, 1, 31);
    const months = parts[3] === "*" ? null : parseCronField(parts[3]!, 1, 12);
    const dows = parts[4] === "*" ? null : parseCronField(parts[4]!, 0, 6, true);
    if (!minutes) return { error: "Cron 分钟字段无效（0-59）。" };
    if (!hours) return { error: "Cron 小时字段无效（0-23）。" };
    if (parts[2] !== "*" && !doms) return { error: "Cron 日期字段无效（1-31）。" };
    if (parts[3] !== "*" && !months) return { error: "Cron 月份字段无效（1-12）。" };
    if (parts[4] !== "*" && !dows) return { error: "Cron 星期字段无效（0-7）。" };
    return { spec: { minutes, hours, doms, months, dows } };
  }

  if (schedule.mode === "rrule") {
    return parseRruleSpec(schedule.rrule ?? "");
  }

  if (schedule.mode === "preset") {
    const preset = schedule.preset;
    if (preset === "hourly") {
      const minute = schedule.minute ?? 0;
      if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { error: "每小时触发分钟需为 0-59。" };
      return {
        spec: {
          minutes: new Set([minute]),
          hours: new Set(Array.from({ length: 24 }, (_, h) => h)),
          doms: null,
          months: null,
          dows: null,
        },
      };
    }
    if (preset === "every_n_hours") {
      const interval = schedule.interval ?? 2;
      const minute = schedule.minute ?? 0;
      if (!Number.isInteger(interval) || interval < 1 || interval > 24) return { error: "小时间隔需为 1-24。" };
      if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { error: "触发分钟需为 0-59。" };
      return {
        spec: {
          minutes: new Set([minute]),
          hours: new Set(Array.from({ length: 24 }, (_, h) => h).filter((h) => h % interval === 0)),
          doms: null,
          months: null,
          dows: null,
        },
      };
    }
    if (preset === "interval_minutes") {
      const interval = schedule.interval ?? 30;
      if (!Number.isInteger(interval) || interval < 1 || interval > 180) return { error: "分钟间隔需为 1-180。" };
      return {
        spec: {
          minutes: new Set(Array.from({ length: 60 }, (_, m) => m)),
          hours: new Set(Array.from({ length: 24 }, (_, h) => h)),
          doms: null,
          months: null,
          dows: null,
          minuteStep: interval,
        },
      };
    }
    if (preset === "daily" || preset === "weekdays" || preset === "weekly") {
      const time = (schedule.time ?? "09:00").trim();
      const match = TIME_RE.exec(time);
      if (!match) return { error: "触发时间格式应为 HH:MM（如 09:00）。" };
      const hour = Number(match[1]);
      const minute = Number(match[2]);
      let dows: Set<number> | null = null;
      if (preset === "weekdays") {
        dows = new Set([1, 2, 3, 4, 5]);
      } else if (preset === "weekly") {
        const days = Array.isArray(schedule.days) ? schedule.days : [];
        if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
          return { error: "每周模式请至少选择一天（周日=0 至 周六=6）。" };
        }
        dows = new Set(days);
      }
      return {
        spec: {
          minutes: new Set([minute]),
          hours: new Set([hour]),
          doms: null,
          months: null,
          dows,
        },
      };
    }
    return { error: "不支持的调度预设类型。" };
  }

  return { error: "不支持的调度模式。" };
}

export function validateSchedule(
  schedule: AutomationSchedule,
  timezone = DEFAULT_AUTOMATION_TIMEZONE,
): string | null {
  if (!isValidTimezone(timezone)) return `时区无效：${timezone}`;
  const compiled = compileSchedule(schedule);
  return compiled.error ?? null;
}

/**
 * Compute the earliest run timestamp strictly after `afterMs` (rounded up to the next full minute),
 * evaluated strictly in the specified IANA `timezone` (default Asia/Shanghai).
 */
export function computeNextRunAt(
  schedule: AutomationSchedule,
  timezone = DEFAULT_AUTOMATION_TIMEZONE,
  afterMs = Date.now(),
): number | null {
  if (!isValidTimezone(timezone)) return null;
  const { spec } = compileSchedule(schedule);
  if (!spec) return null;

  const baseAfter = spec.dtstartMs && spec.dtstartMs > afterMs ? spec.dtstartMs - 60_000 : afterMs;
  // Start from the next whole minute strictly greater than baseAfter
  let cursor = Math.floor(baseAfter / 60_000) * 60_000 + 60_000;
  const maxCursor = cursor + 366 * 24 * 60 * 60_000;
  const hardLimit = spec.untilMs !== undefined && spec.untilMs !== null
    ? Math.min(maxCursor, spec.untilMs)
    : maxCursor;

  // Bounded fast-stepping scan across zoned minutes (typically finishes in <20 iterations)
  let iterations = 0;
  while (cursor <= hardLimit && iterations < 550_000) {
    iterations += 1;
    const p = getZonedParts(cursor, timezone);
    if (spec.months && !spec.months.has(p.month)) {
      // Jump ahead by ~24h (or remaining hours in day)
      const remMins = (24 - p.hour) * 60 - p.minute;
      cursor += Math.max(1, remMins) * 60_000;
      continue;
    }
    const domMatch = !spec.doms || spec.doms.has(p.day);
    const dowMatch = !spec.dows || spec.dows.has(p.weekday);
    // Standard cron OR semantics when both dom and dow are restricted
    const dayMatches = spec.doms && spec.dows ? (domMatch || dowMatch) : (domMatch && dowMatch);
    if (!dayMatches) {
      const remMins = (24 - p.hour) * 60 - p.minute;
      cursor += Math.max(1, remMins) * 60_000;
      continue;
    }
    if (!spec.hours.has(p.hour)) {
      const remMins = 60 - p.minute;
      cursor += Math.max(1, remMins) * 60_000;
      continue;
    }
    if (spec.minuteStep) {
      const totalMins = p.hour * 60 + p.minute;
      if (totalMins % spec.minuteStep === 0 && spec.minutes.has(p.minute)) {
        return cursor;
      }
      cursor += 60_000;
      continue;
    }
    if (spec.minutes.has(p.minute)) {
      return cursor;
    }
    cursor += 60_000;
  }
  return null;
}

export function formatScheduleLabel(schedule: AutomationSchedule): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  if (schedule.mode === "preset") {
    if (schedule.preset === "hourly") {
      const m = schedule.minute ?? 0;
      return m === 0 ? "每小时整点" : `每小时第 ${pad(m)} 分`;
    }
    if (schedule.preset === "every_n_hours") {
      const n = schedule.interval ?? 2;
      const m = schedule.minute ?? 0;
      return m === 0 ? `每 ${n} 小时` : `每 ${n} 小时（第 ${pad(m)} 分）`;
    }
    if (schedule.preset === "interval_minutes") {
      return `每 ${schedule.interval ?? 30} 分钟`;
    }
    if (schedule.preset === "daily") {
      return `每天 ${schedule.time || "09:00"}`;
    }
    if (schedule.preset === "weekdays") {
      return `工作日 ${schedule.time || "09:00"}`;
    }
    if (schedule.preset === "weekly") {
      const days = [...new Set(schedule.days ?? [])].sort((a, b) => a - b);
      if (days.length === 7) return `每天 ${schedule.time || "09:00"}`;
      const labels = days.map((d) => WEEKDAY_ZH[d] ?? "").filter(Boolean).join("、");
      return `每${labels || "周一"} ${schedule.time || "09:00"}`;
    }
  }
  if (schedule.mode === "cron") {
    return `Cron · ${(schedule.cron ?? "").trim()}`;
  }
  if (schedule.mode === "rrule") {
    const parsed = parseRruleSpec(schedule.rrule ?? "");
    if (!parsed.spec) return `RRULE · ${(schedule.rrule ?? "").trim().slice(0, 40)}`;
    const s = parsed.spec;
    if (s.minuteStep) {
      if (s.minuteStep >= 60 && s.minuteStep % 60 === 0) return `每 ${s.minuteStep / 60} 小时`;
      return `每 ${s.minuteStep} 分钟`;
    }
    const hrs = [...s.hours].sort((a, b) => a - b);
    const mins = [...s.minutes].sort((a, b) => a - b);
    if (hrs.length === 24 && mins.length === 1 && !s.dows) {
      return mins[0] === 0 ? "每小时整点" : `每小时第 ${pad(mins[0]!)} 分`;
    }
    if (hrs.length > 1 && hrs.length < 24 && mins.length === 1 && !s.dows) {
      const step = hrs[1]! - hrs[0]!;
      const uniform = step > 0 && hrs.every((h, idx) => h === idx * step) && 24 % step === 0;
      if (uniform) return mins[0] === 0 ? `每 ${step} 小时` : `每 ${step} 小时（第 ${pad(mins[0]!)} 分）`;
      return `每天 ${hrs.map((h) => `${pad(h)}:${pad(mins[0]!)}`).join("、")}`;
    }
    const times = hrs.flatMap((h) => mins.map((m) => `${pad(h)}:${pad(m)}`));
    const timeText = times.length <= 4 ? times.join("、") : `${times.slice(0, 3).join("、")} 等 ${times.length} 次`;
    if (!s.dows || s.dows.size === 7) return `每天 ${timeText}`;
    const dows = [...s.dows].sort((a, b) => a - b);
    if (dows.join(",") === "1,2,3,4,5") return `工作日 ${timeText}`;
    return `${dows.map((d) => WEEKDAY_ZH[d]).join("、")} ${timeText}`;
  }
  return "自定义调度";
}

/**
 * Convert a native Codex RRULE string to the cleanest AutomationSchedule representation.
 */
export function scheduleFromNativeRrule(rawRrule: string): AutomationSchedule {
  const trimmed = rawRrule.trim();
  const parsed = parseRruleSpec(trimmed);
  if (!parsed.spec) {
    return { mode: "rrule", rrule: trimmed };
  }
  const s = parsed.spec;
  const pad = (n: number) => String(n).padStart(2, "0");
  // Keep UNTIL / DTSTART / multi-time RRULEs as exact RRULE mode so nothing is lost
  if (s.untilMs || s.dtstartMs) {
    return { mode: "rrule", rrule: trimmed };
  }
  if (s.minuteStep) {
    if (s.minuteStep === 60) return { mode: "preset", preset: "hourly", minute: 0 };
    if (s.minuteStep % 60 === 0 && s.minuteStep <= 24 * 60) {
      return { mode: "preset", preset: "every_n_hours", interval: s.minuteStep / 60, minute: 0 };
    }
    return { mode: "preset", preset: "interval_minutes", interval: s.minuteStep };
  }
  const hrs = [...s.hours].sort((a, b) => a - b);
  const mins = [...s.minutes].sort((a, b) => a - b);
  if (!s.dows && hrs.length === 24 && mins.length === 1) {
    return { mode: "preset", preset: "hourly", minute: mins[0]! };
  }
  if (!s.dows && hrs.length > 1 && hrs.length < 24 && mins.length === 1) {
    const step = hrs[1]! - hrs[0]!;
    if (step > 0 && hrs.every((h, idx) => h === idx * step) && 24 % step === 0) {
      return { mode: "preset", preset: "every_n_hours", interval: step, minute: mins[0]! };
    }
  }
  if (hrs.length === 1 && mins.length === 1) {
    const time = `${pad(hrs[0]!)}:${pad(mins[0]!)}`;
    if (!s.dows || s.dows.size === 7) {
      return { mode: "preset", preset: "daily", time };
    }
    const dows = [...s.dows].sort((a, b) => a - b);
    if (dows.join(",") === "1,2,3,4,5") {
      return { mode: "preset", preset: "weekdays", time };
    }
    return { mode: "preset", preset: "weekly", days: dows, time };
  }
  // Multi-hour or multi-minute (e.g. BYHOUR=18;BYMINUTE=30,40,50) -> keep exact RRULE
  return { mode: "rrule", rrule: trimmed };
}

export function formatEngineTag(modelId: string, modelName?: string): { engine: string; label: string; isGemini: boolean } {
  const colon = modelId.indexOf(":");
  const provider = colon > 0 ? modelId.slice(0, colon) : "codex";
  const rawModel = colon > 0 ? modelId.slice(colon + 1) : modelId;
  const engine = provider === "openlux" ? "OpenLux" : provider === "gemini-web" ? "Gemini Web" : provider === "antigravity"
    ? "Antigravity"
    : provider === "pi"
      ? "Pi Agent"
      : provider === "codex-cli"
        ? "Codex CLI"
        : provider === "opencode" ? "OpenCode" : "Codex";
  const label = modelName?.trim() || rawModel;
  const isGemini = provider === "antigravity" || provider === "gemini-web" || /gemini/iu.test(rawModel) || /gemini/iu.test(label);
  return { engine, label, isGemini };
}

const HEARTBEAT_TAG_RE = /<heartbeat\b[^>]*>[\s\S]*?<decision>\s*(DONT_NOTIFY|NOTIFY)\s*<\/decision>[\s\S]*?<\/heartbeat>/iu;
const HEARTBEAT_DECISION_ONLY_RE = /<decision>\s*(DONT_NOTIFY|NOTIFY)\s*<\/decision>/iu;

/**
 * Parse quiet heartbeat directives (`<heartbeat><decision>DONT_NOTIFY</decision></heartbeat>`
 * or trailing `NO_REPLY`) so healthy silent checks are recorded as `silent` success instead of failure.
 */
export function parseHeartbeatDecision(rawText: string): {
  silent: boolean;
  decision: "notify" | "dont_notify" | null;
  cleanText: string;
} {
  const text = (rawText ?? "").trim();
  if (!text) return { silent: false, decision: null, cleanText: "" };

  const tagMatch = HEARTBEAT_TAG_RE.exec(text) ?? HEARTBEAT_DECISION_ONLY_RE.exec(text);
  if (tagMatch) {
    const decisionWord = (tagMatch[1] ?? "").toUpperCase();
    const cleaned = text.replace(HEARTBEAT_TAG_RE, "").replace(HEARTBEAT_DECISION_ONLY_RE, "").trim();
    if (decisionWord === "DONT_NOTIFY") {
      return { silent: true, decision: "dont_notify", cleanText: cleaned };
    }
    return { silent: false, decision: "notify", cleanText: cleaned };
  }

  const quiet = stripQuietMarker(text);
  if (quiet.hadMarker && !quiet.text.trim()) {
    return { silent: true, decision: "dont_notify", cleanText: "" };
  }
  return { silent: false, decision: quiet.hadMarker ? "dont_notify" : "notify", cleanText: quiet.text || text };
}

const REMOTE_URL_PRESERVE_RE = /\b(?:https?|wss?):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/giu;
const FILE_URL_PATH_RE = /\bfile:\/\/\/[^\s,;)\]"'<>，。；！？]+/giu;
const POSIX_LOCAL_PATH_RE =
  /(?<![A-Za-z0-9_./-])\/(?:Users|home|private|var|tmp|opt|Volumes|root|mnt|media|srv|Applications|Library|etc)\/[^\s,;)\]"'<>，。；！？]+/gu;
const TILDE_LOCAL_PATH_RE = /(?<![A-Za-z0-9_.\/~-])~\/[^\s,;)\]"'<>，。；！？]+/gu;
const WIN_DRIVE_PATH_RE = /(?<![A-Za-z0-9_./-])[A-Za-z]:[\\/][^\s,;)\]"'<>，。；！？]+/gu;
const WIN_UNC_PATH_RE = /(?<![A-Za-z0-9_\\])\\\\[A-Za-z0-9._-]+\\[^\s,;)\]"'<>，。；！？]+/gu;

/**
 * Strip local filesystem paths and collapse whitespace before persisting short run summaries on Relay.
 */
export function sanitizeAutomationText(text: string, maxChars = 240): string {
  const preservedUrls: string[] = [];
  const withoutNulls = (text ?? "")
    .replace(/\u0000/gu, "")
    .replace(/```[\s\S]*?```/gu, "（已略去代码块）")
    .replace(REMOTE_URL_PRESERVE_RE, (matched) => {
      const idx = preservedUrls.length;
      preservedUrls.push(matched);
      return `\u0000AUTOURL_${idx}\u0000`;
    });
  const cleaned = withoutNulls
    .replace(FILE_URL_PATH_RE, "[本机路径]")
    .replace(POSIX_LOCAL_PATH_RE, "[本机路径]")
    .replace(TILDE_LOCAL_PATH_RE, "[本机路径]")
    .replace(WIN_DRIVE_PATH_RE, "[本机路径]")
    .replace(WIN_UNC_PATH_RE, "[本机路径]")
    .replace(/\u0000AUTOURL_(\d+)\u0000/gu, (_m, idx) => preservedUrls[Number(idx)] ?? "")
    .replace(/\r?\n+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

export function formatZonedDateTime(ms: number | null | undefined, timeZone = DEFAULT_AUTOMATION_TIMEZONE): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  try {
    const p = getZonedParts(ms, timeZone);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
  } catch {
    return "—";
  }
}

export function pickPreferredGeminiModelId(
  models: ReadonlyArray<{ id: string; providerId?: string; displayName?: string }>,
): string | null {
  const preferred = [
    "antigravity:gemini-4-neon-high",
    "antigravity:gemini-4-neon-medium",
    "antigravity:gemini-4-neon",
    "antigravity:gemini-4-carbon-high",
    "antigravity:gemini-4-carbon-medium",
    "antigravity:gemini-4-hydrogen-high",
  ];
  for (const id of preferred) {
    if (models.some((m) => m.id === id)) return id;
  }
  const anyAgyGemini = models.find((m) => m.id.startsWith("antigravity:") && /gemini/iu.test(m.id));
  if (anyAgyGemini) return anyAgyGemini.id;
  const anyAgy = models.find((m) => m.id.startsWith("antigravity:") || m.providerId === "antigravity");
  if (anyAgy) return anyAgy.id;
  return models[0]?.id ?? null;
}

/**
 * Validate and normalize optional multi-step pipeline definitions.
 * Keeps absent/empty steps backward-compatible with single-step automations.
 */
export function validateAutomationSteps(
  rawSteps: unknown,
): { steps?: AutomationStep[]; error?: string } {
  if (rawSteps === undefined || rawSteps === null) {
    return {};
  }
  if (!Array.isArray(rawSteps)) {
    return { error: "流水线步骤必须是数组。" };
  }
  if (rawSteps.length === 0) {
    return { steps: [] };
  }
  if (rawSteps.length > MAX_AUTOMATION_STEPS) {
    return { error: `流水线步骤最多支持 ${MAX_AUTOMATION_STEPS} 步。` };
  }

  const seenIds = new Set<string>();
  const normalized: AutomationStep[] = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { error: `第 ${i + 1} 步配置无效。` };
    }
    const obj = raw as Record<string, unknown>;
    if (Object.keys(obj).some((key) => !STEP_ALLOWED_KEYS.has(key))) {
      return { error: `第 ${i + 1} 步包含不允许的参数字段。` };
    }
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id || id.length > MAX_AUTOMATION_STEP_ID_CHARS || !AUTOMATION_STEP_ID_RE.test(id)) {
      return { error: `第 ${i + 1} 步 ID 格式无效（仅支持字母、数字、点、短横线或下划线）。` };
    }
    if (seenIds.has(id)) {
      return { error: `步骤 ID「${id}」重复，每步 ID 必须唯一。` };
    }
    seenIds.add(id);

    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name || name.length > MAX_AUTOMATION_STEP_NAME_CHARS) {
      return { error: `第 ${i + 1} 步名称不能为空且不超过 ${MAX_AUTOMATION_STEP_NAME_CHARS} 字。` };
    }

    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_AUTOMATION_STEP_PROMPT_CHARS) {
      return { error: `第 ${i + 1} 步提示词不能为空且不超过 ${MAX_AUTOMATION_STEP_PROMPT_CHARS} 字。` };
    }

    let machineId: string | undefined;
    if (obj.machineId !== undefined && obj.machineId !== null && obj.machineId !== "") {
      if (typeof obj.machineId !== "string" || !STEP_MACHINE_ID_RE.test(obj.machineId.trim())) {
        return { error: `第 ${i + 1} 步目标设备 ID 格式无效。` };
      }
      machineId = obj.machineId.trim();
    }

    let onError: AutomationStepErrorPolicy = "stop";
    if (obj.onError !== undefined && obj.onError !== null) {
      if (obj.onError !== "stop" && obj.onError !== "continue") {
        return { error: `第 ${i + 1} 步失败策略无效（仅支持 stop 或 continue）。` };
      }
      onError = obj.onError;
    }

    let timeoutSec: number | undefined;
    if (obj.timeoutSec !== undefined && obj.timeoutSec !== null) {
      if (
        typeof obj.timeoutSec !== "number" ||
        !Number.isInteger(obj.timeoutSec) ||
        obj.timeoutSec < MIN_AUTOMATION_STEP_TIMEOUT_SEC ||
        obj.timeoutSec > MAX_AUTOMATION_STEP_TIMEOUT_SEC
      ) {
        return {
          error: `第 ${i + 1} 步超时秒数需为 ${MIN_AUTOMATION_STEP_TIMEOUT_SEC}–${MAX_AUTOMATION_STEP_TIMEOUT_SEC} 的整数。`,
        };
      }
      timeoutSec = obj.timeoutSec;
    }

    normalized.push({
      id,
      name,
      prompt,
      ...(machineId ? { machineId } : {}),
      onError,
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    });
  }

  return { steps: normalized };
}

/**
 * Single-pass literal placeholder replacement for `{{prev.summary}}` and `{{steps.<id>.summary}}`.
 * Uses a replacer callback and never evaluates expressions or re-scans injected output.
 */
export function interpolateAutomationStepPrompt(
  template: string,
  executedSteps: ReadonlyArray<{ stepId: string; summary?: string | null }>,
  currentIndex: number,
): string {
  const priorSteps = executedSteps.slice(0, Math.max(0, currentIndex));
  const byId = new Map<string, string>();
  for (const s of priorSteps) {
    byId.set(s.stepId, typeof s.summary === "string" ? s.summary : "");
  }
  const prevSummary =
    currentIndex > 0 && priorSteps[currentIndex - 1]
      ? (typeof priorSteps[currentIndex - 1]!.summary === "string" ? priorSteps[currentIndex - 1]!.summary! : "")
      : "";

  return template.replace(STEP_PLACEHOLDER_RE, (_full, expr: string, stepId?: string) => {
    if (expr === "prev.summary") {
      return prevSummary;
    }
    if (stepId) {
      return byId.get(stepId) ?? "";
    }
    return "";
  });
}
