export const CONTEXT_ACTIONS = ["context.catalog", "context.search", "context.read"] as const;
export interface ContextSource {
  id: string;
  name: string;
  kind: "inventory" | "credentials" | "lark" | "wechat" | "nas" | "project";
  status: "available" | "unconfigured" | "offline" | "unverified";
  description: string;
  checkedAt?: number;
  projectDiscovery?: "ready" | "partial";
  machineId?: string;
  machineName?: string;
}
export interface ContextEntry {
  id: string;
  name: string;
  kind: "project" | "work-project" | "device" | "credential" | "software" | "service";
  project?: { workspace: string; status: "confirmed" | "candidate"; description?: string; aliases?: string[] };
  machineId?: string;
  machineName?: string;
  /** Redacted routing metadata only; never a secret or a filesystem path. */
  access?: {
    profileId: string;
    transport: "ssh" | "sftp";
    entrypoint: "server_access.py";
    invocation: "probe profile-id" | "run profile-id" | "sftp profile-id";
    credentialProvider: "server-access profile";
    verification: "fresh identity and host-key probe required";
  };
}
export interface GitFreshness {
  branch?: string;
  commitSha?: string;
  dirty?: boolean;
}
export interface ContextResult extends GitFreshness {
  id: string;
  handle?: string;
  sourceId: string;
  title: string;
  snippet: string;
  updatedAt: string | null;
  retrievedAt: number;
  machineId?: string;
  machineName?: string;
  projectId?: string;
  projectName?: string;
  relPath?: string;
}
export interface ContextCatalog {
  sources: ContextSource[];
  entries: ContextEntry[];
  fetchedAt: number;
  failures?: Array<{ sourceId: string; error: string }>;
}
export interface ContextMachineIssue {
  machineId: string;
  machineName: string;
  reason: string;
}
export interface ContextSearch {
  results: ContextResult[];
  failures: Array<{ sourceId: string; error: string; machineId?: string; machineName?: string }>;
  partial: boolean;
  offlineMachines?: ContextMachineIssue[];
  partialMachines?: ContextMachineIssue[];
  fetchedAt: number;
}
export interface ContextContent extends GitFreshness {
  id: string;
  handle?: string;
  title: string;
  text: string;
  sourceId: string;
  retrievedAt: number;
  truncated: boolean;
  sourceTruncated?: boolean;
  offset?: number;
  nextOffset?: number | null;
  totalChars?: number;
  machineId?: string;
  machineName?: string;
  projectId?: string;
  projectName?: string;
  relPath?: string;
}
export const CONTEXT_SOURCE_PATTERN = /^[a-zA-Z0-9_-]{1,80}:[a-zA-Z0-9_-]{1,60}$/u;
export const CONTEXT_RESULT_PATTERN = /^[a-zA-Z0-9_-]{1,80}:[0-9a-f-]{36}$/u;
