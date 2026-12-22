import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { probeDirectoryReadable } from "../server/fs-guard.js";
import type { ContextEntry } from "./context-types.js";

export type ProjectFolder = { id: string; name: string; cwd?: string };

type RegisteredProject = { id: string; name: string; directory?: string; description?: string; aliases?: string[] };
type WorkspaceRegistration = { directory: string; homeRelativeRoot?: string; projects: RegisteredProject[] };

const MAX_REGISTRY_BYTES = 64 * 1024;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const PROJECT_MARKER = /^(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod|Package\.swift|pom\.xml|build\.gradle(?:\.kts)?|CMakeLists\.txt|composer\.json|deno\.jsonc?|[^/]+\.(?:csproj|sln|xcodeproj))$/u;
const PRIVATE_NAME = /^(?:\.|tmp(?:-|$)|node_modules$|vendor$|build$|dist$|artifacts$|runs$|coverage$|logs$|storage-audit$|backups?$)|(?:credentials?|secrets?|passwor[d]|凭据|密码|密钥|身份证|证件|隐私)/iu;

function name(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 160 && !/[/\\<>\x00-\x1f]/u.test(value) && !PRIVATE_NAME.test(value);
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 160 &&
    !/[\\<>\x00-\x1f]/u.test(value) && !/(?:^|\s)(?:[.~]*\/[^\s]|[A-Za-z]:)/u.test(value);
}

function registry(value: unknown): WorkspaceRegistration[] {
  if (!value || typeof value !== "object" || !("workspaces" in value) || !Array.isArray(value.workspaces)) return [];
  const workspaces: WorkspaceRegistration[] = [];
  for (const item of value.workspaces.slice(0, 16)) {
    if (!item || !name(item.directory) || !Array.isArray(item.projects)) continue;
    const projects: RegisteredProject[] = [];
    for (const project of item.projects.slice(0, 200)) {
      if (!project || typeof project.id !== "string" || !PROJECT_ID.test(project.id) || !label(project.name)) continue;
      const directory = typeof project.directory === "string" && (project.directory === "." || project.directory.split("/").every(name)) ? project.directory : undefined;
      const aliases = Array.isArray(project.aliases) ? project.aliases.filter(label).slice(0, 8) : undefined;
      const description = typeof project.description === "string" ? project.description : undefined;
      projects.push({ id: project.id, name: project.name, directory, aliases, description });
    }
    const root = item.homeRelativeRoot;
    if (root !== undefined && (typeof root !== "string" || root.length > 1024 ||
        !root.split("/").every(name) || path.basename(root) !== item.directory)) continue;
    workspaces.push({ directory: item.directory, homeRelativeRoot: root, projects: projects.filter(project => root || project.directory !== ".") });
  }
  return workspaces;
}

const SCAN_TIME_MS = 2_500;
const MAX_DIRECTORIES = 800;
const MAX_DIRECTORY_ENTRIES = 2000;
const CONTAINER_NAMES = new Set(["home", "users", "desktop", "documents", "downloads", "library", "applications", "projects", "developer", "workspace", "workspaces", "code"]);

type ScanDirectory = { cwd: string; workspace: string; depth: number; registered?: boolean };
type DirectoryContents = { children: string[]; engineering: boolean; incomplete: boolean };

