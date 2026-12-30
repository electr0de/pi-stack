import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type HashlineOpKind = "replace" | "insert_after" | "insert_before" | "delete";

export interface HashlineEditOp {
  op?: HashlineOpKind;
  anchor: string;
  endAnchor?: string;
  newText?: string;
}

export interface LegacyReplaceOp {
  oldText: string;
  newText: string;
}

export interface ParsedAnchor {
  line: number;
  hash: string;
  raw: string;
}

export interface FileSnapshot {
  sha256: string;
  lineCount: number;
  capturedAt: number;
}

export interface HashlineConfig {
  enabled: boolean;
}

export interface HashlineEditResult {
  filePath: string;
  appliedCount: number;
  linesBefore: number;
  linesAfter: number;
  strippedPrefixNote: boolean;
  diffPreview: string;
  freshAnchors: string;
}

export class HashlineError extends Error {
  code:
    | "E_FILE_CHANGED"
    | "E_HASH_MISMATCH"
    | "E_INVALID_ANCHOR"
    | "E_OUT_OF_RANGE"
    | "E_OVERLAP"
    | "E_INVALID_INPUT"
    | "E_LEGACY_NOT_FOUND";

  constructor(
    code: HashlineError["code"],
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = "HashlineError";
    this.code = code;
  }
}

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function getHashlineConfigPath(): string {
  return path.join(getAgentDir(), "hashline-edit.json");
}

export function loadHashlineConfig(): HashlineConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(getHashlineConfigPath(), "utf8"));
    if (raw && typeof raw.enabled === "boolean") {
      return { enabled: raw.enabled };
    }
  } catch {}
  return { enabled: true };
}

export function saveHashlineConfig(cfg: HashlineConfig): void {
  const cfgPath = getHashlineConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: Boolean(cfg.enabled) }, null, 2) + "\n", "utf8");
}

export function resolveHashlineEnabled(): { enabled: boolean; source: "env" | "config" | "default" } {
  const envVal = process.env.PI_HASHLINE;
  if (envVal !== undefined && envVal.trim() !== "") {
    const lower = envVal.trim().toLowerCase();
    if (lower === "0" || lower === "false" || lower === "off" || lower === "no") {
      return { enabled: false, source: "env" };
    }
    if (lower === "1" || lower === "true" || lower === "on" || lower === "yes") {
      return { enabled: true, source: "env" };
    }
  }
  const cfgPath = getHashlineConfigPath();
  if (fs.existsSync(cfgPath)) {
    return { enabled: loadHashlineConfig().enabled, source: "config" };
  }
  return { enabled: true, source: "default" };
}

/**
 * Deterministic 2-char lowercase hex hash (FNV-1a 32-bit folded to 8 bits) over exact line content
 * after stripping trailing CR (\r) so CRLF and LF files hash identically.
 */
export function hashLine(line: string): string {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  let h = 0x811c9dc5;
  for (let i = 0; i < clean.length; i += 1) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const folded = ((h >>> 24) ^ (h >>> 16) ^ (h >>> 8) ^ h) & 0xff;
  return folded.toString(16).padStart(2, "0");
}

export function formatAnchoredLine(lineNum: number, lineText: string): string {
  const clean = lineText.endsWith("\r") ? lineText.slice(0, -1) : lineText;
  return `${lineNum}#${hashLine(clean)}|${clean}`;
}

export function splitBom(raw: string): { bom: string; text: string } {
  if (raw.startsWith("\uFEFF")) {
    return { bom: "\uFEFF", text: raw.slice(1) };
  }
  return { bom: "", text: raw };
}

export function detectLineEnding(text: string): "\r\n" | "\n" {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > 0 && crlf >= lf ? "\r\n" : "\n";
}

export function normalizeLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function computeContentSha256(normalizedLF: string): string {
  return crypto.createHash("sha256").update(normalizedLF, "utf8").digest("hex");
}

export function resolveFilePath(rawPath: string, cwd: string): string {
  let cleaned = String(rawPath || "").trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1);
  if (cleaned === "~") cleaned = os.homedir();
  else if (cleaned.startsWith("~/")) cleaned = path.join(os.homedir(), cleaned.slice(2));
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Annotates Pi built-in `read` text output with `<line>:<hash>|<text>` anchors while preserving
 * trailing Pi continuation/truncation footers and workflow-gate reminders un-hashed.
 */
