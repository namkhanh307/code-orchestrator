import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { pathExists, writeFileAtomic } from "./fs-helpers.js";
import {
  PROJECT_ROOT_GITIGNORE_ENTRIES,
  collectFilesRecursive,
  getSkillSyncManifestPath,
  readSkillSyncManifest,
  sha256File,
  toManifestKey,
} from "./init.js";
import {
  getBundledTemplatesDir,
  getProjectOrchestratorDir,
  getProjectSkillsDir,
} from "./paths.js";
import { LEGACY_BUNDLED_SKILL_NAMES, SKILL_PREFIX } from "./setup.js";

const LEGACY_BUNDLED_SKILL_SET = new Set<string>(LEGACY_BUNDLED_SKILL_NAMES);
const LEGACY_PREFIX_STRIP_RE = new RegExp(
  `${SKILL_PREFIX}(?=(?:${LEGACY_BUNDLED_SKILL_NAMES.join("|")})\\b)`,
  "g",
);

const execFileAsync = promisify(execFile);

export interface DeinitOptions {
  homeDir?: string;
  templatesDir?: string;
  dryRun?: boolean;
  force?: boolean;
}

export interface DeinitResult {
  projectRoot: string;
  dryRun: boolean;
  removedPaths: string[];
  updatedPaths: string[];
  skillsRemoved: string[];
  skillsSkipped: string[];
  skillsPreserved: string[];
  worktreesRemoved: string[];
  agentsMdAction: "deleted" | "section_removed" | "unchanged";
  gitignoreAction: "deleted" | "updated" | "unchanged";
  gitignoreEntriesRemoved: string[];
  nothingToRemove: boolean;
}

/**
 * Reverses `initProject` inside `projectRoot` while preserving user customizations
 * (custom skills, non-orchestrator `AGENTS.md` content, and unrelated `.gitignore` rules).
 */
export async function deinitProject(
  projectRoot: string,
  options: DeinitOptions = {},
): Promise<DeinitResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;

  const removedPaths: string[] = [];
  const updatedPaths: string[] = [];
  const skillsRemoved: string[] = [];
  const skillsSkipped: string[] = [];
  const skillsPreserved: string[] = [];
  const worktreesRemoved: string[] = [];

  // 1. Inspect `.skills/` BEFORE removing `.code-orchestrator/` so `.skill-sync-manifest.json` is still readable.
  const projectSkillsDir = getProjectSkillsDir(resolvedRoot);
  if (await pathExists(projectSkillsDir)) {
    const manifestPath = getSkillSyncManifestPath(resolvedRoot);
    const manifestFiles = (await pathExists(manifestPath))
      ? (await readSkillSyncManifest(resolvedRoot)).files
      : {};

    const managedSkillNames = await collectManagedSkillNames(
      manifestFiles,
      templatesDir,
    );

    const entries = await fs.readdir(projectSkillsDir, { withFileTypes: true });
    let hasRemainingEntries = false;

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        hasRemainingEntries = true;
        continue;
      }

      const skillName = entry.name;
      if (!managedSkillNames.has(skillName)) {
        skillsPreserved.push(skillName);
        hasRemainingEntries = true;
        continue;
      }

      const skillDir = path.join(projectSkillsDir, skillName);
      const modified = force
        ? false
        : await isManagedSkillModified(
            skillName,
            skillDir,
            manifestFiles,
            templatesDir,
          );

      if (modified) {
        skillsSkipped.push(skillName);
        hasRemainingEntries = true;
        continue;
      }

      skillsRemoved.push(skillName);
      if (!dryRun) {
        await fs.rm(skillDir, { recursive: true, force: true });
      }
    }

    if (!hasRemainingEntries) {
      removedPaths.push(".skills");
      if (!dryRun) {
        await fs.rm(projectSkillsDir, { recursive: true, force: true });
      }
    } else if (skillsRemoved.length > 0) {
      updatedPaths.push(".skills");
    }
  }

  // 2. Clean `.worktrees/` (including git worktree unregistration and Windows node_modules junctions).
  const worktreesDir = path.join(resolvedRoot, ".worktrees");
  if (await pathExists(worktreesDir)) {
    const entries = await fs.readdir(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const wtPath = path.join(worktreesDir, entry.name);
      worktreesRemoved.push(path.posix.join(".worktrees", entry.name));

      if (!dryRun) {
        await removeSingleWorktree(resolvedRoot, wtPath);
      }
    }

    if (!dryRun) {
      await execFileAsync("git", ["worktree", "prune"], {
        cwd: resolvedRoot,
      }).catch(() => undefined);
      await fs.rm(worktreesDir, { recursive: true, force: true });
    }
    removedPaths.push(".worktrees");
  }

  // 3. Remove `.code-orchestrator/`.
  const projectOrchDir = getProjectOrchestratorDir(resolvedRoot);
  if (await pathExists(projectOrchDir)) {
    removedPaths.push(".code-orchestrator");
    if (!dryRun) {
      await fs.rm(projectOrchDir, { recursive: true, force: true });
    }
  }

  // 4. Reverse `AGENTS.md` (delete if identical to bundled template, or strip only Session Entry Protocol).
  const agentsMdAction = await reverseAgentsMd(
    resolvedRoot,
    templatesDir,
    dryRun,
    removedPaths,
    updatedPaths,
  );

  // 5. Reverse root `.gitignore` orchestrator entries.
  const { gitignoreAction, gitignoreEntriesRemoved } =
    await reverseRootGitignore(
      resolvedRoot,
      dryRun,
      removedPaths,
      updatedPaths,
    );

  const nothingToRemove =
    removedPaths.length === 0 &&
    updatedPaths.length === 0 &&
    skillsRemoved.length === 0 &&
    worktreesRemoved.length === 0;

  return {
    projectRoot: resolvedRoot,
    dryRun,
    removedPaths,
    updatedPaths,
    skillsRemoved,
    skillsSkipped,
    skillsPreserved,
    worktreesRemoved,
    agentsMdAction,
    gitignoreAction,
    gitignoreEntriesRemoved,
    nothingToRemove,
  };
}

