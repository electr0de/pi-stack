# Global Agent Notes

## Decision-Driven Workflow Gate (`workflow-gate.ts` + Stock `pi-superpowers-plus`)
- `settings.json` loads stock `npm:pi-superpowers-plus` (`plan-tracker.ts`, `subagent/index.ts`, all 12 `skills/`) while disabling its buggy `workflow-monitor.ts` extension.
- `~/.pi/agent/extensions/workflow-gate.ts` (with `lib/repo-profile.ts` & `lib/decision-judge.ts`) registers `workflow_decision` and `ask_user`, isolates state per session ID (never inheriting stale state across new sessions), discovers full repo `AGENTS.md` contracts + `.pi/skills/*` + `.pi/agents/*`, forces triage before code/plan/bash edits or `plan_tracker`/`ask_user`, enforces required-skill reading (`impeccable`, project skills, TDD) and repo-aware pre-edit TDD, strictly re-locks approval on mid-task brainstorm escalation, verifies honest browser UI surfaces (rejecting `/login` or error pages), requires verify-before-review with a bounded red-team circuit breaker + post-PASS polish delta check, blocks brainstormed code edits on protected default branches and blocks integration/release (`merge`/`push`/`pr`/`tag`/`publish`) until exit readiness passes, pins Chrome tools ON once at Turn-1 triage for UI tasks, and routes fuzzy decisions through a compact critic (`openrouter/free` → `google/gemma-4-26b-a4b-it:free` → `scaledown/toolcall-fast:free` → `ctx.model` fallback).
- Both session state and auto-invalidating learned repo profiles live outside project repos under `~/.pi/agent/workflow-gate/<repo-hash>/` (keyed by git common-dir so worktrees share profiles and `git status` stays clean).
- Commands: `/workflow-status`, `/workflow-next`, `/workflow-reset`, `/workflow-bypass`, `/workflow-critic [shortcuts-only|always|off|status|model <id>]`, `/workflow-profile [show|clear]`.
- `plan_tracker` tracks tasks (requires `index` on `update`), not workflow phases.

## Subagents
- User agent files in `~/.pi/agent/agents/` intentionally omit `model:` so children inherit your configured `defaultModel` (bundled package agents pin `claude-sonnet-4-5`, which fails if you use a different provider). Keep `model:` omitted unless you want to pin a specific model.
- Reviewer roles drop `write`/`edit` but retain `bash` (read-only by instruction, not sandbox). Every role file must start with the lifecycle stand-down block.

## OpenRouter `:floor` / `:nitro` Variants (If Using OpenRouter)
- Pi parses `provider/model:<suffix>` as a thinking level. Register `:floor`/`:nitro` variants explicitly in `~/.pi/agent/models.json` and copy `compat` from the base model in `models-store.json` (Pi replaces `compat` rather than merging).
