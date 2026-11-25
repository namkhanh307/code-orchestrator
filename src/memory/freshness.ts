import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  assertNoSymlinkInPath,
  normalizeRepoRelativePath,
  resolveSafePath,
} from "../repository/changes.js";
import type { MemoryLesson, MemoryProvenance } from "../schemas/memory.js";

const execFileAsync = promisify(execFile);

export type SourceFreshnessState =
  | "unchanged"
  | "source_changed"
  | "missing_from_worktree"
  | "missing_on_branch"
  | "missing_source";

export interface SourceFileFreshness {
  path: string;
  state: SourceFreshnessState;
  recordedSha256: string;
  currentSha256?: string;
}

export interface LessonFreshnessResult {
  status: "UNCHANGED" | "STALE";
  files: SourceFileFreshness[];
}

export async function computeFileSha256(absolutePath: string): Promise<string> {
  const bytes = await fs.readFile(absolutePath);
  return crypto.createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

export async function collectGitProvenance(
  projectRoot: string,
  normalizedSourcePaths: string[],
): Promise<MemoryProvenance | undefined> {
  try {
    const [branchRes, commitRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: projectRoot,
      }),
      execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: projectRoot,
      }),
    ]);

    const branch = branchRes.stdout.trim() || "HEAD";
    const commit = commitRes.stdout.trim();
    if (!commit) {
      return undefined;
    }

    const sourceSet = new Set(
      normalizedSourcePaths.map((item) => normalizeRepoRelativePath(item)),
    );

    const statusRes = await execFileAsync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: projectRoot },
    );

    const dirtySet = new Set<string>();
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (rawLine.length < 4) {
        continue;
      }
      let entryPath = rawLine.slice(3).trim();
      if (entryPath.includes(" -> ")) {
        const parts = entryPath.split(" -> ");
        entryPath = parts[parts.length - 1] ?? entryPath;
      }
      entryPath = stripGitQuotes(entryPath);
      const normalizedEntry = normalizeRepoRelativePath(entryPath);
      if (sourceSet.has(normalizedEntry)) {
        dirtySet.add(normalizedEntry);
      }
    }

    const uncommittedSourcePaths = Array.from(dirtySet).sort((a, b) =>
      a.localeCompare(b),
    );

    return {
      branch,
      commit,
      recordedAt: new Date().toISOString(),
      sourcesDirty: uncommittedSourcePaths.length > 0,
      uncommittedSourcePaths,
    };
  } catch {
    return undefined;
  }
}

export async function checkLessonFreshness(
  projectRoot: string,
  lesson: MemoryLesson,
): Promise<LessonFreshnessResult> {
  const files: SourceFileFreshness[] = [];
  let isStale = false;

  for (const source of lesson.sourceFiles) {
    const normalizedPath = normalizeRepoRelativePath(source.path);
    let existsInWorktree = false;
    let absolutePath = "";

    try {
      absolutePath = resolveSafePath(projectRoot, normalizedPath);
      await assertNoSymlinkInPath(projectRoot, absolutePath);
      const stat = await fs.lstat(absolutePath);
      existsInWorktree = stat.isFile();
    } catch {
      existsInWorktree = false;
    }

    if (existsInWorktree) {
      const currentSha256 = await computeFileSha256(absolutePath);
      if (currentSha256 === source.sha256) {
        files.push({
          path: source.path,
          state: "unchanged",
          recordedSha256: source.sha256,
          currentSha256,
        });
      } else {
        isStale = true;
        files.push({
          path: source.path,
          state: "source_changed",
          recordedSha256: source.sha256,
          currentSha256,
        });
      }
      continue;
    }

    isStale = true;
    const missingState = await classifyMissingSource(
      projectRoot,
      normalizedPath,
      lesson.provenance?.commit,
    );
    files.push({
      path: source.path,
      state: missingState,
      recordedSha256: source.sha256,
    });
  }

  return {
    status: isStale ? "STALE" : "UNCHANGED",
    files,
  };
}

async function classifyMissingSource(
  projectRoot: string,
  normalizedPath: string,
  recordedCommit?: string,
): Promise<"missing_from_worktree" | "missing_on_branch" | "missing_source"> {
  if (await gitObjectExists(projectRoot, `HEAD:${normalizedPath}`)) {
    return "missing_from_worktree";
  }

  if (
    recordedCommit &&
    (await gitObjectExists(projectRoot, `${recordedCommit}:${normalizedPath}`))
  ) {
    return "missing_on_branch";
  }

  return "missing_source";
}

async function gitObjectExists(
  projectRoot: string,
  objectRef: string,
): Promise<boolean> {
  try {
    await execFileAsync("git", ["cat-file", "-e", objectRef], {
      cwd: projectRoot,
    });
    return true;
  } catch {
    return false;
  }
}

function stripGitQuotes(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return value;
}

export function resolveMemoryFilePath(
  projectRoot: string,
  relativePath: string,
): string {
  return path.resolve(projectRoot, normalizeRepoRelativePath(relativePath));
}
