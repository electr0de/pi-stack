# Global Agent Notes

## Workflow Tracking (`workflow-gate.ts` + Stock `pi-superpowers-plus`)
- `settings.json` loads stock `npm:pi-superpowers-plus` (`plan-tracker.ts`, `subagent/index.ts`, all 12 `skills/`) while disabling its buggy `workflow-monitor.ts` extension.
- `~/.pi/agent/extensions/workflow-gate.ts` provides the forward-only phase strip (`brainstorm → plan → execute → verify → review → finish`), active `tool_call` gates (Brainstorm → User Approval before feature edits, pre-commit verify & Chrome UI gates, interactive TUI override prompts), post-test UI/Red-Team guidance, and state persistence (`.pi/workflow-gate.json`).
- `workflow-gate.ts` accepts both relative and absolute `docs/plans/` paths inside cwd, never resets on duplicate `plan_tracker init` or skill re-reads, verifies test runs by exit code across common runners (including `pnpm test`, `uv run pytest`, `poetry run pytest`, `cargo test`, `go test`, `python -m unittest`, `node test/...`, and custom-path toolchains), detects both markup and client/public JS/TS UI files, and tracks conjunctive `red-team`/`code-reviewer`/`spec-reviewer` subagent verdicts. Only `/workflow-reset` resets state; `/workflow-next execute` manually unlocks approval if needed.
- `plan_tracker` tracks tasks (requires `index` on `update`), not workflow phases.

## Subagents
- User agent files in `~/.pi/agent/agents/` intentionally omit `model:` so children inherit your configured `defaultModel` (bundled package agents pin `claude-sonnet-4-5`, which fails if you use a different provider). Keep `model:` omitted unless you want to pin a specific model.
- Reviewer roles drop `write`/`edit` but retain `bash` (read-only by instruction, not sandbox). Every role file must start with the lifecycle stand-down block.

## OpenRouter `:floor` / `:nitro` Variants (If Using OpenRouter)
- Pi parses `provider/model:<suffix>` as a thinking level. Register `:floor`/`:nitro` variants explicitly in `~/.pi/agent/models.json` and copy `compat` from the base model in `models-store.json` (Pi replaces `compat` rather than merging).
