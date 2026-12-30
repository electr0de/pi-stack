import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  FileSnapshotStore,
  HashlineError,
  annotateReadOutput,
  applyHashlineEditsToFile,
  applyLegacyExactEditsToFile,
  hashLine,
  loadHashlineConfig,
  parseAnchor,
  prepareHashlineArguments,
  resolveHashlineEnabled,
  saveHashlineConfig,
} from "../config/extensions/lib/hashline.ts";
import { WorkflowGate } from "../config/extensions/workflow-gate.ts";

let tmpRoot = "";
let fakeAgentDir = "";
let prevAgentDir;
let prevPiHashline;

function writeTmp(rel, content) {
  const full = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stack-hashline-test-"));
  fakeAgentDir = path.join(tmpRoot, "agent-dir");
  fs.mkdirSync(fakeAgentDir, { recursive: true });
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  prevPiHashline = process.env.PI_HASHLINE;
  process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
  delete process.env.PI_HASHLINE;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevPiHashline === undefined) delete process.env.PI_HASHLINE;
  else process.env.PI_HASHLINE = prevPiHashline;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Hashline Core Engine (lib/hashline.ts)", () => {
  test("hashLine is deterministic 2-hex-char and identical for LF vs CRLF", () => {
    const h1 = hashLine("  const x = 42;");
    const h2 = hashLine("  const x = 42;\r");
    const h3 = hashLine("const x = 42;");
    assert.match(h1, /^[0-9a-f]{2}$/);
    assert.equal(h1, h2);
    // Exact whitespace matters (catches indentation drift)
    assert.notEqual(h1, h3);
  });

  test("annotateReadOutput handles offset, trailing EOF newline, Pi truncation footers, and workflow-gate reminders", () => {
    const raw =
      "alpha\nbeta\ngamma\n\n\n[Showing lines 10-12 of 50. Use offset=13 to continue.]\n\nℹ️ WORKFLOW GATE [TRIAGE REMINDER]: Please triage.";
    const out = annotateReadOutput(raw, 10);
    const [annotatedPart, truncFooter, wgFooter] = out.split("\n\n");
    const lines = annotatedPart.split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[0], `10#${hashLine("alpha")}|alpha`);
    assert.equal(lines[1], `11#${hashLine("beta")}|beta`);
    assert.equal(lines[2], `12#${hashLine("gamma")}|gamma`);
    assert.equal(truncFooter, "[Showing lines 10-12 of 50. Use offset=13 to continue.]");
    assert.match(wgFooter, /^ℹ️ WORKFLOW GATE/);

    // Normal trailing EOF newline does NOT emit phantom blank line
    const normal = annotateReadOutput("line1\nline2\n", 1);
    assert.equal(normal.split("\n").length, 2);

    // First-line-exceeds-limit notice and image notes pass through untouched
    const bigLine = "[Line 1 is 100KB, exceeds 50KB limit. Use bash: sed -n '1p' big.txt]";
    assert.equal(annotateReadOutput(bigLine, 1), bigLine);
    assert.equal(annotateReadOutput("Read image file [image/png]", 1), "Read image file [image/png]");
  });

  test("replace (single & range), insert_after, insert_before, delete, and atomic multi-hunk edits", () => {
    const file = writeTmp("ops.ts", "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n");
    const snaps = new FileSnapshotStore();
    snaps.captureFromDisk(file);

    const a1 = `1:${hashLine("const a = 1;")}`;
    const a2 = `2:${hashLine("const b = 2;")}`;
    const a3 = `3:${hashLine("const c = 3;")}`;
    const a5 = `5:${hashLine("const e = 5;")}`;

    // Batch 4 disjoint operations in ONE call!
    const res = applyHashlineEditsToFile(
      "ops.ts",
      tmpRoot,
      [
        { op: "insert_before", anchor: a1, newText: "// header" },
        { op: "replace", anchor: a2, endAnchor: a3, newText: "const bc = 23;" },
        { op: "insert_after", anchor: a5, newText: "export { a, bc };" },
      ],
      snaps,
    );
    assert.equal(res.appliedCount, 3);
    assert.equal(res.linesBefore, 5);
    assert.equal(res.linesAfter, 6);
    assert.equal(
      fs.readFileSync(file, "utf8"),
      "// header\nconst a = 1;\nconst bc = 23;\nconst d = 4;\nconst e = 5;\nexport { a, bc };\n",
    );
    assert.match(res.freshAnchors, /1#[0-9a-f]{2}\|\/\/ header/);

    // Chained follow-up edit works seamlessly using refreshed snapshot + delete op!
    const delAnchor = `4:${hashLine("const d = 4;")}`;
    const res2 = applyHashlineEditsToFile("ops.ts", tmpRoot, [{ op: "delete", anchor: delAnchor }], snaps);
    assert.equal(res2.linesAfter, 5);
    assert.equal(
      fs.readFileSync(file, "utf8"),
      "// header\nconst a = 1;\nconst bc = 23;\nconst e = 5;\nexport { a, bc };\n",
    );
  });

  test("fail-closed E_FILE_CHANGED when modified externally after read", () => {
    const file = writeTmp("stale.py", "def f():\n    return 1\n");
    const snaps = new FileSnapshotStore();
    snaps.captureFromDisk(file);
    const a2 = `2:${hashLine("    return 1")}`;

    // External process edits line 1 behind the agent's back
    fs.writeFileSync(file, "def f():  # changed\n    return 1\n", "utf8");

    assert.throws(
      () => applyHashlineEditsToFile("stale.py", tmpRoot, [{ anchor: a2, newText: "    return 2" }], snaps),
      (err) => err instanceof HashlineError && err.code === "E_FILE_CHANGED",
    );
    // File was NOT modified
    assert.equal(fs.readFileSync(file, "utf8"), "def f():  # changed\n    return 1\n");
  });

  test("fail-closed E_HASH_MISMATCH emits live 3-line anchor snippet for 1-step recovery", () => {
    const file = writeTmp("mismatch.py", "x = 1\ny = 2\nz = 3\n");
    const snaps = new FileSnapshotStore();
    const wrongHash = hashLine("y = 2") === "00" ? "ff" : "00";

    let caught;
    try {
      applyHashlineEditsToFile("mismatch.py", tmpRoot, [{ anchor: `2:${wrongHash}`, newText: "y = 20" }], snaps);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof HashlineError);
    assert.equal(caught.code, "E_HASH_MISMATCH");
    assert.match(caught.message, new RegExp(`2#${hashLine("y = 2")}\\|y = 2`));
  });

  test("atomically rejects overlapping edits without touching disk", () => {
    const file = writeTmp("overlap.js", "l1\nl2\nl3\nl4\n");
    const snaps = new FileSnapshotStore();
    snaps.captureFromDisk(file);
    assert.throws(
      () =>
        applyHashlineEditsToFile(
          "overlap.js",
          tmpRoot,
          [
            { anchor: `1:${hashLine("l1")}`, endAnchor: `3:${hashLine("l3")}`, newText: "A" },
            { anchor: `2:${hashLine("l2")}`, endAnchor: `4:${hashLine("l4")}`, newText: "B" },
          ],
          snaps,
        ),
      (err) => err instanceof HashlineError && err.code === "E_OVERLAP",
    );
    assert.equal(fs.readFileSync(file, "utf8"), "l1\nl2\nl3\nl4\n");
  });

  test("preserves UTF-8 BOM, CRLF line endings, tabs, and strips echoed line:hash| prefixes", () => {
    const file = writeTmp("Makefile", "\uFEFFbuild:\r\n\techo old\r\n");
    const snaps = new FileSnapshotStore();
    snaps.captureFromDisk(file);
    const a2 = `2:${hashLine("\techo old")}`;

    // Model accidentally echoes `2:xx|` prefix inside newText
    const res = applyHashlineEditsToFile(
      "Makefile",
      tmpRoot,
      [{ anchor: a2, newText: `2:ab|\techo new` }],
      snaps,
    );
    assert.equal(res.strippedPrefixNote, true);
    assert.equal(fs.readFileSync(file, "utf8"), "\uFEFFbuild:\r\n\techo new\r\n");
  });

  test("prepareHashlineArguments normalizes stringified edits, single object, aliases, and legacy fallback", () => {
    const p1 = prepareHashlineArguments({
      path: "a.ts",
      edits: JSON.stringify([{ startAnchor: "1:ab", content: "hi" }]),
    });
    assert.deepEqual(p1.edits, [{ anchor: "1:ab", newText: "hi" }]);

    const p2 = prepareHashlineArguments({ path: "a.ts", anchor: "2:cd", text: "yo" });
    assert.deepEqual(p2.edits, [{ op: undefined, anchor: "2:cd", endAnchor: undefined, newText: "yo" }]);

    // Legacy fallback works when /hashline off is toggled mid-session
    const file = writeTmp("legacy.txt", "hello world\n");
    const snaps = new FileSnapshotStore();
    applyLegacyExactEditsToFile("legacy.txt", tmpRoot, [{ oldText: "world", newText: "pi" }], snaps);
    assert.equal(fs.readFileSync(file, "utf8"), "hello pi\n");

    // parseAnchor accepts 12#a3, 12:a3, trailing pipe text, AND unique hash|exact-line fallback
    assert.equal(parseAnchor("12#A3|const x = 1;").raw, "12#a3");
    assert.equal(parseAnchor("12:A3|const x = 1;").raw, "12#a3");
    const uniqueLines = ["const a = 1;", "const b = 2;"];
    assert.equal(parseAnchor(`${hashLine("const b = 2;")}|const b = 2;`, uniqueLines).raw, `2#${hashLine("const b = 2;")}`);
  });

  test("resolveHashlineEnabled respects PI_HASHLINE env override over config file", () => {
    assert.equal(resolveHashlineEnabled().enabled, true);
    saveHashlineConfig({ enabled: false });
    assert.equal(loadHashlineConfig().enabled, false);
    assert.deepEqual(resolveHashlineEnabled(), { enabled: false, source: "config" });

    process.env.PI_HASHLINE = "1";
    assert.deepEqual(resolveHashlineEnabled(), { enabled: true, source: "env" });
    process.env.PI_HASHLINE = "0";
    assert.deepEqual(resolveHashlineEnabled(), { enabled: false, source: "env" });
    delete process.env.PI_HASHLINE;
  });

  test("workflow-gate.ts guards hashline_edit identically to edit and blocks tampering with hashline-edit files", () => {
    const gate = new WorkflowGate();
    // Pre-triage block fires for both canonical `edit` and renamed `hashline_edit`
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(tmpRoot, "src/app.py") }, tmpRoot)?.gate,
      "triage",
    );
    assert.equal(
      gate.checkToolCall("hashline_edit", { path: path.join(tmpRoot, "src/app.py") }, tmpRoot)?.gate,
      "triage",
    );

    // Tamper protection blocks editing hashline-edit.json and hashline-edit.ts via write/edit/bash
    assert.equal(
      gate.checkToolCall("write", { path: path.join(fakeAgentDir, "hashline-edit.json") }, tmpRoot)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("edit", { path: path.join(fakeAgentDir, "extensions", "hashline-edit.ts") }, tmpRoot)?.gate,
      "tamper",
    );
    assert.equal(
      gate.checkToolCall("bash", { command: "echo '{}' > ~/.pi/agent/hashline-edit.json" }, tmpRoot)?.gate,
      "tamper",
    );
  });
});