async function collectManagedSkillNames(
  manifestFiles: Record<string, string>,
  templatesDir: string,
): Promise<Set<string>> {
  const names = new Set<string>();

  for (const key of Object.keys(manifestFiles)) {
    const slashIdx = key.indexOf("/");
    const skillName = slashIdx === -1 ? key : key.slice(0, slashIdx);
    if (skillName) {
      names.add(skillName);
    }
  }

  const templateSkillsDir = path.join(templatesDir, "skills");
  if (await pathExists(templateSkillsDir)) {
    const entries = await fs.readdir(templateSkillsDir, {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        names.add(entry.name);
      }
    }
  }

  for (const legacyName of LEGACY_BUNDLED_SKILL_NAMES) {
    names.add(legacyName);
  }

  return names;
}

async function isManagedSkillModified(
  skillName: string,
  skillDir: string,
  manifestFiles: Record<string, string>,
  templatesDir: string,
): Promise<boolean> {
  const relFiles = await collectFilesRecursive(skillDir);
  const manifestPrefix = `${skillName}/`;
  const hasManifestEntries = Object.keys(manifestFiles).some((key) =>
    key.startsWith(manifestPrefix),
  );

  if (hasManifestEntries) {
    for (const relFile of relFiles) {
      const key = toManifestKey(skillName, relFile);
      const recordedHash = manifestFiles[key];
      if (!recordedHash) {
        return true;
      }
      const actualHash = await sha256File(path.join(skillDir, relFile));
      if (actualHash !== recordedHash) {
        return true;
      }
    }
    return false;
  }

  // Fallback when manifest is absent: compare against bundled template skill directory.
  let templateSkillDir = path.join(templatesDir, "skills", skillName);
  let isLegacyFallback = false;
  if (!(await pathExists(templateSkillDir))) {
    if (LEGACY_BUNDLED_SKILL_SET.has(skillName)) {
      const prefixedDir = path.join(
        templatesDir,
        "skills",
        `${SKILL_PREFIX}${skillName}`,
      );
      if (await pathExists(prefixedDir)) {
        templateSkillDir = prefixedDir;
        isLegacyFallback = true;
      } else {
        return true;
      }
    } else {
      return true;
    }
  }

  for (const relFile of relFiles) {
    const templateFile = path.join(templateSkillDir, relFile);
    if (!(await pathExists(templateFile))) {
      return true;
    }
    const actualFile = path.join(skillDir, relFile);
    if (isLegacyFallback && relFile.toLowerCase().endsWith(".md")) {
      const [actualContent, templateContent] = await Promise.all([
        fs.readFile(actualFile, "utf8"),
        fs.readFile(templateFile, "utf8"),
      ]);
      if (
        normalizeLegacySkillText(actualContent) !==
        normalizeLegacySkillText(templateContent)
      ) {
        return true;
      }
      continue;
    }
    const [actualHash, templateHash] = await Promise.all([
      sha256File(actualFile),
      sha256File(templateFile),
    ]);
    if (actualHash !== templateHash) {
      return true;
    }
  }

  return false;
}

