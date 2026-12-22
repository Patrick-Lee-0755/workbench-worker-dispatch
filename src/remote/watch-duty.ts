import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isThreadId } from "./protocol.js";

const query = "SELECT DISTINCT target_thread_id FROM automations WHERE kind = 'heartbeat' AND target_thread_id IS NOT NULL;";
const run = promisify(execFile);

export class WatchDutyBindings {
  private threadIds = new Set<string>();
  private readUntil = 0;
  private pending: Promise<void> | null = null;

  constructor(private readonly database = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sqlite", "codex.db")) {}

  has(threadId: string): boolean {
    return this.threadIds.has(threadId);
  }

  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    if (Date.now() < this.readUntil) return Promise.resolve();
    this.pending = run("/usr/bin/sqlite3", ["-batch", "-readonly", "-noheader", this.database, query], {
      timeout: 2500,
      maxBuffer: 128 * 1024,
    }).then(({ stdout }) => {
      this.threadIds = new Set(stdout.split(/\r?\n/u).filter(isThreadId));
      this.readUntil = Date.now() + 30_000;
    }, () => {
      this.readUntil = Date.now() + 5_000;
    }).finally(() => { this.pending = null; });
    return this.pending;
  }
}
