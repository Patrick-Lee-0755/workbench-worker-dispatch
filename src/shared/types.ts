export type TaskTurnStatus =
  | "completed"
  | "inProgress"
  | "failed"
  | "interrupted"
  | "unknown";

export type CompletionSource = "completedAt" | "missing";

export interface TaskCard {
  id: string;
  title: string;
  watchDuty?: boolean;
  projectKey: string;
  projectName: string;
  projectColor: string;
  status: TaskTurnStatus;
  completionSource: CompletionSource;
  lastCompletedAt: number | null;
  updatedAt: number;
  createdAt: number;
  latestTurnId?: string | null;
  latestError?: string | null;
  latestErrorCode?: string | null;
}

export interface TaskDeckStats {
  tasks: number;
  projects: number;
  withCompletedTurn: number;
  withoutCompletedTurn: number;
  running: number;
  failed: number;
  interrupted: number;
  readErrors: number;
}

export interface TaskDeckSnapshot extends Record<string, unknown> {
  generatedAt: number;
  source: "codex-app-server";
  ordering: "running-stable-then-latest-activity-updatedAt-desc";
  tasks: TaskCard[];
  projects: Array<{
    key: string;
    name: string;
    color: string;
    count: number;
  }>;
  stats: TaskDeckStats;
  selectedTaskId?: string | null;
}

export const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ReasoningEffort = typeof reasoningEfforts[number];
export type ModelServiceTier = "priority" | "fast";

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return reasoningEfforts.some(effort => effort === value);
}

export function isModelServiceTier(value: unknown): value is ModelServiceTier {
  return value === "priority" || value === "fast";
}

export interface TaskDeckModelOption {
  id: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: string[];
  serviceTiers?: Array<{ id: ModelServiceTier; name: string; description: string }>;
  isDefault: boolean;
}

export interface TaskDeckProjectOption {
  id: string;
  name: string;
  color: string;
  isSelected: boolean;
}

export interface TaskDeckWorkspaceCatalog extends Record<string, unknown> {
  generatedAt: number;
  models: TaskDeckModelOption[];
  projects: TaskDeckProjectOption[];
  selectedProjectId: string | null;
}

export interface TaskDeckCreatedThread extends Record<string, unknown> {
  threadId: string;
  projectId: string;
  projectName: string;
  modelId: string;
  task: TaskCard;
}
