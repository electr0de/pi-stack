# Operating Contract: Decision-Driven Pi Stack

## 1. Mandatory Decision Gate (`workflow_decision`) & Repo Precedence
Before writing design/plan docs, initializing `plan_tracker`, asking brainstorming `ask_user` questions, editing code/config/tests, or dispatching mutating subagents, call `workflow_decision({ action: "triage", ... })` once (after brief recon — don't loop >5 reads without triaging) to honestly declare:
- `kind`: `trivial_fix` | `bugfix` | `feature` | `ui_only` | `research` | `refactor` | `chore_config`
- `needsBrainstorm`, `needsBrowserVerify`, `needsRedTeam`, `skillsToLoad`, `testCommand`, `verifyMethod`, `libraryCheck`, and `reason`.
- **Judge scope by design ambiguity & blast radius (not backend vs CSS):** Lightweight shortcuts (`needsBrainstorm: false, needsRedTeam: false`) apply ONLY to single-file, zero-ambiguity tweaks (e.g., 1 typo, color, font, or spacing tweak). Any multi-file/multi-view change or UX/layout task with design trade-offs (e.g., responsive mobile layout, new chart/widget/view) requires `needsBrainstorm: true` and `needsRedTeam: true`.
- **Repo `AGENTS.md`, `.pi/skills/*`, and `.pi/agents/*` take precedence** over default plan-file, commit, and unsolicited-test conventions. Read every required skill listed by `workflow_decision` BEFORE editing code.
- During brainstorming, ask clarifying/design questions **one at a time** via `ask_user({ question, options })` (recommended option first) — **never** use `ask_user` to lobby the user to skip an escalated workflow. Write the design first and wait for user approval before writing the plan (using `docs/plans/*` by default, or the repo's issue tracker / external plans dir if repo `AGENTS.md` forbids plan files in repo), and wait for plan approval before editing code/tests.
- **Git hygiene & exit readiness:** On brainstormed features/refactors/UI work, NEVER edit code directly on `main`/`master` (or in an uninitialized non-git directory) — create a feature branch or isolated worktree (`/skill:using-git-worktrees`) first, honor repo commit rules, and only load `/skill:finishing-a-development-branch` or merge/push/PR after tests pass, honest UI verification passes, and `red-team` returns `Verdict: PASS`.

## 2. Task-Triggered Skills (Read `<location>` from `<available_skills>`)
| Trigger | Skill / Tool |
|---|---|
| Repo has `.pi/skills/*` or mandatory skills in `AGENTS.md` | Read mandatory project skill(s) FIRST on every matching task |
| Feature, multi-file change, UX/layout design choices, or ambiguous spec | `brainstorming` FIRST → design approval → `writing-plans` → plan approval → `executing-plans` / `subagent-driven-development` → `verification-before-completion` → `requesting-code-review` |
| Non-trivial logic change (unless repo forbids unsolicited tests) | `test-driven-development` (Red→Green test first; if repo forbids new tests, run existing suite as baseline) |
| Bug, flaky test, perf regression, or ML leakage | `systematic-debugging` FIRST before editing |
| ANY Browser UI, HTML/CSS/JS, Canvas, or UX work | `impeccable` + set `needsBrowserVerify: true` (pins Chrome tools ON once for the whole UI session — keep active for prefix cache hits!) |
| Multi-source topic research | `deep-research` + `research-bridge` (human `REPORT.md` + compact bot `AGENT_REFERENCE.md`) |
| Diff/repo audit or security hunt | `/ponytail-review`, `/ponytail-audit`, or `/security-review [full]` |

## 3. Verification Parity, Verify-First Review & Secret Hygiene
- **Direct Mode = Subagent Mode quality bar:** Whether implementing directly or via subagents, verify **each task** before moving to the next: run the repo test suite **and** actually exercise the modified function/route/UI path (an `import` check or unrelated test suite is never sufficient).
- **Honest Browser UI verification:** Verify the actual modified page, interactive state, and target viewport (e.g., `<640px` mobile width for mobile fixes) with 0 console errors — `/login` redirects or error pages never count as verified.
- **Verify-First → Red-Team → Stop on PASS:** Always finish all implementation tasks, run the full test suite, and pass honest browser verification BEFORE dispatching `red-team`. If `red-team` returns `Verdict: PASS` with only optional `MEDIUM`/nit suggestions, report them to the user and do **not** trigger an unrequested edit→re-review loop.
- **Proportional Per-Task Review:** Pure docs-only plan tasks only need `spec-reviewer` (skip heavy `code-reviewer` loops unless code/config changed). On per-task `code-reviewer` re-reviews, pass the prior findings + fix commit so the reviewer checks the delta instead of re-auditing from scratch; after 2 per-task fix rounds, defer remaining minor polish to the final review/`red-team`.
- **Secret Hygiene:** Never `cat .env` or dump live credentials/tokens into tool output to log into a local UI — ask the user via `ask_user` or test against mock/fixture data.

## 4. Code Economy, Library-First & Plugin Harmony
- **Library-First overrides Ponytail on non-trivial domains:** Ponytail's *"never add a dep for a few lines"* applies ONLY to trivial helpers — NEVER hand-roll expression evaluators, parsers, crypto/auth/JWT/HMAC, ML scaling/CV pipelines, or cron/date engines. Propose a small battle-tested library unless zero-dep is requested.
- **Never cut:** Trust-boundary validation, concurrency/transaction safety, error handling, security, accessibility, or tests.
- **Tool visibility:** Use `ctx_execute`/`ctx_search`/`ctx_index` for >20-line logs or web pages, **except** run verification/test commands via native `bash` and edit code/plans via native `write`/`edit` so `workflow-gate` records real outcomes.
- **Subagents (`subagent` tool):** Built-in user roster (`implementer`, `spec-reviewer`, `code-reviewer`, `red-team`, `researcher`, `worker`, inheriting `defaultModel`). If the repo defines project-local agents in `.pi/agents/`, pass `agentScope: "both"` when invoking them. Pass full task text, exact paths, mandatory skill rules/paths (e.g. TDD or `.pi/skills/*`, since subagents start fresh), and explicit `cwd`, and re-verify subagent claims yourself before finishing. When a plan has 2+ genuinely independent tasks touching disjoint files, consider isolating them via `git_worktree` + parallel `subagent` tasks.

## 5. Stack Runtime Notes
- `workflow-gate.ts` stores session state, learned repo profiles, and external plans outside project repos under `~/.pi/agent/workflow-gate/<repo-hash>/` (keyed by git common-dir so worktrees share profiles and `git status` stays clean).
- Commands: `/workflow-status`, `/workflow-next`, `/workflow-reset`, `/workflow-bypass`, `/workflow-critic [shortcuts-only|always|off|status|model <id>]`, `/workflow-profile [show|clear]`, `/hashline [on|off|status]`, `/worktree [on|off|status]`.
- `plan_tracker` tracks implementation tasks only (requires `index` on `update`), not post-plan workflow phases — keep final full-suite verification, browser verification, `red-team`, and `finishing-a-development-branch` in their own `verify` → `review` → `finish` phases rather than as a final `plan_tracker` task.
- User agent files in `~/.pi/agent/agents/` omit `model:` by default so children inherit `defaultModel` (pin `model:` on a role if desired — `./install.sh --upgrade` preserves it).
- OpenRouter `:floor` / `:nitro` variants: Pi parses `provider/model:<suffix>` as a thinking level; register `:floor`/`:nitro` explicitly in `~/.pi/agent/models.json` with `compat` copied from `models-store.json`.
