#!/usr/bin/env bash
# Pi Optimized Stack Installer
# - Automatically installs Pi packages (including pi-web-access + degoog), universal skills, and graphify CLI
# - Supports self-hosted degoog (bundled Docker/Podman Compose stack, existing LAN/remote URL, or public degoog.org)
# - Backs up your existing Pi / Ponytail / web-search setup before touching anything
# - Preserves your existing model, provider, auth, sessions, and custom packages
# - 100% reversible at any time via ./restore.sh (or ./restore.sh --full)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$SCRIPT_DIR/config"
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"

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

DRY_RUN=0
ASSUME_YES=0
SKIP_PACKAGES=0
SKIP_SKILLS=0
SKIP_GRAPHIFY=0
SKIP_WEB_CONFIG=0
AUTO_DEGOOG=0
DEGOOG_URL_ARG=""
DISABLE_UNUSED_BUILTINS=1

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  -y, --yes               Non-interactive mode (accept defaults automatically)
  --dry-run               Show what would be backed up and installed without making changes
  --degoog-url <url>      Point pi-web-access at an existing self-hosted degoog URL
                          (e.g. http://192.168.1.50:4444 or https://degoog.example.com)
  --auto-degoog           Deploy the bundled self-hosted degoog Docker/Podman Compose stack
                          locally on http://127.0.0.1:4444 (if not already running)
  --skip-packages         Skip `pi install` for npm packages
  --skip-skills           Skip `npx skills add` for impeccable and deep-research
  --skip-graphify         Skip automatic `graphifyy` Python CLI installation
  --skip-web-config       Do not write/update web-search.json or start local degoog
  --keep-builtins         Do not add -builtin:mcp / -builtin:llama.cpp to settings.json
  -h, --help              Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --degoog-url)
      shift
      DEGOOG_URL_ARG="${1:-}"
      ;;
    --auto-degoog) AUTO_DEGOOG=1 ;;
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

probe_degoog() {
  local url="${1%/}"
  command -v curl >/dev/null 2>&1 || return 1
  curl -fsS --max-time 4 "${url}/readyz" >/dev/null 2>&1 && return 0
  curl -fsS --max-time 4 "${url}/api/engines" 2>/dev/null \
    | node -e 'try { const d = JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(Array.isArray(d.engines) ? 0 : 1); } catch { process.exit(1); }'
}

detect_compose_bin() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    echo "docker"
  elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
    echo "podman"
  fi
}

# ---------------------------------------------------------------------------
# 1. Preflight checks
# ---------------------------------------------------------------------------
info "Running preflight checks..."
for bin in pi node npm; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    err "Required binary '$bin' not found in PATH."
    exit 1
  fi
done

NODE_VER="$(node -v | sed 's/^v//')"
NODE_MAJOR="$(echo "$NODE_VER" | cut -d. -f1)"
NODE_MINOR="$(echo "$NODE_VER" | cut -d. -f2)"
if [ "$NODE_MAJOR" -lt 24 ] || { [ "$NODE_MAJOR" -eq 24 ] && [ "$NODE_MINOR" -lt 15 ]; }; then
  warn "Node.js v$NODE_VER detected. context-mode requires Node >= 24.15.0 (upgrade Node if context-mode warns)."
else
  ok "Node.js v$NODE_VER"
fi
ok "pi $(pi --version 2>/dev/null || echo '(installed)')"

WEB_SEARCH_CFG="$(resolve_web_search_cfg)"

if [ "$DRY_RUN" -eq 1 ]; then
  info "[DRY RUN] Would back up existing files under $PI_AGENT_DIR, $PONYTAIL_CFG, and $WEB_SEARCH_CFG"
  info "[DRY RUN] Would install 7 Pi npm packages including pi-web-access (unless --skip-packages)"
  info "[DRY RUN] Would install impeccable + deep-research via npx skills (unless --skip-skills)"
  info "[DRY RUN] Would install graphifyy CLI via uv/pipx/pip if missing (unless --skip-graphify)"
  if [ "$AUTO_DEGOOG" -eq 1 ]; then
    info "[DRY RUN] Would deploy bundled self-hosted degoog stack to $PI_AGENT_DIR/degoog (http://127.0.0.1:4444)"
  fi
  info "[DRY RUN] Would configure degoog in $WEB_SEARCH_CFG (unless --skip-web-config)"
  info "[DRY RUN] Would install APPEND_SYSTEM.md, AGENTS.md, lazy-browser-tools.ts, workflow-gate.ts, research-bridge, 6 subagents, ponytail config"
  info "[DRY RUN] Would smart-merge $PI_AGENT_DIR/settings.json preserving your existing provider/model/custom settings"
  exit 0
