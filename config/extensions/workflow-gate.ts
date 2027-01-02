import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  discoverRepoProfile,
  getAgentDir,
  getExternalPlansDir,
  getRepoStorageDir,
  getWorktreeStatePath,
  isNoOpCommand,
  isReadOnlyAgent,
  loadLearnedProfile,
  saveLearnedProfile,
  clearLearnedProfile,
  type LearnedRepoProfile,
  type RepoContract,
  type RepoProfile,
} from "./lib/repo-profile.ts";
import {
  escalateAssetNeed,
  escalateWorkflowTier,
  extractRepoContract,
  getDirectOpenRouterKey,
  hasRedirectOrPivotCue,
  inferWorkflowTier,
  isShortContinuationReply,
  judgeAmbiguousTestOutput,
  judgeCustomTestCommand,
  judgeExecutionStrategy,
  judgeExitIntent,
  judgePostPassEditNeedsReview,
  judgeReviewVerdict,
  judgeTaskTransition,
  judgeTddAndTestCompletion,
  judgeTriageDecision,
  judgeUiFile,
  judgeUserApprovalIntent,
  loadJudgeConfig,
  saveJudgeConfig,
  resolveCriticCandidates,
  type ApprovalIntent,
  type AssetNeed,
  type CriticMode,
  type DecisionJudgeConfig,
  type TaskDomain,
  type TriageDecisionInput,
  type WorkflowTier,
} from "./lib/decision-judge.ts";
import { describeActiveImageProvider } from "./lib/creative-assets.ts";
import {
  buildCleanHandoffText,
  compileTaskContract,
  isGitHubIssueCommentCommand,
  renderTaskContract,
  type TaskContract,
} from "./lib/task-contract.ts";
import {
  classifyMutationKind,
  extractSubagentExecutionTrace,
  formatTddTraceSummary,
  hasCleanDeterministicRedGreen,
  hasPassingTestAfterLastProdEdit,
  pushBoundedTraceEvent,
  sanitizeTraceTail,
  type TddTraceEvent,
} from "./lib/tdd-trace.ts";

export const PHASES = ["brainstorm", "plan", "execute", "verify", "review", "finish"] as const;
export type Phase = (typeof PHASES)[number];
export type PhaseStatus = "pending" | "active" | "complete";
export type TaskKind = TriageDecisionInput["kind"];

export interface TriageRecord extends TriageDecisionInput {
  decidedAt: string;
  judgeModel?: string;
  judgeReason?: string;
}

export interface PendingTddRemediation {
  source: string;
  reason: string;
  remediation?: string;
  files: string[];
}

export interface WorkflowGateState {
  version: 1;
  sessionId?: string;
  phases: Record<Phase, PhaseStatus>;
  currentPhase: Phase | null;
  artifacts: Partial<Record<Phase, string>>;
  triage?: TriageRecord;
  editedSourceFiles: string[];
  loadedSkills: string[];
  codeEdited: boolean;
  uiEdited: boolean;
  verified: boolean;
  browserVerified: boolean;
  reviewed: boolean;
  testFileTouched: boolean;
  testRunSeen: boolean;
  redRunObserved: boolean;
  tddWarned: boolean;
  tddOverride?: boolean;
  tddTrace: TddTraceEvent[];
  lastAuditedDirectTraceLen?: number;
  pendingTddRemediation?: PendingTddRemediation;
  workflowTier?: WorkflowTier;
  executionMode?: "subagent" | "direct";
  pendingPhaseBriefing?: string;
  skillGateOverride?: boolean;
  multiFileApproved?: boolean;
  branchWarned: boolean;
  branchOverride?: boolean;
  brainstormApproved: boolean;
  planApproved: boolean;
  lastTestFailed: boolean;
  designPrompted?: boolean;
  planPrompted?: boolean;
  needsRedTeamRerun?: boolean;
  redTeamRerunPrompted?: boolean;
  redTeamRuns: number;
  redTeamBlocks: number;
  redTeamEverPassed?: boolean;
  lastRedTeamPassDiffLines?: number;
  postPassEdited?: boolean;
  redTeamCircuitBroken?: boolean;
  completionPrompted?: boolean;
  lastExitPromptSignature?: string;
  trivialBypass?: boolean;
  planTotalTasks: number;
  planCompletedIndices: number[];
  lastTestCommand?: string;
  lastReviewSource?: string;
  lastBrowserUrl?: string;
  lastBrowserTitle?: string;
  browserInteractionSinceNav?: boolean;
  readCountBeforeTriage?: number;
  triageReminded?: boolean;
  userConstraintTexts?: string[];
  resolvedConflictChoices?: Record<string, "user" | "repo">;
  discoveredPaths?: string[];
  taskContract?: TaskContract;
  handoff?: {
    enabled: boolean;
    active: boolean;
    pendingCapture: boolean;
    cutAtMessageCount: number;
    summary: string;
  };
}

export type ReadinessGapKind =
  | "incomplete_tasks"
  | "unverified_tests"
  | "unverified_ui"
  | "tdd_remediation"
  | "red_team_rerun"
  | "review_required";

export interface ReadinessGap {
  kind: ReadinessGapKind;
  label: string;
  actionHint: string;
  blockingForCommit: boolean;
  blockingForIntegration: boolean;
}

export interface ExitReadiness {
  ready: boolean;
  readyForCommit: boolean;
  gaps: ReadinessGap[];
}

const VALID_STATUSES = new Set<PhaseStatus>(["pending", "active", "complete"]);

// Denylist-first: pure docs, prose, media, and repo metadata that NEVER require code verification.
// Everything else in a repo (any current or future language, SQL, Terraform, YAML, JSON, TOML, Protobuf, Nix, etc.)
// is automatically governed as a project artifact!
const PURE_DOC_OR_ASSET_EXTS = new Set([
  ".md", ".mdx", ".txt", ".rst", ".adoc", ".org",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif",
  ".pdf", ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".mp4", ".webm", ".mov", ".mp3", ".wav", ".ogg",
]);

const PURE_META_BASENAMES = new Set([
  "license", "license.md", "license.txt", "notice", "notice.txt",
  "authors", "authors.md", "contributing", "contributing.md",
  "code_of_conduct", "code_of_conduct.md",
  ".gitignore", ".gitattributes", ".editorconfig", ".prettierrc",
  ".nvmrc", ".node-version", ".python-version", ".tool-versions",
  ".npmrc", ".dockerignore",
]);

const LOCKFILE_BASENAMES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "cargo.lock", "poetry.lock", "uv.lock", "gemfile.lock", "composer.lock", "go.sum",
]);

const MARKUP_UI_EXTS = new Set([
  ".html", ".css", ".scss", ".sass", ".less", ".pcss", ".styl",
  ".jsx", ".tsx", ".vue", ".svelte", ".astro", ".ejs", ".hbs", ".pug",
  ".jinja", ".jinja2", ".j2", ".njk", ".erb", ".twig", ".gohtml", ".razor", ".liquid",
]);

const CONFIG_BASENAMES = new Set([
  "package.json",
  "makefile",
  "justfile",
  "dockerfile",
  "cargo.toml",
  "pyproject.toml",
  "go.mod",
  "gemfile",
  "composer.json",
  "cmakelists.txt",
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

export type SkillStage = "pre_implement" | "post_implement" | "all";
const POST_IMPLEMENT_SKILL_PHASES = new Set<Phase>(["verify", "review", "finish"]);

export function classifySkillStage(skillName: string): "pre_implement" | "post_implement" {
  const key = String(skillName || "").trim().toLowerCase();
  const phase = SKILL_TO_PHASE[key];
  return phase && POST_IMPLEMENT_SKILL_PHASES.has(phase) ? "post_implement" : "pre_implement";
}

const REVIEWER_AGENTS = new Set(["red-team", "code-reviewer", "spec-reviewer"]);

// Universal baseline test runner patterns (supplemented dynamically by Layer 1 manifest discovery,
// triage.testCommand, cached ~/.pi/agent/workflow-gate/<repo-id>/profile.json, and Tier-2 Decision Judge)
const TEST_COMMAND_HEAD_PATTERNS: RegExp[] = [
  /^(?:\S*\/)?(?:npm|pnpm|yarn|bun)\s+(?:-r\s+)?(?:run\s+)?test(?::[a-z0-9_-]+)?(?:\s|$)/i,
  /^(?:\S*\/)?(?:npx|pnpm\s+exec|bunx)\s+(?:vitest|jest|mocha|ava|playwright|cypress)(?:\s|$)/i,
  /^(?:\S*\/)?(?:vitest|jest|pytest|rspec|phpunit|ctest|bats|tox|nox)(?:\s|$)/i,
  /^(?:\S*\/)?python3?(?:\.\d+)?\s+-m\s+(?:unittest|pytest)(?:\s|$)/i,
  /^(?:\S*\/)?python3?(?:\.\d+)?\s+manage\.py\s+test(?:\s|$)/i,
  /^(?:\S*\/)?go\s+test(?:\s|$)/i,
  /^(?:\S*\/)?cargo\s+test(?:\s|$)/i,
  /^(?:\S*\/)?dotnet\s+test(?:\s|$)/i,
  /^(?:\S*\/)?(?:mvn|gradle|\.\/gradlew)\s+test(?:\s|$)/i,
  /^(?:\S*\/)?mix\s+test(?:\s|$)/i,
  /^(?:\S*\/)?zig\s+build\s+test(?:\s|$)/i,
  /^(?:\S*\/)?(?:make|just|task)\s+(?:test|check)[a-z0-9_-]*(?:\s|$)/i,
  /^(?:\S*\/)?(?:flutter|dart|swift|bazel|composer|rails|rake)\s+test(?:\s|$)/i,
  /^(?:\S*\/)?php\s+artisan\s+test(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*--test(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*(?:[^\s;|&]*\/)?tests?\/[^\s;|&]+\.(?:m?js|cjs|ts)(?:\s|$)/i,
  /^(?:\S*\/)?node\s+(?:--[a-z0-9-]+\s+)*[^\s;|&]*\.test\.(?:m?js|cjs|ts)(?:\s|$)/i,
  /^(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[^\s;|&]*\/)?test[^\s;|&]*\.sh(?:\s|$)/i,
];

const NON_EXEC_TEST_FLAGS =
  /(?:^|\s)(?:--version|-V|--help|-h|--collect-only|--list-?tests|--dry-run)(?:\s|$)/;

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

export function createInitialState(sessionId?: string): WorkflowGateState {
  return {
    version: 1,
    ...(sessionId ? { sessionId } : {}),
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
    editedSourceFiles: [],
    loadedSkills: [],
    codeEdited: false,
    uiEdited: false,
    verified: false,
    browserVerified: false,
    reviewed: false,
    testFileTouched: false,
    testRunSeen: false,
    redRunObserved: false,
    tddWarned: false,
    tddOverride: false,
    tddTrace: [],
    skillGateOverride: false,
    multiFileApproved: false,
    branchWarned: false,
    branchOverride: false,
    brainstormApproved: false,
    planApproved: false,
    lastTestFailed: false,
    designPrompted: false,
    planPrompted: false,
    needsRedTeamRerun: false,
    redTeamRerunPrompted: false,
    redTeamRuns: 0,
    redTeamBlocks: 0,
    redTeamEverPassed: false,
    postPassEdited: false,
    redTeamCircuitBroken: false,
    completionPrompted: false,
    trivialBypass: false,
    planTotalTasks: 0,
    planCompletedIndices: [],
    readCountBeforeTriage: 0,
    triageReminded: false,
    userConstraintTexts: [],
    resolvedConflictChoices: {},
    discoveredPaths: [],
    handoff: {
      enabled: true,
      active: false,
      pendingCapture: false,
      cutAtMessageCount: 0,
      summary: "",
    },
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

  if (obj.triage && typeof obj.triage === "object" && !Array.isArray(obj.triage)) {
    const t = obj.triage as Record<string, unknown>;
    if (typeof t.kind === "string" && typeof t.needsBrainstorm === "boolean") {
      base.triage = {
        kind: t.kind as TaskKind,
        ...(t.workflowTier === "trivial" || t.workflowTier === "compact" || t.workflowTier === "full"
          ? { workflowTier: t.workflowTier }
          : {}),
        needsBrainstorm: Boolean(t.needsBrainstorm),
        needsBrowserVerify: Boolean(t.needsBrowserVerify),
        needsRedTeam: Boolean(t.needsRedTeam),
        ...(t.needsAssets === "none" || t.needsAssets === "2d" || t.needsAssets === "3d" || t.needsAssets === "2d+3d"
          ? { needsAssets: t.needsAssets }
          : {}),
        ...(t.domain === "general" || t.domain === "web_ui" || t.domain === "game_2d" || t.domain === "game_3d"
          ? { domain: t.domain }
          : {}),
        skillsToLoad: Array.isArray(t.skillsToLoad) ? t.skillsToLoad.filter((x): x is string => typeof x === "string") : [],
        testCommand: typeof t.testCommand === "string" ? t.testCommand : null,
        verifyMethod: (t.verifyMethod as any) || "tests",
        libraryCheck: typeof t.libraryCheck === "string" ? t.libraryCheck : "",
        reason: typeof t.reason === "string" ? t.reason : "",
        decidedAt: typeof t.decidedAt === "string" ? t.decidedAt : new Date().toISOString(),
        judgeModel: typeof t.judgeModel === "string" ? t.judgeModel : undefined,
        judgeReason: typeof t.judgeReason === "string" ? t.judgeReason : undefined,
      };
    }
  }

  if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
    base.sessionId = obj.sessionId.trim().slice(0, 128);
  }
  if (Array.isArray(obj.editedSourceFiles)) {
    base.editedSourceFiles = [...new Set(obj.editedSourceFiles.filter((x): x is string => typeof x === "string"))];
  }
  if (Array.isArray(obj.loadedSkills)) {
    base.loadedSkills = [
      ...new Set(
        obj.loadedSkills
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim().toLowerCase()),
      ),
    ];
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
  boolField("tddOverride");
  boolField("skillGateOverride");
  boolField("multiFileApproved");
  boolField("branchWarned");
  boolField("branchOverride");
  boolField("brainstormApproved");
  boolField("planApproved");
  boolField("lastTestFailed");
  boolField("designPrompted");
  boolField("planPrompted");
  boolField("needsRedTeamRerun");
  boolField("redTeamRerunPrompted");
  boolField("redTeamEverPassed");
  boolField("postPassEdited");
  boolField("redTeamCircuitBroken");
  boolField("completionPrompted");
  boolField("trivialBypass");
  boolField("triageReminded");
  boolField("browserInteractionSinceNav");

  if (
    typeof obj.lastRedTeamPassDiffLines === "number" &&
    Number.isInteger(obj.lastRedTeamPassDiffLines) &&
    obj.lastRedTeamPassDiffLines >= 0
  ) {
    base.lastRedTeamPassDiffLines = obj.lastRedTeamPassDiffLines;
  }

  if (typeof obj.redTeamRuns === "number" && Number.isInteger(obj.redTeamRuns) && obj.redTeamRuns >= 0) {
    base.redTeamRuns = obj.redTeamRuns;
  }
  if (typeof obj.redTeamBlocks === "number" && Number.isInteger(obj.redTeamBlocks) && obj.redTeamBlocks >= 0) {
    base.redTeamBlocks = obj.redTeamBlocks;
  }
  if (
    typeof obj.readCountBeforeTriage === "number" &&
    Number.isInteger(obj.readCountBeforeTriage) &&
    obj.readCountBeforeTriage >= 0
  ) {
    base.readCountBeforeTriage = obj.readCountBeforeTriage;
  }
  if (typeof obj.lastBrowserUrl === "string" && obj.lastBrowserUrl.trim()) {
    base.lastBrowserUrl = obj.lastBrowserUrl.trim().slice(0, 300);
  }
  if (typeof obj.lastBrowserTitle === "string" && obj.lastBrowserTitle.trim()) {
    base.lastBrowserTitle = obj.lastBrowserTitle.trim().slice(0, 200);
  }
  if (Array.isArray(obj.userConstraintTexts)) {
    base.userConstraintTexts = obj.userConstraintTexts
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(-20);
  }
  if (obj.resolvedConflictChoices && typeof obj.resolvedConflictChoices === "object" && !Array.isArray(obj.resolvedConflictChoices)) {
    const clean: Record<string, "user" | "repo"> = {};
    for (const [k, v] of Object.entries(obj.resolvedConflictChoices as Record<string, unknown>)) {
      if (v === "user" || v === "repo") clean[k] = v;
    }
    base.resolvedConflictChoices = clean;
  }
  if (Array.isArray(obj.discoveredPaths)) {
    base.discoveredPaths = obj.discoveredPaths
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(0, 15);
  }
  if (obj.taskContract && typeof obj.taskContract === "object" && (obj.taskContract as any).version === 1) {
    base.taskContract = obj.taskContract as TaskContract;
  }
  if (obj.handoff && typeof obj.handoff === "object") {
    const h = obj.handoff as Record<string, unknown>;
    base.handoff = {
      enabled: h.enabled !== false,
      active: Boolean(h.active),
      pendingCapture: Boolean(h.pendingCapture),
      cutAtMessageCount:
        typeof h.cutAtMessageCount === "number" && Number.isInteger(h.cutAtMessageCount) && h.cutAtMessageCount >= 0
          ? h.cutAtMessageCount
          : 0,
      summary: typeof h.summary === "string" ? h.summary : "",
    };
  }

  if (
    typeof obj.brainstormApproved !== "boolean" &&
    (base.codeEdited || base.phases.execute !== "pending" || base.phases.plan !== "pending")
  ) {
    base.brainstormApproved = true;
  }
  if (typeof obj.planApproved !== "boolean") {
    base.planApproved = base.codeEdited || base.phases.execute !== "pending" || base.brainstormApproved;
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
  if (typeof obj.lastExitPromptSignature === "string" && obj.lastExitPromptSignature.trim()) {
    base.lastExitPromptSignature = obj.lastExitPromptSignature.slice(0, 160);
  }
  if (obj.workflowTier === "trivial" || obj.workflowTier === "compact" || obj.workflowTier === "full") {
    base.workflowTier = obj.workflowTier;
  }
  if (obj.executionMode === "subagent" || obj.executionMode === "direct") {
    base.executionMode = obj.executionMode;
  }
  if (typeof obj.pendingPhaseBriefing === "string" && obj.pendingPhaseBriefing.trim()) {
    base.pendingPhaseBriefing = obj.pendingPhaseBriefing.slice(0, 2400);
  }
  if (
    typeof obj.lastAuditedDirectTraceLen === "number" &&
    Number.isInteger(obj.lastAuditedDirectTraceLen) &&
    obj.lastAuditedDirectTraceLen >= 0
  ) {
    base.lastAuditedDirectTraceLen = obj.lastAuditedDirectTraceLen;
  }
  if (Array.isArray(obj.tddTrace)) {
    const validKinds = new Set(["edit_test", "edit_prod", "edit_config", "bash_test", "bash_other"]);
    for (const item of obj.tddTrace.slice(-40)) {
      if (item && typeof item === "object" && validKinds.has(String((item as any).kind)) && typeof (item as any).target === "string") {
        base.tddTrace.push({
          kind: (item as any).kind,
          target: String((item as any).target).slice(0, 200),
          ...(typeof (item as any).exitCode === "number" ? { exitCode: (item as any).exitCode } : {}),
          ...(typeof (item as any).passed === "boolean" ? { passed: (item as any).passed } : {}),
          ...(typeof (item as any).outputTail === "string" ? { outputTail: String((item as any).outputTail).slice(0, 240) } : {}),
        });
      }
    }
  }
  if (obj.pendingTddRemediation && typeof obj.pendingTddRemediation === "object" && !Array.isArray(obj.pendingTddRemediation)) {
    const rem = obj.pendingTddRemediation as Record<string, unknown>;
    if (typeof rem.reason === "string" && rem.reason.trim()) {
      base.pendingTddRemediation = {
        source: typeof rem.source === "string" ? rem.source.slice(0, 80) : "tdd-judge",
        reason: rem.reason.trim().slice(0, 240),
        ...(typeof rem.remediation === "string" && rem.remediation.trim()
          ? { remediation: rem.remediation.trim().slice(0, 240) }
          : {}),
        files: Array.isArray(rem.files)
          ? rem.files.filter((x): x is string => typeof x === "string").slice(0, 20)
          : [],
      };
    }
  }

  return base;
}

export function normalizeToolPath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^@/, "");
  if (cleaned === "~") return os.homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return cleaned;
}

export function resolveRealPathSafe(rawPath: string, cwd: string): string {
  const cleaned = normalizeToolPath(rawPath);
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
  let probe = abs;
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return abs;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function hasSymlinkComponentBetween(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = baseDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // Non-existent suffix component (new file) is not a symlink
      break;
    }
  }
  return false;
}

function isProtectedWorkflowGatePath(rawPath: string, cwd: string, allowExternalPlanMd: boolean): boolean {
  const cleaned = normalizeToolPath(rawPath);
  if (!cleaned) return false;
  const realTarget = resolveRealPathSafe(cleaned, cwd);
  if (allowExternalPlanMd && isExternalPlanPath(cleaned, cwd)) {
    return false;
  }
  const agentDirs = Array.from(
    new Set([
      resolveRealPathSafe(getAgentDir(), cwd),
      resolveRealPathSafe(path.join(os.homedir(), ".pi", "agent"), cwd),
    ]),
  );
  const protectedPaths: string[] = [];
  for (const agentDir of agentDirs) {
    protectedPaths.push(
      path.join(agentDir, "workflow-gate.json"),
      path.join(agentDir, "workflow-gate"),
      path.join(agentDir, "hashline-edit.json"),
      path.join(agentDir, "worktree-helper.json"),
      path.join(agentDir, "creative-assets.json"),
      path.join(agentDir, "pi-stack"),
      path.join(agentDir, "extensions", "workflow-gate.ts"),
      path.join(agentDir, "extensions", "hashline-edit.ts"),
      path.join(agentDir, "extensions", "worktree-helper.ts"),
      path.join(agentDir, "extensions", "creative-assets.ts"),
      path.join(agentDir, "extensions", "lib"),
    );
  }
  return protectedPaths.some((p) => realTarget === p || realTarget.startsWith(p + path.sep));
}

function isBashTamperingWorkflowGate(command: string): boolean {
  const raw = String(command || "");
  if (!raw.trim()) return false;
  const agentDir = getAgentDir();
  const escapedAgentDir = agentDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const agentDirPrefix = `(?:~\\/\\.pi\\/agent|${escapedAgentDir}|\\$HOME\\/\\.pi\\/agent|\\$\\{HOME\\}\\/\\.pi\\/agent)`;
  // Direct reference to protected pi-stack config json files anywhere
  if (/\b(?:workflow-gate|hashline-edit|worktree-helper|creative-assets)\.json\b/i.test(raw)) return true;
  // Direct path into agentDir's workflow-gate state/config/extensions/pi-stack contract (excluding external /plans/*.md)
  const sensitivePathRe = new RegExp(
    `${agentDirPrefix}\\/(?:workflow-gate(?:\\.json)?(?=$|[\\s;|&'"\\)])|workflow-gate\\/(?!.*\\/plans\\/[^\\s;|&]+\\.md\\b)|(?:hashline-edit|worktree-helper|creative-assets)\\.json|pi-stack(?=$|[\\s;|&'"\\)\\/])|extensions\\/(?:workflow-gate\\.ts|hashline-edit\\.ts|worktree-helper\\.ts|creative-assets\\.ts|lib\\b))`,
    "i",
  );
  if (sensitivePathRe.test(raw)) return true;
  // Chained cd into agentDir followed by touching workflow-gate, configs, pi-stack, or extensions
  const cdAgentRe = new RegExp(`\\bcd\\s+['"]?${agentDirPrefix}\\b`, "i");
  if (
    cdAgentRe.test(raw) &&
    /(?:workflow-gate(?!\/[^\s;|&]*\/plans\/[^\s;|&]+\.md\b)|(?:hashline-edit|worktree-helper|creative-assets)\.json|pi-stack\b|extensions\/(?:workflow-gate\.ts|hashline-edit\.ts|worktree-helper\.ts|creative-assets\.ts|lib\b))/i.test(
      raw,
    )
  ) {
    return true;
  }
  return false;
}

const PI_STACK_CONTRACT_SECTION = "pi_stack";
const PI_STACK_CONTRACT_MARKER = "# Operating Contract: Decision-Driven Pi Stack";
let cachedSystemContract: { path: string; mtimeMs: number; content: string } | null = null;

export function loadPiStackSystemContract(): string {
  const contractPath = path.join(getAgentDir(), "pi-stack", "SYSTEM_CONTRACT.md");
  try {
    const stat = fs.statSync(contractPath);
    if (
      cachedSystemContract &&
      cachedSystemContract.path === contractPath &&
      cachedSystemContract.mtimeMs === stat.mtimeMs
    ) {
      return cachedSystemContract.content;
    }
    const content = fs.readFileSync(contractPath, "utf8").trim();
    cachedSystemContract = { path: contractPath, mtimeMs: stat.mtimeMs, content };
    return content;
  } catch {
    return "";
  }
}

export function injectPiStackSystemContract(event: any, contractText: string): Record<string, unknown> {
  const payload = String(contractText || "").trim();
  if (!payload) return {};
  const existingPrompt = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
  // Avoid double-injection if an older legacy APPEND_SYSTEM.md already injected the exact same contract
  if (existingPrompt.includes(PI_STACK_CONTRACT_MARKER)) {
    return {};
  }
  const options = event?.systemPromptOptions;
  const sections =
    options && typeof options === "object" && !Array.isArray(options) ? options.sections : undefined;
  if (
    sections &&
    typeof sections === "object" &&
    !Array.isArray(sections) &&
    options.forceSystemPrompt === undefined
  ) {
    sections[PI_STACK_CONTRACT_SECTION] = payload;
    return {};
  }
  const nextPrompt = existingPrompt === "" ? payload : `${existingPrompt}\n\n${payload}`;
  return { systemPrompt: nextPrompt };
}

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

export function isLockfile(relPath: string): boolean {
  const base = path.basename(relPath.toLowerCase());
  return LOCKFILE_BASENAMES.has(base);
}

export function hasSessionConversationMessages(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (e: any) =>
      e?.type === "message" &&
      (e?.message?.role === "user" || e?.message?.role === "assistant"),
  );
}

export function getSessionIdFromCtx(ctx: any): string | undefined {
  const sm = ctx?.sessionManager;
  if (!sm) return undefined;
  if (typeof sm.getSessionId === "function") {
    const id = sm.getSessionId();
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  if (typeof sm.getHeader === "function") {
    const h = sm.getHeader();
    if (typeof h?.id === "string" && h.id.trim()) return h.id.trim();
  }
  if (typeof sm.getEntries === "function") {
    const entries = sm.getEntries() || [];
    const hdr = entries.find((e: any) => e?.type === "session" && typeof e?.id === "string");
    if (hdr?.id) return String(hdr.id).trim();
  }
  return undefined;
}

export function isExternalPlanPath(rawPath: string, cwd: string): boolean {
  const cleaned = normalizeToolPath(rawPath);
  if (!cleaned) return false;
  const lexicalTarget = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(cwd, cleaned);
  const extPlansDir = path.resolve(getExternalPlansDir(cwd));
  const realExtDir = resolveRealPathSafe(extPlansDir, cwd);
  const realTarget = resolveRealPathSafe(cleaned, cwd);
  if (!realTarget.startsWith(realExtDir + path.sep)) return false;
  if (!realTarget.toLowerCase().endsWith(".md")) return false;
  if (hasSymlinkComponentBetween(extPlansDir, lexicalTarget)) return false;
  if (hasSymlinkComponentBetween(realExtDir, lexicalTarget)) return false;
  return true;
}

export function isExternalDesignDocPath(rawPath: string, cwd: string): boolean {
  if (!isExternalPlanPath(rawPath, cwd)) return false;
  return /design[^/]*\.md$/i.test(path.basename(normalizeToolPath(rawPath)));
}

const PURE_STYLING_OR_MARKUP_EXTS = new Set([
  ".html", ".css", ".scss", ".sass", ".less", ".pcss", ".styl",
  ".ejs", ".hbs", ".pug", ".jinja", ".jinja2", ".j2", ".njk", ".erb", ".twig", ".gohtml", ".razor", ".liquid",
]);

export function isPureStylingOrMarkup(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".blade.php")) return true;
  return PURE_STYLING_OR_MARKUP_EXTS.has(path.extname(lower));
}

