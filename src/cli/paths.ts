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

export interface GlobalHostSkillTarget {
  provider: "agy" | "copilot";
  skillsDir: string;
}

/**
 * Detects installed host CLIs/editors (Antigravity and GitHub Copilot) and
 * returns their global skill directory targets.
 */
export function detectGlobalHostSkillTargets(
  options: GlobalHostSkillDirsOptions = {},
): GlobalHostSkillTarget[] {
  const includeMissingParents = options.includeMissingParents ?? false;
  const env = options.env ?? process.env;
  const userHome = path.resolve(options.userHomeDir ?? os.homedir());

  const targets: GlobalHostSkillTarget[] = [];

  const agyOverride = env.AGY_SKILLS_DIR?.trim();
  if (agyOverride) {
    targets.push({ provider: "agy", skillsDir: path.resolve(agyOverride) });
  } else {
    const agyDefault = path.join(userHome, ".gemini", "config", "skills");
    const agyDetected =
      includeMissingParents ||
      fs.existsSync(path.join(userHome, ".gemini", "config")) ||
      fs.existsSync(path.join(userHome, ".gemini", "antigravity-cli")) ||
      fs.existsSync(path.join(userHome, ".gemini", "antigravity")) ||
      isExecutableOnPath("agy", env);
    if (agyDetected) {
      targets.push({ provider: "agy", skillsDir: agyDefault });
    }
  }

  const copilotOverride = env.COPILOT_SKILLS_DIR?.trim();
  if (copilotOverride) {
    targets.push({
      provider: "copilot",
      skillsDir: path.resolve(copilotOverride),
    });
  } else {
    const copilotDefault = path.join(userHome, ".copilot", "skills");
    const copilotDetected =
      includeMissingParents ||
      fs.existsSync(path.join(userHome, ".copilot")) ||
      isExecutableOnPath("copilot", env);
    if (copilotDetected) {
      targets.push({ provider: "copilot", skillsDir: copilotDefault });
    }
  }

  return targets;
}

export function getGlobalHostSkillDirs(
  options: GlobalHostSkillDirsOptions = {},
): string[] {
  return [
    ...new Set(
      detectGlobalHostSkillTargets(options).map((target) => target.skillsDir),
    ),
  ];
}

function isExecutableOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawPath =
    env.PATH ??
    env.Path ??
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
  if (!rawPath) {
    return false;
  }

  const dirs = rawPath
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);

  const candidates = buildExecutableCandidates(commandName, env);

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate);
      try {
        if (fs.statSync(fullPath).isFile()) {
          return true;
        }
      } catch {
        // Ignore missing or inaccessible entries while scanning PATH.
      }
    }
  }

  return false;
}

function buildExecutableCandidates(
  commandName: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (process.platform === "win32" && path.extname(commandName) === "") {
    const exts = (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    return [commandName, ...exts.map((ext) => `${commandName}${ext}`)];
  }
  return [commandName];
}
