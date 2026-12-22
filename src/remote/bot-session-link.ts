import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isThreadId } from "./protocol.js";

export function readBotSessionLink(directory: string) {
  try {
    const fd = openSync(join(directory, "native-thread.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.mode & 0o077 || info.size > 512 * 1024) return null;
      const link = JSON.parse(readFileSync(fd, "utf8")) as { threadId?: unknown; previousThreadIds?: unknown; sessionTabs?: { threadId: string }[]; originalThreadId?: string };
      const history = link.previousThreadIds ?? [];
      const open = link.sessionTabs?.map(tab => tab.threadId) ?? [link.threadId];
      if (!isThreadId(link.threadId) || !Array.isArray(history) || !history.every(isThreadId) ||
          !open.every(isThreadId) || !open.includes(link.threadId) || (!history.length && !link.sessionTabs)) return null;
      return { threadId: link.threadId, previousThreadIds: history as string[], open,
        original: link.originalThreadId ?? history[0] ?? link.threadId };
    } finally { closeSync(fd); }
  } catch { return null; }
}

export function isFreshBotSession(directory: string, threadId: string): boolean {
  const link = readBotSessionLink(directory);
  return Boolean(link && link.original !== threadId && (link.open.includes(threadId) || link.previousThreadIds.includes(threadId)));
}

export function linkedBotThread(directory: string, runtimeThreadId?: string): string | undefined {
  const link = readBotSessionLink(directory);
  if (!link) return undefined;
  if (runtimeThreadId && (link.open.includes(runtimeThreadId) || link.previousThreadIds.includes(runtimeThreadId))) return runtimeThreadId;
  return link.threadId;
}
