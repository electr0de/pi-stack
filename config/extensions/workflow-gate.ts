import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PHASES = ["brainstorm", "plan", "execute", "verify", "review", "finish"] as const;
export type Phase = (typeof PHASES)[number];
export type PhaseStatus = "pending" | "active" | "complete";

export interface WorkflowGateState {
  version: 1;
  phases: Record<Phase, PhaseStatus>;
  currentPhase: Phase | null;
  artifacts: Partial<Record<Phase, string>>;
  codeEdited: boolean;
  uiEdited: boolean;
  verified: boolean;
  browserVerified: boolean;
  reviewed: boolean;
  testFileTouched: boolean;
  testRunSeen: boolean;
  redRunObserved: boolean;
  tddWarned: boolean;
  branchWarned: boolean;
  brainstormApproved: boolean;
  trivialBypass?: boolean;
  planTotalTasks: number;
  planCompletedIndices: number[];
  lastTestCommand?: string;
  lastReviewSource?: string;
}

const VALID_STATUSES = new Set<PhaseStatus>(["pending", "active", "complete"]);

const CODE_EXTS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".dart", ".ex", ".exs", ".go", ".java", ".js",
  ".jsx", ".kt", ".kts", ".lua", ".mjs", ".cjs", ".php", ".py", ".rb", ".rs",
  ".scala", ".sh", ".swift", ".ts", ".tsx", ".vue", ".svelte", ".zig",
  ".html", ".css", ".scss", ".less",
]);

const UI_EXTS = new Set([".html", ".css", ".scss", ".less", ".jsx", ".tsx", ".vue", ".svelte"]);

const CONFIG_BASENAMES = new Set([
  "package.json",
  "makefile",
  "dockerfile",
  "cargo.toml",
  "pyproject.toml",
  "go.mod",
  "gemfile",
  "composer.json",
]);

const SKILL_TO_PHASE: Record<string, Phase> = {
  brainstorming: "brainstorm",
  "systematic-debugging": "brainstorm",
  "writing-plans": "plan",
  "executing-plans": "execute",
  "subagent-driven-development": "execute",
  "verification-before-completion": "verify",
  "requesting-code-review": "review",
  "ponytail-review": "review",
  "ponytail-audit": "review",
  "finishing-a-development-branch": "finish",
};

const REVIEWER_AGENTS = new Set(["red-team", "code-reviewer", "spec-reviewer"]);
const READ_ONLY_SUBAGENTS = new Set(["researcher", "red-team", "code-reviewer", "spec-reviewer"]);

// Anchored to command position (after splitting compound commands & stripping env prefixes)
const TEST_COMMAND_HEAD_PATTERNS: RegExp[] = [
  /^(?:\S*\/)?(?:npm|pnpm|yarn|bun)\s+(?:-r\s+)?(?:run\s+)?test(?:\s|$)/i,
  /^(?:\S*\/)?(?:npx|pnpm\s+exec|bunx)\s+(?:vitest|jest|mocha|ava|playwright|cypress)(?:\s|$)/i,
  /^(?:\S*\/)?(?:vitest|jest|pytest|rspec|phpunit|ctest|bats)(?:\s|$)/i,
  /^(?:\S*\/)?python3?(?:\.\d+)?\s+-m\s+(?:unittest|pytest)(?:\s|$)/i,
  /^(?:\S*\/)?go\s+test(?:\s|$)/i,
  /^(?:\S*\/)?cargo\s+test(?:\s|$)/i,
  /^(?:\S*\/)?dotnet\s+test(?:\s|$)/i,
  /^(?:\S*\/)?(?:mvn|gradle|\.\/gradlew)\s+test(?:\s|$)/i,
  /^(?:\S*\/)?mix\s+test(?:\s|$)/i,
  /^(?:\S*\/)?zig\s+build\s+test(?:\s|$)/i,
  /^(?:\S*\/)?make\s+test(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*--test(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*(?:[^\s;|&]*\/)?tests?\/[^\s;|&]+\.(?:m?js|cjs|ts)(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*[^\s;|&]*\.test\.(?:m?js|cjs|ts)(?:\s|$)/i,
  /^(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[^\s;|&]*\/)?test[^\s;|&]*\.sh(?:\s|$)/i,
];

const NON_EXEC_TEST_FLAGS =
  /(?:^|\s)(?:--version|-V|--help|-h|--collect-only|--list-?tests|--dry-run)(?:\s|$)/;

// Summary-line failure patterns used when output is piped, chained (|| true / ; true), or exitCode is absent
// (never matches Rust's "16 passed; 0 failed" or benign test names like "3 failed login attempts").
const PIPED_FAIL_PATTERNS: RegExp[] = [
  /\btest result:\s*FAILED\b/i,
  /^FAILED\s*\(/m,
  /^\s*FAIL\s+\S+/m,
  /^\s*(?:Tests?|Test Files?|Test Suites?)\s*:?[^\n]*\b[1-9]\d*\s+failed\b/im,
  /^\s*(?:=+\s*)?[1-9]\d*\s+failed\b/im,
  /\b[1-9]\d*\s+passed[;,]\s*[1-9]\d*\s+failed\b/i,
  /\b0\s+passed[;,]\s*[1-9]\d*\s+failed\b/i,
  /^\s*(?:[#ℹ✖×]\s*)?fail\s+[1-9]\d*\s*$/im,
  /^\s*not ok\s+\d+/m,
  /\bexamples?,\s*[1-9]\d*\s+failures?\b/i,
  /\bFailures:\s*[1-9]\d*\b/,
  /^\s*[1-9]\d*\s+failing\b/im,
  /^AssertionError(?:\s*\[[^\]]+\])?:/m,
];

// Positive pass summary patterns required ONLY when exit code is non-authoritative (piped / `|| true` / absent)
const PIPED_PASS_PATTERNS: RegExp[] = [
  /\b[1-9]\d*\s+(?:passed|passing)\b/i,
  /\b[1-9]\d*\s+assertions?\s+passed\b/i,
  /^\s*(?:[#ℹ✔]\s*)?pass\s+[1-9]\d*\s*$/im,
  /\btest result:\s*ok\b/i,
  /^OK(?:\s*\([^)]*\)|\s*$)/m,
  /^\s*ok\s+\S+/m,
  /\b[1-9]\d*\s+examples?,\s*0\s+failures?\b/i,
  /\bTests run:\s*[1-9]\d*,\s*Failures:\s*0,\s*Errors:\s*0\b/i,
];

export function createInitialState(): WorkflowGateState {
  return {
    version: 1,
    phases: {
      brainstorm: "pending",
      plan: "pending",
      execute: "pending",
      verify: "pending",
      review: "pending",
      finish: "pending",
    },
    currentPhase: null,
    artifacts: {},
    codeEdited: false,
    uiEdited: false,
    verified: false,
    browserVerified: false,
    reviewed: false,
    testFileTouched: false,
    testRunSeen: false,
    redRunObserved: false,
    tddWarned: false,
    branchWarned: false,
    brainstormApproved: false,
    trivialBypass: false,
    planTotalTasks: 0,
    planCompletedIndices: [],
  };
}

export function normalizeState(raw: unknown): WorkflowGateState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return undefined;
  if (!obj.phases || typeof obj.phases !== "object" || Array.isArray(obj.phases)) return undefined;

  const base = createInitialState();
  const rawPhases = obj.phases as Record<string, unknown>;
  for (const phase of PHASES) {
    const val = rawPhases[phase];
    if (typeof val === "string" && VALID_STATUSES.has(val as PhaseStatus)) {
      base.phases[phase] = val as PhaseStatus;
    } else if (val !== undefined) {
      return undefined;
    }
  }

  if (obj.currentPhase === null || obj.currentPhase === undefined) {
    base.currentPhase = null;
  } else if (typeof obj.currentPhase === "string" && (PHASES as readonly string[]).includes(obj.currentPhase)) {
    base.currentPhase = obj.currentPhase as Phase;
  } else {
    return undefined;
  }

  if (obj.artifacts && typeof obj.artifacts === "object" && !Array.isArray(obj.artifacts)) {
    const rawArt = obj.artifacts as Record<string, unknown>;
    for (const phase of PHASES) {
      if (typeof rawArt[phase] === "string" && rawArt[phase]) {
        base.artifacts[phase] = rawArt[phase] as string;
      }
    }
  }

  const boolField = (k: keyof WorkflowGateState) => {
    if (typeof obj[k] === "boolean") (base as any)[k] = obj[k];
  };
  boolField("codeEdited");
  boolField("uiEdited");
  boolField("verified");
  boolField("browserVerified");
  boolField("reviewed");
  boolField("testFileTouched");
  boolField("testRunSeen");
  boolField("redRunObserved");
  boolField("tddWarned");
  boolField("branchWarned");
  boolField("brainstormApproved");
  boolField("trivialBypass");
  // Backward compatibility: older v1 state files already past brainstorm default to approved
  if (
    typeof obj.brainstormApproved !== "boolean" &&
    (base.codeEdited || base.phases.execute !== "pending" || base.phases.plan !== "pending")
  ) {
    base.brainstormApproved = true;
  }

  if (typeof obj.planTotalTasks === "number" && Number.isInteger(obj.planTotalTasks) && obj.planTotalTasks >= 0) {
    base.planTotalTasks = obj.planTotalTasks;
  }
  if (Array.isArray(obj.planCompletedIndices)) {
    const uniq = new Set<number>();
    for (const v of obj.planCompletedIndices) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 0) uniq.add(v);
    }
    base.planCompletedIndices = [...uniq].sort((a, b) => a - b);
  }
  if (typeof obj.lastTestCommand === "string") base.lastTestCommand = obj.lastTestCommand.slice(0, 120);
  if (typeof obj.lastReviewSource === "string") base.lastReviewSource = obj.lastReviewSource.slice(0, 120);

  return base;
}

export function normalizeToolPath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@/, "");
}

/**
 * Resolves a tool path (relative or absolute) into a repo-relative forward-slash path,
 * or returns null if the path lives outside `cwd`.
 */
export function toRepoRelative(rawPath: string, cwd: string): string | null {
  const cleaned = normalizeToolPath(rawPath);
  if (!cleaned) return null;
  const resolvedCwd = path.resolve(cwd);
  const resolvedTarget = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(resolvedCwd, cleaned);
  const rel = path.relative(resolvedCwd, resolvedTarget).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../")) return null;
  return rel.replace(/^\.\//, "");
}

export function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /(^|\/)(?:__tests__|tests?|spec|specs)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(lower) ||
    /(^|\/)test_[^/]+\.[a-z0-9]+$/.test(lower) ||
    /_test\.[a-z0-9]+$/.test(lower)
  );
}

