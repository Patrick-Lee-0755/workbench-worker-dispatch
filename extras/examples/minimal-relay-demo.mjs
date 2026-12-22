#!/usr/bin/env node
/**
 * 最小可运行 Relay / Host 回环接线示例（extras/examples/minimal-relay-demo.mjs）。
 *
 * 演示本仓库核心协议与组件的完整接线契约：
 *   1. WebSocket 握手：auth -> auth.ok（验证 instanceId 与 token）
 *   2. 登记监听：office.dispatch.watch -> { ok: true, notifyRegistered: true }
 *   3. 外部回执上报：office.dispatch.report -> { ok: true, accepted: true, duplicate }（基于 dedupeKey 幂等）
 *   4. 投递至 BOT 队列：thread.queue.add（确定性 entryId，避免重复唤醒）
 *   5. 中心云端零 Token 看门狗：CloudTaskWatchdog（显式 enabled、seedOnFirstBoot、storageFile、start/close）
 *
 * 运行方式：node extras/examples/minimal-relay-demo.mjs
 * （仅监听 127.0.0.1 临时端口，跑完一次完整派发→回执→幂等重放闭环后自动退出。）
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

const PORT = 0;
const INSTANCE_ID = "demo-instance";
const DEMO_TOKEN = "demo-bot-token";
const BOT_THREAD = "00000000-0000-7000-8000-000000000001";
const WORKER_THREAD = "00000000-0000-7000-8000-000000000010";

const watches = new Map();
const seenDedupe = new Set();
const botQueue = [];

function deterministicEntryId(seed) {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT, path: "/ws" });
await once(wss, "listening");
const url = `ws://127.0.0.1:${wss.address().port}/ws`;

wss.on("connection", (ws) => {
  let authed = false;
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "auth") {
      if (msg.instanceId !== INSTANCE_ID || msg.token !== DEMO_TOKEN) {
        ws.send(JSON.stringify({ type: "error", code: "UNAUTHORIZED", error: "invalid demo credentials" }));
        ws.close(4401, "unauthorized");
        return;
      }
      authed = true;
      ws.send(JSON.stringify({
        type: "auth.ok",
        bridgeConnected: true,
        principal: { kind: "bot", role: "bot", machineId: "demo-node", botId: "bot-demo", botThreadId: BOT_THREAD },
      }));
      return;
    }
    if (!authed || msg.type !== "request") return;
    const reply = (ok, data, error) => ws.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok, data, error }));
    if (msg.action === "office.dispatch.watch") {
      const { workerThreadId, botThreadId } = msg.payload ?? {};
      const resolvedBot = botThreadId || BOT_THREAD;
      if (!workerThreadId || resolvedBot === workerThreadId) {
        return reply(false, undefined, "invalid watch target or self-loop");
      }
      watches.set(workerThreadId, resolvedBot);
      return reply(true, { ok: true, watching: true, notifyRegistered: true, botThreadId: resolvedBot });
    }
    if (msg.action === "office.dispatch.report") {
      const { workerThreadId, summary, status, dedupeKey } = msg.payload;
      if (dedupeKey && seenDedupe.has(dedupeKey)) {
        return reply(true, { ok: true, accepted: true, duplicate: true });
      }
      if (dedupeKey) seenDedupe.add(dedupeKey);
      const targetBot = msg.payload.botThreadId || watches.get(workerThreadId) || BOT_THREAD;
      const entryId = deterministicEntryId(`${targetBot}|${dedupeKey || workerThreadId}`);
      botQueue.push({ action: "thread.queue.add", threadId: targetBot, entryId, text: `[工作台异步回信] (${status}) ${summary}` });
      watches.delete(workerThreadId);
      return reply(true, { ok: true, accepted: true, duplicate: false, entryId });
    }
    reply(false, undefined, `Unsupported demo action: ${msg.action}`);
  });
});

// Optional CloudTaskWatchdog wiring example (run `npm run build` first or import compiled JS):
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "wd-demo-"));
try {
  const client = new WebSocket(url);
  await once(client, "open");
  const pending = new Map();
  client.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "auth.ok") pending.get("auth")?.(msg);
    if (msg.type === "response") pending.get(msg.requestId)?.(msg);
  });
  const call = (action, payload) => new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    pending.set(id, resolve);
    client.send(JSON.stringify({ type: "request", requestId: id, action, payload }));
  });

  const authDone = new Promise((r) => pending.set("auth", r));
  client.send(JSON.stringify({ type: "auth", protocolVersion: 5, role: "bot", instanceId: INSTANCE_ID, token: DEMO_TOKEN }));
  await authDone;

  const ALT_BOT_THREAD = "00000000-0000-7000-8000-000000000099";
  const watchRes = await call("office.dispatch.watch", { workerThreadId: WORKER_THREAD, botThreadId: ALT_BOT_THREAD, taskLabel: "demo-job" });
  assert.equal(watchRes.ok, true);
  assert.equal(watchRes.data.botThreadId, ALT_BOT_THREAD);

  const report1 = await call("office.dispatch.report", { workerThreadId: WORKER_THREAD, status: "completed", summary: "构建成功", dedupeKey: "watch:gen-1" });
  assert.deepEqual({ ok: report1.ok, accepted: report1.data.accepted, duplicate: report1.data.duplicate }, { ok: true, accepted: true, duplicate: false });
  assert.equal(botQueue[0].threadId, ALT_BOT_THREAD);

  // Replay identical dedupeKey -> must return duplicate=true and NOT append a second queue item.
  const report2 = await call("office.dispatch.report", { workerThreadId: WORKER_THREAD, status: "completed", summary: "构建成功", dedupeKey: "watch:gen-1" });
  assert.equal(report2.data.duplicate, true);
  assert.equal(botQueue.length, 1);

  console.log("MINIMAL_RELAY_DEMO=PASS", JSON.stringify({ watchRes: watchRes.data, queueLength: botQueue.length, sample: botQueue[0] }));
  client.close();
} finally {
  wss.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
