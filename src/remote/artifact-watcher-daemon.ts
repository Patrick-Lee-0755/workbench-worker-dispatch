import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ExternalArtifactWatcher,
  ExternalWatchStore,
  type ExternalWatchReport,
} from "./external-artifact-watcher.js";
import { WorkbenchDispatchClient } from "./workbench-dispatch-mcp.js";

export interface ArtifactWatcherDaemonOptions {
  watchDirectory?: string;
  pollIntervalMs?: number;
  deliverReport?: (report: ExternalWatchReport) => Promise<unknown>;
  client?: Pick<WorkbenchDispatchClient, "request" | "close">;
  onCleanupEgoSpace?: (spaceId: number) => Promise<void>;
}

/**
 * Starts the standalone local daemon that polls ExternalWatchStore and forwards
 * completed/blocked artifact receipts to Relay via `office.dispatch.report`.
 * Records are removed only after Relay acknowledges `accepted` or `duplicate`.
 */
export function startArtifactWatcherDaemon(options: ArtifactWatcherDaemonOptions = {}) {
  const store = new ExternalWatchStore(options.watchDirectory);
  const ownedClient = !options.deliverReport && !options.client
    ? new WorkbenchDispatchClient()
    : null;
  const rpcClient = options.client ?? ownedClient;

  const deliverReport = options.deliverReport ?? (async (report: ExternalWatchReport) => {
    if (!rpcClient) throw new Error("未配置 Relay 客户端。");
    const raw = await rpcClient.request("office.dispatch.report", {
      workerThreadId: report.workerThreadId,
      summary: report.summary,
      status: report.status,
      artifacts: report.artifacts,
      dedupeKey: report.dedupeKey,
      ...(report.botThreadId ? { botThreadId: report.botThreadId } : {}),
      ...(report.taskId ? { taskId: report.taskId } : {}),
    });
    const ack = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (!ack || (ack.accepted !== true && ack.duplicate !== true)) {
      throw new Error("Relay 未明确确认 accepted 或 duplicate，保留本地监控记录待重试。");
    }
    return ack;
  });

  const watcher = new ExternalArtifactWatcher({
    store,
    deliverReport,
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
    ...(options.onCleanupEgoSpace ? { onCleanupEgoSpace: async (id) => options.onCleanupEgoSpace!(id) } : {}),
  });
  watcher.start();

  return {
    store,
    watcher,
    async stop(): Promise<void> {
      await watcher.stop();
      ownedClient?.close();
    },
  };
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
  let watchDirectory: string | undefined;
  let pollIntervalMs: number | undefined;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--watch-dir" && args[i + 1]) {
      watchDirectory = args[++i];
    } else if (args[i] === "--poll-ms" && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 60_000) pollIntervalMs = parsed;
    } else if (args[i] === "--help" || args[i] === "-h") {
      process.stdout.write(
        "workbench-artifact-watcher — 独立本地外部产物回执守护进程\n" +
        "用法：workbench-artifact-watcher [--watch-dir <目录>] [--poll-ms <100..60000>]\n" +
        "环境变量：TASK_DECK_REMOTE_RELAY_URL、TASK_DECK_DISPATCH_INSTANCE_ID、TASK_DECK_REMOTE_BOT_TOKEN（或绑定模式文件）\n",
      );
      process.exit(0);
    }
  }
  const daemon = startArtifactWatcherDaemon({
    ...(watchDirectory ? { watchDirectory } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  // ExternalArtifactWatcher unrefs its poll timer so tests/embeds can exit; keep the standalone daemon alive independently of stdin.
  const keepAlive = setInterval(() => {}, 60_000);
  process.stdout.write("[workbench-artifact-watcher] started; polling ExternalWatchStore\n");
  const shutdown = async () => {
    clearInterval(keepAlive);
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
}
