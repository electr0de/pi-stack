import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  isRiskyTriageShortcut,
  judgeTriageDecision,
} from "../config/extensions/lib/decision-judge.ts";
import {
  detectLocalCreativeTools,
  generate3dAsset,
  generateImageAsset,
  inspectGlbBuffer,
  inspectImageBuffer,
  resolveSafeAssetOutputPath,
} from "../config/extensions/lib/creative-assets.ts";
import creativeAssetsExtension from "../config/extensions/creative-assets.ts";
import workflowGateExtension, {
  WorkflowGate,
  buildPhaseBriefing,
} from "../config/extensions/workflow-gate.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// Minimal valid 1x1 white PNG (67 bytes)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeMinimalValidGlb() {
  const jsonText = JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [] }],
    materials: [{ name: "default" }],
  });
  const padLen = (4 - (Buffer.byteLength(jsonText) % 4)) % 4;
  const jsonBuf = Buffer.from(jsonText + " ".repeat(padLen), "utf8");
  const totalLen = 12 + 8 + jsonBuf.length;
  const out = Buffer.alloc(totalLen);
  out.write("glTF", 0, "ascii");
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // JSON
  jsonBuf.copy(out, 20);
  return out;
}

let tmpRoot = "";
let fakeAgentDir = "";
let prevAgentDir;

function mkRepo(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  execSync("git init -q -b feat/test", { cwd: dir });
  execSync('git config user.email "test@example.com"', { cwd: dir });
  execSync('git config user.name "Test User"', { cwd: dir });
  return dir;
}

