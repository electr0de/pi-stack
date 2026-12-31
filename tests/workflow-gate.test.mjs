import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  discoverRepoProfile,
  extractDeterministicRepoContract,
  getExternalPlansDir,
  loadLearnedProfile,
  saveLearnedProfile,
} from "../config/extensions/lib/repo-profile.ts";
import {
  extractRepoContract,
  judgePostPassEditNeedsReview,
} from "../config/extensions/lib/decision-judge.ts";
import workflowGateExtension, {
  WorkflowGate,
  classifyBrowserPageUsability,
  classifySkillStage,
  createInitialState,
  ensureUntrackedGraphifyExcluded,
  hasSessionConversationMessages,
  injectPiStackSystemContract,
  isExternalPlanPath,
  isPureStylingOrMarkup,
  loadPiStackSystemContract,
  saveState,
} from "../config/extensions/workflow-gate.ts";

let tmpRoot = "";
let fakeAgentDir = "";
let prevAgentDir;

function mkRepo(name, opts = {}) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.git !== false) {
    execSync("git init -q -b main", { cwd: dir });
    execSync('git config user.email "test@example.com"', { cwd: dir });
    execSync('git config user.name "Test User"', { cwd: dir });
  }
  return dir;
}

function writeRel(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function createMockPi(opts = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const allTools = [
    { name: "read" },
    { name: "edit" },
    { name: "write" },
    { name: "bash" },
    ...(opts.withChrome ? [{ name: "chrome_navigate" }, { name: "chrome_snapshot" }, { name: "chrome_execute_js" }] : []),
  ];
  let activeTools = allTools.map((t) => t.name);

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    getAllTools() {
      return allTools;
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(next) {
      activeTools = [...next];
    },
  };

  workflowGateExtension(pi);

  return {
    pi,
    tools,
    commands,
    async emit(event, payload, ctx) {
      const fns = handlers.get(event) || [];
      let last;
      for (const fn of fns) {
        last = await fn(payload, ctx);
      }
      return last;
    },
  };
}

function createMockCtx(cwd, opts = {}) {
  const entries = opts.entries || [];
  const sessionId = opts.sessionId;
  const statuses = new Map();
  const modelReplies = [...(opts.modelReplies || [])];
  const selectChoices = [...(opts.selectChoices || [])];
  const selectPrompts = [];

  return {
    cwd,
    hasUI: opts.hasUI ?? false,
    model: { provider: "mock", id: "mock-fast" },
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => sessionId,
    },
    modelRegistry: {
      find: () => null,
      hasConfiguredAuth: () => true,
      async complete() {
        const reply = modelReplies.shift();
        if (!reply) return { stopReason: "error", errorMessage: "no mock reply" };
        return {
          stopReason: "stop",
          content: [{ type: "text", text: JSON.stringify(reply) }],
        };
      },
    },
    ui: {
      setStatus: (k, v) => statuses.set(k, v),
      notify: () => {},
      select: async (prompt, choices) => {
        selectPrompts.push({ prompt, choices });
        if (selectChoices.length > 0) return selectChoices.shift();
        return choices[0];
      },
      setEditorText: () => {},
    },
    _statuses: statuses,
    _selectPrompts: selectPrompts,
  };
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-wg-test-"));
  fakeAgentDir = path.join(tmpRoot, "fake-agent-dir");
  fs.mkdirSync(fakeAgentDir, { recursive: true });
  // Install mock user skills in fakeAgentDir/skills/
  for (const sk of ["impeccable", "brainstorming", "systematic-debugging", "test-driven-development"]) {
    writeRel(
      fakeAgentDir,
      `skills/${sk}/SKILL.md`,
      `---\nname: ${sk}\ndescription: Mock ${sk} skill\n---\n# ${sk}\n`,
    );
  }
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Pillar 1: Session Isolation & Triage Triggering", () => {
  test("hasSessionConversationMessages ignores Pi 1.12 metadata entries", () => {
    const freshPi112Entries = [
      { type: "session", id: "sess-new" },
      { type: "model_change", provider: "openrouter", modelId: "fast" },
      { type: "thinking_level_change", thinkingLevel: "high" },
    ];
    assert.equal(hasSessionConversationMessages(freshPi112Entries), false);
    assert.equal(
      hasSessionConversationMessages([
        ...freshPi112Entries,
        { type: "message", message: { role: "user", content: "hello" } },
      ]),
      true,
    );
  });

  test("brand-new Pi 1.12 session never inherits stale workflow state from prior session", async () => {
    const repo = mkRepo("session-isolation-repo");
    // Simulate Session 1 leaving unfinished approved/edited state on disk
    const stale = createInitialState("sess-old-1");
    stale.planApproved = true;
    stale.brainstormApproved = true;
    stale.codeEdited = true;
    stale.uiEdited = true;
    stale.triage = {
      kind: "feature",
      needsBrainstorm: true,
      needsBrowserVerify: true,
      needsRedTeam: true,
      skillsToLoad: [],
      testCommand: "pytest",
      verifyMethod: "tests",
      libraryCheck: "none needed",
      reason: "old task",
      decidedAt: new Date().toISOString(),
    };
    saveState(repo, stale);

    // Start brand-new Session 2 with Pi 1.12's 2 pre-populated metadata entries
    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-new-2",
      entries: [
        { type: "model_change", id: "m1" },
        { type: "thinking_level_change", id: "t1" },
      ],
    });
    await mock.emit("session_start", {}, ctx);

    // Attempting to edit source code MUST block for triage (NOT inherit stale state!)
    const res = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/app.py") } },
      ctx,
    );
    assert.equal(res?.block, true);
    assert.match(res.reason, /DECISION REQUIRED/i);
  });

  test("resumed session with matching sessionId and user message reloads saved state", async () => {
    const repo = mkRepo("session-resume-repo");
    const saved = createInitialState("sess-keep-1");
    saved.planApproved = true;
    saved.brainstormApproved = true;
    saved.triage = {
      kind: "trivial_fix",
      needsBrainstorm: false,
      needsBrowserVerify: false,
      needsRedTeam: false,
      skillsToLoad: [],
      testCommand: "pytest",
      verifyMethod: "tests",
      libraryCheck: "none needed",
      reason: "one-liner fix",
      decidedAt: new Date().toISOString(),
    };
    saveState(repo, saved);

    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-keep-1",
      entries: [
        { type: "model_change" },
        { type: "message", message: { role: "user", content: "fix typo" } },
      ],
    });
    await mock.emit("session_start", {}, ctx);

    const res = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/app.py") } },
      ctx,
    );
    assert.equal(res, undefined);
  });

  test("blocks pre-triage bash file writes, design/plan docs, plan_tracker(init), and ask_user", () => {
    const repo = mkRepo("pre-triage-gates-repo");
    const gate = new WorkflowGate();

    assert.equal(
      gate.checkToolCall("bash", { command: "echo 'x' > src/app.py" }, repo)?.gate,
      "triage",
    );
    assert.equal(
      gate.checkToolCall("write", { path: path.join(repo, "docs/plans/foo-design.md") }, repo)?.gate,
      "triage",
    );
    assert.equal(
      gate.checkToolCall("plan_tracker", { action: "init", tasks: ["Step 1"] }, repo)?.gate,
      "triage",
    );
    assert.equal(
      gate.checkToolCall("ask_user", { question: "Which?", options: ["A", "B"] }, repo)?.gate,
      "triage",
    );
  });

  test("Session 3 regression: re_triage escalating needsBrainstorm false->true strictly re-locks approval", () => {
    const repo = mkRepo("session3-relock-repo");
    const gate = new WorkflowGate();

    // 1. Initial lightweight ui_only triage
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "single css tweak",
      },
      { action: "triage" },
    );
    assert.equal(gate.state.planApproved, true);
    assert.equal(gate.state.currentPhase, "execute");

    // 2. Edit file 1 -> triggers scope drift on file 2
    gate.onFileMutated("src/templates/base.html", repo);
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/templates/table.html") }, repo)?.gate,
      "scope_drift",
    );

    // 3. re_triage escalates needsBrainstorm: true, needsRedTeam: true
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: true,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "multi-file responsive redesign",
      },
      { action: "re_triage" },
    );

    assert.equal(gate.state.brainstormApproved, false);
    assert.equal(gate.state.planApproved, false);
    assert.equal(gate.state.currentPhase, "brainstorm");
    assert.equal(gate.isAwaitingApproval(), true);

    // 4. Attempting to edit file 2 pragmatically MUST now be hard-blocked for approval!
    const editBlocked = gate.checkToolCall(
      "edit",
      { path: path.join(repo, "src/templates/table.html") },
      repo,
    );
    assert.equal(editBlocked?.gate, "approval");
  });

  test("judge-approved multi-file re_triage sets multiFileApproved and avoids scope-drift deadlock", () => {
    const repo = mkRepo("multifile-retriage-repo");
    const gate = new WorkflowGate();

    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "1-file tweak",
      },
      { action: "triage" },
    );
    gate.onFileMutated("src/templates/a.html", repo);
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/templates/b.html") }, repo)?.gate,
      "scope_drift",
    );

    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "mechanical token rename across 2 templates",
      },
      { action: "re_triage", multiFileApproved: true },
    );
    assert.equal(gate.state.multiFileApproved, true);
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/templates/b.html") }, repo),
      null,
    );
  });

  test("prevents same-turn design+plan write before user reviews design", () => {
    const repo = mkRepo("same-turn-plan-repo");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "new feature",
      },
      { action: "triage" },
    );

    gate.onFileMutated("docs/plans/2026-12-30-feat-design.md", repo);
    assert.equal(gate.state.brainstormApproved, false);

    // Writing plan immediately in same turn -> blocked by plan_order!
    assert.equal(
      gate.checkToolCall("write", { path: path.join(repo, "docs/plans/2026-12-30-feat-plan.md") }, repo)?.gate,
      "plan_order",
    );

    // After user approves design -> writing plan succeeds!
    gate.applyApprovalIntent("approve_design_only");
    assert.equal(
      gate.checkToolCall("write", { path: path.join(repo, "docs/plans/2026-12-30-feat-plan.md") }, repo),
      null,
    );
  });

  test("ask_user is NOT falsely blocked by premature exit guard when awaiting approval after escalation", async () => {
    const repo = mkRepo("ask-user-escalation-repo");
    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-ask-1",
      hasUI: false,
      modelReplies: [
        // Judge approves initial lightweight triage
        { approve: true, reason: "small css tweak" },
        // Judge rejects re_triage and escalates to brainstorm + red-team
        {
          approve: false,
          reason: "multi-file responsive redesign needs brainstorming",
          overrides: { needsBrainstorm: true, needsRedTeam: true },
        },
      ],
    });
    await mock.emit("session_start", {}, ctx);
    await mock.emit("input", { text: "make mobile tables responsive across all views" }, ctx);

    const wd = mock.tools.get("workflow_decision");
    await wd.execute(
      "tc1",
      {
        action: "triage",
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "css tweak",
      },
      undefined,
      undefined,
      ctx,
    );

    // Edit file 1
    await mock.emit(
      "tool_result",
      { toolName: "edit", input: { path: path.join(repo, "src/base.html") }, content: [], isError: false },
      ctx,
    );

    // Re-triage escalates needsBrainstorm -> true
    await wd.execute(
      "tc2",
      {
        action: "re_triage",
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "3 template files",
      },
      undefined,
      undefined,
      ctx,
    );

    // Now ask_user during brainstorming MUST succeed (not blocked as premature_exit!)
    const askUser = mock.tools.get("ask_user");
    const askRes = await askUser.execute(
      "tc3",
      {
        question: "Which mobile layout do you prefer?",
        options: ["Stacked cards (Recommended)", "Collapsible rows"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(askRes.isError, undefined);
    assert.doesNotMatch(askRes.content[0].text, /PREMATURE FINISH PROMPT BLOCKED/i);
  });

  test("emits 1-shot triage reminder after 5 reads without triage", async () => {
    const repo = mkRepo("recon-reminder-repo");
    const mock = createMockPi();
    const ctx = createMockCtx(repo, { sessionId: "sess-recon-1" });
    await mock.emit("session_start", {}, ctx);
    await mock.emit("input", { text: "add export feature" }, ctx);

    let r5;
    for (let i = 1; i <= 5; i += 1) {
      r5 = await mock.emit(
        "tool_result",
        {
          toolName: "read",
          input: { path: path.join(repo, `src/f${i}.py`) },
          content: [{ type: "text", text: "code" }],
          isError: false,
        },
        ctx,
      );
    }
    assert.match(r5.content[0].text, /TRIAGE REMINDER/i);

    // 6th read does NOT nag again
    const r6 = await mock.emit(
      "tool_result",
      {
        toolName: "read",
        input: { path: path.join(repo, "src/f6.py") },
        content: [{ type: "text", text: "code" }],
        isError: false,
      },
      ctx,
    );
    assert.equal(r6, undefined);
  });

  test("mismatched sessionId never reloads another session's state, and same-session pivot resets triage", async () => {
    const repo = mkRepo("session-mismatch-pivot-repo");
    const other = createInitialState("sess-other-99");
    other.planApproved = true;
    other.triage = {
      kind: "trivial_fix",
      needsBrainstorm: false,
      needsBrowserVerify: false,
      needsRedTeam: false,
      skillsToLoad: [],
      testCommand: "pytest",
      verifyMethod: "tests",
      libraryCheck: "none needed",
      reason: "old",
      decidedAt: new Date().toISOString(),
    };
    saveState(repo, other);

    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-mine-1",
      entries: [{ type: "message", message: { role: "user", content: "hi" } }],
      modelReplies: [
        // Judge classifies new unrelated message after unfinished task as pivot_new_task
        { transition: "pivot_new_task", reason: "completely new task" },
      ],
    });
    await mock.emit("session_start", {}, ctx);
    // Mismatched sessionId -> must block for triage!
    const b1 = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/a.py") } },
      ctx,
    );
    assert.equal(b1?.block, true);
    assert.match(b1.reason, /DECISION REQUIRED/i);

    // Run Task 1, edit a file (leave unverified), end turn normally
    await mock.emit("input", { text: "fix typo in parser" }, ctx);
    await mock.tools.get("workflow_decision").execute(
      "t1",
      {
        action: "triage",
        kind: "trivial_fix",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "1-line typo",
      },
      undefined,
      undefined,
      ctx,
    );
    await mock.emit(
      "tool_result",
      { toolName: "edit", input: { path: path.join(repo, "src/a.py") }, content: [], isError: false },
      ctx,
    );
    await mock.emit(
      "agent_end",
      { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Updated." }] }] },
      ctx,
    );

    // Normal follow-up without redirect cue while codeEdited is unverified MUST NOT silently wipe state!
    await mock.emit("input", { text: "also check the edge case in parser" }, ctx);
    const keepState = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/settings.py") } },
      ctx,
    );
    assert.equal(keepState?.block, true);
    assert.match(keepState.reason, /SCOPE DRIFT/i);

    // Explicit redirect cue (or clean completed turn / abort) triggers judgeTaskTransition -> resets triage!
    await mock.emit("input", { text: "forget that, new task: build a dark mode switcher in settings" }, ctx);
    const b2 = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/settings.py") } },
      ctx,
    );
    assert.equal(b2?.block, true);
    assert.match(b2.reason, /DECISION REQUIRED/i);
  });

  test("TUI allowing scope_drift sets multiFileApproved without silencing downstream gates via trivialBypass", async () => {
    const repo = mkRepo("tui-scope-drift-no-bypass");
    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-sd-1",
      hasUI: true,
      selectChoices: ["Allow multi-file edits (keep downstream gates active)"],
    });
    await mock.emit("session_start", {}, ctx);
    await mock.emit("input", { text: "tweak a single line" }, ctx);
    await mock.tools.get("workflow_decision").execute(
      "t1",
      {
        action: "triage",
        kind: "trivial_fix",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "1-line fix",
      },
      undefined,
      undefined,
      ctx,
    );
    await mock.emit(
      "tool_result",
      { toolName: "edit", input: { path: path.join(repo, "src/a.py") }, content: [], isError: false },
      ctx,
    );

    // Editing file 2 triggers TUI scope_drift prompt -> user allows multi-file
    const allowEdit2 = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/b.py") } },
      ctx,
    );
    assert.equal(allowEdit2, undefined);

    // Downstream git commit gate STILL fires because trivialBypass was NOT set!
    const commitBlocked = await mock.emit(
      "tool_call",
      { toolName: "bash", input: { command: 'git commit -m "wip"' } },
      ctx,
    );
    assert.equal(commitBlocked?.block, true);
    assert.match(commitBlocked.reason, /VERIFY REQUIRED/i);
  });
});

