import { describe, expect, test, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { ExternalArtifactWatcher, ExternalWatchStore, prepareExternalWatch, validateExternalWatchInput, type ExternalWatchInput,
  type ExternalWatchReport } from "../src/remote/external-artifact-watcher.js";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });

async function fixture(input: Partial<ExternalWatchInput> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ctd-watch-397-")));
  roots.push(root);
  const store = new ExternalWatchStore(root);
  const opts = { workerThreadId: randomUUID(), botThreadId: randomUUID(), taskId: "item-" + randomUUID(),
    label: "独立验收", watchFile: join(root, "DONE.json"), ...input };
  const calls: ExternalWatchReport[] = [];
  let clock = Date.now();
  const options = { store, now: () => clock, deliverReport: async (r: ExternalWatchReport) => { calls.push(r); return { ok: true }; } };
  const watcher = new ExternalArtifactWatcher(options);
  return { root, store, opts, calls, options, watcher, add: () => store.add(opts),
    setTime: (ms: number) => { clock = ms; }, write: (x: unknown) => writeFile(opts.watchFile, JSON.stringify(x)) };
}

describe("397 persistent local artifact watcher", () => {
  test("idle poll doesn't create a queue directory; atomic 0600 queue, 0700 directory survive reinstantiation", async () => {
    const f = await fixture();
    await f.watcher.pollOnce();
    await expect(stat(f.store.directory)).rejects.toMatchObject({ code: "ENOENT" });
    const r = await f.add();
    expect(r).toMatchObject({ baseline: null, attempts: 0, acceptExisting: false, timeoutSec: 5400, expect: "json" });
    expect((await stat(f.store.file)).mode & 0o777).toBe(0o600);
    expect((await stat(f.store.directory)).mode & 0o777).toBe(0o700);
    const store = new ExternalWatchStore(f.root);
    expect(await store.list()).toEqual([r]);
    await f.watcher.stop();
    await f.write({ status: "completed", summary: "完成" });
    const reboot = new ExternalArtifactWatcher({ ...f.options, store });
    await reboot.pollOnce();
    expect(f.calls[0]).toMatchObject({ status: "completed", taskId: f.opts.taskId, botThreadId: f.opts.botThreadId,
      workerThreadId: f.opts.workerThreadId, artifacts: [f.opts.watchFile], dedupeKey: "watch:" + r.generation });
    expect(await store.list()).toEqual([]);
  });

  test.each(["PASS", "BLOCK"])("review verdict %s always reports completed, even with conflicting failed status", async verdict => {
    const f = await fixture();
    f.opts.watchFile = join(f.root, "review1-gemini.json");
    await f.add();
    await f.write({ status: "failed", verdict, summary: "复核完毕", blockers: ["a", "b"], commit: "abc1234" });
    await f.watcher.pollOnce();
    expect(f.calls[0]).toMatchObject({ status: "completed", summary: `[独立验收] verdict=${verdict} blockers=2 commit=abc1234 summary=复核完毕` });
  });
  test.each(["failed", "blocked"])("explicit %s status reports blocked", async status => {
    const f = await fixture(); await f.add(); await f.write({ status }); await f.watcher.pollOnce();
    expect(f.calls[0]?.status).toBe("blocked");
  });
  test("partial JSON, arrays/null/empty/nonterminal objects and invalid UTF-8 wait until terminal", async () => {
    const f = await fixture(); await f.add();
    for (const s of ['{"status":','null','[]','{}','{"status":"in_progress"}', Buffer.from([0xff])]) {
      await writeFile(f.opts.watchFile,s); await f.watcher.pollOnce();
    }
    expect(f.calls).toHaveLength(0);
    await f.write({ status: "completed" }); await f.watcher.pollOnce(); expect(f.calls).toHaveLength(1);
  });
  test("validates the Relay artifact path cap and case-insensitive IDs before registering", async () => {
    const f = await fixture();
    expect(() => validateExternalWatchInput({...f.opts,watchFile:"/"+"a".repeat(239)})).not.toThrow();
    expect(() => validateExternalWatchInput({...f.opts,watchFile:"/"+"a".repeat(240)})).toThrow();
    expect(() => validateExternalWatchInput({...f.opts,botThreadId:f.opts.workerThreadId.toUpperCase()})).toThrow();
  });
  test("old same-content receipt, even with touched/replaced inode, ignored until different bytes at same size", async () => {
    const f = await fixture(); await f.write({ verdict: "PASS", summary: "old" }); const r = await f.add();
    expect(r.baseline?.sha256).toMatch(/^[a-f\d]{64}$/);
    await utimes(f.opts.watchFile, new Date(1), new Date(1)); await f.watcher.pollOnce();
    await unlink(f.opts.watchFile); await f.write({ verdict: "PASS", summary: "old" }); await f.watcher.pollOnce();
    expect(f.calls).toHaveLength(0);
    await f.write({ verdict: "PASS", summary: "new" }); await f.watcher.pollOnce();
    expect(f.calls[0]?.summary).toContain("new");
  });
  test("explicitly opted-in existing terminal file is eligible on first JSON poll", async () => {
    const f = await fixture({ acceptExisting: true }); await f.write({ verdict: "BLOCK" }); await f.add();
    await f.watcher.pollOnce(); expect(f.calls[0]?.status).toBe("completed");
  });
  test("any requires two consecutive matching regular nonempty snapshots and masks credentials", async () => {
    const f = await fixture({ expect: "any" }); await f.add();
    await writeFile(f.opts.watchFile, ""); await f.watcher.pollOnce();
    await writeFile(f.opts.watchFile, "part"); await f.watcher.pollOnce();
    await writeFile(f.opts.watchFile, "part: authorization: Bearer private-value"); await f.watcher.pollOnce();
    await unlink(f.opts.watchFile); await f.watcher.pollOnce();
    await writeFile(f.opts.watchFile, "authorization: Bearer private-value"); await f.watcher.pollOnce();
    expect(f.calls).toHaveLength(0);
    await f.watcher.pollOnce();
    expect(f.calls[0]?.summary).toContain("已脱敏");
    expect(f.calls[0]?.summary).not.toMatch(/private-value/);
  });
  test("any normal text is bounded to the first 200 characters", async () => {
    const f = await fixture({ expect: "any" }); await f.add();
    const contents = "已完成测量。".repeat(50);
    await writeFile(f.opts.watchFile, contents); await f.watcher.pollOnce(); await f.watcher.pollOnce();
    expect(f.calls[0]?.summary).toBe("[独立验收] " + contents.slice(0, 200));
  });
  test("registration refuses leaf/ancestor/dangling symlinks, directory, FIFO, oversized and unnormalised path", async () => {
    const f = await fixture();
    await mkdir(join(f.root, "real")); await symlink(join(f.root, "real"), join(f.root, "alias"));
    await symlink(join(f.root, "absent"), join(f.root, "dangling"));
    await f.write({ verdict: "PASS" }); await symlink(f.opts.watchFile, join(f.root, "link"));
    await exec("mkfifo", [join(f.root, "fifo")]);
    await writeFile(join(f.root, "large"), ""); await truncate(join(f.root, "large"), 2*1024*1024+1);
    for (const path of ["relative", f.root + "/../escape", f.root + "/nul\0x", f.root, join(f.root, "fifo"),
      join(f.root, "link"), join(f.root, "alias", "later.json"), join(f.root, "dangling", "child"), join(f.root, "large")]) {
      await expect(f.store.add({ ...f.opts, watchFile: path })).rejects.toThrow();
    }
    expect(await f.store.list()).toEqual([]);
  });
  test("after registration newly installed symlink/oversized file rejected; regular <=2 MiB accepted", async () => {
    const f = await fixture(); await f.add();
    const elsewhere = join(f.root, "elsewhere");
    await writeFile(elsewhere, '{"verdict":"PASS"}'); await symlink(elsewhere,f.opts.watchFile);
    await f.watcher.pollOnce(); await unlink(f.opts.watchFile);
    await writeFile(f.opts.watchFile, '{"verdict":"PASS"}'); await truncate(f.opts.watchFile,2*1024*1024+1);
    await f.watcher.pollOnce();
    expect(f.calls).toHaveLength(0);
    await writeFile(f.opts.watchFile, '{"verdict":"PASS"}'.padEnd(2*1024*1024));
    await f.watcher.pollOnce(); expect(f.calls).toHaveLength(1);
  });
  test("RPC outage stages the original report, backoff 5/15/30/60/60s survives restart; duplicate ACK removes", async () => {
    const f = await fixture({ timeoutSec: 30 }); const r = await f.add(); await f.write({ verdict: "BLOCK" });
    let now = r.registeredAtMs;
    let ack = false;
    const options = { ...f.options, now: () => now, deliverReport: async (p: ExternalWatchReport) => {
      f.calls.push(p); if (!ack) throw Error("password=private"); return { duplicate: true };
    } };
    for (const [i, ms] of [5000,15000,30000,60000,60000].entries()) {
      const watcher = new ExternalArtifactWatcher(options);
      await watcher.pollOnce(); await watcher.stop();
      expect(f.calls).toHaveLength(i+1);
      const [row] = await f.store.list();
      expect(row).toMatchObject({ attempts: i+1, nextRetryAtMs: now+ms });
      expect(JSON.stringify(row)).not.toContain("password=private");
      now += ms-1;
      await new ExternalArtifactWatcher(options).pollOnce(); expect(f.calls).toHaveLength(i+1);
      now++;
      if (i===0) await unlink(f.opts.watchFile);
    }
    ack = true; await new ExternalArtifactWatcher(options).pollOnce();
    expect(f.calls).toHaveLength(6); expect(new Set(f.calls.map(x=>JSON.stringify(x))).size).toBe(1);
    expect(f.calls[0]).toMatchObject({status:"completed",summary:expect.stringContaining("verdict=BLOCK")});
    expect(await f.store.list()).toEqual([]);
  });
  test("timeout is blocked at the deadline, not earlier; explicit error receipt keeps pending", async () => {
    const f = await fixture({ timeoutSec: 30 }); const r = await f.add();
    f.setTime(r.registeredAtMs+29999); await f.watcher.pollOnce(); expect(f.calls).toHaveLength(0);
    f.setTime(r.registeredAtMs+30000);
    const watcher = new ExternalArtifactWatcher({ ...f.options, deliverReport: async () => ({ ok: false }) });
    await watcher.pollOnce();
    expect((await f.store.list())[0]).toMatchObject({ attempts: 1, pending: { status: "blocked" } });
    f.setTime(r.registeredAtMs+35000); await f.watcher.pollOnce();
    expect(f.calls[0]).toMatchObject({ status: "blocked", summary: expect.stringContaining("超时") });
    expect(await f.store.list()).toEqual([]);
  });
  test("cancelling and reusing a worker while prior RPC is in flight does not remove replacement", async () => {
    const f = await fixture(); const old = await f.add(); await f.write({ status: "completed" });
    let called!: () => void; let finish!: () => void;
    const started = new Promise<void>(res=>{called=res;});
    const done = new Promise<void>(res=>{finish=res;});
    const watcher = new ExternalArtifactWatcher({ store:f.store, deliverReport:async () => { called(); await done; } });
    const a = watcher.pollOnce(), b = watcher.pollOnce();
    await started; await f.store.remove(old.workerThreadId);
    const fresh = await f.add(); finish(); await Promise.all([a,b]);
    expect(await f.store.list()).toEqual([fresh]); expect(old.generation).not.toBe(fresh.generation);
  });
  test("stop only drains in-flight RPC, remaining rows persist and resume", async () => {
    const f = await fixture();
    await f.add(); await f.store.add({...f.opts,workerThreadId:randomUUID()}); await f.write({status:"completed"});
    let called!: () => void; let finish!: () => void;
    const started = new Promise<void>(res=>{called=res;});
    const done = new Promise<void>(res=>{finish=res;});
    const watcher = new ExternalArtifactWatcher({store:f.store,deliverReport:async report=>{f.calls.push(report);called();await done;}});
    const p=watcher.pollOnce(); await started; const stopped=watcher.stop(); finish(); await Promise.all([p,stopped]);
    expect(f.calls).toHaveLength(1); expect(await f.store.list()).toHaveLength(1);
    await f.watcher.pollOnce(); expect(f.calls).toHaveLength(2); expect(await f.store.list()).toHaveLength(0);
  });
  test("atomic concurrent independent process writes, including CLI add and removal", async () => {
    const f = await fixture();
    const old = await f.add();
    const bundle = join(f.root,"watcher.mjs");
    await build({ entryPoints:["src/remote/external-artifact-watcher.ts"], outfile:bundle, bundle:true, platform:"node", format:"esm" });
    const ids = Array.from({length:8},()=>randomUUID());
    await Promise.all([f.store.remove(old.workerThreadId), ...ids.map(worker =>
      exec(process.execPath, ["--input-type=module", "-e", `import {ExternalWatchStore} from ${JSON.stringify(bundle)}; await new ExternalWatchStore(process.argv[1]).add({workerThreadId:process.argv[2],watchFile:process.argv[3]})`, f.root,worker,f.opts.watchFile]))]);
    expect((await f.store.list()).map(r=>r.workerThreadId).sort()).toEqual(ids.sort());
  });
  test("capacity 200, repeated registration, corrupt manifest fail closed without erasing rows", async () => {
    const f = await fixture(); const a = await f.add();
    await expect(f.add()).rejects.toThrow("已有");
    const rows = Array.from({ length:200 },()=>({...a,workerThreadId:randomUUID(),generation:randomUUID()}));
    await writeFile(f.store.file,JSON.stringify(rows));
    await expect(f.add()).rejects.toThrow("200");
    expect(await f.store.list()).toEqual(rows);
    await writeFile(f.store.file,"{");
    await expect(f.add()).rejects.toThrow();
    expect(await readFile(f.store.file,"utf8")).toBe("{");
  });
  test("snapshot taken before remote registration; new equal-length receipt during registration is detected", async () => {
    const f = await fixture(); await f.write({status:"completed",summary:"A"});
    const prepared = await prepareExternalWatch(f.opts);
    await f.write({status:"completed",summary:"B"}); await f.store.addPrepared(prepared);
    await f.watcher.pollOnce(); expect(f.calls[0]?.summary).toContain("summary=B");
  });
  test("idempotent start and stop, no deliveries while stopped, restart resumes", async () => {
    const f=await fixture(); await f.add();
    const w=new ExternalArtifactWatcher({...f.options,pollIntervalMs:10});
    w.start();w.start();await w.stop(); await f.write({verdict:"PASS"});
    await new Promise(r=>setTimeout(r,35)); expect(f.calls).toHaveLength(0);
    w.start(); await expect.poll(()=>f.calls.length).toBe(1); await w.stop();
    expect(await f.store.list()).toEqual([]);
  });
});
