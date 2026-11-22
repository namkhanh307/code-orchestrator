import fs from "node:fs/promises";
import path from "node:path";

import { copyDirectoryEntries, copyFileIfMissing, pathExists } from "./fs-helpers.js";
import { getBundledTemplatesDir, getGlobalHomeDir } from "./paths.js";

export interface SetupOptions {
  homeDir?: string;
  templatesDir?: string;
}

export interface SetupResult {
  homeDir: string;
  seededSkills: string[];
}

export async function ensureGlobalHome(
  options: SetupOptions = {},
): Promise<SetupResult> {
  const homeDir = getGlobalHomeDir(options.homeDir);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();

  await Promise.all([
    fs.mkdir(path.join(homeDir, "skills"), { recursive: true }),
    fs.mkdir(path.join(homeDir, "hooks"), { recursive: true }),
    fs.mkdir(path.join(homeDir, "workflows"), { recursive: true }),
    fs.mkdir(path.join(homeDir, "memory"), { recursive: true }),
  ]);

  await copyFileIfMissing(
    path.join(templatesDir, "config.json"),
    path.join(homeDir, "config.json"),
  );

  await copyFileIfMissing(
    path.join(templatesDir, "workflow.json"),
    path.join(homeDir, "workflows", "coding.json"),
  );

  const memoryFile = path.join(homeDir, "memory", "global.json");
  if (!(await pathExists(memoryFile))) {
    await fs.writeFile(memoryFile, JSON.stringify({ entries: [] }, null, 2) + "\n", "utf8");
  }

  const seededSkills = await copyDirectoryEntries(
    path.join(templatesDir, "skills"),
    path.join(homeDir, "skills"),
    { overwriteExisting: false },
  );

  return {
    homeDir,
    seededSkills,
  };
}
