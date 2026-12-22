import { isModelServiceTier, isReasoningEffort, type ModelServiceTier, type ReasoningEffort } from "./types.js";

export const officeProjectId = /^development-[a-z0-9][a-z0-9-]{0,89}$/u;
export const officeRequestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const officeBotId = /^bot-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const officeModelId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/u;
export const OFFICE_NAME_LIMIT = 48;
export const OFFICE_PROJECT_LIMIT = 64;
export const OFFICE_AVATAR_LIMIT = 24_576;
export const officeAvatars = ["", "🧑‍💻", "🦉", "🦊", "🐱", "🐼", "🐶", "🐰", "🐻", "🤖", "🌱", "🚀", "⚡", "🌟"] as const;

export function hashBotId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export type OfficeCharacterKind =
  | "panda"
  | "fox"
  | "cat"
  | "owl"
  | "shiba"
  | "rabbit"
  | "bear"
  | "robot"
  | "sprout"
  | "engineer";

const avatarKindMap: Record<string, OfficeCharacterKind> = {
  "🐼": "panda",
  "🦊": "fox",
  "🐱": "cat",
  "🦉": "owl",
  "🐶": "shiba",
  "🐰": "rabbit",
  "🐻": "bear",
  "🤖": "robot",
  "🌱": "sprout",
};

export function officeAvatarKind(avatar: string): OfficeCharacterKind {
  return avatarKindMap[avatar] ?? "engineer";
}

export function validOfficeAvatar(value: unknown): value is string {
  return typeof value === "string" && (officeAvatars.some(avatar => avatar === value) ||
    value.length <= OFFICE_AVATAR_LIMIT && /^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$/u.test(value));
}

export interface OfficeModelSettings {
  modelId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ModelServiceTier | null;
}

export interface OfficeBoundProject {
  id: string;
  name: string;
  room?: string;
  missing: boolean;
}

export interface OfficeProfile extends OfficeModelSettings {
  id: string;
  name: string;
  avatar: string;
  projectIds: string[];
  boundProjects?: OfficeBoundProject[];
  revision: number;
  threadId?: string;
  previousThreadIds?: string[];
  sessionTabs?: OfficeSessionTab[];
  sessionRevision?: number;
}

export interface OfficeSessionTab {
  threadId: string;
  number: number;
  title?: string;
}

export function officeTabs(profile: Pick<OfficeProfile, "threadId" | "sessionTabs">): OfficeSessionTab[] {
  return profile.sessionTabs ?? (profile.threadId ? [{ threadId: profile.threadId, number: 1 }] : []);
}

export function officeHomeThreadId(profile: Pick<OfficeProfile, "threadId" | "sessionTabs">): string | undefined {
  return officeTabs(profile)[0]?.threadId ?? profile.threadId;
}

export interface OfficeProfileChange extends OfficeModelSettings {
  id: string;
  name: string;
  avatar: string;
  projectIds: string[];
  revision?: number;
}

export function validOfficeProfile(value: Record<string, unknown>): boolean {
  return typeof value.id === "string" && (officeBotId.test(value.id) || officeProjectId.test(value.id)) &&
    typeof value.name === "string" && Boolean(value.name.trim()) && [...value.name.trim()].length <= OFFICE_NAME_LIMIT &&
    !/[\x00-\x1f\x7f]/u.test(value.name) && validOfficeAvatar(value.avatar) &&
    Array.isArray(value.projectIds) && value.projectIds.length <= OFFICE_PROJECT_LIMIT &&
    new Set(value.projectIds).size === value.projectIds.length &&
    value.projectIds.every(id => typeof id === "string" && officeProjectId.test(id)) &&
    (value.modelId == null || (typeof value.modelId === "string" && officeModelId.test(value.modelId))) &&
    (value.reasoningEffort == null || isReasoningEffort(value.reasoningEffort)) &&
    (value.serviceTier == null || isModelServiceTier(value.serviceTier)) &&
    (value.revision === undefined || Number.isSafeInteger(value.revision) && Number(value.revision) >= 0);
}

export const officeFiles = ["SOUL.md", "AGENTS.md", "MEMORY.md", "WORK.md"] as const;
export type OfficeFile = typeof officeFiles[number];
export const OFFICE_INPUT_LIMIT = 6_000;
export const OFFICE_FILE_LIMIT = 4_000;

