import path from "node:path";

import type {
  TaskCard,
  TaskDeckSnapshot,
  TaskTurnStatus,
} from "../shared/types.js";
import {
  AppServerClient,
  type AppServerThread,
  type ThreadLocalMetadata,
  type ThreadTurnSummary,
} from "./app-server-client.js";

export const PROJECT_COLORS = [
  "#8E7CC3",
  "#5D8FC4",
  "#4F9EB5",
  "#4C9B91",
  "#5EA47A",
  "#7CA35A",
  "#9FA24D",
  "#B59448",
  "#C1814F",
  "#C16A54",
  "#BE6172",
  "#B65C91",
  "#9B6CB4",
  "#737BC1",
  "#667FAE",
  "#8263A3",
  "#9F725E",
  "#9D8247",
  "#568C7D",
  "#708EB5",
] as const;

export interface TaskDeckClient {
  listThreads(): Promise<AppServerThread[]>;
  getThreadTurnSummary(thread: AppServerThread): Promise<ThreadTurnSummary>;
  getThreadMetadata?(threadId: string): ThreadLocalMetadata | null;
  onNotification?(
    listener: (method: string, params: unknown) => void,
  ): () => void;
  close(): void;
}

export function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function projectColor(projectKey: string): string {
  return PROJECT_COLORS[stableHash(projectKey) % PROJECT_COLORS.length] ?? "#8E7CC3";
}

export function normalizeTitle(name: string | null, preview: string): string {
  const source = name?.trim() || preview.trim().split(/\r?\n/u)[0]?.trim() || "未命名任务";
  if (source.length <= 120) return source;
  return `${source.slice(0, 117)}…`;
}

export function sortTaskCards(tasks: TaskCard[]): TaskCard[] {
  return [...tasks].sort((left, right) => {
    const leftRunning = left.status === "inProgress";
    const rightRunning = right.status === "inProgress";
    if (leftRunning !== rightRunning) return leftRunning ? -1 : 1;
    if (leftRunning && rightRunning) {
      if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
      return right.id.localeCompare(left.id);
    }

    if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
    // Non-running tasks follow latest activity. UUIDv7 IDs stabilize exact ties.
    return right.id.localeCompare(left.id);
  });
}

export function projectLabels(threads: AppServerThread[]): Map<string, string> {
  const pathsByBaseName = new Map<string, Set<string>>();
  for (const thread of threads) {
    const baseName = path.basename(thread.cwd) || "无项目";
    const paths = pathsByBaseName.get(baseName) ?? new Set<string>();
    paths.add(thread.cwd);
    pathsByBaseName.set(baseName, paths);
  }

  const labels = new Map<string, string>();
  for (const thread of threads) {
    if (labels.has(thread.cwd)) continue;
    const baseName = path.basename(thread.cwd) || "无项目";
    if ((pathsByBaseName.get(baseName)?.size ?? 0) === 1) {
      labels.set(thread.cwd, baseName);
      continue;
    }
    const parentName = path.basename(path.dirname(thread.cwd));
    labels.set(thread.cwd, parentName ? `${parentName}/${baseName}` : baseName);
  }
  return labels;
}

/** Metadata updatedAt also changes on reads/settings. Never use it as chat recency. */
export function conversationActivityAt(thread: AppServerThread, summary: ThreadTurnSummary): number {
  const times = [thread.createdAt, thread.recencyAt, summary.lastCompletedAt]
    .filter((at): at is number => typeof at === "number" && Number.isFinite(at) && at >= 0);
  return times.length ? Math.max(...times) : 0;
}

function sanitizeTaskCardError(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/(?:\/Users|\/home|\/Volumes|\/private|\/var|\/opt|\/tmp)\/[^\s,;)\]"'<>]+/gu, "[本地路径]")
    .replace(/[A-Za-z]:\\[^\s,;)\]"'<>]+/gu, "[本地路径]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, "Bearer [已脱敏]")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length <= 400 ? cleaned : `${cleaned.slice(0, 399).trimEnd()}…`;
}

