import type { RepoContract } from "./repo-profile.ts";

export type PolicySource = "user" | "repo" | "default";

export interface PolicyDecision<T extends string = string> {
  value: T;
  source: PolicySource;
  note?: string;
}

export interface ConflictItem {
  key: string;
  axis: "commits" | "push" | "issueComments" | "tests" | "planLocation";
  userValue: string;
  repoValue: string;
  summary: string;
  userExcerpt: string;
}

export interface TaskContract {
  version: 1;
  compiledAt: string;
  policies: {
    commits: PolicyDecision<"allow" | "forbid">;
    push: PolicyDecision<"allow" | "forbid">;
    issueComments: PolicyDecision<"allow" | "forbid">;
    tests: PolicyDecision<"tdd_required" | "existing_only" | "manual_smoke">;
    planLocation: PolicyDecision<"repo_docs" | "external_or_issue">;
    redTeam: PolicyDecision<"off" | "one_pass" | "bounded_full">;
  };
  userConstraints: string[];
  repoRules: string[];
  conflicts: ConflictItem[];
  doneWhen: string[];
  discoveredPaths: string[];
}

export interface CompileTaskContractInput {
  repoContract?: RepoContract;
  userTexts: string[];
  workflowTier?: "trivial" | "compact" | "full";
  needsRedTeam?: boolean;
  verifyMethod?: string;
  testCommand?: string;
  discoveredPaths?: string[];
  existingContract?: TaskContract;
  resolvedConflictChoices?: Record<string, "user" | "repo">;
  nowIso?: string;
}

const CONSTRAINT_MARKER_RE =
  /\b(?:don'?t|do\s+not|never|must\s+not|cannot|can'?t|no\s+(?:commit|commits|push|pushing|github|gh\b|comment|comments|pr\b|pull\s+request|tests?|new\s+files?|mock|mocks|network|internet|extra|unsolicited|aliases?)|only\b|without\b|skip\b|avoid\b|git\s*ignore|keep\b.{0,45}\b(?:local|untracked|private|off\s+github|uncommitted)|leave\b.{0,40}\buncommitted|until\b.{0,40}\bapprov|before\b.{0,40}\b(?:approv|push|commit|comment))/i;

const SKIP_BOILERPLATE_RE =
  /^(?:User selected:|Approve\s*[—-]|Yes\s*[—-]|Proceed\b|Go with your recommended|ℹ️\s*WORKFLOW|⚠️\s*WORKFLOW)/i;

const MAX_CLAUSE_LEN = 220;

/**
 * Deterministically extract verbatim negative/scoping constraint clauses from user text.
 * Never paraphrases: preserves exact wording and qualifiers so rules like
 * "only the trajectory files that trace export needs" or "git ignore it" survive unchanged.
 */