async function removeSingleWorktree(
  repoRoot: string,
  wtPath: string,
): Promise<void> {
  const nodeModulesPath = path.join(wtPath, "node_modules");
  try {
    const stat = await fs.lstat(nodeModulesPath);
    if (stat.isSymbolicLink()) {
      await fs.rm(nodeModulesPath, { recursive: true, force: true });
    }
  } catch {
    // No symlinked node_modules present.
  }

  try {
    await execFileAsync("git", ["worktree", "remove", "--force", wtPath], {
      cwd: repoRoot,
    });
  } catch {
    await fs.rm(wtPath, { recursive: true, force: true });
  }
}

async function reverseAgentsMd(
  projectRoot: string,
  templatesDir: string,
  dryRun: boolean,
  removedPaths: string[],
  updatedPaths: string[],
): Promise<DeinitResult["agentsMdAction"]> {
  const destAgentsPath = path.join(projectRoot, "AGENTS.md");
  if (!(await pathExists(destAgentsPath))) {
    return "unchanged";
  }

  const existing = await fs.readFile(destAgentsPath, "utf8");
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";

  const templateAgentsPath = path.join(templatesDir, "AGENTS.md");
  if (await pathExists(templateAgentsPath)) {
    const templateContent = await fs.readFile(templateAgentsPath, "utf8");
    if (normalizeText(existing) === normalizeText(templateContent)) {
      removedPaths.push("AGENTS.md");
      if (!dryRun) {
        await fs.rm(destAgentsPath, { force: true });
      }
      return "deleted";
    }
  }

  const startMatch = /^##\s+Session Entry Protocol\b/m.exec(existing);
  if (!startMatch) {
    return "unchanged";
  }

  const before = existing.slice(0, startMatch.index);
  const afterHeading = existing.slice(startMatch.index + startMatch[0].length);
  const nextHeading = /\r?\n##\s+/.exec(afterHeading);
  const after = nextHeading ? afterHeading.slice(nextHeading.index) : "";

  const beforeTrimmed = before.trimEnd();
  const afterTrimmed = after.trimStart();

  if (!beforeTrimmed && !afterTrimmed) {
    removedPaths.push("AGENTS.md");
    if (!dryRun) {
      await fs.rm(destAgentsPath, { force: true });
    }
    return "deleted";
  }

  const parts = [beforeTrimmed, afterTrimmed].filter((part) => part.length > 0);
  const nextContent = `${parts.join(`${eol}${eol}`)}${eol}`;
  updatedPaths.push("AGENTS.md");
  if (!dryRun) {
    await writeFileAtomic(destAgentsPath, nextContent);
  }
  return "section_removed";
}

async function reverseRootGitignore(
  projectRoot: string,
  dryRun: boolean,
  removedPaths: string[],
  updatedPaths: string[],
): Promise<{
  gitignoreAction: DeinitResult["gitignoreAction"];
  gitignoreEntriesRemoved: string[];
}> {
  const rootGitignorePath = path.join(projectRoot, ".gitignore");
  if (!(await pathExists(rootGitignorePath))) {
    return { gitignoreAction: "unchanged", gitignoreEntriesRemoved: [] };
  }

  const existing = await fs.readFile(rootGitignorePath, "utf8");
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const orchestratorEntries = new Set<string>(PROJECT_ROOT_GITIGNORE_ENTRIES);
  const removedSet = new Set<string>();
  const remaining: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (orchestratorEntries.has(trimmed)) {
      removedSet.add(trimmed);
    } else {
      remaining.push(line);
    }
  }

  const gitignoreEntriesRemoved = [...removedSet];
  if (gitignoreEntriesRemoved.length === 0) {
    return { gitignoreAction: "unchanged", gitignoreEntriesRemoved: [] };
  }

  if (remaining.every((line) => line.trim() === "")) {
    removedPaths.push(".gitignore");
    if (!dryRun) {
      await fs.rm(rootGitignorePath, { force: true });
    }
    return { gitignoreAction: "deleted", gitignoreEntriesRemoved };
  }

  while (remaining.length > 0 && remaining[remaining.length - 1]!.trim() === "") {
    remaining.pop();
  }
  const nextContent = `${remaining.join(eol)}${eol}`;
  updatedPaths.push(".gitignore");
  if (!dryRun) {
    await writeFileAtomic(rootGitignorePath, nextContent);
  }
  return { gitignoreAction: "updated", gitignoreEntriesRemoved };
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function normalizeLegacySkillText(value: string): string {
  return normalizeText(value).replace(LEGACY_PREFIX_STRIP_RE, "");
}
