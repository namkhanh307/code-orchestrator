import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ScopeViolationError,
  applyChanges,
  isSensitivePath,
  resolveSafePath,
} from "../../src/repository/changes.js";
import type { ImplementationResult } from "../../src/schemas/implementation.js";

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
  } finally {
    await fs.rm(tempBase, { recursive: true, force: true });
  }
});
