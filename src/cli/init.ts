import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { loadConfig } from "../config.js";
import {
  copyDirectoryEntries,
  copyFileIfMissing,
  pathExists,
  writeFileAtomic,
} from "./fs-helpers.js";
import {
  getBundledTemplatesDir,
  getGlobalHomeDir,
  getGlobalSkillsDir,
  getProjectMemoryDir,
  getProjectOrchestratorDir,
  getProjectPlansDir,
  getProjectRunsDir,
  getProjectSkillsDir,
  getProjectSpecsDir,
} from "./paths.js";
import { ensureGlobalHome } from "./setup.js";

export const SKILL_SYNC_MANIFEST_FILENAME = ".skill-sync-manifest.json";

export interface SkillSyncManifest {
  schemaVersion: 1;
  updatedAt: string;
  files: Record<string, string>;
}

export interface InitOptions {
  homeDir?: string;
  templatesDir?: string;
  force?: boolean;
  globalHosts?: boolean;
  hostSkillDirs?: string[];
  syncGlobalHostSkills?: boolean;
}

export interface InitResult {
  projectRoot: string;
  skillsCopied: string[];
  hooksCopied: string[];
  syncedHostSkillDirs: string[];
}

export async function initProject(
  projectRoot: string,
  options: InitOptions = {},
): Promise<InitResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const homeDir = getGlobalHomeDir(options.homeDir);
  const templatesDir = options.templatesDir ?? getBundledTemplatesDir();
  const config = await loadConfig({
    projectRoot: resolvedRoot,
    globalConfigPath: path.join(homeDir, "config.json"),
  });

  const setupResult = await ensureGlobalHome({
    homeDir: options.homeDir,
    templatesDir,
    force: options.force,
    globalHosts: options.globalHosts,
    hostSkillDirs: options.hostSkillDirs,
    syncGlobalHostSkills:
      options.syncGlobalHostSkills ?? config.syncGlobalHostSkills,
  });

  const projectOrchDir = getProjectOrchestratorDir(resolvedRoot);
  const projectSkillsDir = getProjectSkillsDir(resolvedRoot);
  const memoryDir = getProjectMemoryDir(resolvedRoot);

  await Promise.all([
    fs.mkdir(path.join(projectOrchDir, "hooks"), { recursive: true }),
    fs.mkdir(getProjectSpecsDir(resolvedRoot), { recursive: true }),
    fs.mkdir(getProjectPlansDir(resolvedRoot), { recursive: true }),
    fs.mkdir(getProjectRunsDir(resolvedRoot), { recursive: true }),
    fs.mkdir(path.join(memoryDir, "domains"), { recursive: true }),
  ]);

  await ensureAgentsSessionEntryProtocol(resolvedRoot, templatesDir);

  const defaultWorkflowSrc = path.join(homeDir, "workflows", "coding.json");
  await copyFileIfMissing(
    defaultWorkflowSrc,
    path.join(projectOrchDir, "workflow.json"),
  );

  const memoryPath = path.join(projectOrchDir, "memory.json");
  if (!(await pathExists(memoryPath))) {
    await fs.writeFile(
      memoryPath,
      JSON.stringify({ entries: [] }, null, 2) + "\n",
      "utf8",
    );
  }

  const memoryIndexPath = path.join(memoryDir, "index.json");
  if (!(await pathExists(memoryIndexPath))) {
    await fs.writeFile(
      memoryIndexPath,
      JSON.stringify({ schemaVersion: 1, domains: [] }, null, 2) + "\n",
      "utf8",
    );
  }

  const skillsCopied = await copyDirectoryEntries(
    getGlobalSkillsDir(options.homeDir),
    projectSkillsDir,
    { overwriteExisting: false },
  );

  const manifest = await readSkillSyncManifest(resolvedRoot);
  for (const skillName of skillsCopied) {
    const skillDir = path.join(projectSkillsDir, skillName);
    const relFiles = await collectFilesRecursive(skillDir);
    for (const relFile of relFiles) {
      const key = toManifestKey(skillName, relFile);
      manifest.files[key] = await sha256File(path.join(skillDir, relFile));
    }
  }
  await writeSkillSyncManifest(resolvedRoot, manifest);

  const hooksCopied = await copyDirectoryEntries(
    path.join(homeDir, "hooks"),
    path.join(projectOrchDir, "hooks"),
    { overwriteExisting: false },
  );

  await ensureProjectGitignores(resolvedRoot);

  return {
    projectRoot: resolvedRoot,
    skillsCopied,
    hooksCopied,
    syncedHostSkillDirs: setupResult.syncedHostSkillDirs,
  };
}

