import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebAgentBrowserDriver } from "../src/remote/web-agent-gateway.js";
import { WebAgentSessionLedger } from "../src/remote/web-agent-ledger.js";
import { runWorkbenchCli } from "../src/remote/workbench-cli.js";

const bot = randomUUID();
const geminiUrl = "https://gemini.google.com/app/session451";
const geminiUrl2 = "https://gemini.google.com/app/session452";
const dotUrl = "https://chatgpt.com/dots/fixture~123";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), "web-agent-ledger-452-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function fixture() {
  const driver = {
    dispatchGemini: vi.fn(async (p) => ({ ok: true, sent: true, spaceId: 21, url: p.url && p.url !== "https://gemini.google.com/app" ? p.url : geminiUrl })),
    dispatchDot: vi.fn(async () => ({ ok: true, sent: true, spaceId: 22, url: dotUrl })),
    inspectSpace: vi.fn(async () => ({ ok: true, state: "idle_or_done" })),
    closeSpace: vi.fn(async () => ({ ok: true, closed: true })),
    listSpaces: vi.fn(async () => ({ ok: true, spaces: [] })),
  } satisfies WebAgentBrowserDriver;
  const request = vi.fn(async () => ({ watching: true, taskSeq: 451 }));
  const close = vi.fn();
  const createConnection = vi.fn(() => ({ request, close, publicBaseUrl: () => "" }));
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorkbenchCli([...argv, "--json"], {
      cwd: dir,
      stateDir: dir,
      env: {},
      webAgentDriver: driver,
      createConnection,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    return { code, data: out.length ? JSON.parse(out[0]!) : { error: err[0] } };
  };
  return { driver, cli, request, ledger: new WebAgentSessionLedger(dir) };
}

describe("#452 web-agent local session ledger", () => {
  it("records new dispatches with 0700/0600 permissions without storing prompt text and resumes by id, #seq, label, or title", async () => {
    const f = fixture();
    const taskId = "item-" + randomUUID();
    const secretPrompt = "DO_NOT_STORE_THIS_PROMPT_TEXT";
    const first = await f.cli(
      "web-agent", "dispatch", "--target", "gemini", "--mode", "task", "--model", "carbon",
      "--workspace", "main", "--prompt", secretPrompt,
      "--session-label", "perf-audit", "--session-title", "流畅度深度审计",
      "--watch-file", join(dir, "done.json"), "--bot", bot, "--task", taskId, "--title", "审计回执",
    );
    expect(first).toMatchObject({ code: 0, data: { ok: true, sent: true, sessionId: "wa-1", ledgerSaved: true } });

    const dirStat = await lstat(f.ledger.directory);
    const fileStat = await lstat(f.ledger.file);
    expect(dirStat.mode & 0o077).toBe(0);
    expect(fileStat.mode & 0o077).toBe(0);

    const listed = await f.cli("web-agent", "sessions", "--target", "gemini", "--query", "流畅度");
    expect(listed.code).toBe(0);
    expect(listed.data.sessions).toHaveLength(1);
    expect(JSON.stringify(listed.data)).not.toContain(secretPrompt);

    // Resume via #seq, label, internal id, and title without repeating --target or re-attaching @Workspace.
    const drySeq = await f.cli("web-agent", "dispatch", "--resume", "#451", "--prompt", "follow up", "--dry-run");
    expect(drySeq).toMatchObject({ code: 0, data: { ok: true, dryRun: true, target: "gemini", resumedFrom: { id: "wa-1", taskSeq: 451, url: geminiUrl } } });

    const follow = await f.cli("web-agent-dispatch", "--resume-title", "流畅度", "--prompt", "continue please");
    expect(follow).toMatchObject({ code: 0, data: { ok: true, sent: true, sessionId: "wa-1", ledgerSaved: true } });
    expect(f.driver.dispatchGemini).toHaveBeenLastCalledWith(expect.objectContaining({
      target: "gemini",
      url: geminiUrl,
      mode: "task",
      model: "carbon",
      workspace: "none",
    }));

    const byLabel = await f.cli("web-agent", "dispatch", "--resume", "perf-audit", "--prompt", "via label", "--dry-run");
    expect(byLabel.data.resumedFrom.id).toBe("wa-1");

    const byId = await f.cli("web-agent", "dispatch", "--resume", "wa-1", "--prompt", "via id", "--dry-run");
    expect(byId.data.resumedFrom.id).toBe("wa-1");
  });

  it("rejects conflicting flags, missing sessions, ambiguous titles, and symlinked ledger files before sending", async () => {
    const f = fixture();
    await f.ledger.record({ target: "gemini", url: geminiUrl, title: "代码审计 Alpha", taskSeq: 100 });
    await f.ledger.record({ target: "gemini", url: geminiUrl2, title: "代码审计 Beta", taskSeq: 100 });

    expect((await f.cli("web-agent", "dispatch", "--resume", "wa-1", "--url", geminiUrl, "--prompt", "x")).code).toBe(1);
    expect((await f.cli("web-agent", "dispatch", "--resume", "wa-1", "--resume-title", "Alpha", "--prompt", "x")).code).toBe(1);
    expect((await f.cli("web-agent", "dispatch", "--resume", "#999", "--prompt", "x")).code).toBe(1);
    expect((await f.cli("web-agent", "dispatch", "--resume", "#100", "--prompt", "x")).code).toBe(1);
    expect((await f.cli("web-agent", "dispatch", "--resume-title", "代码审计", "--prompt", "x")).code).toBe(1);
    expect(f.driver.dispatchGemini).not.toHaveBeenCalled();

    const exact = await f.cli("web-agent", "dispatch", "--resume-title", "代码审计 Beta", "--prompt", "x", "--dry-run");
    expect(exact).toMatchObject({ code: 0, data: { resumedFrom: { id: "wa-2", url: geminiUrl2 } } });

    // Symlinked ledger file must fail closed.
    const symlinkDir = await mkdtemp(join(await realpath(tmpdir()), "web-agent-sym-"));
    try {
      const store = new WebAgentSessionLedger(symlinkDir);
      await symlink(f.ledger.file, store.directory);
      await expect(store.list()).rejects.toThrow(/符号链接/);
    } finally {
      await rm(symlinkDir, { recursive: true, force: true });
    }
  });

  it("never reports failure to send when ledger persistence fails post-send", async () => {
    const f = fixture();
    vi.spyOn(WebAgentSessionLedger.prototype, "record").mockRejectedValueOnce(new Error("disk full"));
    const r = await f.cli("web-agent", "dispatch", "--target", "dot", "--url", dotUrl, "--prompt", "hello");
    expect(r).toMatchObject({ code: 0, data: { ok: true, sent: true, ledgerSaved: false } });
    expect(f.driver.dispatchDot).toHaveBeenCalledTimes(1);
  });

  it("strips multiple control characters in session metadata and handles trailing Gemini connector chip text", async () => {
    const f = fixture();
    const saved = await f.ledger.record({
      target: "gemini",
      url: geminiUrl,
      label: "lab\u0007el\u001bname",
      title: "标\u0000题\u001f清理",
    });
    expect(saved.label).toBe("lab el name");
    expect(saved.title).toBe("标 题 清理");

    const { buildEgoScript } = await import("../src/remote/web-agent-gateway.js");
    const script = buildEgoScript({ action: "dispatch", target: "gemini", connector: "Primary Workspace" }, "__M__:");
    expect(script).toContain("const endLine=tail.slice(sep+1).trim()");
    expect(script).toContain("if(endLine===name || endLine===\"@\"+name)");
    expect(script).toContain("outsideSidebar");
  });
});
