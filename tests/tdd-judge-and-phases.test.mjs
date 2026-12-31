import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  extractSubagentExecutionTrace,
  hasCleanDeterministicRedGreen,
  hasPassingTestAfterLastProdEdit,
} from "../config/extensions/lib/tdd-trace.ts";
import {
  judgeExecutionStrategy,
  judgeTddAndTestCompletion,
} from "../config/extensions/lib/decision-judge.ts";
import workflowGateExtension, {
  WorkflowGate,
  buildPhaseBriefing,
  isCodeFile,
  isConfigFile,
  isPureStylingOrMarkup,
  isTestFile,
  summarizePlanFile,
  toRepoRelative,
} from "../config/extensions/workflow-gate.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

let tmpRoot = "";
let fakeAgentDir = "";
let prevAgentDir;

function mkRepo(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  execSync("git init -q -b feat/test-branch", { cwd: dir });
  execSync('git config user.email "test@example.com"', { cwd: dir });
  execSync('git config user.name "Test User"', { cwd: dir });
  return dir;
}

function writeRel(repo, rel, content) {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function createHarness(repoDir, opts = {}) {
  const handlers = new Map();
  const tools = new Map();
  const pi = {
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    getAllTools() {
      return opts.chromeTools ? [{ name: "chrome_navigate" }, { name: "chrome_snapshot" }] : [];
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
  };

  workflowGateExtension(pi);

  let judgeCalls = 0;
  const ctx = {
    cwd: repoDir,
    hasUI: false,
    sessionManager: {
      getSessionId: () => opts.sessionId || "sess-tdd-phase-test",
      getEntries: () => [],
    },
    ui: {
      setStatus() {},
      notify() {},
    },
    model: { provider: "mock", id: "mock-judge" },
    modelRegistry: {
      getAll: () => [{ provider: "mock", id: "mock-judge" }],
      getApiKey: () => "mock-key",
      complete: async (_model, req) => {
        judgeCalls += 1;
        const sys = String(req?.systemPrompt || "");
        const usr = String(req?.messages?.[0]?.content || "");
        const resp = opts.onJudge ? opts.onJudge(sys, usr, judgeCalls) : { approve: true, reason: "ok" };
        return {
          stopReason: "stop",
          content: [{ type: "text", text: JSON.stringify(resp) }],
        };
      },
    },
  };

  const emit = async (name, ev = {}) => {
    let last;
    for (const fn of handlers.get(name) || []) {
      const r = await fn(ev, ctx);
      if (r !== undefined) last = r;
    }
    return last;
  };

  return {
    pi,
    ctx,
    tools,
    emit,
    getJudgeCalls: () => judgeCalls,
  };
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-tdd-phases-"));
  fakeAgentDir = path.join(tmpRoot, "fake-agent-dir");
  fs.mkdirSync(path.join(fakeAgentDir, "pi-stack"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "pi-stack", "SYSTEM_CONTRACT.md"),
    path.join(fakeAgentDir, "pi-stack", "SYSTEM_CONTRACT.md"),
  );
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("Phase-Aware Injection, Review-Only Red-Team, Judge TDD, and Stack Hygiene", () => {
  test("SYSTEM_CONTRACT.md is static, phase-agnostic, and never advertises downstream actions upfront", () => {
    const contract = fs.readFileSync(path.join(REPO_ROOT, "config", "pi-stack", "SYSTEM_CONTRACT.md"), "utf8");
    assert.match(contract, /# Operating Contract: Decision-Driven Pi Stack/);
    assert.doesNotMatch(contract, /red-team/i);
    assert.doesNotMatch(contract, /finishing-a-development-branch/i);
    assert.doesNotMatch(contract, /plan_tracker/i);
    assert.doesNotMatch(contract, /graphify/i);
  });

  test("buildPhaseBriefing strictly scopes each phase and hides downstream phase actions until opened", () => {
    const repo = mkRepo("phase-briefings");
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
        libraryCheck: "none",
        reason: "new feature",
      },
      { action: "triage" },
    );

    const bs = buildPhaseBriefing("brainstorm", gate.state, { cwd: repo });
    assert.match(bs, /WORKFLOW PHASE \[BRAINSTORM\]/);
    assert.doesNotMatch(bs, /red-team|finishing-a-development-branch|plan_tracker|implementer/i);

    const pl = buildPhaseBriefing("plan", gate.state, { cwd: repo });
    assert.match(pl, /WORKFLOW PHASE \[PLAN\]/);
    assert.match(pl, /Concise Plan Override/i);
    assert.doesNotMatch(pl, /red-team|finishing-a-development-branch|plan_tracker/i);

    gate.state.executionMode = "subagent";
    const ex = buildPhaseBriefing("execute", gate.state, { cwd: repo, currentBranch: "feat/test-branch" });
    assert.match(ex, /WORKFLOW PHASE \[EXECUTE \(subagent mode\)\]/);
    assert.match(ex, /lightweight `spec-reviewer` ONLY/i);
    assert.doesNotMatch(ex, /red-team|finishing-a-development-branch/i);

    const vf = buildPhaseBriefing("verify", gate.state, { cwd: repo });
    assert.match(vf, /WORKFLOW PHASE \[VERIFY\]/);
    assert.doesNotMatch(vf, /red-team|finishing-a-development-branch/i);

    const rv = buildPhaseBriefing("review", gate.state, { cwd: repo });
    assert.match(rv, /WORKFLOW PHASE \[REVIEW\]/);
    assert.match(rv, /red-team/);
    assert.doesNotMatch(rv, /finishing-a-development-branch/i);

    const fn = buildPhaseBriefing("finish", gate.state, { cwd: repo });
    assert.match(fn, /WORKFLOW PHASE \[FINISH\]/);
    assert.match(fn, /finishing-a-development-branch|merge/i);
  });

  test("before_agent_start delivers queued phase briefing via tail message without mutating systemPrompt", async () => {
    const repo = mkRepo("kv-cache-phase-msg");
    fs.writeFileSync(
      path.join(fakeAgentDir, "workflow-gate.json"),
      JSON.stringify({ criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 }),
      "utf8",
    );
    const h = createHarness(repo, {
      onJudge: () => ({ intent: "approve_design_only", executionMode: "unspecified", reason: "approved design" }),
    });
    await h.emit("session_start", {});

    // Turn 1: triage feature -> brainstorm
    const wd = h.tools.get("workflow_decision");
    const triageRes = await wd.execute(
      "tc1",
      {
        action: "triage",
        kind: "feature",
        needsBrainstorm: true,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none",
        reason: "new feature",
      },
      undefined,
      undefined,
      h.ctx,
    );
    const triageText = triageRes.content[0].text;
    assert.match(triageText, /WORKFLOW PHASE \[BRAINSTORM\]/);
    assert.doesNotMatch(triageText, /red-team|finishing-a-development-branch/i);

    // Save design doc, then user approves design in chat
    writeRel(repo, "docs/plans/2026-01-01-demo-design.md", "# Design\n");
    await h.emit("tool_result", {
      toolName: "write",
      input: { path: "docs/plans/2026-01-01-demo-design.md" },
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    await h.emit("input", { text: "design looks great, write the plan" });

    // Next before_agent_start keeps systemPrompt static AND returns 1-shot message for PLAN phase
    const sections = {};
    const r1 = await h.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: { sections } });
    assert.ok(sections.pi_stack.includes("# Operating Contract: Decision-Driven Pi Stack"));
    assert.equal(r1?.systemPrompt, undefined);
    assert.equal(r1?.message?.customType, "workflow-phase");
    assert.match(String(r1?.message?.content || ""), /WORKFLOW PHASE \[PLAN\]/);

    // Subsequent before_agent_start does NOT re-inject the consumed briefing and leaves sections identical!
    const sections2 = {};
    const r2 = await h.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: { sections: sections2 } });
    assert.equal(sections2.pi_stack, sections.pi_stack);
    assert.equal(r2?.message, undefined);
  });

  test("syncDerivedPhases does NOT mark verify complete while UI verification is still pending", () => {
    const gate = new WorkflowGate();
    gate.applyTriageDecision(
      {
        kind: "ui_only",
        needsBrainstorm: false,
        needsBrowserVerify: true,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none",
        reason: "ui feature",
      },
      { action: "triage" },
    );
    gate.state.codeEdited = true;
    gate.state.uiEdited = true;
    gate.onBashResult("pytest", "3 passed in 0.2s", false, 0, ["pytest"], { chromeAvailable: true });
    assert.equal(gate.state.verified, true);
    assert.equal(gate.state.browserVerified, false);
    assert.notEqual(gate.state.phases.verify, "complete");

    // Once Chrome verifies the rendered page, verify completes cleanly!
    const br = gate.onBrowserToolResult(
      "chrome_snapshot",
      false,
      "URL: http://127.0.0.1:8001/table\nTitle: Table View\n<div>ok</div>",
    );
    assert.equal(gate.state.browserVerified, true);
    assert.equal(br.verifyNowComplete, true);
    assert.equal(gate.state.phases.verify, "complete");
  });

  test("tdd-trace extracts clean Red-Green vs prod-first vs green-baseline from subagent messages", () => {
    const repo = mkRepo("tdd-trace-extract");
    const cbs = {
      toRepoRelative,
      isCodeFile,
      isTestFile,
      isPureStylingOrMarkup,
      isConfigFile,
      isTestCommand: (cmd) => /^pytest\b/.test(cmd.trim()),
      classifyTestResult: (_out, isErr, code) => (isErr || code !== 0 ? "fail" : "pass"),
      isExitCodeAuthoritative: () => true,
      sanitizeCommand: (cmd) => cmd.trim(),
    };

    const cleanResult = {
      agent: "implementer",
      task: "Implement CSV neutralization",
      messages: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "1", name: "edit", arguments: { path: "tests/test_csv.py" } }],
        },
        { role: "toolResult", toolCallId: "1", isError: false, content: [{ type: "text", text: "ok" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "2", name: "bash", arguments: { command: "pytest tests/test_csv.py" } }],
        },
        {
          role: "toolResult",
          toolCallId: "2",
          isError: true,
          details: { exitCode: 1 },
          content: [{ type: "text", text: "FAILED test_neutralize" }],
        },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "3", name: "edit", arguments: { path: "datasette/csv.py" } }],
        },
        { role: "toolResult", toolCallId: "3", isError: false, content: [{ type: "text", text: "ok" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "4", name: "bash", arguments: { command: "pytest tests/test_csv.py" } }],
        },
        {
          role: "toolResult",
          toolCallId: "4",
          isError: false,
          details: { exitCode: 0 },
          content: [{ type: "text", text: "1 passed in 0.12s" }],
        },
      ],
    };

    const clean = extractSubagentExecutionTrace(cleanResult, repo, cbs);
    assert.deepEqual(clean.prodFiles, ["datasette/csv.py"]);
    assert.deepEqual(clean.testFiles, ["tests/test_csv.py"]);
    assert.equal(clean.hasCleanRedGreenCycle, true);
    assert.equal(clean.hasPassingTestAfterLastProdEdit, true);

    // Prod-first without test run after
    const sloppyResult = {
      agent: "implementer",
      task: "Implement CSV neutralization",
      messages: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "1", name: "edit", arguments: { path: "datasette/csv.py" } }],
        },
        { role: "toolResult", toolCallId: "1", isError: false, content: [{ type: "text", text: "ok" }] },
      ],
    };
    const sloppy = extractSubagentExecutionTrace(sloppyResult, repo, cbs);
    assert.equal(sloppy.hasCleanRedGreenCycle, false);
    assert.equal(sloppy.hasPassingTestAfterLastProdEdit, false);
    assert.equal(hasCleanDeterministicRedGreen(sloppy.events), false);
    assert.equal(hasPassingTestAfterLastProdEdit(sloppy.events), false);
  });

  test("judgeTddAndTestCompletion honors shortcuts-only, always, off, warn, and block across Direct and Subagent modes", async () => {
    const repo = mkRepo("tdd-judge-e2e");
    writeRel(repo, "pyproject.toml", "[tool.pytest.ini_options]\n");
    writeRel(repo, "tests/test_app.py", "def test_ok(): assert True\n");
    writeRel(repo, "app.py", "def run(): return 1\n");

    // 1. Unit check: shortcuts-only fast-paths clean Red-Green with 0 LLM calls; always invokes Judge!
    let directJudgeCalls = 0;
    const mockCtx = {
      model: { provider: "mock", id: "m" },
      modelRegistry: {
        getAll: () => [{ provider: "mock", id: "m" }],
        getApiKey: () => "k",
        complete: async () => {
          directJudgeCalls += 1;
          return {
            stopReason: "stop",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  testCompleted: true,
                  tddFollowed: true,
                  severity: "pass",
                  reason: "confirmed",
                }),
              },
            ],
          };
        },
      },
    };
    const baseInput = {
      mode: "direct",
      taskDescription: "add feature",
      prodFiles: ["app.py"],
      testFiles: ["tests/test_app.py"],
      traceSummary: "1. EDIT_TEST tests/test_app.py\n2. BASH_TEST [FAIL exit=1] pytest\n3. EDIT_PROD app.py\n4. BASH_TEST [PASS exit=0] pytest",
      repoSummary: "python",
      triageKind: "feature",
      forbidsUnsolicitedTests: false,
      hasCleanRedGreenCycle: true,
      hasPassingTestAfterLastProdEdit: true,
    };

    const rFast = await judgeTddAndTestCompletion(
      mockCtx,
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      baseInput,
    );
    assert.equal(rFast.invoked, false);
    assert.equal(rFast.severity, "pass");
    assert.equal(directJudgeCalls, 0);

    const rAlways = await judgeTddAndTestCompletion(
      mockCtx,
      { criticMode: "always", criticModel: "active", criticTimeoutMs: 5000 },
      baseInput,
    );
    assert.equal(rAlways.invoked, true);
    assert.equal(rAlways.severity, "pass");
    assert.equal(directJudgeCalls, 1);

    const rOff = await judgeTddAndTestCompletion(
      mockCtx,
      { criticMode: "off", criticModel: "active", criticTimeoutMs: 5000 },
      { ...baseInput, hasCleanRedGreenCycle: false },
    );
    assert.equal(rOff.invoked, false);
    assert.equal(rOff.fallback, true);
    assert.equal(rOff.severity, "pass");

    // 2. End-to-end Subagent BLOCK -> blocks red-team & merge until resolved!
    fs.writeFileSync(
      path.join(fakeAgentDir, "workflow-gate.json"),
      JSON.stringify({ criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 }),
      "utf8",
    );
    let judgeMode = "block";
    const h = createHarness(repo, {
      onJudge: (sys) => {
        if (sys.includes("TDD & test-completion judge")) {
          if (judgeMode === "block") {
            return {
              testCompleted: false,
              tddFollowed: false,
              severity: "block",
              reason: "implementer edited app.py without adding/running any covering test",
              remediation: "Write a failing test in tests/test_app.py and run pytest.",
            };
          }
          return {
            testCompleted: true,
            tddFollowed: true,
            severity: "pass",
            reason: "covering tests added and passed",
          };
        }
        return { approve: true, reason: "ok" };
      },
    });
    await h.emit("session_start", {});

    // Triage bugfix (no brainstorm lock)
    await h.tools.get("workflow_decision").execute(
      "tc-triage",
      {
        action: "triage",
        kind: "bugfix",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        skillsToLoad: [],
        testCommand: "pytest",
        verifyMethod: "tests",
        libraryCheck: "none",
        reason: "fix app bug",
      },
      undefined,
      undefined,
      h.ctx,
    );

    // Dispatch implementer subagent -> tool_call snapshots repo
    await h.emit("tool_call", {
      toolName: "subagent",
      toolCallId: "sub-1",
      input: { agent: "implementer", task: "Fix run() in app.py", cwd: repo },
    });
    // Mutate app.py on disk without running tests
    writeRel(repo, "app.py", "def run(): return 2\n");
    const subRes = await h.emit("tool_result", {
      toolName: "subagent",
      toolCallId: "sub-1",
      input: { agent: "implementer", task: "Fix run() in app.py", cwd: repo },
      isError: false,
      content: [{ type: "text", text: "Done!" }],
      details: {
        results: [
          {
            agent: "implementer",
            task: "Fix run() in app.py",
            exitCode: 0,
            messages: [
              {
                role: "assistant",
                content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "app.py" } }],
              },
              { role: "toolResult", toolCallId: "e1", isError: false, content: [{ type: "text", text: "ok" }] },
            ],
          },
        ],
      },
    });
    assert.match(subRes.content[0].text, /IMPLEMENTER TEST\/TDD BLOCK/);

    // Red-team is BLOCKED while pendingTddRemediation is active!
    const rtBlocked = await h.emit("tool_call", {
      toolName: "subagent",
      toolCallId: "rt-1",
      input: { agent: "red-team", task: "audit", cwd: repo },
    });
    assert.equal(rtBlocked?.block, true);
    assert.match(String(rtBlocked?.reason || ""), /TDD\/TEST REMEDIATION REQUIRED/i);

    // Now resolve via passing pytest + judge pass -> remediation clears and review briefing unlocks!
    judgeMode = "pass";
    writeRel(repo, "tests/test_app.py", "from app import run\ndef test_run(): assert run() == 2\n");
    await h.emit("tool_result", {
      toolName: "edit",
      input: { path: "tests/test_app.py" },
      isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    const bashRes = await h.emit("tool_result", {
      toolName: "bash",
      input: { command: "pytest" },
      isError: false,
      details: { exitCode: 0 },
      content: [{ type: "text", text: "1 passed in 0.05s" }],
    });
    assert.match(bashRes.content[0].text, /WORKFLOW PHASE \[REVIEW\]/);

    // Red-team is now ALLOWED!
    const rtAllowed = await h.emit("tool_call", {
      toolName: "subagent",
      toolCallId: "rt-2",
      input: { agent: "red-team", task: "audit", cwd: repo },
    });
    assert.equal(rtAllowed, undefined);

    // Red-team returns PASS -> FINISH phase briefing injected!
    const rtRes = await h.emit("tool_result", {
      toolName: "subagent",
      toolCallId: "rt-2",
      input: { agent: "red-team", task: "audit", cwd: repo },
      isError: false,
      content: [{ type: "text", text: "All good.\nVerdict: PASS" }],
      details: { results: [{ agent: "red-team", exitCode: 0, messages: [] }] },
    });
    assert.match(rtRes.content[0].text, /WORKFLOW PHASE \[FINISH\]/);
  });

  test("summarizePlanFile detects overlapping files and judgeExecutionStrategy biases overlapping plans toward direct", async () => {
    const repo = mkRepo("plan-overlap");
    const planFile = writeRel(
      repo,
      "docs/plans/2026-01-01-overlap-plan.md",
      [
        "# Plan",
        "## Task 1: Helper",
        "- Modify: `src/views/table.py`",
        "- Test: `tests/test_table.py`",
        "## Task 2: Route",
        "- Modify: `src/views/table.py`",
        "- Test: `tests/test_table.py`",
        "## Task 3: Summary",
        "- Modify: `src/views/table.py`",
        "## Task 4: Export",
        "- Modify: `src/views/table.py`",
      ].join("\n"),
    );

    const parsed = summarizePlanFile(repo, planFile);
    assert.equal(parsed.taskCount, 4);
    assert.deepEqual(parsed.overlappingFiles, ["src/views/table.py", "tests/test_table.py"]);
    assert.equal(parsed.uniqueFileCount, 2);

    // Deterministic fallback recommends direct when 4 tasks edit overlapping files,
    // and subagent when 4 tasks touch disjoint files!
    const directStrat = await judgeExecutionStrategy(
      {},
      { criticMode: "off", criticModel: "active", criticTimeoutMs: 5000 },
      {
        planPath: planFile,
        planSummary: parsed.summary,
        taskCount: parsed.taskCount,
        overlappingFiles: parsed.overlappingFiles,
        uniqueFileCount: parsed.uniqueFileCount,
      },
    );
    assert.equal(directStrat.recommended, "direct");

    const subStrat = await judgeExecutionStrategy(
      {},
      { criticMode: "off", criticModel: "active", criticTimeoutMs: 5000 },
      {
        planPath: planFile,
        planSummary: parsed.summary,
        taskCount: 5,
        overlappingFiles: [],
        uniqueFileCount: 10,
      },
    );
    assert.equal(subStrat.recommended, "subagent");
  });

  test("bundled agents have ctx_search, SYSTEM_CONTRACT.md, zero Graphify refs, and Ponytail stays full", () => {
    const agentNames = ["implementer", "spec-reviewer", "code-reviewer", "red-team", "worker", "researcher"];
    for (const name of agentNames) {
      const txt = fs.readFileSync(path.join(REPO_ROOT, "config", "agents", `${name}.md`), "utf8");
      assert.match(txt, /^tools:.*\bctx_search\b/m, `${name}.md must allow ctx_search`);
      assert.match(txt, /SYSTEM_CONTRACT\.md/, `${name}.md must reference SYSTEM_CONTRACT.md`);
      assert.doesNotMatch(txt, /APPEND_SYSTEM\.md/, `${name}.md must not reference legacy APPEND_SYSTEM.md`);
      assert.doesNotMatch(txt, /graphify/i, `${name}.md must not reference graphify`);
    }
    const ponytail = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "config", "ponytail", "config.json"), "utf8"),
    );
    assert.equal(ponytail.defaultMode, "full");
  });
});