fi

# ---------------------------------------------------------------------------
# 2. Backup existing user state
# ---------------------------------------------------------------------------
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PI_AGENT_DIR/backups/pi-stack-preinstall-$STAMP"
mkdir -p "$BACKUP_DIR/files" "$PI_AGENT_DIR"

info "Backing up your current setup to: $BACKUP_DIR"

backup_item() {
  local src="$1"
  local rel="$2"
  if [ -e "$src" ] || [ -L "$src" ]; then
    mkdir -p "$(dirname "$BACKUP_DIR/files/$rel")"
    cp -a "$src" "$BACKUP_DIR/files/$rel"
    echo "$rel" >> "$BACKUP_DIR/existed.list"
  fi
}

touch "$BACKUP_DIR/existed.list"
backup_item "$PI_AGENT_DIR/settings.json" "pi/settings.json"
backup_item "$WEB_SEARCH_CFG" "pi/web-search.json"
printf '%s\n' "$WEB_SEARCH_CFG" > "$BACKUP_DIR/web-search-cfg-path.txt"
backup_item "$PI_AGENT_DIR/SYSTEM.md" "pi/SYSTEM.md"
backup_item "$PI_AGENT_DIR/APPEND_SYSTEM.md" "pi/APPEND_SYSTEM.md"
backup_item "$PI_AGENT_DIR/AGENTS.md" "pi/AGENTS.md"
backup_item "$PI_AGENT_DIR/agents" "pi/agents"
backup_item "$PI_AGENT_DIR/extensions" "pi/extensions"
backup_item "$PI_AGENT_DIR/skills" "pi/skills"
backup_item "$PI_AGENT_DIR/degoog" "pi/degoog"
backup_item "$PONYTAIL_CFG" "ponytail/config.json"

node -e '
  const fs = require("fs");
  let pkgs = [];
  try {
    const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    pkgs = (s.packages || []).map(p => typeof p === "string" ? p : p?.source).filter(Boolean);
  } catch {}
  fs.writeFileSync(process.argv[2], JSON.stringify(pkgs, null, 2) + "\n");
' "$PI_AGENT_DIR/settings.json" "$BACKUP_DIR/preexisting-packages.json"

node -e '
  const fs = require("fs");
  let skills = [];
  try { skills = fs.readdirSync(process.argv[1]); } catch {}
  fs.writeFileSync(process.argv[2], JSON.stringify(skills, null, 2) + "\n");
' "$AGENTS_SKILLS_DIR" "$BACKUP_DIR/preexisting-agent-skills.json"

printf '%s\n' "$BACKUP_DIR" > "$PI_AGENT_DIR/backups/.pi-stack-latest-backup"
ok "Backup complete."

# ---------------------------------------------------------------------------
# 3. Install Pi packages
# ---------------------------------------------------------------------------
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
  for pkg in "${STACK_PACKAGES[@]}"; do
    pkg_dir="${pkg#npm:}"
    already="$(node -e '
      const list = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(list.includes(process.argv[2]) ? "yes" : "no");
    ' "$BACKUP_DIR/preexisting-packages.json" "$pkg")"
    if [ "$already" = "yes" ] && [ -d "$PI_AGENT_DIR/npm/node_modules/$pkg_dir" ]; then
      ok "Already installed: $pkg"
    else
      info "Installing $pkg..."
      pi install "$pkg"
      [ "$already" = "no" ] && INSTALLED_NEW_PACKAGES+=("$pkg")
    fi
  done
fi

node -e '
  require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2), null, 2) + "\n");
' "$BACKUP_DIR/added-packages.json" "${INSTALLED_NEW_PACKAGES[@]}"

# ---------------------------------------------------------------------------
# 4. Install universal skills (impeccable + deep-research)
# ---------------------------------------------------------------------------
ADDED_SKILLS=()
if [ "$SKIP_SKILLS" -eq 0 ]; then
  info "Installing universal Agent Skills (impeccable, deep-research)..."
  install_skill_if_missing() {
    local name="$1"
    local spec="$2"
    if [ -d "$AGENTS_SKILLS_DIR/$name" ]; then
      ok "Already installed: $name"
    else
      npx -y skills add "$spec" -g -y
      ADDED_SKILLS+=("$name")
    fi
  }
  install_skill_if_missing "impeccable" "pbakaus/impeccable@impeccable"
  install_skill_if_missing "deep-research" "199-biotechnologies/claude-deep-research-skill@deep-research"
