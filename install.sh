#!/usr/bin/env bash
# Pi Optimized Stack Installer (Local-First by Default)
# - Platform-agnostic (Linux, immutable Linux/Bazzite, macOS, WSL2)
# - Upfront external tool detection & guided interactive wizard
# - Local self-hosted degoog (127.0.0.1:4444) is the default everywhere — never silently falls back to public degoog.org
# - Baseline-preserving backups + automatic archiving & cleanup of any prior failed-run artifacts
# - 100% reversible at any time via ./restore.sh (or ./restore.sh --full)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$SCRIPT_DIR/config"
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"
BACKUPS_ROOT="$PI_AGENT_DIR/backups"
BASELINE_PTR="$BACKUPS_ROOT/.pi-stack-baseline-backup"
LATEST_PTR="$BACKUPS_ROOT/.pi-stack-latest-backup"
STATE_FILE="$PI_AGENT_DIR/.pi-stack-state.json"

# Resolve pi-web-access's exact web-search.json location (matches utils.ts getWebSearchConfigDir)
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

detect_shell_rc() {
  local sh_name
  sh_name="$(basename "${SHELL:-bash}")"
  if [ "$sh_name" = "zsh" ]; then
    echo "$HOME/.zshenv"
  elif [ -f "$HOME/.bash_profile" ] && [ "$(uname -s)" = "Darwin" ]; then
    echo "$HOME/.bash_profile"
  else
    echo "$HOME/.bashrc"
  fi
}

DRY_RUN=0
ASSUME_YES=0
UPGRADE_MODE=0
SKIP_PACKAGES=0
SKIP_SKILLS=0
SKIP_GRAPHIFY=0
SKIP_WEB_CONFIG=0
DEGOOG_MODE=""         # local | url | public
DEGOOG_MODE_EXPLICIT=0
DEGOOG_URL_ARG=""
CRITIC_MODE_ARG=""     # shortcuts-only | always | off
CRITIC_MODEL_ARG=""    # auto-free | active | provider/model-id
OPENROUTER_KEY_ARG=""  # optional standalone key for workflow-gate.json (0600)
DISABLE_UNUSED_BUILTINS=1

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Philosophy: Local-First by Default
  Self-hosted local degoog (http://127.0.0.1:4444) is the default in both
  interactive mode and --yes mode. Public https://degoog.org is NEVER used
  unless explicitly requested via --public-degoog or interactive choice [3].

Options:
  -y, --yes               Non-interactive mode (uses Local-First defaults; fails loudly
                          if Docker/Podman + Compose is missing unless --degoog-url or
                          --public-degoog is passed)
  --upgrade               Upgrade pi-stack contract, extensions, and subagents in place
                          (preserves your AGENTS.md, APPEND_SYSTEM.md, ponytail config,
                          pinned subagent models, critic & web-search customizations;
                          also fixes/bootstraps running local degoog and migrates legacy
                          FlareSolverr to Byparr if present)
  --dry-run               Detect tools, check prior state, and show what would happen
  --auto-degoog           Use local self-hosted degoog on http://127.0.0.1:4444 (default)
  --degoog-url <url>      Point pi-web-access at an existing self-hosted degoog URL
                          (e.g. http://192.168.1.50:4444 or https://degoog.example.com)
  --public-degoog         Explicitly opt out of local degoog and use https://degoog.org
  --critic-mode <mode>    Decision model mode: shortcuts-only (default), always, or off
  --critic-model <model>  Decision model: auto-free (default), active, or <provider>/<model-id>
  --skip-packages         Skip `pi install` for npm packages
  --skip-skills           Skip `npx skills add` for impeccable and deep-research
  --skip-graphify         Skip `graphifyy` Python CLI installation
  --skip-web-config       Do not write/update web-search.json or start local degoog
  --keep-builtins         Do not add -builtin:mcp / -builtin:llama.cpp to settings.json
  -h, --help              Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    --upgrade)
      UPGRADE_MODE=1
      ASSUME_YES=1
      SKIP_PACKAGES=1
      SKIP_SKILLS=1
      SKIP_GRAPHIFY=1
      ;;
    --dry-run) DRY_RUN=1 ;;
    --auto-degoog)
      DEGOOG_MODE="local"
      DEGOOG_MODE_EXPLICIT=1
      ;;
    --degoog-url)
      shift
      DEGOOG_MODE="url"
      DEGOOG_MODE_EXPLICIT=1
      DEGOOG_URL_ARG="${1:-}"
      if [ -z "$DEGOOG_URL_ARG" ]; then
        echo "[ERR] --degoog-url requires a URL argument." >&2
        exit 1
      fi
      ;;
    --public-degoog)
      DEGOOG_MODE="public"
      DEGOOG_MODE_EXPLICIT=1
      ;;
    --critic-mode)
      shift
      CRITIC_MODE_ARG="${1:-}"
      case "$CRITIC_MODE_ARG" in
        shortcuts-only|always|off) ;;
        *) echo "[ERR] --critic-mode must be shortcuts-only, always, or off." >&2; exit 1 ;;
      esac
      ;;
    --critic-model)
      shift
      CRITIC_MODEL_ARG="${1:-}"
      if [ -z "$CRITIC_MODEL_ARG" ]; then
        echo "[ERR] --critic-model requires a value (auto-free, active, or <provider>/<model-id>)." >&2
        exit 1
      fi
      ;;
    --skip-packages) SKIP_PACKAGES=1 ;;
    --skip-skills) SKIP_SKILLS=1 ;;
    --skip-graphify) SKIP_GRAPHIFY=1 ;;
    --skip-web-config) SKIP_WEB_CONFIG=1 ;;
    --keep-builtins) DISABLE_UNUSED_BUILTINS=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
  shift
done

info()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
err()   { printf '\033[1;31m[ERR]\033[0m %s\n' "$*" >&2; }

CURRENT_STEP="preflight"
LAST_ERROR_HINT=""
RUN_BACKUP_DIR=""

