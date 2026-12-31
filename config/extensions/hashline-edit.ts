import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  FileSnapshotStore,
  HashlineError,
  type HashlineEditOp,
  type LegacyReplaceOp,
  annotateReadOutput,
  applyHashlineEditsToFile,
  applyLegacyExactEditsToFile,
  prepareHashlineArguments,
  resolveFilePath,
  resolveHashlineEnabled,
  saveHashlineConfig,
} from "./lib/hashline.ts";

const HASHLINE_EDIT_OP = Type.Object({
  op: Type.Optional(
    Type.Union(
      [
        Type.Literal("replace"),
        Type.Literal("insert_after"),
        Type.Literal("insert_before"),
        Type.Literal("delete"),
      ],
      {
        description:
          'Operation kind (default "replace"). "replace" replaces anchor..endAnchor inclusive; "insert_after" / "insert_before" inserts relative to anchor without replacing it; "delete" removes anchor..endAnchor inclusive.',
      },
    ),
  ),
  anchor: Type.String({
    description:
      'Start line anchor copied from read() output in "<line>#<2-hex-hash>" format (e.g. "42#a3").',
  }),
  endAnchor: Type.Optional(
    Type.String({
      description:
        'Optional inclusive end line anchor ("<line>#<2-hex-hash>") for multi-line replace or delete. Omit for single-line edits.',
    }),
  ),
  newText: Type.Optional(
    Type.String({
      description:
        'Replacement or inserted text (required for replace, insert_after, insert_before; omit for delete). Do NOT include "<line>#<hash>|" prefixes.',
    }),
  ),
});

const HASHLINE_EDIT_PARAMS = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)." }),
  edits: Type.Array(HASHLINE_EDIT_OP, {
    description:
      "One or more non-overlapping hash-anchored edits applied atomically against the current file. Batch disjoint edits to the same file in one call.",
  }),
});

function styledStatus(ctx: any, color: string, text: string): string {
  const theme = ctx?.ui?.theme;
  return theme?.fg ? theme.fg(color, text) : text;
}

