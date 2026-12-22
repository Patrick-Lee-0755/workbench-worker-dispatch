/**
 * Shared NO_REPLY quiet-valve parser and streaming anti-flash utilities.
 * Must stay dependency-free of Node.js built-ins so browser bundles can import it.
 */

export const BOT_QUIET_MARKER = "NO_REPLY";
export const BOT_MAIL_NOTICE_PREFIX = "[工作台异步回信]";

export type MailNoticeStatus = "completed" | "failed" | "interrupted";

export interface ParsedMailNoticeItem {
  status: MailNoticeStatus;
  badge: string;
  title: string;
  threadId?: string;
  summary: string;
}

export interface ParsedMailNotice {
  items: ParsedMailNoticeItem[];
  fallbackLines: string[];
}

const LEADING_WRAPPER_RE = /^[`*_]+/u;
const TRAILING_PUNCT_RE = /[`*_.,!?。！？:;]+$/u;
const TRAILING_TOKEN_RE = /^([\s\S]*?)(\S+)(\s*)$/u;
const MAIL_ITEM_HEAD_RE = /^\d+\.\s*\[(已完成|失败|已中止)\]\s*(.+)$/u;
const MAIL_SUMMARY_PREFIX_RE = /^\s*摘要[：:]\s*/u;
const MAIL_FOOTER_HINT_RE = /^注[：:]\s*以上为工作台后台回信/u;
const MAIL_TRAILING_ID_RE = /\s*\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_:-]{16,})\)$/iu;
const MAIL_BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isMailNoticeText(text: string): boolean {
  return text.trimStart().startsWith(BOT_MAIL_NOTICE_PREFIX);
}

/**
 * Parse a Relay-formatted `[工作台异步回信]` system notice into structured items for clean,
 * uniform UI presentation without mutating the underlying prompt text stored for the model.
 */
export function parseMailNotice(text: string): ParsedMailNotice {
  const rawLines = text.replace(/\r\n?/gu, "\n").split("\n");
  const contentLines: string[] = [];
  let prefixHandled = false;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!prefixHandled) {
      if (!trimmed) continue;
      prefixHandled = true;
      if (trimmed === BOT_MAIL_NOTICE_PREFIX) continue;
      if (trimmed.startsWith(BOT_MAIL_NOTICE_PREFIX)) {
        const rest = trimmed.slice(BOT_MAIL_NOTICE_PREFIX.length).trim();
        if (rest) contentLines.push(rest);
        continue;
      }
    }
    if (MAIL_FOOTER_HINT_RE.test(trimmed)) continue;
    contentLines.push(rawLine);
  }

  const items: ParsedMailNoticeItem[] = [];
  const fallbackLines: string[] = [];
  let current: ParsedMailNoticeItem | null = null;

  for (const line of contentLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const head = MAIL_ITEM_HEAD_RE.exec(trimmed);
    if (head) {
      const badge = head[1] ?? "已完成";
      const status: MailNoticeStatus = badge === "失败" ? "failed" : badge === "已中止" ? "interrupted" : "completed";
      const rawTarget = (head[2] ?? "").trim();
      const idMatch = MAIL_TRAILING_ID_RE.exec(rawTarget);
      let title = rawTarget;
      let threadId: string | undefined;
      if (idMatch) {
        const label = rawTarget.slice(0, idMatch.index).trim();
        title = label || "子对话";
        threadId = idMatch[1];
      } else if (MAIL_BARE_UUID_RE.test(rawTarget)) {
        title = "子对话";
        threadId = rawTarget;
      }
      current = {
        status,
        badge,
        title,
        ...(threadId ? { threadId } : {}),
        summary: "",
      };
      items.push(current);
      continue;
    }
    if (current) {
      const part = trimmed.replace(MAIL_SUMMARY_PREFIX_RE, "").trim();
      if (part) {
        current.summary = current.summary ? `${current.summary}\n${part}` : part;
      }
    } else {
      fallbackLines.push(trimmed);
    }
  }

  return { items, fallbackLines };
}

function isInlineBacktickMention(before: string, token: string): boolean {
  if (!token.includes("`")) {
    return false;
  }
  const lastNewline = before.lastIndexOf("\n");
  const sameLineBefore = before.slice(lastNewline + 1);
  return /\S/u.test(sameLineBefore);
}

function unwrapQuietCandidate(token: string): { core: string; stripped: string } {
  const withoutLeading = token.replace(LEADING_WRAPPER_RE, "");
  const core = withoutLeading.replace(TRAILING_PUNCT_RE, "");
  return { core, stripped: withoutLeading };
}

/**
 * Strip a trailing standalone `NO_REPLY` quiet marker (with optional Markdown wrappers
 * or sentence-ending punctuation) while preserving inline code mentions such as
 * ``请使用 `NO_REPLY` 保持静默``.
 */
export function stripQuietMarker(text: string): { text: string; hadMarker: boolean } {
  const match = TRAILING_TOKEN_RE.exec(text);
  if (!match) {
    return { text, hadMarker: false };
  }
  const [, before = "", token = ""] = match;
  if (isInlineBacktickMention(before, token)) {
    return { text, hadMarker: false };
  }
  const { core } = unwrapQuietCandidate(token);
  if (core !== BOT_QUIET_MARKER) {
    return { text, hadMarker: false };
  }
  return {
    text: before.trimEnd(),
    hadMarker: true,
  };
}

/**
 * Hold back an incomplete uppercase trailing token while it still looks like a growing
 * `NO_REPLY` marker so the UI never flashes `N` / `NO_R` / `NO_REPLY` during streaming.
 */
export function withoutGrowingQuietMarker(text: string): { displayText: string; holdingBack: boolean } {
  const match = TRAILING_TOKEN_RE.exec(text);
  if (!match) {
    return { displayText: text, holdingBack: false };
  }
  const [, before = "", token = ""] = match;
  if (isInlineBacktickMention(before, token)) {
    return { displayText: text, holdingBack: false };
  }
  const { core, stripped } = unwrapQuietCandidate(token);
  const candidate = stripped;
  const isCompletedMarker = core === BOT_QUIET_MARKER;
  const isGrowingPrefix =
    candidate.length > 0 &&
    !/[`*_.,!?。！？:;]/u.test(candidate.slice(0, -1)) &&
    BOT_QUIET_MARKER.startsWith(candidate);
  const isGrowingWrappedPrefix =
    core.length > 0 &&
    core === stripped &&
    BOT_QUIET_MARKER.startsWith(core);

  if (isCompletedMarker || isGrowingPrefix || isGrowingWrappedPrefix) {
    return {
      displayText: before.trimEnd(),
      holdingBack: true,
    };
  }
  return { displayText: text, holdingBack: false };
}