export function isConfigFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.startsWith(".pi/") || lower.startsWith("docs/") || lower.startsWith("graphify-out/")) {
    return false;
  }
  const base = path.basename(lower);
  if (CONFIG_BASENAMES.has(base)) return true;
  if (/^dockerfile\./.test(base)) return true;
  if (/^(?:tsconfig|vitest\.config|jest\.config|eslint\.config|biome)\..+/.test(base)) return true;
  if (lower.startsWith(".github/workflows/")) return true;
  return false;
}

export function isCodeFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (
    lower.startsWith("docs/") ||
    lower.startsWith(".pi/") ||
    lower.startsWith("graphify-out/") ||
    lower.startsWith("node_modules/")
  ) {
    return false;
  }
  const ext = path.extname(lower);
  return CODE_EXTS.has(ext);
}

export function isUiFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (UI_EXTS.has(path.extname(lower))) return true;
  if (isTestFile(lower)) return false;
  return /(^|\/)(?:public|static|frontend|components|pages|views)\/.*\.(?:m?js|ts)$/i.test(lower);
}

/**
 * Splits a shell command line into top-level command segments (outside single/double quotes)
 * on `&&`, `||`, `;`, and newlines, and strips leading `env` / `KEY=VAL` assignments.
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
      // Split on unquoted background '&' (excluding redirections like `>&`, `&>`, `2>&1`)
      if (ch === "&" && prev !== ">" && next !== ">") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
      if (ch === ";" || ch === "\n") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());

  return segments.map((seg) => {
    // Strip leading/trailing subshell parens, `env`, inline `VAR=VALUE`, and runner wrappers
    let s = seg.replace(/^\(\s*/, "").replace(/\s*\)+$/, "");
    while (true) {
      let next = s
        .replace(/^env\s+(?:-[a-zA-Z0-9]+\s+)*/, "")
        .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/, "")
        .replace(/^bundle\s+exec\s+/i, "");
      const runnerMatch = next.match(/^(?:\S*\/)?(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+(.*)$/i);
      if (runnerMatch) {
        let rest = runnerMatch[1];
        while (true) {
          const stripped = rest
            .replace(/^--\s+/, "")
            .replace(/^--(?:extra|group|with|with-editable|directory|project|python|package|env-file)\s+\S+\s+/i, "")
            .replace(/^-[a-zA-Z]\s+(?=(?:-[a-zA-Z]|--))/i, "")
            .replace(/^--[a-z0-9-]+(?:=\S+)?\s+/i, "")
            .replace(/^-[qvs]\s+/i, "");
          if (stripped === rest) break;
          rest = stripped;
        }
        next = rest;
      }
      if (next === s) break;
      s = next;
    }
    return s.trim();
  });
}

/**
 * Returns the first pipeline stage of a segment (before unquoted `|`).
 */
