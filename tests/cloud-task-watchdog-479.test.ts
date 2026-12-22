import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudTaskWatchdog,
  DEFAULT_QUIET_WINDOW_MS,
  DEFAULT_STALE_BACKLOG_MS,
  DEFAULT_STALL_MS,
  DEFAULT_UNBLOCKED_GRACE_MS,
  evaluateCloudTaskWatchdog,
} from "../src/remote/cloud-task-watchdog.js";
import type { TaskItem } from "../src/shared/task-items.js";

function task(overrides: Partial<TaskItem> & { id: string; seq: number; title: string; status: TaskItem["status"] }): TaskItem {
  return {
    linkedThreads: [],
    updates: [],
    source: "bot_tool",
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    completedAt: overrides.status === "done" || overrides.status === "cancelled" ? 1_000_000 : null,
    ...overrides,
  };
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("#479 central cloud zero-token task watchdog", () => {
  it("evaluates stalled, unblocked_planned (with negative lookahead), and stale_backlog rules", () => {
    const now = 2_000_000_000;
    const items: TaskItem[] = [
      // Closed parent #451 must NOT unblock "#451-T1c" reference.
      task({ id: "item-451", seq: 451, title: "Parent", status: "done", botThreadId: "bot-a", updatedAt: now - 3600_000 }),
      // Stalled (no running worker)
      task({ id: "item-10", seq: 10, title: "Stuck job", status: "in_progress", botThreadId: "bot-a", updatedAt: now - DEFAULT_STALL_MS - 1000 }),
      // In-progress with active linked worker -> must NOT alert
      task({
        id: "item-11",
        seq: 11,
        title: "Running job",
        status: "in_progress",
        botThreadId: "bot-a",
        updatedAt: now - DEFAULT_STALL_MS - 60_000,
        linkedThreads: [{ threadId: "w-live", role: "worker", label: "live", linkedAt: now - 1000 }],
      }),
      // Dep #20 closed -> unblocked_planned
      task({ id: "item-20", seq: 20, title: "Dep", status: "done", botThreadId: "bot-a", updatedAt: now - 3600_000 }),
      task({ id: "item-21", seq: 21, title: "Ready", status: "planned", summary: "依赖 #20 上线后启动", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Subtask token "#451-T1c" must NOT match #451
      task({ id: "item-22", seq: 22, title: "Subdep", status: "planned", summary: "排在 #451-T1c 之后", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Stale > 7d planned -> alert
      task({ id: "item-30", seq: 30, title: "Old planned", status: "planned", botThreadId: "bot-b", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
      // Boss-paused waiting -> must NOT alert
      task({ id: "item-31", seq: 31, title: "Paused", status: "waiting", summary: "已按老板拍板暂时挂起", botThreadId: "bot-b", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
      // needs_you -> never nag
      task({ id: "item-32", seq: 32, title: "Decision", status: "needs_you", botThreadId: "bot-b", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
    ];

    const found = evaluateCloudTaskWatchdog({
      items,
      knownFingerprints: {},
      now,
      resolveCanonicalBotThreadId: i => i.botThreadId ?? null,
      isThreadRunning: id => id === "w-live",
    });

    expect(found.map(f => [f.seq, f.kind, f.botThreadId])).toEqual([
      [10, "stalled", "bot-a"],
      [21, "unblocked_planned", "bot-a"],
      [30, "stale_backlog", "bot-b"],
    ]);
  });

  it("enforces permanent fingerprint silence, 5-min quiet window, offline retry, per-BOT isolation, canonicalization, and 0o600 persistence", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wd479-"));
    dirs.push(dir);
    const stateFile = path.join(dir, "cloud-task-watchdog-state.json");
    let now = 2_000_000_000;
    const rawItems: TaskItem[] = [
      task({ id: "item-a1", seq: 101, title: "Bot A stalled", status: "in_progress", botThreadId: "raw-native-a", updatedAt: now - DEFAULT_STALL_MS - 5000 }),
      task({ id: "item-b1", seq: 201, title: "Bot B stale", status: "planned", botThreadId: "pub-b", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 5000 }),
    ];
    const delivered: { bot: string; entryId: string; text: string }[] = [];
    const ownerActive = new Map<string, number>([["pub-a", now - 60_000]]); // hot chat on A
    let bOnline = false;

    const wd = new CloudTaskWatchdog({
      enabled: true,
      storageFile: stateFile,
      now: () => now,
      listTasks: () => rawItems,
      resolveCanonicalBotThreadId: i => (i.botThreadId === "raw-native-a" ? "pub-a" : i.botThreadId ?? null),
      isBotDeliverable: bot => (bot === "pub-a" ? true : bOnline),
      isThreadRunning: () => false,
      getLastOwnerActivityAt: bot => ownerActive.get(bot) ?? 0,
      deliverNotice: async (bot, entryId, text) => { delivered.push({ bot, entryId, text }); },
    });

    // Tick 1: A deferred (hot chat), B deferred (offline) -> 0 delivered, nothing persisted
    expect(await wd.tick()).toEqual({ delivered: 0, skippedQuiet: 1, skippedOffline: 1, seeded: 0 });
    expect(delivered).toHaveLength(0);

    // Advance past quiet window and bring B online
    now += DEFAULT_QUIET_WINDOW_MS + 1000;
    bOnline = true;
    expect(await wd.tick()).toEqual({ delivered: 2, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(delivered).toHaveLength(2);
    // Strict per-BOT isolation
    const msgA = delivered.find(d => d.bot === "pub-a")!;
    const msgB = delivered.find(d => d.bot === "pub-b")!;
    expect(msgA.text).toContain("#101");
    expect(msgA.text).not.toContain("#201");
    expect(msgB.text).toContain("#201");
    expect(msgB.text).not.toContain("#101");
    // Task statuses remain untouched (never auto-mutated)
    expect(rawItems[0]!.status).toBe("in_progress");
    expect(rawItems[1]!.status).toBe("planned");
    // State file written with 0o600
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(stateFile, "utf8")).fingerprints)).toHaveLength(2);

    // Tick 3: identical state -> permanent silence (0 delivered)
    now += 3600_000;
    expect(await wd.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(delivered).toHaveLength(2);

    // Reload from persisted state -> still permanently silent
    const wdReloaded = new CloudTaskWatchdog({
      enabled: true,
      storageFile: stateFile,
      now: () => now,
      listTasks: () => rawItems,
      resolveCanonicalBotThreadId: i => (i.botThreadId === "raw-native-a" ? "pub-a" : i.botThreadId ?? null),
      isBotDeliverable: () => true,
      isThreadRunning: () => false,
      getLastOwnerActivityAt: () => 0,
      deliverNotice: async (bot, entryId, text) => { delivered.push({ bot, entryId, text }); },
    });
    expect(await wdReloaded.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(delivered).toHaveLength(2);
  });

  it("handles kill switch, transient delivery failure retry, and corrupt state recovery", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wd479-corrupt-"));
    dirs.push(dir);
    const stateFile = path.join(dir, "state.json");
    writeFileSync(stateFile, "{not valid json", "utf8");
    const now = 2_000_000_000;
    const items = [task({ id: "item-1", seq: 1, title: "X", status: "in_progress", botThreadId: "pub-x", updatedAt: now - DEFAULT_STALL_MS - 1000 })];

    const disabled = new CloudTaskWatchdog({
      enabled: false,
      storageFile: stateFile,
      now: () => now,
      listTasks: () => items,
      resolveCanonicalBotThreadId: () => "pub-x",
      isBotDeliverable: () => true,
      isThreadRunning: () => false,
      getLastOwnerActivityAt: () => 0,
      deliverNotice: vi.fn(),
    });
    expect(await disabled.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });

    const deliver = vi.fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);
    const active = new CloudTaskWatchdog({
      enabled: true,
      storageFile: stateFile,
      now: () => now,
      listTasks: () => items,
      resolveCanonicalBotThreadId: () => "pub-x",
      isBotDeliverable: () => true,
      isThreadRunning: () => false,
      getLastOwnerActivityAt: () => 0,
      deliverNotice: deliver,
    });
    // Failure leaves fingerprint unrecorded -> retries safely on next tick
    expect(await active.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(await active.tick()).toEqual({ delivered: 1, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(await active.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("B1/B3/B4: isolates resolver throws, supports botId-only items, and extracts all sibling deps without dropping open deps or subtask refs", async () => {
    const now = 2_000_000_000;
    const items: TaskItem[] = [
      task({ id: "d-450", seq: 450, title: "Done 450", status: "done", botThreadId: "bot-a", updatedAt: now - 3600_000 }),
      task({ id: "d-451", seq: 451, title: "Open 451", status: "in_progress", botThreadId: "bot-a", updatedAt: now - 1000 }),
      task({ id: "d-452", seq: 452, title: "Done 452", status: "done", botThreadId: "bot-a", updatedAt: now - 3600_000 }),
      // Multi-dep before trigger: #450 done, #451 still open -> must NOT unblock!
      task({ id: "m-1", seq: 501, title: "Multi before open", status: "planned", summary: "依赖 #450、#451", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Multi-dep after trigger: #450 done, #451 still open -> must NOT unblock!
      task({ id: "m-2", seq: 502, title: "Multi after open", status: "planned", summary: "#450、#451 完成后启动", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Multi-dep all closed -> MUST unblock!
      task({ id: "m-3", seq: 503, title: "Multi both done", status: "planned", summary: "依赖 #450、#452 完成后启动", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Subtask sibling ref -> MUST NOT unblock even when #450 & #452 are done!
      task({ id: "m-4", seq: 504, title: "Subtask sibling", status: "planned", summary: "排在 #451-T1c 和 #452 之后", botThreadId: "bot-a", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      // Resolver throws on poisoned cross-machine item -> isolated, must not abort healthy bot!
      task({ id: "bad-1", seq: 505, title: "Poisoned", status: "in_progress", botThreadId: "raw-cross-mac", updatedAt: now - DEFAULT_STALL_MS - 1000 }),
      // botId-only item (no botThreadId) -> still resolved and reported!
      task({ id: "botid-only", seq: 506, title: "BotId only", status: "in_progress", botId: "bot-c-id", updatedAt: now - DEFAULT_STALL_MS - 1000 }),
    ];

    const found = evaluateCloudTaskWatchdog({
      items,
      knownFingerprints: {},
      now,
      resolveCanonicalBotThreadId: (i) => {
        if (i.botThreadId === "raw-cross-mac") throw new Error("回信 BOT 设备归属不一致。");
        if (i.botId === "bot-c-id") return "pub-bot-c";
        return i.botThreadId ?? null;
      },
      isThreadRunning: (tid) => {
        if (tid === "x") throw new Error("boom");
        return false;
      },
    });

    expect(found.map(f => [f.seq, f.kind, f.botThreadId])).toEqual([
      [503, "unblocked_planned", "bot-a"],
      [506, "stalled", "pub-bot-c"],
    ]);

    // tick() never rejects even if listTasks throws.
    const resilient = new CloudTaskWatchdog({
      enabled: true,
      now: () => now,
      listTasks: () => { throw new Error("store unavailable"); },
      resolveCanonicalBotThreadId: () => "pub-x",
      isBotDeliverable: () => true,
      isThreadRunning: () => false,
      getLastOwnerActivityAt: () => 0,
      deliverNotice: vi.fn(),
    });
    await expect(resilient.tick()).resolves.toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
  });

  it("B2: seeds historical backlog silently on first boot and throttles maxBotsPerTick with priority ordering", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wd479-boot-"));
    dirs.push(dir);
    const stateFile = path.join(dir, "cloud-task-watchdog-state.json");
    let now = 3_000_000_000;
    const items: TaskItem[] = [
      task({ id: "h-1", seq: 601, title: "Hist stalled", status: "in_progress", botThreadId: "bot-h1", updatedAt: now - DEFAULT_STALL_MS - 1000 }),
      task({ id: "h-2", seq: 602, title: "Hist stale", status: "planned", botThreadId: "bot-h2", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
    ];
    const delivered: Array<{ bot: string; text: string }> = [];
    const wd = new CloudTaskWatchdog({
      enabled: true,
      storageFile: stateFile,
      seedOnFirstBoot: true,
      maxBotsPerTick: 2,
      now: () => now,
      listTasks: () => items,
      resolveCanonicalBotThreadId: i => i.botThreadId ?? null,
      isBotDeliverable: () => true,
      isThreadRunning: () => false,
      getLastOwnerActivityAt: () => 0,
      deliverNotice: async (bot, _entryId, text) => { delivered.push({ bot, text }); },
    });

    // Tick 1: first boot seeds both historical items silently without waking any BOT.
    expect(await wd.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 2 });
    expect(delivered).toHaveLength(0);
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(persisted.bootstrapped).toBe(true);
    expect(Object.keys(persisted.fingerprints)).toHaveLength(2);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);

    // Add 3 new BOT issues: 1 stale, 1 unblocked, 1 stalled (plus 1 extra stale).
    now += 60_000;
    items.push(
      task({ id: "n-stale-1", seq: 701, title: "New stale 1", status: "planned", botThreadId: "bot-s1", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
      task({ id: "n-stale-2", seq: 702, title: "New stale 2", status: "planned", botThreadId: "bot-s2", updatedAt: now - DEFAULT_STALE_BACKLOG_MS - 1000 }),
      task({ id: "n-dep", seq: 700, title: "Done dep", status: "done", botThreadId: "bot-u1", updatedAt: now - 1000 }),
      task({ id: "n-unblock", seq: 703, title: "New unblocked", status: "planned", summary: "依赖 #700", botThreadId: "bot-u1", updatedAt: now - DEFAULT_UNBLOCKED_GRACE_MS - 1000 }),
      task({ id: "n-stalled", seq: 704, title: "New stalled", status: "in_progress", botThreadId: "bot-st1", updatedAt: now - DEFAULT_STALL_MS - 1000 }),
    );

    // Tick 2: maxBotsPerTick=2 delivers stalled + unblocked_planned first, leaving stale BOTs for next tick.
    expect(await wd.tick()).toEqual({ delivered: 2, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(delivered.map(d => d.bot)).toEqual(["bot-st1", "bot-u1"]);

    // Tick 3: drains remaining 2 stale BOTs smoothly.
    now += 300_000;
    expect(await wd.tick()).toEqual({ delivered: 2, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
    expect(delivered.map(d => d.bot)).toEqual(["bot-st1", "bot-u1", "bot-s1", "bot-s2"]);

    // Tick 4: permanently silent.
    expect(await wd.tick()).toEqual({ delivered: 0, skippedQuiet: 0, skippedOffline: 0, seeded: 0 });
  });
});
