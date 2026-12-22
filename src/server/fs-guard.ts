import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const PROBE_SUCCESS_TTL_MS = 45_000;
const PROBE_TIMEOUT_COOLDOWN_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

export class ProtectedDirectoryTimeoutError extends Error {
  readonly code = "PROTECTED_FS_TIMEOUT";

  constructor(message = "项目目录读取超时，请检查本机文件系统或文件夹权限后重试。") {
    super(message);
    this.name = "ProtectedDirectoryTimeoutError";
  }
}

export type DirectoryProbeOutcome = "ok" | "timeout" | "error";
export type DirectoryProbeFn = (directory: string, timeoutMs: number) => Promise<DirectoryProbeOutcome>;

interface ProbeCacheEntry {
  ok: boolean;
  expiresAt: number;
}

const probeCache = new Map<string, ProbeCacheEntry>();
const probeInFlight = new Map<string, Promise<boolean>>();

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Returns the macOS TCC / cloud / external-volume protected root prefix when
 * `targetPath` falls under a directory whose kernel `open()` can block
 * indefinitely (e.g. hung `sandboxd` TCC approval or dead network mount).
 */
export function protectedDirectoryPrefix(
  targetPath: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "darwin") return null;
  if (!path.isAbsolute(targetPath)) return null;
  const normalized = path.resolve(targetPath);
  const normalizedHome = path.resolve(home);
  const protectedRoots = [
    path.join(normalizedHome, "Documents"),
    path.join(normalizedHome, "Desktop"),
    path.join(normalizedHome, "Downloads"),
    path.join(normalizedHome, "Library", "CloudStorage"),
  ];
  for (const root of protectedRoots) {
    if (isInside(normalized, root)) return root;
  }
  if (normalized.startsWith("/Volumes/")) {
    const parts = normalized.split(path.sep).filter(Boolean);
    if (parts.length >= 2) return `/${parts[0]}/${parts[1]}`;
  }
  return null;
}

function defaultDirectoryProbe(directory: string, timeoutMs: number): Promise<DirectoryProbeOutcome> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "-e",
        "const fs=require('node:fs');fs.readdirSync(process.argv[1]);",
        directory,
      ],
      { timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true },
      (error) => {
        if (!error) {
          resolve("ok");
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        if (err.killed || err.signal === "SIGKILL" || err.code === "ETIMEDOUT") {
          resolve("timeout");
          return;
        }
        // Fast non-timeout errors (ENOENT/EACCES/ENOTDIR) prove the kernel did
        // not hang; let the caller's normal async fs logic report the exact error.
        resolve("error");
      },
    );
  });
}

/**
 * Probes whether a protected directory can be opened without hanging the main
 * thread or leaking libuv threadpool workers. Unprotected paths return true
 * immediately without spawning a subprocess.
 */
