import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function getGlobalHomeDir(overrideHomeDir?: string): string {
  return path.resolve(
    overrideHomeDir ?? path.join(os.homedir(), ".code-orchestrator"),
  );
}

export function getGlobalSkillsDir(overrideHomeDir?: string): string {
  return path.join(getGlobalHomeDir(overrideHomeDir), "skills");
}

/**
 * Resolves the bundled `templates/` directory whether running from `src/` or `dist/`.
 */
export function getBundledTemplatesDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "..", "templates");
}

export function getProjectOrchestratorDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".code-orchestrator");
}

export function getProjectSkillsDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".skills");
}

export function getProjectSpecsDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "specs");
}

export function getProjectPlansDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "plans");
}

export function getProjectRunsDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "runs");
}

export function getProjectMemoryDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "memory");
}

export function getProjectGarfIndexPath(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "garf-index.json");
}

export interface GlobalHostSkillDirsOptions {
  includeMissingParents?: boolean;
  env?: NodeJS.ProcessEnv;
  userHomeDir?: string;
}

export function getGlobalHostSkillDirs(
  options: GlobalHostSkillDirsOptions = {},
): string[] {
  const includeMissingParents = options.includeMissingParents ?? false;
  const env = options.env ?? process.env;
  const userHome = path.resolve(options.userHomeDir ?? os.homedir());

  const dirs = new Set<string>();

  const agyOverride = env.AGY_SKILLS_DIR?.trim();
  if (agyOverride) {
    dirs.add(path.resolve(agyOverride));
  } else {
    const agyDefault = path.join(userHome, ".gemini", "antigravity", "skills");
    if (includeMissingParents || fs.existsSync(path.dirname(agyDefault))) {
      dirs.add(agyDefault);
    }
  }

  const copilotOverride = env.COPILOT_SKILLS_DIR?.trim();
  if (copilotOverride) {
    dirs.add(path.resolve(copilotOverride));
  } else {
    const copilotDefault = path.join(userHome, ".copilot", "skills");
    if (includeMissingParents || fs.existsSync(path.dirname(copilotDefault))) {
      dirs.add(copilotDefault);
    }
  }

  return [...dirs];
}
