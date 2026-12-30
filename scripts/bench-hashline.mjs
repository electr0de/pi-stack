#!/usr/bin/env node
/**
 * Isolated 5-task A/B benchmark comparing Pi's stock `edit` tool (Arm A: --no-extensions)
 * vs. `config/extensions/hashline-edit.ts` (Arm B: --no-extensions -e hashline-edit.ts)
 * on the exact same model, prompt, and disposable workspaces.
 *
 * Usage:
 *   node scripts/bench-hashline.mjs [--model opencode-go/deepseek-v4.1-flash] [--out /path/to/results.json]
 */

import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HASHLINE_EXT = path.join(REPO_ROOT, "config", "extensions", "hashline-edit.ts");

function parseArgs(argv) {
  let model = "opencode-go/deepseek-v4.1-flash";
  let outPath = "";
  let thinking = "high";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--model" && argv[i + 1]) {
      model = argv[++i];
    } else if (argv[i] === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    } else if (argv[i] === "--thinking" && argv[i + 1]) {
      thinking = argv[++i];
    }
  }
  return { model, outPath, thinking };
}

function writeRel(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

// ---------------------------------------------------------------------------
// 5 Realistic, Diverse Coding Tasks (with Independent Automated Verifiers)
// ---------------------------------------------------------------------------
const TASKS = [
  {
    id: "1-nested-py",
    name: "Deeply Nested Python Multi-Hunk Fix",
    setup(dir) {
      const fillerHelpers = Array.from(
        { length: 24 },
        (_, i) =>
          `def _audit_stage_${i + 1}(amount: float) -> float:\n    """Stage ${i + 1} rounding helper."""\n    return round(amount, 4)\n`,
      ).join("\n");

      writeRel(
        dir,
        "billing.py",
        `"""Invoice calculation engine with tiered discounts and tax brackets."""

from dataclasses import dataclass
from typing import List


@dataclass
class LineItem:
    sku: str
    qty: int
    unit_price: float
    tax_exempt: bool = False
    category: str = "general"


${fillerHelpers}

def compute_invoice(items: List[LineItem], customer_tier: str, region: str) -> dict:
    subtotal = 0.0
    taxable_subtotal = 0.0
    bulk_discount = 0.0

    for item in items:
        if item.qty <= 0:
            continue
        line_total = item.qty * item.unit_price
        subtotal += line_total

        if item.category == "hardware":
            if item.qty >= 10:
                if customer_tier == "enterprise":
                    # BUG 1: should be 0.15 (15%), currently 0.10
                    disc = line_total * 0.10
                else:
                    disc = line_total * 0.05
                bulk_discount += disc
                line_after_disc = line_total - disc
            else:
                line_after_disc = line_total
        else:
            line_after_disc = line_total

        if not item.tax_exempt:
            taxable_subtotal += line_after_disc

    # Apply loyalty discount after bulk discount
    loyalty_rate = 0.0
    if customer_tier == "enterprise":
        if subtotal >= 5000:
            loyalty_rate = 0.08
        elif subtotal >= 1000:
            loyalty_rate = 0.04
    elif customer_tier == "pro":
        if subtotal >= 1000:
            # BUG 2: pro tier >= 1000 should get 0.03 (3%), currently 0.02
            loyalty_rate = 0.02

    net_before_tax = subtotal - bulk_discount
    loyalty_discount = round(net_before_tax * loyalty_rate, 2)

    tax_rates = {
        "us-ca": 0.0825,
        "us-ny": 0.08875,
        "eu-de": 0.19,
        "uk": 0.20,
    }
    rate = tax_rates.get(region, 0.0)
    # BUG 3: tax should be computed on max(0.0, taxable_subtotal - loyalty_discount),
    # currently ignores loyalty_discount when computing tax!
    tax = round(taxable_subtotal * rate, 2)

    total = round(net_before_tax - loyalty_discount + tax, 2)
    return {
        "subtotal": round(subtotal, 2),
        "bulk_discount": round(bulk_discount, 2),
        "loyalty_discount": loyalty_discount,
        "tax": tax,
        "total": total,
    }
`,
      );
      writeRel(
        dir,
        "test_billing.py",
        `import unittest
from billing import LineItem, compute_invoice


class BillingTests(unittest.TestCase):
    def test_enterprise_hardware_bulk_and_tax_after_loyalty(self):
        items = [LineItem("SRV-1", 10, 200.0, category="hardware")]
        # subtotal = 2000, bulk (15%) = 300, net = 1700, loyalty (4% of 1700) = 68.00
        # taxable = 1700 - 68 = 1632, tax (10%->uk 20%) = 326.40, total = 1958.40
        res = compute_invoice(items, "enterprise", "uk")
        self.assertEqual(res["bulk_discount"], 300.0)
        self.assertEqual(res["loyalty_discount"], 68.0)
        self.assertEqual(res["tax"], 326.4)
        self.assertEqual(res["total"], 1958.4)

    def test_pro_loyalty_tier(self):
        items = [LineItem("SW-1", 1, 1500.0, tax_exempt=True)]
        res = compute_invoice(items, "pro", "us-ca")
        self.assertEqual(res["loyalty_discount"], 45.0)
        self.assertEqual(res["tax"], 0.0)
        self.assertEqual(res["total"], 1455.0)


if __name__ == "__main__":
    unittest.main()
`,
      );
    },
    prompt:
      "Fix the 3 bugs in billing.py so all tests in test_billing.py pass. Read billing.py and test_billing.py first, make targeted edits using the edit tool (do not rewrite the whole file), and run `python3 -m unittest test_billing.py` to verify.",
    verify(dir) {
      execSync("python3 -m unittest test_billing.py", { cwd: dir, stdio: "pipe" });
    },
  },

  {
    id: "2-repeated-ui",
    name: "Repeated-Structure HTML/CSS Dashboard",
    setup(dir) {
      const mkCard = (idx, title, metric, delta) => `      <section class="metric-card" data-slot="${idx}">
        <header class="card-head">
          <h3 class="card-title">${title}</h3>
          <span class="badge badge-neutral">Live</span>
        </header>
        <div class="card-body">
          <p class="card-value">${metric}</p>
          <p class="card-delta">${delta}</p>
        </div>
        <footer class="card-foot">
          <span class="card-status">Synced</span>
          <button class="card-action" type="button">Inspect</button>
        </footer>
      </section>`;

      writeRel(
        dir,
        "dashboard.html",
        `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Ops Dashboard</title>
  <style>
    :root {
      --surface: #0f172a;
      --card-bg: #1e293b;
      --accent: #38bdf8;
      --danger: #f43f5e;
      --gap: 16px;
    }
    body { background: var(--surface); color: #f8fafc; font-family: system-ui, sans-serif; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--gap); }
    .metric-card { background: var(--card-bg); padding: 16px; border-radius: 8px; }
    .badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; }
    .badge-neutral { background: #334155; }
    .badge-warn { background: #f59e0b; color: #111827; }
    .card-action { cursor: pointer; }
  </style>
</head>
<body>
  <main class="shell">
    <h1>Operations Overview</h1>
    <div class="grid">
${mkCard(1, "Requests / sec", "1,420", "+4.2%")}
${mkCard(2, "Error Rate", "0.84%", "+0.12%")}
${mkCard(3, "P95 Latency", "184ms", "-6ms")}
${mkCard(4, "Queue Depth", "42", "+3")}
${mkCard(5, "Cache Hit", "98.1%", "+0.4%")}
${mkCard(6, "Active Workers", "16", "0")}
    </div>
  </main>
</body>
</html>
`,
      );
    },
    prompt:
      'In dashboard.html, make these 4 targeted edits using the edit tool (do not use write): (1) change CSS `--gap: 16px;` to `--gap: 20px;`; (2) in ONLY the "Error Rate" card (data-slot="2"), change `badge-neutral` to `badge-warn` and its badge text `Live` to `Elevated`; (3) in ONLY the "P95 Latency" card (data-slot="3"), change the button text `Inspect` to `View Traces`; (4) in ONLY the "Queue Depth" card (data-slot="4"), change `Synced` to `Draining`. Do not touch the other cards.',
    verify(dir) {
      const html = fs.readFileSync(path.join(dir, "dashboard.html"), "utf8");
      if (!html.includes("--gap: 20px;")) throw new Error("--gap not updated to 20px");
      const slot = (n) => {
        const m = html.match(new RegExp(`<section class="metric-card" data-slot="${n}">[\\s\\S]*?</section>`));
        if (!m) throw new Error(`Missing data-slot=${n}`);
        return m[0];
      };
      if (!slot(1).includes("badge-neutral") || !slot(1).includes(">Inspect<") || !slot(1).includes(">Synced<")) {
        throw new Error("Slot 1 was unexpectedly modified");
      }
      if (!slot(2).includes("badge-warn") || !slot(2).includes(">Elevated<")) {
        throw new Error("Slot 2 badge not updated");
      }
      if (!slot(3).includes(">View Traces<") || !slot(3).includes("badge-neutral")) {
        throw new Error("Slot 3 button not updated cleanly");
      }
      if (!slot(4).includes(">Draining<") || !slot(4).includes(">Inspect<")) {
        throw new Error("Slot 4 status not updated cleanly");
      }
      if (!slot(5).includes(">Synced<") || !slot(6).includes(">Inspect<")) {
        throw new Error("Slots 5/6 unexpectedly modified");
      }
    },
  },

  {
    id: "3-tabs-makefile",
    name: "Tab-Sensitive Makefile + Runner Script",
    setup(dir) {
      writeRel(
        dir,
        "Makefile",
        `.PHONY: all lint test clean

NODE ?= node
MODE ?= dev

all: lint test

lint:
\t$(NODE) runner.mjs --check

test:
\t$(NODE) runner.mjs --mode $(MODE)

clean:
\trm -rf .cache
`,
      );
      writeRel(
        dir,
        "runner.mjs",
        `const args = process.argv.slice(2);
if (args.includes("--check")) {
  console.log("LINT_OK");
  process.exit(0);
}
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "unknown";
const strict = args.includes("--strict");
console.log(JSON.stringify({ mode, strict }));
`,
      );
    },
    prompt:
      "Update Makefile and runner.mjs using the edit tool (preserve literal TAB indentation in Makefile!): (1) in Makefile, add `release` to `.PHONY`, add a `release:` target that runs `$(NODE) runner.mjs --mode prod --strict` (tab-indented), and update `test:` to pass `--strict` as well; (2) in runner.mjs, if `--mode prod` is passed WITHOUT `--strict`, exit with code 1 and print `STRICT_REQUIRED` to stderr. Verify by running `make test` and `make release`.",
    verify(dir) {
      const mk = fs.readFileSync(path.join(dir, "Makefile"), "utf8");
      if (!/\n\t\$\(NODE\) runner\.mjs --mode prod --strict/.test(mk)) {
        throw new Error("Makefile release recipe missing tab indentation or command");
      }
      const outTest = execSync("make -s test", { cwd: dir, encoding: "utf8" }).trim();
      const parsedTest = JSON.parse(outTest);
      if (parsedTest.mode !== "dev" || parsedTest.strict !== true) {
        throw new Error(`Unexpected make test output: ${outTest}`);
      }
      const outRel = execSync("make -s release", { cwd: dir, encoding: "utf8" }).trim();
      const parsedRel = JSON.parse(outRel);
      if (parsedRel.mode !== "prod" || parsedRel.strict !== true) {
        throw new Error(`Unexpected make release output: ${outRel}`);
      }
      let failed = false;
      try {
        execSync("node runner.mjs --mode prod", { cwd: dir, stdio: "pipe" });
      } catch (e) {
        failed = e.status === 1 && String(e.stderr || "").includes("STRICT_REQUIRED");
      }
      if (!failed) throw new Error("runner.mjs did not fail with STRICT_REQUIRED on prod without --strict");
    },
  },

  {
    id: "4-multi-file-api",
    name: "3-File Cross-Module API Signature Refactor",
    setup(dir) {
      writeRel(
        dir,
        "src/money.mjs",
        `const SYMBOLS = { USD: "$", EUR: "€", GBP: "£" };

export function formatAmount(cents) {
  if (!Number.isInteger(cents)) {
    throw new TypeError("cents must be an integer");
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return \`\${sign}\${SYMBOLS.USD}\${whole}.\${frac}\`;
}
`,
      );
      writeRel(
        dir,
        "src/receipt.mjs",
        `import { formatAmount } from "./money.mjs";

export function renderReceipt(order) {
  const lines = [\`Order #\${order.id}\`];
  let total = 0;
  for (const item of order.items) {
    total += item.cents;
    lines.push(\`- \${item.name}: \${formatAmount(item.cents)}\`);
  }
  lines.push(\`Total: \${formatAmount(total)}\`);
  return lines.join("\\n");
}
`,
      );
      writeRel(
        dir,
        "src/summary.mjs",
        `import { formatAmount } from "./money.mjs";

export function summarizeOrders(orders) {
  const grandTotal = orders.reduce((acc, o) => {
    return acc + o.items.reduce((s, it) => s + it.cents, 0);
  }, 0);
  const currency = orders[0]?.currency || "USD";
  return \`\${orders.length} order(s), total \${formatAmount(grandTotal)} (\${currency})\`;
}
`,
      );
      writeRel(
        dir,
        "test.mjs",
        `import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAmount } from "./src/money.mjs";
import { renderReceipt } from "./src/receipt.mjs";
import { summarizeOrders } from "./src/summary.mjs";

test("formatAmount supports currency with USD default and validates unknown currency", () => {
  assert.equal(formatAmount(1250), "$12.50");
  assert.equal(formatAmount(1250, "EUR"), "€12.50");
  assert.equal(formatAmount(-505, "GBP"), "-£5.05");
  assert.throws(() => formatAmount(100, "ZZZ"), /Unsupported currency/i);
});

test("renderReceipt uses order.currency", () => {
  const txt = renderReceipt({ id: 7, currency: "EUR", items: [{ name: "Book", cents: 1999 }] });
  assert.match(txt, /€19\.99/);
});

test("summarizeOrders formats grand total with currency", () => {
  const s = summarizeOrders([{ id: 1, currency: "GBP", items: [{ name: "Tea", cents: 450 }] }]);
  assert.equal(s, "1 order(s), total £4.50 (GBP)");
});
`,
      );
    },
    prompt:
      'Update src/money.mjs, src/receipt.mjs, and src/summary.mjs using the edit tool so `node --test test.mjs` passes: add an optional `currency = "USD"` second parameter to `formatAmount(cents, currency = "USD")` (throwing Error("Unsupported currency: ...") if not in SYMBOLS), and pass `order.currency` / `currency` from receipt.mjs and summary.mjs. Run `node --test test.mjs` to verify.',
    verify(dir) {
      execSync("node --test test.mjs", { cwd: dir, stdio: "pipe" });
    },
  },

  {
    id: "5-stateful-parser",
    name: "Stateful Formula Evaluator Edge Cases",
    setup(dir) {
      writeRel(
        dir,
        "evaluator.mjs",
        `/**
 * Recursive-descent formula evaluator with named cell references and cycle detection.
 */

export function tokenize(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let num = "";
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        num += expr[i++];
      }
      tokens.push({ type: "num", value: Number(num) });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let id = "";
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) {
        id += expr[i++];
      }
      tokens.push({ type: "id", value: id });
      continue;
    }
    if ("+-*/()".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(\`Unexpected character: \${ch}\`);
  }
  return tokens;
}

export function evaluateSheet(cells) {
  const memo = new Map();
  const visiting = new Set();

  function evalCell(name) {
    if (memo.has(name)) return memo.get(name);
    if (!(name in cells)) {
      throw new Error(\`Unknown cell: \${name}\`);
    }
    // BUG 1: cycle check does not include the full cycle path in the error message
    // Expected format: "Circular dependency: a -> b -> a"
    if (visiting.has(name)) {
      throw new Error("Circular dependency");
    }
    visiting.add(name);
    const raw = cells[name];
    let val;
    if (typeof raw === "number") {
      val = raw;
    } else if (typeof raw === "string" && raw.startsWith("=")) {
      val = evalExpr(raw.slice(1));
    } else {
      val = Number(raw);
    }
    visiting.delete(name);
    memo.set(name, val);
    return val;
  }

  function evalExpr(expr) {
    const tokens = tokenize(expr);
    let pos = 0;

    function peek() {
      return tokens[pos];
    }
    function consume() {
      return tokens[pos++];
    }

    function parseAddSub() {
      let left = parseMulDiv();
      while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
        const op = consume().value;
        const right = parseMulDiv();
        left = op === "+" ? left + right : left - right;
      }
      return left;
    }

    function parseMulDiv() {
      let left = parsePrimary();
      while (peek()?.type === "op" && (peek().value === "*" || peek().value === "/")) {
        const op = consume().value;
        const right = parsePrimary();
        if (op === "/" && right === 0) throw new Error("Division by zero");
        left = op === "*" ? left * right : left / right;
      }
      return left;
    }

    // BUG 2: unary minus (e.g., "-income", "-(a + b)", "10 * -2") is not handled!
    function parsePrimary() {
      const tok = peek();
      if (!tok) throw new Error("Unexpected end of expression");
      if (tok.type === "num") {
        consume();
        return tok.value;
      }
      if (tok.type === "id") {
        consume();
        return evalCell(tok.value);
      }
      if (tok.type === "op" && tok.value === "(") {
        consume();
        const inner = parseAddSub();
        if (peek()?.value !== ")") throw new Error("Missing closing parenthesis");
        consume();
        return inner;
      }
      throw new Error(\`Unexpected token: \${tok.value}\`);
    }

    const result = parseAddSub();
    if (pos < tokens.length) {
      throw new Error(\`Trailing token: \${tokens[pos].value}\`);
    }
    return result;
  }

  const out = {};
  for (const key of Object.keys(cells)) {
    out[key] = evalCell(key);
  }
  return out;
}
`,
      );
      writeRel(
        dir,
        "test_evaluator.mjs",
        `import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateSheet } from "./evaluator.mjs";

test("handles unary minus in expressions", () => {
  const res = evaluateSheet({
    income: 1000,
    loss: "=-income",
    scaled: "=10 * -2",
    nested: "=-(income - 250)",
    doubleNeg: "=--5",
  });
  assert.equal(res.loss, -1000);
  assert.equal(res.scaled, -20);
  assert.equal(res.nested, -750);
  assert.equal(res.doubleNeg, 5);
});

test("reports exact cycle path on circular dependencies", () => {
  assert.throws(
    () => evaluateSheet({ a: "=b + 1", b: "=c + 1", c: "=a + 1" }),
    /Circular dependency: a -> b -> c -> a/,
  );
  assert.throws(
    () => evaluateSheet({ x: 10, a: "=b", b: "=a" }),
    /Circular dependency: a -> b -> a/,
  );
});
`,
      );
    },
    prompt:
      "Fix the 2 bugs in evaluator.mjs so `node --test test_evaluator.mjs` passes: (1) include the exact cycle path starting from the repeated cell (e.g., `Circular dependency: a -> b -> c -> a`), and (2) support unary minus (including chained unary minus like `--5` and `-(a - b)`). Use the edit tool and run `node --test test_evaluator.mjs` to verify.",
    verify(dir) {
      execSync("node --test test_evaluator.mjs", { cwd: dir, stdio: "pipe" });
    },
  },
];

// ---------------------------------------------------------------------------
// Headless Pi Runner + NDJSON Metric Extractor
// ---------------------------------------------------------------------------
function discoverProviderExtensions() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const settingsPath = path.join(agentDir, "settings.json");
  try {
    const s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const exts = Array.isArray(s.extensions) ? s.extensions : [];
    return exts.filter(
      (e) =>
        typeof e === "string" &&
        !e.startsWith("-") &&
        !e.startsWith("+") &&
        !e.includes("workflow-gate") &&
        !e.includes("hashline-edit") &&
        !e.includes("lazy-browser-tools") &&
        fs.existsSync(e),
    );
  } catch {
    return [];
  }
}

