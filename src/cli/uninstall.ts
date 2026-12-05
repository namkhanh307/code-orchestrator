import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defaultCliRunner } from "../providers/cli-runner.js";
import { pathExists } from "./fs-helpers.js";
import { getGlobalHomeDir, getGlobalHostSkillDirs } from "./paths.js";
import { HOST_SKILL_NAMES, LEGACY_HOST_SKILL_NAMES } from "./setup.js";

const DEFAULT_PACKAGE_NAME = "coding-orchestrator";

export interface RemovedHostSkill {
  hostDir: string;
  skillName: string;
  skillPath: string;
}

export interface PackageUninstallOutcome {
  ok: boolean;
  detail?: string;
}

export type GlobalPackageUninstaller = (
  packageName: string,
) => Promise<PackageUninstallOutcome>;

export interface UninstallOptions {
  homeDir?: string;
  hostSkillDirs?: string[];
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
  keepPackage?: boolean;
  packageName?: string;
  uninstallGlobalPackage?: GlobalPackageUninstaller;
}

export interface UninstallResult {
  homeDir: string;
  dryRun: boolean;
  globalHomeRemoved: boolean;
  removedHostSkills: RemovedHostSkill[];
  packageName: string;
  packageUninstallStatus: "removed" | "planned" | "skipped" | "failed";
  packageUninstallDetail?: string;
  nothingToRemove: boolean;
}

/**
 * Reverses `ensureGlobalHome` (`setup`) by removing `~/.code-orchestrator/`,
 * cleaning orchestrator host skills (`co-investigate`, `co-plan-task`, `co-run-task`
 * plus any legacy unprefixed `investigate`, `plan-task`, `run-task`)
 * from Antigravity/Copilot skill directories, and uninstalling the global npm package.
 */
export async function uninstallGlobal(
  options: UninstallOptions = {},
): Promise<UninstallResult> {
  const homeDir = getGlobalHomeDir(options.homeDir);
  const dryRun = options.dryRun ?? false;
  const keepPackage = options.keepPackage ?? false;
  const packageName = options.packageName ?? (await readBundledPackageName());

  let globalHomeRemoved = false;
  if (await pathExists(homeDir)) {
    globalHomeRemoved = true;
    if (!dryRun) {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  }

  const hostSkillDirs = resolveUninstallHostSkillDirs(options);
  const removedHostSkills: RemovedHostSkill[] = [];
  const candidateHostSkills = [
    ...new Set<string>([...HOST_SKILL_NAMES, ...LEGACY_HOST_SKILL_NAMES]),
  ];

  for (const hostDir of hostSkillDirs) {
    for (const skillName of candidateHostSkills) {
      const skillPath = path.join(hostDir, skillName);
      if (await pathExists(skillPath)) {
        removedHostSkills.push({ hostDir, skillName, skillPath });
        if (!dryRun) {
          await fs.rm(skillPath, { recursive: true, force: true });
        }
      }
    }
  }

  let packageUninstallStatus: UninstallResult["packageUninstallStatus"];
  let packageUninstallDetail: string | undefined;

  if (keepPackage) {
    packageUninstallStatus = "skipped";
  } else if (dryRun) {
    packageUninstallStatus = "planned";
  } else {
    const uninstaller =
      options.uninstallGlobalPackage ?? defaultGlobalPackageUninstaller;
    const outcome = await uninstaller(packageName);
    packageUninstallStatus = outcome.ok ? "removed" : "failed";
    packageUninstallDetail = outcome.detail;
  }

  const nothingToRemove =
    !globalHomeRemoved && removedHostSkills.length === 0 && keepPackage;

  return {
    homeDir,
    dryRun,
    globalHomeRemoved,
    removedHostSkills,
    packageName,
    packageUninstallStatus,
    packageUninstallDetail,
    nothingToRemove,
  };
}

function resolveUninstallHostSkillDirs(options: UninstallOptions): string[] {
  if (options.hostSkillDirs !== undefined) {
    return [...new Set(options.hostSkillDirs.map((dir) => path.resolve(dir)))];
  }

  const env = options.env ?? process.env;
  const agyOverride = env.AGY_SKILLS_DIR?.trim();
  const copilotOverride = env.COPILOT_SKILLS_DIR?.trim();

  // Prevent tests passing an isolated options.homeDir from mutating real ~/.gemini or ~/.copilot.
  if (options.homeDir !== undefined) {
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
    includeMissingParents: true,
    env,
    userHomeDir: options.userHomeDir,
  });
}

async function readBundledPackageName(): Promise<string> {
  const pkgPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "package.json",
  );
  try {
    const raw = await fs.readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
      return parsed.name.trim();
    }
  } catch {
    // Fall back to default package name.
  }
  return DEFAULT_PACKAGE_NAME;
}

async function defaultGlobalPackageUninstaller(
  packageName: string,
): Promise<PackageUninstallOutcome> {
  try {
    const result = await defaultCliRunner(
      "npm",
      ["uninstall", "-g", packageName],
      {
        shell: process.platform === "win32",
        timeoutMs: 60_000,
      },
    );
    if (result.exitCode === 0) {
      return { ok: true };
    }
    const detail =
      result.stderr.trim() ||
      result.stdout.trim() ||
      `npm exited with code ${result.exitCode}`;
    return { ok: false, detail };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, detail };
  }
}
