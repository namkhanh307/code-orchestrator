import fs from "node:fs/promises";
import path from "node:path";

import {
  copyDirectoryEntries,
  copyFileIfMissing,
  pathExists,
} from "./fs-helpers.js";
import {
  getBundledTemplatesDir,
  getGlobalHomeDir,
  getGlobalHostSkillDirs,
  getGlobalSkillsDir,
} from "./paths.js";

export const SKILL_PREFIX = "co-";

export const HOST_SKILL_NAMES = [
  "co-investigate",
  "co-plan-task",
  "co-run-task",
] as const;

export const LEGACY_HOST_SKILL_NAMES = [
  "investigate",
  "plan-task",
  "run-task",
] as const;

export const LEGACY_BUNDLED_SKILL_NAMES = [
  "code-review",
  "codebase-design",
  "conductor",
  "diagnosing-bugs",
  "domain-modeling",
  "grilling",
  "investigate",
  "plan-task",
  "run-task",
  "tdd",
  "typescript-strict",
  "writing-for-agents",
] as const;

export interface SetupOptions {
  homeDir?: string;
  templatesDir?: string;
  /** When true, overwrites existing skills in both `<homeDir>/skills/` and synced host skill directories. */
  force?: boolean;
  globalHosts?: boolean;
  hostSkillDirs?: string[];
  syncGlobalHostSkills?: boolean;
}

export interface SetupResult {
  homeDir: string;
  seededSkills: string[];
  syncedHostSkillDirs: string[];
}

export async function ensureGlobalHome(
  options: SetupOptions = {},
): Promise<SetupResult> {
  const homeDir = getGlobalHomeDir(options.homeDir);
  const globalSkillsDir = getGlobalSkillsDir(options.homeDir);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();
  const force = options.force ?? false;

  await Promise.all([
    fs.mkdir(globalSkillsDir, { recursive: true }),
    fs.mkdir(path.join(homeDir, "hooks"), { recursive: true }),
    fs.mkdir(path.join(homeDir, "workflows"), { recursive: true }),
    fs.mkdir(path.join(homeDir, "memory"), { recursive: true }),
  ]);

  await copyFileIfMissing(
    path.join(templatesDir, "config.json"),
    path.join(homeDir, "config.json"),
  );

  const effectiveSyncGlobalHostSkills =
    options.syncGlobalHostSkills ??
    (await readSyncGlobalHostSkillsSetting(path.join(homeDir, "config.json")));

  await copyFileIfMissing(
    path.join(templatesDir, "workflow.json"),
    path.join(homeDir, "workflows", "coding.json"),
  );

  const memoryFile = path.join(homeDir, "memory", "global.json");
  if (!(await pathExists(memoryFile))) {
    await fs.writeFile(
      memoryFile,
      JSON.stringify({ entries: [] }, null, 2) + "\n",
      "utf8",
    );
  }

  const seededSkills = await copyDirectoryEntries(
    path.join(templatesDir, "skills"),
    globalSkillsDir,
    { overwriteExisting: force },
  );

  const targetHostDirs = resolveHostSkillDirs({
    ...options,
    syncGlobalHostSkills: effectiveSyncGlobalHostSkills,
  });
  const syncedHostSkillDirs: string[] = [];

  for (const hostDir of targetHostDirs) {
    let syncedAny = false;
    for (const skillName of HOST_SKILL_NAMES) {
      const sourceSkillDir = path.join(templatesDir, "skills", skillName);
      if (!(await pathExists(sourceSkillDir))) {
        continue;
      }
      const destSkillDir = path.join(hostDir, skillName);
      await syncSkillDirectory(sourceSkillDir, destSkillDir, force);
      syncedAny = true;
    }
    if (syncedAny) {
      syncedHostSkillDirs.push(hostDir);
    }
  }

  return {
    homeDir,
    seededSkills,
    syncedHostSkillDirs,
  };
}

function resolveHostSkillDirs(options: SetupOptions): string[] {
  if (options.hostSkillDirs !== undefined) {
    return [...new Set(options.hostSkillDirs.map((dir) => path.resolve(dir)))];
  }

  if (options.syncGlobalHostSkills === false && !options.globalHosts) {
    return [];
  }

  const agyOverride = process.env.AGY_SKILLS_DIR?.trim();
  const copilotOverride = process.env.COPILOT_SKILLS_DIR?.trim();

  // Prevent tests passing an isolated options.homeDir from mutating real ~/.gemini or ~/.copilot.
  if (options.homeDir !== undefined && !options.globalHosts) {
    const envOnly = new Set<string>();
    if (agyOverride) {
      envOnly.add(path.resolve(agyOverride));
    }
    if (copilotOverride) {
      envOnly.add(path.resolve(copilotOverride));
    }
    return [...envOnly];
  }

  return getGlobalHostSkillDirs({
    includeMissingParents: Boolean(options.globalHosts),
  });
}

async function readSyncGlobalHostSkillsSetting(
  configPath: string,
): Promise<boolean> {
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as { syncGlobalHostSkills?: unknown };
    if (typeof parsed?.syncGlobalHostSkills === "boolean") {
      return parsed.syncGlobalHostSkills;
    }
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return true;
    }
    throw error;
  }
}

async function syncSkillDirectory(
  sourceDir: string,
  destDir: string,
  force: boolean,
): Promise<void> {
  if (force) {
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.cp(sourceDir, destDir, { recursive: true });
    return;
  }

  await copyMissingTree(sourceDir, destDir);
}

async function copyMissingTree(
  sourceDir: string,
  destDir: string,
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(sourceDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyMissingTree(srcPath, destPath);
    } else if (entry.isFile()) {
      await copyFileIfMissing(srcPath, destPath);
    }
  }
}
