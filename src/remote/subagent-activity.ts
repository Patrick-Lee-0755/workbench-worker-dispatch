/** Public lifecycle metadata only. Never expose a collaboration prompt/result. */
export interface SubagentActivity {
  agentId: string;
  name: string;
  status: "started" | "interacted" | "interrupted" | "completed" | "errored" | "shutdown" | "unknown";
}
export interface SubagentMessage {
  id: string;
  text: string;
  phase: "commentary";
  subagent: SubagentActivity;
}
export const subagentLabels: Record<SubagentActivity["status"], string> = {
  started: "开始工作", interacted: "有新交互", interrupted: "已中断", completed: "已完成",
  errored: "执行失败", shutdown: "已关闭", unknown: "状态待确认",
};
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function publicName(value: unknown): string {
  // Agent paths are logical /root/task names, not filesystem paths.
  if (typeof value !== "string" || !/^\/root(?:\/[\p{L}\p{N}_ .-]+)+$/u.test(value)) return "子代理";
  return value.split("/").at(-1)!.replaceAll("_", " ").slice(0, 100);
}
export function subagentMessages(item: unknown): SubagentMessage[] {
  if (!record(item) || typeof item.id !== "string") return [];
  if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string" &&
      ["started", "interacted", "interrupted", "completed"].includes(String(item.kind))) {
    const status = item.kind as SubagentActivity["status"];
    const name = publicName(item.agentPath);
    return [{ id: `subagent:${item.id}`, text: `${name} · ${subagentLabels[status]}`, phase: "commentary",
      subagent: { agentId: item.agentThreadId, name, status } }];
  }
  // Tool-call completion is NOT child completion. Only explicit child states
  // establish failure/closure; regular lifecycle events retain native names.
  if (item.type === "collabAgentToolCall" && record(item.agentsStates)) return Object.entries(item.agentsStates).flatMap(([id, state]) => {
    if (!record(state) || !["errored", "shutdown", "notFound"].includes(String(state.status))) return [];
    const status = state.status === "notFound" ? "unknown" : state.status as "errored" | "shutdown";
    return [{ id: `subagent:${item.id}:${id}`, text: `子代理 · ${subagentLabels[status]}`, phase: "commentary" as const,
      subagent: { agentId: id, name: "子代理", status } }];
  });
  return [];
}