export function classifyBrowserPageUsability(
  text: string,
  editedFiles: readonly string[],
  fallbackUrl?: string,
  fallbackTitle?: string,
): { usable: boolean; url?: string; title?: string; freshUrl?: boolean; reason?: string } {
  const s = String(text || "");
  const urlMatch = s.match(/(?:^|\n)[ \t]*(?:Navigated to|URL|Page loaded|Switched to tab[^:]*)[ \t]*:[ \t]*(\S+)/i);
  const titleMatch = s.match(/(?:^|\n)[ \t]*Title[ \t]*:[ \t]*([^\n]*)/i);
  const freshUrl = Boolean(urlMatch?.[1]);
  const url = (urlMatch?.[1] || fallbackUrl || "").trim();
  // Never inherit a previous page's title when a fresh URL was parsed!
  const title = (
    titleMatch !== null ? titleMatch[1] : freshUrl ? "" : fallbackTitle || ""
  ).trim();
  const urlLower = url.toLowerCase();
  const titleLower = title.toLowerCase();

  if (urlLower === "about:blank" || urlLower.startsWith("chrome-error://")) {
    return { usable: false, url, title, freshUrl, reason: `page is ${url || "blank/error"}` };
  }
  if (
    /\b(?:err_connection_refused|this site can'?t be reached|404\s+not\s+found|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable)\b/i.test(
      `${title}\n${s.slice(0, 600)}`,
    )
  ) {
    return { usable: false, url, title, freshUrl, reason: `page shows connection/HTTP error (${title || url})` };
  }

  const editedAuthUi = editedFiles.some((f) => /(?:login|signin|sign-in|auth)/i.test(f));
  if (!editedAuthUi) {
    let pathname = "";
    try {
      pathname = url ? new URL(url).pathname.toLowerCase() : "";
    } catch {
      pathname = urlLower;
    }
    const looksLoginUrl = /(?:^|\/)(?:login|signin|sign-in|log-in|auth\/login)(?:\/|$)/i.test(pathname);
    const looksLoginTitle = /^(?:sign\s+in|log\s+in|login)\b/i.test(titleLower);
    if (looksLoginUrl || looksLoginTitle) {
      return {
        usable: false,
        url,
        title,
        freshUrl,
        reason: `redirected to login/auth page (${url || title}) instead of the modified UI surface`,
      };
    }
  }
  return { usable: true, url: url || undefined, title, freshUrl };
}

export function isDesignDocPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return (
    /^docs\/plans\/.+-design\.md$/i.test(norm) ||
    /(?:^|\/)(?:plans|docs\/design|specs|rfcs)\/[^/]*design[^/]*\.md$/i.test(norm)
  );
}

export function isPlanDocPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (isDesignDocPath(norm)) return false;
  return (
    /^docs\/plans\/.+\.md$/i.test(norm) ||
    /(?:^|\/)(?:plans|specs|rfcs)\/[^/]+\.md$/i.test(norm) ||
    /^plan\.md$/i.test(norm)
  );
}

export function isPureDocOrAsset(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const lower = norm.toLowerCase();
  if (
    lower.startsWith("docs/") ||
    lower.startsWith(".pi/") ||
    lower.startsWith("node_modules/")
  ) {
    return true;
  }
  if (isConfigFile(norm)) return false;
  const base = path.basename(lower);
  if (PURE_META_BASENAMES.has(base)) return true;
  if (/^(?:readme|changelog|license|history|security|contributing|authors|notice)(?:\.[a-z0-9]+)?$/i.test(base)) {
    return true;
  }
  const ext = path.extname(lower);
  if (ext && PURE_DOC_OR_ASSET_EXTS.has(ext)) return true;
  return false;
}

export function isConfigFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.startsWith(".pi/") || lower.startsWith("docs/")) {
    return false;
  }
  const base = path.basename(lower);
  if (CONFIG_BASENAMES.has(base)) return true;
  if (isLockfile(lower)) return true;
  if (/^dockerfile\./.test(base)) return true;
  if (/^(?:requirements|constraints)(?:[-_.][a-z0-9_-]+)?\.txt$/.test(base)) return true;
  if (/^(?:tsconfig|vitest\.config|jest\.config|eslint\.config|biome)\..+/.test(base)) return true;
  if (lower.startsWith(".github/workflows/")) return true;
  return false;
}

export function isCodeFile(relPath: string): boolean {
  if (!relPath || isPureDocOrAsset(relPath)) return false;
  if (isConfigFile(relPath)) return false;
  return true;
}

export function isUiFile(relPath: string, hasNextOrNuxt = false): boolean {
  const lower = relPath.toLowerCase();
  if (isTestFile(lower)) return false;
  // Server-side API routes (Next.js / Nuxt / SvelteKit) are NEVER browser UI
  if (/(^|\/)(?:pages|app)\/api\//.test(lower) || /(^|\/)server\/api\//.test(lower)) {
    return false;
  }
  if (hasNextOrNuxt && /(^|\/)server\//.test(lower)) {
    return false;
  }
  if (MARKUP_UI_EXTS.has(path.extname(lower)) || lower.endsWith(".blade.php")) return true;
  return /(^|\/)(?:public|static|frontend|web|client|ui|templates|components|pages|views)\/.*\.(?:m?js|ts)$/i.test(lower);
}

const UI_CONTENT_SIGNAL_PATTERNS: RegExp[] = [
  /\b(?:document\.(?:getElementById|querySelector|createElement|body)|window\.(?:addEventListener|location)|\.innerHTML\s*=|canvas\.getContext\s*\()/i,
  /\b(?:from\s+["'](?:react|react-dom|vue|svelte|solid-js|preact|chart\.js|lit|@angular\/core)["']|createRoot\s*\()/,
  /\b(?:import\s+streamlit\b|import\s+gradio\b|from\s+nicegui\b|import\s+dash\b|\brender_template\s*\()/,
  /\b(?:leptos::|yew::|dioxus::|"html\/template"|hx-(?:get|post|put|delete|swap)=)/,
];

export function hasBrowserUiContentSignals(snippet: string): boolean {
  const s = String(snippet || "");
  if (!s.trim()) return false;
  return UI_CONTENT_SIGNAL_PATTERNS.some((re) => re.test(s));
}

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

function matchesCustomTestCommand(unquotedSegment: string, knownCommands: readonly string[]): boolean {
  if (!unquotedSegment || knownCommands.length === 0) return false;
  const segNorm = unquotedSegment.replace(/\s+/g, " ").trim().toLowerCase();
  for (const known of knownCommands) {
    const k = known.replace(/\s+/g, " ").trim().toLowerCase();
    if (!k || isNoOpCommand(k)) continue;
    if (segNorm === k || segNorm.startsWith(k + " ")) return true;
    if (
      segNorm === "bash " + k ||
      segNorm.startsWith("bash " + k + " ") ||
      segNorm === "sh " + k ||
      segNorm.startsWith("sh " + k + " ")
    ) {
      return true;
    }
  }
  return false;
}

function hasUnquotedOrFallback(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && !inSingle) { escaped = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === "|" && command[i + 1] === "|") return true;
  }
  return false;
}

const BROWSER_E2E_HEAD_PATTERNS: RegExp[] = [
  /^(?:\S*\/)?(?:npx|pnpm\s+exec|bunx)\s+(?:playwright\s+test|cypress\s+run|wdio)(?:\s|$)/i,
  /^(?:\S*\/)?(?:playwright\s+test|cypress\s+run|wdio)(?:\s|$)/i,
];

export function isBrowserE2eCommand(
  command: string,
  extraKnownBrowserCommands: readonly string[] = [],
): boolean {
  const segments = splitCommandSegments(String(command || ""));
  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    if (!stage) continue;
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted || NON_EXEC_TEST_FLAGS.test(unquoted)) continue;
    if (matchesCustomTestCommand(unquoted, extraKnownBrowserCommands)) return true;
    if (BROWSER_E2E_HEAD_PATTERNS.some((re) => re.test(unquoted))) return true;
  }
  return false;
}

export function isTestCommand(command: string, extraKnownCommands: readonly string[] = []): boolean {
  const segments = splitCommandSegments(String(command || ""));
  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    if (!stage) continue;
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted || NON_EXEC_TEST_FLAGS.test(unquoted)) continue;
    if (matchesCustomTestCommand(unquoted, extraKnownCommands)) return true;
    if (TEST_COMMAND_HEAD_PATTERNS.some((re) => re.test(unquoted))) {
      return true;
    }
  }
  return false;
}

export function classifyTestResult(
  output: string,
  isError: boolean,
  exitCode?: number,
  authoritativeExit = true,
): "pass" | "fail" | "ambiguous" {
  if (isError) return "fail";
  if (typeof exitCode === "number" && exitCode !== 0) return "fail";
  if (exitCode === 0 && authoritativeExit) return "pass";

  const trimmed = String(output || "").trim();
  if (!trimmed) return "fail";
  for (const re of PIPED_FAIL_PATTERNS) {
    if (re.test(trimmed)) return "fail";
  }
  if (PIPED_PASS_PATTERNS.some((re) => re.test(trimmed))) {
    return "pass";
  }
  // Piped or truncated test output with exitCode 0 and zero failure patterns -> ambiguous (ask Micro-Critic!)
  if (!authoritativeExit && (exitCode === 0 || exitCode === undefined)) {
    return "ambiguous";
  }
  return "fail";
}

export function isPassingTestResult(
  output: string,
  isError: boolean,
  exitCode?: number,
  authoritativeExit = true,
): boolean {
  return classifyTestResult(output, isError, exitCode, authoritativeExit) === "pass";
}

export function isNonCodeOnlyCommit(command: string, cwd: string): boolean {
  const segments = splitCommandSegments(String(command || ""));
  const files = new Set<string>();

  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted) continue;

    // Conservative: any commit -a/--all or bulk git add (-A, --all, -u, ., *) may include code
    if (/^git(?:\s+(?:-C\s+\S+|-[a-zA-Z]+))*\s+commit\b/.test(unquoted)) {
      if (/(?:^|\s)(?:-[a-zA-Z]*a[a-zA-Z]*|--all)(?:\s|$)/.test(unquoted)) {
        return false;
      }
    }

    const addMatch = stage.match(/^(?:git(?:\s+(?:-C\s+\S+|-[a-zA-Z]+))*\s+add)\s+(.*)$/);
    if (addMatch) {
      let rest = addMatch[1] || "";
      let idx = 0;
      while (idx < rest.length) {
        const { token, next } = readShellToken(rest, idx);
        if (next === idx) break;
        idx = next;
        if (!token) continue;
        if (token === "--") continue;
        if (token.startsWith("-")) {
          if (/^-(?:[a-zA-Z]*[Au][a-zA-Z]*|-all|-update)$/.test(token)) return false;
          continue;
        }
        const cleaned = token.replace(/^["']|["']$/g, "");
        if (cleaned === "." || cleaned === "./" || cleaned === "*" || cleaned.includes("*")) {
          return false;
        }
        const rel = toRepoRelative(cleaned, cwd) || cleaned;
        files.add(rel);
      }
    }
  }

  // Also include whatever is already staged in git index!
  try {
    const staged = execSync("git diff --cached --name-only", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of staged) files.add(s);
  } catch {
    // Non-git or unavailable: rely on explicit paths only
  }

  if (files.size === 0) return false;
  for (const f of files) {
    if (!isPureDocOrAsset(f)) return false;
  }
  return true;
}

export function parseSkillFromText(text: string): string | null {
  const slash = text.match(/\/skill:([a-z0-9._-]+)/i);
  if (slash) return slash[1].toLowerCase();
  const xml = text.match(/<skill\s+[^>]*name="([a-z0-9._-]+)"/i);
  if (xml) return xml[1].toLowerCase();
  const cmd = text.match(/^\s*\/(ponytail-review|ponytail-audit|security-review)\b/i);
  if (cmd) return cmd[1].toLowerCase();
  return null;
}

export function parseSkillFromReadPath(rawPath: string): string | null {
  const normalized = normalizeToolPath(rawPath).replaceAll("\\", "/");
  const match = normalized.match(/\/skills\/([a-z0-9._-]+)\/SKILL\.md$/i);
  return match ? match[1].toLowerCase() : null;
}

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