export function annotateReadOutput(rawText: string, startLine = 1): string {
  if (!rawText) return rawText;
  // Built-in Pi first-line-exceeds-limit message — do not mangle
  if (/^\[Line \d+ is [^\]]+exceeds[^\]]+\]/.test(rawText.trimStart())) {
    return rawText;
  }
  // Built-in Pi image description line
  if (/^Read image file \[/.test(rawText.trimStart())) {
    return rawText;
  }

  // Peel trailing Pi continuation footers and workflow-gate reminder blocks so they stay un-hashed
  const trailers: string[] = [];
  let body = rawText;

  const trailerPatterns = [
    /\n\n(ℹ️ WORKFLOW GATE[\s\S]*)$/,
    /\n\n(⚠️ WORKFLOW GATE[\s\S]*)$/,
    /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\]]*|\d+ more lines in file\. Use offset=\d+ to continue\.)\])$/,
  ];

  let matched = true;
  while (matched) {
    matched = false;
    for (const re of trailerPatterns) {
      const m = body.match(re);
      if (m) {
        trailers.unshift(m[1]);
        body = body.slice(0, m.index);
        matched = true;
        break;
      }
    }
  }

  // Drop single trailing EOF newline before annotating so we don't emit a phantom blank line
  const cleanBody = body.endsWith("\n") ? body.slice(0, -1) : body;
  const lines = cleanBody.split("\n");
  const baseLine = Number.isInteger(startLine) && startLine >= 1 ? startLine : 1;
  const annotated = lines.map((line, idx) => formatAnchoredLine(baseLine + idx, line)).join("\n");

  if (trailers.length === 0) return annotated;
  return `${annotated}\n\n${trailers.join("\n\n")}`;
}

export class FileSnapshotStore {
  private map = new Map<string, FileSnapshot>();

  captureFromDisk(absPath: string): FileSnapshot | null {
    try {
      const raw = fs.readFileSync(absPath, "utf8");
      const { text } = splitBom(raw);
      const lf = normalizeLF(text);
      const snap: FileSnapshot = {
        sha256: computeContentSha256(lf),
        lineCount: lf.split("\n").length,
        capturedAt: Date.now(),
      };
      this.map.set(absPath, snap);
      return snap;
    } catch {
      return null;
    }
  }

  recordNormalized(absPath: string, normalizedLF: string): FileSnapshot {
    const snap: FileSnapshot = {
      sha256: computeContentSha256(normalizedLF),
      lineCount: normalizedLF.split("\n").length,
      capturedAt: Date.now(),
    };
    this.map.set(absPath, snap);
    return snap;
  }

