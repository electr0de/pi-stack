import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "./repo-profile.ts";

const execFileAsync = promisify(execFile);

export type ImageProvider = "auto" | "agy" | "openrouter" | "gemini" | "recraft" | "pixellab";
export type Model3dProvider = "auto" | "meshy" | "tripo" | "blender";
export type ImagePreset =
  | "general"
  | "logo"
  | "hero_banner"
  | "poster"
  | "ui_illustration"
  | "sprite_2d"
  | "tileset_2d"
  | "texture_pbr"
  | "concept";

export interface CreativeAssetsConfig {
  enabled: boolean;
  imageProvider: ImageProvider;
  agyBinary: string;
  agyModel: string;
  agyEffort: "low" | "medium" | "high";
  agyTimeoutMs: number;
  imageModel: string;
  fallbackImageModel: string;
  model3dProvider: Model3dProvider;
  maxCostPerSessionUsd: number;
  openrouterApiKey?: string;
  geminiApiKey?: string;
  recraftApiKey?: string;
  pixellabApiKey?: string;
  meshyApiKey?: string;
  tripoApiKey?: string;
}

export interface LocalCreativeTools {
  agy: string | null;
  magick: string | null;
  vtracer: string | null;
  potrace: string | null;
  blender: string | null;
  ffmpeg: string | null;
}

export interface ImageInspection {
  valid: boolean;
  format: "png" | "jpeg" | "webp" | "svg" | "unknown";
  bytes: number;
  width?: number;
  height?: number;
  hasAlpha?: boolean;
  error?: string;
}

export interface GlbInspection {
  valid: boolean;
  bytes: number;
  version?: number;
  meshes?: number;
  nodes?: number;
  materials?: number;
  animations?: number;
  error?: string;
}

export interface SpriteGridOptions {
  cols: number;
  rows: number;
  frameWidth?: number;
  frameHeight?: number;
  prefix?: string;
}

export interface GenerateImageRequest {
  prompt: string;
  outputPath: string;
  preset?: ImagePreset;
  aspectRatio?: string;
  provider?: ImageProvider;
  model?: string;
  referenceImagePath?: string;
  transparent?: boolean;
  vectorize?: boolean;
  spriteGrid?: SpriteGridOptions;
}

export interface GenerateImageResult {
  ok: boolean;
  providerUsed?: string;
  modelUsed?: string;
  outputPath?: string;
  svgPath?: string;
  atlasPath?: string;
  inspection?: ImageInspection;
  estimatedCostUsd: number;
  warnings: string[];
  error?: string;
}

export interface Generate3dRequest {
  action: "generate" | "blender_procedural" | "inspect_glb";
  outputPath: string;
  prompt?: string;
  conceptImagePath?: string;
  provider?: Model3dProvider;
  blenderPython?: string;
  renderPreviewPath?: string;
  targetSizeMeters?: number;
  timeoutMs?: number;
}

export interface Generate3dResult {
  ok: boolean;
  providerUsed?: string;
  outputPath?: string;
  previewPath?: string;
  inspection?: GlbInspection;
  estimatedCostUsd: number;
  warnings: string[];
  error?: string;
}

