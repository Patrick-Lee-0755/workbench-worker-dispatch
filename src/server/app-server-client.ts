import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { readRolloutTurnSummary } from "./rollout-reader.js";

export const READ_ONLY_APP_SERVER_METHODS = new Set([
  "initialize",
  "model/list",
  "thread/list",
  "thread/turns/list",
]);

export const TASK_CREATION_APP_SERVER_METHODS = new Set(["thread/start"]);

export const USER_THREAD_SOURCE_KINDS = [
  "cli",
  "vscode",
  "appServer",
  "unknown",
] as const;

export type AppServerTurnStatus =
  | "completed"
  | "interrupted"
  | "failed"
  | "inProgress";

export interface AppServerTurnError {
  message?: string;
  codexErrorInfo?: string;
  codex_error_info?: string;
  code?: string;
}

export interface AppServerTurn {
  id: string;
  status: AppServerTurnStatus;
  startedAt: number | null;
  completedAt: number | null;
  itemsView: "notLoaded" | "summary" | "full";
  items: unknown[];
  error?: AppServerTurnError | string | null;
}

export interface AppServerThread {
  id: string;
  preview: string;
  createdAt: number;
  updatedAt: number;
  recencyAt: number | null;
  cwd: string;
  name: string | null;
  path: string | null;
  source: unknown;
  model?: string | null;
  reasoningEffort?: string | null;
}

/** Local-only metadata retained inside the Mac daemon/Bridge, never sent to browsers. */
export interface ThreadLocalMetadata {
  path: string | null;
  cwd?: string | null;
  model: string | null;
  reasoningEffort: string | null;
}

export interface ThreadTurnSummary {
  latestRunningTurnId?: string;
  latestTurnId?: string;
  latestStatus: AppServerTurnStatus | "unknown";
  lastCompletedAt: number | null;
  latestError?: string | null;
  latestErrorCode?: string | null;
}

export interface AppServerModel {
  id: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: Array<{ reasoningEffort?: string } | string>;
  inputModalities?: string[];
  serviceTiers?: Array<{ id: string; name: string; description: string }>;
  isDefault: boolean;
}

const DESKTOP_SESSION_CLOCK_TOLERANCE_SECONDS = 5;
const DESKTOP_SESSION_CACHE_TTL_MS = 10_000;
const ROLLOUT_TERMINAL_STAT_TTL_MS = 60_000;
const desktopSessionCache = new Map<string, { at: number; value: number | null }>();

export async function readCodexDesktopSessionStartedAt(
  codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
): Promise<number | null> {
  const now = Date.now();
  const cached = desktopSessionCache.get(codexHome);
  if (cached && now - cached.at < DESKTOP_SESSION_CACHE_TTL_MS) {
    return cached.value;
  }
  try {
    const socket = await stat(path.join(codexHome, "ipc", "ipc.sock"));
    const startedAtMs = socket.birthtimeMs > 0 ? socket.birthtimeMs : socket.mtimeMs;
    const value = Number.isFinite(startedAtMs) ? Math.floor(startedAtMs / 1000) : null;
    desktopSessionCache.set(codexHome, { at: now, value });
    return value;
  } catch {
    desktopSessionCache.set(codexHome, { at: now, value: null });
    return null;
  }
}

export function reconcileDesktopSessionStatus(
  summary: ThreadTurnSummary,
  threadUpdatedAt: number,
  desktopSessionStartedAt: number | null,
): ThreadTurnSummary {
  if (
    summary.latestStatus !== "inProgress" ||
    desktopSessionStartedAt === null ||
    threadUpdatedAt + DESKTOP_SESSION_CLOCK_TOLERANCE_SECONDS >=
      desktopSessionStartedAt
  ) {
    return summary;
  }

  return { ...summary, latestStatus: "unknown" };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface JsonRpcResponse {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    message?: string;
  };
}

export type AppServerNotificationListener = (
  method: string,
  params: unknown,
) => void;

interface CachedRolloutSummary {
  filePath: string;
  mtimeMs: number;
  size: number;
  summary: ThreadTurnSummary | null;
  updatedAt?: number;
  recencyAt?: number | null;
  checkedAt: number;
}

export interface RolloutCacheHints {
  updatedAt: number;
  recencyAt?: number | null;
}