export function buildSnapshot(
  threads: AppServerThread[],
  summaries: Map<string, ThreadTurnSummary>,
  readErrors = 0,
  generatedAt = Math.floor(Date.now() / 1000),
): TaskDeckSnapshot {
  const labels = projectLabels(threads);
  const tasks = sortTaskCards(
    threads.map((thread): TaskCard => {
      const summary = summaries.get(thread.id) ?? {
        latestStatus: "unknown" as const,
        lastCompletedAt: null,
      };
      const projectPath = thread.cwd || "no-project";
      const projectKey = `project-${stableHash(projectPath)
        .toString(16)
        .padStart(8, "0")}`;
      const includeError =
        summary.latestStatus === "failed" ||
        summary.latestStatus === "interrupted" ||
        summary.latestStatus === "unknown";
      const sanitizedError = includeError ? sanitizeTaskCardError(summary.latestError) : undefined;
      const sanitizedErrorCode =
        includeError && typeof summary.latestErrorCode === "string" && summary.latestErrorCode.trim()
          ? summary.latestErrorCode.trim().slice(0, 64)
          : undefined;
      return {
        id: thread.id,
        title: normalizeTitle(thread.name, thread.preview),
        projectKey,
        projectName: labels.get(thread.cwd) ?? "无项目",
        projectColor: projectColor(projectPath),
        status: summary.latestStatus as TaskTurnStatus,
        completionSource:
          summary.lastCompletedAt === null ? "missing" : "completedAt",
        lastCompletedAt: summary.lastCompletedAt,
        updatedAt: conversationActivityAt(thread, summary),
        createdAt: thread.createdAt,
        ...(includeError && summary.latestTurnId ? { latestTurnId: summary.latestTurnId } : {}),
        ...(sanitizedError ? { latestError: sanitizedError } : {}),
        ...(sanitizedErrorCode ? { latestErrorCode: sanitizedErrorCode } : {}),
      };
    }),
  );

  const projectMap = new Map<
    string,
    { key: string; name: string; color: string; count: number }
  >();
  for (const task of tasks) {
    const existing = projectMap.get(task.projectKey);
    if (existing) existing.count += 1;
    else {
      projectMap.set(task.projectKey, {
        key: task.projectKey,
        name: task.projectName,
        color: task.projectColor,
        count: 1,
      });
    }
  }

  const projects = [...projectMap.values()].sort((left, right) =>
    left.name.localeCompare(right.name, "zh-CN"),
  );

  return {
    generatedAt,
    source: "codex-app-server",
    ordering: "running-stable-then-latest-activity-updatedAt-desc",
    tasks,
    projects,
    stats: {
      tasks: tasks.length,
      projects: projects.length,
      withCompletedTurn: tasks.filter((task) => task.lastCompletedAt !== null).length,
      withoutCompletedTurn: tasks.filter((task) => task.lastCompletedAt === null).length,
      running: tasks.filter((task) => task.status === "inProgress").length,
      failed: tasks.filter((task) => task.status === "failed").length,
      interrupted: tasks.filter((task) => task.status === "interrupted").length,
      readErrors,
    },
  };
}

export async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      const value = values[index];
      if (value === undefined) continue;
      results[index] = await mapper(value, index);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), values.length || 1);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export type RunningTurnReconciler = (thread: AppServerThread, summary: ThreadTurnSummary) => Promise<ThreadTurnSummary>;

export async function loadSnapshotFromClient(
  client: TaskDeckClient,
  concurrency = 24,
  reconcileRunningTurn?: RunningTurnReconciler,
): Promise<TaskDeckSnapshot> {
  const threads = await client.listThreads();
  let readErrors = 0;
  const rows = await mapWithConcurrency(
    threads,
    concurrency,
    async (thread): Promise<[string, ThreadTurnSummary]> => {
      try {
        const summary = await client.getThreadTurnSummary(thread);
        const status = summary.latestStatus === "inProgress" && reconcileRunningTurn
          ? await reconcileRunningTurn(thread, summary) : summary;
        return [thread.id, status];
      } catch {
        readErrors += 1;
        return [
          thread.id,
          { latestStatus: "unknown", lastCompletedAt: null },
        ];
      }
    },
  );
  return buildSnapshot(threads, new Map(rows), readErrors);
}

export class TaskDeckService {
  private snapshot: TaskDeckSnapshot | null = null;
  private inFlight: Promise<TaskDeckSnapshot> | null = null;

  constructor(
    private readonly clientFactory: () => TaskDeckClient = () =>
      new AppServerClient(),
    private readonly cacheTtlMs = 15_000,
    private readonly concurrency = 24,
  ) {}

  async load(forceRefresh = false): Promise<TaskDeckSnapshot> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.snapshot &&
      now - this.snapshot.generatedAt * 1000 < this.cacheTtlMs
    ) {
      return this.snapshot;
    }
    if (this.inFlight) return await this.inFlight;

    this.inFlight = this.refresh();
    try {
      this.snapshot = await this.inFlight;
      return this.snapshot;
    } finally {
      this.inFlight = null;
    }
  }

  private async refresh(): Promise<TaskDeckSnapshot> {
    const client = this.clientFactory();
    try {
      return await loadSnapshotFromClient(client, this.concurrency);
    } finally {
      client.close();
    }
  }
}

export class LiveTaskDeckService {
  private inFlight: Promise<TaskDeckSnapshot> | null = null;

  constructor(
    private readonly client: TaskDeckClient = new AppServerClient(),
    private readonly concurrency = 32,
    private reconcileRunningTurn?: RunningTurnReconciler,
  ) {}

  setRunningTurnReconciler(reconcile: RunningTurnReconciler): void {
    this.reconcileRunningTurn = reconcile;
  }

  async refresh(): Promise<TaskDeckSnapshot> {
    if (this.inFlight) return await this.inFlight;
    this.inFlight = loadSnapshotFromClient(this.client, this.concurrency, this.reconcileRunningTurn);
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  getThreadMetadata(threadId: string): ThreadLocalMetadata | null {
    return this.client.getThreadMetadata?.(threadId) ?? null;
  }

  onNotification(
    listener: (method: string, params: unknown) => void,
  ): () => void {
    return this.client.onNotification?.(listener) ?? (() => undefined);
  }

  close(): void {
    this.client.close();
  }
}