async function readJson(file: string, limit: number): Promise<unknown> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > limit) return null;
      const bytes = Buffer.alloc(Math.min(info.size + 1, limit + 1));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== info.size) return null;
      return JSON.parse(bytes.toString("utf8", 0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch { return null; }
}

function workspaceRoots(state: unknown): string[] {
  if (!state || typeof state !== "object") return [];
  const values = state as Record<string, unknown>;
  const local = values["local-projects"];
  const projects = local && typeof local === "object" ? Object.values(local) : [];
  const roots: unknown[] = [];
  for (const project of projects) {
    if (project && typeof project === "object" && Array.isArray(project.rootPaths)) roots.push(...project.rootPaths);
  }
  for (const [key, value] of Object.entries(values)) {
    if (/^(?:(?:electron-)?(?:saved|active)-workspace-roots|electron-owner-value:(?:electron-saved|active)-workspace-roots:[A-Za-z0-9._-]+)$/u.test(key) &&
        Array.isArray(value)) roots.push(...value);
  }
  return roots.filter((root): root is string => typeof root === "string" && root.length < 4096 && path.isAbsolute(root));
}

function usableRoot(root: string, home: string): boolean {
  const basename = path.basename(root);
  return root !== home && name(basename) && !CONTAINER_NAMES.has(basename.toLowerCase()) &&
    !root.split(path.sep).some(part => PRIVATE_NAME.test(part));
}

async function inspectDirectory(cwd: string, deadline: number): Promise<DirectoryContents> {
  const children: string[] = [];
  let engineering = false, docs = false, web = false, count = 0;
  try {
    for await (const entry of await opendir(cwd)) {
      if (Date.now() >= deadline || ++count > MAX_DIRECTORY_ENTRIES) return { children, engineering: engineering || docs && web, incomplete: true };
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && name(entry.name)) children.push(entry.name);
      if ((entry.isDirectory() || entry.isFile()) && (entry.name === ".git" || PROJECT_MARKER.test(entry.name))) engineering = true;
      if (entry.isFile() && /^(?:AGENTS|README)\.md$/iu.test(entry.name)) docs = true;
      if (entry.isFile() && entry.name === "index.html") web = true;
    }
    return { children, engineering: engineering || docs && web, incomplete: false };
  } catch { return { children: [], engineering: false, incomplete: true }; }
}

function addConfirmed(entries: Map<string, ContextEntry>, workspace: WorkspaceRegistration, visible: (value: unknown, max?: number) => string) {
  for (const project of workspace.projects) {
    const id = `development-${project.id}`;
    if (entries.has(id)) continue;
    entries.set(id, { id, kind: "work-project", name: visible(project.name), project: {
      workspace: workspace.directory, status: "confirmed",
      ...(project.aliases?.length ? { aliases: project.aliases.map(alias => visible(alias)) } : {}),
      ...(project.description ? { description: visible(project.description, 240).replace(/(?<!\S)(?:~?(?:\/[^\s/]+){2,}|[A-Za-z]:\\\S+)/gu, "[本机路径]") } : {}),
    } });
  }
}

function addCandidate(entries: Map<string, ContextEntry>, item: ScanDirectory, visible: (value: unknown, max?: number) => string) {
  const hash = createHash("sha256").update(item.cwd).digest("hex").slice(0, 24);
  const id = `development-candidate-${hash}`;
  entries.set(id, { id, kind: "work-project", name: visible(path.basename(item.cwd)), project: {
    workspace: item.workspace, status: "candidate",
  } });
  return id;
}