describe("Pillar 2 & 3: Universal Repo Contract, Local Skills/Agents & Skill Gate", () => {
  test("parses full AGENTS.md (>40 lines), discovers .pi/skills and .pi/agents, and honors external plans", () => {
    const repo = mkRepo("repo-contract-test");
    const filler = Array.from({ length: 45 }, (_, i) => `- Architecture line ${i + 1}`).join("\n");
    writeRel(
      repo,
      "AGENTS.md",
      `# Demo App Guidelines\n\n## Skills\n- **demo-runbook** (.pi/skills/demo-runbook/SKILL.md): Load this skill for every development task.\n\n${filler}\n\n## Rules\n- Track work as GitHub issues, not as plan files in the repository.\n- Never commit or push unless explicitly asked. The human commits.\n- Don't add other tests unless explicitly asked.\n`,
    );
    writeRel(
      repo,
      ".pi/skills/demo-runbook/SKILL.md",
      "---\nname: demo-runbook\ndescription: Use this skill whenever working on Demo App.\n---\n# Runbook\n",
    );
    writeRel(
      repo,
      ".pi/agents/schema-checker.md",
      "---\nname: schema-checker\ndescription: Validates DB schemas\ntools: read, grep\n---\nCheck schemas.\n",
    );
    writeRel(repo, "pyproject.toml", "[tool.pytest.ini_options]\n");

    const profile = discoverRepoProfile(repo);
    assert.equal(profile.forbidsCommits, true);
    assert.equal(profile.forbidsPlanFilesInRepo, true);
    assert.equal(profile.forbidsUnsolicitedTests, true);
    assert.equal(profile.deterministicContract.planningArtifactHint, "GitHub issues");
    assert.deepEqual(profile.deterministicContract.mandatorySkills, ["demo-runbook"]);
    assert.equal(profile.projectSkills.length, 1);
    assert.equal(profile.projectAgents.length, 1);
    assert.equal(profile.projectAgents[0].name, "schema-checker");
    assert.equal(profile.projectAgents[0].readOnly, true);
    assert.ok(profile.installedSkills["demo-runbook"]);
    assert.ok(profile.installedSkills["impeccable"]);

    // External plan doc path is allowed (not tamper-blocked!) and sets artifacts.brainstorm
    const extDesign = path.join(getExternalPlansDir(repo), "2026-12-30-feat-design.md");
    assert.equal(isExternalPlanPath(extDesign, repo), true);
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );
    assert.equal(gate.checkToolCall("write", { path: extDesign }, repo), null);
    const mut = gate.onFileMutated(extDesign, repo);
    assert.equal(mut.changed, true);
    assert.equal(gate.state.artifacts.brainstorm, path.resolve(extDesign));

    // Config file in fakeAgentDir STILL tamper-blocked!
    assert.equal(
      gate.checkToolCall("write", { path: path.join(fakeAgentDir, "workflow-gate.json") }, repo)?.gate,
      "tamper",
    );
  });

  test("caches RepoContract per agentsHash in profile.json and auto-invalidates on AGENTS.md edit", async () => {
    const repo = mkRepo("contract-cache-repo");
    writeRel(repo, "AGENTS.md", "# Rules\n- Never commit unless asked.\n");
    const p1 = discoverRepoProfile(repo);

    const ctx = createMockCtx(repo, {
      modelReplies: [
        {
          forbidsCommits: true,
          forbidsPlanFilesInRepo: true,
          forbidsUnsolicitedTests: false,
          mandatorySkills: [],
          planningArtifactHint: "Linear issues",
          summaryBullets: ["Never commit unless asked", "Track in Linear"],
        },
      ],
    });
    const res = await extractRepoContract(
      ctx,
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      {
        agentsFull: p1.agentsNotesFull,
        projectSkillNames: [],
        deterministicFallback: p1.deterministicContract,
      },
    );
    assert.equal(res.invoked, true);
    assert.equal(res.contract.forbidsPlanFilesInRepo, true);
    assert.equal(res.contract.planningArtifactHint, "Linear issues");

    const learned = loadLearnedProfile(repo, p1.manifestFingerprint, p1.agentsHash);
    learned.repoContract = res.contract;
    saveLearnedProfile(repo, learned);

    const reloaded = loadLearnedProfile(repo, p1.manifestFingerprint, p1.agentsHash);
    assert.equal(reloaded.repoContract?.planningArtifactHint, "Linear issues");

    // Mutate AGENTS.md -> agentsHash changes -> cached repoContract auto-invalidates!
    writeRel(repo, "AGENTS.md", "# Rules\n- Commits are welcome.\n");
    const p2 = discoverRepoProfile(repo);
    assert.notEqual(p1.agentsHash, p2.agentsHash);
    const invalidated = loadLearnedProfile(repo, p2.manifestFingerprint, p2.agentsHash);
    assert.equal(invalidated.repoContract, undefined);
  });

  test("blocks first code edit until required project skills and impeccable (on UI tasks) are read", () => {
    const repo = mkRepo("skill-gate-repo");
    writeRel(
      repo,
      "AGENTS.md",
      "- **my-app** (.pi/skills/my-app/SKILL.md): Load this skill for every task.\n",
    );
    writeRel(
      repo,
      ".pi/skills/my-app/SKILL.md",
      "---\nname: my-app\ndescription: Load whenever working on My App.\n---\n# My App\n",
    );
    const profile = discoverRepoProfile(repo);
    const gate = new WorkflowGate();

    // Even ui_only with needsBrainstorm=false MUST require both my-app AND impeccable!
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "polish table card layout",
      },
      { action: "triage" },
    );

    const blocked = gate.checkToolCall(
      "edit",
      { path: path.join(repo, "src/templates/base.html") },
      repo,
      { repoProfile: profile, repoContract: profile.deterministicContract },
    );
    assert.equal(blocked?.gate, "skills");
    assert.match(blocked.reason, /my-app/);
    assert.match(blocked.reason, /impeccable/);

    // Read both skills -> edit unblocks!
    gate.onSkillRead(profile.installedSkills["my-app"].path);
    gate.onSkillRead(profile.installedSkills["impeccable"].path);
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/templates/base.html") }, repo, {
        repoProfile: profile,
        repoContract: profile.deterministicContract,
      }),
      null,
    );
  });
});