export async function ensureAgentsSessionEntryProtocol(
  projectRoot: string,
  templatesDir: string = getBundledTemplatesDir(),
): Promise<void> {
  const destAgentsPath = path.join(projectRoot, "AGENTS.md");
  const templateAgentsPath = path.join(templatesDir, "AGENTS.md");

  if (!(await pathExists(destAgentsPath))) {
    await copyFileIfMissing(templateAgentsPath, destAgentsPath);
    return;
  }

  const existing = await fs.readFile(destAgentsPath, "utf8");
  if (/^##\s+Session Entry Protocol\b/m.test(existing)) {
    return;
  }

  if (!(await pathExists(templateAgentsPath))) {
    return;
  }

  const templateContent = await fs.readFile(templateAgentsPath, "utf8");
  const section = extractSessionEntrySection(templateContent);
  if (!section) {
    return;
  }

  const trimmed = existing.trimEnd();
  const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
  await writeFileAtomic(destAgentsPath, `${prefix}${section}\n`);
}

function extractSessionEntrySection(content: string): string | undefined {
  const startMatch = /^##\s+Session Entry Protocol\b/m.exec(content);
  if (!startMatch) {
    return undefined;
  }

  const rest = content.slice(startMatch.index);
  const nextHeading = /\r?\n##\s+/.exec(rest.slice(startMatch[0].length));
  const section = nextHeading
    ? rest.slice(0, startMatch[0].length + nextHeading.index)
    : rest;
  return section.trimEnd();
}

export const PROJECT_ROOT_GITIGNORE_ENTRIES = [
  ".worktrees/",
  ".code-orchestrator/runs/",
  ".code-orchestrator/garf-index.json",
  ".code-orchestrator/worker-cwd/",
] as const;

export async function ensureProjectGitignores(projectRoot: string): Promise<void> {
  const rootGitignorePath = path.join(projectRoot, ".gitignore");
  await ensureGitignoreEntries(rootGitignorePath, [
    ...PROJECT_ROOT_GITIGNORE_ENTRIES,
  ]);

  const orchGitignorePath = path.join(
    getProjectOrchestratorDir(projectRoot),
    ".gitignore",
  );
  await ensureGitignoreEntries(orchGitignorePath, [
    "runs/",
    "specs/draft-spec.md",
    "specs/draft-spec-*.md",
    "worker-cwd/",
  ]);
}

async function ensureGitignoreEntries(
  gitignorePath: string,
  entries: string[],
): Promise<void> {
  await fs.mkdir(path.dirname(gitignorePath), { recursive: true });
  const existing = (await pathExists(gitignorePath))
    ? await fs.readFile(gitignorePath, "utf8")
    : "";

  const lines = new Set(
    existing.split(/\r?\n/).map((line) => line.trim()),
  );
  const missing = entries.filter((entry) => !lines.has(entry));
  if (missing.length === 0) {
    return;
  }

  const separator =
    existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await fs.writeFile(
    gitignorePath,
    `${existing}${separator}${missing.join("\n")}\n`,
    "utf8",
  );
}

export function getSkillSyncManifestPath(projectRoot: string): string {
  return path.join(
    getProjectOrchestratorDir(projectRoot),
    SKILL_SYNC_MANIFEST_FILENAME,
  );
}

export async function readSkillSyncManifest(
  projectRoot: string,
): Promise<SkillSyncManifest> {
  const manifestPath = getSkillSyncManifestPath(projectRoot);
  if (!(await pathExists(manifestPath))) {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      files: {},
    };
  }

  try {
    const raw = await fs.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SkillSyncManifest>;
    if (
      parsed &&
      parsed.schemaVersion === 1 &&
      parsed.files &&
      typeof parsed.files === "object" &&
      !Array.isArray(parsed.files)
    ) {
      return {
        schemaVersion: 1,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date().toISOString(),
        files: { ...parsed.files },
      };
    }
    console.warn(
      `Warning: Invalid skill sync manifest at ${manifestPath}; resetting manifest.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `Warning: Failed to read skill sync manifest at ${manifestPath} (${message}); resetting manifest.`,
    );
  }

  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    files: {},
  };
}

export async function writeSkillSyncManifest(
  projectRoot: string,
  manifest: SkillSyncManifest,
): Promise<void> {
  const manifestPath = getSkillSyncManifestPath(projectRoot);
  const payload: SkillSyncManifest = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    files: manifest.files,
  };
  await writeFileAtomic(manifestPath, JSON.stringify(payload, null, 2) + "\n");
}

export async function collectFilesRecursive(
  dirPath: string,
  prefix = "",
): Promise<string[]> {
  if (!(await pathExists(dirPath))) {
    return [];
  }

  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursive(full, rel)));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }

  return results;
}

export async function sha256File(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

export function toManifestKey(skillName: string, relFile: string): string {
  return `${skillName}/${relFile.replace(/\\/g, "/")}`;
}
