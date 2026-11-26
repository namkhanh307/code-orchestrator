import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  collectStepSymbolEdgeContext,
  getRangeContextPacket,
  getSymbolContextPacket,
  type GarfRunner,
} from "../../src/repository/symbol-context.js";

test("getRangeContextPacket returns bounded SHA256 lines, clips EOF, and rejects invalid/sensitive/junction paths", async () => {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sym-range-"));
  const repoRoot = path.join(tempBase, "repo");
  const outsideDir = path.join(tempBase, "outside");

  try {
    await fs.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "src", "flow.ts"),
      [
        "export function calculate(x: number) {",
        "  const y = x + 1;",
        "  return y;",
        "}",
        "// trailing line",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(path.join(repoRoot, ".env"), "SECRET=1\n", "utf8");
    await fs.writeFile(
      path.join(outsideDir, "secret.ts"),
      "export const x = 1;\n",
      "utf8",
    );
    await fs.symlink(outsideDir, path.join(repoRoot, "linked"), "junction");

    const range = await getRangeContextPacket(repoRoot, {
      path: "src/flow.ts",
      startLine: 2,
      endLine: 4,
    });
    assert.equal(range.exitCode, 0);
    assert.match(range.text, /PARTIAL source windows/);
    assert.match(range.text, /SHA256 [A-F0-9]{64}/);
    assert.match(range.text, /L2:   const y = x \+ 1;/);
    assert.match(range.text, /L4: \}/);
    assert.equal(range.text.includes("L1:"), false);

    const clipped = await getRangeContextPacket(repoRoot, {
      path: "src/flow.ts",
      startLine: 3,
      endLine: 500,
    });
    assert.equal(clipped.exitCode, 0);
    assert.match(clipped.text, /EOF: requested end 500 clipped to 5/);
    assert.match(clipped.text, /L5: \/\/ trailing line/);

    const reversed = await getRangeContextPacket(repoRoot, {
      path: "src/flow.ts",
      startLine: 4,
      endLine: 2,
    });
    assert.equal(reversed.exitCode, 1);

    const sensitive = await getRangeContextPacket(repoRoot, {
      path: ".env",
      startLine: 1,
      endLine: 1,
    });
    assert.equal(sensitive.exitCode, 1);

    const junction = await getRangeContextPacket(repoRoot, {
      path: "linked/secret.ts",
      startLine: 1,
      endLine: 1,
    });
    assert.equal(junction.exitCode, 1);
  } finally {
    await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("getSymbolContextPacket reads live worktree source, labels edges, merges windows, and handles ambiguity/errors", async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sym-garf-"));

  try {
    await fs.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "docs"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, ".code-orchestrator"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repoRoot, ".code-orchestrator", "garf-index.json"),
      "{}",
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "src", "calc.ts"),
      [
        "export function calculate(value: number): number {",
        "  return value + 1;",
        "}",
        "// end of calc",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "src", "caller.ts"),
      [
        "import { calculate } from './calc.js';",
        "export const run = () => calculate(5);",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "docs", "calc.md"),
      "# calculate is documented here\n",
      "utf8",
    );

    const runner: GarfRunner = async (args) => {
      if (args[1] === "malformed") {
        return { exitCode: 0, stdout: "{broken", stderr: "" };
      }
      if (args[1] === "fail") {
        return { exitCode: 9, stdout: "", stderr: "SECRET_DIAGNOSTIC" };
      }
      if (args[1] === "missing") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ matches: [] }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          matches: [
            {
              symbol: {
                id: "fn:calculate",
                file: "src/calc.ts",
                line: 1,
                signature: "function calculate(value: number): number",
                snippet: "OBSOLETE CACHED SNIPPET",
              },
              edges: [
                {
                  source: "fn:run",
                  target: "fn:calculate",
                  kind: "calls",
                  file: "src/caller.ts",
                  line: 2,
                },
                // Duplicate overlapping edge in calc.ts
                {
                  source: "fn:calculate",
                  target: "fn:calculate",
                  kind: "references",
                  file: "src/calc.ts",
                  line: 2,
                },
                {
                  source: "",
                  target: "fn:calculate",
                  kind: "references",
                  file: "docs/calc.md",
                  line: 1,
                },
              ],
            },
          ],
        }),
        stderr: "",
      };
    };

    const packet = await getSymbolContextPacket(repoRoot, {
      symbol: "calculate",
      runner,
    });
    assert.equal(packet.exitCode, 0);
    assert.equal(packet.status, "ok");
    assert.equal(packet.text.includes("OBSOLETE CACHED SNIPPET"), false);
    assert.match(packet.text, /L2:\s+return value \+ 1;/);
    assert.match(packet.text, /REL incoming calls: src\/caller\.ts:2/);
    assert.match(packet.text, /REL documentation references: docs\/calc\.md:1/);
    assert.match(packet.text, /export const run = \(\) => calculate\(5\)/);
    // Overlapping windows in src/calc.ts must not duplicate L2 of src/calc.ts
    assert.equal(
      (packet.text.match(/^L2:\s+return value \+ 1;/gm) ?? []).length,
      1,
    );

    const noMatch = await getSymbolContextPacket(repoRoot, {
      symbol: "missing",
      runner,
    });
    assert.equal(noMatch.exitCode, 2);
    assert.equal(noMatch.status, "no_match");

    const malformed = await getSymbolContextPacket(repoRoot, {
      symbol: "malformed",
      runner,
    });
    assert.equal(malformed.exitCode, 1);

    const failed = await getSymbolContextPacket(repoRoot, {
      symbol: "fail",
      runner,
    });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.text.includes("SECRET_DIAGNOSTIC"), false);
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("collectStepSymbolEdgeContext auto-indexes via garf, extracts exported symbols, and degrades cleanly when garf is missing", async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sym-step-"));

  try {
    await fs.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "src", "service.ts"),
      "export function buildReport(): string {\n  return 'ok';\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "src", "consumer.ts"),
      "import { buildReport } from './service.js';\nexport const out = buildReport();\n",
      "utf8",
    );

    const runner: GarfRunner = async (args) => {
      if (args[0] === "index") {
        const outPath = args[args.indexOf("-o") + 1]!;
        await fs.writeFile(path.join(repoRoot, outPath), "{}", "utf8");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          matches: [
            {
              symbol: {
                id: "fn:buildReport",
                file: "src/service.ts",
                line: 1,
                signature: "function buildReport(): string",
              },
              edges: [
                {
                  source: "var:out",
                  target: "fn:buildReport",
                  kind: "calls",
                  file: "src/consumer.ts",
                  line: 2,
                },
              ],
            },
          ],
        }),
        stderr: "",
      };
    };

    const edgeText = await collectStepSymbolEdgeContext(repoRoot, {
      targetPaths: ["src/service.ts"],
      runner,
    });
    assert.match(edgeText, /fn:buildReport/);
    assert.match(edgeText, /REL incoming calls: src\/consumer\.ts:2/);
    assert.match(edgeText, /export const out = buildReport\(\)/);

    const missingGarfRunner: GarfRunner = async () => {
      throw new Error("Garf is unavailable.");
    };
    const emptyText = await collectStepSymbolEdgeContext(repoRoot, {
      targetPaths: ["src/service.ts"],
      runner: missingGarfRunner,
    });
    assert.equal(emptyText, "");
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
