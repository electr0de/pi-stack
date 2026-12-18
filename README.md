# Pi Optimized Stack

A lean, harmonious, low-context-bloat configuration bundle for the [Pi coding agent](https://pi.dev) (`pi`), combining disciplined engineering workflows, codebase knowledge graphs, context compression, lazy-loaded browser automation, UI design craft, adversarial red-team/security reviews, self-hosted `degoog` web search, and dual-audience (Human + Bot) deep research.

Everything uses **stock, updatable upstream packages and skills** — zero forked/patched plugins — and preserves your existing Pi model, provider, auth, and sessions.

---

## What's Included

### Pi Packages (installed via `pi install`)
| Package | Role | Context-Bloat Optimization |
|---|---|---|
| `pi-superpowers-plus` | Forward-only engineering workflow skills (12 skills), `plan_tracker`, and `subagent` tool | Stock upstream (`pi update --all`); its built-in `workflow-monitor.ts` is filtered out in favor of our local `workflow-gate.ts` |
| `context-mode` | Sandboxed execution & FTS5 search (`ctx_execute`, `ctx_index`, `ctx_search`) to keep large logs/files/web pages out of chat | Excludes unused `ctx-upgrade` skill |
| `graphify-pi` | Codebase knowledge graph integration (always-on guidance when `graphify-out/` exists, `/graphify`) | Ordered *after* `context-mode` & `ponytail` so prompt sections never clobber |
| `@dietrichgebert/ponytail` | `/ponytail-review` (diff quality/bug/bloat review) & `/ponytail-audit` (whole-repo audit) | Set to `defaultMode: "off"` (saves ~900 tokens/turn & avoids TDD/UI conflicts); core anti-overengineering rules distilled into `APPEND_SYSTEM.md` |
| `pi-chrome-dev-tools` | 19 Playwright/Chrome browser automation & visual debugging tools | **Lazy-loaded** by `lazy-browser-tools.ts` (~3,500 tokens → ~60 tokens idle; loads on demand!) |
| `@insaidermobile-ux/pi-security-review` | Multi-agent adversarial security audit (`/security-review`, `/security-review full`) with affirmer + challenger verification & findings store | Command-only (0 idle prompt tokens) |
| `pi-web-access` | Unified `web_search` (routed to **degoog**), `fetch_content` (URL/PDF/GitHub/video), `get_search_content`, and `source_check` | Self-hosted or public `degoog` search + local chunked search |

### Self-Hosted Search Bundle (`degoog/`) & Local Components
- **`degoog/`** — Complete Docker/Podman Compose bundle (**degoog** + **Postgres 17** + **FlareSolverr** + **Browserless Chromium** + custom **Camoufox** anti-detect Firefox sidecar) for private, zero-API-key web search on localhost or a LAN/Unraid server. See [degoog/README.md](degoog/README.md) for server details.
- **`impeccable`** (`~/.agents/skills/`) — Award-winning frontend/UI design craft skill, activated *only* on UI/frontend tasks (zero overhead on backend/CLI work).
- **`deep-research` + `research-bridge`** — Citation-tracked multi-source research pipeline wired to Pi's native web tools, automatically generating **both** a human-readable `REPORT.md` and a compact (≤ 2,500-token) machine-dense **`AGENT_REFERENCE.md`** for AI agents. (`research-bridge` uses `disable-model-invocation: true` → 0 idle catalog tokens.)
- **`extensions/lazy-browser-tools.ts`** — Defers all 19 `chrome_*` tools at startup behind one `browser_tools` toggle tool and `/browser-tools [on|off|status]`.
- **`extensions/workflow-gate.ts`** — Red-team-hardened replacement for `pi-superpowers-plus`'s `workflow-monitor.ts`: live footer phase strip (`✓brainstorm → ✓plan → ✓execute → ✓verify → ✓review → ✓finish`), exit-code-verified test detection across JS/TS/Python/Go/Rust/shell runners, conjunctive `red-team`/`code-reviewer` verdict gating, automatic invalidation on post-review edits, zero accidental resets, and zero system-prompt tokens.
- **`APPEND_SYSTEM.md` & `AGENTS.md`** — Appends cleanly to Pi's native system prompt (instead of replacing it with `SYSTEM.md`), preserving prompt prefix caching (~99% cache hit rate on repeat turns).
- **6 Isolated Subagents (`~/.pi/agent/agents/`)** — `implementer`, `spec-reviewer`, `code-reviewer`, `red-team`, `researcher`, and `worker`. All omit `model:` so they automatically inherit **your** configured `defaultModel`.

---

## Prerequisites

- **Pi** (`pi >= 1.6.0`) already installed and authenticated (`pi auth`) with your preferred provider/model
- **Node.js `>= 24.15.0`** (required by `context-mode`) and `npm`/`npx`
- **Python 3.9+** (`uv` or `pipx` recommended — `install.sh` automatically installs `graphifyy` for you)
- **Docker Compose or Podman Compose** (required only if self-hosting the bundled `degoog` stack or running `test-in-container.sh`; otherwise public `https://degoog.org` works with zero containers)

---

## Installation (Automatic, Safe & Reversible)

1. Preview what will happen without touching anything:
   ```bash
   ./install.sh --dry-run
   ```
2. Choose how you want to run `install.sh`:
   - **Interactive (recommended):** prompts whether to use an existing self-hosted degoog URL, deploy the bundled local Docker/Podman `degoog` stack (`127.0.0.1:4444`), or use public `https://degoog.org`:
     ```bash
     ./install.sh
     ```
   - **One-command with self-hosted local `degoog` containers (`http://127.0.0.1:4444`):**
     ```bash
     ./install.sh --yes --auto-degoog
     ```
   - **Pointing at your own LAN / NAS / Unraid `degoog` server:**
     ```bash
     ./install.sh --yes --degoog-url http://<server-ip>:4444
     ```
   - **Zero-container setup using public `https://degoog.org`:**
     ```bash
     ./install.sh --yes
     ```

**What `install.sh` automates and guarantees:**
- **Automatically installs** all 7 stock Pi packages (`pi-web-access`, `pi-chrome-dev-tools`, `context-mode`, `@dietrichgebert/ponytail`, `graphify-pi`, `pi-superpowers-plus`, `@insaidermobile-ux/pi-security-review`), `impeccable` + `deep-research` universal skills, and the `graphifyy` Python CLI (via `uv` / `pipx` / `pip`).
- **Automatically configures `pi-web-access` + `degoog` (`web-search.json`):** sets `degoog` as the primary search provider with `searchRouting.fallbackOn`. For local (`127.0.0.1`) or plain-HTTP LAN URLs (`http://<ip>:4444`), it automatically sets `allowHttpBaseUrls: true`, narrows `ssrf.allowRanges` to `<ip>/32`, and pins fast non-CAPTCHA `degoogEngines` when `/api/engines` is reachable.
- **Optionally deploys `degoog` via Docker/Podman Compose:** with `--auto-degoog` (or typing `local` at the prompt), copies `degoog/` to `~/.pi/agent/degoog`, generates randomized `.env` credentials, builds `camoufox`, brings up the 5-container stack on `127.0.0.1:4444`, and waits for `/readyz`.
- **Never touches** your `auth.json`, `models.json`, `sessions/`, or existing model/provider choices.
- **Backs up everything it modifies** (`settings.json`, `web-search.json`, `SYSTEM.md`, `APPEND_SYSTEM.md`, `AGENTS.md`, `agents/`, `extensions/`, `skills/`, `degoog/`, and `ponytail/config.json`) into `~/.pi/agent/backups/pi-stack-preinstall-<timestamp>/`.
- **Smart-merges `settings.json`**: keeps your `defaultProvider`, `defaultModel`, `enabledModels`, `theme`, and any extra Pi packages you already installed.
- **Respects your MCP setup**: if you already have `~/.pi/agent/mcp.json`, it leaves `builtin:mcp` enabled automatically (or pass `--keep-builtins` to keep both `builtin:mcp` and `builtin:llama.cpp`).

---

## Self-Hosting `degoog` on a Dedicated Server (Unraid / NAS / Homelab)

If you want one always-on `degoog` instance shared across your machines (for example on an Unraid server under `/mnt/user/DockerCompose/degoog`):

1. Copy the included [`degoog/`](degoog/) directory to your server.
2. Create `.env` from [`.env.example`](degoog/.env.example), create `data/`, and set `DEGOOG_HOST_BIND=0.0.0.0` + strong passwords:
   ```bash
   cd degoog
   cp .env.example .env
   mkdir -p data
   # Edit .env:
   #   DEGOOG_HOST_BIND=0.0.0.0
   #   POSTGRES_PASSWORD=<strong-password>
   #   DEGOOG_SETTINGS_PASSWORDS=<at-least-16-chars>
   docker compose up -d --build
   ```
3. Verify `/readyz` responds (`curl -fsS http://<server-ip>:4444/readyz`), then run on each client machine:
   ```bash
   ./install.sh --yes --degoog-url http://<server-ip>:4444
   ```

See [degoog/README.md](degoog/README.md) for the full service breakdown and update commands.

---

## How to Use This Stack

Most capabilities activate **automatically on demand** based on what you ask Pi to do — you don't need to micromanage skills or tools.

### 1. Day-to-Day Feature & Bug Engineering
Just describe what you want to build or fix inside a git repo:
- **Features:** Pi walks forward through `Brainstorm → Plan → Execute (worktree + Red→Green TDD) → Verify → Review & Red Team → Finish`.
- **Bugs:** Pi loads `systematic-debugging` to find root cause before editing.
- **Large codebases:** Run `/graphify .` once in a repo to build `graphify-out/`. From then on, `graphify-pi` automatically steers Pi to query the graph before grepping and reminds it to run `graphify update .` after edits.
- **Large logs/files:** `context-mode` automatically intercepts >20-line outputs into searchable indexes (`ctx_search`) so your context window stays clean.

### 2. Frontend & UI Design (`impeccable` + Lazy Browser Tools)
When you ask Pi to design, build, or debug a web UI:
- Pi loads `impeccable` automatically (`shape`/`context` during planning → `craft-floor.md` right before UI edits → `audit`/`polish` during review).
- When it needs to inspect rendered layout, click elements, capture console errors, or take screenshots, Pi autonomously calls `browser_tools({ enabled: true })` to load all 19 `chrome_*` tools — and unloads them with `browser_tools({ enabled: false })` when finished.
- You can also toggle them manually anytime with `/browser-tools on`, `/browser-tools off`, or `/browser-tools status`.

### 3. Red-Team, Code Review & Security Milestones
You have three complementary layers:
1. **Autonomous Milestone Gate:** Before merging or finishing major tasks, Pi dispatches the isolated **`red-team`** subagent (plus `spec-reviewer` on multi-task plans) to hunt exploitable security flaws, logic bugs, race conditions, data-loss paths, and weak tests — requiring concrete repro scenarios and blocking merge on `CRITICAL`/`HIGH` findings.
2. **Diff / Repo Quality & Bloat Audit:** Run `/ponytail-review` (uncommitted/branch diff) or `/ponytail-audit` (whole repo) for plain-English bug, risk, scale, and dead-code reports.
3. **Deep Adversarial Security Hunt:** Run `/security-review` (branch diff) or `/security-review full` (whole project) to launch read-only Hunter → Affirmer → Challenger agents with a persistent deduplicated findings store.

### 4. Deep Research (Automatic Human + Bot Reference Docs)
Ask Pi:
> *"Do a deep research on \<topic\> and build reference docs."* (or force it with `/skill:deep-research`)

Pi will:
1. Read `deep-research` + `research-bridge`.
2. Fan out parallel `researcher` subagents using `web_search` (`degoog`) + `fetch_content` + `get_search_content` / `ctx_index` so raw web pages stay out of main chat context.
3. Save and validate a thorough human report (`REPORT.md` + `sources.jsonl` / `evidence.jsonl` / `claims.jsonl`).
4. **Automatically generate `AGENT_REFERENCE.md`** right beside it — a dense, ≤ 2,500-token, frontmatter-pinned cheat sheet (exact syntax/API tables, `DO / DO NOT` invariants, pitfalls/fixes, canonical URLs) ready to hand directly to any coding agent later.

Outputs go to `docs/research/YYYY-MM-DD-<slug>/` (inside a project repo) or `~/Documents/research/YYYY-MM-DD-<slug>/` (standalone).

---

## Slash Commands & Subagents Cheat Sheet

| Command / Role | Purpose |
|---|---|
| `/browser-tools [on\|off\|status]` | Manually toggle the 19 Chrome DevTools browser tools |
| `/security-review [full\|cancel]` | Multi-agent adversarial security audit (diff or whole repo) |
| `/ponytail-review` | Diff review: bugs, security, scale, missing tests, bloat |
| `/ponytail-audit` | Whole-repo quality & bloat audit |
| `/ponytail [lite\|full\|ultra\|off]` | Temporarily enable Ponytail's minimal-diff mode for a quick session |
| `/graphify [. \| update . \| query ...]` | Build, refresh, or query a repo's knowledge graph |
| `/skill:impeccable` | Force-load the UI/UX design craft skill |
| `/skill:deep-research` | Force-load the dual Human + Bot deep research workflow |
| `/skill:ctx-stats` / `/skill:ctx-doctor` | Check how much context `context-mode` saved or diagnose issues |
| `/workflow-status` / `/workflow-next` / `/workflow-reset` | Inspect, manually advance, or reset the `workflow-gate` phase tracker |

**Subagent roster** (dispatched via `subagent` tool, all inheriting your `defaultModel`):
- `implementer` — Isolated TDD task implementation + atomic commit
- `spec-reviewer` — Read-only check that diff matches task spec (no missing reqs, no scope creep)
- `code-reviewer` — Read-only production-readiness review (error handling, integrity, test quality)
- `red-team` — Read-only adversarial bug + security milestone auditor (`PASS`/`BLOCK`)
- `researcher` — Isolated `pi-web-access` (`degoog`) search/fetch + evidence extraction + `AGENT_REFERENCE.md` distiller
- `worker` — General-purpose isolated chore worker

---

## Keeping Everything Updated

Because everything is installed from stock upstream sources:
```bash
pi update --all          # Updates Pi itself, all 7 Pi packages, and model catalogs
npx skills update -g     # Updates impeccable and deep-research skills
```

---

## Testing Safely in an Isolated Container

Before sharing or running on a live machine, you can test the entire real install (`pi install`, `npx skills add`, `uv tool install graphifyy`, `settings.json` smart-merge, `web-search.json` SSRF/degoog wiring, `graphify update .`, and `restore.sh --full`) inside a disposable Podman/Docker container with this folder mounted **read-only** (`:ro`):

```bash
./test-in-container.sh
```

---

## Restoring Your Previous Setup (Rollback)

To restore your exact pre-install configuration from the latest backup:
```bash
./restore.sh
```

To **also** uninstall any Pi npm packages, universal skills, `graphifyy` CLI, and local `degoog` containers (`~/.pi/agent/degoog`) that `install.sh` newly added (leaving anything you already had untouched):
```bash
./restore.sh --full
```

You can also pass a specific backup folder path:
```bash
./restore.sh ~/.pi/agent/backups/pi-stack-preinstall-<timestamp>
```