async function runPiArm(armName, task, cwd, model, thinking, providerExts) {
  const args = [
    "--no-extensions",
    ...providerExts.flatMap((p) => ["-e", p]),
    ...(armName === "hashline" ? ["-e", HASHLINE_EXT] : []),
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--no-session",
    "--mode",
    "json",
    "--model",
    model,
    "--thinking",
    thinking,
    "-p",
    task.prompt,
  ];

  const env = {
    ...process.env,
    PI_HASHLINE: armName === "hashline" ? "1" : "0",
    PI_WORKFLOW_GATE_DISABLED: "1",
  };

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const proc = spawn("pi", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const metrics = {
      arm: armName,
      taskId: task.id,
      taskName: task.name,
      exitCode: -1,
      verified: false,
      verifyError: null,
      wallMs: 0,
      turns: 0,
      editCalls: 0,
      editErrors: 0,
      readCalls: 0,
      bashCalls: 0,
      writeCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      editErrorSamples: [],
    };

    let stdoutBuf = "";
    let stderrBuf = "";
    const seenToolResults = new Set();

    const processLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }

      if (ev.type === "message_end" && ev.message) {
        const msg = ev.message;
        if (msg.role === "assistant") {
          metrics.turns += 1;
          const u = msg.usage;
          if (u) {
            metrics.inputTokens += u.input || 0;
            metrics.outputTokens += u.output || 0;
            metrics.cacheReadTokens += u.cacheRead || 0;
            metrics.cacheWriteTokens += u.cacheWrite || 0;
            metrics.costUsd += u.cost?.total || 0;
          }
        } else if (msg.role === "toolResult") {
          const key = msg.toolCallId || `${msg.toolName}:${seenToolResults.size}`;
          if (!seenToolResults.has(key)) {
            seenToolResults.add(key);
            recordToolResult(msg.toolName, Boolean(msg.isError), msg.content);
          }
        }
      } else if (ev.type === "tool_result_end" && ev.message) {
        const msg = ev.message;
        const key = msg.toolCallId || `${msg.toolName}:${seenToolResults.size}`;
        if (!seenToolResults.has(key)) {
          seenToolResults.add(key);
          recordToolResult(msg.toolName, Boolean(msg.isError), msg.content);
        }
      } else if (ev.type === "tool_execution_end") {
        const key = ev.toolCallId || `${ev.toolName}:exec:${seenToolResults.size}`;
        if (!seenToolResults.has(key)) {
          seenToolResults.add(key);
          recordToolResult(ev.toolName, Boolean(ev.isError), ev.result?.content);
        }
      }
    };

    const recordToolResult = (name, isError, content) => {
      if (name === "edit") {
        metrics.editCalls += 1;
        if (isError) {
          metrics.editErrors += 1;
          const txt = Array.isArray(content)
            ? content.map((c) => (c?.type === "text" ? c.text : "")).join(" ")
            : String(content || "");
          metrics.editErrorSamples.push(txt.slice(0, 140));
        }
      } else if (name === "read") {
        metrics.readCalls += 1;
      } else if (name === "bash") {
        metrics.bashCalls += 1;
      } else if (name === "write") {
        metrics.writeCalls += 1;
      }
    };

    const timer = setTimeout(() => {
      proc.kill("SIGTERM");
    }, 180_000);

    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const l of lines) processLine(l);
    });
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
    });

    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) processLine(stdoutBuf);
      metrics.exitCode = code ?? 1;
      metrics.wallMs = Date.now() - startedAt;
      try {
        task.verify(cwd);
        metrics.verified = true;
      } catch (err) {
        metrics.verified = false;
        metrics.verifyError = String(err?.message || err).slice(0, 200);
      }
      if (!metrics.verified && stderrBuf.trim()) {
        metrics.stderrTail = stderrBuf.trim().slice(-300);
      }
      resolve(metrics);
    });
  });
}