export function classifyReviewVerdictDetailed(text: string, exitCode?: number): "pass" | "block" | "ambiguous" {
  if (typeof exitCode === "number" && exitCode !== 0) return "block";
  const body = stripFencedCodeBlocks(String(text || "")).trim();
  if (!body) return "block";

  const lineRe =
    /^\s*(?:#{1,6}\s+|[-*]\s+)*[*`_]*Verdict[*`_]*\s*(?::|—|-)\s*(?:\r?\n\s*)?([^\n]+)/gim;

  let lastMatch: { value: string; endIndex: number } | null = null;
  for (const m of body.matchAll(lineRe)) {
    const val = (m[1] ?? "").trim();
    if (val && typeof m.index === "number") {
      lastMatch = { value: val, endIndex: m.index + m[0].length };
    }
  }

  if (!lastMatch) return "ambiguous";

  if (
    /^[*`"'_\s]*(?:BLOCK(?:ED)?|CHANGES\s+REQUESTED|REQUEST\s+CHANGES|GAPS?|FAIL(?:ED)?)\b/i.test(
      lastMatch.value,
    )
  ) {
    return "block";
  }

  if (
    !/^[*`"'_\s]*(?:PASS(?:ED)?|APPROVE(?:D)?|MATCH|LGTM|SHIP)[*`"'_.\s!]*$/i.test(lastMatch.value)
  ) {
    return "ambiguous";
  }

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

export function classifyReviewVerdict(text: string, exitCode?: number): "pass" | "block" {
  return classifyReviewVerdictDetailed(text, exitCode) === "pass" ? "pass" : "block";
}

export type GitGateAction = "commit" | "push" | "merge" | "pr" | "release" | null;

export function detectGitGateAction(command: string): GitGateAction {
  const segments = splitCommandSegments(String(command || ""));
  let detected: GitGateAction = null;
  const priority: Record<Exclude<GitGateAction, null>, number> = {
    commit: 1,
    push: 2,
    merge: 3,
    pr: 4,
    release: 5,
  };

  for (const seg of segments) {
    const { stage } = firstPipeStage(seg);
    const unquoted = stripQuotesAndComments(stage);
    if (!unquoted) continue;

    let action: GitGateAction = null;
    if (
      /^(?:npm|pnpm|yarn|cargo|poetry)\s+publish(?:\s|$)/.test(unquoted) &&
      !/(?:^|\s)--dry-run(?:\s|$)/.test(unquoted)
    ) {
      action = "release";
    } else if (/^twine\s+upload(?:\s|$)/.test(unquoted) && !/(?:^|\s)--dry-run(?:\s|$)/.test(unquoted)) {
      action = "release";
    } else if (
      /^git\s+(?:-[a-zA-Z]\s+\S+\s+)*tag\s+/.test(unquoted) &&
      !/(?:^|\s)(?:-l|--list|-d|--delete|-v|--verify|--contains|--points-at|--merged|--no-merged|--sort|--format(?:=\S+)?|-n\d*)(?:\s|$)/.test(
        unquoted,
      )
    ) {
      action = "release";
    } else if (
      /^(?:gh\s+pr|glab\s+mr)\s+create(?:\s|$)/.test(unquoted) &&
      !/(?:^|\s)--dry-run(?:\s|$)/.test(unquoted)
    ) {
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
    return this.state.currentPhase !== null || this.state.codeEdited || Boolean(this.state.triage);
  }

  reset(sessionId?: string, opts?: { preserveConstraints?: boolean }): void {
    const keepSession = sessionId ?? this.state.sessionId;
    const keepConstraints = opts?.preserveConstraints ? [...(this.state.userConstraintTexts ?? [])] : [];
    const keepResolved = opts?.preserveConstraints ? { ...(this.state.resolvedConflictChoices ?? {}) } : {};
    const keepHandoffEnabled = this.state.handoff?.enabled !== false;
    this.state = createInitialState(keepSession);
    this.state.userConstraintTexts = keepConstraints;
    this.state.resolvedConflictChoices = keepResolved;
    if (this.state.handoff) this.state.handoff.enabled = keepHandoffEnabled;
  }

  recordUserConstraintText(text: string): boolean {
    const clean = String(text || "").trim();
    if (!clean) return false;
    const list = (this.state.userConstraintTexts ??= []);
    if (list.includes(clean)) return false;
    list.push(clean.slice(0, 2000));
    if (list.length > 20) list.splice(0, list.length - 20);
    return true;
  }

  recordDiscoveredPath(rawPath: string, repoRoot: string): boolean {
    if (!rawPath || typeof rawPath !== "string") return false;
    const norm = rawPath.trim();
    if (!norm) return false;
    let rel = norm;
    try {
      if (path.isAbsolute(norm) && repoRoot) {
        const computed = path.relative(repoRoot, norm);
        if (computed && !computed.startsWith("..")) rel = computed;
        else return false;
      }
    } catch {
      return false;
    }
    const clean = rel.replace(/\\/g, "/");
    if (!clean || clean.includes("node_modules/") || clean.includes(".git/")) return false;
    const list = (this.state.discoveredPaths ??= []);
    if (list.includes(clean)) return false;
    list.push(clean);
    if (list.length > 15) list.splice(0, list.length - 15);
    return true;
  }

  syncTaskContract(repoContract?: RepoContract, nowIso?: string): TaskContract {
    const contract = compileTaskContract({
      repoContract,
      userTexts: this.state.userConstraintTexts ?? [],
      workflowTier: this.state.workflowTier,
      needsRedTeam: this.state.triage?.needsRedTeam,
      verifyMethod: this.state.triage?.verifyMethod,
      testCommand: this.state.triage?.testCommand,
      discoveredPaths: this.state.discoveredPaths ?? [],
      existingContract: this.state.taskContract,
      resolvedConflictChoices: this.state.resolvedConflictChoices ?? {},
      nowIso,
    });
    this.state.taskContract = contract;
    return contract;
  }

  queueCleanHandoffIfEligible(): boolean {
    const h = (this.state.handoff ??= {
      enabled: true,
      active: false,
      pendingCapture: false,
      cutAtMessageCount: 0,
      summary: "",
    });
    if (!h.enabled || h.active || h.pendingCapture) return false;
    if (this.state.workflowTier !== "full") return false;
    if (!this.state.planApproved) return false;
    h.pendingCapture = true;
    return true;
  }

  recordLoadedSkill(skillName: string): boolean {
    const clean = String(skillName || "").trim().toLowerCase();
    if (!clean) return false;
    if (!this.state.loadedSkills.includes(clean)) {
      this.state.loadedSkills.push(clean);
      return true;
    }
    return false;
  }

  getRequiredSkills(
    repoProfile?: RepoProfile,
    repoContract?: RepoContract,
  ): Array<{ name: string; path: string; reason: string }> {
    const installed = repoProfile?.installedSkills;
    if (!installed) return [];
    const contract = repoContract ?? repoProfile?.deterministicContract;
    const out: Array<{ name: string; path: string; reason: string }> = [];
    const seen = new Set<string>();
    const addIfInstalled = (rawName: string, reason: string) => {
      const key = String(rawName || "").trim().toLowerCase();
      if (!key || seen.has(key)) return;
      const info = installed[key];
      if (!info) return;
      seen.add(key);
      out.push({ name: key, path: info.path, reason });
    };

    // 1. Mandatory project skills declared by repo AGENTS.md / .pi/skills/
    for (const sk of contract?.mandatorySkills || []) {
      addIfInstalled(sk, "mandatory project skill");
    }

    // 2. Skills declared by the model in workflow_decision
    for (const sk of this.state.triage?.skillsToLoad || []) {
      addIfInstalled(sk, "declared in triage");
    }

    // 3. Task-triggered installed skills
    const t = this.state.triage;
    if (t) {
      if ((t.needsBrowserVerify || this.state.uiEdited) && t.kind !== "trivial_fix" && t.kind !== "ideation" && t.kind !== "research") {
        addIfInstalled("impeccable", "UI design & quality skill");
      }
      if ((t.domain === "game_2d" || t.domain === "game_3d") && t.kind !== "ideation" && t.kind !== "research") {
        addIfInstalled("game-craft", "2D/3D game engineering craft skill");
      }
      if (t.needsBrainstorm) {
        addIfInstalled("brainstorming", "brainstorming workflow");
      }
      if (t.kind === "bugfix") {
        addIfInstalled("systematic-debugging", "bugfix root-cause workflow");
      }
      const hasAutomatedTests = Boolean(
        t.testCommand ||
          t.verifyMethod === "tests" ||
          (repoProfile?.hasTestFiles && (repoProfile?.discoveredTestCommands?.length || 0) > 0),
      );
      if (
        (t.kind === "feature" || t.kind === "bugfix" || t.kind === "refactor") &&
        t.verifyMethod !== "none_docs" &&
        hasAutomatedTests &&
        !contract?.forbidsUnsolicitedTests
      ) {
        addIfInstalled("test-driven-development", "TDD workflow");
      }
    }

    return out;
  }

  getMissingRequiredSkills(
    repoProfile?: RepoProfile,
    repoContract?: RepoContract,
    stage: SkillStage = "all",
  ): Array<{ name: string; path: string; reason: string }> {
    const req = this.getRequiredSkills(repoProfile, repoContract);
    const loaded = new Set(this.state.loadedSkills.map((s) => s.toLowerCase()));
    return req.filter((r) => {
      if (loaded.has(r.name)) return false;
      if (stage === "all") return true;
      return classifySkillStage(r.name) === stage;
    });
  }

  getKnownTestCommands(repoProfile?: RepoProfile, learned?: LearnedRepoProfile): string[] {
    const cmds: string[] = [];
    const add = (c?: string | null) => {
      if (c && !isNoOpCommand(c) && !cmds.includes(c)) cmds.push(c);
    };
    // Only trust manifest-discovered and judge/user-verified cached commands directly;
    // unverified custom triage.testCommand values must be validated by judgeCustomTestCommand on real execution!
    for (const c of repoProfile?.discoveredTestCommands || []) add(c);
    for (const c of learned?.verifiedTestCommands || []) add(c);
    const declared = this.state.triage?.testCommand;
    if (declared && isTestCommand(declared, cmds)) add(declared);
    return cmds;
  }

  applyTriageDecision(
    decision: TriageDecisionInput,
    meta?: {
      action?: "triage" | "re_triage";
      judgeModel?: string;
      judgeReason?: string;
      multiFileApproved?: boolean;
    },
  ): { ok: true } | { ok: false; reason: string } {
    // If a brand-new `triage` arrives before any edits in this task OR after the previous task finished, start clean!
    if (
      meta?.action === "triage" &&
      (!this.state.codeEdited || this.state.phases.finish === "complete")
    ) {
      const keepSession = this.state.sessionId;
      const keepLoadedSkills = [...this.state.loadedSkills];
      this.reset(keepSession, { preserveConstraints: true });
      this.state.loadedSkills = keepLoadedSkills;
    }
    const prev = this.state.triage;
    // Prevent re_triage downgrades once awaiting approval or once code has been edited in an active task!
    if (this.isAwaitingApproval() && !decision.needsBrainstorm) {
      return {
        ok: false,
        reason:
          "Cannot downgrade an active [AWAITING APPROVAL] session to needsBrainstorm=false via re_triage. Present your approaches and wait for the user's reply.",
      };
    }
    const effective: TriageDecisionInput = { ...decision };
    if (this.state.codeEdited && prev && (meta?.action === "re_triage" || this.state.phases.finish !== "complete")) {
      if (prev.needsRedTeam) effective.needsRedTeam = true;
      if (prev.needsBrowserVerify) effective.needsBrowserVerify = true;
      if (prev.verifyMethod !== "none_docs" && effective.verifyMethod === "none_docs") {
        effective.verifyMethod = prev.verifyMethod;
      }
    }

    const escalatedToBrainstorm = effective.needsBrainstorm && !prev?.needsBrainstorm;
    const resolvedTier = inferWorkflowTier(effective);
    effective.workflowTier = resolvedTier;

    this.state.triage = {
      ...effective,
      decidedAt: new Date().toISOString(),
      judgeModel: meta?.judgeModel,
      judgeReason: meta?.judgeReason,
    };
    this.state.workflowTier = resolvedTier;

    if (effective.needsBrainstorm) {
      // Strict Re-Lock Invariant: escalating needsBrainstorm false -> true (including mid-task re_triage!)
      // MUST reset brainstormApproved & planApproved and move currentPhase back to "brainstorm" so edits lock!
      if (escalatedToBrainstorm || (!this.state.brainstormApproved && !this.state.planApproved)) {
        this.state.brainstormApproved = false;
        this.state.planApproved = false;
        this.state.designPrompted = false;
        this.state.planPrompted = false;
        this.state.multiFileApproved = false;
        this.setExclusiveActivePhase("brainstorm");
      } else {
        this.advanceForward("brainstorm", false);
      }
    } else if (!this.isAwaitingApproval()) {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
      if (meta?.multiFileApproved || resolvedTier === "compact") {
        this.state.multiFileApproved = true;
      }
      if (resolvedTier === "compact") {
        this.state.executionMode = "direct";
        this.advanceForward("execute", false);
      } else if (effective.kind === "bugfix") {
        this.advanceForward("brainstorm", true);
      } else if (
        effective.kind === "trivial_fix" ||
        effective.kind === "chore_config" ||
        effective.kind === "ui_only"
      ) {
        this.advanceForward("execute", false);
      }
    }
    return { ok: true };
  }

  hasIncompletePlanTasks(): boolean {
    return (
      this.state.planTotalTasks > 0 &&
      this.state.planCompletedIndices.length < this.state.planTotalTasks
    );
  }

  private setExclusiveActivePhase(target: Phase): void {
    const targetIdx = PHASES.indexOf(target);
    for (let i = 0; i < PHASES.length; i += 1) {
      const p = PHASES[i];
      if (i < targetIdx) {
        if (this.state.phases[p] === "active") this.state.phases[p] = "complete";
      } else if (i === targetIdx) {
        this.state.phases[p] = "active";
      } else {
        this.state.phases[p] = "pending";
      }
    }
    this.state.currentPhase = target;
  }

  advanceForward(target: Phase, markTargetComplete = false): boolean {
    const targetIdx = PHASES.indexOf(target);
    const cur = this.state.currentPhase;
    const curIdx = cur ? PHASES.indexOf(cur) : -1;
    let changed = false;

    if (cur && curIdx < targetIdx && this.state.phases[cur] === "active") {
      const canAutoComplete =
        (cur !== "execute" || !this.hasIncompletePlanTasks()) &&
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
      // Ensure no other phase remains active when activating `target`
      for (const p of PHASES) {
        if (p !== target && this.state.phases[p] === "active") {
          const pIdx = PHASES.indexOf(p);
          if (pIdx > targetIdx) {
            this.state.phases[p] = "pending";
          } else if (p !== "execute" || !this.hasIncompletePlanTasks()) {
            this.state.phases[p] = "complete";
          }
          changed = true;
        }
      }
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
    const hadPassedReview = this.state.reviewed || this.state.redTeamEverPassed;
    this.state.verified = false;
    this.state.reviewed = false;
    if (hadPassedReview && this.state.redTeamEverPassed) {
      this.state.postPassEdited = true;
    }
    this.state.completionPrompted = false;
    this.state.lastExitPromptSignature = undefined;
    if (this.state.phases.verify === "complete" || this.state.phases.verify === "active") {
      this.state.phases.verify = "pending";
    }
    if (this.state.phases.review === "complete" || this.state.phases.review === "active") {
      this.state.phases.review = "pending";
    }
    if (this.state.phases.finish === "complete" || this.state.phases.finish === "active") {
      this.state.phases.finish = "pending";
    }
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

  applyApprovalIntent(
    intent: ApprovalIntent,
    executionMode?: "subagent" | "direct" | "unspecified",
  ): boolean {
    if (executionMode === "subagent" || executionMode === "direct") {
      this.state.executionMode = executionMode;
    }
    if (intent === "approve_plan") {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
      this.state.multiFileApproved = true;
      this.state.designPrompted = true;
      this.state.planPrompted = true;
      if (this.state.phases.brainstorm === "active") this.state.phases.brainstorm = "complete";
      if (this.state.phases.plan === "active") this.state.phases.plan = "complete";
      this.advanceForward("execute", false);
      return true;
    }
    if (intent === "skip_plan_and_code") {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
      this.state.multiFileApproved = true;
      this.state.designPrompted = true;
      this.state.planPrompted = true;
      if (this.state.phases.brainstorm === "active") this.state.phases.brainstorm = "complete";
      this.advanceForward("execute", false);
      return true;
    }
    if (intent === "approve_design_only") {
      this.state.brainstormApproved = true;
      this.state.designPrompted = true;
      if (this.state.phases.brainstorm === "active") this.state.phases.brainstorm = "complete";
      this.advanceForward("plan", false);
      return true;
    }
    if (intent === "revise") {
      this.state.planApproved = false;
      this.state.designPrompted = false;
      this.state.planPrompted = false;
      return true;
    }
    return false;
  }

  onInput(text: string, opts?: { forbidsPlanFilesInRepo?: boolean }): boolean {
    let changed = false;
    const lower = text.trim().toLowerCase();
    const skill = parseSkillFromText(text);

    // Explicit execution / skip-plan signals unlock coding immediately
    const explicitSkipPlan =
      skill === "executing-plans" ||
      skill === "subagent-driven-development" ||
      /\b(?:skip\s+plan|start\s+coding|code\s+now|just\s+build)\b/i.test(lower);

    if (explicitSkipPlan && !this.state.planApproved) {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
      this.state.multiFileApproved = true;
      if (this.state.phases.brainstorm === "active") this.state.phases.brainstorm = "complete";
      if (this.state.phases.plan === "active") this.state.phases.plan = "complete";
      changed = true;
    } else if (this.state.artifacts.plan && !this.state.planApproved && lower.length > 0) {
      // Plan doc already exists: user's reply approves execution unless they ask to revise
      const wantsRevise = /\b(?:revise|change|adjust|wait|hold|don'?t\s+code|redo)\b/i.test(lower);
      if (!wantsRevise) {
        this.state.brainstormApproved = true;
        this.state.planApproved = true;
        this.state.multiFileApproved = true;
        if (this.state.phases.plan === "active") this.state.phases.plan = "complete";
        changed = true;
      }
    } else if (
      opts?.forbidsPlanFilesInRepo &&
      this.state.brainstormApproved &&
      !this.state.planApproved &&
      lower.length > 0 &&
      /\b(?:looks?\s+good|lgtm|approv(?:e|ed)|go\s+ahead|proceed|implement(?:\s+it)?|build\s+it|yes|sure|sounds\s+good)\b/i.test(lower) &&
      !/\b(?:revise|change|adjust|wait|hold|don'?t\s+code|redo)\b/i.test(lower)
    ) {
      // Repo forbids plan files in repo: explicit approval reply after brainstorm unlocks execution cleanly!
      this.state.planApproved = true;
      this.state.multiFileApproved = true;
      if (this.state.phases.brainstorm === "active") this.state.phases.brainstorm = "complete";
      if (this.state.phases.plan === "active") this.state.phases.plan = "complete";
      this.advanceForward("execute", false);
      changed = true;
    } else if (
      !this.state.brainstormApproved &&
      (this.state.phases.brainstorm !== "pending" || this.state.triage?.needsBrainstorm === true) &&
      lower.length > 0
    ) {
      // Brainstorm reply: mark brainstorm dialogue active/progressing, but keep planApproved=false
      // so design & implementation plan docs are written and approved before code edits!
      this.state.brainstormApproved = true;
      changed = true;
    }

    if (!skill) return changed;
    if (this.recordLoadedSkill(skill)) changed = true;
    if (skill === "security-review") {
      this.state.lastReviewSource = "/security-review";
      return this.advanceForward("review", false) || changed;
    }
    const phase = SKILL_TO_PHASE[skill];
    if (!phase) return changed;
    if (skill === "systematic-debugging" && this.state.phases.brainstorm === "pending") {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
    }
    return this.advanceForward(phase, false) || changed;
  }

  evaluateExitReadiness(opts?: { chromeAvailable?: boolean }): ExitReadiness {
    if (
      this.state.trivialBypass ||
      !this.state.codeEdited ||
      this.state.triage?.kind === "research" ||
      this.state.triage?.kind === "ideation"
    ) {
      return { ready: true, readyForCommit: true, gaps: [] };
    }

    const gaps: ReadinessGap[] = [];
    const chromeAvailable = opts?.chromeAvailable !== false;

    if (this.hasIncompletePlanTasks()) {
      const done = this.state.planCompletedIndices.length;
      const total = this.state.planTotalTasks;
      gaps.push({
        kind: "incomplete_tasks",
        label: `${done}/${total} plan tasks complete`,
        actionHint:
          'Complete remaining tasks and update plan_tracker({ action: "update", index, status: "complete" }).',
        blockingForCommit: false,
        blockingForIntegration: true,
      });
    }

    const verifyNeeded = this.state.triage?.verifyMethod !== "none_docs";
    if (verifyNeeded && !this.state.verified) {
      const cmd = this.state.triage?.testCommand || "your test/verification suite";
      gaps.push({
        kind: "unverified_tests",
        label: "tests unverified",
        actionHint: `Run \`${cmd}\` via native bash and observe 0 failures.`,
        blockingForCommit: true,
        blockingForIntegration: true,
      });
    }

    const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
    if (needsUi && chromeAvailable && !this.state.browserVerified) {
      gaps.push({
        kind: "unverified_ui",
        label: "browser UI unverified",
        actionHint:
          "Verify rendered UI + 0 console errors via chrome_navigate + chrome_snapshot/chrome_execute_js (or a passing headless browser smoke test).",
        blockingForCommit: this.state.uiEdited,
        blockingForIntegration: true,
      });
    }

    if (this.state.pendingTddRemediation) {
      gaps.push({
        kind: "tdd_remediation",
        label: `test/TDD gap flagged (${this.state.pendingTddRemediation.reason.slice(0, 70)})`,
        actionHint:
          this.state.pendingTddRemediation.remediation ||
          "Add/run covering tests for the modified production code and observe them pass.",
        blockingForCommit: false,
        blockingForIntegration: true,
      });
    }

    const needsReview = this.state.triage
      ? this.state.triage.needsRedTeam
      : this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending";
    if (needsReview && !this.state.reviewed) {
      if (this.state.needsRedTeamRerun) {
        gaps.push({
          kind: "red_team_rerun",
          label: "red-team re-run required (prior BLOCK)",
          actionHint:
            'Re-dispatch subagent({ agent: "red-team", task: "...", cwd: "..." }) against your updated diff and obtain Verdict: PASS.',
          blockingForCommit: false,
          blockingForIntegration: true,
        });
      } else {
        gaps.push({
          kind: "review_required",
          label: "red-team review pending",
          actionHint:
            'Dispatch subagent({ agent: "red-team", task: "...", cwd: "..." }) against your diff and callers and obtain Verdict: PASS.',
          blockingForCommit: false,
          blockingForIntegration: true,
        });
      }
    }

    const readyForCommit = !gaps.some((g) => g.blockingForCommit);
    return { ready: gaps.length === 0, readyForCommit, gaps };
  }

  onSkillRead(
    rawPath: string,
    opts?: { chromeAvailable?: boolean; repoProfile?: RepoProfile; cwd?: string },
  ): { changed: boolean; warning?: string } {
    const baseCwd = opts?.cwd || opts?.repoProfile?.repoRoot || process.cwd();
    let skill: string | null = null;
    if (opts?.repoProfile?.installedSkills && rawPath) {
      const realRead = resolveRealPathSafe(rawPath, baseCwd);
      for (const info of Object.values(opts.repoProfile.installedSkills)) {
        if (resolveRealPathSafe(info.path, baseCwd) === realRead) {
          skill = info.name.toLowerCase();
          break;
        }
      }
    }
    const dirSkill = parseSkillFromReadPath(rawPath);
    let skillRecorded = false;
    if (skill) skillRecorded = this.recordLoadedSkill(skill) || skillRecorded;
    if (dirSkill) skillRecorded = this.recordLoadedSkill(dirSkill) || skillRecorded;
    const effectiveSkill = skill || dirSkill;
    if (!effectiveSkill) return { changed: false };
    const phase = SKILL_TO_PHASE[effectiveSkill];
    if (!phase) return { changed: skillRecorded };
    if (effectiveSkill === "systematic-debugging" && this.state.phases.brainstorm === "pending") {
      this.state.brainstormApproved = true;
      this.state.planApproved = true;
    }
    if (phase === "finish" && !this.state.trivialBypass && this.state.codeEdited) {
      const readiness = this.evaluateExitReadiness(opts);
      if (!readiness.ready) {
        const summary = readiness.gaps.map((g) => `${g.label} (${g.actionHint})`).join("; ");
        return {
          changed: skillRecorded,
          warning: `⚠️ WORKFLOW GATE [NOT READY TO FINISH]: You loaded \`${effectiveSkill}\`, but exit readiness gates are still incomplete: ${summary} Complete these BEFORE prompting the user to merge or running git merge/push/pr.`,
        };
      }
    }
    return { changed: this.advanceForward(phase, false) || skillRecorded };
  }

  onFileMutated(
    rawPath: string,
    cwd: string,
    currentBranch?: string | null,
    opts?: {
      hasNextOrNuxt?: boolean;
      learned?: LearnedRepoProfile;
      fileSnippet?: string;
      repoContract?: RepoContract;
    },
  ): { changed: boolean; warnings: string[]; ambiguousUiCandidate?: string } {
    const warnings: string[] = [];

    // Support external plan/design files stored outside repo when repo forbids plan files in repo
    if (isExternalPlanPath(rawPath, cwd)) {
      const resolvedExt = resolveRealPathSafe(rawPath, cwd);
      if (isExternalDesignDocPath(rawPath, cwd)) {
        this.state.artifacts.brainstorm = resolvedExt;
        this.state.designPrompted = false;
        this.advanceForward("brainstorm", true);
        if (!this.state.planApproved && !this.state.trivialBypass) {
          warnings.push(
            `ℹ️ WORKFLOW GATE [DESIGN SAVED]: External design \`${resolvedExt}\` saved (honoring repo no-plan-files policy). Summarize the design concisely and END YOUR TURN now so the user can review and approve.`,
          );
        }
        return { changed: true, warnings };
      }
      this.state.artifacts.plan = resolvedExt;
      this.state.planPrompted = false;
      this.advanceForward("plan", true);
      if (!this.state.planApproved && !this.state.trivialBypass) {
        warnings.push(
          `ℹ️ WORKFLOW GATE [PLAN SAVED]: External plan \`${resolvedExt}\` saved (honoring repo no-plan-files policy). STOP and END YOUR TURN now so the user can review the plan and choose Subagent-Driven vs. Direct execution.`,
        );
      }
      return { changed: true, warnings };
    }

    const rel = toRepoRelative(rawPath, cwd);
    if (!rel) return { changed: false, warnings: [] };

    if (isDesignDocPath(rel)) {
      this.state.artifacts.brainstorm = rel;
      this.state.designPrompted = false;
      this.advanceForward("brainstorm", true);
      if (!this.state.planApproved && !this.state.trivialBypass) {
        warnings.push(
          `ℹ️ WORKFLOW GATE [DESIGN SAVED]: \`${rel}\` saved. Summarize the design concisely and END YOUR TURN now (do NOT edit code or scaffold files yet) so the user can review and approve.`,
        );
      }
      return { changed: true, warnings };
    }
    if (isPlanDocPath(rel)) {
      this.state.artifacts.plan = rel;
      this.state.planPrompted = false;
      this.advanceForward("plan", true);
      if (!this.state.planApproved && !this.state.trivialBypass) {
        warnings.push(
          `ℹ️ WORKFLOW GATE [PLAN SAVED]: \`${rel}\` saved. STOP and END YOUR TURN now (do NOT run plan_tracker init or edit code/config yet) so the user can review the plan and choose Subagent-Driven vs. Direct execution.`,
        );
      }
      return { changed: true, warnings };
    }

    const codeFile = isCodeFile(rel);
    const configFile = !codeFile && isConfigFile(rel);
    if (!codeFile && !configFile) return { changed: false, warnings: [] };

    if (codeFile && isTestFile(rel)) {
      this.state.testFileTouched = true;
      this.state.codeEdited = true;
      pushBoundedTraceEvent(this.state.tddTrace, { kind: "edit_test", target: rel });
      this.state.lastAuditedDirectTraceLen = undefined;
      this.invalidatePostExecutePhases();
      return { changed: true, warnings };
    }

    if (configFile) {
      this.state.codeEdited = true;
      pushBoundedTraceEvent(this.state.tddTrace, { kind: "edit_config", target: rel });
      this.invalidatePostExecutePhases();
      return { changed: true, warnings };
    }

    // Source code file mutated
    this.state.codeEdited = true;
    if (!this.state.editedSourceFiles.includes(rel)) {
      this.state.editedSourceFiles.push(rel);
    }
    const mutKind = classifyMutationKind(rel, {
      isCodeFile,
      isTestFile,
      isPureStylingOrMarkup,
      isConfigFile,
    });
    if (mutKind) {
      pushBoundedTraceEvent(this.state.tddTrace, { kind: mutKind, target: rel });
      this.state.lastAuditedDirectTraceLen = undefined;
    }

    let ambiguousUiCandidate: string | undefined;
    const learnedNonUi = opts?.learned?.nonUiPaths || [];
    const learnedUi = opts?.learned?.uiPaths || [];

    if (learnedUi.includes(rel)) {
      this.state.uiEdited = true;
      this.state.browserVerified = false;
    } else if (learnedNonUi.includes(rel)) {
      // Explicitly verified non-browser file (e.g., email template / API route)
    } else if (isUiFile(rel, Boolean(opts?.hasNextOrNuxt))) {
      if (this.state.triage && this.state.triage.needsBrowserVerify === false) {
        // Model said no browser verify, yet edited a markup/UI-looking file -> inspect via Micro-Critic!
        ambiguousUiCandidate = rel;
      } else {
        this.state.uiEdited = true;
        this.state.browserVerified = false;
      }
    } else if (opts?.fileSnippet && hasBrowserUiContentSignals(opts.fileSnippet)) {
      // Content-signal UI detection (e.g. Streamlit/Gradio .py, Leptos .rs, DOM-using .ts outside standard dirs)
      if (this.state.triage && this.state.triage.needsBrowserVerify === false) {
        ambiguousUiCandidate = rel;
      } else {
        this.state.uiEdited = true;
        this.state.browserVerified = false;
      }
    }

    this.invalidatePostExecutePhases();

    if (
      !this.state.branchWarned &&
      (currentBranch === "main" || currentBranch === "master")
    ) {
      this.state.branchWarned = true;
      warnings.push(
        `⚠️ WORKFLOW GATE [BRANCH]: Editing source files directly on '${currentBranch}'. Consider isolating feature work in a worktree (git worktree add .worktrees/<name> -b feat/<name>).`,
      );
    }

    if (
      !this.state.tddWarned &&
      !this.state.testFileTouched &&
      !this.state.testRunSeen &&
      !isPureStylingOrMarkup(rel) &&
      this.state.triage?.verifyMethod !== "none_docs"
    ) {
      this.state.tddWarned = true;
      if (opts?.repoContract?.forbidsUnsolicitedTests) {
        warnings.push(
          "⚠️ WORKFLOW GATE [VERIFY]: Source logic file modified before running the repo's existing test suite (repo AGENTS.md forbids adding unsolicited tests — run the existing suite and exercise the modified path).",
        );
      } else {
        warnings.push(
          "⚠️ WORKFLOW GATE [TDD]: Source logic file modified before any test file or test run was observed. Write/run a failing test first for new behavior, or run covering tests for existing code.",
        );
      }
    }

    return { changed: true, warnings, ambiguousUiCandidate };
  }

  syncDerivedPhases(opts?: { chromeAvailable?: boolean }): void {
    // Reconcile phase strip with evidence flags so verify/review never sit "pending" behind a completed later phase,
    // and never mark verify complete while UI verification or TDD remediation is still pending!
    const chromeAvailable = opts?.chromeAvailable !== false;
    const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
    const uiReady = !needsUi || !chromeAvailable || this.state.browserVerified;
    if (
      !this.hasIncompletePlanTasks() &&
      this.state.verified &&
      uiReady &&
      !this.state.pendingTddRemediation &&
      this.state.phases.verify !== "complete"
    ) {
      if (this.state.phases.execute === "active") {
        this.state.phases.execute = "complete";
      }
      this.state.phases.verify = "complete";
      if (
        this.state.currentPhase === null ||
        PHASES.indexOf(this.state.currentPhase) < PHASES.indexOf("verify")
      ) {
        this.state.currentPhase = "verify";
      }
    }
    if (this.state.phases.finish === "complete") {
      if (this.state.verified && uiReady && this.state.phases.verify !== "complete") {
        this.state.phases.verify = "complete";
      }
      if (this.state.reviewed && this.state.phases.review !== "complete") {
        this.state.phases.review = "complete";
      }
    }
  }

  onPlanTracker(
    input: Record<string, unknown>,
    isError: boolean,
  ): { changed: boolean; warning?: string; enteredVerify?: boolean } {
    if (isError) return { changed: false };
    const action = String(input.action ?? "");
    if (action === "init") {
      const tasks = Array.isArray(input.tasks) ? input.tasks : [];
      const prevTotal = this.state.planTotalTasks;
      const hadCompleted = this.state.planCompletedIndices.length > 0;
      this.state.planTotalTasks = tasks.length;
      this.state.planCompletedIndices = [];
      if (tasks.length > 0 && (tasks.length !== prevTotal || hadCompleted) && this.state.phases.execute === "complete") {
        this.state.phases.execute = "active";
        this.state.currentPhase = "execute";
      }
      const metaTasks = tasks
        .map((t) => (typeof t === "string" ? t : typeof (t as any)?.title === "string" ? (t as any).title : ""))
        .filter((title) =>
          /\b(?:red[- ]?team|final\s+(?:review|verification)|finishing[- ]a[- ]development[- ]branch|merge\s+(?:the\s+)?(?:branch|pr)|open\s+(?:a\s+)?pr)\b/i.test(
            title,
          ),
        );
      const warning =
        metaTasks.length > 0
          ? `⚠️ WORKFLOW GATE [PLAN TRACKER SCOPE]: Detected post-execute phase task(s) in plan_tracker (${metaTasks.slice(0, 2).join("; ")}). Keep plan_tracker for implementation tasks only — verify, review, and finish open automatically in their own phases once all implementation tasks complete.`
          : undefined;
      return { changed: this.advanceForward("execute", false) || tasks.length > 0, warning };
    }
    if (action === "update") {
      const idx = input.index;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) return { changed: false };
      if (this.state.planTotalTasks > 0 && idx >= this.state.planTotalTasks) return { changed: false };

      const status = String(input.status ?? "");
      const wasIncomplete = this.hasIncompletePlanTasks();
      const set = new Set(this.state.planCompletedIndices);
      if (status === "complete") {
        set.add(idx);
      } else {
        set.delete(idx);
      }
      this.state.planCompletedIndices = [...set].sort((a, b) => a - b);

      let enteredVerify = false;
      if (
        this.state.planTotalTasks > 0 &&
        this.state.planCompletedIndices.length >= this.state.planTotalTasks &&
        this.state.phases.execute === "active"
      ) {
        this.state.phases.execute = "complete";
        if (wasIncomplete) {
          enteredVerify = true;
          this.advanceForward("verify", false);
        }
      }
      this.syncDerivedPhases();
      let warning: string | undefined;
      if (
        status === "complete" &&
        this.state.codeEdited &&
        !this.state.verified &&
        this.state.triage?.verifyMethod !== "none_docs"
      ) {
        const cmd = this.state.triage?.testCommand || "your test/verification suite";
        warning = `⚠️ WORKFLOW GATE [TASK UNVERIFIED]: Marked task #${idx} complete while code edits remain unverified. Just like subagent mode, run \`${cmd}\` and exercise the modified behavior before advancing.`;
      }
      return { changed: true, warning, enteredVerify };
    }
    return { changed: false };
  }

  buildPostVerifyNudges(chromeAvailable = true): string[] {
    const warnings: string[] = [];
    if (!this.state.codeEdited) return warnings;

    // Don't nudge final UI/red-team review mid-plan while tasks remain in plan_tracker
    if (this.hasIncompletePlanTasks()) return warnings;

    const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
    const uiPending = needsUi && chromeAvailable && !this.state.browserVerified;
    if (uiPending) {
      warnings.push(
        "ℹ️ WORKFLOW GATE [NEXT: UI VERIFY]: Browser UI changes detected. Verify the actual modified UI surface & target viewport + 0 console errors via chrome_navigate + chrome_snapshot/chrome_execute_js BEFORE dispatching red-team (keep chrome_* active until session ends for cache hits).",
      );
      return warnings; // Verify-first: do NOT nudge red-team while browser UI verification is still pending!
    }

    const needsReview = this.state.triage
      ? this.state.triage.needsRedTeam
      : this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending";
    if (needsReview && !this.state.reviewed) {
      if (this.state.redTeamCircuitBroken) {
        warnings.push(
          `ℹ️ WORKFLOW GATE [RED-TEAM LIMIT REACHED]: \`red-team\` has already run ${this.state.redTeamRuns} time(s) (${this.state.redTeamBlocks} BLOCK). Do NOT loop blindly — summarize the diff & remaining items and let the user decide whether to re-run or accept.`,
        );
      } else {
        const prefix = this.state.needsRedTeamRerun
          ? 'ℹ️ WORKFLOW GATE [RE-RUN RED-TEAM]: Fixes are verified green, but your prior `red-team` review was BLOCKED. Re-dispatch a focused subagent({ agent: "red-team", task: "..." }) against your updated diff before claiming done.'
          : 'ℹ️ WORKFLOW GATE [NEXT: RED-TEAM REVIEW]: Verification is green, review is still pending. Dispatch subagent({ agent: "red-team", task: "..." }) against your diff and callers before claiming done.';
        warnings.push(prefix);
      }
    }
    return warnings;
  }

  private restoreUneditedRedTeamPass(): void {
    if (
      this.state.redTeamEverPassed &&
      !this.state.postPassEdited &&
      !this.state.needsRedTeamRerun &&
      !this.state.reviewed
    ) {
      this.state.reviewed = true;
      this.advanceForward("review", true);
    }
  }

  markVerifiedByJudge(
    command: string,
    opts?: { chromeAvailable?: boolean; verifiedBrowserUi?: boolean },
  ): { changed: boolean; warnings: string[] } {
    this.state.testRunSeen = true;
    this.state.lastTestCommand = sanitizeCommandSummary(command);
    this.state.verified = true;
    this.state.lastTestFailed = false;
    pushBoundedTraceEvent(this.state.tddTrace, {
      kind: "bash_test",
      target: this.state.lastTestCommand,
      exitCode: 0,
      passed: true,
    });
    if (opts?.verifiedBrowserUi) {
      this.state.browserVerified = true;
    }
    const chromeAvailable = opts?.chromeAvailable !== false;
    const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
    const uiReady = !needsUi || !chromeAvailable || this.state.browserVerified;
    if (!this.hasIncompletePlanTasks() && uiReady && !this.state.pendingTddRemediation) {
      this.advanceForward("verify", true);
    }
    this.restoreUneditedRedTeamPass();
    this.syncDerivedPhases({ chromeAvailable });
    return { changed: true, warnings: this.buildPostVerifyNudges(chromeAvailable) };
  }

  onBashResult(
    command: string,
    output: string,
    isError: boolean,
    exitCode?: number,
    extraKnownCommands: readonly string[] = [],
    opts?: { chromeAvailable?: boolean; extraKnownBrowserCommands?: readonly string[] },
  ): {
    changed: boolean;
    warnings: string[];
    needsCustomTestJudge?: boolean;
    needsAmbiguousTestJudge?: boolean;
    shouldAuditDirectTdd?: boolean;
  } {
    const warnings: string[] = [];
    let changed = false;
    let needsAmbiguousTestJudge = false;
    let shouldAuditDirectTdd = false;

    const knownBrowserCmds = opts?.extraKnownBrowserCommands || [];
    const recognizedBrowserE2e = isBrowserE2eCommand(command, knownBrowserCmds);
    const recognizedTest = recognizedBrowserE2e || isTestCommand(command, extraKnownCommands);
    const hasFallbackChain = hasUnquotedOrFallback(command);
    const chromeAvailable = opts?.chromeAvailable !== false;
    if (recognizedTest && !hasFallbackChain) {
      this.state.testRunSeen = true;
      this.state.lastTestCommand = sanitizeCommandSummary(command);
      const outcome = classifyTestResult(
        output,
        isError,
        exitCode,
        isExitCodeAuthoritative(command),
      );
      pushBoundedTraceEvent(this.state.tddTrace, {
        kind: "bash_test",
        target: this.state.lastTestCommand,
        exitCode,
        passed: outcome === "pass" ? true : outcome === "fail" ? false : undefined,
        outputTail: sanitizeTraceTail(output, 220),
      });
      if (outcome === "pass") {
        this.state.verified = true;
        this.state.lastTestFailed = false;
        if (recognizedBrowserE2e) {
          this.state.browserVerified = true;
        }
        if (
          this.state.tddTrace.some((e) => e.kind === "edit_prod") &&
          this.state.triage?.verifyMethod !== "none_docs"
        ) {
          shouldAuditDirectTdd = true;
        }
        const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
        const uiReady = !needsUi || !chromeAvailable || this.state.browserVerified;
        if (!this.hasIncompletePlanTasks() && uiReady && !this.state.pendingTddRemediation) {
          this.advanceForward("verify", true);
        }
        this.restoreUneditedRedTeamPass();
        this.syncDerivedPhases({ chromeAvailable });
        warnings.push(...this.buildPostVerifyNudges(chromeAvailable));
      } else if (outcome === "ambiguous") {
        // Piped/truncated test command exited 0 with zero failure patterns -> do NOT falsely mark tests:FAIL;
        // let the atomic Micro-Critic inspect the output tail!
        needsAmbiguousTestJudge = true;
      } else {
        this.state.verified = false;
        this.state.lastTestFailed = true;
        this.state.reviewed = false;
        this.state.redRunObserved = true;
        // Single-active-phase invariant: never leave [verify] and [review] or ✓review together on tests:FAIL!
        if (this.hasIncompletePlanTasks()) {
          this.setExclusiveActivePhase("execute");
        } else {
          this.setExclusiveActivePhase("verify");
        }
      }
      changed = true;
    }

    const gateAction = detectGitGateAction(command);
    if (gateAction) {
      const verifyNeeded = this.state.triage?.verifyMethod !== "none_docs";
      if (verifyNeeded && this.state.codeEdited && !this.state.verified) {
        warnings.push(
          `⚠️ WORKFLOW GATE [VERIFY]: Running \`${gateAction}\` with unverified edits. Run your test/verification suite and observe 0 failures before finalizing.`,
        );
      }
      const reviewNeeded = this.state.triage ? this.state.triage.needsRedTeam : true;
      if (
        reviewNeeded &&
        (gateAction === "merge" || gateAction === "pr" || gateAction === "push" || gateAction === "release") &&
        this.state.codeEdited &&
        !this.state.reviewed
      ) {
        warnings.push(
          `⚠️ WORKFLOW GATE [REVIEW]: Running \`${gateAction}\` without a passing red-team / code-reviewer pass since the last edit. Dispatch subagent({ agent: "red-team", ... }) or run /ponytail-review first.`,
        );
      }
      if (
        (gateAction === "merge" || gateAction === "pr" || gateAction === "release") &&
        !isError &&
        exitCode === 0 &&
        this.state.verified &&
        (!reviewNeeded || this.state.reviewed)
      ) {
        this.advanceForward("finish", true);
        changed = true;
      }
    }

    // If unrecognized command exited 0 cleanly after edits (and isn't a no-op or git command),
    // flag it so the extension can ask the Tier-2 Decision Judge whether it genuinely verified the code
    // (or ran a headless browser UI smoke harness when UI verification is still pending!).
    const needsUiStill =
      (this.state.uiEdited || this.state.triage?.needsBrowserVerify === true) &&
      !this.state.browserVerified;
    const looksBrowserSmoke =
      needsUiStill &&
      /\b(?:smoke|e2e|ui|browser|chromium|chrome|playwright|puppeteer|electron|cypress|headless|console\s+errors?|page\s+errors?)\b/i.test(
        `${command}\n${output.slice(-600)}`,
      );
    const needsCustomTestJudge =
      !recognizedTest &&
      !gateAction &&
      !isError &&
      exitCode === 0 &&
      this.state.codeEdited &&
      (!this.state.verified || looksBrowserSmoke) &&
      !isNoOpCommand(command) &&
      !isRepoFileWriteBash(command);

    return { changed, warnings, needsCustomTestJudge, needsAmbiguousTestJudge, shouldAuditDirectTdd };
  }

  onBrowserToolResult(
    toolName: string,
    isError: boolean,
    outputText = "",
    repoProfile?: RepoProfile,
  ): { changed: boolean; warning?: string; verifyNowComplete?: boolean } {
    if (isError) return { changed: false };
    let changed = false;

    if (toolName === "chrome_click" || toolName === "chrome_press_key" || toolName === "chrome_type") {
      if (!this.state.browserInteractionSinceNav) {
        this.state.browserInteractionSinceNav = true;
        changed = true;
      }
      return { changed };
    }

    // Track last navigated URL & title across navigation/inspection tools
    if (
      toolName === "chrome_navigate" ||
      toolName === "chrome_snapshot" ||
      toolName === "chrome_page_info" ||
      toolName === "chrome_switch_tab"
    ) {
      const parsed = classifyBrowserPageUsability(
        outputText,
        this.state.editedSourceFiles,
        this.state.lastBrowserUrl,
        this.state.lastBrowserTitle,
      );
      if (parsed.freshUrl && parsed.url) {
        if (parsed.url !== this.state.lastBrowserUrl) {
          this.state.lastBrowserUrl = parsed.url.slice(0, 300);
          changed = true;
        }
        // Always replace (or clear!) title on fresh URL so stale previous-page titles never linger
        const nextTitle = (parsed.title || "").slice(0, 200);
        if (nextTitle !== (this.state.lastBrowserTitle || "")) {
          this.state.lastBrowserTitle = nextTitle || undefined;
          changed = true;
        }
        if (this.state.browserInteractionSinceNav) {
          this.state.browserInteractionSinceNav = false;
          changed = true;
        }
      } else if (parsed.title && parsed.title !== this.state.lastBrowserTitle) {
        this.state.lastBrowserTitle = parsed.title.slice(0, 200);
        changed = true;
      }
    }

    if (
      toolName === "chrome_screenshot" ||
      toolName === "chrome_snapshot" ||
      toolName === "chrome_execute_js"
    ) {
      const check = classifyBrowserPageUsability(
        outputText,
        this.state.editedSourceFiles,
        this.state.lastBrowserUrl,
        this.state.lastBrowserTitle,
      );
      if (!check.usable) {
        const refreshHint =
          this.state.browserInteractionSinceNav && toolName !== "chrome_snapshot"
            ? " If you already logged in or navigated via clicks, run `chrome_snapshot` or `chrome_page_info` to confirm the new URL/title."
            : "";
        return {
          changed,
          warning: `⚠️ WORKFLOW GATE [UI NOT VERIFIED]: ${check.reason}.${refreshHint} Navigate to the actual modified UI surface (and target viewport) before claiming UI verification.`,
        };
      }
      this.state.browserVerified = true;
      changed = true;

      // Only mark `verified = true` from Chrome when NO active automated test suite applies!
      const hasAutomatedTests = Boolean(
        this.state.triage?.testCommand ||
          this.state.triage?.verifyMethod === "tests" ||
          (repoProfile?.hasTestFiles && (repoProfile?.discoveredTestCommands?.length || 0) > 0),
      );
      if (
        this.state.triage?.verifyMethod === "browser_chrome" &&
        this.state.codeEdited &&
        !hasAutomatedTests
      ) {
        this.state.verified = true;
      }
      let verifyNowComplete = false;
      if (
        this.state.verified &&
        !this.hasIncompletePlanTasks() &&
        !this.state.pendingTddRemediation
      ) {
        const wasComplete = this.state.phases.verify === "complete";
        this.advanceForward("verify", true);
        this.syncDerivedPhases({ chromeAvailable: true });
        verifyNowComplete = !wasComplete && this.state.phases.verify === "complete";
      }
      return { changed, verifyNowComplete };
    }
    return { changed };
  }

  public isAwaitingApproval(): boolean {
    if (this.state.trivialBypass || this.state.planApproved) return false;
    if (this.state.triage?.needsBrainstorm === true) return true;
    return this.state.phases.brainstorm !== "pending" || this.state.phases.plan !== "pending";
  }

  private approvalBlockReason(attemptedTool: string, repoContract?: RepoContract): string {
    if (this.state.artifacts.plan) {
      return (
        `⚠️ WORKFLOW GATE [AWAITING PLAN APPROVAL]: Blocked \`${attemptedTool}\` because your implementation plan (\`${this.state.artifacts.plan}\`) has NOT been approved by the user yet. ` +
        "ALL code/config writes (write, edit, bash, ctx_execute) and mutating subagents are locked — DO NOT retry with another tool. " +
        "Summarize the plan briefly and END YOUR TURN immediately so the user can review it and choose Subagent-Driven vs. Direct execution."
      );
    }
    if (this.state.artifacts.brainstorm) {
      const nextHint = repoContract?.forbidsPlanFilesInRepo
        ? `Present the step-by-step plan in chat${repoContract.planningArtifactHint ? ` / ${repoContract.planningArtifactHint}` : ""} (or save externally outside the repo)`
        : "Write `docs/plans/<date>-<topic>-plan.md`";
      return (
        `⚠️ WORKFLOW GATE [AWAITING PLAN]: Blocked \`${attemptedTool}\` because design (\`${this.state.artifacts.brainstorm}\`) is saved, but no approved implementation plan exists yet. ` +
        "ALL code/config writes (write, edit, bash, ctx_execute) are locked — DO NOT retry with another tool. " +
        `${nextHint} or END YOUR TURN immediately so the user can review the design and choose the next step.`
      );
    }
    return (
      `⚠️ WORKFLOW GATE [AWAITING APPROVAL]: Blocked \`${attemptedTool}\` because brainstorming is active and no design/plan has been approved yet. ` +
      "ALL code/config writes (write, edit, bash, ctx_execute) are locked — DO NOT retry with another tool. " +
      "Ask clarifying questions via `ask_user` or present 2–3 approaches with trade-offs and END YOUR TURN to wait for the user's approval."
    );
  }

  private needsInitialDecision(): boolean {
    if (this.state.trivialBypass) return false;
    return !this.state.triage;
  }

  private checkProtectedBranch(
    targetDir: string,
    attemptedTool: string,
    overrideBranch?: string | null,
    defaultBranch?: string | null,
    forbidsCommits = false,
  ): { gate: "branch"; reason: string } | null {
    if (this.state.trivialBypass || this.state.branchOverride) return null;
    if (this.state.triage?.needsBrainstorm !== true) return null;

    let branch: string | null;
    if (overrideBranch !== undefined) {
      branch = overrideBranch;
    } else {
      // Walk up to nearest existing directory (in case creating a new nested file inside a worktree)
      let probe = path.resolve(targetDir);
      while (!fs.existsSync(probe)) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      branch = getCurrentGitBranch(probe);
    }

    const protectedSet = new Set(["main", "master"]);
    if (defaultBranch && defaultBranch.trim()) protectedSet.add(defaultBranch.trim());

    if (branch && protectedSet.has(branch)) {
      return {
        gate: "branch",
        reason:
          `⚠️ WORKFLOW GATE [PROTECTED BRANCH]: Blocked \`${attemptedTool}\` directly on \`${branch}\` during a brainstorm workflow. ` +
          `Code edits on \`${branch}\` are NOT allowed — create a feature branch (\`git checkout -b feat/<topic>\`) or isolated worktree (\`/skill:using-git-worktrees\`) first${forbidsCommits ? " (leaving changes uncommitted per repo AGENTS.md)" : ", and make small atomic commits per task"}.`,
      };
    }
    if (branch === null) {
      const initCmd = forbidsCommits
        ? 'git init -b feat/<topic>'
        : 'git init -b main && git add docs/ && git commit -m "docs: design and plan" && git checkout -b feat/<topic>';
      return {
        gate: "branch",
        reason:
          `⚠️ WORKFLOW GATE [GIT HYGIENE REQUIRED]: Blocked \`${attemptedTool}\` because this brainstorm workflow has no git repository / feature branch yet. ` +
          `Initialize git on a feature branch first (e.g. \`${initCmd}\`).`,
      };
    }
    return null;
  }

  private checkGitOrIntegrationCommand(
    command: string,
    cwd: string,
    opts?: {
      chromeAvailable?: boolean;
      forbidsCommits?: boolean;
      repoProfile?: RepoProfile;
      repoContract?: RepoContract;
    },
  ): {
    gate: "verify" | "ui" | "review" | "incomplete_tasks" | "forbids_commits" | "forbids_push" | "forbids_issue_comments" | "skills";
    reason: string;
  } | null {
    if (
      this.state.taskContract?.policies.issueComments.value === "forbid" &&
      isGitHubIssueCommentCommand(command)
    ) {
      return {
        gate: "forbids_issue_comments",
        reason:
          "⚠️ WORKFLOW GATE [GITHUB COMMENTS PAUSED]: Blocked `gh issue/pr comment` per the active Task Contract (user asked to keep work local / off GitHub). Run `/workflow-contract` to inspect.",
      };
    }

    const gateAction = detectGitGateAction(command);
    if (!gateAction) return null;

    if (gateAction === "push" && this.state.taskContract?.policies.push.value === "forbid") {
      return {
        gate: "forbids_push",
        reason:
          "⚠️ WORKFLOW GATE [PUSH FORBIDDEN]: Blocked `git push` per the active Task Contract (user/repo forbids pushing). Run `/workflow-contract` to inspect.",
      };
    }

    if (
      gateAction === "commit" &&
      (opts?.forbidsCommits || this.state.taskContract?.policies.commits.value === "forbid")
    ) {
      return {
        gate: "forbids_commits",
        reason:
          "⚠️ WORKFLOW GATE [COMMITS FORBIDDEN]: Blocked `git commit` because the active Task Contract (User / repo AGENTS.md) forbids committing changes unless explicitly requested.",
      };
    }

    const docsOnlyCommit = gateAction === "commit" && isNonCodeOnlyCommit(command, cwd);
    if (docsOnlyCommit) return null;

    const readiness = this.evaluateExitReadiness({ chromeAvailable: opts?.chromeAvailable });
    if (readiness.ready) {
      if (
        gateAction !== "commit" &&
        this.state.codeEdited &&
        !this.state.skillGateOverride
      ) {
        const missingPost = this.getMissingRequiredSkills(
          opts?.repoProfile,
          opts?.repoContract,
          "post_implement",
        ).filter((m) => SKILL_TO_PHASE[m.name] !== "finish");
        if (missingPost.length > 0) {
          const list = missingPost.map((m) => `- \`${m.name}\` (${m.reason}): read \`${m.path}\``).join("\n");
          return {
            gate: "skills",
            reason: `⚠️ WORKFLOW GATE [POST-IMPLEMENT SKILLS UNREAD]: Read these verification/review skill(s) before \`${gateAction}\`:\n${list}`,
          };
        }
      }
      return null;
    }

    if (gateAction === "commit") {
      const testGap = readiness.gaps.find((g) => g.kind === "unverified_tests");
      if (testGap) {
        return {
          gate: "verify",
          reason: `⚠️ WORKFLOW GATE [VERIFY REQUIRED]: Blocked \`commit\` with unverified code edits. ${testGap.actionHint}`,
        };
      }
      const uiGap = readiness.gaps.find((g) => g.kind === "unverified_ui" && g.blockingForCommit);
      if (uiGap) {
        return {
          gate: "ui",
          reason: `⚠️ WORKFLOW GATE [UI VERIFY REQUIRED]: Blocked \`commit\` after browser UI edits without visual verification. ${uiGap.actionHint}`,
        };
      }
      return null;
    }

    // Integration / release actions (merge, push, pr, release) require FULL exit readiness!
    const testGap = readiness.gaps.find((g) => g.kind === "unverified_tests");
    if (testGap) {
      return {
        gate: "verify",
        reason: `⚠️ WORKFLOW GATE [VERIFY REQUIRED]: Blocked \`${gateAction}\` with unverified code edits. ${testGap.actionHint}`,
      };
    }
    const uiGap = readiness.gaps.find((g) => g.kind === "unverified_ui");
    if (uiGap) {
      return {
        gate: "ui",
        reason: `⚠️ WORKFLOW GATE [UI VERIFY REQUIRED]: Blocked \`${gateAction}\` without browser UI verification. ${uiGap.actionHint}`,
      };
    }
    const tddGap = readiness.gaps.find((g) => g.kind === "tdd_remediation");
    if (tddGap) {
      return {
        gate: "verify",
        reason: `⚠️ WORKFLOW GATE [TEST/TDD REMEDIATION REQUIRED]: Blocked \`${gateAction}\` because ${tddGap.label}. ${tddGap.actionHint}`,
      };
    }
    const reviewGap = readiness.gaps.find(
      (g) => g.kind === "red_team_rerun" || g.kind === "review_required",
    );
    if (reviewGap) {
      return {
        gate: "review",
        reason: `⚠️ WORKFLOW GATE [REVIEW REQUIRED]: Blocked \`${gateAction}\` because ${reviewGap.label}. ${reviewGap.actionHint}`,
      };
    }
    const taskGap = readiness.gaps.find((g) => g.kind === "incomplete_tasks");
    if (taskGap) {
      return {
        gate: "incomplete_tasks",
        reason: `⚠️ WORKFLOW GATE [TASKS INCOMPLETE]: Blocked \`${gateAction}\` with ${taskGap.label}. ${taskGap.actionHint}`,
      };
    }
    return null;
  }

  checkToolCall(
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
    opts?: {
      chromeAvailable?: boolean;
      currentBranch?: string | null;
      defaultBranch?: string | null;
      forbidsCommits?: boolean;
      repoProfile?: RepoProfile;
      repoContract?: RepoContract;
    },
  ): {
    gate:
      | "triage"
      | "brainstorm"
      | "approval"
      | "plan_order"
      | "skills"
      | "tdd"
      | "branch"
      | "scope_drift"
      | "red_team_order"
      | "verify"
      | "ui"
      | "review"
      | "incomplete_tasks"
      | "forbids_commits"
      | "tamper";
    reason: string;
  } | null {
    if (toolName === "read" || toolName === "hashline_read") {
      const rawPath = normalizeToolPath(input.path);
      if (rawPath) {
        const realTarget = resolveRealPathSafe(rawPath, cwd);
        const cfgFiles = [
          resolveRealPathSafe(path.join(getAgentDir(), "workflow-gate.json"), cwd),
          resolveRealPathSafe(path.join(os.homedir(), ".pi", "agent", "workflow-gate.json"), cwd),
          resolveRealPathSafe(path.join(getAgentDir(), "creative-assets.json"), cwd),
          resolveRealPathSafe(path.join(os.homedir(), ".pi", "agent", "creative-assets.json"), cwd),
        ];
        if (cfgFiles.includes(realTarget)) {
          return {
            gate: "tamper",
            reason:
              "⚠️ WORKFLOW GATE [PROTECTED CONFIG]: Reading ~/.pi/agent/workflow-gate.json or creative-assets.json is blocked because they may store API keys. Use /workflow-critic status or /creative-assets status instead.",
          };
        }
      }
      return null;
    }

    if (toolName === "git_worktree" && String(input.action ?? "").trim().toLowerCase() === "merge") {
      if (this.state.trivialBypass) return null;
      return this.checkGitOrIntegrationCommand("git merge worktree", cwd, opts);
    }

    if (toolName === "write" || toolName === "edit" || toolName === "hashline_edit") {
      const rawPath = normalizeToolPath(input.path);
      // Prevent self-tampering with workflow-gate config, storage, or extension code!
      // Expands ~/ and resolves symlinks before checking protected paths (allowing only non-symlink .md inside external plans/).
      if (rawPath && isProtectedWorkflowGatePath(rawPath, cwd, true)) {
        return {
          gate: "tamper",
          reason:
            "⚠️ WORKFLOW GATE [PROTECTED CONFIG]: Direct edits to workflow-gate configuration, profiles, or extension code are blocked to prevent gate tampering. Use /workflow-critic, /workflow-profile, or /workflow-bypass instead.",
        };
      }
      const isExtPlan = rawPath ? isExternalPlanPath(rawPath, cwd) : false;

      if (this.state.trivialBypass) return null;

      const rel = toRepoRelative(String(input.path ?? ""), cwd);
      const isDesign = isExtPlan ? isExternalDesignDocPath(rawPath, cwd) : Boolean(rel && isDesignDocPath(rel));
      const isPlan = isExtPlan ? !isDesign : Boolean(rel && isPlanDocPath(rel));

      if (isDesign || isPlan) {
        if (this.needsInitialDecision()) {
          return {
            gate: "triage",
            reason:
              "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: \"triage\", ... }) BEFORE writing design or plan documents so the task scope, repo rules, and skills are established first.",
          };
        }
        // Prevent same-turn Design+Plan bypass before the user has reviewed/approved the design!
        if (
          isPlan &&
          this.state.triage?.needsBrainstorm &&
          this.state.artifacts.brainstorm &&
          !this.state.brainstormApproved &&
          !this.state.planApproved
        ) {
          return {
            gate: "plan_order",
            reason:
              `⚠️ WORKFLOW GATE [DESIGN APPROVAL REQUIRED]: \`${this.state.artifacts.brainstorm}\` was just saved and has NOT been approved by the user yet. Summarize the design concisely and END YOUR TURN before writing the implementation plan.`,
          };
        }
        return null;
      }

      if (!rel || isPureDocOrAsset(rel)) {
        return null;
      }

      if (this.isAwaitingApproval()) {
        return {
          gate: "approval",
          reason: this.approvalBlockReason(toolName, opts?.repoContract),
        };
      }

      if (this.needsInitialDecision()) {
        return {
          gate: "triage",
          reason:
            "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Before editing code, config, or test files, call workflow_decision({ action: \"triage\", ... }) to declare the task kind (trivial_fix / bugfix / feature / ui_only / refactor / chore_config), required skills, test command, browser & red-team needs, and library check.",
        };
      }

      // Block editing code files when triaged as research, ideation, or none_docs (forces honest re_triage!)
      if (
        isCodeFile(rel) &&
        (this.state.triage?.kind === "research" ||
          this.state.triage?.kind === "ideation" ||
          this.state.triage?.verifyMethod === "none_docs")
      ) {
        return {
          gate: "scope_drift",
          reason:
            `⚠️ WORKFLOW GATE [SCOPE DRIFT DETECTED]: You triaged this task as \`${this.state.triage?.kind}\` / \`${this.state.triage?.verifyMethod}\`, which does not cover editing code file \`${rel}\`. ` +
            'Call workflow_decision({ action: "re_triage", ... }) with an engineering kind and real verification method first.',
        };
      }

      // Scope-Drift Auto-Escalation: if model declared a lightweight 1-file task
      // (`trivial_fix` or `ui_only` with needsBrainstorm=false & needsRedTeam=false),
      // touching a 2nd distinct non-test source file forces `re_triage` (unless multi-file was explicitly approved)!
      const isLightweightSingleFile =
        !this.state.multiFileApproved &&
        (this.state.triage?.kind === "trivial_fix" || this.state.triage?.kind === "ui_only") &&
        !this.state.triage.needsBrainstorm &&
        !this.state.triage.needsRedTeam;
      if (
        isCodeFile(rel) &&
        !isTestFile(rel) &&
        isLightweightSingleFile &&
        this.state.editedSourceFiles.length >= 1 &&
        !this.state.editedSourceFiles.includes(rel)
      ) {
        return {
          gate: "scope_drift",
          reason:
            `⚠️ WORKFLOW GATE [SCOPE DRIFT DETECTED]: You triaged this task as a lightweight 1-file \`${this.state.triage?.kind}\` and already edited \`${this.state.editedSourceFiles[0]}\`, ` +
            `but now want to edit a 2nd source file (\`${rel}\`). Call workflow_decision({ action: "re_triage", kind: "feature" | "bugfix" | "refactor" | "ui_only", needsBrainstorm: true, needsRedTeam: true, ... }) to reassess scope before editing.`,
        };
      }

      // Required-Skills Fulfillment Gate (pre_implement stage): ensure mandatory project skills,
      // impeccable (on UI tasks), brainstorming, systematic-debugging, and TDD skills were actually
      // read before editing source code — without prematurely blocking Task 1 on verify/finish skills!
      if (isCodeFile(rel) && !isTestFile(rel) && !this.state.skillGateOverride) {
        const missing = this.getMissingRequiredSkills(
          opts?.repoProfile,
          opts?.repoContract,
          "pre_implement",
        );
        if (missing.length > 0) {
          const list = missing.map((m) => `- \`${m.name}\` (${m.reason}): read \`${m.path}\``).join("\n");
          return {
            gate: "skills",
            reason:
              `⚠️ WORKFLOW GATE [REQUIRED SKILLS UNREAD]: Read these required skill(s) before editing \`${rel}\`:\n${list}`,
          };
        }
      }

      // Repo-Aware Pre-Edit TDD Gate: for non-markup production logic edits on feature/bugfix/refactor,
      // require either touching a test file or running the repo's test suite first!
      const effectiveContract = opts?.repoContract ?? opts?.repoProfile?.deterministicContract;
      const tKind = this.state.triage?.kind;
      const hasAutomatedTests = Boolean(
        this.state.triage?.testCommand ||
          this.state.triage?.verifyMethod === "tests" ||
          (opts?.repoProfile?.hasTestFiles && (opts?.repoProfile?.discoveredTestCommands?.length || 0) > 0),
      );
      if (
        isCodeFile(rel) &&
        !isTestFile(rel) &&
        !isPureStylingOrMarkup(rel) &&
        !this.state.tddOverride &&
        !this.state.testFileTouched &&
        !this.state.testRunSeen &&
        hasAutomatedTests &&
        this.state.triage?.verifyMethod !== "none_docs" &&
        (tKind === "feature" || tKind === "bugfix" || tKind === "refactor")
      ) {
        const cmd =
          this.state.triage?.testCommand ||
          opts?.repoProfile?.discoveredTestCommands?.[0] ||
          "your test suite";
        if (
          effectiveContract?.forbidsUnsolicitedTests ||
          this.state.taskContract?.policies.tests.value === "existing_only"
        ) {
          return {
            gate: "tdd",
            reason:
              `⚠️ WORKFLOW GATE [BASELINE TEST REQUIRED]: Blocked editing logic file \`${rel}\` before running existing tests. Task Contract (repo AGENTS.md / user) forbids adding unsolicited test files — run \`${cmd}\` via native bash as a baseline first.`,
          };
        }
        return {
          gate: "tdd",
          reason:
            `⚠️ WORKFLOW GATE [TDD REQUIRED]: Blocked editing production logic file \`${rel}\` before any test file was edited or test run was observed. Write/update a failing test first (Red→Green TDD) or run \`${cmd}\` via native bash first.`,
        };
      }

      const targetDir = path.dirname(
        path.isAbsolute(normalizeToolPath(input.path))
          ? path.resolve(normalizeToolPath(input.path))
          : path.resolve(cwd, normalizeToolPath(input.path)),
      );
      const branchCheck = this.checkProtectedBranch(
        targetDir,
        toolName,
        opts?.currentBranch,
        opts?.defaultBranch,
        Boolean(opts?.forbidsCommits || effectiveContract?.forbidsCommits),
      );
      if (branchCheck) return branchCheck;

      return null;
    }

    if (toolName === "bash") {
      const command = String(input.command ?? "");
      if (isBashTamperingWorkflowGate(command)) {
        return {
          gate: "tamper",
          reason:
            "⚠️ WORKFLOW GATE [PROTECTED CONFIG]: Accessing or modifying workflow-gate configuration, state, or extension files via bash is blocked. Use /workflow-critic, /workflow-profile, or /workflow-bypass instead.",
        };
      }
      if (this.state.trivialBypass) return null;
      if (isRepoFileWriteBash(command)) {
        if (this.isAwaitingApproval()) {
          return {
            gate: "approval",
            reason: this.approvalBlockReason("bash", opts?.repoContract),
          };
        }
        if (this.needsInitialDecision()) {
          return {
            gate: "triage",
            reason:
              "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: \"triage\", ... }) before writing repo files via bash.",
          };
        }
        const branchCheck = this.checkProtectedBranch(
          cwd,
          "bash",
          opts?.currentBranch,
          opts?.defaultBranch,
          Boolean(opts?.forbidsCommits || opts?.repoContract?.forbidsCommits),
        );
        if (branchCheck) return branchCheck;
      }
      const gitCheck = this.checkGitOrIntegrationCommand(command, cwd, opts);
      if (gitCheck) return gitCheck;
      return null;
    }

    if (this.state.trivialBypass) return null;

    if (toolName === "plan_tracker") {
      if (String(input.action ?? "") === "init" && this.needsInitialDecision()) {
        return {
          gate: "triage",
          reason:
            "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: \"triage\", ... }) before initializing `plan_tracker`.",
        };
      }
      return null;
    }

    if (toolName === "ask_user") {
      if (this.needsInitialDecision()) {
        return {
          gate: "triage",
          reason:
            "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: \"triage\", ... }) before starting interactive `ask_user` brainstorming questions.",
        };
      }
      return null;
    }

    if (toolName === "ctx_execute" || toolName === "ctx_batch_execute") {
      const batchCmds = Array.isArray(input.commands)
        ? input.commands.map((c: any) =>
            typeof c === "string" ? c : String(c?.command ?? c?.code ?? ""),
          )
        : [];
      const code = [String(input.code ?? ""), ...batchCmds].filter(Boolean).join("\n");
      if (isBashTamperingWorkflowGate(code)) {
        return {
          gate: "tamper",
          reason:
            "⚠️ WORKFLOW GATE [PROTECTED CONFIG]: Accessing or modifying workflow-gate configuration, state, or extension code via ctx_execute is blocked. Use /workflow-critic, /workflow-profile, or /workflow-bypass instead.",
        };
      }
      const looksWrite =
        isRepoFileWriteBash(code) ||
        /\b(?:writeFileSync|writeFile|write_text|write_bytes)\s*\(/.test(code) ||
        /\bopen\s*\([^)]*,\s*["'][wax+]/.test(code);
      if (looksWrite) {
        if (this.isAwaitingApproval()) {
          return {
            gate: "approval",
            reason: this.approvalBlockReason(toolName, opts?.repoContract),
          };
        }
        if (this.needsInitialDecision()) {
          return {
            gate: "triage",
            reason:
              "⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: \"triage\", ... }) before writing repo files via ctx_execute.",
          };
        }
        const branchCheck = this.checkProtectedBranch(
          cwd,
          toolName,
          opts?.currentBranch,
          opts?.defaultBranch,
          opts?.repoContract?.forbidsCommits ?? false,
        );
        if (branchCheck) return branchCheck;
      }
      const gitCheck = this.checkGitOrIntegrationCommand(code, cwd, opts);
      if (gitCheck) return gitCheck;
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
      const subCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : cwd;
      const mutating = requested.filter((a) => !isReadOnlyAgent(a, subCwd));
      if (mutating.length > 0) {
        if (this.isAwaitingApproval()) {
          return {
            gate: "approval",
            reason: this.approvalBlockReason(`subagent(${mutating.join(", ")})`),
          };
        }
        if (this.needsInitialDecision()) {
          return {
            gate: "triage",
            reason:
              `⚠️ WORKFLOW GATE [DECISION REQUIRED]: Call workflow_decision({ action: "triage", ... }) before dispatching mutating subagent (${mutating.join(", ")}). (Read-only subagents like \`researcher\` are allowed during Recon.)`,
          };
        }
        if (!this.state.skillGateOverride) {
          const missing = this.getMissingRequiredSkills(
            opts?.repoProfile,
            opts?.repoContract,
            "pre_implement",
          );
          if (missing.length > 0) {
            const list = missing.map((m) => `- \`${m.name}\` (${m.reason}): read \`${m.path}\``).join("\n");
            return {
              gate: "skills",
              reason:
                `⚠️ WORKFLOW GATE [REQUIRED SKILLS UNREAD]: Read these required skill(s) before delegating implementation to \`${mutating.join(", ")}\`:\n${list}`,
            };
          }
        }
        const branchCheck = this.checkProtectedBranch(
          subCwd,
          `subagent(${mutating.join(", ")})`,
          opts?.currentBranch,
          opts?.defaultBranch,
        );
        if (branchCheck) return branchCheck;
      }

      // Review-Phase-Only Red-Team Gate: red-team is strictly a `review` phase auditor!
      // Block while awaiting design/plan approval, while plan_tracker tasks remain incomplete,
      // while TDD/test remediation is unresolved, or while tests/UI are unverified.
      if (requested.includes("red-team")) {
        if (this.isAwaitingApproval()) {
          return {
            gate: "approval",
            reason: this.approvalBlockReason("subagent(red-team)", opts?.repoContract),
          };
        }
        if (this.hasIncompletePlanTasks()) {
          const done = this.state.planCompletedIndices.length;
          const total = this.state.planTotalTasks;
          return {
            gate: "red_team_order",
            reason:
              `⚠️ WORKFLOW GATE [REVIEW PHASE ONLY]: Blocked dispatching \`red-team\` while \`execute\` still has incomplete plan_tracker tasks (${done}/${total} complete). Finish all implementation tasks, run full verification, and enter the \`review\` phase before dispatching \`red-team\`.`,
          };
        }
        if (this.state.pendingTddRemediation) {
          return {
            gate: "red_team_order",
            reason:
              `⚠️ WORKFLOW GATE [TDD/TEST REMEDIATION REQUIRED]: Blocked dispatching \`red-team\` while a test/TDD gap remains unresolved (${this.state.pendingTddRemediation.reason}). ${this.state.pendingTddRemediation.remediation || "Add/run covering tests and observe them pass first."}`,
          };
        }
        if (this.state.codeEdited) {
          const verifyNeeded = this.state.triage?.verifyMethod !== "none_docs";
          if (verifyNeeded && !this.state.verified) {
            const cmd =
              this.state.triage?.testCommand ||
              opts?.repoProfile?.discoveredTestCommands?.[0] ||
              "your test/verification suite";
            return {
              gate: "red_team_order",
              reason:
                `⚠️ WORKFLOW GATE [VERIFY BEFORE RED-TEAM]: Blocked dispatching \`red-team\` while edits are unverified. Run \`${cmd}\` (and exercise your changed code path) first so red-team audits working code instead of catching basic syntax/NameError crashes.`,
            };
          }
          const needsUi = this.state.uiEdited || this.state.triage?.needsBrowserVerify === true;
          if (needsUi && opts?.chromeAvailable !== false && !this.state.browserVerified) {
            return {
              gate: "red_team_order",
              reason:
                "⚠️ WORKFLOW GATE [UI VERIFY BEFORE RED-TEAM]: Blocked dispatching `red-team` before browser UI verification. Verify the modified UI surface in Chrome (or a passing headless browser test) first.",
            };
          }
        }
      }
    }

    return null;
  }

  onSubagentDispatched(requestedAgents: readonly string[]): boolean {
    if (requestedAgents.includes("red-team")) {
      return this.advanceForward("review", false);
    }
    return false;
  }

  applyMilestoneReviewVerdict(
    verdict: "pass" | "block",
    sourceLabel: string,
    isRedTeam: boolean,
  ): boolean {
    this.state.lastReviewSource = sourceLabel;
    if (isRedTeam) {
      this.state.redTeamRuns = (this.state.redTeamRuns || 0) + 1;
    }
    if (verdict === "pass") {
      this.state.reviewed = true;
      this.state.needsRedTeamRerun = false;
      this.state.redTeamRerunPrompted = false;
      if (isRedTeam) {
        this.state.redTeamEverPassed = true;
        this.state.postPassEdited = false;
        this.state.redTeamCircuitBroken = false;
      }
      this.advanceForward("review", true);
      this.syncDerivedPhases();
    } else {
      this.state.reviewed = false;
      if (isRedTeam) {
        this.state.needsRedTeamRerun = true;
        this.state.redTeamRerunPrompted = false;
        this.state.redTeamBlocks = (this.state.redTeamBlocks || 0) + 1;
        const isCompact = this.state.workflowTier === "compact";
        // Compact tier: exactly ONE red-team review (no re-dispatch); full tier: up to 2 BLOCKs / 3 runs.
        if (isCompact || this.state.redTeamBlocks >= 2 || this.state.redTeamRuns >= 3) {
          this.state.redTeamCircuitBroken = true;
        }
      }
      this.setExclusiveActivePhase("review");
    }
    return true;
  }

  onSubagentResult(
    input: Record<string, unknown>,
    details: unknown,
    outputText: string,
    isError: boolean,
  ): {
    changed: boolean;
    ambiguousReview?: { reviewerAgent: string; sourceLabel: string; isRedTeam: boolean; outputTail: string };
  } {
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
    if (matchedReviewers.length === 0) return { changed: false };

    const hasRedTeam = matchedReviewers.includes("red-team");
    const hasCodeReviewer = matchedReviewers.includes("code-reviewer");

    // Per-task spec-reviewer is ALWAYS part of `execute`, never the final `review` phase.
    // Per-task code-reviewer while tasks remain incomplete or before verification is also part of `execute`.
    const isFinalMilestoneReview =
      hasRedTeam ||
      (hasCodeReviewer && this.state.verified && !this.hasIncompletePlanTasks());

    if (!isFinalMilestoneReview) {
      return { changed: false };
    }

    const milestoneAgents = hasRedTeam
      ? matchedReviewers.filter((a) => a === "red-team" || a === "code-reviewer")
      : ["code-reviewer"];
    const sourceLabel = `subagent:${milestoneAgents.join("+")}`;

    const results = (details as any)?.results;
    let combinedVerdict: "pass" | "block" | "ambiguous" = isError ? "block" : "pass";
    let ambiguousText = "";

    if (!isError && Array.isArray(results)) {
      const reviewerResults = results.filter((r: any) => milestoneAgents.includes(r?.agent));
      if (reviewerResults.length === 0) {
        combinedVerdict = "block";
      } else {
        for (const r of reviewerResults) {
          if (r?.exitCode !== 0) {
            combinedVerdict = "block";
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
          const v = classifyReviewVerdictDetailed(effectiveText, r.exitCode);
          if (v === "block") {
            combinedVerdict = "block";
            break;
          }
          if (v === "ambiguous") {
            combinedVerdict = "ambiguous";
            ambiguousText = effectiveText;
          }
        }
      }
    } else if (!isError) {
      combinedVerdict = classifyReviewVerdictDetailed(outputText, 0);
      if (combinedVerdict === "ambiguous") ambiguousText = outputText;
    }

    if (combinedVerdict === "ambiguous") {
      return {
        changed: false,
        ambiguousReview: {
          reviewerAgent: milestoneAgents.join("+"),
          sourceLabel,
          isRedTeam: hasRedTeam,
          outputTail: ambiguousText.slice(-1400),
        },
      };
    }

    this.applyMilestoneReviewVerdict(combinedVerdict, sourceLabel, hasRedTeam);
    return { changed: true };
  }
}

const SNAPSHOT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  "dist",
  "build",
  "target",
  "data",
  ".next",
  ".nuxt",
  "coverage",
]);

export function snapshotRepoFiles(cwd: string, maxFiles = 2000): Map<string, number> {
  const out = new Map<string, number>();
  const root = path.resolve(cwd);
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 5 || out.size >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.size >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (SNAPSHOT_SKIP_DIRS.has(name)) continue;
        walk(path.join(dir, name), relPrefix ? `${relPrefix}/${name}` : name, depth + 1);
      } else if (ent.isFile()) {
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        try {
          const st = fs.statSync(path.join(dir, name));
          out.set(rel, st.mtimeMs);
        } catch {
          // ignore races
        }
      }
    }
  };
  walk(root, "", 0);
  return out;
}

export function diffRepoSnapshots(before: Map<string, number>, after: Map<string, number>): string[] {
  const changed: string[] = [];
  for (const [rel, mtime] of after.entries()) {
    const prev = before.get(rel);
    if (prev === undefined || prev !== mtime) {
      changed.push(rel);
    }
  }
  return changed;
}

export interface PiThemeLike {
  fg: (color: string, text: string) => string;
  bold: (text: string) => string;
}

export function detectChromeAvailability(): { usable: boolean; reason?: string } {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { usable: false, reason: "headless Linux (no DISPLAY/WAYLAND_DISPLAY — run 'xvfb-run -a pi' for Chrome tools)" };
  }
  if (process.platform === "darwin") {
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (fs.existsSync(macChrome)) return { usable: true };
    return { usable: false, reason: "Google Chrome.app not found (pi-chrome-dev-tools requires channel: chrome)" };
  }
  if (process.platform === "linux") {
    const chromeBins = [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
      "/usr/local/bin/google-chrome",
    ];
    for (const p of chromeBins) {
      if (fs.existsSync(p)) return { usable: true };
    }
    try {
      execSync("command -v google-chrome || command -v google-chrome-stable", {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      });
      return { usable: true };
    } catch {
      return { usable: false, reason: "Google Chrome not found (pi-chrome-dev-tools requires google-chrome, not chromium)" };
    }
  }
  return { usable: true };
}

export function formatPhaseStrip(state: WorkflowGateState, theme?: PiThemeLike): string {
  const fg = (color: string, text: string) => (theme?.fg ? theme.fg(color, text) : text);
  const bold = (text: string) => (theme?.bold ? theme.bold(text) : text);
  const arrow = fg("dim", "→");
  const sep = fg("dim", " · ");

  const parts = PHASES.map((phase) => {
    const st = state.phases[phase];
    if (st === "complete") return fg("success", `✓${phase}`);
    if (st === "active") {
      if (phase === "execute" && state.planTotalTasks > 0) {
        return fg("accent", bold(`[execute ${state.planCompletedIndices.length}/${state.planTotalTasks}]`));
      }
      return fg("accent", bold(`[${phase}]`));
    }
    return fg("dim", phase);
  });

  const prefix = `${fg("accent", "pi-stack")}${sep}`;
  const flags: string[] = [];

  if (
    !state.trivialBypass &&
    !state.planApproved &&
    (state.triage?.needsBrainstorm || state.phases.brainstorm !== "pending" || state.phases.plan !== "pending")
  ) {
    flags.push(fg("warning", state.artifacts.plan ? "approve:plan" : "approve:design"));
  }

  if (state.codeEdited) {
    if (state.verified) {
      flags.push(fg("success", "tests:✓"));
    } else if (state.lastTestFailed) {
      flags.push(fg("error", bold("tests:FAIL")));
    } else {
      flags.push(fg("warning", "tests:…"));
    }
    const reviewNeeded = state.triage ? state.triage.needsRedTeam : true;
    if (reviewNeeded) {
      if (state.reviewed) {
        flags.push(fg("success", "rev:✓"));
      } else if (state.needsRedTeamRerun) {
        flags.push(fg("warning", "rev:re-run"));
      } else {
        flags.push(fg("warning", "rev:…"));
      }
    }
    if (state.uiEdited) {
      flags.push(state.browserVerified ? fg("success", "ui:✓") : fg("warning", "ui:…"));
    }
  }
  const suffix = flags.length > 0 ? `${sep}${flags.join(" ")}` : "";
  return `${prefix}${parts.join(arrow)}${suffix}`;
}

export function formatStartupStatus(config: DecisionJudgeConfig, ctx?: any): string {
  const theme: PiThemeLike | undefined = ctx?.ui?.theme;
  const fg = (color: string, text: string) => (theme?.fg ? theme.fg(color, text) : text);
  const bold = (text: string) => (theme?.bold ? theme.bold(text) : text);
  const sep = fg("dim", " · ");
  const brand = fg("accent", bold("pi-stack"));

  if (config.criticMode === "off") {
    return `${brand}${sep}${fg("dim", "critic: off")}`;
  }

  let resolvedLabel = config.criticModel;
  const directKey = getDirectOpenRouterKey(config);
  const candidates = resolveCriticCandidates(ctx?.modelRegistry, ctx?.model, config);
  if (config.criticModel === "auto-free") {
    const hasOr = Boolean(directKey) || candidates.some((m: any) => m.provider === "openrouter");
    if (hasOr) {
      resolvedLabel = "openrouter/free";
    } else if (ctx?.model?.provider && ctx?.model?.id) {
      resolvedLabel = `${ctx.model.provider}/${ctx.model.id}`;
    } else {
      resolvedLabel = "active model";
    }
  } else if (config.criticModel === "active") {
    resolvedLabel =
      ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : "active model";
  }

  return `${brand}${sep}${fg("success", `critic: ${resolvedLabel}`)} ${fg("dim", `(${config.criticMode})`)}`;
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

function getGitDiffStat(cwd: string): string {
  try {
    return execSync("git diff --stat", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
  } catch {
    return "";
  }
}

function getGitDiffChangedLines(cwd: string): number | undefined {
  try {
    const out = execSync("git diff --shortstat", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    })
      .toString("utf8")
      .trim();
    if (!out) return 0;
    const ins = Number(out.match(/(\d+)\s+insertions?/)?.[1] || 0);
    const del = Number(out.match(/(\d+)\s+deletions?/)?.[1] || 0);
    return ins + del;
  } catch {
    return undefined;
  }
}

function stateFilePath(cwd: string): string {
  return getWorktreeStatePath(cwd);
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
    const target = stateFilePath(cwd);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Non-fatal on read-only environments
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

function activateChromeToolsOnce(pi: ExtensionAPI, ctx: any): { activated: boolean; total: number } {
  const chromeTools = pi
    .getAllTools()
    .map((t) => t.name)
    .filter((n) => n.startsWith("chrome_"));
  if (chromeTools.length === 0) return { activated: false, total: 0 };
  const active = pi.getActiveTools();
  const activeSet = new Set(active);
  const toAdd = chromeTools.filter((t) => !activeSet.has(t));
  if (toAdd.length > 0) {
    pi.setActiveTools([...active, ...toAdd]);
  }
  ctx?.ui?.setStatus?.("browser-tools", "chrome: on");
  return { activated: toAdd.length > 0, total: chromeTools.length };
}

function activateCreativeToolsOnce(
  pi: ExtensionAPI,
  ctx: any,
  need: AssetNeed,
): { activated: boolean; tools: string[]; providerLabel: string } {
  if (need === "none") return { activated: false, tools: [], providerLabel: "" };
  const wanted = new Set<string>();
  if (need === "2d" || need === "2d+3d") wanted.add("generate_image");
  if (need === "3d" || need === "2d+3d") wanted.add("generate_3d_asset");
  const available = pi
    .getAllTools()
    .map((t) => t.name)
    .filter((n) => wanted.has(n));
  if (available.length === 0) return { activated: false, tools: [], providerLabel: "" };
  const active = pi.getActiveTools();
  const activeSet = new Set(active);
  const toAdd = available.filter((t) => !activeSet.has(t));
  if (toAdd.length > 0) {
    pi.setActiveTools([...active, ...toAdd]);
  }
  const prov = describeActiveImageProvider();
  ctx?.ui?.setStatus?.("creative-assets", prov.shortPill);
  if (toAdd.length > 0) {
    ctx?.ui?.notify?.(`Creative tools active (${available.join(", ")}) — image provider: ${prov.label}`, "info");
  }
  return { activated: toAdd.length > 0, tools: available, providerLabel: prov.label };
}

function readSnippet(cwd: string, relPath: string, maxLines = 25): string {
  try {
    const full = path.resolve(cwd, relPath);
    const txt = fs.readFileSync(full, "utf8");
    return txt.split(/\r?\n/).slice(0, maxLines).join("\n").slice(0, 1200);
  } catch {
    return "";
  }
}

export function summarizePlanFile(
  cwd: string,
  relPath: string,
): { summary: string; taskCount: number; overlappingFiles: string[]; uniqueFileCount: number } {
  try {
    const full = path.isAbsolute(relPath) ? relPath : path.resolve(cwd, relPath);
    const txt = fs.readFileSync(full, "utf8");
    const lines = txt.split(/\r?\n/);
    const kept: string[] = [];
    let taskCount = 0;
    let currentTaskIdx = -1;
    const fileTaskMap = new Map<string, Set<number>>();
    const recordTaskFile = (rawPath: string) => {
      if (currentTaskIdx < 0) return;
      const cleaned = rawPath
        .trim()
        .replace(/^[`"']+|[`"']+$/g, "")
        .replace(/^\.\//, "")
        .replace(/:\d+(?:-\d+)?$/, "");
      if (!cleaned || cleaned.includes(" ") || !/[./]/.test(cleaned)) return;
      if (!fileTaskMap.has(cleaned)) fileTaskMap.set(cleaned, new Set());
      fileTaskMap.get(cleaned)!.add(currentTaskIdx);
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^#{1,3}\s+/.test(trimmed)) {
        kept.push(trimmed);
        if (/^#{2,3}\s+(?:Task|Step)\s+\d+/i.test(trimmed)) {
          taskCount += 1;
          currentTaskIdx = taskCount;
        }
      } else if (/^\*\*(?:Goal|Architecture|Tech Stack|Files)\*\*/i.test(trimmed)) {
        kept.push(trimmed);
      } else if (/^-\s+(?:Create|Modify|Test|Edit|Update):/i.test(trimmed)) {
        kept.push(trimmed);
        const afterColon = trimmed.replace(/^-\s+(?:Create|Modify|Test|Edit|Update):\s*/i, "");
        const backticked = [...afterColon.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        if (backticked.length > 0) {
          for (const f of backticked) recordTaskFile(f);
        } else {
          const firstTok = afterColon.split(/[\s,(]+/)[0];
          if (firstTok) recordTaskFile(firstTok);
        }
      } else if (/^\d+\.\s+/.test(trimmed) && kept.length < 40) {
        kept.push(trimmed);
      }
    }
    if (taskCount === 0) {
      taskCount = (txt.match(/^#{2,3}\s+(?:Task|Step|Phase)\b/gim) || []).length;
    }
    const overlappingFiles = [...fileTaskMap.entries()]
      .filter(([, tasks]) => tasks.size >= 2)
      .map(([file]) => file)
      .sort();
    const summary = (kept.length > 0 ? kept.join("\n") : txt).slice(0, 1600);
    return {
      summary,
      taskCount,
      overlappingFiles,
      uniqueFileCount: fileTaskMap.size,
    };
  } catch {
    return { summary: "", taskCount: 0, overlappingFiles: [], uniqueFileCount: 0 };
  }
}

export function buildPhaseBriefing(
  phase: Phase,
  state: WorkflowGateState,
  opts: {
    cwd: string;
    repoProfile?: RepoProfile;
    repoContract?: RepoContract;
    currentBranch?: string | null;
    chromeAvailable?: boolean;
    chromeInfo?: string;
    creativeInfo?: string;
    abandonedPriorCodeWarning?: boolean;
  },
): string {
  const t = state.triage;
  const repoProfile = opts.repoProfile;
  const repoContract = opts.repoContract ?? repoProfile?.deterministicContract;
  const lines: string[] = [];
  const loaded = new Set((state.loadedSkills || []).map((s) => s.toLowerCase()));
  const installed = repoProfile?.installedSkills || {};
  const formatSkillIfUnread = (name: string): string | null => {
    const key = name.toLowerCase();
    if (loaded.has(key) || !installed[key]) return null;
    return `\`${key}\` (${installed[key].path})`;
  };

  if (phase === "brainstorm") {
    lines.push("ℹ️ WORKFLOW PHASE [BRAINSTORM]: Stay strictly in brainstorming until design approval.");
    if (opts.abandonedPriorCodeWarning) {
      lines.push("- Prior task left edits in the working tree — run `git status` before later code edits.");
    }
    const skills: string[] = [];
    const bs = formatSkillIfUnread("brainstorming");
    if (bs) skills.push(bs);
    if (t?.needsBrowserVerify) {
      const imp = formatSkillIfUnread("impeccable");
      if (imp) skills.push(imp);
    }
    for (const ms of repoContract?.mandatorySkills || []) {
      const item = formatSkillIfUnread(ms);
      if (item && !skills.includes(item)) skills.push(item);
    }
    if (skills.length > 0) {
      lines.push(`- Read before designing: ${skills.join(", ")}.`);
    }
    if (repoContract?.forbidsPlanFilesInRepo) {
      const extPlansDir = getExternalPlansDir(opts.cwd);
      const hint = repoContract.planningArtifactHint
        ? `Track in ${repoContract.planningArtifactHint} per repo AGENTS.md (do NOT write plan files inside the repo). `
        : "Repo AGENTS.md forbids plan files inside the repo. ";
      lines.push(
        `- Ask clarifying/design questions one at a time via \`ask_user\` (recommended option first; never lobby to skip). ${hint}Optionally save scratch design outside repo in \`${extPlansDir}/\` and STOP for user design approval.`,
      );
    } else {
      lines.push(
        "- Ask clarifying/design questions one at a time via `ask_user` (recommended option first; never lobby to skip), save `docs/plans/<date>-<topic>-design.md`, and STOP for user design approval.",
      );
    }
    if (opts.chromeInfo) lines.push(`- ${opts.chromeInfo}`);
    if (opts.creativeInfo) lines.push(`- ${opts.creativeInfo}`);
    return lines.join("\n");
  }

  if (phase === "plan") {
    lines.push("ℹ️ WORKFLOW PHASE [PLAN]: Design approved — write a concise implementation plan and stop for plan approval.");
    const wp = formatSkillIfUnread("writing-plans");
    if (wp) lines.push(`- Read first: ${wp}.`);
    lines.push(
      "- **Concise Plan Override (supersedes writing-plans 'Complete code in plan'):** Keep the plan ~150–300 lines with exact file paths, symbol signatures, edge cases, TDD tests, and verification commands — do NOT paste full file implementations.",
    );
    lines.push(
      "- List **implementation tasks only** (do not include post-implementation verification or review phases as plan tasks).",
    );
    if (repoContract?.forbidsPlanFilesInRepo) {
      const extPlansDir = getExternalPlansDir(opts.cwd);
      lines.push(
        `- Save the plan externally in \`${extPlansDir}/\` (or present it per repo AGENTS.md — never inside the repo) and STOP for user approval.`,
      );
    } else {
      lines.push("- Save `docs/plans/<date>-<topic>-plan.md` and STOP for user plan approval before editing code.");
    }
    return lines.join("\n");
  }

  if (phase === "execute") {
    const isCompact = state.workflowTier === "compact" && !t?.needsBrainstorm;
    const modeLabel = isCompact
      ? " (compact · direct mode)"
      : state.executionMode
        ? ` (${state.executionMode} mode)`
        : "";
    lines.push(
      isCompact
        ? `ℹ️ WORKFLOW PHASE [EXECUTE${modeLabel}]: Small well-scoped task — run a tight direct mini-workflow (no subagent churn).`
        : `ℹ️ WORKFLOW PHASE [EXECUTE${modeLabel}]: Implement planned changes with honest per-task TDD & verification.`,
    );
    if (opts.abandonedPriorCodeWarning) {
      lines.push("- Prior task left edits in the working tree — run `git status` first so unrelated edits do not mix.");
    }
    // Pre-implement required skills only
    const preSkills: string[] = [];
    for (const ms of repoContract?.mandatorySkills || []) {
      const item = formatSkillIfUnread(ms);
      if (item) preSkills.push(item);
    }
    if (t?.kind === "bugfix") {
      const sd = formatSkillIfUnread("systematic-debugging");
      if (sd && !preSkills.includes(sd)) preSkills.push(sd);
    }
    if ((t?.needsBrowserVerify || state.uiEdited) && t?.kind !== "trivial_fix") {
      const imp = formatSkillIfUnread("impeccable");
      if (imp && !preSkills.includes(imp)) preSkills.push(imp);
    }
    if (t?.domain === "game_2d" || t?.domain === "game_3d") {
      const gc = formatSkillIfUnread("game-craft");
      if (gc && !preSkills.includes(gc)) preSkills.push(gc);
    }
    const hasAutoTests = Boolean(
      t?.testCommand ||
        t?.verifyMethod === "tests" ||
        (repoProfile?.hasTestFiles && (repoProfile?.discoveredTestCommands?.length || 0) > 0),
    );
    if (
      (t?.kind === "feature" || t?.kind === "bugfix" || t?.kind === "refactor") &&
      t?.verifyMethod !== "none_docs" &&
      hasAutoTests &&
      !repoContract?.forbidsUnsolicitedTests
    ) {
      const tdd = formatSkillIfUnread("test-driven-development");
      if (tdd && !preSkills.includes(tdd)) preSkills.push(tdd);
    }
    if (preSkills.length > 0) {
      lines.push(`- Read before editing code: ${preSkills.join(", ")}.`);
    }

    // Git branch hygiene (only when brainstorm workflow is active)
    if (t?.needsBrainstorm) {
      const curBranch = opts.currentBranch;
      const protectedSet = new Set(["main", "master", ...(repoProfile?.defaultBranch ? [repoProfile.defaultBranch] : [])]);
      if (repoContract?.forbidsCommits) {
        lines.push("- Repo AGENTS.md forbids git commits unless explicitly asked — honor that rule; still isolate feature work on a feature branch if in a git repo.");
      } else if (curBranch === null) {
        lines.push('- Git hygiene (ENFORCED): Initialize git on a feature branch before editing (`git init -b main && git add docs/ && git commit -m "docs: design and plan" && git checkout -b feat/<topic>`), then commit atomically per task.');
      } else if (curBranch && protectedSet.has(curBranch)) {
        lines.push(`- Git hygiene (ENFORCED): Currently on protected branch \`${curBranch}\` — create a feature branch (\`git checkout -b feat/<topic>\`) or worktree (\`/skill:using-git-worktrees\`) before editing code.`);
      }
    }

    if (repoContract?.forbidsUnsolicitedTests) {
      lines.push("- Repo AGENTS.md forbids adding unsolicited test files — run the existing test suite as baseline & regression check, plus exercise the modified behavior directly.");
    } else if (t?.verifyMethod !== "none_docs") {
      lines.push("- **TDD & Verification Parity:** Follow Red→Green TDD (failing test first for new behavior/bugfixes, covering tests before & after for refactors) and run the test command via native `bash` after every task.");
    }

    if (t?.testCommand) {
      lines.push(`- Verification command: \`${t.testCommand}\` (run via native \`bash\`).`);
    } else if (repoProfile?.discoveredTestCommands?.length && t?.verifyMethod === "tests") {
      lines.push(`- Auto-discovered test commands: ${repoProfile.discoveredTestCommands.slice(0, 4).join(", ")}.`);
    }
    if (opts.chromeInfo) lines.push(`- ${opts.chromeInfo}`);
    if (opts.creativeInfo) lines.push(`- ${opts.creativeInfo}`);

    if (isCompact) {
      lines.push(
        "- **Compact Mini-Workflow (Direct-Only):** Initialize a 2–5 item implementation checklist via `plan_tracker({ action: \"init\", tasks: [...] })`, implement each task directly in this session (do NOT spawn `implementer` or `spec-reviewer` subagents), verify each task via native `bash`, and mark tasks complete as you go.",
      );
    } else {
      if (state.artifacts.plan || t?.needsBrainstorm) {
        lines.push("- Track **implementation tasks only** in `plan_tracker` (requires `index` on `update`).");
      }
      if (state.executionMode === "subagent" || (!state.executionMode && state.artifacts.plan)) {
        const projAgents =
          repoProfile && repoProfile.projectAgents.length > 0
            ? ` Project-local agents in \`.pi/agents/\`: ${repoProfile.projectAgents.map((a) => `\`${a.name}\``).join(", ")} (pass \`agentScope: "both"\`).`
            : "";
        lines.push(
          `- **Subagent Lean Review Override (supersedes subagent-driven-development):** Pass full task text, exact paths, TDD expectations, and \`cwd\` to \`implementer\`. For per-task review, run **lightweight \`spec-reviewer\` ONLY** (skip redundant per-task \`code-reviewer\` loops; milestone review runs after verification). Use \`git_worktree\` + parallel subagents only for genuinely disjoint modules.${projAgents}`,
        );
      } else if (repoProfile && repoProfile.projectAgents.length > 0) {
        lines.push(
          `- Project-local agents in \`.pi/agents/\`: ${repoProfile.projectAgents.map((a) => `\`${a.name}\``).join(", ")} (pass \`agentScope: "both"\` if invoking them).`,
        );
      }
    }
    return lines.join("\n");
  }

  if (phase === "verify") {
    lines.push("ℹ️ WORKFLOW PHASE [VERIFY]: All implementation tasks are complete — run full end-to-end verification now.");
    const vbc = formatSkillIfUnread("verification-before-completion");
    if (vbc) lines.push(`- Read first: ${vbc}.`);
    const cmd = t?.testCommand || repoProfile?.discoveredTestCommands?.[0] || "your test/verification suite";
    if (t?.verifyMethod !== "none_docs") {
      lines.push(`- Run the full verification command \`${cmd}\` via native \`bash\` and exercise the modified code path directly.`);
    }
    const needsUi = state.uiEdited || t?.needsBrowserVerify === true;
    if (needsUi && opts.chromeAvailable !== false && !state.browserVerified) {
      lines.push(
        "- **Honest Browser UI Verification:** Verify the actual modified UI surface, interactive state, and target viewport (e.g., <640px for mobile fixes) with 0 console errors via `chrome_navigate` + `chrome_snapshot`/`chrome_execute_js` (`/login` or error pages do not count).",
      );
    }
    return lines.join("\n");
  }

  if (phase === "review") {
    lines.push("ℹ️ WORKFLOW PHASE [REVIEW]: Full verification passed — run milestone review now.");
    const rcr = formatSkillIfUnread("requesting-code-review");
    if (rcr) lines.push(`- Read first: ${rcr}.`);
    if (t?.needsRedTeam !== false) {
      if (state.redTeamCircuitBroken && state.workflowTier === "compact") {
        lines.push(
          `- The single compact \`red-team\` pass returned BLOCK. Fix its \`CRITICAL\`/\`HIGH\` findings that are within the user's stated scope, re-run the tests, and do NOT re-dispatch \`red-team\`. Then report what you fixed and any remaining items to the user.`,
        );
      } else if (state.redTeamCircuitBroken) {
        lines.push(
          `- \`red-team\` limit reached (${state.redTeamRuns} run(s), ${state.redTeamBlocks} BLOCK) — summarize the diff & remaining items and ask the user whether to re-run or accept.`,
        );
      } else {
        const verb = state.needsRedTeamRerun ? "Re-dispatch" : "Dispatch";
        const verbatimBlock =
          state.taskContract && state.taskContract.userConstraints.length > 0
            ? `\n  Include these verbatim user constraints:\n${state.taskContract.userConstraints.map((c) => `  - "${c}"`).join("\n")}`
            : "";
        lines.push(
          `- ${verb} \`subagent({ agent: "red-team", task: "...", cwd: "..." })\` scoped to your diff and direct caller/callee boundaries — include the **verbatim user requirements/qualifiers** (never paraphrase away constraints) and changed file list.${verbatimBlock} If \`Verdict: BLOCK\`, fix all \`CRITICAL\`/\`HIGH\` findings (optional \`MEDIUM\` items may be fixed if trivial or reported), re-verify, then re-dispatch \`red-team\` against the fixes. If \`Verdict: PASS\` (even with optional \`MEDIUM\` notes), report them to the user and stop — do not trigger an unrequested edit→re-review loop.`,
        );
      }
    } else {
      lines.push('- Run a single focused `subagent({ agent: "code-reviewer", ... })` pass if non-trivial, then proceed.');
    }
    return lines.join("\n");
  }

  // phase === "finish"
  lines.push("ℹ️ WORKFLOW PHASE [FINISH]: Execution, verification, and review are all complete — ready to wrap up.");
  if (repoContract?.forbidsCommits) {
    lines.push("- Repo AGENTS.md forbids commits unless explicitly asked — summarize your verified changes concisely for the user.");
  } else {
    const fdb = formatSkillIfUnread("finishing-a-development-branch");
    if (fdb) {
      lines.push(`- Now load ${fdb} (or present a concise verified summary and merge/PR options to the user).`);
    } else {
      lines.push("- Present a concise verified summary and branch-finishing options (merge / PR / keep branch) to the user.");
    }
  }
  return lines.join("\n");
}

// Zero-dependency JSON Schema (compatible with TypeBox & Pi's ToolDefinition.parameters without external imports)
const DECISION_PARAMS: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["triage", "re_triage"],
      description: "'triage' at task start before editing code; 're_triage' if scope expanded mid-task.",
    },
    kind: {
      type: "string",
      enum: ["trivial_fix", "bugfix", "feature", "ui_only", "research", "ideation", "refactor", "chore_config"],
      description: "Honest task category based on the prompt and repo.",
    },
    workflowTier: {
      type: "string",
      enum: ["trivial", "compact", "full"],
      description:
        "Optional explicit workflow tier: 'trivial' (1-file tweak), 'compact' (well-defined 2-4 file task: direct mini-plan + TDD + verify + bounded 1-pass red-team, no brainstorm/plan file), or 'full' (brainstorm -> plan -> execute -> verify -> review -> finish).",
    },
    needsBrainstorm: {
      type: "boolean",
      description:
        "true for 'full' features, new websites/games from scratch, full UI redesigns, refactors, or ambiguous specs; false for 1-file trivial fixes, 'compact' well-scoped small tasks/bugfixes, or pure research/ideation.",
    },
    needsBrowserVerify: {
      type: "boolean",
      description:
        "true if browser-rendered HTML/CSS/JS/Canvas/WebGL UI or web game is modified (pins Chrome tools ON once for the session); false for backend, API routes, CLI, ML, email templates, research, or ideation.",
    },
    needsRedTeam: {
      type: "boolean",
      description:
        "true for 'full' and 'compact' engineering tasks (features, bugfixes, multi-file UI, refactors); false for trivial 1-file fixes, chores, research, or ideation.",
    },
    needsAssets: {
      type: "string",
      enum: ["none", "2d", "3d", "2d+3d"],
      description:
        "Optional creative asset need (default 'none'): '2d' for custom logos, hero art, banners, posters, illustrated sprites/tilesets/textures; '3d' for 3D .glb models; '2d+3d' for both. Keep 'none' for pure code/procedural games or normal coding tasks.",
    },
    domain: {
      type: "string",
      enum: ["general", "web_ui", "game_2d", "game_3d"],
      description:
        "Optional domain hint (default 'general'): 'web_ui' for websites/web apps, 'game_2d' for 2D games, 'game_3d' for 3D games (loads game-craft skill on demand).",
    },
    skillsToLoad: {
      type: "array",
      items: { type: "string" },
      description:
        "Relevant skills to read from <available_skills> (e.g., ['brainstorming', 'impeccable'], ['systematic-debugging'], ['deep-research', 'research-bridge'], or [] for trivial fixes).",
    },
    testCommand: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description:
        "Exact repo verification/test command to run via native bash (e.g., 'npm run test:unit', '.venv/bin/python -m pytest', './scripts/run_checks.sh'), or null for pure docs/research.",
    },
    verifyMethod: {
      type: "string",
      enum: ["tests", "browser_chrome", "manual_smoke", "none_docs"],
      description: "Primary verification method for this task.",
    },
    libraryCheck: {
      type: "string",
      description:
        "1-line check: either existing/small battle-tested library to use for non-trivial domains (parsers, eval, crypto, ML, cron) or 'none needed'.",
    },
    reason: {
      type: "string",
      description: "1 concise sentence justifying this triage decision.",
    },
  },
  required: [
    "action",
    "kind",
    "needsBrainstorm",
    "needsBrowserVerify",
    "needsRedTeam",
    "skillsToLoad",
    "testCommand",
    "verifyMethod",
    "libraryCheck",
    "reason",
  ],
};

const ASK_USER_PARAMS: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    question: {
      type: "string",
      description: "One concise, clear question to ask the user.",
    },
    options: {
      type: "array",
      items: { type: "string" },
      minItems: 2,
      maxItems: 6,
      description:
        "2–6 concrete choices. Put the recommended option first and suffix it with '(Recommended)'.",
    },
    allowCustom: {
      type: "boolean",
      description: "Allow the user to type a custom answer (default true).",
    },
  },
  required: ["question", "options"],
};

export default function workflowGateExtension(pi: ExtensionAPI) {
  // Subagents (implementer, worker, red-team, etc.) stand down from the orchestrator's lifecycle
  // and must never be deadlocked by workflow gates or clobber orchestrator state.
  if (process.env.PI_TDD_GUARD_VIOLATIONS_FILE || process.env.PI_WORKFLOW_GATE_DISABLED === "1") {
    return;
  }

  let cwd = process.cwd();
  let repoProfile: RepoProfile = discoverRepoProfile(cwd);
  let learnedProfile: LearnedRepoProfile = loadLearnedProfile(
    cwd,
    repoProfile.manifestFingerprint,
    repoProfile.agentsHash,
  );
  let judgeConfig: DecisionJudgeConfig = loadJudgeConfig();
  let gate = new WorkflowGate();
  let currentSessionId: string | undefined;
  let initialTaskPrompt = "";
  let lastUserPrompt = "";
  let activeRedirection = "";
  let lastTurnAborted = false;
  let lastAssistantTurnCompleted = false;
  let lastAssistantText = "";
  let abandonedPriorCodeWarning = false;
  const chromeEnv = detectChromeAvailability();
  const pendingSubagentSnapshots = new Map<string, { cwd: string; snapshot: Map<string, number> }>();

  const hasChromeToolsInstalled = () =>
    chromeEnv.usable && pi.getAllTools().some((t) => t.name.startsWith("chrome_"));

  const refreshRepoProfiles = () => {
    repoProfile = discoverRepoProfile(cwd);
    learnedProfile = loadLearnedProfile(cwd, repoProfile.manifestFingerprint, repoProfile.agentsHash);
  };

  const getActiveRepoContract = (): RepoContract =>
    learnedProfile.repoContract && learnedProfile.repoContract.agentsHash === repoProfile.agentsHash
      ? learnedProfile.repoContract
      : repoProfile.deterministicContract;

  const ensureRepoContract = async (ctx: any, signal?: AbortSignal): Promise<RepoContract> => {
    if (!repoProfile.agentsHash) return repoProfile.deterministicContract;
    if (
      learnedProfile.repoContract &&
      learnedProfile.repoContract.agentsHash === repoProfile.agentsHash
    ) {
      return learnedProfile.repoContract;
    }
    const extracted = await extractRepoContract(ctx, judgeConfig, {
      agentsFull: repoProfile.agentsNotesFull,
      projectSkillNames: repoProfile.projectSkills.map((s) => s.name),
      deterministicFallback: repoProfile.deterministicContract,
      signal,
    });
    if (extracted.invoked && !extracted.fallback) {
      learnedProfile.repoContract = extracted.contract;
      saveLearnedProfile(cwd, learnedProfile);
    }
    return extracted.contract;
  };

  const syncUi = (ctx: any) => {
    if (!ctx?.ui?.setStatus) return;
    const theme: PiThemeLike | undefined = ctx?.ui?.theme;
    if (!gate.isActive()) {
      ctx.ui.setStatus("workflow-gate", formatStartupStatus(judgeConfig, ctx));
      return;
    }
    ctx.ui.setStatus("workflow-gate", formatPhaseStrip(gate.state, theme));
  };

  const persistAndSync = (ctx: any) => {
    if (currentSessionId && !gate.state.sessionId) {
      gate.state.sessionId = currentSessionId;
    }
    saveState(cwd, gate.state);
    syncUi(ctx);
  };

  const startNewTask = (
    newPrompt: string,
    ctx: any,
    opts?: { abandonedCodeEdited?: boolean },
  ) => {
    const keepSkills = [...gate.state.loadedSkills];
    gate.reset(currentSessionId, { preserveConstraints: true });
    gate.state.loadedSkills = keepSkills;
    gate.recordUserConstraintText(newPrompt);
    initialTaskPrompt = newPrompt;
    lastUserPrompt = newPrompt;
    activeRedirection = "";
    lastTurnAborted = false;
    lastAssistantTurnCompleted = false;
    lastAssistantText = "";
    abandonedPriorCodeWarning = Boolean(opts?.abandonedCodeEdited);
    pendingSubagentSnapshots.clear();
    refreshRepoProfiles();
    persistAndSync(ctx);
  };

  const maybeResolvePostPassPolish = async (
    ctx: any,
    chromeAvail: boolean,
  ): Promise<{ resolved: boolean; note?: string }> => {
    if (!gate.state.postPassEdited || !gate.state.redTeamEverPassed || gate.state.reviewed) {
      return { resolved: false };
    }
    const needsUi = gate.state.uiEdited || gate.state.triage?.needsBrowserVerify === true;
    const verifyReady = gate.state.verified && (!needsUi || !chromeAvail || gate.state.browserVerified);
    if (!verifyReady) return { resolved: false };

    const diffStat = getGitDiffStat(cwd);
    const totalDiffLines = getGitDiffChangedLines(cwd);
    const baselinePassLines = gate.state.lastRedTeamPassDiffLines;
    const changedLinesEstimate =
      typeof totalDiffLines === "number" && typeof baselinePassLines === "number"
        ? Math.abs(totalDiffLines - baselinePassLines)
        : totalDiffLines;
    const verdict = await judgePostPassEditNeedsReview(ctx, judgeConfig, {
      diffStat,
      editedFiles: gate.state.editedSourceFiles,
      changedLinesEstimate,
    });
    if (!verdict.needsReview) {
      gate.state.reviewed = true;
      gate.state.postPassEdited = false;
      gate.state.needsRedTeamRerun = false;
      if (typeof totalDiffLines === "number") {
        gate.state.lastRedTeamPassDiffLines = totalDiffLines;
      }
      gate.advanceForward("review", true);
      gate.syncDerivedPhases();
      return {
        resolved: true,
        note: `ℹ️ WORKFLOW GATE [POST-PASS POLISH VERIFIED]: Small post-PASS polish verified cleanly (${verdict.reason || "cosmetic delta"}) — no extra red-team cycle needed.`,
      };
    }
    return { resolved: false };
  };

  const resolveContractConflicts = async (ctx: any, repoContract: RepoContract): Promise<string> => {
    const contract = gate.syncTaskContract(repoContract);
    if (contract.conflicts.length === 0) return "";
    const notes: string[] = [];
    for (const conflict of contract.conflicts) {
      if (ctx?.hasUI && typeof ctx?.ui?.select === "function") {
        const userOpt = `Follow my instruction: ${conflict.userValue} (Recommended)`;
        const repoOpt = `Follow repo AGENTS.md: ${conflict.repoValue}`;
        const picked = await ctx.ui.select(
          `Conflict detected — ${conflict.summary}\nYour note: "${conflict.userExcerpt}"`,
          [userOpt, repoOpt],
        );
        const choice: "user" | "repo" = picked === repoOpt ? "repo" : "user";
        gate.state.resolvedConflictChoices = {
          ...(gate.state.resolvedConflictChoices ?? {}),
          [conflict.key]: choice,
        };
        notes.push(`Resolved conflict (${conflict.axis}): following **${choice}** rule.`);
      } else {
        // Non-interactive (-p): User explicit constraint wins over AGENTS.md by precedence rule.
        gate.state.resolvedConflictChoices = {
          ...(gate.state.resolvedConflictChoices ?? {}),
          [conflict.key]: "user",
        };
        notes.push(`Resolved conflict (${conflict.axis}): defaulting to **user** instruction over AGENTS.md.`);
      }
    }
    gate.syncTaskContract(repoContract);
    persistAndSync(ctx);
    return notes.join("\n");
  };

  // Automated clean phase handoff (zero manual /handoff command): at full-tier plan approval,
  // slice noisy pre-approval brainstorming chatter out of the model's context while preserving
  // the user's visible TUI scrollback, session file, and /resume history.
  pi.on("context", async (event: any, ctx: any) => {
    const msgs: any[] = Array.isArray(event?.messages) ? event.messages : [];
    const h = gate.state.handoff;
    if (!h || !h.enabled) return;

    if (h.pendingCapture && gate.state.planApproved && gate.state.workflowTier === "full") {
      const contract = gate.syncTaskContract(getActiveRepoContract());
      const planPath = gate.state.artifacts.plan;
      const planInfo = planPath ? summarizePlanFile(planPath, cwd) : { summary: "" };
      h.summary = buildCleanHandoffText(contract, {
        designPath: gate.state.artifacts.brainstorm,
        planPath,
        planSummary: planInfo.summary,
        keyPaths: gate.state.discoveredPaths ?? [],
      });
      h.cutAtMessageCount = msgs.length;
      h.pendingCapture = false;
      h.active = msgs.length >= 4;
      persistAndSync(ctx);
    }

    if (!h.active) return;

    // Safety guard: if compaction or tree jump shortened history, deactivate cleanly and re-pin contract!
    if (msgs.length < h.cutAtMessageCount) {
      h.active = false;
      h.pendingCapture = false;
      const contract = gate.syncTaskContract(getActiveRepoContract());
      gate.state.pendingPhaseBriefing = [
        gate.state.pendingPhaseBriefing,
        renderTaskContract(contract),
      ]
        .filter(Boolean)
        .join("\n\n");
      persistAndSync(ctx);
      return;
    }

    const tail = msgs.slice(h.cutAtMessageCount);
    const handoffMsg = {
      role: "user",
      content: [{ type: "text", text: h.summary }],
      timestamp: Date.now(),
    };
    return { messages: [handoffMsg, ...tail] };
  });

  // Inject pi-stack's static operating contract via Pi's native before_agent_start hook so
  // ~/.pi/agent/AGENTS.md and ~/.pi/agent/APPEND_SYSTEM.md stay 100% user-owned (and subagents
  // never receive the orchestrator contract because this extension exits early on subagents).
  // Any queued 1-shot phase briefing (from between-turn user approvals) rides on `{ message }`
  // at the conversation tail — NEVER mutating systemPrompt, preserving 100% KV-cache hits!
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const contract = loadPiStackSystemContract();
    const res = injectPiStackSystemContract(event, contract);
    const pendingBriefing = gate.state.pendingPhaseBriefing;
    if (pendingBriefing) {
      gate.state.pendingPhaseBriefing = undefined;
      persistAndSync(ctx);
      return {
        ...res,
        message: {
          customType: "workflow-phase",
          content: pendingBriefing,
          display: false,
        },
      };
    }
    return res;
  });

  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      cwd = ctx?.cwd || process.cwd();
      refreshRepoProfiles();
      judgeConfig = loadJudgeConfig();
      currentSessionId = getSessionIdFromCtx(ctx);
      const entries =
        typeof (ctx as any)?.sessionManager?.getEntries === "function"
          ? (ctx as any).sessionManager.getEntries() || []
          : [];
      const hasConversation = hasSessionConversationMessages(entries);
      const saved = hasConversation ? loadState(cwd) : undefined;
      const sessionMatches =
        Boolean(saved) &&
        (!saved?.sessionId || !currentSessionId || saved.sessionId === currentSessionId);

      if (hasConversation && sessionMatches && saved) {
        gate = new WorkflowGate(saved);
        if (currentSessionId && !gate.state.sessionId) {
          gate.state.sessionId = currentSessionId;
        }
        if (gate.state.triage?.needsBrowserVerify && hasChromeToolsInstalled()) {
          queueMicrotask(() => activateChromeToolsOnce(pi, ctx));
        }
        if (gate.state.triage?.needsAssets && gate.state.triage.needsAssets !== "none") {
          const restoredAssets = gate.state.triage.needsAssets;
          queueMicrotask(() => activateCreativeToolsOnce(pi, ctx, restoredAssets));
        }
      } else {
        // Brand-new session (even if Pi 1.12 pre-populates model_change/thinking_level_change entries)
        // OR mismatched sessionId: ALWAYS start clean with zero stale carryover!
        gate = new WorkflowGate(createInitialState(currentSessionId));
        initialTaskPrompt = "";
        lastUserPrompt = "";
        activeRedirection = "";
        lastTurnAborted = false;
        lastAssistantTurnCompleted = false;
        lastAssistantText = "";
        abandonedPriorCodeWarning = false;
      }
      syncUi(ctx);
    });
  }

  pi.on("input", async (event, ctx) => {
    if ((event as any)?.source === "extension") return;
    const text = String(event?.text ?? "").trim();
    const skill = parseSkillFromText(text);
    const isSlashCommand = text.startsWith("/");

    if (!text) return;

    // 1. Deterministic slash commands / skills never trigger a new-task pivot
    if (skill || isSlashCommand) {
      lastTurnAborted = false;
      lastAssistantTurnCompleted = false;
      lastUserPrompt = text;
      if (gate.onInput(text)) persistAndSync(ctx);
      return;
    }

    // 2. Idle gate (no task started yet): always replace initialTaskPrompt so greetings never stick
    if (!gate.isActive()) {
      initialTaskPrompt = text;
      lastUserPrompt = text;
      activeRedirection = "";
      lastTurnAborted = false;
      lastAssistantTurnCompleted = false;
      gate.state.readCountBeforeTriage = 0;
      gate.state.triageReminded = false;
      return;
    }

    // 3. Deterministic post-finish boundary: previous task is completely done -> start fresh task (0 LLM calls!)
    if (gate.state.phases.finish === "complete") {
      startNewTask(text, ctx);
      return;
    }

    // 4. Interrupt (Escape/abort), ready-but-unmerged prior task, explicit redirect cue, or completed non-code turn ->
    //    consult Atomic Micro-Critic #9 (judgeTaskTransition) to classify continuation vs steer vs pivot_new_task!
    //    Never invoke solely from priorTurnDone while active uncommitted code/tasks are mid-flight (prevents latency & false wipes).
    const wasInterrupted = lastTurnAborted;
    const priorTurnDone = lastAssistantTurnCompleted;
    lastTurnAborted = false;
    lastAssistantTurnCompleted = false;
    const priorTaskReady =
      !gate.isAwaitingApproval() &&
      (gate.state.codeEdited || gate.state.triage?.kind === "research" || gate.state.triage?.kind === "ideation") &&
      gate.evaluateExitReadiness({ chromeAvailable: hasChromeToolsInstalled() }).ready;
    const redirectCue = hasRedirectOrPivotCue(text);
    const completedCleanTurn = priorTurnDone && !gate.state.codeEdited && !gate.hasIncompletePlanTasks();

    if (
      !gate.isAwaitingApproval() &&
      (wasInterrupted || priorTaskReady || redirectCue || completedCleanTurn) &&
      !isShortContinuationReply(text)
    ) {
      const tr = await judgeTaskTransition(ctx, judgeConfig, {
        previousTaskPrompt: initialTaskPrompt || gate.state.triage?.reason || "",
        previousTaskKind: gate.state.triage?.kind || "unknown",
        currentPhase: gate.state.currentPhase || "active",
        wasInterrupted,
        readinessReady: priorTaskReady,
        previousAssistantTail: lastAssistantText,
        userMessage: text,
      });
      const canPivotUnfinishedCode = priorTaskReady || wasInterrupted || redirectCue;
      if (tr.transition === "pivot_new_task" && (!gate.state.codeEdited || canPivotUnfinishedCode)) {
        startNewTask(text, ctx, { abandonedCodeEdited: gate.state.codeEdited && !priorTaskReady });
        return;
      }
      if (tr.transition === "steer") {
        activeRedirection = text;
        lastUserPrompt = text;
        gate.state.lastExitPromptSignature = undefined;
        persistAndSync(ctx);
      }
    } else if (gate.isAwaitingApproval() && (wasInterrupted || redirectCue) && !isShortContinuationReply(text)) {
      const tr = await judgeTaskTransition(ctx, judgeConfig, {
        previousTaskPrompt: initialTaskPrompt || gate.state.triage?.reason || "",
        previousTaskKind: gate.state.triage?.kind || "unknown",
        currentPhase: gate.state.currentPhase || "brainstorm",
        wasInterrupted,
        readinessReady: false,
        previousAssistantTail: lastAssistantText,
        userMessage: text,
      });
      if (tr.transition === "pivot_new_task") {
        startNewTask(text, ctx, { abandonedCodeEdited: gate.state.codeEdited });
        return;
      }
      if (tr.transition === "steer") {
        activeRedirection = text;
        lastUserPrompt = text;
        gate.applyApprovalIntent("revise");
        persistAndSync(ctx);
        return;
      }
    }

    // Any normal active-task message clears the exit-prompt latch so redirected/continued work is re-checked
    if (gate.state.lastExitPromptSignature) {
      gate.state.lastExitPromptSignature = undefined;
      persistAndSync(ctx);
    }
    if (!initialTaskPrompt) initialTaskPrompt = text;
    lastUserPrompt = text;

    const activeContract = getActiveRepoContract();
    if (gate.recordUserConstraintText(text)) {
      gate.syncTaskContract(activeContract);
      persistAndSync(ctx);
    }
    if (!gate.isAwaitingApproval()) {
      if (gate.onInput(text, { forbidsPlanFilesInRepo: activeContract.forbidsPlanFilesInRepo })) {
        persistAndSync(ctx);
      }
      return;
    }

    // Natural-language reply while awaiting approval -> route to Micro-Critic #2 when design/plan exists
    // OR when repo forbids plan files in repo (issue/chat-tracked approval flow)!
    const hasDesignDoc = Boolean(gate.state.artifacts.brainstorm);
    const hasPlanDoc = Boolean(gate.state.artifacts.plan);
    const chatTrackedPlanReady = activeContract.forbidsPlanFilesInRepo && gate.state.brainstormApproved;
    if (
      judgeConfig.criticMode !== "off" &&
      (hasDesignDoc || hasPlanDoc || activeContract.forbidsPlanFilesInRepo || gate.state.brainstormApproved)
    ) {
      const verdict = await judgeUserApprovalIntent(ctx, judgeConfig, {
        phase: hasPlanDoc || chatTrackedPlanReady ? "plan" : "brainstorm",
        hasDesignDoc: hasDesignDoc || activeContract.forbidsPlanFilesInRepo,
        hasPlanDoc: hasPlanDoc || chatTrackedPlanReady,
        agentQuestion: lastAssistantText ? lastAssistantText.slice(-400) : undefined,
        userReply: text,
      });
      if (verdict.invoked && !verdict.fallback) {
        if (gate.applyApprovalIntent(verdict.intent, verdict.executionMode)) {
          if (verdict.intent === "approve_design_only") {
            gate.state.pendingPhaseBriefing = buildPhaseBriefing("plan", gate.state, {
              cwd,
              repoProfile,
              repoContract: activeContract,
            });
          } else if (verdict.intent === "approve_plan" || verdict.intent === "skip_plan_and_code") {
            gate.syncTaskContract(activeContract);
            gate.queueCleanHandoffIfEligible();
            const conflictNote = await resolveContractConflicts(ctx, activeContract);
            const execBriefing = buildPhaseBriefing("execute", gate.state, {
              cwd,
              repoProfile,
              repoContract: activeContract,
              currentBranch: getCurrentGitBranch(cwd),
              chromeAvailable: hasChromeToolsInstalled(),
            });
            gate.state.pendingPhaseBriefing = [conflictNote, execBriefing].filter(Boolean).join("\n\n");
          }
          persistAndSync(ctx);
        }
        return;
      }
      // Fail-safe on judge outage: do not unlock code edits from an ambiguous chat reply
      return;
    }

    const wasPlanApproved = gate.state.planApproved;
    const wasBrainstormApproved = gate.state.brainstormApproved;
    if (gate.onInput(text, { forbidsPlanFilesInRepo: activeContract.forbidsPlanFilesInRepo })) {
      if (!wasPlanApproved && gate.state.planApproved) {
        gate.syncTaskContract(activeContract);
        gate.queueCleanHandoffIfEligible();
        const conflictNote = await resolveContractConflicts(ctx, activeContract);
        const execBriefing = buildPhaseBriefing("execute", gate.state, {
          cwd,
          repoProfile,
          repoContract: activeContract,
          currentBranch: getCurrentGitBranch(cwd),
          chromeAvailable: hasChromeToolsInstalled(),
        });
        gate.state.pendingPhaseBriefing = [conflictNote, execBriefing].filter(Boolean).join("\n\n");
      } else if (!wasBrainstormApproved && gate.state.brainstormApproved && gate.state.artifacts.brainstorm && !gate.state.artifacts.plan) {
        gate.state.pendingPhaseBriefing = buildPhaseBriefing("plan", gate.state, {
          cwd,
          repoProfile,
          repoContract: activeContract,
        });
      }
      persistAndSync(ctx);
    }
  });

  pi.registerTool({
    name: "workflow_decision",
    label: "Workflow Decision",
    description:
      "Declare task triage (scope, skills, test command, browser & red-team needs, library check) before editing code or delegating implementation, or re-triage if scope expands. Auto-pins Chrome tools on UI tasks and returns tailored plugin guidance.",
    promptSnippet:
      "Declare task triage (kind, skills, testCommand, browser/red-team needs) before editing code",
    promptGuidelines: [
      "Before editing source code or dispatching mutating subagents, call workflow_decision({ action: 'triage', ... }) once to declare the task kind, skills, test command, browser/red-team needs, and library check.",
    ],
    parameters: DECISION_PARAMS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const rawTier =
        params.workflowTier === "trivial" || params.workflowTier === "compact" || params.workflowTier === "full"
          ? (params.workflowTier as WorkflowTier)
          : undefined;
      const rawAssets =
        params.needsAssets === "2d" || params.needsAssets === "3d" || params.needsAssets === "2d+3d"
          ? (params.needsAssets as AssetNeed)
          : "none";
      const rawDomain =
        params.domain === "web_ui" || params.domain === "game_2d" || params.domain === "game_3d"
          ? (params.domain as TaskDomain)
          : "general";

      const decision: TriageDecisionInput = {
        kind: params.kind,
        ...(rawTier ? { workflowTier: rawTier } : {}),
        needsBrainstorm: Boolean(params.needsBrainstorm),
        needsBrowserVerify: Boolean(params.needsBrowserVerify),
        needsRedTeam: Boolean(params.needsRedTeam),
        needsAssets: rawAssets,
        domain: rawDomain,
        skillsToLoad: Array.isArray(params.skillsToLoad) ? params.skillsToLoad : [],
        testCommand: params.testCommand ? String(params.testCommand).trim() : null,
        verifyMethod: params.verifyMethod,
        libraryCheck: String(params.libraryCheck || "").trim(),
        reason: String(params.reason || "").trim(),
      };

      // Always refresh repoProfile and resolve cached Repo Contract before triaging so
      // AGENTS.md rules, .pi/skills/*, and .pi/agents/* are accurately visible to the judge & checklist!
      refreshRepoProfiles();
      const repoContract = await ensureRepoContract(ctx, signal);

      // Safety net: if model invokes fresh `triage` after prior task completed (or before edits),
      // clear prior task state cleanly while preserving loaded skills for this session.
      if (params.action === "triage" && (!gate.state.codeEdited || gate.state.phases.finish === "complete")) {
        const keepSkills = [...gate.state.loadedSkills];
        gate.reset(currentSessionId, { preserveConstraints: true });
        gate.state.loadedSkills = keepSkills;
        if (lastUserPrompt) {
          initialTaskPrompt = lastUserPrompt;
          gate.recordUserConstraintText(lastUserPrompt);
        }
        activeRedirection = "";
      }

      // Reject no-op test commands deterministically
      if (decision.testCommand && isNoOpCommand(decision.testCommand)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rejected: \`${decision.testCommand}\` is a no-op / inspection command, not a real test or verification command. Provide the repo's real test command (discovered: ${repoProfile.discoveredTestCommands.slice(0, 5).join(", ") || "none"}) or set verifyMethod appropriately.`,
            },
          ],
          details: { approved: false, reason: "no-op testCommand" },
        };
      }

      const effectivePrompt = activeRedirection
        ? `${initialTaskPrompt || ""}\n\nUser redirection (authoritative): ${activeRedirection}`.trim()
        : initialTaskPrompt && lastUserPrompt && lastUserPrompt !== initialTaskPrompt
          ? `${initialTaskPrompt}\n\nLatest follow-up: ${lastUserPrompt}`
          : initialTaskPrompt || lastUserPrompt;

      const isReTriage = params.action === "re_triage";
      const contractBullets =
        repoContract.summaryBullets.length > 0
          ? repoContract.summaryBullets.map((b) => `- ${b}`).join("\n")
          : repoProfile.agentsNotesSummary;

      // Run Tier-2 Decision Model Judge on shortcuts (or always, per criticMode)
      const judge = await judgeTriageDecision(ctx, judgeConfig, {
        userPrompt: effectivePrompt,
        repoSummary: repoProfile.summary,
        agentsNotes: contractBullets,
        hasFrontendMarkers: repoProfile.hasFrontendMarkers,
        codeAlreadyEdited: gate.state.codeEdited,
        isReTriage,
        editedSourceFiles: gate.state.editedSourceFiles,
        decision,
        signal,
      });

      const applyMonotonicOverrides = (ov?: TriageJudgeResult["overrides"]) => {
        if (ov?.needsBrainstorm) decision.needsBrainstorm = true;
        if (ov?.needsBrowserVerify) decision.needsBrowserVerify = true;
        if (ov?.needsRedTeam) decision.needsRedTeam = true;
        if (ov?.workflowTier) {
          const nextTier = escalateWorkflowTier(inferWorkflowTier(decision), ov.workflowTier);
          decision.workflowTier = nextTier;
          if (nextTier === "full") {
            decision.needsBrainstorm = true;
            decision.needsRedTeam = true;
          } else if (nextTier === "compact") {
            decision.needsRedTeam = true;
          }
        }
        if (ov?.needsAssets) {
          decision.needsAssets = escalateAssetNeed(decision.needsAssets, ov.needsAssets);
        }
        if (ov?.domain && (!decision.domain || decision.domain === "general")) {
          decision.domain = ov.domain;
        }
      };

      let userExplicitOverride = false;
      if (judge.invoked && !judge.approved) {
        if (ctx?.hasUI && typeof ctx?.ui?.select === "function") {
          const choice = await ctx.ui.select(
            `Decision Judge (${judge.modelUsed || "critic"}) flagged shortcut: ${judge.reason}`,
            ["Apply judge's safer workflow", "Override — accept model's shortcut"],
          );
          if (choice === "Override — accept model's shortcut") {
            userExplicitOverride = true;
          } else if (judge.overrides) {
            applyMonotonicOverrides(judge.overrides);
          } else if (decision.kind !== "research" && decision.kind !== "ideation") {
            decision.needsBrainstorm = true;
            decision.needsRedTeam = true;
            decision.workflowTier = "full";
          }
        } else {
          if (judge.overrides) {
            applyMonotonicOverrides(judge.overrides);
          } else {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `⚠️ WORKFLOW GATE [DECISION REJECTED by ${judge.modelUsed || "judge"}]: ${judge.reason}. Re-call workflow_decision with accurate workflowTier / needsBrainstorm / needsBrowserVerify / needsRedTeam / needsAssets / testCommand.`,
                },
              ],
              details: { approved: false, judge },
            };
          }
        }
      }

      // Deterministic invariants:
      // 1. feature and refactor require brainstorm & red-team UNLESS explicitly triaged as 'compact'
      //    and approved by Micro-Critic #1 (or criticMode=off) or overridden by user.
      // 2. Scope-drift re_triage after editing >=1 source file ALWAYS escalates at least needsRedTeam=true
      //    (unless user explicitly clicked Override).
      // 3. ui_only honors Micro-Critic #1's explicit approval ONLY for genuine 1-file tweaks; fail safe on judge outage.
      let multiFileApproved = false;
      const isScopeDriftReTriage = isReTriage && gate.state.editedSourceFiles.length >= 1;
      const judgeExplicitlyApproved = judge.invoked && judge.approved && !judge.fallback;
      const explicitCompactAllowed =
        decision.workflowTier === "compact" &&
        !decision.needsBrainstorm &&
        decision.needsRedTeam &&
        (judgeExplicitlyApproved || judgeConfig.criticMode === "off");
      if (!userExplicitOverride) {
        if ((decision.kind === "feature" || decision.kind === "refactor") && !explicitCompactAllowed) {
          decision.needsBrainstorm = true;
          decision.needsRedTeam = true;
          decision.workflowTier = "full";
        } else if (isScopeDriftReTriage && decision.kind !== "research" && decision.kind !== "ideation") {
          decision.needsRedTeam = true;
          if (!decision.needsBrainstorm && judgeExplicitlyApproved) {
            multiFileApproved = true;
          } else if (!decision.needsBrainstorm && (judge.fallback || judgeConfig.criticMode === "off")) {
            decision.needsBrainstorm = true;
            decision.workflowTier = "full";
          }
        } else if (decision.kind === "ui_only" && !explicitCompactAllowed) {
          const looksSubstantialUi =
            effectivePrompt.trim().length > 140 ||
            /\b(?:redesign|overhaul|new\s+(?:page|view|screen|modal|popup|dialog|component|dashboard|tab|panel|layout)|multi-?page|from\s+scratch|responsive\s+(?:layout|table|design)|on\s+mobile|all\s+\w+\s+(?:tables?|views?|pages?))\b/i.test(
              effectivePrompt,
            );
          if (
            !judgeExplicitlyApproved &&
            (judge.fallback || (judgeConfig.criticMode === "off" && looksSubstantialUi))
          ) {
            decision.needsBrainstorm = true;
            decision.needsRedTeam = true;
            decision.workflowTier = "full";
          }
        }
      } else if (isScopeDriftReTriage) {
        multiFileApproved = true;
      }

      const applied = gate.applyTriageDecision(decision, {
        action: isReTriage ? "re_triage" : "triage",
        judgeModel: judge.modelUsed,
        judgeReason: judge.reason,
        multiFileApproved,
      });
      if (!applied.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `⚠️ WORKFLOW GATE [RE-TRIAGE REJECTED]: ${applied.reason}` }],
          details: { approved: false, reason: applied.reason },
        };
      }

      // Cache-Pinned Browser Tools: activate ONCE at Turn-1 triage for UI/web-game tasks (only if Chrome + display usable)
      let chromeInfo = "";
      if (decision.needsBrowserVerify) {
        if (!chromeEnv.usable) {
          chromeInfo = `Browser verification skipped automatically (${chromeEnv.reason || "Chrome unavailable on this environment"}).`;
        } else {
          const { total } = activateChromeToolsOnce(pi, ctx);
          if (total > 0) {
            chromeInfo = `Browser tools pinned ON (${total} chrome_* tools active for this UI session — do NOT unload mid-session so prompt cache stays warm).`;
          }
        }
      }

      // Cache-Pinned Creative Tools: activate ONCE at Turn-1 triage ONLY when custom 2D/3D assets are needed!
      let creativeInfo = "";
      if (decision.needsAssets && decision.needsAssets !== "none") {
        const { tools, providerLabel } = activateCreativeToolsOnce(pi, ctx, decision.needsAssets);
        if (tools.length > 0) {
          creativeInfo = `Creative asset tool(s) pinned ON (${tools.join(", ")} · image provider: ${providerLabel} — do NOT unload mid-session so prompt cache stays warm; visually verify generated assets after placing them).`;
        }
      }

      const conflictNote = await resolveContractConflicts(ctx, repoContract);
      const compiledContract = gate.state.taskContract;
      persistAndSync(ctx);

      // Phase-Aware Just-In-Time Briefing: emit ONLY instructions legal for the phase opening right now!
      // Downstream phases (plan, execute, verify, review, finish) are injected ONLY when each phase opens.
      const tierTag = gate.state.workflowTier && decision.kind !== "research" && decision.kind !== "ideation"
        ? `, tier=${gate.state.workflowTier}`
        : "";
      const lines: string[] = [
        `Triage accepted (${decision.kind}${tierTag}${judge.modelUsed ? ` · judged by ${judge.modelUsed}` : ""}).`,
      ];
      if (conflictNote) lines.push(conflictNote);
      if (
        compiledContract &&
        (compiledContract.userConstraints.length > 0 ||
          compiledContract.policies.issueComments.value === "forbid" ||
          compiledContract.policies.push.value === "forbid" ||
          compiledContract.policies.tests.value === "existing_only")
      ) {
        lines.push("", renderTaskContract(compiledContract));
      }
      const hadAbandoned = abandonedPriorCodeWarning;
      abandonedPriorCodeWarning = false;

      if (decision.kind === "research") {
        if (hadAbandoned) {
          lines.push("- Note: Prior task was abandoned mid-way with edits in the working tree.");
        }
        lines.push("- Research mode: read `deep-research` AND `research-bridge` skills (<location> from <available_skills>), use `web_search`/`fetch_content`, and write both `REPORT.md` and `AGENT_REFERENCE.md`. Coding gates disabled.");
      } else if (decision.kind === "ideation") {
        lines.push("- **Ideation mode (coding/git/TDD gates disabled):** Explore 3–5 concrete, distinct concepts using `ask_user` (one question at a time to narrow vibe/audience/mechanics) and `web_search` for references if helpful.");
        if (creativeInfo) lines.push(`- ${creativeInfo}`);
        lines.push("- Save the chosen concept brief to `docs/concepts/<date>-<slug>.md` (if in a repo) or present cleanly in chat. When the user says to build one, call `workflow_decision({ action: \"re_triage\", ... })` to enter `compact` or `full` execution.");
      } else {
        const openingPhase: Phase = decision.needsBrainstorm ? "brainstorm" : "execute";
        lines.push(
          buildPhaseBriefing(openingPhase, gate.state, {
            cwd,
            repoProfile,
            repoContract,
            currentBranch: getCurrentGitBranch(cwd),
            chromeAvailable: hasChromeToolsInstalled(),
            chromeInfo,
            creativeInfo,
            abandonedPriorCodeWarning: hadAbandoned,
          }),
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { decision, judge, repoId: repoProfile.repoId, repoContract },
      };
    },
  });

  pi.registerTool({
    name: "ask_user",
    label: "Ask User",
    description:
      "Ask the user ONE concise multiple-choice question interactively in the TUI (with a '(Recommended)' option first and optional custom input). Use this step-by-step during brainstorming instead of dumping many questions in plain text.",
    promptSnippet:
      "Ask the user one interactive multiple-choice question at a time during brainstorming/planning",
    promptGuidelines: [
      "During brainstorming, ask clarifying or approach questions one at a time via ask_user({ question, options }) with your recommended choice first, rather than dumping a long numbered list in plain text.",
    ],
    parameters: ASK_USER_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const question = String(params.question || "").trim();
      const rawOptions = Array.isArray(params.options)
        ? params.options.map((x: unknown) => String(x || "").trim()).filter(Boolean)
        : [];
      const allowCustom = params.allowCustom !== false;

      if (!question || rawOptions.length < 2) {
        return {
          isError: true,
          content: [{ type: "text", text: "ask_user requires a non-empty question and at least 2 options." }],
        };
      }

      // Premature Exit Guard on ask_user: ONLY applies when NOT awaiting design/plan approval,
      // code was edited, and exit readiness gates remain incomplete.
      if (
        !gate.isAwaitingApproval() &&
        gate.state.planApproved &&
        gate.state.codeEdited &&
        !gate.state.trivialBypass
      ) {
        const readiness = gate.evaluateExitReadiness({ chromeAvailable: hasChromeToolsInstalled() });
        if (!readiness.ready) {
          const exitVerdict = await judgeExitIntent(ctx, judgeConfig, {
            mode: "ask_user",
            question,
            options: rawOptions,
            missingGaps: readiness.gaps.map((g) => g.label),
          });
          if (exitVerdict.intent === "premature_exit") {
            const gapList = readiness.gaps.map((g) => `- ${g.label}: ${g.actionHint}`).join("\n");
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    `⚠️ WORKFLOW GATE [PREMATURE FINISH PROMPT BLOCKED]: Do NOT ask the user to merge, push, open a PR, or finish yet — exit readiness gates are still incomplete:\n${gapList}\nResolve the missing gate(s) first, then present branch-finishing options.`,
                },
              ],
              details: { blocked: true, gaps: readiness.gaps, judge: exitVerdict },
            };
          }
        }
      }

      if (!ctx?.hasUI || typeof ctx?.ui?.select !== "function") {
        return {
          content: [
            {
              type: "text",
              text: `Interactive UI is unavailable in this session. Ask the user this question concisely in plain text and wait for their reply:\n${question}\nOptions: ${rawOptions.join(" | ")}`,
            },
          ],
          details: { interactive: false },
        };
      }

      const CUSTOM_LABEL = "Other (type custom answer)";
      const choices = allowCustom ? [...rawOptions, CUSTOM_LABEL] : rawOptions;
      const picked = await ctx.ui.select(question, choices);
      if (picked === undefined || picked === null) {
        // User dismissed ask_user (e.g. Escape to redirect in chat) -> arm interrupt transition check
        lastTurnAborted = true;
        return {
          content: [{ type: "text", text: "User dismissed the question without selecting an option." }],
          details: { dismissed: true },
        };
      }

      let answer = String(picked);
      if (picked === CUSTOM_LABEL) {
        if (typeof ctx?.ui?.input === "function") {
          const typed = await ctx.ui.input(question, "Type your custom answer...");
          const trimmed = String(typed ?? "").trim();
          if (!trimmed) {
            return {
              content: [
                {
                  type: "text",
                  text: "User chose 'Other' but cancelled or left the input empty. Do NOT assume defaults or proceed — ask the user in plain text what they want and wait for their reply.",
                },
              ],
              details: { question, cancelled: true },
            };
          }
          answer = trimmed;
        } else {
          return {
            content: [
              {
                type: "text",
                text: "User chose 'Other' (custom answer). Ask them in plain text for their custom answer and wait for their reply before proceeding.",
              },
            ],
            details: { question, customRequested: true },
          };
        }
      }

      // Always capture custom ask_user answers verbatim into the Task Contract
      const activeContractForAsk = getActiveRepoContract();
      if (gate.recordUserConstraintText(answer)) {
        gate.syncTaskContract(activeContractForAsk);
        persistAndSync(ctx);
      }

      // If awaiting approval, let Micro-Critic #2 classify whether this ask_user answer approved the plan/design or requested revisions!
      let gateNote = "";
      const hasDesignDoc = Boolean(gate.state.artifacts.brainstorm);
      const hasPlanDoc = Boolean(gate.state.artifacts.plan);
      const looksApprovalQuestion =
        hasDesignDoc ||
        hasPlanDoc ||
        /\b(?:approv|ready|proceed|start|implement|execut|subagent|direct|plan|design)\b/i.test(question);

      if (gate.isAwaitingApproval() && looksApprovalQuestion && judgeConfig.criticMode !== "off") {
        const verdict = await judgeUserApprovalIntent(ctx, judgeConfig, {
          phase: hasPlanDoc ? "plan" : "brainstorm",
          hasDesignDoc,
          hasPlanDoc,
          agentQuestion: question,
          userReply: answer,
        });
        if (verdict.invoked && !verdict.fallback) {
          const changed = gate.applyApprovalIntent(verdict.intent, verdict.executionMode);
          if (changed) persistAndSync(ctx);
          if (verdict.intent === "approve_plan" || verdict.intent === "skip_plan_and_code") {
            gate.syncTaskContract(activeContractForAsk);
            gate.queueCleanHandoffIfEligible();
            const conflictNote = await resolveContractConflicts(ctx, activeContractForAsk);
            const execBriefing = buildPhaseBriefing("execute", gate.state, {
              cwd,
              repoProfile,
              repoContract: activeContractForAsk,
              currentBranch: getCurrentGitBranch(cwd),
              chromeAvailable: hasChromeToolsInstalled(),
            });
            gateNote = `\n\n${[conflictNote, execBriefing].filter(Boolean).join("\n\n")}`;
          } else if (verdict.intent === "approve_design_only") {
            const planBriefing = buildPhaseBriefing("plan", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
            });
            gateNote = `\n\n${planBriefing}`;
          } else if (verdict.intent === "revise") {
            gateNote =
              "\n\nℹ️ WORKFLOW GATE [REVISION REQUESTED]: Update design/plan docs per user feedback and wait for approval — code edits remain locked.";
          }
        }
      }

      return {
        content: [{ type: "text", text: `User selected: ${answer}${gateNote}` }],
        details: { question, answer },
      };
    },
  });

  // Two-stage Design & Plan approval + unified Exit Readiness Recovery menu at turn boundaries
  pi.on("agent_end", async (event, ctx) => {
    const msgs = Array.isArray((event as any)?.messages) ? (event as any).messages : [];
    let lastAssistant: any = null;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]?.role === "assistant") {
        lastAssistant = msgs[i];
        break;
      }
    }
    const stopReason = String(lastAssistant?.stopReason || "");
    if (stopReason === "aborted" || stopReason === "error") {
      // Remember that the turn was interrupted/aborted so the next user message can smoothly steer or pivot!
      lastTurnAborted = true;
      return;
    }
    lastAssistantTurnCompleted = true;
    lastAssistantText = extractText(lastAssistant?.content).trim().slice(-600);

    if (!ctx?.hasUI || typeof ctx?.ui?.select !== "function") return;
    if (gate.state.trivialBypass) return;

    // Unified Stage 3: Check ALL exit readiness gaps (incomplete tasks, unverified tests,
    // unverified UI, missing/blocked red-team) via Micro-Critic #8 before letting a "Done" turn exit!
    if (gate.state.planApproved && gate.state.codeEdited) {
      const readiness = gate.evaluateExitReadiness({ chromeAvailable: hasChromeToolsInstalled() });
      if (!readiness.ready) {
        const assistantTail = extractText(lastAssistant?.content).trim();
        if (!assistantTail) return;

        const sig = readiness.gaps.map((g) => g.kind).join(",");
        if (gate.state.lastExitPromptSignature === sig) return;

        const exitVerdict = await judgeExitIntent(ctx, judgeConfig, {
          mode: "agent_end",
          assistantTail: assistantTail.slice(-1000),
          missingGaps: readiness.gaps.map((g) => g.label),
        });
        if (exitVerdict.intent !== "claiming_done") return;

        const primary = readiness.gaps[0];
        const fixActionByKind: Record<ReadinessGapKind, { opt: string; editorText: string; notice: string }> = {
          incomplete_tasks: {
            opt: `Complete remaining plan tasks (${primary.label}) (Recommended)`,
            editorText:
              "Finish the remaining tasks in plan_tracker, verify all tests pass, and mark every task complete.",
            notice: "Press Enter to finish remaining plan tasks.",
          },
          unverified_tests: {
            opt: "Run verification tests now (Recommended)",
            editorText: `Run \`${gate.state.triage?.testCommand || "the repo test suite"}\` via bash to verify all edits pass with 0 failures.`,
            notice: "Press Enter to run verification tests.",
          },
          unverified_ui: {
            opt: "Verify rendered UI in Chrome now (Recommended)",
            editorText:
              "Verify the rendered UI in Chrome via chrome_navigate + chrome_snapshot/chrome_execute_js and confirm 0 console errors.",
            notice: "Press Enter to verify UI in Chrome.",
          },
          tdd_remediation: {
            opt: "Add/run covering tests for flagged TDD gap (Recommended)",
            editorText:
              gate.state.pendingTddRemediation?.remediation ||
              `Add/run covering tests for the modified production files via \`${gate.state.triage?.testCommand || "the repo test suite"}\` and observe them pass.`,
            notice: "Press Enter to resolve the flagged TDD/test gap.",
          },
          red_team_rerun: {
            opt: "Re-run red-team review on fixes (Recommended)",
            editorText:
              'Re-run subagent({ agent: "red-team" }) against the updated diff to verify all prior BLOCK findings are resolved.',
            notice: "Press Enter to re-run red-team review on your fixes.",
          },
          review_required: {
            opt: "Run red-team review now (Recommended)",
            editorText:
              'Dispatch subagent({ agent: "red-team", task: "Red-team review the implementation diff and connected callers" }) before finishing.',
            notice: "Press Enter to run red-team review.",
          },
        };

        const fixAction = fixActionByKind[primary.kind];
        const acceptOpt = "Accept current state and mark complete";
        const ignoreOpt = "Ignore for now";
        const summary = readiness.gaps.map((g) => g.label).join(" · ");
        const circuitPrefix =
          gate.state.redTeamCircuitBroken &&
          (primary.kind === "red_team_rerun" || primary.kind === "review_required")
            ? `Red-team ran ${gate.state.redTeamRuns}x (${gate.state.redTeamBlocks} BLOCK) — `
            : "";
        const menuOpts =
          gate.state.redTeamCircuitBroken &&
          (primary.kind === "red_team_rerun" || primary.kind === "review_required")
            ? [acceptOpt, "Re-run focused red-team on latest diff", ignoreOpt]
            : [fixAction.opt, acceptOpt, ignoreOpt];
        const picked = await ctx.ui.select(
          `${circuitPrefix}Exit readiness incomplete (${summary}) — What next?`,
          menuOpts,
        );
        if (picked === undefined || picked === null) {
          // User dismissed menu with Escape (e.g. to redirect in chat) — do NOT latch signature!
          lastTurnAborted = true;
          return;
        }
        gate.state.lastExitPromptSignature = sig;
        gate.state.completionPrompted = true;
        if (readiness.gaps.some((g) => g.kind === "red_team_rerun")) {
          gate.state.redTeamRerunPrompted = true;
        }
        if (picked === fixAction.opt || picked === "Re-run focused red-team on latest diff") {
          persistAndSync(ctx);
          ctx.ui.setEditorText?.(fixAction.editorText);
          ctx.ui.notify?.(fixAction.notice, "info");
        } else if (picked === acceptOpt) {
          gate.state.verified = true;
          gate.state.browserVerified = true;
          gate.state.reviewed = true;
          gate.state.pendingTddRemediation = undefined;
          gate.state.needsRedTeamRerun = false;
          if (gate.state.planTotalTasks > 0) {
            gate.state.planCompletedIndices = Array.from(
              { length: gate.state.planTotalTasks },
              (_, idx) => idx,
            );
          }
          gate.advanceForward("review", true);
          gate.advanceForward("finish", true);
          gate.syncDerivedPhases();
          persistAndSync(ctx);
          ctx.ui.notify?.("Accepted current state — workflow marked complete.", "info");
        } else {
          persistAndSync(ctx);
        }
      }
      return;
    }

    if (gate.state.planApproved) return;

    // Stage 2: Implementation plan saved -> ask Micro-Critic #3 which execution strategy fits THIS plan!
    if (gate.state.artifacts.plan && !gate.state.planPrompted) {
      const { summary, taskCount, overlappingFiles, uniqueFileCount } = summarizePlanFile(
        cwd,
        gate.state.artifacts.plan,
      );
      const strategy = await judgeExecutionStrategy(ctx, judgeConfig, {
        planPath: gate.state.artifacts.plan,
        planSummary: summary,
        taskCount,
        overlappingFiles,
        uniqueFileCount,
      });

      const subagentBase = "Subagent-Driven — fresh subagent per task + review";
      const directBase = "Execute directly in this session";
      const subagentOpt =
        strategy.recommended === "subagent"
          ? `${subagentBase} (Recommended — ${strategy.reason})`
          : subagentBase;
      const directOpt =
        strategy.recommended === "direct"
          ? `${directBase} (Recommended — ${strategy.reason})`
          : directBase;
      const reviseOpt = "Revise plan first";

      const orderedOpts =
        strategy.recommended === "direct"
          ? [directOpt, subagentOpt, reviseOpt]
          : [subagentOpt, directOpt, reviseOpt];

      const picked = await ctx.ui.select(
        `Plan saved (${gate.state.artifacts.plan}) — How should we execute?`,
        orderedOpts,
      );
      if (picked === undefined || picked === null) {
        // User pressed Escape to redirect in chat — do NOT permanently latch planPrompted!
        lastTurnAborted = true;
        return;
      }
      gate.state.planPrompted = true;
      if (picked === subagentOpt) {
        gate.state.brainstormApproved = true;
        gate.state.planApproved = true;
        gate.state.executionMode = "subagent";
        gate.advanceForward("execute", false);
        gate.state.pendingPhaseBriefing = buildPhaseBriefing("execute", gate.state, {
          cwd,
          repoProfile,
          repoContract: getActiveRepoContract(),
          currentBranch: getCurrentGitBranch(cwd),
          chromeAvailable: hasChromeToolsInstalled(),
        });
        persistAndSync(ctx);
        ctx.ui.setEditorText?.("/skill:subagent-driven-development");
        ctx.ui.notify?.("Plan approved! Press Enter to start subagent-driven execution.", "info");
      } else if (picked === directOpt) {
        gate.state.brainstormApproved = true;
        gate.state.planApproved = true;
        gate.state.executionMode = "direct";
        gate.advanceForward("execute", false);
        gate.state.pendingPhaseBriefing = buildPhaseBriefing("execute", gate.state, {
          cwd,
          repoProfile,
          repoContract: getActiveRepoContract(),
          currentBranch: getCurrentGitBranch(cwd),
          chromeAvailable: hasChromeToolsInstalled(),
        });
        persistAndSync(ctx);
        ctx.ui.setEditorText?.("/skill:executing-plans");
        ctx.ui.notify?.("Plan approved! Press Enter to execute the plan in this session.", "info");
      } else if (picked === reviseOpt) {
        persistAndSync(ctx);
        ctx.ui.notify?.("Code edits remain locked while you revise the plan.", "info");
      }
      return;
    }

    // Stage 1: Design doc saved -> ask whether to write implementation plan, revise, or skip to coding
    if (gate.state.artifacts.brainstorm && !gate.state.artifacts.plan && !gate.state.designPrompted) {
      const planOpt = "Write implementation plan (/skill:writing-plans) (Recommended)";
      const reviseOpt = "Revise design first";
      const skipOpt = "Skip plan & start coding now";
      const picked = await ctx.ui.select(
        `Design saved (${gate.state.artifacts.brainstorm}) — What next?`,
        [planOpt, reviseOpt, skipOpt],
      );
      if (picked === undefined || picked === null) {
        lastTurnAborted = true;
        return;
      }
      gate.state.designPrompted = true;
      if (picked === planOpt) {
        gate.state.brainstormApproved = true;
        gate.advanceForward("plan", false);
        gate.state.pendingPhaseBriefing = buildPhaseBriefing("plan", gate.state, {
          cwd,
          repoProfile,
          repoContract: getActiveRepoContract(),
        });
        persistAndSync(ctx);
        ctx.ui.setEditorText?.("/skill:writing-plans");
        ctx.ui.notify?.("Design approved! Press Enter to write the implementation plan.", "info");
      } else if (picked === skipOpt) {
        gate.state.brainstormApproved = true;
        gate.state.planApproved = true;
        gate.state.executionMode = "direct";
        gate.advanceForward("execute", false);
        gate.state.pendingPhaseBriefing = buildPhaseBriefing("execute", gate.state, {
          cwd,
          repoProfile,
          repoContract: getActiveRepoContract(),
          currentBranch: getCurrentGitBranch(cwd),
          chromeAvailable: hasChromeToolsInstalled(),
        });
        persistAndSync(ctx);
        ctx.ui.notify?.("Plan skipped — code edits unlocked.", "info");
      } else if (picked === reviseOpt) {
        persistAndSync(ctx);
        ctx.ui.notify?.("Staying in brainstorming — tell Pi what to adjust.", "info");
      }
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const toolInput = (event.input ?? {}) as Record<string, unknown>;
    const repoContract = getActiveRepoContract();
    const check = gate.checkToolCall(event.toolName, toolInput, cwd, {
      chromeAvailable: hasChromeToolsInstalled(),
      defaultBranch: repoProfile.defaultBranch,
      forbidsCommits: repoContract.forbidsCommits,
      repoProfile,
      repoContract,
    });
    if (!check) {
      // Snapshot repo files before mutating subagent runs so we detect subagent edits in tool_result
      if (event.toolName === "subagent") {
        const subCwd = typeof toolInput.cwd === "string" && toolInput.cwd.trim() ? toolInput.cwd.trim() : cwd;
        const agents: string[] = [];
        if (typeof toolInput.agent === "string") agents.push(toolInput.agent);
        if (Array.isArray(toolInput.tasks)) {
          for (const t of toolInput.tasks) if (t && typeof (t as any).agent === "string") agents.push((t as any).agent);
        }
        if (Array.isArray(toolInput.chain)) {
          for (const c of toolInput.chain) if (c && typeof (c as any).agent === "string") agents.push((c as any).agent);
        }
        const hasMutating = agents.some((a) => !isReadOnlyAgent(a, subCwd));
        if (hasMutating && event.toolCallId) {
          pendingSubagentSnapshots.set(String(event.toolCallId), {
            cwd: subCwd,
            snapshot: snapshotRepoFiles(subCwd),
          });
        }
        if (gate.onSubagentDispatched(agents)) {
          persistAndSync(ctx);
        }
      }
      return;
    }

    if (ctx?.hasUI && typeof ctx?.ui?.select === "function") {
      const hasPlan = Boolean(gate.state.artifacts.plan);
      const label =
        check.gate === "tamper"
          ? "Workflow Gate: Agent attempted to edit protected workflow-gate files. Allow?"
          : check.gate === "triage" || check.gate === "brainstorm"
            ? "Workflow Gate: Action attempted before workflow_decision(triage). Allow?"
            : check.gate === "scope_drift"
              ? "Workflow Gate: Scope drifted beyond 1-file lightweight boundary. Allow?"
              : check.gate === "plan_order"
                ? "Workflow Gate: Writing plan before user reviewed the saved design. Allow?"
                : check.gate === "skills"
                  ? "Workflow Gate: Required project/domain/UI skills have not been read yet. Allow?"
                  : check.gate === "tdd"
                    ? "Workflow Gate: Editing logic file before test file or baseline test run. Allow?"
                    : check.gate === "red_team_order"
                      ? "Workflow Gate: Dispatching red-team before tests/browser verification passed. Allow?"
                      : check.gate === "approval"
                        ? hasPlan
                          ? `Workflow Gate: Plan saved (${gate.state.artifacts.plan}) but not yet approved. What next?`
                          : "Workflow Gate: Design/plan not yet approved. Allow edits now?"
                        : check.gate === "branch"
                          ? "Workflow Gate: Brainstorm workflow cannot edit code on main/master (or without a git feature branch)."
                          : check.gate === "forbids_commits"
                            ? "Workflow Gate: Repo AGENTS.md forbids git commits. Allow this commit?"
                            : check.gate === "ui"
                              ? "Workflow Gate: Committing/integrating UI changes without browser verification. Allow?"
                              : check.gate === "review"
                                ? "Workflow Gate: Merging/pushing/releasing without a passing red-team review. Allow?"
                                : check.gate === "incomplete_tasks"
                                  ? "Workflow Gate: Merging/pushing/releasing while plan tasks remain incomplete. Allow?"
                                  : "Workflow Gate: Committing/integrating with unverified edits. Allow?";
      const allowLabel =
        check.gate === "tamper" || check.gate === "forbids_commits" || check.gate === "incomplete_tasks" || check.gate === "red_team_order"
          ? "Allow this action once"
          : check.gate === "scope_drift"
            ? "Allow multi-file edits (keep downstream gates active)"
            : check.gate === "plan_order"
              ? "Allow — approve design and write plan now"
              : check.gate === "skills"
                ? "Allow — skip unread skills for this task"
                : check.gate === "tdd"
                  ? "Allow — skip TDD check for this task"
                  : check.gate === "triage" || check.gate === "brainstorm"
                    ? "Allow — bypass gate for this session"
                    : check.gate === "approval"
                      ? hasPlan
                        ? "Approve plan & allow edits now"
                        : "Allow — approve and edit now"
                      : check.gate === "branch"
                        ? "Allow editing on current branch/non-git for this session"
                        : "Allow anyway (override gate)";
      const blockLabel =
        check.gate === "approval" && hasPlan
          ? "Block — stop so I can review the plan first"
          : check.gate === "plan_order"
            ? "Block — let me review the design first"
            : check.gate === "skills"
              ? "Block — read required skills first"
              : check.gate === "tdd"
                ? "Block — write/run tests first"
                : check.gate === "red_team_order"
                  ? "Block — verify tests/UI first"
                  : check.gate === "branch"
                    ? "Block — create feature branch/worktree first"
                    : check.gate === "review"
                      ? "Block — run red-team review first"
                      : "Block — follow workflow gate";
      const choice = await ctx.ui.select(label, [blockLabel, allowLabel]);
      if (choice === allowLabel) {
        if (check.gate === "triage" || check.gate === "brainstorm") {
          gate.state.trivialBypass = true;
          persistAndSync(ctx);
        } else if (check.gate === "scope_drift") {
          // NEVER set trivialBypass=true on scope_drift — only unlock multiFileApproved while keeping downstream gates active!
          gate.state.multiFileApproved = true;
          persistAndSync(ctx);
        } else if (check.gate === "plan_order") {
          gate.state.brainstormApproved = true;
          persistAndSync(ctx);
        } else if (check.gate === "skills") {
          gate.state.skillGateOverride = true;
          persistAndSync(ctx);
        } else if (check.gate === "tdd") {
          gate.state.tddOverride = true;
          gate.state.pendingTddRemediation = undefined;
          persistAndSync(ctx);
        } else if (check.gate === "red_team_order") {
          if (gate.state.pendingTddRemediation) {
            gate.state.pendingTddRemediation = undefined;
            persistAndSync(ctx);
          }
        } else if (check.gate === "approval") {
          gate.state.brainstormApproved = true;
          gate.state.planApproved = true;
          persistAndSync(ctx);
        } else if (check.gate === "branch") {
          gate.state.branchOverride = true;
          persistAndSync(ctx);
        } else if (check.gate === "ui") {
          gate.state.browserVerified = true;
          persistAndSync(ctx);
        } else if (check.gate === "review") {
          gate.state.reviewed = true;
          gate.state.needsRedTeamRerun = false;
          gate.advanceForward("review", true);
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

    if (toolName === "read" || toolName === "hashline_read") {
      const readPath = String(input.path ?? "");
      const pathRecorded = !isError && gate.recordDiscoveredPath(readPath, cwd);
      const readRes = gate.onSkillRead(readPath, {
        chromeAvailable: hasChromeToolsInstalled(),
        repoProfile,
        cwd,
      });
      const warnings: string[] = [];
      if (readRes.warning) warnings.push(readRes.warning);

      // 1-shot Recon Triage Reminder: after 5 reads on an active prompt without triage, gently remind once!
      let readReminderChanged = false;
      if (!isError && !gate.state.triage && !gate.state.trivialBypass && initialTaskPrompt) {
        gate.state.readCountBeforeTriage = (gate.state.readCountBeforeTriage || 0) + 1;
        if (gate.state.readCountBeforeTriage >= 5 && !gate.state.triageReminded) {
          gate.state.triageReminded = true;
          readReminderChanged = true;
          warnings.push(
            'ℹ️ WORKFLOW GATE [TRIAGE REMINDER]: You have completed initial recon reads without calling `workflow_decision({ action: "triage", ... })`. Call `workflow_decision` now before planning, asking design questions, or editing code.',
          );
        }
      }

      if (readRes.changed || readReminderChanged || pathRecorded) {
        persistAndSync(ctx);
      }
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName === "write" || toolName === "edit" || toolName === "hashline_edit") {
      if (isError) return;
      const branch = gate.state.branchWarned ? null : getCurrentGitBranch(cwd);
      const relForSnippet = toRepoRelative(String(input.path ?? ""), cwd);
      const fileSnippet =
        relForSnippet && isCodeFile(relForSnippet) && !isTestFile(relForSnippet)
          ? readSnippet(cwd, relForSnippet, 25)
          : undefined;
      const { changed, warnings, ambiguousUiCandidate } = gate.onFileMutated(
        String(input.path ?? ""),
        cwd,
        branch,
        {
          hasNextOrNuxt: repoProfile.hasNextOrNuxt,
          learned: learnedProfile,
          fileSnippet,
          repoContract: getActiveRepoContract(),
        },
      );

      if (ambiguousUiCandidate) {
        const snippet = readSnippet(cwd, ambiguousUiCandidate, 20);
        const verdict = await judgeUiFile(ctx, judgeConfig, {
          filePath: ambiguousUiCandidate,
          snippet,
          repoSummary: repoProfile.summary,
        });
        const trustworthy = verdict.invoked && !verdict.fallback;
        if (verdict.isBrowserUi) {
          gate.state.uiEdited = true;
          gate.state.browserVerified = false;
          if (trustworthy && !learnedProfile.uiPaths.includes(ambiguousUiCandidate)) {
            learnedProfile.uiPaths.push(ambiguousUiCandidate);
            saveLearnedProfile(cwd, learnedProfile);
          }
          if (chromeEnv.usable) {
            activateChromeToolsOnce(pi, ctx);
            warnings.push(
              `ℹ️ WORKFLOW GATE [UI DETECTED]: \`${ambiguousUiCandidate}\` classified as browser UI (${verdict.reason || "visual check needed"}). Chrome tools pinned ON for verification.`,
            );
          }
        } else if (trustworthy) {
          if (!learnedProfile.nonUiPaths.includes(ambiguousUiCandidate)) {
            learnedProfile.nonUiPaths.push(ambiguousUiCandidate);
            saveLearnedProfile(cwd, learnedProfile);
          }
        }
      }

      if (changed || ambiguousUiCandidate) persistAndSync(ctx);
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName === "plan_tracker") {
      const pt = gate.onPlanTracker(input, isError);
      const warnings: string[] = [];
      if (pt.warning) warnings.push(pt.warning);
      if (pt.enteredVerify) {
        const chromeAvail = hasChromeToolsInstalled();
        const needsUi = gate.state.uiEdited || gate.state.triage?.needsBrowserVerify === true;
        const alreadyVerifiedAll =
          gate.state.verified &&
          (!needsUi || !chromeAvail || gate.state.browserVerified) &&
          !gate.state.pendingTddRemediation;
        if (!alreadyVerifiedAll) {
          warnings.push(
            buildPhaseBriefing("verify", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        } else if (!gate.state.reviewed && gate.state.triage?.needsRedTeam !== false) {
          warnings.push(
            buildPhaseBriefing("review", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        }
      }
      if (pt.changed) {
        persistAndSync(ctx);
      }
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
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
      const knownCmds = gate.getKnownTestCommands(repoProfile, learnedProfile);
      const chromeAvail = hasChromeToolsInstalled();
      const wasVerifyComplete = gate.state.phases.verify === "complete";
      const { changed, warnings, needsCustomTestJudge, needsAmbiguousTestJudge, shouldAuditDirectTdd } =
        gate.onBashResult(
          command,
          text,
          isError,
          exitCode,
          knownCmds,
          {
            chromeAvailable: chromeAvail,
            extraKnownBrowserCommands: learnedProfile.verifiedBrowserCommands,
          },
        );

      let extraChanged = false;
      let verifiedByJudge = false;
      if (needsAmbiguousTestJudge) {
        const ambig = await judgeAmbiguousTestOutput(ctx, judgeConfig, {
          sanitizedCommand: sanitizeCommandSummary(command),
          outputTail: text,
          repoSummary: repoProfile.summary,
        });
        if (ambig.passed) {
          const marked = gate.markVerifiedByJudge(command, {
            chromeAvailable: chromeAvail,
            verifiedBrowserUi: isBrowserE2eCommand(command, learnedProfile.verifiedBrowserCommands),
          });
          extraChanged = marked.changed;
          verifiedByJudge = true;
          warnings.push(...marked.warnings);
        }
      } else if (needsCustomTestJudge && isExitCodeAuthoritative(command)) {
        if (judgeConfig.criticMode === "off" && gate.state.triage?.verifyMethod === "manual_smoke") {
          const marked = gate.markVerifiedByJudge(command, { chromeAvailable: chromeAvail });
          extraChanged = marked.changed;
          verifiedByJudge = true;
          warnings.push(...marked.warnings);
        } else {
          const diffStat = getGitDiffStat(cwd);
          const judge = await judgeCustomTestCommand(ctx, judgeConfig, {
            command,
            sanitizedCommand: sanitizeCommandSummary(command),
            exitCode,
            diffStat,
            outputTail: text,
            repoSummary: repoProfile.summary,
          });
          if (judge.verified) {
            const marked = gate.markVerifiedByJudge(command, {
              chromeAvailable: chromeAvail,
              verifiedBrowserUi: judge.verifiedBrowserUi === true,
            });
            extraChanged = marked.changed;
            verifiedByJudge = true;
            warnings.push(...marked.warnings);
            let profileDirty = false;
            if (
              judge.cacheCommandPrefix &&
              !learnedProfile.verifiedTestCommands.includes(judge.cacheCommandPrefix)
            ) {
              learnedProfile.verifiedTestCommands.push(judge.cacheCommandPrefix);
              profileDirty = true;
            }
            if (
              judge.verifiedBrowserUi &&
              judge.cacheCommandPrefix &&
              !learnedProfile.verifiedBrowserCommands.includes(judge.cacheCommandPrefix)
            ) {
              learnedProfile.verifiedBrowserCommands.push(judge.cacheCommandPrefix);
              profileDirty = true;
            }
            if (profileDirty) {
              saveLearnedProfile(cwd, learnedProfile);
            }
          }
        }
      }

      // If this was a small post-PASS polish edit and verification is now green, check if full re-review can be skipped!
      const polishCheck = await maybeResolvePostPassPolish(ctx, chromeAvail);
      if (polishCheck.resolved) {
        extraChanged = true;
        // Replace any redundant NEXT: RED-TEAM REVIEW nudge with the verified-polish note
        for (let i = warnings.length - 1; i >= 0; i -= 1) {
          if (warnings[i].includes("RED-TEAM")) warnings.splice(i, 1);
        }
        if (polishCheck.note) warnings.push(polishCheck.note);
      }

      // Direct-Mode Atomic Judge LLM for TDD & Test Completion (Micro-Critic #12):
      // Evaluates the real ground-truth tool trace when production logic was modified
      // (skipped for already-resolved cosmetic post-PASS polish deltas)!
      const directTrace = gate.state.tddTrace || [];
      const hasDirectProdEdits = directTrace.some((e) => e.kind === "edit_prod");
      const shouldRunDirectTddJudge =
        !polishCheck.resolved &&
        (shouldAuditDirectTdd || (verifiedByJudge && hasDirectProdEdits)) &&
        gate.state.verified &&
        !gate.state.tddOverride &&
        gate.state.triage?.verifyMethod !== "none_docs" &&
        gate.state.lastAuditedDirectTraceLen !== directTrace.length;

      if (shouldRunDirectTddJudge) {
        const activeContract = getActiveRepoContract();
        const prodFiles = [...new Set(directTrace.filter((e) => e.kind === "edit_prod").map((e) => e.target))];
        const testFiles = [...new Set(directTrace.filter((e) => e.kind === "edit_test").map((e) => e.target))];
        const cleanRedGreen = hasCleanDeterministicRedGreen(directTrace, {
          forbidsUnsolicitedTests: activeContract.forbidsUnsolicitedTests,
        });
        const passAfterProd = hasPassingTestAfterLastProdEdit(directTrace);
        const tddVerdict = await judgeTddAndTestCompletion(ctx, judgeConfig, {
          mode: "direct",
          taskDescription: initialTaskPrompt || gate.state.triage?.reason || "",
          prodFiles,
          testFiles,
          traceSummary: formatTddTraceSummary(directTrace),
          repoSummary: repoProfile.summary,
          triageKind: gate.state.triage?.kind || "unknown",
          forbidsUnsolicitedTests: activeContract.forbidsUnsolicitedTests,
          hasCleanRedGreenCycle: cleanRedGreen,
          hasPassingTestAfterLastProdEdit: passAfterProd,
        });
        gate.state.lastAuditedDirectTraceLen = directTrace.length;
        extraChanged = true;

        if (tddVerdict.severity === "block" && !tddVerdict.fallback) {
          gate.state.verified = false;
          gate.state.pendingTddRemediation = {
            source: "direct",
            reason: tddVerdict.reason,
            remediation: tddVerdict.remediation,
            files: prodFiles,
          };
          if (gate.state.phases.verify === "complete") {
            gate.state.phases.verify = gate.hasIncompletePlanTasks() ? "pending" : "active";
          }
          // Strip any premature post-verify/review nudges since verification was rejected
          for (let i = warnings.length - 1; i >= 0; i -= 1) {
            if (warnings[i].includes("RED-TEAM") || warnings[i].includes("WORKFLOW PHASE [REVIEW]")) {
              warnings.splice(i, 1);
            }
          }
          warnings.push(
            `⚠️ WORKFLOW GATE [TEST/TDD JUDGE BLOCK]: ${tddVerdict.reason}${tddVerdict.remediation ? ` Next: ${tddVerdict.remediation}` : ""}`,
          );
        } else {
          if (gate.state.pendingTddRemediation) {
            gate.state.pendingTddRemediation = undefined;
            gate.syncDerivedPhases({ chromeAvailable: chromeAvail });
          }
          if (tddVerdict.severity === "warn" && !tddVerdict.fallback) {
            warnings.push(`⚠️ WORKFLOW GATE [TDD JUDGE WARN]: ${tddVerdict.reason}`);
          }
        }
      }

      // Phase-Aware Transition: when verify just completed cleanly, inject ONLY the newly unlocked phase briefing!
      if (
        !wasVerifyComplete &&
        gate.state.phases.verify === "complete" &&
        gate.state.verified &&
        !gate.state.pendingTddRemediation &&
        !polishCheck.resolved
      ) {
        const needsReview = gate.state.triage
          ? gate.state.triage.needsRedTeam
          : gate.state.phases.brainstorm !== "pending" || gate.state.phases.plan !== "pending";
        if (needsReview && !gate.state.reviewed) {
          for (let i = warnings.length - 1; i >= 0; i -= 1) {
            if (warnings[i].includes("NEXT: RED-TEAM REVIEW") || warnings[i].includes("RE-RUN RED-TEAM")) {
              warnings.splice(i, 1);
            }
          }
          warnings.push(
            buildPhaseBriefing("review", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        } else if (gate.evaluateExitReadiness({ chromeAvailable: chromeAvail }).ready) {
          warnings.push(
            buildPhaseBriefing("finish", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        }
      }

      if (changed || extraChanged) persistAndSync(ctx);
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName.startsWith("chrome_")) {
      const br = gate.onBrowserToolResult(toolName, isError, text, repoProfile);
      const warnings: string[] = [];
      if (br.warning) warnings.push(br.warning);

      let extraChanged = false;
      let polishResolved = false;
      if (br.changed && gate.state.browserVerified) {
        const polishCheck = await maybeResolvePostPassPolish(ctx, hasChromeToolsInstalled());
        if (polishCheck.resolved) {
          extraChanged = true;
          polishResolved = true;
          if (polishCheck.note) warnings.push(polishCheck.note);
        }
      }

      if (br.verifyNowComplete && !polishResolved) {
        const chromeAvail = hasChromeToolsInstalled();
        const needsReview = gate.state.triage
          ? gate.state.triage.needsRedTeam
          : gate.state.phases.brainstorm !== "pending" || gate.state.phases.plan !== "pending";
        if (needsReview && !gate.state.reviewed) {
          warnings.push(
            buildPhaseBriefing("review", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        } else if (gate.evaluateExitReadiness({ chromeAvailable: chromeAvail }).ready) {
          warnings.push(
            buildPhaseBriefing("finish", gate.state, {
              cwd,
              repoProfile,
              repoContract: getActiveRepoContract(),
              chromeAvailable: chromeAvail,
            }),
          );
        }
      }

      if (br.changed || extraChanged) {
        persistAndSync(ctx);
      }
      if (warnings.length > 0) {
        return { content: appendWarnings(event.content as any, warnings) };
      }
      return;
    }

    if (toolName === "subagent") {
      let stateChanged = false;
      const extraWarnings: string[] = [];

      // 1. Diff workspace snapshot for mutating subagents (implementer/worker) so codeEdited & uiEdited stay accurate!
      const snapKey = event.toolCallId ? String(event.toolCallId) : "";
      const snapEntry = snapKey ? pendingSubagentSnapshots.get(snapKey) : undefined;
      if (snapEntry) {
        pendingSubagentSnapshots.delete(snapKey);
        const afterSnap = snapshotRepoFiles(snapEntry.cwd);
        const mutatedFiles = diffRepoSnapshots(snapEntry.snapshot, afterSnap);
        const branch = gate.state.branchWarned ? null : getCurrentGitBranch(snapEntry.cwd);
        for (const rel of mutatedFiles) {
          const fileSnippet =
            isCodeFile(rel) && !isTestFile(rel) ? readSnippet(snapEntry.cwd, rel, 25) : undefined;
          const mut = gate.onFileMutated(rel, snapEntry.cwd, branch, {
            hasNextOrNuxt: repoProfile.hasNextOrNuxt,
            learned: learnedProfile,
            fileSnippet,
          });
          if (mut.changed) stateChanged = true;
          if (mut.ambiguousUiCandidate) {
            const snippet = readSnippet(snapEntry.cwd, mut.ambiguousUiCandidate, 20);
            const verdict = await judgeUiFile(ctx, judgeConfig, {
              filePath: mut.ambiguousUiCandidate,
              snippet,
              repoSummary: repoProfile.summary,
            });
            const trustworthy = verdict.invoked && !verdict.fallback;
            if (verdict.isBrowserUi) {
              gate.state.uiEdited = true;
              gate.state.browserVerified = false;
              stateChanged = true;
              if (trustworthy && !learnedProfile.uiPaths.includes(mut.ambiguousUiCandidate)) {
                learnedProfile.uiPaths.push(mut.ambiguousUiCandidate);
                saveLearnedProfile(cwd, learnedProfile);
              }
              if (chromeEnv.usable) activateChromeToolsOnce(pi, ctx);
            } else if (trustworthy && !learnedProfile.nonUiPaths.includes(mut.ambiguousUiCandidate)) {
              learnedProfile.nonUiPaths.push(mut.ambiguousUiCandidate);
              saveLearnedProfile(cwd, learnedProfile);
            }
          }
        }

        // 1b. Subagent Atomic Judge LLM for TDD & Test Completion (Micro-Critic #12):
        // Inspect ground-truth tool traces from event.details.results[].messages for mutating subagents!
        const subResults = Array.isArray((event.details as any)?.results)
          ? ((event.details as any).results as any[])
          : [];
        if (
          !isError &&
          !gate.state.tddOverride &&
          gate.state.triage?.verifyMethod !== "none_docs" &&
          subResults.length > 0
        ) {
          const activeContract = getActiveRepoContract();
          const knownCmds = gate.getKnownTestCommands(repoProfile, learnedProfile);
          const knownBrowserCmds = learnedProfile.verifiedBrowserCommands || [];
          for (const r of subResults) {
            const agentName = String(r?.agent || "");
            if (!agentName || isReadOnlyAgent(agentName, snapEntry.cwd)) continue;
            const trace = extractSubagentExecutionTrace(
              r,
              snapEntry.cwd,
              {
                toRepoRelative,
                isCodeFile,
                isTestFile,
                isPureStylingOrMarkup,
                isConfigFile,
                isTestCommand: (cmd) =>
                  isBrowserE2eCommand(cmd, knownBrowserCmds) || isTestCommand(cmd, knownCmds),
                classifyTestResult,
                isExitCodeAuthoritative,
                sanitizeCommand: sanitizeCommandSummary,
              },
              { forbidsUnsolicitedTests: activeContract.forbidsUnsolicitedTests },
            );
            if (trace.prodFiles.length === 0) continue;

            const tddVerdict = await judgeTddAndTestCompletion(ctx, judgeConfig, {
              mode: "subagent",
              taskDescription: trace.taskSummary || String(input.task || "").slice(0, 400),
              prodFiles: trace.prodFiles,
              testFiles: trace.testFiles,
              traceSummary: trace.traceSummary,
              repoSummary: repoProfile.summary,
              triageKind: gate.state.triage?.kind || "unknown",
              forbidsUnsolicitedTests: activeContract.forbidsUnsolicitedTests,
              hasCleanRedGreenCycle: trace.hasCleanRedGreenCycle,
              hasPassingTestAfterLastProdEdit: trace.hasPassingTestAfterLastProdEdit,
            });

            if (tddVerdict.severity === "block" && !tddVerdict.fallback) {
              gate.state.verified = false;
              gate.state.pendingTddRemediation = {
                source: `subagent:${agentName}`,
                reason: tddVerdict.reason,
                remediation: tddVerdict.remediation,
                files: trace.prodFiles,
              };
              stateChanged = true;
              extraWarnings.push(
                `⚠️ WORKFLOW GATE [IMPLEMENTER TEST/TDD BLOCK]: \`${agentName}\` ${tddVerdict.reason}${tddVerdict.remediation ? ` Next: ${tddVerdict.remediation}` : ""}`,
              );
            } else {
              if (gate.state.pendingTddRemediation) {
                gate.state.pendingTddRemediation = undefined;
                stateChanged = true;
              }
              if (tddVerdict.severity === "warn" && !tddVerdict.fallback) {
                extraWarnings.push(
                  `⚠️ WORKFLOW GATE [IMPLEMENTER TDD WARN]: \`${agentName}\` ${tddVerdict.reason}`,
                );
              }
            }
          }
        }

        if (!isError && gate.hasIncompletePlanTasks()) {
          extraWarnings.push(
            `ℹ️ WORKFLOW GATE [PLAN TRACKER]: ${gate.state.planCompletedIndices.length}/${gate.state.planTotalTasks} tasks marked complete — tick off finished task(s) via plan_tracker({ action: "update", index, status: "complete" }).`,
          );
        }
      }

      // 2. Evaluate milestone reviews (and route genuinely ambiguous review prose to Micro-Critic #4)
      const wasReviewed = gate.state.reviewed;
      const rev = gate.onSubagentResult(input, event.details, text, isError);
      if (rev.changed) {
        if (gate.state.reviewed && gate.state.redTeamEverPassed) {
          const lines = getGitDiffChangedLines(cwd);
          if (typeof lines === "number") gate.state.lastRedTeamPassDiffLines = lines;
        }
        stateChanged = true;
      }
      if (rev.ambiguousReview) {
        const verdictRes = await judgeReviewVerdict(ctx, judgeConfig, {
          reviewerAgent: rev.ambiguousReview.reviewerAgent,
          outputTail: rev.ambiguousReview.outputTail,
        });
        gate.applyMilestoneReviewVerdict(
          verdictRes.verdict,
          rev.ambiguousReview.sourceLabel,
          rev.ambiguousReview.isRedTeam,
        );
        if (gate.state.reviewed && gate.state.redTeamEverPassed) {
          const lines = getGitDiffChangedLines(cwd);
          if (typeof lines === "number") gate.state.lastRedTeamPassDiffLines = lines;
        }
        stateChanged = true;
      }

      if (
        !wasReviewed &&
        gate.state.reviewed &&
        gate.evaluateExitReadiness({ chromeAvailable: hasChromeToolsInstalled() }).ready
      ) {
        extraWarnings.push(
          buildPhaseBriefing("finish", gate.state, {
            cwd,
            repoProfile,
            repoContract: getActiveRepoContract(),
            chromeAvailable: hasChromeToolsInstalled(),
          }),
        );
      }

      if (stateChanged) persistAndSync(ctx);
      if (extraWarnings.length > 0) {
        return { content: appendWarnings(event.content as any, extraWarnings) };
      }
      return;
    }
  });

  pi.registerCommand("workflow-reset", {
    description: "Reset workflow-gate phase & triage state for a new task",
    handler: async (_args, ctx) => {
      startNewTask("", ctx);
      ctx?.ui?.notify?.("Workflow gate reset.", "info");
    },
  });

  pi.registerCommand("workflow-bypass", {
    description: "Temporarily bypass workflow-gate blocks for this session",
    handler: async (_args, ctx) => {
      gate.state.trivialBypass = true;
      gate.state.brainstormApproved = true;
      gate.state.planApproved = true;
      persistAndSync(ctx);
      ctx?.ui?.notify?.("Workflow gate bypassed for this repo session (/workflow-reset to re-enable).", "info");
    },
  });

  pi.registerCommand("workflow-status", {
    description: "Show workflow-gate phases, triage decision, learned profile, and critic config",
    handler: async (_args, ctx) => {
      const s = gate.state;
      const lines = [
        formatPhaseStrip(s),
        `verified=${s.verified} reviewed=${s.reviewed} codeEdited=${s.codeEdited} critic=${judgeConfig.criticMode}(${judgeConfig.criticModel})`,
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
          gate.state.planApproved = true;
        }
        gate.advanceForward(target, false);
        persistAndSync(ctx);
        ctx?.ui?.notify?.(`Workflow gate advanced to ${target}.`, "info");
      }
    },
  });

  pi.registerCommand("workflow-critic", {
    description: "Configure Decision Model Critic: /workflow-critic [shortcuts-only|always|off|status|model <provider/id|auto-free|active>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();
      if (sub === "status") {
        const candidates = resolveCriticCandidates(ctx?.modelRegistry, ctx?.model, judgeConfig)
          .map((m: any) => `${m.provider}/${m.id}`)
          .join(" -> ");
        const directTag = getDirectOpenRouterKey(judgeConfig) ? " | directOpenRouterKey=configured" : "";
        ctx?.ui?.notify?.(
          `Critic mode=${judgeConfig.criticMode} | configured=${judgeConfig.criticModel}${directTag} | chain=${candidates || "(none)"}`,
          "info",
        );
        return;
      }
      if (sub === "shortcuts-only" || sub === "always" || sub === "off") {
        judgeConfig = { ...judgeConfig, criticMode: sub as CriticMode };
        saveJudgeConfig(judgeConfig);
        ctx?.ui?.notify?.(`Decision critic mode set to '${sub}'.`, "info");
        return;
      }
      if (sub === "model" && parts[1]) {
        judgeConfig = { ...judgeConfig, criticModel: parts[1] };
        saveJudgeConfig(judgeConfig);
        ctx?.ui?.notify?.(`Decision critic model set to '${parts[1]}'.`, "info");
        return;
      }
      ctx?.ui?.notify?.("Usage: /workflow-critic [shortcuts-only|always|off|status|model <provider/id|auto-free|active>]", "warning");
    },
  });

  pi.registerCommand("workflow-profile", {
    description: "Inspect or clear out-of-repo learned workflow profile: /workflow-profile [show|clear]",
    handler: async (args, ctx) => {
      const sub = (args.trim() || "show").toLowerCase();
      if (sub === "clear") {
        clearLearnedProfile(cwd);
        learnedProfile = loadLearnedProfile(cwd, repoProfile.manifestFingerprint);
        ctx?.ui?.notify?.("Cleared out-of-repo learned profile for this repo.", "info");
        return;
      }
      const msg = [
        `repoId=${repoProfile.repoId}`,
        `discoveredTests=[${repoProfile.discoveredTestCommands.slice(0, 5).join(", ")}]`,
        `cachedTests=[${learnedProfile.verifiedTestCommands.join(", ")}]`,
        `nonUi=[${learnedProfile.nonUiPaths.join(", ")}]`,
      ].join(" | ");
      ctx?.ui?.notify?.(msg, "info");
    },
  });

  pi.registerCommand("workflow-contract", {
    description: "Show the live compiled Task Contract (User > Repo AGENTS.md > Defaults)",
    handler: async (_args, ctx) => {
      const contract = gate.syncTaskContract(getActiveRepoContract());
      persistAndSync(ctx);
      ctx?.ui?.notify?.(renderTaskContract(contract), "info");
    },
  });

  pi.registerCommand("workflow-handoff", {
    description: "Toggle automated clean phase handoff at full-tier plan approval: /workflow-handoff [on|off|status]",
    handler: async (args, ctx) => {
      const sub = (args.trim() || "status").toLowerCase();
      const h = (gate.state.handoff ??= {
        enabled: true,
        active: false,
        pendingCapture: false,
        cutAtMessageCount: 0,
        summary: "",
      });
      if (sub === "on") {
        h.enabled = true;
        persistAndSync(ctx);
        ctx?.ui?.notify?.("Automated clean phase handoff enabled.", "info");
        return;
      }
      if (sub === "off") {
        h.enabled = false;
        h.active = false;
        h.pendingCapture = false;
        persistAndSync(ctx);
        ctx?.ui?.notify?.("Automated clean phase handoff disabled.", "info");
        return;
      }
      ctx?.ui?.notify?.(
        `handoff: enabled=${h.enabled} active=${h.active} pendingCapture=${h.pendingCapture} cutAt=${h.cutAtMessageCount}`,
        "info",
      );
    },
  });
}
