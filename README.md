# pi-stack

A local-first configuration bundle for the [Pi coding agent](https://pi.dev), **built for fast models** (like Flash / fast coding models where lightweight workflow gates and a small decision critic keep output reliable without frontier-model cost or latency). It installs stock upstream packages (no forks) and leaves your existing model, provider, auth, and sessions untouched.

## Prerequisites

Install these first. `install.sh` checks what is available before changing anything.

| Tool | Needed for | Install |
|---|---|---|
| `pi` (>= 1.6) + `pi auth` | Core agent *(required)* | `npm i -g @earendil-works/pi-coding-agent && pi auth` |
| Node.js (>= 24.15) + `npm`/`npx` | `context-mode`, skills, installer *(required)* | [nodejs.org](https://nodejs.org/) / `fnm` / `nvm` |
| `git` | Skill installs, worktrees *(required)* | OS package manager |
| Docker or Podman + Compose | Local `degoog` search *(default)* | **Arch:** `pacman -S podman podman-compose`<br>**Fedora/Bazzite:** Podman built-in + `uv tool install podman-compose`<br>**Ubuntu/Debian:** Docker Engine or `apt install podman podman-compose`<br>**macOS:** `brew install --cask docker` |
| Python 3.9+ *(optional)* | `deep-research` report validators | OS package manager or `uv` |
| Chrome / Chromium *(optional)* | Browser debugging tools | System Chrome, Chromium, or Brave |

## Install

```bash
./install.sh --dry-run   # preview checks and planned actions
./install.sh             # interactive setup wizard
```

Non-interactive flags:

```bash
./install.sh --yes                                 # local degoog on 127.0.0.1:4444 (fails loudly if Docker/Podman is missing)
./install.sh --yes --degoog-url http://HOST:4444   # point at an existing LAN/server degoog instance
./install.sh --yes --public-degoog                 # opt out of local containers and use public degoog.org
```

Other flags: `--upgrade`, `--critic-mode <shortcuts-only|always|off>`, `--critic-model <auto-free|active|provider/id>`, `--skip-packages`, `--skip-skills`, `--skip-web-config`, `--keep-builtins`.

**Backups and retries:** Your original pre-stack config is saved once as an immutable baseline under `~/.pi/agent/backups/`. If an install fails halfway, re-running `./install.sh` archives and cleans up the leftover artifacts automatically. Local `degoog` will never silently fall back to public `degoog.org` if containers fail.

For hosting `degoog` on a separate server or NAS (e.g., Unraid), see [degoog/README.md](degoog/README.md).

## How It Works Day-to-Day

- **3-tier workflows (`trivial` / `compact` / `full`) + `ideation`:**
  - **`trivial`:** Quick 1-file tweaks go straight to direct editing and verification (touching a 2nd source file triggers scope-drift re-triage).
  - **`compact`:** Well-scoped 2–4 file bugfixes, small enhancements, animations, or mechanics skip brainstorming/plan files and run a tight **Direct-only** loop: 2–5 task `plan_tracker` mini-plan → Direct TDD & Judge TDD → verify (+ Chrome UI) → a single `red-team` review (no re-dispatch; fix in-scope CRITICAL/HIGH findings and re-run tests) → finish.
  - **`full`:** Features/websites/games from scratch, refactors, and UX/layout redesigns run full `brainstorm → plan → execute → verify → review → finish`.
  - **`ideation`:** Concepting & brainstorming mode with zero coding/git locks (`ask_user`, `web_search`, optional 2D visual concepts) that hands off cleanly when you pick an idea to build.
- **Lazy cloud creative assets (zero idle bloat):** `generate_image` (website art, logos with CPU `vtracer`/`potrace` PNG→SVG tracing, banners, posters, 2D sprites + `.atlas.json`) and `generate_3d_asset` (\$0 CPU headless Blender procedural `.glb` + optional Meshy/Tripo cloud 3D + deterministic `.glb` validation) stay unloaded on normal coding tasks and auto-pin on Turn 1 ONLY when `workflow_decision` detects `needsAssets != "none"`. Uses official **`agy` CLI** (Nano Banana via your Antigravity subscription, \$0 extra spend, isolated temp dir) by default with automatic **OpenRouter** fallback. On 2D/3D game tasks (`domain: "game_2d" | "game_3d"`), the bundled `game-craft` skill loads automatically.
- **Git & exit readiness gates:** Brainstormed work cannot edit directly on your default branch (`main`/`master`) or outside a git branch. Merging, pushing, opening PRs/MRs, tagging, and publishing are blocked until tests pass, browser UI checks pass (Chrome DevTools or headless Playwright/Cypress/smoke scripts), plan tasks are complete, and `red-team` passes (including re-runs after a `BLOCK`).
- **Multi-task sessions, interrupts & redirections:** Sending a new request after a task finishes starts a fresh task cycle in the same session without losing cached browser tools. Pressing Escape or redirecting mid-task lets the critic separate a course correction (steer) from abandoning the task for a new one (pivot).
- **Phase-aware briefings & review-only `red-team`:** `SYSTEM_CONTRACT.md` stays lean and static (100% KV-cache friendly) while each phase (`brainstorm → plan → execute → verify → review → finish`) injects only its own instructions when that phase opens. `red-team` is strictly confined to `review` after all `plan_tracker` tasks and verification pass.
- **Browser tools:** Chrome tools stay off on backend and CLI sessions, turn on once at Turn 1 for UI tasks so prompt caching stays intact, and auto-skip on headless servers without a display.
- **No `.pi/` clutter in repos:** Workflow state and learned repo profiles are stored outside your repos in `~/.pi/agent/workflow-gate/`.
- **Reviews and deep research:** Non-trivial tasks finish with a read-only `red-team` subagent pass (skipping redundant per-task `code-reviewer` loops during subagent execution). Asking Pi for deep research produces both `REPORT.md` (for humans, with citations) and `AGENT_REFERENCE.md` (compact reference for coding agents).

## Decision Model Configuration

Before editing code, Pi calls `workflow_decision` to declare the task type, test command, and whether brainstorm, browser verification, or a red-team review is needed. Because fast models sometimes take shortcuts or lose track of lifecycle state, a tiny decision critic steps in on fuzzy judgments: risky triage shortcuts, approval replies, direct vs. subagent execution choice (biasing overlapping-file plans toward Direct mode for KV-cache reuse), TDD & real test completion across direct and `implementer` traces, custom/piped test outputs and headless browser smoke checks, ambiguous UI files, ambiguous review verdicts, premature finish/merge prompts, and mid-task interrupts or pivots.

During `./install.sh`, the setup wizard asks which decision model to use (you can pass your own `<provider>/<model-id>`, pick `auto-free` or `active`, or turn it `off`). Settings are saved to `~/.pi/agent/workflow-gate.json`:

```json
{
  "criticMode": "shortcuts-only",
  "criticModel": "auto-free",
  "criticTimeoutMs": 12000
}
```

- **`criticMode`:**
  - `"shortcuts-only"` *(default)* — runs on fuzzy boundaries and skips clean deterministic paths (e.g., conservative triage decisions and clean Red→Green TDD traces cost 0 extra judge calls).
  - `"always"` — also judges every conservative triage decision and every production-code test verification trace.
  - `"off"` — disables LLM judging completely (keeps manifest discovery, deterministic exit/branch/scope-drift gates, and interactive prompts).
- **`criticModel`:**
  - `"auto-free"` *(default)* — uses OpenRouter's free tier (`openrouter/free` → `google/gemma-4-26b-a4b-it:free` → `scaledown/toolcall-fast:free`, $0) via Pi's OpenRouter auth, `OPENROUTER_API_KEY`, or a standalone key entered during `./install.sh` (saved with `0600` permissions in `~/.pi/agent/workflow-gate.json`). Falls back to your active session model if no OpenRouter key is configured.
  - `"active"` — always uses your current session model.
  - `"<provider>/<model-id>"` — pins a specific model (e.g., `"deepseek/deepseek-flash"` or a local model).
- **`criticTimeoutMs`:** Total time budget in ms (`2000`–`30000`, default `12000`).

You can also change this live inside Pi without editing JSON:

```text
/workflow-critic status
/workflow-critic shortcuts-only | always | off
/workflow-critic model auto-free | active | <provider>/<model-id>
```

## What Gets Installed

- **Pi packages (`pi install`):**
  - `pi-superpowers-plus` (workflow skills, `plan_tracker`, `subagent`; built-in `workflow-monitor.ts` disabled in favor of our local gate)
  - `context-mode` (indexes large logs and fetched pages locally via SQLite FTS5)
  - `@dietrichgebert/ponytail` (minimal-diff mode set to `full`, plus `/ponytail-review` and `/ponytail-audit`)
  - `pi-chrome-dev-tools` (Chrome/Playwright debugging tools)
  - `@insaidermobile-ux/pi-security-review` (`/security-review` diff or whole-repo security audit)
  - `pi-web-access` (`web_search` routed to `degoog`, `fetch_content`, `source_check`)
- **Universal & bundled skills:** `impeccable` (UI craft), `deep-research` (paired with `research-bridge`), and `game-craft` (2D/3D game engineering, loaded on demand).
- **Local extensions (`~/.pi/agent/extensions/`):** `workflow-gate.ts` (with `lib/repo-profile.ts`, `lib/decision-judge.ts`, `lib/tdd-trace.ts`), `creative-assets.ts` (with `lib/creative-assets.ts`), `hashline-edit.ts`, `worktree-helper.ts`, and `lazy-browser-tools.ts`.
- **Subagents (`~/.pi/agent/agents/`):** `implementer`, `spec-reviewer`, `code-reviewer`, `red-team`, `researcher`, `worker` (all include `ctx_search` and inherit your configured `defaultModel`).
- **Local search (`~/.pi/agent/degoog/`):** Docker/Podman Compose stack (`degoog`, Postgres 17, Byparr, Browserless Chromium, Camoufox) auto-bootstrapped via `bootstrap-degoog.mjs` with all 3 local transports wired and all 29 zero-key official engines + autocomplete/plugins/shortcuts enabled out of the box (`grep '^DEGOOG_SETTINGS_PASSWORDS=' ~/.pi/agent/degoog/.env` for the Settings password).

## Commands

| Command | What it does |
|---|---|
| `/workflow-status` | Show current phase, test/review status, and critic config |
| `/workflow-bypass` | Skip workflow blocks for the current session |
| `/workflow-reset` | Reset phase state for a new task |
| `/workflow-next [phase]` | Advance the workflow phase manually |
| `/workflow-critic [shortcuts-only\|always\|off\|status\|model <id>]` | Check or change the decision critic |
| `/workflow-profile [show\|clear]` | Inspect or clear cached test/UI facts for the current repo |
| `/browser-tools [on\|off\|status]` | Toggle Chrome DevTools manually |
| `/hashline [on\|off\|status]` | Toggle content-hash line-anchor editing |
| `/worktree [on\|off\|status]` | Toggle `git_worktree` isolation helper |
| `/creative-assets [on\|off\|status\|provider\|model]` | Toggle or configure lazy 2D/3D creative asset tools |
| `/ponytail [lite\|full\|ultra\|off]` | Change minimal-diff intensity (default: `full`) |
| `/ponytail-review` / `/ponytail-audit` | Review current diff or whole repo for bloat and bugs |
| `/security-review [full\|cancel]` | Run multi-agent security audit |
| `/skill:deep-research` / `/skill:impeccable` | Force-load research or UI design skills |

## Optional Token & Speed Tuning (User-Side)

`install.sh` never overwrites your model, compaction, or per-role thinking settings. On 1M-context fast models (e.g., `deepseek-v4.1-flash`), two optional tweaks in your own `~/.pi/agent/` cut long-session cached-token volume and reviewer latency without lowering quality on core coding or `red-team` passes:

1. **Keep active compaction context around ~300k (`~/.pi/agent/settings.json`):** For a 1,000,000-token context window, setting `compaction.modelOverrides["<provider>/<model>"].reserveTokens` to `700000` (with `keepRecentTokens: 32768`) lets medium tasks finish without repeated compaction cache-busts while still capping idle cache-miss blasts and long-session `cacheRead` growth. *(For providers with pricier `cacheRead`, lower the cap further, e.g., `reserveTokens: 800000`–`860000`.)*
2. **Lower thinking effort on lightweight checklist reviewers (`~/.pi/agent/agents/spec-reviewer.md`):** Pin `model: <provider>/<model>:medium` (or `:low`) in `spec-reviewer.md` frontmatter while keeping `high` on the orchestrator, `implementer`, and `red-team`. `./install.sh --upgrade` preserves your pinned `model:` and any custom `tools:` automatically.

## Health Check

```bash
./healthcheck.sh                # full read-only check (tools, PATH, packages, extensions, critic, degoog)
./healthcheck.sh --live-search  # also run a live search query against degoog
./healthcheck.sh --offline      # skip network checks (OpenRouter key & degoog HTTP probes)
./healthcheck.sh --json         # machine-readable JSON output
```

## Updating

`pi-stack` injects its operating contract at runtime from `~/.pi/agent/pi-stack/SYSTEM_CONTRACT.md` (via `workflow-gate.ts`'s `before_agent_start` hook) — leaving `~/.pi/agent/AGENTS.md` and `~/.pi/agent/APPEND_SYSTEM.md` 100% yours. Fresh `./install.sh` backs up and clears conflicting global prompts for a clean environment; `./install.sh --upgrade` updates `pi-stack` in place while preserving your `AGENTS.md`, `APPEND_SYSTEM.md`, ponytail config, pinned subagent `model:` and custom `tools:`, custom subagents, `workflow-gate.json`, and `web-search.json` customizations (and strips deprecated `npm:graphify-pi` from `settings.json`).

```bash
# Update pi-stack contract, extensions, subagents, and local degoog transports/engines:
git pull origin main && ./install.sh --upgrade
# Update upstream tools:
pi update --all
npx skills update -g
# If running local degoog:
cd ~/.pi/agent/degoog && docker compose pull && docker compose up -d --build
```

## Testing in Isolation

```bash
./test-in-container.sh   # Podman/Docker test of install, error recovery, and full rollback (repo mounted :ro)
./test-in-vm.sh          # Disposable Fedora KVM VM test with systemd, SELinux, and live local degoog
```

## Rollback

```bash
./restore.sh          # restore your original baseline configs
./restore.sh --latest # restore the most recent run snapshot instead
./restore.sh --full   # also uninstall added packages, skills, workflow-gate data, and local degoog
```
