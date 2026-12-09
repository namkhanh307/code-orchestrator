import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const ProviderNameSchema = z.enum(["agy", "copilot"]);
const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

const RoleConfigSchema = z.object({
  provider: ProviderNameSchema,
  model: z.string().trim().min(1),
  effort: EffortSchema.default("medium"),
  retryEffort: EffortSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const PartialRoleConfigSchema = RoleConfigSchema.partial();

export const WorkerSessionsConfigSchema = z.object({
  keepWorkerSessions: z.boolean().default(false),
  isolateWorkerCwd: z.boolean().default(true),
  cleanupTimeoutMs: z.number().int().positive().default(5_000),
});

export type WorkerSessionsConfig = z.infer<typeof WorkerSessionsConfigSchema>;

const PartialWorkerSessionsConfigSchema = z.object({
  keepWorkerSessions: z.boolean().optional(),
  isolateWorkerCwd: z.boolean().optional(),
  cleanupTimeoutMs: z.number().int().positive().optional(),
});

const ConfigFileSchema = z.object({
  roles: z
    .object({
      planner: PartialRoleConfigSchema.optional(),
      implementer: PartialRoleConfigSchema.optional(),
      reviewer: PartialRoleConfigSchema.optional(),
      investigator: PartialRoleConfigSchema.optional(),
    })
    .optional(),
  verifyCommands: z.array(z.string()).optional(),
  maxRetries: z.number().int().min(1).max(10).optional(),
  maxContextCharacters: z.number().int().positive().optional(),
  skillDirs: z.array(z.string().min(1)).optional(),
  maxSkillCharacters: z.number().int().positive().optional(),
  worktree: z
    .object({
      enabled: z.boolean(),
    })
    .partial()
    .optional(),
  syncGlobalHostSkills: z.boolean().optional(),
  workerSessions: PartialWorkerSessionsConfigSchema.optional(),
});

export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export interface OrchestratorConfig {
  roles: {
    planner: RoleConfig;
    implementer: RoleConfig;
    reviewer: RoleConfig;
    investigator?: Partial<RoleConfig>;
  };
  verifyCommands: string[];
  maxRetries: number;
  maxContextCharacters: number;
  skillDirs?: string[];
  maxSkillCharacters?: number;
  worktree?: {
    enabled: boolean;
  };
  syncGlobalHostSkills?: boolean;
  workerSessions?: WorkerSessionsConfig;
  repositoryPath: string;
}

export const DEFAULT_CONFIG: Omit<OrchestratorConfig, "repositoryPath"> = {
  roles: {
    planner: {
      provider: "agy",
      model: "gemini-4-hydrogen",
      effort: "high",
    },
    implementer: {
      provider: "agy",
      model: "gemini-4-hydrogen",
      effort: "medium",
      retryEffort: "high",
    },
    reviewer: {
      provider: "agy",
      model: "gemini-4-hydrogen",
      effort: "medium",
    },
  },
  verifyCommands: ["npm run typecheck"],
  maxRetries: 3,
  maxContextCharacters: 120_000,
  skillDirs: [".github/skills", ".skills"],
  maxSkillCharacters: 24_000,
  worktree: {
    enabled: true,
  },
  syncGlobalHostSkills: true,
  workerSessions: {
    keepWorkerSessions: false,
    isolateWorkerCwd: true,
    cleanupTimeoutMs: 5_000,
  },
};

export interface LoadConfigOptions {
  globalConfigPath?: string;
  projectRoot?: string;
}

/**
 * Resolves the effective investigator role configuration by merging any
 * configured `roles.investigator` overrides on top of `roles.planner`.
 */
export function resolveInvestigatorRoleConfig(
  config: Pick<OrchestratorConfig, "roles">,
): RoleConfig {
  return {
    ...config.roles.planner,
    ...config.roles.investigator,
  };
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<OrchestratorConfig> {
  const repositoryPath = path.resolve(options.projectRoot ?? process.cwd());
  const globalConfigPath =
    options.globalConfigPath ??
    path.join(os.homedir(), ".code-orchestrator", "config.json");
  const projectConfigPath = path.join(
    repositoryPath,
    ".code-orchestrator",
    "workflow.json",
  );

  const globalJson = await readOptionalConfigFile(globalConfigPath);
  const projectJson = await readOptionalConfigFile(projectConfigPath);
  const mergedInvestigator =
    globalJson.roles?.investigator || projectJson.roles?.investigator
      ? {
          ...globalJson.roles?.investigator,
          ...projectJson.roles?.investigator,
        }
      : undefined;

  return {
    roles: {
      planner: {
        ...DEFAULT_CONFIG.roles.planner,
        ...globalJson.roles?.planner,
        ...projectJson.roles?.planner,
      },
      implementer: {
        ...DEFAULT_CONFIG.roles.implementer,
        ...globalJson.roles?.implementer,
        ...projectJson.roles?.implementer,
      },
      reviewer: {
        ...DEFAULT_CONFIG.roles.reviewer,
        ...globalJson.roles?.reviewer,
        ...projectJson.roles?.reviewer,
      },
      ...(mergedInvestigator ? { investigator: mergedInvestigator } : {}),
    },
    verifyCommands:
      projectJson.verifyCommands ??
      globalJson.verifyCommands ??
      DEFAULT_CONFIG.verifyCommands,
    maxRetries:
      projectJson.maxRetries ??
      globalJson.maxRetries ??
      DEFAULT_CONFIG.maxRetries,
    maxContextCharacters:
      projectJson.maxContextCharacters ??
      globalJson.maxContextCharacters ??
      DEFAULT_CONFIG.maxContextCharacters,
    skillDirs:
      projectJson.skillDirs ??
      globalJson.skillDirs ??
      DEFAULT_CONFIG.skillDirs,
    maxSkillCharacters:
      projectJson.maxSkillCharacters ??
      globalJson.maxSkillCharacters ??
      DEFAULT_CONFIG.maxSkillCharacters,
    worktree: {
      enabled:
        projectJson.worktree?.enabled ??
        globalJson.worktree?.enabled ??
        DEFAULT_CONFIG.worktree?.enabled ??
        true,
    },
    syncGlobalHostSkills:
      projectJson.syncGlobalHostSkills ??
      globalJson.syncGlobalHostSkills ??
      DEFAULT_CONFIG.syncGlobalHostSkills,
    workerSessions: {
      keepWorkerSessions:
        process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS === "1"
          ? true
          : (projectJson.workerSessions?.keepWorkerSessions ??
            globalJson.workerSessions?.keepWorkerSessions ??
            DEFAULT_CONFIG.workerSessions?.keepWorkerSessions ??
            false),
      isolateWorkerCwd:
        projectJson.workerSessions?.isolateWorkerCwd ??
        globalJson.workerSessions?.isolateWorkerCwd ??
        DEFAULT_CONFIG.workerSessions?.isolateWorkerCwd ??
        true,
      cleanupTimeoutMs:
        projectJson.workerSessions?.cleanupTimeoutMs ??
        globalJson.workerSessions?.cleanupTimeoutMs ??
        DEFAULT_CONFIG.workerSessions?.cleanupTimeoutMs ??
        5_000,
    },
    repositoryPath,
  };
}

async function readOptionalConfigFile(
  filePath: string,
): Promise<z.infer<typeof ConfigFileSchema>> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return ConfigFileSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return {};
    }
    throw error;
  }
}
