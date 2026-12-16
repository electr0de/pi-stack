import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHROME_PREFIX = "chrome_";

const PARAMS = Type.Object({
  enabled: Type.Boolean({
    description:
      "true to activate all Chrome DevTools browser tools (navigate, click, screenshot, snapshot, execute_js, tabs, etc.); false to unload them and save context.",
  }),
});

export default function lazyBrowserToolsExtension(pi: ExtensionAPI) {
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

  // Defer Chrome DevTools on session start so non-UI sessions pay zero schema overhead.
  for (const ev of ["session_start", "session_switch"] as const) {
    pi.on(ev, async (_event, ctx) => {
      const { changed } = setChromeTools(false);
      if (changed > 0) {
        ctx?.ui?.setStatus?.("browser-tools", "browser: idle (/browser-tools on)");
      }
    });
  }

  pi.registerTool({
    name: "browser_tools",
    label: "Browser Tools",
    description:
      "Load or unload the 19 Chrome DevTools browser automation/debugging tools (chrome_navigate, chrome_snapshot, chrome_screenshot, chrome_execute_js, etc.) on demand. Call with enabled=true before inspecting or debugging a web UI, and enabled=false afterward to reclaim context.",
    promptSnippet:
      "Load or unload Chrome DevTools browser tools on demand (use before web UI debugging/verification)",
    promptGuidelines: [
      "Call browser_tools({ enabled: true }) before attempting to use chrome_* tools for web debugging or visual UI verification, and browser_tools({ enabled: false }) once finished.",
    ],
    parameters: PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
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
        params.enabled ? `browser: active (${total} tools)` : "browser: idle (/browser-tools on)",
      );
      const names = getChromeTools().join(", ");
      const msg = params.enabled
        ? `Activated ${total} Chrome DevTools tools (${changed} newly enabled): ${names}. Read the chrome-dev-tools skill if you need usage tips.`
        : `Unloaded ${total} Chrome DevTools tools (${changed} deactivated) to save context.`;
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
          activeChrome.length > 0
            ? `Browser tools: ON (${activeChrome.length} active)`
            : `Browser tools: OFF (${getChromeTools().length} available on demand)`,
          "info",
        );
        return;
      }
      if (arg === "on") {
        const { total } = setChromeTools(true);
        ctx?.ui?.setStatus?.("browser-tools", `browser: active (${total} tools)`);
        ctx?.ui?.notify?.(`Enabled ${total} Chrome DevTools tools.`, "info");
        return;
      }
      if (arg === "off") {
        const { total } = setChromeTools(false);
        ctx?.ui?.setStatus?.("browser-tools", "browser: idle (/browser-tools on)");
        ctx?.ui?.notify?.(`Disabled ${total} Chrome DevTools tools.`, "info");
        return;
      }
      ctx?.ui?.notify?.("Usage: /browser-tools [on|off|status]", "warning");
    },
  });
}
