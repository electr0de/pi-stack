export type TddTraceEventKind =
  | "edit_test"
  | "edit_prod"
  | "edit_config"
  | "bash_test"
  | "bash_other";

export interface TddTraceEvent {
  kind: TddTraceEventKind;
  target: string;
  exitCode?: number;
  passed?: boolean;
  outputTail?: string;
}

export interface ExtractedSubagentTrace {
  agent: string;
  taskSummary: string;
  events: TddTraceEvent[];
  prodFiles: string[];
  testFiles: string[];
  hasCleanRedGreenCycle: boolean;
  hasPassingTestAfterLastProdEdit: boolean;
  hasAnyTestRun: boolean;
  traceSummary: string;
}

export interface TraceClassificationCallbacks {
  toRepoRelative: (rawPath: string, cwd: string) => string | null;
  isCodeFile: (relPath: string) => boolean;
  isTestFile: (relPath: string) => boolean;
  isPureStylingOrMarkup: (relPath: string) => boolean;
  isConfigFile: (relPath: string) => boolean;
  isTestCommand: (command: string) => boolean;
  classifyTestResult: (
    output: string,
    isError: boolean,
    exitCode?: number,
    authoritativeExit?: boolean,
  ) => "pass" | "fail" | "ambiguous";
  isExitCodeAuthoritative: (command: string) => boolean;
  sanitizeCommand: (command: string) => string;
}

export const MAX_DIRECT_TDD_TRACE_EVENTS = 40;

export function sanitizeTraceTail(raw: string, maxChars = 240): string {
  const cleaned = String(raw || "")
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(-maxChars);
}

export function classifyMutationKind(
  relPath: string,
  callbacks: Pick<
    TraceClassificationCallbacks,
    "isCodeFile" | "isTestFile" | "isPureStylingOrMarkup" | "isConfigFile"
  >,
): "edit_test" | "edit_prod" | "edit_config" | null {
  if (!relPath) return null;
  const code = callbacks.isCodeFile(relPath);
  if (code) {
    if (callbacks.isTestFile(relPath)) return "edit_test";
    if (callbacks.isPureStylingOrMarkup(relPath)) return null;
    return "edit_prod";
  }
  if (callbacks.isConfigFile(relPath)) return "edit_config";
  return null;
}

export function pushBoundedTraceEvent(
  trace: TddTraceEvent[],
  event: TddTraceEvent,
  maxEvents = MAX_DIRECT_TDD_TRACE_EVENTS,
): void {
  trace.push(event);
  if (trace.length > maxEvents) {
    trace.splice(0, trace.length - maxEvents);
  }
}

export function hasPassingTestAfterLastProdEdit(events: readonly TddTraceEvent[]): boolean {
  let lastProdIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].kind === "edit_prod") lastProdIdx = i;
  }
  if (lastProdIdx === -1) return true;
  for (let i = lastProdIdx + 1; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.kind === "bash_test" && ev.passed === true) return true;
  }
  return false;
}

export function hasCleanDeterministicRedGreen(
  events: readonly TddTraceEvent[],
  opts?: { forbidsUnsolicitedTests?: boolean },
): boolean {
  let firstProdIdx = -1;
  let lastProdIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].kind === "edit_prod") {
      if (firstProdIdx === -1) firstProdIdx = i;
      lastProdIdx = i;
    }
  }
  if (firstProdIdx === -1) return true; // No production logic edits

  // Must have a passing test run AFTER the final production edit
  if (!hasPassingTestAfterLastProdEdit(events)) return false;

  if (opts?.forbidsUnsolicitedTests) {
    // When repo forbids adding new tests, baseline passing test before first prod edit is clean
    for (let i = 0; i < firstProdIdx; i += 1) {
      if (events[i].kind === "bash_test" && events[i].passed === true) {
        return true;
      }
    }
    return false;
  }

  // Standard strict Red-Green TDD:
  // 1) edit_test before firstProdIdx
  // 2) failing bash_test AFTER that edit_test and BEFORE firstProdIdx
  // 3) passing bash_test AFTER lastProdIdx (checked above)
  let firstTestEditIdx = -1;
  for (let i = 0; i < firstProdIdx; i += 1) {
    if (events[i].kind === "edit_test") {
      firstTestEditIdx = i;
      break;
    }
  }
  if (firstTestEditIdx === -1) return false;

  for (let i = firstTestEditIdx + 1; i < firstProdIdx; i += 1) {
    if (events[i].kind === "bash_test" && events[i].passed === false) {
      return true;
    }
  }
  return false;
}