  get(absPath: string): FileSnapshot | undefined {
    return this.map.get(absPath);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export function parseAnchor(raw: unknown, fileLines?: string[]): ParsedAnchor {
  const s = String(raw ?? "").trim();
  // Accept "42#a3", "L42#a3", "42:a3", or "42#a3|..." (single line only; reject multi-line pastes)
  const firstLine = s.split(/\r?\n/, 1)[0].trim();
  const m = firstLine.match(/^L?(\d+)[#:]([0-9a-fA-F]{2})(?:\|.*)?$/);
  if (m) {
    const line = Number.parseInt(m[1], 10);
    if (!Number.isInteger(line) || line < 1) {
      throw new HashlineError("E_INVALID_ANCHOR", `Anchor line number must be >= 1, got "${firstLine}".`);
    }
    const hash = m[2].toLowerCase();
    return { line, hash, raw: `${line}#${hash}` };
  }
  // Fail-closed fallback: if model dropped line number and sent "<2-hex-hash>|<exact-line>",
  // resolve ONLY if it uniquely matches exactly 1 line in the file.
  const hm = firstLine.match(/^([0-9a-fA-F]{2})\|(.*)$/);
  if (hm && Array.isArray(fileLines)) {
    const wantHash = hm[1].toLowerCase();
    const wantText = hm[2];
    const matches: number[] = [];
    for (let i = 0; i < fileLines.length; i += 1) {
      if (fileLines[i] === wantText && hashLine(fileLines[i]) === wantHash) {
        matches.push(i + 1);
      }
    }
    if (matches.length === 1) {
      return { line: matches[0], hash: wantHash, raw: `${matches[0]}#${wantHash}` };
    }
  }
  throw new HashlineError(
    "E_INVALID_ANCHOR",
    `Invalid anchor "${firstLine.slice(0, 80)}". Expected "<line>#<2-hex-hash>" copied from read() output (e.g., "42#a3").`,
  );
}

function formatSnippetAround(lines: string[], targetLine1: number, radius = 1): string {
  const start = Math.max(1, targetLine1 - radius);
  const end = Math.min(lines.length, targetLine1 + radius);
  const out: string[] = [];
  for (let ln = start; ln <= end; ln += 1) {
    out.push(formatAnchoredLine(ln, lines[ln - 1]));
  }
  return out.join("\n");
}

const ANCHOR_PREFIX_RE = /^L?\d+[#:][0-9a-f]{2}\|/;

function maybeStripEchoedPrefixes(
  newLines: string[],
  originalSlice: string[],
): { lines: string[]; stripped: boolean } {
  const nonEmpty = newLines.filter((l) => l.length > 0);
  if (nonEmpty.length === 0) return { lines: newLines, stripped: false };
  const allPrefixed = nonEmpty.every((l) => ANCHOR_PREFIX_RE.test(l));
  if (!allPrefixed) return { lines: newLines, stripped: false };
  // Never strip if original file lines literally looked like `N:hh|`
  const origHadPrefix = originalSlice.some((l) => ANCHOR_PREFIX_RE.test(l));
  if (origHadPrefix) return { lines: newLines, stripped: false };
  return {
    lines: newLines.map((l) => l.replace(ANCHOR_PREFIX_RE, "")),
    stripped: true,
  };
}

function isSingleHashlineOp(v: unknown): v is HashlineEditOp {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  return typeof (v as any).anchor === "string";
}

function isSingleLegacyOp(v: unknown): v is LegacyReplaceOp {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  return typeof (v as any).oldText === "string" && typeof (v as any).newText === "string";
}

/**
 * Normalizes quirky LLM argument shapes (JSON-stringified `edits`, single object `edits`,
 * top-level `anchor`/`newText` or legacy `oldText`/`newText`, `content`/`text` aliases).
 */
export function prepareHashlineArguments(input: unknown): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args: any = { ...(input as Record<string, unknown>) };

  if (typeof args.edits === "string") {
    try {
      const parsed = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleHashlineOp(parsed) || isSingleLegacyOp(parsed)) args.edits = [parsed];
    } catch {}
  } else if (isSingleHashlineOp(args.edits) || isSingleLegacyOp(args.edits)) {
    args.edits = [args.edits];
  }

  // Promote top-level single hashline op fields into edits[]
  if (!Array.isArray(args.edits) && typeof args.anchor === "string") {
    args.edits = [
      {
        op: args.op,
        anchor: args.anchor,
        endAnchor: args.endAnchor,
        newText: args.newText ?? args.content ?? args.text,
      },
    ];
    delete args.op;
    delete args.anchor;
    delete args.endAnchor;
    delete args.newText;
    delete args.content;
    delete args.text;
  }

  // Promote top-level legacy oldText/newText into edits[]
  if (!Array.isArray(args.edits) && typeof args.oldText === "string" && typeof args.newText === "string") {
    args.edits = [{ oldText: args.oldText, newText: args.newText }];
    delete args.oldText;
    delete args.newText;
  }

  // Normalize field aliases inside each edit object (content -> newText, startAnchor -> anchor)
  if (Array.isArray(args.edits)) {
    args.edits = args.edits.map((item: any) => {
      if (!item || typeof item !== "object") return item;
      const copy: any = { ...item };
      if (copy.anchor === undefined && typeof copy.startAnchor === "string") {
        copy.anchor = copy.startAnchor;
        delete copy.startAnchor;
      }
      if (copy.newText === undefined && typeof copy.content === "string") {
        copy.newText = copy.content;
        delete copy.content;
      }
      if (copy.newText === undefined && typeof copy.text === "string") {
        copy.newText = copy.text;
        delete copy.text;
      }
      return copy;
    });
  }

  return args;
}

interface NormalizedOp {
  op: HashlineOpKind;
  start: ParsedAnchor;
  end: ParsedAnchor;
  newText?: string;
}

function buildCompactDiff(
  displayPath: string,
  oldLines: string[],
  newLines: string[],
  touchedRanges: Array<{ newStart: number; newEnd: number }>,
): { diffPreview: string; freshAnchors: string } {
  const diffLines: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  const anchorBlocks: string[] = [];

  // Show up to 6 edited regions with fresh anchors (3 lines of context each)
  const merged: Array<{ s: number; e: number }> = [];
  const sorted = [...touchedRanges].sort((a, b) => a.newStart - b.newStart);
  for (const r of sorted) {
    const s = Math.max(1, r.newStart - 2);
    const e = Math.min(newLines.length, Math.max(r.newStart, r.newEnd) + 2);
    const prev = merged[merged.length - 1];
    if (prev && s <= prev.e + 1) {
      prev.e = Math.max(prev.e, e);
    } else {
      merged.push({ s, e });
    }
  }

  for (const m of merged.slice(0, 6)) {
    const block: string[] = [];
    for (let ln = m.s; ln <= m.e; ln += 1) {
      if (ln >= 1 && ln <= newLines.length) {
        block.push(formatAnchoredLine(ln, newLines[ln - 1]));
      }
    }
    if (block.length > 0) anchorBlocks.push(block.join("\n"));
  }

  // Simple line-level summary diff (bounded to 40 lines for token economy)
  const maxShow = 40;
  let shown = 0;
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen && shown < maxShow; i += 1) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) continue;
    if (a !== undefined && shown < maxShow) {
      diffLines.push(`-${i + 1}|${a}`);
      shown += 1;
    }
    if (b !== undefined && shown < maxShow) {
      diffLines.push(`+${i + 1}|${b}`);
      shown += 1;
    }
  }
  if (shown >= maxShow) diffLines.push("... (diff truncated)");

