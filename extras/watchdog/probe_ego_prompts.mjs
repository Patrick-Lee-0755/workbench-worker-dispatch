// Zero-token read-only EGO browser probe for active Dot/Gemini task spaces.
// Reads ONLY task spaces whose name matches /^task\d+/i (never touches user personal spaces).
// Always keeps every existing tab when finishing so no tab is ever closed.

const activeSeqs = new Set(
  __WATCHDOG_ACTIVE_SEQS__
    .map((x) => String(x).trim())
    .filter(Boolean),
);

const spaces = await listTaskSpaces();
const findings = [];

for (const s of spaces) {
  const name = String(s.name || "");
  const m = /^task(\d+)/i.exec(name);
  if (!m) continue;
  const seq = m[1];
  if (activeSeqs.size > 0 && !activeSeqs.has(seq)) continue;
  // Never interrupt a space currently being actively operated by an agent script.
  if (s.ownership === "agent") continue;

  let t = null;
  const keepLabels = [];
  try {
    t = s.ownership === "user" ? await claimTaskSpace(s.id) : await taskSpace(s.id);
    const existingPages = await t.pages();
    for (const p of existingPages) {
      if (p?.label) keepLabels.push(p.label);
    }
    const tabs = await t.tabs();
    for (const tab of tabs) {
      let page = null;
      if (tab.label) {
        page = t.page(tab.label);
        if (!keepLabels.includes(tab.label)) keepLabels.push(tab.label);
      } else if (tab.page) {
        page = await t.adopt(tab.page);
        if (page?.label && !keepLabels.includes(page.label)) keepLabels.push(page.label);
      }
      if (!page) continue;

      const url = await page.url().catch(() => "");
      if (!/(chatgpt\.com\/dots|gemini\.google\.com\/app)/i.test(url)) continue;

      const info = await page.evaluate(() => {
        const text = (document.body?.innerText || "").replace(/\r/g, "");
        const tail = text.slice(-900);
        const isDot = location.hostname.includes("chatgpt.com");
        const isGemini = location.hostname.includes("gemini.google.com");

        const visibleBtns = Array.from(document.querySelectorAll("button, div[role='button']"))
          .filter((el) => el.offsetParent !== null && el.getBoundingClientRect().width > 24 && el.getBoundingClientRect().height > 16)
          .map((el) => (el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim())
          .filter(Boolean);

        const isBusy = visibleBtns.some((b) => /停止回答|停止生成|Stop generating|Stop response/i.test(b))
          || /正在输入|Thinking|正在思考|PP 正在输入/i.test(tail.slice(-120));

        // 1. Dot structured option prompt / confirmation request
        const dotOptions = isDot
          ? visibleBtns.filter((b) =>
              /(允许|保持原文件|保持.+不动|不改.+测试|确认|继续|覆盖|修改这|跳过|取消)/.test(b)
              && !/发送|复制|新建|新聊天|展开|收起|回复|滚动/.test(b)
              && b.length <= 48
            ).slice(-4)
          : [];
        const dotNeedsConfirm = isDot && !isBusy && (
          dotOptions.length >= 1
          || /等你确认|等您确认|请确认|可以只在.+吗|是否允许|你可以直接回复|在白名单外/.test(tail.slice(-420))
        );

        // 2. Gemini tool/permission approval or quota/error banner
        const geminiApprovalBtns = isGemini
          ? visibleBtns.filter((b) => /^(允许|批准|允许一次|始终允许|Allow|Approve|Continue|继续|Confirm)$/i.test(b)).slice(0, 6)
          : [];
        const geminiQuotaError = isGemini && !isBusy && /(额度|quota|limit reached|无法完成|出了点问题|Something went wrong|请重试)/i.test(tail.slice(-360));
        const geminiDoneNoFile = isGemini && !isBusy && /(verdict|PASS|BLOCK|验收结论|review1-|review2-)/i.test(tail);

        return {
          site: isDot ? "dot" : isGemini ? "gemini" : "other",
          isBusy,
          dotNeedsConfirm,
          dotOptions,
          geminiApprovalBtns,
          geminiQuotaError,
          geminiDoneNoFile,
          snippet: tail.slice(-260).replace(/\s+/g, " ").trim(),
        };
      }).catch(() => null);

      if (!info) continue;

      if (info.dotNeedsConfirm) {
        findings.push({
          spaceId: s.id,
          seq,
          site: "dot",
          kind: "dot_confirm",
          options: info.dotOptions,
          snippet: info.snippet,
        });
      } else if (info.geminiApprovalBtns.length > 0) {
        findings.push({
          spaceId: s.id,
          seq,
          site: "gemini",
          kind: "gemini_approval",
          options: info.geminiApprovalBtns,
          snippet: info.snippet,
        });
      } else if (info.geminiQuotaError) {
        findings.push({
          spaceId: s.id,
          seq,
          site: "gemini",
          kind: "gemini_error",
          options: [],
          snippet: info.snippet,
        });
      } else if (info.geminiDoneNoFile) {
        findings.push({
          spaceId: s.id,
          seq,
          site: "gemini",
          kind: "gemini_done_no_file",
          options: [],
          snippet: info.snippet,
        });
      }
    }
  } catch (err) {
    // Fail-safe per space; never crash whole probe
  } finally {
    if (t) {
      try {
        await t.finish({ keep: keepLabels });
      } catch {
        /* ignore */
      }
    }
  }
}

console.log("PROBE_JSON=" + JSON.stringify({ ok: true, findings }));
