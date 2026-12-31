import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface WorktreeConfig {
  enabled: boolean;
}

export interface WorktreeEntry {
  name: string;
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  dirtyCount: number;
  unmergedCommits: number;
}

export interface CreateWorktreeResult {
  name: string;
  path: string;
  branch: string;
  baseBranch: string;
  copiedIncludes: string[];
  symlinkedDeps: string[];
  note: string;
}

export interface MergeWorktreeResult {
  name: string;
  branch: string;
  targetBranch: string;
  merged: boolean;
  removedAfter: boolean;
  summary: string;
}

export interface RemoveWorktreeResult {
  name: string;
  path: string;
  branch: string;
  removed: boolean;
  branchDeleted: boolean;
}

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function getWorktreeConfigPath(): string {
  return path.join(getAgentDir(), "worktree-helper.json");
}

export function loadWorktreeConfig(): WorktreeConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(getWorktreeConfigPath(), "utf8"));
    if (raw && typeof raw.enabled === "boolean") return { enabled: raw.enabled };
  } catch {}
  return { enabled: true };
}

export function saveWorktreeConfig(cfg: WorktreeConfig): void {
  const p = getWorktreeConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ enabled: Boolean(cfg.enabled) }, null, 2) + "\n", "utf8");
}

export function resolveWorktreeEnabled(): { enabled: boolean; source: "env" | "config" | "default" } {
  const envVal = process.env.PI_WORKTREE;
  if (envVal !== undefined && envVal.trim() !== "") {
    const lower = envVal.trim().toLowerCase();
    if (lower === "0" || lower === "false" || lower === "off" || lower === "no") {
      return { enabled: false, source: "env" };
    }
    if (lower === "1" || lower === "true" || lower === "on" || lower === "yes") {
      return { enabled: true, source: "env" };
    }
  }
  if (fs.existsSync(getWorktreeConfigPath())) {
    return { enabled: loadWorktreeConfig().enabled, source: "config" };
  }
  return { enabled: true, source: "default" };
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function resolveGitRoots(cwd: string): { repoRoot: string; commonDir: string; currentBranch: string } {
  try {
    const repoRoot = fs.realpathSync(git(["rev-parse", "--show-toplevel"], cwd));
    const commonRaw = git(["rev-parse", "--git-common-dir"], cwd);
    const commonDir = fs.realpathSync(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(cwd, commonRaw));
    let currentBranch = "";
    try {
      currentBranch = git(["branch", "--show-current"], cwd);
    } catch {}
    if (!currentBranch) {
      currentBranch = git(["rev-parse", "--short", "HEAD"], cwd);
    }
    return { repoRoot, commonDir, currentBranch };
  } catch (err: any) {
    throw new Error(`Not inside a git repository (or no initial commit yet): ${err?.message || String(err)}`);
  }
}

export function sanitizeWorktreeSlug(name: string): string {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!slug || slug.includes("..") || slug.length > 64) {
    throw new Error(`Invalid worktree name "${name}". Use short letters/numbers/hyphens (e.g., "task-auth").`);
  }
  return slug;
}

/**
 * Adds `.pi/worktrees/` to `<git-common-dir>/info/exclude` so worktrees NEVER dirty `git status`
 * or modify the repo's tracked `.gitignore`.
 */
function ensureExcludedEntries(commonDir: string, entries: string[]): void {
  const excludePath = path.join(commonDir, "info", "exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  let existing = "";
  try {
    existing = fs.readFileSync(excludePath, "utf8");
  } catch {}
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAdd = entries.filter((e) => !existingLines.has(e));
  if (toAdd.length > 0) {
    const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludePath, `${existing}${sep}${toAdd.join("\n")}\n`, "utf8");
  }
}

function copyWorktreeIncludes(repoRoot: string, wtPath: string): string[] {
  const incPath = path.join(repoRoot, ".worktreeinclude");
  if (!fs.existsSync(incPath)) return [];
  const copied: string[] = [];
  const lines = fs.readFileSync(incPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const rel = raw.trim();
    if (!rel || rel.startsWith("#")) continue;
    const src = path.resolve(repoRoot, rel);
    if (src !== repoRoot && !src.startsWith(repoRoot + path.sep)) continue;
    if (!fs.existsSync(src)) continue;
    try {
      const realSrc = fs.realpathSync(src);
      if (realSrc !== repoRoot && !realSrc.startsWith(repoRoot + path.sep)) continue;
    } catch {
      continue;
    }
    const dst = path.resolve(wtPath, rel);
    if (!dst.startsWith(wtPath + path.sep)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, force: false });
    copied.push(rel);
  }
  return copied;
}