fi

node -e '
  require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2), null, 2) + "\n");
' "$BACKUP_DIR/added-skills.json" "${ADDED_SKILLS[@]}"

# ---------------------------------------------------------------------------
# 5. Automatically install graphifyy Python CLI if missing
# ---------------------------------------------------------------------------
GRAPHIFY_INSTALLER=""
if [ "$SKIP_GRAPHIFY" -eq 0 ]; then
  if command -v graphify >/dev/null 2>&1; then
    ok "graphify CLI already installed: $(graphify --version 2>/dev/null || command -v graphify)"
  else
    info "Installing graphify CLI (graphifyy)..."
    if command -v uv >/dev/null 2>&1; then
      if uv tool install graphifyy; then
        GRAPHIFY_INSTALLER="uv"
        ok "Installed graphifyy via uv"
      else
        warn "uv tool install graphifyy failed; continuing without graphify CLI."
      fi
    elif command -v pipx >/dev/null 2>&1; then
      if pipx install graphifyy; then
        GRAPHIFY_INSTALLER="pipx"
        ok "Installed graphifyy via pipx"
      else
        warn "pipx install graphifyy failed; continuing without graphify CLI."
      fi
    elif command -v python3 >/dev/null 2>&1; then
      if python3 -m pip install --user graphifyy 2>/dev/null || python3 -m pip install --user --break-system-packages graphifyy 2>/dev/null; then
        GRAPHIFY_INSTALLER="pip"
        ok "Installed graphifyy via pip --user"
      else
        warn "Could not auto-install graphifyy (install uv or pipx, then run: uv tool install graphifyy)."
      fi
    else
      warn "Neither uv, pipx, nor python3 found — skipping graphifyy CLI install."
    fi
  fi
fi
printf '%s\n' "$GRAPHIFY_INSTALLER" > "$BACKUP_DIR/added-graphify.txt"

# ---------------------------------------------------------------------------
# 6. Configure pi-web-access + optional self-hosted degoog Compose stack
# ---------------------------------------------------------------------------
STARTED_DEGOOG=0
DEGOOG_COMPOSE_DIR="$PI_AGENT_DIR/degoog"

