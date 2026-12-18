#!/usr/bin/env bash
# Pi Optimized Stack Restore / Rollback Script
# Restores your exact pre-install Pi config, agents, extensions, skills, Ponytail config,
# shell env block, and (with --full) removes newly added packages, skills, graphifyy, and SearXNG container.
set -euo pipefail

PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
PONYTAIL_CFG="$XDG_CFG/ponytail/config.json"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"
LATEST_PTR="$PI_AGENT_DIR/backups/.pi-stack-latest-backup"

BACKUP_DIR=""
REMOVE_PACKAGES=0
REMOVE_SKILLS=0
REMOVE_EXTRAS=0
ASSUME_YES=0

usage() {
  cat <<'EOF'
Usage: ./restore.sh [options] [backup_dir]

Restores your Pi configuration from a backup created by install.sh.
If backup_dir is omitted, restores from the most recent backup.

Options:
  --remove-packages   Also `pi remove` npm packages newly installed by install.sh
  --remove-skills     Also remove universal skills (impeccable/deep-research) newly installed by install.sh
  --remove-extras     Also uninstall newly added graphifyy CLI and stop local SearXNG container if started
  --full              Equivalent to --remove-packages --remove-skills --remove-extras
  -y, --yes           Skip confirmation prompt
  -h, --help          Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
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
  if [ -f "$LATEST_PTR" ]; then
    BACKUP_DIR="$(cat "$LATEST_PTR")"
  else
    err "No backup directory specified and no latest backup pointer found at $LATEST_PTR"
    exit 1
  fi
fi

if [ ! -d "$BACKUP_DIR" ] || [ ! -f "$BACKUP_DIR/existed.list" ]; then
  err "Invalid backup directory: $BACKUP_DIR"
  exit 1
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

# Remove newly added Pi packages BEFORE restoring settings.json so `pi remove` finds them cleanly
if [ "$REMOVE_PACKAGES" -eq 1 ] && [ -f "$BACKUP_DIR/added-packages.json" ]; then
  info "Removing Pi packages newly installed by install.sh..."
  while IFS= read -r pkg; do
    [ -z "$pkg" ] && continue
    pi remove "$pkg" || warn "Could not remove $pkg (may already be absent)"
  done < <(node -e '
    for (const p of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log(p);
  ' "$BACKUP_DIR/added-packages.json")
fi

info "Restoring backed-up files and directories..."
restore_item "pi/settings.json" "$PI_AGENT_DIR/settings.json"
if [ -f "$BACKUP_DIR/web-search-cfg-path.txt" ]; then
  restore_item "pi/web-search.json" "$(cat "$BACKUP_DIR/web-search-cfg-path.txt")"
fi
restore_item "pi/SYSTEM.md" "$PI_AGENT_DIR/SYSTEM.md"
restore_item "pi/APPEND_SYSTEM.md" "$PI_AGENT_DIR/APPEND_SYSTEM.md"
restore_item "pi/AGENTS.md" "$PI_AGENT_DIR/AGENTS.md"
restore_item "pi/agents" "$PI_AGENT_DIR/agents"
restore_item "pi/extensions" "$PI_AGENT_DIR/extensions"
restore_item "pi/skills" "$PI_AGENT_DIR/skills"
restore_item "ponytail/config.json" "$PONYTAIL_CFG"

# Cleanly remove only the delimited pi-stack env block from shell rc (preserves later edits!)
if [ -f "$BACKUP_DIR/shell-rc-path.txt" ]; then
  SHELL_RC="$(cat "$BACKUP_DIR/shell-rc-path.txt")"
  if [ -f "$SHELL_RC" ]; then
    if ! existed "shell/rc"; then
      rm -f "$SHELL_RC"
      ok "Removed $SHELL_RC (did not exist before install)"
    else
      node -e '
        const fs = require("fs");
        const p = process.argv[1];
        const re = /\n?# >>> pi-stack env >>>[\s\S]*?# <<< pi-stack env <<<\n?/g;
        let s = fs.readFileSync(p, "utf8").replace(re, "\n");
        s = s.replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n");
        fs.writeFileSync(p, s);
      ' "$SHELL_RC"
      ok "Removed pi-stack env block from $SHELL_RC"
    fi
  fi
fi

if [ "$REMOVE_SKILLS" -eq 1 ] && [ -f "$BACKUP_DIR/added-skills.json" ]; then
  info "Removing universal skills newly installed by install.sh..."
  while IFS= read -r skill; do
    [ -z "$skill" ] && continue
    if command -v npx >/dev/null 2>&1; then
      npx -y skills remove "$skill" -g -y >/dev/null 2>&1 || true
    fi
    rm -rf "$AGENTS_SKILLS_DIR/$skill"
    ok "Removed skill $skill"
  done < <(node -e '
    for (const s of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log(s);
  ' "$BACKUP_DIR/added-skills.json")
fi

if [ "$REMOVE_EXTRAS" -eq 1 ]; then
  if [ -f "$BACKUP_DIR/added-graphify.txt" ]; then
    G_INST="$(cat "$BACKUP_DIR/added-graphify.txt")"
    case "$G_INST" in
      uv)   uv tool uninstall graphifyy && ok "Uninstalled graphifyy (uv)" || warn "Could not uninstall graphifyy via uv" ;;
      pipx) pipx uninstall graphifyy && ok "Uninstalled graphifyy (pipx)" || warn "Could not uninstall graphifyy via pipx" ;;
      pip)  python3 -m pip uninstall -y graphifyy && ok "Uninstalled graphifyy (pip)" || warn "Could not uninstall graphifyy via pip" ;;
    esac
  fi

  if [ -f "$BACKUP_DIR/started-searxng.txt" ] && [ "$(cat "$BACKUP_DIR/started-searxng.txt")" = "1" ]; then
    SEARXNG_COMPOSE_DIR="$PI_AGENT_DIR/searxng"
    if [ -d "$SEARXNG_COMPOSE_DIR" ]; then
      if command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
        (cd "$SEARXNG_COMPOSE_DIR" && podman compose down) && ok "Stopped local SearXNG (podman)" || true
      elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        (cd "$SEARXNG_COMPOSE_DIR" && docker compose down) && ok "Stopped local SearXNG (docker)" || true
      fi
      rm -rf "$SEARXNG_COMPOSE_DIR"
    fi
  fi
fi

echo ""
ok "Restore complete! Restart 'pi' (and open a new terminal) to load your restored configuration."
echo "Note: Backup preserved at $BACKUP_DIR (delete it manually once you're happy)."