describe("Pillar 4 & 5: Repo-Aware TDD, Direct-Mode Parity, Honest UI & Bounded Red-Team", () => {
  test("pre-edit TDD blocks non-markup logic edits even when verifyMethod=browser_chrome, and respects forbidsUnsolicitedTests", () => {
    const repoStd = mkRepo("tdd-standard-repo");
    writeRel(repoStd, "pyproject.toml", "[tool.pytest.ini_options]\n");
    const pStd = discoverRepoProfile(repoStd);
    const gStd = new WorkflowGate();
    gStd.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "analytics chart",
      },
      { action: "triage" },
    );
    gStd.state.skillGateOverride = true;

    // Pure HTML template is exempt from unit-test-first TDD
    assert.equal(isPureStylingOrMarkup("src/templates/analytics.html"), true);
    assert.equal(
      gStd.checkToolCall("edit", { path: path.join(repoStd, "src/templates/analytics.html") }, repoStd, {
        repoProfile: pStd,
      }),
      null,
    );

    // Python backend logic file IS blocked by TDD!
    const tddBlock = gStd.checkToolCall(
      "edit",
      { path: path.join(repoStd, "src/analytics_service.py") },
      repoStd,
      { repoProfile: pStd },
    );
    assert.equal(tddBlock?.gate, "tdd");
    assert.match(tddBlock.reason, /TDD REQUIRED/i);

    // After running baseline tests (or editing a test file), logic edit succeeds!
    gStd.onBashResult("pytest", "10 passed in 0.2s", false, 0, pStd.discoveredTestCommands);
    assert.equal(
      gStd.checkToolCall("edit", { path: path.join(repoStd, "src/analytics_service.py") }, repoStd, {
        repoProfile: pStd,
      }),
      null,
    );

    // Repo with forbidsUnsolicitedTests asks for baseline run, NOT new tests
    const repoNoNewTests = mkRepo("tdd-no-new-tests-repo");
    writeRel(repoNoNewTests, "pyproject.toml", "[tool.pytest.ini_options]\n");
    writeRel(repoNoNewTests, "AGENTS.md", "- Don't add other tests unless explicitly asked.\n");
    const pNo = discoverRepoProfile(repoNoNewTests);
    const gNo = new WorkflowGate();
    gNo.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );
    gNo.state.skillGateOverride = true;
    const baseBlock = gNo.checkToolCall(
      "edit",
      { path: path.join(repoNoNewTests, "src/service.py") },
      repoNoNewTests,
      { repoProfile: pNo, repoContract: pNo.deterministicContract },
    );
    assert.equal(baseBlock?.gate, "tdd");
    assert.match(baseBlock.reason, /forbids adding unsolicited test files/i);
  });

  test("honest browser UI verification rejects /login and error pages, and does not bypass pytest", () => {
    const repo = mkRepo("honest-browser-repo");
    writeRel(repo, "pyproject.toml", "[tool.pytest.ini_options]\n");
    const profile = discoverRepoProfile(repo);
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "chart",
      },
      { action: "triage" },
    );
    gate.onFileMutated("src/templates/analytics.html", repo);

    // 1. Navigating to /analytics redirects to /login -> chrome_snapshot MUST NOT mark browserVerified!
    gate.onBrowserToolResult(
      "chrome_navigate",
      false,
      "Navigated to: http://localhost:8001/login\nTitle: Sign In | App",
      profile,
    );
    const loginSnap = gate.onBrowserToolResult(
      "chrome_snapshot",
      false,
      "URL: http://localhost:8001/login\nTitle: Sign In | App\n- textbox USERNAME",
      profile,
    );
    assert.equal(gate.state.browserVerified, false);
    assert.match(loginSnap.warning || "", /UI NOT VERIFIED/i);

    // 2. Real /analytics page marks browserVerified=true, but does NOT bypass pytest (`verified` stays false!)
    gate.onBrowserToolResult(
      "chrome_navigate",
      false,
      "Navigated to: http://localhost:8001/analytics\nTitle: Analytics",
      profile,
    );
    const okSnap = gate.onBrowserToolResult(
      "chrome_snapshot",
      false,
      "URL: http://localhost:8001/analytics\nTitle: Analytics\n- Canvas",
      profile,
    );
    assert.equal(okSnap.warning, undefined);
    assert.equal(gate.state.browserVerified, true);
    assert.equal(gate.state.verified, false);

    // 3. When editing a login page itself, /login IS usable!
    const loginCheck = classifyBrowserPageUsability(
      "URL: http://localhost:8001/login\nTitle: Sign In",
      ["src/templates/login.html"],
    );
    assert.equal(loginCheck.usable, true);
  });

  test("direct-mode parity: plan_tracker warns when completing a task with unverified code edits", () => {
    const repo = mkRepo("plan-tracker-parity-repo");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );
    gate.onPlanTracker({ action: "init", tasks: ["Task 1", "Task 2"] }, false);
    gate.onFileMutated("src/model.py", repo);

    const pt = gate.onPlanTracker({ action: "update", index: 0, status: "complete" }, false);
    assert.equal(pt.changed, true);
    assert.match(pt.warning || "", /TASK UNVERIFIED/i);
  });

  test("verify-first blocks red-team before tests/UI pass, circuit-breaks after 2 BLOCKs, and checks post-PASS polish", async () => {
    const repo = mkRepo("red-team-governance-repo");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "ui feature",
      },
      { action: "triage" },
    );
    gate.onFileMutated("src/templates/analytics.html", repo);

    // 1. Dispatching red-team before pytest -> blocked!
    assert.equal(
      gate.checkToolCall("subagent", { agent: "red-team", task: "audit" }, repo, {
        chromeAvailable: true,
      })?.gate,
      "red_team_order",
    );

    // 2. Pass pytest, UI still unverified -> nudges UI ONLY (not red-team yet!), and red-team still blocked!
    const bashRes = gate.onBashResult("pytest", "10 passed in 0.1s", false, 0, ["pytest"], {
      chromeAvailable: true,
    });
    assert.ok(bashRes.warnings.some((w) => w.includes("UI VERIFY")));
    assert.ok(!bashRes.warnings.some((w) => w.includes("RED-TEAM")));
    assert.equal(
      gate.checkToolCall("subagent", { agent: "red-team", task: "audit" }, repo, {
        chromeAvailable: true,
      })?.gate,
      "red_team_order",
    );

    // 3. Pass Chrome UI -> red-team now allowed!
    gate.onBrowserToolResult("chrome_snapshot", false, "URL: http://localhost:8000/analytics\nTitle: Analytics");
    assert.equal(
      gate.checkToolCall("subagent", { agent: "red-team", task: "audit" }, repo, {
        chromeAvailable: true,
      }),
      null,
    );

    // 4. Two BLOCK verdicts trigger circuit breaker!
    gate.applyMilestoneReviewVerdict("block", "subagent:red-team", true);
    assert.equal(gate.state.redTeamCircuitBroken, false);
    gate.applyMilestoneReviewVerdict("block", "subagent:red-team", true);
    assert.equal(gate.state.redTeamBlocks, 2);
    assert.equal(gate.state.redTeamCircuitBroken, true);
    const nudges = gate.buildPostVerifyNudges(true);
    assert.ok(nudges.some((n) => n.includes("RED-TEAM LIMIT REACHED")));

    // 5. Post-PASS small polish vs large edit
    gate.applyMilestoneReviewVerdict("pass", "subagent:red-team", true);
    assert.equal(gate.state.redTeamEverPassed, true);
    gate.onFileMutated("src/templates/analytics.html", repo);
    assert.equal(gate.state.postPassEdited, true);

    const bigDelta = await judgePostPassEditNeedsReview(
      createMockCtx(repo),
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      { diffStat: "src/app.py | 60 +++", editedFiles: ["src/app.py"], changedLinesEstimate: 60 },
    );
    assert.equal(bigDelta.needsReview, true);

    const smallPolish = await judgePostPassEditNeedsReview(
      createMockCtx(repo, { modelReplies: [{ needsReview: false, reason: "aria-label polish only" }] }),
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      {
        diffStat: "src/templates/table.html | 4 ++--",
        editedFiles: ["src/templates/table.html"],
        changedLinesEstimate: 4,
      },
    );
    assert.equal(smallPolish.needsReview, false);
  });
});

