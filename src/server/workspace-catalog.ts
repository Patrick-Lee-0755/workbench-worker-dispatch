import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type {
  TaskDeckCreatedThread,
  TaskDeckModelOption,
  TaskDeckProjectOption,
  TaskDeckWorkspaceCatalog,
} from "../shared/types.js";
import { AppServerClient, type AppServerModel } from "./app-server-client.js";
import { probeDirectoryReadable, ProtectedDirectoryTimeoutError } from "./fs-guard.js";
import { projectColor } from "./task-deck.js";

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/u;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/u;
const PROJECT_ROOT_ENV = "TASK_DECK_PROJECT_ROOT";
const FILESYSTEM_SCAN_TIMEOUT_MS = 3_000;
const FOLDER_ID_PATTERN = /^folder-[a-f0-9]{40}$/u;

interface LocalProjectRecord {
  id: string;
  name: string;
  cwd: string;
}

interface GlobalStateShape {
  "local-projects"?: Record<string, unknown>;
  "project-order"?: unknown[];
  "selected-project"?: unknown;
}

export interface WorkspaceCatalogClient {
  listModels(): Promise<AppServerModel[]>;
  startThread(cwd: string, model: string): Promise<string>;
  close(): void;
}

export type ValidatedThreadStarter = (cwd: string, model: string) => Promise<string>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function selectedProjectId(value: unknown): string | null {
  const record = asRecord(value);
  const id = record?.projectId;
  return typeof id === "string" && PROJECT_ID_PATTERN.test(id) ? id : null;
}

function normalizeProject(
  key: string,
  value: unknown,
): LocalProjectRecord | null {
  const record = asRecord(value);
  const id = typeof record?.id === "string" ? record.id : key;
  const name = typeof record?.name === "string" ? record.name.trim() : "";
  const roots = Array.isArray(record?.rootPaths) ? record.rootPaths : [];
  const cwd = roots.find(
    (root): root is string =>
      typeof root === "string" && path.isAbsolute(root) && root.length <= 4_096,
  );
  if (!PROJECT_ID_PATTERN.test(id) || !name || name.length > 160 || !cwd) return null;
  return { id, name, cwd: path.normalize(cwd) };
}

function defaultProjectRoot(): string {
  return process.env[PROJECT_ROOT_ENV]?.trim() || path.join(homedir(), "projects");
}

export function projectIdForPath(cwd: string): string {
  return `local-${createHash("sha256").update(cwd).digest("hex").slice(0, 32)}`;
}

function folderIdForPath(cwd: string): string {
  return `folder-${createHash("sha256").update(`task-deck-folder-v1\0${cwd}`).digest("hex").slice(0, 40)}`;
}

export async function readRegisteredProjects(codexHome: string): Promise<LocalProjectRecord[]> {
  try {
    const raw = await readFile(path.join(codexHome, ".codex-global-state.json"), "utf8");
    const state = JSON.parse(raw) as GlobalStateShape;
    const source = asRecord(state["local-projects"]) ?? {};
    return Object.entries(source).flatMap(([key, value]) => {
      const project = normalizeProject(key, value);
      return project ? [project] : [];
    });
  } catch {
    // The project directory is authoritative. Codex state is only an optional
    // source for stable IDs and selected-state migration.
    return [];
  }
}

async function directProjectDirectories(projectRoot: string): Promise<string[]> {
  if (!path.isAbsolute(projectRoot)) throw new Error("项目根目录必须是绝对路径。");
  if (!(await probeDirectoryReadable(projectRoot, { timeoutMs: 2_000 }))) {
    throw new ProtectedDirectoryTimeoutError();
  }
  let root: string;
  try { root = await realpath(projectRoot); }
  catch { throw new Error("项目根目录不存在或不可用。"); }
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("项目根目录不可用。");
  const entries = await readdir(root, { withFileTypes: true });
  const directories: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.length > 160) continue;
    // Dirent already excludes symlink entries. Avoid per-child lstat/realpath:
    // cloud-backed folders can block those calls even when the parent listing
    // is available, which would freeze the whole picker.
    directories.push(path.join(root, entry.name));
  }
  return directories.sort((left, right) =>
    path.basename(left).localeCompare(path.basename(right), "zh-CN"),
  );
}

