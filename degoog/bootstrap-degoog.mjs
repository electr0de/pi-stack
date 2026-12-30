#!/usr/bin/env node
/**
 * Idempotent official-API bootstrapper for self-hosted degoog.
 *
 * Installs and configures:
 *  - Local sidecar transports (Byparr/FlareSolverr, Browserless, Camoufox)
 *  - All zero-key official search engines (web, news, images, videos, visual)
 *  - Keyless autocomplete providers, instant-answer plugins, keyboard shortcuts, and offline favicon fallback
 *  - Smart Google -> Byparr/FlareSolverr outgoingTransport assignment
 *  - Default enabled engines + wizard completion
 *
 * Safe to re-run on existing installs: skips already-installed items, preserves custom user
 * transport URLs (while upgrading legacy http://flaresolverr:8191/v1 -> http://byparr:8191/v1
 * when compose.yaml uses byparr), and never prints passwords.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const OFFICIAL_REPO_SLUG = "degoog-org-official-extensions";

// Official engines that cannot function without external API keys or private servers
export const SKIP_ENGINE_PATHS = new Set([
  "engines/brave-api-search",
  "engines/kagi-api-search",
  "engines/google-cse",
  "engines/keenable",
  "engines/the-guardian",
  "engines/immich",
]);

export const WANTED_TRANSPORTS = [
  "transports/flaresolverr",
  "transports/browserless",
  "transports/camoufox",
];

export const WANTED_AUTOCOMPLETE = new Set([
  "autocomplete/duckduckgo",
  "autocomplete/google",
  "autocomplete/bing",
  "autocomplete/qwant",
  "autocomplete/yahoo",
]);

export const WANTED_PLUGINS = new Set([
  "plugins/ddg-bang",
  "plugins/custom-bangs",
  "plugins/math-slot",
  "plugins/define",
  "plugins/time",
  "plugins/colors",
  "plugins/password",
  "plugins/qr",
  "plugins/spell-check",
  "plugins/highlight-terms",
  "plugins/weather",
  "plugins/engine-stats",
  "plugins/search-history",
  "plugins/rss",
]);

export const WANTED_FAVICONS = new Set(["favicon/identicon"]);

export function parseEnvFile(envPath) {
  const out = {};
  if (!envPath || !fs.existsSync(envPath)) return out;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function detectSolverUrl(envFilePath, explicitSolverUrl) {
  if (explicitSolverUrl) return explicitSolverUrl.trim();
  if (envFilePath) {
    const composePath = path.join(path.dirname(path.resolve(envFilePath)), "compose.yaml");
    if (fs.existsSync(composePath)) {
      const compose = fs.readFileSync(composePath, "utf8");
      if (/^\s*byparr\s*:/m.test(compose)) {
        return "http://byparr:8191/v1";
      }
      if (/^\s*flaresolverr\s*:/m.test(compose)) {
        return "http://flaresolverr:8191/v1";
      }
    }
  }
  return "http://byparr:8191/v1";
}

export function shouldInstallStoreItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.requiresNewerVersion) return false;
  const itemPath = String(item.path || item.itemPath || "").trim();
  if (!itemPath) return false;
  // Restrict automatic bulk installation to the official degoog-org store repo
  const isOfficial =
    item.repoSlug === OFFICIAL_REPO_SLUG ||
    String(item.repoUrl || "").includes("degoog-org/official-extensions");
  if (!isOfficial) return false;

  if (item.type === "transport") {
    return WANTED_TRANSPORTS.includes(itemPath);
  }
  if (item.type === "engine") {
    if (SKIP_ENGINE_PATHS.has(itemPath)) return false;
    const desc = String(item.description || "");
    if (/\b(?:requires?\s+(?:an?\s+)?api\s+key|api\s+key\s+required)\b/i.test(desc)) {
      return false;
    }
    return true;
  }
  if (item.type === "autocomplete") {
    return WANTED_AUTOCOMPLETE.has(itemPath);
  }
  if (item.type === "plugin") {
    return WANTED_PLUGINS.has(itemPath);
  }
  if (item.type === "shortcut") {
    return true;
  }
  if (item.type === "favicon") {
    return WANTED_FAVICONS.has(itemPath);
  }
  return false;
}

export function collectExtensionMetas(payload) {
  const found = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x);
      return;
    }
    if (typeof node.id === "string" && Array.isArray(node.settingsSchema) && !seen.has(node.id)) {
      seen.add(node.id);
      found.push(node);
    }
    for (const v of Object.values(node)) {
      if (v && typeof v === "object") walk(v);
    }
  };
  walk(payload);
  return found;
}

async function fetchJson(url, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const res = await fetch(url, {
    method: opts.method || "GET",
    headers: {
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.token ? { "x-settings-token": opts.token } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function bootstrapDegoog(opts = {}) {
  const baseUrl = String(opts.url || "http://127.0.0.1:4444").replace(/\/+$/, "");
  const envFile =
    opts.envFile || path.join(os.homedir(), ".pi", "agent", "degoog", ".env");
  const force = Boolean(opts.force);
  const quiet = Boolean(opts.quiet);
  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  const envMap = parseEnvFile(envFile);
  const rawPasswords =
    opts.password ||
    process.env.DEGOOG_SETTINGS_PASSWORDS ||
    envMap.DEGOOG_SETTINGS_PASSWORDS ||
    "";
  const password = rawPasswords
    .split(",")
    .map((s) => s.trim())
    .find(Boolean);

  const solverUrl = detectSolverUrl(envFile, opts.solverUrl);
  const browserlessUrl = String(opts.browserlessUrl || "http://browserless:3000").trim();
  const camoufoxUrl = String(opts.camoufoxUrl || "http://camoufox:3000").trim();

  // 1. Authenticate against /api/settings/auth
  let token = "";
  const authCheck = await fetchJson(`${baseUrl}/api/settings/auth`, { timeoutMs: 6000 });
  if (authCheck.ok && authCheck.data?.required === false) {
    token = "";
  } else {
    if (!password) {
      throw new Error(
        `DEGOOG_SETTINGS_PASSWORDS not found in ${envFile} or environment; cannot authenticate to ${baseUrl}.`,
      );
    }
    const authRes = await fetchJson(`${baseUrl}/api/settings/auth`, {
      method: "POST",
      body: { password },
      timeoutMs: 8000,
    });
    if (!authRes.ok || !authRes.data?.ok) {
      throw new Error(
        `Degoog settings authentication failed at ${baseUrl} (HTTP ${authRes.status}).`,
      );
    }
    token = String(authRes.data.token || "");
  }

  // 2. Wait for official-extensions store items to populate (initial git clone can take a few seconds)
  let storeItems = [];
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const res = await fetchJson(`${baseUrl}/api/store/items`, { token, timeoutMs: 15000 });
    if (res.ok && Array.isArray(res.data?.items) && res.data.items.length > 0) {
      storeItems = res.data.items;
      break;
    }
    if (attempt === 2 || attempt === 6) {
      await fetchJson(`${baseUrl}/api/store/repos/refresh`, {
        method: "POST",
        token,
        body: {},
        timeoutMs: 30000,
      }).catch(() => null);
    }
    await sleep(2500);
  }

  if (storeItems.length === 0) {
    throw new Error(
      `Degoog store catalog at ${baseUrl}/api/store/items is empty (official-extensions repo may not have cloned yet).`,
    );
  }

  // 3. Install transports first, then engines, autocomplete, plugins, shortcuts, favicons
  const installOrder = {
    transport: 0,
    engine: 1,
    autocomplete: 2,
    plugin: 3,
    shortcut: 4,
    favicon: 5,
  };
  const targets = storeItems
    .filter(shouldInstallStoreItem)
    .sort((a, b) => (installOrder[a.type] ?? 9) - (installOrder[b.type] ?? 9));

  const installedCounts = {
    transport: 0,
    engine: 0,
    autocomplete: 0,
    plugin: 0,
    shortcut: 0,
    favicon: 0,
  };
  const skippedAlreadyInstalled = [];
  const warnings = [];

  for (const item of targets) {
    const itemPath = String(item.path || item.itemPath);
    if (item.installed) {
      skippedAlreadyInstalled.push(itemPath);
      continue;
    }
    const res = await fetchJson(`${baseUrl}/api/store/install`, {
      method: "POST",
      token,
      body: {
        repoUrl: item.repoUrl,
        itemPath,
        type: item.type,
      },
      timeoutMs: 25000,
    });
    if (res.ok) {
      installedCounts[item.type] = (installedCounts[item.type] || 0) + 1;
    } else {
      const msg = res.data?.error || `HTTP ${res.status}`;
      warnings.push(`Failed to install ${itemPath}: ${msg}`);
    }
  }

  // 4. Discover installed extensions & configure the 3 local transports + Google engine transport
  const extRes = await fetchJson(`${baseUrl}/api/extensions`, { token, timeoutMs: 10000 });
  const metas = extRes.ok ? collectExtensionMetas(extRes.data) : [];

  const transportsConfigured = [];
  const transportTargets = [
    {
      match: (m) => m.type === "transport" && /flaresolverr/i.test(m.id),
      desired: { url: solverUrl, timeout: "30000", bypassProxy: "true", disabled: "false" },
      legacyUrls: ["http://flaresolverr:8191/v1", "http://flaresolverr:8191", "http://byparr:8191/v1"],
      label: solverUrl.includes("byparr") ? "byparr (flaresolverr API)" : "flaresolverr",
    },
    {
      match: (m) => m.type === "transport" && /browserless/i.test(m.id),
      desired: { url: browserlessUrl, disabled: "false" },
      legacyUrls: ["http://browserless:3000"],
      label: "browserless",
    },
    {
      match: (m) => m.type === "transport" && /camoufox/i.test(m.id),
      desired: { url: camoufoxUrl, disabled: "false" },
      legacyUrls: ["http://camoufox:3000"],
      label: "camoufox",
    },
  ];

  for (const spec of transportTargets) {
    const meta = metas.find(spec.match);
    if (!meta) continue;
    const currentUrl = String(meta.settings?.url || "").trim();
    const isEmptyOrManaged =
      !currentUrl || spec.legacyUrls.includes(currentUrl) || force;
    const payload = {
      ...(isEmptyOrManaged ? { url: spec.desired.url } : {}),
      ...(spec.desired.timeout && (!meta.settings?.timeout || force)
        ? { timeout: spec.desired.timeout }
        : {}),
      ...(spec.desired.bypassProxy && (meta.settings?.bypassProxy === undefined || force)
        ? { bypassProxy: spec.desired.bypassProxy }
        : {}),
      disabled: "false",
    };
    const saveRes = await fetchJson(
      `${baseUrl}/api/extensions/${encodeURIComponent(meta.id)}/settings`,
      { method: "POST", token, body: payload, timeoutMs: 10000 },
    );
    if (saveRes.ok) {
      transportsConfigured.push(`${spec.label} -> ${payload.url || currentUrl}`);
    } else {
      warnings.push(
        `Failed to configure transport ${meta.id}: ${saveRes.data?.error || `HTTP ${saveRes.status}`}`,
      );
    }
  }

  // Re-fetch extensions after enabling transports so engine transport options list the active transports
  const extRes2 = await fetchJson(`${baseUrl}/api/extensions`, { token, timeoutMs: 10000 });
  const metas2 = extRes2.ok ? collectExtensionMetas(extRes2.data) : metas;

  const googleWired = [];
  for (const meta of metas2) {
    if (meta.type !== "engine") continue;
    if (!/(?:^|-)google(?:-(?:images|videos))?-engine$/i.test(meta.id)) continue;
    const transportField = (meta.settingsSchema || []).find(
      (f) => f?.key === "outgoingTransport",
    );
    const options = Array.isArray(transportField?.options) ? transportField.options : [];
    const flareOpt = options.find((opt) => /flaresolverr/i.test(String(opt)));
    if (!flareOpt) continue;
    const current = String(meta.settings?.outgoingTransport || "").trim();
    if (!current || current === "direct" || current === "default" || force) {
      const saveRes = await fetchJson(
        `${baseUrl}/api/extensions/${encodeURIComponent(meta.id)}/settings`,
        {
          method: "POST",
          token,
          body: { outgoingTransport: String(flareOpt), disabled: "false" },
          timeoutMs: 10000,
        },
      );
      if (saveRes.ok) {
        googleWired.push(`${meta.id} -> ${flareOpt}`);
      }
    }
  }

  // 5. Enable ALL installed non-core engines as active defaults
  const enginesRes = await fetchJson(`${baseUrl}/api/engines`, { timeoutMs: 10000 });
  const liveEngines = Array.isArray(enginesRes.data?.engines) ? enginesRes.data.engines : [];
  const existingDefaultsRes = await fetchJson(`${baseUrl}/api/settings/default-engines`, {
    token,
    timeoutMs: 8000,
  });
  const nextDefaults =
    existingDefaultsRes.ok &&
    existingDefaultsRes.data &&
    typeof existingDefaultsRes.data === "object"
      ? { ...existingDefaultsRes.data }
      : {};

  let enabledEngineCount = 0;
  let webEngineCount = 0;
  for (const eng of liveEngines) {
    if (!eng?.id || eng.id === "degoog-engine") continue;
    enabledEngineCount += 1;
    if (Array.isArray(eng.searchTypes) && eng.searchTypes.includes("web")) {
      webEngineCount += 1;
    }
    if (nextDefaults[eng.id] === undefined || force) {
      nextDefaults[eng.id] = true;
    }
  }

  const defSaveRes = await fetchJson(`${baseUrl}/api/settings/default-engines`, {
    method: "POST",
    token,
    body: nextDefaults,
    timeoutMs: 10000,
  });
  if (!defSaveRes.ok) {
    warnings.push(
      `Failed to save default-engines: ${defSaveRes.data?.error || `HTTP ${defSaveRes.status}`}`,
    );
  }

  // 6. Mark first-run setup wizard complete so UI opens directly to search
  await fetchJson(`${baseUrl}/api/server-settings`, {
    method: "PATCH",
    token,
    body: { wizard: true },
    timeoutMs: 8000,
  }).catch(() => null);

  const summary = {
    ok: true,
    baseUrl,
    solverUrl,
    installedCounts,
    alreadyInstalledCount: skippedAlreadyInstalled.length,
    transportsConfigured,
    googleWired,
    enabledEngineCount,
    webEngineCount,
    warnings,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    log(
      `[OK] Degoog bootstrapped at ${baseUrl}: ${enabledEngineCount} engines active (${webEngineCount} web), ` +
        `${transportsConfigured.length} transports configured (${transportsConfigured.join(", ") || "none"}), ` +
        `newly installed: engines=${installedCounts.engine}, transports=${installedCounts.transport}, ` +
        `autocomplete=${installedCounts.autocomplete}, plugins=${installedCounts.plugin}, shortcuts=${installedCounts.shortcut}`,
    );
    for (const w of warnings) {
      log(`[!] ${w}`);
    }
  }

  return summary;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (a === "--env-file" && argv[i + 1]) opts.envFile = argv[++i];
    else if (a === "--solver-url" && argv[i + 1]) opts.solverUrl = argv[++i];
    else if (a === "--browserless-url" && argv[i + 1]) opts.browserlessUrl = argv[++i];
    else if (a === "--camoufox-url" && argv[i + 1]) opts.camoufoxUrl = argv[++i];
    else if (a === "--force") opts.force = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node bootstrap-degoog.mjs [--url http://127.0.0.1:4444] [--env-file ~/.pi/agent/degoog/.env] [--solver-url http://byparr:8191/v1] [--force] [--quiet] [--json]",
      );
      process.exit(0);
    }
  }
  return opts;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  bootstrapDegoog(parseArgs(process.argv.slice(2))).catch((err) => {
    console.error(`[ERR] ${err?.message || err}`);
    process.exit(1);
  });
}