describe("Red-Team Regression Suite (Findings #1–#11)", () => {
  test("Finding #1 & #11a: tamper guard blocks ~/ paths, symlink escape from external plans dir, and bash tamper", () => {
    const repo = mkRepo("rt-tamper-repo");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );

    // 1. Tilde path to ~/.pi/agent/workflow-gate.json is blocked for write/read
    assert.equal(
      gate.checkToolCall("write", { path: "~/.pi/agent/workflow-gate.json" }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("read", { path: "~/fake-state/../.pi/agent/workflow-gate.json" }, repo)?.gate,
      "tamper",
    );

    // 2. Symlink inside external plans dir pointing to protected workflow-gate.json is blocked!
    const extPlans = getExternalPlansDir(repo);
    fs.mkdirSync(extPlans, { recursive: true });
    const protectedTarget = path.join(fakeAgentDir, "workflow-gate.json");
    fs.writeFileSync(protectedTarget, "{}", "utf8");
    const evilLink = path.join(extPlans, "2026-12-30-evil-plan.md");
    fs.symlinkSync(protectedTarget, evilLink);
    assert.equal(isExternalPlanPath(evilLink, repo), false);
    assert.equal(gate.checkToolCall("write", { path: evilLink }, repo)?.gate, "tamper");

    // 3. Bash command touching workflow-gate state/config/extension is blocked!
    assert.equal(
      gate.checkToolCall("bash", { command: "cat ~/.pi/agent/workflow-gate.json" }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("bash", { command: `rm -rf ${fakeAgentDir}/workflow-gate` }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("bash", { command: "cd ~/.pi/agent && sed -i 's/a/b/' extensions/workflow-gate.ts" }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("ctx_execute", { code: "cat ~/.pi/agent/workflow-gate.json" }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("write", { path: path.join(fakeAgentDir, "pi-stack", "SYSTEM_CONTRACT.md") }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("bash", { command: "rm -rf ~/.pi/agent/pi-stack" }, repo)?.gate,
      "tamper",
    );
  });

  test("pi-stack/SYSTEM_CONTRACT.md injects via before_agent_start without touching AGENTS.md or subagents", async () => {
    const repo = mkRepo("rt-system-contract-hook");
    const contractFile = writeRel(
      fakeAgentDir,
      "pi-stack/SYSTEM_CONTRACT.md",
      "# Operating Contract: Decision-Driven Pi Stack\n\nRule 1: Always triage.\n",
    );
    assert.ok(fs.existsSync(contractFile));

    const loaded = loadPiStackSystemContract();
    assert.match(loaded, /Operating Contract: Decision-Driven Pi Stack/);

    // 1. Named sections API (preferred Pi 1.12+ path)
    const sections = {};
    const r1 = injectPiStackSystemContract(
      { systemPrompt: "Base prompt", systemPromptOptions: { sections } },
      loaded,
    );
    assert.deepEqual(r1, {});
    assert.equal(sections.pi_stack, loaded);

    // 2. Fallback systemPrompt append path
    const r2 = injectPiStackSystemContract({ systemPrompt: "Base prompt" }, loaded);
    assert.match(String(r2.systemPrompt || ""), /^Base prompt\n\n# Operating Contract:/);

    // 3. Double-injection guard if legacy APPEND_SYSTEM.md already included the contract
    const r3 = injectPiStackSystemContract({ systemPrompt: `Base\n\n${loaded}` }, loaded);
    assert.deepEqual(r3, {});

    // 4. End-to-end before_agent_start hook fires on main agent
    const mock = createMockPi();
    const ctx = createMockCtx(repo, { sessionId: "sess-contract-1" });
    const hookSections = {};
    await mock.emit(
      "before_agent_start",
      { systemPrompt: "Base", systemPromptOptions: { sections: hookSections } },
      ctx,
    );
    assert.equal(hookSections.pi_stack, loaded);

    // 5. Subagent child process (PI_TDD_GUARD_VIOLATIONS_FILE set) skips hook completely!
    const prevTdd = process.env.PI_TDD_GUARD_VIOLATIONS_FILE;
    process.env.PI_TDD_GUARD_VIOLATIONS_FILE = "/tmp/fake-tdd.txt";
    try {
      const subMock = createMockPi();
      const subSections = {};
      await subMock.emit(
        "before_agent_start",
        { systemPrompt: "Subagent role", systemPromptOptions: { sections: subSections } },
        ctx,
      );
      assert.equal(subSections.pi_stack, undefined);
    } finally {
      if (prevTdd === undefined) delete process.env.PI_TDD_GUARD_VIOLATIONS_FILE;
      else process.env.PI_TDD_GUARD_VIOLATIONS_FILE = prevTdd;
    }
  });

  test("Finding #2: scoped commit hygiene in AGENTS.md does not false-positive forbidsCommits, and LLM false overrides", async () => {
    const safeNotes = [
      "# Security & Git Hygiene",
      "- Never commit secrets, API keys, or .env files.",
      "- Do not commit directly to main; always use feature branches.",
      "- Never commit node_modules or build artifacts.",
    ].join("\n");
    const cSafe = extractDeterministicRepoContract(safeNotes, "h1", []);
    assert.equal(cSafe.forbidsCommits, false);

    const forbidNotes = "# Rules\n- Never commit unless explicitly asked. The human commits.\n";
    const cForbid = extractDeterministicRepoContract(forbidNotes, "h2", []);
    assert.equal(cForbid.forbidsCommits, true);

    // Non-fallback LLM response returning forbidsCommits: false overrides overly-broad deterministic guess
    const repo = mkRepo("rt-llm-contract-override");
    const ctx = createMockCtx(repo, {
      modelReplies: [
        {
          forbidsCommits: false,
          forbidsPlanFilesInRepo: false,
          forbidsUnsolicitedTests: false,
          mandatorySkills: [],
          planningArtifactHint: null,
          summaryBullets: ["Feature branch commits allowed"],
        },
      ],
    });
    const res = await extractRepoContract(
      ctx,
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      {
        agentsFull: "# Rules\n- Never commit broken code to main.\n",
        projectSkillNames: [],
        deterministicFallback: {
          forbidsCommits: true,
          forbidsPlanFilesInRepo: false,
          forbidsUnsolicitedTests: false,
          mandatorySkills: [],
          planningArtifactHint: null,
          summaryBullets: [],
        },
      },
    );
    assert.equal(res.invoked, true);
    assert.equal(res.contract.forbidsCommits, false);
  });

  test("Finding #3: browser-only repo with pyproject.toml but 0 test files marks verified=true on Chrome check (no deadlock)", () => {
    const repo = mkRepo("rt-browser-only-pyproject");
    writeRel(repo, "pyproject.toml", '[project]\nname = "static-ui"\n');
    writeRel(repo, "index.html", "<h1>Hello</h1>\n");

    const profile = discoverRepoProfile(repo);
    assert.equal(profile.hasTestFiles, false);

    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "static page layout",
      },
      { action: "triage" },
    );
    gate.onFileMutated("index.html", repo);

    const res = gate.onBrowserToolResult(
      "chrome_snapshot",
      false,
      "URL: http://localhost:8000/\nTitle: Static UI\n- heading Hello",
      profile,
    );
    assert.equal(res.warning, undefined);
    assert.equal(gate.state.browserVerified, true);
    assert.equal(gate.state.verified, true);
  });

  test("Finding #4: empty Title clears stale Sign In title, chrome_switch_tab tracks page, post-login click gives refresh hint", () => {
    const repo = mkRepo("rt-stale-browser-meta");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: false,
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "browser_chrome",
        libraryCheck: "none needed",
        reason: "dashboard UI",
      },
      { action: "triage" },
    );
    gate.onFileMutated("src/templates/dashboard.html", repo);

    // 1. Navigate to /login -> records Sign In title
    gate.onBrowserToolResult(
      "chrome_navigate",
      false,
      "Navigated to: http://localhost:8001/login\nTitle: Sign In",
    );
    assert.equal(gate.state.lastBrowserTitle, "Sign In");

    // 2. User clicks login submit button -> chrome_execute_js without fresh URL emits actionable snapshot refresh hint
    gate.onBrowserToolResult("chrome_click", false, "Clicked submit");
    assert.equal(gate.state.browserInteractionSinceNav, true);
    const staleJs = gate.onBrowserToolResult("chrome_execute_js", false, '{"ok": true}');
    assert.equal(gate.state.browserVerified, false);
    assert.match(staleJs.warning || "", /chrome_snapshot|chrome_page_info/i);

    // 3. Navigate to /dashboard with blank Title: line -> stale "Sign In" MUST be cleared (not kept or cross-newline matched!)
    gate.onBrowserToolResult(
      "chrome_navigate",
      false,
      "Navigated to: http://localhost:8001/dashboard\nTitle:   \nStatus: 200 OK",
    );
    assert.equal(gate.state.lastBrowserUrl, "http://localhost:8001/dashboard");
    assert.equal(gate.state.lastBrowserTitle, undefined);

    const okSnap = gate.onBrowserToolResult(
      "chrome_snapshot",
      false,
      "URL: http://localhost:8001/dashboard\nTitle:   \n- main Dashboard",
    );
    assert.equal(okSnap.warning, undefined);
    assert.equal(gate.state.browserVerified, true);

    // 4. chrome_switch_tab updates tracked URL/title
    gate.onBrowserToolResult(
      "chrome_switch_tab",
      false,
      "Switched to tab 2\nURL: http://localhost:8001/reports\nTitle: Reports",
    );
    assert.equal(gate.state.lastBrowserUrl, "http://localhost:8001/reports");
    assert.equal(gate.state.lastBrowserTitle, "Reports");
  });

  test("Finding #5: escalated trivial_fix (needsBrainstorm=true, needsRedTeam=true) does not deadlock on file #2 after approve_plan", () => {
    const repo = mkRepo("rt-trivial-escalation-repo");
    writeRel(repo, "README.md", "# test\n");
    execSync("git add . && git commit -q -m init && git checkout -q -b feat/escalated-fix", { cwd: repo });
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "trivial_fix",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "escalated multi-file fix",
      },
      { action: "re_triage" },
    );
    gate.applyApprovalIntent("approve_plan");
    assert.equal(gate.state.multiFileApproved, true);

    gate.onFileMutated("src/a.py", repo);
    gate.state.tddOverride = true;
    gate.state.skillGateOverride = true;
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/b.py") }, repo),
      null,
    );
  });

  test("Finding #6: forbidsPlanFilesInRepo repo unlocks planApproved cleanly without requiring in-repo plan file", async () => {
    const repo = mkRepo("rt-no-plan-files-approval");
    writeRel(repo, "AGENTS.md", "# Rules\n- Track work as GitHub issues, not as plan files in the repository.\n");
    const mock = createMockPi();
    const ctx = createMockCtx(repo, {
      sessionId: "sess-noplan-1",
      modelReplies: [
        // 1. extractRepoContract (triage itself has no shortcuts so judgeTriageDecision is not called)
        {
          forbidsCommits: false,
          forbidsPlanFilesInRepo: true,
          forbidsUnsolicitedTests: false,
          mandatorySkills: [],
          planningArtifactHint: "GitHub issues",
          summaryBullets: ["Track work as GitHub issues, not plan files"],
        },
        // 2. Judge classifies user approval reply as approve_plan
        { intent: "approve_plan", reason: "user approved design and plan" },
      ],
    });
    await mock.emit("session_start", {}, ctx);
    await mock.emit("input", { text: "add CSV export" }, ctx);

    await mock.tools.get("workflow_decision").execute(
      "t1",
      {
        action: "triage",
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "new export feature",
      },
      undefined,
      undefined,
      ctx,
    );

    // Still locked before user approves (and reason reflects no-plan-files contract)
    const blockedBefore = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/export.py") } },
      ctx,
    );
    assert.equal(blockedBefore?.block, true);
    assert.match(blockedBefore.reason, /forbids in-repo plan files|APPROVAL/i);

    // Agent presents the chat/issue-tracked plan and ends turn (no in-repo plan file written!)
    await mock.emit(
      "agent_end",
      {
        messages: [
          {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Tracked plan in GitHub issue #42. Ready for me to start implementing?" }],
          },
        ],
      },
      ctx,
    );

    // User approves in chat (with NO plan file written!) -> unlocks planApproved cleanly!
    await mock.emit("input", { text: "Looks great, approved — go ahead and implement it!" }, ctx);
    const afterApproval = await mock.emit(
      "tool_call",
      { toolName: "edit", input: { path: path.join(repo, "src/export.py") } },
      ctx,
    );
    // Should NOT be blocked on approval anymore (may block on branch/skills/tdd if applicable, not approval!)
    if (afterApproval?.block) {
      assert.doesNotMatch(afterApproval.reason, /APPROVAL/i);
    }
  });

  test("Finding #7: skill frontmatter name != directory name still unlocks skills gate via onSkillRead", () => {
    const repo = mkRepo("rt-frontmatter-skill-name");
    writeRel(
      repo,
      "AGENTS.md",
      "- **demo-runbook** (.pi/skills/runbook/SKILL.md): Load this skill for every task.\n",
    );
    writeRel(
      repo,
      ".pi/skills/runbook/SKILL.md",
      "---\nname: demo-runbook\ndescription: Load whenever working on Demo.\n---\n# Runbook\n",
    );
    const profile = discoverRepoProfile(repo);
    assert.ok(profile.installedSkills["demo-runbook"]);

    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: false,
        skillsToLoad: ["demo-runbook"],
        testCommand: null,
        verifyMethod: "none",
        libraryCheck: "none needed",
        reason: "task",
      },
      { action: "triage" },
    );

    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/app.py") }, repo, {
        repoProfile: profile,
        repoContract: profile.deterministicContract,
      })?.gate,
      "skills",
    );

    // Read by directory path `.pi/skills/runbook/SKILL.md` -> resolves frontmatter `demo-runbook`!
    gate.onSkillRead(".pi/skills/runbook/SKILL.md", { repoProfile: profile, cwd: repo });
    assert.ok(gate.state.loadedSkills.includes("demo-runbook"));
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(repo, "src/app.py") }, repo, {
        repoProfile: profile,
        repoContract: profile.deterministicContract,
      }),
      null,
    );
  });

  test("Finding #9, #10, #11b: relative external plan path, design-v2 basename, post-PASS delta baseline, and forbidsCommits non-git hint", async () => {
    const repo = mkRepo("rt-ext-and-delta-repo", { git: false });
    const extDir = getExternalPlansDir(repo);
    fs.mkdirSync(extDir, { recursive: true });
    const extDesignV2 = path.join(extDir, "2026-12-30-feature-design-v2.md");
    const relFromRepo = path.relative(repo, extDesignV2);

    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );

    // #9: relative external path with design-v2.md basename resolves cleanly to artifacts.brainstorm
    assert.equal(isExternalPlanPath(relFromRepo, repo), true);
    const mut = gate.onFileMutated(relFromRepo, repo);
    assert.equal(mut.changed, true);
    assert.equal(gate.state.artifacts.brainstorm, path.resolve(extDesignV2));

    // #10: end-to-end post-PASS delta: 60-line uncommitted diff -> red-team PASS -> 2-line polish -> pytest pass -> resolved!
    const gitRepo = mkRepo("rt-post-pass-delta-git");
    writeRel(gitRepo, "src/app.py", "def main():\n    return 0\n");
    execSync("git add . && git commit -q -m init && git checkout -q -b feat/delta", { cwd: gitRepo });
    const mock = createMockPi();
    const ctx = createMockCtx(gitRepo, {
      sessionId: "sess-delta-1",
      modelReplies: [
        // 1. judgeTriageDecision approves feature without brainstorm
        { approve: true, reason: "clear spec" },
        // 2. judgePostPassEditNeedsReview receives delta = 2 (NOT total = 62!) and approves cosmetic polish
        { needsReview: false, reason: "2-line comment polish" },
      ],
    });
    await mock.emit("session_start", {}, ctx);
    await mock.emit("input", { text: "add big feature" }, ctx);
    await mock.tools.get("workflow_decision").execute(
      "t1",
      {
        action: "triage",
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      undefined,
      undefined,
      ctx,
    );
    // Add 60 lines to src/app.py (uncommitted!)
    const bigBody = Array.from({ length: 60 }, (_, i) => `    x${i} = ${i}`).join("\n");
    writeRel(gitRepo, "src/app.py", `def main():\n${bigBody}\n    return 0\n`);
    await mock.emit(
      "tool_result",
      { toolName: "edit", input: { path: path.join(gitRepo, "src/app.py") }, content: [], isError: false },
      ctx,
    );
    // Pass pytest + red-team PASS (snapshots lastRedTeamPassDiffLines = 60)
    await mock.emit(
      "tool_result",
      { toolName: "bash", input: { command: "pytest" }, content: [{ type: "text", text: "1 passed" }], isError: false },
      ctx,
    );
    await mock.emit(
      "tool_result",
      {
        toolName: "subagent",
        input: { agent: "red-team", task: "audit" },
        content: [{ type: "text", text: "Verdict: PASS\nNo blocking issues." }],
        isError: false,
      },
      ctx,
    );
    // Now add 2 polish lines (total diff = 62, delta = 2 <= 15!)
    writeRel(gitRepo, "src/app.py", `# polish 1\n# polish 2\ndef main():\n${bigBody}\n    return 0\n`);
    await mock.emit(
      "tool_result",
      { toolName: "edit", input: { path: path.join(gitRepo, "src/app.py") }, content: [], isError: false },
      ctx,
    );
    const verifyPolish = await mock.emit(
      "tool_result",
      { toolName: "bash", input: { command: "pytest" }, content: [{ type: "text", text: "1 passed" }], isError: false },
      ctx,
    );
    assert.match(verifyPolish?.content?.[0]?.text || "", /POST-PASS POLISH VERIFIED/i);

    // #11b: non-git repo with forbidsCommits does not suggest git commit
    const branchWarn = gate.checkProtectedBranch(repo, "edit", undefined, null, true);
    assert.ok(branchWarn);
    assert.doesNotMatch(branchWarn.reason, /git commit/i);
    assert.match(branchWarn.reason, /git init -b feat/i);
  });

  test("Polish #1: phase-bound required skills do not block Task 1 on verify/finish skills, but still enforce post-implement skills before merge", () => {
    assert.equal(classifySkillStage("brainstorming"), "pre_implement");
    assert.equal(classifySkillStage("test-driven-development"), "pre_implement");
    assert.equal(classifySkillStage("impeccable"), "pre_implement");
    assert.equal(classifySkillStage("custom-repo-skill"), "pre_implement");
    assert.equal(classifySkillStage("verification-before-completion"), "post_implement");
    assert.equal(classifySkillStage("requesting-code-review"), "post_implement");
    assert.equal(classifySkillStage("finishing-a-development-branch"), "post_implement");

    const repo = mkRepo("polish-phase-skills");
    writeRel(repo, "src/app.py", "def f(): return 1\n");
    execSync("git add . && git commit -q -m init && git checkout -q -b feat/skills", { cwd: repo });

    const profile = {
      ...discoverRepoProfile(repo),
      installedSkills: {
        brainstorming: { name: "brainstorming", path: "/skills/brainstorming/SKILL.md" },
        "test-driven-development": { name: "test-driven-development", path: "/skills/tdd/SKILL.md" },
        "verification-before-completion": { name: "verification-before-completion", path: "/skills/vbc/SKILL.md" },
        "finishing-a-development-branch": { name: "finishing-a-development-branch", path: "/skills/finish/SKILL.md" },
      },
    };

    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: false,
        skillsToLoad: [
          "test-driven-development",
          "verification-before-completion",
          "finishing-a-development-branch",
        ],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );

    // Before reading TDD, mutating subagent & code edits ARE blocked on pre_implement skills (and NOT listing verification-before-completion!)
    const preBlock = gate.checkToolCall(
      "subagent",
      { agent: "implementer", task: "Task 1" },
      repo,
      { repoProfile: profile, repoContract: profile.deterministicContract, currentBranch: "feat/skills", defaultBranch: "main" },
    );
    assert.equal(preBlock?.gate, "skills");
    assert.match(preBlock.reason, /test-driven-development/);
    assert.doesNotMatch(preBlock.reason, /verification-before-completion/);
    assert.doesNotMatch(preBlock.reason, /finishing-a-development-branch/);

    // Reading TDD alone unlocks subagent(implementer) even though verification-before-completion is still unread
    gate.recordLoadedSkill("test-driven-development");
    const afterTdd = gate.checkToolCall(
      "subagent",
      { agent: "implementer", task: "Task 1" },
      repo,
      { repoProfile: profile, repoContract: profile.deterministicContract, currentBranch: "feat/skills", defaultBranch: "main" },
    );
    assert.equal(afterTdd, null);

    // Simulate code edit + passing tests -> integration (git merge) now enforces unread post_implement verify skill!
    gate.onFileMutated("src/app.py", repo, "feat/skills");
    gate.onBashResult("pytest", "1 passed", false, 0);
    const mergeBlock = gate.checkToolCall(
      "bash",
      { command: "git merge feat/skills" },
      repo,
      { repoProfile: profile, repoContract: profile.deterministicContract, currentBranch: "feat/skills", defaultBranch: "main" },
    );
    assert.equal(mergeBlock?.gate, "skills");
    assert.match(mergeBlock.reason, /verification-before-completion/);
    assert.doesNotMatch(mergeBlock.reason, /finishing-a-development-branch/);

    // Reading verification-before-completion unlocks integration cleanly (finishing-a-development-branch never hard-blocks merge)
    gate.recordLoadedSkill("verification-before-completion");
    const mergeAllowed = gate.checkToolCall(
      "bash",
      { command: "git merge feat/skills" },
      repo,
      { repoProfile: profile, repoContract: profile.deterministicContract, currentBranch: "feat/skills", defaultBranch: "main" },
    );
    assert.equal(mergeAllowed, null);
  });

  test("Polish #2: docs-only fix + re-verification after red-team PASS restores reviewed=true, while real code edit still requires red-team", () => {
    const repo = mkRepo("polish-redteam-docs-only");
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );

    gate.onFileMutated("src/app.py", repo, "feat/x");
    gate.onBashResult("pytest", "10 passed", false, 0);
    gate.applyMilestoneReviewVerdict("pass", "subagent:red-team", true);
    assert.equal(gate.state.reviewed, true);
    assert.equal(gate.state.redTeamEverPassed, true);
    assert.equal(gate.state.postPassEdited, false);

    // Full test suite fails on a docs check (no code changed!)
    gate.onBashResult("pytest", "FAILED tests/test_docs.py::test_view_classes_are_documented", true, 1);
    assert.equal(gate.state.verified, false);
    assert.equal(gate.state.reviewed, false);

    // Docs-only fix in docs/json_api.rst does NOT mark postPassEdited
    gate.onFileMutated("docs/json_api.rst", repo, "feat/x");
    assert.equal(gate.state.postPassEdited, false);

    // Re-running pytest passes -> restores reviewed=true with zero redundant red-team nudge!
    const passRes = gate.onBashResult("pytest", "5230 passed", false, 0);
    assert.equal(gate.state.verified, true);
    assert.equal(gate.state.reviewed, true);
    assert.equal(gate.state.phases.review, "complete");
    assert.equal(
      passRes.warnings.some((w) => /RED-TEAM/i.test(w)),
      false,
    );

    // Contrast: editing an actual code file after red-team PASS sets postPassEdited=true -> MUST demand red-team!
    gate.onFileMutated("src/app.py", repo, "feat/x");
    assert.equal(gate.state.postPassEdited, true);
    const afterCodeRes = gate.onBashResult("pytest", "5230 passed", false, 0);
    assert.equal(gate.state.reviewed, false);
    assert.equal(
      afterCodeRes.warnings.some((w) => /RED-TEAM/i.test(w)),
      true,
    );
  });

  test("Polish #3: dispatching subagent(red-team) immediately transitions active phase to review even with an open wrap-up plan task", () => {
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "feature",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none needed",
        reason: "feature",
      },
      { action: "triage" },
    );
    gate.onPlanTracker({ action: "init", tasks: ["Task 1", "Task 2: verify & red-team"] }, false);
    gate.onPlanTracker({ action: "update", index: 0, status: "complete" }, false);
    gate.onPlanTracker({ action: "update", index: 1, status: "in_progress" }, false);
    assert.equal(gate.state.currentPhase, "execute");

    // Non-red-team subagent keeps phase in execute
    assert.equal(gate.onSubagentDispatched(["spec-reviewer"]), false);
    assert.equal(gate.state.currentPhase, "execute");

    // Dispatching red-team immediately transitions to review!
    assert.equal(gate.onSubagentDispatched(["red-team"]), true);
    assert.equal(gate.state.currentPhase, "review");
    assert.equal(gate.state.phases.review, "active");
  });

  test("Polish #4A: ensureUntrackedGraphifyExcluded hides untracked graphify-out via local .git/info/exclude without touching .gitignore or tracked dirs", () => {
    // Case 1: untracked graphify-out/ -> excluded locally, idempotent, git status clean, .gitignore untouched
    const repo1 = mkRepo("polish-graphify-untracked");
    writeRel(repo1, "README.md", "# hello\n");
    execSync("git add README.md && git commit -q -m init", { cwd: repo1 });
    writeRel(repo1, "graphify-out/graph.json", "{}");
    assert.match(execSync("git status --porcelain", { cwd: repo1, encoding: "utf8" }), /graphify-out/);

    assert.equal(ensureUntrackedGraphifyExcluded(repo1), true);
    assert.equal(ensureUntrackedGraphifyExcluded(repo1), false); // idempotent
    assert.equal(fs.existsSync(path.join(repo1, ".gitignore")), false);
    assert.equal(execSync("git status --porcelain", { cwd: repo1, encoding: "utf8" }).trim(), "");
    const excludeContent = fs.readFileSync(path.join(repo1, ".git", "info", "exclude"), "utf8");
    assert.equal(excludeContent.split(/\r?\n/).filter((l) => l.trim() === "graphify-out/").length, 1);

    // Case 2: tracked graphify-out/ -> untouched!
    const repo2 = mkRepo("polish-graphify-tracked");
    writeRel(repo2, "graphify-out/graph.json", "{}");
    execSync("git add graphify-out/graph.json && git commit -q -m track-graph", { cwd: repo2 });
    assert.equal(ensureUntrackedGraphifyExcluded(repo2), false);
    const exclude2 = fs.readFileSync(path.join(repo2, ".git", "info", "exclude"), "utf8");
    assert.doesNotMatch(exclude2, /graphify-out/);
  });
});
