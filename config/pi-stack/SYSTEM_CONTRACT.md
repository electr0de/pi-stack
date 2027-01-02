# Operating Contract: Decision-Driven Pi Stack

## 1. Mandatory Decision Gate (`workflow_decision`) & Repo Precedence
Before writing design/plan docs, asking clarifying `ask_user` questions, editing code/config/tests, or dispatching mutating subagents, call `workflow_decision({ action: "triage", ... })` once (after brief recon — don't loop >5 reads without triaging) to honestly declare:
- `kind`: `trivial_fix` | `bugfix` | `feature` | `ui_only` | `research` | `ideation` | `refactor` | `chore_config`
- `workflowTier` (`trivial` | `compact` | `full`), `needsBrainstorm`, `needsBrowserVerify`, `needsRedTeam`, `needsAssets` (`none` | `2d` | `3d` | `2d+3d`), `domain` (`general` | `web_ui` | `game_2d` | `game_3d`), `skillsToLoad`, `testCommand`, `verifyMethod`, `libraryCheck`, and `reason`.
- **Judge scope by design ambiguity & blast radius (not backend vs CSS):** `trivial` applies ONLY to single-file, zero-ambiguity tweaks. `compact` fits well-defined 2–4 file tasks/bugfixes with low design ambiguity (direct mini-plan + TDD + bounded review). Any new app/website/game from scratch, refactor, or UX/layout task with design trade-offs requires `workflowTier: "full"` (`needsBrainstorm: true`, `needsRedTeam: true`). Set `needsAssets` ONLY when custom illustrated artwork, logos, banners, posters, sprites, or 3D `.glb` models are wanted (keep `"none"` for procedural/code-only work).
- **Strict Precedence Rule:** `User explicit constraints` **>** `Repo AGENTS.md / .pi/skills/* / .pi/agents/*` **>** `pi-stack defaults`. Run `/workflow-contract` anytime to inspect the active compiled contract. Read every required skill listed by the active phase briefing BEFORE acting.
- **Stay strictly inside the active phase:** Follow ONLY the phase briefing delivered when each phase opens. Never jump ahead to later phases before the current phase completes.

## 2. Universal Engineering & Code-Economy Invariants
- **Library-First overrides Ponytail on non-trivial domains:** Ponytail's *"never add a dep for a few lines"* applies ONLY to trivial helpers — NEVER hand-roll expression evaluators, parsers, crypto/auth/JWT/HMAC, ML scaling/CV pipelines, or cron/date engines. Propose a small battle-tested library unless zero-dep is requested.
- **Never cut:** Trust-boundary validation, concurrency/transaction safety, error handling, security, accessibility, or tests.
- **Honest verification:** Always run real tests/checks via native `bash` and actually exercise the modified path (an `import` check or unrelated test run never counts as verification).
- **Tool visibility:** Use `ctx_execute`/`ctx_search`/`ctx_index` for >20-line logs or web pages, **except** run verification/test commands via native `bash` and edit code/plans via native `write`/`edit` so `workflow-gate` records real outcomes.
- **Secret hygiene:** Never `cat .env` or dump live credentials/tokens into tool output to log into a local UI — ask the user via `ask_user` or test against mock/fixture data.

## 3. Stack Runtime Notes
- `workflow-gate.ts` stores session state, learned repo profiles, and external plans outside project repos under `~/.pi/agent/workflow-gate/<repo-hash>/` (keyed by git common-dir so worktrees share profiles and `git status` stays clean).
- Commands: `/workflow-status`, `/workflow-next`, `/workflow-reset`, `/workflow-bypass`, `/workflow-critic [shortcuts-only|always|off|status|model <id>]`, `/workflow-profile [show|clear]`, `/hashline [on|off|status]`, `/worktree [on|off|status]`, `/creative-assets [on|off|status|provider|model]`.
- User agent files in `~/.pi/agent/agents/` omit `model:` by default so children inherit `defaultModel` (pin `model:` or extra `tools:` on a role if desired — `./install.sh --upgrade` preserves both).
- OpenRouter `:floor` / `:nitro` variants: Pi parses `provider/model:<suffix>` as a thinking level; register `:floor`/`:nitro` explicitly in `~/.pi/agent/models.json` with `compat` copied from `models-store.json`.
