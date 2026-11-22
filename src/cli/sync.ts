import path from "node:path";

import { copyDirectoryEntries } from "./fs-helpers.js";
import {
  getGlobalHomeDir,
  getProjectOrchestratorDir,
  getProjectSkillsDir,
} from "./paths.js";
import { ensureGlobalHome } from "./setup.js";

export interface SyncOptions {
  homeDir?: string;
  templatesDir?: string;
}

export interface SyncResult {
  projectRoot: string;
  skillsUpdated: string[];
  hooksUpdated: string[];
}

export async function syncProject(
  projectRoot: string,
  options: SyncOptions = {},
): Promise<SyncResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const homeDir = getGlobalHomeDir(options.homeDir);

  await ensureGlobalHome({
    homeDir,
    templatesDir: options.templatesDir,
  });

  const skillsUpdated = await copyDirectoryEntries(
    path.join(homeDir, "skills"),
    getProjectSkillsDir(resolvedRoot),
    { overwriteExisting: true },
  );

  const hooksUpdated = await copyDirectoryEntries(
    path.join(homeDir, "hooks"),
    path.join(getProjectOrchestratorDir(resolvedRoot), "hooks"),
    { overwriteExisting: true },
  );

  return {
    projectRoot: resolvedRoot,
    skillsUpdated,
    hooksUpdated,
  };
}
