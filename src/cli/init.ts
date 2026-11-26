import fs from "node:fs/promises";
import path from "node:path";

import { copyDirectoryEntries, copyFileIfMissing, pathExists } from "./fs-helpers.js";
import {
  getBundledTemplatesDir,
  getGlobalHomeDir,
  getProjectOrchestratorDir,
  getProjectSkillsDir,
} from "./paths.js";
import { ensureGlobalHome } from "./setup.js";

export interface InitOptions {
  homeDir?: string;
  templatesDir?: string;
}

export interface InitResult {
  projectRoot: string;
  skillsCopied: string[];
  hooksCopied: string[];
}

export async function initProject(
  projectRoot: string,
  options: InitOptions = {},
): Promise<InitResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const homeDir = getGlobalHomeDir(options.homeDir);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();

  await ensureGlobalHome({ homeDir, templatesDir });

  const projectOrchDir = getProjectOrchestratorDir(resolvedRoot);
  const projectSkillsDir = getProjectSkillsDir(resolvedRoot);

  await fs.mkdir(path.join(projectOrchDir, "hooks"), { recursive: true });

  await copyFileIfMissing(
    path.join(templatesDir, "AGENTS.md"),
    path.join(resolvedRoot, "AGENTS.md"),
  );

  const defaultWorkflowSrc = path.join(homeDir, "workflows", "coding.json");
  await copyFileIfMissing(
    defaultWorkflowSrc,
    path.join(projectOrchDir, "workflow.json"),
  );

  const memoryPath = path.join(projectOrchDir, "memory.json");
  if (!(await pathExists(memoryPath))) {
    await fs.writeFile(memoryPath, JSON.stringify({ entries: [] }, null, 2) + "\n", "utf8");
  }

  const memoryDir = path.join(projectOrchDir, "memory");
  await fs.mkdir(path.join(memoryDir, "domains"), { recursive: true });
  const memoryIndexPath = path.join(memoryDir, "index.json");
  if (!(await pathExists(memoryIndexPath))) {
    await fs.writeFile(
      memoryIndexPath,
      JSON.stringify({ schemaVersion: 1, domains: [] }, null, 2) + "\n",
      "utf8",
    );
  }

  const skillsCopied = await copyDirectoryEntries(
    path.join(homeDir, "skills"),
    projectSkillsDir,
    { overwriteExisting: false },
  );

  const hooksCopied = await copyDirectoryEntries(
    path.join(homeDir, "hooks"),
    path.join(projectOrchDir, "hooks"),
    { overwriteExisting: false },
  );

  await ensureGitignoreEntry(resolvedRoot, ".worktrees/");
  await ensureGitignoreEntry(resolvedRoot, ".code-orchestrator/runs/");
  await ensureGitignoreEntry(resolvedRoot, ".code-orchestrator/garf-index.json");

  return {
    projectRoot: resolvedRoot,
    skillsCopied,
    hooksCopied,
  };
}

async function ensureGitignoreEntry(
  projectRoot: string,
  entry: string,
): Promise<void> {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  const existing = (await pathExists(gitignorePath))
    ? await fs.readFile(gitignorePath, "utf8")
    : "";

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(entry)) {
    return;
  }

  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await fs.writeFile(gitignorePath, `${existing}${separator}${entry}\n`, "utf8");
}
