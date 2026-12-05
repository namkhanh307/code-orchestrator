import fs from "node:fs/promises";
import path from "node:path";

import { loadConfig } from "../config.js";
import { copyDirectoryEntries, pathExists } from "./fs-helpers.js";
import {
  collectFilesRecursive,
  ensureAgentsSessionEntryProtocol,
  ensureProjectGitignores,
  readSkillSyncManifest,
  sha256File,
  toManifestKey,
  writeSkillSyncManifest,
} from "./init.js";
import {
  getBundledTemplatesDir,
  getGlobalHomeDir,
  getGlobalSkillsDir,
  getProjectOrchestratorDir,
  getProjectSkillsDir,
} from "./paths.js";
import { ensureGlobalHome } from "./setup.js";

export interface SyncOptions {
  homeDir?: string;
  templatesDir?: string;
  force?: boolean;
  globalHosts?: boolean;
  hostSkillDirs?: string[];
  syncGlobalHostSkills?: boolean;
}

export interface SyncResult {
  projectRoot: string;
  skillsUpdated: string[];
  skillsSkipped: string[];
  hooksUpdated: string[];
  syncedHostSkillDirs: string[];
}

export async function syncProject(
  projectRoot: string,
  options: SyncOptions = {},
): Promise<SyncResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const homeDir = getGlobalHomeDir(options.homeDir);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();
  const force = options.force ?? false;

  const config = await loadConfig({
    projectRoot: resolvedRoot,
    globalConfigPath: path.join(homeDir, "config.json"),
  });

  const setupResult = await ensureGlobalHome({
    homeDir: options.homeDir,
    templatesDir,
    force,
    globalHosts: options.globalHosts,
    hostSkillDirs: options.hostSkillDirs,
    syncGlobalHostSkills:
      options.syncGlobalHostSkills ?? config.syncGlobalHostSkills,
  });

  const globalSkillsDir = getGlobalSkillsDir(options.homeDir);
  const projectSkillsDir = getProjectSkillsDir(resolvedRoot);
  const manifest = await readSkillSyncManifest(resolvedRoot);

  const updatedSet = new Set<string>();
  const skippedSet = new Set<string>();

  if (await pathExists(globalSkillsDir)) {
    await fs.mkdir(projectSkillsDir, { recursive: true });
    const entries = await fs.readdir(globalSkillsDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const skillName = entry.name;
      const srcSkillDir = path.join(globalSkillsDir, skillName);
      const destSkillDir = path.join(projectSkillsDir, skillName);
      const relFiles = await collectFilesRecursive(srcSkillDir);

      for (const relFile of relFiles) {
        const srcFile = path.join(srcSkillDir, relFile);
        const destFile = path.join(destSkillDir, relFile);
        const key = toManifestKey(skillName, relFile);
        const srcHash = await sha256File(srcFile);
        const destExists = await pathExists(destFile);

        if (!destExists || force) {
          await fs.mkdir(path.dirname(destFile), { recursive: true });
          await fs.copyFile(srcFile, destFile);
          manifest.files[key] = srcHash;
          updatedSet.add(skillName);
          continue;
        }

        const destHash = await sha256File(destFile);
        if (destHash === srcHash) {
          manifest.files[key] = srcHash;
          continue;
        }

        const recordedHash = manifest.files[key];
        if (recordedHash && destHash === recordedHash) {
          await fs.copyFile(srcFile, destFile);
          manifest.files[key] = srcHash;
          updatedSet.add(skillName);
        } else {
          skippedSet.add(skillName);
        }
      }
    }
  }

  await writeSkillSyncManifest(resolvedRoot, manifest);

  const hooksUpdated = await copyDirectoryEntries(
    path.join(homeDir, "hooks"),
    path.join(getProjectOrchestratorDir(resolvedRoot), "hooks"),
    { overwriteExisting: true },
  );

  await ensureAgentsSessionEntryProtocol(resolvedRoot, templatesDir);
  await ensureProjectGitignores(resolvedRoot);

  return {
    projectRoot: resolvedRoot,
    skillsUpdated: [...updatedSet],
    skillsSkipped: [...skippedSet],
    hooksUpdated,
    syncedHostSkillDirs: setupResult.syncedHostSkillDirs,
  };
}