function firstPipeStage(segment: string): { stage: string; piped: boolean } {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "|" && segment[i + 1] !== "|") {
      return { stage: segment.slice(0, i).trim(), piped: true };
    }
  }
  return { stage: segment.trim(), piped: false };
}

export function isExitCodeAuthoritative(command: string): boolean {
  const raw = String(command || "").trim();
  if (!raw || /(?:^|[^&])&\s*$/.test(raw)) return false;
  if (/[;\n]|\|\|/.test(raw)) return false;
  const segments = splitCommandSegments(raw);
  if (segments.length === 1) {
    return !firstPipeStage(segments[0]).piped;
  }
  // Allow `cd <dir> && <single-test-cmd>` (pure && chain with no pipes/semicolons/or)
  if (segments.length === 2 && /^cd\s+\S+/.test(segments[0])) {
    return !firstPipeStage(segments[1]).piped;
  }
  return false;
}

function stripQuotesAndComments(stage: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "#" && (i === 0 || /\s/.test(stage[i - 1]))) break;
      out += ch;
    }
  }
  return out.trim();
}

export function sanitizeCommandSummary(command: string): string {
  const redacted = String(command || "")
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|[^\s]+)/g, "$1=<redacted>")
    .replace(
      /(?:^|\s)(-(?:H|u|p)\b|--(?:header|user|token|key|api-key|secret|password|auth|url)\b)(?:\s*=?\s*)(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
      " $1 <redacted>",
    )
    .replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s"']+/g, "$1<redacted>")
    .replace(/\b((?:Authorization|X-[A-Za-z0-9-]*Key|Api-Key)\s*:\s*|Bearer\s+|Basic\s+)[^\s"']+/gi, "$1<redacted>")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.slice(0, 120);
}

export function isTestCommand(command: string): boolean {
  const segments = splitCommandSegments(String(command || ""));
  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    if (!stage) continue;
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted || NON_EXEC_TEST_FLAGS.test(unquoted)) continue;
    if (TEST_COMMAND_HEAD_PATTERNS.some((re) => re.test(unquoted))) {
      return true;
    }
  }
  return false;
}

export function isPassingTestResult(
  output: string,
  isError: boolean,
  exitCode?: number,
  authoritativeExit = true,
): boolean {
  if (isError) return false;
  if (typeof exitCode === "number" && exitCode !== 0) return false;

  // When the command is a single unpiped, unchained command with exitCode === 0,
  // trust the runner's exit code so benign test titles ("3 failed login attempts") never deadlock.
  if (exitCode === 0 && authoritativeExit) return true;

  // Fail-closed when piped (`| head`/`| tail`), chained (`|| true`), or exitCode is absent:
  // require non-empty output, zero failure summary markers, AND explicit positive pass evidence.
  const trimmed = String(output || "").trim();
  if (!trimmed) return false;
  for (const re of PIPED_FAIL_PATTERNS) {
    if (re.test(trimmed)) return false;
  }
  return PIPED_PASS_PATTERNS.some((re) => re.test(trimmed));
}

export function parseSkillFromText(text: string): string | null {
  const slash = text.match(/\/skill:([a-z0-9-]+)/i);
  if (slash) return slash[1].toLowerCase();
  const xml = text.match(/<skill\s+[^>]*name="([a-z0-9-]+)"/i);
  if (xml) return xml[1].toLowerCase();
  const cmd = text.match(/^\s*\/(ponytail-review|ponytail-audit|security-review)\b/i);
  if (cmd) return cmd[1].toLowerCase();
  return null;
}

export function parseSkillFromReadPath(rawPath: string): string | null {
  const normalized = normalizeToolPath(rawPath).replaceAll("\\", "/");
  const match = normalized.match(/\/skills\/([a-z0-9-]+)\/SKILL\.md$/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Strips Markdown fenced code blocks (``` and ~~~) so quoted format examples never count as verdicts.
 */
function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fence) {
      const open = trimmed.match(/^(`{3,}|~{3,})/);
      if (open) {
        fence = open[1][0].repeat(open[1].length);
        continue;
      }
      kept.push(line);
    } else if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === "") {
      fence = null;
    }
  }
  return kept.join("\n");
}

/**
 * Fail-closed review verdict parser:
 * - Strips fenced code blocks and ignores `>` blockquotes
 * - Evaluates standalone Verdict lines and requires NO contradicting blocker trailer after PASS
 * - Returns "pass" ONLY on exitCode 0 + explicit standalone positive verdict
 */
