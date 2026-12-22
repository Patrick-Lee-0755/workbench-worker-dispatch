import { MAX_SHARED_FILE_BYTES, SHARED_FILE_CHUNK_BYTES } from "../shared/share-file-limits.js";
import { validateAutomationSteps } from "../shared/automations.js";
import { isModelServiceTier, isReasoningEffort } from "../shared/types.js";
import { officeFiles, officeProjectId, officeBotId, officeRequestId, validOfficeProfile, OFFICE_FILE_LIMIT, OFFICE_INPUT_LIMIT, type BotThreadHandoffInfo } from "../shared/project-office.js";
import {
  MAX_TASK_COMMENT_CHARS,
  MAX_TASK_DESCRIPTION_CHARS,
  MAX_TASK_DONE_MEANS_CHARS,
  MAX_TASK_LINKED_THREADS,
  MAX_TASK_NEEDS_YOU_BUSINESS_IMPACT_CHARS,
  MAX_TASK_NEEDS_YOU_OPTIONS,
  MAX_TASK_NEEDS_YOU_QUESTION_CHARS,
  MAX_TASK_NEEDS_YOU_RISK_CHARS,
  MAX_TASK_NEEDS_YOU_ROLLBACK_CHARS,
  MAX_TASK_OPTION_LABEL_CHARS,
  MAX_TASK_OPTION_REPLY_CHARS,
  MAX_TASK_SUMMARY_CHARS,
  MAX_TASK_TITLE_CHARS,
  isTaskItemId,
  isTaskItemStatus,
} from "../shared/task-items.js";
import type { SubagentActivity } from "./subagent-activity.js";
import { timingSafeEqual } from "node:crypto";
import { validateBossDirectiveConfig, validateBossDirectiveGroups, type GlobalBossDirectiveConfig } from "../shared/boss-directives.js";

export const REMOTE_PROTOCOL_VERSION = 5;
export const MAX_REMOTE_FRAME_BYTES = 6 * 1024 * 1024;
export const MAX_REMOTE_MESSAGE_CHARS = 12_000;
export const MAX_REMOTE_IMAGES = 3;
export const MAX_REMOTE_IMAGE_BYTES = 1_310_720;
export const MAX_REMOTE_DOCUMENT_BYTES = 1_572_864;
export const REMOTE_IMAGE_ONLY_PLACEHOLDER = "请查看随消息发送的图片。";
export const MAX_ASK_BOT_QUESTION_CHARS = 2_000;
export const MAX_ASK_BOT_ANSWER_CHARS = 6_000;
export const DEFAULT_ASK_BOT_TIMEOUT_MS = 45_000;
export const MIN_ASK_BOT_TIMEOUT_MS = 5_000;
export const MAX_ASK_BOT_TIMEOUT_MS = 90_000;
export const MAX_ASK_BOT_CONCURRENCY_PER_BOT = 2;
export const MAX_BOT_HANDOFF_NOTE_CHARS = 500;

export const REMOTE_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type RemoteImageMimeType = (typeof REMOTE_IMAGE_MIME_TYPES)[number];

export interface InlineRemoteFile { name: string; mimeType: string; dataBase64: string; }
export interface UploadedRemoteFile { name: string; mimeType: string; uploadId: string; size: number; }
export type RemoteFilePayload = InlineRemoteFile | UploadedRemoteFile;

function validFileMetadata(file: Record<string, unknown>): boolean {
  return typeof file.name === "string" && file.name.length > 0 && file.name.length <= 120 &&
    !/[\x00-\x1f\x7f/\\]/u.test(file.name) && file.name !== "." && file.name !== ".." &&
    typeof file.mimeType === "string" && file.mimeType.length <= 120 &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(file.mimeType);
}

function validUploadedFile(file: Record<string, unknown>): boolean {
  return validFileMetadata(file) && isThreadId(file.uploadId) &&
    typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_SHARED_FILE_BYTES;
}

function decodeFileChunk(encoded: unknown, limit: number): Buffer {
  if (typeof encoded !== "string" || encoded.length > Math.ceil(limit / 3) * 4) throw Error("文件附件大小无效。");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== encoded) throw Error("文件附件格式无效。");
  return bytes;
}

export function validateRemoteFilePayloads(value: unknown): RemoteFilePayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_REMOTE_IMAGES) throw Error("最多 3 个文件附件。");
  return value.map(file => {
    if (!isRecord(file)) throw Error("文件附件格式无效。");
    const keys = Object.keys(file).sort().join(",");
    if (keys === "mimeType,name,size,uploadId" && validUploadedFile(file)) return file as unknown as UploadedRemoteFile;
    if (keys !== "dataBase64,mimeType,name" || !validFileMetadata(file)) throw Error("文件附件格式无效。");
    decodeFileChunk(file.dataBase64, MAX_REMOTE_IMAGE_BYTES);
    return file as unknown as InlineRemoteFile;
  });
}

export function validateFileUploadChunk(value: Record<string, unknown>) {
  if (!isThreadId(value.threadId) || !validUploadedFile(value)) throw Error("文件信息无效，单文件最大 100 MiB。");
  const { threadId, name, mimeType, size, uploadId, offset } = value as unknown as UploadedRemoteFile & { threadId: string; offset: number };
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % SHARED_FILE_CHUNK_BYTES !== 0) throw Error("文件分块位置无效。");
  const length = Math.min(size - offset, SHARED_FILE_CHUNK_BYTES);
  const bytes = decodeFileChunk(value.dataBase64, length);
  if (bytes.length !== length) throw Error("文件分块大小不完整。");
  return { threadId, name, mimeType, size, uploadId, offset, bytes };
}

export function requiresChunkedFiles(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.files) && payload.files.some(file => isRecord(file) && typeof file.uploadId === "string");
}

export interface RemoteImagePayload {
  name: string;
  mimeType: RemoteImageMimeType;
  dataBase64: string;
}

export type RemoteTurnInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "localImage"; path: string; detail: "auto" };

export function buildRemoteTurnInput(text: string, imagePaths: string[]): RemoteTurnInput[] {
  const normalizedText = text.trim() || (
    imagePaths.length > 0 ? REMOTE_IMAGE_ONLY_PLACEHOLDER : ""
  );
  return [
    ...(normalizedText
      ? [{ type: "text" as const, text: normalizedText, text_elements: [] as [] }]
      : []),
    ...imagePaths.map((imagePath) => ({
      type: "localImage" as const,
      path: imagePath,
      detail: "auto" as const,
    })),
  ];
}

export const REMOTE_ACTIONS = [
  "office.worker.read",
  "office.worker.save",
  "system.worker.read",
  "system.worker.save",
  "worker.create",
  "context.catalog",
  "context.search",
  "context.read",
  "tasks.list",
  "account.usage",
  "workspace.catalog",
  "office.delivery",
  "office.catalog",
  "office.directory",
  "bossDirectives.get",
  "bossDirectives.save",
  "bossDirectives.rollback",
  "bossDirectives.previewForBot",
  "office.bot.cloudProfiles",
  "office.bot.handoff",
  "office.bot.ask",
  "botMail.send", "botMail.inbox", "botMail.reply", "botMail.list", "botMail.cancel",
  "office.bot.save",
  "office.bot.delete",
  "office.read",
  "office.open",
  "office.new",
  "office.progress",
  "office.chat",
  "office.file.save",
  "office.memory.read",
  "office.memory.manage",
  "office.dispatch",
  "botSubtask.unbind",
  "office.dispatch.watch",
  "office.dispatch.report",
  "workspace.project.browse",
  "workspace.project.select",
  "thread.create",
  "thread.fork",
  "thread.provider.read",
  "thread.provider.switch",
  "thread.archive",
  "thread.model.read",
  "thread.model.set",
  "thread.read",
  "thread.watch",
  "thread.questions.read",
  "thread.questions.answer",
  "thread.image.read",
  "thread.document.read",
  "thread.file.upload",
  "thread.send",
  "thread.queue.read",
  "thread.queue.add",
  "thread.queue.change",
  "thread.interrupt",
  "automations.list",
  "automations.save",
  "automations.delete",
  "automations.toggle",
  "automations.run",
  "automations.cancel",
  "automations.runs",
  "taskItems.list",
  "taskItems.create",
  "taskItems.update",
  "taskItems.comment",
  "taskItems.delete",
  "knowledge.search",
  "archive.search",
  "archive.stats",
  "fleet.health",
  "fleet.node.invite",
  "fleet.node.list",
  "fleet.node.revoke",
  "botTokens.list",
  "botTokens.issue",
  "botTokens.revoke",
  "audit.list",
  "notifications.status",
  "notifications.test",
] as const;

export type RemoteAction = (typeof REMOTE_ACTIONS)[number];

export interface RuntimeFingerprint {
  bundleHash?: string;
  runnerBundleHash?: string;
  runnerProtocolVersion?: number;
  buildVersion: string;
  nodeVersion: string;
  nodeKind?: "cua_node" | "homebrew" | "local" | "system" | "other";
  pid: number;
  startedAt: number;
  keepAliveVerified: boolean | null;
}

export interface RemoteAuthMessage {
  type: "auth";
  protocolVersion: number;
  role: "browser" | "bridge" | "context" | "bot";
  capabilities?: string[];
  instanceId: string;
  token: string;
  meta?: RuntimeFingerprint;
}