export function formatTddTraceSummary(events: readonly TddTraceEvent[], maxChars = 1800): string {
  if (events.length === 0) return "(no tool events recorded)";
  const lines: string[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const idx = i + 1;
    if (ev.kind === "edit_test") {
      lines.push(`${idx}. EDIT_TEST ${ev.target}`);
    } else if (ev.kind === "edit_prod") {
      lines.push(`${idx}. EDIT_PROD ${ev.target}`);
    } else if (ev.kind === "edit_config") {
      lines.push(`${idx}. EDIT_CONFIG ${ev.target}`);
    } else if (ev.kind === "bash_test") {
      const tag = ev.passed === true ? "PASS" : ev.passed === false ? "FAIL" : "AMBIG";
      const code = typeof ev.exitCode === "number" ? ` exit=${ev.exitCode}` : "";
      const tail = ev.outputTail ? ` :: ${ev.outputTail}` : "";
      lines.push(`${idx}. BASH_TEST [${tag}${code}] ${ev.target}${tail}`);
    } else {
      const code = typeof ev.exitCode === "number" ? ` exit=${ev.exitCode}` : "";
      const tail = ev.outputTail ? ` :: ${ev.outputTail}` : "";
      lines.push(`${idx}. BASH [${code.trim() || "run"}] ${ev.target}${tail}`);
    }
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return `...(truncated)\n${joined.slice(-(maxChars - 16))}`;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n");
}

function looksTestLikeOutput(output: string): boolean {
  return /\b(?:passed|failed|pytest|vitest|jest|mocha|unittest|ok\s+\(\d+|test\s+result:|FAIL\s|PASS\s|collected\s+\d+\s+items?)\b/i.test(
    output,
  );
}

export function extractSubagentExecutionTrace(
  result: any,
  cwd: string,
  callbacks: TraceClassificationCallbacks,
  opts?: { forbidsUnsolicitedTests?: boolean },
): ExtractedSubagentTrace {
  const agent = String(result?.agent || "implementer");
  const taskSummary = String(result?.task || "").trim().slice(0, 400);
  const msgs = Array.isArray(result?.messages) ? result.messages : [];

  // Map toolCallId -> toolResult for accurate exit codes & outputs
  const toolResults = new Map<string, { text: string; isError: boolean; exitCode?: number }>();
  for (const m of msgs) {
    if (m?.role === "toolResult" || m?.role === "tool") {
      const id = String(m?.toolCallId || m?.tool_call_id || m?.id || "");
      if (!id) continue;
      const text = extractMessageText(m?.content);
      const isError = Boolean(m?.isError);
      const detailsExit = m?.details?.exitCode;
      const structuredExit = m?.structuredContent?.exit_code;
      const exitCode =
        typeof structuredExit === "number"
          ? structuredExit
          : typeof detailsExit === "number"
            ? detailsExit
            : isError
              ? 1
              : 0;
      toolResults.set(id, { text, isError, exitCode });
    }
  }

  const events: TddTraceEvent[] = [];
  const prodSet = new Set<string>();
  const testSet = new Set<string>();

  for (const m of msgs) {
    if (m?.role !== "assistant" || !Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      if (!part || (part.type !== "toolCall" && part.type !== "tool_use")) continue;
      const toolName = String(part.name || "").trim();
      const args = (part.arguments ?? part.input ?? {}) as Record<string, unknown>;
      const callId = String(part.id || "");
      const tr = callId ? toolResults.get(callId) : undefined;

      if (toolName === "write" || toolName === "edit" || toolName === "hashline_edit") {
        if (tr?.isError) continue;
        const rawPath = String(args.path ?? "").trim();
        const rel = rawPath ? callbacks.toRepoRelative(rawPath, cwd) : null;
        if (!rel) continue;
        const kind = classifyMutationKind(rel, callbacks);
        if (!kind) continue;
        if (kind === "edit_prod") prodSet.add(rel);
        if (kind === "edit_test") testSet.add(rel);
        pushBoundedTraceEvent(events, { kind, target: rel });
      } else if (toolName === "bash") {
        const command = String(args.command ?? "").trim();
        if (!command) continue;
        const sanitized = callbacks.sanitizeCommand(command);
        const outText = tr?.text || "";
        const isErr = Boolean(tr?.isError);
        const exitCode = tr?.exitCode;
        const recognized = callbacks.isTestCommand(command);
        const testLike = recognized || looksTestLikeOutput(outText);
        if (testLike) {
          const outcome = callbacks.classifyTestResult(
            outText,
            isErr,
            exitCode,
            callbacks.isExitCodeAuthoritative(command),
          );
          pushBoundedTraceEvent(events, {
            kind: "bash_test",
            target: sanitized,
            exitCode,
            passed: outcome === "pass" ? true : outcome === "fail" ? false : undefined,
            outputTail: sanitizeTraceTail(outText, 220),
          });
        }
      }
    }
  }

  const prodFiles = [...prodSet];
  const testFiles = [...testSet];
  const hasClean = hasCleanDeterministicRedGreen(events, opts);
  const hasPassAfter = hasPassingTestAfterLastProdEdit(events);
  const hasAnyTestRun = events.some((e) => e.kind === "bash_test");

  return {
    agent,
    taskSummary,
    events,
    prodFiles,
    testFiles,
    hasCleanRedGreenCycle: hasClean,
    hasPassingTestAfterLastProdEdit: hasPassAfter,
    hasAnyTestRun,
    traceSummary: formatTddTraceSummary(events),
  };
}
