import { randomUUID } from "node:crypto";
import { ExternalWatchStore, prepareExternalWatch, validateExternalWatchInput, type ExternalFileWatchRecord } from "./external-artifact-watcher.js";
import { createEgoWebAgentDriver, validateWebAgentDispatch, validateWebAgentUrl, validateSpaceId, type WebAgentDispatchInput, type WebAgentBrowserDriver } from "./web-agent-gateway.js";
import { WebAgentSessionLedger, type WebAgentSessionRecord } from "./web-agent-ledger.js";
import { constants, lstatSync, readFileSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isTaskItemId } from "../shared/task-items.js";
import { isThreadId } from "./protocol.js";
import {
  WorkbenchDispatchClient,
  createWorkbenchDispatchMcp,
  detectBotThreadId, detectBotId,
  type WorkbenchDispatchConnection,
  type WorkbenchDispatchMcpOptions,
} from "./workbench-dispatch-mcp.js";

const MAX_INPUT_FILE_BYTES = 256 * 1024;

export interface WorkbenchCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin?: () => string;
  cwd?: string;
  /** Override local queue location in isolated runs. */
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  webAgentDriver?: WebAgentBrowserDriver;
  createConnection?: () => WorkbenchDispatchConnection;
  mcpOptions?: WorkbenchDispatchMcpOptions;
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "h",
  "json",
  "full",
  "interrupt",
  "no-wait",
  "same-turn",
  "all-bots",
  "online-only",
  "include-archive",
  "unread-only",
  "accept-existing", "dry-run", "keep-space", "force", "no-workspace",
]);

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const args = [...argv];
  if (args[0] === "orchestration") {
    args.shift();
  }
  let command = "";
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  const pushFlag = (key: string, val: string) => {
    const existing = flags.get(key);
    if (existing) existing.push(val);
    else flags.set(key, [val]);
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      booleans.add("help");
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key) && (val === "" || val === "true")) {
          booleans.add(key);
        } else {
          pushFlag(key, val);
        }
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        const next = args[i + 1];
        if (next === "true" || next === "false") {
          i += 1;
          if (next === "true") booleans.add(key);
        } else {
          booleans.add(key);
        }
        continue;
      }
      const next = args[i + 1];
      if (next === undefined || ((command === "web-agent" || command.startsWith("web-agent-") || ["bot-send", "bot-inbox", "bot-reply"].includes(command)) && next.startsWith("--"))) {
        throw new Error(`参数 --${key} 缺少取值。`);
      }
      i += 1;
      pushFlag(key, next);
      continue;
    }
    if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags, booleans };
}

function firstFlag(parsed: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const values = parsed.flags.get(name);
    if (values && values.length > 0) {
      return values[values.length - 1];
    }
  }
  return undefined;
}

function allFlags(parsed: ParsedArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const values = parsed.flags.get(name);
    if (values) out.push(...values);
  }
  return out;
}

