#!/usr/bin/env bash
# Pi Optimized Stack Health Check (Read-Only)
# Verifies tools, PATH/CLN collisions, Pi auth & packages, extensions, subagents,
# skills, Ponytail, Decision Model critic, degoog web search, backups, and hygiene.
set -euo pipefail

PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"
BACKUPS_ROOT="$PI_AGENT_DIR/backups"
BASELINE_PTR="$BACKUPS_ROOT/.pi-stack-baseline-backup"
STATE_FILE="$PI_AGENT_DIR/.pi-stack-state.json"

OFFLINE=0
LIVE_SEARCH=0
JSON_OUT=0
QUIET=0

usage() {
  cat <<'EOF'
Usage: ./healthcheck.sh [options]

Read-only health check for pi-stack. Checks tools, PATH/CLN collisions, Pi auth,
installed packages and load order, extensions, subagents, skills, Ponytail,
Decision Model critic, degoog search connectivity, and backup integrity.

Options:
  --offline       Skip network probes (OpenRouter key check & degoog HTTP probes)
  --live-search   Also run a live test query against degoog to verify real results
  --json          Output machine-readable JSON instead of human-readable report
  -q, --quiet     Only print warnings, failures, and the final summary
  -h, --help      Show this help message

Exit codes:
  0  All critical checks passed (warnings allowed)
  1  One or more checks failed
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --offline) OFFLINE=1 ;;
    --live-search) LIVE_SEARCH=1 ;;
    --json) JSON_OUT=1 ;;
    -q|--quiet) QUIET=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
  shift
done

resolve_web_search_cfg() {
  if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
    echo "$PI_CODING_AGENT_DIR/web-search.json"
  elif [ -n "${XDG_CONFIG_HOME:-}" ]; then
    if [ -f "$XDG_CONFIG_HOME/pi/web-search.json" ]; then
      echo "$XDG_CONFIG_HOME/pi/web-search.json"
    elif [ -f "$HOME/.pi/web-search.json" ]; then
      echo "$HOME/.pi/web-search.json"
    else
      echo "$XDG_CONFIG_HOME/pi/web-search.json"
    fi
  elif [ -f "$HOME/.pi/agent/web-search.json" ]; then
    echo "$HOME/.pi/agent/web-search.json"
  elif [ -f "$HOME/.pi/web-search.json" ]; then
    echo "$HOME/.pi/web-search.json"
  else
    echo "$HOME/.pi/agent/web-search.json"
  fi
}

is_real_pi_cli() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  local first_line
  first_line="$("$bin" --version 2>/dev/null | head -n 1 || true)"
  [[ "$first_line" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || return 1
  return 0
}

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0
INFO_COUNT=0
RESULTS_TMP="$(mktemp)"
trap 'rm -f "$RESULTS_TMP"' EXIT

record_check() {
  local section="$1"
  local status="$2"   # PASS | WARN | FAIL | INFO
  local name="$3"
  local detail="$4"
  local hint="${5:-}"

  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    WARN) WARN_COUNT=$((WARN_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    INFO) INFO_COUNT=$((INFO_COUNT + 1)) ;;
  esac

  printf '%s\t%s\t%s\t%s\t%s\n' "$section" "$status" "$name" "$detail" "$hint" >> "$RESULTS_TMP"

  if [ "$JSON_OUT" -eq 1 ]; then
    return 0
  fi
  if [ "$QUIET" -eq 1 ] && { [ "$status" = "PASS" ] || [ "$status" = "INFO" ]; }; then
    return 0
  fi

  local tag
  case "$status" in
    PASS) tag="\033[1;32m[PASS]\033[0m" ;;
    WARN) tag="\033[1;33m[WARN]\033[0m" ;;
    FAIL) tag="\033[1;31m[FAIL]\033[0m" ;;
    INFO) tag="\033[1;34m[INFO]\033[0m" ;;
  esac
  printf "  %b %-26s %s\n" "$tag" "$name" "$detail"
  if [ -n "$hint" ]; then
    printf "         \033[2m-> %s\033[0m\n" "$hint"
  fi
}

section_header() {
  local title="$1"
  if [ "$JSON_OUT" -eq 0 ] && [ "$QUIET" -eq 0 ]; then
    printf "\n\033[1m%s\033[0m\n" "$title"
  fi
}

if [ "$JSON_OUT" -eq 0 ] && [ "$QUIET" -eq 0 ]; then
  echo "==========================================================================="
  echo " pi-stack Health Check"
  echo "==========================================================================="
fi

# ---------------------------------------------------------------------------
# 1. Core Tools & PATH
# ---------------------------------------------------------------------------
section_header "1. Core Tools & PATH"