export interface RemoteRequestMessage {
  type: "request";
  requestId: string;
  action: RemoteAction;
  payload: Record<string, unknown>;
}

export interface RoutedRemoteRequestMessage extends RemoteRequestMessage {
  clientId: string;
}

export const READ_FAILURES = [
  "native_missing", "projection_incomplete", "history_mismatch", "unauthorized",
  "payload_too_large", "host_offline", "timeout", "rate_limited", "upstream_error",
] as const;
export type ReadFailure = typeof READ_FAILURES[number];
export type ReadStage = "route" | "native" | "projection" | "history" | "response";
export const NATIVE_MISSING_MESSAGE = "任务不存在或当前不可见。";
export const THREAD_READ_PAGE_BYTES = MAX_REMOTE_FRAME_BYTES - 16_384;

// Classifying a string never grants access. Only the exact legacy missing
// response, or the typed requireTask failure, may enter the recovery guard.
export function readFailureCode(message: string): ReadFailure {
  if (message === NATIVE_MISSING_MESSAGE) return "native_missing";
  if (/401|403|权限|无权|拒绝|未授权|forbidden|unauthori[sz]ed|access denied/iu.test(message)) return "unauthorized";
  if (/429|限流|频繁|rate.limit|too many requests/iu.test(message)) return "rate_limited";
  if (/413|超限|过大|容量|payload.too.large|frame.too.large/iu.test(message)) return "payload_too_large";
  if (/离线|未连接|断开|offline|disconnected|ECONNRESET/iu.test(message)) return "host_offline";
  if (/超时|timeout|timed out/iu.test(message)) return "timeout";
  return "upstream_error";
}

export interface RoutedRemoteResponseMessage {
  readFailure?: ReadFailure;
  type: "response";
  clientId: string;
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface RemoteResponseMessage {
  type: "response";
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
  status?: number;
  code?: string;
}

export interface RoutedRemoteEventMessage {
  type: "event";
  clientId?: string;
  requestId?: string;
  event: string;
  data: unknown;
}

export interface RemoteEventMessage {
  type: "event";
  requestId?: string;
  event: string;
  data: unknown;
}

export interface ManagedLineage {
  version: 1;
  kind: "placeholder" | "segment" | "final";
  step?: number;
  // Includes only observed transient steps consumed by the authoritative
  // finalization (promotion to final or bounded commentary eviction).
  retiredSteps?: number[];
}

export interface RemoteConversationMessage {
  managedLineage?: ManagedLineage;
  subagent?: SubagentActivity;
  id: string;
  turnId: string;
  role: "user" | "assistant";
  text: string;
  phase: string | null;
  errorCode?: string;
  createdAt: number | null;
  imageIds?: string[];
  documents?: RemoteDocumentReference[];
}

export interface RemoteDocumentReference {
  documentId: string;
  fileName: string;
}

export interface RemoteDocumentContent extends RemoteDocumentReference {
  mediaType: "text/markdown" | "text/plain";
  text: string;
}

export interface RemoteModelState {
  model: string | null;
  reasoningEffort: string | null;
  // Only a full native settings snapshot can confirm an inherited default.
  // A compact endpoint's null may merely omit the effective effort.
  reasoningEffortStatus?: "default" | "unknown";
  // Omission means the current CLI/Desktop did not expose an authoritative tier.
  serviceTier?: string | null;
  // An explicit durable next-turn choice, including a pending running-turn change.
  nextServiceTier?: "priority" | null;
}

export function remoteServiceTier(value: unknown): "priority" | null | undefined {
  if (value === null || value === "default" || value === "standard") return null;
  if (value === "priority" || value === "fast") return "priority";
  return undefined;
}

export interface RemoteTurnError {
  turnId: string;
  message: string;
  errorCode?: string;
  createdAt: number | null;
}

export interface RemoteThreadPage {
  authoritativeRead?: boolean;
  authoritativeRevision?: number;
  staleReasonCode?: ReadFailure;
  staleStage?: ReadStage;
  staleRetryable?: boolean;
  staleCorrelationId?: string;
  staleDetail?: string;
  staleObservedAt?: string;
  staleLatencyMs?: number;
  staleBytes?: number;
  threadId: string;
  title: string;
  status: "active" | "idle" | "notLoaded" | "systemError" | "unknown";
  messages: RemoteConversationMessage[];
  turnErrors?: RemoteTurnError[];
  nextCursor: string | null;
  latestTurn?: { id: string; status: string; error: string | null; errorCode?: string | null } | null;
  remoteTurnId?: string | null;
  runtimeStatus?: "active" | "idle" | "unknown";
  stale?: boolean;
  cachedAt?: number;
  offlineReason?: string;
  cachedModel?: { model: string | null; reasoningEffort: string | null };
  handoffInfo?: BotThreadHandoffInfo;
}

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{5,127}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const IMAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/iu;
const DOCUMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u;
const FOLDER_ID_PATTERN = /^folder-[a-f0-9]{40}$/u;
// Provider-qualified CLI model IDs may contain a slash, for example
// `openai-codex/gpt-6.1-sol`; keep the rest of the identifier conservative so
// it remains safe to transport through browser and relay request payloads.
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,127}$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && INSTANCE_ID_PATTERN.test(value);
}

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

export function isThreadId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export const CONTEXT_BLOCKED_SEGMENT =
  /(?:^\.|credentials?|secrets?|password|passwd|token|cookie|授权|凭据|密码|密钥|\.env|\.pem$|\.key$|\.sqlite|\.db$|config\.json$)/iu;

export const CONTEXT_CREDENTIAL_FILE =
  /(?:(?:^|[-_.])id_(?:rsa|dsa|ecdsa|ed25519)|private[-_.]?key|service[-_]?account|adminsdk|[-_.]key\.json$|apikeys?|^auth\.json$|kubeconfig|\.kube|tfvars|tfstate|htpasswd|netrc|npmrc|pypirc|keystore|\.(?:p12|pfx|jks|p8)$|keychain|gcloud|^aws$|google-services\.json$|GoogleService-Info\.plist$)/iu;

export function isBlockedContextSegment(segment: string): boolean {
  return !segment || segment === "." || segment === ".." || segment.includes("\\") ||
    /[\x00-\x1f]/u.test(segment) ||
    CONTEXT_BLOCKED_SEGMENT.test(segment) ||
    CONTEXT_CREDENTIAL_FILE.test(segment);
}

export function isSafeContextRelativePath(relPath: string): boolean {
  if (
    typeof relPath !== "string" ||
    !relPath.trim() ||
    relPath.length > 512 ||
    relPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(relPath) ||
    relPath.includes("\\") ||
    /[\x00-\x1f]/u.test(relPath)
  ) {
    return false;
  }
  return relPath.split("/").every((part) => !isBlockedContextSegment(part));
}

export function isRemoteImageId(value: unknown): value is string {
  return typeof value === "string" && IMAGE_ID_PATTERN.test(value);
}

export function isRemoteDocumentId(value: unknown): value is string {
  return typeof value === "string" && DOCUMENT_ID_PATTERN.test(value);
}

export function isRemoteAction(value: unknown): value is RemoteAction {
  return (
    typeof value === "string" &&
    (REMOTE_ACTIONS as readonly string[]).includes(value)
  );
}

function decodedBase64Bytes(value: string): number | null {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)
  ) {
    return null;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export function validateRemoteImagePayloads(value: unknown): RemoteImagePayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_REMOTE_IMAGES) {
    throw new Error(`最多只能发送 ${MAX_REMOTE_IMAGES} 张图片。`);
  }
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("图片格式无效。");
    const bytes = typeof entry.dataBase64 === "string"
      ? decodedBase64Bytes(entry.dataBase64)
      : null;
    if (
      typeof entry.name !== "string" ||
      entry.name.length < 1 ||
      entry.name.length > 120 ||
      typeof entry.mimeType !== "string" ||
      !(REMOTE_IMAGE_MIME_TYPES as readonly string[]).includes(entry.mimeType) ||
      bytes === null ||
      bytes < 1 ||
      bytes > MAX_REMOTE_IMAGE_BYTES
    ) {
      throw new Error("图片格式无效或超过大小限制。");
    }
    return entry as unknown as RemoteImagePayload;
  });
}

export function safeTokenEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(actualBytes, expectedBytes);
}

export function parseJsonFrame(frame: unknown): Record<string, unknown> {
  const bytes = Buffer.isBuffer(frame)
    ? frame
    : Buffer.from(typeof frame === "string" ? frame : String(frame));
  if (bytes.byteLength > MAX_REMOTE_FRAME_BYTES) {
    throw new Error("消息体超过限制。");
  }
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(parsed)) throw new Error("消息格式无效。");
  return parsed;
}