  return {
    diffPreview: diffLines.join("\n"),
    freshAnchors: anchorBlocks.join("\n...\n"),
  };
}

/**
 * Pure, atomic Hashline patch engine. Validates staleness against snapshot, verifies every anchor
 * hash, rejects overlapping/inverted ranges, preserves BOM & CRLF/LF, writes atomically, and
 * refreshes the snapshot store.
 */
export function applyHashlineEditsToFile(
  rawPath: string,
  cwd: string,
  rawEdits: HashlineEditOp[],
  snapshots: FileSnapshotStore,
): HashlineEditResult {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    throw new HashlineError("E_INVALID_INPUT", "edits must be a non-empty array of edit operations.");
  }

  const absPath = resolveFilePath(rawPath, cwd);
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(absPath, "utf8");
  } catch (err: any) {
    throw new HashlineError(
      "E_INVALID_INPUT",
      `Could not read file "${rawPath}": ${err?.code || err?.message || String(err)}`,
    );
  }

  const { bom, text } = splitBom(rawContent);
  const eol = detectLineEnding(text);
  const normalizedLF = normalizeLF(text);
  const liveSha = computeContentSha256(normalizedLF);

  // 1. Fail-closed file staleness check against last read/edit snapshot
  const prevSnap = snapshots.get(absPath);
  if (prevSnap && prevSnap.sha256 !== liveSha) {
    throw new HashlineError(
      "E_FILE_CHANGED",
      `"${rawPath}" was modified on disk since you last read it. Re-read the file with read() to get fresh line:hash anchors before editing.`,
    );
  }

  const hadTrailingNewline = normalizedLF.endsWith("\n");
  const logicalBody = hadTrailingNewline ? normalizedLF.slice(0, -1) : normalizedLF;
  const lines = logicalBody.length === 0 && !hadTrailingNewline ? [""] : logicalBody.split("\n");
  const totalLines = lines.length;

  // 2. Parse & validate every operation and anchor hash BEFORE mutating anything
  const parsedOps: NormalizedOp[] = [];
  for (let idx = 0; idx < rawEdits.length; idx += 1) {
    const item = rawEdits[idx];
    if (!item || typeof item !== "object") {
      throw new HashlineError("E_INVALID_INPUT", `edits[${idx}] must be an object.`);
    }
    const op: HashlineOpKind = (item.op || "replace") as HashlineOpKind;
    if (op !== "replace" && op !== "insert_after" && op !== "insert_before" && op !== "delete") {
      throw new HashlineError(
        "E_INVALID_INPUT",
        `edits[${idx}].op must be "replace", "insert_after", "insert_before", or "delete", got "${String(item.op)}".`,
      );
    }

    const start = parseAnchor(item.anchor, lines);
    const end =
      item.endAnchor !== undefined && item.endAnchor !== ""
        ? parseAnchor(item.endAnchor, lines)
        : start;

    if ((op === "insert_after" || op === "insert_before") && item.endAnchor) {
      throw new HashlineError(
        "E_INVALID_INPUT",
        `edits[${idx}]: "${op}" takes a single anchor, not endAnchor.`,
      );
    }
    if (op !== "delete" && typeof item.newText !== "string") {
      throw new HashlineError(
        "E_INVALID_INPUT",
        `edits[${idx}]: "${op}" requires string "newText".`,
      );
    }
    if (start.line > totalLines) {
      throw new HashlineError(
        "E_OUT_OF_RANGE",
        `edits[${idx}] anchor ${start.raw} exceeds file length (${totalLines} lines).`,
      );
    }
    if (end.line > totalLines) {
      throw new HashlineError(
        "E_OUT_OF_RANGE",
        `edits[${idx}] endAnchor ${end.raw} exceeds file length (${totalLines} lines).`,
      );
    }
    if (end.line < start.line) {
      throw new HashlineError(
        "E_INVALID_ANCHOR",
        `edits[${idx}] endAnchor (${end.raw}) is before anchor (${start.raw}).`,
      );
    }

    const actualStartHash = hashLine(lines[start.line - 1]);
    if (actualStartHash !== start.hash) {
      const snippet = formatSnippetAround(lines, start.line, 1);
      throw new HashlineError(
        "E_HASH_MISMATCH",
        `edits[${idx}] anchor ${start.raw} does not match current line ${start.line} (actual: ${start.line}#${actualStartHash}). Current lines:\n${snippet}`,
      );
    }
    if (end.line !== start.line) {
      const actualEndHash = hashLine(lines[end.line - 1]);
      if (actualEndHash !== end.hash) {
        const snippet = formatSnippetAround(lines, end.line, 1);
        throw new HashlineError(
          "E_HASH_MISMATCH",
          `edits[${idx}] endAnchor ${end.raw} does not match current line ${end.line} (actual: ${end.line}#${actualEndHash}). Current lines:\n${snippet}`,
        );
      }
    }

    parsedOps.push({ op, start, end, newText: item.newText });
  }

  // 3. Reject overlapping or duplicate-target operations atomically
  const sortedAsc = [...parsedOps].sort((a, b) => a.start.line - b.start.line || a.end.line - b.end.line);
  for (let i = 1; i < sortedAsc.length; i += 1) {
    const prev = sortedAsc[i - 1];
    const curr = sortedAsc[i];
    const sameAnchorInsert =
      prev.start.line === curr.start.line &&
      ((prev.op === "insert_before" && curr.op === "insert_after") ||
        (prev.op === "insert_after" && curr.op === "insert_before"));
    if (sameAnchorInsert) continue;
    if (curr.start.line <= prev.end.line) {
      throw new HashlineError(
        "E_OVERLAP",
        `Overlapping edits at lines ${prev.start.line}-${prev.end.line} and ${curr.start.line}-${curr.end.line}. Merge nearby edits into a single non-overlapping operation.`,
      );
    }
  }

  // 4. Apply operations in reverse line order so earlier indices never shift
  const nextLines = [...lines];
  let strippedPrefixNote = false;
  const appliedDeltas: Array<{ startIdx: number; oldCount: number; newCount: number }> = [];

  const opPriority = (op: HashlineOpKind): number => {
    // When both insert_before and insert_after target the same line, apply insert_after first (higher index)
    if (op === "insert_after") return 3;
    if (op === "replace" || op === "delete") return 2;
    return 1;
  };
  const sortedDesc = [...parsedOps].sort(
    (a, b) => b.start.line - a.start.line || opPriority(b.op) - opPriority(a.op),
  );

  for (const item of sortedDesc) {
    const startIdx = item.start.line - 1;
    const endIdx = item.end.line - 1;
    if (item.op === "delete") {
      const delCount = endIdx - startIdx + 1;
      nextLines.splice(startIdx, delCount);
      appliedDeltas.push({ startIdx, oldCount: delCount, newCount: 0 });
    } else if (item.op === "replace") {
      const origSlice = nextLines.slice(startIdx, endIdx + 1);
      const rawNewLines = normalizeLF(item.newText ?? "").split("\n");
      const { lines: cleanLines, stripped } = maybeStripEchoedPrefixes(rawNewLines, origSlice);
      if (stripped) strippedPrefixNote = true;
      const delCount = endIdx - startIdx + 1;
      nextLines.splice(startIdx, delCount, ...cleanLines);
      appliedDeltas.push({ startIdx, oldCount: delCount, newCount: cleanLines.length });
    } else if (item.op === "insert_after") {
      const rawNewLines = normalizeLF(item.newText ?? "").split("\n");
      const { lines: cleanLines, stripped } = maybeStripEchoedPrefixes(rawNewLines, [nextLines[startIdx]]);
      if (stripped) strippedPrefixNote = true;
      nextLines.splice(startIdx + 1, 0, ...cleanLines);
      appliedDeltas.push({ startIdx: startIdx + 1, oldCount: 0, newCount: cleanLines.length });
    } else if (item.op === "insert_before") {
      const rawNewLines = normalizeLF(item.newText ?? "").split("\n");
      const { lines: cleanLines, stripped } = maybeStripEchoedPrefixes(rawNewLines, [nextLines[startIdx]]);
      if (stripped) strippedPrefixNote = true;
      nextLines.splice(startIdx, 0, ...cleanLines);
      appliedDeltas.push({ startIdx, oldCount: 0, newCount: cleanLines.length });
    }
  }

  // Compute post-edit line ranges (ascending) for fresh-anchor feedback
  const deltasAsc = [...appliedDeltas].sort((a, b) => a.startIdx - b.startIdx);
  let cumulativeShift = 0;
  const touchedRanges: Array<{ newStart: number; newEnd: number }> = [];
  for (const d of deltasAsc) {
    const newStart1 = d.startIdx + cumulativeShift + 1;
    const newEnd1 = Math.max(newStart1, newStart1 + d.newCount - 1);
    touchedRanges.push({ newStart: newStart1, newEnd: newEnd1 });
    cumulativeShift += d.newCount - d.oldCount;
  }

  const nextLogical = nextLines.join("\n");
  const nextNormalizedLF =
    nextLines.length === 0 ? "" : hadTrailingNewline ? `${nextLogical}\n` : nextLogical;
  const finalContent = bom + (eol === "\r\n" ? nextNormalizedLF.replace(/\n/g, "\r\n") : nextNormalizedLF);
  fs.writeFileSync(absPath, finalContent, "utf8");
  snapshots.recordNormalized(absPath, nextNormalizedLF);

  const { diffPreview, freshAnchors } = buildCompactDiff(rawPath, lines, nextLines, touchedRanges);
  return {
    filePath: rawPath,
    appliedCount: parsedOps.length,
    linesBefore: lines.length,
    linesAfter: nextLines.length,
    strippedPrefixNote,
    diffPreview,
    freshAnchors,
  };
}

