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
  getBranchDiff,
  getCurrentBranch,
  getHeadCommit,
  getWorktreeDiff,
  removeWorktree,
  resetWorktreeUncommitted,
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

test("getHeadCommit, getCurrentBranch, getBranchDiff, and resetWorktreeUncommitted manage branch diffs and cleanups", async () => {
  const repoDir = await initTempGitRepo();
  const handle = await createWorktree(repoDir, "run-branch-reset");

  try {
    const baseCommit = await getHeadCommit(handle.worktreePath);
    assert.match(baseCommit, /^[0-9a-f]{40}$/i);

    const branch = await getCurrentBranch(handle.worktreePath);
    assert.equal(branch, handle.branch);

    await fs.writeFile(
      path.join(handle.worktreePath, "step1.ts"),
      "export const step1 = 1;\n",
      "utf8",
    );
    await commitWorktreeChanges(handle.worktreePath, "step 1");

    await fs.writeFile(
      path.join(handle.worktreePath, "step2.ts"),
      "export const step2 = 2;\n",
      "utf8",
    );
    await commitWorktreeChanges(handle.worktreePath, "step 2");

    await fs.mkdir(path.join(handle.worktreePath, "node_modules", "pkg"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(handle.worktreePath, "node_modules", "pkg", "index.js"),
      "module.exports = {};\n",
      "utf8",
    );

    await fs.writeFile(
      path.join(handle.worktreePath, "step1.ts"),
      "BROKEN EDIT\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(handle.worktreePath, "broken-untracked.ts"),
      "export const broken = true;\n",
      "utf8",
    );

    const beforeReset = await getBranchDiff(handle.worktreePath, baseCommit);
    assert.match(beforeReset.stat, /step1\.ts/);
    assert.match(beforeReset.stat, /step2\.ts/);
    assert.match(beforeReset.stat, /broken-untracked\.ts/);
    assert.match(beforeReset.diff, /BROKEN EDIT/);

    await resetWorktreeUncommitted(handle.worktreePath);

    const restoredStep1 = await fs.readFile(
      path.join(handle.worktreePath, "step1.ts"),
      "utf8",
    );
    assert.equal(
      restoredStep1.replace(/\r\n/g, "\n"),
      "export const step1 = 1;\n",
    );
    await assert.rejects(() =>
      fs.access(path.join(handle.worktreePath, "broken-untracked.ts")),
    );
    await fs.access(
      path.join(handle.worktreePath, "node_modules", "pkg", "index.js"),
    );

    const afterReset = await getBranchDiff(handle.worktreePath, baseCommit);
    assert.match(afterReset.stat, /step1\.ts/);
    assert.match(afterReset.stat, /step2\.ts/);
    assert.doesNotMatch(afterReset.diff, /BROKEN EDIT/);
  } finally {
    await removeWorktree(handle);
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("getWorktreeDiff and getBranchDiff scope diffs to specified paths without marking unrelated untracked files", async () => {
  const repoDir = await initTempGitRepo();

  try {
    const baseCommit = await getHeadCommit(repoDir);

    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "docs"), { recursive: true });
    await fs.mkdir(path.join(repoDir, ".code-orchestrator", "specs"), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(repoDir, "src", "target.ts"),
      "export const target = 1;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repoDir, "docs", "huge.md"),
      "unrelated huge doc\n".repeat(100),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoDir, ".code-orchestrator", "specs", "draft.md"),
      "# Draft Spec\n",
      "utf8",
    );

    const worktreeDiff = await getWorktreeDiff(repoDir, 60_000, [
      "src/target.ts",
    ]);
    assert.match(worktreeDiff.stat, /src\/target\.ts/);
    assert.match(worktreeDiff.diff, /export const target = 1;/);
    assert.doesNotMatch(worktreeDiff.stat, /docs\/huge\.md/);
    assert.doesNotMatch(worktreeDiff.diff, /unrelated huge doc/);
    assert.doesNotMatch(worktreeDiff.stat, /draft\.md/);
    assert.doesNotMatch(worktreeDiff.diff, /Draft Spec/);

    const statusRes = await execFileAsync(
      "git",
      ["status", "--porcelain", "-uall"],
      { cwd: repoDir },
    );
    assert.match(statusRes.stdout, /\?\?\s+docs\/huge\.md/);
    assert.match(
      statusRes.stdout,
      /\?\?\s+\.code-orchestrator\/specs\/draft\.md/,
    );

    const branchDiff = await getBranchDiff(repoDir, baseCommit, 60_000, [
      "src/target.ts",
    ]);
    assert.match(branchDiff.stat, /src\/target\.ts/);
    assert.match(branchDiff.diff, /export const target = 1;/);
    assert.doesNotMatch(branchDiff.stat, /docs\/huge\.md/);
    assert.doesNotMatch(branchDiff.diff, /unrelated huge doc/);
    assert.doesNotMatch(branchDiff.stat, /draft\.md/);
    assert.doesNotMatch(branchDiff.diff, /Draft Spec/);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
