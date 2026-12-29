# Pi Optimized Stack

A lean, harmonious, low-context-bloat, **Local-First by Default** configuration bundle for the [Pi coding agent](https://pi.dev) (`pi`), combining disciplined engineering workflows, local codebase knowledge graphs, local context compression, lazy-loaded browser automation, UI design craft, adversarial red-team/security reviews, self-hosted `degoog` web search, and dual-audience (Human + Bot) deep research.

Everything uses **stock, updatable upstream packages and skills** — zero forked/patched plugins — and preserves your existing Pi model, provider, auth, and sessions.

---

## Philosophy: Local-First by Default

- **Local Web Search (`degoog`):** Self-hosted local `degoog` (`http://127.0.0.1:4444`) is the **default** in both interactive and `--yes` installs. `install.sh` **never** silently falls back to public `https://degoog.org` if Docker/Podman fails — it fails loudly with exact diagnostics so you always know what happened. Public `degoog.org` is only used if you explicitly opt out (`[3]` in the wizard or `--public-degoog`).
- **Local Knowledge Graphs (`graphify`):** AST code graphs stay 100% local inside each repo's `graphify-out/` (see [Graphify: Per-Repo Opt-In](#graphify-per-repo-opt-in-not-enabled-globally) below).
- **Local Context Compression (`context-mode`):** Large logs, diffs, and fetched web pages are indexed locally in SQLite FTS5 instead of bloating your LLM context window.
- **Local Backups & Safe Recovery:** Your original pre-stack config is saved as an immutable baseline backup and never overwritten on retries.

---

## Prerequisites (Install These Yourself First)

`pi-stack` is **platform-agnostic** (Linux, immutable Linux like Bazzite/Silverblue, macOS, and WSL2). Because OS package managers differ widely, install the external system tools below first, then run `./install.sh` (which inspects your system upfront and shows you what is ready or missing before touching anything):

| Tool | Needed for | How to install |
|---|---|---|
| **Pi CLI** (`pi >= 1.6.0`, authenticated via `pi auth`) | Core coding agent *(required)* | `npm install -g @earendil-works/pi-coding-agent && pi auth` |
| **Node.js `>= 24.15.0`** + `npm`/`npx` | `context-mode`, `npx skills`, installer *(required)* | [nodejs.org](https://nodejs.org/) / `fnm` / `nvm` / OS package |
| **`git`** | Skill installs & Superpowers worktrees *(required)* | `pacman -S git` / `apt install git` / `dnf install git` / Xcode CLT |
| **Docker** (`docker compose`) **or Podman** (`podman` + `podman-compose`) | **Local self-hosted `degoog` (default)** *(skip only if using `--degoog-url` or `--public-degoog`)* | **Arch:** `sudo pacman -S podman podman-compose` (or `docker docker-compose`)<br>**Fedora / Bazzite:** Podman is built-in; add `uv tool install podman-compose`<br>**Ubuntu / Debian:** [Docker Engine](https://docs.docker.com/engine/install/) or `sudo apt install podman podman-compose`<br>**macOS:** `brew install --cask docker` (or `brew install podman podman-compose && podman machine init && podman machine start`) |
| **Python 3.9+** + **`uv`** *(or `pipx` / `pip`)* | `graphifyy` CLI & `deep-research` validators | `curl -LsSf https://astral.sh/uv/install.sh \| sh` (or `brew install uv` / `pacman -S uv`) |
| **Chrome / Chromium** *(optional)* | `pi-chrome-dev-tools` visual debugging | System Chrome, Chromium, or Brave |

---

## Installation (Interactive Wizard, Local-First, & Reversible)

1. Preview tool detection and what will happen without modifying disk:
   ```bash
   ./install.sh --dry-run
   ```
2. Run the **guided interactive installer**:
   ```bash
   ./install.sh
   ```
   The installer first prints a **Tool & Environment Detection Dashboard** (checking `pi`, `node >= 24.15`, `git`, `python3`, `uv`/`pipx`/`pip`, `graphify`, real `docker` vs `podman` including `podman-docker` shims, compose availability, SELinux state, and any prior failed `pi-stack` run), then guides you through:
   - **Degoog Search Mode:**
     - `[1]` **Local self-hosted `degoog`** (`http://127.0.0.1:4444`) — **Default (Local-First)**. If `podman` is installed without `podman-compose`, offers to install `podman-compose` in userspace (no `sudo`).
     - `[2]` **Existing self-hosted `degoog` URL** (e.g. LAN/Unraid server `http://192.168.1.50:4444`) — live-probes `/readyz` before proceeding.
     - `[3]` **Public `https://degoog.org`** *(explicit opt-out; zero containers)*.
   - **Graphify CLI:** Confirms installing `graphifyy` via `uv`/`pipx`/`pip` and wires `~/.local/bin` into your shell RC if missing.
   - **Pre-install confirmation summary:** Reviews all planned actions before writing anything.

### Non-Interactive CLI Flags
| Flag | Behavior |
|---|---|
| `-y, --yes` | Non-interactive mode using **Local-First defaults** (deploys local `degoog` on `127.0.0.1:4444`; **fails loudly** with OS install instructions if Docker/Podman + Compose is missing) |
| `--auto-degoog` | Explicitly select local self-hosted `degoog` (`127.0.0.1:4444`) |
| `--degoog-url <url>` | Point `pi-web-access` at an existing self-hosted `degoog` server (auto-sets `allowHttpBaseUrls` & narrow `<ip>/32` `ssrf.allowRanges`) |
| `--public-degoog` | Explicitly opt out of local `degoog` and configure public `https://degoog.org` |
| `--dry-run` | Run tool detection and show planned actions without changing files or containers |
| `--skip-packages` | Skip `pi install` for the 7 npm packages |
| `--skip-skills` | Skip `npx skills add` for `impeccable` and `deep-research` |
| `--skip-graphify` | Skip `graphifyy` Python CLI installation |
| `--skip-web-config` | Skip `web-search.json` and `degoog` container setup |
| `--keep-builtins` | Do not disable `-builtin:mcp` or `-builtin:llama.cpp` in `settings.json` |

---

## Graphify: Per-Repo Opt-In (Not Enabled Globally)

> [!IMPORTANT]
> **`graphify-pi` is intentionally per-repo opt-in — it is NOT active globally by default.**
> Even after `pi-stack` installs `graphify-pi` and the `graphify` CLI, `graphify-pi` stays completely dormant (0 overhead) until a project actually has a `graphify-out/` folder.

To enable Graphify in any codebase:
1. Open `pi` inside that repository and run:
   ```text
   /graphify .
   ```
   *(Or run `graphify update .` directly in your terminal.)*
2. **Verify it is active:** Pi's bottom status bar will display `graphify active · report available` (or `wiki + report available`) and `graphify-out/GRAPH_REPORT.md` will exist.
3. **Recommended:** Add `graphify-out/` to your repo's `.gitignore`.
4. **If `graphify: command not found` in a terminal:** `install.sh` automatically adds `~/.local/bin` to `~/.bashrc` / `~/.zshenv` when missing — open a new shell (or run `source ~/.bashrc` / `source ~/.zshenv`).

---

## Backups, Failed-Run Cleanup & Recovery

`install.sh` is **transactional and safe to re-run** even if an earlier install failed mid-way:
- **Immutable Baseline Backup:** Your true original pre-stack setup is saved once to `~/.pi/agent/backups/pi-stack-baseline-<timestamp>/` (tracked by `.pi-stack-baseline-backup`) and is **never overwritten** by retries.
- **Automatic Failed-Run Archiving & Purge:** If a previous run failed, was interrupted, or left behind a legacy broken setup (e.g., packages installed but `degoog` broken or pointing to public `degoog.org`):
  1. All leftover artifacts (`~/.pi/agent/degoog`, `compose ps`/`logs`, `web-search.json`, `settings.json`, extensions, agents, skills, `.pi-stack-state.json`) are archived into `~/.pi/agent/backups/pi-stack-run-<timestamp>/failed-run-artifacts/`.
  2. All stale containers/volumes and broken `degoog` artifacts are completely purged.
  3. `install.sh` performs a fresh setup (it **never** skips `degoog` just because npm packages were already installed).
- **Clear Error Reporting:** If `degoog` container build/startup fails or `/readyz` times out, `install.sh` aborts early, prints `compose ps` + `compose logs --tail=35`, tells you the exact fix, marks `~/.pi/agent/.pi-stack-state.json` as `"failed"`, and exits non-zero.

### Recovering from an Earlier Broken Install
Just pull the latest `pi-stack` and re-run `./install.sh` — it automatically detects, archives, cleans up the old broken run, and sets up local `degoog` cleanly.

---

## What's Included

### Pi Packages (installed via `pi install`)
| Package | Role | Context-Bloat Optimization |
|---|---|---|
| `pi-superpowers-plus` | Forward-only engineering workflow skills (12 skills), `plan_tracker`, and `subagent` tool | Stock upstream (`pi update --all`); its built-in `workflow-monitor.ts` is filtered out in favor of our local `workflow-gate.ts` |
| `context-mode` | Sandboxed execution & FTS5 search (`ctx_execute`, `ctx_index`, `ctx_search`) to keep large logs/files/web pages out of chat | Excludes unused `ctx-upgrade` skill |
| `graphify-pi` | Per-repo codebase knowledge graph integration (active when `graphify-out/` exists, `/graphify .`) | Ordered *after* `context-mode` & `ponytail` so prompt sections never clobber |
| `@dietrichgebert/ponytail` | Minimal-diff discipline (`defaultMode: "full"`), plus `/ponytail-review` (diff quality/bug/bloat review) & `/ponytail-audit` (whole-repo audit) | Cuts code bloat and unnecessary file reads; `APPEND_SYSTEM.md` explicitly overrides its "no dep for a few lines" rule on security/non-trivial domains (parsers, evaluators, crypto, ML) |
| `pi-chrome-dev-tools` | 19 Playwright/Chrome browser automation & visual debugging tools | **Lazy-loaded** by `lazy-browser-tools.ts` (~3,500 tokens → ~60 tokens idle; loads on demand!) |
| `@insaidermobile-ux/pi-security-review` | Multi-agent adversarial security audit (`/security-review`, `/security-review full`) with affirmer + challenger verification & findings store | Command-only (0 idle prompt tokens) |
| `pi-web-access` | Unified `web_search` (routed to **degoog**), `fetch_content` (URL/PDF/GitHub/video), `get_search_content`, and `source_check` | Self-hosted local `degoog` by default + local chunked search |

### Self-Hosted Search Bundle (`degoog/`) & Local Components
- **`degoog/`** — Complete Docker/Podman Compose bundle (**degoog** + **Postgres 17** + **FlareSolverr** + **Browserless Chromium** + custom **Camoufox** anti-detect Firefox sidecar) with automatic rootless Podman UID mapping (`PUID=0`/`PGID=0`) and SELinux `:Z` volume relabeling. See [degoog/README.md](degoog/README.md).
- **`impeccable`** (`~/.agents/skills/`) — Frontend/UI design craft skill, activated *only* on UI/frontend tasks (zero overhead on backend/CLI work).
- **`deep-research` + `research-bridge`** — Citation-tracked multi-source research pipeline wired to Pi's native web tools, automatically generating **both** a human-readable `REPORT.md` and a compact (≤ 2,500-token) machine-dense **`AGENT_REFERENCE.md`** for AI agents. (`research-bridge` uses `disable-model-invocation: true` → 0 idle catalog tokens.)
- **`extensions/lazy-browser-tools.ts`** — Defers all 19 `chrome_*` tools at startup behind one `browser_tools` toggle tool and `/browser-tools [on|off|status]`. On UI tasks, `workflow_decision(triage)` activates them once on Turn 1 and pins them ON for the session so prompt prefix caching stays ~95–99% warm across every phase (resetting to OFF automatically on `session_start` for non-UI tasks).
- **`extensions/workflow-gate.ts` + `extensions/lib/{repo-profile,decision-judge}.ts`** — Evidence-based Decision-Model replacement for `pi-superpowers-plus`'s `workflow-monitor.ts`: forces structured `workflow_decision(triage)` before code edits or mutating subagents, auto-discovers repo test commands from live manifests (`package.json`, `Makefile`, `justfile`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc.), auto-escalates `trivial_fix` scope drift (>1 source file), judges shortcuts / custom test runners / ambiguous UI files via a free OpenRouter Decision Model (`openrouter/free` → `google/gemma-4-26b-a4b-it:free` → `scaledown/toolcall-fast:free` → `ctx.model` fallback), stores per-worktree state & auto-invalidating learned profiles **outside** project repos under `~/.pi/agent/workflow-gate/<repo-hash>/` (zero `git status` pollution!), and dynamically detects read-only subagents from agent frontmatter.
- **`APPEND_SYSTEM.md` & `AGENTS.md`** — Ultra-lean (~3 KB, ~50% smaller) system prompt appendix that preserves prompt prefix caching while delegating repo/task-specific guidance dynamically to `workflow_decision`.
- **6 Isolated Subagents (`~/.pi/agent/agents/`)** — `implementer`, `spec-reviewer`, `code-reviewer`, `red-team`, `researcher`, and `worker`. All omit `model:` so they automatically inherit **your** configured `defaultModel`.

---

## Self-Hosting `degoog` on a Dedicated Server (Unraid / NAS / Homelab)

If you prefer one always-on `degoog` instance shared across multiple machines (for example on Unraid under `/mnt/user/DockerCompose/degoog`):

1. Copy [`degoog/`](degoog/) to your server.
2. Create `.env` from [`.env.example`](degoog/.env.example), create `data/`, set `DEGOOG_HOST_BIND=0.0.0.0` + strong passwords, and start:
   ```bash
   cd degoog
   cp .env.example .env
   mkdir -p data
   docker compose up -d --build
   ```
3. Verify `curl -fsS http://<server-ip>:4444/readyz`, then point any workstation at it:
   ```bash
   ./install.sh --yes --degoog-url http://<server-ip>:4444
   ```

See [degoog/README.md](degoog/README.md) for platform & troubleshooting notes (SELinux `:Z`, rootless Podman, port `4444` conflicts).

---

## How to Use This Stack

### 1. Day-to-Day Feature & Bug Engineering
Just describe what you want to build or fix inside a git repo:
- **Features:** Pi walks forward through `Brainstorm → Plan → Execute (worktree + Red→Green TDD) → Verify → Review & Red Team → Finish`.
- **Bugs:** Pi loads `systematic-debugging` to find root cause before editing.
- **Large codebases:** Run `/graphify .` once in a repo to build `graphify-out/`. From then on, `graphify-pi` automatically steers Pi to query the graph before grepping and reminds it to run `graphify update .` after edits.
- **Large logs/files:** `context-mode` automatically intercepts >20-line outputs into searchable indexes (`ctx_search`) so your context window stays clean.

### 2. Frontend & UI Design (`impeccable` + Lazy Browser Tools)
When you ask Pi to design, build, or debug a web UI:
- Pi loads `impeccable` automatically (`shape`/`context` during planning → `craft-floor.md` right before UI edits → `audit`/`polish` during review).
- On UI tasks (`needsBrowserVerify: true`), `workflow_decision(triage)` automatically pins all 19 `chrome_*` tools ON once at Turn 1 and keeps them active for the rest of that UI session so prompt prefix caching stays ~95–99% warm across every phase (resetting to OFF automatically on `session_start` for non-UI tasks).
- Toggle manually anytime with `/browser-tools on`, `/browser-tools off`, or `/browser-tools status`.

### 3. Red-Team, Code Review & Security Milestones
1. **Autonomous Milestone Gate:** Before merging or finishing major tasks, Pi dispatches the isolated **`red-team`** subagent (plus `spec-reviewer` on multi-task plans) to hunt exploitable security flaws, logic bugs, race conditions, data-loss paths, and weak tests — blocking merge on `CRITICAL`/`HIGH` findings.
2. **Diff / Repo Quality & Bloat Audit:** Run `/ponytail-review` (diff) or `/ponytail-audit` (whole repo).
3. **Deep Adversarial Security Hunt:** Run `/security-review` (diff) or `/security-review full` (whole project).

### 4. Deep Research (Automatic Human + Bot Reference Docs)
Ask Pi:
> *"Do a deep research on \<topic\> and build reference docs."* (or `/skill:deep-research`)

Pi saves a citation-verified human report (`REPORT.md` + `sources.jsonl` / `evidence.jsonl` / `claims.jsonl`) **and** automatically distills a ≤ 2,500-token **`AGENT_REFERENCE.md`** right beside it in `docs/research/YYYY-MM-DD-<slug>/` (in a repo) or `~/Documents/research/YYYY-MM-DD-<slug>/` (standalone).

---

## Slash Commands & Subagents Cheat Sheet

| Command / Role | Purpose |
|---|---|
| `/graphify [. \| update . \| query ...]` | Initialize, refresh, or query a repo's local knowledge graph |
| `/browser-tools [on\|off\|status]` | Manually toggle the 19 Chrome DevTools browser tools |
| `/security-review [full\|cancel]` | Multi-agent adversarial security audit (diff or whole repo) |
| `/ponytail-review` / `/ponytail-audit` | Diff or whole-repo quality, bug, and bloat audit |
| `/ponytail [lite\|full\|ultra\|off]` | Switch Ponytail's minimal-diff intensity (default: `full`) |
| `/skill:impeccable` | Force-load the UI/UX design craft skill |
| `/skill:deep-research` | Force-load the dual Human + Bot deep research workflow |
| `/skill:ctx-stats` / `/skill:ctx-doctor` | Check `context-mode` token savings or diagnose issues |
| `/workflow-status` / `/workflow-next` / `/workflow-reset` / `/workflow-bypass` | Inspect, advance, reset, or temporarily bypass the `workflow-gate` tracker |
| `/workflow-critic [shortcuts-only\|always\|off\|status\|model <id>]` | Inspect or configure the Decision Model Critic (default: `shortcuts-only`, `auto-free` OpenRouter → `ctx.model`) |
| `/workflow-profile [show\|clear]` | Inspect or clear the out-of-repo learned verification/UI profile for the current repo |

**Subagent roster** (all inherit your `defaultModel`):
`implementer`, `spec-reviewer`, `code-reviewer`, `red-team`, `researcher`, `worker`.

---

## Keeping Everything Updated

```bash
pi update --all          # Updates Pi itself, all 7 Pi packages, and model catalogs
npx skills update -g     # Updates impeccable and deep-research skills
uv tool upgrade graphifyy # Updates graphify CLI (if installed via uv)
# If self-hosting degoog locally:
cd ~/.pi/agent/degoog && docker compose pull && docker compose up -d --build
# (Or with Podman: podman-compose pull && podman-compose up -d --build)
```

---

## Testing Safely in Isolation (Container & Real KVM VM)

- **Fast container E2E suite** (Podman/Docker, mounts repo `:ro`, tests failure paths, failed-run archiving/cleanup, baseline preservation, packages, skills, `graphify`, and `restore.sh --full`):
  ```bash
  ./test-in-container.sh
  ```
- **Full KVM Linux VM E2E suite** (boots a disposable Fedora Cloud KVM VM via QEMU + cloud-init ISO with real `systemd`, SELinux Enforcing, and rootless Podman — testing live 5-container `degoog` build + `/readyz` + `/api/search` + `pi-web-access`, `graphify`, re-run idempotency, and `restore.sh --full`):
  ```bash
  ./test-in-vm.sh
  ```

---

## Restoring Your Previous Setup (Rollback)

To restore your original **baseline** pre-stack configuration:
```bash
./restore.sh
```

To restore from the most recent run snapshot instead of the original baseline:
```bash
./restore.sh --latest
```

To **also** uninstall newly added Pi packages, universal skills, `graphifyy`, `podman-compose` (if installed by `install.sh`), shell PATH block, and stop/remove local `degoog` containers & volumes (`~/.pi/agent/degoog`):
```bash
./restore.sh --full
```