/**
 * Fallback exact-text replacement used ONLY when `/hashline off` was toggled mid-session
 * (so the user doesn't have to restart Pi to keep editing).
 */
export function applyLegacyExactEditsToFile(
  rawPath: string,
  cwd: string,
  edits: LegacyReplaceOp[],
  snapshots: FileSnapshotStore,
): HashlineEditResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new HashlineError("E_INVALID_INPUT", "edits must be a non-empty array.");
  }
  const absPath = resolveFilePath(rawPath, cwd);
  const rawContent = fs.readFileSync(absPath, "utf8");
  const { bom, text } = splitBom(rawContent);
  const eol = detectLineEnding(text);
  let current = normalizeLF(text);
  const oldLines = current.split("\n");

  for (let i = 0; i < edits.length; i += 1) {
    const oldNorm = normalizeLF(edits[i].oldText);
    const newNorm = normalizeLF(edits[i].newText);
    const first = current.indexOf(oldNorm);
    if (first === -1) {
      throw new HashlineError(
        "E_LEGACY_NOT_FOUND",
        `edits[${i}].oldText not found in "${rawPath}".`,
      );
    }
    const second = current.indexOf(oldNorm, first + Math.max(1, oldNorm.length));
    if (second !== -1) {
      throw new HashlineError(
        "E_LEGACY_NOT_FOUND",
        `edits[${i}].oldText matched multiple locations in "${rawPath}". Provide more context.`,
      );
    }
    current = current.slice(0, first) + newNorm + current.slice(first + oldNorm.length);
  }

  const newLines = current.split("\n");
  const finalContent = bom + (eol === "\r\n" ? current.replace(/\n/g, "\r\n") : current);
  fs.writeFileSync(absPath, finalContent, "utf8");
  snapshots.recordNormalized(absPath, current);

  const { diffPreview } = buildCompactDiff(rawPath, oldLines, newLines, [{ newStart: 1, newEnd: Math.min(5, newLines.length) }]);
  return {
    filePath: rawPath,
    appliedCount: edits.length,
    linesBefore: oldLines.length,
    linesAfter: newLines.length,
    strippedPrefixNote: false,
    diffPreview,
    freshAnchors: "",
  };
}