function intFlag(parsed: ParsedArgs, ...names: string[]): number | undefined {
  const raw = firstFlag(parsed, ...names);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/u.test(raw.trim())) {
    throw new Error(`参数 --${names[0]} 需要整数，收到：${raw}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`参数 --${names[0]} 超出安全整数范围。`);
  }
  return n;
}

function stripWorkerPrefix(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^(?:worker|dispatch|thread):/iu, "");
  return stripped || undefined;
}

function readTextOrFileFlag(
  parsed: ParsedArgs,
  io: WorkbenchCliIo,
  textKeys: readonly string[],
  fileKeys: readonly string[],
  label: string,
): string | undefined {
  const direct = firstFlag(parsed, ...textKeys);
  const fileArg = firstFlag(parsed, ...fileKeys);
  if (direct !== undefined && fileArg !== undefined) {
    throw new Error(`${label} 不能同时指定文本参数与文件参数。`);
  }
  if (direct !== undefined) return direct;
  if (fileArg === undefined) return undefined;
  const target = fileArg.trim();
  if (!target) throw new Error(`${label} 文件路径不能为空。`);
  if (target === "-") {
    const readStdin = io.readStdin ?? (() => readFileSync(0, "utf8"));
    return readStdin();
  }
  const resolved = path.resolve(io.cwd ?? process.cwd(), target);
  const st = lstatSync(resolved);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`${label} 仅允许读取普通文件。`);
  }
  if (st.size > MAX_INPUT_FILE_BYTES) {
    throw new Error(`${label} 文件超过 ${MAX_INPUT_FILE_BYTES} 字节上限。`);
  }
  return readFileSync(resolved, "utf8");
}

function parseNeedsYouOptions(rawOptions: readonly string[]): Array<{ label: string; replyText?: string }> | undefined {
  if (rawOptions.length === 0) return undefined;
  return rawOptions.map((item) => {
    const sep = item.indexOf("::");
    if (sep < 0) {
      const label = item.trim();
      if (!label) throw new Error("--option 不能为空。");
      return { label };
    }
    const label = item.slice(0, sep).trim();
    const replyText = item.slice(sep + 2).trim();
    if (!label) throw new Error("--option 标签不能为空。");
    return replyText ? { label, replyText } : { label };
  });
}

export function renderWorkbenchHelp(): string {
  return [
    "workbench — Codex Task Deck 脚本化 Worker 调度与异步回信工具（Fire-and-Return，参考 orca 模式）",
    "",
    "用法：",
    "  workbench <command> [options]        （亦兼容 `workbench orchestration <command> [options]`）",
    "",
    "核心铁律（发完即停，严禁占用运行状态）：",
    "  1. 多行指令请先写入临时文件，通过 `--spec-file <path>` 或 `--body-file <path>` 传入，切勿使用 heredoc（<<）。",
    "  2. `worker-start` / `worker-send` 派发成功后会自动绑定当前 BOT 的 `[工作台异步回信]` 并秒级退出；",
    "     拿到回执后请**立即简短回复用户并结束本轮对话**，释放运行状态等待异步回信自动唤醒，严禁 sleep/定时器/循环轮询！",
    "",
    "Worker 调度命令：",
    "  worker-start   在指定设备与项目启动独立 Worker 子对话并自动登记异步回信",
    "                 --project <projectId> (--spec <text> | --spec-file <path|->) [--machine <machineId>]",
    "                 [--model <modelId>] [--effort <effort>] [--task <taskId>] [--title <taskLabel>] [--bot <botThreadId>] [--json]",
    "  worker-send    向已有 Worker 发送跟进/纠偏/强停改派指令并自动登记异步回信（别名：send）",
    "                 --worker <threadId> (--body <text> | --body-file <path|->)",
    "                 [--delivery <queue|steer|interrupt_and_send> | --interrupt] [--reason <text>]",
    "                 [--task <taskId>] [--title <taskLabel>] [--bot <botThreadId>] [--json]",
    "  worker-list    检索各设备已有 Worker 对话（别名：threads）",
    "                 [--query <kw>] [--machine <id>] [--project <name>] [--status <all|running|idle|waiting>] [--limit <n>] [--json]",
    "  worker-read    按需分段读取指定 Worker 消息（严禁在派单后循环轮询）",
    "                 --worker <threadId> [--limit <n>] [--from-end <n> | --index <n>] [--max-chars <n>] [--offset <n>] [--json]",
    "  worker-stop    独立中断正在运行的 Worker（不发新指令；别名：interrupt）",
    "                 --worker <threadId> [--reason <text>] [--no-wait] [--json]",
    "  watch          为外部后台脚本 Worker（如 gemini-ultra submit）注册工作台异步回信监视与任务关联",
    "                 --worker <workerUuid> [--bot <botThreadId>] [--task <taskId>] [--title <label>] [--json]",
    "                 [--watch-file <绝对路径> [--timeout-sec <30..86400>] [--expect <json|any>] [--accept-existing]]",
    "                 指定 --watch-file 时可省略 --worker，自动生成并持久化，由本机守护回信。",
    "                 [--cleanup-ego-space <id>] [--keep-space] [--web-agent-url <url>]",
    "  web-agent dispatch --target <gemini|dot> (--prompt <文字> | --prompt-file <path|->)",
    "                 [--resume <wa-编号|#taskSeq|taskId|别名> | --resume-title <标题>]",
    "                 [--session-label <别名>] [--session-title <标题>] [--task-seq <编号>]",
    "                 [--mode task|chat] [--model carbon|neon] [--workspace 名称|none | --no-workspace]",
    "                 [--space <id>] [--url <url>] [--attach <绝对路径>]... [--dry-run] [--json]",
    "                 [--watch-file <绝对路径> [--bot <uuid>] [--task <item-id>] [--title <标题>]",
    "                  [--timeout-sec <30..86400>] [--expect json|any] [--accept-existing] [--keep-space]]",
    "  web-agent sessions [--target <gemini|dot>] [--query <关键词>] [--limit <n>] [--json]",
    "  web-agent inspect --space <id> | close --space <id> [--force] | spaces [--json]",
    "                 兼容 web-agent-dispatch / web-agent-sessions / web-agent-inspect / web-agent-close / web-agent-spaces。",
    "  watch-list     只读查看本机待监控文件 [--bot <botThreadId>] [--json]",
    "  watch-cancel   取消本机文件监控，不撤销中心任务 --worker <workerUuid> [--json]",
    "  report-done    Worker 或后台脚本结束前向协调 BOT 异步邮箱与关联任务投递结构化结论（别名：worker-done）",
    "                 --worker <threadId> (--summary <text> | --summary-file <path|->)",
    "                 [--status <completed|failed|blocked|needs_you|interrupted>] [--commit <sha>]... [--rollback <cmd>]",
    "                 [--artifact <path_or_url>]... [--task <taskId>] [--bot <botThreadId>] [--json]",
    "",
    "任务条目命令（One Item per Deliverable）：",
    "  task-list      查询任务列表 [--query <kw>] [--status <all|active|closed|in_progress|needs_you|waiting|done>] [--all-bots] [--json]",
    "  task-create    创建任务条目 --title <title> [--desc <text>] [--done-means <text>] [--project-id <id>] [--machine <id>] [--json]",
    "  task-update    更新结论/状态 --task <taskId> [--status <done|needs_you|waiting|in_progress>] [--summary <text>]",
    "                 [--needs-you-question <q>] [--business-impact <t>] [--risk <t>] [--rollback <t>] [--option <label::reply>]... [--json]",
    "  task-comment   追加进度时间线 --task <taskId> --comment <text> [--summary <text>] [--worker <threadId>] [--json]",
    "",
    "目录、只读检索与定时任务命令：",
    "  projects       列出目标设备已注册项目与可用模型 [--machine <machineId>] [--json]",
    "  directory      查询全机群 BOT 通讯录与项目 3 行地图 [--query <kw>] [--machine <id>] [--online-only] [--json]",
    "  search-code    跨机 L1 只读代码检索 --query <kw> [--project <p>] [--machine <id>] [--limit <n>] [--json]",
    "  read-file      跨机 L1 只读文件读取 (--handle <h> | --machine <id> --project <p> --path <relPath>) [--offset <n>] [--max-chars <n>] [--json]",
    "  search-knowledge 检索集中结论库 --query <kw> [--project <name>] [--include-archive] [--limit <n>] [--json]",
    "  bot-send       内部邮件 --to-bot <名称或ID> [--machine <id>] --type handoff|question|status --title <标题> (--body <正文> | --body-file <路径|->)",
    "                 [--ref-task <任务ID>] [--artifact <路径>]... [--correlation <id>] [--idempotency-key <key>] [--boss-approved-ref <引用>] [--json]",
    "  bot-inbox      当前 BOT 的邮件与回执 [--unread-only] [--status <状态>] [--limit 20] [--json]",
    "  bot-reply      回复内部邮件 --mail <邮件ID> --status accepted|declined|done --summary <回执> [--linked-task <任务ID>] [--json]",
    "  ask-bot        跨 BOT 只读单跳咨询 --to <botNameOrId> (--question <text> | --question-file <path|->) [--machine <id>] [--json]",
    "  schedules      只读列出云端定时任务 [--query <kw>] [--machine <id>] [--enabled <true|false>] [--json]",
    "  schedule-pause / schedule-resume  受控暂停/恢复定时任务（仅限老板明确要求时） --id <id> --reason <text> [--json]",
  ].join("\n");
}

function formatConciseOutput(command: string, data: Record<string, unknown>): string {
  if (command === "worker-start") {
    const lines = [
      `ok: true`,
      `worker: ${String(data.threadId ?? "")}`,
      ...(data.taskId ? [`task: ${data.taskSeq ? `#${String(data.taskSeq)} ` : ""}${String(data.taskId)}${data.taskTitle ? ` (${String(data.taskTitle)})` : ""}`] : []),
      `dispatched: ${String(data.dispatched ?? (data.sent ? "sent" : "created_only"))}`,
      `model: ${String(data.modelId ?? "unknown")} · effort: ${String(data.reasoningEffort ?? "fixed/default")}`,
      ...(data.workerSelection ? [`selection: ${JSON.stringify(data.workerSelection)}`] : []),
      `notifyRegistered: ${String(Boolean(data.notifyRegistered))}`,
      `url: ${String(data.url ?? "")}`,
      `next: ${String(data.nextAction ?? "若已登记异步回信，请立即简短回复用户并结束本轮，切勿轮询等待。")}`,
    ];
    return lines.join("\n");
  }
  if (command === "worker-send" || command === "send") {
    const lines = [
      `ok: true`,
      `worker: ${String(data.threadId ?? "")}`,
      `deliveryMode: ${String(data.deliveryMode ?? "")} -> ${String(data.deliveryOutcome ?? data.dispatched ?? "")}`,
      ...(data.taskId ? [`task: ${data.taskSeq ? `#${String(data.taskSeq)} ` : ""}${String(data.taskId)}`] : []),
      `notifyRegistered: ${String(Boolean(data.notifyRegistered))}`,
      `url: ${String(data.url ?? "")}`,
      `next: ${String(data.nextAction ?? "请立即简短回复用户并结束本轮，切勿轮询等待。")}`,
    ];
    return lines.join("\n");
  }
  return JSON.stringify(data, null, 2);
}

interface WatchPlan {
  workerThreadId: string;
  botThreadId?: string;
  profileId?: string;
  taskId?: string;
  taskLabel?: string;
  detected: boolean;
  sameTurn: boolean;
  prepared?: ExternalFileWatchRecord;
}

async function planWatch(p: ParsedArgs, io: WorkbenchCliIo, dryRun: boolean): Promise<WatchPlan> {
  const get = (...keys: string[]) => firstFlag(p, ...keys);
  const watchFile = get("watch-file");
  const workerArg = get("worker", "thread", "thread-id") ?? (p.command === "watch" ? p.positionals[0] : undefined);
  const workerThreadId = workerArg === undefined && watchFile !== undefined ? randomUUID() : stripWorkerPrefix(workerArg);
  if (!isThreadId(workerThreadId)) throw Error("请通过 --worker <uuid> 提供有效的 Worker UUID。");
  const explicitBot = get("bot", "notify-bot"), taskId = get("task", "task-id")?.trim();
  if (explicitBot !== undefined && !isThreadId(stripWorkerPrefix(explicitBot))) throw Error("--bot 必须是有效 UUID。");
  if (taskId !== undefined && !isTaskItemId(taskId)) throw Error("关联任务 ID 格式无效（应为 item-<uuid>）。");
  const cwd = io.cwd ?? process.cwd(), env = io.env ?? process.env;
  const botThreadId = stripWorkerPrefix(explicitBot) ?? (dryRun ? undefined : detectBotThreadId(cwd, env));
  const profileId = botThreadId || dryRun ? undefined : detectBotId(cwd, env);
  if (!dryRun && !botThreadId && !profileId && !taskId) throw Error("未能识别当前 BOT threadId（请在 BOT 目录内执行或显式传入 --bot <botThreadId>）。");
  if (botThreadId?.toLowerCase() === workerThreadId.toLowerCase()) throw Error("Worker UUID 与 BOT threadId 不能相同。");
  const taskLabel = get("title", "task-title", "label")?.trim().slice(0, 120);
  const plan: WatchPlan = { workerThreadId, ...(botThreadId ? { botThreadId } : {}), ...(profileId ? { profileId } : {}),
    ...(taskId ? { taskId } : {}), ...(taskLabel ? { taskLabel } : {}), detected: !explicitBot, sameTurn: p.booleans.has("same-turn") };
  if (get("keep-space") !== undefined && get("keep-space") !== "false") throw Error("--keep-space 需要布尔值。");
  const cleanup = intFlag(p, "cleanup-ego-space"), webAgentUrl = get("web-agent-url");
  if (cleanup !== undefined) validateSpaceId(cleanup);
  if (!watchFile && (cleanup !== undefined || webAgentUrl !== undefined || p.booleans.has("keep-space"))) throw Error("空间监控选项需要 --watch-file。");
  if (watchFile !== undefined) {
    const expect = get("expect") ?? "json";
    if (expect !== "json" && expect !== "any") throw Error("--expect 只接受 json 或 any。");
    if (get("accept-existing") !== undefined && get("accept-existing") !== "false") throw Error("--accept-existing 需要布尔值。");
    // This must happen before a dispatch can create the artifact, not just before registering with Relay.
    plan.prepared = await prepareExternalWatch({ watchFile, workerThreadId: workerThreadId.toLowerCase(), expect,
      timeoutSec: intFlag(p, "timeout-sec") ?? 5400, acceptExisting: p.booleans.has("accept-existing"),
      ...(cleanup !== undefined && !p.booleans.has("keep-space") ? { cleanupEgoSpaceId: cleanup, keepSpaceOnBlock: true } : {}),
      ...(webAgentUrl !== undefined ? { webAgentUrl } : {}),
      ...(botThreadId ? { botThreadId } : {}), ...(taskId ? { taskId } : {}), ...(taskLabel ? { label: taskLabel } : {}) });
    if (!dryRun) {
      const active = await new ExternalWatchStore(io.stateDir).list();
      if (active.some(row => row.workerThreadId.toLowerCase() === workerThreadId.toLowerCase()))
        throw Error("此 Worker 已有本机文件监控，请使用 watch-list 查看或 watch-cancel 取消。");
      if (active.length >= 200) throw Error("本机已达到 200 条文件监控上限。");
    }
  }
  return plan;
}

async function registerWatch(io: WorkbenchCliIo, plan: WatchPlan): Promise<Record<string, unknown>> {
  const { workerThreadId, botThreadId, profileId, taskLabel, taskId, prepared } = plan;
  const connection = io.createConnection ? io.createConnection() : new WorkbenchDispatchClient();
  try {
    const res = await connection.request("office.dispatch.watch", { workerThreadId,
      ...(botThreadId ? { botThreadId } : profileId ? { botId: profileId } : {}), ...(taskLabel ? { taskLabel } : {}),
      ...(taskId ? { taskId } : {}), ...(prepared || plan.sameTurn ? { sameTurn: true } : {}) }) as Record<string, unknown> | null;
    if (!res?.watching && !res?.duplicate) throw Error("回信登记未确认。");
    if (prepared) {
      if (res.watching !== true) throw Error("中心未创建活跃回信登记，未写入本机文件监控。");
      try {
        await new ExternalWatchStore(io.stateDir).addPrepared({ ...prepared,
          ...(isThreadId(res.botThreadId) ? { botThreadId: res.botThreadId } : {}),
          ...(isTaskItemId(res.taskId) ? { taskId: res.taskId.trim().toLowerCase() } : {}) });
      } catch {
        return { ok: false, error: "中心已登记，但本机文件监控未写入；先用 watch-list 核对，再用同一 Worker UUID 重试。", workerThreadId, notifyRegistered: true, watchPersisted: false };
      }
    }
    return { ...res, ok: true, workerThreadId, botThreadId: res.botThreadId ?? botThreadId, autoDetectedBotThreadId: plan.detected && Boolean(res.botThreadId ?? botThreadId),
      notifyRegistered: res.watching === true, ...(prepared ? { watchFile: prepared.watchFile, watchPersisted: true, timeoutSec: prepared.timeoutSec, expect: prepared.expect } : {}) };
  } finally { connection.close(); }
}

// A prompt file is outbound data too. Keep its resolved parent and leaf inside the
// authorized spelling, pin the opened inode, and bound reads even if another process replaces/grows it.
async function webPrompt(p: ParsedArgs, io: WorkbenchCliIo): Promise<string | undefined> {
  const file = firstFlag(p, "prompt-file"), direct = firstFlag(p, "prompt");
  if (file === undefined) return direct;
  if (direct !== undefined || !file.trim() || /[\x00-\x1f\x7f]/u.test(file)) throw Error("无效或重复的提示词来源。");
  if (file === "-") return (io.readStdin ?? (() => readFileSync(0, "utf8")))();
  let resolved = path.resolve(io.cwd ?? process.cwd(), file);
  if (process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(resolved)) resolved = "/private" + resolved;
  const before = await lstat(resolved);
  if (!before.isFile() || before.size > MAX_INPUT_FILE_BYTES || await realpath(resolved) !== resolved) throw Error("提示词文件不安全或超限。");
  const noLinks = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
  const fd = await open(resolved, constants.O_RDONLY | noLinks | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.size > MAX_INPUT_FILE_BYTES) throw Error("提示词文件已变更。");
    const bytes = Buffer.alloc(st.size);
    for (let n = 0; n < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, n, bytes.length - n, n);
      if (!bytesRead) throw Error("提示词文件已变更。");
      n += bytesRead;
    }
    const end = await fd.stat();
    if (end.size !== st.size || end.ctimeMs !== st.ctimeMs) throw Error("提示词文件已变更。");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { await fd.close(); }
}

function checkWebFlags(p: ParsedArgs, keys: string, bools: string): void {
  const allowed = keys.split(" "), switches = ("json " + bools).split(" ");
  if (p.positionals.length || [...p.booleans].some(k => !switches.includes(k))) throw Error("此 web-agent 子命令不支持给定参数。");
  for (const [k, values] of p.flags) {
    if (switches.includes(k) && values.length === 1 && values[0] === "false") continue;
    if (!allowed.includes(k) || (k !== "attach" && values.length !== 1)) throw Error("无效或重复的 web-agent 参数：" + k);
  }
}

async function runWebAgent(p: ParsedArgs, io: WorkbenchCliIo): Promise<Record<string, unknown>> {
  const sub = p.command === "web-agent" ? p.positionals.shift() : p.command.slice("web-agent-".length);
  const get = (k: string) => firstFlag(p, k);
  const driver = () => io.webAgentDriver ?? createEgoWebAgentDriver();
  const ledger = () => new WebAgentSessionLedger(io.stateDir);
  if (sub === "spaces") { checkWebFlags(p, "", ""); return { ...await driver().listSpaces() }; }
  if (sub === "sessions") {
    checkWebFlags(p, "target query limit", "");
    const t = get("target");
    if (t !== undefined && t !== "gemini" && t !== "dot") throw Error("--target 须为 gemini 或 dot。");
    const limit = intFlag(p, "limit");
    const sessions = await ledger().list({ ...(t ? { target: t } : {}), ...(get("query") ? { query: get("query")! } : {}), ...(limit !== undefined ? { limit } : {}) });
    return { ok: true, sessions };
  }
  if (sub === "inspect" || sub === "close") {
    checkWebFlags(p, "space", sub === "close" ? "force" : "");
    const spaceId = validateSpaceId(intFlag(p, "space"));
    return sub === "inspect" ? { ...await driver().inspectSpace(spaceId) } : { ...await driver().closeSpace(spaceId, { force: p.booleans.has("force") }) };
  }
  if (sub !== "dispatch") throw Error("web-agent 子命令须为 dispatch、sessions、inspect、close 或 spaces。");
  checkWebFlags(p, "target prompt prompt-file mode model workspace space url resume resume-title session-label session-title task-seq attach watch-file bot task title timeout-sec expect", "dry-run no-workspace accept-existing keep-space");
  const resumeRef = get("resume"), resumeTitle = get("resume-title"), explicitUrl = get("url");
  if ([resumeRef, resumeTitle, explicitUrl].filter((v) => v !== undefined).length > 1) {
    throw Error("--resume、--resume-title 与 --url 只能指定一个。");
  }
  const rawTarget = get("target");
  if (rawTarget !== undefined && rawTarget !== "gemini" && rawTarget !== "dot") throw Error("--target 须为 gemini 或 dot。");
  let resumed: WebAgentSessionRecord | undefined;
  if (resumeRef !== undefined || resumeTitle !== undefined) {
    resumed = await ledger().resolve({
      ...(resumeRef !== undefined ? { ref: resumeRef } : {}),
      ...(resumeTitle !== undefined ? { title: resumeTitle } : {}),
      ...(rawTarget !== undefined ? { target: rawTarget } : {}),
    });
  }
  const target = rawTarget ?? resumed?.target;
  if (target !== "gemini" && target !== "dot") throw Error("--target 须为 gemini 或 dot。");
  const mode = get("mode") ?? resumed?.mode;
  if (mode !== undefined && mode !== "task" && mode !== "chat") throw Error("--mode 须为 task 或 chat。");
  if (p.booleans.has("no-workspace") && get("workspace") !== undefined) throw Error("不能同时指定 --workspace 和 --no-workspace。");
  const watchFile = get("watch-file");
  if (watchFile === undefined && (["bot","task","title","timeout-sec","expect"].some(k => get(k) !== undefined) ||
      p.booleans.has("keep-space") || p.booleans.has("accept-existing"))) throw Error("监控参数需要 --watch-file。");
  const prompt = await webPrompt(p, io);
  if (!prompt?.trim()) throw Error("请提供非空 --prompt 或 --prompt-file。");
  const spaceId = intFlag(p, "space"), model = get("model") ?? resumed?.model, url = explicitUrl ?? resumed?.url;
  const workspace = p.booleans.has("no-workspace") ? "none" : (get("workspace") ?? (resumed ? "none" : undefined));
  const taskSeqFlag = intFlag(p, "task-seq");
  const sessionLabel = get("session-label");
  const sessionTitle = get("session-title") ?? get("title");
  const input: WebAgentDispatchInput = { target, prompt, attachments: allFlags(p, "attach"),
    ...(mode !== undefined ? { mode } : {}), ...(model !== undefined ? { model } : {}), ...(url !== undefined ? { url } : {}),
    ...(workspace !== undefined ? { workspace } : {}), ...(spaceId !== undefined ? { spaceId } : {}) };
  await validateWebAgentDispatch(input);
  const dryRun = p.booleans.has("dry-run");
  const plan = watchFile !== undefined ? await planWatch(p, io, dryRun) : undefined;
  if (plan?.prepared && url !== undefined) validateExternalWatchInput({ ...plan.prepared, webAgentUrl: url });
  if (dryRun) {
    return {
      ok: true, dryRun: true, sent: false, target, files: input.attachments?.length ?? 0,
      watchPlanned: Boolean(plan), watchPersisted: false,
      ...(resumed ? { resumedFrom: { id: resumed.id, target: resumed.target, url: resumed.url, ...(resumed.taskSeq ? { taskSeq: resumed.taskSeq } : {}), ...(resumed.title ? { title: resumed.title } : {}) } } : {}),
    };
  }
  const d = driver(), result = target === "gemini" ? await d.dispatchGemini(input) : await d.dispatchDot(input);
  if (!result.ok || result.sent !== true) return { ...result, ok: false };
  const recordSessionSafe = async (extra?: { taskId?: string; taskSeq?: number; watchFile?: string }) => {
    try {
      const recUrl = typeof result.url === "string" ? result.url : url;
      if (!recUrl) return {};
      const saved = await ledger().record({
        target,
        url: recUrl,
        ...(typeof result.spaceId === "number" ? { spaceId: result.spaceId } : {}),
        ...(extra?.taskId ?? get("task") ? { taskId: extra?.taskId ?? get("task")! } : {}),
        ...(extra?.taskSeq ?? taskSeqFlag ? { taskSeq: extra?.taskSeq ?? taskSeqFlag! } : {}),
        ...(sessionLabel ? { label: sessionLabel } : {}),
        ...(sessionTitle ? { title: sessionTitle } : {}),
        ...(mode ? { mode } : {}),
        ...(model ? { model } : {}),
        ...(workspace && workspace !== "none" ? { workspace } : {}),
        ...(extra?.watchFile ?? watchFile ? { watchFile: extra?.watchFile ?? watchFile! } : {}),
      });
      return { sessionId: saved.id, ledgerSaved: true };
    } catch {
      return { ledgerSaved: false, ledgerError: "会话台账写入失败（消息已发送，请勿重复派发）。" };
    }
  };
  if (!plan?.prepared) {
    const ledgerMeta = await recordSessionSafe();
    return { ...result, ...ledgerMeta };
  }
  // A paste/send cannot be rolled back. Never redispatch on URL/registration/queue failure.
  let resultUrl: string | undefined, cleanupId: number | undefined;
  try {
    resultUrl = validateWebAgentUrl(result.url, target); cleanupId = validateSpaceId(result.spaceId);
    plan.prepared = { ...plan.prepared, webAgentUrl: resultUrl, keepSpaceOnBlock: true,
      ...(p.booleans.has("keep-space") ? {} : { cleanupEgoSpaceId: cleanupId }) };
    validateExternalWatchInput(plan.prepared);
    const receipt = await registerWatch(io, plan);
    const ledgerMeta = await recordSessionSafe({
      ...(typeof receipt.taskId === "string" ? { taskId: receipt.taskId } : {}),
      ...(typeof receipt.taskSeq === "number" ? { taskSeq: receipt.taskSeq } : {}),
      watchFile: plan.prepared.watchFile,
    });
    return { ...result, ...receipt, ...ledgerMeta, sent: true };
  } catch {
    const ledgerMeta = await recordSessionSafe();
    return { ok: false, sent: true, target, workerThreadId: plan.workerThreadId, watchFile, watchPersisted: false, ...ledgerMeta,
      ...(resultUrl ? { url: resultUrl } : {}), ...(cleanupId ? { spaceId: cleanupId } : {}),
      error: "消息已发送；监控登记未确认，请核对后用同一 Worker 单独登记，勿重复派发。" };
  }
}

export async function runWorkbenchCli(
  argv: readonly string[],
  io: WorkbenchCliIo = {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  },
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (!parsed.command || parsed.command === "help" || parsed.booleans.has("help") || parsed.booleans.has("h")) {
    io.stdout(renderWorkbenchHelp());
    return 0;
  }

  const emitJson = parsed.booleans.has("json");
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const localWatches = () => new ExternalWatchStore(io.stateDir);
  if (parsed.command === "watch-list" || parsed.command === "watch-cancel") {
    try {
      if (parsed.command === "watch-cancel") {
        const worker = stripWorkerPrefix(firstFlag(parsed, "worker"));
        if (!isThreadId(worker)) throw Error("watch-cancel 需要 --worker <有效 UUID>。");
        const removed = await localWatches().remove(worker.toLowerCase());
        io.stdout(JSON.stringify({ ok: true, workerThreadId: worker, removed }, null, 2));
      } else {
        const bot = firstFlag(parsed, "bot");
        if (bot !== undefined && !isThreadId(bot)) throw Error("--bot 必须是有效 UUID。");
        const now = Date.now();
        const watches = (await localWatches().list())
          .filter(row => !bot || row.botThreadId?.toLowerCase() === bot.toLowerCase())
          .map(row => ({
            workerThreadId: row.workerThreadId, botThreadId: row.botThreadId, taskId: row.taskId,
            label: row.label, watchFile: row.watchFile, expect: row.expect, timeoutSec: row.timeoutSec,
            cleanupEgoSpaceId: row.cleanupEgoSpaceId, keepSpaceOnBlock: row.keepSpaceOnBlock, webAgentUrl: row.webAgentUrl,
            registeredAtMs: row.registeredAtMs, waitedSec: Math.max(0, Math.floor((now - row.registeredAtMs) / 1000)),
            status: row.attempts ? "retrying" : "watching", attempts: row.attempts, nextRetryAtMs: row.nextRetryAtMs,
          }));
        io.stdout(JSON.stringify({ ok: true, watches }, null, 2));
      }
      return 0;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (emitJson) io.stdout(JSON.stringify({ ok: false, error }, null, 2));
      else io.stderr(error);
      return 1;
    }
  }
  if (parsed.command === "web-agent" || parsed.command.startsWith("web-agent-") || parsed.command === "watch") {
    try {
      const out = parsed.command === "watch"
        ? await registerWatch(io, await planWatch(parsed, io, false))
        : await runWebAgent(parsed, io);
      const code = out.ok === true ? 0 : 1;
      if (emitJson || !code) io.stdout(JSON.stringify(out, null, 2));
      else io.stderr(JSON.stringify(out));
      return code;
    } catch (err) {
      const error = err instanceof Error ? err.message : "执行失败。";
      if (emitJson) io.stdout(JSON.stringify({ ok: false, error }, null, 2)); else io.stderr(error);
      return 1;
    }
  }
  const connection = io.createConnection ? io.createConnection() : new WorkbenchDispatchClient();
  const mcpServer = createWorkbenchDispatchMcp(connection, {
    cwd,
    env,
    ...(io.mcpOptions ?? {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "workbench-cli", version: "0.1.0" });

  try {
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    let toolName = "";
    let toolArgs: Record<string, unknown> = {};

    switch (parsed.command) {
      case "worker-start": {
        const projectId = firstFlag(parsed, "project", "project-id");
        if (!projectId?.trim()) {
          throw new Error("worker-start 需要 --project <projectId>（可先用 `workbench projects` 查询）。");
        }
        const initialMessage = readTextOrFileFlag(
          parsed,
          io,
          ["spec", "prompt", "initial-message"],
          ["spec-file", "prompt-file"],
          "派单指令 (--spec / --spec-file)",
        );
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const modelId = firstFlag(parsed, "model", "model-id");
        const effort = firstFlag(parsed, "effort", "reasoning-effort");
        const taskId = firstFlag(parsed, "task", "task-id");
        const taskLabel = firstFlag(parsed, "title", "task-title", "label");
        const notifyBotThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "notify-bot"));
        toolName = "workbench_create_thread";
        toolArgs = {
          projectId: projectId.trim(),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(modelId?.trim() ? { modelId: modelId.trim() } : {}),
          ...(effort?.trim() ? { reasoningEffort: effort.trim() } : {}),
          ...(initialMessage?.trim() ? { initialMessage: initialMessage.trim() } : {}),
          ...(notifyBotThreadId ? { notifyBotThreadId } : {}),
          ...(taskLabel?.trim() ? { taskLabel: taskLabel.trim() } : {}),
          ...(taskId?.trim() ? { taskId: taskId.trim() } : {}),
        };
        break;
      }

      case "worker-send":
      case "send": {
        const threadId = stripWorkerPrefix(
          firstFlag(parsed, "worker", "to", "thread", "thread-id", "dispatch") ?? parsed.positionals[0],
        );
        if (!threadId) {
          throw new Error("worker-send 需要 --worker <threadId>（或 --to <threadId>）。");
        }
        const body = readTextOrFileFlag(
          parsed,
          io,
          ["body", "text", "spec"],
          ["body-file", "text-file", "spec-file"],
          "发送正文 (--body / --body-file)",
        );
        if (!body?.trim()) {
          throw new Error("worker-send 需要 --body <text> 或 --body-file <path|->。");
        }
        const explicitDelivery = firstFlag(parsed, "delivery", "delivery-mode");
        const deliveryMode = parsed.booleans.has("interrupt")
          ? "interrupt_and_send"
          : explicitDelivery?.trim();
        if (
          deliveryMode !== undefined &&
          deliveryMode !== "queue" &&
          deliveryMode !== "steer" &&
          deliveryMode !== "interrupt_and_send"
        ) {
          throw new Error(`--delivery 仅支持 queue | steer | interrupt_and_send，收到：${deliveryMode}`);
        }
        const reason = firstFlag(parsed, "reason");
        const taskId = firstFlag(parsed, "task", "task-id");
        const taskLabel = firstFlag(parsed, "title", "subject", "task-title", "label");
        const notifyBotThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "notify-bot"));
        toolName = "workbench_send_thread";
        toolArgs = {
          threadId,
          text: body.trim(),
          ...(deliveryMode ? { deliveryMode } : {}),
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
          ...(notifyBotThreadId ? { notifyBotThreadId } : {}),
          ...(taskLabel?.trim() ? { taskLabel: taskLabel.trim() } : {}),
          ...(taskId?.trim() ? { taskId: taskId.trim() } : {}),
        };
        break;
      }

      case "worker-list":
      case "threads":
      case "list-threads": {
        const query = firstFlag(parsed, "query", "q");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const projectName = firstFlag(parsed, "project", "project-name");
        const status = firstFlag(parsed, "status");
        const limit = intFlag(parsed, "limit");
        toolName = "workbench_list_threads";
        toolArgs = {
          ...(query?.trim() ? { query: query.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(projectName?.trim() ? { projectName: projectName.trim() } : {}),
          ...(status?.trim() ? { status: status.trim() } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
        break;
      }

      case "worker-read":
      case "read-thread": {
        const threadId = stripWorkerPrefix(
          firstFlag(parsed, "worker", "dispatch", "thread", "thread-id") ?? parsed.positionals[0],
        );
        if (!threadId) {
          throw new Error("worker-read 需要 --worker <threadId>。");
        }
        const limit = intFlag(parsed, "limit");
        const maxChars = intFlag(parsed, "max-chars", "maxChars");
        const charOffset = intFlag(parsed, "offset", "char-offset", "charOffset");
        const messageIndex = intFlag(parsed, "index", "message-index");
        const fromEnd = intFlag(parsed, "from-end", "fromEnd");
        toolName = "workbench_read_thread";
        toolArgs = {
          threadId,
          ...(limit !== undefined ? { limit } : {}),
          ...(maxChars !== undefined ? { maxChars } : {}),
          ...(charOffset !== undefined ? { charOffset } : {}),
          ...(messageIndex !== undefined ? { messageIndex } : {}),
          ...(fromEnd !== undefined ? { fromEnd } : {}),
        };
        break;
      }

      case "worker-stop":
      case "interrupt":
      case "stop": {
        const threadId = stripWorkerPrefix(
          firstFlag(parsed, "worker", "dispatch", "thread", "thread-id") ?? parsed.positionals[0],
        );
        if (!threadId) {
          throw new Error("worker-stop 需要 --worker <threadId>。");
        }
        const reason = firstFlag(parsed, "reason");
        toolName = "workbench_interrupt_thread";
        toolArgs = {
          threadId,
          waitForIdle: !parsed.booleans.has("no-wait"),
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
        };
        break;
      }

      case "report-done":
      case "worker-done": {
        const threadId = stripWorkerPrefix(
          firstFlag(parsed, "worker", "thread", "thread-id", "dispatch") ??
            parsed.positionals[0] ??
            env.CODEX_THREAD_ID,
        );
        if (!threadId) {
          throw new Error("report-done 需要 --worker <threadId>。");
        }
        const summary = readTextOrFileFlag(
          parsed,
          io,
          ["summary", "body"],
          ["summary-file", "body-file"],
          "结论摘要 (--summary / --summary-file)",
        );
        if (!summary?.trim()) {
          throw new Error("report-done 需要 --summary <text> 或 --summary-file <path|->。");
        }
        const rawStatus = firstFlag(parsed, "status", "outcome")?.trim();
        const status =
          rawStatus === "succeeded"
            ? "completed"
            : rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "aborted" || rawStatus === "stopped"
              ? "interrupted"
              : rawStatus;
        const commits = allFlags(parsed, "commit", "commits")
          .flatMap((c) => c.split(","))
          .map((c) => c.trim())
          .filter(Boolean);
        const artifacts = allFlags(parsed, "artifact", "artifacts")
          .map((a) => a.trim())
          .filter(Boolean);
        const rollback = firstFlag(parsed, "rollback");
        const notifyBotThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "notify-bot"));
        const taskId = firstFlag(parsed, "task", "task-id");
        toolName = "workbench_report_done";
        toolArgs = {
          threadId,
          summary: summary.trim(),
          ...(firstFlag(parsed,"turn-id") ? {turnId:firstFlag(parsed,"turn-id")} : {}),
          ...(firstFlag(parsed,"dedupe-key") ? {dedupeKey:firstFlag(parsed,"dedupe-key")} : {}),
          ...(status ? { status } : {}),
          ...(commits.length ? { commits } : {}),
          ...(rollback?.trim() ? { rollback: rollback.trim() } : {}),
          ...(artifacts.length ? { artifacts } : {}),
          ...(notifyBotThreadId ? { notifyBotThreadId } : {}),
          ...(taskId?.trim() ? { taskId: taskId.trim() } : {}),
        };
        break;
      }

      case "projects":
      case "list-projects": {
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        toolName = "workbench_list_projects";
        toolArgs = {
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
        };
        break;
      }

      case "directory": {
        const query = firstFlag(parsed, "query", "q");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        toolName = "workbench_directory";
        toolArgs = {
          ...(query?.trim() ? { query: query.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          includeOffline: !parsed.booleans.has("online-only"),
        };
        break;
      }

      case "task-list": {
        const query = firstFlag(parsed, "query", "q");
        const status = firstFlag(parsed, "status");
        const botThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "bot-thread-id"));
        const projectName = firstFlag(parsed, "project", "project-name");
        const limit = intFlag(parsed, "limit");
        toolName = "workbench_task_list";
        toolArgs = {
          ...(query?.trim() ? { query: query.trim() } : {}),
          ...(status?.trim() ? { status: status.trim() } : {}),
          ...(botThreadId ? { botThreadId } : {}),
          ...(projectName?.trim() ? { projectName: projectName.trim() } : {}),
          onlyMine: !parsed.booleans.has("all-bots"),
          ...(limit !== undefined ? { limit } : {}),
        };
        break;
      }

      case "task-create": {
        const title = firstFlag(parsed, "title");
        if (!title?.trim()) throw new Error("task-create 需要 --title <任务标题>。");
        const description = firstFlag(parsed, "desc", "description");
        const doneMeans = firstFlag(parsed, "done-means", "doneMeans");
        const summary = readTextOrFileFlag(parsed, io, ["summary"], ["summary-file"], "摘要");
        const status = firstFlag(parsed, "status");
        const projectId = firstFlag(parsed, "project-id", "project");
        const projectName = firstFlag(parsed, "project-name");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const botThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "bot-thread-id"));
        const linkedThreadIds = allFlags(parsed, "link-worker", "link-thread")
          .map((id) => stripWorkerPrefix(id))
          .filter((id): id is string => Boolean(id));
        const needsYouQuestion = firstFlag(parsed, "needs-you-question", "question");
        const needsYouBusinessImpact = firstFlag(parsed, "business-impact", "needs-you-business-impact");
        const needsYouRisk = firstFlag(parsed, "risk", "needs-you-risk");
        const needsYouRollback = firstFlag(parsed, "rollback", "needs-you-rollback");
        const needsYouOptions = parseNeedsYouOptions(allFlags(parsed, "option"));
        toolName = "workbench_task_create";
        toolArgs = {
          title: title.trim(),
          ...(description?.trim() ? { description: description.trim() } : {}),
          ...(doneMeans?.trim() ? { doneMeans: doneMeans.trim() } : {}),
          ...(summary?.trim() ? { summary: summary.trim() } : {}),
          ...(status?.trim() ? { status: status.trim() } : {}),
          ...(projectId?.trim() ? { projectId: projectId.trim() } : {}),
          ...(projectName?.trim() ? { projectName: projectName.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(botThreadId ? { botThreadId } : {}),
          ...(linkedThreadIds.length ? { linkedThreadIds } : {}),
          ...(needsYouQuestion?.trim() ? { needsYouQuestion: needsYouQuestion.trim() } : {}),
          ...(needsYouBusinessImpact?.trim() ? { needsYouBusinessImpact: needsYouBusinessImpact.trim() } : {}),
          ...(needsYouRisk?.trim() ? { needsYouRisk: needsYouRisk.trim() } : {}),
          ...(needsYouRollback?.trim() ? { needsYouRollback: needsYouRollback.trim() } : {}),
          ...(needsYouOptions ? { needsYouOptions } : {}),
        };
        break;
      }

      case "task-update": {
        const taskId = firstFlag(parsed, "task", "task-id") ?? parsed.positionals[0];
        if (!taskId?.trim()) throw new Error("task-update 需要 --task <taskId>。");
        const status = firstFlag(parsed, "status");
        const title = firstFlag(parsed, "title");
        const description = firstFlag(parsed, "desc", "description");
        const doneMeans = firstFlag(parsed, "done-means", "doneMeans");
        const summary = readTextOrFileFlag(parsed, io, ["summary"], ["summary-file"], "结论摘要");
        const comment = firstFlag(parsed, "comment");
        const needsYouQuestion = firstFlag(parsed, "needs-you-question", "question");
        const needsYouBusinessImpact = firstFlag(parsed, "business-impact", "needs-you-business-impact");
        const needsYouRisk = firstFlag(parsed, "risk", "needs-you-risk");
        const needsYouRollback = firstFlag(parsed, "rollback", "needs-you-rollback");
        const needsYouOptions = parseNeedsYouOptions(allFlags(parsed, "option"));
        const linkThreadId = stripWorkerPrefix(firstFlag(parsed, "link-worker", "link-thread"));
        const linkThreadLabel = firstFlag(parsed, "link-label");
        const unlinkThreadId = stripWorkerPrefix(firstFlag(parsed, "unlink-worker", "unlink-thread"));
        toolName = "workbench_task_update";
        toolArgs = {
          taskId: taskId.trim(),
          ...(status?.trim() ? { status: status.trim() } : {}),
          ...(title?.trim() ? { title: title.trim() } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(doneMeans !== undefined ? { doneMeans } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(comment?.trim() ? { comment: comment.trim() } : {}),
          ...(needsYouQuestion?.trim() ? { needsYouQuestion: needsYouQuestion.trim() } : {}),
          ...(needsYouBusinessImpact?.trim() ? { needsYouBusinessImpact: needsYouBusinessImpact.trim() } : {}),
          ...(needsYouRisk?.trim() ? { needsYouRisk: needsYouRisk.trim() } : {}),
          ...(needsYouRollback?.trim() ? { needsYouRollback: needsYouRollback.trim() } : {}),
          ...(needsYouOptions ? { needsYouOptions } : {}),
          ...(linkThreadId ? { linkThreadId } : {}),
          ...(linkThreadLabel?.trim() ? { linkThreadLabel: linkThreadLabel.trim() } : {}),
          ...(unlinkThreadId ? { unlinkThreadId } : {}),
        };
        break;
      }

      case "task-comment": {
        const taskId = firstFlag(parsed, "task", "task-id") ?? parsed.positionals[0];
        if (!taskId?.trim()) throw new Error("task-comment 需要 --task <taskId>。");
        const comment = readTextOrFileFlag(parsed, io, ["comment", "body", "text"], ["comment-file", "body-file"], "进度备注");
        if (!comment?.trim()) throw new Error("task-comment 需要 --comment <text>。");
        const summary = firstFlag(parsed, "summary");
        const threadId = stripWorkerPrefix(firstFlag(parsed, "worker", "thread", "thread-id"));
        toolName = "workbench_task_comment";
        toolArgs = {
          taskId: taskId.trim(),
          comment: comment.trim(),
          ...(summary?.trim() ? { summary: summary.trim() } : {}),
          ...(threadId ? { threadId } : {}),
        };
        break;
      }

      case "search-code": {
        const query = firstFlag(parsed, "query", "q") ?? parsed.positionals[0];
        if (!query?.trim()) throw new Error("search-code 需要 --query <关键词>。");
        const project = firstFlag(parsed, "project");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const limit = intFlag(parsed, "limit");
        toolName = "workbench_search_code";
        toolArgs = {
          query: query.trim(),
          ...(project?.trim() ? { project: project.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
        break;
      }

      case "read-file": {
        const handle = firstFlag(parsed, "handle");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const project = firstFlag(parsed, "project");
        const relPath = firstFlag(parsed, "path", "rel-path");
        const offset = intFlag(parsed, "offset");
        const maxChars = intFlag(parsed, "max-chars", "maxChars");
        toolName = "workbench_read_project_file";
        toolArgs = {
          ...(handle?.trim() ? { handle: handle.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(project?.trim() ? { project: project.trim() } : {}),
          ...(relPath?.trim() ? { relPath: relPath.trim() } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(maxChars !== undefined ? { maxChars } : {}),
        };
        break;
      }

      case "search-knowledge": {
        const query = firstFlag(parsed, "query", "q") ?? parsed.positionals[0];
        if (!query?.trim()) throw new Error("search-knowledge 需要 --query <关键词>。");
        const projectName = firstFlag(parsed, "project", "project-name");
        const botName = firstFlag(parsed, "bot-name");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const status = firstFlag(parsed, "status");
        const kind = firstFlag(parsed, "kind");
        const limit = intFlag(parsed, "limit");
        toolName = "workbench_search_knowledge";
        toolArgs = {
          query: query.trim(),
          ...(projectName?.trim() ? { projectName: projectName.trim() } : {}),
          ...(botName?.trim() ? { botName: botName.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(status?.trim() ? { status: status.trim() } : {}),
          ...(kind?.trim() ? { kind: kind.trim() } : {}),
          ...(limit !== undefined ? { limit } : {}),
          includeArchive: parsed.booleans.has("include-archive"),
        };
        break;
      }

      case "bot-send":
      case "bot-inbox":
      case "bot-reply": {
        const mode = parsed.command;
        const keys = mode === "bot-send"
          ? ["to-bot", "machine", "type", "title", "body", "body-file", "ref-task", "artifact", "correlation", "idempotency-key", "boss-approved-ref"]
          : mode === "bot-reply" ? ["mail", "status", "summary", "linked-task"] : ["status", "limit"];
        const bools = mode === "bot-inbox" ? ["json", "unread-only"] : ["json"];
        if (parsed.positionals.length || [...parsed.booleans].some(k => !bools.includes(k))) throw Error("内部邮箱参数无效。");
        for (const [k, values] of parsed.flags) {
          if (bools.includes(k) && values.length === 1 && values[0] === "false") continue;
          if (!keys.includes(k) || (k !== "artifact" && values.length !== 1)) throw Error("未知或重复的内部邮箱参数。");
        }
        const get = (key: string) => firstFlag(parsed, key);
        if (mode === "bot-send") {
          toolName = "workbench_bot_send";
          toolArgs = { toBot: get("to-bot"), machineId: get("machine"), type: get("type"), title: get("title"),
            body: readTextOrFileFlag(parsed, io, ["body"], ["body-file"], "邮件正文"), refTaskId: get("ref-task"),
            artifactPaths: allFlags(parsed, "artifact"), correlationId: get("correlation"), idempotencyKey: get("idempotency-key"),
            bossApprovedRef: get("boss-approved-ref") };
        } else if (mode === "bot-inbox") {
          toolName = "workbench_bot_inbox";
          toolArgs = { status: get("status"), unreadOnly: parsed.booleans.has("unread-only"), limit: intFlag(parsed, "limit") };
        } else {
          toolName = "workbench_bot_reply";
          toolArgs = { mailId: get("mail"), status: get("status"), summary: get("summary"), linkedTaskId: get("linked-task") };
        }
        break;
      }

      case "ask-bot": {
        const targetBot = firstFlag(parsed, "to", "target", "bot") ?? parsed.positionals[0];
        if (!targetBot?.trim()) throw new Error("ask-bot 需要 --to <目标BOT名称或ID>。");
        const question = readTextOrFileFlag(parsed, io, ["question", "body"], ["question-file", "body-file"], "咨询问题");
        if (!question?.trim()) throw new Error("ask-bot 需要 --question <text> 或 --question-file <path|->。");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const timeoutMs = intFlag(parsed, "timeout-ms", "timeoutMs");
        toolName = "workbench_ask_bot";
        toolArgs = {
          targetBot: targetBot.trim().replace(/^bot:/iu, ""),
          question: question.trim(),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
        break;
      }

      case "schedules":
      case "list-schedules": {
        const query = firstFlag(parsed, "query", "q");
        const machineId = firstFlag(parsed, "machine", "machine-id", "on");
        const enabledRaw = firstFlag(parsed, "enabled");
        const limit = intFlag(parsed, "limit");
        toolName = "workbench_list_schedules";
        toolArgs = {
          ...(query?.trim() ? { query: query.trim() } : {}),
          ...(machineId?.trim() ? { machineId: machineId.trim() } : {}),
          ...(enabledRaw === "true" ? { enabled: true } : enabledRaw === "false" ? { enabled: false } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
        break;
      }

      case "schedule-pause": {
        const scheduleId = firstFlag(parsed, "id", "schedule-id") ?? parsed.positionals[0];
        const reason = firstFlag(parsed, "reason");
        const botThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "bot-thread-id"));
        if (!scheduleId?.trim() || !reason?.trim()) {
          throw new Error("schedule-pause 需要 --id <scheduleId> 与 --reason <老板明确要求暂停的原因>。");
        }
        toolName = "workbench_pause_schedule";
        toolArgs = {
          scheduleId: scheduleId.trim(),
          reason: reason.trim(),
          ...(botThreadId ? { botThreadId } : {}),
        };
        break;
      }

      case "schedule-resume": {
        const scheduleId = firstFlag(parsed, "id", "schedule-id") ?? parsed.positionals[0];
        const reason = firstFlag(parsed, "reason");
        const botThreadId = stripWorkerPrefix(firstFlag(parsed, "bot", "bot-thread-id"));
        if (!scheduleId?.trim() || !reason?.trim()) {
          throw new Error("schedule-resume 需要 --id <scheduleId> 与 --reason <老板明确要求恢复的原因>。");
        }
        toolName = "workbench_resume_schedule";
        toolArgs = {
          scheduleId: scheduleId.trim(),
          reason: reason.trim(),
          ...(botThreadId ? { botThreadId } : {}),
        };
        break;
      }

      default:
        throw new Error(`未知子命令：${parsed.command}。运行 \`workbench --help\` 查看支持的命令。`);
    }

    const result = await mcpClient.callTool({ name: toolName, arguments: toolArgs });
    const textBlock = (result.content as Array<{ type?: string; text?: string }> | undefined)?.find(
      (c) => typeof c.text === "string",
    )?.text ?? "";

    if (result.isError) {
      if (emitJson) {
        try {
          const parsedErr = JSON.parse(textBlock) as Record<string, unknown>;
          io.stdout(JSON.stringify({ ok: false, ...parsedErr }, null, 2));
        } catch {
          io.stdout(JSON.stringify({ ok: false, error: textBlock || "工作台调度命令执行失败。" }, null, 2));
        }
      } else {
        io.stderr(textBlock || "工作台调度命令执行失败。");
      }
      return 1;
    }

    let payloadObj: Record<string, unknown> | null = null;
    try {
      payloadObj = JSON.parse(textBlock) as Record<string, unknown>;
    } catch {
      payloadObj = null;
    }

    if (emitJson || !payloadObj) {
      io.stdout(payloadObj ? JSON.stringify({ ok: true, ...payloadObj }, null, 2) : textBlock);
    } else {
      io.stdout(formatConciseOutput(parsed.command, payloadObj));
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (emitJson) io.stdout(JSON.stringify({ ok: false, error: msg }, null, 2));
    else io.stderr(msg);
    return 1;
  } finally {
    await mcpClient.close().catch(() => undefined);
    await mcpServer.close().catch(() => undefined);
    connection.close();
  }
}

async function writeStreamFully(stream: NodeJS.WriteStream, chunk: string): Promise<void> {
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve) => {
    stream.once("drain", resolve);
  });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const pendingWrites: Promise<void>[] = [];
  const code = await runWorkbenchCli(process.argv.slice(2), {
    stdout: (text) => {
      pendingWrites.push(writeStreamFully(process.stdout, `${text}\n`));
    },
    stderr: (text) => {
      pendingWrites.push(writeStreamFully(process.stderr, `${text}\n`));
    },
  });
  await Promise.all(pendingWrites);
  process.exitCode = code;
}