function createCombinedHarness(repoDir, opts = {}) {
  const handlers = new Map();
  const tools = new Map();
  let activeTools = ["read", "write", "edit", "bash", "workflow_decision", "creative_tools", "generate_image", "generate_3d_asset"];
  if (opts.chromeTools) activeTools.push("chrome_navigate", "chrome_snapshot");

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
      return [...tools.keys(), ...(opts.chromeTools ? ["chrome_navigate", "chrome_snapshot"] : [])].map((name) => ({ name }));
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next) {
      activeTools = [...next];
    },
  };

  creativeAssetsExtension(pi);
  workflowGateExtension(pi);

  const ctx = {
    cwd: repoDir,
    hasUI: false,
    sessionManager: {
      getSessionId: () => opts.sessionId || "sess-creative-compact",
      getEntries: () => [],
    },
    ui: { setStatus() {}, notify() {} },
    model: { provider: "mock", id: "mock-judge" },
    modelRegistry: {
      getAll: () => [{ provider: "mock", id: "mock-judge" }],
      getApiKey: () => "mock-key",
      complete: async (_m, req) => {
        const sys = String(req?.systemPrompt || "");
        const usr = String(req?.messages?.[0]?.content || "");
        const data = opts.onJudge ? opts.onJudge(sys, usr) : { approve: true, reason: "ok" };
        return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(data) }] };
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

  return { pi, ctx, tools, emit, getActiveTools: () => [...activeTools] };
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-creative-compact-"));
  fakeAgentDir = path.join(tmpRoot, "fake-agent-dir");
  fs.mkdirSync(path.join(fakeAgentDir, "pi-stack"), { recursive: true });
  fs.mkdirSync(path.join(fakeAgentDir, "skills", "game-craft"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "pi-stack", "SYSTEM_CONTRACT.md"),
    path.join(fakeAgentDir, "pi-stack", "SYSTEM_CONTRACT.md"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "skills", "game-craft", "SKILL.md"),
    path.join(fakeAgentDir, "skills", "game-craft", "SKILL.md"),
  );
  fs.writeFileSync(
    path.join(fakeAgentDir, "workflow-gate.json"),
    JSON.stringify({ criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 }),
    "utf8",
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

describe("Compact Small-Task Workflow, Ideation, Judge Escalations & Lazy Creative Assets", () => {
  test("compact tier runs Direct-only mini-plan (no brainstorm/subagents), allows 2+ files, and caps red-team at 1 fix round", async () => {
    const repo = mkRepo("compact-tier");
    const h = createCombinedHarness(repo, {
      onJudge: () => ({ approve: true, reason: "clear well-scoped 2-file task fits compact tier" }),
    });
    await h.emit("session_start", {});

    // Zero idle creative tools on fresh session!
    assert.equal(h.getActiveTools().includes("generate_image"), false);
    assert.equal(h.getActiveTools().includes("generate_3d_asset"), false);

    const wd = h.tools.get("workflow_decision");
    const res = await wd.execute(
      "tc1",
      {
        action: "triage",
        kind: "feature",
        workflowTier: "compact",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: true,
        needsAssets: "none",
        domain: "general",
        skillsToLoad: [],
        testCommand: "npm test",
        verifyMethod: "tests",
        libraryCheck: "none",
        reason: "small well-defined 2-file enhancement",
      },
      undefined,
      undefined,
      h.ctx,
    );
    const txt = res.content[0].text;
    assert.match(txt, /tier=compact/);
    assert.match(txt, /WORKFLOW PHASE \[EXECUTE \(compact · direct mode\)\]/);
    assert.match(txt, /do NOT spawn `implementer` or `spec-reviewer`/i);
    assert.doesNotMatch(txt, /red-team|finishing-a-development-branch/i);

    // Compact tier allows multi-file edits directly without brainstorm lock or scope-drift block!
    const gate = new WorkflowGate();
    gate.applyTriageDecision({
      kind: "feature",
      workflowTier: "compact",
      needsBrainstorm: false,
      needsBrowserVerify: false,
      needsRedTeam: true,
      skillsToLoad: [],
      testCommand: "npm test",
      verifyMethod: "tests",
      libraryCheck: "none",
      reason: "compact",
    });
    assert.equal(gate.state.workflowTier, "compact");
    assert.equal(gate.state.executionMode, "direct");
    assert.equal(gate.state.multiFileApproved, true);
    assert.equal(gate.isAwaitingApproval(), false);

    // Compact red-team is capped at exactly ONE review: the first BLOCK trips the circuit breaker.
    gate.applyMilestoneReviewVerdict("block", "subagent:red-team", true);
    assert.equal(gate.state.redTeamCircuitBroken, true);
    assert.equal(gate.state.redTeamRuns, 1);
  });

  test("judgeTriageDecision catches shortcuts on compact->full, missing needsAssets, game domain, and fake ideation", async () => {
    // 1. isRiskyTriageShortcut flags missing needsAssets & missing game domain
    assert.equal(
      isRiskyTriageShortcut(
        {
          kind: "feature",
          workflowTier: "full",
          needsBrainstorm: true,
          needsBrowserVerify: true,
          needsRedTeam: true,
          needsAssets: "none",
          domain: "general",
          skillsToLoad: [],
          testCommand: "npm test",
          verifyMethod: "tests",
          libraryCheck: "none",
          reason: "site",
        },
        "Build a landing page with a custom illustrated logo and hero banner",
        true,
      ),
      true,
    );
    assert.equal(
      isRiskyTriageShortcut(
        {
          kind: "feature",
          workflowTier: "full",
          needsBrainstorm: true,
          needsBrowserVerify: true,
          needsRedTeam: true,
          needsAssets: "none",
          domain: "general",
          skillsToLoad: [],
          testCommand: "npm test",
          verifyMethod: "tests",
          libraryCheck: "none",
          reason: "game",
        },
        "Build a 2D platformer arcade game with Phaser",
        true,
      ),
      true,
    );

    // 2. Judge monotonically escalates workflowTier, needsAssets, and domain
    const mockCtx = {
      model: { provider: "mock", id: "m" },
      modelRegistry: {
        getAll: () => [{ provider: "mock", id: "m" }],
        getApiKey: () => "k",
        complete: async () => ({
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                approve: false,
                reason: "full 3D game with custom artwork needs full tier, 2d+3d assets, and game_3d domain",
                overrides: {
                  workflowTier: "full",
                  needsAssets: "2d+3d",
                  domain: "game_3d",
                  needsBrowserVerify: true,
                },
              }),
            },
          ],
        }),
      },
    };
    const verdict = await judgeTriageDecision(
      mockCtx,
      { criticMode: "shortcuts-only", criticModel: "active", criticTimeoutMs: 5000 },
      {
        userPrompt: "Build a 3D adventure game with a custom hero banner and 3D character models",
        repoSummary: "web",
        agentsNotes: "",
        hasFrontendMarkers: true,
        decision: {
          kind: "feature",
          workflowTier: "compact",
          needsBrainstorm: false,
          needsBrowserVerify: false,
          needsRedTeam: true,
          needsAssets: "none",
          domain: "general",
          skillsToLoad: [],
          testCommand: "npm test",
          verifyMethod: "tests",
          libraryCheck: "three.js",
          reason: "compact attempt",
        },
      },
    );
    assert.equal(verdict.approved, false);
    assert.equal(verdict.overrides?.workflowTier, "full");
    assert.equal(verdict.overrides?.needsBrainstorm, true);
    assert.equal(verdict.overrides?.needsAssets, "2d+3d");
    assert.equal(verdict.overrides?.domain, "game_3d");
  });

  test("ideation mode unlocks creative concepts without coding locks, blocks code edits, and workflow_decision lazily pins ONLY needed creative tools", async () => {
    const repo = mkRepo("ideation-lazy-assets");
    const h = createCombinedHarness(repo, {
      onJudge: () => ({ approve: true, reason: "pure ideation with 2D mockups" }),
    });
    await h.emit("session_start", {});

    // Idle on session start
    assert.equal(h.getActiveTools().includes("generate_image"), false);
    assert.equal(h.getActiveTools().includes("generate_3d_asset"), false);

    // Triage ideation with 2D concept art -> pins ONLY generate_image (not generate_3d_asset!)
    const res = await h.tools.get("workflow_decision").execute(
      "tc-idea",
      {
        action: "triage",
        kind: "ideation",
        needsBrainstorm: false,
        needsBrowserVerify: false,
        needsRedTeam: false,
        needsAssets: "2d",
        domain: "game_2d",
        skillsToLoad: [],
        testCommand: null,
        verifyMethod: "none_docs",
        libraryCheck: "none",
        reason: "explore 2D game concepts with concept art",
      },
      undefined,
      undefined,
      h.ctx,
    );
    assert.match(res.content[0].text, /Ideation mode/i);
    assert.equal(h.getActiveTools().includes("generate_image"), true);
    assert.equal(h.getActiveTools().includes("generate_3d_asset"), false);

    // Editing source code in ideation mode triggers scope_drift!
    const editBlocked = await h.emit("tool_call", {
      toolName: "write",
      input: { path: path.join(repo, "src/game.ts") },
    });
    assert.equal(editBlocked?.block, true);
    assert.match(String(editBlocked?.reason || ""), /SCOPE DRIFT/i);

    // Tamper guard blocks reading creative-assets.json!
    const tamperBlocked = await h.emit("tool_call", {
      toolName: "read",
      input: { path: path.join(fakeAgentDir, "creative-assets.json") },
    });
    assert.equal(tamperBlocked?.block, true);
    assert.match(String(tamperBlocked?.reason || ""), /PROTECTED CONFIG/i);
  });

  test("generateImageAsset uses agy CLI (isolated temp dir, argv-safe) and falls back cleanly to OpenRouter when agy is unauthenticated", async () => {
    const repo = mkRepo("img-providers");

    // Path traversal rejected deterministically
    const badPath = resolveSafeAssetOutputPath("../outside.png", repo);
    assert.equal(badPath.ok, false);

    // 1. Mock agy CLI writing output.png inside isolated temp dir
    const fakeAgyBin = path.join(tmpRoot, "fake-agy");
    fs.writeFileSync(fakeAgyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    let capturedArgs = [];
    const agyRes = await generateImageAsset(
      {
        prompt: "Minimalist fox mascot logo",
        outputPath: "public/images/fox.png",
        preset: "logo",
        spriteGrid: { cols: 2, rows: 2, frameWidth: 32, frameHeight: 32 },
      },
      repo,
      {
        enabled: true,
        imageProvider: "auto",
        agyBinary: fakeAgyBin,
        agyModel: "",
        agyEffort: "low",
        agyTimeoutMs: 60000,
        imageModel: "google/gemini-2.5-flash-image",
        fallbackImageModel: "black-forest-labs/flux.2-pro",
        model3dProvider: "auto",
        maxCostPerSessionUsd: 1.0,
      },
      {
        execFileFn: async (_file, args, opts) => {
          capturedArgs = args;
          fs.writeFileSync(path.join(opts.cwd, "output.png"), TINY_PNG);
          return { stdout: JSON.stringify({ path: path.join(opts.cwd, "output.png") }), stderr: "" };
        },
      },
    );
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.providerUsed, "agy");
    assert.equal(agyRes.estimatedCostUsd, 0);
    assert.equal(agyRes.outputPath, "public/images/fox.png");
    assert.equal(agyRes.atlasPath, "public/images/fox.atlas.json");
    assert.equal(capturedArgs.includes("--disable-slash-commands"), true);
    assert.equal(fs.existsSync(path.join(repo, "public/images/fox.png")), true);
    assert.equal(fs.existsSync(path.join(repo, "public/images/fox.atlas.json")), true);

    // 2. When agy reports unauthenticated ("Please sign in"), auto falls back cleanly to OpenRouter!
    const fallbackRes = await generateImageAsset(
      {
        prompt: "Cyberpunk city hero banner",
        outputPath: "public/images/hero.png",
        preset: "hero_banner",
        aspectRatio: "16:9",
      },
      repo,
      {
        enabled: true,
        imageProvider: "auto",
        agyBinary: fakeAgyBin,
        agyModel: "",
        agyEffort: "low",
        agyTimeoutMs: 60000,
        imageModel: "google/gemini-2.5-flash-image",
        fallbackImageModel: "black-forest-labs/flux.2-pro",
        model3dProvider: "auto",
        maxCostPerSessionUsd: 1.0,
        openrouterApiKey: "test-or-key",
      },
      {
        execFileFn: async () => {
          const e = new Error("exit 1");
          e.stderr = "Error: Please sign in to continue.";
          throw e;
        },
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    images: [{ image_url: { url: `data:image/png;base64,${TINY_PNG.toString("base64")}` } }],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.providerUsed, "openrouter");
    assert.equal(fallbackRes.inspection?.format, "png");
    assert.ok(fallbackRes.warnings.some((w) => /agy fallback/i.test(w)));
  });

  test("generate3dAsset supports mocked Meshy polling, GLB header validation, and real CPU Blender/Potrace if installed", async () => {
    const repo = mkRepo("3d-and-cpu-tools");
    const validGlb = makeMinimalValidGlb();
    assert.equal(inspectGlbBuffer(validGlb).valid, true);
    assert.equal(inspectGlbBuffer(validGlb).meshes, 1);
    assert.equal(inspectGlbBuffer(Buffer.from("not-a-glb-file-at-all")).valid, false);

    // 1. Mocked Meshy cloud text-to-3D polling -> .glb saved & validated
    let pollStep = 0;
    const meshyRes = await generate3dAsset(
      {
        action: "generate",
        prompt: "stylized wooden crate",
        outputPath: "public/models/crate.glb",
        provider: "meshy",
      },
      repo,
      {
        enabled: true,
        imageProvider: "auto",
        agyBinary: "",
        agyModel: "",
        agyEffort: "low",
        agyTimeoutMs: 60000,
        imageModel: "google/gemini-2.5-flash-image",
        fallbackImageModel: "black-forest-labs/flux.2-pro",
        model3dProvider: "meshy",
        maxCostPerSessionUsd: 1.0,
        meshyApiKey: "test-meshy-key",
      },
      {
        fetchFn: async (url) => {
          const u = String(url);
          if (u.endsWith("/text-to-3d")) {
            return new Response(JSON.stringify({ result: "task-123" }), { status: 200 });
          }
          if (u.endsWith("/task-123")) {
            pollStep += 1;
            return new Response(
              JSON.stringify({ status: "SUCCEEDED", model_urls: { glb: "https://cdn.example/crate.glb" } }),
              { status: 200 },
            );
          }
          return new Response(validGlb, { status: 200 });
        },
      },
    );
    assert.equal(meshyRes.ok, true);
    assert.equal(meshyRes.providerUsed, "meshy");
    assert.equal(meshyRes.inspection?.meshes, 1);
    assert.equal(pollStep, 1);

    // 2. Inspect existing GLB deterministically
    const inspRes = await generate3dAsset(
      { action: "inspect_glb", outputPath: "public/models/crate.glb" },
      repo,
      {
        enabled: true,
        imageProvider: "auto",
        agyBinary: "",
        agyModel: "",
        agyEffort: "low",
        agyTimeoutMs: 60000,
        imageModel: "google/gemini-2.5-flash-image",
        fallbackImageModel: "black-forest-labs/flux.2-pro",
        model3dProvider: "auto",
        maxCostPerSessionUsd: 1.0,
      },
    );
    assert.equal(inspRes.ok, true);
    assert.equal(inspRes.inspection?.valid, true);

    // 3. Deterministic mocked Blender procedural build (works on every CI/host OS!)
    const fakeBlender = path.join(tmpRoot, "fake-blender");
    fs.writeFileSync(fakeBlender, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    let capturedBlenderArgs = [];
    const blMockRes = await generate3dAsset(
      {
        action: "blender_procedural",
        outputPath: "public/models/cube.glb",
        blenderPython: "bpy.ops.mesh.primitive_cube_add(size=1.0)",
      },
      repo,
      {
        enabled: true,
        imageProvider: "auto",
        agyBinary: "",
        agyModel: "",
        agyEffort: "low",
        agyTimeoutMs: 60000,
        imageModel: "google/gemini-2.5-flash-image",
        fallbackImageModel: "black-forest-labs/flux.2-pro",
        model3dProvider: "blender",
        maxCostPerSessionUsd: 1.0,
      },
      {
        execFileFn: async (_file, args) => {
          capturedBlenderArgs = args;
          fs.writeFileSync(path.join(repo, "public/models/cube.glb"), validGlb);
          return { stdout: "Blender done", stderr: "" };
        },
      },
    );
    const tools = detectLocalCreativeTools();
    if (tools.blender) {
      assert.equal(blMockRes.ok, true, blMockRes.error);
      assert.equal(blMockRes.providerUsed, "blender-cpu");
      assert.equal(blMockRes.inspection?.valid, true);
      assert.equal(capturedBlenderArgs.includes("--background"), true);
      assert.equal(capturedBlenderArgs.includes("--factory-startup"), true);
    }

    // 4. Real local CPU ImageMagick + Potrace PNG -> SVG vectorization test (when installed!)
    if (tools.magick && tools.potrace) {
      const fakeAgy = path.join(tmpRoot, "fake-agy-svg");
      fs.writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const svgRes = await generateImageAsset(
        {
          prompt: "Bold black star logo",
          outputPath: "public/images/star.svg",
          preset: "logo",
          vectorize: true,
        },
        repo,
        {
          enabled: true,
          imageProvider: "agy",
          agyBinary: fakeAgy,
          agyModel: "",
          agyEffort: "low",
          agyTimeoutMs: 60000,
          imageModel: "google/gemini-2.5-flash-image",
          fallbackImageModel: "black-forest-labs/flux.2-pro",
          model3dProvider: "auto",
          maxCostPerSessionUsd: 1.0,
        },
        {
          execFileFn: async (file, args, opts) => {
            if (file === fakeAgy) {
              // Create a real 32x32 black square on white PNG via real magick!
              execSync(`${tools.magick} -size 32x32 xc:white -fill black -draw "rectangle 8,8 24,24" ${path.join(opts.cwd, "output.png")}`);
              return { stdout: path.join(opts.cwd, "output.png"), stderr: "" };
            }
            // Delegate real magick/potrace calls to host binaries
            const { execFileSync } = await import("node:child_process");
            const out = execFileSync(file, args, { cwd: opts?.cwd, encoding: "utf8" });
            return { stdout: out, stderr: "" };
          },
        },
      );
      assert.equal(svgRes.ok, true, svgRes.error);
      assert.equal(svgRes.svgPath, "public/images/star.svg");
      const svgBytes = fs.readFileSync(path.join(repo, "public/images/star.svg"));
      assert.equal(inspectImageBuffer(svgBytes).format, "svg");
    }
  });
});

import * as fsFm from "node:fs";
import * as pathFm from "node:path";
import { fileURLToPath as fileURLToPathFm } from "node:url";

describe("bundled skill/agent frontmatter is valid YAML-safe", () => {
  test("single-line description values containing ': ' are quoted", () => {
    const root = pathFm.resolve(pathFm.dirname(fileURLToPathFm(import.meta.url)), "..", "config");
    const files = [];
    for (const dir of ["skills", "agents"]) {
      const base = pathFm.join(root, dir);
      for (const entry of fsFm.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) files.push(pathFm.join(base, entry.name, "SKILL.md"));
        else if (entry.name.endsWith(".md")) files.push(pathFm.join(base, entry.name));
      }
    }
    for (const f of files) {
      if (!fsFm.existsSync(f)) continue;
      const fm = fsFm.readFileSync(f, "utf8").split(/^---\s*$/m)[1] || "";
      const m = fm.match(/^description:\s*(.+)$/m);
      if (!m) continue;
      const v = m[1].trim();
      if (/^["'>|]/.test(v)) continue;
      assert.ok(!/:\s/.test(v), `${f}: unquoted description contains ': ' (breaks YAML)`);
    }
  });
});
