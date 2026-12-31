#!/usr/bin/env node
/**
 * Live A/B benchmark for Git Worktree Helper (`worktree-helper.ts` / `lib/worktree.ts`)
 * vs. Shared Checkout when running 2 concurrent parallel worker sessions on a real Git repo
 * with gitignored `node_modules/` (trailing slash!) and `.env.local` via `.worktreeinclude`.
 *
 * Usage:
 *   node scripts/bench-worktree.mjs [--model opencode-go/deepseek-v4.1-flash] [--out results.json]
 */

import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createWorktree, mergeWorktree } from "../config/extensions/lib/worktree.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HASHLINE_EXT = path.join(REPO_ROOT, "config", "extensions", "hashline-edit.ts");

function parseArgs(argv) {
  let model = "opencode-go/deepseek-v4.1-flash";
  let outPath = "";
  let thinking = "high";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--model" && argv[i + 1]) model = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) outPath = argv[++i];
    else if (argv[i] === "--thinking" && argv[i + 1]) thinking = argv[++i];
  }
  return { model, outPath, thinking };
}

function discoverProviderExtensions() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  try {
    const s = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
    return (Array.isArray(s.extensions) ? s.extensions : []).filter(
      (e) =>
        typeof e === "string" &&
        !e.startsWith("-") &&
        !e.startsWith("+") &&
        !e.includes("workflow-gate") &&
        !e.includes("hashline-edit") &&
        !e.includes("worktree-helper") &&
        !e.includes("lazy-browser-tools") &&
        fs.existsSync(e),
    );
  } catch {
    return [];
  }
}

function writeRel(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function runPi(extensions, prompt, cwd, model, thinking) {
  const args = [
    "--no-extensions",
    ...extensions.flatMap((e) => ["-e", e]),
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--no-session",
    "--mode",
    "json",
    "--model",
    model,
    "--thinking",
    thinking,
    "-p",
    prompt,
  ];
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const proc = spawn("pi", args, {
      cwd,
      env: { ...process.env, PI_WORKFLOW_GATE_DISABLED: "1", PI_HASHLINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const m = { exitCode: -1, wallMs: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
    let buf = "";
    const processLine = (line) => {
      if (!line.trim()) return;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "message_end" && ev.message?.role === "assistant") {
          m.turns += 1;
          const u = ev.message.usage;
          if (u) {
            m.inputTokens += u.input || 0;
            m.outputTokens += u.output || 0;
            m.cacheReadTokens += u.cacheRead || 0;
            m.costUsd += u.cost?.total || 0;
          }
        }
      } catch {}
    };
    const timer = setTimeout(() => proc.kill("SIGTERM"), 180_000);
    proc.stdout.on("data", (c) => {
      buf += c.toString();
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const l of lines) processLine(l);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (buf.trim()) processLine(buf);
      m.exitCode = code ?? 1;
      m.wallMs = Date.now() - startedAt;
      resolve(m);
    });
  });
}

function setupParallelGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execSync("git init -q -b main", { cwd: dir });
  execSync('git config user.email "bench@example.com"', { cwd: dir });
  execSync('git config user.name "Bench Bot"', { cwd: dir });
  writeRel(dir, ".gitignore", "node_modules/\n.env.local\n");
  writeRel(dir, ".worktreeinclude", ".env.local\n");
  writeRel(dir, "package.json", JSON.stringify({ name: "wt-bench", type: "module" }, null, 2) + "\n");
  writeRel(dir, "src/index.mjs", "export const VERSION = '1.0.0';\n");
  execSync("git add . && git commit -q -m init", { cwd: dir });
  writeRel(
    dir,
    "node_modules/shared-fmt/package.json",
    JSON.stringify({ name: "shared-fmt", type: "module", main: "index.mjs" }),
  );
  writeRel(
    dir,
    "node_modules/shared-fmt/index.mjs",
    "export const tag = (s) => `[${process.env.APP_ENV || 'prod'}] ${s}`;\n",
  );
  writeRel(dir, ".env.local", "APP_ENV=staging\n");
}

