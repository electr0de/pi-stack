#!/usr/bin/env bash
# End-to-end isolated container test for Pi Optimized Stack.
# Runs the REAL install.sh (all 7 npm packages, universal skills, graphifyy CLI,
# smart settings merge, degoog web-search.json wiring) and restore.sh --full
# inside a disposable Podman/Docker container with this repo mounted READ-ONLY (:ro).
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
echo "==> Building disposable test image ($IMAGE_NAME)..."
"$RUNTIME" build -f "$SCRIPT_DIR/Dockerfile.test" -t "$IMAGE_NAME" "$SCRIPT_DIR"

echo "==> Running full isolated install + verification + restore test..."
"$RUNTIME" run --rm \
  -v "$SCRIPT_DIR:/stack:ro" \
  "$IMAGE_NAME" \
  bash -euo pipefail -c '
    echo "--- [1/5] Seeding simulated friend pre-existing Pi setup ---"
    mkdir -p "$HOME/.pi/agent/skills/graphify" "$HOME/.config/ponytail"
    printf "FRIEND ORIGINAL SYSTEM PROMPT\n" > "$HOME/.pi/agent/SYSTEM.md"
    printf "FRIEND ORIGINAL AGENTS NOTES\n" > "$HOME/.pi/agent/AGENTS.md"
    printf "FRIEND OLD GRAPHIFY SKILL\n" > "$HOME/.pi/agent/skills/graphify/SKILL.md"
    printf "{\"defaultMode\":\"full\"}\n" > "$HOME/.config/ponytail/config.json"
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

    echo "--- [2/5] Running REAL /stack/install.sh (full packages + skills + graphifyy + degoog web-search.json) ---"
    /stack/install.sh --yes --auto-degoog --dry-run
    /stack/install.sh --yes --degoog-url http://127.0.0.1:4444 --skip-packages --skip-skills --skip-graphify >/dev/null
    grep -q "\"127.0.0.1/32\"" "$HOME/.pi/agent/web-search.json" && echo "OK: loopback degoog SSRF range wired"
    /stack/restore.sh --yes >/dev/null
    rm -rf "$HOME/.pi/agent/backups"/pi-stack-preinstall-*

    /stack/install.sh --yes --degoog-url http://10.0.0.5:4444

    echo "--- [3/5] Verifying installed stack ---"
    export PATH="$HOME/.local/bin:$PATH"
    test ! -e "$HOME/.pi/agent/SYSTEM.md" && echo "OK: SYSTEM.md moved to backup"
    test ! -e "$HOME/.pi/agent/skills/graphify" && echo "OK: duplicate graphify removed"
    test -f "$HOME/.pi/agent/APPEND_SYSTEM.md" && echo "OK: APPEND_SYSTEM.md"
    test -f "$HOME/.pi/agent/AGENTS.md" && echo "OK: AGENTS.md"
    test -f "$HOME/.pi/agent/extensions/lazy-browser-tools.ts" && echo "OK: lazy-browser-tools.ts"
    test -f "$HOME/.pi/agent/extensions/workflow-gate.ts" && echo "OK: workflow-gate.ts"
    test -f "$HOME/.pi/agent/skills/research-bridge/SKILL.md" && echo "OK: research-bridge"
    test -f "$HOME/.agents/skills/impeccable/SKILL.md" && echo "OK: impeccable installed"
    test -f "$HOME/.agents/skills/deep-research/SKILL.md" && echo "OK: deep-research installed"
    test "$(ls "$HOME/.pi/agent/agents/"*.md | wc -l)" -eq 6 && echo "OK: 6 subagents"

    node -e '\''
      const fs = require("fs");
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
      if (!Array.isArray(ws.searchRouting?.fallbackOn) || ws.searchRouting.fallbackOn.length === 0) {
        throw new Error("web-search.json searchRouting.fallbackOn missing");
      }
      if (!Array.isArray(ws.ssrf?.allowRanges) || !ws.ssrf.allowRanges.includes("10.0.0.5/32")) {
        throw new Error("web-search.json ssrf.allowRanges missing 10.0.0.5/32");
      }
      if (srcs.indexOf("npm:@dietrichgebert/ponytail") > srcs.indexOf("npm:graphify-pi")) {
        throw new Error("ponytail must precede graphify-pi");
      }
      const psp = s.packages.find(p => typeof p === "object" && p.source === "npm:pi-superpowers-plus");
      if (!psp || !Array.isArray(psp.extensions) || psp.extensions.includes("extensions/workflow-monitor.ts")) {
        throw new Error("pi-superpowers-plus must exclude workflow-monitor.ts");
      }
      const p = JSON.parse(fs.readFileSync(process.env.HOME + "/.config/ponytail/config.json", "utf8"));
      if (p.defaultMode !== "off") throw new Error("ponytail defaultMode must be off");
      console.log("OK: settings.json smart-merge & ponytail config verified");
    '\''

    grep -q "fetch_content" "$HOME/.pi/agent/agents/researcher.md" && echo "OK: researcher.md updated for pi-web-access"
    pi list
    python3 "$HOME/.agents/skills/deep-research/scripts/validate_report.py" --help >/dev/null && echo "OK: deep-research python scripts"

    graphify --version
    mkdir -p /tmp/sample-repo
    printf "def add(a, b):\n    return a + b\n" > /tmp/sample-repo/calc.py
    (cd /tmp/sample-repo && graphify update .)
    test -f /tmp/sample-repo/graphify-out/GRAPH_REPORT.md && echo "OK: graphify CLI built GRAPH_REPORT.md"

    node --experimental-strip-types -e '\''
      import { WorkflowGate } from "/home/tester/.pi/agent/extensions/workflow-gate.ts";
      const g = new WorkflowGate();
      g.onFileMutated("/home/tester/repo/docs/plans/a-design.md", "/home/tester/repo");
      g.onFileMutated("/home/tester/repo/src/x.js", "/home/tester/repo", "feat/x");
      g.onBashResult("npm test", "1 passed", false, 0);
      g.onSubagentResult({ agent: "red-team" }, { results: [{ agent: "red-team", exitCode: 0 }] }, "Verdict: PASS", false);
      if (!g.state.verified || !g.state.reviewed) throw new Error("workflow-gate check failed");
      console.log("OK: workflow-gate.ts runtime check passed");
    '\''

    echo "--- [4/5] Running /stack/restore.sh --full --yes ---"
    /stack/restore.sh --full --yes

    echo "--- [5/5] Verifying clean full rollback ---"
    grep -qxF "FRIEND ORIGINAL SYSTEM PROMPT" "$HOME/.pi/agent/SYSTEM.md" && echo "OK: SYSTEM.md restored"
    grep -qxF "FRIEND ORIGINAL AGENTS NOTES" "$HOME/.pi/agent/AGENTS.md" && echo "OK: AGENTS.md restored"
    grep -qxF "FRIEND OLD GRAPHIFY SKILL" "$HOME/.pi/agent/skills/graphify/SKILL.md" && echo "OK: old graphify skill restored"
    grep -q "\"defaultMode\":\"full\"" "$HOME/.config/ponytail/config.json" && echo "OK: ponytail config restored"
    test ! -e "$HOME/.pi/agent/APPEND_SYSTEM.md" && echo "OK: APPEND_SYSTEM.md removed"
    test ! -e "$HOME/.pi/agent/web-search.json" && echo "OK: web-search.json removed"
    test ! -e "$HOME/.pi/agent/extensions" && echo "OK: extensions dir removed"
    test ! -e "$HOME/.pi/agent/agents" && echo "OK: agents dir removed"
    test ! -e "$HOME/.agents/skills/impeccable" && echo "OK: impeccable uninstalled"
    test ! -e "$HOME/.agents/skills/deep-research" && echo "OK: deep-research uninstalled"
    ! command -v graphify >/dev/null 2>&1 && echo "OK: graphifyy CLI uninstalled"
    grep -q "npm:friend-custom-pkg" "$HOME/.pi/agent/settings.json" && ! grep -q "context-mode" "$HOME/.pi/agent/settings.json" && echo "OK: settings.json restored"

    echo "============================================================"
    echo " ALL ISOLATED CONTAINER E2E TESTS PASSED!"
    echo "============================================================"
  '