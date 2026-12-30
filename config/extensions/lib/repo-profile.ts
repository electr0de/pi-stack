import { execSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface RepoProfile {
  repoId: string;
  repoRoot: string;
  manifestFingerprint: string;
  ecosystems: string[];
  discoveredTestCommands: string[];
  defaultBranch: string | null;
  forbidsCommits: boolean;
  hasGraphify: boolean;
  hasFrontendMarkers: boolean;
  hasNextOrNuxt: boolean;
  agentsNotesSummary: string;
  summary: string;
}

export interface LearnedRepoProfile {
  version: 1;
  repoRoot: string;
  manifestFingerprint: string;
  verifiedTestCommands: string[];
  verifiedBrowserCommands: string[];
  nonUiPaths: string[];
  uiPaths: string[];
  updatedAt: string;
}

const DEFAULT_READ_ONLY_AGENTS = new Set([
  "researcher",
  "red-team",
  "code-reviewer",
  "spec-reviewer",
]);

const MAX_PROFILE_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Deterministic hard floor: commands that can NEVER count as verifying code edits
// Uses (?=\s|$) instead of \b so non-word tokens like `:`, `[`, `[[`, `((` match cleanly.
const NOOP_HEAD_RE =
  /^(?:\S*\/)?(?:echo|printf|true|false|:|ls|ll|la|cat|pwd|head|tail|grep|egrep|fgrep|rg|ag|find|fd|wc|stat|file|which|whereis|type|date|whoami|id|uname|env|printenv|sleep|cd|mkdir|rmdir|rm|cp|mv|touch|chmod|chown|ln|tree|du|df|ps|top|sed|awk|cut|sort|uniq|tr|xargs|test|\[|\[\[|\(\(|curl|wget|gh|docker|podman|graphify|git(?:\s+(?:-C\s+\S+|--no-pager|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|-[a-zA-Z]+))*\s+(?:status|diff|log|show|branch|rev-parse|add|commit|push|pull|fetch|checkout|switch|merge|rebase|stash|tag|worktree|remote|config)|(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|ci|update)|(?:uv|pip|pip3)\s+(?:sync|pip|install|venv))(?=\s|$)/i;

// Bare interpreters / wrappers that must NEVER be cached as a reusable verified test prefix
const BARE_INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "node", "nodejs", "deno", "bun",
  "python", "python3", "pypy", "ruby", "perl", "php", "java", "go", "cargo",
  "npm", "pnpm", "yarn", "npx", "uv", "poetry", "pipenv", "pdm", "hatch",
  "make", "just", "task", "curl", "wget", "git", "gh", "docker", "podman", "env", "command",
]);

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function getWorkflowGateStorageRoot(): string {
  return path.join(getAgentDir(), "workflow-gate");
}

export function resolveRepoKey(cwd: string): { repoId: string; worktreeId: string; repoRoot: string } {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  let keySource = resolvedCwd;
  let repoRoot = resolvedCwd;
  try {
    const topLevel = execSync("git rev-parse --show-toplevel", {
      cwd: resolvedCwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    if (topLevel) repoRoot = path.resolve(topLevel);
  } catch {
    // Non-git directory
  }
  try {
    const commonDir = execSync("git rev-parse --git-common-dir", {
      cwd: resolvedCwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    if (commonDir) {
      const absCommon = path.isAbsolute(commonDir)
        ? path.resolve(commonDir)
        : path.resolve(resolvedCwd, commonDir);
      // Strip trailing `/.git` so repoId stays identical before and after `git init`,
      // while linked worktrees (whose commonDir is `<main-repo>/.git`) still share repoId.
      keySource = path.basename(absCommon) === ".git" ? path.dirname(absCommon) : absCommon;
    }
  } catch {
    // Non-git directory: fall back to resolvedCwd
  }
  const repoId = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const worktreeId = crypto.createHash("sha256").update(repoRoot).digest("hex").slice(0, 16);
  return { repoId, worktreeId, repoRoot };
}

export function getRepoStorageDir(cwd: string): string {
  const { repoId } = resolveRepoKey(cwd);
  return path.join(getWorkflowGateStorageRoot(), repoId);
}

export function getWorktreeStatePath(cwd: string): string {
  const { repoId, worktreeId } = resolveRepoKey(cwd);
  return path.join(getWorkflowGateStorageRoot(), repoId, `state-${worktreeId}.json`);
}

function readBounded(filePath: string, maxBytes = 32768): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const fd = fs.openSync(filePath, "r");
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function addUniq(arr: string[], val: string): void {
  const cleaned = val.trim();
  if (cleaned && !arr.includes(cleaned)) arr.push(cleaned);
}

function detectDefaultBranch(root: string): string | null {
  try {
    const sym = execSync("git symbolic-ref --short refs/remotes/origin/HEAD", {
      cwd: root,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    if (sym) {
      return sym.replace(/^origin\//, "").trim() || null;
    }
  } catch {
    // No remote origin/HEAD configured
  }
  try {
    const cfg = execSync("git config --get init.defaultBranch", {
      cwd: root,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    if (cfg) return cfg;
  } catch {
    // ignore
  }
  return null;
}

export function discoverRepoProfile(cwd: string): RepoProfile {
  const { repoId, repoRoot } = resolveRepoKey(cwd);
  const root = repoRoot;
  const ecosystems: string[] = [];
  const discoveredTestCommands: string[] = [];
  const hash = crypto.createHash("sha256");

  const hashFile = (name: string, content: string | null) => {
    if (content !== null) {
      hash.update(name + "\0" + content.slice(0, 8192) + "\0");
    }
  };

  let hasFrontendMarkers = false;
  let hasNextOrNuxt = false;

  // 1. package.json
  const pkgRaw = readBounded(path.join(root, "package.json"));
  hashFile("package.json", pkgRaw);
  if (pkgRaw) {
    ecosystems.push("node");
    try {
      const pkg = JSON.parse(pkgRaw);
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      for (const [k, v] of Object.entries(scripts)) {
        // Reject script keys containing whitespace, quotes, or control chars (prompt-injection / shell safety)
        if (!/^[a-zA-Z0-9:._-]+$/.test(k)) continue;
        const val = String(v ?? "");
        if (/(?:^|:|-|_)tests?(?:$|:|-|_)|(?:^|:|-|_)specs?(?:$|:|-|_)|^check$|^ci$/i.test(k) ||
            /\b(?:vitest|jest|mocha|playwright|cypress|ava|tap|node\s+--test|pytest)\b/i.test(val)) {
          if (k === "test") {
            addUniq(discoveredTestCommands, "npm test");
            addUniq(discoveredTestCommands, "pnpm test");
            addUniq(discoveredTestCommands, "yarn test");
            addUniq(discoveredTestCommands, "bun test");
          } else {
            addUniq(discoveredTestCommands, `npm run ${k}`);
            addUniq(discoveredTestCommands, `pnpm ${k}`);
            addUniq(discoveredTestCommands, `pnpm run ${k}`);
            addUniq(discoveredTestCommands, `yarn ${k}`);
            addUniq(discoveredTestCommands, `bun run ${k}`);
          }
        }
      }
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const depKeys = Object.keys(allDeps);
      if (depKeys.some((d) => /^(?:react|vue|svelte|next|nuxt|vite|astro|solid-js|@angular\/core|tailwindcss)$/.test(d))) {
        hasFrontendMarkers = true;
      }
      if (depKeys.some((d) => /^(?:next|nuxt)$/.test(d))) {
        hasNextOrNuxt = true;
      }
    } catch {
      // Malformed package.json: ignore gracefully
    }
  }

  for (const cfg of ["next.config.js", "next.config.mjs", "next.config.ts", "nuxt.config.ts", "nuxt.config.js"]) {
    if (fs.existsSync(path.join(root, cfg))) {
      hasNextOrNuxt = true;
      hasFrontendMarkers = true;
      hash.update(cfg + "\0");
    }
  }

  // 2. Makefile / justfile / Taskfile.yml
  const makefile = readBounded(path.join(root, "Makefile"));
  hashFile("Makefile", makefile);
  if (makefile) {
    for (const m of makefile.matchAll(/^((?:test|check|spec)[a-z0-9_-]*)\s*:/gim)) {
      addUniq(discoveredTestCommands, `make ${m[1]}`);
    }
  }

  const justfile = readBounded(path.join(root, "justfile")) ?? readBounded(path.join(root, "Justfile"));
  hashFile("justfile", justfile);
  if (justfile) {
    for (const m of justfile.matchAll(/^((?:test|check|spec)[a-z0-9_-]*)\s*(?:[^:=\n]*):/gim)) {
      addUniq(discoveredTestCommands, `just ${m[1]}`);
    }
  }

  const taskfile = readBounded(path.join(root, "Taskfile.yml")) ?? readBounded(path.join(root, "Taskfile.yaml"));
  hashFile("Taskfile.yml", taskfile);
  if (taskfile) {
    for (const m of taskfile.matchAll(/^\s{2}((?:test|check|spec)[a-z0-9_-]*)\s*:/gim)) {
      addUniq(discoveredTestCommands, `task ${m[1]}`);
    }
  }

  // 3. Python
  const pyproject = readBounded(path.join(root, "pyproject.toml"));
  hashFile("pyproject.toml", pyproject);
  const hasManagePy = fs.existsSync(path.join(root, "manage.py"));
  if (pyproject || fs.existsSync(path.join(root, "pytest.ini")) || fs.existsSync(path.join(root, "setup.py")) || hasManagePy) {
    ecosystems.push("python");
    addUniq(discoveredTestCommands, "pytest");
    addUniq(discoveredTestCommands, "python -m pytest");
    addUniq(discoveredTestCommands, "python -m unittest");
    if (pyproject && /\btox\b/i.test(pyproject)) addUniq(discoveredTestCommands, "tox");
    if (pyproject && /\bnox\b/i.test(pyproject)) addUniq(discoveredTestCommands, "nox");
    if (hasManagePy) {
      addUniq(discoveredTestCommands, "python manage.py test");
      addUniq(discoveredTestCommands, "python3 manage.py test");
      hash.update("manage.py\0");
    }
  }

  // 4. Go / Rust / Dart-Flutter / Swift / Bazel / PHP / Ruby
  if (fs.existsSync(path.join(root, "go.mod"))) {
    ecosystems.push("go");
    addUniq(discoveredTestCommands, "go test");
    hash.update("go.mod\0");
  }
  if (fs.existsSync(path.join(root, "Cargo.toml"))) {
    ecosystems.push("rust");
    addUniq(discoveredTestCommands, "cargo test");
    hash.update("Cargo.toml\0");
  }
  if (fs.existsSync(path.join(root, "pubspec.yaml"))) {
    ecosystems.push("flutter");
    addUniq(discoveredTestCommands, "flutter test");
    addUniq(discoveredTestCommands, "dart test");
    hasFrontendMarkers = true;
    hash.update("pubspec.yaml\0");
  }
  if (fs.existsSync(path.join(root, "Package.swift"))) {
    ecosystems.push("swift");
    addUniq(discoveredTestCommands, "swift test");
    hash.update("Package.swift\0");
  }
  if (fs.existsSync(path.join(root, "BUILD.bazel")) || fs.existsSync(path.join(root, "MODULE.bazel")) || fs.existsSync(path.join(root, "WORKSPACE"))) {
    ecosystems.push("bazel");
    addUniq(discoveredTestCommands, "bazel test");
    hash.update("bazel\0");
  }
  if (fs.existsSync(path.join(root, "composer.json"))) {
    ecosystems.push("php");
    addUniq(discoveredTestCommands, "composer test");
    addUniq(discoveredTestCommands, "phpunit");
    if (fs.existsSync(path.join(root, "artisan"))) addUniq(discoveredTestCommands, "php artisan test");
    hash.update("composer.json\0");
  }
  if (fs.existsSync(path.join(root, "Gemfile"))) {
    ecosystems.push("ruby");
    addUniq(discoveredTestCommands, "rspec");
    addUniq(discoveredTestCommands, "rails test");
    addUniq(discoveredTestCommands, "rake test");
    hash.update("Gemfile\0");
  }

  // Check for frontend directories / index.html
  if (!hasFrontendMarkers) {
    for (const hint of ["public/index.html", "src/public/index.html", "index.html", "src/App.tsx", "src/App.jsx", "src/App.vue"]) {
      if (fs.existsSync(path.join(root, hint))) {
        hasFrontendMarkers = true;
        break;
      }
    }
  }

  const hasGraphify = fs.existsSync(path.join(root, "graphify-out", "GRAPH_REPORT.md"));
  const defaultBranch = detectDefaultBranch(root);
  const agentsRaw = readBounded(path.join(root, "AGENTS.md"), 4096);
  const agentsNotesSummary = agentsRaw
    ? agentsRaw.split(/\r?\n/).slice(0, 40).join("\n").slice(0, 1400)
    : "";
  const forbidsCommits = /\b(?:never|do\s+not|don'?t)\s+(?:run\s+)?(?:git\s+)?commits?\b/i.test(
    agentsNotesSummary,
  );

  // Compact directory listing (top-level only) for Decision Judge context
  let topEntries: string[] = [];
  try {
    topEntries = fs
      .readdirSync(root)
      .filter((e) => !e.startsWith(".") && e !== "node_modules" && e !== ".venv")
      .slice(0, 20);
  } catch {
    // ignore
  }

  const summaryLines = [
    `ecosystems: ${ecosystems.length > 0 ? ecosystems.join(", ") : "unknown"}`,
    `top_entries: ${topEntries.join(", ") || "(empty)"}`,
    `discovered_tests: ${discoveredTestCommands.slice(0, 10).join(" | ") || "(none detected)"}`,
    `default_branch: ${defaultBranch || "main/master"}`,
    `forbids_commits: ${forbidsCommits}`,
    `frontend_markers: ${hasFrontendMarkers}${hasNextOrNuxt ? " (next/nuxt)" : ""}`,
    `graphify: ${hasGraphify}`,
  ];

  return {
    repoId,
    repoRoot,
    manifestFingerprint: hash.digest("hex").slice(0, 16),
    ecosystems,
    discoveredTestCommands,
    defaultBranch,
    forbidsCommits,
    hasGraphify,
    hasFrontendMarkers,
    hasNextOrNuxt,
    agentsNotesSummary,
    summary: summaryLines.join("\n"),
  };
}

export function loadLearnedProfile(cwd: string, currentFingerprint: string): LearnedRepoProfile {
  const dir = getRepoStorageDir(cwd);
  const filePath = path.join(dir, "profile.json");
  const { repoRoot } = resolveRepoKey(cwd);
  const fresh: LearnedRepoProfile = {
    version: 1,
    repoRoot,
    manifestFingerprint: currentFingerprint,
    verifiedTestCommands: [],
    verifiedBrowserCommands: [],
    nonUiPaths: [],
    uiPaths: [],
    updatedAt: new Date().toISOString(),
  };

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || raw.version !== 1) return fresh;
    const age = Date.now() - Date.parse(String(raw.updatedAt || ""));
    if (!Number.isFinite(age) || age > MAX_PROFILE_AGE_MS) return fresh;
    // Auto-invalidate verified test commands if repo manifests changed; keep explicit nonUiPaths/uiPaths unless expired
    const sameManifest = raw.manifestFingerprint === currentFingerprint;
    return {
      version: 1,
      repoRoot,
      manifestFingerprint: currentFingerprint,
      verifiedTestCommands: sameManifest && Array.isArray(raw.verifiedTestCommands)
        ? raw.verifiedTestCommands.filter((x: unknown) => typeof x === "string" && !isNoOpCommand(x))
        : [],
      verifiedBrowserCommands: sameManifest && Array.isArray(raw.verifiedBrowserCommands)
        ? raw.verifiedBrowserCommands.filter((x: unknown) => typeof x === "string" && !isNoOpCommand(x))
        : [],
      nonUiPaths: Array.isArray(raw.nonUiPaths)
        ? raw.nonUiPaths.filter((x: unknown) => typeof x === "string")
        : [],
      uiPaths: Array.isArray(raw.uiPaths)
        ? raw.uiPaths.filter((x: unknown) => typeof x === "string")
        : [],
      updatedAt: String(raw.updatedAt || new Date().toISOString()),
    };
  } catch {
    return fresh;
  }
}

export function saveLearnedProfile(cwd: string, profile: LearnedRepoProfile): void {
  try {
    const dir = getRepoStorageDir(cwd);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, "profile.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    const next: LearnedRepoProfile = {
      ...profile,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Non-fatal if home dir is read-only
  }
}

export function clearLearnedProfile(cwd: string): void {
  try {
    const dir = getRepoStorageDir(cwd);
    fs.rmSync(path.join(dir, "profile.json"), { force: true });
  } catch {
    // ignore
  }
}

export function isSafeCacheableCommandPrefix(prefix: string, executedCommand: string): boolean {
  const p = String(prefix || "").replace(/\s+/g, " ").trim();
  if (!p || p.length > 100 || /[\r\n;|&`$<>]/.test(p) || isNoOpCommand(p)) return false;
  const tokens = p.split(" ").filter(Boolean);
  if (tokens.length === 0) return false;
  const base0 = path.basename(tokens[0]).toLowerCase();
  // Never cache a bare interpreter or single-word generic binary (must be >=2 tokens or explicit ./script path)
  if (tokens.length === 1 && (BARE_INTERPRETERS.has(base0) || (!tokens[0].startsWith("./") && !tokens[0].startsWith("/")))) {
    return false;
  }
  // Must be a literal prefix of the normalized executed command (after stripping leading cd/env)
  const normExec = String(executedCommand || "")
    .replace(/^\(\s*/, "")
    .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const pLower = p.toLowerCase();
  return normExec === pLower || normExec.startsWith(pLower + " ");
}

export function isNoOpCommand(command: string): boolean {
  const raw = String(command || "").trim();
  if (!raw) return true;
  // Reject explicit failure-masking chains
  if (/(?:\|\||;)\s*(?:true|:)\s*$/i.test(raw)) return true;
  // Strip leading subshell paren, `cd <dir> &&`, env/VAR=VAL, and transparent shell wrappers
  let head = raw
    .replace(/^\(\s*/, "")
    .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "")
    .trim();
  while (true) {
    const next = head
      .replace(/^(?:env|command|builtin|time|nohup|nice|exec)\s+(?:-[a-zA-Z0-9-]+\s+)*/i, "")
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/, "");
    if (next === head) break;
    head = next;
  }
  if (!head) return true;
  if (NOOP_HEAD_RE.test(head)) return true;
  // Reject trivial inline evals like `node -e 0`, `python3 -c pass` unless invoking test runners
  if (/^(?:\S*\/)?node\s+(?:-[a-zA-Z]+\s+)*-e\b/i.test(head) && !/--test\b/.test(head)) return true;
  if (/^(?:\S*\/)?python3?(?:\.\d+)?\s+(?:-[a-zA-Z]+\s+)*-c\b/i.test(head) && !/\b(?:pytest|unittest)\b/i.test(head)) return true;
  return false;
}

/**
 * Dynamically checks whether a subagent is read-only by inspecting trusted user/package `.md` frontmatter `tools:` list.
 * Any agent whose declared tools omit `write` and `edit` is classified as read-only.
 */
export function isReadOnlyAgent(agentName: string, _cwd: string): boolean {
  const clean = String(agentName || "").trim();
  if (!clean) return false;
  if (DEFAULT_READ_ONLY_AGENTS.has(clean)) return true;
  // Reject path traversal in agent name
  if (clean.includes("/") || clean.includes("\\") || clean.includes("..")) return false;

  const agentDir = getAgentDir();
  // Only trust user-level and installed-package agent definitions (never untrusted repo .pi/agents/ shadowing)
  const candidates = [
    path.join(agentDir, "agents", `${clean}.md`),
    path.join(agentDir, "npm", "node_modules", "pi-superpowers-plus", "agents", `${clean}.md`),
  ];

  for (const p of candidates) {
    const txt = readBounded(p, 4096);
    if (!txt) continue;
    const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const toolsLine = fm[1].match(/^tools\s*:\s*(.+)$/im);
    if (!toolsLine) return false; // Unspecified tools means full default tools (mutating)
    const stripped = toolsLine[1].trim().replace(/^\[|\]$/g, "");
    const tools = stripped
      .split(",")
      .map((t) => t.trim().replace(/^['"]|['"]$/g, "").toLowerCase())
      .filter(Boolean);
    if (tools.length === 0) return false;
    const hasMutating = tools.some((t) => t === "write" || t === "edit");
    return !hasMutating;
  }
  return false;
}
