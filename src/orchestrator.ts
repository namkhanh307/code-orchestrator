import fs from "node:fs/promises";
import path from "node:path";

import {
  loadConfig,
  resolveInvestigatorRoleConfig,
  type OrchestratorConfig,
} from "./config.js";
import { pathExists } from "./cli/fs-helpers.js";
import { ensureGlobalHome } from "./cli/setup.js";
import { createProviderForRole } from "./providers/factory.js";
import type { ModelProvider } from "./providers/provider.js";
import { investigateQuestion } from "./agents/investigator.js";
import { createPlan } from "./agents/planner.js";
import {
  collectRepositoryContext,
  collectScopedRepositoryContext,
} from "./repository/context.js";
import { assertNoSymlinkInPath, resolveSafePath } from "./repository/changes.js";
import {
  collectStepSymbolEdgeContext,
  type GarfRunner,
} from "./repository/symbol-context.js";
import type { VerificationSummary } from "./repository/verify.js";
import {
  loadSelectedSkills,
  loadSkillIndex,
  selectSkillsForPlanning,
} from "./skills/loader.js";
import {
  formatMemoryForPrompt,
  queryMemory,
  queryMemoryForPaths,
} from "./memory/store.js";
import {
  createPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "./planning/plan-store.js";
import {
  runHeadlessPlan,
  runInteractivePlan,
  type HeadlessPlanResult,
  type InteractivePlanResult,
  type PromptIO,
} from "./planning/interview.js";
import { compileSpecFileToPlan, compileSpecToPlanHeadless } from "./planning/spec-compiler.js";
import { listRunStates, loadRunState } from "./execution/run-store.js";
import {
  assertRecursionDepthAllowed,
  executePlanRun,
  MAX_RECURSION_DEPTH,
  RECURSION_DEPTH_ENV,
  resumePlanRun,
  type StepExecutionResult,
  type StepExecutorProviders,
} from "./execution/step-executor.js";
import type { InvestigationReport } from "./schemas/investigation.js";
import type { CodeReview } from "./schemas/review.js";
import type { ImplementationResult } from "./schemas/implementation.js";
import type { TaskPlan } from "./schemas/plan.js";
import type { RunState } from "./schemas/run-state.js";

export { MAX_RECURSION_DEPTH, RECURSION_DEPTH_ENV };

export interface RunInvestigationOptions {
  repoRoot?: string;
  question: string;
  paths?: string[];
  symbols?: string[];
  saveSpecPath?: string;
  config?: OrchestratorConfig;
  provider?: ModelProvider;
  garfRunner?: GarfRunner;
}

export interface RunInvestigationResult {
  report: InvestigationReport;
  savedSpecPath?: string;
}

export interface WorkflowResult {
  task: string;
  runId: string;
  branch: string;
  worktreePath: string;
  commitHash?: string;
  attempts: number;
  plan: TaskPlan;
  implementation: ImplementationResult;
  verification: VerificationSummary;
  review?: CodeReview;
  exitCode?: 0 | 2 | 3;
  runState?: RunState;
}

export async function runWorkflow(
  task: string,
  options: { stepApprovalMode?: boolean } = {},
): Promise<WorkflowResult> {
  assertRecursionDepthAllowed();
  await ensureGlobalHome();
  const config = await loadConfig();
  const providers = createProviders(config);

  const [initialContext, skillIndex, memoryResult] = await Promise.all([
    collectRepositoryContext(config.repositoryPath, config.maxContextCharacters),
    loadSkillIndex(config.repositoryPath, undefined, {
      skillDirs: config.skillDirs,
    }),
    queryMemory(config.repositoryPath, { topic: task }).catch(() => undefined),
  ]);
  const memoryContext = memoryResult ? formatMemoryForPrompt(memoryResult) : "";
  const plannerMatched = selectSkillsForPlanning(task, undefined, skillIndex);
  const activePlannerSkills = await loadSelectedSkills(
    plannerMatched.map((s) => s.name),
    skillIndex,
    { role: "planner", maxTotalChars: 12_000 },
  );

  const rawPlan = await createPlan(
    providers.planner,
    task,
    initialContext,
    skillIndex,
    {
      memoryContext: memoryContext || undefined,
      activePlannerSkills,
    },
  );
  const orderedSteps = orderPlanSteps(rawPlan.steps);
  const planArtifact = createPlanArtifact({
    taskPlan: { ...rawPlan, steps: orderedSteps },
    sourceTask: task,
    status: "approved",
  });
  const planPath = await savePlanArtifact(config.repositoryPath, planArtifact);

  const execResult = await executePlanRun({
    config,
    planPath,
    providers,
    stepApprovalMode: options.stepApprovalMode,
  });

  return toWorkflowResult(task, execResult);
}

export async function runPlanCommand(options: {
  goal?: string;
  specPath?: string;
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  await ensureGlobalHome();
  const config = await loadConfig();
  const plannerProvider = createProviderForRole(config.roles.planner, {
    repoRoot: config.repositoryPath,
    workerSessions: config.workerSessions,
  });

  if (options.specPath) {
    return compileSpecFileToPlan({
      projectRoot: config.repositoryPath,
      specPath: options.specPath,
      plannerProvider,
      maxContextCharacters: config.maxContextCharacters,
      skillDirs: config.skillDirs,
      io: options.io,
    });
  }

  return runInteractivePlan({
    projectRoot: config.repositoryPath,
    goal: options.goal ?? "",
    plannerProvider,
    maxContextCharacters: config.maxContextCharacters,
    skillDirs: config.skillDirs,
    io: options.io,
  });
}

export async function runPlanCommandHeadless(options: {
  goal?: string;
  specPath?: string;
  skipClarification?: boolean;
  autoApprove?: boolean;
  plannerProvider?: ModelProvider;
  projectRoot?: string;
  homeDir?: string;
}): Promise<HeadlessPlanResult> {
  await ensureGlobalHome(
    options.homeDir !== undefined ? { homeDir: options.homeDir } : undefined,
  );
  const config =
    options.projectRoot !== undefined || options.homeDir !== undefined
      ? await loadConfig({
          projectRoot: options.projectRoot,
          globalConfigPath:
            options.homeDir !== undefined
              ? path.join(options.homeDir, "config.json")
              : undefined,
        })
      : await loadConfig();
  const plannerProvider =
    options.plannerProvider ??
    createProviderForRole(config.roles.planner, {
      repoRoot: config.repositoryPath,
      workerSessions: config.workerSessions,
    });

  if (options.specPath) {
    return compileSpecToPlanHeadless({
      projectRoot: config.repositoryPath,
      specPath: options.specPath,
      skipClarification: options.skipClarification,
      autoApprove: options.autoApprove,
      plannerProvider,
      maxContextCharacters: config.maxContextCharacters,
      skillDirs: config.skillDirs,
    });
  }

  return runHeadlessPlan({
    projectRoot: config.repositoryPath,
    goal: options.goal ?? "",
    skipClarification: options.skipClarification,
    autoApprove: options.autoApprove,
    plannerProvider,
    maxContextCharacters: config.maxContextCharacters,
    skillDirs: config.skillDirs,
  });
}

export async function runApprovedPlanWorkflow(
  planPath: string,
  options: { stepApprovalMode?: boolean } = {},
): Promise<StepExecutionResult> {
  assertRecursionDepthAllowed();
  await ensureGlobalHome();
  const config = await loadConfig();
  const providers = createProviders(config);

  return executePlanRun({
    config,
    planPath,
    providers,
    stepApprovalMode: options.stepApprovalMode,
  });
}

export async function resumeWorkflow(
  runId: string,
  options: {
    note?: string;
    approve?: boolean;
    cleanStep?: boolean;
    allowPaths?: string[];
  } = {},
): Promise<StepExecutionResult> {
  assertRecursionDepthAllowed();
  await ensureGlobalHome();
  const config = await loadConfig();
  const providers = createProviders(config);

  return resumePlanRun({
    config,
    runId,
    providers,
    note: options.note,
    approve: options.approve,
    cleanStep: options.cleanStep,
    allowPaths: options.allowPaths,
  });
}

export async function runInvestigation(
  options: RunInvestigationOptions,
): Promise<RunInvestigationResult> {
  const config =
    options.config ?? (await loadConfig({ projectRoot: options.repoRoot }));
  const repoRoot = path.resolve(options.repoRoot ?? config.repositoryPath);
  const investigatorRole = resolveInvestigatorRoleConfig(config);
  const provider =
    options.provider ??
    createProviderForRole(investigatorRole, {
      repoRoot: config.repositoryPath,
      workerSessions: config.workerSessions,
    });

  const targetPaths = await Promise.all(
    (options.paths ?? []).map((item) => resolveTargetPath(repoRoot, item)),
  );
  const extractedHints = await resolveExistingExtractedHints(
    repoRoot,
    extractPathHintsFromQuestion(options.question, repoRoot),
  );
  const targetSymbols = options.symbols ?? [];
  const focusPaths = Array.from(new Set([...targetPaths, ...extractedHints]));
  const hasPathsOrSymbols = focusPaths.length > 0 || targetSymbols.length > 0;

  const [repositoryContext, symbolContext, memoryResult, skillIndex] =
    await Promise.all([
      collectScopedRepositoryContext(repoRoot, {
        maxCharacters: config.maxContextCharacters,
        focusPaths,
        priorityPaths: focusPaths,
      }),
      hasPathsOrSymbols
        ? collectStepSymbolEdgeContext(repoRoot, {
            targetPaths: focusPaths,
            symbols: targetSymbols.length > 0 ? targetSymbols : undefined,
            runner: options.garfRunner,
          }).catch(() => "")
        : Promise.resolve(""),
      queryMemoryForPaths(repoRoot, {
        topics: [options.question],
        paths: focusPaths.length > 0 ? focusPaths : undefined,
      }).catch(() => undefined),
      loadSkillIndex(repoRoot, undefined, {
        skillDirs: config.skillDirs,
      }).catch(() => []),
    ]);

  const memoryContext = memoryResult ? formatMemoryForPrompt(memoryResult) : "";

  const diagnosticSkillNames: string[] = [];
  const diagnosticSkill =
    skillIndex.find((skill) => skill.name === "co-diagnosing-bugs") ??
    skillIndex.find((skill) => skill.name === "diagnosing-bugs");
  if (diagnosticSkill) {
    diagnosticSkillNames.push(diagnosticSkill.name);
  }
  for (const matched of selectSkillsForPlanning(
    options.question,
    undefined,
    skillIndex,
    3,
  )) {
    if (!diagnosticSkillNames.includes(matched.name)) {
      diagnosticSkillNames.push(matched.name);
    }
  }

  const activeSkills =
    diagnosticSkillNames.length > 0
      ? await loadSelectedSkills(
          diagnosticSkillNames.slice(0, 3),
          skillIndex,
          { role: "planner", maxTotalChars: 12_000 },
        )
      : [];

  const report = await investigateQuestion({
    provider,
    question: options.question,
    repositoryContext,
    symbolContext: symbolContext || undefined,
    memoryContext: memoryContext || undefined,
    skillsContext: activeSkills.length > 0 ? activeSkills : undefined,
    effort: investigatorRole.effort,
    timeoutMs: investigatorRole.timeoutMs,
  });

  let savedSpecPath: string | undefined;
  if (
    options.saveSpecPath !== undefined &&
    options.saveSpecPath.trim() !== ""
  ) {
    const requestedSpecPath = path.isAbsolute(options.saveSpecPath)
      ? options.saveSpecPath
      : path.resolve(repoRoot, options.saveSpecPath);
    savedSpecPath = await resolveNonConflictingFilePath(requestedSpecPath);
    const markdown = report.suggestedSpecMarkdown?.trim()
      ? `${report.suggestedSpecMarkdown.trim()}\n`
      : formatInvestigationReportMarkdown(report);
    await fs.mkdir(path.dirname(savedSpecPath), { recursive: true });
    await fs.writeFile(savedSpecPath, markdown, "utf8");
  }

  return { report, savedSpecPath };
}

export async function getWorkflowStatus(
  runId?: string,
): Promise<{ runs: RunState[] }> {
  const config = await loadConfig();
  if (runId) {
    return { runs: [await loadRunState(config.repositoryPath, runId)] };
  }
  return { runs: await listRunStates(config.repositoryPath) };
}

function createProviders(config: OrchestratorConfig): StepExecutorProviders {
  const sessionOptions = {
    repoRoot: config.repositoryPath,
    workerSessions: config.workerSessions,
  };
  return {
    planner: createProviderForRole(config.roles.planner, sessionOptions),
    implementer: createProviderForRole(config.roles.implementer, sessionOptions),
    reviewer: createProviderForRole(config.roles.reviewer, sessionOptions),
  };
}

function toWorkflowResult(
  task: string,
  execResult: StepExecutionResult,
): WorkflowResult {
  const totalAttempts = execResult.runState.steps.reduce(
    (sum, step) => sum + step.attempts,
    0,
  );
  const lastCommitted = [...execResult.runState.steps]
    .reverse()
    .find((step) => Boolean(step.commitHash));

  return {
    task,
    runId: execResult.runState.runId,
    branch: execResult.runState.branch,
    worktreePath: execResult.runState.worktreePath,
    commitHash: lastCommitted?.commitHash,
    attempts: Math.max(1, totalAttempts),
    plan: execResult.plan,
    implementation: execResult.lastImplementation ?? {
      summary: execResult.runState.status,
      changes: [],
      validationCommands: [],
      concerns: [],
    },
    verification: execResult.lastVerification ?? {
      allPassed: execResult.exitCode === 0,
      results: [],
    },
    review: execResult.lastReview,
    exitCode: execResult.exitCode,
    runState: execResult.runState,
  };
}

/**
 * Extracts repository-relative path hints from an investigation question,
 * supporting IDE `@path` mentions, `:line`/`#Lline` suffixes, relative
 * POSIX/Windows paths, and in-repo absolute paths.
 */
export function extractPathHintsFromQuestion(
  question: string,
  repoRoot?: string,
): string[] {
  const windowsAbsPattern = /^[A-Za-z]:(?:[\\/][A-Za-z0-9_.@~+[\]-]+)+$/;
  const posixAbsPattern = /^(?:\/[A-Za-z0-9_.@~+[\]-]+)+$/;
  const relativePattern = /^(?:\.[\\/])?[A-Za-z0-9_.@~+[\]-]+(?:[\\/][A-Za-z0-9_.@~+[\]-]+)+$/;

  const hints: string[] = [];
  for (const rawToken of question.split(/\s+/)) {
    const trimmed = rawToken
      .replace(/^[\s("'\[`<]+/, "")
      .replace(/[\s)"'\]`>,.;:!?]+$/, "");

    if (!trimmed || trimmed.includes("://")) {
      continue;
    }

    const cleaned = stripLocationSuffix(trimmed).replace(/[\\/]+$/, "");
    if (!cleaned) {
      continue;
    }

    const candidate = cleaned.startsWith("@") ? cleaned.slice(1) : cleaned;
    if (
      !windowsAbsPattern.test(candidate) &&
      !posixAbsPattern.test(candidate) &&
      !relativePattern.test(candidate)
    ) {
      continue;
    }

    const normalized = normalizeFocusPath(candidate, repoRoot);
    if (normalized) {
      hints.push(normalized);
    }
  }

  return Array.from(new Set(hints));
}

function stripLocationSuffix(token: string): string {
  const withoutHash = token.replace(/#L\d+(?:-L?\d+)?$/i, "");
  const lineSuffixMatch =
    /^(.*[\\/][^\\/]+|[^:\\/]+\.[A-Za-z0-9]+):\d+(?:-\d+|:\d+)?$/.exec(
      withoutHash,
    );
  return lineSuffixMatch ? lineSuffixMatch[1]! : withoutHash;
}

async function isSafeExistingRepoPath(
  repoRoot: string,
  relPath: string,
): Promise<boolean> {
  if (!relPath || relPath === ".") {
    return false;
  }
  try {
    const resolved = resolveSafePath(repoRoot, relPath);
    await assertNoSymlinkInPath(repoRoot, resolved);
    const stat = await fs.lstat(resolved);
    return !stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory());
  } catch {
    return false;
  }
}

async function resolveTargetPath(
  repoRoot: string,
  rawPath: string,
): Promise<string> {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("@")) {
    const literalCandidate = normalizeFocusPath(trimmed, repoRoot, {
      stripLeadingAt: false,
    });
    if (
      literalCandidate &&
      (await isSafeExistingRepoPath(repoRoot, literalCandidate))
    ) {
      return literalCandidate;
    }
  }
  return normalizeFocusPath(trimmed, repoRoot) ?? trimmed;
}

async function resolveExistingExtractedHints(
  repoRoot: string,
  hints: readonly string[],
): Promise<string[]> {
  const existing: string[] = [];
  for (const hint of hints) {
    if (await isSafeExistingRepoPath(repoRoot, hint)) {
      existing.push(hint);
    } else if (await isSafeExistingRepoPath(repoRoot, `@${hint}`)) {
      existing.push(`@${hint}`);
    }
  }
  return existing;
}

/**
 * Normalizes a relative or in-repo absolute path candidate into a
 * forward-slash repository-relative path, returning `undefined` when outside
 * `repoRoot` or invalid.
 */
function normalizeFocusPath(
  candidate: string,
  repoRoot?: string,
  options: { stripLeadingAt?: boolean } = {},
): string | undefined {
  let trimmed = stripLocationSuffix(candidate.trim()).replace(/[\\/]+$/, "");
  if (options.stripLeadingAt !== false && trimmed.startsWith("@")) {
    trimmed = trimmed.slice(1).replace(/[\\/]+$/, "");
  }
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) {
    return undefined;
  }

  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return undefined;
  }

  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    if (!repoRoot || !/^[A-Za-z]:[\\/]/.test(repoRoot)) {
      return undefined;
    }
    const rel = path.win32.relative(repoRoot, trimmed);
    if (
      !rel ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("..\\") ||
      rel.startsWith("../") ||
      path.win32.isAbsolute(rel)
    ) {
      return undefined;
    }
    return rel.replace(/\\/g, "/").replace(/\/+$/, "");
  }

  if (trimmed.startsWith("/")) {
    if (!repoRoot || !repoRoot.startsWith("/")) {
      return undefined;
    }
    const rel = path.posix.relative(repoRoot, trimmed);
    if (
      !rel ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("../") ||
      path.posix.isAbsolute(rel)
    ) {
      return undefined;
    }
    return rel.replace(/\/+$/, "");
  }

  const normalized = trimmed
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return undefined;
  }

  return normalized;
}

function formatSpecTimestamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
}

