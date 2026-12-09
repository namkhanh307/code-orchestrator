import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  PatchApplicationError,
  ScopeViolationError,
  applyChanges,
  applyPatchHunks,
  isSensitivePath,
  resolveSafePath,
} from "../../src/repository/changes.js";
import {
  FileChangeSchema,
  ImplementationResultSchema,
  type ImplementationResult,
} from "../../src/schemas/implementation.js";

test("resolveSafePath resolves valid relative paths, nested paths, and non-.git dotfiles", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-safe-"));

  try {
    assert.equal(
      resolveSafePath(tempRoot, "README.md"),
      path.resolve(tempRoot, "README.md"),
    );
    assert.equal(
      resolveSafePath(tempRoot, path.join("src", "nested", "file.ts")),
      path.resolve(tempRoot, "src", "nested", "file.ts"),
    );
    assert.equal(
      resolveSafePath(tempRoot, ".gitignore"),
      path.resolve(tempRoot, ".gitignore"),
    );
    assert.equal(
      resolveSafePath(tempRoot, ".github/workflows/ci.yml"),
      path.resolve(tempRoot, ".github", "workflows", "ci.yml"),
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("resolveSafePath rejects absolute paths, parent traversal, and .git paths", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-reject-"));

  try {
    const absoluteTarget = path.resolve(tempRoot, "file.txt");
    assert.throws(
      () => resolveSafePath(tempRoot, absoluteTarget),
      /Absolute paths are not allowed/,
    );

    assert.throws(
      () => resolveSafePath(tempRoot, "../outside.txt"),
      /Path escapes repository root/,
    );
    assert.throws(
      () => resolveSafePath(tempRoot, "nested/../../outside.txt"),
      /Path escapes repository root/,
    );

    assert.throws(
      () => resolveSafePath(tempRoot, ".git"),
      /Agents cannot modify the \.git directory/,
    );
    assert.throws(
      () => resolveSafePath(tempRoot, ".git/config"),
      /Agents cannot modify the \.git directory/,
    );
    assert.throws(
      () => resolveSafePath(tempRoot, "src/../.git/HEAD"),
      /Agents cannot modify the \.git directory/,
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("applyChanges handles create, update, delete, and nested directory creation", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-apply-"));

  try {
    await fs.writeFile(path.join(tempRoot, "existing.txt"), "old content", "utf8");
    await fs.writeFile(path.join(tempRoot, "to-delete.txt"), "delete me", "utf8");

    const implementation: ImplementationResult = {
      summary: "Apply create, update, delete, and nested directory changes",
      changes: [
        {
          operation: "create",
          path: "created.txt",
          content: "hello world",
        },
        {
          operation: "create",
          path: "nested/dir/deep.ts",
          content: "export const deep = true;\n",
        },
        {
          operation: "update",
          path: "existing.txt",
          content: "new content",
        },
        {
          operation: "delete",
          path: "to-delete.txt",
        },
        {
          operation: "delete",
          path: "missing-file.txt",
        },
      ],
      validationCommands: [],
      concerns: [],
    };

    await applyChanges(tempRoot, implementation);

    assert.equal(
      await fs.readFile(path.join(tempRoot, "created.txt"), "utf8"),
      "hello world",
    );
    assert.equal(
      await fs.readFile(path.join(tempRoot, "nested", "dir", "deep.ts"), "utf8"),
      "export const deep = true;\n",
    );
    assert.equal(
      await fs.readFile(path.join(tempRoot, "existing.txt"), "utf8"),
      "new content",
    );
    await assert.rejects(() => fs.access(path.join(tempRoot, "to-delete.txt")));
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("applyChanges rejects unsafe paths without mutating target files", async () => {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-unsafe-"));
  const repoRoot = path.join(tempBase, "repo");

  try {
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    const gitConfigPath = path.join(repoRoot, ".git", "config");
    await fs.writeFile(gitConfigPath, "original-git-config", "utf8");

    await assert.rejects(
      () =>
        applyChanges(repoRoot, {
          summary: "Attempt absolute path write",
          changes: [
            {
              operation: "create",
              path: path.resolve(repoRoot, "abs.txt"),
              content: "nope",
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      /Absolute paths are not allowed/,
    );
    await assert.rejects(() => fs.access(path.join(repoRoot, "abs.txt")));

    await assert.rejects(
      () =>
        applyChanges(repoRoot, {
          summary: "Attempt traversal write",
          changes: [
            {
              operation: "create",
              path: "../escape.txt",
              content: "nope",
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      /Path escapes repository root/,
    );
    await assert.rejects(() => fs.access(path.join(tempBase, "escape.txt")));

    await assert.rejects(
      () =>
        applyChanges(repoRoot, {
          summary: "Attempt .git modification",
          changes: [
            {
              operation: "update",
              path: ".git/config",
              content: "corrupted",
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      /Agents cannot modify the \.git directory/,
    );
    assert.equal(await fs.readFile(gitConfigPath, "utf8"), "original-git-config");
  } finally {
    await fs.rm(tempBase, { recursive: true, force: true });
  }
});

test("isSensitivePath and resolveSafePath block secrets while allowing templates and normal source", () => {
  assert.equal(isSensitivePath(".env"), true);
  assert.equal(isSensitivePath(".env.local"), true);
  assert.equal(isSensitivePath("server/appsettings.Production.json"), true);
  assert.equal(isSensitivePath("certs/server.pem"), true);
  assert.equal(isSensitivePath("keys/id_rsa"), true);
  assert.equal(isSensitivePath("secrets.json"), true);

  assert.equal(isSensitivePath(".env.example"), false);
  assert.equal(isSensitivePath("appsettings.example.json"), false);
  assert.equal(isSensitivePath("src/auth/secret-manager.ts"), false);

  assert.throws(
    () => resolveSafePath("/tmp/repo", ".env"),
    /Sensitive files cannot be accessed/,
  );
  assert.throws(
    () => resolveSafePath("/tmp/repo", "C:foo.txt"),
    /Colon or drive-qualified/,
  );
});

test("applyChanges rejects directory junctions and enforces ownedPaths atomically", async () => {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-guard-"));
  const repoRoot = path.join(tempBase, "repo");
  const externalDir = path.join(tempBase, "outside");

  try {
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });
    await fs.symlink(externalDir, path.join(repoRoot, "linked"), "junction");

    await assert.rejects(
      () =>
        applyChanges(repoRoot, {
          summary: "Attempt junction write",
          changes: [
            {
              operation: "create",
              path: "linked/pwn.txt",
              content: "nope",
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      /Linked paths/,
    );
    await assert.rejects(() => fs.access(path.join(externalDir, "pwn.txt")));

    // Atomic ownedPaths validation: first file is in-scope, second is out-of-scope -> neither written
    await assert.rejects(
      () =>
        applyChanges(
          repoRoot,
          {
            summary: "Out of scope edit",
            changes: [
              {
                operation: "create",
                path: "src/allowed.ts",
                content: "export const ok = true;\n",
              },
              {
                operation: "create",
                path: "src/forbidden.ts",
                content: "export const bad = true;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          },
          { ownedPaths: ["src/allowed.ts"] },
        ),
      ScopeViolationError,
    );
    await assert.rejects(() => fs.access(path.join(repoRoot, "src", "allowed.ts")));
    await assert.rejects(() => fs.access(path.join(repoRoot, "src", "forbidden.ts")));

    // Explicit empty ownedPaths: [] treats step as read-only and rejects non-empty changes
    await assert.rejects(
      () =>
        applyChanges(
          repoRoot,
          {
            summary: "Unexpected write in read-only step",
            changes: [
              {
                operation: "create",
                path: "src/unexpected.ts",
                content: "export const nope = true;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          },
          { ownedPaths: [] },
        ),
      ScopeViolationError,
    );
    await assert.rejects(() => fs.access(path.join(repoRoot, "src", "unexpected.ts")));

    // Explicit empty ownedPaths: [] permits empty changes: []
    await applyChanges(
      repoRoot,
      {
        summary: "Read-only observation",
        changes: [],
        validationCommands: [],
        concerns: [],
      },
      { ownedPaths: [] },
    );
  } finally {
    await fs.rm(tempBase, { recursive: true, force: true });
  }
});

test("FileChangeSchema and ImplementationResultSchema validate patch hunks and reject empty hunks or search", () => {
  const valid = ImplementationResultSchema.parse({
    summary: "Patch a file",
    changes: [
      {
        operation: "patch",
        path: "src/example.ts",
        hunks: [{ search: "oldValue", replace: "newValue" }],
      },
    ],
    validationCommands: [],
    concerns: [],
  });
  assert.equal(valid.changes[0]?.operation, "patch");

  assert.throws(() =>
    FileChangeSchema.parse({
      operation: "patch",
      path: "src/example.ts",
      hunks: [],
    }),
  );

  assert.throws(() =>
    FileChangeSchema.parse({
      operation: "patch",
      path: "src/example.ts",
      hunks: [{ search: "", replace: "x" }],
    }),
  );
});

test("applyChanges applies single and multi-hunk sequential patches and preserves CRLF", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-patch-"));

  try {
    const lfPath = path.join(tempRoot, "lf.ts");
    await fs.writeFile(
      lfPath,
      "export const a = 1;\nexport const b = 2;\n",
      "utf8",
    );

    await applyChanges(tempRoot, {
      summary: "Single and sequential multi-hunk patch",
      changes: [
        {
          operation: "patch",
          path: "lf.ts",
          hunks: [
            { search: "const a = 1;", replace: "const a = 10;" },
            { search: "const a = 10;\nexport const b = 2;", replace: "const a = 10;\nexport const b = 20;" },
          ],
        },
      ],
      validationCommands: [],
      concerns: [],
    });

    assert.equal(
      await fs.readFile(lfPath, "utf8"),
      "export const a = 10;\nexport const b = 20;\n",
    );

    const crlfPath = path.join(tempRoot, "crlf.ts");
    await fs.writeFile(
      crlfPath,
      "line1\r\nline2\r\nline3\r\n",
      "utf8",
    );

    await applyChanges(tempRoot, {
      summary: "Preserve CRLF line endings",
      changes: [
        {
          operation: "patch",
          path: "crlf.ts",
          hunks: [
            { search: "line1\nline2", replace: "line1\nupdatedLine2" },
          ],
        },
      ],
      validationCommands: [],
      concerns: [],
    });

    assert.equal(
      await fs.readFile(crlfPath, "utf8"),
      "line1\r\nupdatedLine2\r\nline3\r\n",
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("applyChanges composes same-file batches sequentially (patch+patch, create+patch, delete+patch)", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-batch-"));

  try {
    const existingPath = path.join(tempRoot, "existing.ts");
    await fs.writeFile(existingPath, "const x = 1;\n", "utf8");

    await applyChanges(tempRoot, {
      summary: "Compose patch+patch and create+patch",
      changes: [
        {
          operation: "patch",
          path: "existing.ts",
          hunks: [{ search: "const x = 1;", replace: "const x = 2;" }],
        },
        {
          operation: "patch",
          path: "existing.ts",
          hunks: [{ search: "const x = 2;", replace: "const x = 3;" }],
        },
        {
          operation: "create",
          path: "created.ts",
          content: "export const v = 0;\n",
        },
        {
          operation: "patch",
          path: "created.ts",
          hunks: [{ search: "v = 0", replace: "v = 42" }],
        },
      ],
      validationCommands: [],
      concerns: [],
    });

    assert.equal(await fs.readFile(existingPath, "utf8"), "const x = 3;\n");
    assert.equal(
      await fs.readFile(path.join(tempRoot, "created.ts"), "utf8"),
      "export const v = 42;\n",
    );

    await assert.rejects(
      () =>
        applyChanges(tempRoot, {
          summary: "Delete then patch same file",
          changes: [
            {
              operation: "delete",
              path: "existing.ts",
            },
            {
              operation: "patch",
              path: "existing.ts",
              hunks: [{ search: "const x = 3;", replace: "const x = 4;" }],
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      PatchApplicationError,
    );
    // Original file must remain intact on disk because delete+patch failed atomically
    assert.equal(await fs.readFile(existingPath, "utf8"), "const x = 3;\n");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("applyChanges throws PatchApplicationError on missing, ambiguous, or non-existent target without modifying disk", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-changes-patch-err-"));

  try {
    const targetPath = path.join(tempRoot, "target.ts");
    const initial = "repeat\nrepeat\nunique\n";
    await fs.writeFile(targetPath, initial, "utf8");

    // Ambiguous search block after an earlier valid create in the same batch
    await assert.rejects(
      () =>
        applyChanges(tempRoot, {
          summary: "Ambiguous hunk",
          changes: [
            {
              operation: "create",
              path: "should-not-exist.ts",
              content: "nope",
            },
            {
              operation: "patch",
              path: "target.ts",
              hunks: [{ search: "repeat", replace: "once" }],
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      PatchApplicationError,
    );
    await assert.rejects(() =>
      fs.access(path.join(tempRoot, "should-not-exist.ts")),
    );
    assert.equal(await fs.readFile(targetPath, "utf8"), initial);

    // Missing search block after an earlier valid update in the same batch
    await assert.rejects(
      () =>
        applyChanges(tempRoot, {
          summary: "Missing hunk",
          changes: [
            {
              operation: "update",
              path: "target.ts",
              content: "modified",
            },
            {
              operation: "patch",
              path: "target.ts",
              hunks: [{ search: "nonexistent", replace: "x" }],
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      PatchApplicationError,
    );
    assert.equal(await fs.readFile(targetPath, "utf8"), initial);

    // Patching a non-existent file
    await assert.rejects(
      () =>
        applyChanges(tempRoot, {
          summary: "Missing file",
          changes: [
            {
              operation: "patch",
              path: "does-not-exist.ts",
              hunks: [{ search: "a", replace: "b" }],
            },
          ],
          validationCommands: [],
          concerns: [],
        }),
      PatchApplicationError,
    );

    // Direct applyPatchHunks check
    assert.throws(
      () => applyPatchHunks("a\na\n", [{ search: "a", replace: "b" }], "f.ts"),
      PatchApplicationError,
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