export function validateRuntimeFingerprint(value: unknown): RuntimeFingerprint | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("运行指纹格式无效。");
  const allowedKeys = new Set([
    "bundleHash",
    "runnerBundleHash",
    "runnerProtocolVersion",
    "buildVersion",
    "nodeVersion",
    "nodeKind",
    "pid",
    "startedAt",
    "keepAliveVerified",
  ]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new Error("运行指纹包含未知字段。");
  }
  const bundleHash = value.bundleHash;
  if (bundleHash !== undefined && (typeof bundleHash !== "string" || !/^[a-f0-9]{16,64}$/iu.test(bundleHash))) {
    throw new Error("运行指纹哈希无效。");
  }
  const runnerBundleHash = value.runnerBundleHash;
  if (runnerBundleHash !== undefined && (typeof runnerBundleHash !== "string" || !/^[a-f0-9]{16,64}$/iu.test(runnerBundleHash))) {
    throw new Error("运行指纹宿主哈希无效。");
  }
  const runnerProtocolVersion = value.runnerProtocolVersion;
  if (
    runnerProtocolVersion !== undefined &&
    (typeof runnerProtocolVersion !== "number" || !Number.isInteger(runnerProtocolVersion) || runnerProtocolVersion < 1 || runnerProtocolVersion > 1_000)
  ) {
    throw new Error("运行指纹宿主协议版本无效。");
  }
  if (typeof value.buildVersion !== "string" || !/^[A-Za-z0-9._-]{1,80}$/u.test(value.buildVersion)) {
    throw new Error("运行指纹版本号无效。");
  }
  if (typeof value.nodeVersion !== "string" || !/^v?\d+\.\d+\.\d+[A-Za-z0-9._-]{0,32}$/u.test(value.nodeVersion)) {
    throw new Error("运行指纹 Node 版本无效。");
  }
  const nodeKind = value.nodeKind;
  if (
    nodeKind !== undefined &&
    nodeKind !== "cua_node" &&
    nodeKind !== "homebrew" &&
    nodeKind !== "local" &&
    nodeKind !== "system" &&
    nodeKind !== "other"
  ) {
    throw new Error("运行指纹运行时类型无效。");
  }
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid < 1 || value.pid > 99_999_999) {
    throw new Error("运行指纹 PID 无效。");
  }
  if (typeof value.startedAt !== "number" || !Number.isFinite(value.startedAt) || value.startedAt < 0) {
    throw new Error("运行指纹启动时间无效。");
  }
  if (value.keepAliveVerified !== null && typeof value.keepAliveVerified !== "boolean") {
    throw new Error("运行指纹自愈状态无效。");
  }
  return {
    ...(bundleHash ? { bundleHash: bundleHash.toLowerCase() } : {}),
    ...(runnerBundleHash ? { runnerBundleHash: runnerBundleHash.toLowerCase() } : {}),
    ...(runnerProtocolVersion !== undefined ? { runnerProtocolVersion } : {}),
    buildVersion: value.buildVersion,
    nodeVersion: value.nodeVersion,
    ...(nodeKind ? { nodeKind } : {}),
    pid: value.pid,
    startedAt: Math.trunc(value.startedAt),
    keepAliveVerified: value.keepAliveVerified,
  };
}

export function validateAuthMessage(value: Record<string, unknown>): RemoteAuthMessage {
  const minimumTokenLength = value.role === "browser" ? 4 : 24;
  if (
    value.type !== "auth" ||
    value.protocolVersion !== REMOTE_PROTOCOL_VERSION ||
    (value.role !== "browser" && value.role !== "bridge" && value.role !== "context" && value.role !== "bot") ||
    !isInstanceId(value.instanceId) ||
    typeof value.token !== "string" ||
    value.token.length < minimumTokenLength ||
    value.token.length > 512
    || (value.capabilities !== undefined && (!Array.isArray(value.capabilities) || value.capabilities.length > 8 ||
      value.capabilities.some(c => typeof c !== "string" || c.length > 40)))
  ) {
    throw new Error("认证信息无效。");
  }
  const meta = value.meta !== undefined ? validateRuntimeFingerprint(value.meta) : undefined;
  return {
    ...(value as unknown as RemoteAuthMessage),
    ...(meta ? { meta } : {}),
  };
}

// A Relay-issued event, not an action that a browser or a Bridge may invoke.
export const BOSS_DIRECTIVES_SYNC = "bossDirectives.sync";
export function validateBossDirectiveSync(value: unknown): GlobalBossDirectiveConfig {
  if (!isRecord(value) || value.type !== "event" || value.event !== BOSS_DIRECTIVES_SYNC) {
    throw Error("全局老板指示同步消息无效。");
  }
  return validateBossDirectiveConfig(value.data);
}