export async function readDevelopmentProjects(
  file: string,
  folders: ProjectFolder[],
  visible: (value: unknown, max?: number) => string,
  options: { home: string; codexHome: string; sourceRoots?: string[]; includeTargets?: boolean },
): Promise<{ entries: ContextEntry[]; partial: boolean; targets: Map<string, string> }> {
  const deadline = Date.now() + SCAN_TIME_MS;
  const [data, state] = await Promise.all([
    readJson(file, MAX_REGISTRY_BYTES),
    readJson(path.join(options.codexHome, ".codex-global-state.json"), 8 * 1024 * 1024),
  ]);
  const registered = new Set([...workspaceRoots(state), ...(options.sourceRoots ?? [])].map(root => path.normalize(root)));
  const roots = new Set([...folders.flatMap(folder => folder.cwd ? [path.normalize(folder.cwd)] : []), ...registered]);
  const entries = new Map<string, ContextEntry>();
  const targets = new Map<string, string>();
  const queue: ScanDirectory[] = [], seen = new Set<string>(), assigned = new Set<string>();
  const registrations = registry(data);
  let partial = false;
  const canonicalHome = await realpath(options.home).catch(() => options.home);
  for (const record of registrations) {
    if (!record.homeRelativeRoot) continue;
    const root = path.join(options.home, record.homeRelativeRoot);
    if (usableRoot(root, options.home)) roots.add(root);
  }
  for (const cwd of roots) {
    if (!usableRoot(cwd, options.home)) continue;
    const workspace = path.basename(cwd);
    const explicitlyRegistered = registrations.some(record =>
      record.homeRelativeRoot && path.join(options.home, record.homeRelativeRoot) === cwd);
    if (!explicitlyRegistered) queue.push({ cwd, workspace, depth: 0, registered: registered.has(cwd) });
    for (const record of registrations.filter(record =>
      record.directory === workspace &&
      (!record.homeRelativeRoot || path.join(options.home, record.homeRelativeRoot) === cwd))) {
      if (!record.homeRelativeRoot) addConfirmed(entries, record, visible);
      if (!(await probeDirectoryReadable(cwd, { timeoutMs: 1_500, home: options.home }))) {
        partial = true;
        continue;
      }
      const canonical = await realpath(cwd).catch(() => null);
      if (!canonical || (record.homeRelativeRoot && canonical !== path.join(canonicalHome, record.homeRelativeRoot))) {
        partial = true;
        continue;
      }
      for (const project of record.projects) {
        if (!project.directory) continue;
        const directory = path.join(canonical, project.directory);
        const validTarget = async () => await realpath(directory).catch(() => null) === directory &&
          await lstat(directory).then(info => info.isDirectory()).catch(() => false);
        if (record.homeRelativeRoot) {
          if (!(await validTarget())) {
            partial = true;
            continue;
          }
          addConfirmed(entries, { ...record, projects: [project] }, visible);
        }
        assigned.add(path.join(cwd, project.directory));
        assigned.add(directory);
        const id = `development-${project.id}`;
        if (options.includeTargets && !targets.has(id) && (record.homeRelativeRoot || await validTarget())) {
          targets.set(id, directory);
        }
      }
    }
  }
  let inspected = 0;
  const engineering = new Set<string>(), fallbacks: ScanDirectory[] = [];
  while (queue.length && inspected < MAX_DIRECTORIES && Date.now() < deadline) {
    const batch = queue.splice(0, Math.min(20, MAX_DIRECTORIES - inspected));
    inspected += batch.length;
    const inspectedBatch = await Promise.all(batch.map(async item => {
      if (assigned.has(item.cwd)) return null;
      if (!(await probeDirectoryReadable(item.cwd, { timeoutMs: 1_500, home: options.home }))) {
        partial = true;
        return null;
      }
      try {
        if (!(await lstat(item.cwd)).isDirectory()) return null;
        const canonical = await realpath(item.cwd);
        if (!usableRoot(canonical, options.home)) return null;
        return { item: { ...item, cwd: canonical }, contents: await inspectDirectory(canonical, deadline) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
        return null;
      }
    }));
    for (const result of inspectedBatch) {
      if (!result || seen.has(result.item.cwd) || assigned.has(result.item.cwd)) continue;
      const { item, contents } = result;
      seen.add(item.cwd);
      partial ||= contents.incomplete;
      const isContainer = item.depth === 0 && registrations.some(record =>
        record.directory === item.workspace &&
        (!record.homeRelativeRoot || path.join(options.home, record.homeRelativeRoot) === item.cwd));
      if (!isContainer && contents.engineering) {
        engineering.add(item.cwd);
        targets.set(addCandidate(entries, item, visible), item.cwd);
        continue;
      }
      if (!isContainer && item.registered && !contents.incomplete) fallbacks.push(item);
      if (item.depth < 2) {
        for (const child of contents.children) {
          const cwd = path.join(item.cwd, child);
          queue.push({ cwd, workspace: item.workspace, depth: item.depth + 1, registered: registered.has(cwd) });
        }
      }
    }
  }
  for (const item of fallbacks) {
    if (![...engineering, ...assigned].some(cwd => cwd.startsWith(item.cwd + path.sep))) {
      targets.set(addCandidate(entries, item, visible), item.cwd);
    }
  }
  return { entries: [...entries.values()], targets, partial: partial || queue.length > 0 };
}