function symlinkHeavyDeps(repoRoot: string, wtPath: string): string[] {
  const linked: string[] = [];
  for (const dep of ["node_modules", ".venv", "venv"]) {
    const src = path.join(repoRoot, dep);
    const dst = path.join(wtPath, dep);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        fs.symlinkSync(src, dst, "dir");
        linked.push(dep);
      } catch {}
    }
  }
  return linked;
}

export function createWorktree(
  cwd: string,
  opts: { name: string; baseBranch?: string; branchName?: string; symlinkDeps?: boolean },
): CreateWorktreeResult {
  const { repoRoot, commonDir, currentBranch } = resolveGitRoots(cwd);
  const slug = sanitizeWorktreeSlug(opts.name);
  const baseBranch = (opts.baseBranch || currentBranch || "HEAD").trim();
  const branch = (opts.branchName || `wt/${slug}`).trim();

  ensureExcludedEntries(commonDir, [".pi/worktrees/"]);
  const wtRoot = path.join(repoRoot, ".pi", "worktrees");
  fs.mkdirSync(wtRoot, { recursive: true });
  const wtPath = path.join(wtRoot, slug);
  if (fs.existsSync(wtPath)) {
    throw new Error(`Worktree "${slug}" already exists at ${wtPath}.`);
  }

  git(["worktree", "add", "-b", branch, wtPath, baseBranch], repoRoot);

  const copiedIncludes = copyWorktreeIncludes(repoRoot, wtPath);
  const symlinkedDeps = opts.symlinkDeps === false ? [] : symlinkHeavyDeps(repoRoot, wtPath);
  // Trailing-slash patterns like `node_modules/` in .gitignore do NOT ignore symlinks in git!
  // Add exact symlink names to <git-common-dir>/info/exclude so worktree `git status` stays clean
  // and `git add -A` inside a worktree never accidentally commits a dependency symlink.
  if (symlinkedDeps.length > 0) {
    ensureExcludedEntries(commonDir, symlinkedDeps);
  }

  return {
    name: slug,
    path: wtPath,
    branch,
    baseBranch,
    copiedIncludes,
    symlinkedDeps,
    note:
      "Pass this path as `cwd` to subagent({ agent: 'implementer', cwd: '...' }) for conflict-free parallel execution. Note: worktrees isolate files, not localhost ports or external DBs.",
  };
}

