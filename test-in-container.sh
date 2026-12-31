#!/usr/bin/env bash
# End-to-end isolated container test for Pi Optimized Stack.
# Runs the REAL install.sh (fail-fast error path, legacy failed-run artifact archiving & purge,
# baseline preservation, all 7 npm packages, universal skills, graphifyy CLI, PATH wiring,
# smart settings merge, degoog web-search.json wiring) and restore.sh --full inside a
# disposable Podman/Docker container with this repo mounted READ-ONLY (:ro).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE_NAME="pi-stack-test:local"

RUNTIME=""
if command -v podman >/dev/null 2>&1; then
  RUNTIME="podman"
elif command -v docker >/dev/null 2>&1; then
  RUNTIME="docker"
else
  echo "Error: neither podman nor docker found in PATH." >&2
  exit 1
fi

echo "==> Using container runtime: $RUNTIME"
if [ "${REBUILD_IMAGE:-0}" = "1" ] || ! "$RUNTIME" image exists "$IMAGE_NAME" >/dev/null 2>&1; then
  echo "==> Building disposable test image ($IMAGE_NAME)..."
  BUILD_TMP="$(mktemp -d)"
  trap 'rm -rf "$BUILD_TMP"' EXIT
  cp "$SCRIPT_DIR/Dockerfile.test" "$BUILD_TMP/Dockerfile.test"
  "$RUNTIME" build -f "$BUILD_TMP/Dockerfile.test" -t "$IMAGE_NAME" "$BUILD_TMP"
else
  echo "==> Reusing cached disposable test image ($IMAGE_NAME)..."
fi

NET_ARGS=()
if ! "$RUNTIME" run --rm "$IMAGE_NAME" true >/dev/null 2>&1; then
  echo "==> Default container network unavailable (e.g. /dev/net/tun); using --network host for test container."
  NET_ARGS=(--network host)
fi

