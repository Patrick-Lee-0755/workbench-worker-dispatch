import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type {
  AppServerTurnStatus,
  ThreadTurnSummary,
} from "./app-server-client.js";

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export interface RolloutReadOptions {
  allowedRoot?: string;
  chunkBytes?: number;
  maxBytes?: number;
}

interface LifecycleEvent {
  type?: unknown;
  completed_at?: unknown;
  turn_id?: unknown;
  error?: unknown;
  message?: unknown;
  codex_error_info?: unknown;
  codexErrorInfo?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrorSet(error: unknown): boolean {
  return error !== undefined && error !== null && error !== false && error !== "";
}

function isSuccessfulCompletion(event: LifecycleEvent): boolean {
  return event.type === "task_complete" && !isErrorSet(event.error);
}

function extractLifecycleError(
  rawError: unknown,
  fallbackCode?: unknown,
): { message: string | null; code: string | null } {
  let code: string | null = null;
  if (isRecord(rawError)) {
    const rawCode =
      rawError.codex_error_info ??
      rawError.codexErrorInfo ??
      rawError.code ??
      fallbackCode;
    if (typeof rawCode === "string" && rawCode.trim()) {
      code = rawCode.trim().slice(0, 64);
    }
    const rawMsg =
      typeof rawError.message === "string" && rawError.message.trim()
        ? rawError.message.trim()
        : null;
    return { message: rawMsg ?? code, code };
  }
  if (typeof fallbackCode === "string" && fallbackCode.trim()) {
    code = fallbackCode.trim().slice(0, 64);
  }
  if (typeof rawError === "string" && rawError.trim()) {
    return { message: rawError.trim(), code };
  }
  return { message: code, code };
}

function isInsideRoot(filePath: string, rootPath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(filePath));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function lifecycleEvent(line: string): LifecycleEvent | null {
  if (
    !line.includes('"task_started"') &&
    !line.includes('"task_complete"') &&
    !line.includes('"turn_aborted"') &&
    !(line.includes('"error"') && line.includes('"event_msg"'))
  ) {
    return null;
  }

  try {
    const record = JSON.parse(line) as { type?: unknown; payload?: LifecycleEvent };
    if (record.type !== "event_msg" || !record.payload || typeof record.payload !== "object") {
      return null;
    }
    const type = record.payload.type;
    if (
      type !== "task_started" &&
      type !== "task_complete" &&
      type !== "turn_aborted" &&
      type !== "error"
    ) {
      return null;
    }
    return record.payload;
  } catch {
    return null;
  }
}

export async function readRolloutTurnSummary(
  filePath: string,
  options: RolloutReadOptions = {},
): Promise<ThreadTurnSummary | null> {
  const allowedRoot =
    options.allowedRoot ??
    process.env.CODEX_HOME ??
    path.join(homedir(), ".codex");
  if (!isInsideRoot(filePath, allowedRoot)) return null;

  const chunkBytes = Math.max(4 * 1024, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  const maxBytes = Math.max(chunkBytes, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const handle = await open(filePath, "r");

  try {
    const { size } = await handle.stat();
    let position = size;
    let bytesRead = 0;
    let suffix = Buffer.alloc(0);
    let latestStatus: AppServerTurnStatus | "unknown" = "unknown";
    let foundLatestStatus = false;
    let latestRunningTurnId: string | undefined;
    let latestTurnId: string | undefined;
    let latestError: string | undefined;
    let latestErrorCode: string | undefined;

    while (position > 0 && bytesRead < maxBytes) {
      const length = Math.min(chunkBytes, position, maxBytes - bytesRead);
      position -= length;
      bytesRead += length;

      const chunk = Buffer.allocUnsafe(length);
      const readResult = await handle.read(chunk, 0, length, position);
      const combined = Buffer.concat([
        chunk.subarray(0, readResult.bytesRead),
        suffix,
      ]);

      let completeStart = 0;
      if (position > 0) {
        const firstNewline = combined.indexOf(0x0a);
        if (firstNewline === -1) {
          suffix = combined;
          continue;
        }
        suffix = combined.subarray(0, firstNewline);
        completeStart = firstNewline + 1;
      } else {
        suffix = Buffer.alloc(0);
      }

      const lines = combined.subarray(completeStart).toString("utf8").split("\n");
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line) continue;
        const event = lifecycleEvent(line);
        if (!event) continue;

        if (!foundLatestStatus) {
          if (event.type === "task_complete") {
            const failed = !isSuccessfulCompletion(event);
            latestStatus = failed ? "failed" : "completed";
            if (failed) {
              const extracted = extractLifecycleError(
                event.error,
                event.codex_error_info ?? event.codexErrorInfo,
              );
              if (extracted.message) latestError = extracted.message;
              if (extracted.code) latestErrorCode = extracted.code;
              if ((latestError || latestErrorCode) && typeof event.turn_id === "string" && event.turn_id) {
                latestTurnId = event.turn_id;
              }
            }
            foundLatestStatus = true;
          } else if (event.type === "turn_aborted") {
            latestStatus = "interrupted";
            if (isErrorSet(event.error)) {
              const extracted = extractLifecycleError(
                event.error,
                event.codex_error_info ?? event.codexErrorInfo,
              );
              if (extracted.message) latestError = extracted.message;
              if (extracted.code) latestErrorCode = extracted.code;
              if ((latestError || latestErrorCode) && typeof event.turn_id === "string" && event.turn_id) {
                latestTurnId = event.turn_id;
              }
            }
            foundLatestStatus = true;
          } else if (event.type === "error") {
            latestStatus = "failed";
            const extracted = extractLifecycleError(
              event.error ?? event.message,
              event.codex_error_info ?? event.codexErrorInfo,
            );
            if (extracted.message) latestError = extracted.message;
            if (extracted.code) latestErrorCode = extracted.code;
            if ((latestError || latestErrorCode) && typeof event.turn_id === "string" && event.turn_id) {
              latestTurnId = event.turn_id;
            }
            foundLatestStatus = true;
          } else if (event.type === "task_started") {
            latestStatus = "inProgress";
            if (typeof event.turn_id === "string") latestRunningTurnId = event.turn_id;
            foundLatestStatus = true;
          }
        }

        if (
          isSuccessfulCompletion(event) &&
          typeof event.completed_at === "number" &&
          Number.isFinite(event.completed_at)
        ) {
          return {
            latestStatus,
            lastCompletedAt: event.completed_at,
            ...(latestRunningTurnId ? { latestRunningTurnId } : {}),
            ...(latestTurnId ? { latestTurnId } : {}),
            ...(latestError ? { latestError } : {}),
            ...(latestErrorCode ? { latestErrorCode } : {}),
          };
        }
      }
    }

    if (position > 0) return null;
    return foundLatestStatus
      ? {
          latestStatus,
          lastCompletedAt: null,
          ...(latestRunningTurnId ? { latestRunningTurnId } : {}),
          ...(latestTurnId ? { latestTurnId } : {}),
          ...(latestError ? { latestError } : {}),
          ...(latestErrorCode ? { latestErrorCode } : {}),
        }
      : null;
  } finally {
    await handle.close();
  }
}