function isTerminalSummary(summary: ThreadTurnSummary | null): boolean {
  return (
    summary !== null &&
    (summary.latestStatus === "completed" ||
      summary.latestStatus === "failed" ||
      summary.latestStatus === "interrupted")
  );
}

export class RolloutSummaryCache {
  private readonly entries = new Map<string, CachedRolloutSummary>();

  constructor(
    private readonly statFile: typeof stat = stat,
    private readonly readSummary: typeof readRolloutTurnSummary =
      readRolloutTurnSummary,
    private readonly now: () => number = Date.now,
    private readonly terminalStatTtlMs = ROLLOUT_TERMINAL_STAT_TTL_MS,
  ) {}

  async read(
    threadId: string,
    filePath: string,
    hints?: RolloutCacheHints,
  ): Promise<ThreadTurnSummary | null> {
    const nowMs = this.now();
    const cached = this.entries.get(threadId);
    if (
      hints &&
      cached &&
      cached.filePath === filePath &&
      isTerminalSummary(cached.summary) &&
      cached.updatedAt === hints.updatedAt &&
      cached.recencyAt === (hints.recencyAt ?? null) &&
      nowMs - cached.checkedAt < this.terminalStatTtlMs
    ) {
      return cached.summary;
    }

    const file = await this.statFile(filePath);
    if (
      cached &&
      cached.filePath === filePath &&
      cached.mtimeMs === file.mtimeMs &&
      cached.size === file.size
    ) {
      cached.checkedAt = nowMs;
      if (hints) {
        cached.updatedAt = hints.updatedAt;
        cached.recencyAt = hints.recencyAt ?? null;
      }
      return cached.summary;
    }

    const summary = await this.readSummary(filePath);
    this.entries.set(threadId, {
      filePath,
      mtimeMs: file.mtimeMs,
      size: file.size,
      summary,
      ...(hints ? { updatedAt: hints.updatedAt, recencyAt: hints.recencyAt ?? null } : {}),
      checkedAt: nowMs,
    });
    return summary;
  }

  prune(threadIds: Set<string>): void {
    for (const threadId of this.entries.keys()) {
      if (!threadIds.has(threadId)) this.entries.delete(threadId);
    }
  }
}

