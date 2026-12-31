import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const INSTALL_SH = path.join(REPO_ROOT, "install.sh");
const RESTORE_SH = path.join(REPO_ROOT, "restore.sh");

let tmpRoot = "";

function mkSandbox(name) {
  const home = path.join(tmpRoot, name);
  const agentDir = path.join(home, ".pi", "agent");
  const xdgConfig = path.join(home, ".config");
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Stub a minimal real-looking `pi` binary so install.sh preflight passes in isolation
  const piBin = path.join(binDir, "pi");
  fs.writeFileSync(piBin, '#!/usr/bin/env bash\necho "1.12.0"\n', { mode: 0o755 });

  const env = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: xdgConfig,
    PATH: `${binDir}:${process.env.PATH || ""}`,
  };

  return { home, agentDir, xdgConfig, env };
}

function runScript(script, args, env) {
  return execFileSync("bash", [script, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-install-test-"));
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("install.sh clean fresh install vs user-preserving --upgrade & restore.sh", () => {
  test("fresh install backs up & clears old prompts; --upgrade preserves all user customizations; restore.sh rolls back", () => {
    const sb = mkSandbox("fresh-then-upgrade");
    const ponytailCfg = path.join(sb.xdgConfig, "ponytail", "config.json");
    fs.mkdirSync(path.dirname(ponytailCfg), { recursive: true });

    // Pre-existing user files before pi-stack install
    fs.writeFileSync(path.join(sb.agentDir, "SYSTEM.md"), "OLD SYSTEM\n", "utf8");
    fs.writeFileSync(path.join(sb.agentDir, "APPEND_SYSTEM.md"), "OLD APPEND\n", "utf8");
    fs.writeFileSync(path.join(sb.agentDir, "AGENTS.md"), "OLD AGENTS\n", "utf8");
    fs.writeFileSync(ponytailCfg, JSON.stringify({ defaultMode: "lite" }), "utf8");
    fs.writeFileSync(
      path.join(sb.agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "my-provider",
        defaultModel: "my-model",
        packages: ["npm:graphify-pi", "npm:my-custom-user-pkg"],
      }),
      "utf8",
    );

    // 1. Fresh install -> clean environment (old prompts backed up & removed, clean defaults written, deprecated graphify-pi stripped)
    runScript(
      INSTALL_SH,
      ["--yes", "--skip-packages", "--skip-skills", "--skip-web-config"],
      sb.env,
    );

    assert.equal(fs.existsSync(path.join(sb.agentDir, "SYSTEM.md")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "APPEND_SYSTEM.md")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "pi-stack", "SYSTEM_CONTRACT.md")), true);

    const freshPonytail = JSON.parse(fs.readFileSync(ponytailCfg, "utf8"));
    assert.equal(freshPonytail.defaultMode, "full");
    assert.equal(freshPonytail.quietStartup, true);

    const freshSettings = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "settings.json"), "utf8"));
    assert.equal(freshSettings.defaultProvider, "my-provider");
    assert.equal(freshSettings.defaultModel, "my-model");
    const pkgSources = freshSettings.packages.map((p) => (typeof p === "string" ? p : p?.source));
    assert.equal(pkgSources.includes("npm:graphify-pi"), false);
    assert.equal(pkgSources.includes("npm:my-custom-user-pkg"), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "lib", "tdd-trace.ts")), true);
    const freshHashline = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "hashline-edit.json"), "utf8"));
    assert.equal(freshHashline.enabled, true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "hashline-edit.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "lib", "hashline.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "worktree-helper.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "lib", "worktree.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "creative-assets.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "extensions", "lib", "creative-assets.ts")), true);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "skills", "game-craft", "SKILL.md")), true);
    const freshWt = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "worktree-helper.json"), "utf8"));
    assert.equal(freshWt.enabled, true);
    const freshCreative = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "creative-assets.json"), "utf8"));
    assert.equal(freshCreative.enabled, true);
    assert.equal(freshCreative.imageProvider, "auto");

    // 2. User customizes global AGENTS.md, APPEND_SYSTEM.md, ponytail, red-team model, custom agent, workflow-gate.json, hashline-edit.json, worktree-helper.json, creative-assets.json, web-search.json
    fs.writeFileSync(path.join(sb.agentDir, "hashline-edit.json"), JSON.stringify({ enabled: false }), "utf8");
    fs.writeFileSync(path.join(sb.agentDir, "worktree-helper.json"), JSON.stringify({ enabled: false }), "utf8");
    fs.writeFileSync(
      path.join(sb.agentDir, "creative-assets.json"),
      JSON.stringify({ enabled: true, imageProvider: "openrouter", meshyApiKey: "test-meshy-user-key" }),
      "utf8",
    );
    fs.writeFileSync(path.join(sb.agentDir, "AGENTS.md"), "# My Personal Global Rules\n- Always answer concisely.\n", "utf8");
    fs.writeFileSync(path.join(sb.agentDir, "APPEND_SYSTEM.md"), "# My Extra System Note\n", "utf8");
    fs.writeFileSync(
      ponytailCfg,
      JSON.stringify({ defaultMode: "ultra", customRule: "keep-me" }, null, 2),
      "utf8",
    );
    const rtPath = path.join(sb.agentDir, "agents", "red-team.md");
    const rtOrig = fs.readFileSync(rtPath, "utf8");
    fs.writeFileSync(
      rtPath,
      rtOrig
        .replace(/^tools:\s*(.+)$/m, "tools: $1, my_custom_tool")
        .replace(/^---\n([\s\S]*?)\n---/, "---\n$1\nmodel: custom/my-strong-auditor\n---") +
        "\n<!-- stale body -->\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sb.agentDir, "agents", "my-custom-helper.md"),
      "---\nname: my-custom-helper\ndescription: User custom agent\n---\nHelp.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sb.agentDir, "workflow-gate.json"),
      JSON.stringify({
        criticMode: "always",
        criticModel: "active",
        criticTimeoutMs: 25000,
        openrouterApiKey: "sk-or-test-dummy-key",
        customUserFlag: true,
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(sb.agentDir, "web-search.json"),
      JSON.stringify({
        provider: "degoog",
        degoogBaseUrl: "http://10.20.30.40:4444",
        degoogEngines: ["brave", "mojeek"],
        customWebKey: "stay",
      }),
      "utf8",
    );

    // Also modify SYSTEM_CONTRACT.md to verify --upgrade DOES update pi-stack's own contract
    fs.writeFileSync(path.join(sb.agentDir, "pi-stack", "SYSTEM_CONTRACT.md"), "OLD CONTRACT\n", "utf8");

    // 3. Run --upgrade -> updates pi-stack contract/roles while preserving ALL user customizations!
    runScript(INSTALL_SH, ["--upgrade", "--skip-web-config"], sb.env);

    // pi-stack contract updated
    const upgradedContract = fs.readFileSync(path.join(sb.agentDir, "pi-stack", "SYSTEM_CONTRACT.md"), "utf8");
    assert.match(upgradedContract, /Operating Contract: Decision-Driven Pi Stack/);

    // User's AGENTS.md & APPEND_SYSTEM.md 100% intact
    assert.equal(
      fs.readFileSync(path.join(sb.agentDir, "AGENTS.md"), "utf8"),
      "# My Personal Global Rules\n- Always answer concisely.\n",
    );
    assert.equal(
      fs.readFileSync(path.join(sb.agentDir, "APPEND_SYSTEM.md"), "utf8"),
      "# My Extra System Note\n",
    );

    // Ponytail preserved user customizations + kept missing defaults
    const upgradedPonytail = JSON.parse(fs.readFileSync(ponytailCfg, "utf8"));
    assert.equal(upgradedPonytail.defaultMode, "ultra");
    assert.equal(upgradedPonytail.customRule, "keep-me");
    assert.equal(upgradedPonytail.quietStartup, true);

    // Subagent role prompt updated (stale body gone), user's pinned model AND custom tools preserved, custom agent intact!
    const upgradedRt = fs.readFileSync(rtPath, "utf8");
    assert.doesNotMatch(upgradedRt, /stale body/);
    assert.match(upgradedRt, /^model:\s*custom\/my-strong-auditor$/m);
    assert.match(upgradedRt, /^tools:.*\bctx_search\b/m);
    assert.match(upgradedRt, /^tools:.*\bmy_custom_tool\b/m);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "agents", "my-custom-helper.md")), true);

    // workflow-gate.json preserved all user fields including extra custom key
    const upgradedWg = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "workflow-gate.json"), "utf8"));
    assert.equal(upgradedWg.criticMode, "always");
    assert.equal(upgradedWg.criticModel, "active");
    assert.equal(upgradedWg.criticTimeoutMs, 25000);
    assert.equal(upgradedWg.openrouterApiKey, "sk-or-test-dummy-key");
    assert.equal(upgradedWg.customUserFlag, true);

    // hashline-edit.json, worktree-helper.json & creative-assets.json preserved user's settings on --upgrade!
    const upgradedHashline = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "hashline-edit.json"), "utf8"));
    assert.equal(upgradedHashline.enabled, false);
    const upgradedWt = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "worktree-helper.json"), "utf8"));
    assert.equal(upgradedWt.enabled, false);
    const upgradedCreative = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "creative-assets.json"), "utf8"));
    assert.equal(upgradedCreative.imageProvider, "openrouter");
    assert.equal(upgradedCreative.meshyApiKey, "test-meshy-user-key");

    // web-search.json untouched on --upgrade --skip-web-config
    const upgradedWs = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "web-search.json"), "utf8"));
    assert.equal(upgradedWs.degoogBaseUrl, "http://10.20.30.40:4444");
    assert.deepEqual(upgradedWs.degoogEngines, ["brave", "mojeek"]);
    assert.equal(upgradedWs.customWebKey, "stay");

    // Passing explicit --degoog-url on --upgrade updates URL while STILL preserving custom degoogEngines!
    runScript(INSTALL_SH, ["--upgrade", "--degoog-url", "http://10.0.0.9:4444"], sb.env);
    const upgradedWs2 = JSON.parse(fs.readFileSync(path.join(sb.agentDir, "web-search.json"), "utf8"));
    assert.equal(upgradedWs2.degoogBaseUrl, "http://10.0.0.9:4444");
    assert.deepEqual(upgradedWs2.degoogEngines, ["brave", "mojeek"]);
    assert.equal(upgradedWs2.customWebKey, "stay");

    // 4. restore.sh restores original baseline cleanly and removes pi-stack/
    runScript(RESTORE_SH, ["--yes"], sb.env);
    assert.equal(fs.readFileSync(path.join(sb.agentDir, "SYSTEM.md"), "utf8"), "OLD SYSTEM\n");
    assert.equal(fs.readFileSync(path.join(sb.agentDir, "APPEND_SYSTEM.md"), "utf8"), "OLD APPEND\n");
    assert.equal(fs.readFileSync(path.join(sb.agentDir, "AGENTS.md"), "utf8"), "OLD AGENTS\n");
    assert.equal(fs.existsSync(path.join(sb.agentDir, "pi-stack")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "hashline-edit.json")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "worktree-helper.json")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "creative-assets.json")), false);
  });

  test("--upgrade migrates unmodified legacy pi-stack AGENTS.md/APPEND_SYSTEM.md while keeping customized ones", () => {
    const sb = mkSandbox("legacy-migration");

    // Simulate an older pi-stack install:
    // - unmodified legacy APPEND_SYSTEM.md (should be migrated away)
    // - legacy AGENTS.md WITH a custom user section added (should be preserved!)
    fs.writeFileSync(
      path.join(sb.agentDir, "APPEND_SYSTEM.md"),
      "# Operating Contract: Decision-Driven Pi Stack\n\n## 1. Mandatory Decision Gate\nOld text.\n\n## 2. Task-Triggered Skills\nOld.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sb.agentDir, "AGENTS.md"),
      "# Global Agent Notes\n\n## Decision-Driven Workflow Gate\nOld.\n\n## My Custom Team Rules\n- Never touch legacy billing.\n",
      "utf8",
    );

    runScript(INSTALL_SH, ["--upgrade", "--skip-web-config"], sb.env);

    // Unmodified legacy APPEND_SYSTEM.md migrated away -> replaced by pi-stack/SYSTEM_CONTRACT.md
    assert.equal(fs.existsSync(path.join(sb.agentDir, "APPEND_SYSTEM.md")), false);
    assert.equal(fs.existsSync(path.join(sb.agentDir, "pi-stack", "SYSTEM_CONTRACT.md")), true);

    // Customized AGENTS.md preserved untouched!
    assert.equal(fs.existsSync(path.join(sb.agentDir, "AGENTS.md")), true);
    assert.match(fs.readFileSync(path.join(sb.agentDir, "AGENTS.md"), "utf8"), /My Custom Team Rules/);
  });
});