export function extractVerbatimConstraints(texts: string[], max = 10): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of texts) {
    if (!raw || typeof raw !== "string") continue;
    const cleaned = raw.replace(/^User selected:\s*/i, "").trim();
    if (!cleaned || SKIP_BOILERPLATE_RE.test(cleaned)) continue;

    // Split on newlines and sentence boundaries without breaking decimal numbers or file paths.
    const parts = cleaned
      .split(/\r?\n+|(?<=[.!?])\s+(?=[A-Z0-9"'`-])/)
      .map((p) => p.replace(/^[-*•>\s]+/, "").trim())
      .filter((p) => p.length >= 6);

    for (const part of parts) {
      if (SKIP_BOILERPLATE_RE.test(part)) continue;
      if (!CONSTRAINT_MARKER_RE.test(part)) continue;
      const clipped = part.length > MAX_CLAUSE_LEN ? `${part.slice(0, MAX_CLAUSE_LEN - 1).trimEnd()}…` : part;
      const key = clipped.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clipped);
      if (out.length >= max) return out;
    }
  }
  return out;
}

export interface UserPolicyOverrides {
  commits?: { value: "allow" | "forbid"; excerpt: string };
  push?: { value: "allow" | "forbid"; excerpt: string };
  issueComments?: { value: "allow" | "forbid"; excerpt: string };
  tests?: { value: "tdd_required" | "existing_only" | "manual_smoke"; excerpt: string };
  planLocation?: { value: "repo_docs" | "external_or_issue"; excerpt: string };
}

/**
 * Detect only unmistakable explicit user overrides of workflow axes.
 * Ambiguous statements stay in verbatim `userConstraints[]` without fabricating booleans.
 */
export function extractUserPolicyOverrides(constraints: string[]): UserPolicyOverrides {
  const overrides: UserPolicyOverrides = {};

  for (const line of constraints) {
    const l = line.toLowerCase();

    if (
      /\b(?:don'?t|do\s+not|never|no|skip|without|must\s+not)\s+(?:run\s+)?(?:git\s+)?commits?\b|\bleave\b.{0,30}\buncommitted\b|\bnot\s+commit(?:ted|ting)?\b/i.test(
        l,
      )
    ) {
      overrides.commits = { value: "forbid", excerpt: line };
    } else if (/\b(?:please\s+)?commit\s+(?:the\s+changes|it|this|everything)\b/i.test(l) && !/\b(?:don'?t|do\s+not|never|no)\b/i.test(l)) {
      overrides.commits = { value: "allow", excerpt: line };
    }

    if (
      /\b(?:don'?t|do\s+not|never|no|must\s+not)\s+(?:run\s+)?(?:git\s+)?push\b|\bkeep\b.{0,35}\boff\s+github\b|\bnot\b.{0,35}\bon\s+github\b|\bdon'?t\s+want\s+it\s+on\s+github\b/i.test(
        l,
      )
    ) {
      overrides.push = { value: "forbid", excerpt: line };
    }

    if (
      /\b(?:don'?t|do\s+not|never|no|stop|skip|avoid)\s+(?:run(?:ning)?\s+)?[\`'"]?gh\s+(?:issue|pr)\s+comment\b/i.test(
        l,
      ) ||
      /\b(?:don'?t|do\s+not|never|no|stop)\s+(?:post(?:ing)?|comment(?:ing)?|write|put)\b.{0,45}\b(?:github|gh\b|issue|comments?|pr\b)/i.test(
        l,
      ) ||
      /\bkeep\b.{0,35}\b(?:off\s+github|local\s+until|local\s+only)\b/i.test(l) ||
      /\b(?:no|without)\s+(?:github|gh|issue)\s+comments?\b/i.test(l) ||
      /\bdon'?t\s+want\s+it\s+on\s+github\b/i.test(l)
    ) {
      overrides.issueComments = { value: "forbid", excerpt: line };
    } else if (/\b(?:post|comment)\s+on\s+(?:the\s+)?(?:github\s+)?issue\b/i.test(l) && !/\b(?:don'?t|do\s+not|never|no)\b/i.test(l)) {
      overrides.issueComments = { value: "allow", excerpt: line };
    }

    if (/\b(?:don'?t|do\s+not|never|no|skip)\s+(?:add(?:ing)?|writ(?:e|ing))\s+(?:new\s+|other\s+|extra\s+|unsolicited\s+)?tests?\b/i.test(l)) {
      overrides.tests = { value: "existing_only", excerpt: line };
    } else if (/\b(?:add|write)\s+(?:unit\s+|integration\s+|new\s+)?tests?\b/i.test(l) && !/\b(?:don'?t|do\s+not|never|no)\b/i.test(l)) {
      overrides.tests = { value: "tdd_required", excerpt: line };
    }

    if (/\b(?:no|don'?t\s+(?:create|write|add))\s+(?:docs\/plans|plan\s+files?)\b/i.test(l)) {
      overrides.planLocation = { value: "external_or_issue", excerpt: line };
    }
  }

  return overrides;
}

/**
 * Compile a single contradiction-free TaskContract with strict precedence:
 *   User explicit constraints > Repo AGENTS.md > pi-stack defaults.
 * Flags genuine User-vs-Repo clashes in `conflicts[]` so the caller can confirm once via ask_user.
 */
export function compileTaskContract(input: CompileTaskContractInput): TaskContract {
  const rc = input.repoContract;
  const resolved = input.resolvedConflictChoices ?? {};
  const userConstraints = extractVerbatimConstraints(input.userTexts, 10);
  const userOv = extractUserPolicyOverrides(userConstraints);
  const conflicts: ConflictItem[] = [];

  const repoCommits: "allow" | "forbid" = rc?.forbidsCommits ? "forbid" : "allow";
  const repoPush: "allow" | "forbid" = rc?.forbidsCommits ? "forbid" : "allow";
  const repoIssueComments: "allow" | "forbid" = rc?.mandatesIssueComments ? "allow" : "allow";
  const repoTests: "tdd_required" | "existing_only" | "manual_smoke" = rc?.forbidsUnsolicitedTests
    ? "existing_only"
    : input.verifyMethod === "manual_smoke" || input.verifyMethod === "none_docs"
      ? "manual_smoke"
      : "tdd_required";
  const repoPlanLoc: "repo_docs" | "external_or_issue" = rc?.forbidsPlanFilesInRepo
    ? "external_or_issue"
    : "repo_docs";

  function resolveAxis<T extends string>(
    axis: ConflictItem["axis"],
    repoVal: T,
    repoHasExplicitRule: boolean,
    defaultVal: T,
    userOverride: { value: T; excerpt: string } | undefined,
    repoLabel: string,
    summaryFn: (u: T, r: T) => string,
  ): PolicyDecision<T> {
    if (userOverride) {
      const conflictsWithRepo = repoHasExplicitRule && userOverride.value !== repoVal;
      const key = `${axis}:${userOverride.value}_vs_${repoVal}`;
      if (conflictsWithRepo) {
        const chosen = resolved[key];
        if (chosen === "repo") {
          return {
            value: repoVal,
            source: "repo",
            note: `user confirmed following repo rule (${repoLabel})`,
          };
        }
        if (!chosen) {
          conflicts.push({
            key,
            axis,
            userValue: userOverride.value,
            repoValue: repoVal,
            summary: summaryFn(userOverride.value, repoVal),
            userExcerpt: userOverride.excerpt,
          });
        }
        return {
          value: userOverride.value,
          source: "user",
          note: `user overrides ${repoLabel}`,
        };
      }
      return { value: userOverride.value, source: "user" };
    }
    if (repoHasExplicitRule) {
      return { value: repoVal, source: "repo" };
    }
    return { value: defaultVal, source: "default" };
  }

  const commits = resolveAxis<"allow" | "forbid">(
    "commits",
    repoCommits,
    Boolean(rc?.forbidsCommits),
    "allow",
    userOv.commits,
    "AGENTS.md commit policy",
    (u, r) => `AGENTS.md sets commits=${r}, but you asked for commits=${u}.`,
  );

  const push = resolveAxis<"allow" | "forbid">(
    "push",
    repoPush,
    Boolean(rc?.forbidsCommits),
    "allow",
    userOv.push,
    "AGENTS.md push policy",
    (u, r) => `AGENTS.md sets push=${r}, but you asked for push=${u}.`,
  );

  const issueComments = resolveAxis<"allow" | "forbid">(
    "issueComments",
    repoIssueComments,
    Boolean(rc?.mandatesIssueComments),
    "allow",
    userOv.issueComments,
    "AGENTS.md `gh issue comment` rule",
    (u) =>
      u === "forbid"
        ? "AGENTS.md mandates commenting on GitHub issues at every step, but you asked to keep work off GitHub / local."
        : "Issue comment policy differs between your request and AGENTS.md.",
  );

  const tests = resolveAxis<"tdd_required" | "existing_only" | "manual_smoke">(
    "tests",
    repoTests,
    Boolean(rc?.forbidsUnsolicitedTests),
    input.verifyMethod === "manual_smoke" || input.verifyMethod === "none_docs"
      ? "manual_smoke"
      : "tdd_required",
    userOv.tests,
    "AGENTS.md test policy",
    (u, r) => `AGENTS.md sets tests=${r}, but your request implies tests=${u}.`,
  );

  const planLocation = resolveAxis<"repo_docs" | "external_or_issue">(
    "planLocation",
    repoPlanLoc,
    Boolean(rc?.forbidsPlanFilesInRepo),
    "repo_docs",
    userOv.planLocation,
    "AGENTS.md plan-location rule",
    (u, r) => `AGENTS.md sets planLocation=${r}, but you asked for planLocation=${u}.`,
  );

  const redTeamValue: "off" | "one_pass" | "bounded_full" =
    input.needsRedTeam === false || input.workflowTier === "trivial"
      ? "off"
      : input.workflowTier === "compact"
        ? "one_pass"
        : "bounded_full";

  const doneWhen: string[] = [];
  if (input.testCommand && input.testCommand.trim()) {
    doneWhen.push(`Run \`${input.testCommand.trim()}\``);
  }
  if (input.verifyMethod === "browser_chrome" || input.verifyMethod === "both") {
    doneWhen.push("Verify affected UI in Chrome (zero console errors)");
  }
  if (doneWhen.length === 0) {
    doneWhen.push(
      input.verifyMethod === "none_docs"
        ? "Verify documentation changes cleanly"
        : "Exercise the modified code path directly",
    );
  }

  const rawRepoRules = (rc?.summaryBullets ?? []).slice(0, 5);
  // Drop repo bullets superseded by explicit user overrides so the model never reads conflicting rules!
  const repoRules = rawRepoRules.filter((rule) => {
    if (issueComments.source === "user" && issueComments.value === "forbid" && /\b(?:gh\s+issue\s+comment|comment\s+on\s+(?:the\s+)?issue)\b/i.test(rule)) {
      return false;
    }
    if (tests.source === "user" && tests.value === "tdd_required" && /\b(?:don'?t|do\s+not|never)\s+add\s+(?:other|new|extra|unsolicited)\s+tests?\b/i.test(rule)) {
      return false;
    }
    return true;
  });
  const discoveredPaths = [...new Set(input.discoveredPaths ?? input.existingContract?.discoveredPaths ?? [])].slice(
    0,
    15,
  );

  return {
    version: 1,
    compiledAt: input.nowIso ?? new Date().toISOString(),
    policies: {
      commits,
      push,
      issueComments,
      tests,
      planLocation,
      redTeam: { value: redTeamValue, source: "default" },
    },
    userConstraints,
    repoRules,
    conflicts,
    doneWhen,
    discoveredPaths,
  };
}

function fmtPolicy<T extends string>(label: string, d: PolicyDecision<T>): string {
  const src = d.note ? `${d.source} — ${d.note}` : d.source;
  return `- ${label}: \`${d.value}\` (${src})`;
}

/**
 * Compact ~20–30 line canonical brief injected identically into clean phase handoffs,
 * `red-team` dispatch notes, and `/workflow-contract`.
 */
export function renderTaskContract(contract: TaskContract): string {
  const p = contract.policies;
  const lines: string[] = [
    "## Compiled Task Contract (User > Repo AGENTS.md > Defaults)",
    fmtPolicy("commits", p.commits),
    fmtPolicy("push", p.push),
    fmtPolicy("issue_comments", p.issueComments),
    fmtPolicy("tests", p.tests),
    fmtPolicy("plan_location", p.planLocation),
    fmtPolicy("red_team", p.redTeam),
  ];

  if (contract.userConstraints.length > 0) {
    lines.push("", "### Verbatim User Constraints (do NOT drop or paraphrase)");
    for (const c of contract.userConstraints) lines.push(`- "${c}"`);
  }

  if (contract.conflicts.length > 0) {
    lines.push("", "### Conflicts Detected");
    for (const c of contract.conflicts) lines.push(`- ${c.summary} (defaulting to user unless overridden)`);
  }

  if (contract.repoRules.length > 0) {
    lines.push("", "### Key Repo Rules");
    for (const r of contract.repoRules) lines.push(`- ${r}`);
  }

  lines.push("", "### Done When");
  for (const d of contract.doneWhen) lines.push(`- ${d}`);

  return lines.join("\n");
}

/**
 * Build the single clean synthetic handoff message substituted for noisy pre-approval
 * brainstorm/recon turns via Pi's native `context` event.
 */
export function buildCleanHandoffText(
  contract: TaskContract,
  opts: { planPath?: string; planSummary?: string; designPath?: string; keyPaths?: string[] },
): string {
  const sections: string[] = [
    "# Clean Phase Handoff (Execute Mode)",
    "Pre-approval brainstorming chatter was cleared from active context so you can execute cleanly against this single contract.",
    "",
    renderTaskContract(contract),
  ];

  if (opts.designPath || opts.planPath || opts.planSummary) {
    sections.push("", "### Approved Artifacts");
    if (opts.designPath) sections.push(`- Design: \`${opts.designPath}\``);
    if (opts.planPath) sections.push(`- Plan: \`${opts.planPath}\``);
    if (opts.planSummary) sections.push("", opts.planSummary.slice(0, 1800));
  }

  const paths = [...new Set([...(opts.keyPaths ?? []), ...contract.discoveredPaths])].slice(0, 15);
  if (paths.length > 0) {
    sections.push("", "### Key Files Already Located");
    for (const p of paths) sections.push(`- \`${p}\``);
  }

  return sections.join("\n");
}

/**
 * Detect shell commands that post comments to GitHub issues or pull requests.
 */
export function isGitHubIssueCommentCommand(command: string): boolean {
  const cmd = String(command || "");
  if (/\bgh\s+(?:issue|pr)\s+comment\b/i.test(cmd)) return true;
  if (/\bgh\s+api\b[^\n]*\/comments\b[^\n]*(?:-X\s*POST|--method\s+POST|-f\s+body|-F\s+body|--input)/i.test(cmd)) {
    return true;
  }
  return false;
}