export class AppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationListeners =
    new Set<AppServerNotificationListener>();
  private readonly protocolSummaryCache = new Map<
    string,
    { updatedAt: number; summary: ThreadTurnSummary }
  >();
  private readonly threadMetadata = new Map<string, ThreadLocalMetadata>();
  private nextId = 1;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private desktopSessionStartedAt: number | null = null;

  constructor(
    private readonly command = process.env.CODEX_CLI_PATH || "codex",
    private readonly requestTimeoutMs = 30_000,
    private readonly rolloutSummaryCache = new RolloutSummaryCache(),
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {}

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return await this.connecting;

    this.connecting = this.startConnection();
    try {
      await this.connecting;
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.connecting = null;
    }
  }

  private async startConnection(): Promise<void> {

    const child = spawn(this.command, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.environment,
    });
    this.child = child;

    createInterface({ input: child.stdout }).on("line", (line) => {
      this.handleLine(line);
    });

    child.stderr.on("data", () => {
      // App Server warnings can contain private local paths. Keep stderr drained
      // without echoing it into the MCP transport or user-visible output.
    });

    child.stdin.on("error", (error) => {
      this.handleChildFailure(child, error);
    });

    child.on("error", (error) => {
      this.handleChildFailure(child, error);
    });

    child.on("exit", (code, signal) => {
      const reason = new Error(
        `Codex App Server exited before completing the request (${code ?? signal ?? "unknown"}).`,
      );
      this.handleChildFailure(child, reason);
    });

    await this.request("initialize", {
      clientInfo: {
        name: "codex-task-deck",
        title: "Codex Task Deck",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: [
          "item/agentMessage/delta",
          "item/commandExecution/outputDelta",
          "item/fileChange/outputDelta",
          "turn/diff/updated",
          "turn/plan/updated",
        ],
      },
    });
    this.notify("initialized", {});
    this.connected = true;
  }

  async listThreads(): Promise<AppServerThread[]> {
    await this.connect();
    this.desktopSessionStartedAt = await readCodexDesktopSessionStartedAt();
    const threads: AppServerThread[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();

    do {
      const page = (await this.request("thread/list", {
        cursor,
        limit: 200,
        sortKey: "recency_at",
        sortDirection: "desc",
        archived: false,
        // Omission defaults to the configured provider and hides API-backed chats.
        modelProviders: [],
        sourceKinds: USER_THREAD_SOURCE_KINDS,
        useStateDbOnly: true,
      })) as {
        data?: AppServerThread[];
        nextCursor?: string | null;
      };

      threads.push(...(page.data ?? []));
      cursor = page.nextCursor ?? null;
      if (cursor && seenCursors.has(cursor)) {
        throw new Error("Codex App Server repeated a thread pagination cursor.");
      }
      if (cursor) seenCursors.add(cursor);
    } while (cursor);

    const threadIds = new Set(threads.map((thread) => thread.id));
    this.rolloutSummaryCache.prune(threadIds);
    for (const thread of threads) {
      this.threadMetadata.set(thread.id, {
        path: typeof thread.path === "string" && thread.path ? thread.path : null,
        cwd: typeof thread.cwd === "string" && thread.cwd ? thread.cwd : null,
        model: typeof thread.model === "string" && thread.model ? thread.model : null,
        reasoningEffort:
          typeof thread.reasoningEffort === "string" && thread.reasoningEffort
            ? thread.reasoningEffort
            : null,
      });
    }
    for (const threadId of this.threadMetadata.keys()) {
      if (!threadIds.has(threadId)) this.threadMetadata.delete(threadId);
    }
    for (const threadId of this.protocolSummaryCache.keys()) {
      if (!threadIds.has(threadId)) this.protocolSummaryCache.delete(threadId);
    }

    return threads;
  }

  getThreadMetadata(threadId: string): ThreadLocalMetadata | null {
    return this.threadMetadata.get(threadId) ?? null;
  }

  async listModels(): Promise<AppServerModel[]> {
    await this.connect();
    const models: AppServerModel[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();

    do {
      const page = (await this.request("model/list", {
        cursor,
        limit: 100,
        includeHidden: false,
      })) as {
        data?: AppServerModel[];
        nextCursor?: string | null;
      };
      models.push(...(page.data ?? []));
      cursor = page.nextCursor ?? null;
      if (cursor && seenCursors.has(cursor)) {
        throw new Error("Codex App Server repeated a model pagination cursor.");
      }
      if (cursor) seenCursors.add(cursor);
    } while (cursor);

    return models;
  }

  async startThread(cwd: string, model: string): Promise<string> {
    await this.connect();
    const result = (await this.request("thread/start", {
      cwd,
      model,
      serviceName: "codex_task_deck",
    })) as { thread?: { id?: unknown } };
    const threadId = result.thread?.id;
    if (
      typeof threadId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        threadId,
      )
    ) {
      throw new Error("Codex App Server returned an invalid task ID.");
    }
    return threadId;
  }

  async getThreadTurnSummary(thread: AppServerThread): Promise<ThreadTurnSummary> {
    await this.connect();

    if (thread.path) {
      try {
        const rolloutSummary = await this.rolloutSummaryCache.read(
          thread.id,
          thread.path,
          { updatedAt: thread.updatedAt, recencyAt: thread.recencyAt },
        );
        if (rolloutSummary) {
          return reconcileDesktopSessionStatus(
            rolloutSummary,
            thread.updatedAt,
            this.desktopSessionStartedAt,
          );
        }
      } catch {
        // Rollout storage is an unstable implementation detail. Fall through
        // to the official protocol when a path is unavailable or unreadable.
      }
    }

    const cachedProtocolSummary = this.protocolSummaryCache.get(thread.id);
    if (cachedProtocolSummary?.updatedAt === thread.updatedAt) {
      return reconcileDesktopSessionStatus(
        cachedProtocolSummary.summary,
        thread.updatedAt,
        this.desktopSessionStartedAt,
      );
    }

    const threadId = thread.id;
    let cursor: string | null = null;
    let latestStatus: AppServerTurnStatus | "unknown" = "unknown";
    let latestTurnId: string | undefined;
    let latestError: string | undefined;
    let latestErrorCode: string | undefined;
    const seenCursors = new Set<string>();

    do {
      const page = (await this.request("thread/turns/list", {
        threadId,
        cursor,
        limit: 20,
        sortDirection: "desc",
        itemsView: "notLoaded",
      })) as {
        data?: AppServerTurn[];
        nextCursor?: string | null;
      };

      const turns = page.data ?? [];
      if (latestStatus === "unknown" && turns[0]) {
        latestStatus = turns[0].status;
        if (typeof turns[0].id === "string" && turns[0].id) {
          latestTurnId = turns[0].id;
        }
        const err = turns[0].error;
        if (typeof err === "string" && err.trim()) {
          latestError = err.trim();
        } else if (err && typeof err === "object") {
          const rawCode = err.codexErrorInfo ?? err.codex_error_info ?? err.code;
          if (typeof rawCode === "string" && rawCode.trim()) {
            latestErrorCode = rawCode.trim().slice(0, 64);
          }
          if (typeof err.message === "string" && err.message.trim()) {
            latestError = err.message.trim();
          } else if (latestErrorCode) {
            latestError = latestErrorCode;
          }
        }
      }

      const completed = turns.find(
        (turn) => turn.status === "completed" && turn.completedAt !== null,
      );
      if (completed) {
        const summary: ThreadTurnSummary = {
          latestStatus,
          lastCompletedAt: completed.completedAt,
          ...(latestTurnId ? { latestTurnId } : {}),
          ...(latestError ? { latestError } : {}),
          ...(latestErrorCode ? { latestErrorCode } : {}),
        };
        this.protocolSummaryCache.set(thread.id, {
          updatedAt: thread.updatedAt,
          summary,
        });
        return reconcileDesktopSessionStatus(
          summary,
          thread.updatedAt,
          this.desktopSessionStartedAt,
        );
      }

      cursor = page.nextCursor ?? null;
      if (cursor && seenCursors.has(cursor)) {
        throw new Error("Codex App Server repeated a turn pagination cursor.");
      }
      if (cursor) seenCursors.add(cursor);
    } while (cursor);

    const summary: ThreadTurnSummary = {
      latestStatus,
      lastCompletedAt: null,
      ...(latestTurnId ? { latestTurnId } : {}),
      ...(latestError ? { latestError } : {}),
      ...(latestErrorCode ? { latestErrorCode } : {}),
    };
    this.protocolSummaryCache.set(thread.id, {
      updatedAt: thread.updatedAt,
      summary,
    });
    return reconcileDesktopSessionStatus(
      summary,
      thread.updatedAt,
      this.desktopSessionStartedAt,
    );
  }

  onNotification(listener: AppServerNotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.connected = false;
    const reason = new Error("Codex App Server closed.");
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.pending.clear();
    if (child && !child.killed) child.kill("SIGTERM");
  }

  private handleChildFailure(
    child: ChildProcessWithoutNullStreams,
    error: Error,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    this.connected = false;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (!child.killed && child.exitCode == null) {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
  }

  private isStdinWritable(child: ChildProcessWithoutNullStreams | null): child is ChildProcessWithoutNullStreams {
    return Boolean(
      child &&
      !child.killed &&
      child.exitCode == null &&
      child.stdin &&
      !child.stdin.destroyed &&
      child.stdin.writable,
    );
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (
      !READ_ONLY_APP_SERVER_METHODS.has(method) &&
      !TASK_CREATION_APP_SERVER_METHODS.has(method)
    ) {
      throw new Error(`Blocked unsupported App Server method: ${method}`);
    }

    const child = this.child;
    if (!this.isStdinWritable(child)) {
      throw new Error("Codex App Server is not available.");
    }

    const id = this.nextId++;
    const message = JSON.stringify({ method, id, params });

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, this.requestTimeoutMs);
      timer.unref();

      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${message}\n`, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(error);
          }
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ECONNRESET") {
            this.handleChildFailure(child, error);
          }
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(failure);
        }
        this.handleChildFailure(child, failure);
      }
    });
  }

  private notify(method: string, params: unknown): void {
    const child = this.child;
    if (!this.isStdinWritable(child)) return;
    try {
      child.stdin.write(`${JSON.stringify({ method, params })}\n`, (error) => {
        if (!error) return;
        this.handleChildFailure(child, error);
      });
    } catch (error) {
      this.handleChildFailure(child, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleLine(line: string): void {
    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }

    if (typeof message.id !== "number") {
      if (typeof message.method === "string") {
        for (const listener of this.notificationListeners) {
          listener(message.method, message.params);
        }
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(message.id);

    if (message.error) {
      pending.reject(
        new Error(message.error.message || "Codex App Server request failed."),
      );
      return;
    }
    pending.resolve(message.result);
  }
}
