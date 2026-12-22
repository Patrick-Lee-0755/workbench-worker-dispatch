#!/usr/bin/env node
/**
 * 安全清理已合入 main 的干净临时 git worktree（默认 --dry-run，传 --apply 才删除）。
 *
 * 用法：
 *   node extras/scripts/cleanup-merged-worktrees.mjs --repo <主仓库路径> --worktree-root <临时工作树根目录> [--keep <关键字>] [--apply]
 * 也可通过环境变量 WORKTREE_CLEANUP_REPO 与 WORKTREE_CLEANUP_ROOT 配置。
 *
 * 安全门禁：
 *   1. 绝不删除主仓库本身；
 *   2. 绝不删除任何被其他 worktree 的 node_modules 软链引用的宿体目录；
 *   3. 仅处理 --worktree-root 目录内的临时工作树；
 *   4. 绝不删除 git status --porcelain 非空的脏目录，且绝不使用 --force；
 *   5. 严格要求 HEAD 已是 main 的祖先（git merge-base --is-ancestor）；
 *   6. --apply 结束时会对 --repo 执行 git worktree prune（清理已不存在目录的过期元数据）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("用法: node cleanup-merged-worktrees.mjs --repo <path> --worktree-root <path> [--keep <pattern>] [--apply]");
  process.exit(0);
}

let repo = process.env.WORKTREE_CLEANUP_REPO || "";
let worktreeRoot = process.env.WORKTREE_CLEANUP_ROOT || "";
const apply = args.includes("--apply");
const keepPatterns = [];

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--repo" && args[i + 1]) {
    repo = args[++i];
  } else if (args[i] === "--worktree-root" && args[i + 1]) {
    worktreeRoot = args[++i];
  } else if (args[i] === "--keep" && args[i + 1]) {
    keepPatterns.push(args[++i]);
  }
}

if (!repo || !worktreeRoot) {
  console.log(JSON.stringify({
    mode: "dry-run",
    configured: false,
    message: "请通过 --repo 与 --worktree-root（或环境变量 WORKTREE_CLEANUP_REPO / WORKTREE_CLEANUP_ROOT）指定路径。",
  }, null, 2));
  process.exit(0);
}

const REPO = path.resolve(repo);
const WT_ROOT = path.resolve(worktreeRoot) + path.sep;

const raw = execFileSync("git", ["-C", REPO, "worktree", "list", "--porcelain"], { encoding: "utf8" });
const blocks = raw
  .trim()
  .split("\n\n")
  .filter(Boolean)
  .map((b) => {
    const o = {};
    for (const line of b.split("\n")) {
      const idx = line.indexOf(" ");
      if (idx > 0) o[line.slice(0, idx)] = line.slice(idx + 1);
      else o[line] = true;
    }
    return o;
  });

const protectedTargets = new Set();
for (const w of blocks) {
  const nm = path.join(w.worktree, "node_modules");
  try {
    const st = fs.lstatSync(nm);
    if (st.isSymbolicLink()) {
      const resolved = path.resolve(path.dirname(nm), fs.readlinkSync(nm));
      protectedTargets.add(path.dirname(resolved));
    }
  } catch {}
}

const candidates = [];
const skipped = { symlinkHost: 0, outsideRoot: 0, keepList: 0, dirty: 0, notMerged: 0 };

for (const w of blocks) {
  if (w.worktree === REPO || !fs.existsSync(w.worktree)) continue;
  const resolvedWt = path.resolve(w.worktree);
  const isSymlinkHost = [...protectedTargets].some((t) => t === resolvedWt || t.startsWith(resolvedWt + path.sep));
  if (isSymlinkHost) {
    skipped.symlinkHost += 1;
    continue;
  }
  if (!resolvedWt.startsWith(WT_ROOT)) {
    skipped.outsideRoot += 1;
    continue;
  }
  const branch = (w.branch || "").replace("refs/heads/", "");
  const label = `${branch} ${resolvedWt}`;
  if (keepPatterns.some((pat) => label.includes(pat))) {
    skipped.keepList += 1;
    continue;
  }
  let merged = false;
  try {
    execFileSync("git", ["-C", REPO, "merge-base", "--is-ancestor", w.HEAD, "main"], { stdio: "ignore" });
    merged = true;
  } catch {}
  if (!merged) {
    skipped.notMerged += 1;
    continue;
  }
  let dirty = true;
  try {
    dirty =
      execFileSync("git", ["-C", resolvedWt, "status", "--porcelain", "--untracked-files=normal"], {
        encoding: "utf8",
        timeout: 5000,
      }).trim().length > 0;
  } catch {}
  if (dirty) {
    skipped.dirty += 1;
    continue;
  }
  candidates.push({ path: resolvedWt, branch });
}

if (!apply) {
  console.log(JSON.stringify({ mode: "dry-run", total: blocks.length, candidateCount: candidates.length, skipped, candidates }, null, 2));
  process.exit(0);
}

let removed = 0;
const failed = [];
for (const c of candidates) {
  try {
    execFileSync("git", ["-C", REPO, "worktree", "remove", c.path], { stdio: "pipe" });
    removed += 1;
    const parent = path.dirname(c.path);
    if (parent.startsWith(WT_ROOT) && path.dirname(parent) === WT_ROOT.slice(0, -1)) {
      try {
        if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
      } catch {}
    }
  } catch (err) {
    failed.push({ path: c.path, err: String(err.stderr || err.message || err).trim().slice(0, 120) });
  }
}
execFileSync("git", ["-C", REPO, "worktree", "prune"]);
const remaining = execFileSync("git", ["-C", REPO, "worktree", "list"], { encoding: "utf8" })
  .trim()
  .split("\n")
  .filter(Boolean).length;

console.log(JSON.stringify({ mode: "apply", removed, failedCount: failed.length, failed, skipped, remaining }, null, 2));
