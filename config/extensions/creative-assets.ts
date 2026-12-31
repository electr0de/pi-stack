import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  describeActiveImageProvider,
  detectLocalCreativeTools,
  generate3dAsset,
  generateImageAsset,
  loadCreativeConfig,
  resolveCreativeEnabled,
  resolveOpenRouterKey,
  saveCreativeConfig,
  type CreativeAssetsConfig,
  type ImageProvider,
} from "./lib/creative-assets.ts";

const CREATIVE_TOOL_NAMES = ["generate_image", "generate_3d_asset"] as const;

const CREATIVE_TOGGLE_PARAMS: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: {
      type: "boolean",
      description:
        "true to activate creative asset tools for this session (keep active once enabled to preserve prompt prefix cache hits); false to unload.",
    },
    mode: {
      type: "string",
      enum: ["2d", "3d", "2d+3d"],
      description: "Which asset tool(s) to activate when enabled=true (default '2d').",
    },
  },
  required: ["enabled"],
};

const GENERATE_IMAGE_PARAMS: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    prompt: { type: "string", description: "Detailed visual description of the artwork to generate." },
    outputPath: {
      type: "string",
      description: "Workspace-relative output file path (e.g., 'public/images/hero.png' or 'public/images/logo.svg').",
    },
    preset: {
      type: "string",
      enum: ["general", "logo", "hero_banner", "poster", "ui_illustration", "sprite_2d", "tileset_2d", "texture_pbr", "concept"],
      description: "Framing/composition preset tailored to web or 2D game artwork.",
    },
    aspectRatio: { type: "string", description: "Optional aspect ratio (e.g., '1:1', '16:9', '4:3', '9:16')." },
    provider: {
      type: "string",
      enum: ["auto", "agy", "openrouter"],
      description: "Override image provider (default 'auto': tries official agy CLI first, then OpenRouter).",
    },
    model: { type: "string", description: "Optional model override for OpenRouter." },
    referenceImagePath: {
      type: "string",
      description: "Optional workspace-relative reference image path for style/character consistency.",
    },
    transparent: {
      type: "boolean",
      description: "Remove solid background to clean PNG alpha transparency (useful for logos & 2D sprites).",
    },
    vectorize: {
      type: "boolean",
      description: "Auto-trace flat generated logo/mark to crisp scalable .svg via vtracer or potrace.",
    },
    spriteGrid: {
      type: "object",
      additionalProperties: false,
      properties: {
        cols: { type: "integer", minimum: 1, maximum: 32 },
        rows: { type: "integer", minimum: 1, maximum: 32 },
        frameWidth: { type: "integer", minimum: 8, maximum: 2048 },
        frameHeight: { type: "integer", minimum: 8, maximum: 2048 },
        prefix: { type: "string" },
      },
      required: ["cols", "rows"],
      description: "Optional sprite sheet grid to emit an engine-ready .atlas.json manifest alongside the PNG.",
    },
  },
  required: ["prompt", "outputPath"],
};

const GENERATE_3D_PARAMS: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["generate", "blender_procedural", "inspect_glb"],
      description: "'generate' (Meshy/Tripo cloud text/image-to-3D), 'blender_procedural' ($0 CPU headless Blender script -> .glb), or 'inspect_glb' (validate & inspect .glb).",
    },
    outputPath: { type: "string", description: "Workspace-relative .glb file path (e.g., 'public/models/crate.glb')." },
    prompt: { type: "string", description: "3D asset description (for action='generate')." },
    conceptImagePath: {
      type: "string",
      description: "Optional workspace-relative 2D concept PNG (from generate_image) for higher-quality image-to-3D.",
    },
    provider: {
      type: "string",
      enum: ["auto", "meshy", "tripo", "blender"],
      description: "Optional 3D provider override.",
    },
    blenderPython: {
      type: "string",
      description: "Headless Blender bpy Python script body (for action='blender_procedural'; OUTPUT_GLB and PREVIEW_PNG variables are pre-bound).",
    },
    renderPreviewPath: {
      type: "string",
      description: "Optional workspace-relative PNG path for a visual preview render.",
    },
  },
  required: ["action", "outputPath"],
};

