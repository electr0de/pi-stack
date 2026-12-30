import { execSync } from "node:child_process";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHROME_PREFIX = "chrome_";

const PARAMS = Type.Object({
  enabled: Type.Boolean({
    description:
      "true to activate all Chrome DevTools browser tools for this UI session (keep active for the session to preserve prompt prefix cache hits); false only if explicitly switching away from UI work.",
  }),
});

function detectChromeUsable(): { usable: boolean; reason?: string } {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { usable: false, reason: "headless (use xvfb-run -a pi)" };
  }
  if (process.platform === "darwin") {
    return fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
      ? { usable: true }
      : { usable: false, reason: "needs Google Chrome.app" };
  }
  if (process.platform === "linux") {
    for (const p of [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
      "/usr/local/bin/google-chrome",
    ]) {
      if (fs.existsSync(p)) return { usable: true };
    }
    try {
      execSync("command -v google-chrome || command -v google-chrome-stable", {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      });
      return { usable: true };
    } catch {
      return { usable: false, reason: "needs google-chrome (not chromium)" };
    }
  }
  return { usable: true };
}

function styledStatus(ctx: any, color: string, text: string): string {
  const theme = ctx?.ui?.theme;
  return theme?.fg ? theme.fg(color, text) : text;
}

export default function lazyBrowserToolsExtension(pi: ExtensionAPI) {
  const chromeEnv = detectChromeUsable();

  const getChromeTools = () =>
    pi
      .getAllTools()
      .map((t) => t.name)
      .filter((name) => name.startsWith(CHROME_PREFIX));

  const setChromeTools = (enabled: boolean): { changed: number; total: number } => {
    const chromeTools = getChromeTools();
    if (chromeTools.length === 0) return { changed: 0, total: 0 };

    const active = pi.getActiveTools();
    const activeSet = new Set(active);

    if (enabled) {
      const toAdd = chromeTools.filter((t) => !activeSet.has(t));
      if (toAdd.length > 0) pi.setActiveTools([...active, ...toAdd]);
      return { changed: toAdd.length, total: chromeTools.length };
    }

    const filtered = active.filter((t) => !t.startsWith(CHROME_PREFIX));
    const removed = active.length - filtered.length;
    if (removed > 0) pi.setActiveTools(filtered);
    return { changed: removed, total: chromeTools.length };
  };

  // Defer Chrome DevTools on fresh session start so non-UI sessions pay zero schema overhead.
  // Skip disabling ONLY when resuming an existing session that already has user/assistant messages
  // (Pi 1.12+ pre-populates model_change/thinking_level_change entries before Turn 1).
  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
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
      const { changed, total } = setChromeTools(false);
      if (total > 0 && !chromeEnv.usable) {
        ctx?.ui?.setStatus?.("browser-tools", styledStatus(ctx, "dim", `browser: unavailable (${chromeEnv.reason})`));
      } else if (changed > 0) {
        ctx?.ui?.setStatus?.("browser-tools", styledStatus(ctx, "dim", "browser: idle (/browser-tools on)"));
      }
    });
  }

  pi.registerTool({
    name: "browser_tools",
    label: "Browser Tools",
    description:
      "Load the 19 Chrome DevTools browser automation/debugging tools (chrome_navigate, chrome_snapshot, chrome_screenshot, chrome_execute_js, etc.) on demand. On UI tasks, workflow_decision(triage) activates them automatically once on Turn 1; keep them active for the session to preserve prompt prefix cache hits (session_start resets them for the next session).",
    promptSnippet:
      "Load Chrome DevTools browser tools on demand (auto-pinned on UI tasks by workflow_decision; keep active during UI sessions for prefix cache hits)",
    promptGuidelines: [
      "If chrome_* tools are not already active for a web UI task, call browser_tools({ enabled: true }) once and keep them enabled for the rest of that UI session to preserve prompt prefix cache hits (do not toggle off/on mid-session).",
    ],
    parameters: PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.enabled && !chromeEnv.usable) {
        ctx?.ui?.setStatus?.("browser-tools", styledStatus(ctx, "dim", `browser: unavailable (${chromeEnv.reason})`));
        return {
          content: [
            {
              type: "text",
              text: `Chrome DevTools tools cannot launch in this environment: ${chromeEnv.reason}. Skip browser verification or run Pi with 'xvfb-run -a pi' + Google Chrome.`,
            },
          ],
          details: { enabled: false, total: getChromeTools().length, reason: chromeEnv.reason },
        };
      }
      const { changed, total } = setChromeTools(params.enabled);
      if (total === 0) {
        return {
          content: [
            { type: "text", text: "No chrome_* tools are installed (install npm:pi-chrome-dev-tools)." },
          ],
          details: { enabled: false, total: 0 },
        };
      }
      ctx?.ui?.setStatus?.(
        "browser-tools",
        params.enabled
          ? styledStatus(ctx, "accent", `browser: active (${total} tools, cache-pinned)`)
          : styledStatus(ctx, "dim", "browser: idle (/browser-tools on)"),
      );
      const names = getChromeTools().join(", ");
      const msg = params.enabled
        ? `Activated ${total} Chrome DevTools tools (${changed} newly enabled): ${names}. Keep them active for the remainder of this UI session to preserve prompt prefix cache hits.`
        : `Unloaded ${total} Chrome DevTools tools (${changed} deactivated).`;
      return {
        content: [{ type: "text", text: msg }],
        details: { enabled: params.enabled, changed, total },
      };
    },
  });

  pi.registerCommand("browser-tools", {
    description: "Toggle Chrome DevTools browser tools: /browser-tools [on|off|status]",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      const activeChrome = pi.getActiveTools().filter((t) => t.startsWith(CHROME_PREFIX));
      if (!arg || arg === "status") {
        ctx?.ui?.notify?.(
          !chromeEnv.usable
            ? `Browser tools: UNAVAILABLE (${chromeEnv.reason})`
            : activeChrome.length > 0
              ? `Browser tools: ON (${activeChrome.length} active)`
              : `Browser tools: OFF (${getChromeTools().length} available on demand)`,
          "info",
        );
        return;
      }
      if (arg === "on") {
        const { total } = setChromeTools(true);
        if (total === 0) {
          ctx?.ui?.notify?.("No chrome_* tools installed (install npm:pi-chrome-dev-tools).", "warning");
          return;
        }
        if (!chromeEnv.usable) {
          ctx?.ui?.notify?.(`Enabled ${total} Chrome tools, but note: ${chromeEnv.reason}.`, "warning");
        }
        ctx?.ui?.setStatus?.("browser-tools", styledStatus(ctx, "accent", `browser: active (${total} tools, cache-pinned)`));
        ctx?.ui?.notify?.(`Enabled ${total} Chrome DevTools tools.`, "info");
        return;
      }
      if (arg === "off") {
        setChromeTools(false);
        ctx?.ui?.setStatus?.("browser-tools", styledStatus(ctx, "dim", "browser: idle (/browser-tools on)"));
        ctx?.ui?.notify?.("Disabled Chrome DevTools tools.", "info");
        return;
      }
      ctx?.ui?.notify?.("Usage: /browser-tools [on|off|status]", "warning");
    },
  });
}
