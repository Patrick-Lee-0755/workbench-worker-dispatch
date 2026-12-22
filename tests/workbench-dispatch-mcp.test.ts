import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createWorkbenchDispatchMcp, detectBotThreadId, type WorkbenchDispatchConnection } from "../src/remote/workbench-dispatch-mcp.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function connectFixture(
  handler: (action: string, payload?: Record<string, unknown>, machineId?: string) => Promise<unknown>,
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
) {
  const request = vi.fn(handler);
  const conn: WorkbenchDispatchConnection = {
    request,
    publicBaseUrl: () => "https://example.test/codex-task-deck",
    close: vi.fn(),
  };
  const server = createWorkbenchDispatchMcp(conn, { env: {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "dispatch-test", version: "0.1.0" });
  await client.connect(clientTransport);
  return { client, server, request };
}

describe("workbench-dispatch MCP", () => {
  it("lists and filters threads across machines and returns clickable URLs", async () => {
    const tid1 = randomUUID(), tid2 = randomUUID();
    const { client, server } = await connectFixture(async action => {
      if (action === "tasks.list") {
        return {
          machines: [{ id: "node-primary", name: "主控节点", connected: true }],
          tasks: [
            { id: tid1, title: "示例桌面项目在线节点巡检", projectName: "示例桌面项目", machineId: "node-primary", machineName: "主控节点", status: "completed", updatedAt: 200 },
            { id: tid2, title: "示例业务工单", projectName: "示例业务", machineId: "node-worker-b", machineName: "工作节点 B", status: "inProgress", updatedAt: 300 },
          ],
        };
      }
      throw Error(`unexpected ${action}`);
    });
    const res = await client.callTool({ name: "workbench_list_threads", arguments: { query: "示例桌面项目" } });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body.totalMatched).toBe(1);
    expect(body.threads[0]).toMatchObject({
      threadId: tid1,
      projectName: "示例桌面项目",
      url: `https://example.test/codex-task-deck/#thread/${tid1}`,
    });
    await client.close();
    await server.close();
  });

  it("creates a managed thread and dispatches initialMessage with managedRequestId", async () => {
    const tid = randomUUID();
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "worker.create") {
        return { threadId: tid, projectId: payload?.projectId, projectName: "示例桌面项目", modelId: payload?.modelId, task: { managed: true } };
      }
      if (action === "thread.send") {
        return { turnId: "turn-1" };
      }
      throw Error(`unexpected ${action}`);
    });
    const res = await client.callTool({
      name: "workbench_create_thread",
      arguments: { projectId: "proj-1", machineId: "node-primary", modelId: "antigravity:gemini-4-neon", initialMessage: "检查推流节点" },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body).toMatchObject({ threadId: tid, sent: true, turnId: "turn-1" });
    expect(request).toHaveBeenCalledWith("thread.send", expect.objectContaining({
      threadId: tid,
      text: "检查推流节点",
      managedRequestId: expect.any(String),
    }));
    await client.close();
    await server.close();
  });

  it("queues follow-up instructions when the target thread is already running", async () => {
    const tid = randomUUID();
    const { client, server, request } = await connectFixture(async action => {
      if (action === "tasks.list") return { tasks: [{ id: tid, status: "inProgress", managed: false }] };
      if (action === "thread.queue.add") return { phase: "waiting", entries: [{ id: "e1" }] };
      throw Error(`unexpected ${action}`);
    });
    const res = await client.callTool({
      name: "workbench_send_thread",
      arguments: { threadId: tid, text: "完成后顺便核对阿里云节点" },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body).toMatchObject({ threadId: tid, dispatched: "queued", queuePhase: "waiting" });
    expect(request).toHaveBeenCalledWith("thread.queue.add", expect.objectContaining({ threadId: tid, text: "完成后顺便核对阿里云节点" }));
    await client.close();
    await server.close();
  });

  it("registers async mailbox callback watch on create/send and handles workbench_report_done", async () => {
    const botId = randomUUID();
    const workerId = randomUUID();
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "worker.create") {
        return { threadId: workerId, projectId: payload?.projectId, projectName: "示例桌面项目", task: { managed: false } };
      }
      if (action === "office.dispatch.watch") return { watching: true };
      if (action === "thread.send") return { turnId: "turn-2" };
      if (action === "tasks.list") return { tasks: [{ id: workerId, status: "completed", managed: false }] };
      if (action === "office.dispatch.report") return { accepted: true, coalesced: true, botThreadId: botId };
      throw Error(`unexpected ${action}`);
    });

    const createdRes = await client.callTool({
      name: "workbench_create_thread",
      arguments: {
        projectId: "proj-1",
        initialMessage: "运行端到端巡检",
        notifyBotThreadId: botId,
        taskLabel: "端到端巡检",
      },
    });
    expect(JSON.parse((createdRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      threadId: workerId,
      notifyRegistered: true,
      sent: true,
    });
    expect(request).toHaveBeenCalledWith("office.dispatch.watch", {
      workerThreadId: workerId,
      botThreadId: botId,
      taskLabel: "端到端巡检",
    });

    const sentRes = await client.callTool({
      name: "workbench_send_thread",
      arguments: {
        threadId: workerId,
        text: "补充验证",
        notifyBotThreadId: botId,
        taskLabel: "补充验证",
      },
    });
    expect(JSON.parse((sentRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      threadId: workerId,
      notifyRegistered: true,
    });

    const reportRes = await client.callTool({
      name: "workbench_report_done",
      arguments: {
        threadId: workerId,
        summary: "已完成巡检。结论全部正常。无遗留。",
        status: "completed",
      },
    });
    expect(JSON.parse((reportRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      accepted: true,
      botThreadId: botId,
    });

    const invalidSelfReport = await client.callTool({
      name: "workbench_report_done",
      arguments: {
        threadId: workerId,
        summary: "自环测试",
        notifyBotThreadId: workerId,
      },
    });
    expect(invalidSelfReport.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("auto-detects BOT threadId from env or verified workspace files, returns anti-polling nextAction, and rejects symlinks/regular repos", async () => {
    const botId = `bot-${randomUUID()}`;
    const botThreadId = randomUUID();
    const envThreadId = randomUUID();
    const workerId = randomUUID();

    const botDir = await mkdtemp(path.join(tmpdir(), "mcp-bot-dir-"));
    const regularDir = await mkdtemp(path.join(tmpdir(), "mcp-regular-dir-"));
    const symlinkDir = await mkdtemp(path.join(tmpdir(), "mcp-symlink-dir-"));
    tempDirs.push(botDir, regularDir, symlinkDir);

    await writeFile(path.join(botDir, "SOUL.md"), "# BOT", "utf8");
    await writeFile(path.join(botDir, "profile.json"), JSON.stringify({ id: botId, threadId: botThreadId }), "utf8");
    await writeFile(path.join(regularDir, "README.md"), "# Regular Repo", "utf8");
    await writeFile(path.join(symlinkDir, "SOUL.md"), "# Decoy", "utf8");
    await symlink(path.join(botDir, "profile.json"), path.join(symlinkDir, "profile.json"));

    expect(detectBotThreadId(botDir, {})).toBe(botThreadId);
    expect(detectBotThreadId(botDir, { TASK_DECK_BOT_THREAD_ID: envThreadId })).toBe(envThreadId);
    expect(detectBotThreadId(regularDir, {})).toBeUndefined();
    expect(detectBotThreadId(symlinkDir, {})).toBeUndefined();

    const { client, server, request } = await connectFixture(async action => {
      if (action === "office.dispatch.watch") return { watching: true };
      if (action === "tasks.list") return { tasks: [{ id: workerId, status: "completed", managed: false }] };
      if (action === "thread.send") return { turnId: "turn-auto-1" };
      throw Error(`unexpected ${action}`);
    }, { cwd: botDir, env: {} });

    const res = await client.callTool({
      name: "workbench_send_thread",
      arguments: {
        threadId: workerId,
        text: "修复 P0 问题并实测",
      },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body).toMatchObject({
      threadId: workerId,
      dispatched: "sent",
      notifyRegistered: true,
      autoDetectedBotThreadId: true,
      fireAndReturn: true,
    });
    expect(String(body.nextAction)).toContain("schedule");
    expect(String(body.nextAction)).toContain("[工作台异步回信]");
    expect(request).toHaveBeenCalledWith("office.dispatch.watch", {
      workerThreadId: workerId,
      botThreadId,
    });

    await client.close();
    await server.close();
  });

  it("queues initialMessage cleanly when creating a managed thread while the single local slot is busy", async () => {
    const botThreadId = randomUUID();
    const workerId = randomUUID();
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "worker.create") {
        return { threadId: workerId, projectId: payload?.projectId, projectName: "示例桌面项目", modelId: payload?.modelId, task: { managed: true } };
      }
      if (action === "office.dispatch.watch") return { watching: true };
      if (action === "thread.send") {
        throw Error("工作台已有回合执行中；请排队等待或完成后发送，不支持当轮追加。");
      }
      if (action === "thread.queue.add") {
        return { phase: "waiting", entries: [{ id: payload?.entryId }] };
      }
      throw Error(`unexpected ${action}`);
    }, { cwd: tmpdir(), env: { TASK_DECK_BOT_THREAD_ID: botThreadId } });

    const res = await client.callTool({
      name: "workbench_create_thread",
      arguments: {
        projectId: "proj-1",
        modelId: "antigravity:gemini-4-neon",
        initialMessage: "独立盲审 P0 安全隐患",
      },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body).toMatchObject({
      threadId: workerId,
      sent: true,
      dispatched: "queued",
      queuePhase: "waiting",
      notifyRegistered: true,
      autoDetectedBotThreadId: true,
      fireAndReturn: true,
    });
    expect(request).toHaveBeenCalledWith("thread.queue.add", expect.objectContaining({
      threadId: workerId,
      text: "独立盲审 P0 安全隐患",
    }));

    await client.close();
    await server.close();
  });

  it("queues follow-up instructions when workbench_send_thread hits single-slot busy on a managed thread", async () => {
    const botThreadId = randomUUID();
    const workerId = randomUUID();
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "office.dispatch.watch") return { watching: true };
      if (action === "tasks.list") return { tasks: [{ id: workerId, status: "completed", managed: true }] };
      if (action === "thread.send") {
        throw Error("工作台已有回合执行中；请排队等待或完成后发送，不支持当轮追加。");
      }
      if (action === "thread.queue.add") {
        return { phase: "waiting", entries: [{ id: payload?.entryId }] };
      }
      throw Error(`unexpected ${action}`);
    }, { cwd: tmpdir(), env: { TASK_DECK_BOT_THREAD_ID: botThreadId } });

    const res = await client.callTool({
      name: "workbench_send_thread",
      arguments: {
        threadId: workerId,
        text: "请接续复测边界用例",
      },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body).toMatchObject({
      threadId: workerId,
      dispatched: "queued",
      queuePhase: "waiting",
      queuedCount: 1,
      notifyRegistered: true,
      autoDetectedBotThreadId: true,
      fireAndReturn: true,
    });
    expect(String(body.nextAction)).toContain("schedule");
    expect(request).toHaveBeenCalledWith("thread.queue.add", expect.objectContaining({
      threadId: workerId,
      text: "请接续复测边界用例",
    }));

    await client.close();
    await server.close();
  });

  it("supports workbench_task_create, workbench_task_list, workbench_task_update, workbench_task_comment and taskId propagation on dispatch", async () => {
    const botThreadId = randomUUID();
    const workerId = randomUUID();
    const taskId = `item-${randomUUID()}`;
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "taskItems.create") {
        return {
          deduplicated: false,
          item: { id: taskId, seq: 9, title: payload?.title, status: payload?.status ?? "in_progress" },
        };
      }
      if (action === "taskItems.list") {
        return { items: [{ id: taskId, seq: 9, title: "重构导出模块", status: "in_progress" }], serverTime: Date.now() };
      }
      if (action === "taskItems.update") {
        return { item: { id: taskId, seq: 9, title: "重构导出模块", status: payload?.status ?? "needs_you", summary: payload?.summary ?? "" } };
      }
      if (action === "taskItems.comment") {
        return { item: { id: taskId, seq: 9, status: "needs_you", updatedAt: 1_700_000_000_000 } };
      }
      if (action === "worker.create") {
        return { threadId: workerId, projectId: payload?.projectId, projectName: "导出服务", task: { managed: false } };
      }
      if (action === "office.dispatch.watch") {
        return { watching: true, taskId, taskSeq: 9, taskTitle: "重构导出模块", taskCreated: false };
      }
      if (action === "thread.send") return { turnId: "turn-9" };
      if (action === "office.dispatch.report") return { accepted: true, coalesced: true, botThreadId, taskId, taskSeq: 9 };
      throw Error(`unexpected ${action}`);
    }, { cwd: tmpdir(), env: { TASK_DECK_BOT_THREAD_ID: botThreadId } });

    const created = await client.callTool({
      name: "workbench_task_create",
      arguments: {
        title: "重构导出模块",
        doneMeans: "导出耗时 < 2s",
        needsYouQuestion: "是否保留旧接口两周过渡期？",
        needsYouBusinessImpact: "财务和运营团队无需当天切换脚本。",
        needsYouRisk: "两周内需同时维护新旧两套路由。",
        needsYouRollback: "下线旧路由开关即可立刻停用。",
        needsYouOptions: [{ label: "保留两周" }, { label: "直接切换" }],
      },
    });
    expect(JSON.parse((created.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      taskId,
      seq: 9,
      title: "重构导出模块",
    });
    expect(request).toHaveBeenCalledWith("taskItems.create", expect.objectContaining({
      title: "重构导出模块",
      status: "needs_you",
      botThreadId,
      source: "bot_tool",
      needsYou: expect.objectContaining({
        question: "是否保留旧接口两周过渡期？",
        businessImpact: "财务和运营团队无需当天切换脚本。",
        risk: "两周内需同时维护新旧两套路由。",
        rollback: "下线旧路由开关即可立刻停用。",
      }),
    }));

    const listed = await client.callTool({
      name: "workbench_task_list",
      arguments: { query: "导出" },
    });
    expect(JSON.parse((listed.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ total: 1 });
    expect(request).toHaveBeenCalledWith("taskItems.list", expect.objectContaining({ botThreadId, query: "导出" }));

    const dispatched = await client.callTool({
      name: "workbench_create_thread",
      arguments: { projectId: "proj-export", initialMessage: "开始优化导出", taskId },
    });
    expect(JSON.parse((dispatched.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      threadId: workerId,
      taskId,
      taskSeq: 9,
      taskCreated: false,
    });
    expect(request).toHaveBeenCalledWith("office.dispatch.watch", expect.objectContaining({
      workerThreadId: workerId,
      botThreadId,
      taskId,
    }));

    const updated = await client.callTool({
      name: "workbench_task_update",
      arguments: {
        taskId,
        status: "needs_you",
        needsYouQuestion: "是否同步兼容旧版 CSV 表头？",
        needsYouBusinessImpact: "老客户导出的报表可直接沿用现有 Excel 模板，无需重新配置。",
        needsYouRisk: "表头列数会多 2 列，新接入方需忽略冗余列。",
        needsYouRollback: "关闭兼容开关并重启导出服务，1 分钟内恢复精简表头。",
        needsYouOptions: [{ label: "兼容旧表头" }, { label: "仅保留新表头" }],
      },
    });
    expect(JSON.parse((updated.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      taskId,
      status: "needs_you",
    });
    expect(request).toHaveBeenCalledWith("taskItems.update", expect.objectContaining({
      taskId,
      status: "needs_you",
      needsYou: expect.objectContaining({
        question: "是否同步兼容旧版 CSV 表头？",
        businessImpact: "老客户导出的报表可直接沿用现有 Excel 模板，无需重新配置。",
        risk: "表头列数会多 2 列，新接入方需忽略冗余列。",
        rollback: "关闭兼容开关并重启导出服务，1 分钟内恢复精简表头。",
      }),
    }));

    const commented = await client.callTool({
      name: "workbench_task_comment",
      arguments: { taskId, comment: "已完成压测，等待拍板" },
    });
    expect(JSON.parse((commented.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ taskId, seq: 9 });

    const reported = await client.callTool({
      name: "workbench_report_done",
      arguments: { threadId: workerId, summary: "导出优化已提测。", taskId },
    });
    expect(JSON.parse((reported.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      accepted: true,
      taskId,
      taskSeq: 9,
    });

    await client.close();
    await server.close();
  });

  it("retries office.dispatch.watch once after a transient connection drop", async () => {
    const botThreadId = randomUUID();
    const workerId = randomUUID();
    let watchCalls = 0;
    const { client, server } = await connectFixture(async (action) => {
      if (action === "office.dispatch.watch") {
        watchCalls += 1;
        if (watchCalls === 1) {
          throw new Error("工作台连接中断，请重试。");
        }
        return { watching: true };
      }
      if (action === "tasks.list") return { tasks: [{ id: workerId, status: "completed", managed: false }] };
      if (action === "thread.send") return { turnId: "turn-retry-1" };
      throw Error(`unexpected ${action}`);
    }, { cwd: tmpdir(), env: { TASK_DECK_BOT_THREAD_ID: botThreadId } });

    const res = await client.callTool({
      name: "workbench_send_thread",
      arguments: { threadId: workerId, text: "连接闪断后自动补登记回信" },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(watchCalls).toBe(2);
    expect(body).toMatchObject({
      threadId: workerId,
      dispatched: "sent",
      notifyRegistered: true,
      autoDetectedBotThreadId: true,
    });

    await client.close();
    await server.close();
  });

  it("supports paginated workbench_read_thread without truncation via maxChars, charOffset, messageIndex, and fromEnd", async () => {
    const tid = randomUUID();
    const head = "A".repeat(4_000);
    const middle = "B".repeat(4_000);
    const tail = "\nCommit: 832ad19afc26\n| Metric | Value |\n| --- | --- |\n| P99 | 120ms |\nRollback: git revert 832ad19afc26";
    const longReply = `${head}${middle}${tail}`;

    const { client, server } = await connectFixture(async (action) => {
      if (action === "thread.read") {
        return {
          title: "超长报告对话",
          status: "completed",
          runtimeStatus: "idle",
          messages: [
            { role: "user", text: "请输出完整压测统计表和回退命令", createdAt: 100 },
            { role: "assistant", text: "第一段简短进度说明", createdAt: 110 },
            { role: "assistant", text: longReply, createdAt: 120, executionLabel: "Codex" },
          ],
        };
      }
      throw Error(`unexpected ${action}`);
    });

    // 1. Default call stays backward-compatible with 4000-char default and reports pagination metadata.
    const defaultRes = await client.callTool({ name: "workbench_read_thread", arguments: { threadId: tid } });
    const defaultBody = JSON.parse((defaultRes.content as Array<{ text: string }>)[0]!.text);
    expect(defaultBody.totalMessages).toBe(3);
    expect(defaultBody.maxChars).toBe(4_000);
    expect(defaultBody.hasTruncatedMessages).toBe(true);
    expect(defaultBody.paginationHint).toContain("charOffset=4000");
    expect(defaultBody.recentMessages[2]).toMatchObject({
      index: 2,
      fromEnd: 1,
      totalChars: longReply.length,
      charOffset: 0,
      truncated: true,
      nextCharOffset: 4_000,
      text: head,
    });

    // 2. Paginate with fromEnd=1 & charOffset until truncated=false and reconstruct byte-for-byte identical text.
    let reconstructed = "";
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const pageRes = await client.callTool({
        name: "workbench_read_thread",
        arguments: { threadId: tid, fromEnd: 1, maxChars: 4_000, charOffset: offset },
      });
      const pageBody = JSON.parse((pageRes.content as Array<{ text: string }>)[0]!.text);
      expect(pageBody.recentMessages).toHaveLength(1);
      expect(pageBody.messageIndex).toBe(2);
      expect(pageBody.fromEnd).toBe(1);
      expect(pageBody.totalChars).toBe(longReply.length);
      reconstructed += pageBody.recentMessages[0].text;
      offset = pageBody.nextCharOffset;
      pages += 1;
      if (!pageBody.truncated) expect(offset).toBeNull();
    }
    expect(pages).toBe(3);
    expect(reconstructed).toBe(longReply);
    expect(reconstructed).toContain("Rollback: git revert 832ad19afc26");

    // 3. Direct read by messageIndex with enlarged maxChars retrieves the entire message in one shot.
    const fullRes = await client.callTool({
      name: "workbench_read_thread",
      arguments: { threadId: tid, messageIndex: 2, maxChars: 16_000 },
    });
    const fullBody = JSON.parse((fullRes.content as Array<{ text: string }>)[0]!.text);
    expect(fullBody.truncated).toBe(false);
    expect(fullBody.nextCharOffset).toBeNull();
    expect(fullBody.recentMessages[0].text).toBe(longReply);

    // 4. Reject conflicting or out-of-range selectors cleanly.
    const conflictRes = await client.callTool({
      name: "workbench_read_thread",
      arguments: { threadId: tid, messageIndex: 0, fromEnd: 1 },
    });
    expect(conflictRes.isError).toBe(true);

    const oobRes = await client.callTool({
      name: "workbench_read_thread",
      arguments: { threadId: tid, fromEnd: 9 },
    });
    expect(oobRes.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("propagates structured commits, rollback, artifacts, and blocked/needs_you status in workbench_report_done", async () => {
    const workerId = randomUUID();
    const botId = randomUUID();
    const taskId = `item-${randomUUID()}`;
    const { client, server, request } = await connectFixture(async (action) => {
      if (action === "office.dispatch.report") {
        return { accepted: true, coalesced: true, botThreadId: botId, taskId, taskSeq: 12 };
      }
      throw Error(`unexpected ${action}`);
    });

    const res = await client.callTool({
      name: "workbench_report_done",
      arguments: {
        threadId: workerId,
        summary: "代码和单测已完成，等待老板拍板是否同步升级 Relay。",
        status: "needs_you",
        commits: ["a1b2c3d", "feat/mcp-read-report-schedules"],
        rollback: "git checkout 832ad19 && npm run build",
        artifacts: ["docs/tasks/2026-12-03-mcp-read-report-schedules.md", "https://example.test/report"],
        taskId,
      },
    });
    expect(res.isError).toBeFalsy();
    expect(request).toHaveBeenCalledWith("office.dispatch.report", {
      workerThreadId: workerId,
      summary: "代码和单测已完成，等待老板拍板是否同步升级 Relay。",
      status: "needs_you",
      commits: ["a1b2c3d", "feat/mcp-read-report-schedules"],
      rollback: "git checkout 832ad19 && npm run build",
      artifacts: ["docs/tasks/2026-12-03-mcp-read-report-schedules.md", "https://example.test/report"],
      taskId,
    });

    await client.close();
    await server.close();
  });
  it("exposes read-only workbench_list_schedules and audited pause/resume tools with safety guardrails", async () => {
    const botThreadId = randomUUID();
    const runThreadId = randomUUID();
    const now = Date.UTC(2026, 11, 3, 2, 0, 0);
    const { client, server, request } = await connectFixture(async (action, payload) => {
      if (action === "automations.list") {
        return {
          serverTime: now,
          automations: [
            {
              id: "auto-nightly-1",
              name: "夜间巡检",
              enabled: true,
              running: false,
              machineId: "node-primary",
              machineName: "主控节点",
              projectId: "proj-1",
              projectName: "示例桌面项目",
              modelId: "antigravity:gemini-4-neon-high",
              modelName: "Gemini 4 Neon",
              schedule: { mode: "preset", preset: "daily", time: "03:00" },
              timezone: "Asia/Shanghai",
              sessionMode: "reuse",
              targetThreadId: runThreadId,
              prompt: "检查在线状态",
              createdAt: now - 10_000,
              updatedAt: now - 5_000,
              lastRunAt: now - 3_600_000,
              lastRunStatus: "succeeded",
              lastRunThreadId: runThreadId,
              lastRunError: null,
              nextRunAt: now + 3_600_000,
            },
            {
              id: "auto-paused-2",
              name: "周报汇总",
              enabled: false,
              running: false,
              machineId: "node-worker-a",
              machineName: "工作节点 A",
              projectId: "proj-2",
              projectName: "办公插件",
              modelId: "codex:gpt-6.2-sol",
              schedule: { mode: "cron", cron: "0 18 * * 5" },
              timezone: "Asia/Shanghai",
              sessionMode: "fresh",
              targetThreadId: null,
              prompt: "汇总周报",
              createdAt: now - 20_000,
              updatedAt: now - 10_000,
              lastRunAt: null,
              lastRunStatus: null,
              nextRunAt: null,
            },
          ],
          runs: [
            {
              id: "run-1",
              automationId: "auto-nightly-1",
              machineId: "node-primary",
              threadId: runThreadId,
              trigger: "scheduled",
              status: "succeeded",
              startedAt: now - 3_600_000,
              finishedAt: now - 3_590_000,
              durationMs: 10_000,
              modelId: "antigravity:gemini-4-neon-high",
              summary: "全部节点正常",
            },
          ],
        };
      }
      if (action === "automations.toggle") {
        const enabled = Boolean(payload?.enabled);
        return {
          automation: {
            id: String(payload?.automationId),
            name: "夜间巡检",
            enabled,
            machineId: "node-primary",
            projectId: "proj-1",
            modelId: "antigravity:gemini-4-neon-high",
            schedule: { mode: "preset", preset: "daily", time: "03:00" },
            timezone: "Asia/Shanghai",
            sessionMode: "reuse",
            prompt: "检查在线状态",
            createdAt: now - 10_000,
            updatedAt: now,
            nextRunAt: enabled ? now + 3_600_000 : null,
          },
          previousEnabled: !enabled,
          changed: true,
          audit: {
            actor: payload?.actor,
            botThreadId: payload?.botThreadId,
            scheduleId: payload?.automationId,
            reason: payload?.reason,
            previousEnabled: !enabled,
            nextEnabled: enabled,
            changed: true,
            at: now,
          },
        };
      }
      throw Error(`unexpected ${action}`);
    }, { cwd: tmpdir(), env: { TASK_DECK_BOT_THREAD_ID: botThreadId } });

    // Verify tool descriptions include explicit safety guardrails.
    const tools = await client.listTools();
    const pauseTool = tools.tools.find((t) => t.name === "workbench_pause_schedule");
    const resumeTool = tools.tools.find((t) => t.name === "workbench_resume_schedule");
    expect(pauseTool?.description).toContain("ONLY call this tool when the owner explicitly asks");
    expect(resumeTool?.description).toContain("ONLY call this tool when the owner explicitly asks");

    // List all schedules and filter by enabled/machineId/query.
    const allRes = await client.callTool({ name: "workbench_list_schedules", arguments: {} });
    const allBody = JSON.parse((allRes.content as Array<{ text: string }>)[0]!.text);
    expect(allBody.totalMatched).toBe(2);
    expect(allBody.schedules[0]).toMatchObject({
      id: "auto-nightly-1",
      name: "夜间巡检",
      enabled: true,
      scheduleLabel: "每天 03:00",
      machineId: "node-primary",
      projectName: "示例桌面项目",
      lastRunStatus: "succeeded",
      lastRunSummary: "全部节点正常",
      lastRunThreadUrl: `https://example.test/codex-task-deck/#thread/${runThreadId}`,
    });

    const filteredRes = await client.callTool({
      name: "workbench_list_schedules",
      arguments: { enabled: false, machineId: "node-worker-a", query: "周报" },
    });
    const filteredBody = JSON.parse((filteredRes.content as Array<{ text: string }>)[0]!.text);
    expect(filteredBody.totalMatched).toBe(1);
    expect(filteredBody.schedules[0].id).toBe("auto-paused-2");

    // Pause schedule with required reason and auto-detected BOT threadId.
    const pausedRes = await client.callTool({
      name: "workbench_pause_schedule",
      arguments: { scheduleId: "auto-nightly-1", reason: "老板要求发版维护期间暂停夜间巡检" },
    });
    const pausedBody = JSON.parse((pausedRes.content as Array<{ text: string }>)[0]!.text);
    expect(pausedBody).toMatchObject({
      scheduleId: "auto-nightly-1",
      action: "pause",
      previousEnabled: true,
      enabled: false,
      changed: true,
      nextRunAt: null,
      triggeredByBotThreadId: botThreadId,
    });
    expect(request).toHaveBeenCalledWith("automations.toggle", {
      automationId: "auto-nightly-1",
      enabled: false,
      reason: "老板要求发版维护期间暂停夜间巡检",
      actor: "bot",
      botThreadId,
    });

    // Resume schedule with required reason.
    const resumedRes = await client.callTool({
      name: "workbench_resume_schedule",
      arguments: { scheduleId: "auto-nightly-1", reason: "老板确认维护完成，恢复夜间巡检" },
    });
    const resumedBody = JSON.parse((resumedRes.content as Array<{ text: string }>)[0]!.text);
    expect(resumedBody).toMatchObject({
      scheduleId: "auto-nightly-1",
      action: "resume",
      previousEnabled: false,
      enabled: true,
      changed: true,
      triggeredByBotThreadId: botThreadId,
    });
    expect(resumedBody.nextRunAt).toBeTruthy();

    // Blank reason is rejected.
    const blankReason = await client.callTool({
      name: "workbench_pause_schedule",
      arguments: { scheduleId: "auto-nightly-1", reason: "   " },
    });
    expect(blankReason.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("exposes L1 workbench_search_code and workbench_read_project_file with handle, explicit path, pagination, and path guards", async () => {
    const handleId = `mac-two:${randomUUID()}`;
    const { client, server, request } = await connectFixture(async (action, payload, machineId) => {
      if (action === "context.search") {
        return {
          results: [{
            id: handleId,
            handle: handleId,
            machineId: "mac-two",
            machineName: "工作节点 A",
            projectId: "proj-beta",
            projectName: "beta-service",
            relPath: "src/server.ts",
            branch: "main",
            commitSha: "abcdef1234567890",
            dirty: false,
            snippet: "export function startServer()",
            updatedAt: "2026-12-03T10:00:00.000Z",
          }],
          partial: true,
          offlineMachines: [{ machineId: "mac-three", machineName: "备用 Mac", reason: "电脑当前离线。" }],
          partialMachines: [],
          failures: [],
          fetchedAt: 1_733_220_000_000,
        };
      }
      if (action === "context.read") {
        if (payload?.resultId === handleId) {
          return {
            id: handleId,
            handle: handleId,
            machineId: "mac-two",
            machineName: "工作节点 A",
            projectId: "proj-beta",
            projectName: "beta-service",
            relPath: "src/server.ts",
            branch: "main",
            commitSha: "abcdef1234567890",
            dirty: false,
            offset: 0,
            totalChars: 500,
            truncated: true,
            nextOffset: 200,
            retrievedAt: 1_733_220_001_000,
            text: "x".repeat(200),
          };
        }
        return {
          id: `mac-one:${randomUUID()}`,
          machineId: machineId ?? "mac-one",
          machineName: "家里 Mac",
          projectId: "proj-alpha",
          projectName: String(payload?.project ?? ""),
          relPath: String(payload?.relPath ?? ""),
          branch: "dev",
          commitSha: "0123456789abcdef",
          dirty: true,
          offset: payload?.offset ?? 0,
          totalChars: 24,
          truncated: false,
          nextOffset: null,
          retrievedAt: 1_733_220_002_000,
          text: "export const ok = true;\n",
        };
      }
      throw Error(`unexpected ${action}`);
    });

    const searchRes = await client.callTool({
      name: "workbench_search_code",
      arguments: { query: "startServer", project: "beta-service", limit: 5 },
    });
    const searchBody = JSON.parse((searchRes.content as Array<{ text: string }>)[0]!.text);
    expect(request).toHaveBeenCalledWith("context.search", { query: "startServer", project: "beta-service", limit: 5 }, undefined);
    expect(searchBody.partial).toBe(true);
    expect(searchBody.offlineMachines).toHaveLength(1);
    expect(searchBody.hits[0]).toMatchObject({
      handle: handleId,
      machineName: "工作节点 A",
      projectName: "beta-service",
      relPath: "src/server.ts",
      branch: "main",
      commitSha: "abcdef1234567890",
      dirty: false,
    });

    const readByHandle = await client.callTool({
      name: "workbench_read_project_file",
      arguments: { handle: handleId, offset: 0, maxChars: 200 },
    });
    const handleBody = JSON.parse((readByHandle.content as Array<{ text: string }>)[0]!.text);
    expect(request).toHaveBeenCalledWith("context.read", { resultId: handleId, offset: 0, maxChars: 200 }, undefined);
    expect(handleBody).toMatchObject({
      truncated: true,
      nextOffset: 200,
      totalChars: 500,
      branch: "main",
    });
    expect(handleBody.paginationHint).toContain("offset=200");

    const readExplicit = await client.callTool({
      name: "workbench_read_project_file",
      arguments: { machineId: "mac-one", project: "alpha-app", relPath: "src/index.ts" },
    });
    const explicitBody = JSON.parse((readExplicit.content as Array<{ text: string }>)[0]!.text);
    expect(request).toHaveBeenCalledWith(
      "context.read",
      { project: "alpha-app", relPath: "src/index.ts", offset: 0, maxChars: 12_000 },
      "mac-one",
    );
    expect(explicitBody).toMatchObject({
      machineId: "mac-one",
      projectName: "alpha-app",
      relPath: "src/index.ts",
      dirty: true,
    });

    const missingArgs = await client.callTool({
      name: "workbench_read_project_file",
      arguments: { machineId: "mac-one" },
    });
    expect(missingArgs.isError).toBe(true);

    const badTraversal = await client.callTool({
      name: "workbench_read_project_file",
      arguments: { machineId: "mac-one", project: "alpha-app", relPath: "../.env" },
    });
    expect(badTraversal.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("excludes memory write tools by default and enables them only with TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES=1", async () => {
    const defaultFx = await connectFixture(async () => ({}));
    const defaultTools = (await defaultFx.client.listTools()).tools.map(t => t.name);
    expect(defaultTools).toContain("workbench_list_threads");
    expect(defaultTools).toContain("workbench_memory_query");
    expect(defaultTools).toContain("workbench_memory_export");
    expect(defaultTools).not.toContain("workbench_memory_remember");
    expect(defaultTools).not.toContain("workbench_memory_correct");
    expect(defaultTools).not.toContain("workbench_memory_revoke");
    expect(defaultTools).not.toContain("workbench_memory_checkpoint");
    await defaultFx.client.close();
    await defaultFx.server.close();

    const optInFx = await connectFixture(async () => ({}), { env: { TASK_DECK_DISPATCH_ENABLE_MEMORY_WRITES: "1" } });
    const optInTools = (await optInFx.client.listTools()).tools.map(t => t.name);
    expect(optInTools).toContain("workbench_memory_remember");
    expect(optInTools).toContain("workbench_memory_correct");
    expect(optInTools).toContain("workbench_memory_revoke");
    expect(optInTools).toContain("workbench_memory_checkpoint");
    await optInFx.client.close();
    await optInFx.server.close();
  });
});
