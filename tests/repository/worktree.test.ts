import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  commitWorktreeChanges,
  createWorktree,
  getWorktreeDiff,
  removeWorktree,
} from "../../src/repository/worktree.js";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(): Promise<string> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-wt-"));
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["config", "user.name", "Test User"], {
    cwd: repoDir,
  });
  await fs.writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

test("createWorktree, getWorktreeDiff, and removeWorktree isolate changes from main repo", async () => {
  const repoDir = await initTempGitRepo();
  const handle = await createWorktree(repoDir, "run-123");

  assert.equal(handle.branch, "agent/run-123");
  assert.equal(
    handle.worktreePath,
    path.join(repoDir, ".worktrees", "run-123"),
  );

  // Create a new untracked file and modify an existing file in the worktree
  await fs.writeFile(
    path.join(handle.worktreePath, "README.md"),
    "# Updated in Worktree\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(handle.worktreePath, "new-file.ts"),
    "export const x = 1;\n",
    "utf8",
  );

  const diff = await getWorktreeDiff(handle.worktreePath);
  assert.match(diff.stat, /README\.md/);
  assert.match(diff.stat, /new-file\.ts/);
  assert.match(diff.diff, /Updated in Worktree/);
  assert.match(diff.diff, /export const x = 1;/);

  // Main repo README must remain untouched
  const mainReadme = await fs.readFile(path.join(repoDir, "README.md"), "utf8");
  assert.equal(mainReadme, "# Test Repo\n");

  await removeWorktree(handle);
});

test("commitWorktreeChanges commits worktree changes onto agent branch without mutating main repo", async () => {
  const repoDir = await initTempGitRepo();
  const handle = await createWorktree(repoDir, "run-commit");

  try {
    await fs.writeFile(
      path.join(handle.worktreePath, "feature.ts"),
      "export const feature = 42;\n",
      "utf8",
    );

    const firstCommit = await commitWorktreeChanges(
      handle.worktreePath,
      "orchestrator(run-commit): add feature",
    );
    assert.equal(firstCommit.committed, true);
    assert.ok(firstCommit.commitHash && firstCommit.commitHash.length > 0);

    const diffRes = await execFileAsync(
      "git",
      ["diff", `HEAD..${handle.branch}`],
      { cwd: repoDir },
    );
    assert.match(diffRes.stdout, /feature\.ts/);
    assert.match(diffRes.stdout, /export const feature = 42;/);

    // Main working tree remains clean and untouched
    await assert.rejects(() => fs.access(path.join(repoDir, "feature.ts")));

    // Second call with no further changes should be a no-op
    const secondCommit = await commitWorktreeChanges(
      handle.worktreePath,
      "orchestrator(run-commit): noop",
    );
    assert.equal(secondCommit.committed, false);
    assert.equal(secondCommit.commitHash, undefined);
  } finally {
    await removeWorktree(handle);
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