async function boundedProjectDirectories(projectRoot: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      directProjectDirectories(projectRoot),
      new Promise<string[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error("项目目录读取超时，请检查本机文件系统后重试。")), FILESYSTEM_SCAN_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveFolderId(projectRoot: string, folderId: string): Promise<string> {
  if (!FOLDER_ID_PATTERN.test(folderId)) throw new Error("文件夹选择无效。");
  if (!path.isAbsolute(projectRoot)) throw new Error("项目根目录必须是绝对路径。");
  if (!(await probeDirectoryReadable(projectRoot, { timeoutMs: 2_000 }))) {
    throw new ProtectedDirectoryTimeoutError();
  }
  let root: string;
  try { root = await realpath(projectRoot); }
  catch { throw new Error("项目根目录不存在或不可用。"); }
  const pending: Array<{ cwd: string; depth: number }> = [{ cwd: root, depth: 0 }];
  let inspected = 0;
  while (pending.length && inspected < 5_000) {
    const current = pending.shift()!;
    let children: string[];
    try { children = await boundedProjectDirectories(current.cwd); } catch { continue; }
    for (const child of children) {
      inspected += 1;
      if (folderIdForPath(child) === folderId) return child;
      if (current.depth < 12) pending.push({ cwd: child, depth: current.depth + 1 });
      if (inspected >= 5_000) break;
    }
  }
  throw new Error("所选文件夹已不存在，请重新打开选择器。");
}

async function resolveProjectDirectory(directory: string): Promise<LocalProjectRecord> {
  if (!path.isAbsolute(directory)) throw new Error("项目目录必须是绝对路径。");
  if (!(await probeDirectoryReadable(directory, { timeoutMs: 2_000 }))) {
    throw new ProtectedDirectoryTimeoutError("所选项目目录读取超时，请检查本机文件系统或文件夹权限后重试。");
  }
  let cwd: string;
  try { cwd = await realpath(directory); }
  catch { throw new Error("所选项目目录不存在或不可用。"); }
  let info;
  try { info = await lstat(directory); }
  catch { throw new Error("所选项目目录不存在或不可用。"); }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("请选择一个文件夹。");
  const name = path.basename(cwd);
  if (!name || name.length > 160) throw new Error("所选项目目录名称无效。");
  return { id: projectIdForPath(cwd), name, cwd };
}

export async function readLocalProjects(
  codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
  projectRoot = defaultProjectRoot(),
): Promise<{ projects: LocalProjectRecord[]; selectedProjectId: string | null }> {
  const [registered, selected] = await Promise.all([
    readRegisteredProjects(codexHome),
    readFile(path.join(codexHome, ".codex-global-state.json"), "utf8")
      .then(raw => selectedProjectId((JSON.parse(raw) as GlobalStateShape)["selected-project"]))
      .catch(() => null),
  ]);
  const aliases = new Map<string, LocalProjectRecord>();
  await Promise.all(
    registered.map(async (project) => {
      if (!(await probeDirectoryReadable(project.cwd, { timeoutMs: 1_500 }))) {
        aliases.set(path.normalize(project.cwd), project);
        return;
      }
      try { aliases.set(await realpath(project.cwd), project); } catch { /* stale Codex entry */ }
    }),
  );
  let directories: string[];
  try {
    directories = await boundedProjectDirectories(projectRoot);
  } catch (error) {
    if (error instanceof ProtectedDirectoryTimeoutError && registered.length > 0) {
      const fallback = [...registered].sort((left, right) =>
        left.name.localeCompare(right.name, "zh-CN"),
      );
      return {
        projects: fallback,
        selectedProjectId: fallback.some(project => project.id === selected) ? selected : null,
      };
    }
    throw error;
  }
  const projects = directories.map((cwd) => {
    const previous = aliases.get(cwd);
    return {
      id: previous?.id ?? projectIdForPath(cwd),
      name: path.basename(cwd),
      cwd,
    };
  });
  return {
    projects,
    selectedProjectId: projects.some(project => project.id === selected) ? selected : null,
  };
}

function modelEfforts(model: AppServerModel): string[] {
  return model.supportedReasoningEfforts.flatMap((effort) => {
    if (typeof effort === "string") return effort ? [effort] : [];
    return typeof effort.reasoningEffort === "string" ? [effort.reasoningEffort] : [];
  });
}

function publicModel(model: AppServerModel): TaskDeckModelOption | null {
  if (!MODEL_ID_PATTERN.test(model.id)) return null;
  return {
    id: model.id,
    displayName: model.displayName.trim() || model.id,
    description: model.description.trim().slice(0, 300),
    defaultReasoningEffort: model.defaultReasoningEffort,
    supportedReasoningEfforts: modelEfforts(model),
    ...(Array.isArray(model.serviceTiers) ? { serviceTiers: model.serviceTiers.flatMap(tier =>
      tier.id === "priority" || tier.id === "fast"
        ? [{ id: tier.id, name: typeof tier.name === "string" ? tier.name.slice(0, 60) : "Fast", description: typeof tier.description === "string" ? tier.description.slice(0, 200) : "" }]
        : []) } : {}),
    isDefault: model.isDefault,
  };
}

function publicProject(
  project: LocalProjectRecord,
  selectedId: string | null,
): TaskDeckProjectOption {
  return {
    id: project.id,
    name: project.name,
    color: projectColor(project.cwd),
    isSelected: project.id === selectedId,
  };
}

export async function readModelsCacheSignature(
  codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
  statFile: typeof stat = stat,
): Promise<string> {
  try {
    const info = await statFile(path.join(codexHome, "models_cache.json"));
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch {
    return "";
  }
}

export class TaskDeckWorkbenchService {
  private readonly selectedProjects = new Map<string, LocalProjectRecord>();
  private selectedProjectId: string | null = null;
  private cachedModels: { at: number; models: TaskDeckModelOption[]; cacheSignature: string } | null = null;
  private modelsInFlight: { promise: Promise<TaskDeckModelOption[]>; cacheSignature: string; forceRefresh: boolean } | null = null;
  private lastModelsCacheSignature: string | null = null;

  constructor(
    private readonly clientFactory: (fresh?: boolean) => WorkspaceCatalogClient = () =>
      new AppServerClient(),
    private readonly codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
    private readonly projectRoot = defaultProjectRoot(),
    private readonly modelsCacheTtlMs = 0,
    private readonly statFile: typeof stat = stat,
  ) {}

  private async projectEntries(local: Awaited<ReturnType<typeof readLocalProjects>>): Promise<LocalProjectRecord[]> {
    const entries = new Map(local.projects.map(project => [project.id, project]));
    for (const [id, project] of this.selectedProjects) {
      try {
        const current = await resolveProjectDirectory(project.cwd);
        if (current.id !== id) { this.selectedProjects.delete(id); continue; }
        entries.set(id, current);
      } catch {
        this.selectedProjects.delete(id);
      }
    }
    return [...entries.values()];
  }

  async selectProjectDirectory(directory: string): Promise<{ project: TaskDeckProjectOption; selectedProjectId: string }> {
    const selected = await resolveProjectDirectory(directory);
    const local = await readLocalProjects(this.codexHome, this.projectRoot);
    const existing = local.projects.find(project => project.cwd === selected.cwd);
    const project = existing ?? selected;
    this.selectedProjects.set(project.id, project);
    this.selectedProjectId = project.id;
    return { project: publicProject(project, project.id), selectedProjectId: project.id };
  }

  async browseProjectDirectories(parentId?: string): Promise<{ parentId: string | null; rootName: string; entries: Array<{ id: string; name: string; hasChildren: boolean }> }> {
    const root = parentId ? await resolveFolderId(this.projectRoot, parentId) : await (async () => {
      if (!path.isAbsolute(this.projectRoot)) throw new Error("项目根目录必须是绝对路径。");
      if (!(await probeDirectoryReadable(this.projectRoot, { timeoutMs: 2_000 }))) {
        throw new ProtectedDirectoryTimeoutError();
      }
      try { return await realpath(this.projectRoot); } catch { throw new Error("项目根目录不存在或不可用。"); }
    })();
    const entries = [];
    for (const cwd of await boundedProjectDirectories(root)) {
      // Do not probe every child while rendering the root.  A single
      // cloud-backed or permission-blocked directory must not stall the whole
      // picker; opening it performs the bounded scan on demand.
      entries.push({ id: folderIdForPath(cwd), name: path.basename(cwd), hasChildren: true });
    }
    return { parentId: parentId ?? null, rootName: path.basename(root), entries };
  }

  async selectProjectDirectoryId(folderId: string): Promise<{ project: TaskDeckProjectOption; selectedProjectId: string }> {
    return this.selectProjectDirectory(await resolveFolderId(this.projectRoot, folderId));
  }

  async loadProjectCatalog(): Promise<{ projects: LocalProjectRecord[]; selectedProjectId: string | null }> {
    const local = await readLocalProjects(this.codexHome, this.projectRoot);
    return { projects: await this.projectEntries(local), selectedProjectId: this.selectedProjectId ?? local.selectedProjectId };
  }

  private async readPublicModels(forceRefresh = false): Promise<TaskDeckModelOption[]> {
    const now = Date.now();
    const cacheSignature = await readModelsCacheSignature(this.codexHome, this.statFile);
    const cacheFileChanged = this.lastModelsCacheSignature !== null && this.lastModelsCacheSignature !== cacheSignature;
    const needsFresh = forceRefresh || cacheFileChanged;
    if (
      !needsFresh &&
      this.modelsCacheTtlMs > 0 &&
      this.cachedModels &&
      this.cachedModels.cacheSignature === cacheSignature &&
      now - this.cachedModels.at < this.modelsCacheTtlMs
    ) {
      return this.cachedModels.models;
    }
    if (
      this.modelsInFlight &&
      this.modelsInFlight.cacheSignature === cacheSignature &&
      (!needsFresh || this.modelsInFlight.forceRefresh)
    ) {
      return await this.modelsInFlight.promise;
    }
    const pending = (async () => {
      const client = this.clientFactory(needsFresh);
      try {
        const models = (await client.listModels())
          .map(publicModel)
          .filter((model): model is TaskDeckModelOption => model !== null);
        this.lastModelsCacheSignature = cacheSignature;
        if (this.modelsCacheTtlMs > 0) this.cachedModels = { at: Date.now(), models, cacheSignature };
        return models;
      } finally {
        client.close();
      }
    })();
    const inFlight = { promise: pending, cacheSignature, forceRefresh: needsFresh };
    this.modelsInFlight = inFlight;
    try {
      return await pending;
    } finally {
      if (this.modelsInFlight === inFlight) this.modelsInFlight = null;
    }
  }

  async loadCatalog(options?: { forceRefresh?: boolean }): Promise<TaskDeckWorkspaceCatalog> {
    const [local, models] = await Promise.all([
      readLocalProjects(this.codexHome, this.projectRoot),
      this.readPublicModels(options?.forceRefresh === true),
    ]);
    const projects = await this.projectEntries(local);
    return {
      generatedAt: Math.floor(Date.now() / 1_000),
      models,
      projects: projects.map((project) =>
        publicProject(project, this.selectedProjectId ?? local.selectedProjectId),
      ),
      selectedProjectId: this.selectedProjectId ?? local.selectedProjectId,
    };
  }

  async createThread(
    projectId: string,
    modelId: string,
    startThread?: ValidatedThreadStarter,
  ): Promise<TaskDeckCreatedThread> {
    if (!PROJECT_ID_PATTERN.test(projectId) || !MODEL_ID_PATTERN.test(modelId)) {
      throw new Error("项目或模型无效。");
    }
    const local = await readLocalProjects(this.codexHome, this.projectRoot);
    const projects = await this.projectEntries(local);
    const project = projects.find((entry) => entry.id === projectId);
    if (!project) throw new Error("项目不存在或已经移除。");

    return this.createValidatedThread(project, modelId, startThread);
  }

  async createOfficeThread(directory: string, modelId: string, startThread: ValidatedThreadStarter): Promise<TaskDeckCreatedThread> {
    if (!MODEL_ID_PATTERN.test(modelId)) throw new Error("模型无效。");
    const project = await resolveProjectDirectory(directory);
    if (project.cwd !== directory) throw new Error("项目目录已变化，请刷新办公室。");
    return this.createValidatedThread(project, modelId, startThread);
  }

  private async createValidatedThread(
    project: LocalProjectRecord, modelId: string, startThread?: ValidatedThreadStarter,
  ): Promise<TaskDeckCreatedThread> {
    const cacheSignature = await readModelsCacheSignature(this.codexHome, this.statFile);
    const cacheFileChanged = this.lastModelsCacheSignature !== null && this.lastModelsCacheSignature !== cacheSignature;
    const client = this.clientFactory(cacheFileChanged);
    try {
      const models = await client.listModels();
      this.lastModelsCacheSignature = cacheSignature;
      if (cacheFileChanged) this.cachedModels = null;
      if (!models.some((model) => model.id === modelId)) {
        throw new Error("模型不存在或当前不可用。");
      }
      const threadId = await (startThread ?? client.startThread.bind(client))(project.cwd, modelId);
      const createdAt = Math.floor(Date.now() / 1_000);
      return {
        threadId,
        projectId: project.id,
        projectName: project.name,
        modelId,
        task: {
          id: threadId,
          title: "新对话",
          projectKey: project.id,
          projectName: project.name,
          projectColor: projectColor(project.cwd),
          status: "unknown",
          completionSource: "missing",
          lastCompletedAt: null,
          updatedAt: createdAt,
          createdAt,
        },
      };
    } finally {
      client.close();
    }
  }
}