echo "==> Running full isolated install + failure/recovery + rollback test..."
"$RUNTIME" run --rm "${NET_ARGS[@]}" \
  -v "$SCRIPT_DIR:/stack:ro" \
  "$IMAGE_NAME" \
  bash -euo pipefail -c '
    echo "--- [1/6] Seeding simulated friend pre-existing Pi setup ---"
    mkdir -p "$HOME/.pi/agent/skills/graphify" "$HOME/.config/ponytail"
    printf "FRIEND ORIGINAL SYSTEM PROMPT\n" > "$HOME/.pi/agent/SYSTEM.md"
    printf "FRIEND ORIGINAL AGENTS NOTES\n" > "$HOME/.pi/agent/AGENTS.md"
    printf "FRIEND OLD GRAPHIFY SKILL\n" > "$HOME/.pi/agent/skills/graphify/SKILL.md"
    printf "{\"defaultMode\":\"lite\"}\n" > "$HOME/.config/ponytail/config.json"
    printf "# friend bashrc\nexport EDITOR=vim\n" > "$HOME/.bashrc"
    cat <<EOF > "$HOME/.pi/agent/settings.json"
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-6",
  "theme": "tokyo-night",
  "packages": [
    "npm:friend-custom-pkg",
    "npm:graphify-pi"
  ]
}
EOF

    echo "--- [2/6] Verifying Local-First fail-fast when container runtime is missing ---"
    if /stack/install.sh --yes >/tmp/fail-fast.log 2>&1; then
      echo "ERROR: install.sh --yes should have failed loudly without Docker/Podman!" >&2
      exit 1
    fi
    grep -q "Local self-hosted degoog is the default" /tmp/fail-fast.log && echo "OK: fail-fast error message verified"
    test ! -e "$HOME/.pi/agent/web-search.json" && echo "OK: never silently fell back to public degoog.org"

    echo "--- [3/6] Simulating legacy broken run + verifying failed-run archiving & baseline preservation ---"
    mkdir -p "$HOME/.pi/agent/degoog" \
      "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/pi/skills/graphify" \
      "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/ponytail"
    printf "BROKEN DEGOOG FILE\n" > "$HOME/.pi/agent/degoog/compose.yaml"
    printf "{\"provider\":\"degoog\"}\n" > "$HOME/.pi/agent/web-search.json"
    cp "$HOME/.pi/agent/SYSTEM.md" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/pi/SYSTEM.md"
    cp "$HOME/.pi/agent/AGENTS.md" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/pi/AGENTS.md"
    cp "$HOME/.pi/agent/skills/graphify/SKILL.md" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/pi/skills/graphify/SKILL.md"
    cp "$HOME/.pi/agent/settings.json" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/pi/settings.json"
    cp "$HOME/.config/ponytail/config.json" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/files/ponytail/config.json"
    printf "pi/SYSTEM.md\npi/AGENTS.md\npi/skills\npi/settings.json\nponytail/config.json\n" > "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000/existed.list"
    printf "%s\n" "$HOME/.pi/agent/backups/pi-stack-preinstall-20260101-000000" > "$HOME/.pi/agent/backups/.pi-stack-latest-backup"

    /stack/install.sh --yes --degoog-url http://10.0.0.5:4444
    test ! -e "$HOME/.pi/agent/degoog" && echo "OK: stale broken degoog dir purged"
    LATEST_BK="$(cat "$HOME/.pi/agent/backups/.pi-stack-latest-backup")"
    test -f "$LATEST_BK/failed-run-artifacts/degoog/compose.yaml" && echo "OK: failed-run artifacts archived inside backup"
    grep -q "pi-stack-preinstall-20260101-000000" "$HOME/.pi/agent/backups/.pi-stack-baseline-backup" && echo "OK: original baseline preserved"

    echo "--- [4/6] Verifying installed stack, loopback SSRF, and idempotent re-run ---"
    export PATH="$HOME/.local/bin:$PATH"
    test ! -e "$HOME/.pi/agent/SYSTEM.md" && echo "OK: SYSTEM.md moved to backup"
    test ! -e "$HOME/.pi/agent/APPEND_SYSTEM.md" && echo "OK: APPEND_SYSTEM.md left free for user"
    test ! -e "$HOME/.pi/agent/AGENTS.md" && echo "OK: AGENTS.md moved to backup (free for user)"
    test ! -e "$HOME/.pi/agent/skills/graphify" && echo "OK: duplicate graphify removed"
    test -f "$HOME/.pi/agent/pi-stack/SYSTEM_CONTRACT.md" && echo "OK: pi-stack/SYSTEM_CONTRACT.md"
    test -f "$HOME/.pi/agent/extensions/lazy-browser-tools.ts" && echo "OK: lazy-browser-tools.ts"
    test -f "$HOME/.pi/agent/extensions/workflow-gate.ts" && echo "OK: workflow-gate.ts"
    test -f "$HOME/.pi/agent/extensions/hashline-edit.ts" && echo "OK: hashline-edit.ts"
    test -f "$HOME/.pi/agent/extensions/worktree-helper.ts" && echo "OK: worktree-helper.ts"
    test -f "$HOME/.pi/agent/extensions/lib/repo-profile.ts" && echo "OK: lib/repo-profile.ts"
    test -f "$HOME/.pi/agent/extensions/lib/decision-judge.ts" && echo "OK: lib/decision-judge.ts"
    test -f "$HOME/.pi/agent/extensions/lib/hashline.ts" && echo "OK: lib/hashline.ts"
    test -f "$HOME/.pi/agent/extensions/lib/worktree.ts" && echo "OK: lib/worktree.ts"
    test -f "$HOME/.pi/agent/workflow-gate.json" && echo "OK: workflow-gate.json"
    test -f "$HOME/.pi/agent/hashline-edit.json" && echo "OK: hashline-edit.json"
    test -f "$HOME/.pi/agent/worktree-helper.json" && echo "OK: worktree-helper.json"
    test -f "$HOME/.pi/agent/skills/research-bridge/SKILL.md" && echo "OK: research-bridge"
    test -f "$HOME/.agents/skills/impeccable/SKILL.md" && echo "OK: impeccable installed"
    test -f "$HOME/.agents/skills/deep-research/SKILL.md" && echo "OK: deep-research installed"
    test "$(ls "$HOME/.pi/agent/agents/"*.md | wc -l)" -eq 6 && echo "OK: 6 subagents"

    node -e '\''
      const fs = require("fs");
      const st = JSON.parse(fs.readFileSync(process.env.HOME + "/.pi/agent/.pi-stack-state.json", "utf8"));
      if (st.status !== "installed") throw new Error("state must be installed");
      const s = JSON.parse(fs.readFileSync(process.env.HOME + "/.pi/agent/settings.json", "utf8"));
      if (s.defaultProvider !== "anthropic" || s.defaultModel !== "claude-sonnet-4-6" || s.theme !== "tokyo-night") {
        throw new Error("Pre-existing settings lost!");
      }
      const srcs = s.packages.map(p => typeof p === "string" ? p : p.source);
      for (const req of [
        "npm:pi-web-access", "npm:pi-chrome-dev-tools",
        "npm:context-mode", "npm:@dietrichgebert/ponytail", "npm:graphify-pi",
        "npm:pi-superpowers-plus", "npm:@insaidermobile-ux/pi-security-review",
        "npm:friend-custom-pkg"
      ]) {
        if (!srcs.includes(req)) throw new Error("Missing package in settings.json: " + req);
      }
      const ws = JSON.parse(fs.readFileSync(process.env.HOME + "/.pi/agent/web-search.json", "utf8"));
      if (ws.provider !== "degoog" || ws.degoogBaseUrl !== "http://10.0.0.5:4444" || ws.allowHttpBaseUrls !== true) {
        throw new Error("web-search.json degoog fields invalid");
      }
      if (!Array.isArray(ws.ssrf?.allowRanges) || !ws.ssrf.allowRanges.includes("10.0.0.5/32")) {
        throw new Error("web-search.json ssrf.allowRanges missing 10.0.0.5/32");
      }
      const psp = s.packages.find(p => typeof p === "object" && p.source === "npm:pi-superpowers-plus");
      if (!psp || !Array.isArray(psp.extensions) || psp.extensions.includes("extensions/workflow-monitor.ts")) {
        throw new Error("pi-superpowers-plus must exclude workflow-monitor.ts");
      }
      const p = JSON.parse(fs.readFileSync(process.env.HOME + "/.config/ponytail/config.json", "utf8"));
      if (p.defaultMode !== "full") throw new Error("ponytail defaultMode must be full");
      console.log("OK: settings.json, state.json, web-search.json, & ponytail verified");
    '\''

    # Verify loopback + public explicit opt-out + idempotent re-run
    /stack/install.sh --yes --degoog-url http://127.0.0.1:4444 --skip-packages --skip-skills --skip-graphify >/dev/null
    grep -q "\"127.0.0.1/32\"" "$HOME/.pi/agent/web-search.json" && echo "OK: loopback degoog SSRF range wired"
    /stack/install.sh --yes --public-degoog --skip-packages --skip-skills --skip-graphify >/dev/null
    ! grep -q "degoogBaseUrl" "$HOME/.pi/agent/web-search.json" && echo "OK: --public-degoog explicit opt-out verified"

    pi list >/dev/null && echo "OK: pi list"
    python3 "$HOME/.agents/skills/deep-research/scripts/validate_report.py" --help >/dev/null && echo "OK: deep-research python scripts"
    graphify --version
    mkdir -p /tmp/sample-repo
    printf "def add(a, b):\n    return a + b\n" > /tmp/sample-repo/calc.py
    (cd /tmp/sample-repo && graphify update .)
    test -f /tmp/sample-repo/graphify-out/GRAPH_REPORT.md && echo "OK: graphify CLI built GRAPH_REPORT.md"

    node --experimental-strip-types -e '\''
      import { WorkflowGate } from "/home/tester/.pi/agent/extensions/workflow-gate.ts";
      import { discoverRepoProfile, isNoOpCommand } from "/home/tester/.pi/agent/extensions/lib/repo-profile.ts";
      const g = new WorkflowGate();
      if (g.checkToolCall("edit", { path: "/home/tester/repo/src/x.js" }, "/home/tester/repo")?.gate !== "triage") {
        throw new Error("workflow-gate must require triage before edit");
      }
      g.applyTriageDecision({
        kind: "trivial_fix", needsBrainstorm: false, needsBrowserVerify: false, needsRedTeam: true,
        skillsToLoad: [], testCommand: "npm test", verifyMethod: "tests", libraryCheck: "none", reason: "test"
      });
      g.onFileMutated("/home/tester/repo/src/x.js", "/home/tester/repo", "feat/x");
      g.onBashResult("npm test", "1 passed", false, 0);
      g.onSubagentResult({ agent: "red-team" }, { results: [{ agent: "red-team", exitCode: 0 }] }, "Verdict: PASS", false);
      if (!g.state.verified || !g.state.reviewed || !isNoOpCommand(":")) throw new Error("workflow-gate check failed");
      discoverRepoProfile("/tmp/sample-repo");
      console.log("OK: workflow-gate.ts + lib runtime check passed");
    '\''

    echo "--- [5/6] Running config-only /stack/restore.sh --yes (verifying baseline preserved) then --full --yes ---"
    /stack/restore.sh --yes
    test -f "$HOME/.pi/agent/backups/.pi-stack-baseline-backup" && echo "OK: baseline pointer preserved after config-only restore"
    /stack/restore.sh --full --yes

    echo "--- [6/6] Verifying clean full baseline rollback ---"
    grep -qxF "FRIEND ORIGINAL SYSTEM PROMPT" "$HOME/.pi/agent/SYSTEM.md"
    grep -qxF "FRIEND ORIGINAL AGENTS NOTES" "$HOME/.pi/agent/AGENTS.md"
    grep -qxF "FRIEND OLD GRAPHIFY SKILL" "$HOME/.pi/agent/skills/graphify/SKILL.md"
    grep -q "\"defaultMode\":\"lite\"" "$HOME/.config/ponytail/config.json"
    grep -q "npm:friend-custom-pkg" "$HOME/.pi/agent/settings.json"
    ! grep -q "context-mode" "$HOME/.pi/agent/settings.json"
    test ! -e "$HOME/.pi/agent/APPEND_SYSTEM.md"
    test ! -e "$HOME/.pi/agent/pi-stack"
    test ! -e "$HOME/.pi/agent/extensions/lib"
    test ! -e "$HOME/.pi/agent/workflow-gate"
    test ! -e "$HOME/.pi/agent/workflow-gate.json"
    test ! -e "$HOME/.pi/agent/hashline-edit.json"
    test ! -e "$HOME/.pi/agent/worktree-helper.json"
    test ! -e "$HOME/.pi/agent/web-search.json"
    test ! -e "$HOME/.pi/agent/.pi-stack-state.json"
    test ! -e "$HOME/.agents/skills/impeccable"
    test ! -e "$HOME/.agents/skills/deep-research"
    ! command -v graphify >/dev/null 2>&1
    echo "OK: all baseline files and removals verified"

    echo "============================================================"
    echo " ALL ISOLATED CONTAINER E2E TESTS PASSED!"
    echo "============================================================"
  '