export function validateBrowserRequest(
  value: Record<string, unknown>,
  messageCharLimit = MAX_REMOTE_MESSAGE_CHARS,
): RemoteRequestMessage {
  const requestKeys = Object.keys(value).sort().join(",");
  if (
    requestKeys !== "action,payload,requestId,type" ||
    value.type !== "request" ||
    !isRequestId(value.requestId) ||
    !isRemoteAction(value.action) ||
    !isRecord(value.payload)
  ) {
    throw new Error("请求格式无效。");
  }

  const payload = value.payload;
  const allowedPayloadKeys: Record<RemoteAction, readonly string[]> = {
    "office.worker.read": ["botId"],
    "office.worker.save": ["botId", "pairs", "revision", "configured"],
    "system.worker.read": [],
    "bossDirectives.get": [],
    "bossDirectives.save": ["expectedVersion", "groups", "note"],
    "bossDirectives.rollback": ["targetVersion", "note"],
    "bossDirectives.previewForBot": ["botId", "machineId"],
    "system.worker.save": ["pairs", "revision", "configured"],
    "worker.create": ["projectId", "modelId", "reasoningEffort", "sourceBotThreadId"],
    "context.catalog": [],
    "context.search": ["query", "sourceId", "project", "machineId", "limit"],
    "context.read": ["resultId", "handle", "machineId", "project", "projectId", "relPath", "offset", "maxChars"],
    "tasks.list": ["taskDelta"],
    "account.usage": [],
    "workspace.catalog": [],
    "office.delivery": ["botId"],
    "office.catalog": ["refresh"],
    "office.directory": ["query", "machineId", "includeOffline"],
    "office.bot.cloudProfiles": ["botId", "machineId", "query"],
    "office.bot.handoff": ["botId", "targetMachineId", "note"],
    "botMail.send": ["toBot","machineId","type","title","body","refTaskId","artifactPaths","correlationId","idempotencyKey","bossApprovedRef"],
    "botMail.inbox": ["unreadOnly","status","limit"],
    "botMail.reply": ["mailId","status","summary","linkedTaskId"],
    "botMail.list": [],
    "botMail.cancel": ["mailId"],
    "office.bot.ask": [
      "targetBot",
      "question",
      "machineId",
      "timeoutMs",
      "sourceBotId",
      "sourceThreadId",
      "sourceBotThreadId",
      "callerThreadId",
      "askDepth",
    ],
    "office.bot.save": ["id", "name", "avatar", "projectIds", "revision", "modelId", "reasoningEffort", "serviceTier"],
    "office.bot.delete": ["botId", "revision"],
    "office.read": ["projectId", "botId", "before"],
    "office.open": ["botId"],
    "office.new": ["botId", "sourceThreadId", "tabAction"],
    "office.progress": ["projectId", "botId"],
    "office.chat": ["projectId", "botId", "exchangeId", "text"],
    "office.file.save": ["projectId", "botId", "file", "text", "revision"],
    "office.memory.read": ["botId", "query", "includeTidyPreview"],
    "office.memory.manage": [
      "botId",
      "op",
      "userConfirmed",
      "policyEnabled",
      "standingInstructions",
      "confirmGrant",
      "idempotencyKey",
      "memoryId",
      "tier",
      "expectedVersion",
      "title",
      "content",
      "applicableWhen",
      "verificationMethod",
      "sourceRef",
      "reason",
      "changeId",
      "planId",
      "planDigest",
      "operations",
    ],
    "office.dispatch": ["projectId", "botId", "exchangeId", "draftId", "modelId", "reasoningEffort", "existingOnly"],
    "botSubtask.unbind": ["childThreadId", "expectedBotThreadId"],
    "office.dispatch.watch": ["workerThreadId", "botThreadId", "taskLabel", "taskId", "sameTurn"],
    "office.dispatch.report": ["workerThreadId", "botThreadId", "summary", "status", "taskId", "commits", "rollback", "artifacts"],
    "workspace.project.browse": ["parentId"],
    "workspace.project.select": ["folderId"],
    "thread.create": ["modelId", "projectId", "reasoningEffort"],
    "thread.fork": ["threadId", "turnId"],
    "thread.provider.read": ["threadId"],
    "thread.provider.switch": ["threadId", "modelId", "providerId", "operationId", "userConfirmed"],
    "thread.archive": ["threadId"],
    "thread.read": ["cursor", "threadId", "ifNoneMatchRevision"],
    "thread.watch": ["enabled", "threadId"],
    "thread.questions.read": ["threadId"],
    "thread.questions.answer": ["threadId", "questionId", "answers"],
    "thread.model.read": ["threadId"],
    "thread.model.set": ["threadId", "modelId", "reasoningEffort", "serviceTier"],
    "thread.image.read": ["imageId", "threadId"],
    "thread.document.read": ["documentId", "threadId"],
    "thread.file.upload": ["threadId", "uploadId", "name", "mimeType", "size", "offset", "dataBase64"],
    "thread.queue.read": ["threadId"],
    "thread.queue.add": ["threadId", "entryId", "text", "images", "files"],
    "thread.queue.change": ["threadId", "revision", "operation", "entryId", "text"],
    "thread.send": ["images", "files", "text", "threadId", "managedRequestId"],
    "thread.interrupt": ["threadId", "turnId", "reason", "suppressCallback"],
    "automations.list": [],
    "automations.save": [
      "id",
      "name",
      "enabled",
      "machineId",
      "machineName",
      "projectId",
      "projectName",
      "modelId",
      "modelName",
      "reasoningEffort",
      "schedule",
      "timezone",
      "sessionMode",
      "targetThreadId",
      "prompt",
      "steps",
      "nativeAutomationId",
      "hasMemory",
      "quietHeartbeat",
    ],
    "automations.delete": ["automationId"],
    "automations.toggle": ["automationId", "enabled", "reason", "botThreadId", "actor"],
    "automations.run": ["automationId"],
    "automations.cancel": ["automationId"],
    "automations.runs": ["automationId", "limit"],
    "taskItems.list": ["botThreadId", "botId", "machineId", "status", "query", "projectName", "limit"],
    "taskItems.create": [
      "title",
      "description",
      "doneMeans",
      "summary",
      "status",
      "botThreadId",
      "botId",
      "botName",
      "machineId",
      "machineName",
      "projectId",
      "projectName",
      "projectColor",
      "linkedThreads",
      "linkThreadId",
      "needsYou",
      "source",
      "actor",
    ],
    "taskItems.update": [
      "taskId",
      "status",
      "title",
      "description",
      "doneMeans",
      "summary",
      "projectId",
      "projectName",
      "projectColor",
      "machineId",
      "machineName",
      "needsYou",
      "linkThread",
      "linkThreadId",
      "unlinkThreadId",
      "comment",
      "actor",
    ],
    "taskItems.comment": ["taskId", "comment", "summary", "actor", "threadId"],
    "taskItems.delete": ["taskId"],
    "knowledge.search": ["query", "projectName", "botName", "machineId", "status", "kind", "limit"],
    "archive.search": ["query", "kind", "botId", "botName", "machineId", "projectName", "action", "status", "since", "until", "limit", "offset"],
    "archive.stats": [],
    "fleet.health": [],
    "fleet.node.invite": ["nodeId", "nodeName", "label", "ttlMs"],
    "fleet.node.list": ["includeRevoked"],
    "fleet.node.revoke": ["nodeId", "reason"],
    "botTokens.list": [],
    "botTokens.issue": ["id", "label", "role", "scopes", "machineId", "botId", "botThreadId"],
    "botTokens.revoke": ["tokenId", "reason", "graceMs"],
    "audit.list": ["limit", "action", "allowed", "principalId"],
    "notifications.status": [],
    "notifications.test": ["channel", "message"],
  };
  if ((value.action === "taskItems.create" || value.action === "taskItems.update") &&
      payload.linkThreadId !== undefined &&
      (!isThreadId(payload.linkThreadId) || payload.linkThread !== undefined || payload.linkedThreads !== undefined)) {
    throw Error("关联对话 ID 无效或重复指定。");
  }
  const allowedKeys = new Set(allowedPayloadKeys[value.action]);
  if (["thread.send", "thread.queue.add", "thread.create", "worker.create", "office.dispatch", "office.dispatch.watch"].includes(value.action)) {
    for (const k of ["taskId", "botId", "notifyBotThreadId", "notify"]) allowedKeys.add(k);
    if ((payload.taskId !== undefined && !isTaskItemId(payload.taskId)) ||
        (payload.botId !== undefined && (typeof payload.botId !== "string" ||
          (!officeBotId.test(payload.botId) && !officeProjectId.test(payload.botId)))) ||
        (payload.notifyBotThreadId !== undefined && !isThreadId(payload.notifyBotThreadId)) ||
        (payload.notify !== undefined && typeof payload.notify !== "boolean")) throw Error("回信来源参数无效。");
  }
  if (value.action === "office.dispatch.report") {
    for (const k of ["turnId", "dedupeKey"]) {
      allowedKeys.add(k);
      if (payload[k] !== undefined && (typeof payload[k] !== "string" || !/^[a-zA-Z0-9._:-]{1,160}$/u.test(payload[k]))) throw Error("回信轮次无效。");
    }
  }
  if (Object.keys(payload).some((key) => !allowedKeys.has(key))) {
    throw new Error("请求格式无效。");
  }
  if (value.action === "thread.read" && Object.hasOwn(payload, "ifNoneMatchRevision")) {
    const revision = payload.ifNoneMatchRevision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw Error("对话版本无效。");
    }
  }
  if (value.action.startsWith("botMail.")) {
    const str=(x:unknown,max:number,lines=false)=>typeof x==="string" && !!x.trim() && x.length<=max &&
      !(lines ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u : /[\x00-\x1f\x7f]/u).test(x);
    const tagged=(x:unknown,prefix:string)=>typeof x==="string" && x.startsWith(prefix) && isThreadId(x.slice(prefix.length));
    if ((value.action==="botMail.send" && (!str(payload.toBot,120) || (typeof payload.type!=="string" || !["handoff","question","status"].includes(payload.type)) ||
          !str(payload.title,120) || !str(payload.body,4000,true) || (payload.machineId!==undefined && !isInstanceId(payload.machineId)) ||
          (payload.refTaskId!==undefined && !isTaskItemId(payload.refTaskId)) || (payload.idempotencyKey!==undefined && !str(payload.idempotencyKey,128)) ||
          (payload.bossApprovedRef!==undefined && !str(payload.bossApprovedRef,160)) || (payload.correlationId!==undefined && !tagged(payload.correlationId,"corr-")) ||
          (payload.artifactPaths!==undefined && (!Array.isArray(payload.artifactPaths) || payload.artifactPaths.length>12 || !payload.artifactPaths.every(x=>str(x,300)))))) ||
        (value.action==="botMail.inbox" && ((payload.unreadOnly!==undefined && typeof payload.unreadOnly!=="boolean") ||
          (payload.status!==undefined && (typeof payload.status!=="string" || !["queued","delivered","accepted","done","declined","failed","cancelled"].includes(payload.status))) ||
          (payload.limit!==undefined && (typeof payload.limit!=="number" || !Number.isSafeInteger(payload.limit) || payload.limit<1 || payload.limit>50)))) ||
        ((value.action==="botMail.cancel" || value.action==="botMail.reply") && !tagged(payload.mailId,"mail-")) ||
        (value.action==="botMail.reply" && ((typeof payload.status!=="string" || !["accepted","declined","done"].includes(payload.status)) || !str(payload.summary,600,true) ||
          (payload.linkedTaskId!==undefined && !isTaskItemId(payload.linkedTaskId))))) throw Error("内部邮箱参数无效。");
  }
  if (value.action === "bossDirectives.save" || value.action === "bossDirectives.rollback") {
    const version = value.action === "bossDirectives.save" ? payload.expectedVersion : payload.targetVersion;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
        (payload.note !== undefined && (typeof payload.note !== "string" || payload.note.length > 500 || payload.note.includes("\0")))) {
      throw Error("全局老板指示版本或备注无效。");
    }
    if (value.action === "bossDirectives.save") validateBossDirectiveGroups(payload.groups);
  }
  if (value.action === "bossDirectives.previewForBot" &&
      (typeof payload.botId !== "string" || !officeBotId.test(payload.botId) ||
       (payload.machineId !== undefined && !isInstanceId(payload.machineId)))) {
    throw Error("请选择正确的 BOT 与所属电脑。");
  }
  const actionWithoutThread = value.action.startsWith("botMail.") ||
    value.action.startsWith("bossDirectives.") ||
    value.action.startsWith("context.") || value.action.startsWith("office.") ||
    value.action.startsWith("automations.") ||
    value.action === "botSubtask.unbind" || value.action.startsWith("taskItems.") ||
    value.action === "knowledge.search" ||
    value.action === "archive.search" ||
    value.action === "archive.stats" ||
    value.action.startsWith("botTokens.") ||
    value.action.startsWith("notifications.") ||
    value.action === "audit.list" ||
    value.action === "fleet.health" ||
    value.action.startsWith("fleet.node.") ||
    value.action === "tasks.list" ||
    value.action === "account.usage" ||
    value.action === "workspace.catalog" ||
    value.action === "workspace.project.browse" ||
    value.action === "workspace.project.select" ||
    value.action === "thread.create" ||
    value.action === "worker.create" ||
    value.action === "system.worker.read" ||
    value.action === "system.worker.save" || value.action === "office.worker.read" || value.action === "office.worker.save";
  if (
    !actionWithoutThread &&
    !isThreadId(payload.threadId)
  ) {
    throw new Error("任务 ID 无效。");
  }
  if (value.action === "tasks.list" && payload.taskDelta !== undefined && payload.taskDelta !== true) {
    throw Error("任务增量参数无效。");
  }
  if (value.action === "office.catalog" &&
      payload.refresh !== undefined && typeof payload.refresh !== "boolean") throw Error("办公室参数无效。");
  if (value.action === "office.directory") {
    if (
      (payload.query !== undefined && (typeof payload.query !== "string" || [...payload.query].length > 120 || /[\x00-\x1f]/u.test(payload.query))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.includeOffline !== undefined && typeof payload.includeOffline !== "boolean")
    ) {
      throw Error("目录查询参数无效。");
    }
  }
  if (value.action === "office.bot.cloudProfiles") {
    if (
      (payload.botId !== undefined && (typeof payload.botId !== "string" || !officeBotId.test(payload.botId))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.query !== undefined && (typeof payload.query !== "string" || [...payload.query].length > 120 || /[\x00-\x1f]/u.test(payload.query)))
    ) {
      throw Error("云端档案查询参数无效。");
    }
  } else if (value.action === "office.bot.handoff") {
    if (
      typeof payload.botId !== "string" ||
      !officeBotId.test(payload.botId) ||
      !isInstanceId(payload.targetMachineId) ||
      (payload.note !== undefined &&
        (typeof payload.note !== "string" ||
          [...payload.note].length > MAX_BOT_HANDOFF_NOTE_CHARS ||
          payload.note.length > MAX_BOT_HANDOFF_NOTE_CHARS * 4 ||
          payload.note.includes("\0")))
    ) {
      throw Error("跨机接力参数无效。");
    }
  }
  if (value.action === "office.new" && (!officeBotId.test(String(payload.botId)) || !isThreadId(payload.sourceThreadId) ||
      (payload.tabAction !== undefined && payload.tabAction !== "add" && payload.tabAction !== "close"))) {
    throw Error("BOT 新对话参数无效。");
  }
  if (value.action === "office.bot.save") {
    if (!validOfficeProfile(payload)) throw Error("BOT 设置无效。");
  } else if (value.action === "office.bot.delete") {
    if (typeof payload.botId !== "string" || !officeBotId.test(payload.botId)) throw Error("BOT 标识无效。");
    if (payload.revision !== undefined && (!Number.isSafeInteger(payload.revision) || Number(payload.revision) < 0)) {
      throw Error("BOT 版本号无效。");
    }
  } else if (value.action === "botSubtask.unbind") {
    if (!isThreadId(payload.childThreadId) ||
        (payload.expectedBotThreadId !== undefined && !isThreadId(payload.expectedBotThreadId))) {
      throw Error("子对话归属参数无效。");
    }
  } else if (value.action === "office.dispatch.watch") {
    if (!isThreadId(payload.workerThreadId) || (payload.botThreadId !== undefined && !isThreadId(payload.botThreadId)) ||
        payload.workerThreadId === payload.botThreadId ||
        (payload.taskLabel !== undefined && (typeof payload.taskLabel !== "string" || payload.taskLabel.length > 120)) ||
        (payload.taskId !== undefined && !isTaskItemId(payload.taskId)) ||
        (payload.sameTurn !== undefined && typeof payload.sameTurn !== "boolean")) {
      throw Error("异步回信监视参数无效。");
    }
  } else if (value.action === "office.dispatch.report") {
    const validStatus =
      payload.status === undefined ||
      payload.status === "completed" ||
      payload.status === "failed" ||
      (typeof payload.status === "string" && ["blocked", "timeout", "stalled", "waiting_approval", "running"].includes(payload.status)) ||
      payload.status === "needs_you" ||
      payload.status === "interrupted";
    const validCommits =
      payload.commits === undefined ||
      (Array.isArray(payload.commits) &&
        payload.commits.length <= 20 &&
        payload.commits.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 160));
    const validRollback =
      payload.rollback === undefined ||
      (typeof payload.rollback === "string" && payload.rollback.length <= 600);
    const validArtifacts =
      payload.artifacts === undefined ||
      (Array.isArray(payload.artifacts) &&
        payload.artifacts.length <= 20 &&
        payload.artifacts.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 240));
    if (!isThreadId(payload.workerThreadId) ||
        (payload.botThreadId !== undefined && (!isThreadId(payload.botThreadId) || payload.botThreadId === payload.workerThreadId)) ||
        typeof payload.summary !== "string" || !payload.summary.trim() || payload.summary.length > 2000 ||
        !validStatus ||
        !validCommits ||
        !validRollback ||
        !validArtifacts ||
        (payload.taskId !== undefined && !isTaskItemId(payload.taskId))) {
      throw Error("异步回信摘要无效。");
    }
  } else if (value.action === "office.bot.ask") {
    if (
      typeof payload.targetBot !== "string" ||
      !payload.targetBot.trim() ||
      payload.targetBot.length > 120 ||
      /[\x00-\x1f]/u.test(payload.targetBot) ||
      typeof payload.question !== "string" ||
      !payload.question.trim() ||
      payload.question.length > MAX_ASK_BOT_QUESTION_CHARS ||
      payload.question.includes("\0") ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.timeoutMs !== undefined &&
        (typeof payload.timeoutMs !== "number" ||
          !Number.isInteger(payload.timeoutMs) ||
          payload.timeoutMs < MIN_ASK_BOT_TIMEOUT_MS ||
          payload.timeoutMs > MAX_ASK_BOT_TIMEOUT_MS)) ||
      (payload.sourceBotId !== undefined &&
        (typeof payload.sourceBotId !== "string" ||
          (!officeBotId.test(payload.sourceBotId) && !officeProjectId.test(payload.sourceBotId)))) ||
      (payload.sourceThreadId !== undefined && !isThreadId(payload.sourceThreadId)) ||
      (payload.sourceBotThreadId !== undefined && !isThreadId(payload.sourceBotThreadId)) ||
      (payload.callerThreadId !== undefined && !isThreadId(payload.callerThreadId)) ||
      (payload.askDepth !== undefined &&
        (typeof payload.askDepth !== "number" ||
          !Number.isSafeInteger(payload.askDepth) ||
          payload.askDepth < 0 ||
          payload.askDepth > 10))
    ) {
      throw Error("跨 BOT 咨询参数无效。");
    }
  } else if (
    value.action.startsWith("office.") &&
    value.action !== "office.catalog" &&
    value.action !== "office.directory" &&
    value.action !== "office.bot.cloudProfiles" &&
    value.action !== "office.bot.handoff"
  ) {
    const { botId, projectId } = payload;
    const validId = botId === undefined ? typeof projectId === "string" && officeProjectId.test(projectId) :
      projectId === undefined && typeof botId === "string" && (officeBotId.test(botId) || officeProjectId.test(botId));
    if (!validId) throw Error("BOT 标识无效。");
  }
  if (value.action === "office.read" && payload.before !== undefined &&
      (typeof payload.before !== "string" || !officeRequestId.test(payload.before))) throw Error("负责人历史游标无效。");
  if ((value.action === "office.chat" || value.action === "office.dispatch") &&
      (typeof payload.exchangeId !== "string" || !officeRequestId.test(payload.exchangeId))) throw Error("负责人请求 ID 无效。");
  if (value.action === "office.chat" &&
      (typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > OFFICE_INPUT_LIMIT)) throw Error("负责人消息无效。");
  if (value.action === "office.file.save" &&
      (!officeFiles.slice(0, 3).some(file => payload.file === file) || !Number.isSafeInteger(payload.revision) ||
       typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > OFFICE_FILE_LIMIT)) throw Error("负责人文档无效。");
  if (value.action === "office.dispatch" &&
      (typeof payload.modelId !== "string" || !MODEL_ID_PATTERN.test(payload.modelId) ||
       typeof payload.draftId !== "string" || !officeRequestId.test(payload.draftId))) throw Error("执行任务或模型无效。");
  if (value.action === "context.search" &&
    (typeof payload.query !== "string" || !payload.query.trim() || [...payload.query].length > 120 || /[\x00-\x1f]/u.test(payload.query) ||
      (payload.sourceId !== undefined && (typeof payload.sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,80}:[a-zA-Z0-9_-]{1,60}$/u.test(payload.sourceId))) ||
      (payload.project !== undefined && (typeof payload.project !== "string" || !payload.project.trim() || payload.project.length > 160 || /[/\\\x00-\x1f]/u.test(payload.project))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 20)))) throw Error("检索参数无效。");
  if (value.action === "context.read") {
    const hasResultId = payload.resultId !== undefined;
    const hasHandle = payload.handle !== undefined;
    if (hasResultId && hasHandle && payload.resultId !== payload.handle) {
      throw Error("检索结果 ID 无效。");
    }
    const opaqueId = hasResultId ? payload.resultId : payload.handle;
    const hasPathFields = payload.relPath !== undefined || payload.project !== undefined || payload.projectId !== undefined;
    if (payload.machineId !== undefined && !isInstanceId(payload.machineId)) {
      throw Error("电脑标识无效。");
    }
    if (payload.offset !== undefined && (!Number.isInteger(payload.offset) || Number(payload.offset) < 0 || Number(payload.offset) > 2_000_000)) {
      throw Error("分页偏移量无效。");
    }
    if (payload.maxChars !== undefined && (!Number.isInteger(payload.maxChars) || Number(payload.maxChars) < 100 || Number(payload.maxChars) > 32_000)) {
      throw Error("读取长度限制无效。");
    }
    if (opaqueId !== undefined) {
      if (hasPathFields || typeof opaqueId !== "string" || !/^[a-zA-Z0-9_-]{1,80}:[0-9a-f-]{36}$/iu.test(opaqueId)) {
        throw Error("检索结果 ID 无效。");
      }
    } else {
      if (payload.projectId !== undefined && payload.project !== undefined && payload.projectId !== payload.project) {
        throw Error("项目参数冲突。");
      }
      const projectRef = payload.projectId ?? payload.project;
      const relPath = payload.relPath;
      if (
        typeof projectRef !== "string" || !projectRef.trim() || projectRef.length > 160 || /[/\\\x00-\x1f]/u.test(projectRef) ||
        typeof relPath !== "string" || !isSafeContextRelativePath(relPath)
      ) {
        throw Error("读取路径参数无效。");
      }
    }
  }
  if (value.action === "workspace.project.browse" && payload.parentId !== undefined &&
      (typeof payload.parentId !== "string" || !FOLDER_ID_PATTERN.test(payload.parentId))) throw Error("文件夹目录无效。");
  if (value.action === "workspace.project.select" &&
      (typeof payload.folderId !== "string" || !FOLDER_ID_PATTERN.test(payload.folderId))) throw Error("文件夹选择无效。");
  if (value.action === "thread.questions.answer" &&
    (typeof payload.questionId !== "string" || !/^question-[0-9a-f]{32}$/u.test(payload.questionId) ||
     !isRecord(payload.answers) || Object.keys(payload.answers).length > 3 ||
     Object.entries(payload.answers).some(([key, answer]) => !/^q[0-2]$/u.test(key) || typeof answer !== "string" || !answer.trim() || answer.length > 12000))) {
    throw new Error("问题回答格式无效。");
  }
  if (value.action === "thread.model.set" &&
    (typeof payload.modelId !== "string" || !MODEL_ID_PATTERN.test(payload.modelId))) {
    throw new Error("模型无效。");
  }
  if (value.action === "thread.provider.switch" &&
    (!isThreadId(payload.operationId) || payload.userConfirmed !== true || typeof payload.providerId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(payload.providerId) || (payload.modelId !== undefined && (typeof payload.modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(payload.modelId))))) throw Error("通道接续确认参数无效。");
  if (value.action === "thread.fork" && !isThreadId(payload.turnId)) throw new Error("分支回合 ID 无效。");
  if (value.action === "thread.model.set" && payload.reasoningEffort !== undefined &&
      !isReasoningEffort(payload.reasoningEffort)) {
    throw new Error("思考强度无效。");
  }
  if (value.action === "thread.model.set" && payload.serviceTier !== undefined &&
      payload.serviceTier !== null && !isModelServiceTier(payload.serviceTier)) {
    throw new Error("速度选项无效。");
  }
  if (value.action === "worker.create" && payload.sourceBotThreadId !== undefined && !isThreadId(payload.sourceBotThreadId)) throw Error("来源BOT上下文无效。");
  if ((value.action === "worker.create" || value.action === "office.dispatch") && payload.reasoningEffort !== undefined && !isReasoningEffort(payload.reasoningEffort)) throw Error("思考强度无效。");
  if (value.action === "office.dispatch" && payload.existingOnly !== undefined && typeof payload.existingOnly !== "boolean") throw Error("派单检查标记无效。");
  if (value.action === "thread.create") {
    const keys = Object.keys(payload).sort();
    if (
      !["modelId,projectId", "modelId,projectId,reasoningEffort"].includes(keys.join(",")) ||
      (payload.reasoningEffort !== undefined && !isReasoningEffort(payload.reasoningEffort)) ||
      typeof payload.projectId !== "string" ||
      !PROJECT_ID_PATTERN.test(payload.projectId) ||
      typeof payload.modelId !== "string" ||
      !MODEL_ID_PATTERN.test(payload.modelId)
    ) {
      throw new Error("项目或模型无效。");
    }
  }
  if (
    value.action === "thread.image.read" &&
    !isRemoteImageId(payload.imageId)
  ) {
    throw new Error("图片 ID 无效。");
  }
  if (
    value.action === "thread.document.read" &&
    !isRemoteDocumentId(payload.documentId)
  ) {
    throw new Error("文档 ID 无效。");
  }
  if (value.action === "thread.file.upload") validateFileUploadChunk(payload);
  if (value.action === "thread.queue.add" && !isThreadId(payload.entryId)) throw new Error("排队条目 ID 无效。");
  if (value.action === "thread.watch" && typeof payload.enabled !== "boolean") throw new Error("订阅参数无效。");
  if (value.action === "thread.queue.change" &&
    (!Number.isSafeInteger(payload.revision) || Number(payload.revision) < 0 ||
     !["remove", "cancel", "resume", "sendNow", "sendEntry", "editStart", "editSave", "editCancel"].includes(String(payload.operation)) ||
     (["remove", "sendEntry", "editStart", "editSave", "editCancel"].includes(String(payload.operation)) && !isThreadId(payload.entryId)) ||
     (payload.operation === "editSave" && (typeof payload.text !== "string" || payload.text.length > messageCharLimit)))) throw new Error("队列操作无效。");
  if (value.action === "thread.send" || value.action === "thread.queue.add") {
    if (value.action === "thread.send" && payload.managedRequestId !== undefined && !isThreadId(payload.managedRequestId)) throw new Error("发送标识无效。");
    const text = payload.text;
    const images = validateRemoteImagePayloads(payload.images);
    const files = validateRemoteFilePayloads(payload.files);
    if (images.length + files.length > MAX_REMOTE_IMAGES) throw Error("图片和文件合计最多 3 个附件。");
    if (
      typeof text !== "string" ||
      (text.trim().length === 0 && images.length === 0 && files.length === 0) ||
      text.length > messageCharLimit
    ) {
      throw new Error("消息为空或超过长度限制。");
    }
  }
  if (value.action === "thread.interrupt") {
    if (
      (payload.turnId !== undefined && !isThreadId(payload.turnId)) ||
      (payload.reason !== undefined &&
        (typeof payload.reason !== "string" || payload.reason.length > 300 || /[\x00-\x1f\x7f]/u.test(payload.reason))) ||
      (payload.suppressCallback !== undefined && typeof payload.suppressCallback !== "boolean")
    ) {
      throw new Error("中断参数无效。");
    }
  }
  if (value.action === "automations.delete" || value.action === "automations.run" || value.action === "automations.cancel") {
    if (typeof payload.automationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/u.test(payload.automationId)) {
      throw new Error("自动化 ID 无效。");
    }
  }
  if (value.action === "automations.toggle") {
    const validActor = payload.actor === undefined || payload.actor === "user" || payload.actor === "bot";
    const validReason =
      payload.reason === undefined ||
      (typeof payload.reason === "string" && payload.reason.trim().length > 0 && payload.reason.length <= 300);
    const validBotThreadId = payload.botThreadId === undefined || isThreadId(payload.botThreadId);
    const botRequiresReason = payload.actor !== "bot" || (typeof payload.reason === "string" && payload.reason.trim().length > 0);
    if (
      typeof payload.automationId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/u.test(payload.automationId) ||
      typeof payload.enabled !== "boolean" ||
      !validActor ||
      !validReason ||
      !validBotThreadId ||
      !botRequiresReason
    ) {
      throw new Error("自动化开关参数无效。");
    }
  }
  if (value.action === "automations.runs") {
    if (
      (payload.automationId !== undefined &&
        (typeof payload.automationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/u.test(payload.automationId))) ||
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 200))
    ) {
      throw new Error("运行历史查询参数无效。");
    }
  }
  if (value.action === "automations.save") {
    const stepValidation = validateAutomationSteps(payload.steps);
    if (stepValidation.error) {
      throw new Error(stepValidation.error);
    }
    const hasSteps = Boolean(stepValidation.steps && stepValidation.steps.length > 0);
    if (stepValidation.steps?.some((step) => step.machineId !== undefined && !isInstanceId(step.machineId))) {
      throw new Error("流水线步骤目标设备 ID 无效。");
    }
    const validPrompt = hasSteps
      ? payload.prompt === undefined || (typeof payload.prompt === "string" && payload.prompt.length <= messageCharLimit)
      : typeof payload.prompt === "string" && Boolean(payload.prompt.trim()) && payload.prompt.length <= messageCharLimit;
    if (
      typeof payload.name !== "string" ||
      !payload.name.trim() ||
      payload.name.length > 120 ||
      typeof payload.enabled !== "boolean" ||
      !isInstanceId(payload.machineId) ||
      typeof payload.projectId !== "string" ||
      !PROJECT_ID_PATTERN.test(payload.projectId) ||
      typeof payload.modelId !== "string" ||
      !MODEL_ID_PATTERN.test(payload.modelId) ||
      !isRecord(payload.schedule) ||
      (payload.sessionMode !== "fresh" && payload.sessionMode !== "reuse") ||
      !validPrompt
    ) {
      throw new Error("自动化配置参数无效。");
    }
  }
  if (value.action === "taskItems.list") {
    if (
      (payload.botThreadId !== undefined && !isThreadId(payload.botThreadId)) ||
      (payload.botId !== undefined && (typeof payload.botId !== "string" || !officeBotId.test(payload.botId))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.status !== undefined && payload.status !== "all" && payload.status !== "active" && payload.status !== "closed" && !isTaskItemStatus(payload.status)) ||
      (payload.query !== undefined && (typeof payload.query !== "string" || payload.query.length > 120)) ||
      (payload.projectName !== undefined && (typeof payload.projectName !== "string" || payload.projectName.length > 120)) ||
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 2000))
    ) {
      throw new Error("任务列表查询参数无效。");
    }
  }
  const isValidNeedsYouPayload = (candidate: unknown): boolean => {
    if (!isRecord(candidate)) return false;
    const allowed = new Set(["question", "businessImpact", "risk", "rollback", "options"]);
    if (Object.keys(candidate).some((key) => !allowed.has(key))) return false;
    if (typeof candidate.question !== "string" || !candidate.question.trim() || candidate.question.length > MAX_TASK_NEEDS_YOU_QUESTION_CHARS) {
      return false;
    }
    if (candidate.businessImpact !== undefined && (typeof candidate.businessImpact !== "string" || candidate.businessImpact.length > MAX_TASK_NEEDS_YOU_BUSINESS_IMPACT_CHARS)) {
      return false;
    }
    if (candidate.risk !== undefined && (typeof candidate.risk !== "string" || candidate.risk.length > MAX_TASK_NEEDS_YOU_RISK_CHARS)) {
      return false;
    }
    if (candidate.rollback !== undefined && (typeof candidate.rollback !== "string" || candidate.rollback.length > MAX_TASK_NEEDS_YOU_ROLLBACK_CHARS)) {
      return false;
    }
    if (candidate.options !== undefined) {
      if (!Array.isArray(candidate.options) || candidate.options.length > MAX_TASK_NEEDS_YOU_OPTIONS) return false;
      for (const opt of candidate.options) {
        if (!isRecord(opt)) return false;
        if (typeof opt.label !== "string" || !opt.label.trim() || opt.label.length > MAX_TASK_OPTION_LABEL_CHARS) return false;
        if (opt.id !== undefined && (typeof opt.id !== "string" || opt.id.length > 32)) return false;
        if (opt.replyText !== undefined && (typeof opt.replyText !== "string" || opt.replyText.length > MAX_TASK_OPTION_REPLY_CHARS)) return false;
      }
    }
    return true;
  };
  if (value.action === "taskItems.create") {
    if (
      typeof payload.title !== "string" || !payload.title.trim() || payload.title.length > MAX_TASK_TITLE_CHARS ||
      (payload.description !== undefined && (typeof payload.description !== "string" || payload.description.length > MAX_TASK_DESCRIPTION_CHARS)) ||
      (payload.doneMeans !== undefined && (typeof payload.doneMeans !== "string" || payload.doneMeans.length > MAX_TASK_DONE_MEANS_CHARS)) ||
      (payload.summary !== undefined && (typeof payload.summary !== "string" || payload.summary.length > MAX_TASK_SUMMARY_CHARS)) ||
      (payload.status !== undefined && !isTaskItemStatus(payload.status)) ||
      (payload.botThreadId !== undefined && !isThreadId(payload.botThreadId)) ||
      (payload.botId !== undefined && (typeof payload.botId !== "string" || !officeBotId.test(payload.botId))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.projectId !== undefined && (typeof payload.projectId !== "string" || !PROJECT_ID_PATTERN.test(payload.projectId))) ||
      (payload.linkedThreads !== undefined && (!Array.isArray(payload.linkedThreads) || payload.linkedThreads.length > MAX_TASK_LINKED_THREADS)) ||
      (payload.needsYou !== undefined && !isValidNeedsYouPayload(payload.needsYou))
    ) {
      throw new Error("创建任务参数无效。");
    }
  }
  if (value.action === "taskItems.update") {
    if (
      !isTaskItemId(payload.taskId) ||
      (payload.status !== undefined && !isTaskItemStatus(payload.status)) ||
      (payload.title !== undefined && (typeof payload.title !== "string" || !payload.title.trim() || payload.title.length > MAX_TASK_TITLE_CHARS)) ||
      (payload.description !== undefined && payload.description !== null && (typeof payload.description !== "string" || payload.description.length > MAX_TASK_DESCRIPTION_CHARS)) ||
      (payload.doneMeans !== undefined && payload.doneMeans !== null && (typeof payload.doneMeans !== "string" || payload.doneMeans.length > MAX_TASK_DONE_MEANS_CHARS)) ||
      (payload.summary !== undefined && payload.summary !== null && (typeof payload.summary !== "string" || payload.summary.length > MAX_TASK_SUMMARY_CHARS)) ||
      (payload.comment !== undefined && (typeof payload.comment !== "string" || payload.comment.length > MAX_TASK_COMMENT_CHARS)) ||
      (payload.unlinkThreadId !== undefined && !isThreadId(payload.unlinkThreadId)) ||
      (payload.linkThread !== undefined && (!isRecord(payload.linkThread) || !isThreadId(payload.linkThread.threadId))) ||
      (payload.needsYou !== undefined && payload.needsYou !== null && !isValidNeedsYouPayload(payload.needsYou))
    ) {
      throw new Error("更新任务参数无效。");
    }
  }
  if (value.action === "taskItems.comment") {
    if (
      !isTaskItemId(payload.taskId) ||
      typeof payload.comment !== "string" || !payload.comment.trim() || payload.comment.length > MAX_TASK_COMMENT_CHARS ||
      (payload.summary !== undefined && (typeof payload.summary !== "string" || payload.summary.length > MAX_TASK_SUMMARY_CHARS)) ||
      (payload.threadId !== undefined && !isThreadId(payload.threadId))
    ) {
      throw new Error("任务进展备注参数无效。");
    }
  }
  if (value.action === "taskItems.delete") {
    if (!isTaskItemId(payload.taskId)) {
      throw new Error("任务 ID 无效。");
    }
  }
  if (value.action === "knowledge.search") {
    if (
      typeof payload.query !== "string" ||
      !payload.query.trim() ||
      [...payload.query].length > 120 ||
      /[\x00-\x1f]/u.test(payload.query) ||
      (payload.projectName !== undefined && (typeof payload.projectName !== "string" || payload.projectName.length > 120)) ||
      (payload.botName !== undefined && (typeof payload.botName !== "string" || payload.botName.length > 120)) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.status !== undefined && (typeof payload.status !== "string" || payload.status.length > 32)) ||
      (payload.kind !== undefined &&
        payload.kind !== "all" &&
        payload.kind !== "task_item" &&
        payload.kind !== "automation" &&
        payload.kind !== "subtask") ||
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 30))
    ) {
      throw new Error("结论检索参数无效。");
    }
  }
  if (value.action === "archive.search") {
    const validSince =
      payload.since === undefined ||
      (typeof payload.since === "number" && Number.isFinite(payload.since) && payload.since >= 0);
    const validUntil =
      payload.until === undefined ||
      (typeof payload.until === "number" && Number.isFinite(payload.until) && payload.until >= 0);
    const validTimeOrder =
      payload.since === undefined ||
      payload.until === undefined ||
      Number(payload.since) <= Number(payload.until);
    if (
      (payload.query !== undefined &&
        (typeof payload.query !== "string" ||
          !payload.query.trim() ||
          [...payload.query].length > 120 ||
          /[\x00-\x1f]/u.test(payload.query))) ||
      (payload.kind !== undefined &&
        payload.kind !== "all" &&
        payload.kind !== "conclusion" &&
        payload.kind !== "audit") ||
      (payload.botId !== undefined &&
        (typeof payload.botId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(payload.botId))) ||
      (payload.botName !== undefined && (typeof payload.botName !== "string" || payload.botName.length > 120 || /[\x00-\x1f]/u.test(payload.botName))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.projectName !== undefined && (typeof payload.projectName !== "string" || payload.projectName.length > 120 || /[\x00-\x1f]/u.test(payload.projectName))) ||
      (payload.action !== undefined && (typeof payload.action !== "string" || !payload.action.trim() || payload.action.length > 80 || /[\x00-\x1f]/u.test(payload.action))) ||
      (payload.status !== undefined && (typeof payload.status !== "string" || payload.status.length > 32 || /[\x00-\x1f]/u.test(payload.status))) ||
      !validSince ||
      !validUntil ||
      !validTimeOrder ||
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 100)) ||
      (payload.offset !== undefined && (!Number.isInteger(payload.offset) || Number(payload.offset) < 0 || Number(payload.offset) > 10_000))
    ) {
      throw new Error("冷归档检索参数无效。");
    }
  }
  if (value.action === "fleet.node.invite") {
    if (
      (payload.nodeId !== undefined && !isInstanceId(payload.nodeId)) ||
      (payload.nodeName !== undefined &&
        (typeof payload.nodeName !== "string" || !payload.nodeName.trim() || payload.nodeName.length > 60 || /[\x00-\x1f\x7f]/u.test(payload.nodeName))) ||
      (payload.label !== undefined &&
        (typeof payload.label !== "string" || payload.label.length > 120 || /[\x00-\x1f\x7f]/u.test(payload.label))) ||
      (payload.ttlMs !== undefined &&
        (typeof payload.ttlMs !== "number" || !Number.isInteger(payload.ttlMs) || payload.ttlMs < 100 || payload.ttlMs > 24 * 60 * 60_000))
    ) {
      throw new Error("入网邀请参数无效。");
    }
  }
  if (value.action === "fleet.node.list") {
    if (payload.includeRevoked !== undefined && typeof payload.includeRevoked !== "boolean") {
      throw new Error("节点列表查询参数无效。");
    }
  }
  if (value.action === "fleet.node.revoke") {
    if (
      !isInstanceId(payload.nodeId) ||
      (payload.reason !== undefined &&
        (typeof payload.reason !== "string" || payload.reason.length > 300 || /[\x00-\x1f\x7f]/u.test(payload.reason)))
    ) {
      throw new Error("节点吊销参数无效。");
    }
  }
  if (value.action === "botTokens.issue") {
    if (
      typeof payload.label !== "string" ||
      !payload.label.trim() ||
      payload.label.length > 120 ||
      (payload.id !== undefined && (typeof payload.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/u.test(payload.id))) ||
      (payload.role !== undefined && payload.role !== "bot" && payload.role !== "readonly_bot") ||
      (payload.scopes !== undefined &&
        (!Array.isArray(payload.scopes) ||
          payload.scopes.length < 1 ||
          payload.scopes.length > 10 ||
          payload.scopes.some((s) => typeof s !== "string" || s.length > 40))) ||
      (payload.machineId !== undefined && !isInstanceId(payload.machineId)) ||
      (payload.botId !== undefined && (typeof payload.botId !== "string" || (!officeBotId.test(payload.botId) && !officeProjectId.test(payload.botId)))) ||
      (payload.botThreadId !== undefined && !isThreadId(payload.botThreadId))
    ) {
      throw new Error("BOT 令牌签发参数无效。");
    }
  }
  if (value.action === "botTokens.revoke") {
    if (
      typeof payload.tokenId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/u.test(payload.tokenId) ||
      (payload.reason !== undefined && (typeof payload.reason !== "string" || payload.reason.length > 300)) ||
      (payload.graceMs !== undefined &&
        (typeof payload.graceMs !== "number" ||
          !Number.isInteger(payload.graceMs) ||
          payload.graceMs < 0 ||
          payload.graceMs > 24 * 60 * 60_000))
    ) {
      throw new Error("BOT 令牌吊销参数无效。");
    }
  }
  if (value.action === "audit.list") {
    if (
      (payload.limit !== undefined && (!Number.isInteger(payload.limit) || Number(payload.limit) < 1 || Number(payload.limit) > 200)) ||
      (payload.action !== undefined && (typeof payload.action !== "string" || !payload.action.trim() || payload.action.length > 80)) ||
      (payload.allowed !== undefined && typeof payload.allowed !== "boolean") ||
      (payload.principalId !== undefined && (typeof payload.principalId !== "string" || !payload.principalId.trim() || payload.principalId.length > 120))
    ) {
      throw new Error("审计日志查询参数无效。");
    }
  }
  if (value.action === "notifications.test") {
    if (
      (payload.channel !== undefined &&
        payload.channel !== "all" &&
        payload.channel !== "workbench" &&
        payload.channel !== "feishu") ||
      (payload.message !== undefined &&
        (typeof payload.message !== "string" || payload.message.length > 200 || /[\x00-\x1f\x7f]/u.test(payload.message)))
    ) {
      throw new Error("通知测试参数无效。");
    }
  }
  if (value.action === "office.memory.read") {
    if (
      typeof payload.botId !== "string" ||
      (!officeBotId.test(payload.botId) && !officeProjectId.test(payload.botId)) ||
      (payload.query !== undefined &&
        (typeof payload.query !== "string" || [...payload.query].length > 200 || /[\x00-\x1f\x7f]/u.test(payload.query))) ||
      (payload.includeTidyPreview !== undefined && typeof payload.includeTidyPreview !== "boolean")
    ) {
      throw new Error("BOT 记忆读取参数无效。");
    }
  }
  if (value.action === "office.memory.manage") {
    const validOps = new Set(["file_add","file_note","file_tidy","policy_set", "confirm", "correct", "disable", "revoke", "delete", "undo", "tidy_apply", "set_tier"]);
    const validOperationsList =
      payload.operations === undefined ||
      (Array.isArray(payload.operations) &&
        payload.operations.length >= 1 &&
        payload.operations.length <= 20 &&
        payload.operations.every(
          (item) =>
            isRecord(item) &&
            typeof item.memoryId === "string" &&
            item.memoryId.length >= 4 &&
            item.memoryId.length <= 80 &&
            typeof item.expectedVersion === "number" &&
            Number.isInteger(item.expectedVersion) &&
            item.expectedVersion >= 1 &&
            item.action === "disable" &&
            (item.reasonCode === undefined || (typeof item.reasonCode === "string" && item.reasonCode.length <= 64)),
        ));
    if (
      typeof payload.botId !== "string" ||
      (!officeBotId.test(payload.botId) && !officeProjectId.test(payload.botId)) ||
      typeof payload.op !== "string" ||
      !validOps.has(payload.op) ||
      (payload.op === "set_tier"
        ? (payload.tier !== "must" && payload.tier !== "hot" && payload.tier !== "cold") ||
          typeof payload.memoryId !== "string"
        : payload.tier !== undefined) ||
      typeof payload.userConfirmed !== "boolean" ||
      (payload.policyEnabled !== undefined && typeof payload.policyEnabled !== "boolean") ||
      (payload.standingInstructions !== undefined && (!Array.isArray(payload.standingInstructions) || payload.standingInstructions.length > 20 || payload.standingInstructions.some(item => typeof item !== "string" || !item.trim() || item.length > 1600))) ||
      typeof payload.confirmGrant !== "string" ||
      payload.confirmGrant.length < 6 ||
      payload.confirmGrant.length > 120 ||
      typeof payload.idempotencyKey !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{5,127}$/u.test(payload.idempotencyKey) ||
      (payload.memoryId !== undefined &&
        (typeof payload.memoryId !== "string" || payload.memoryId.length < 4 || payload.memoryId.length > 80)) ||
      (payload.expectedVersion !== undefined &&
        (typeof payload.expectedVersion !== "number" ||
          !Number.isInteger(payload.expectedVersion) ||
          payload.expectedVersion < 1 ||
          payload.expectedVersion > 1_000_000)) ||
      (payload.title !== undefined && (typeof payload.title !== "string" || [...payload.title].length > 140)) ||
      (payload.content !== undefined && (typeof payload.content !== "string" || [...payload.content].length > (payload.op==="file_note"?64000:1600))) ||
      (payload.applicableWhen !== undefined &&
        (typeof payload.applicableWhen !== "string" || [...payload.applicableWhen].length > 300)) ||
      (payload.verificationMethod !== undefined &&
        (typeof payload.verificationMethod !== "string" || [...payload.verificationMethod].length > 240)) ||
      (payload.sourceRef !== undefined &&
        (typeof payload.sourceRef !== "string" || [...payload.sourceRef].length > 240)) ||
      (payload.reason !== undefined &&
        (typeof payload.reason !== "string" || [...payload.reason].length > 200)) ||
      (payload.changeId !== undefined &&
        (typeof payload.changeId !== "string" || payload.changeId.length < 4 || payload.changeId.length > 80)) ||
      (payload.planId !== undefined &&
        (typeof payload.planId !== "string" || payload.planId.length < 4 || payload.planId.length > 80)) ||
      (payload.planDigest !== undefined &&
        (typeof payload.planDigest !== "string" || !/^[0-9a-f]{64}$/iu.test(payload.planDigest))) ||
      !validOperationsList
    ) {
      throw new Error("BOT 记忆管理参数无效。");
    }
  }
  return value as unknown as RemoteRequestMessage;
}

