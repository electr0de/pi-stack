#!/usr/bin/env bash
# Pi Optimized Stack Installer
# - Automatically installs Pi packages, universal skills, graphify CLI, and SearXNG wiring
# - Backs up your existing Pi / Ponytail / shell setup before touching anything
# - Preserves your existing model, provider, auth, sessions, and custom packages
# - 100% reversible at any time via ./restore.sh (or ./restore.sh --full)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$SCRIPT_DIR/config"
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"

DRY_RUN=0
ASSUME_YES=0
SKIP_PACKAGES=0
SKIP_SKILLS=0
SKIP_GRAPHIFY=0
SKIP_SEARXNG=0
AUTO_SEARXNG=0
SEARXNG_URL_ARG=""
DISABLE_UNUSED_BUILTINS=1

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  -y, --yes               Non-interactive mode (accept defaults automatically)
  --dry-run               Show what would be backed up and installed without making changes
  --searxng-url <url>     Use an existing SearXNG endpoint (e.g. http://127.0.0.1:8080)
  --auto-searxng          Automatically start local SearXNG container if none is running
  --skip-packages         Skip `pi install` for npm packages
  --skip-skills           Skip `npx skills add` for impeccable and deep-research
  --skip-graphify         Skip automatic `graphifyy` Python CLI installation
  --skip-searxng          Skip SearXNG detection/container setup and shell env wiring
  --keep-builtins         Do not add -builtin:mcp / -builtin:llama.cpp to settings.json
  -h, --help              Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --searxng-url)
      shift
      SEARXNG_URL_ARG="${1:-}"
      ;;
    --auto-searxng) AUTO_SEARXNG=1 ;;
    --skip-packages) SKIP_PACKAGES=1 ;;
    --skip-skills) SKIP_SKILLS=1 ;;
    --skip-graphify) SKIP_GRAPHIFY=1 ;;
    --skip-searxng) SKIP_SEARXNG=1 ;;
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

detect_shell_rc() {
  local sh_name
  sh_name="$(basename "${SHELL:-bash}")"
  if [ "$sh_name" = "zsh" ]; then
    echo "$HOME/.zshenv"
  else
    echo "$HOME/.bashrc"
  fi
}