export default function hashlineEditExtension(pi: ExtensionAPI) {
  const startup = resolveHashlineEnabled();
  const snapshots = new FileSnapshotStore();
  let runtimeEnabled = startup.enabled;
  const stats = { edits: 0, failures: 0, staleRejections: 0 };

  const syncStatus = (ctx: any) => {
    // Stay silent in footer when enabled (normal default) so bottom bar stays uncluttered
    ctx?.ui?.setStatus?.(
      "hashline",
      runtimeEnabled ? undefined : styledStatus(ctx, "dim", "hashline: off"),
    );
  };

  pi.registerCommand("hashline", {
    description: "Toggle or inspect Hashline content-hash file editing: /hashline [on|off|status]",
    handler: async (args, ctx) => {
      const cmd = String(args || "").trim().toLowerCase();
      if (cmd === "on" || cmd === "enable") {
        runtimeEnabled = true;
        saveHashlineConfig({ enabled: true });
        syncStatus(ctx);
        const note = startup.enabled
          ? "Hashline editing enabled (persisted)."
          : "Hashline enabled in ~/.pi/agent/hashline-edit.json — run /reload or start a new session to activate the Hashline edit schema.";
        ctx?.ui?.notify?.(note, "info");
        return;
      }
      if (cmd === "off" || cmd === "disable") {
        runtimeEnabled = false;
        saveHashlineConfig({ enabled: false });
        snapshots.clear();
        syncStatus(ctx);
        ctx?.ui?.notify?.(
          "Hashline editing disabled for this session (persisted). Exact oldText/newText edits remain accepted; run /reload or start a new session for stock Pi edit schema.",
          "info",
        );
        return;
      }
      ctx?.ui?.notify?.(
        `Hashline: ${runtimeEnabled ? "ON" : "OFF"} (startup: ${startup.enabled ? "on" : "off"} via ${startup.source}) · snapshots: ${snapshots.size} · edits: ${stats.edits} (failed: ${stats.failures}, stale: ${stats.staleRejections})`,
        "info",
      );
    },
  });

  // When disabled at startup (e.g. PI_HASHLINE=0 or config enabled=false), leave Pi's built-in
  // `read` and `edit` tools 100% untouched for a pure stock baseline!
  if (!startup.enabled) {
    for (const ev of ["session_start", "session_switch"] as const) {
      pi.on(ev, async (_event, ctx) => {
        syncStatus(ctx);
      });
    }
    return;
  }

  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      snapshots.clear();
      syncStatus(ctx);
    });
  }

  // Annotate built-in `read` results with `line:hash|` anchors and capture sha256 snapshots
  // without re-implementing image resizing, large-file streaming, or truncation.
  pi.on("tool_result", async (event: any, ctx: any) => {
    if (!runtimeEnabled) return undefined;
    if (event?.toolName !== "read" || event?.isError) return undefined;
    const content = Array.isArray(event.content) ? event.content : [];
    if (content.some((b: any) => b?.type === "image")) return undefined;

    const rawPath = String(event?.input?.path || "").trim();
    const cwd = ctx?.cwd || process.cwd();
    if (rawPath) {
      const absPath = resolveFilePath(rawPath, cwd);
      snapshots.captureFromDisk(absPath);
    }

    const offsetRaw = event?.input?.offset;
    const startLine =
      typeof offsetRaw === "number" && Number.isFinite(offsetRaw) && offsetRaw >= 1
        ? Math.floor(offsetRaw)
        : 1;

    let changed = false;
    const nextContent = content.map((block: any) => {
      if (block?.type === "text" && typeof block.text === "string") {
        changed = true;
        return { ...block, text: annotateReadOutput(block.text, startLine) };
      }
      return block;
    });

    if (!changed) return undefined;
    return { content: nextContent };
  });

  // Override canonical `edit` tool in place (0 extra tools; workflow-gate still intercepts `edit`!).
  pi.registerTool({
    name: "edit",
    label: "edit",
    description:
      'Edit a single file using content-hash line anchors ("<line>#<2-hex-hash>") returned by read(). Supports replace (single line or anchor..endAnchor range), insert_after, insert_before, and delete. Fails closed with [E_FILE_CHANGED] if the file changed on disk since read(), or [E_HASH_MISMATCH] with live anchors. Batch multiple non-overlapping edits to one file in a single call.',
    promptSnippet:
      "Make precise file edits using line#hash anchors from read() (batch disjoint edits in one call)",
    promptGuidelines: [
      'Use read() on files you plan to edit so you have "<line>#<hash>" anchors (e.g. "42#a3").',
      'In edit(), pass anchor (and optional endAnchor) + op ("replace" | "insert_after" | "insert_before" | "delete") + newText. Never include "<line>#<hash>|" prefixes inside newText.',
      "Batch multiple non-overlapping edits to the same file in a single edit() call. Follow-up edits can use the fresh anchors returned by edit().",
    ],
    parameters: HASHLINE_EDIT_PARAMS,
    prepareArguments: prepareHashlineArguments,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      const params = prepareHashlineArguments(rawParams);
      const filePath = String(params?.path || "").trim();
      const cwd = ctx?.cwd || process.cwd();
      const edits = Array.isArray(params?.edits) ? params.edits : [];

      if (!filePath) {
        stats.failures += 1;
        throw new HashlineError("E_INVALID_INPUT", 'Missing required "path" argument.');
      }

      const isLegacyPayload =
        edits.length > 0 &&
        edits.every(
          (e: any) =>
            e && typeof e === "object" && typeof e.oldText === "string" && typeof e.newText === "string",
        );

      try {
        if (!runtimeEnabled && isLegacyPayload) {
          const res = applyLegacyExactEditsToFile(filePath, cwd, edits as LegacyReplaceOp[], snapshots);
          stats.edits += 1;
          return {
            content: [
              {
                type: "text",
                text: `Successfully applied ${res.appliedCount} edit(s) to ${res.filePath} (${res.linesBefore} -> ${res.linesAfter} lines).\n${res.diffPreview}`,
              },
            ],
            details: { appliedCount: res.appliedCount, mode: "legacy" },
          };
        }

        if (isLegacyPayload && runtimeEnabled) {
          stats.failures += 1;
          throw new HashlineError(
            "E_INVALID_INPUT",
            'Hashline edit mode is active — use { anchor: "<line>#<hash>", endAnchor?, op?, newText } copied from read() instead of oldText/newText.',
          );
        }

        const res = applyHashlineEditsToFile(filePath, cwd, edits as HashlineEditOp[], snapshots);
        stats.edits += 1;
        const lines: string[] = [
          `Successfully applied ${res.appliedCount} hash-anchored edit(s) to ${res.filePath} (${res.linesBefore} -> ${res.linesAfter} lines).`,
        ];
        if (res.strippedPrefixNote) {
          lines.push("(Note: stripped echoed line:hash| prefixes from newText automatically.)");
        }
        if (res.freshAnchors) {
          lines.push("", "Updated anchors:", res.freshAnchors);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            appliedCount: res.appliedCount,
            linesBefore: res.linesBefore,
            linesAfter: res.linesAfter,
            mode: "hashline",
          },
        };
      } catch (err: any) {
        stats.failures += 1;
        if (err instanceof HashlineError && err.code === "E_FILE_CHANGED") {
          stats.staleRejections += 1;
        }
        throw err;
      }
    },
  });
}