/**
 * Resolves a spec file output path without overwriting existing files by
 * appending a UTC timestamp suffix and, if needed, an incrementing counter.
 */
export async function resolveNonConflictingFilePath(
  targetPath: string,
  now: Date = new Date(),
): Promise<string> {
  if (!(await pathExists(targetPath))) {
    return targetPath;
  }

  const parsed = path.parse(targetPath);
  const stamp = formatSpecTimestamp(now);
  const timestampedPath = path.join(
    parsed.dir,
    `${parsed.name}-${stamp}${parsed.ext}`,
  );
  if (!(await pathExists(timestampedPath))) {
    return timestampedPath;
  }

  for (let counter = 2; counter <= 1000; counter += 1) {
    const candidate = path.join(
      parsed.dir,
      `${parsed.name}-${stamp}-${counter}${parsed.ext}`,
    );
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }

  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return path.join(parsed.dir, `${parsed.name}-${stamp}-${rand}${parsed.ext}`);
}

function formatInvestigationReportMarkdown(report: InvestigationReport): string {
  const lines: string[] = [
    `# Investigation: ${report.question}`,
    "",
    "## Answer",
    report.answer,
    "",
    `- **Confidence:** ${report.confidence}`,
    `- **Recommended Next Step:** ${report.recommendedNextStep}`,
    "",
    "## Evidence",
    ...report.evidence.map((item) => {
      const location = [item.file, item.lines].filter(Boolean).join(":");
      const symbol = item.symbol ? ` (${item.symbol})` : "";
      return `- \`${location}\`${symbol}: ${item.observation}`;
    }),
  ];

  if (report.executionTrace.length > 0) {
    lines.push("", "## Execution Trace", ...report.executionTrace.map((step) => `- ${step}`));
  }

  if (report.risksAndBlastRadius.length > 0) {
    lines.push(
      "",
      "## Risks and Blast Radius",
      ...report.risksAndBlastRadius.map((risk) => `- ${risk}`),
    );
  }

  if (report.openQuestions.length > 0) {
    lines.push(
      "",
      "## Open Questions",
      ...report.openQuestions.map((item) => `- ${item}`),
    );
  }

  return `${lines.join("\n")}\n`;
}