probe_searxng() {
  local url="${1%/}"
  command -v curl >/dev/null 2>&1 || return 1
  curl -sS --max-time 4 "${url}/search?q=test&format=json" 2>/dev/null \
    | node -e 'try { const j = JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(Array.isArray(j.results) ? 0 : 1); } catch { process.exit(1); }'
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

SHELL_RC="$(detect_shell_rc)"

if [ "$DRY_RUN" -eq 1 ]; then
  info "[DRY RUN] Would back up existing files under $PI_AGENT_DIR, $PONYTAIL_CFG, and $SHELL_RC"
  info "[DRY RUN] Would install 8 Pi npm packages (unless --skip-packages)"
  info "[DRY RUN] Would install impeccable + deep-research via npx skills (unless --skip-skills)"
  info "[DRY RUN] Would install graphifyy CLI via uv/pipx/pip if missing (unless --skip-graphify)"
  info "[DRY RUN] Would configure SearXNG + wire SEARXNG_URL & PI_SUBAGENT_ENV_PASSTHROUGH in $SHELL_RC (unless --skip-searxng)"
  info "[DRY RUN] Would install APPEND_SYSTEM.md, AGENTS.md, lazy-browser-tools.ts, research-bridge, 6 subagents, ponytail config"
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
backup_item "$PI_AGENT_DIR/SYSTEM.md" "pi/SYSTEM.md"
backup_item "$PI_AGENT_DIR/APPEND_SYSTEM.md" "pi/APPEND_SYSTEM.md"
backup_item "$PI_AGENT_DIR/AGENTS.md" "pi/AGENTS.md"
backup_item "$PI_AGENT_DIR/agents" "pi/agents"
backup_item "$PI_AGENT_DIR/extensions" "pi/extensions"
backup_item "$PI_AGENT_DIR/skills" "pi/skills"
backup_item "$PONYTAIL_CFG" "ponytail/config.json"
backup_item "$SHELL_RC" "shell/rc"
printf '%s\n' "$SHELL_RC" > "$BACKUP_DIR/shell-rc-path.txt"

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
  "npm:pi-searxng-search"
  "npm:pi-smart-fetch"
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
# 6. Automatic SearXNG detection / optional local container + shell env wiring
# ---------------------------------------------------------------------------
RESOLVED_SEARXNG_URL="${SEARXNG_URL_ARG:-${SEARXNG_URL:-http://127.0.0.1:8080}}"
STARTED_SEARXNG=0
SEARXNG_COMPOSE_DIR="$PI_AGENT_DIR/searxng"

if [ "$SKIP_SEARXNG" -eq 0 ]; then
  info "Checking SearXNG endpoint ($RESOLVED_SEARXNG_URL)..."
  if probe_searxng "$RESOLVED_SEARXNG_URL"; then
    ok "Live SearXNG JSON API detected at $RESOLVED_SEARXNG_URL"
  else
    warn "No live SearXNG JSON endpoint responded at $RESOLVED_SEARXNG_URL."

    # Offer interactive choice unless non-interactive
    START_LOCAL=0
    if [ "$AUTO_SEARXNG" -eq 1 ]; then
      START_LOCAL=1
    elif [ "$ASSUME_YES" -eq 0 ] && [ -t 0 ]; then
      printf "Enter an existing SearXNG URL, or press Enter to start a local SearXNG container on 127.0.0.1:8080 (type 'skip' to configure later): "
      read -r user_url
      if [ "$user_url" = "skip" ]; then
        warn "Skipping SearXNG startup — you can set SEARXNG_URL later."
      elif [ -n "$user_url" ]; then
        RESOLVED_SEARXNG_URL="${user_url%/}"
        if probe_searxng "$RESOLVED_SEARXNG_URL"; then
          ok "Verified SearXNG at $RESOLVED_SEARXNG_URL"
        else
          warn "Could not verify JSON output at $RESOLVED_SEARXNG_URL right now; saving URL anyway."
        fi
      else
        START_LOCAL=1
      fi
    fi

    if [ "$START_LOCAL" -eq 1 ]; then
      BUNDLED_SEARXNG="$PI_AGENT_DIR/npm/node_modules/pi-searxng-search/searxng"
      CONTAINER_BIN=""
      if command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
        CONTAINER_BIN="podman"
      elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        CONTAINER_BIN="docker"
      fi

      if [ -n "$CONTAINER_BIN" ] && [ -d "$BUNDLED_SEARXNG" ]; then
        info "Starting local SearXNG via $CONTAINER_BIN compose in $SEARXNG_COMPOSE_DIR..."
        mkdir -p "$SEARXNG_COMPOSE_DIR"
        cp -a "$BUNDLED_SEARXNG/." "$SEARXNG_COMPOSE_DIR/"
        if (cd "$SEARXNG_COMPOSE_DIR" && "$CONTAINER_BIN" compose up -d); then
          STARTED_SEARXNG=1
          RESOLVED_SEARXNG_URL="http://127.0.0.1:8080"
          info "Waiting for local SearXNG to come up..."
          for _ in 1 2 3 4 5 6 7 8 9 10; do
            if probe_searxng "$RESOLVED_SEARXNG_URL"; then
              ok "Local SearXNG is live at $RESOLVED_SEARXNG_URL"
              break
            fi
            sleep 2
          done
        else
          warn "Failed to start local SearXNG container; continuing."
        fi
      else
        warn "podman/docker compose or bundled searxng config not available; skipping local container."
      fi
    fi
  fi

  # Wire SEARXNG_URL + PI_SUBAGENT_ENV_PASSTHROUGH cleanly into shell rc (delimited block for safe rollback)
  info "Updating $SHELL_RC with SEARXNG_URL and PI_SUBAGENT_ENV_PASSTHROUGH..."
  touch "$SHELL_RC"
  node -e '
    const fs = require("fs");
    const rcPath = process.argv[1];
    const url = process.argv[2];
    const START = "# >>> pi-stack env >>>";
    const END = "# <<< pi-stack env <<<";
    const block = [
      START,
      `export PATH="$HOME/.local/bin:$PATH"`,
      `export SEARXNG_URL="${url}"`,
      `export PI_SUBAGENT_ENV_PASSTHROUGH="SEARXNG_URL"`,
      END,
    ].join("\n");
    let content = fs.readFileSync(rcPath, "utf8");
    const re = new RegExp(`${START}[\\s\\S]*?${END}\\n?`, "g");
    content = content.replace(re, "");
    if (content.length > 0 && !content.endsWith("\n")) content += "\n";
    content += "\n" + block + "\n";
    fs.writeFileSync(rcPath, content);
  ' "$SHELL_RC" "${RESOLVED_SEARXNG_URL%/}"
  ok "Wired environment block in $SHELL_RC"
fi
printf '%s\n' "$STARTED_SEARXNG" > "$BACKUP_DIR/started-searxng.txt"

# ---------------------------------------------------------------------------
# 7. Install sanitized configs, extension, bridge skill, and subagents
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
    "npm:pi-searxng-search",
    "npm:pi-smart-fetch",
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
ok "JSON configs valid."

cat <<EOF

===========================================================================
 Pi Optimized Stack installed successfully!
===========================================================================

Backup saved at:
  $BACKUP_DIR

To restore your exact previous setup at any time:
  $SCRIPT_DIR/restore.sh          # restore configs & shell env
  $SCRIPT_DIR/restore.sh --full   # also remove newly installed packages/skills/graphify/searxng

Next step:
  Open a new terminal (or run: source $SHELL_RC) and start 'pi'.
  See README.md for the full workflow and slash-command cheat sheet.
EOF