function styledStatus(ctx: any, color: string, text: string): string {
  const theme = ctx?.ui?.theme;
  return theme?.fg ? theme.fg(color, text) : text;
}

export default function creativeAssetsExtension(pi: ExtensionAPI) {
  let config: CreativeAssetsConfig = loadCreativeConfig();
  let sessionSpendUsd = 0;

  const setCreativeTools = (
    enabled: boolean,
    mode: "2d" | "3d" | "2d+3d" = "2d+3d",
  ): { changed: number; activeTools: string[] } => {
    const allNames = new Set(pi.getAllTools().map((t) => t.name));
    const active = pi.getActiveTools();
    const activeSet = new Set(active);

    if (!enabled) {
      const filtered = active.filter((t) => !(CREATIVE_TOOL_NAMES as readonly string[]).includes(t));
      const removed = active.length - filtered.length;
      if (removed > 0) pi.setActiveTools(filtered);
      return { changed: removed, activeTools: [] };
    }

    const wanted: string[] = [];
    if ((mode === "2d" || mode === "2d+3d") && allNames.has("generate_image")) wanted.push("generate_image");
    if ((mode === "3d" || mode === "2d+3d") && allNames.has("generate_3d_asset")) wanted.push("generate_3d_asset");
    const toAdd = wanted.filter((t) => !activeSet.has(t));
    if (toAdd.length > 0) {
      pi.setActiveTools([...active, ...toAdd]);
    }
    return { changed: toAdd.length, activeTools: wanted };
  };

  // Defer creative asset schemas on fresh session start so non-creative coding tasks pay 0 schema tokens!
  // Preserve active tools when resuming an existing conversation (same pattern as lazy-browser-tools.ts).
  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      config = loadCreativeConfig();
      sessionSpendUsd = 0;
      const entries =
        typeof (ctx as any)?.sessionManager?.getEntries === "function"
          ? (ctx as any).sessionManager.getEntries() || []
          : [];
      const hasConversationMessages =
        Array.isArray(entries) &&
        entries.some(
          (e: any) =>
            e?.type === "message" &&
            (e?.message?.role === "user" || e?.message?.role === "assistant"),
        );
      if (hasConversationMessages) return;
      setCreativeTools(false);
      // Stay invisible in footer when idle/off so the bottom bar never gets cramped!
      ctx?.ui?.setStatus?.("creative-assets", undefined);
    });
  }

  pi.registerTool({
    name: "creative_tools",
    label: "Creative Asset Tools",
    description:
      "Load 2D image generation (generate_image via official agy CLI Nano Banana / OpenRouter + CPU cutout/SVG trace/sprite atlas) and/or 3D .glb generation (generate_3d_asset via CPU headless Blender / Meshy / Tripo) on demand. On creative tasks, workflow_decision(triage) activates these automatically once on Turn 1; keep them pinned for the session to preserve KV-cache hits.",
    promptSnippet:
      "Load 2D/3D creative asset tools on demand (auto-pinned by workflow_decision when needsAssets != 'none')",
    parameters: CREATIVE_TOGGLE_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      config = loadCreativeConfig();
      if (params.enabled && !resolveCreativeEnabled(config)) {
        return {
          content: [{ type: "text", text: "Creative asset tools are disabled (/creative-assets on to re-enable)." }],
          details: { enabled: false },
        };
      }
      const mode = params.mode === "3d" || params.mode === "2d+3d" ? params.mode : "2d";
      const { changed, activeTools } = setCreativeTools(Boolean(params.enabled), mode);
      const prov = describeActiveImageProvider(config);
      ctx?.ui?.setStatus?.(
        "creative-assets",
        params.enabled ? styledStatus(ctx, "accent", prov.shortPill) : undefined,
      );
      if (params.enabled) {
        ctx?.ui?.notify?.(`Creative tools active (${activeTools.join(", ")}) — image provider: ${prov.label}`, "info");
      }
      return {
        content: [
          {
            type: "text",
            text: params.enabled
              ? `Activated creative tool(s) (${changed} newly enabled): ${activeTools.join(", ")} | image provider: ${prov.label}. Keep active for the rest of this session to preserve prompt prefix cache hits.`
              : `Unloaded creative asset tools (${changed} deactivated).`,
          },
        ],
        details: { enabled: Boolean(params.enabled), activeTools, provider: prov.provider },
      };
    },
  });

  pi.registerTool({
    name: "generate_image",
    label: "Generate 2D Image / Logo / Sprite",
    description:
      "Generate 2D website art, logos, banners, posters, UI illustrations, PBR textures, or 2D game sprites/sprite sheets. Uses official Antigravity CLI (agy Nano Banana, $0 extra spend) by default with OpenRouter fallback, plus optional CPU alpha cutout, PNG->SVG vector tracing (vtracer/potrace), and sprite-sheet .atlas.json export.",
    promptSnippet:
      "Generate 2D artwork, logos (with optional SVG trace), banners, posters, or 2D game sprites into the workspace",
    parameters: GENERATE_IMAGE_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      config = loadCreativeConfig();
      if (!resolveCreativeEnabled(config)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Creative asset generation is disabled (/creative-assets on to enable)." }],
        };
      }
      if (config.maxCostPerSessionUsd > 0 && sessionSpendUsd >= config.maxCostPerSessionUsd) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Session creative spend cap reached ($${sessionSpendUsd.toFixed(2)} / $${config.maxCostPerSessionUsd.toFixed(2)}). Increase maxCostPerSessionUsd in ~/.pi/agent/creative-assets.json or switch to $0 agy CLI.`,
            },
          ],
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const res = await generateImageAsset(params as any, cwd, config);
      sessionSpendUsd += res.estimatedCostUsd;
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Image generation failed: ${res.error}` }],
          details: res,
        };
      }
      if (res.providerUsed) {
        ctx?.ui?.setStatus?.("creative-assets", styledStatus(ctx, "accent", `art: ${res.providerUsed}`));
        if (res.warnings.some((w) => /agy fallback/i.test(w))) {
          ctx?.ui?.notify?.(
            `agy unavailable — used ${res.providerUsed} (${res.modelUsed}) instead.`,
            "warning",
          );
        }
      }
      const parts = [
        `Generated image via ${res.providerUsed} (${res.modelUsed}): \`${res.outputPath}\` (${res.inspection?.format?.toUpperCase()} ${res.inspection?.width || "?"}x${res.inspection?.height || "?"}, ${res.inspection?.bytes || 0} B).`,
      ];
      if (res.svgPath) parts.push(`Vector SVG traced: \`${res.svgPath}\`.`);
      if (res.atlasPath) parts.push(`Sprite atlas written: \`${res.atlasPath}\`.`);
      if (res.warnings.length > 0) parts.push(`Notes: ${res.warnings.join(" | ")}`);
      parts.push("Visually inspect the placed asset in Chrome (`chrome_screenshot`) before finishing.");
      return {
        content: [{ type: "text", text: parts.join("\n") }],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: "generate_3d_asset",
    label: "Generate / Inspect 3D GLB Asset",
    description:
      "Generate or inspect game-ready 3D .glb models: supports CPU headless Blender procedural builds ($0, no GPU required), cloud text/image-to-3D via Meshy or Tripo (if key configured), and fast deterministic .glb validation.",
    promptSnippet:
      "Generate 3D .glb models (CPU Blender procedural or cloud Meshy/Tripo) or validate existing .glb files",
    parameters: GENERATE_3D_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      config = loadCreativeConfig();
      if (!resolveCreativeEnabled(config)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Creative asset generation is disabled (/creative-assets on to enable)." }],
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const res = await generate3dAsset(params as any, cwd, config);
      sessionSpendUsd += res.estimatedCostUsd;
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `3D asset action failed: ${res.error}` }],
          details: res,
        };
      }
      const insp = res.inspection;
      const parts = [
        `3D GLB ready via ${res.providerUsed}: \`${res.outputPath}\` (${insp?.bytes || 0} B, meshes=${insp?.meshes ?? "?"}, materials=${insp?.materials ?? "?"}, animations=${insp?.animations ?? 0}).`,
      ];
      if (res.previewPath) parts.push(`Preview render: \`${res.previewPath}\`.`);
      if (res.warnings.length > 0) parts.push(`Notes: ${res.warnings.join(" | ")}`);
      return {
        content: [{ type: "text", text: parts.join("\n") }],
        details: res,
      };
    },
  });

  pi.registerCommand("creative-assets", {
    description: "Manage lazy 2D/3D creative tools: /creative-assets [on|off|status|provider <auto|agy|openrouter>|model <id>]",
    handler: async (args, ctx) => {
      config = loadCreativeConfig();
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();

      if (sub === "on") {
        config.enabled = true;
        saveCreativeConfig(config);
        const mode = parts[1] === "2d" || parts[1] === "3d" ? parts[1] : "2d+3d";
        const { activeTools } = setCreativeTools(true, mode);
        const prov = describeActiveImageProvider(config);
        ctx?.ui?.setStatus?.("creative-assets", styledStatus(ctx, "accent", prov.shortPill));
        ctx?.ui?.notify?.(`Creative tools active (${activeTools.join(", ")}) — image provider: ${prov.label}`, "info");
        return;
      }
      if (sub === "off") {
        config.enabled = false;
        saveCreativeConfig(config);
        setCreativeTools(false);
        ctx?.ui?.setStatus?.("creative-assets", undefined);
        ctx?.ui?.notify?.("Creative tools disabled.", "info");
        return;
      }
      if (sub === "provider" && parts[1]) {
        const next = parts[1].toLowerCase() as ImageProvider;
        if (!["auto", "agy", "openrouter", "gemini", "recraft", "pixellab"].includes(next)) {
          ctx?.ui?.notify?.("Provider must be: auto | agy | openrouter | gemini | recraft | pixellab", "warning");
          return;
        }
        config.imageProvider = next;
        saveCreativeConfig(config);
        ctx?.ui?.notify?.(`Creative imageProvider set to '${next}'.`, "info");
        return;
      }
      if (sub === "model" && parts[1]) {
        config.imageModel = parts[1];
        saveCreativeConfig(config);
        ctx?.ui?.notify?.(`Creative OpenRouter imageModel set to '${parts[1]}'.`, "info");
        return;
      }

      const tools = detectLocalCreativeTools(config);
      const active = pi.getActiveTools().filter((t) => (CREATIVE_TOOL_NAMES as readonly string[]).includes(t));
      const hasOr = Boolean(resolveOpenRouterKey(config));
      const summary = [
        `Creative Assets: ${resolveCreativeEnabled(config) ? "enabled" : "disabled"} | active tools: ${active.join(", ") || "none (idle)"}`,
        `2D provider: ${config.imageProvider} (agy: ${tools.agy ? "found" : "missing"}, openrouter key: ${hasOr ? "configured" : "missing"}, model: ${config.imageModel})`,
        `3D & CPU tools: blender=${tools.blender ? "ok" : "no"}, magick=${tools.magick ? "ok" : "no"}, vtracer=${tools.vtracer ? "ok" : "no"}, potrace=${tools.potrace ? "ok" : "no"}`,
        `Session spend: $${sessionSpendUsd.toFixed(2)} / $${config.maxCostPerSessionUsd.toFixed(2)}`,
      ].join("\n");
      ctx?.ui?.notify?.(summary, "info");
    },
  });
}
