import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WatchDutyBindings } from "../src/remote/watch-duty.js";

it("looks up registered heartbeat targets independently of their titles", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task-deck-watch-duty-"));
  try {
    const database = join(directory, "codex.db");
    const inspection = "019a1234-5678-7123-8123-000000000011";
    const cron = "019a1234-5678-7123-8123-000000000012";
    execFileSync("/usr/bin/sqlite3", [database,
      "CREATE TABLE automations (kind TEXT, target_thread_id TEXT, name TEXT); " +
      `INSERT INTO automations VALUES ('heartbeat','${inspection}','生产故障巡检'),` +
      `('cron','${cron}','名字有值守'),('heartbeat','malformed','异常配置');`]);
    const bindings = new WatchDutyBindings(database);
    await bindings.refresh();
    expect(bindings.has(inspection)).toBe(true);
    expect(bindings.has(cron)).toBe(false);
    expect(bindings.has("malformed")).toBe(false);
  } finally {
    await rm(directory, { recursive: true });
  }
});
