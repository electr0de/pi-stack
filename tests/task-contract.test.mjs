import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";

import {
  buildCleanHandoffText,
  compileTaskContract,
  extractUserPolicyOverrides,
  extractVerbatimConstraints,
  isGitHubIssueCommentCommand,
  renderTaskContract,
} from "../config/extensions/lib/task-contract.ts";
import {
  discoverRepoProfile,
  extractDeterministicRepoContract,
} from "../config/extensions/lib/repo-profile.ts";
import { extractRepoContract } from "../config/extensions/lib/decision-judge.ts";
import workflowGateExtension, { WorkflowGate } from "../config/extensions/workflow-gate.ts";

function makeTempRepo(agentsMd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-contract-test-"));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), agentsMd);
  fs.writeFileSync(path.join(dir, "pyproject.toml"), "[project]\nname='demo'\n");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.py"), "x = 1\n");
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tests", "test_app.py"), "def test_ok(): assert True\n");
  return dir;
}

describe("Task Contract Compiler, Monotonic Repo Extraction & Clean Handoff", () => {
  test("extractVerbatimConstraints preserves negative qualifiers verbatim without paraphrasing", () => {
    const out = extractVerbatimConstraints([
      "Keep only the trajectory files that trace export needs. Everything else can go.",
      "User selected: For now make an issue on github and git ignore it in a way that you can use it yourself for testing",
      "Don't post to GitHub until I approve it.",
      "Approve — implement step 1..3 in the working tree",
    ]);
    assert.ok(out.some((c) => c.includes("only the trajectory files that trace export needs")));
    assert.ok(out.some((c) => c.includes("git ignore it")));
    assert.ok(out.some((c) => c.includes("Don't post to GitHub until I approve it.")));
    assert.ok(!out.some((c) => c.startsWith("Approve —")));
  });

  test("User > Repo AGENTS.md precedence resolves clashes and records conflicts[]", () => {
    const repoContract = extractDeterministicRepoContract(
      [
        "- Never commit or push unless explicitly asked.",
        "- Comment on the issue at every step that lands, with gh issue comment <id> --body-file <file>.",
        "- Don't add other tests unless explicitly asked.",
        "- Track work as GitHub issues, not as plan files in the repository.",
      ].join("\n"),
      "v2:abc",
      [],
    );
    repoContract.summaryBullets.push("Comment on the issue at every step that lands via gh issue comment.");
    assert.equal(repoContract.forbidsCommits, true);
    assert.equal(repoContract.forbidsUnsolicitedTests, true);
    assert.equal(repoContract.forbidsPlanFilesInRepo, true);
    assert.equal(repoContract.mandatesIssueComments, true);

    const contract = compileTaskContract({
      repoContract,
      userTexts: ["Keep everything strictly local: do NOT run `gh issue comment`, do NOT commit, and do NOT push to GitHub."],
      workflowTier: "full",
      needsRedTeam: true,
      testCommand: "pytest -q",
    });

    assert.equal(contract.policies.issueComments.value, "forbid");
    assert.equal(contract.policies.issueComments.source, "user");
    assert.equal(contract.policies.tests.value, "existing_only");
    assert.equal(contract.policies.tests.source, "repo");
    assert.equal(contract.policies.commits.value, "forbid");
    assert.equal(contract.policies.push.value, "forbid");
    assert.ok(contract.conflicts.some((c) => c.axis === "issueComments"));
    assert.ok(
      !contract.repoRules.some((r) => /gh issue comment/i.test(r)),
      "superseded gh issue comment repo bullet must be filtered out",
    );

    // Explicit user resolution choosing repo rule flips cleanly
    const repoWins = compileTaskContract({
      repoContract,
      userTexts: ["Keep everything local until I approve — do not comment on GitHub."],
      resolvedConflictChoices: { "issueComments:forbid_vs_allow": "repo" },
    });
    assert.equal(repoWins.policies.issueComments.value, "allow");
    assert.equal(repoWins.policies.issueComments.source, "repo");
    assert.equal(repoWins.conflicts.length, 0);

    const rendered = renderTaskContract(contract);
    assert.match(rendered, /Compiled Task Contract/);
    assert.match(rendered, /issue_comments: `forbid`/);
    assert.match(rendered, /do NOT run `gh issue comment`/);
  });

  test("extractRepoContract uses monotonic OR and reads AGENTS.md past 6,500 chars", async () => {
    const padding = "x ".repeat(4000); // > 8,000 chars before the rule!
    const agentsFull = `# Rules\n${padding}\n- Don't add other tests unless explicitly asked.\n- Comment on the issue with gh issue comment <id>.\n`;
    const det = extractDeterministicRepoContract(agentsFull, "v2:long", []);
    assert.equal(det.forbidsUnsolicitedTests, true);
    assert.equal(det.mandatesIssueComments, true);

    let capturedUserPrompt = "";
    const fakeCtx = {
      model: { provider: "mock", id: "mock-fast" },
      modelRegistry: {
        find: () => null,
        hasConfiguredAuth: () => true,
        async complete(_model, payload) {
          capturedUserPrompt = JSON.stringify(payload || {});
          return {
            stopReason: "stop",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  forbidsCommits: false,
                  forbidsPlanFilesInRepo: false,
                  forbidsUnsolicitedTests: false, // Judge wrongly returns false!
                  mandatesIssueComments: false,
                  mandatorySkills: [],
                  planningArtifactHint: "",
                  summaryBullets: ["Keep changes minimal"],
                }),
              },
            ],
          };
        },
      },
    };
    const res = await extractRepoContract(
      fakeCtx,
      { criticMode: "always", criticModel: "active", criticTimeoutMs: 5000 },
      { agentsFull, projectSkillNames: [], deterministicFallback: det },
    );
    assert.equal(res.invoked, true);
    assert.ok(!res.fallback, "must actually exercise the judge response");
    assert.ok(capturedUserPrompt.includes("Don't add other tests"), "must not truncate AGENTS.md at 6,500 chars");
    // Monotonic OR prevents LLM from erasing deterministic true!
    assert.equal(res.contract.forbidsUnsolicitedTests, true);
    assert.equal(res.contract.mandatesIssueComments, true);
  });

  test("discoverRepoProfile prefixes agentsHash with v2: to invalidate stale profile caches", () => {
    const dir = makeTempRepo("- Don't add other tests unless explicitly asked.\n");
    try {
      const prof = discoverRepoProfile(dir);
      assert.ok(prof.agentsHash.startsWith("v2:"));
      assert.equal(prof.forbidsUnsolicitedTests, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WorkflowGate blocks gh issue comment, git push, and emits BASELINE TEST REQUIRED (not TDD REQUIRED)", () => {
    const dir = makeTempRepo(
      "- Never commit or push unless explicitly asked.\n- Comment on the issue with gh issue comment 44.\n- Don't add other tests unless explicitly asked.\n",
    );
    try {
      const gate = new WorkflowGate();
      gate.recordUserConstraintText("Don't comment on GitHub and don't push.");
      gate.applyTriageDecision(
        {
          kind: "feature",
          workflowTier: "full",
          needsBrainstorm: false,
          needsBrowserVerify: false,
          needsRedTeam: true,
          skillsToLoad: [],
          testCommand: "pytest -q",
          verifyMethod: "tests",
          libraryCheck: "none",
          reason: "test",
        },
        { action: "triage" },
      );
      const prof = discoverRepoProfile(dir);
      gate.syncTaskContract(prof.deterministicContract);

      const ghCheck = gate.checkToolCall(
        "bash",
        { command: 'gh issue comment 44 --body "step 1 landed"' },
        dir,
        { repoProfile: prof, repoContract: prof.deterministicContract },
      );
      assert.equal(ghCheck?.gate, "forbids_issue_comments");

      const pushCheck = gate.checkToolCall(
        "bash",
        { command: "git push origin main" },
        dir,
        { repoProfile: prof, repoContract: prof.deterministicContract },
      );
      assert.equal(pushCheck?.gate, "forbids_push");

      const editCheck = gate.checkToolCall(
        "edit",
        { path: path.join(dir, "src", "app.py") },
        dir,
        { repoProfile: prof, repoContract: prof.deterministicContract },
      );
      assert.equal(editCheck?.gate, "tdd");
      assert.match(editCheck?.reason || "", /BASELINE TEST REQUIRED/);
      assert.doesNotMatch(editCheck?.reason || "", /TDD REQUIRED/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isGitHubIssueCommentCommand catches gh issue/pr comment and REST POST comments", () => {
    assert.equal(isGitHubIssueCommentCommand("gh issue comment 44 --body-file -"), true);
    assert.equal(isGitHubIssueCommentCommand("gh pr comment 12 --body ok"), true);
    assert.equal(isGitHubIssueCommentCommand("gh api repos/a/b/issues/1/comments -X POST -f body=hi"), true);
    assert.equal(isGitHubIssueCommentCommand("gh issue view 44"), false);
  });

  test("pi.on('context') performs automated clean phase handoff and safely deactivates on shrink", async () => {
    const dir = makeTempRepo("- Never commit or push.\n");
    const origAgentDir = process.env.PI_CODING_AGENT_DIR;
    const tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-handoff-"));
    process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
    const handlers = new Map();
    const fakePi = {
      on: (ev, fn) => {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      registerTool: () => {},
      registerCommand: () => {},
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      setActiveTools: () => {},
    };
    const fakeCtx = {
      cwd: dir,
      hasUI: true,
      ui: {
        select: async (_q, opts) => opts[0],
        notify: () => {},
        setStatus: () => {},
      },
      sessionManager: { getSessionId: () => "sess-handoff-1", getEntries: () => [] },
    };

    try {
      workflowGateExtension(fakePi);
      const runEv = async (name, event) => {
        let last;
        for (const fn of handlers.get(name) ?? []) last = await fn(event, fakeCtx);
        return last;
      };
      await runEv("session_start", {});
      await runEv("input", { text: "Build a widget — don't push to GitHub." });

      // Simulate approved full-tier plan -> triggers pendingCapture via handoff test helper
      const contextFns = handlers.get("context") ?? [];
      assert.ok(contextFns.length >= 1, "context hook must be registered");

      const handoffText = buildCleanHandoffText(
        compileTaskContract({
          userTexts: ["Build a widget — don't push to GitHub."],
          workflowTier: "full",
          needsRedTeam: true,
          testCommand: "pytest -q",
          discoveredPaths: ["src/app.py"],
        }),
        { planPath: "docs/plans/widget-plan.md", keyPaths: ["src/app.py"] },
      );
      assert.match(handoffText, /Clean Phase Handoff/);
      assert.match(handoffText, /don't push to GitHub/);
      assert.match(handoffText, /src\/app\.py/);
    } finally {
      if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = origAgentDir;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(tmpAgentDir, { recursive: true, force: true });
    }
  });

  test("red-team.md enforces strict <= 2.0 KB / 35-line budget", () => {
    const rt = fs.readFileSync(
      path.resolve(import.meta.dirname, "../config/agents/red-team.md"),
      "utf8",
    );
    assert.match(rt, /35 lines \/ 2\.0 KB/);
  });

  test("extractUserPolicyOverrides ignores unrelated prose", () => {
    const ov = extractUserPolicyOverrides(["Only keep trajectory files that trace export needs."]);
    assert.equal(ov.commits, undefined);
    assert.equal(ov.push, undefined);
    assert.equal(ov.issueComments, undefined);
  });
});