export function publicError(error: unknown): string {
  if (!(error instanceof Error)) return "请求失败。";
  if (error.message.includes("already has an active writer")) {
    return "这个任务正由 Codex Desktop 占用，网页未能接入 Desktop 消息通道，请稍后重试。";
  }
  const message = error.message.replaceAll(/(?:\/Users|\/home)\/[^\s]+/gu, "[本地路径]");
  return message.slice(0, 600) || "请求失败。";
}

// Private Bridge control plane. Deliberately absent from RemoteAction and browser schemas.
export const BOUND_BOT_ACTION = "botToken.ensureForBot";
export type BotBinding = { botId: string; botThreadId: string };

export function parseBotBinding(value: unknown): BotBinding | null {
  if (!isRecord(value) || typeof value.botId !== "string" || !officeBotId.test(value.botId) ||
      !isThreadId(value.botThreadId)) return null;
  return { botId: value.botId, botThreadId: value.botThreadId };
}

export function parseBoundRequest(frame: Record<string, unknown>) {
  const p = frame.payload;
  const binding = parseBotBinding(p);
  if (frame.type !== "request" || frame.action !== BOUND_BOT_ACTION || !isRequestId(frame.requestId) ||
      Object.keys(frame).some(k => !["type", "action", "requestId", "payload"].includes(k)) ||
      !binding || !isRecord(p) || Object.keys(p).some(k => !["botId", "botThreadId", "cachedHash"].includes(k)) ||
      (p.cachedHash !== undefined && (typeof p.cachedHash !== "string" || !/^[a-f0-9]{64}$/u.test(p.cachedHash)))) return null;
  return { ...binding, cachedHash: p.cachedHash };
}
