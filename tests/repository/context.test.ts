import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  collectRepositoryContext,
  collectScopedRepositoryContext,
} from "../../src/repository/context.js";

test("collectRepositoryContext prioritizes src and tests over plan docs and ignores worktrees/memory", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-"));

  try {
    await fs.mkdir(path.join(tempRoot, "src"), { recursive: true });
    await fs.mkdir(path.join(tempRoot, "tests"), { recursive: true });
    await fs.mkdir(path.join(tempRoot, "docs", "superpowers", "plans"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".worktrees", "run-1", "src"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "runs"), {
      recursive: true,
    });

    await fs.writeFile(path.join(tempRoot, "AGENTS.md"), "# Agents\n", "utf8");
    await fs.writeFile(
      path.join(tempRoot, "package.json"),
      '{"name":"demo"}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "src", "index.ts"),
      "export const main = 1;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "src", "styles.css"),
      ".navbar { position: sticky; }\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "src", "styles.scss"),
      "$brand: red;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "tests", "index.test.ts"),
      "import assert from 'node:assert';\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "docs", "superpowers", "plans", "large-plan.md"),
      "x".repeat(2500),
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".worktrees", "run-1", "src", "ignored.ts"),
      "export const ignored = true;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "memory.json"),
      '{"entries":["secret"]}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "runs", "run-1.json"),
      '{"runId":"run-1"}\n',
      "utf8",
    );

    const truncatedCtx = await collectRepositoryContext(tempRoot, 900);
    assert.equal(truncatedCtx.truncated, true);
    assert.ok(truncatedCtx.files.includes("AGENTS.md"));
    assert.ok(truncatedCtx.files.includes("package.json"));
    assert.ok(truncatedCtx.files.includes("src/index.ts"));
    assert.ok(truncatedCtx.files.includes("tests/index.test.ts"));
    assert.equal(
      truncatedCtx.files.includes("docs/superpowers/plans/large-plan.md"),
      false,
    );

    const fullCtx = await collectRepositoryContext(tempRoot, 50_000);
    assert.equal(
      fullCtx.files.some((file) => file.includes(".worktrees")),
      false,
    );
    assert.equal(
      fullCtx.files.some((file) => file.includes("memory.json")),
      false,
    );
    assert.equal(
      fullCtx.files.some((file) => file.includes("runs/")),
      false,
    );
    assert.ok(fullCtx.files.includes("src/styles.css"));
    assert.ok(fullCtx.files.includes("src/styles.scss"));

    // Add an unrelated file and verify scoped context includes tree + focused/anchor files only
    await fs.writeFile(
      path.join(tempRoot, "src", "unrelated.ts"),
      "export const unrelatedBodyMarker = 'SHOULD_NOT_APPEAR_IN_SCOPED_BODY';\n",
      "utf8",
    );
    const scoped = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 50_000,
      focusPaths: ["src/index.ts"],
    });
    assert.match(scoped.content, /REPOSITORY FILE TREE \(paths only\)/);
    assert.match(scoped.content, /- src\/unrelated\.ts/);
    assert.equal(scoped.content.includes("SHOULD_NOT_APPEAR_IN_SCOPED_BODY"), false);
    assert.ok(scoped.files.includes("src/index.ts"));
    assert.ok(scoped.files.includes("AGENTS.md"));
    assert.ok(scoped.files.includes("package.json"));
    assert.equal(scoped.files.includes("src/unrelated.ts"), false);

    // Empty focusPaths falls back to full repository context collection
    const fallback = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 50_000,
      focusPaths: [],
    });
    assert.ok(fallback.files.includes("src/unrelated.ts"));
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("collectScopedRepositoryContext discovers explicit dot-directory focusPaths while keeping internal state and sensitive files excluded", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-dots-"));

  try {
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "discovery"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "runs"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "plans"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "memory"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".github", "workflows"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, ".git"), { recursive: true });

    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "discovery", "evidence.md"),
      "# Evidence\nCONTRACT_EVIDENCE_MARKER\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "discovery", "blob.bin"),
      Buffer.from([0x00, 0x01, 0x02]),
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "runs", "r1.json"),
      '{"secretRun":true}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "plans", "p1.json"),
      '{"secretPlan":true}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "memory", "m1.md"),
      "# Secret memory\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "memory.json"),
      '{"entries":[]}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "garf-index.json"),
      '{"nodes":[]}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".github", "workflows", "ci.yml"),
      "name: CI\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".env"),
      "API_KEY=supersecret\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, ".git", "config"),
      "[core]\n\tbare = false\n",
      "utf8",
    );

    const scoped = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 50_000,
      focusPaths: [
        ".code-orchestrator/discovery",
        ".github/workflows/ci.yml",
        ".code-orchestrator",
        ".env",
        ".git/config",
        "../outside.txt",
      ],
    });

    assert.ok(scoped.files.includes(".code-orchestrator/discovery/evidence.md"));
    assert.ok(scoped.files.includes(".github/workflows/ci.yml"));
    assert.match(scoped.content, /CONTRACT_EVIDENCE_MARKER/);
    assert.match(scoped.content, /- \.code-orchestrator\/discovery\/evidence\.md/);

    for (const forbidden of [
      ".code-orchestrator/discovery/blob.bin",
      ".code-orchestrator/runs/r1.json",
      ".code-orchestrator/plans/p1.json",
      ".code-orchestrator/memory/m1.md",
      ".code-orchestrator/memory.json",
      ".code-orchestrator/garf-index.json",
      ".env",
      ".git/config",
    ]) {
      assert.equal(
        scoped.files.includes(forbidden),
        false,
        `Should exclude ${forbidden}`,
      );
      assert.equal(
        scoped.content.includes(forbidden),
        false,
        `Content should not include ${forbidden}`,
      );
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("collectRepositoryContext and collectScopedRepositoryContext include .sql files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-sql-"));

  try {
    await fs.mkdir(path.join(tempRoot, "database"), { recursive: true });
    await fs.writeFile(
      path.join(tempRoot, "database", "SeedDatabase.sql"),
      "CREATE TABLE Contracts (Id INT PRIMARY KEY);\n",
      "utf8",
    );

    const fullCtx = await collectRepositoryContext(tempRoot, 50_000);
    assert.ok(fullCtx.files.includes("database/SeedDatabase.sql"));
    assert.match(fullCtx.content, /CREATE TABLE Contracts/);

    const scoped = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 50_000,
      focusPaths: ["database"],
    });
    assert.ok(scoped.files.includes("database/SeedDatabase.sql"));
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("collectScopedRepositoryContext prioritizes priorityPaths over broad contextFiles and README.md", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-prio-"));

  try {
    await fs.mkdir(path.join(tempRoot, ".code-orchestrator", "discovery"), {
      recursive: true,
    });
    await fs.mkdir(path.join(tempRoot, "client"), { recursive: true });
    await fs.mkdir(path.join(tempRoot, "database"), { recursive: true });

    await fs.writeFile(
      path.join(tempRoot, ".code-orchestrator", "discovery", "evidence.md"),
      "# Priority Evidence\nEVIDENCE_BODY\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "client", "README.md"),
      `# Client\n${"R".repeat(800)}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "client", "a.tsx"),
      `export const A = "${"X".repeat(800)}";\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "database", "SeedDatabase.sql"),
      `SELECT '${"S".repeat(800)}';\n`,
      "utf8",
    );

    const scoped = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 1_200,
      maxTreeCharacters: 400,
      priorityPaths: [
        ".code-orchestrator/discovery",
        ".code-orchestrator/discovery/evidence.md",
      ],
      focusPaths: [".code-orchestrator/discovery", "client", "database"],
    });

    assert.equal(scoped.truncated, true);
    assert.ok(scoped.files.includes(".code-orchestrator/discovery/evidence.md"));
    assert.match(scoped.content, /EVIDENCE_BODY/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("collectScopedRepositoryContext distributes focus directories round-robin and demotes README.md", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-rr-"));

  try {
    await fs.mkdir(path.join(tempRoot, "alpha"), { recursive: true });
    await fs.mkdir(path.join(tempRoot, "beta"), { recursive: true });
    await fs.mkdir(path.join(tempRoot, "gamma"), { recursive: true });

    await fs.writeFile(
      path.join(tempRoot, "alpha", "README.md"),
      `# Alpha README\n${"R".repeat(600)}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "alpha", "a1.ts"),
      `export const a1 = "${"1".repeat(300)}";\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "alpha", "a2.ts"),
      `export const a2 = "${"2".repeat(300)}";\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "alpha", "a3.ts"),
      `export const a3 = "${"3".repeat(300)}";\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "beta", "b1.cs"),
      `public class B1 { public string S = "${"B".repeat(300)}"; }\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "gamma", "seed.sql"),
      `-- ${"G".repeat(300)}\n`,
      "utf8",
    );

    const scoped = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 1_550,
      maxTreeCharacters: 450,
      focusPaths: ["alpha", "beta", "gamma"],
    });

    assert.equal(scoped.truncated, true);
    assert.ok(scoped.files.includes("alpha/a1.ts"));
    assert.ok(scoped.files.includes("beta/b1.cs"));
    assert.ok(scoped.files.includes("gamma/seed.sql"));
    assert.equal(scoped.files.includes("alpha/a2.ts"), false);
    assert.equal(scoped.files.includes("alpha/README.md"), false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("collectScopedRepositoryContext short-circuits oversized files without starving smaller priority files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ctx-size-"));

  try {
    await fs.mkdir(path.join(tempRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tempRoot, "src", "small.ts"),
      "export const ok = true;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "src", "00-huge.ts"),
      `export const huge = "${"H".repeat(20_000)}";\n`,
      "utf8",
    );

    const scopedWithoutPrio = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 1_500,
      maxTreeCharacters: 400,
      focusPaths: ["src"],
    });

    assert.equal(scopedWithoutPrio.truncated, true);
    assert.ok(scopedWithoutPrio.files.includes("src/small.ts"));
    assert.equal(scopedWithoutPrio.files.includes("src/00-huge.ts"), false);

    const scopedWithPrio = await collectScopedRepositoryContext(tempRoot, {
      maxCharacters: 1_500,
      maxTreeCharacters: 400,
      priorityPaths: ["src/small.ts"],
      focusPaths: ["src"],
    });

    assert.equal(scopedWithPrio.truncated, true);
    assert.ok(scopedWithPrio.files.includes("src/small.ts"));
    assert.equal(scopedWithPrio.files.includes("src/00-huge.ts"), false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