PI_PATH_BIN="$(command -v pi 2>/dev/null || true)"
PI_BIN=""
PI_VER=""
PI_CANDIDATES=()
[ -n "$PI_PATH_BIN" ] && PI_CANDIDATES+=("$PI_PATH_BIN")
PI_CANDIDATES+=("$HOME/.local/bin/pi" "$HOME/.npm-global/bin/pi")
for cand in "${PI_CANDIDATES[@]}"; do
  if is_real_pi_cli "$cand"; then
    PI_BIN="$cand"
    PI_VER="$("$cand" --version 2>/dev/null | head -n 1)"
    break
  fi
done
if [ -z "$PI_BIN" ] && command -v npm >/dev/null 2>&1; then
  NPM_PREFIX="$(npm prefix -g 2>/dev/null || true)"
  if [ -n "$NPM_PREFIX" ] && is_real_pi_cli "$NPM_PREFIX/bin/pi"; then
    PI_BIN="$NPM_PREFIX/bin/pi"
    PI_VER="$("$PI_BIN" --version 2>/dev/null | head -n 1)"
  fi
fi

if [ -n "$PI_BIN" ]; then
  PI_MAJ="$(echo "$PI_VER" | cut -d. -f1)"
  PI_MIN="$(echo "$PI_VER" | cut -d. -f2)"
  if [ -n "$PI_PATH_BIN" ] && [ "$PI_PATH_BIN" != "$PI_BIN" ] && ! is_real_pi_cli "$PI_PATH_BIN"; then
    record_check "tools" "WARN" "pi CLI" "$PI_VER at $PI_BIN, but PATH resolves 'pi' to $PI_PATH_BIN (e.g. Linux CLN math utility)" "Put $(dirname "$PI_BIN") before $(dirname "$PI_PATH_BIN") in your shell PATH"
  elif [ "$PI_MAJ" -gt 1 ] || { [ "$PI_MAJ" -eq 1 ] && [ "$PI_MIN" -ge 6 ]; }; then
    record_check "tools" "PASS" "pi CLI" "$PI_VER ($PI_BIN)"
  else
    record_check "tools" "WARN" "pi CLI" "$PI_VER is older than recommended 1.6.0 ($PI_BIN)" "Upgrade from legacy @mariozechner/pi-coding-agent: npm uninstall -g @mariozechner/pi-coding-agent && npm install -g @earendil-works/pi-coding-agent"
  fi
elif [ -n "$PI_PATH_BIN" ]; then
  record_check "tools" "FAIL" "pi CLI" "$PI_PATH_BIN is NOT Pi coding agent (likely Linux CLN math utility)" "Install Pi: npm install -g @earendil-works/pi-coding-agent and put npm's global bin before /usr/bin in PATH"
else
  record_check "tools" "FAIL" "pi CLI" "not found" "Install Pi: npm install -g @earendil-works/pi-coding-agent"
fi

if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v | sed 's/^v//')"
  NODE_MAJ="$(echo "$NODE_VER" | cut -d. -f1)"
  NODE_MIN="$(echo "$NODE_VER" | cut -d. -f2)"
  if [ "$NODE_MAJ" -gt 24 ] || { [ "$NODE_MAJ" -eq 24 ] && [ "$NODE_MIN" -ge 15 ]; }; then
    record_check "tools" "PASS" "Node.js" "$NODE_VER"
  else
    record_check "tools" "FAIL" "Node.js" "$NODE_VER (requires >= 24.15)" "Upgrade Node.js to >= 24.15"
  fi
else
  record_check "tools" "FAIL" "Node.js" "not found (required >= 24.15)" "Install Node.js >= 24.15 from https://nodejs.org/"
fi

if command -v npm >/dev/null 2>&1 && command -v npx >/dev/null 2>&1; then
  record_check "tools" "PASS" "npm / npx" "npm $(npm -v 2>/dev/null || echo ok)"
else
  record_check "tools" "FAIL" "npm / npx" "missing" "Install Node.js with npm/npx"
fi

if command -v git >/dev/null 2>&1; then
  record_check "tools" "PASS" "git" "$(git --version 2>/dev/null | awk '{print $3}')"
else
  record_check "tools" "FAIL" "git" "not found" "Install git via your OS package manager"
fi

if command -v python3 >/dev/null 2>&1; then
  record_check "tools" "PASS" "Python 3" "$(python3 --version 2>/dev/null | awk '{print $2}')"
else
  record_check "tools" "WARN" "Python 3" "not found (needed for graphifyy & research validators)" "Install Python 3.9+"
fi

if command -v graphify >/dev/null 2>&1; then
  record_check "tools" "PASS" "graphify CLI" "$(graphify --version 2>/dev/null || echo installed)"
elif [ -x "$HOME/.local/bin/graphify" ]; then
  record_check "tools" "WARN" "graphify CLI" "installed at ~/.local/bin/graphify but not in PATH" "Add ~/.local/bin to your shell PATH"
else
  record_check "tools" "INFO" "graphify CLI" "not installed (optional — per-repo code graphs)" "Install with: uv tool install graphifyy"
fi

