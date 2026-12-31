import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  createWorktree,
  listWorktrees,
  mergeWorktree,
  pruneWorktrees,
  removeWorktree,
  resolveWorktreeEnabled,
  saveWorktreeConfig,
} from "../config/extensions/lib/worktree.ts";
import { WorkflowGate } from "../config/extensions/workflow-gate.ts";

let tmpRoot = "";
let fakeAgentDir = "";
let prevAgentDir;
let prevPiWt;

function mkGitRepo(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  execSync("git init -q -b main", { cwd: dir });
  execSync('git config user.email "test@example.com"', { cwd: dir });
  execSync('git config user.name "Test User"', { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.env.local\n", "utf8");
  execSync("git add . && git commit -q -m init", { cwd: dir });
  return dir;
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-wt-test-"));
  fakeAgentDir = path.join(tmpRoot, "agent-dir");
  fs.mkdirSync(fakeAgentDir, { recursive: true });
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  prevPiWt = process.env.PI_WORKTREE;
  process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
  delete process.env.PI_WORKTREE;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevPiWt === undefined) delete process.env.PI_WORKTREE;
  else process.env.PI_WORKTREE = prevPiWt;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Git Worktree Helper (lib/worktree.ts + workflow-gate integration)", () => {
  test("createWorktree excludes .pi/worktrees via .git/info/exclude, copies .worktreeinclude, and symlinks node_modules", () => {
    const repo = mkGitRepo("wt-basic");
    fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "export const ok = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, ".env.local"), "MODE=test\n", "utf8");
    fs.writeFileSync(path.join(repo, ".worktreeinclude"), ".env.local\n", "utf8");

    const wt = createWorktree(repo, { name: "task-alpha" });
    assert.equal(wt.name, "task-alpha");
    assert.equal(wt.branch, "wt/task-alpha");
    assert.deepEqual(wt.copiedIncludes, [".env.local"]);
    assert.deepEqual(wt.symlinkedDeps, ["node_modules"]);
    assert.equal(fs.readFileSync(path.join(wt.path, ".env.local"), "utf8"), "MODE=test\n");
    assert.equal(fs.lstatSync(path.join(wt.path, "node_modules")).isSymbolicLink(), true);

    // Main repo AND new worktree git status BOTH stay 100% clean (even with trailing-slash `node_modules/` in .gitignore!)
    const mainStatus = execSync("git status --porcelain", { cwd: repo, encoding: "utf8" });
    assert.doesNotMatch(mainStatus, /\.pi\/worktrees/);
    const wtStatus = execSync("git status --porcelain", { cwd: wt.path, encoding: "utf8" }).trim();
    assert.equal(wtStatus, "");

    const listed = listWorktrees(repo);
    assert.equal(listed.length, 2);
  });

  test("fail-closed removeWorktree refuses dirty or unmerged worktrees unless force=true; clean merge + remove succeeds", () => {
    const repo = mkGitRepo("wt-lifecycle");
    const wt = createWorktree(repo, { name: "feat-a" });

    // 1. Dirty worktree cannot be removed without force
    fs.writeFileSync(path.join(wt.path, "a.txt"), "hello\n", "utf8");
    assert.throws(() => removeWorktree(repo, { name: "feat-a" }), /dirty worktree/i);

    // 2. Committed but unmerged worktree cannot be removed without force
    execSync("git add a.txt && git commit -q -m 'feat: add a'", { cwd: wt.path });
    assert.throws(() => removeWorktree(repo, { name: "feat-a" }), /unmerged worktree/i);

    // 3. Clean merge + removeAfter succeeds and deletes branch & worktree cleanly
    const merged = mergeWorktree(repo, { name: "feat-a", removeAfter: true });
    assert.equal(merged.merged, true);
    assert.equal(merged.removedAfter, true);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "hello\n");
    assert.equal(fs.existsSync(wt.path), false);
    assert.match(pruneWorktrees(repo), /Pruned/i);
  });

  test("mergeWorktree cleanly aborts conflicting merges without leaving primary checkout broken", () => {
    const repo = mkGitRepo("wt-conflict");
    const wt1 = createWorktree(repo, { name: "branch-1" });
    const wt2 = createWorktree(repo, { name: "branch-2" });

    fs.writeFileSync(path.join(wt1.path, "README.md"), "# Version 1\n", "utf8");
    execSync("git add README.md && git commit -q -m v1", { cwd: wt1.path });

    fs.writeFileSync(path.join(wt2.path, "README.md"), "# Version 2\n", "utf8");
    execSync("git add README.md && git commit -q -m v2", { cwd: wt2.path });

    mergeWorktree(repo, { name: "branch-1", removeAfter: true });
    assert.throws(() => mergeWorktree(repo, { name: "branch-2" }), /Merge conflict.*aborted cleanly/i);

    // Primary checkout must still be clean (not stuck in MERGING state!)
    assert.equal(execSync("git status --porcelain", { cwd: repo, encoding: "utf8" }).trim(), "");
    // Clean up unmerged branch-2 explicitly with force=true
    const rm = removeWorktree(repo, { name: "branch-2", force: true });
    assert.equal(rm.removed, true);
  });

  test("resolveWorktreeEnabled and workflow-gate exit-readiness + tamper guards", () => {
    assert.equal(resolveWorktreeEnabled().enabled, true);
    saveWorktreeConfig({ enabled: false });
    assert.deepEqual(resolveWorktreeEnabled(), { enabled: false, source: "config" });
    process.env.PI_WORKTREE = "1";
    assert.deepEqual(resolveWorktreeEnabled(), { enabled: true, source: "env" });
    delete process.env.PI_WORKTREE;

    const repo = mkGitRepo("wt-gate");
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
    gate.onFileMutated("src/app.py", repo);

    // Merging a worktree before tests & red-team pass MUST be blocked by workflow-gate!
    const blocked = gate.checkToolCall("git_worktree", { action: "merge", name: "feat-a" }, repo);
    assert.equal(blocked?.gate, "verify");

    // Tamper guard blocks editing worktree-helper.json & worktree-helper.ts
    assert.equal(
      gate.checkToolCall("write", { path: path.join(fakeAgentDir, "worktree-helper.json") }, repo)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(fakeAgentDir, "extensions", "worktree-helper.ts") }, repo)?.gate,
      "tamper",
    );
  });
});