export interface OfficeProject {
  id: string;
  name: string;
  room: string;
  projectKey: string;
  confirmed: boolean;
  missing?: boolean;
}

export function resolveContactBoundProjects(
  profile: Pick<OfficeProfile, "projectIds" | "boundProjects">,
  catalogProjects: readonly OfficeProject[],
  catalogPartial = false,
): OfficeBoundProject[] {
  if (!Array.isArray(profile.projectIds) || !profile.projectIds.length) return [];
  const boundById = new Map((profile.boundProjects ?? []).map(item => [item.id, item]));
  const liveById = new Map(catalogProjects.map(item => [item.id, item]));
  return profile.projectIds.map(id => {
    const bound = boundById.get(id);
    const live = liveById.get(id);
    const missing = bound ? (bound.missing || Boolean(live?.missing)) : live ? Boolean(live.missing) : !catalogPartial;
    const name = bound?.name || live?.name || id;
    const room = bound?.room || live?.room;
    return { id, name, ...(room ? { room } : {}), missing };
  });
}
export interface OfficeProjectMapEntry {
  projectId: string;
  name: string;
  machineId?: string;
  machineName?: string;
  summaryLines: string[];
  urls?: string[];
  branch?: string;
  commitSha?: string;
  dirty?: boolean;
  missing?: boolean;
  updatedAt: number;
}

export interface OfficeBotCloudDetails {
  soulSummary: string;
  memoryCard: string;
}

export interface BotCloudConclusionItem {
  seq?: number;
  title: string;
  status: string;
  statusLabel: string;
  summary: string;
  projectName?: string;
  updatedAt: number;
}

export interface BotCloudHandoffRecord {
  handoffId: string;
  at: number;
  fromMachineId: string;
  fromMachineName?: string;
  toMachineId: string;
  toMachineName?: string;
  threadId: string;
  note?: string;
}

export interface BotCloudProfile {
  botId: string;
  name: string;
  avatar: string;
  soulSummary: string;
  boundProjectNames: string[];
  memoryCard: string;
  primaryMachineId: string;
  primaryMachineName?: string;
  lastActiveMachineId: string;
  lastActiveMachineName?: string;
  updatedAt: number;
  handoffHistory: BotCloudHandoffRecord[];
  modelId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ModelServiceTier | null;
  lastThreadId?: string;
}

export interface BotHandoffPackage {
  handoffId: string;
  botId: string;
  name: string;
  avatar: string;
  soulSummary: string;
  boundProjectNames: string[];
  memoryCard: string;
  recentConclusions: BotCloudConclusionItem[];
  fromMachineId: string;
  fromMachineName: string;
  toMachineId: string;
  toMachineName: string;
  note?: string;
  modelId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  serviceTier?: ModelServiceTier | null;
  assembledAt: number;
}

export interface BotThreadHandoffInfo {
  handoffId: string;
  fromMachineId: string;
  fromMachineName: string;
  toMachineId: string;
  toMachineName: string;
  at: number;
  note?: string;
  summary: string;
}

export interface OfficeCatalog {
  projects: OfficeProject[];
  partial: boolean;
  offline?: boolean;
  modelSettings?: boolean;
  nativeThreads?: boolean;
  bots?: OfficeProfile[];
  projectMaps?: OfficeProjectMapEntry[];
  botSummaries?: Record<string, string>;
  botCloudDetails?: Record<string, OfficeBotCloudDetails>;
}
export interface OfficeAssignment {
  title: string;
  goal: string;
  acceptance: string;
  projectId?: string;
}
export interface OfficeDispatch {
  selection?: { modelId: string; reasoningEffort: string | null; status: string };
  phase: "creating" | "uncertain" | "accepted";
  threadId?: string;
  turnId?: string;
}
export interface OfficeDraft extends OfficeAssignment {
  id: string;
  dispatch?: OfficeDispatch;
}
export interface OfficeExchange {
  id: string;
  at: number;
  question: string;
  answer: string;
  modelId?: string;
  reasoningEffort?: string;
  serviceTier?: ModelServiceTier;
  assignments: OfficeDraft[];
}
export interface OfficeBot {
  history: OfficeExchange[];
  before: string | null;
  files: Record<"SOUL.md" | "WORK.md", string> & Partial<Record<"AGENTS.md" | "MEMORY.md", string>>;
  revision: number;
}