if [ "$SKIP_WEB_CONFIG" -eq 0 ]; then
  RESOLVED_DEGOOG_URL="${DEGOOG_URL_ARG:-${DEGOOG_URL:-}}"
  START_LOCAL_DEGOOG=0

  if [ -z "$RESOLVED_DEGOOG_URL" ]; then
    if [ "$AUTO_DEGOOG" -eq 1 ]; then
      if probe_degoog "http://127.0.0.1:4444"; then
        RESOLVED_DEGOOG_URL="http://127.0.0.1:4444"
        ok "Detected running local degoog at $RESOLVED_DEGOOG_URL"
      else
        START_LOCAL_DEGOOG=1
      fi
    elif [ "$ASSUME_YES" -eq 0 ] && [ -t 0 ]; then
      printf "Enter self-hosted degoog URL (e.g. http://192.168.1.50:4444), 'local' to deploy Docker/Podman stack on 127.0.0.1:4444, or Enter for public https://degoog.org: "
      read -r user_degoog_choice
      if [ "$user_degoog_choice" = "local" ] || [ "$user_degoog_choice" = "LOCAL" ]; then
        if probe_degoog "http://127.0.0.1:4444"; then
          RESOLVED_DEGOOG_URL="http://127.0.0.1:4444"
          ok "Detected running local degoog at $RESOLVED_DEGOOG_URL"
        else
          START_LOCAL_DEGOOG=1
        fi
      else
        RESOLVED_DEGOOG_URL="${user_degoog_choice%/}"
      fi
    fi
  fi
  RESOLVED_DEGOOG_URL="${RESOLVED_DEGOOG_URL%/}"

  if [ "$START_LOCAL_DEGOOG" -eq 1 ]; then
    CONTAINER_BIN="$(detect_compose_bin || true)"
    BUNDLED_DEGOOG="$SCRIPT_DIR/degoog"
    if [ -n "$CONTAINER_BIN" ] && [ -f "$BUNDLED_DEGOOG/compose.yaml" ]; then
      info "Deploying self-hosted degoog stack via $CONTAINER_BIN compose in $DEGOOG_COMPOSE_DIR..."
      mkdir -p "$DEGOOG_COMPOSE_DIR/data"
      cp -a "$BUNDLED_DEGOOG/compose.yaml" "$DEGOOG_COMPOSE_DIR/compose.yaml"
      cp -a "$BUNDLED_DEGOOG/.env.example" "$DEGOOG_COMPOSE_DIR/.env.example"
      cp -a "$BUNDLED_DEGOOG/camoufox" "$DEGOOG_COMPOSE_DIR/"

      if [ ! -f "$DEGOOG_COMPOSE_DIR/.env" ]; then
        node -e '
          const fs = require("fs");
          const crypto = require("crypto");
          const uid = process.getuid ? process.getuid() : 1000;
          const gid = process.getgid ? process.getgid() : 1000;
          const tz = process.env.TZ || "UTC";
          const pgPass = crypto.randomBytes(24).toString("hex");
          const adminPass = crypto.randomBytes(24).toString("hex");
          const envContent = [
            `PUID=${uid}`,
            `PGID=${gid}`,
            `TZ=${tz}`,
            `DEGOOG_HOST_BIND=127.0.0.1`,
            `POSTGRES_PASSWORD=${pgPass}`,
            `DEGOOG_SETTINGS_PASSWORDS=${adminPass}`,
          ].join("\n") + "\n";
          fs.writeFileSync(process.argv[1], envContent, { mode: 0o600 });
        ' "$DEGOOG_COMPOSE_DIR/.env"
        ok "Generated randomized credentials in $DEGOOG_COMPOSE_DIR/.env"
      fi

      if (cd "$DEGOOG_COMPOSE_DIR" && "$CONTAINER_BIN" compose up -d --build); then
        STARTED_DEGOOG=1
        RESOLVED_DEGOOG_URL="http://127.0.0.1:4444"
        info "Waiting for local degoog to become ready on $RESOLVED_DEGOOG_URL..."
        degoog_ready=0
        for _ in $(seq 1 20); do
          if probe_degoog "$RESOLVED_DEGOOG_URL"; then
            degoog_ready=1
            ok "Local degoog is live at $RESOLVED_DEGOOG_URL"
            break
          fi
          sleep 2
        done
        if [ "$degoog_ready" -eq 0 ]; then
          warn "Local degoog containers started, but /readyz did not answer within 40s (still warming up); saving URL anyway."
        fi
      else
        warn "Failed to start local degoog stack; falling back to public https://degoog.org."
        RESOLVED_DEGOOG_URL=""
      fi
    else
      warn "docker/podman compose not found or bundled degoog/ missing; falling back to public https://degoog.org."
    fi
  fi

  # Optional: if self-hosted degoog is reachable right now, prefer fast non-CAPTCHA engines
  FAST_ENGINES_JSON=""
  if [ -n "$RESOLVED_DEGOOG_URL" ] && command -v curl >/dev/null 2>&1; then
    if ENGINES_RAW="$(curl -sS --max-time 4 "${RESOLVED_DEGOOG_URL}/api/engines" 2>/dev/null)"; then
      FAST_ENGINES_JSON="$(node -e '
        try {
          const d = JSON.parse(process.argv[1]);
          const web = (d.engines || []).filter(e => Array.isArray(e.searchTypes) && e.searchTypes.includes("web")).map(e => e.id);
          const preferred = [
            "degoog-org-official-extensions-duckduckgo-engine",
            "degoog-org-official-extensions-startpage-engine",
            "keenableai-degoog-store-keenable-engine",
            "redue-wq-macrogem-web-suite-yep-engine",
            "degoog-org-official-extensions-wikipedia-engine"
          ].filter(id => web.includes(id));
          if (preferred.length >= 2) console.log(JSON.stringify(preferred));
        } catch {}
      ' "$ENGINES_RAW" 2>/dev/null || true)"
    fi
  fi

  info "Writing $WEB_SEARCH_CFG..."
  mkdir -p "$(dirname "$WEB_SEARCH_CFG")"
  node -e '
    const fs = require("fs");
    const net = require("net");
    const cfgPath = process.argv[1];
    const degoogUrl = process.argv[2];
    const fastEnginesRaw = process.argv[3];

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

    if (degoogUrl) {
      cfg.degoogBaseUrl = degoogUrl;
      const u = new URL(degoogUrl);
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
      if (u.protocol === "http:") {
        cfg.allowHttpBaseUrls = true;
      }
      // Explicitly allow loopback or private-LAN CIDR in ssrf.allowRanges
      if (host === "127.0.0.1") {
        addAllowRanges(["127.0.0.1/32"]);
      } else if (host === "::1") {
        addAllowRanges(["::1/128"]);
      } else if (host === "localhost") {
        addAllowRanges(["127.0.0.1/32", "::1/128"]);
      } else if (net.isIPv4(host) && !isLoopback) {
        const parts = host.split(".").map(Number);
        const isPrivate =
          parts[0] === 10 ||
          (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
          (parts[0] === 192 && parts[1] === 168) ||
          (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
        if (isPrivate) addAllowRanges([`${host}/32`]);
      }
    }

    if (fastEnginesRaw) {
      try {
        const parsed = JSON.parse(fastEnginesRaw);
        if (Array.isArray(parsed) && parsed.length > 0) cfg.degoogEngines = parsed;
      } catch {}
    }

    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  ' "$WEB_SEARCH_CFG" "$RESOLVED_DEGOOG_URL" "$FAST_ENGINES_JSON"
  ok "Configured degoog in $WEB_SEARCH_CFG"
fi
printf '%s\n' "$STARTED_DEGOOG" > "$BACKUP_DIR/started-degoog.txt"

# ---------------------------------------------------------------------------
# 7. Install sanitized configs, extensions, bridge skill, and subagents
# ---------------------------------------------------------------------------
info "Installing APPEND_SYSTEM.md, AGENTS.md, extensions, skills, and subagents..."

mkdir -p "$PI_AGENT_DIR/extensions" "$PI_AGENT_DIR/skills/research-bridge" "$PI_AGENT_DIR/agents" "$(dirname "$PONYTAIL_CFG")"

if [ -f "$PI_AGENT_DIR/SYSTEM.md" ]; then
  rm -f "$PI_AGENT_DIR/SYSTEM.md"
  warn "Moved your previous SYSTEM.md into backup so Pi's built-in prompt + APPEND_SYSTEM.md work cleanly."
fi

if [ -d "$PI_AGENT_DIR/skills/graphify" ]; then
  rm -rf "$PI_AGENT_DIR/skills/graphify"
  warn "Removed duplicate ~/.pi/agent/skills/graphify (backed up; graphify-pi provides the native skill)."
fi

cp "$CONFIG_DIR/APPEND_SYSTEM.md" "$PI_AGENT_DIR/APPEND_SYSTEM.md"
cp "$CONFIG_DIR/AGENTS.md" "$PI_AGENT_DIR/AGENTS.md"
cp "$CONFIG_DIR/extensions/lazy-browser-tools.ts" "$PI_AGENT_DIR/extensions/lazy-browser-tools.ts"
cp "$CONFIG_DIR/extensions/workflow-gate.ts" "$PI_AGENT_DIR/extensions/workflow-gate.ts"
cp "$CONFIG_DIR/skills/research-bridge/SKILL.md" "$PI_AGENT_DIR/skills/research-bridge/SKILL.md"
cp "$CONFIG_DIR/agents/"*.md "$PI_AGENT_DIR/agents/"
cp "$CONFIG_DIR/ponytail/config.json" "$PONYTAIL_CFG"

# ---------------------------------------------------------------------------
# 8. Smart-merge settings.json (preserves existing provider/model/theme/etc.)
# ---------------------------------------------------------------------------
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
  // so before_agent_start structured sections compose without clobbering.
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
# 9. Post-install verification
# ---------------------------------------------------------------------------
info "Verifying installation..."
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$PI_AGENT_DIR/settings.json"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$PONYTAIL_CFG"
[ -f "$WEB_SEARCH_CFG" ] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$WEB_SEARCH_CFG"
ok "JSON configs valid."

cat <<EOF

===========================================================================
 Pi Optimized Stack installed successfully!
===========================================================================

Backup saved at:
  $BACKUP_DIR

Web search config:
  $WEB_SEARCH_CFG (provider: degoog${RESOLVED_DEGOOG_URL:+, endpoint: $RESOLVED_DEGOOG_URL})

To restore your exact previous setup at any time:
  $SCRIPT_DIR/restore.sh          # restore configs & web-search.json
  $SCRIPT_DIR/restore.sh --full   # also remove newly installed packages/skills/graphify/degoog

Next step:
  Start 'pi' in any repo and check '/browser-tools status' or '/workflow-status'.
  See README.md (and degoog/README.md) for the full workflow and slash-command cheat sheet.
EOF