export async function probeDirectoryReadable(
  targetPath: string,
  options: {
    timeoutMs?: number;
    home?: string;
    platform?: NodeJS.Platform;
    probe?: DirectoryProbeFn;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const prefix = protectedDirectoryPrefix(targetPath, options.home, options.platform);
  if (!prefix) return true;

  const now = options.now ?? Date.now;
  const cached = probeCache.get(prefix);
  if (cached && cached.expiresAt > now()) return cached.ok;

  const existing = probeInFlight.get(prefix);
  if (existing) return existing;

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const runProbe = options.probe ?? defaultDirectoryProbe;
  const pending = runProbe(targetPath, timeoutMs)
    .then((outcome) => {
      const ok = outcome !== "timeout";
      probeCache.set(prefix, {
        ok,
        expiresAt: now() + (ok ? PROBE_SUCCESS_TTL_MS : PROBE_TIMEOUT_COOLDOWN_MS),
      });
      return ok;
    })
    .catch(() => {
      probeCache.set(prefix, {
        ok: false,
        expiresAt: now() + PROBE_TIMEOUT_COOLDOWN_MS,
      });
      return false;
    })
    .finally(() => {
      if (probeInFlight.get(prefix) === pending) probeInFlight.delete(prefix);
    });

  probeInFlight.set(prefix, pending);
  return pending;
}

export function _resetDirectoryProbeCacheForTests(): void {
  probeCache.clear();
  probeInFlight.clear();
}

const ALLOWED_USER_WORKSPACE_CONTAINERS: ReadonlyArray<readonly string[]> = [
  ["projects"],
  ["Projects"],
  ["plugins"],
  ["orca", "workspaces"],
  ["Documents"],
  ["Desktop"],
  ["Downloads"],
  ["Developer"],
  ["workspace"],
  ["Workspace"],
  ["workspaces"],
  ["Workspaces"],
  ["code"],
  ["Code"],
  ["work"],
  ["dev"],
  ["src"],
  ["repos"],
];

/**
 * Pure synchronous check verifying that `targetPath` is a strict, non-hidden
 * subdirectory under an allowed user workspace container inside `home`.
 * Rejects `/`, `$HOME`, system/config roots (`/etc`, `/var`, `/private`,
 * `/System`, `/Library`, `~/Library`, etc.), hidden segments (`.ssh`,
 * `.codex`, `.gemini`, `.aws`, `.gnupg`, `.env`, ...), and top-level
 * containers themselves (`~/Documents`, `~/Desktop`, `~/projects`, ...).
 */
export function isSafeWorkspaceSubdirectory(
  targetPath: string,
  home = homedir(),
): boolean {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0") || !path.isAbsolute(targetPath)) {
    return false;
  }
  const normalized = path.resolve(targetPath);
  const normalizedHome = path.resolve(home);
  if (normalized === path.parse(normalized).root || normalized === normalizedHome) {
    return false;
  }
  const relativeToHome = path.relative(normalizedHome, normalized);
  if (
    !relativeToHome ||
    relativeToHome === "." ||
    relativeToHome === ".." ||
    relativeToHome.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToHome)
  ) {
    return false;
  }
  const segments = relativeToHome.split(path.sep).filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment.startsWith("."))) {
    return false;
  }
  return ALLOWED_USER_WORKSPACE_CONTAINERS.some((container) => {
    if (segments.length <= container.length) return false;
    return container.every((part, idx) => segments[idx] === part);
  });
}

/**
 * Resolves and validates a candidate workspace root (e.g. a session's `cwd`)
 * for local document access. Ensures the directory exists, is not a symlink
 * (nor traversed through any intermediate symlink), does not hang on macOS
 * TCC-protected directories, and stays strictly inside an allowed non-hidden
 * user workspace subdirectory.
 */
export async function resolveSafeWorkspaceRoot(
  candidate: string,
  options: {
    home?: string;
    platform?: NodeJS.Platform;
    probe?: DirectoryProbeFn;
    timeoutMs?: number;
    now?: () => number;
  } = {},
): Promise<string | null> {
  if (typeof candidate !== "string" || !candidate || candidate.includes("\0") || !path.isAbsolute(candidate)) {
    return null;
  }
  const normalized = path.resolve(candidate);
  const normalizedHome = path.resolve(options.home ?? homedir());
  const canonicalHome = await realpath(normalizedHome).catch(() => normalizedHome);

  let inputBase: string | null = null;
  if (isSafeWorkspaceSubdirectory(normalized, normalizedHome)) {
    inputBase = normalizedHome;
  } else if (canonicalHome !== normalizedHome && isSafeWorkspaceSubdirectory(normalized, canonicalHome)) {
    inputBase = canonicalHome;
  }
  if (!inputBase) return null;

  const readable = await probeDirectoryReadable(normalized, {
    home: inputBase,
    timeoutMs: options.timeoutMs ?? 1_500,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.probe !== undefined ? { probe: options.probe } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!readable) return null;

  const sourceInfo = await lstat(normalized).catch(() => null);
  if (!sourceInfo || !sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) return null;

  const resolved = await realpath(normalized).catch(() => null);
  if (!resolved) return null;

  const resolvedInfo = await lstat(resolved).catch(() => null);
  if (!resolvedInfo || !resolvedInfo.isDirectory() || resolvedInfo.isSymbolicLink()) return null;

  if (!isSafeWorkspaceSubdirectory(resolved, canonicalHome)) return null;

  const inputRelative = path.relative(inputBase, normalized);
  const resolvedRelative = path.relative(canonicalHome, resolved);
  if (inputRelative !== resolvedRelative) return null;

  return resolved;
}