export function classifyReviewVerdict(text: string, exitCode?: number): "pass" | "block" {
  if (typeof exitCode === "number" && exitCode !== 0) return "block";
  const body = stripFencedCodeBlocks(String(text || "")).trim();
  if (!body) return "block";

  // Match standalone Verdict lines (disallow `>` blockquotes so quoted examples never count)
  const lineRe =
    /^\s*(?:#{1,6}\s+|[-*]\s+)*[*`_]*Verdict[*`_]*\s*(?::|—|-)\s*(?:\r?\n\s*)?([^\n]+)/gim;

  let lastMatch: { value: string; endIndex: number } | null = null;
  for (const m of body.matchAll(lineRe)) {
    const val = (m[1] ?? "").trim();
    if (val && typeof m.index === "number") {
      lastMatch = { value: val, endIndex: m.index + m[0].length };
    }
  }

  if (!lastMatch) return "block";

  if (
    /^[*`"'_\s]*(?:BLOCK(?:ED)?|CHANGES\s+REQUESTED|REQUEST\s+CHANGES|GAPS?|FAIL(?:ED)?)\b/i.test(
      lastMatch.value,
    )
  ) {
    return "block";
  }

  // Positive verdict must be standalone (no trailing disqualifying caveats on same line)
  if (
    !/^[*`"'_\s]*(?:PASS(?:ED)?|APPROVE(?:D)?|MATCH|LGTM|SHIP)[*`"'_.\s!]*$/i.test(lastMatch.value)
  ) {
    return "block";
  }

  // Reject contradicting blocker trailers on subsequent lines after `Verdict: PASS`
  // (ignoring explicit same-line zero-count phrases like "No CRITICAL, HIGH, or MEDIUM findings" or "no blocking issues")
  const trailer = body.slice(lastMatch.endIndex).trim();
  if (trailer) {
    const scrubbed = trailer.replace(
      /\b(?:no|zero|0|none|without)[ \t]+(?:[a-z0-9_/, \t-]{0,35})?\b(?:blocking|critical)[ \t]+(?:(?:or|and|,)[ \t]+[a-z \t,]{0,25})?(?:issues?|findings?|bugs?|vulnerabilities|errors?|blockers?)\b/gi,
      "",
    );
    if (
      /\b(?:BLOCK(?:ED|ING)?|CHANGES\s+REQUESTED|DO\s+NOT\s+MERGE|REJECT(?:ED)?)\b/i.test(scrubbed) ||
      /^\s*(?:#{1,6}\s+|[-*]\s+)?[*`]*CRITICAL[*`]*\s*(?:[:—-]|$)/im.test(scrubbed)
    ) {
      return "block";
    }
  }

  return "pass";
}

export type GitGateAction = "commit" | "push" | "merge" | "pr" | null;

export function detectGitGateAction(command: string): GitGateAction {
  const segments = splitCommandSegments(String(command || ""));
  let detected: GitGateAction = null;
  const priority: Record<Exclude<GitGateAction, null>, number> = {
    commit: 1,
    push: 2,
    merge: 3,
    pr: 4,
  };

  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted) continue;

    let action: GitGateAction = null;
    if (/^gh\s+pr\s+create(?:\s|$)/.test(unquoted) && !/(?:^|\s)--dry-run(?:\s|$)/.test(unquoted)) {
      action = "pr";
    } else if (
      /^git\s+(?:-[a-zA-Z]\s+\S+\s+)*merge(?:\s|$)/.test(unquoted) &&
      !/(?:^|\s)(?:--abort|--continue|--quit|--dry-run|-n)(?:\s|$)/.test(unquoted)
    ) {
      action = "merge";
    } else if (
      /^git\s+(?:-[a-zA-Z]\s+\S+\s+)*push(?:\s|$)/.test(unquoted) &&
      !/(?:^|\s)(?:--dry-run|-n)(?:\s|$)/.test(unquoted)
    ) {
      action = "push";
    } else if (
      /^git\s+(?:-[a-zA-Z]\s+\S+\s+)*commit(?:\s|$)/.test(unquoted) &&
      !/(?:^|\s)(?:--dry-run|-n)(?:\s|$)/.test(unquoted)
    ) {
      action = "commit";
    }

    if (action && (!detected || priority[action] > priority[detected])) {
      detected = action;
    }
  }
  return detected;
}

function isAllowedSafeWriteTarget(rawTarget: string): boolean {
  const unquoted = rawTarget.replace(/^['"]|['"]$/g, "").trim();
  if (!unquoted) return false;
  if (unquoted === "/dev/null") return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(unquoted) || /[$`*?~]/.test(unquoted)) return false;
  if (unquoted.startsWith("/tmp/")) return true;
  if (/^(?:\.\/)?docs\/plans\/[^/\s]+$/.test(unquoted)) return true;
  return false;
}

function readShellToken(str: string, start: number): { token: string; next: number } {
  let i = start;
  while (i < str.length && /[ \t]/.test(str[i])) i += 1;
  let token = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  while (i < str.length) {
    const ch = str[i];
    if (escaped) {
      token += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble && /[\s;|&<>]/.test(ch)) break;
    token += ch;
    i += 1;
  }
  return { token, next: i };
}

export function isRepoFileWriteBash(command: string): boolean {
  const raw = String(command || "");
  if (!raw.trim()) return false;

  // Scan outside single/double quotes for output redirections (`>`, `>>`, `&>`) and build quote-stripped view
  let unquoted = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      if (!inSingle && !inDouble) unquoted += ch;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      if (!inSingle) unquoted += "__Q__";
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      if (!inDouble) unquoted += "__Q__";
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === ">") {
      const nextCh = raw[i + 1] ?? "";
      // Ignore fd duplication like `2>&1`, `>&2`, `>&-`
      if (nextCh === "&") {
        i += 1;
        unquoted += " ";
        continue;
      }
      let targetStart = i + 1;
      if (nextCh === ">") targetStart += 1;
      const { token, next } = readShellToken(raw, targetStart);
      if (!isAllowedSafeWriteTarget(token)) return true;
      i = next - 1;
      unquoted += " ";
      continue;
    }
    unquoted += ch;
  }

  // Check `tee` arguments across every top-level command/pipeline segment
  const segs = splitCommandSegments(raw);
  for (const seg of segs) {
    const parts: string[] = [];
    let cur = "";
    let s1 = false;
    let s2 = false;
    let esc = false;
    for (let i = 0; i < seg.length; i += 1) {
      const c = seg[i];
      if (esc) { cur += c; esc = false; continue; }
      if (c === "\\" && !s1) { cur += c; esc = true; continue; }
      if (c === "'" && !s2) { s1 = !s1; cur += c; continue; }
      if (c === '"' && !s1) { s2 = !s2; cur += c; continue; }
      if (!s1 && !s2 && c === "|" && seg[i + 1] !== "|") {
        parts.push(cur.trim());
        cur = "";
        continue;
      }
      cur += c;
    }
    if (cur.trim()) parts.push(cur.trim());

    for (const stage of parts) {
      const m = stage.match(/^(?:\S*\/)?tee(?:\s+(.*))?$/);
      if (!m) continue;
      let idx = 0;
      const argStr = m[1] || "";
      while (idx < argStr.length) {
        const { token, next } = readShellToken(argStr, idx);
        if (next === idx) break;
        idx = next;
        if (!token || token.startsWith("-")) continue;
        if (!isAllowedSafeWriteTarget(token)) return true;
      }
    }
  }

  if (/\bsed\s+(?:-[a-zA-Z]*i\b|--in-place\b)/.test(unquoted)) return true;
  if (/\bperl\s+-[a-zA-Z]*i\b/.test(unquoted)) return true;
  if (/(?:^|[;&|])\s*(?:git\s+apply|patch)\b/.test(unquoted)) return true;

  // Catch inline interpreter writes (`python3 -c "...open(...,'w')..."`, `node -e "...writeFileSync..."`)
  if (
    /(?:^|[;&|\s])(?:\S*\/)?(?:python3?(?:\.\d+)?|node|ruby|perl)\s+(?:-[a-zA-Z]+\s+)*-[ce]\b/.test(
      unquoted,
    ) &&
    (/\b(?:writeFileSync|writeFile|write_text|write_bytes)\s*\(/.test(raw) ||
      /\bopen\s*\([^)]*,\s*["'][wax+]/.test(raw))
  ) {
    return true;
  }
  return false;
}

export class WorkflowGate {
  state: WorkflowGateState;

  constructor(initial?: unknown) {
    this.state = normalizeState(initial) ?? createInitialState();
  }

  isActive(): boolean {
    return this.state.currentPhase !== null || this.state.codeEdited;
  }

  reset(): void {
    this.state = createInitialState();
  }

  /**
   * Move forward to `target` without ever resetting earlier completed phases.
   * Completes the immediately previous active phase when advancing forward.
   */
  advanceForward(target: Phase, markTargetComplete = false): boolean {
    const targetIdx = PHASES.indexOf(target);
    const cur = this.state.currentPhase;
    const curIdx = cur ? PHASES.indexOf(cur) : -1;
    let changed = false;

    if (cur && curIdx < targetIdx && this.state.phases[cur] === "active") {
      // Never auto-complete verify or review without real evidence (verified/reviewed flags)
      const canAutoComplete =
        (cur !== "verify" || this.state.verified) &&
        (cur !== "review" || this.state.reviewed);
      if (canAutoComplete) {
        this.state.phases[cur] = "complete";
        changed = true;
      }
    }

    const desired: PhaseStatus = markTargetComplete ? "complete" : "active";
    if (desired === "complete") {
      if (this.state.phases[target] !== "complete") {
        this.state.phases[target] = "complete";
        changed = true;
      }
    } else if (this.state.phases[target] === "pending") {
      this.state.phases[target] = "active";
      changed = true;
    }

    if (targetIdx > curIdx) {
      this.state.currentPhase = target;
      changed = true;
    }

    return changed;
  }

  private invalidatePostExecutePhases(): void {
    this.state.verified = false;
    this.state.reviewed = false;
    if (this.state.phases.verify === "complete" || this.state.phases.verify === "active") {
      this.state.phases.verify = "pending";
    }
    if (this.state.phases.review === "complete" || this.state.phases.review === "active") {
      this.state.phases.review = "pending";
    }
    if (this.state.phases.finish === "complete" || this.state.phases.finish === "active") {
      this.state.phases.finish = "pending";
    }
    // Keep currentPhase consistent so /workflow-next never gets stuck at finish after a post-finish edit
    if (
      this.state.currentPhase === null ||
      PHASES.indexOf(this.state.currentPhase) !== PHASES.indexOf("execute")
    ) {
      if (
        this.state.currentPhase === null ||
        PHASES.indexOf(this.state.currentPhase) < PHASES.indexOf("execute")
      ) {
        this.advanceForward("execute", false);
      } else {
        this.state.currentPhase = "execute";
        if (this.state.phases.execute !== "complete") {
          this.state.phases.execute = "active";
        }
      }
    }
  }

  onInput(text: string): boolean {
    let changed = false;
    // A subsequent user turn after brainstorming/planning was already active counts as user approval/response
    if (
      !this.state.brainstormApproved &&
      (this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending")
    ) {
      this.state.brainstormApproved = true;
      if (this.state.phases.brainstorm === "active") {
        this.state.phases.brainstorm = "complete";
      }
      changed = true;
    }

    const skill = parseSkillFromText(text);
    if (!skill) return changed;
    if (skill === "security-review") {
      this.state.lastReviewSource = "/security-review";
      return this.advanceForward("review", false) || changed;
    }
    const phase = SKILL_TO_PHASE[skill];
    if (!phase) return changed;
    // Only auto-approve systematic-debugging when starting a bug investigation (never as a backdoor after brainstorming!)
    if (skill === "systematic-debugging" && this.state.phases.brainstorm === "pending") {
      this.state.brainstormApproved = true;
    }
    return this.advanceForward(phase, false) || changed;
  }

  onSkillRead(rawPath: string): boolean {
    const skill = parseSkillFromReadPath(rawPath);
    if (!skill) return false;
    const phase = SKILL_TO_PHASE[skill];
    if (!phase) return false;
    // Only auto-approve systematic-debugging when starting a bug investigation (never as a backdoor after brainstorming!)
    if (skill === "systematic-debugging" && this.state.phases.brainstorm === "pending") {
      this.state.brainstormApproved = true;
    }
    return this.advanceForward(phase, false);
  }

  /**
   * Handles write/edit tool calls. Returns optional warning text to inject.
   */
  onFileMutated(
    rawPath: string,
    cwd: string,
    currentBranch?: string | null,
  ): { changed: boolean; warnings: string[] } {
    const rel = toRepoRelative(rawPath, cwd);
    if (!rel) return { changed: false, warnings: [] };

    const warnings: string[] = [];

    // Plan / design docs (works for BOTH relative and absolute paths inside cwd!)
    if (/^docs\/plans\/.+-design\.md$/i.test(rel)) {
      this.state.artifacts.brainstorm = rel;
      this.advanceForward("brainstorm", true);
      return { changed: true, warnings };
    }
    if (/^docs\/plans\/.+-(?:implementation|plan)\.md$/i.test(rel)) {
      this.state.artifacts.plan = rel;
      this.advanceForward("plan", true);
      return { changed: true, warnings };
    }

    const codeFile = isCodeFile(rel);
    const configFile = !codeFile && isConfigFile(rel);
    if (!codeFile && !configFile) return { changed: false, warnings };

    if (codeFile && isTestFile(rel)) {
      this.state.testFileTouched = true;
      this.state.codeEdited = true;
      // Modifying tests arms/invalidates verify & review so test-only changes or weakened tests cannot bypass gates!
      this.invalidatePostExecutePhases();
      return { changed: true, warnings };
    }

    if (configFile) {
      // Editing package.json / Makefile / Cargo.toml etc. invalidates verify & review without false TDD noise
      this.state.codeEdited = true;
      this.invalidatePostExecutePhases();
      return { changed: true, warnings };
    }

    // Source code file mutated
    this.state.codeEdited = true;
    if (isUiFile(rel)) {
      this.state.uiEdited = true;
      this.state.browserVerified = false;
    }

    this.invalidatePostExecutePhases();

    // One-time branch reminder when editing directly on main/master
    if (
      !this.state.branchWarned &&
      (currentBranch === "main" || currentBranch === "master")
    ) {
      this.state.branchWarned = true;
      warnings.push(
        `⚠️ WORKFLOW GATE [BRANCH]: Editing source files directly on '${currentBranch}'. Consider isolating feature work in a worktree (git worktree add .worktrees/<name> -b feat/<name>).`,
      );
    }

    // One-time TDD reminder when writing source code before any test file or test run
    if (!this.state.tddWarned && !this.state.testFileTouched && !this.state.testRunSeen) {
      this.state.tddWarned = true;
      warnings.push(
        "⚠️ WORKFLOW GATE [TDD]: Source file modified before any test file or test run was observed. Write/run a failing test first for new behavior, or run covering tests for existing code.",
      );
    }

    return { changed: true, warnings };
  }

  onPlanTracker(input: Record<string, unknown>, isError: boolean): boolean {
    if (isError) return false;
    const action = String(input.action ?? "");
    if (action === "init") {
      const tasks = Array.isArray(input.tasks) ? input.tasks : [];
      const prevTotal = this.state.planTotalTasks;
      const hadCompleted = this.state.planCompletedIndices.length > 0;
      this.state.planTotalTasks = tasks.length;
      this.state.planCompletedIndices = [];
      // Forward-only: never resets brainstorm/plan! Re-activates execute if a new task list starts after execute completed.
      if (tasks.length > 0 && (tasks.length !== prevTotal || hadCompleted) && this.state.phases.execute === "complete") {
        this.state.phases.execute = "active";
        this.state.currentPhase = "execute";
      }
      return this.advanceForward("execute", false) || tasks.length > 0;
    }
    if (action === "update") {
      const idx = input.index;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) return false;
      if (this.state.planTotalTasks > 0 && idx >= this.state.planTotalTasks) return false;

      const status = String(input.status ?? "");
      const set = new Set(this.state.planCompletedIndices);
      if (status === "complete") {
        set.add(idx);
      } else {
        set.delete(idx);
      }
      this.state.planCompletedIndices = [...set].sort((a, b) => a - b);

      if (
        this.state.planTotalTasks > 0 &&
        this.state.planCompletedIndices.length >= this.state.planTotalTasks &&
        this.state.phases.execute === "active"
      ) {
        this.state.phases.execute = "complete";
      }
      return true;
    }
    return false;
  }

  onBashResult(
    command: string,
    output: string,
    isError: boolean,
    exitCode?: number,
  ): { changed: boolean; warnings: string[] } {
    const warnings: string[] = [];
    let changed = false;

    if (isTestCommand(command)) {
      this.state.testRunSeen = true;
      this.state.lastTestCommand = sanitizeCommandSummary(command);
      const passed = isPassingTestResult(
        output,
        isError,
        exitCode,
        isExitCodeAuthoritative(command),
      );
      if (passed) {
        this.state.verified = true;
        this.advanceForward("verify", true);
        if (this.state.codeEdited) {
          if (this.state.uiEdited && !this.state.browserVerified) {
            warnings.push(
              "ℹ️ WORKFLOW GATE [NEXT: UI VERIFY]: UI/Canvas files changed. Enable browser_tools({ enabled: true }) and verify rendered UI + 0 console errors via chrome_navigate + chrome_snapshot/chrome_execute_js, then disable browser_tools.",
            );
          }
          if (
            !this.state.reviewed &&
            (this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending")
          ) {
            warnings.push(
              'ℹ️ WORKFLOW GATE [NEXT: RED-TEAM REVIEW]: Tests are green, review is still pending. Dispatch subagent({ agent: "red-team", task: "..." }) against your diff and callers before claiming done.',
            );
          }
        }
      } else {
        this.state.verified = false;
        this.state.redRunObserved = true;
        if (this.state.phases.verify === "complete") {
          this.state.phases.verify = "active";
        }
      }
      changed = true;
    }

    const gateAction = detectGitGateAction(command);
    if (gateAction) {
      if (this.state.codeEdited && !this.state.verified) {
        warnings.push(
          `⚠️ WORKFLOW GATE [VERIFY]: Running \`${gateAction}\` with unverified edits. Run your test suite and observe 0 failures before finalizing.`,
        );
      }
      if (
        (gateAction === "merge" || gateAction === "pr" || gateAction === "push") &&
        this.state.codeEdited &&
        !this.state.reviewed
      ) {
        warnings.push(
          `⚠️ WORKFLOW GATE [REVIEW]: Running \`${gateAction}\` without a passing red-team / code-reviewer pass since the last edit. Dispatch subagent({ agent: "red-team", ... }) or run /ponytail-review first.`,
        );
      }
      // Require explicit exitCode === 0 && !isError to mark finish complete
      if (
        (gateAction === "merge" || gateAction === "pr") &&
        !isError &&
        exitCode === 0 &&
        this.state.verified &&
        this.state.reviewed
      ) {
        this.advanceForward("finish", true);
        changed = true;
      }
    }

    return { changed, warnings };
  }

  onBrowserToolResult(toolName: string, isError: boolean): boolean {
    if (isError) return false;
    if (
      toolName === "chrome_screenshot" ||
      toolName === "chrome_snapshot" ||
      toolName === "chrome_execute_js"
    ) {
      this.state.browserVerified = true;
      return true;
    }
    return false;
  }

  checkToolCall(
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): { gate: "brainstorm" | "approval" | "verify" | "ui"; reason: string } | null {
    if (toolName === "write" || toolName === "edit") {
      const rel = toRepoRelative(String(input.path ?? ""), cwd);
      if (!rel) return null;
      if (rel.startsWith("docs/plans/") || !isCodeFile(rel)) {
        return null;
      }
      const awaitingApproval =
        (this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending") &&
        !this.state.brainstormApproved &&
        !this.state.trivialBypass;
      if (awaitingApproval) {
        return {
          gate: "approval",
          reason:
            "⚠️ WORKFLOW GATE [AWAITING APPROVAL]: Brainstorming/planning started in this turn, so code and test edits are locked until the user replies to approve your approach. " +
            "STOP editing files now — present 2–3 concrete approaches with trade-offs (preferring small battle-tested libraries for parsers/evaluators/crypto/ML), your recommendation, and any clarifying questions, then wait for the user's reply. " +
            "(Do not inspect workflow-gate.ts.)",
        };
      }
      if (isTestFile(rel)) {
        return null;
      }
      const noThinkingYet =
        this.state.phases.brainstorm === "pending" &&
        this.state.phases.plan === "pending" &&
        !this.state.testFileTouched &&
        !this.state.redRunObserved &&
        !this.state.trivialBypass;
      if (noThinkingYet) {
        return {
          gate: "brainstorm",
          reason:
            "⚠️ WORKFLOW GATE [BRAINSTORM REQUIRED]: Source code edit blocked because brainstorm has not started. " +
            "For any feature, multi-file, or architectural change, READ the `brainstorming` skill (exact <location> from <available_skills>), present 2–3 approaches with trade-offs (preferring battle-tested libraries for parsers/evaluators/crypto/ML), and wait for approval. " +
            "For a bug investigation, READ `systematic-debugging` first. For a genuinely trivial 1-file fix, write/run a failing test file first (Red TDD). (Do not inspect workflow-gate.ts.)",
        };
      }
      return null;
    }

    if (toolName === "bash") {
      const command = String(input.command ?? "");
      const awaitingApproval =
        (this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending") &&
        !this.state.brainstormApproved &&
        !this.state.trivialBypass;
      if (awaitingApproval && isRepoFileWriteBash(command)) {
        return {
          gate: "approval",
          reason:
            "⚠️ WORKFLOW GATE [AWAITING APPROVAL]: Writing repo files via bash is also locked until the user replies to approve your brainstorm approach. " +
            "STOP editing files now — present your 2–3 approaches with trade-offs and wait for the user's reply.",
        };
      }
      const gateAction = detectGitGateAction(command);
      if (gateAction && this.state.codeEdited && !this.state.verified) {
        return {
          gate: "verify",
          reason: `⚠️ WORKFLOW GATE [VERIFY REQUIRED]: Blocked \`${gateAction}\` with unverified code edits. Run the test suite via native bash and observe 0 failures first.`,
        };
      }
      if (
        (gateAction === "commit" || gateAction === "merge" || gateAction === "push" || gateAction === "pr") &&
        this.state.uiEdited &&
        !this.state.browserVerified
      ) {
        return {
          gate: "ui",
          reason: `⚠️ WORKFLOW GATE [UI VERIFY REQUIRED]: Blocked \`${gateAction}\` after UI/HTML/CSS/Canvas edits without browser verification. Call browser_tools({ enabled: true }) and visually inspect via chrome_navigate + chrome_snapshot/chrome_execute_js first.`,
        };
      }
    }

    if (toolName === "subagent") {
      const requested: string[] = [];
      if (typeof input.agent === "string") requested.push(input.agent);
      if (Array.isArray(input.tasks)) {
        for (const t of input.tasks) {
          if (t && typeof (t as any).agent === "string") requested.push((t as any).agent);
        }
      }
      if (Array.isArray(input.chain)) {
        for (const c of input.chain) {
          if (c && typeof (c as any).agent === "string") requested.push((c as any).agent);
        }
      }
      const mutating = requested.filter((a) => !READ_ONLY_SUBAGENTS.has(a));
      if (mutating.length > 0) {
        const awaitingApproval =
          (this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending") &&
          !this.state.brainstormApproved &&
          !this.state.trivialBypass;
        if (awaitingApproval) {
          return {
            gate: "approval",
            reason:
              `⚠️ WORKFLOW GATE [AWAITING APPROVAL]: Dispatching mutating subagent (${mutating.join(", ")}) is locked until the user replies to approve your brainstorm approach. ` +
              "STOP delegating implementation now — present your 2–3 approaches with trade-offs and wait for the user's reply.",
          };
        }
        const noThinkingYet =
          this.state.phases.brainstorm === "pending" &&
          this.state.phases.plan === "pending" &&
          !this.state.testFileTouched &&
          !this.state.redRunObserved &&
          !this.state.trivialBypass;
        if (noThinkingYet) {
          return {
            gate: "brainstorm",
            reason:
              `⚠️ WORKFLOW GATE [BRAINSTORM REQUIRED]: Dispatching mutating subagent (${mutating.join(", ")}) blocked because brainstorm has not started. ` +
              "Read the `brainstorming` skill (exact <location> from <available_skills>), present 2–3 approaches with trade-offs, and wait for user approval first. (Read-only `researcher` subagents are allowed during Recon.)",
          };
        }
      }
    }

    return null;
  }

  onSubagentResult(
    input: Record<string, unknown>,
    details: unknown,
    outputText: string,
    isError: boolean,
  ): boolean {
    const requestedAgents: string[] = [];
    if (typeof input.agent === "string") requestedAgents.push(input.agent);
    if (Array.isArray(input.tasks)) {
      for (const t of input.tasks) {
        if (t && typeof (t as any).agent === "string") requestedAgents.push((t as any).agent);
      }
    }
    if (Array.isArray(input.chain)) {
      for (const c of input.chain) {
        if (c && typeof (c as any).agent === "string") requestedAgents.push((c as any).agent);
      }
    }

    const matchedReviewers = requestedAgents.filter((a) => REVIEWER_AGENTS.has(a));
    if (matchedReviewers.length === 0) return false;

    const results = (details as any)?.results;
    let allPassed = !isError;

    if (Array.isArray(results)) {
      const reviewerResults = results.filter((r: any) => REVIEWER_AGENTS.has(r?.agent));
      if (reviewerResults.length === 0) {
        allPassed = false;
      } else {
        // Conjunctive check: EVERY dispatched reviewer must exit 0 AND emit a passing verdict!
        for (const r of reviewerResults) {
          if (r?.exitCode !== 0) {
            allPassed = false;
            break;
          }
          let reviewerText = "";
          const msgs = Array.isArray(r?.messages) ? r.messages : [];
          for (let i = msgs.length - 1; i >= 0; i -= 1) {
            if (msgs[i]?.role === "assistant" && Array.isArray(msgs[i].content)) {
              const txt = msgs[i].content
                .filter((c: any) => c?.type === "text" && typeof c.text === "string")
                .map((c: any) => c.text)
                .join("\n");
              if (txt) {
                reviewerText = txt;
                break;
              }
            }
          }
          const effectiveText = reviewerText || (reviewerResults.length === 1 ? outputText : "");
          if (classifyReviewVerdict(effectiveText, r.exitCode) !== "pass") {
            allPassed = false;
            break;
          }
        }
      }
    } else if (allPassed) {
      allPassed = classifyReviewVerdict(outputText, 0) === "pass";
    }

    this.state.lastReviewSource = `subagent:${matchedReviewers.join("+")}`;
    const verdict = allPassed ? "pass" : "block";
    if (verdict === "pass") {
      this.state.reviewed = true;
      this.advanceForward("review", true);
    } else {
      this.state.reviewed = false;
      this.state.phases.review = "active";
      if (this.state.phases.finish !== "pending") this.state.phases.finish = "pending";
      if (
        this.state.currentPhase === null ||
        PHASES.indexOf(this.state.currentPhase) >= PHASES.indexOf("review")
      ) {
        this.state.currentPhase = "review";
      } else {
        this.advanceForward("review", false);
      }
    }
    return true;
  }
}

export function formatPhaseStrip(state: WorkflowGateState): string {
  const parts = PHASES.map((phase) => {
    const st = state.phases[phase];
    if (st === "complete") return `✓${phase}`;
    if (st === "active") return `[${phase}]`;
    return phase;
  });
  const flags: string[] = [];
  if (state.codeEdited) {
    flags.push(state.verified ? "tests:✓" : "tests:pending");
    flags.push(state.reviewed ? "review:✓" : "review:pending");
    if (state.uiEdited) flags.push(state.browserVerified ? "ui:✓" : "ui:pending");
  }
  const suffix = flags.length > 0 ? ` · ${flags.join(" ")}` : "";
  return `${parts.join(" → ")}${suffix}`;
}

function getCurrentGitBranch(cwd: string): string | null {
  try {
    const out = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    return out || null;
  } catch {
    return null;
  }
}

function stateFilePath(cwd: string): string {
  return path.join(cwd, ".pi", "workflow-gate.json");
}

export function loadState(cwd: string): WorkflowGateState | undefined {
  try {
    const raw = fs.readFileSync(stateFilePath(cwd), "utf8");
    return normalizeState(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function saveState(cwd: string, state: WorkflowGateState): void {
  try {
    const hasGitOrPi =
      fs.existsSync(path.join(cwd, ".git")) || fs.existsSync(path.join(cwd, ".pi"));
    if (!hasGitOrPi) return;
    const target = stateFilePath(cwd);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, target);
  } catch {
    // Non-fatal on read-only workspaces.
  }
}

function appendWarnings(
  content: Array<{ type: string; text?: string; [k: string]: any }>,
  warnings: string[],
) {
  if (warnings.length === 0) return undefined;
  const block = `\n\n${warnings.join("\n")}`;
  const next = [...(content || [])];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i]?.type === "text") {
      next[i] = { ...next[i], text: `${next[i].text ?? ""}${block}` };
      return next;
    }
  }
  next.push({ type: "text", text: warnings.join("\n") });
  return next;
}

function extractText(content: Array<{ type: string; text?: string }> | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

export default function workflowGateExtension(pi: ExtensionAPI) {
  // Subagents (implementer, worker, red-team, etc.) stand down from the orchestrator's lifecycle
  // and must never be deadlocked by workflow gates or clobber the orchestrator's .pi/workflow-gate.json.
  if (process.env.PI_TDD_GUARD_VIOLATIONS_FILE) return;

  let cwd = process.cwd();
  let gate = new WorkflowGate(loadState(cwd));

  const syncUi = (ctx: any) => {
    if (!ctx?.ui?.setStatus) return;
    if (!gate.isActive()) {
      ctx.ui.setStatus("workflow-gate", undefined);
      return;
    }
    ctx.ui.setStatus("workflow-gate", formatPhaseStrip(gate.state));
  };

  const persistAndSync = (ctx: any) => {
    saveState(cwd, gate.state);
    syncUi(ctx);
  };

  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      cwd = ctx?.cwd || process.cwd();
      gate = new WorkflowGate(loadState(cwd));
      syncUi(ctx);
    });
  }

  pi.on("input", async (event, ctx) => {
    // Ignore synthetic messages injected by extensions (e.g., Ponytail slash aliases)
    if ((event as any)?.source === "extension") return;
    const text = String(event?.text ?? "");
    if (gate.onInput(text)) {
      persistAndSync(ctx);
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const check = gate.checkToolCall(event.toolName, (event.input ?? {}) as Record<string, unknown>, cwd);
    if (!check) return;

    if (ctx?.hasUI && typeof ctx?.ui?.select === "function") {
      const label =
        check.gate === "brainstorm"
          ? "Workflow Gate: Editing source code before Brainstorm/Plan. Allow?"
          : check.gate === "approval"
            ? "Workflow Gate: Brainstorming started — approve approach and allow edits now?"
            : check.gate === "ui"
              ? "Workflow Gate: Committing UI changes without Chrome verification. Allow?"
              : "Workflow Gate: Committing/merging with unverified edits. Allow?";
      const allowLabel =
        check.gate === "brainstorm"
          ? "Allow — trivial 1-file fix (skip brainstorm)"
          : check.gate === "approval"
            ? "Allow — approve and edit now"
            : "Allow anyway (override gate)";
      const choice = await ctx.ui.select(label, ["Block — follow workflow gate", allowLabel]);
      if (choice === allowLabel) {
        if (check.gate === "brainstorm") {
          gate.state.trivialBypass = true;
          persistAndSync(ctx);
        } else if (check.gate === "approval") {
          gate.state.brainstormApproved = true;
          persistAndSync(ctx);
        } else if (check.gate === "ui") {
          gate.state.browserVerified = true;
          persistAndSync(ctx);
        }
        return;
      }
    }
    return { block: true, reason: check.reason };
  });

  pi.on("tool_result", async (event, ctx) => {
    const toolName = event.toolName;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const isError = Boolean(event.isError);
    const text = extractText(event.content as any);

    if (toolName === "read") {
      if (gate.onSkillRead(String(input.path ?? ""))) {
        persistAndSync(ctx);
      }
      return;
    }

    if (toolName === "write" || toolName === "edit") {
      if (isError) return;
      const branch = gate.state.branchWarned ? null : getCurrentGitBranch(cwd);
      const { changed, warnings } = gate.onFileMutated(String(input.path ?? ""), cwd, branch);
      if (changed) persistAndSync(ctx);
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName === "plan_tracker") {
      if (gate.onPlanTracker(input, isError)) {
        persistAndSync(ctx);
      }
      return;
    }

    if (toolName === "bash") {
      const command = String(input.command ?? "");
      const structuredExit = (event.structuredContent as any)?.exit_code;
      const detailsExit = (event.details as any)?.exitCode;
      const exitCode =
        typeof structuredExit === "number"
          ? structuredExit
          : typeof detailsExit === "number"
            ? detailsExit
            : undefined;
      const { changed, warnings } = gate.onBashResult(command, text, isError, exitCode);
      if (changed) persistAndSync(ctx);
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName.startsWith("chrome_")) {
      if (gate.onBrowserToolResult(toolName, isError)) {
        persistAndSync(ctx);
      }
      return;
    }

    if (toolName === "subagent") {
      if (gate.onSubagentResult(input, event.details, text, isError)) {
        persistAndSync(ctx);
      }
      return;
    }
  });

  pi.registerCommand("workflow-reset", {
    description: "Reset workflow-gate phase progress for a new task",
    handler: async (_args, ctx) => {
      gate.reset();
      persistAndSync(ctx);
      ctx?.ui?.notify?.("Workflow gate reset.", "info");
    },
  });

  pi.registerCommand("workflow-status", {
    description: "Show detailed workflow-gate phases, artifacts, and verification/review status",
    handler: async (_args, ctx) => {
      const s = gate.state;
      const lines = [
        formatPhaseStrip(s),
        `verified=${s.verified} reviewed=${s.reviewed} codeEdited=${s.codeEdited}`,
        s.lastTestCommand ? `lastTest: ${s.lastTestCommand}` : "",
        s.lastReviewSource ? `lastReview: ${s.lastReviewSource}` : "",
      ].filter(Boolean);
      ctx?.ui?.notify?.(lines.join(" | "), "info");
    },
  });

  pi.registerCommand("workflow-next", {
    description: "Advance workflow-gate forward: /workflow-next [brainstorm|plan|execute|verify|review|finish]",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase() as Phase;
      let target: Phase | null = null;
      if (arg && (PHASES as readonly string[]).includes(arg)) {
        target = arg;
      } else {
        const curIdx = gate.state.currentPhase ? PHASES.indexOf(gate.state.currentPhase) : -1;
        target = PHASES[Math.min(curIdx + 1, PHASES.length - 1)];
      }
      if (target) {
        if (PHASES.indexOf(target) >= PHASES.indexOf("execute")) {
          gate.state.brainstormApproved = true;
        }
        gate.advanceForward(target, false);
        persistAndSync(ctx);
        ctx?.ui?.notify?.(`Workflow gate advanced to ${target}.`, "info");
      }
    },
  });
}
