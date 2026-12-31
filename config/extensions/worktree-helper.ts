import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  createWorktree,
  listWorktrees,
  mergeWorktree,
  pruneWorktrees,
  removeWorktree,
  resolveWorktreeEnabled,
  saveWorktreeConfig,
} from "./lib/worktree.ts";

const WORKTREE_PARAMS = Type.Object({
  action: Type.Union(
    [
      Type.Literal("create"),
      Type.Literal("list"),
      Type.Literal("status"),
      Type.Literal("merge"),
      Type.Literal("remove"),
      Type.Literal("prune"),
    ],
    {
      description:
        "Git worktree action: create (new isolated worktree + branch under .pi/worktrees/), list/status, merge (clean --no-ff merge with conflict abort), remove (fail-closed if dirty/unmerged), or prune.",
    },
  ),
  name: Type.Optional(Type.String({ description: 'Short worktree slug (e.g. "task-auth"). Required for create, merge, remove.' })),
  baseBranch: Type.Optional(Type.String({ description: "Optional base branch/commit for create (defaults to current branch)." })),
  branchName: Type.Optional(Type.String({ description: "Optional branch name for create (defaults to wt/<name>)." })),
  targetBranch: Type.Optional(Type.String({ description: "Target branch for merge (defaults to current branch)." })),
  symlinkDeps: Type.Optional(
    Type.Boolean({ description: "Symlink existing node_modules/.venv/venv into the new worktree (default true)." }),
  ),
  removeAfter: Type.Optional(Type.Boolean({ description: "Remove the worktree after a clean merge (default false)." })),
  force: Type.Optional(
    Type.Boolean({ description: "Force remove dirty/unmerged worktree (default false — fail-closed unless true)." }),
  ),
});

function styledStatus(ctx: any, color: string, text: string): string {
  const theme = ctx?.ui?.theme;
  return theme?.fg ? theme.fg(color, text) : text;
}

export default function worktreeHelperExtension(pi: ExtensionAPI) {
  const startup = resolveWorktreeEnabled();
  let runtimeEnabled = startup.enabled;

  const syncStatus = (ctx: any) => {
    // Stay silent in footer when ready (normal default) so bottom bar stays uncluttered
    ctx?.ui?.setStatus?.(
      "worktree",
      runtimeEnabled ? undefined : styledStatus(ctx, "dim", "worktree: off"),
    );
  };

  pi.registerCommand("worktree", {
    description: "Toggle or inspect Git worktree helper: /worktree [on|off|status]",
    handler: async (args, ctx) => {
      const cmd = String(args || "").trim().toLowerCase();
      if (cmd === "on" || cmd === "enable") {
        runtimeEnabled = true;
        saveWorktreeConfig({ enabled: true });
        syncStatus(ctx);
        const note = startup.enabled
          ? "Git worktree helper enabled."
          : "Git worktree helper enabled in ~/.pi/agent/worktree-helper.json — run /reload or start a new session to register git_worktree.";
        ctx?.ui?.notify?.(note, "info");
        return;
      }
      if (cmd === "off" || cmd === "disable") {
        runtimeEnabled = false;
        saveWorktreeConfig({ enabled: false });
        syncStatus(ctx);
        ctx?.ui?.notify?.("Git worktree helper disabled (persisted).", "info");
        return;
      }
      let wtInfo = "";
      try {
        const list = listWorktrees(ctx?.cwd || process.cwd()).filter((w) => !w.isMain);
        wtInfo = ` · active worktrees: ${list.length}`;
      } catch {}
      ctx?.ui?.notify?.(
        `Git Worktree Helper: ${runtimeEnabled ? "ON" : "OFF"} (startup: ${startup.enabled ? "on" : "off"} via ${startup.source})${wtInfo}`,
        "info",
      );
    },
  });

  if (!startup.enabled) return;

  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      syncStatus(ctx);
    });
  }

  pi.registerTool({
    name: "git_worktree",
    label: "git_worktree",
    description:
      "Create and manage isolated Git worktrees under .pi/worktrees/ (excluded via .git/info/exclude so main checkout stays clean) for conflict-free parallel subagent execution. Honors .worktreeinclude, symlinks node_modules/.venv, aborts merge conflicts cleanly, and refuses to delete dirty/unmerged worktrees unless force=true.",
    promptSnippet:
      "Manage isolated Git worktrees for parallel subagent tasks (create, list, merge, fail-closed remove)",
    promptGuidelines: [
      "When dispatching 2+ independent mutating subagents in parallel, create one isolated worktree per subagent with git_worktree(action='create', name='...') and pass its returned path as `cwd` to subagent().",
      "Always merge verified worktree branches via git_worktree(action='merge') and clean up safely via git_worktree(action='remove') (never force-delete dirty/unmerged work without user confirmation).",
    ],
    parameters: WORKTREE_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!runtimeEnabled) {
        return {
          content: [{ type: "text", text: "Git worktree helper is currently disabled (/worktree on to re-enable)." }],
          isError: true,
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const action = params.action;

      if (action === "list" || action === "status") {
        const list = listWorktrees(cwd);
        const text = list
          .map(
            (w) =>
              `${w.name.padEnd(20)} branch=${w.branch} head=${w.head} dirty=${w.dirtyCount} unmerged=${w.unmergedCommits} path=${w.path}`,
          )
          .join("\n");
        return { content: [{ type: "text", text }], details: { count: list.length } };
      }

      if (action === "prune") {
        return { content: [{ type: "text", text: pruneWorktrees(cwd) }] };
      }

      const name = String(params.name || "").trim();
      if (!name) throw new Error(`git_worktree(action="${action}") requires "name".`);

      if (action === "create") {
        const res = createWorktree(cwd, {
          name,
          baseBranch: params.baseBranch,
          branchName: params.branchName,
          symlinkDeps: params.symlinkDeps,
        });
        const extras = [
          res.symlinkedDeps.length > 0 ? `Symlinked deps: ${res.symlinkedDeps.join(", ")}` : "",
          res.copiedIncludes.length > 0 ? `Copied .worktreeinclude: ${res.copiedIncludes.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return {
          content: [
            {
              type: "text",
              text: `Created isolated worktree "${res.name}" on branch "${res.branch}" (from ${res.baseBranch}):\npath: ${res.path}${extras ? `\n${extras}` : ""}\n${res.note}`,
            },
          ],
          details: res,
        };
      }

      if (action === "merge") {
        const res = mergeWorktree(cwd, {
          name,
          targetBranch: params.targetBranch,
          removeAfter: params.removeAfter,
        });
        return { content: [{ type: "text", text: res.summary }], details: res };
      }

      if (action === "remove") {
        const res = removeWorktree(cwd, { name, force: params.force });
        return {
          content: [
            {
              type: "text",
              text: `Removed worktree "${res.name}" (${res.path})${res.branchDeleted ? ` and deleted branch "${res.branch}"` : ""}.`,
            },
          ],
          details: res,
        };
      }

      throw new Error(`Unknown git_worktree action: ${String(action)}`);
    },
  });
}
