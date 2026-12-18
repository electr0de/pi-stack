# Self-Hosted Degoog Stack (Docker / Podman Compose)

This bundle deploys a private, ad-free [degoog](https://degoog.org) metasearch instance with full browser/anti-bot sidecars so Pi's `pi-web-access` (`web_search`) works reliably without third-party search API keys.

## Included Services
| Service | Image / Build | Purpose |
|---|---|---|
| `degoog` | `ghcr.io/degoog-org/degoog:latest` | Metasearch server + `/api/search` & `/api/engines` (port `4444`) |
| `postgres` | `postgres:17-alpine` | Persistent engine/settings/stats database |
| `flaresolverr` | `ghcr.io/flaresolverr/flaresolverr:latest` | Challenge solver sidecar |
| `browserless` | `ghcr.io/browserless/chromium:latest` | Stealth headless Chromium sidecar |
| `camoufox` | `./camoufox` (built locally) | Anti-detect Firefox (`AsyncCamoufox`) sidecar |

---

## Option 1: Automatic Local Setup (Recommended for Single Machine)

From the root of `pi-stack`:

```bash
./install.sh --auto-degoog
```

This copies the compose bundle to `~/.pi/agent/degoog`, generates randomized `.env` credentials, builds and starts the containers bound to `127.0.0.1:4444`, waits for `/readyz`, and configures `~/.pi/agent/web-search.json` automatically.

---

## Option 2: Dedicated Server / Unraid / NAS (LAN Hosting)

1. Copy the `degoog/` folder to your server (for example `/mnt/user/DockerCompose/degoog`).
2. Create `.env` from `.env.example` and set `DEGOOG_HOST_BIND=0.0.0.0` plus strong passwords:
   ```bash
   cp .env.example .env
   mkdir -p data
   # Edit .env:
   #   DEGOOG_HOST_BIND=0.0.0.0
   #   TZ=America/New_York   (or your timezone)
   #   POSTGRES_PASSWORD=<strong-random-password>
   #   DEGOOG_SETTINGS_PASSWORDS=<at-least-16-char-password>
   ```
3. Start the stack (first build compiles the `camoufox` image and downloads Firefox):
   ```bash
   docker compose up -d --build
   ```
4. Verify readiness from your workstation:
   ```bash
   curl -fsS http://<server-ip>:4444/readyz
   curl -fsS http://<server-ip>:4444/api/engines | head -c 300
   ```
5. Point `pi-stack` on any workstation at your server:
   ```bash
   ./install.sh --yes --degoog-url http://<server-ip>:4444
   ```

`install.sh` automatically sets `"allowHttpBaseUrls": true`, adds `<server-ip>/32` to `ssrf.allowRanges`, and selects fast non-CAPTCHA `degoogEngines` in `~/.pi/agent/web-search.json`.

---

## Notes
- **Admin UI settings:** `DEGOOG_AUTH_REQUIRE_LOGIN` is `"false"` so searches (`POST /api/search`) work over your LAN without extra keys, while settings changes require `DEGOOG_SETTINGS_PASSWORDS` (`>= 16` chars). If exposing outside your LAN behind a reverse proxy, use HTTPS and lock down access.
- **Updating containers:** `docker compose pull && docker compose up -d --build`
- **Stopping / removing local setup:** `./restore.sh --full` stops and removes `~/.pi/agent/degoog` if `install.sh --auto-degoog` created it.