GOOGLE_CHROME_BIN=""
ALT_BROWSER_BIN=""
for cb in google-chrome google-chrome-stable; do
  if command -v "$cb" >/dev/null 2>&1; then
    GOOGLE_CHROME_BIN="$cb"
    break
  fi
done
if [ -z "$GOOGLE_CHROME_BIN" ] && [ "$(uname -s)" = "Darwin" ] && [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
  GOOGLE_CHROME_BIN="Google Chrome.app"
fi
if [ -z "$GOOGLE_CHROME_BIN" ]; then
  for cb in chromium chromium-browser brave brave-browser; do
    if command -v "$cb" >/dev/null 2>&1; then
      ALT_BROWSER_BIN="$cb"
      break
    fi
  done
fi

if [ -n "$GOOGLE_CHROME_BIN" ]; then
  if [ "$(uname -s)" = "Linux" ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
    record_check "tools" "INFO" "Browser (Google Chrome)" "$GOOGLE_CHROME_BIN found, but headless Linux (no DISPLAY/WAYLAND_DISPLAY) — chrome_* auto-skipped" "To use browser tools on a server: sudo apt install -y xvfb && xvfb-run -a pi"
  else
    record_check "tools" "PASS" "Browser (Google Chrome)" "$GOOGLE_CHROME_BIN (ready for pi-chrome-dev-tools)"
  fi
elif [ -n "$ALT_BROWSER_BIN" ]; then
  record_check "tools" "INFO" "Browser (Google Chrome)" "found $ALT_BROWSER_BIN, but pi-chrome-dev-tools requires Google Chrome — chrome_* auto-skipped" "Optional: install Google Chrome (and on headless servers run 'xvfb-run -a pi')"
else
  record_check "tools" "INFO" "Browser (Google Chrome)" "not found (optional — chrome_* tools auto-skipped)"
fi

# Stop early if node is missing since remaining checks use node for JSON/HTTP
if ! command -v node >/dev/null 2>&1; then
  if [ "$JSON_OUT" -eq 1 ]; then
    echo '{"error":"node is required to run remaining health checks","pass":'"$PASS_COUNT"',"warn":'"$WARN_COUNT"',"fail":'"$FAIL_COUNT"'}'
  else
    echo ""
    echo "Cannot run JSON/config checks without Node.js."
  fi
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Pi Auth, Settings & Packages
# ---------------------------------------------------------------------------
section_header "2. Pi Auth, Settings & Packages"

AUTH_FILE="$PI_AGENT_DIR/auth.json"
if [ -f "$AUTH_FILE" ]; then
  AUTH_INFO="$(node -e '
    const fs = require("fs");
    const p = process.argv[1];
    try {
      const st = fs.statSync(p);
      const mode = (st.mode & 0o777).toString(8).padStart(3, "0");
      const data = JSON.parse(fs.readFileSync(p, "utf8"));
      const providers = Object.keys(data || {});
      console.log(JSON.stringify({ ok: true, mode, providers }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: e.message }));
    }
  ' "$AUTH_FILE")"
  AUTH_OK="$(node -e 'console.log(JSON.parse(process.argv[1]).ok ? 1 : 0)' "$AUTH_INFO")"
  if [ "$AUTH_OK" -eq 1 ]; then
    AUTH_MODE="$(node -e 'console.log(JSON.parse(process.argv[1]).mode)' "$AUTH_INFO")"
    AUTH_PROVS="$(node -e 'console.log(JSON.parse(process.argv[1]).providers.join(", ") || "none")' "$AUTH_INFO")"
    if [ "$AUTH_MODE" = "600" ] || [ "$AUTH_MODE" = "400" ]; then
      record_check "auth" "PASS" "auth.json" "valid (mode $AUTH_MODE, providers: $AUTH_PROVS)"
    else
      record_check "auth" "WARN" "auth.json" "valid but permissions are $AUTH_MODE (providers: $AUTH_PROVS)" "Restrict permissions: chmod 600 $AUTH_FILE"
    fi
  else
    record_check "auth" "FAIL" "auth.json" "invalid JSON at $AUTH_FILE" "Re-authenticate with: pi auth"
  fi
else
  record_check "auth" "WARN" "auth.json" "not found at $AUTH_FILE" "Run 'pi auth' to configure your LLM provider"
fi

SETTINGS_FILE="$PI_AGENT_DIR/settings.json"
if [ -f "$SETTINGS_FILE" ]; then
  SETTINGS_REPORT="$(node -e '
    const fs = require("fs");
    const path = require("path");
    const settingsPath = process.argv[1];
    const piDir = process.argv[2];
    const out = { valid: false, checks: [] };
    let s;
    try {
      s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      out.valid = true;
    } catch (e) {
      out.error = e.message;
      console.log(JSON.stringify(out));
      process.exit(0);
    }

    const model = s.defaultModel || "";
    const provider = s.defaultProvider || "";
    if (model) {
      out.checks.push(["PASS", "Default model", provider ? `${provider}/${model}` : model, ""]);
    } else {
      out.checks.push(["WARN", "Default model", "not set in settings.json", "Configure a default model inside Pi or via settings.json"]);
    }

    const pkgs = Array.isArray(s.packages) ? s.packages : [];
    const sourceOf = (p) => (typeof p === "string" ? p : p?.source || "");
    const sources = pkgs.map(sourceOf);
    const required = [
      "npm:pi-web-access",
      "npm:pi-chrome-dev-tools",
      "npm:context-mode",
      "npm:@dietrichgebert/ponytail",
      "npm:graphify-pi",
      "npm:pi-superpowers-plus",
      "npm:@insaidermobile-ux/pi-security-review",
    ];
    const missing = required.filter((r) => !sources.includes(r));
    if (missing.length === 0) {
      out.checks.push(["PASS", "Stack packages (config)", `${required.length}/${required.length} configured in settings.json`, ""]);
    } else {
      out.checks.push(["FAIL", "Stack packages (config)", `missing: ${missing.join(", ")}`, "Re-run ./install.sh to install and register missing packages"]);
    }

    const idxCtx = sources.indexOf("npm:context-mode");
    const idxPony = sources.indexOf("npm:@dietrichgebert/ponytail");
    const idxGraph = sources.indexOf("npm:graphify-pi");
    if (idxCtx !== -1 && idxPony !== -1 && idxGraph !== -1) {
      if (idxCtx < idxGraph && idxPony < idxGraph) {
        out.checks.push(["PASS", "Package load order", "context-mode & ponytail load before graphify-pi", ""]);
      } else {
        out.checks.push(["WARN", "Package load order", "graphify-pi loads before context-mode or ponytail", "Re-run ./install.sh to fix package order in settings.json"]);
      }
    }

    const sp = pkgs.find((p) => sourceOf(p) === "npm:pi-superpowers-plus");
    if (sp && typeof sp === "object" && Array.isArray(sp.extensions)) {
      const hasMonitor = sp.extensions.some((e) => String(e).includes("workflow-monitor"));
      if (!hasMonitor) {
        out.checks.push(["PASS", "Superpowers gate", "stock workflow-monitor disabled (workflow-gate active)", ""]);
      } else {
        out.checks.push(["WARN", "Superpowers gate", "stock workflow-monitor is enabled alongside workflow-gate", "Re-run ./install.sh to disable duplicate workflow-monitor"]);
      }
    } else if (sp) {
      out.checks.push(["WARN", "Superpowers gate", "pi-superpowers-plus uses default extensions (workflow-monitor may conflict)", "Re-run ./install.sh to exclude workflow-monitor.ts"]);
    }

    // Check packages on disk under ~/.pi/agent/npm/node_modules (Pi 1.x) or global npm root (legacy Pi 0.x)
    const nmRoot = path.join(piDir, "npm", "node_modules");
    const globalNmRoot = process.argv[3] || "";
    const pkgDirs = required.map((r) => r.replace(/^npm:/, ""));
    const hasInPiDir = (d) => fs.existsSync(path.join(nmRoot, d, "package.json"));
    const hasInGlobal = (d) => Boolean(globalNmRoot) && fs.existsSync(path.join(globalNmRoot, d, "package.json"));
    const missingOnDisk = pkgDirs.filter((d) => !hasInPiDir(d) && !hasInGlobal(d));
    if (missingOnDisk.length === 0) {
      const inPiCount = pkgDirs.filter(hasInPiDir).length;
      const loc = inPiCount === pkgDirs.length ? "~/.pi/agent/npm/node_modules" : (inPiCount === 0 ? globalNmRoot : "mixed (~/.pi/agent/npm & global npm)");
      out.checks.push(["PASS", "Stack packages (disk)", `${pkgDirs.length}/${pkgDirs.length} present in ${loc}`, ""]);
    } else {
      out.checks.push(["FAIL", "Stack packages (disk)", `not installed on disk: ${missingOnDisk.join(", ")}`, "Run ./install.sh (without --skip-packages) to install them"]);
    }

    console.log(JSON.stringify(out));
  ' "$SETTINGS_FILE" "$PI_AGENT_DIR" "$(npm root -g 2>/dev/null || true)")"

  S_VALID="$(node -e 'console.log(JSON.parse(process.argv[1]).valid ? 1 : 0)' "$SETTINGS_REPORT")"
  if [ "$S_VALID" -eq 0 ]; then
    record_check "settings" "FAIL" "settings.json" "invalid JSON" "Restore from backup with ./restore.sh or fix $SETTINGS_FILE"
  else
    while IFS=$'\t' read -r st nm dt hn; do
      [ -z "$st" ] && continue
      record_check "settings" "$st" "$nm" "$dt" "$hn"
    done < <(node -e '
      const r = JSON.parse(process.argv[1]);
      for (const [st, nm, dt, hn] of r.checks) {
        console.log([st, nm, dt, hn].join("\t"));
      }
    ' "$SETTINGS_REPORT")
  fi
else
  record_check "settings" "FAIL" "settings.json" "not found at $SETTINGS_FILE" "Run ./install.sh"
fi

# ---------------------------------------------------------------------------
# 3. Stack Files, Extensions, Subagents & Skills
# ---------------------------------------------------------------------------
section_header "3. Stack Files, Extensions, Subagents & Skills"

if [ -s "$PI_AGENT_DIR/pi-stack/SYSTEM_CONTRACT.md" ]; then
  SZ="$(wc -c < "$PI_AGENT_DIR/pi-stack/SYSTEM_CONTRACT.md" | tr -d ' ')"
  record_check "files" "PASS" "pi-stack/SYSTEM_CONTRACT.md" "present (${SZ} bytes; injected via before_agent_start)"
else
  record_check "files" "FAIL" "pi-stack/SYSTEM_CONTRACT.md" "missing or empty at $PI_AGENT_DIR/pi-stack/SYSTEM_CONTRACT.md" "Re-run ./install.sh --upgrade"
fi

EXT_MISSING=()
for f in workflow-gate.ts lazy-browser-tools.ts hashline-edit.ts worktree-helper.ts lib/repo-profile.ts lib/decision-judge.ts lib/hashline.ts lib/worktree.ts; do
  [ -s "$PI_AGENT_DIR/extensions/$f" ] || EXT_MISSING+=("$f")
done
if [ "${#EXT_MISSING[@]}" -eq 0 ]; then
  record_check "files" "PASS" "Local extensions" "8/8 present (workflow-gate, lazy-browser-tools, hashline-edit, worktree-helper, lib/*)"
else
  record_check "files" "FAIL" "Local extensions" "missing: ${EXT_MISSING[*]}" "Re-run ./install.sh"
fi

AGENT_MISSING=()
AGENT_PINNED=()
for a in implementer spec-reviewer code-reviewer red-team researcher worker; do
  af="$PI_AGENT_DIR/agents/$a.md"
  if [ ! -s "$af" ]; then
    AGENT_MISSING+=("$a")
  elif grep -qE '^model:' "$af"; then
    AGENT_PINNED+=("$a")
  fi
done
if [ "${#AGENT_MISSING[@]}" -gt 0 ]; then
  record_check "files" "FAIL" "Subagents" "missing: ${AGENT_MISSING[*]}" "Re-run ./install.sh"
elif [ "${#AGENT_PINNED[@]}" -gt 0 ]; then
  record_check "files" "WARN" "Subagents" "6/6 present, but hardcoded model: in ${AGENT_PINNED[*]}" "Remove model: lines so subagents inherit defaultModel"
else
  record_check "files" "PASS" "Subagents" "6/6 present (all inherit defaultModel)"
fi

if [ -f "$PONYTAIL_CFG" ]; then
  PONY_MODE="$(node -e '
    try {
      const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(d.defaultMode || d.mode || d.level || "configured");
    } catch { console.log("__INVALID__"); }
  ' "$PONYTAIL_CFG")"
  if [ "$PONY_MODE" = "__INVALID__" ]; then
    record_check "files" "FAIL" "Ponytail config" "invalid JSON at $PONYTAIL_CFG" "Re-run ./install.sh"
  else
    record_check "files" "PASS" "Ponytail config" "valid (mode: $PONY_MODE)"
  fi
else
  record_check "files" "WARN" "Ponytail config" "not found at $PONYTAIL_CFG" "Re-run ./install.sh"
fi

SKILL_MISSING=()
[ -f "$PI_AGENT_DIR/skills/research-bridge/SKILL.md" ] || SKILL_MISSING+=("research-bridge")
[ -f "$AGENTS_SKILLS_DIR/impeccable/SKILL.md" ] || SKILL_MISSING+=("impeccable")
[ -f "$AGENTS_SKILLS_DIR/deep-research/SKILL.md" ] || SKILL_MISSING+=("deep-research")
if [ "${#SKILL_MISSING[@]}" -eq 0 ]; then
  record_check "files" "PASS" "Skills" "3/3 present (research-bridge, impeccable, deep-research)"
else
  record_check "files" "WARN" "Skills" "missing: ${SKILL_MISSING[*]}" "Re-run ./install.sh (without --skip-skills)"
fi

# ---------------------------------------------------------------------------
# 4. Decision Model Critic (workflow-gate.json)
# ---------------------------------------------------------------------------
section_header "4. Decision Model Critic"

WG_CFG="$PI_AGENT_DIR/workflow-gate.json"
if [ -f "$WG_CFG" ]; then
  WG_REPORT="$(node -e '
    const fs = require("fs");
    const wgPath = process.argv[1];
    const authPath = process.argv[2];
    const offline = process.argv[3] === "1";

    (async () => {
      let cfg;
      try {
        cfg = JSON.parse(fs.readFileSync(wgPath, "utf8"));
      } catch (e) {
        console.log(JSON.stringify({ checks: [["FAIL", "workflow-gate.json", `invalid JSON: ${e.message}`, "Re-run ./install.sh"]] }));
        return;
      }

      const checks = [];
      const mode = cfg.criticMode || "shortcuts-only";
      const model = cfg.criticModel || "auto-free";
      const timeout = cfg.criticTimeoutMs || 12000;
      const st = fs.statSync(wgPath);
      const perms = (st.mode & 0o777).toString(8).padStart(3, "0");

      if (cfg.openrouterApiKey && perms !== "600" && perms !== "400") {
        checks.push(["WARN", "workflow-gate.json", `mode=${mode}, model=${model} (perms ${perms} too open for stored key)`, `chmod 600 ${wgPath}`]);
      } else {
        checks.push(["PASS", "workflow-gate.json", `mode=${mode}, model=${model}, timeout=${timeout}ms`, ""]);
      }

      if (mode === "off") {
        checks.push(["INFO", "Critic LLM", "disabled (criticMode=off)", ""]);
        console.log(JSON.stringify({ checks }));
        return;
      }

      const needsOpenRouter = model === "auto-free" || String(model).startsWith("openrouter/");
      if (!needsOpenRouter) {
        checks.push(["PASS", "Critic LLM", `uses ${model === "active" ? "active Pi session model" : model}`, ""]);
        console.log(JSON.stringify({ checks }));
        return;
      }

      // Locate OpenRouter key without ever printing it
      let key = "";
      let keySource = "";
      if (typeof cfg.openrouterApiKey === "string" && cfg.openrouterApiKey.trim()) {
        key = cfg.openrouterApiKey.trim();
        keySource = "workflow-gate.json";
      } else if (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()) {
        key = process.env.OPENROUTER_API_KEY.trim();
        keySource = "OPENROUTER_API_KEY env";
      } else if (fs.existsSync(authPath)) {
        try {
          const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
          const entry = auth?.openrouter;
          const k = typeof entry === "string" ? entry : (entry?.key || entry?.apiKey || entry?.token || "");
          if (typeof k === "string" && k.trim()) {
            key = k.trim();
            keySource = "auth.json (openrouter)";
          }
        } catch {}
      }

      if (!key) {
        if (model === "auto-free") {
          checks.push(["INFO", "Critic OpenRouter key", "not configured — auto-free will fall back to your active Pi model", "Optional: re-run ./install.sh to add a free OpenRouter key"]);
        } else {
          checks.push(["FAIL", "Critic OpenRouter key", `model=${model} requires OpenRouter key, but none found`, "Re-run ./install.sh or set OPENROUTER_API_KEY"]);
        }
        console.log(JSON.stringify({ checks }));
        return;
      }

      if (offline) {
        checks.push(["PASS", "Critic OpenRouter key", `present via ${keySource} (live check skipped: --offline)`, ""]);
        console.log(JSON.stringify({ checks }));
        return;
      }

      const t0 = Date.now();
      try {
        const r = await fetch("https://openrouter.ai/api/v1/auth/key", {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(5000),
        });
        const ms = Date.now() - t0;
        if (r.ok) {
          checks.push(["PASS", "Critic OpenRouter key", `valid via ${keySource} (${ms}ms)`, ""]);
        } else if (r.status === 401 || r.status === 403) {
          checks.push(["FAIL", "Critic OpenRouter key", `rejected by OpenRouter (HTTP ${r.status}) via ${keySource}`, "Re-run ./install.sh to enter a valid OpenRouter key"]);
        } else {
          checks.push(["WARN", "Critic OpenRouter key", `OpenRouter returned HTTP ${r.status} (${ms}ms)`, "Check OpenRouter status or try again later"]);
        }
      } catch (e) {
        checks.push(["WARN", "Critic OpenRouter key", `network check failed (${e.name || "error"})`, "Check internet connectivity or run with --offline"]);
      }

      console.log(JSON.stringify({ checks }));
    })();
  ' "$WG_CFG" "$AUTH_FILE" "$OFFLINE")"

  while IFS=$'\t' read -r st nm dt hn; do
    [ -z "$st" ] && continue
    record_check "critic" "$st" "$nm" "$dt" "$hn"
  done < <(node -e '
    const r = JSON.parse(process.argv[1]);
    for (const [st, nm, dt, hn] of r.checks) {
      console.log([st, nm, dt, hn].join("\t"));
    }
  ' "$WG_REPORT")
else
  record_check "critic" "WARN" "workflow-gate.json" "not found (defaults to shortcuts-only / auto-free)" "Run ./install.sh to create explicit config"
fi

# ---------------------------------------------------------------------------
# 5. Web Search (degoog)
# ---------------------------------------------------------------------------
section_header "5. Web Search (degoog)"

WEB_CFG="$(resolve_web_search_cfg)"
if [ -f "$WEB_CFG" ]; then
  WEB_REPORT="$(node -e '
    const fs = require("fs");
    const cfgPath = process.argv[1];
    const offline = process.argv[2] === "1";
    const liveSearch = process.argv[3] === "1";

    (async () => {
      let cfg;
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      } catch (e) {
        console.log(JSON.stringify({ checks: [["FAIL", "web-search.json", `invalid JSON: ${e.message}`, "Re-run ./install.sh"]] }));
        return;
      }

      const checks = [];
      const provider = cfg.provider || "";
      const baseUrl = (cfg.degoogBaseUrl || "https://degoog.org").replace(/\/+$/, "");
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl);
      const isPublic = baseUrl === "https://degoog.org";
      const modeLabel = isLocal ? "local" : (isPublic ? "public" : "remote");

      if (provider !== "degoog") {
        checks.push(["WARN", "web-search.json", `provider is "${provider || "unset"}" (expected "degoog") at ${cfgPath}`, "Re-run ./install.sh to configure degoog"]);
      } else {
        checks.push(["PASS", "web-search.json", `provider=degoog (${modeLabel}: ${baseUrl})`, ""]);
      }

      if (offline) {
        checks.push(["INFO", "degoog connectivity", "skipped (--offline)", ""]);
        console.log(JSON.stringify({ checks }));
        return;
      }

      const t0 = Date.now();
      let reachable = false;
      let engineCount = null;
      let realEngineCount = null;
      let webEngineCount = null;
      let errMsg = "";
      try {
        const r = await fetch(`${baseUrl}/api/engines`, { signal: AbortSignal.timeout(5000) });
        if (r.ok) {
          const d = await r.json();
          if (Array.isArray(d?.engines)) {
            reachable = true;
            engineCount = d.engines.length;
            const real = d.engines.filter((e) => e?.id && e.id !== "degoog-engine");
            realEngineCount = real.length;
            webEngineCount = real.filter(
              (e) => Array.isArray(e.searchTypes) && e.searchTypes.includes("web"),
            ).length;
          }
        } else {
          errMsg = `HTTP ${r.status}`;
        }
      } catch (e) {
        errMsg = e.cause?.code || e.name || "unreachable";
      }

      if (!reachable) {
        try {
          const r2 = await fetch(`${baseUrl}/readyz`, { signal: AbortSignal.timeout(4000) });
          if (r2.ok) reachable = true;
        } catch {}
      }
      const ms = Date.now() - t0;

      if (reachable) {
        if (realEngineCount === 0 || webEngineCount === 0) {
          const fixHint = isLocal
            ? "Run: node ~/.pi/agent/degoog/bootstrap-degoog.mjs (or ./install.sh --upgrade)"
            : `Open ${baseUrl}/settings to install and enable search engine extensions`;
          checks.push([
            "WARN",
            "degoog endpoint",
            `reachable (${ms}ms) but 0 web search engines installed`,
            fixHint,
          ]);
        } else {
          const engNote =
            realEngineCount !== null
              ? `, ${realEngineCount} engines (${webEngineCount} web)`
              : engineCount !== null
                ? `, ${engineCount} engines`
                : "";
          checks.push(["PASS", "degoog endpoint", `healthy (${ms}ms${engNote})`, ""]);
        }
      } else {
        const hint = isLocal
          ? "Start local degoog: cd ~/.pi/agent/degoog && docker compose up -d (or podman-compose up -d)"
          : `Check that ${baseUrl} is running and reachable from this host`;
        checks.push(["FAIL", "degoog endpoint", `unreachable at ${baseUrl} (${errMsg || "no response"})`, hint]);
      }

      if (reachable && liveSearch) {
        const st0 = Date.now();
        try {
          const sr = await fetch(`${baseUrl}/api/search`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: "pi coding agent", type: "web", page: 1 }),
            signal: AbortSignal.timeout(15000),
          });
          const sms = Date.now() - st0;
          if (sr.ok) {
            const sd = await sr.json();
            const results = Array.isArray(sd?.results) ? sd.results : [];
            const validUrls = results.filter((x) => typeof x?.url === "string" && /^https?:\/\//.test(x.url));
            if (validUrls.length > 0) {
              checks.push(["PASS", "degoog live search", `${validUrls.length} valid results (${sms}ms)`, ""]);
            } else {
              checks.push(["WARN", "degoog live search", `returned ${results.length} results with 0 valid URLs (${sms}ms)`, "Check degoog container logs"]);
            }
          } else {
            checks.push(["WARN", "degoog live search", `HTTP ${sr.status} (${sms}ms)`, "Check degoog service logs"]);
          }
        } catch (e) {
          checks.push(["WARN", "degoog live search", `failed (${e.cause?.code || e.name || "error"})`, "Check degoog service logs"]);
        }
      }

      console.log(JSON.stringify({ checks }));
    })();
  ' "$WEB_CFG" "$OFFLINE" "$LIVE_SEARCH")"

  while IFS=$'\t' read -r st nm dt hn; do
    [ -z "$st" ] && continue
    record_check "search" "$st" "$nm" "$dt" "$hn"
  done < <(node -e '
    const r = JSON.parse(process.argv[1]);
    for (const [st, nm, dt, hn] of r.checks) {
      console.log([st, nm, dt, hn].join("\t"));
    }
  ' "$WEB_REPORT")
else
  record_check "search" "WARN" "web-search.json" "not found at $WEB_CFG" "Re-run ./install.sh to configure degoog web search"
fi

# ---------------------------------------------------------------------------
# 6. Install State, Backups & Hygiene
# ---------------------------------------------------------------------------
section_header "6. Install State, Backups & Hygiene"

if [ -f "$STATE_FILE" ]; then
  ST_SUMMARY="$(node -e '
    try {
      const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(`${d.status || "unknown"}|${d.failedStep || ""}|${d.degoogMode || ""}`);
    } catch { console.log("invalid||"); }
  ' "$STATE_FILE")"
  ST_STATUS="${ST_SUMMARY%%|*}"
  ST_REST="${ST_SUMMARY#*|}"
  ST_FAILED="${ST_REST%%|*}"
  if [ "$ST_STATUS" = "installed" ]; then
    record_check "state" "PASS" "Install state" "installed"
  elif [ "$ST_STATUS" = "failed" ]; then
    record_check "state" "FAIL" "Install state" "previous install failed at step: ${ST_FAILED:-unknown}" "Re-run ./install.sh (it auto-cleans failed artifacts) or ./restore.sh --full"
  else
    record_check "state" "WARN" "Install state" "status=$ST_STATUS"
  fi
else
  record_check "state" "INFO" "Install state" "no .pi-stack-state.json (stack may have been installed manually)"
fi

if [ -f "$BASELINE_PTR" ]; then
  BASE_DIR="$(cat "$BASELINE_PTR" 2>/dev/null || true)"
  if [ -n "$BASE_DIR" ] && [ -d "$BASE_DIR" ] && [ -f "$BASE_DIR/existed.list" ]; then
    record_check "state" "PASS" "Baseline backup" "$BASE_DIR"
  else
    record_check "state" "WARN" "Baseline backup" "pointer exists but target is missing: $BASE_DIR"
  fi
else
  record_check "state" "INFO" "Baseline backup" "none recorded under $BACKUPS_ROOT"
fi

if [ -d "$PI_AGENT_DIR/sessions" ]; then
  SESS_KB="$(du -sk "$PI_AGENT_DIR/sessions" 2>/dev/null | awk '{print $1}' || echo 0)"
  SESS_MB=$((SESS_KB / 1024))
  if [ "$SESS_MB" -gt 500 ]; then
    record_check "state" "WARN" "Sessions disk usage" "${SESS_MB} MB under ~/.pi/agent/sessions" "Consider pruning old sessions under ~/.pi/agent/sessions/"
  else
    record_check "state" "INFO" "Sessions disk usage" "${SESS_MB} MB under ~/.pi/agent/sessions"
  fi
fi

if [ -d "$PI_AGENT_DIR/workflow-gate" ]; then
  PROF_COUNT="$(find "$PI_AGENT_DIR/workflow-gate" -maxdepth 2 -name 'profile.json' 2>/dev/null | wc -l | tr -d ' ')"
  record_check "state" "INFO" "Learned repo profiles" "$PROF_COUNT cached under ~/.pi/agent/workflow-gate/"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
if [ "$JSON_OUT" -eq 1 ]; then
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
    const checks = lines.map((l) => {
      const [section, status, name, detail, hint] = l.split("\t");
      return { section, status, name, detail, ...(hint ? { hint } : {}) };
    });
    const summary = {
      ok: Number(process.argv[4]) === 0,
      pass: Number(process.argv[2]),
      warn: Number(process.argv[3]),
      fail: Number(process.argv[4]),
      info: Number(process.argv[5]),
    };
    console.log(JSON.stringify({ summary, checks }, null, 2));
  ' "$RESULTS_TMP" "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT" "$INFO_COUNT"
else
  echo ""
  echo "---------------------------------------------------------------------------"
  printf "Summary: \033[1;32m%d passed\033[0m, \033[1;33m%d warnings\033[0m, \033[1;31m%d failed\033[0m (%d info)\n" \
    "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT" "$INFO_COUNT"
  if [ "$FAIL_COUNT" -eq 0 ]; then
    echo "Status:  HEALTHY"
  else
    echo "Status:  UNHEALTHY — fix the [FAIL] items above and re-run ./healthcheck.sh"
  fi
  echo "---------------------------------------------------------------------------"
fi

[ "$FAIL_COUNT" -eq 0 ]
