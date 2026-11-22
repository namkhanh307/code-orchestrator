import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { pathExists } from "../cli/fs-helpers.js";

const execFileAsync = promisify(execFile);

export interface WorktreeHandle {
  runId: string;
  branch: string;
  repoRoot: string;
  worktreePath: string;
  linkedNodeModules: boolean;
}

export interface WorktreeDiff {
  stat: string;
  diff: string;
  truncated: boolean;
}

export interface WorktreeCommitResult {
  committed: boolean;
  commitHash?: string;
}

export function generateRunId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 6);
  return `${iso}-${rand}`;
}

export async function createWorktree(
  repoRoot: string,
  runId = generateRunId(),
): Promise<WorktreeHandle> {
  const normalizedRoot = path.resolve(repoRoot);

  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: normalizedRoot,
    });
    await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: normalizedRoot,
    });
  } catch {
    throw new Error(
      `Repository at ${normalizedRoot} must be an initialized git repository with at least one commit.`,
    );
  }

  const worktreesDir = path.join(normalizedRoot, ".worktrees");
  const worktreePath = path.join(worktreesDir, runId);
  const branch = `agent/${runId}`;

  await fs.mkdir(worktreesDir, { recursive: true });
  await execFileAsync(
    "git",
    ["worktree", "add", worktreePath, "-b", branch],
    { cwd: normalizedRoot },
  );

  let linkedNodeModules = false;
  const srcNodeModules = path.join(normalizedRoot, "node_modules");
  const destNodeModules = path.join(worktreePath, "node_modules");

  if (
    (await pathExists(srcNodeModules)) &&
    !(await pathExists(destNodeModules))
  ) {
    await fs.symlink(
      srcNodeModules,
      destNodeModules,
      process.platform === "win32" ? "junction" : "dir",
    );
    linkedNodeModules = true;
  }

  return {
    runId,
    branch,
    repoRoot: normalizedRoot,
    worktreePath,
    linkedNodeModules,
  };
}

export async function getWorktreeDiff(
  worktreePath: string,
  maxChars = 60_000,
): Promise<WorktreeDiff> {
  // Intent-to-add ensures newly created untracked files are included in git diff
  await execFileAsync("git", ["add", "-N", "."], { cwd: worktreePath });

  const [statRes, diffRes] = await Promise.all([
    execFileAsync("git", ["diff", "--stat"], { cwd: worktreePath }),
    execFileAsync("git", ["diff"], {
      cwd: worktreePath,
      maxBuffer: 10 * 1024 * 1024,
    }),
  ]);

  const rawDiff = diffRes.stdout;
  const truncated = rawDiff.length > maxChars;
  const diff = truncated
    ? `${rawDiff.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`
    : rawDiff;

  return {
    stat: statRes.stdout.trim(),
    diff,
    truncated,
  };
}

export async function commitWorktreeChanges(
  worktreePath: string,
  message: string,
): Promise<WorktreeCommitResult> {
  await execFileAsync("git", ["add", "-A"], { cwd: worktreePath });
  const statusRes = await execFileAsync("git", ["status", "--porcelain"], {
    cwd: worktreePath,
  });
  if (!statusRes.stdout.trim()) {
    return { committed: false };
  }
  await execFileAsync("git", ["commit", "-m", message], { cwd: worktreePath });
  const revRes = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: worktreePath,
  });
  return {
    committed: true,
    commitHash: revRes.stdout.trim(),
  };
}

export async function removeWorktree(handle: WorktreeHandle): Promise<void> {
  if (handle.linkedNodeModules) {
    const destNodeModules = path.join(handle.worktreePath, "node_modules");
    await fs.rm(destNodeModules, { recursive: true, force: true });
  }

  await execFileAsync(
    "git",
    ["worktree", "remove", "--force", handle.worktreePath],
    { cwd: handle.repoRoot },
  );
}
