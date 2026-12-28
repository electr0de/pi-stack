#!/usr/bin/env bash
# End-to-end KVM Linux VM test for Pi Optimized Stack.
# Boots a disposable Fedora Cloud KVM VM (real systemd, SELinux Enforcing, rootless Podman)
# via QEMU + cloud-init ISO to test:
#   1. Local-First fail-fast when neither Docker nor Podman is installed
#   2. Legacy/failed-run artifact archiving & purge + baseline backup preservation
#   3. Automatic rootless podman-compose install + SELinux :Z + 5-container degoog startup
#   4. Live /readyz + /api/search + pi-web-access searchWithDegoog + graphify CLI
#   5. Idempotent re-run & full ./restore.sh --full rollback
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/pi-stack-vm"
IMAGE_URL="https://download.fedoraproject.org/pub/fedora/linux/releases/41/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-41-1.4.x86_64.qcow2"
BASE_IMG="$CACHE_DIR/fedora-41-cloud.qcow2"

for bin in qemu-system-x86_64 qemu-img ssh scp ssh-keygen curl; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "Missing required host tool '$bin'. On Arch: sudo pacman -S --needed qemu-base cdrtools" >&2
    exit 1
  fi
done

ISO_BIN=""
if command -v mkisofs >/dev/null 2>&1; then
  ISO_BIN="mkisofs"
elif command -v genisoimage >/dev/null 2>&1; then
  ISO_BIN="genisoimage"
elif command -v xorriso >/dev/null 2>&1; then
  ISO_BIN="xorriso"
else
  echo "Missing ISO builder (mkisofs, genisoimage, or xorriso). On Arch: sudo pacman -S --needed cdrtools" >&2
  exit 1
fi

if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
  echo "Error: /dev/kvm is not readable/writable by $(whoami)." >&2
  exit 1
fi

mkdir -p "$CACHE_DIR"
if [ ! -f "$BASE_IMG" ]; then
  echo "==> Downloading Fedora 41 Cloud base image to $BASE_IMG..."
  curl -fL --progress-bar "$IMAGE_URL" -o "$BASE_IMG.tmp"
  mv "$BASE_IMG.tmp" "$BASE_IMG"
fi