write_state_json() {
  local status="$1"
  local failed_step="${2:-}"
  local last_err="${3:-}"
  mkdir -p "$PI_AGENT_DIR"
  node -e '
    const fs = require("fs");
    const [p, status, failedStep, lastErr, degoogMode, baselineDir] = process.argv.slice(1);
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
    const next = {
      ...prev,
      status,
      failedStep: failedStep || null,
      lastError: lastErr || null,
      degoogMode: degoogMode || prev.degoogMode || null,
      baselineBackup: baselineDir || prev.baselineBackup || null,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(p, JSON.stringify(next, null, 2) + "\n");
  ' "$STATE_FILE" "$status" "$failed_step" "$last_err" "${DEGOOG_MODE:-}" "$(cat "$BASELINE_PTR" 2>/dev/null || true)" 2>/dev/null || true
}

INSTALL_COMPLETE=0
PI_INSTALL_CWD=""
on_exit() {
  local exit_code=$?
  trap - EXIT
  [ -n "${PI_INSTALL_CWD:-}" ] && rm -rf "$PI_INSTALL_CWD" 2>/dev/null || true
  if [ "$exit_code" -eq 0 ] || [ "$INSTALL_COMPLETE" -eq 1 ]; then
    return 0
  fi
  set +e
  echo "" >&2
  err "Installation FAILED at step: $CURRENT_STEP (exit $exit_code)"
  if [ -n "$LAST_ERROR_HINT" ]; then
    printf '\n\033[1;33mSuggested fix:\033[0m\n%s\n' "$LAST_ERROR_HINT" >&2
  fi
  if [ -n "$RUN_BACKUP_DIR" ]; then
    write_state_json "failed" "$CURRENT_STEP" "${LAST_ERROR_HINT:-Failed at step $CURRENT_STEP (exit $exit_code)}"
  fi
  echo "" >&2
  if [ -f "$BASELINE_PTR" ]; then
    echo "Your original pre-stack baseline backup is safely preserved at:" >&2
    echo "  $(cat "$BASELINE_PTR")" >&2
  fi
  if [ -n "$RUN_BACKUP_DIR" ]; then
    echo "Re-run ./install.sh after fixing the issue (failed artifacts will be archived & cleaned automatically)," >&2
    echo "or roll back completely with: $SCRIPT_DIR/restore.sh --full" >&2
  fi
}
trap on_exit EXIT

# ---------------------------------------------------------------------------
# Node-based portable helpers (no curl or GNU-only tools required)
# ---------------------------------------------------------------------------
probe_degoog() {
  local url="${1%/}"
  node -e '
    (async () => {
      const base = process.argv[1];
      const fetchWithTimeout = (u) => fetch(u, { signal: AbortSignal.timeout(4000) });
      try {
        const r = await fetchWithTimeout(`${base}/readyz`);
        if (r.ok) process.exit(0);
      } catch {}
      try {
        const r2 = await fetchWithTimeout(`${base}/api/engines`);
        if (!r2.ok) process.exit(1);
        const d = await r2.json();
        process.exit(Array.isArray(d?.engines) ? 0 : 1);
      } catch {
        process.exit(1);
      }
    })();
  ' "$url"
}

validate_http_url() {
  node -e '
    try {
      const u = new URL(process.argv[1]);
      if (u.protocol !== "http:" && u.protocol !== "https:") process.exit(1);
      if (!u.hostname) process.exit(1);
      process.exit(0);
    } catch { process.exit(1); }
  ' "$1"
}

check_port_free() {
  local port="$1"
  node -e '
    const net = require("net");
    const srv = net.createServer();
    srv.once("error", () => process.exit(1));
    srv.once("listening", () => srv.close(() => process.exit(0)));
    srv.listen(Number(process.argv[1]), "127.0.0.1");
  ' "$port"
}

print_runtime_install_help() {
  cat <<'EOF' >&2
Local self-hosted degoog requires Docker (with `docker compose`) OR Podman (with `podman-compose` / `podman compose`).

Install one of them for your OS, then re-run ./install.sh:
  - Fedora / Bazzite / RHEL:
      Podman is usually pre-installed; add compose via: uv tool install podman-compose  (or: pipx install podman-compose)
  - Arch Linux:
      sudo pacman -S podman podman-compose   (or: sudo pacman -S docker docker-compose && sudo systemctl enable --now docker)
  - Ubuntu / Debian:
      https://docs.docker.com/engine/install/   (or: sudo apt install podman podman-compose)
  - macOS:
      brew install --cask docker   (or: brew install podman podman-compose && podman machine init && podman machine start)

Or, if you intentionally want a remote server or public degoog instead:
  ./install.sh --degoog-url http://<server-ip>:4444
  ./install.sh --public-degoog
EOF
}

# ---------------------------------------------------------------------------
# 1. Upfront External Tool & Environment Detection
# ---------------------------------------------------------------------------
CURRENT_STEP="tool-detection"
WEB_SEARCH_CFG="$(resolve_web_search_cfg)"
SHELL_RC="$(detect_shell_rc)"

HAS_PI=0; PI_VER="missing"; PI_BIN=""; PI_CONFLICT_BIN=""
HAS_NODE=0; NODE_VER="missing"; NODE_OK=0
HAS_NPM=0
HAS_GIT=0; GIT_VER="missing"
HAS_PY=0; PY_VER="missing"
HAS_UV=0; HAS_PIPX=0; HAS_PIP=0
HAS_GRAPHIFY=0; GRAPHIFY_VER="missing"
HAS_CHROME=0; CHROME_BIN=""

is_real_pi_cli() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  local first_line
  first_line="$("$bin" --version 2>/dev/null | head -n 1 || true)"
  # Reject Linux CLN math utility (/usr/bin/pi -> "pi (CLN 1.3.7)") and require semver (e.g. 1.10.0)
  [[ "$first_line" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || return 1
  return 0
}

PI_CANDIDATES=()
if command -v pi >/dev/null 2>&1; then
  PI_CANDIDATES+=("$(command -v pi)")
fi
PI_CANDIDATES+=("$HOME/.local/bin/pi" "$HOME/.npm-global/bin/pi")
if command -v npm >/dev/null 2>&1; then
  NPM_PREFIX="$(npm prefix -g 2>/dev/null || true)"
  [ -n "$NPM_PREFIX" ] && PI_CANDIDATES+=("$NPM_PREFIX/bin/pi")
fi
for cand in "${PI_CANDIDATES[@]}"; do
  if is_real_pi_cli "$cand"; then
    HAS_PI=1
    PI_BIN="$cand"
    PI_VER="$("$cand" --version 2>/dev/null | head -n 1)"
    break
  fi
done
if [ "$HAS_PI" -eq 0 ] && command -v pi >/dev/null 2>&1; then
  PI_CONFLICT_BIN="$(command -v pi)"
fi
if command -v node >/dev/null 2>&1; then
  HAS_NODE=1
  NODE_VER="$(node -v | sed 's/^v//')"
  NODE_MAJOR="$(echo "$NODE_VER" | cut -d. -f1)"
  NODE_MINOR="$(echo "$NODE_VER" | cut -d. -f2)"
  if [ "$NODE_MAJOR" -gt 24 ] || { [ "$NODE_MAJOR" -eq 24 ] && [ "$NODE_MINOR" -ge 15 ]; }; then
    NODE_OK=1
  fi
fi
command -v npm >/dev/null 2>&1 && command -v npx >/dev/null 2>&1 && HAS_NPM=1
command -v git >/dev/null 2>&1 && { HAS_GIT=1; GIT_VER="$(git --version 2>/dev/null | awk '{print $3}')"; }
if command -v python3 >/dev/null 2>&1; then
  HAS_PY=1
  PY_VER="$(python3 --version 2>/dev/null | awk '{print $2}')"
  python3 -m pip --version >/dev/null 2>&1 && HAS_PIP=1 || true
fi
command -v uv >/dev/null 2>&1 && HAS_UV=1
command -v pipx >/dev/null 2>&1 && HAS_PIPX=1

# Also check ~/.local/bin in case PATH hasn't been refreshed yet
if command -v graphify >/dev/null 2>&1; then
  HAS_GRAPHIFY=1
  GRAPHIFY_VER="$(graphify --version 2>/dev/null || echo 'installed')"
elif [ -x "$HOME/.local/bin/graphify" ]; then
  HAS_GRAPHIFY=1
  GRAPHIFY_VER="$("$HOME/.local/bin/graphify" --version 2>/dev/null || echo 'installed (in ~/.local/bin)')"
fi

for cb in google-chrome google-chrome-stable chromium chromium-browser brave brave-browser; do
  if command -v "$cb" >/dev/null 2>&1; then
    HAS_CHROME=1
    CHROME_BIN="$cb"
    break
  fi
done

# Detect Docker vs Podman accurately (handling podman-docker shims!)
CONTAINER_RUNTIME="none"   # docker | podman | none
RUNTIME_READY=0
RUNTIME_ERR=""
COMPOSE_CMD=()             # e.g. ("docker" "compose") or ("podman-compose")
COMPOSE_DESC="missing"
CAN_AUTO_PODMAN_COMPOSE=0

detect_container_stack() {
  CONTAINER_RUNTIME="none"
  RUNTIME_READY=0
  RUNTIME_ERR=""
  COMPOSE_CMD=()
  COMPOSE_DESC="missing"
  CAN_AUTO_PODMAN_COMPOSE=0

  local has_docker_bin=0 has_podman_bin=0 docker_info_out="" podman_info_out=""
  command -v docker >/dev/null 2>&1 && has_docker_bin=1
  command -v podman >/dev/null 2>&1 && has_podman_bin=1

  if [ "$has_docker_bin" -eq 1 ]; then
    docker_info_out="$(docker info 2>&1 || true)"
    if echo "$docker_info_out" | grep -qi "podman"; then
      has_podman_bin=1
      has_docker_bin=0
    fi
  fi

  if [ "$has_docker_bin" -eq 1 ]; then
    CONTAINER_RUNTIME="docker"
    if docker info >/dev/null 2>&1; then
      RUNTIME_READY=1
    else
      RUNTIME_ERR="$(echo "$docker_info_out" | head -n 2 | tr '\n' ' ')"
    fi
    if docker compose version >/dev/null 2>&1; then
      COMPOSE_CMD=("docker" "compose")
      COMPOSE_DESC="docker compose"
    elif command -v docker-compose >/dev/null 2>&1; then
      COMPOSE_CMD=("docker-compose")
      COMPOSE_DESC="docker-compose"
    fi
  elif [ "$has_podman_bin" -eq 1 ]; then
    CONTAINER_RUNTIME="podman"
    podman_info_out="$(podman info 2>&1 || true)"
    if podman info >/dev/null 2>&1; then
      RUNTIME_READY=1
    else
      RUNTIME_ERR="$(echo "$podman_info_out" | head -n 2 | tr '\n' ' ')"
    fi
    if command -v podman-compose >/dev/null 2>&1 || [ -x "$HOME/.local/bin/podman-compose" ]; then
      if command -v podman-compose >/dev/null 2>&1; then
        COMPOSE_CMD=("podman-compose")
      else
        COMPOSE_CMD=("$HOME/.local/bin/podman-compose")
      fi
      COMPOSE_DESC="podman-compose"
    elif podman compose version >/dev/null 2>&1 && ! podman compose version 2>&1 | grep -qiE "Cannot find|not installed|missing"; then
      COMPOSE_CMD=("podman" "compose")
      COMPOSE_DESC="podman compose"
    else
      if [ "$HAS_UV" -eq 1 ] || [ "$HAS_PIPX" -eq 1 ] || [ "$HAS_PIP" -eq 1 ]; then
        CAN_AUTO_PODMAN_COMPOSE=1
      fi
    fi
  fi
}
detect_container_stack

SELINUX_MODE="off"
if command -v getenforce >/dev/null 2>&1; then
  SELINUX_MODE="$(getenforce 2>/dev/null || echo 'off')"
fi

# Inspect prior pi-stack state (including legacy failed/incomplete runs)
PRIOR_STATUS="clean"
PRIOR_REASON=""
if [ -f "$STATE_FILE" ]; then
  PRIOR_STATUS="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status||"unknown")}catch{console.log("unknown")}' "$STATE_FILE")"
  if [ "$PRIOR_STATUS" != "installed" ]; then
    PRIOR_REASON="Previous install did not finish cleanly (status: $PRIOR_STATUS)"
  fi
elif [ -f "$LATEST_PTR" ] || [ -f "$PI_AGENT_DIR/pi-stack/SYSTEM_CONTRACT.md" ] || [ -f "$PI_AGENT_DIR/APPEND_SYSTEM.md" ] || [ -d "$PI_AGENT_DIR/degoog" ]; then
  # Legacy run before .pi-stack-state.json existed
  if [ -d "$PI_AGENT_DIR/degoog" ]; then
    if ! probe_degoog "http://127.0.0.1:4444" 2>/dev/null; then
      PRIOR_STATUS="legacy-broken"
      PRIOR_REASON="Legacy ~/.pi/agent/degoog directory exists but degoog is not responding on 127.0.0.1:4444"
    else
      PRIOR_STATUS="legacy-installed"
    fi
  elif [ -f "$WEB_SEARCH_CFG" ]; then
    WS_BASE="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).degoogBaseUrl||"")}catch{}' "$WEB_SEARCH_CFG")"
    if [ -z "$WS_BASE" ]; then
      PRIOR_STATUS="legacy-broken"
      PRIOR_REASON="Legacy install detected with web-search.json pointing to public degoog.org (no self-hosted degoog configured)"
    else
      PRIOR_STATUS="legacy-installed"
    fi
  else
    PRIOR_STATUS="legacy-broken"
    PRIOR_REASON="Partial legacy pi-stack files found without web-search.json"
  fi
fi

# Print Tool Detection Dashboard
echo ""
echo "==========================================================================="
echo " Pi Optimized Stack — Environment & Tool Check (Local-First)"
echo "==========================================================================="
if [ "$HAS_PI" -eq 1 ]; then
  printf "  %-22s %s\n" "pi CLI:" "OK ($PI_VER — $PI_BIN)"
elif [ -n "$PI_CONFLICT_BIN" ]; then
  printf "  %-22s %s\n" "pi CLI:" "WRONG BINARY ($PI_CONFLICT_BIN is NOT Pi coding agent — e.g. Linux CLN math utility)"
else
  printf "  %-22s %s\n" "pi CLI:" "MISSING (required)"
fi
printf "  %-22s %s\n" "Node.js (>=24.15):" "$([ "$HAS_NODE" -eq 1 ] && echo "$([ "$NODE_OK" -eq 1 ] && echo "OK" || echo "WARN - older") ($NODE_VER)" || echo "MISSING (required)")"
printf "  %-22s %s\n" "npm / npx:"       "$([ "$HAS_NPM" -eq 1 ] && echo "OK" || echo "MISSING (required)")"
printf "  %-22s %s\n" "git:"             "$([ "$HAS_GIT" -eq 1 ] && echo "OK ($GIT_VER)" || echo "MISSING (required)")"
printf "  %-22s %s\n" "python3:"         "$([ "$HAS_PY" -eq 1 ] && echo "OK ($PY_VER)" || echo "missing (optional; needed for graphify/scripts)")"
printf "  %-22s %s\n" "uv / pipx / pip:" "$([ "$HAS_UV" -eq 1 ] && echo "uv" || { [ "$HAS_PIPX" -eq 1 ] && echo "pipx" || { [ "$HAS_PIP" -eq 1 ] && echo "pip" || echo "missing"; }; })"
printf "  %-22s %s\n" "graphify CLI:"    "$([ "$HAS_GRAPHIFY" -eq 1 ] && echo "OK ($GRAPHIFY_VER)" || echo "not installed yet (install.sh can install via uv/pipx/pip)")"
if [ "$CONTAINER_RUNTIME" = "none" ]; then
  printf "  %-22s %s\n" "Container runtime:" "MISSING (install Docker or Podman for local degoog)"
else
  printf "  %-22s %s\n" "Container runtime:" "$CONTAINER_RUNTIME ($([ "$RUNTIME_READY" -eq 1 ] && echo "daemon/runtime ready" || echo "NOT READY: $RUNTIME_ERR"))"
  printf "  %-22s %s\n" "Compose tool:"      "$([ ${#COMPOSE_CMD[@]} -gt 0 ] && echo "OK ($COMPOSE_DESC)" || { [ "$CAN_AUTO_PODMAN_COMPOSE" -eq 1 ] && echo "missing (can auto-install podman-compose)" || echo "MISSING"; })"
fi
[ "$SELINUX_MODE" != "off" ] && printf "  %-22s %s\n" "SELinux:" "$SELINUX_MODE"
printf "  %-22s %s\n" "Browser (Chrome):"  "$([ "$HAS_CHROME" -eq 1 ] && echo "OK ($CHROME_BIN)" || echo "not detected (optional for chrome_* tools)")"
printf "  %-22s %s\n" "Prior pi-stack:"    "$PRIOR_STATUS${PRIOR_REASON:+ — $PRIOR_REASON}"
echo "==========================================================================="
echo ""

# Fail fast on missing core requirements BEFORE touching anything
MISSING_CORE=()
if [ "$HAS_PI" -eq 0 ]; then
  if [ -n "$PI_CONFLICT_BIN" ]; then
    MISSING_CORE+=("pi coding agent ($PI_CONFLICT_BIN is the CLN math utility, not Pi! Install via 'npm install -g @earendil-works/pi-coding-agent' and put npm's global bin before /usr/bin in PATH)")
  else
    MISSING_CORE+=("pi (npm install -g @earendil-works/pi-coding-agent && pi auth)")
  fi
fi
[ "$HAS_NODE" -eq 0 ] && MISSING_CORE+=("node >= 24.15.0 (https://nodejs.org/)")
[ "$HAS_NPM" -eq 0 ] && MISSING_CORE+=("npm / npx (bundled with Node.js)")
[ "$HAS_GIT" -eq 0 ] && MISSING_CORE+=("git")

if [ ${#MISSING_CORE[@]} -gt 0 ]; then
  LAST_ERROR_HINT="Install the missing core prerequisites listed above and re-run ./install.sh."
  err "Missing required core tool(s):"
  for m in "${MISSING_CORE[@]}"; do
    echo "  - $m" >&2
  done
  exit 1
fi

if [ "$NODE_OK" -eq 0 ]; then
  warn "Node.js v$NODE_VER is older than 24.15.0 — context-mode requires Node >= 24.15.0."
fi

# ---------------------------------------------------------------------------
# 2. Interactive Guided Wizard (or Explicit Non-Interactive Validation)
# ---------------------------------------------------------------------------
CURRENT_STEP="wizard"
INSTALL_PODMAN_COMPOSE_IF_NEEDED=0

if [ "$ASSUME_YES" -eq 0 ] && [ -t 0 ]; then
  if [ "$PRIOR_STATUS" = "failed" ] || [ "$PRIOR_STATUS" = "in_progress" ] || [ "$PRIOR_STATUS" = "legacy-broken" ]; then
    warn "Detected an incomplete/failed prior install: $PRIOR_REASON"
    echo "    This installer will archive all leftover artifacts into a backup folder,"
    echo "    purge broken containers/configs while keeping your original baseline backup,"
    echo "    and perform a fresh install."
    echo ""
  fi

  # Choose Degoog Mode if not passed via CLI flags
  if [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ -z "$DEGOOG_MODE" ]; then
    local_status="ready: $COMPOSE_DESC"
    if [ "$CONTAINER_RUNTIME" = "none" ]; then
      local_status="missing Docker/Podman"
    elif [ "$RUNTIME_READY" -eq 0 ]; then
      local_status="$CONTAINER_RUNTIME not ready"
    elif [ ${#COMPOSE_CMD[@]} -eq 0 ]; then
      if [ "$CAN_AUTO_PODMAN_COMPOSE" -eq 1 ]; then
        local_status="podman ready; can auto-install podman-compose"
      else
        local_status="missing compose tool"
      fi
    fi

    echo "How should web search (degoog) be configured?"
    echo "  [1] Local self-hosted degoog (http://127.0.0.1:4444) [DEFAULT - Local-First] ($local_status)"
    echo "  [2] Connect to an existing self-hosted degoog URL (e.g. LAN/Unraid server)"
    echo "  [3] Use public https://degoog.org (explicit opt-out; no containers)"
    while true; do
      printf "Select option [1/2/3] (default 1): "
      read -r choice
      choice="${choice:-1}"
      case "$choice" in
        1)
          DEGOOG_MODE="local"
          break
          ;;
        2)
          DEGOOG_MODE="url"
          while true; do
            printf "Enter degoog URL (e.g. http://192.168.1.50:4444): "
            read -r u_in
            u_in="${u_in%/}"
            if ! validate_http_url "$u_in"; then
              warn "Invalid HTTP(S) URL. Try again."
              continue
            fi
            info "Probing $u_in ..."
            if probe_degoog "$u_in"; then
              ok "Reachable degoog endpoint at $u_in"
              DEGOOG_URL_ARG="$u_in"
              break
            else
              printf "Could not reach /readyz or /api/engines at %s. Save it anyway? [y/N]: " "$u_in"
              read -r save_anyway
              case "$save_anyway" in
                y|Y|yes|YES) DEGOOG_URL_ARG="$u_in"; break ;;
              esac
            fi
          done
          break
          ;;
        3)
          DEGOOG_MODE="public"
          break
          ;;
        *)
          warn "Please enter 1, 2, or 3."
          ;;
      esac
    done
    echo ""
  fi

  # Offer podman-compose userspace install if needed for local mode
  if [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ "$DEGOOG_MODE" = "local" ] && [ "$CONTAINER_RUNTIME" = "podman" ] && [ ${#COMPOSE_CMD[@]} -eq 0 ] && [ "$CAN_AUTO_PODMAN_COMPOSE" -eq 1 ]; then
    printf "podman is installed, but podman-compose is missing. Install podman-compose in userspace (no sudo)? [Y/n]: "
    read -r pc_reply
    case "${pc_reply:-y}" in
      y|Y|yes|YES) INSTALL_PODMAN_COMPOSE_IF_NEEDED=1 ;;
      *)
        LAST_ERROR_HINT="Install podman-compose manually (e.g. 'uv tool install podman-compose' or your OS package manager) and re-run ./install.sh."
        err "Cannot deploy local degoog without podman-compose."
        exit 1
        ;;
    esac
  fi

  # Graphify CLI prompt
  if [ "$SKIP_GRAPHIFY" -eq 0 ] && [ "$HAS_GRAPHIFY" -eq 0 ]; then
    if [ "$HAS_UV" -eq 1 ] || [ "$HAS_PIPX" -eq 1 ] || [ "$HAS_PIP" -eq 1 ]; then
      printf "Install graphifyy Python CLI for local AST code graphs? [Y/n]: "
      read -r g_reply
      case "${g_reply:-y}" in
        y|Y|yes|YES) ;;
        *) SKIP_GRAPHIFY=1 ;;
      esac
    else
      warn "Neither uv, pipx, nor python3-pip was found; graphify CLI cannot be installed automatically."
      printf "Continue without graphify CLI (you can install uv + graphifyy later)? [y/N]: "
      read -r g_skip
      case "$g_skip" in
        y|Y|yes|YES) SKIP_GRAPHIFY=1 ;;
        *)
          LAST_ERROR_HINT="Install uv (https://docs.astral.sh/uv/) or pipx, then re-run ./install.sh."
          exit 1
          ;;
      esac
    fi
  fi

  # Decision Model Critic prompt
  if [ -z "$CRITIC_MODE_ARG" ] && [ -z "$CRITIC_MODEL_ARG" ]; then
    HAS_OPENROUTER_AUTH=0
    if [ -n "${OPENROUTER_API_KEY:-}" ]; then
      HAS_OPENROUTER_AUTH=1
    elif [ -f "$PI_AGENT_DIR/auth.json" ] || [ -f "$PI_AGENT_DIR/workflow-gate.json" ]; then
      HAS_OPENROUTER_AUTH="$(node -e '
        const fs = require("fs");
        let found = false;
        try {
          const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          if (a && a.openrouter) found = true;
        } catch {}
        try {
          const w = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
          if (w && typeof w.openrouterApiKey === "string" && w.openrouterApiKey.trim()) found = true;
        } catch {}
        console.log(found ? "1" : "0");
      ' "$PI_AGENT_DIR/auth.json" "$PI_AGENT_DIR/workflow-gate.json" 2>/dev/null || echo 0)"
    fi
    echo ""
    echo "Decision Model Critic (fast 128-token checks for triage shortcuts, approvals, tests, UI, and exit gates):"
    if [ "$HAS_OPENROUTER_AUTH" = "1" ]; then
      echo "  [1] OpenRouter free tier (Default) — OpenRouter auth detected (\$0, falls back to active model)"
    else
      echo "  [1] OpenRouter free tier (Default) — paste a free OpenRouter API key now, or fall back to active model"
    fi
    echo "  [2] Active model                   — always use your current Pi session model"
    echo "  [3] Custom model                   — provide a specific model (<provider>/<model-id>)"
    echo "  [4] Off                            — disable LLM critic (keep manifest checks & interactive prompts)"
    while true; do
      printf "Choose Decision Model [1]: "
      read -r cm_choice
      cm_choice="${cm_choice:-1}"
      case "$cm_choice" in
        1)
          CRITIC_MODE_ARG="shortcuts-only"
          CRITIC_MODEL_ARG="auto-free"
          if [ "$HAS_OPENROUTER_AUTH" = "0" ]; then
            echo ""
            info "OpenRouter is not configured in Pi yet."
            printf "Paste a free OpenRouter API key (from https://openrouter.ai/keys, hidden input) or press Enter to skip: "
            read -rs or_key_in
            echo ""
            or_key_in="$(printf '%s' "$or_key_in" | tr -d '[:space:]')"
            if [ -n "$or_key_in" ]; then
              info "Verifying OpenRouter API key..."
              if OPENROUTER_PROBE_KEY="$or_key_in" node -e '
                (async () => {
                  try {
                    const r = await fetch("https://openrouter.ai/api/v1/auth/key", {
                      headers: { Authorization: "Bearer " + process.env.OPENROUTER_PROBE_KEY },
                      signal: AbortSignal.timeout(5000),
                    });
                    process.exit(r.ok ? 0 : 1);
                  } catch { process.exit(1); }
                })();
              ' >/dev/null 2>&1; then
                ok "OpenRouter API key verified (will be saved with 0600 permissions in workflow-gate.json)."
                OPENROUTER_KEY_ARG="$or_key_in"
              else
                warn "Could not verify that OpenRouter key right now (network issue or invalid key)."
                printf "Save it anyway? [y/N]: "
                read -r save_or_anyway
                case "$save_or_anyway" in
                  y|Y|yes|YES) OPENROUTER_KEY_ARG="$or_key_in" ;;
                  *) info "Skipped saving OpenRouter key — critic will use your active Pi model until configured." ;;
                esac
              fi
            else
              info "Skipped — critic will fall back to your active Pi model (you can add OPENROUTER_API_KEY later)."
            fi
          fi
          break
          ;;
        2)
          CRITIC_MODE_ARG="shortcuts-only"
          CRITIC_MODEL_ARG="active"
          break
          ;;
        3)
          CRITIC_MODE_ARG="shortcuts-only"
          while true; do
            printf "Enter decision model (<provider>/<model-id>, e.g. openrouter/google/gemma-4-26b-a4b-it:free): "
            read -r m_in
            m_in="$(echo "$m_in" | xargs)"
            if [[ "$m_in" == */* ]] && [[ "$m_in" != *" "* ]]; then
              CRITIC_MODEL_ARG="$m_in"
              break
            fi
            warn "Expected <provider>/<model-id> with no spaces. Try again."
          done
          break
          ;;
        4)
          CRITIC_MODE_ARG="off"
          CRITIC_MODEL_ARG="auto-free"
          break
          ;;
        *)
          warn "Please enter 1, 2, 3, or 4."
          ;;
      esac
    done
    echo ""
  fi
  CRITIC_MODE_ARG="${CRITIC_MODE_ARG:-shortcuts-only}"
  CRITIC_MODEL_ARG="${CRITIC_MODEL_ARG:-auto-free}"

  # Pre-install summary confirmation
  echo "Ready to install Pi Optimized Stack:"
  echo "  - Backup dir:    $BACKUPS_ROOT"
  echo "  - Pi packages:   $([ "$SKIP_PACKAGES" -eq 0 ] && echo "7 stock packages" || echo "skipped")"
  echo "  - Skills:        $([ "$SKIP_SKILLS" -eq 0 ] && echo "impeccable + deep-research + research-bridge" || echo "skipped")"
  echo "  - Graphify CLI:  $([ "$SKIP_GRAPHIFY" -eq 0 ] && echo "install/verify graphifyy" || echo "skipped")"
  echo "  - Decision model: mode=$CRITIC_MODE_ARG, model=$CRITIC_MODEL_ARG"
  if [ "$SKIP_WEB_CONFIG" -eq 1 ]; then
    echo "  - Web search:    skipped"
  elif [ "$DEGOOG_MODE" = "local" ]; then
    echo "  - Web search:    LOCAL self-hosted degoog (http://127.0.0.1:4444 via $CONTAINER_RUNTIME)"
  elif [ "$DEGOOG_MODE" = "url" ]; then
    echo "  - Web search:    self-hosted degoog ($DEGOOG_URL_ARG)"
  else
    echo "  - Web search:    public https://degoog.org (explicit opt-out)"
  fi
  echo ""
  printf "Proceed with installation? [Y/n]: "
  read -r proceed
  case "${proceed:-y}" in
    y|Y|yes|YES) ;;
    *) echo "Installation cancelled before making any changes."; exit 0 ;;
  esac
else
  # Non-interactive defaults: Local-First!
  # Leave CRITIC_MODE_ARG / CRITIC_MODEL_ARG empty unless explicitly passed so existing
  # workflow-gate.json customizations are preserved on --yes / --upgrade.
  if [ "$UPGRADE_MODE" -eq 1 ] && [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ -z "$DEGOOG_MODE" ]; then
    if probe_degoog "http://127.0.0.1:4444" || [ -f "$DEGOOG_COMPOSE_DIR/.env" ]; then
      DEGOOG_MODE="local"
    else
      SKIP_WEB_CONFIG=1
    fi
  elif [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ -z "$DEGOOG_MODE" ]; then
    DEGOOG_MODE="local"
  fi
  if [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ "$DEGOOG_MODE" = "local" ] && [ "$CONTAINER_RUNTIME" = "podman" ] && [ ${#COMPOSE_CMD[@]} -eq 0 ] && [ "$CAN_AUTO_PODMAN_COMPOSE" -eq 1 ]; then
    INSTALL_PODMAN_COMPOSE_IF_NEEDED=1
  fi
fi

# Validate local degoog prerequisites UPFRONT (zero silent fallback!)
if [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ "$DEGOOG_MODE" = "local" ]; then
  if [ "$CONTAINER_RUNTIME" = "none" ]; then
    err "Local self-hosted degoog is the default, but neither Docker nor Podman is installed."
    print_runtime_install_help
    exit 1
  fi
  if [ "$RUNTIME_READY" -eq 0 ]; then
    err "$CONTAINER_RUNTIME is installed, but not ready: $RUNTIME_ERR"
    if [ "$CONTAINER_RUNTIME" = "docker" ]; then
      echo "Fix: sudo systemctl enable --now docker && sudo usermod -aG docker \"\$USER\" (then re-login)" >&2
    else
      echo "Fix: check 'podman info' (on macOS: 'podman machine init && podman machine start')" >&2
    fi
    exit 1
  fi
  if [ ${#COMPOSE_CMD[@]} -eq 0 ] && [ "$INSTALL_PODMAN_COMPOSE_IF_NEEDED" -eq 0 ]; then
    err "$CONTAINER_RUNTIME is installed, but no compose tool (docker compose / podman-compose) was found."
    print_runtime_install_help
    exit 1
  fi
elif [ "$SKIP_WEB_CONFIG" -eq 0 ] && [ "$DEGOOG_MODE" = "url" ]; then
  DEGOOG_URL_ARG="${DEGOOG_URL_ARG%/}"
  if ! validate_http_url "$DEGOOG_URL_ARG"; then
    err "Invalid --degoog-url: '$DEGOOG_URL_ARG' (must be http:// or https://)"
    exit 1
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  info "[DRY RUN] No files or containers were modified."
  info "[DRY RUN] Would preserve baseline backup in $BACKUPS_ROOT"
  if [ "$PRIOR_STATUS" = "failed" ] || [ "$PRIOR_STATUS" = "in_progress" ] || [ "$PRIOR_STATUS" = "legacy-broken" ]; then
    info "[DRY RUN] Would archive & purge leftover failed-run artifacts before reinstalling"
  fi
  info "[DRY RUN] Mode: ${DEGOOG_MODE:-skipped}"
  exit 0
fi

# ---------------------------------------------------------------------------
# 3. Baseline-Preserving Backup + Failed-Run Artifact Archiving & Cleanup
# ---------------------------------------------------------------------------
CURRENT_STEP="backup-and-cleanup"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUPS_ROOT" "$PI_AGENT_DIR"

# Promote legacy earliest backup as immutable baseline if baseline pointer is missing
if [ ! -f "$BASELINE_PTR" ]; then
  if [ -f "$LATEST_PTR" ] && [ -d "$(cat "$LATEST_PTR" 2>/dev/null || true)" ]; then
    EARLIEST_LEGACY="$(ls -1d "$BACKUPS_ROOT"/pi-stack-preinstall-* 2>/dev/null | head -n 1 || true)"
    if [ -n "$EARLIEST_LEGACY" ] && [ -d "$EARLIEST_LEGACY" ]; then
      printf '%s\n' "$EARLIEST_LEGACY" > "$BASELINE_PTR"
    else
      cp "$LATEST_PTR" "$BASELINE_PTR"
    fi
  fi
fi

IS_BASELINE_RUN=0
if [ ! -f "$BASELINE_PTR" ]; then
  IS_BASELINE_RUN=1
  RUN_BACKUP_DIR="$BACKUPS_ROOT/pi-stack-baseline-$STAMP"
else
  RUN_BACKUP_DIR="$BACKUPS_ROOT/pi-stack-run-$STAMP"
fi
mkdir -p "$RUN_BACKUP_DIR/files"
touch "$RUN_BACKUP_DIR/existed.list"

backup_item() {
  local src="$1"
  local rel="$2"
  local dest="$RUN_BACKUP_DIR/files/$rel"
  if [ -e "$src" ] || [ -L "$src" ]; then
    mkdir -p "$(dirname "$dest")"
    cp -a "$src" "$dest"
    echo "$rel" >> "$RUN_BACKUP_DIR/existed.list"
  fi
}

info "Saving backup snapshot to: $RUN_BACKUP_DIR"
backup_item "$PI_AGENT_DIR/settings.json" "pi/settings.json"
backup_item "$PI_AGENT_DIR/workflow-gate.json" "pi/workflow-gate.json"
backup_item "$PI_AGENT_DIR/hashline-edit.json" "pi/hashline-edit.json"
backup_item "$PI_AGENT_DIR/worktree-helper.json" "pi/worktree-helper.json"
backup_item "$WEB_SEARCH_CFG" "pi/web-search.json"
printf '%s\n' "$WEB_SEARCH_CFG" > "$RUN_BACKUP_DIR/web-search-cfg-path.txt"
backup_item "$PI_AGENT_DIR/SYSTEM.md" "pi/SYSTEM.md"
backup_item "$PI_AGENT_DIR/APPEND_SYSTEM.md" "pi/APPEND_SYSTEM.md"
backup_item "$PI_AGENT_DIR/AGENTS.md" "pi/AGENTS.md"
backup_item "$PI_AGENT_DIR/pi-stack" "pi/pi-stack"
backup_item "$PI_AGENT_DIR/agents" "pi/agents"
backup_item "$PI_AGENT_DIR/extensions" "pi/extensions"
backup_item "$PI_AGENT_DIR/skills" "pi/skills"
backup_item "$PI_AGENT_DIR/degoog" "pi/degoog"
backup_item "$PONYTAIL_CFG" "ponytail/config.json"
backup_item "$SHELL_RC" "shell/rc"
printf '%s\n' "$SHELL_RC" > "$RUN_BACKUP_DIR/shell-rc-path.txt"

PREV_LATEST_DIR="$(cat "$LATEST_PTR" 2>/dev/null || true)"
if [ "$IS_BASELINE_RUN" -eq 1 ]; then
  printf '%s\n' "$RUN_BACKUP_DIR" > "$BASELINE_PTR"
  ok "Immutable baseline backup recorded."
else
  ok "Baseline backup preserved at: $(cat "$BASELINE_PTR")"
fi
printf '%s\n' "$RUN_BACKUP_DIR" > "$LATEST_PTR"

# Record preexisting packages/skills against the BASELINE if available
BASELINE_DIR="$(cat "$BASELINE_PTR")"
if [ "$IS_BASELINE_RUN" -eq 1 ] || [ ! -f "$BASELINE_DIR/preexisting-packages.json" ]; then
  node -e '
    const fs = require("fs");
    let pkgs = [];
    try {
      const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      pkgs = (s.packages || []).map(p => typeof p === "string" ? p : p?.source).filter(Boolean);
    } catch {}
    fs.writeFileSync(process.argv[2], JSON.stringify(pkgs, null, 2) + "\n");
  ' "$PI_AGENT_DIR/settings.json" "$RUN_BACKUP_DIR/preexisting-packages.json"
else
  cp "$BASELINE_DIR/preexisting-packages.json" "$RUN_BACKUP_DIR/preexisting-packages.json"
fi

if [ "$IS_BASELINE_RUN" -eq 1 ] || [ ! -f "$BASELINE_DIR/preexisting-agent-skills.json" ]; then
  node -e '
    const fs = require("fs");
    let skills = [];
    try { skills = fs.readdirSync(process.argv[1]); } catch {}
    fs.writeFileSync(process.argv[2], JSON.stringify(skills, null, 2) + "\n");
  ' "$AGENTS_SKILLS_DIR" "$RUN_BACKUP_DIR/preexisting-agent-skills.json"
else
  cp "$BASELINE_DIR/preexisting-agent-skills.json" "$RUN_BACKUP_DIR/preexisting-agent-skills.json"
fi

# Clean up any leftover failed/incomplete artifacts (archiving them inside RUN_BACKUP_DIR first!)
cleanup_degoog_containers() {
  local compose_dir="$1"
  if [ -d "$compose_dir" ] && [ -f "$compose_dir/compose.yaml" ] && [ ${#COMPOSE_CMD[@]} -gt 0 ]; then
    if [ "$CONTAINER_RUNTIME" = "docker" ]; then
      (cd "$compose_dir" && "${COMPOSE_CMD[@]}" down -v --remove-orphans >/dev/null 2>&1 || true)
    else
      (cd "$compose_dir" && "${COMPOSE_CMD[@]}" down -v >/dev/null 2>&1 || true)
    fi
  fi
  if [ "$CONTAINER_RUNTIME" != "none" ] && [ "$RUNTIME_READY" -eq 1 ]; then
    for cname in degoog-degoog-1 degoog-postgres-1 degoog-byparr-1 degoog-flaresolverr-1 degoog-browserless-1 degoog-camoufox-1 degoog_degoog_1 degoog_postgres_1 degoog_byparr_1 degoog_flaresolverr_1 degoog_browserless_1 degoog_camoufox_1; do
      "$CONTAINER_RUNTIME" rm -f "$cname" >/dev/null 2>&1 || true
    done
    local labeled_cids
    labeled_cids="$("$CONTAINER_RUNTIME" ps -aq --filter "label=com.docker.compose.project=degoog" 2>/dev/null || true)"
    if [ -n "$labeled_cids" ]; then
      # shellcheck disable=SC2086
      "$CONTAINER_RUNTIME" rm -f $labeled_cids >/dev/null 2>&1 || true
    fi
    "$CONTAINER_RUNTIME" network rm degoog_degoog-net degoog-net >/dev/null 2>&1 || true
    "$CONTAINER_RUNTIME" volume rm degoog_postgres-data >/dev/null 2>&1 || true
  fi
}

if [ "$PRIOR_STATUS" = "failed" ] || [ "$PRIOR_STATUS" = "in_progress" ] || [ "$PRIOR_STATUS" = "legacy-broken" ]; then
  FAILED_ARCHIVE="$RUN_BACKUP_DIR/failed-run-artifacts"
  mkdir -p "$FAILED_ARCHIVE"
  info "Archiving & purging leftover artifacts from prior failed/incomplete run..."
  for item in \
    "$PI_AGENT_DIR/degoog" \
    "$WEB_SEARCH_CFG" \
    "$PI_AGENT_DIR/APPEND_SYSTEM.md" \
    "$PI_AGENT_DIR/AGENTS.md" \
    "$PI_AGENT_DIR/pi-stack" \
    "$PI_AGENT_DIR/extensions/lazy-browser-tools.ts" \
    "$PI_AGENT_DIR/extensions/workflow-gate.ts" \
    "$PI_AGENT_DIR/extensions/hashline-edit.ts" \
    "$PI_AGENT_DIR/extensions/worktree-helper.ts" \
    "$PI_AGENT_DIR/extensions/lib" \
    "$PI_AGENT_DIR/workflow-gate.json" \
    "$PI_AGENT_DIR/hashline-edit.json" \
    "$PI_AGENT_DIR/worktree-helper.json" \
    "$PI_AGENT_DIR/skills/research-bridge" \
    "$PI_AGENT_DIR/agents" \
    "$PONYTAIL_CFG" \
    "$STATE_FILE"; do
    if [ -e "$item" ] || [ -L "$item" ]; then
      cp -a "$item" "$FAILED_ARCHIVE/" 2>/dev/null || true
    fi
  done
  if [ -d "$PI_AGENT_DIR/degoog" ] && [ ${#COMPOSE_CMD[@]} -gt 0 ]; then
    (cd "$PI_AGENT_DIR/degoog" && "${COMPOSE_CMD[@]}" ps > "$FAILED_ARCHIVE/compose-ps.txt" 2>&1 || true)
    (cd "$PI_AGENT_DIR/degoog" && "${COMPOSE_CMD[@]}" logs --tail=50 > "$FAILED_ARCHIVE/compose-logs.txt" 2>&1 || true)
  fi

  cleanup_degoog_containers "$PI_AGENT_DIR/degoog"
  rm -rf "$PI_AGENT_DIR/degoog"
  rm -f "$WEB_SEARCH_CFG"
  ok "Archived failed-run artifacts to $FAILED_ARCHIVE and cleared stale degoog state."
fi

write_state_json "in_progress" "" ""

# ---------------------------------------------------------------------------
# 4. Install Pi Packages
# ---------------------------------------------------------------------------
CURRENT_STEP="install-pi-packages"
STACK_PACKAGES=(
  "npm:pi-web-access"
  "npm:pi-chrome-dev-tools"
  "npm:context-mode"
  "npm:@dietrichgebert/ponytail"
  "npm:graphify-pi"
  "npm:pi-superpowers-plus"
  "npm:@insaidermobile-ux/pi-security-review"
)

INSTALLED_NEW_PACKAGES=()
if [ "$SKIP_PACKAGES" -eq 0 ]; then
  info "Installing Pi packages..."
  PI_INSTALL_CWD="$(mktemp -d)"
  for pkg in "${STACK_PACKAGES[@]}"; do
    pkg_dir="${pkg#npm:}"
    had_baseline="$(node -e '
      const list = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(list.includes(process.argv[2]) ? "yes" : "no");
    ' "$RUN_BACKUP_DIR/preexisting-packages.json" "$pkg")"
    if [ "$had_baseline" = "no" ]; then
      INSTALLED_NEW_PACKAGES+=("$pkg")
    fi
    if [ -d "$PI_AGENT_DIR/npm/node_modules/$pkg_dir" ]; then
      ok "Already installed: $pkg"
    else
      info "Installing $pkg..."
      LAST_ERROR_HINT="Check network/npm connectivity and run: pi install $pkg"
      (cd "$PI_INSTALL_CWD" && "$PI_BIN" install "$pkg" </dev/null)
    fi
  done
  rm -rf "$PI_INSTALL_CWD"
  PI_INSTALL_CWD=""
fi

node -e '
  const fs = require("fs");
  const [outPath, prevDir, ...added] = process.argv.slice(1);
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync(`${prevDir}/added-packages.json`, "utf8")); } catch {}
  const merged = [...new Set([...(Array.isArray(prev) ? prev : []), ...added])];
  fs.writeFileSync(outPath, JSON.stringify(merged, null, 2) + "\n");
' "$RUN_BACKUP_DIR/added-packages.json" "${PREV_LATEST_DIR:-}" "${INSTALLED_NEW_PACKAGES[@]}"

# ---------------------------------------------------------------------------
# 5. Install Universal Skills (impeccable + deep-research)
# ---------------------------------------------------------------------------
CURRENT_STEP="install-universal-skills"
ADDED_SKILLS=()
if [ "$SKIP_SKILLS" -eq 0 ]; then
  info "Installing universal Agent Skills (impeccable, deep-research)..."
  install_skill_if_missing() {
    local name="$1"
    local spec="$2"
    local had_baseline
    had_baseline="$(node -e '
      const list = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(list.includes(process.argv[2]) ? "yes" : "no");
    ' "$RUN_BACKUP_DIR/preexisting-agent-skills.json" "$name")"
    [ "$had_baseline" = "no" ] && ADDED_SKILLS+=("$name")
    if [ -d "$AGENTS_SKILLS_DIR/$name" ]; then
      ok "Already installed: $name"
    else
      LAST_ERROR_HINT="Ensure git and internet access work, then run: npx -y skills add $spec -g -y"
      npx -y skills add "$spec" -g -y
    fi
  }
  install_skill_if_missing "impeccable" "pbakaus/impeccable@impeccable"
  install_skill_if_missing "deep-research" "199-biotechnologies/claude-deep-research-skill@deep-research"
fi

node -e '
  const fs = require("fs");
  const [outPath, prevDir, ...added] = process.argv.slice(1);
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync(`${prevDir}/added-skills.json`, "utf8")); } catch {}
  const merged = [...new Set([...(Array.isArray(prev) ? prev : []), ...added])];
  fs.writeFileSync(outPath, JSON.stringify(merged, null, 2) + "\n");
' "$RUN_BACKUP_DIR/added-skills.json" "${PREV_LATEST_DIR:-}" "${ADDED_SKILLS[@]}"

# ---------------------------------------------------------------------------
# 6. Install graphifyy CLI & Ensure ~/.local/bin in PATH
# ---------------------------------------------------------------------------
CURRENT_STEP="install-graphify"
GRAPHIFY_INSTALLER=""
if [ -z "$GRAPHIFY_INSTALLER" ] && [ -n "${PREV_LATEST_DIR:-}" ] && [ -f "$PREV_LATEST_DIR/added-graphify.txt" ]; then
  GRAPHIFY_INSTALLER="$(cat "$PREV_LATEST_DIR/added-graphify.txt" 2>/dev/null || true)"
fi

if [ "$SKIP_GRAPHIFY" -eq 0 ]; then
  if [ "$HAS_GRAPHIFY" -eq 1 ]; then
    ok "graphify CLI already installed: $GRAPHIFY_VER"
  else
    info "Installing graphify CLI (graphifyy)..."
    if [ "$HAS_UV" -eq 1 ]; then
      uv tool install graphifyy && GRAPHIFY_INSTALLER="uv" && ok "Installed graphifyy via uv" || warn "uv tool install graphifyy failed."
    elif [ "$HAS_PIPX" -eq 1 ]; then
      pipx install graphifyy && GRAPHIFY_INSTALLER="pipx" && ok "Installed graphifyy via pipx" || warn "pipx install graphifyy failed."
    elif [ "$HAS_PIP" -eq 1 ]; then
      if python3 -m pip install --user graphifyy 2>/dev/null || python3 -m pip install --user --break-system-packages graphifyy 2>/dev/null; then
        GRAPHIFY_INSTALLER="pip"
        ok "Installed graphifyy via pip --user"
      else
        warn "pip install graphifyy failed."
      fi
    else
      warn "Neither uv, pipx, nor python3-pip found — skipping graphifyy CLI install."
    fi
  fi
fi
printf '%s\n' "$GRAPHIFY_INSTALLER" > "$RUN_BACKUP_DIR/added-graphify.txt"

# Ensure ~/.local/bin is in PATH in shell rc if missing
ADDED_SHELL_PATH=0
if ! echo ":$PATH:" | grep -q ":$HOME/.local/bin:"; then
  if [ -x "$HOME/.local/bin/graphify" ] || [ -x "$HOME/.local/bin/podman-compose" ] || [ -n "$GRAPHIFY_INSTALLER" ]; then
    touch "$SHELL_RC"
    if ! grep -q '# >>> pi-stack path >>>' "$SHELL_RC" 2>/dev/null; then
      printf '\n# >>> pi-stack path >>>\nexport PATH="$HOME/.local/bin:$PATH"\n# <<< pi-stack path <<<\n' >> "$SHELL_RC"
      ADDED_SHELL_PATH=1
      ok "Added ~/.local/bin to PATH in $SHELL_RC"
    fi
    export PATH="$HOME/.local/bin:$PATH"
  fi
fi
printf '%s\n' "$ADDED_SHELL_PATH" > "$RUN_BACKUP_DIR/added-shell-path.txt"

# ---------------------------------------------------------------------------
# 7. Configure pi-web-access & Self-Hosted Degoog (Local-First Default)
# ---------------------------------------------------------------------------
CURRENT_STEP="setup-degoog"
STARTED_DEGOOG=0
PODMAN_COMPOSE_INSTALLER=""
DEGOOG_COMPOSE_DIR="$PI_AGENT_DIR/degoog"
RESOLVED_DEGOOG_URL=""

if [ "$SKIP_WEB_CONFIG" -eq 0 ]; then
  if [ "$DEGOOG_MODE" = "local" ]; then
    # Auto-install podman-compose in userspace if approved & needed
    if [ "$CONTAINER_RUNTIME" = "podman" ] && [ ${#COMPOSE_CMD[@]} -eq 0 ] && [ "$INSTALL_PODMAN_COMPOSE_IF_NEEDED" -eq 1 ]; then
      info "Installing podman-compose in userspace (no sudo)..."
      if [ "$HAS_UV" -eq 1 ]; then
        uv tool install podman-compose && PODMAN_COMPOSE_INSTALLER="uv"
      elif [ "$HAS_PIPX" -eq 1 ]; then
        pipx install podman-compose && PODMAN_COMPOSE_INSTALLER="pipx"
      elif [ "$HAS_PIP" -eq 1 ]; then
        (python3 -m pip install --user podman-compose 2>/dev/null || python3 -m pip install --user --break-system-packages podman-compose) && PODMAN_COMPOSE_INSTALLER="pip"
      fi
      export PATH="$HOME/.local/bin:$PATH"
      detect_container_stack
      if [ ${#COMPOSE_CMD[@]} -eq 0 ]; then
        LAST_ERROR_HINT="podman-compose installation succeeded or failed without landing on PATH. Ensure ~/.local/bin is in PATH and re-run."
        err "podman-compose is still unavailable after install attempt."
        exit 1
      fi
      ok "Installed podman-compose ($PODMAN_COMPOSE_INSTALLER)"
      printf '%s\n' "$PODMAN_COMPOSE_INSTALLER" > "$RUN_BACKUP_DIR/added-podman-compose.txt"
    fi

    bootstrap_local_degoog() {
      local target_url="$1"
      local bootstrap_src="$SCRIPT_DIR/degoog/bootstrap-degoog.mjs"
      local bootstrap_dst="$DEGOOG_COMPOSE_DIR/bootstrap-degoog.mjs"
      if [ ! -f "$bootstrap_src" ]; then
        warn "degoog/bootstrap-degoog.mjs not found; skipping automatic engine/transport bootstrap."
        return 0
      fi
      if [ ! -f "$DEGOOG_COMPOSE_DIR/.env" ] && [ -z "${DEGOOG_SETTINGS_PASSWORDS:-}" ]; then
        info "No $DEGOOG_COMPOSE_DIR/.env found (external local degoog); skipping automatic engine bootstrap."
        return 0
      fi
      mkdir -p "$DEGOOG_COMPOSE_DIR"
      cp -a "$bootstrap_src" "$bootstrap_dst"
      chmod +x "$bootstrap_dst" 2>/dev/null || true
      info "Bootstrapping local degoog (Byparr/Browserless/Camoufox transports + all zero-key engines & options)..."
      if node "$bootstrap_dst" --url "$target_url" --env-file "$DEGOOG_COMPOSE_DIR/.env"; then
        ok "Local degoog transports, engines, and defaults configured."
      else
        warn "Degoog bootstrap script reported an issue (you can re-run: node $bootstrap_dst)."
      fi
    }

    verify_local_degoog_search() {
      local target_url="$1"
      local smoke_out
      smoke_out="$(node -e '
        (async () => {
          const baseUrl = process.argv[1];
          const er = await fetch(`${baseUrl}/api/engines`, { signal: AbortSignal.timeout(6000) });
          const ed = er.ok ? await er.json() : {};
          const engines = Array.isArray(ed?.engines) ? ed.engines : [];
          const realEngines = engines.filter(e => e?.id && e.id !== "degoog-engine");
          const webIds = realEngines
            .filter(e => Array.isArray(e.searchTypes) && e.searchTypes.includes("web"))
            .map(e => e.id);
          const fastPick = [
            "degoog-org-official-extensions-duckduckgo-engine",
            "degoog-org-official-extensions-startpage-engine",
            "degoog-org-official-extensions-brave-engine",
            "degoog-org-official-extensions-wikipedia-engine",
            "degoog-org-official-extensions-ecosia-engine",
          ].filter(id => webIds.includes(id));
          const queryEngines = fastPick.length > 0 ? fastPick.slice(0, 3) : webIds.slice(0, 3);
          const sr = await fetch(`${baseUrl}/api/search`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: "pi coding agent",
              type: "web",
              page: 1,
              ...(queryEngines.length > 0 ? { engines: queryEngines } : {}),
            }),
            signal: AbortSignal.timeout(20000),
          });
          if (!sr.ok) {
            console.log(`ERR:HTTP ${sr.status} (${realEngines.length} engines)`);
            process.exit(1);
          }
          const sd = await sr.json();
          const results = Array.isArray(sd?.results) ? sd.results : [];
          const valid = results.filter(x => typeof x?.url === "string" && /^https?:\/\//.test(x.url));
          if (realEngines.length === 0 || valid.length === 0) {
            console.log(`EMPTY:${realEngines.length} engines, ${valid.length} valid results`);
            process.exit(1);
          }
          console.log(`OK:${realEngines.length} engines (${webIds.length} web), ${valid.length} results`);
        })().catch(e => {
          console.log(`ERR:${e?.message || e}`);
          process.exit(1);
        });
      ' "$target_url" 2>/dev/null || true)"
      case "$smoke_out" in
        OK:*) ok "Live local degoog verified: ${smoke_out#OK:}" ;;
        *) warn "Local degoog /api/search smoke check incomplete (${smoke_out:-no response}). Re-run: node $DEGOOG_COMPOSE_DIR/bootstrap-degoog.mjs" ;;
      esac
    }

    if probe_degoog "http://127.0.0.1:4444"; then
      RESOLVED_DEGOOG_URL="http://127.0.0.1:4444"
      ok "Live local degoog already responding at $RESOLVED_DEGOOG_URL"

      # Detect legacy FlareSolverr in existing local degoog compose.yaml and upgrade cleanly to Byparr
      if [ -f "$DEGOOG_COMPOSE_DIR/compose.yaml" ] && [ -f "$SCRIPT_DIR/degoog/compose.yaml" ] && grep -qE '^[[:space:]]*flaresolverr:' "$DEGOOG_COMPOSE_DIR/compose.yaml" && ! grep -qE '^[[:space:]]*byparr:' "$DEGOOG_COMPOSE_DIR/compose.yaml"; then
        if [ "$RUNTIME_READY" -eq 1 ] && [ ${#COMPOSE_CMD[@]} -gt 0 ]; then
          info "Upgrading existing local degoog stack from legacy FlareSolverr to Byparr (preserving .env & Postgres data)..."
          (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" down >/dev/null 2>&1 || true)
          cp -a "$SCRIPT_DIR/degoog/compose.yaml" "$DEGOOG_COMPOSE_DIR/compose.yaml"
          cp -a "$SCRIPT_DIR/degoog/.env.example" "$DEGOOG_COMPOSE_DIR/.env.example"
          for old_fs in degoog-flaresolverr-1 degoog_flaresolverr_1; do
            "$CONTAINER_RUNTIME" rm -f "$old_fs" >/dev/null 2>&1 || true
          done
          if (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" up -d 2>&1 | tee "$RUN_BACKUP_DIR/degoog-byparr-upgrade.log"); then
            info "Waiting for upgraded local degoog /readyz..."
            for _i in $(seq 1 30); do
              if probe_degoog "$RESOLVED_DEGOOG_URL"; then
                ok "Upgraded local degoog with Byparr is live at $RESOLVED_DEGOOG_URL"
                break
              fi
              sleep 2
            done
          else
            warn "Byparr compose upgrade hit an error (see $RUN_BACKUP_DIR/degoog-byparr-upgrade.log); continuing with existing running degoog."
          fi
        else
          warn "Existing local degoog uses legacy FlareSolverr, but container compose is unavailable to upgrade it right now."
        fi
      fi

      bootstrap_local_degoog "$RESOLVED_DEGOOG_URL"
      verify_local_degoog_search "$RESOLVED_DEGOOG_URL"
    else
      if ! check_port_free 4444; then
        LAST_ERROR_HINT="Port 127.0.0.1:4444 is already in use by another process (not responding as degoog /readyz). Stop that service or set a different port, then re-run ./install.sh."
        err "Port 4444 is already occupied."
        exit 1
      fi

      BUNDLED_DEGOOG="$SCRIPT_DIR/degoog"
      if [ ! -f "$BUNDLED_DEGOOG/compose.yaml" ]; then
        LAST_ERROR_HINT="Missing $BUNDLED_DEGOOG/compose.yaml in your pi-stack checkout."
        err "Bundled degoog/compose.yaml not found."
        exit 1
      fi

      info "Deploying local self-hosted degoog stack via ${COMPOSE_CMD[*]} in $DEGOOG_COMPOSE_DIR..."
      mkdir -p "$DEGOOG_COMPOSE_DIR/data"
      cp -a "$BUNDLED_DEGOOG/compose.yaml" "$DEGOOG_COMPOSE_DIR/compose.yaml"
      cp -a "$BUNDLED_DEGOOG/.env.example" "$DEGOOG_COMPOSE_DIR/.env.example"
      cp -a "$BUNDLED_DEGOOG/camoufox" "$DEGOOG_COMPOSE_DIR/"
      [ -f "$BUNDLED_DEGOOG/bootstrap-degoog.mjs" ] && cp -a "$BUNDLED_DEGOOG/bootstrap-degoog.mjs" "$DEGOOG_COMPOSE_DIR/bootstrap-degoog.mjs"

      DEGOOG_PUID="$(id -u)"
      DEGOOG_PGID="$(id -g)"
      if [ "$CONTAINER_RUNTIME" = "podman" ]; then
        # Rootless Podman maps container UID 0 to the host user cleanly
        DEGOOG_PUID=0
        DEGOOG_PGID=0
      fi
      MOUNT_OPTS=""
      if [ "$SELINUX_MODE" = "Enforcing" ] || [ "$SELINUX_MODE" = "Permissive" ]; then
        MOUNT_OPTS=":Z"
      fi

      if [ ! -f "$DEGOOG_COMPOSE_DIR/.env" ]; then
        node -e '
          const fs = require("fs");
          const crypto = require("crypto");
          const [envPath, puid, pgid, tz, mountOpts] = process.argv.slice(1);
          const pgPass = crypto.randomBytes(24).toString("hex");
          const adminPass = crypto.randomBytes(24).toString("hex");
          const content = [
            `PUID=${puid}`,
            `PGID=${pgid}`,
            `TZ=${tz}`,
            `DEGOOG_HOST_BIND=127.0.0.1`,
            `DEGOOG_HOST_PORT=4444`,
            `DEGOOG_DATA_MOUNT_OPTS=${mountOpts}`,
            `POSTGRES_PASSWORD=${pgPass}`,
            `DEGOOG_SETTINGS_PASSWORDS=${adminPass}`,
          ].join("\n") + "\n";
          fs.writeFileSync(envPath, content, { mode: 0o600 });
        ' "$DEGOOG_COMPOSE_DIR/.env" "$DEGOOG_PUID" "$DEGOOG_PGID" "${TZ:-UTC}" "$MOUNT_OPTS"
        ok "Generated randomized credentials in $DEGOOG_COMPOSE_DIR/.env (SELinux opts: '${MOUNT_OPTS:-none}')"
      else
        ok "Preserved existing credentials in $DEGOOG_COMPOSE_DIR/.env"
      fi

      COMPOSE_UP_LOG="$RUN_BACKUP_DIR/degoog-compose-up.log"
      LAST_ERROR_HINT="Check $COMPOSE_UP_LOG and verify '$CONTAINER_RUNTIME info' + internet access to ghcr.io / docker.io, then re-run ./install.sh."
      printf '1\n' > "$RUN_BACKUP_DIR/started-degoog.txt"
      # Clear any half-created containers from a previous failed compose attempt
      (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" down --remove-orphans >/dev/null 2>&1 || true)
      if ! (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" up -d --build 2>&1 | tee "$COMPOSE_UP_LOG"); then
        err "Failed to build/start local degoog containers. See log: $COMPOSE_UP_LOG"
        exit 1
      fi
      STARTED_DEGOOG=1
      RESOLVED_DEGOOG_URL="http://127.0.0.1:4444"

      info "Waiting up to 120s for local degoog /readyz at $RESOLVED_DEGOOG_URL..."
      degoog_ready=0
      for i in $(seq 1 40); do
        if probe_degoog "$RESOLVED_DEGOOG_URL"; then
          degoog_ready=1
          ok "Local degoog is live at $RESOLVED_DEGOOG_URL"
          break
        fi
        # Abort early if any container crashed/exited
        dead_ct="$("$CONTAINER_RUNTIME" ps -a --filter "label=com.docker.compose.project=degoog" --filter "status=exited" --format '{{.Names}}' 2>/dev/null || true)"
        if [ -n "$dead_ct" ] && [ "$i" -gt 5 ]; then
          err "Container(s) exited unexpectedly: $dead_ct"
          (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" ps >&2 || true)
          (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" logs --tail=35 >&2 || true)
          LAST_ERROR_HINT="Inspect the container logs above, fix the cause (often SELinux/volume permissions or image pull), and re-run ./install.sh."
          exit 1
        fi
        sleep 3
      done

      if [ "$degoog_ready" -eq 0 ]; then
        (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" ps >&2 || true)
        (cd "$DEGOOG_COMPOSE_DIR" && "${COMPOSE_CMD[@]}" logs --tail=35 >&2 || true)
        LAST_ERROR_HINT="Local degoog did not pass /readyz within 120s. Inspect the compose logs above and re-run ./install.sh."
        err "Local degoog failed readiness check (refusing to fall back to public degoog.org)."
        exit 1
      fi

      bootstrap_local_degoog "$RESOLVED_DEGOOG_URL"
      verify_local_degoog_search "$RESOLVED_DEGOOG_URL"
    fi
  elif [ "$DEGOOG_MODE" = "url" ]; then
    RESOLVED_DEGOOG_URL="$DEGOOG_URL_ARG"
    if probe_degoog "$RESOLVED_DEGOOG_URL"; then
      ok "Verified self-hosted degoog at $RESOLVED_DEGOOG_URL"
    else
      warn "Could not reach /readyz or /api/engines at $RESOLVED_DEGOOG_URL right now; writing URL anyway."
    fi
  else
    # Explicit public opt-out
    RESOLVED_DEGOOG_URL=""
    warn "Using public https://degoog.org (explicitly requested via --public-degoog / [3])."
  fi

  # Auto-select fast non-CAPTCHA engines when self-hosted degoog /api/engines responds
  FAST_ENGINES_JSON=""
  if [ -n "$RESOLVED_DEGOOG_URL" ]; then
    FAST_ENGINES_JSON="$(node -e '
      (async () => {
        try {
          const r = await fetch(`${process.argv[1]}/api/engines`, { signal: AbortSignal.timeout(4000) });
          if (!r.ok) return;
          const d = await r.json();
          const web = (d.engines || []).filter(e => Array.isArray(e.searchTypes) && e.searchTypes.includes("web")).map(e => e.id);
          const preferred = [
            "degoog-org-official-extensions-duckduckgo-engine",
            "degoog-org-official-extensions-startpage-engine",
            "degoog-org-official-extensions-brave-engine",
            "degoog-org-official-extensions-bing-engine",
            "degoog-org-official-extensions-ecosia-engine",
            "degoog-org-official-extensions-wikipedia-engine",
            "degoog-org-official-extensions-hacker-news-engine",
            "keenableai-degoog-store-keenable-engine",
            "redue-wq-macrogem-web-suite-yep-engine"
          ].filter(id => web.includes(id));
          if (preferred.length >= 2) console.log(JSON.stringify(preferred));
        } catch {}
      })();
    ' "$RESOLVED_DEGOOG_URL" 2>/dev/null || true)"
  fi

  info "Writing $WEB_SEARCH_CFG..."
  mkdir -p "$(dirname "$WEB_SEARCH_CFG")"
  node -e '
    const fs = require("fs");
    const net = require("net");
    const [cfgPath, degoogUrl, fastEnginesRaw, upgradeModeRaw, degoogExplicitRaw] = process.argv.slice(1);
    const upgradeMode = upgradeModeRaw === "1";
    const degoogExplicit = degoogExplicitRaw === "1";

    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}

    cfg.provider = "degoog";
    cfg.searchRouting = {
      providers: ["degoog"],
      fallbackOn: Array.isArray(cfg.searchRouting?.fallbackOn) && cfg.searchRouting.fallbackOn.length > 0
        ? cfg.searchRouting.fallbackOn
        : ["transient", "network", "invalid-response"],
    };

    const addAllowRanges = (cidrs) => {
      const existingRanges = Array.isArray(cfg.ssrf?.allowRanges) ? cfg.ssrf.allowRanges : [];
      const next = [...existingRanges];
      for (const cidr of cidrs) {
        if (!next.includes(cidr)) next.push(cidr);
      }
      cfg.ssrf = {
        ...(cfg.ssrf && typeof cfg.ssrf === "object" ? cfg.ssrf : {}),
        allowRanges: next,
      };
    };

    const effectiveUrl =
      upgradeMode && !degoogExplicit && typeof cfg.degoogBaseUrl === "string" && cfg.degoogBaseUrl.trim()
        ? cfg.degoogBaseUrl.trim()
        : degoogUrl;

    if (effectiveUrl) {
      cfg.degoogBaseUrl = effectiveUrl;
      const u = new URL(effectiveUrl);
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
      if (u.protocol === "http:") cfg.allowHttpBaseUrls = true;
      if (host === "127.0.0.1") addAllowRanges(["127.0.0.1/32"]);
      else if (host === "::1") addAllowRanges(["::1/128"]);
      else if (host === "localhost") addAllowRanges(["127.0.0.1/32", "::1/128"]);
      else if (net.isIPv4(host) && !isLoopback) {
        const parts = host.split(".").map(Number);
        const isPrivate =
          parts[0] === 10 ||
          (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
          (parts[0] === 192 && parts[1] === 168) ||
          (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
        if (isPrivate) addAllowRanges([`${host}/32`]);
      }
    } else {
      delete cfg.degoogBaseUrl;
    }

    const hasCustomEngines = Array.isArray(cfg.degoogEngines) && cfg.degoogEngines.length > 0;
    if (fastEnginesRaw && (!upgradeMode || !hasCustomEngines)) {
      try {
        const parsed = JSON.parse(fastEnginesRaw);
        if (Array.isArray(parsed) && parsed.length > 0) cfg.degoogEngines = parsed;
      } catch {}
    }

    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  ' "$WEB_SEARCH_CFG" "$RESOLVED_DEGOOG_URL" "$FAST_ENGINES_JSON" "$UPGRADE_MODE" "$DEGOOG_MODE_EXPLICIT"
  ok "Configured degoog in $WEB_SEARCH_CFG"
fi

if [ "$STARTED_DEGOOG" -eq 0 ] && [ -n "${PREV_LATEST_DIR:-}" ] && [ -f "$PREV_LATEST_DIR/started-degoog.txt" ]; then
  STARTED_DEGOOG="$(cat "$PREV_LATEST_DIR/started-degoog.txt" 2>/dev/null || echo 0)"
fi
PODMAN_COMPOSE_PREV=""
if [ -z "$PODMAN_COMPOSE_INSTALLER" ] && [ -n "${PREV_LATEST_DIR:-}" ] && [ -f "$PREV_LATEST_DIR/added-podman-compose.txt" ]; then
  PODMAN_COMPOSE_PREV="$(cat "$PREV_LATEST_DIR/added-podman-compose.txt" 2>/dev/null || true)"
fi
printf '%s\n' "$STARTED_DEGOOG" > "$RUN_BACKUP_DIR/started-degoog.txt"
printf '%s\n' "${PODMAN_COMPOSE_INSTALLER:-$PODMAN_COMPOSE_PREV}" > "$RUN_BACKUP_DIR/added-podman-compose.txt"

# ---------------------------------------------------------------------------
# 8. Install pi-stack Contract, Extensions, Bridge Skill, and Subagents
#    - Fresh install: resets global prompt files (backed up) & writes clean defaults
#    - --upgrade: updates pi-stack engine while preserving user AGENTS.md,
#      APPEND_SYSTEM.md, ponytail config, pinned subagent models, and critic config
# ---------------------------------------------------------------------------
CURRENT_STEP="install-configs"
info "Installing pi-stack contract, extensions, skills, and subagents..."

mkdir -p "$PI_AGENT_DIR/pi-stack" "$PI_AGENT_DIR/extensions/lib" "$PI_AGENT_DIR/skills/research-bridge" "$PI_AGENT_DIR/agents" "$(dirname "$PONYTAIL_CFG")"

if [ "$UPGRADE_MODE" -eq 0 ]; then
  # Fresh install: guarantee a clean prompt environment (originals are safely in backup!)
  for stale_prompt in SYSTEM.md APPEND_SYSTEM.md AGENTS.md; do
    if [ -f "$PI_AGENT_DIR/$stale_prompt" ]; then
      rm -f "$PI_AGENT_DIR/$stale_prompt"
      warn "Moved pre-existing $stale_prompt into backup for a clean env (pi-stack now injects its contract via pi-stack/SYSTEM_CONTRACT.md, leaving ~/.pi/agent/AGENTS.md & APPEND_SYSTEM.md free for your own notes)."
    fi
  done
else
  # Upgrade: NEVER overwrite user-owned AGENTS.md or APPEND_SYSTEM.md.
  # Only clean up unmodified legacy pi-stack copies so the contract isn't injected twice.
  node -e '
    const fs = require("fs");
    const path = require("path");
    const agentDir = process.argv[1];

    const checkAndMigrateLegacy = (filename, expectedFirstLine, allowedHeadingPrefixRe) => {
      const full = path.join(agentDir, filename);
      if (!fs.existsSync(full)) return;
      const content = fs.readFileSync(full, "utf8");
      const firstLine = content.split(/\r?\n/, 1)[0].trim();
      if (firstLine !== expectedFirstLine) {
        console.log(`KEEP:${filename}`);
        return;
      }
      const headings = content
        .split(/\r?\n/)
        .filter((l) => /^##\s+/.test(l))
        .map((l) => l.replace(/^##\s+/, "").trim());
      const hasCustomHeading = headings.some((h) => !allowedHeadingPrefixRe.test(h));
      if (hasCustomHeading) {
        console.log(`KEEP_CUSTOM:${filename}`);
        return;
      }
      fs.unlinkSync(full);
      console.log(`MIGRATED:${filename}`);
    };

    checkAndMigrateLegacy(
      "APPEND_SYSTEM.md",
      "# Operating Contract: Decision-Driven Pi Stack",
      /^(?:1\.\s+Mandatory Decision Gate|2\.\s+Task-Triggered Skills|3\.\s+(?:Verification Parity|Code Economy)|4\.\s+Code Economy)/i,
    );
    checkAndMigrateLegacy(
      "AGENTS.md",
      "# Global Agent Notes",
      /^(?:Decision-Driven Workflow Gate|Subagents|OpenRouter\b)/i,
    );
  ' "$PI_AGENT_DIR" | while IFS= read -r line; do
    case "$line" in
      MIGRATED:*)
        ok "Migrated legacy pi-stack ${line#MIGRATED:} into pi-stack/SYSTEM_CONTRACT.md (~/.pi/agent/${line#MIGRATED:} is now 100% yours)."
        ;;
      KEEP:*|KEEP_CUSTOM:*)
        ok "Preserved your custom ~/.pi/agent/${line#*:} untouched."
        ;;
    esac
  done
fi

if [ -d "$PI_AGENT_DIR/skills/graphify" ]; then
  rm -rf "$PI_AGENT_DIR/skills/graphify"
  warn "Removed duplicate ~/.pi/agent/skills/graphify (backed up; graphify-pi provides the native skill)."
fi

# Always update pi-stack's own runtime contract, extensions, and research-bridge skill
cp "$CONFIG_DIR/pi-stack/SYSTEM_CONTRACT.md" "$PI_AGENT_DIR/pi-stack/SYSTEM_CONTRACT.md"
cp "$CONFIG_DIR/extensions/lazy-browser-tools.ts" "$PI_AGENT_DIR/extensions/lazy-browser-tools.ts"
cp "$CONFIG_DIR/extensions/workflow-gate.ts" "$PI_AGENT_DIR/extensions/workflow-gate.ts"
cp "$CONFIG_DIR/extensions/hashline-edit.ts" "$PI_AGENT_DIR/extensions/hashline-edit.ts"
cp "$CONFIG_DIR/extensions/worktree-helper.ts" "$PI_AGENT_DIR/extensions/worktree-helper.ts"
cp "$CONFIG_DIR/extensions/lib/"*.ts "$PI_AGENT_DIR/extensions/lib/"
cp "$CONFIG_DIR/skills/research-bridge/SKILL.md" "$PI_AGENT_DIR/skills/research-bridge/SKILL.md"

# hashline-edit.json & worktree-helper.json: fresh install enables by default; --upgrade preserves user's toggle!
if [ "$UPGRADE_MODE" -eq 0 ] || [ ! -f "$PI_AGENT_DIR/hashline-edit.json" ]; then
  printf '{\n  "enabled": true\n}\n' > "$PI_AGENT_DIR/hashline-edit.json"
fi
if [ "$UPGRADE_MODE" -eq 0 ] || [ ! -f "$PI_AGENT_DIR/worktree-helper.json" ]; then
  printf '{\n  "enabled": true\n}\n' > "$PI_AGENT_DIR/worktree-helper.json"
fi

# Subagent role files: fresh install writes clean copies; --upgrade updates role prompts
# while preserving any user-pinned `model:` frontmatter line on each bundled role!
if [ "$UPGRADE_MODE" -eq 0 ]; then
  cp "$CONFIG_DIR/agents/"*.md "$PI_AGENT_DIR/agents/"
else
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [srcDir, dstDir] = process.argv.slice(1);
    for (const file of fs.readdirSync(srcDir)) {
      if (!file.endsWith(".md")) continue;
      const srcPath = path.join(srcDir, file);
      const dstPath = path.join(dstDir, file);
      let nextContent = fs.readFileSync(srcPath, "utf8");
      if (fs.existsSync(dstPath)) {
        const prevContent = fs.readFileSync(dstPath, "utf8");
        const prevFm = prevContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (prevFm) {
          const modelLine = prevFm[1]
            .split(/\r?\n/)
            .find((l) => /^\s*model\s*:\s*\S+/.test(l));
          if (modelLine) {
            const nextFm = nextContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
            if (nextFm && !/^\s*model\s*:/m.test(nextFm[1])) {
              nextContent = nextContent.replace(
                /^---\r?\n([\s\S]*?)\r?\n---/,
                `---\n$1\n${modelLine.trim()}\n---`,
              );
            }
          }
        }
      }
      fs.writeFileSync(dstPath, nextContent, "utf8");
    }
  ' "$CONFIG_DIR/agents" "$PI_AGENT_DIR/agents"
fi

# Ponytail config: fresh install writes clean default; --upgrade preserves user config (fills missing defaults only)
if [ "$UPGRADE_MODE" -eq 0 ] || [ ! -f "$PONYTAIL_CFG" ]; then
  cp "$CONFIG_DIR/ponytail/config.json" "$PONYTAIL_CFG"
else
  node -e '
    const fs = require("fs");
    const [srcPath, dstPath] = process.argv.slice(1);
    const defaults = JSON.parse(fs.readFileSync(srcPath, "utf8"));
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(dstPath, "utf8")); } catch {}
    const merged = { ...defaults, ...existing };
    fs.writeFileSync(dstPath, JSON.stringify(merged, null, 2) + "\n");
  ' "$CONFIG_DIR/ponytail/config.json" "$PONYTAIL_CFG"
fi

# workflow-gate.json: fresh install writes clean defaults (keeping stored key if present unless overridden);
# --upgrade preserves ALL existing user keys and only overrides explicitly passed CLI flags!
OPENROUTER_KEY_SAVE="$OPENROUTER_KEY_ARG" node -e '
  const fs = require("fs");
  const [cfgPath, mode, model, upgradeModeRaw] = process.argv.slice(1);
  const upgradeMode = upgradeModeRaw === "1";
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
  const key = (process.env.OPENROUTER_KEY_SAVE || prev.openrouterApiKey || "").trim();
  const next = upgradeMode
    ? {
        ...prev,
        criticMode: mode || prev.criticMode || "shortcuts-only",
        criticModel: model || prev.criticModel || "auto-free",
        criticTimeoutMs: typeof prev.criticTimeoutMs === "number" ? prev.criticTimeoutMs : 12000,
        ...(key ? { openrouterApiKey: key } : {}),
      }
    : {
        criticMode: mode || "shortcuts-only",
        criticModel: model || "auto-free",
        criticTimeoutMs: 12000,
        ...(key ? { openrouterApiKey: key } : {}),
      };
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
' "$PI_AGENT_DIR/workflow-gate.json" "$CRITIC_MODE_ARG" "$CRITIC_MODEL_ARG" "$UPGRADE_MODE"

# ---------------------------------------------------------------------------
# 9. Smart-Merge settings.json (preserves existing provider/model/theme/etc.)
# ---------------------------------------------------------------------------
CURRENT_STEP="merge-settings"
info "Smart-merging $PI_AGENT_DIR/settings.json (preserving your model/provider settings)..."

HAS_MCP_JSON=0
[ -f "$PI_AGENT_DIR/mcp.json" ] && HAS_MCP_JSON=1

node -e '
  const fs = require("fs");
  const settingsPath = process.argv[1];
  const disableBuiltins = process.argv[2] === "1";
  const hasMcpJson = process.argv[3] === "1";

  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch {}

  if (!settings.$schema) {
    settings.$schema = "https://pi.dev/schemas/settings.schema.json";
  }

  // Ordered stack packages: context-mode & ponytail MUST load before graphify-pi
  const orderedStack = [
    "npm:pi-web-access",
    "npm:pi-chrome-dev-tools",
    { source: "npm:context-mode", skills: ["pi/skills", "!pi/skills/ctx-upgrade"] },
    { source: "npm:@dietrichgebert/ponytail", skills: ["skills/ponytail-review", "skills/ponytail-audit"] },
    "npm:graphify-pi",
    {
      source: "npm:pi-superpowers-plus",
      extensions: ["extensions/plan-tracker.ts", "extensions/subagent/index.ts"],
    },
    "npm:@insaidermobile-ux/pi-security-review",
  ];

  const sourceOf = (entry) => (typeof entry === "string" ? entry : entry?.source);
  const stackSources = new Set(orderedStack.map(sourceOf));

  const existing = Array.isArray(settings.packages) ? settings.packages : [];
  const extras = existing.filter((p) => {
    const src = sourceOf(p);
    return src && !stackSources.has(src);
  });

  settings.packages = [...orderedStack, ...extras];

  if (disableBuiltins) {
    const exts = Array.isArray(settings.extensions) ? [...settings.extensions] : [];
    const addIfMissing = (flag, positive) => {
      if (!exts.includes(flag) && !exts.includes(positive)) exts.push(flag);
    };
    if (!hasMcpJson) addIfMissing("-builtin:mcp", "+builtin:mcp");
    addIfMissing("-builtin:llama.cpp", "+builtin:llama.cpp");
    if (exts.length > 0) settings.extensions = exts;
  }

  if (!settings.securityReview || typeof settings.securityReview !== "object") {
    settings.securityReview = { maxConcurrentAgents: 3 };
  }
  if (settings.collapseChangelog === undefined) {
    settings.collapseChangelog = true;
  }
  if (!settings.compaction || typeof settings.compaction !== "object") {
    settings.compaction = { enabled: true, reserveTokens: 32768, keepRecentTokens: 20480 };
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
' "$PI_AGENT_DIR/settings.json" "$DISABLE_UNUSED_BUILTINS" "$HAS_MCP_JSON"
ok "settings.json merged cleanly."

# ---------------------------------------------------------------------------
# 10. Post-Install Verification & Summary
# ---------------------------------------------------------------------------
CURRENT_STEP="verify"
info "Verifying installation..."
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$PI_AGENT_DIR/settings.json"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$PI_AGENT_DIR/workflow-gate.json"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$PONYTAIL_CFG"
[ -f "$WEB_SEARCH_CFG" ] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$WEB_SEARCH_CFG"
ok "JSON configs valid."

if [ "$SKIP_GRAPHIFY" -eq 0 ] && command -v graphify >/dev/null 2>&1; then
  ok "graphify CLI verified: $(graphify --version 2>/dev/null || echo 'ready')"
fi

write_state_json "installed" "" ""
INSTALL_COMPLETE=1

WEB_STATUS_LINE="$( [ "$SKIP_WEB_CONFIG" -eq 1 ] && echo "skipped (--skip-web-config)" || echo "$WEB_SEARCH_CFG (provider: degoog${RESOLVED_DEGOOG_URL:+, endpoint: $RESOLVED_DEGOOG_URL})" )"
EFFECTIVE_CRITIC_SUMMARY="$(node -e '
  const fs = require("fs");
  try {
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    console.log(`mode: ${c.criticMode || "shortcuts-only"}, model: ${c.criticModel || "auto-free"}`);
  } catch {
    console.log("mode: shortcuts-only, model: auto-free");
  }
' "$PI_AGENT_DIR/workflow-gate.json" 2>/dev/null || echo "mode: shortcuts-only, model: auto-free")"
LOCAL_DEGOOG_HINT=""
if [ "$RESOLVED_DEGOOG_URL" = "http://127.0.0.1:4444" ] && [ -f "$DEGOOG_COMPOSE_DIR/.env" ]; then
  LOCAL_DEGOOG_HINT="
Local degoog UI & Settings:
  http://127.0.0.1:4444  (password: grep '^DEGOOG_SETTINGS_PASSWORDS=' $DEGOOG_COMPOSE_DIR/.env)
"
fi

cat <<EOF

===========================================================================
 Pi Optimized Stack installed successfully!
===========================================================================

Baseline backup (original pre-stack setup):
  $(cat "$BASELINE_PTR")

Web search config:
  $WEB_STATUS_LINE
${LOCAL_DEGOOG_HINT}
Decision model config:
  $PI_AGENT_DIR/workflow-gate.json ($EFFECTIVE_CRITIC_SUMMARY)

IMPORTANT — Graphify is per-repo opt-in (NOT active globally by default):
  To activate Graphify in any project, open Pi in that repo and run:
    /graphify .
  (Or run 'graphify update .' in your terminal, then check Pi's footer
   for "graphify active · report available".)

To restore your original setup at any time:
  $SCRIPT_DIR/restore.sh          # restore configs & web-search.json
  $SCRIPT_DIR/restore.sh --full   # also remove packages, skills, graphify, & local degoog

See README.md for the full prerequisite, workflow, and troubleshooting guide.
EOF