export function listWorktrees(cwd: string): WorktreeEntry[] {
  const { repoRoot, currentBranch } = resolveGitRoots(cwd);
  const raw = git(["worktree", "list", "--porcelain"], repoRoot);
  const blocks = raw.split(/\n\n+/).filter((b) => b.trim());
  const out: WorktreeEntry[] = [];

  for (const b of blocks) {
    let wtPath = "";
    let head = "";
    let branch = "";
    for (const line of b.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim().slice(0, 10);
      else if (line.startsWith("branch ")) branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
    if (!wtPath) continue;
    const isMain = path.resolve(wtPath) === repoRoot;
    let dirtyCount = 0;
    try {
      const st = git(["status", "--porcelain"], wtPath);
      dirtyCount = st ? st.split(/\r?\n/).filter(Boolean).length : 0;
    } catch {}

    let unmergedCommits = 0;
    if (!isMain && branch && currentBranch && branch !== currentBranch) {
      try {
        const log = git(["rev-list", "--count", `${currentBranch}..${branch}`], repoRoot);
        unmergedCommits = Number.parseInt(log, 10) || 0;
      } catch {}
    }

    out.push({
      name: isMain ? "(main)" : path.basename(wtPath),
      path: wtPath,
      branch: branch || "(detached)",
      head,
      isMain,
      dirtyCount,
      unmergedCommits,
    });
  }
  return out;
}

function findManagedWorktree(cwd: string, name: string): WorktreeEntry {
  const slug = sanitizeWorktreeSlug(name);
  const entries = listWorktrees(cwd);
  const match = entries.find((e) => !e.isMain && e.name === slug);
  if (!match) {
    throw new Error(`Managed worktree "${slug}" not found. Run git_worktree(action="list") to inspect active worktrees.`);
  }
  return match;
}

export function mergeWorktree(
  cwd: string,
  opts: { name: string; targetBranch?: string; removeAfter?: boolean },
): MergeWorktreeResult {
  const { repoRoot, currentBranch } = resolveGitRoots(cwd);
  const wt = findManagedWorktree(cwd, opts.name);

  if (wt.dirtyCount > 0) {
    throw new Error(
      `Worktree "${wt.name}" has ${wt.dirtyCount} uncommitted change(s). Commit or discard them inside ${wt.path} before merging.`,
    );
  }

  const targetBranch = (opts.targetBranch || currentBranch).trim();
  if (targetBranch !== currentBranch) {
    throw new Error(
      `Current checkout is on "${currentBranch}", not "${targetBranch}". Switch to "${targetBranch}" first before merging "${wt.branch}".`,
    );
  }

  // Check primary checkout cleanliness before merging
  const mainDirty = git(["status", "--porcelain"], repoRoot);
  if (mainDirty) {
    throw new Error(
      `Primary checkout has uncommitted changes; commit or stash them before merging worktree "${wt.name}".`,
    );
  }

  try {
    git(["merge", "--no-ff", wt.branch, "-m", `Merge worktree ${wt.branch} into ${targetBranch}`], repoRoot);
  } catch (err: any) {
    // Abort conflicted merge cleanly so primary checkout never gets stuck in half-merged state!
    try {
      git(["merge", "--abort"], repoRoot);
    } catch {}
    throw new Error(
      `Merge conflict merging "${wt.branch}" into "${targetBranch}" (merge aborted cleanly). Resolve conflicts manually or rebase "${wt.branch}". Details: ${String(err?.stderr || err?.message || err).slice(0, 240)}`,
    );
  }

  let removedAfter = false;
  if (opts.removeAfter) {
    removeWorktree(cwd, { name: wt.name, force: false });
    removedAfter = true;
  }

  return {
    name: wt.name,
    branch: wt.branch,
    targetBranch,
    merged: true,
    removedAfter,
    summary: `Merged "${wt.branch}" into "${targetBranch}" cleanly${removedAfter ? " and removed worktree" : ""}.`,
  };
}

export function removeWorktree(
  cwd: string,
  opts: { name: string; force?: boolean },
): RemoveWorktreeResult {
  const { repoRoot } = resolveGitRoots(cwd);
  const wt = findManagedWorktree(cwd, opts.name);

  // Fail-closed cleanup: NEVER destroy dirty or unmerged worktrees unless force=true!
  if (!opts.force) {
    if (wt.dirtyCount > 0) {
      throw new Error(
        `Refusing to remove dirty worktree "${wt.name}" (${wt.dirtyCount} uncommitted file(s) in ${wt.path}). Commit/merge first or pass force=true after confirming data discard.`,
      );
    }
    if (wt.unmergedCommits > 0) {
      throw new Error(
        `Refusing to remove unmerged worktree "${wt.name}" (${wt.unmergedCommits} commit(s) on "${wt.branch}" not in current branch). Merge first or pass force=true to discard.`,
      );
    }
  }

  // Unlink symlinked heavy deps first so git worktree remove doesn't trip on untracked symlinks
  for (const dep of ["node_modules", ".venv", "venv"]) {
    const p = path.join(wt.path, dep);
    try {
      if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p);
    } catch {}
  }

  const removeArgs = opts.force ? ["worktree", "remove", "--force", wt.path] : ["worktree", "remove", wt.path];
  git(removeArgs, repoRoot);
  git(["worktree", "prune"], repoRoot);

  let branchDeleted = false;
  if (wt.branch && wt.branch !== "(detached)") {
    try {
      git(["branch", opts.force ? "-D" : "-d", wt.branch], repoRoot);
      branchDeleted = true;
    } catch {}
  }

  return {
    name: wt.name,
    path: wt.path,
    branch: wt.branch,
    removed: true,
    branchDeleted,
  };
}

export function pruneWorktrees(cwd: string): string {
  const { repoRoot } = resolveGitRoots(cwd);
  git(["worktree", "prune"], repoRoot);
  return "Pruned stale git worktree administrative metadata cleanly.";
}
