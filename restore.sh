#!/usr/bin/env bash
# Pi Optimized Stack Restore / Rollback Script
# Restores your original baseline (or --latest) Pi config, agents, extensions, skills,
# Ponytail config, web-search.json, shell PATH block, and (with --full) removes newly added
# packages, skills, graphifyy, podman-compose, and local degoog containers/volumes.
set -euo pipefail

PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"
BACKUPS_ROOT="$PI_AGENT_DIR/backups"
BASELINE_PTR="$BACKUPS_ROOT/.pi-stack-baseline-backup"
LATEST_PTR="$BACKUPS_ROOT/.pi-stack-latest-backup"
STATE_FILE="$PI_AGENT_DIR/.pi-stack-state.json"

BACKUP_DIR=""
USE_LATEST=0
REMOVE_PACKAGES=0
REMOVE_SKILLS=0
REMOVE_EXTRAS=0
ASSUME_YES=0
PI_REMOVE_CWD=""
trap '[ -n "${PI_REMOVE_CWD:-}" ] && rm -rf "$PI_REMOVE_CWD" 2>/dev/null || true' EXIT

usage() {
  cat <<'EOF'
Usage: ./restore.sh [options] [backup_dir]

Restores your Pi configuration from the baseline backup created by install.sh
(falling back to the latest backup if no baseline pointer exists).

Options:
  --latest            Restore from the latest run backup instead of the original baseline
  --remove-packages   Also `pi remove` npm packages newly installed by install.sh
  --remove-skills     Also remove universal skills (impeccable/deep-research) newly installed by install.sh
  --remove-extras     Also uninstall newly added graphifyy / podman-compose, strip shell PATH block,
                      and stop/remove local degoog containers & volumes
  --full              Equivalent to --remove-packages --remove-skills --remove-extras
  -y, --yes           Skip confirmation prompt
  -h, --help          Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --latest) USE_LATEST=1 ;;
    --remove-packages) REMOVE_PACKAGES=1 ;;
    --remove-skills) REMOVE_SKILLS=1 ;;
    --remove-extras) REMOVE_EXTRAS=1 ;;
    --full) REMOVE_PACKAGES=1; REMOVE_SKILLS=1; REMOVE_EXTRAS=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; usage; exit 1 ;;
    *) BACKUP_DIR="$1" ;;
  esac
  shift
done

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[ERR]\033[0m %s\n' "$*" >&2; }

if [ -z "$BACKUP_DIR" ]; then
  if [ "$USE_LATEST" -eq 0 ] && [ -f "$BASELINE_PTR" ]; then
    BACKUP_DIR="$(cat "$BASELINE_PTR")"
  elif [ -f "$LATEST_PTR" ]; then
    BACKUP_DIR="$(cat "$LATEST_PTR")"
  else
    err "No backup directory specified and no backup pointer found under $BACKUPS_ROOT"
    exit 1
  fi
fi

if [ ! -d "$BACKUP_DIR" ] || [ ! -f "$BACKUP_DIR/existed.list" ]; then
  err "Invalid backup directory: $BACKUP_DIR"
  exit 1
fi

# When restoring baseline after multiple retries, cumulative added-* tracking may live in LATEST_PTR
TRACKING_DIR="$BACKUP_DIR"
if [ -f "$LATEST_PTR" ]; then
  LATEST_DIR="$(cat "$LATEST_PTR" 2>/dev/null || true)"
  if [ -n "$LATEST_DIR" ] && [ -d "$LATEST_DIR" ] && [ -f "$LATEST_DIR/added-packages.json" ]; then
    TRACKING_DIR="$LATEST_DIR"
  fi
fi

info "Backup to restore: $BACKUP_DIR"
if [ "$ASSUME_YES" -eq 0 ] && [ -t 0 ]; then
  printf "Proceed with restore? [y/N] "
  read -r reply
  case "$reply" in
    y|Y|yes|YES) ;;
    *) echo "Aborted."; exit 0 ;;
  esac
