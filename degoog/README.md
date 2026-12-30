# Self-Hosted Degoog Stack (Docker / Podman Compose)

This bundle deploys a private, ad-free [degoog](https://degoog.org) metasearch instance with full browser/anti-bot sidecars so Pi's `pi-web-access` (`web_search`) works reliably and **locally by default** without third-party search API keys.

## Included Services
| Service | Image / Build | Purpose |
|---|---|---|
| `degoog` | `ghcr.io/degoog-org/degoog:latest` | Metasearch server + `/api/search`, `/api/engines`, `/readyz` (port `4444`) |
| `postgres` | `postgres:17-alpine` | Persistent engine/settings/stats database |
| `byparr` | `ghcr.io/thephaseless/byparr:latest` | Modern drop-in FlareSolverr `/v1` challenge solver (stealth browser) |
| `browserless` | `ghcr.io/browserless/chromium:latest` | Stealth headless Chromium sidecar |
| `camoufox` | `./camoufox` (built locally) | Anti-detect Firefox (`AsyncCamoufox`) sidecar |

---

## Option 1: Automatic Local-First Setup (Default)

From the root of `pi-stack`:

```bash
./install.sh
# or non-interactively:
./install.sh --yes
```

`install.sh` copies this bundle to `~/.pi/agent/degoog`, detects **Docker vs. rootless Podman** (even if `podman-docker` is installed), sets `PUID`/`PGID` and SELinux `:Z` (`DEGOOG_DATA_MOUNT_OPTS=:Z` on SELinux-enforcing hosts like Fedora/Bazzite), generates randomized `.env` credentials, builds `camoufox`, waits for `/readyz`, runs `bootstrap-degoog.mjs` via `degoog`'s official REST API (wiring Byparr, Browserless, and Camoufox transports, installing & enabling all 29 zero-key official search engines, autocomplete, plugins, and shortcuts, and routing Google through Byparr), verifies non-empty `/api/search` results, and configures `~/.pi/agent/web-search.json`.

To view the generated Settings password on any machine:
```bash
grep '^DEGOOG_SETTINGS_PASSWORDS=' ~/.pi/agent/degoog/.env
```

On an existing install already running `degoog` (including older FlareSolverr installs), re-running `./install.sh --upgrade` upgrades `flaresolverr` → `byparr` cleanly in place (preserving `.env` and Postgres data) and installs/wires any missing transports or engines.

---

## Option 2: Dedicated Server / Unraid / NAS (LAN Hosting)

1. Copy the `degoog/` folder to your server (for example `/mnt/user/DockerCompose/degoog`).
2. Create `.env` from `.env.example` and set `DEGOOG_HOST_BIND=0.0.0.0` plus strong passwords:
   ```bash
   cp .env.example .env
   mkdir -p data
   # Edit .env:
   #   DEGOOG_HOST_BIND=0.0.0.0
   #   DEGOOG_DATA_MOUNT_OPTS=:Z    # only if host uses SELinux Enforcing
   #   TZ=America/New_York          # or your timezone
   #   POSTGRES_PASSWORD=<strong-random-password>
   #   DEGOOG_SETTINGS_PASSWORDS=<at-least-16-char-password>
   ```
3. Start the stack (first build compiles the `camoufox` image and downloads Firefox), then optionally run the bootstrapper to install all 29 zero-key engines + wire the 3 transports automatically:
   ```bash
   docker compose up -d --build
   node bootstrap-degoog.mjs --url http://127.0.0.1:4444 --env-file ./.env
   ```
4. Verify readiness from your workstation:
   ```bash
   curl -fsS http://<server-ip>:4444/readyz
   curl -fsS -X POST http://<server-ip>:4444/api/search \
     -H 'Content-Type: application/json' \
     -d '{"query":"test","type":"web","page":1}' | head -c 300
   ```
5. Point `pi-stack` on any workstation at your server:
   ```bash
   ./install.sh --yes --degoog-url http://<server-ip>:4444
   ```

`install.sh` automatically sets `"allowHttpBaseUrls": true`, adds `<server-ip>/32` to `ssrf.allowRanges`, and selects fast non-CAPTCHA `degoogEngines` in `~/.pi/agent/web-search.json`.

---

## Platform & Troubleshooting Notes

- **Fedora / Bazzite / RHEL (Podman + SELinux):**
  - Rootless Podman maps UID `0` inside the container to your host user, so `install.sh` sets `PUID=0` and `PGID=0` automatically, plus `DEGOOG_DATA_MOUNT_OPTS=:Z` when `getenforce` is `Enforcing` or `Permissive`.
  - If `podman compose` fails because `podman-compose` is missing, `install.sh` can install `podman-compose` in userspace via `uv` / `pipx` / `pip --user` (no `sudo` needed on immutable distros), or install it yourself via `uv tool install podman-compose`.
- **Ubuntu / Debian / Arch (Docker):**
  - Make sure the Docker daemon is running (`sudo systemctl enable --now docker`) and your user is in the `docker` group (`sudo usermod -aG docker "$USER"`, then re-login).
- **Port 4444 already in use:**
  - Set `DEGOOG_HOST_PORT=4445` in `.env` (and update `degoogBaseUrl` in `~/.pi/agent/web-search.json`) or stop whatever process is listening on port `4444`.
- **Updating containers:**
  ```bash
  # Docker:
  docker compose pull && docker compose up -d --build
  # Podman:
  podman-compose pull && podman-compose up -d --build
  ```
- **Stopping / removing local setup:**
  `./restore.sh --full` stops and removes `~/.pi/agent/degoog` (and its containers/volumes) if `install.sh` created it.