async function main() {
  const { model, outPath, thinking } = parseArgs(process.argv.slice(2));
  const providerExts = discoverProviderExtensions();
  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-bench-"));
  const prompt1 =
    "Create src/slug.mjs exporting `slugify(str)` (lowercase, non-alnum -> hyphen, trimmed, wrapped with `tag()` imported from `shared-fmt` after loading APP_ENV from `.env.local`) and tests/slug.test.mjs using node:test that verifies `slugify('Hello World!') === '[staging] hello-world'`. Run `node --test tests/slug.test.mjs` and commit your files to git.";
  const prompt2 =
    "Create src/currency.mjs exporting `formatUsd(cents)` (e.g., 1250 -> '$12.50', wrapped with `tag()` imported from `shared-fmt` after loading APP_ENV from `.env.local`) and tests/currency.test.mjs using node:test that verifies `formatUsd(1250) === '[staging] $12.50'`. Run `node --test tests/currency.test.mjs` and commit your files to git.";

  try {
    // Arm A: Shared checkout
    const dirShared = path.join(benchRoot, "shared");
    setupParallelGitRepo(dirShared);
    const t0s = Date.now();
    const [s1, s2] = await Promise.all([
      runPi([...providerExts, HASHLINE_EXT], prompt1, dirShared, model, thinking),
      runPi([...providerExts, HASHLINE_EXT], prompt2, dirShared, model, thinking),
    ]);
    const sharedWall = Number(((Date.now() - t0s) / 1000).toFixed(1));
    let sharedPass = false;
    try {
      execSync("node --test tests/slug.test.mjs tests/currency.test.mjs", { cwd: dirShared, stdio: "pipe" });
      sharedPass = true;
    } catch {}
    const sharedDirty = execSync("git status --porcelain", { cwd: dirShared, encoding: "utf8" }).trim();

    // Arm B: Isolated worktrees
    const dirWt = path.join(benchRoot, "isolated");
    setupParallelGitRepo(dirWt);
    const t0w = Date.now();
    const wt1 = createWorktree(dirWt, { name: "task-slug" });
    const wt2 = createWorktree(dirWt, { name: "task-currency" });
    const [w1, w2] = await Promise.all([
      runPi([...providerExts, HASHLINE_EXT], prompt1, wt1.path, model, thinking),
      runPi([...providerExts, HASHLINE_EXT], prompt2, wt2.path, model, thinking),
    ]);
    const mainCleanDuringWorkers =
      execSync("git status --porcelain", { cwd: dirWt, encoding: "utf8" }).trim() === "" &&
      Number(execSync("git rev-list --count HEAD", { cwd: dirWt, encoding: "utf8" }).trim()) === 1;

    let mergeClean = false;
    let mergeErr = null;
    try {
      mergeWorktree(dirWt, { name: "task-slug", removeAfter: true });
      mergeWorktree(dirWt, { name: "task-currency", removeAfter: true });
      mergeClean = true;
    } catch (err) {
      mergeErr = String(err?.message || err);
    }
    const wtWall = Number(((Date.now() - t0w) / 1000).toFixed(1));
    let wtPass = false;
    try {
      execSync("node --test tests/slug.test.mjs tests/currency.test.mjs", { cwd: dirWt, stdio: "pipe" });
      wtPass = true;
    } catch {}
    const wtDirty = execSync("git status --porcelain", { cwd: dirWt, encoding: "utf8" }).trim();

    const report = {
      model,
      thinking,
      shared: {
        testsPass: sharedPass,
        mainUntouchedDuringRun: false,
        dirtyAfter: sharedDirty,
        wallSec: sharedWall,
        outputTokens: s1.outputTokens + s2.outputTokens,
        costUsd: Number((s1.costUsd + s2.costUsd).toFixed(5)),
      },
      isolatedWorktree: {
        testsPass: wtPass,
        mainUntouchedDuringRun: mainCleanDuringWorkers,
        mergeClean,
        mergeErr,
        dirtyAfter: wtDirty,
        wallSec: wtWall,
        outputTokens: w1.outputTokens + w2.outputTokens,
        costUsd: Number((w1.costUsd + w2.costUsd).toFixed(5)),
      },
    };

    console.log(`Shared Checkout:   tests=${sharedPass ? "PASS" : "FAIL"} | mainUntouched=false | dirtyAfter="${sharedDirty}" | outTok=${report.shared.outputTokens} | ${sharedWall}s | $${report.shared.costUsd}`);
    console.log(`Isolated Worktree: tests=${wtPass ? "PASS" : "FAIL"} | mainUntouched=${mainCleanDuringWorkers} | mergeClean=${mergeClean} | dirtyAfter="${wtDirty}" | outTok=${report.isolatedWorktree.outputTokens} | ${wtWall}s | $${report.isolatedWorktree.costUsd}`);
    if (mergeErr) console.log(`  mergeErr: ${mergeErr}`);
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    }
  } finally {
    fs.rmSync(benchRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