fi

existed() {
  grep -qxF "$1" "$BACKUP_DIR/existed.list"
}

restore_item() {
  local rel="$1"
  local dest="$2"
  rm -rf "$dest"
  if existed "$rel" && { [ -e "$BACKUP_DIR/files/$rel" ] || [ -L "$BACKUP_DIR/files/$rel" ]; }; then
    mkdir -p "$(dirname "$dest")"
    cp -a "$BACKUP_DIR/files/$rel" "$dest"
    ok "Restored $dest"
  else
    ok "Removed $dest (did not exist before install)"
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

resolve_pi_bin() {
  local candidates=()
  if command -v pi >/dev/null 2>&1; then
    candidates+=("$(command -v pi)")
  fi
  candidates+=("$HOME/.local/bin/pi" "$HOME/.npm-global/bin/pi")
  if command -v npm >/dev/null 2>&1; then
    local npm_prefix
    npm_prefix="$(npm prefix -g 2>/dev/null || true)"
    [ -n "$npm_prefix" ] && candidates+=("$npm_prefix/bin/pi")
  fi
  local cand
  for cand in "${candidates[@]}"; do
    if is_real_pi_cli "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

# Remove newly added Pi packages BEFORE restoring settings.json so `pi remove` finds them cleanly
if [ "$REMOVE_PACKAGES" -eq 1 ] && [ -f "$TRACKING_DIR/added-packages.json" ]; then
  PI_BIN="$(resolve_pi_bin || true)"
  if [ -z "$PI_BIN" ]; then
    warn "Real Pi coding agent CLI not found — skipping package removal (note: /usr/bin/pi may be Linux CLN math utility)"
  else
    info "Removing Pi packages newly installed by install.sh..."
    PI_REMOVE_CWD="$(mktemp -d)"
    while IFS= read -r pkg <&3; do
      [ -z "$pkg" ] && continue
      (cd "$PI_REMOVE_CWD" && "$PI_BIN" remove "$pkg" </dev/null) || warn "Could not remove $pkg (may already be absent)"
    done 3< <(node -e '
      for (const p of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log(p);
    ' "$TRACKING_DIR/added-packages.json")
    rm -rf "$PI_REMOVE_CWD"
    PI_REMOVE_CWD=""
  fi
fi

# Stop & remove local degoog stack if started by install.sh (or if leftover under ~/.pi/agent/degoog)
if [ "$REMOVE_EXTRAS" -eq 1 ]; then
  DEGOOG_COMPOSE_DIR="$PI_AGENT_DIR/degoog"
  STARTED_FLAG=0
  if [ -f "$TRACKING_DIR/started-degoog.txt" ] && [ "$(cat "$TRACKING_DIR/started-degoog.txt")" = "1" ]; then
    STARTED_FLAG=1
  elif [ -f "$BACKUP_DIR/started-degoog.txt" ] && [ "$(cat "$BACKUP_DIR/started-degoog.txt")" = "1" ]; then
    STARTED_FLAG=1
  fi

  if [ "$STARTED_FLAG" -eq 1 ] || { [ -d "$DEGOOG_COMPOSE_DIR" ] && ! existed "pi/degoog"; }; then
    if [ -d "$DEGOOG_COMPOSE_DIR" ]; then
      local_rt="none"
      if command -v docker >/dev/null 2>&1; then
        if docker info 2>&1 | grep -qi "podman"; then
          local_rt="podman"
        else
          local_rt="docker"
        fi
      elif command -v podman >/dev/null 2>&1; then
        local_rt="podman"
      fi

      if [ "$local_rt" = "docker" ] && docker compose version >/dev/null 2>&1; then
        (cd "$DEGOOG_COMPOSE_DIR" && docker compose down -v --remove-orphans) && ok "Stopped local degoog stack (docker compose)" || true
      elif [ "$local_rt" = "podman" ] && command -v podman-compose >/dev/null 2>&1; then
        (cd "$DEGOOG_COMPOSE_DIR" && podman-compose down -v) && ok "Stopped local degoog stack (podman-compose)" || true
      elif [ "$local_rt" = "podman" ] && [ -x "$HOME/.local/bin/podman-compose" ]; then
        (cd "$DEGOOG_COMPOSE_DIR" && "$HOME/.local/bin/podman-compose" down -v) && ok "Stopped local degoog stack (podman-compose)" || true
      elif [ "$local_rt" = "podman" ] && podman compose version >/dev/null 2>&1; then
        (cd "$DEGOOG_COMPOSE_DIR" && podman compose down -v) && ok "Stopped local degoog stack (podman compose)" || true
      fi
      if [ "$local_rt" != "none" ]; then
        for cname in degoog-degoog-1 degoog-postgres-1 degoog-byparr-1 degoog-flaresolverr-1 degoog-browserless-1 degoog-camoufox-1 degoog_degoog_1 degoog_postgres_1 degoog_byparr_1 degoog_flaresolverr_1 degoog_browserless_1 degoog_camoufox_1; do
          "$local_rt" rm -f "$cname" >/dev/null 2>&1 || true
        done
        "$local_rt" volume rm degoog_postgres-data >/dev/null 2>&1 || true
        "$local_rt" network rm degoog_degoog-net degoog-net >/dev/null 2>&1 || true
      fi
      rm -rf "$DEGOOG_COMPOSE_DIR"
      ok "Removed $DEGOOG_COMPOSE_DIR"
    fi
  fi
fi

info "Restoring backed-up files and directories..."
restore_item "pi/settings.json" "$PI_AGENT_DIR/settings.json"
restore_item "pi/workflow-gate.json" "$PI_AGENT_DIR/workflow-gate.json"
restore_item "pi/hashline-edit.json" "$PI_AGENT_DIR/hashline-edit.json"
restore_item "pi/worktree-helper.json" "$PI_AGENT_DIR/worktree-helper.json"
restore_item "pi/creative-assets.json" "$PI_AGENT_DIR/creative-assets.json"
WS_CFG_PATH=""
if [ -f "$BACKUP_DIR/web-search-cfg-path.txt" ]; then
  WS_CFG_PATH="$(cat "$BACKUP_DIR/web-search-cfg-path.txt")"
elif [ -f "$TRACKING_DIR/web-search-cfg-path.txt" ]; then
  WS_CFG_PATH="$(cat "$TRACKING_DIR/web-search-cfg-path.txt")"
elif [ -f "$PI_AGENT_DIR/web-search.json" ]; then
  WS_CFG_PATH="$PI_AGENT_DIR/web-search.json"
fi
[ -n "$WS_CFG_PATH" ] && restore_item "pi/web-search.json" "$WS_CFG_PATH"
restore_item "pi/SYSTEM.md" "$PI_AGENT_DIR/SYSTEM.md"
restore_item "pi/APPEND_SYSTEM.md" "$PI_AGENT_DIR/APPEND_SYSTEM.md"
restore_item "pi/AGENTS.md" "$PI_AGENT_DIR/AGENTS.md"
restore_item "pi/pi-stack" "$PI_AGENT_DIR/pi-stack"
restore_item "pi/agents" "$PI_AGENT_DIR/agents"
restore_item "pi/extensions" "$PI_AGENT_DIR/extensions"
restore_item "pi/skills" "$PI_AGENT_DIR/skills"
restore_item "ponytail/config.json" "$PONYTAIL_CFG"

if existed "pi/degoog"; then
  restore_item "pi/degoog" "$PI_AGENT_DIR/degoog"
fi

# Strip delimited pi-stack PATH block if added
if [ -f "$TRACKING_DIR/shell-rc-path.txt" ] || [ -f "$BACKUP_DIR/shell-rc-path.txt" ]; then
  SHELL_RC="$(cat "${BACKUP_DIR}/shell-rc-path.txt" 2>/dev/null || cat "${TRACKING_DIR}/shell-rc-path.txt")"
  if [ -f "$SHELL_RC" ]; then
    if ! existed "shell/rc" && [ "$REMOVE_EXTRAS" -eq 1 ]; then
      if grep -q '# >>> pi-stack path >>>' "$SHELL_RC" 2>/dev/null; then
        node -e '
          const fs = require("fs");
          const p = process.argv[1];
          let s = fs.readFileSync(p, "utf8").replace(/\n?# >>> pi-stack path >>>[\s\S]*?# <<< pi-stack path <<<\n?/g, "\n").trim();
          if (!s) fs.unlinkSync(p); else fs.writeFileSync(p, s + "\n");
        ' "$SHELL_RC"
        ok "Cleaned pi-stack PATH block from $SHELL_RC"
      fi
    else
      node -e '
        const fs = require("fs");
        const p = process.argv[1];
        const orig = fs.readFileSync(p, "utf8");
        const re = /\n?# >>> pi-stack path >>>[\s\S]*?# <<< pi-stack path <<<\n?/g;
        if (re.test(orig)) {
          let s = orig.replace(re, "\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n");
          fs.writeFileSync(p, s);
        }
      ' "$SHELL_RC"
    fi
  fi
fi

if [ "$REMOVE_SKILLS" -eq 1 ] && [ -f "$TRACKING_DIR/added-skills.json" ]; then
  info "Removing universal skills newly installed by install.sh..."
  while IFS= read -r skill <&3; do
    [ -z "$skill" ] && continue
    if command -v npx >/dev/null 2>&1; then
      npx -y skills remove "$skill" -g -y </dev/null >/dev/null 2>&1 || true
    fi
    rm -rf "$AGENTS_SKILLS_DIR/$skill"
    ok "Removed skill $skill"
  done 3< <(node -e '
    for (const s of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log(s);
  ' "$TRACKING_DIR/added-skills.json")
fi

uninstall_py_tool() {
  local pkg="$1"
  local inst="$2"
  case "$inst" in
    uv)   uv tool uninstall "$pkg" && ok "Uninstalled $pkg (uv)" || warn "Could not uninstall $pkg via uv" ;;
    pipx) pipx uninstall "$pkg" && ok "Uninstalled $pkg (pipx)" || warn "Could not uninstall $pkg via pipx" ;;
    pip)  python3 -m pip uninstall -y "$pkg" && ok "Uninstalled $pkg (pip)" || warn "Could not uninstall $pkg via pip" ;;
  esac
}

if [ "$REMOVE_EXTRAS" -eq 1 ]; then
  if [ -f "$TRACKING_DIR/added-graphify.txt" ]; then
    uninstall_py_tool "graphifyy" "$(cat "$TRACKING_DIR/added-graphify.txt")"
  fi
  if [ -f "$TRACKING_DIR/added-podman-compose.txt" ]; then
    uninstall_py_tool "podman-compose" "$(cat "$TRACKING_DIR/added-podman-compose.txt")"
  fi
fi

if [ "$USE_LATEST" -eq 0 ] && [ "$REMOVE_PACKAGES" -eq 1 ] && [ "$REMOVE_SKILLS" -eq 1 ] && [ "$REMOVE_EXTRAS" -eq 1 ]; then
  rm -rf "$PI_AGENT_DIR/workflow-gate"
  rm -f "$PI_AGENT_DIR/workflow-gate.json" "$STATE_FILE" "$BASELINE_PTR"
fi

echo ""
ok "Restore complete! Restart 'pi' to load your restored configuration."
echo "Note: Backup preserved at $BACKUP_DIR (delete it manually once you're happy)."
