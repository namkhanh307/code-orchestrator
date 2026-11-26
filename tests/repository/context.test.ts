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