WORK_DIR="$(mktemp -d /tmp/pi-stack-vm.XXXXXX)"
VM_PID=""
cleanup() {
  if [ -n "$VM_PID" ] && kill -0 "$VM_PID" 2>/dev/null; then
    kill "$VM_PID" 2>/dev/null || true
    wait "$VM_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Pick an unused local SSH forward port
SSH_PORT="$(node -e '
  const net = require("net");
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
')"

ssh-keygen -t ed25519 -N "" -f "$WORK_DIR/id_ed25519" -q
PUB_KEY="$(cat "$WORK_DIR/id_ed25519.pub")"

mkdir -p "$WORK_DIR/cidata"
cat > "$WORK_DIR/cidata/meta-data" <<EOF
instance-id: pi-stack-vm-$(date +%s)
local-hostname: pi-stack-vm
EOF

cat > "$WORK_DIR/cidata/user-data" <<EOF
#cloud-config
users:
  - name: tester
    groups: wheel
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - $PUB_KEY
package_update: false
packages:
  - git
  - curl
  - python3
  - python3-pip
EOF

if [ "$ISO_BIN" = "xorriso" ]; then
  xorriso -as mkisofs -output "$WORK_DIR/seed.iso" -volid cidata -joliet -rock "$WORK_DIR/cidata" >/dev/null 2>&1
else
  "$ISO_BIN" -output "$WORK_DIR/seed.iso" -volid cidata -joliet -rock "$WORK_DIR/cidata" >/dev/null 2>&1
fi

qemu-img create -f qcow2 -F qcow2 -b "$BASE_IMG" "$WORK_DIR/overlay.qcow2" 25G >/dev/null

echo "==> Booting KVM VM (SSH on 127.0.0.1:$SSH_PORT)..."
qemu-system-x86_64 \
  -enable-kvm \
  -cpu host \
  -m 6144 \
  -smp 4 \
  -nographic \
  -serial "file:$WORK_DIR/console.log" \
  -drive "file=$WORK_DIR/overlay.qcow2,if=virtio,format=qcow2" \
  -drive "file=$WORK_DIR/seed.iso,if=virtio,media=cdrom,readonly=on" \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22" \
  -device virtio-net-pci,netdev=net0 &
VM_PID=$!

SSH_OPTS=(-i "$WORK_DIR/id_ed25519" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -p "$SSH_PORT")
vm_ssh() { ssh "${SSH_OPTS[@]}" tester@127.0.0.1 "$@"; }

echo "==> Waiting for VM SSH & cloud-init completion..."
for i in $(seq 1 60); do
  if vm_ssh "cloud-init status --wait >/dev/null 2>&1 || test -f /var/lib/cloud/instance/boot-finished"; then
    break
  fi
  sleep 3
  if [ "$i" -eq 60 ]; then
    echo "Timed out waiting for VM SSH. Console tail:" >&2
    tail -n 40 "$WORK_DIR/console.log" >&2 || true
    exit 1
  fi
done
echo "==> VM ready!"

# Copy pi-stack repository cleanly (excluding .git) into the VM
tar -C "$SCRIPT_DIR" --exclude='.git' --exclude='degoog/.env' --exclude='degoog/data' -cf - . \
  | vm_ssh "mkdir -p ~/pi-stack && tar -xf - -C ~/pi-stack"

echo "==> Running full KVM VM test suite..."
vm_ssh 'bash -euo pipefail' <<'EOF'
echo "--- [1/7] Verifying SELinux Enforcing & installing Node 24 + pi + uv ---"
getenforce | grep -qx "Enforcing" && echo "OK: SELinux is Enforcing"
curl -fsSL https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-x64.tar.xz -o /tmp/node.tar.xz
sudo mkdir -p /usr/local/lib/nodejs
sudo tar -xJf /tmp/node.tar.xz -C /usr/local/lib/nodejs
sudo ln -sf /usr/local/lib/nodejs/node-v24.15.0-linux-x64/bin/node /usr/local/bin/node
sudo ln -sf /usr/local/lib/nodejs/node-v24.15.0-linux-x64/bin/npm /usr/local/bin/npm
sudo ln -sf /usr/local/lib/nodejs/node-v24.15.0-linux-x64/bin/npx /usr/local/bin/npx
sudo npm install -g @earendil-works/pi-coding-agent
sudo ln -sf /usr/local/lib/nodejs/node-v24.15.0-linux-x64/bin/pi /usr/local/bin/pi
curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"

echo "--- [2/7] Seeding baseline setup & testing fail-fast without container runtime ---"
mkdir -p "$HOME/.pi/agent/skills/graphify" "$HOME/.config/ponytail"
printf "VM ORIGINAL SYSTEM\n" > "$HOME/.pi/agent/SYSTEM.md"
printf "VM ORIGINAL AGENTS\n" > "$HOME/.pi/agent/AGENTS.md"
printf "{\"defaultMode\":\"full\"}\n" > "$HOME/.config/ponytail/config.json"
printf "{\"defaultProvider\":\"deepseek\",\"defaultModel\":\"deepseek-flash\"}\n" > "$HOME/.pi/agent/settings.json"

cd "$HOME/pi-stack"
if ./install.sh --yes >/tmp/vm-fail.log 2>&1; then
  echo "ERROR: install.sh --yes should fail without Docker/Podman!" >&2
  exit 1
fi
grep -q "Local self-hosted degoog is the default" /tmp/vm-fail.log && echo "OK: fail-fast error reported cleanly"
test ! -e "$HOME/.pi/agent/web-search.json" && echo "OK: no silent public fallback"

echo "--- [3/7] Installing Podman (without podman-compose) & seeding broken failed-run artifacts ---"
sudo dnf install -y -q podman
# Ensure rootless podman subuid/subgid + lingering works cleanly
loginctl enable-linger tester || true
mkdir -p "$HOME/.pi/agent/degoog"
printf "BROKEN DEGOOG COMPOSE\n" > "$HOME/.pi/agent/degoog/compose.yaml"
printf "{\"provider\":\"degoog\"}\n" > "$HOME/.pi/agent/web-search.json"

echo "--- [4/7] Running ./install.sh --yes (Local-First default: podman-compose + SELinux :Z + 5 containers) ---"
./install.sh --yes
test -d "$HOME/.pi/agent/backups"
LATEST_BK="$(cat "$HOME/.pi/agent/backups/.pi-stack-latest-backup")"
test -f "$LATEST_BK/failed-run-artifacts/degoog/compose.yaml" && echo "OK: broken degoog artifacts archived"
grep -qxF "VM ORIGINAL SYSTEM" "$(cat "$HOME/.pi/agent/backups/.pi-stack-baseline-backup")/files/pi/SYSTEM.md" && echo "OK: original baseline intact"

echo "--- [5/7] Verifying live 5-container degoog, /api/search, pi-web-access & graphify ---"
podman ps --format '{{.Names}} {{.Status}}'
curl -fsS http://127.0.0.1:4444/readyz && echo ""
node --experimental-strip-types -e '
  import { searchWithDegoog } from "/home/tester/.pi/agent/npm/node_modules/pi-web-access/degoog.ts";
  const res = await searchWithDegoog("Fedora Linux", { numResults: 3 });
  if (!Array.isArray(res.results)) throw new Error("pi-web-access searchWithDegoog failed");
  console.log("OK: pi-web-access searchWithDegoog returned", res.results.length, "results");
'
# Verify graphify in a fresh login shell
bash -lc 'graphify --version'
mkdir -p /tmp/vm-repo
printf "def hello():\n    return 42\n" > /tmp/vm-repo/app.py
bash -lc 'cd /tmp/vm-repo && graphify update .'
test -f /tmp/vm-repo/graphify-out/GRAPH_REPORT.md && echo "OK: graphify built GRAPH_REPORT.md in fresh login shell"

echo "--- [6/7] Verifying idempotent re-run ---"
./install.sh --yes
curl -fsS http://127.0.0.1:4444/readyz >/dev/null && echo "OK: degoog remains healthy on re-run"

echo "--- [7/7] Verifying full ./restore.sh --full --yes rollback ---"
./restore.sh --full --yes
grep -qxF "VM ORIGINAL SYSTEM" "$HOME/.pi/agent/SYSTEM.md"
grep -q "deepseek-flash" "$HOME/.pi/agent/settings.json"
! grep -q "context-mode" "$HOME/.pi/agent/settings.json"
test ! -e "$HOME/.pi/agent/degoog"
test ! -e "$HOME/.pi/agent/web-search.json"
test ! -e "$HOME/.pi/agent/.pi-stack-state.json"
test ! -e "$HOME/.agents/skills/impeccable"
test ! -e "$HOME/.agents/skills/deep-research"
! command -v graphify >/dev/null 2>&1
! command -v podman-compose >/dev/null 2>&1
test "$(podman ps -aq | wc -l)" -eq 0
test "$(podman volume ls -q | wc -l)" -eq 0
echo "OK: full VM baseline rollback verified"
echo "============================================================"
echo " ALL REAL KVM VM E2E TESTS PASSED!"
echo "============================================================"
EOF
