import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { pathExists } from "../cli/fs-helpers.js";

const execFileAsync = promisify(execFile);

const WORKTREE_DIFF_EXCLUDED_PATHSPECS = [
  ":!.code-orchestrator/garf-index.json",
  ":!garf-index.json",
  ":!.code-orchestrator/plans",
  ":!.code-orchestrator/runs",
  ":!.code-orchestrator/memory",
  ":!.code-orchestrator/specs",
];

function isExcludedOrchestratorDiffPath(repoRelativePath: string): boolean {
  const norm = repoRelativePath.replace(/\\/g, "/");
  return (
    norm === "garf-index.json" ||
    norm === ".code-orchestrator/garf-index.json" ||
    norm === ".code-orchestrator/plans" ||
    norm.startsWith(".code-orchestrator/plans/") ||
    norm === ".code-orchestrator/runs" ||
    norm.startsWith(".code-orchestrator/runs/") ||
    norm === ".code-orchestrator/memory" ||
    norm.startsWith(".code-orchestrator/memory/") ||
    norm === ".code-orchestrator/specs" ||
    norm.startsWith(".code-orchestrator/specs/")
  );
}

function normalizeDiffPaths(paths?: string[]): string[] {
  if (!paths || paths.length === 0) {
    return [];
  }
  const normalized = paths
    .map((p) =>
      p
        .trim()
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/\/+$/, ""),
    )
    .filter((p) => p.length > 0 && p !== ".");
  return [...new Set(normalized)];
}

function matchesScopedPaths(
  repoRelativePath: string,
  scopedPaths: string[],
): boolean {
  const norm = repoRelativePath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return scopedPaths.some((p) => norm === p || norm.startsWith(`${p}/`));
}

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

export async function getHeadCommit(worktreePath: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: worktreePath,
  });
  return stdout.trim();
}

export async function getCurrentBranch(worktreePath: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { cwd: worktreePath },
  );
  return stdout.trim();
}

async function getDiffAgainstTarget(
  worktreePath: string,
  baseRef: string | undefined,
  maxChars: number,
  scopedPaths?: string[],
): Promise<WorktreeDiff> {
  const normalizedScope = normalizeDiffPaths(scopedPaths);

  // Intent-to-add non-ignored, non-orchestrator-metadata untracked files so git diff includes them
  const untrackedRes = await execFileAsync(
    "git",
    ["ls-files", "--others", "--exclude-standard"],
    { cwd: worktreePath },
  );
  const untrackedToMark = untrackedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !isExcludedOrchestratorDiffPath(line) &&
        (normalizedScope.length === 0 ||
          matchesScopedPaths(line, normalizedScope)),
    );

  if (untrackedToMark.length > 0) {
    await execFileAsync("git", ["add", "-N", "--", ...untrackedToMark], {
      cwd: worktreePath,
    });
  }

  const pathspecs =
    normalizedScope.length > 0
      ? [...normalizedScope, ...WORKTREE_DIFF_EXCLUDED_PATHSPECS]
      : [".", ...WORKTREE_DIFF_EXCLUDED_PATHSPECS];

  const statArgs = baseRef
    ? ["diff", "--stat", baseRef, "--", ...pathspecs]
    : ["diff", "--stat", "--", ...pathspecs];
  const diffArgs = baseRef
    ? ["diff", baseRef, "--", ...pathspecs]
    : ["diff", "--", ...pathspecs];

  const [statRes, diffRes] = await Promise.all([
    execFileAsync("git", statArgs, { cwd: worktreePath }),
    execFileAsync("git", diffArgs, {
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

export async function getWorktreeDiff(
  worktreePath: string,
  maxChars = 60_000,
  paths?: string[],
): Promise<WorktreeDiff> {
  return getDiffAgainstTarget(worktreePath, undefined, maxChars, paths);
}

export async function getBranchDiff(
  worktreePath: string,
  baseCommit: string,
  maxChars = 60_000,
  paths?: string[],
): Promise<WorktreeDiff> {
  return getDiffAgainstTarget(worktreePath, baseCommit, maxChars, paths);
}

export async function resetWorktreeUncommitted(
  worktreePath: string,
): Promise<void> {
  // Clear intent-to-add index entries (e.g. from prior git add -N .) before hard reset so excluded directories like node_modules are not removed
  await execFileAsync("git", ["reset", "--mixed", "HEAD"], {
    cwd: worktreePath,
  });
  await execFileAsync("git", ["reset", "--hard", "HEAD"], {
    cwd: worktreePath,
  });
  await execFileAsync("git", ["clean", "-fd", "--exclude=node_modules"], {
    cwd: worktreePath,
  });
}

export async function commitWorktreeChanges(
  worktreePath: string,
  message: string,
): Promise<WorktreeCommitResult> {
  await execFileAsync("git", ["add", "-A"], { cwd: worktreePath });
  await execFileAsync(
    "git",
    [
      "reset",
      "--quiet",
      "--",
      ".code-orchestrator/garf-index.json",
      "garf-index.json",
    ],
    { cwd: worktreePath },
  ).catch(() => undefined);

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