export interface RuntimeDeps {
  fetchFn?: typeof fetch;
  execFileFn?: (
    file: string,
    args: string[],
    opts?: { cwd?: string; timeout?: number; maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

const DEFAULT_CONFIG: CreativeAssetsConfig = {
  enabled: true,
  imageProvider: "auto",
  agyBinary: "",
  agyModel: "",
  agyEffort: "low",
  agyTimeoutMs: 150000,
  imageModel: "google/gemini-2.5-flash-image",
  fallbackImageModel: "black-forest-labs/flux.2-pro",
  model3dProvider: "auto",
  maxCostPerSessionUsd: 1.0,
};

export function getCreativeConfigPath(): string {
  return path.join(getAgentDir(), "creative-assets.json");
}

export function loadCreativeConfig(): CreativeAssetsConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(getCreativeConfigPath(), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_CONFIG };
    const validImgProviders = new Set<ImageProvider>([
      "auto",
      "agy",
      "openrouter",
      "gemini",
      "recraft",
      "pixellab",
    ]);
    const valid3dProviders = new Set<Model3dProvider>(["auto", "meshy", "tripo", "blender"]);
    const validEfforts = new Set(["low", "medium", "high"]);
    const strOr = (v: unknown, fb: string) =>
      typeof v === "string" && v.trim() ? v.trim() : fb;
    const optKey = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const timeoutRaw = Number(raw.agyTimeoutMs);
    const budgetRaw = Number(raw.maxCostPerSessionUsd);
    return {
      enabled: raw.enabled !== false,
      imageProvider: validImgProviders.has(raw.imageProvider) ? raw.imageProvider : "auto",
      agyBinary: typeof raw.agyBinary === "string" ? raw.agyBinary.trim() : "",
      agyModel: typeof raw.agyModel === "string" ? raw.agyModel.trim() : "",
      agyEffort: validEfforts.has(raw.agyEffort) ? raw.agyEffort : "low",
      agyTimeoutMs: Number.isFinite(timeoutRaw) ? Math.min(Math.max(timeoutRaw, 15000), 300000) : 150000,
      imageModel: strOr(raw.imageModel, DEFAULT_CONFIG.imageModel),
      fallbackImageModel: strOr(raw.fallbackImageModel, DEFAULT_CONFIG.fallbackImageModel),
      model3dProvider: valid3dProviders.has(raw.model3dProvider) ? raw.model3dProvider : "auto",
      maxCostPerSessionUsd: Number.isFinite(budgetRaw) && budgetRaw >= 0 ? Math.min(budgetRaw, 25) : 1.0,
      ...(optKey(raw.openrouterApiKey) ? { openrouterApiKey: optKey(raw.openrouterApiKey) } : {}),
      ...(optKey(raw.geminiApiKey) ? { geminiApiKey: optKey(raw.geminiApiKey) } : {}),
      ...(optKey(raw.recraftApiKey) ? { recraftApiKey: optKey(raw.recraftApiKey) } : {}),
      ...(optKey(raw.pixellabApiKey) ? { pixellabApiKey: optKey(raw.pixellabApiKey) } : {}),
      ...(optKey(raw.meshyApiKey) ? { meshyApiKey: optKey(raw.meshyApiKey) } : {}),
      ...(optKey(raw.tripoApiKey) ? { tripoApiKey: optKey(raw.tripoApiKey) } : {}),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveCreativeConfig(cfg: CreativeAssetsConfig): void {
  const target = getCreativeConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
}

export function resolveCreativeEnabled(cfg?: CreativeAssetsConfig): boolean {
  const env = String(process.env.PI_CREATIVE_ASSETS_DISABLED || "").trim();
  if (env === "1" || env.toLowerCase() === "true") return false;
  return (cfg ?? loadCreativeConfig()).enabled;
}

function findExecutable(names: readonly string[], extraPaths: readonly string[] = []): string | null {
  for (const p of extraPaths) {
    if (!p) continue;
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function detectLocalCreativeTools(cfg?: CreativeAssetsConfig): LocalCreativeTools {
  const c = cfg ?? loadCreativeConfig();
  return {
    agy: findExecutable(
      ["agy"],
      [c.agyBinary, path.join(os.homedir(), ".gemini", "bin", "agy"), "/usr/local/bin/agy"],
    ),
    magick: findExecutable(["magick", "convert"]),
    vtracer: findExecutable(["vtracer"], [path.join(os.homedir(), ".cargo", "bin", "vtracer"), path.join(os.homedir(), ".local", "bin", "vtracer")]),
    potrace: findExecutable(["potrace"]),
    blender: findExecutable(["blender"]),
    ffmpeg: findExecutable(["ffmpeg"]),
  };
}

export function resolveOpenRouterKey(cfg: CreativeAssetsConfig): string | undefined {
  if (process.env.OPENROUTER_API_KEY?.trim()) return process.env.OPENROUTER_API_KEY.trim();
  if (cfg.openrouterApiKey?.trim()) return cfg.openrouterApiKey.trim();
  const agentDir = getAgentDir();
  for (const candidate of [path.join(agentDir, "auth.json"), path.join(agentDir, "workflow-gate.json")]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (candidate.endsWith("auth.json")) {
        const entry = parsed?.openrouter;
        const k = typeof entry === "string" ? entry : entry?.key || entry?.apiKey || entry?.access;
        if (typeof k === "string" && k.trim()) return k.trim();
      } else if (typeof parsed?.openrouterApiKey === "string" && parsed.openrouterApiKey.trim()) {
        return parsed.openrouterApiKey.trim();
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export function describeActiveImageProvider(cfg?: CreativeAssetsConfig): {
  provider: string;
  label: string;
  shortPill: string;
} {
  const c = cfg ?? loadCreativeConfig();
  const tools = detectLocalCreativeTools(c);
  const hasOr = Boolean(resolveOpenRouterKey(c));
  const mode = c.imageProvider || "auto";

  if (mode === "agy" || (mode === "auto" && tools.agy)) {
    const fb = mode === "auto" && hasOr ? ` · fallback: openrouter (${c.imageModel})` : "";
    return {
      provider: "agy",
      label: `agy CLI (Nano Banana, $0${fb})`,
      shortPill: "art: agy",
    };
  }
  if ((mode === "openrouter" || mode === "auto") && hasOr) {
    return {
      provider: "openrouter",
      label: `openrouter (${c.imageModel}, paid)`,
      shortPill: "art: openrouter",
    };
  }
  if (mode !== "auto") {
    return {
      provider: mode,
      label: `${mode} (configure key in creative-assets.json)`,
      shortPill: `art: ${mode}`,
    };
  }
  return {
    provider: "none",
    label: "none configured (install/login agy CLI or add OpenRouter key)",
    shortPill: "art: unconfigured",
  };
}

export function resolveSafeAssetOutputPath(rawPath: string, cwd: string): { ok: true; absPath: string; relPath: string } | { ok: false; error: string } {
  const cleaned = String(rawPath || "").trim();
  if (!cleaned) return { ok: false, error: "outputPath is required" };
  if (cleaned.includes("\0")) return { ok: false, error: "invalid outputPath" };
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(root, cleaned);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, error: `outputPath must stay inside the workspace (${root})` };
  }
  return { ok: true, absPath: abs, relPath: rel.replaceAll("\\", "/") };
}

export function inspectImageBuffer(buf: Buffer): ImageInspection {
  if (!buf || buf.length < 16) {
    return { valid: false, format: "unknown", bytes: buf?.length || 0, error: "image buffer is empty or truncated" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.length >= 26
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25];
    const hasAlpha = colorType === 4 || colorType === 6;
    if (width === 0 || height === 0) {
      return { valid: false, format: "png", bytes: buf.length, error: "PNG has 0 dimension" };
    }
    return { valid: true, format: "png", bytes: buf.length, width, height, hasAlpha };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    let width: number | undefined;
    let height: number | undefined;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(offset + 2);
      if (len < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        height = buf.readUInt16BE(offset + 5);
        width = buf.readUInt16BE(offset + 7);
        break;
      }
      offset += 2 + len;
    }
    return { valid: true, format: "jpeg", bytes: buf.length, width, height, hasAlpha: false };
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { valid: true, format: "webp", bytes: buf.length };
  }
  // SVG text (allow optional <?xml ...?>, <!DOCTYPE ...>, and XML comments before <svg>)
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString("utf8").trimStart();
  if (/^(?:(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->)\s*)*<svg[\s>]/i.test(head)) {
    return { valid: true, format: "svg", bytes: buf.length, hasAlpha: true };
  }
  return { valid: false, format: "unknown", bytes: buf.length, error: "unrecognized image magic bytes" };
}

export function inspectGlbBuffer(buf: Buffer): GlbInspection {
  if (!buf || buf.length < 20) {
    return { valid: false, bytes: buf?.length || 0, error: "GLB buffer too small" };
  }
  const magic = buf.subarray(0, 4).toString("ascii");
  if (magic !== "glTF") {
    return { valid: false, bytes: buf.length, error: `invalid GLB magic '${magic}' (expected 'glTF')` };
  }
  const version = buf.readUInt32LE(4);
  const declaredLen = buf.readUInt32LE(8);
  if (version !== 2 || declaredLen > buf.length + 4) {
    return { valid: false, bytes: buf.length, version, error: `invalid GLB header (version=${version}, declared=${declaredLen})` };
  }
  const chunkLen = buf.readUInt32LE(12);
  const chunkType = buf.readUInt32LE(16);
  if (chunkType === 0x4e4f534a && 20 + chunkLen <= buf.length) {
    try {
      const json = JSON.parse(buf.subarray(20, 20 + chunkLen).toString("utf8"));
      return {
        valid: true,
        bytes: buf.length,
        version,
        meshes: Array.isArray(json.meshes) ? json.meshes.length : 0,
        nodes: Array.isArray(json.nodes) ? json.nodes.length : 0,
        materials: Array.isArray(json.materials) ? json.materials.length : 0,
        animations: Array.isArray(json.animations) ? json.animations.length : 0,
      };
    } catch {
      return { valid: false, bytes: buf.length, version, error: "corrupt GLB JSON chunk" };
    }
  }
  return { valid: true, bytes: buf.length, version };
}

export function buildFramedImagePrompt(req: GenerateImageRequest): string {
  const parts: string[] = [String(req.prompt || "").trim()];
  const preset = req.preset || "general";
  if (preset === "logo") {
    parts.push("Style: flat, minimalist, high-contrast vector-ready brand mark with crisp clean edges, centered with generous padding.");
    if (req.transparent || req.vectorize) {
      parts.push("Place on a pure solid #FFFFFF white background with zero drop shadows, gradients, or background texture.");
    }
  } else if (preset === "hero_banner") {
    parts.push("Style: clean editorial website hero artwork with balanced negative space for headline readability, sharp composition.");
  } else if (preset === "poster") {
    parts.push("Style: high-impact promotional poster layout with crisp typography, strong hierarchy, and clean margins.");
  } else if (preset === "ui_illustration") {
    parts.push("Style: cohesive modern UI spot illustration with clean lines and restrained palette.");
  } else if (preset === "sprite_2d") {
    parts.push("Style: crisp 2D game sprite art with clear silhouette and consistent lighting.");
    if (req.transparent) {
      parts.push("Place on a pure solid uniform background (#FF00FF or #FFFFFF) with zero cast shadows for clean alpha cutout.");
    }
    if (req.spriteGrid) {
      parts.push(`Arrange cleanly in an evenly spaced ${req.spriteGrid.cols} columns by ${req.spriteGrid.rows} rows sprite sheet grid with uniform cell size and no overlapping frames.`);
    }
  } else if (preset === "tileset_2d") {
    parts.push("Style: top-down / orthographic seamless 2D game tileset on an even grid with consistent perspective and edges.");
  } else if (preset === "texture_pbr") {
    parts.push("Style: seamless tileable flat orthographic surface texture with even lighting and zero perspective distortion.");
  } else if (preset === "concept") {
    parts.push("Style: clean concept art sheet on neutral background showing clear silhouette and material readability.");
  }
  if (req.aspectRatio) {
    parts.push(`Aspect ratio: ${req.aspectRatio}.`);
  }
  return parts.join("\n");
}

function findNewestImageFile(dir: string): string | null {
  let best: { file: string; mtimeMs: number } | null = null;
  const walk = (d: string, depth: number) => {
    if (depth > 3) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && /\.(?:png|webp|jpe?g|svg)$/i.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (st.size >= 16 && (!best || st.mtimeMs > best.mtimeMs)) {
            best = { file: full, mtimeMs: st.mtimeMs };
          }
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir, 0);
  return best ? (best as { file: string }).file : null;
}

function extractImageFromAgyJson(stdout: string, tempDir: string): string | null {
  // Check explicit output.png in tempDir first
  const direct = path.join(tempDir, "output.png");
  if (fs.existsSync(direct) && fs.statSync(direct).size >= 16) return direct;
  // Scan any image path mentioned in JSON/text stdout (restricted to tempDir or /tmp or .gemini/antigravity/brain!)
  const matches = stdout.match(/(?:\/[^\s"'`<>|]+\.(?:png|webp|jpe?g))/gi) || [];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const p = matches[i];
    if (
      (p.startsWith(tempDir) || p.startsWith(os.tmpdir()) || p.includes("/.gemini/antigravity/brain/")) &&
      fs.existsSync(p)
    ) {
      try {
        if (fs.statSync(p).size >= 16) return p;
      } catch {
        // continue
      }
    }
  }
  return findNewestImageFile(tempDir);
}

async function runAgyImageGen(
  agyBin: string,
  framedPrompt: string,
  cfg: CreativeAssetsConfig,
  refImageAbs: string | undefined,
  deps: RuntimeDeps,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string; unauthenticated?: boolean }> {
  const execFn = deps.execFileFn || execFileAsync;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-img-"));
  const targetInTemp = path.join(tempDir, "output.png");
  try {
    const timeoutSec = Math.max(20, Math.round(cfg.agyTimeoutMs / 1000));
    const agyPrompt = [
      "Use your built-in image-generator tool/subagent (Nano Banana) to generate ONE image for the brief below.",
      `Save or copy the final generated PNG image to exactly: ${targetInTemp}`,
      refImageAbs ? `Use this reference image for style/subject consistency: ${refImageAbs}` : "",
      "Do not modify any other files. Reply with ONLY the final saved file path.",
      "",
      "BRIEF:",
      framedPrompt,
    ]
      .filter(Boolean)
      .join("\n");

    const args = [
      "-p",
      agyPrompt,
      "--mode",
      "accept-edits",
      "--disable-slash-commands",
      "--effort",
      cfg.agyEffort || "low",
      "--print-timeout",
      `${timeoutSec}s`,
      "--output-format",
      "json",
    ];
    if (cfg.agyModel) {
      args.push("--model", cfg.agyModel);
    }
    if (refImageAbs) {
      args.push("--add-dir", path.dirname(refImageAbs));
    }

    const { stdout, stderr } = await execFn(agyBin, args, {
      cwd: tempDir,
      timeout: cfg.agyTimeoutMs + 10000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const combined = `${stdout || ""}\n${stderr || ""}`;
    if (/please\s+sign\s+in|not\s+authenticated|login\s+required/i.test(combined)) {
      return {
        ok: false,
        unauthenticated: true,
        error: `agy CLI is not signed in. Run \`${agyBin} login\` once in your terminal.`,
      };
    }

    const found = extractImageFromAgyJson(combined, tempDir);
    if (!found) {
      return { ok: false, error: "agy CLI completed without producing an image file." };
    }
    const buf = fs.readFileSync(found);
    const insp = inspectImageBuffer(buf);
    if (!insp.valid) {
      return { ok: false, error: `agy output image failed validation: ${insp.error}` };
    }
    return { ok: true, buffer: buf };
  } catch (err: any) {
    const combined = `${err?.stdout || ""}\n${err?.stderr || ""}\n${err?.message || ""}`;
    const unauth = /please\s+sign\s+in|not\s+authenticated|login\s+required/i.test(combined);
    return {
      ok: false,
      unauthenticated: unauth,
      error: unauth
        ? `agy CLI is not signed in. Run \`${agyBin} login\` once in your terminal.`
        : `agy CLI failed: ${String(err?.message || err).slice(0, 220)}`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function decodeDataUri(uri: string): Buffer | null {
  const m = String(uri || "").match(/^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  try {
    return Buffer.from(m[1].replace(/\s+/g, ""), "base64");
  } catch {
    return null;
  }
}

async function runOpenRouterImageGen(
  apiKey: string,
  model: string,
  framedPrompt: string,
  aspectRatio: string | undefined,
  refImageAbs: string | undefined,
  deps: RuntimeDeps,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
  const fetchFn = deps.fetchFn || fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "X-Title": "pi-stack-creative",
  };

  const isChatModalityModel = /\bgemini\b|nano-?banana/i.test(model);
  if (isChatModalityModel) {
    const content: any[] = [{ type: "text", text: framedPrompt }];
    if (refImageAbs && fs.existsSync(refImageAbs)) {
      const refBuf = fs.readFileSync(refImageAbs);
      const ext = path.extname(refImageAbs).toLowerCase() === ".jpg" ? "jpeg" : "png";
      content.push({
        type: "image_url",
        image_url: { url: `data:image/${ext};base64,${refBuf.toString("base64")}` },
      });
    }
    const res = await fetchFn("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        modalities: ["image", "text"],
        ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
        messages: [{ role: "user", content }],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) {
      return { ok: false, error: `OpenRouter chat image HTTP ${res.status}` };
    }
    const payload = (await res.json()) as any;
    const msg = payload?.choices?.[0]?.message;
    // OpenRouter returns images in message.images[] or inline content parts
    const candidates: string[] = [];
    if (Array.isArray(msg?.images)) {
      for (const img of msg.images) {
        if (typeof img?.image_url?.url === "string") candidates.push(img.image_url.url);
        else if (typeof img?.url === "string") candidates.push(img.url);
      }
    }
    if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (typeof part?.image_url?.url === "string") candidates.push(part.image_url.url);
      }
    }
    for (const c of candidates) {
      const decoded = decodeDataUri(c);
      if (decoded) return { ok: true, buffer: decoded };
      if (/^https?:\/\//i.test(c)) {
        const dl = await fetchFn(c, { signal: AbortSignal.timeout(30000) });
        if (dl.ok) return { ok: true, buffer: Buffer.from(await dl.arrayBuffer()) };
      }
    }
    return { ok: false, error: "OpenRouter chat response contained no image data" };
  }

  // Dedicated OpenRouter Images API (/api/v1/images)
  const res = await fetchFn("https://openrouter.ai/api/v1/images", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      prompt: framedPrompt,
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    return { ok: false, error: `OpenRouter /api/v1/images HTTP ${res.status}` };
  }
  const payload = (await res.json()) as any;
  const item = Array.isArray(payload?.data) ? payload.data[0] : undefined;
  if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
    return { ok: true, buffer: Buffer.from(item.b64_json, "base64") };
  }
  if (typeof item?.url === "string" && /^https?:\/\//i.test(item.url)) {
    const dl = await fetchFn(item.url, { signal: AbortSignal.timeout(30000) });
    if (dl.ok) return { ok: true, buffer: Buffer.from(await dl.arrayBuffer()) };
  }
  return { ok: false, error: "OpenRouter /api/v1/images returned neither b64_json nor downloadable url" };
}

export async function postProcessTransparentCutout(
  pngPath: string,
  tools: LocalCreativeTools,
  deps: RuntimeDeps = {},
): Promise<{ applied: boolean; warning?: string }> {
  if (!tools.magick) {
    return { applied: false, warning: "ImageMagick (`magick`) not installed — skipped alpha background cutout." };
  }
  const execFn = deps.execFileFn || execFileAsync;
  const tmpOut = `${pngPath}.alpha.png`;
  try {
    await execFn(
      tools.magick,
      [pngPath, "-alpha", "set", "-fuzz", "12%", "-fill", "none", "-draw", "color 0,0 floodfill", tmpOut],
      { timeout: 20000 },
    );
    const outBuf = fs.readFileSync(tmpOut);
    if (inspectImageBuffer(outBuf).valid) {
      fs.renameSync(tmpOut, pngPath);
      return { applied: true };
    }
    return { applied: false, warning: "Alpha cutout produced invalid PNG; kept original." };
  } catch (err: any) {
    return { applied: false, warning: `Alpha cutout skipped: ${String(err?.message || err).slice(0, 120)}` };
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // ignore
    }
  }
}

export async function vectorizeRasterToSvg(
  inputRasterPath: string,
  svgOutPath: string,
  tools: LocalCreativeTools,
  deps: RuntimeDeps = {},
): Promise<{ ok: boolean; engine?: string; error?: string }> {
  const execFn = deps.execFileFn || execFileAsync;
  // 1. Prefer vtracer (multi-color SVG!) when available
  if (tools.vtracer) {
    try {
      await execFn(
        tools.vtracer,
        ["--input", inputRasterPath, "--output", svgOutPath, "--colormode", "color", "--hierarchical", "stacked"],
        { timeout: 30000 },
      );
      if (fs.existsSync(svgOutPath) && inspectImageBuffer(fs.readFileSync(svgOutPath)).format === "svg") {
        return { ok: true, engine: "vtracer" };
      }
    } catch {
      // fall through to potrace
    }
  }

  // 2. Fallback: ImageMagick -> PBM -> Potrace (already installed on Linux — crisp monochrome SVG!)
  if (tools.magick && tools.potrace) {
    const tmpPbm = `${svgOutPath}.${process.pid}.pbm`;
    try {
      await execFn(tools.magick, [inputRasterPath, "-flatten", "-threshold", "55%", tmpPbm], { timeout: 20000 });
      await execFn(tools.potrace, [tmpPbm, "-s", "-o", svgOutPath], { timeout: 20000 });
      if (fs.existsSync(svgOutPath) && inspectImageBuffer(fs.readFileSync(svgOutPath)).format === "svg") {
        return { ok: true, engine: "potrace" };
      }
    } catch (err: any) {
      return { ok: false, error: `potrace SVG trace failed: ${String(err?.message || err).slice(0, 140)}` };
    } finally {
      try {
        if (fs.existsSync(tmpPbm)) fs.unlinkSync(tmpPbm);
      } catch {
        // ignore
      }
    }
  }

  return { ok: false, error: "Neither vtracer nor magick+potrace found for PNG->SVG tracing." };
}

export function writeSpriteAtlasJson(
  imageAbsPath: string,
  imageRelPath: string,
  inspection: ImageInspection,
  grid: SpriteGridOptions,
): string {
  const cols = Math.max(1, Math.floor(grid.cols));
  const rows = Math.max(1, Math.floor(grid.rows));
  const totalW = inspection.width || cols * (grid.frameWidth || 64);
  const totalH = inspection.height || rows * (grid.frameHeight || 64);
  const fw = grid.frameWidth || Math.floor(totalW / cols);
  const fh = grid.frameHeight || Math.floor(totalH / rows);
  const prefix = grid.prefix || path.basename(imageRelPath, path.extname(imageRelPath));

  const frames: Record<string, { frame: { x: number; y: number; w: number; h: number } }> = {};
  let idx = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      frames[`${prefix}_${idx}`] = {
        frame: { x: c * fw, y: r * fh, w: fw, h: fh },
      };
      idx += 1;
    }
  }
  const atlasPath = imageAbsPath.replace(/\.[^.]+$/, ".atlas.json");
  fs.writeFileSync(
    atlasPath,
    JSON.stringify(
      {
        frames,
        meta: {
          image: path.basename(imageRelPath),
          size: { w: totalW, h: totalH },
          grid: { cols, rows, frameWidth: fw, frameHeight: fh },
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return atlasPath;
}

export async function generateImageAsset(
  req: GenerateImageRequest,
  cwd: string,
  cfg: CreativeAssetsConfig,
  deps: RuntimeDeps = {},
): Promise<GenerateImageResult> {
  const warnings: string[] = [];
  const safePath = resolveSafeAssetOutputPath(req.outputPath, cwd);
  if (!safePath.ok) {
    return { ok: false, estimatedCostUsd: 0, warnings, error: safePath.error };
  }

  let refAbs: string | undefined;
  if (req.referenceImagePath) {
    const safeRef = resolveSafeAssetOutputPath(req.referenceImagePath, cwd);
    if (!safeRef.ok || !fs.existsSync(safeRef.absPath)) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: `referenceImagePath not found inside workspace: ${req.referenceImagePath}` };
    }
    refAbs = safeRef.absPath;
  }

  const tools = detectLocalCreativeTools(cfg);
  const framedPrompt = buildFramedImagePrompt(req);
  const requestedProvider = req.provider || cfg.imageProvider || "auto";

  let rawBuffer: Buffer | null = null;
  let providerUsed = "";
  let modelUsed = "";
  let estimatedCostUsd = 0;
  const errors: string[] = [];

  // 1. Primary: Official Antigravity CLI (`agy`) — $0 extra spend via existing Antigravity subscription!
  if ((requestedProvider === "auto" || requestedProvider === "agy") && tools.agy) {
    const agyRes = await runAgyImageGen(tools.agy, framedPrompt, cfg, refAbs, deps);
    if (agyRes.ok) {
      rawBuffer = agyRes.buffer;
      providerUsed = "agy";
      modelUsed = cfg.agyModel || "antigravity/nano-banana";
      estimatedCostUsd = 0;
    } else {
      errors.push(agyRes.error);
      if (requestedProvider === "agy") {
        return { ok: false, estimatedCostUsd: 0, warnings, error: agyRes.error };
      }
      warnings.push(`agy fallback triggered: ${agyRes.error}`);
    }
  } else if (requestedProvider === "agy" && !tools.agy) {
    return {
      ok: false,
      estimatedCostUsd: 0,
      warnings,
      error: "agy CLI not found in PATH or ~/.gemini/bin/agy. Install agy or switch imageProvider to 'openrouter'.",
    };
  }

  // 2. Fallback / Explicit OpenRouter Unified Image API
  if (!rawBuffer && (requestedProvider === "auto" || requestedProvider === "openrouter")) {
    const orKey = resolveOpenRouterKey(cfg);
    if (orKey) {
      const models = [req.model || cfg.imageModel, cfg.fallbackImageModel].filter(Boolean);
      for (const m of [...new Set(models)]) {
        const orRes = await runOpenRouterImageGen(orKey, m, framedPrompt, req.aspectRatio, refAbs, deps);
        if (orRes.ok) {
          rawBuffer = orRes.buffer;
          providerUsed = "openrouter";
          modelUsed = m;
          estimatedCostUsd = 0.03;
          break;
        }
        errors.push(`${m}: ${orRes.error}`);
      }
    } else {
      errors.push("No OpenRouter API key found (auth.json / OPENROUTER_API_KEY / creative-assets.json).");
    }
  }

  if (!rawBuffer) {
    return {
      ok: false,
      estimatedCostUsd: 0,
      warnings,
      error: `Image generation failed across configured providers: ${errors.join(" | ") || "no provider available"}`,
    };
  }

  const inspection = inspectImageBuffer(rawBuffer);
  if (!inspection.valid) {
    return { ok: false, estimatedCostUsd, warnings, error: `Generated image invalid: ${inspection.error}` };
  }

  // Save raster output (if user requested .svg + vectorize, stage raster to .png then trace to .svg!)
  const wantsSvgTarget = safePath.absPath.toLowerCase().endsWith(".svg");
  const rasterTargetAbs = wantsSvgTarget && inspection.format !== "svg"
    ? safePath.absPath.replace(/\.svg$/i, ".png")
    : safePath.absPath;

  fs.mkdirSync(path.dirname(rasterTargetAbs), { recursive: true });
  fs.writeFileSync(rasterTargetAbs, rawBuffer);

  if (req.transparent && inspection.format === "png" && !inspection.hasAlpha) {
    const cut = await postProcessTransparentCutout(rasterTargetAbs, tools, deps);
    if (cut.warning) warnings.push(cut.warning);
  }

  let svgPath: string | undefined;
  if ((req.vectorize || wantsSvgTarget) && inspection.format !== "svg") {
    const targetSvg = wantsSvgTarget ? safePath.absPath : rasterTargetAbs.replace(/\.[^.]+$/, ".svg");
    const vec = await vectorizeRasterToSvg(rasterTargetAbs, targetSvg, tools, deps);
    if (vec.ok) {
      svgPath = path.relative(cwd, targetSvg).replaceAll("\\", "/");
      warnings.push(`Vectorized to SVG via ${vec.engine}: ${svgPath}`);
    } else if (vec.error) {
      warnings.push(vec.error);
    }
  }

  const finalInsp = inspectImageBuffer(fs.readFileSync(rasterTargetAbs));
  let atlasPath: string | undefined;
  if (req.spriteGrid && req.spriteGrid.cols >= 1 && req.spriteGrid.rows >= 1) {
    const atlasAbs = writeSpriteAtlasJson(
      rasterTargetAbs,
      path.relative(cwd, rasterTargetAbs).replaceAll("\\", "/"),
      finalInsp,
      req.spriteGrid,
    );
    atlasPath = path.relative(cwd, atlasAbs).replaceAll("\\", "/");
  }

  return {
    ok: true,
    providerUsed,
    modelUsed,
    outputPath: path.relative(cwd, wantsSvgTarget && svgPath ? safePath.absPath : rasterTargetAbs).replaceAll("\\", "/"),
    svgPath,
    atlasPath,
    inspection: finalInsp,
    estimatedCostUsd,
    warnings,
  };
}

export async function generate3dAsset(
  req: Generate3dRequest,
  cwd: string,
  cfg: CreativeAssetsConfig,
  deps: RuntimeDeps = {},
): Promise<Generate3dResult> {
  const warnings: string[] = [];
  const safePath = resolveSafeAssetOutputPath(req.outputPath, cwd);
  if (!safePath.ok) {
    return { ok: false, estimatedCostUsd: 0, warnings, error: safePath.error };
  }
  const tools = detectLocalCreativeTools(cfg);
  const execFn = deps.execFileFn || execFileAsync;

  // 1. Inspect an existing GLB cleanly (pure Node header check + optional CPU Blender preview)
  if (req.action === "inspect_glb") {
    if (!fs.existsSync(safePath.absPath)) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: `GLB file not found: ${safePath.relPath}` };
    }
    const insp = inspectGlbBuffer(fs.readFileSync(safePath.absPath));
    if (!insp.valid) {
      return { ok: false, estimatedCostUsd: 0, warnings, inspection: insp, error: insp.error };
    }
    return {
      ok: true,
      providerUsed: "glb-inspector",
      outputPath: safePath.relPath,
      inspection: insp,
      estimatedCostUsd: 0,
      warnings,
    };
  }

  // 2. Zero-Key CPU Headless Blender Procedural 3D (.glb + optional PNG preview!)
  if (req.action === "blender_procedural" || (req.provider === "blender" && req.blenderPython)) {
    if (!tools.blender) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: "Blender (`blender`) is not installed in PATH." };
    }
    if (!req.blenderPython?.trim()) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: "blenderPython script body is required for action='blender_procedural'." };
    }
    let previewAbs: string | undefined;
    if (req.renderPreviewPath) {
      const safePrev = resolveSafeAssetOutputPath(req.renderPreviewPath, cwd);
      if (!safePrev.ok) return { ok: false, estimatedCostUsd: 0, warnings, error: safePrev.error };
      previewAbs = safePrev.absPath;
      fs.mkdirSync(path.dirname(previewAbs), { recursive: true });
    }
    fs.mkdirSync(path.dirname(safePath.absPath), { recursive: true });

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-blender-3d-"));
    const scriptPath = path.join(tempDir, "build_asset.py");
    try {
      const wrapper = [
        "import bpy, os",
        "bpy.ops.wm.read_factory_settings(use_empty=True)",
        `OUTPUT_GLB = ${JSON.stringify(safePath.absPath)}`,
        `PREVIEW_PNG = ${JSON.stringify(previewAbs || "")}`,
        "",
        req.blenderPython,
        "",
        "if not os.path.exists(OUTPUT_GLB):",
        "    bpy.ops.export_scene.gltf(filepath=OUTPUT_GLB, export_format='GLB')",
      ].join("\n");
      fs.writeFileSync(scriptPath, wrapper, "utf8");
      await execFn(tools.blender, ["--background", "--factory-startup", "--python", scriptPath], {
        cwd: tempDir,
        timeout: Math.min(Math.max(req.timeoutMs || 90000, 15000), 180000),
        maxBuffer: 4 * 1024 * 1024,
      });
      if (!fs.existsSync(safePath.absPath)) {
        return { ok: false, estimatedCostUsd: 0, warnings, error: "Blender script ran but did not produce the .glb file." };
      }
      const insp = inspectGlbBuffer(fs.readFileSync(safePath.absPath));
      if (!insp.valid) {
        return { ok: false, estimatedCostUsd: 0, warnings, inspection: insp, error: `Invalid .glb output: ${insp.error}` };
      }
      return {
        ok: true,
        providerUsed: "blender-cpu",
        outputPath: safePath.relPath,
        ...(previewAbs && fs.existsSync(previewAbs)
          ? { previewPath: path.relative(cwd, previewAbs).replaceAll("\\", "/") }
          : {}),
        inspection: insp,
        estimatedCostUsd: 0,
        warnings,
      };
    } catch (err: any) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: `Blender CPU build failed: ${String(err?.message || err).slice(0, 240)}` };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  // 3. Cloud Text/Image-to-3D (Meshy / Tripo REST APIs)
  const fetchFn = deps.fetchFn || fetch;
  const meshyKey = process.env.MESHY_API_KEY?.trim() || cfg.meshyApiKey?.trim();
  const tripoKey = process.env.TRIPO_API_KEY?.trim() || cfg.tripoApiKey?.trim();
  const want = req.provider || cfg.model3dProvider || "auto";

  if ((want === "auto" || want === "meshy") && meshyKey) {
    const isImg23d = Boolean(req.conceptImagePath);
    let imgDataUri: string | undefined;
    if (req.conceptImagePath) {
      const safeImg = resolveSafeAssetOutputPath(req.conceptImagePath, cwd);
      if (!safeImg.ok || !fs.existsSync(safeImg.absPath)) {
        return { ok: false, estimatedCostUsd: 0, warnings, error: `conceptImagePath not found: ${req.conceptImagePath}` };
      }
      const ext = path.extname(safeImg.absPath).toLowerCase() === ".jpg" ? "jpeg" : "png";
      imgDataUri = `data:image/${ext};base64,${fs.readFileSync(safeImg.absPath).toString("base64")}`;
    }
    const headers = { Authorization: `Bearer ${meshyKey}`, "Content-Type": "application/json" };
    const createUrl = isImg23d
      ? "https://api.meshy.ai/openapi/v1/image-to-3d"
      : "https://api.meshy.ai/openapi/v2/text-to-3d";
    const createBody = isImg23d
      ? { image_url: imgDataUri, should_texture: true }
      : { mode: "preview", prompt: String(req.prompt || "").trim(), art_style: "realistic" };
    const createRes = await fetchFn(createUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(createBody),
      signal: AbortSignal.timeout(30000),
    });
    if (!createRes.ok) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: `Meshy create HTTP ${createRes.status}` };
    }
    const created = (await createRes.json()) as any;
    const taskId = String(created?.result || "").trim();
    if (!taskId) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: "Meshy did not return a task id" };
    }
    const deadline = Date.now() + Math.min(Math.max(req.timeoutMs || 180000, 15000), 300000);
    let glbUrl = "";
    while (Date.now() < deadline) {
      const pollRes = await fetchFn(`${createUrl}/${taskId}`, { headers, signal: AbortSignal.timeout(15000) });
      if (!pollRes.ok) break;
      const statusObj = (await pollRes.json()) as any;
      if (statusObj?.status === "SUCCEEDED" && statusObj?.model_urls?.glb) {
        glbUrl = String(statusObj.model_urls.glb);
        break;
      }
      if (statusObj?.status === "FAILED" || statusObj?.status === "CANCELED") {
        return { ok: false, estimatedCostUsd: 0, warnings, error: `Meshy task ${statusObj.status}` };
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (!glbUrl) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: "Meshy 3D generation timed out before producing a GLB URL." };
    }
    const dl = await fetchFn(glbUrl, { signal: AbortSignal.timeout(45000) });
    if (!dl.ok) return { ok: false, estimatedCostUsd: 0, warnings, error: `Failed downloading Meshy GLB: HTTP ${dl.status}` };
    const glbBuf = Buffer.from(await dl.arrayBuffer());
    const insp = inspectGlbBuffer(glbBuf);
    if (!insp.valid) return { ok: false, estimatedCostUsd: 0.15, warnings, inspection: insp, error: insp.error };
    fs.mkdirSync(path.dirname(safePath.absPath), { recursive: true });
    fs.writeFileSync(safePath.absPath, glbBuf);
    return { ok: true, providerUsed: "meshy", outputPath: safePath.relPath, inspection: insp, estimatedCostUsd: 0.15, warnings };
  }

  if ((want === "auto" || want === "tripo") && tripoKey) {
    const headers = { Authorization: `Bearer ${tripoKey}`, "Content-Type": "application/json" };
    const createRes = await fetchFn("https://api.tripo3d.ai/v2/openapi/task", {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "text_to_model", prompt: String(req.prompt || "").trim() }),
      signal: AbortSignal.timeout(30000),
    });
    if (!createRes.ok) {
      return { ok: false, estimatedCostUsd: 0, warnings, error: `Tripo create HTTP ${createRes.status}` };
    }
    const created = (await createRes.json()) as any;
    const taskId = String(created?.data?.task_id || "").trim();
    if (!taskId) return { ok: false, estimatedCostUsd: 0, warnings, error: "Tripo did not return task_id" };
    const deadline = Date.now() + Math.min(Math.max(req.timeoutMs || 180000, 15000), 300000);
    let glbUrl = "";
    while (Date.now() < deadline) {
      const pollRes = await fetchFn(`https://api.tripo3d.ai/v2/openapi/task/${taskId}`, { headers, signal: AbortSignal.timeout(15000) });
      if (!pollRes.ok) break;
      const st = (await pollRes.json()) as any;
      if (st?.data?.status === "success") {
        glbUrl = String(st?.data?.output?.model || st?.data?.output?.pbr_model || "");
        break;
      }
      if (st?.data?.status === "failed" || st?.data?.status === "cancelled") {
        return { ok: false, estimatedCostUsd: 0, warnings, error: `Tripo task ${st.data.status}` };
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (!glbUrl) return { ok: false, estimatedCostUsd: 0, warnings, error: "Tripo 3D generation timed out." };
    const dl = await fetchFn(glbUrl, { signal: AbortSignal.timeout(45000) });
    if (!dl.ok) return { ok: false, estimatedCostUsd: 0, warnings, error: `Failed downloading Tripo GLB: HTTP ${dl.status}` };
    const glbBuf = Buffer.from(await dl.arrayBuffer());
    const insp = inspectGlbBuffer(glbBuf);
    if (!insp.valid) return { ok: false, estimatedCostUsd: 0.15, warnings, inspection: insp, error: insp.error };
    fs.mkdirSync(path.dirname(safePath.absPath), { recursive: true });
    fs.writeFileSync(safePath.absPath, glbBuf);
    return { ok: true, providerUsed: "tripo", outputPath: safePath.relPath, inspection: insp, estimatedCostUsd: 0.15, warnings };
  }

  return {
    ok: false,
    estimatedCostUsd: 0,
    warnings,
    error: tools.blender
      ? "No Meshy/Tripo API key configured for cloud text-to-3D. Either call generate_3d_asset({ action: 'blender_procedural', blenderPython: '...' }) using your installed CPU Blender ($0), or add meshyApiKey / tripoApiKey in ~/.pi/agent/creative-assets.json."
      : "No 3D backend configured. Install Blender or add meshyApiKey / tripoApiKey in ~/.pi/agent/creative-assets.json.",
  };
}