function summarizeArm(rows) {
  const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const passed = rows.filter((r) => r.verified).length;
  const editCalls = sum("editCalls");
  const editErrors = sum("editErrors");
  return {
    tasks: rows.length,
    passed,
    passRatePct: Number(((passed / rows.length) * 100).toFixed(1)),
    turns: sum("turns"),
    readCalls: sum("readCalls"),
    editCalls,
    editErrors,
    editErrorRatePct: editCalls > 0 ? Number(((editErrors / editCalls) * 100).toFixed(1)) : 0,
    writeCalls: sum("writeCalls"),
    inputTokens: sum("inputTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    outputTokens: sum("outputTokens"),
    costUsd: Number(sum("costUsd").toFixed(5)),
    wallSec: Number((sum("wallMs") / 1000).toFixed(1)),
  };
}

async function main() {
  const { model, outPath, thinking } = parseArgs(process.argv.slice(2));
  const providerExts = discoverProviderExtensions();
  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hashline-bench-"));
  console.log(`Running 5-task A/B Hashline benchmark on ${model} (thinking=${thinking})`);
  if (providerExts.length > 0) console.log(`Provider extensions: ${providerExts.join(", ")}`);
  console.log(`Workspaces: ${benchRoot}\n`);

  const results = { model, thinking, timestamp: new Date().toISOString(), stock: [], hashline: [] };

  try {
    for (const task of TASKS) {
      for (const arm of ["stock", "hashline"]) {
        const taskDir = path.join(benchRoot, arm, task.id);
        fs.mkdirSync(taskDir, { recursive: true });
        task.setup(taskDir);
        process.stdout.write(`  [${arm.padEnd(8)}] ${task.id.padEnd(18)} ... `);
        const m = await runPiArm(arm, task, taskDir, model, thinking, providerExts);
        results[arm].push(m);
        console.log(
          `${m.verified ? "PASS" : "FAIL"} | edits=${m.editCalls} (err=${m.editErrors}) | outTok=${m.outputTokens} | ${(m.wallMs / 1000).toFixed(1)}s | $${m.costUsd.toFixed(4)}`,
        );
        if (!m.verified && m.verifyError) {
          console.log(`             verify error: ${m.verifyError}`);
        }
      }
    }
  } finally {
    fs.rmSync(benchRoot, { recursive: true, force: true });
  }

  const sStock = summarizeArm(results.stock);
  const sHash = summarizeArm(results.hashline);
  results.summary = { stock: sStock, hashline: sHash };

  const pctDelta = (a, b) => (a === 0 ? "n/a" : `${(((b - a) / a) * 100).toFixed(1)}%`);

  console.log("\n=== A/B BENCHMARK SUMMARY ===");
  console.log(`Model: ${model} (thinking=${thinking})`);
  console.log(
    `Pass rate:     stock ${sStock.passed}/${sStock.tasks} (${sStock.passRatePct}%)  vs  hashline ${sHash.passed}/${sHash.tasks} (${sHash.passRatePct}%)`,
  );
  console.log(
    `Edit calls:    stock ${sStock.editCalls} (err=${sStock.editErrors}, ${sStock.editErrorRatePct}%)  vs  hashline ${sHash.editCalls} (err=${sHash.editErrors}, ${sHash.editErrorRatePct}%)`,
  );
  console.log(
    `Output tokens: stock ${sStock.outputTokens}  vs  hashline ${sHash.outputTokens} (${pctDelta(sStock.outputTokens, sHash.outputTokens)})`,
  );
  console.log(
    `Input tokens:  stock ${sStock.inputTokens} (cacheRead=${sStock.cacheReadTokens})  vs  hashline ${sHash.inputTokens} (cacheRead=${sHash.cacheReadTokens})`,
  );
  console.log(
    `Total cost:    stock $${sStock.costUsd.toFixed(5)}  vs  hashline $${sHash.costUsd.toFixed(5)} (${pctDelta(sStock.costUsd, sHash.costUsd)})`,
  );
  console.log(
    `Wall time:     stock ${sStock.wallSec}s  vs  hashline ${sHash.wallSec}s (${pctDelta(sStock.wallSec, sHash.wallSec)})`,
  );

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n", "utf8");
    console.log(`\nSaved JSON report to: ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
