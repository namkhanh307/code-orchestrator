import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function getGlobalHomeDir(overrideHomeDir?: string): string {
  return path.resolve(
    overrideHomeDir ?? path.join(os.homedir(), ".code-orchestrator"),
  );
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
