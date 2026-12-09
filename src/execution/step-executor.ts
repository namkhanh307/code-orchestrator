import { pathExists } from "../cli/fs-helpers.js";
import type { OrchestratorConfig } from "../config.js";
import {
  createImplementation,
  type CompletedStepSummary,
  type RepairContext,
} from "../agents/implementer.js";
import { reviewBranch, reviewStep, enforceReviewDoDGate } from "../agents/reviewer.js";
import {
  formatMemoryForPrompt,
  learnMemory,
  queryMemoryForPaths,
} from "../memory/store.js";
import { RECURSION_DEPTH_ENV } from "../providers/cli-runner.js";
import type { ModelProvider } from "../providers/provider.js";
import {
  applyChanges,
  normalizeRepoRelativePath,
  ScopeViolationError,
} from "../repository/changes.js";
import { collectScopedRepositoryContext } from "../repository/context.js";
import {
  collectStepSymbolEdgeContext,
  type GarfRunner,
} from "../repository/symbol-context.js";
import {
  runVerificationCommands,
  type VerificationSummary,
} from "../repository/verify.js";
import {
  commitWorktreeChanges,
  createWorktree,
  generateRunId,
  getBranchDiff,
  getCurrentBranch,
  getHeadCommit,
  getWorktreeDiff,
  resetWorktreeUncommitted,
} from "../repository/worktree.js";
import {
  computePlanScopeDigest,
  loadPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
  validateStepOwnedPaths,
} from "../planning/plan-store.js";
import type { ImplementationResult } from "../schemas/implementation.js";
import type { PlanArtifact, PlanStep } from "../schemas/plan.js";
import type {
  CandidateLessonSuggestion,
  CodeReview,
} from "../schemas/review.js";
import type { RunState } from "../schemas/run-state.js";
import {
  loadSelectedSkills,
  loadSkillIndex,
  type LoadedSkill,
} from "../skills/loader.js";
import {
  createInitialRunState,
  loadRunState,
  saveRunState,
  syncRunStateSteps,
} from "./run-store.js";

export { RECURSION_DEPTH_ENV };
export const MAX_RECURSION_DEPTH = 1;

export function assertRecursionDepthAllowed(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const rawDepth = env[RECURSION_DEPTH_ENV];
  const parsed = rawDepth ? Number.parseInt(rawDepth, 10) : 0;
  const depth = Number.isNaN(parsed) ? 0 : parsed;
  if (depth >= MAX_RECURSION_DEPTH) {
    throw new Error(
      `Refusing nested orchestrator execution (${RECURSION_DEPTH_ENV}=${depth} >= ${MAX_RECURSION_DEPTH}).`,
    );
  }
  return depth;
}

export interface StepExecutorProviders {
  planner: ModelProvider;
  implementer: ModelProvider;
  reviewer: ModelProvider;
}

export interface StepExecutionResult {
  runState: RunState;
  plan: PlanArtifact;
  exitCode: 0 | 2 | 3;
  lastImplementation?: ImplementationResult;
  lastVerification?: VerificationSummary;
  lastReview?: CodeReview;
}

export async function executePlanRun(input: {
  config: OrchestratorConfig;
  planPath: string;
  providers: StepExecutorProviders;
  stepApprovalMode?: boolean;
  runId?: string;
  garfRunner?: GarfRunner;
}): Promise<StepExecutionResult> {
  const currentDepth = assertRecursionDepthAllowed();

  const plan = await loadPlanArtifact(input.planPath);
  if (plan.status !== "approved") {
    throw new Error(
      `Plan "${plan.id}" is in "${plan.status}" status and must be approved before execution.`,
    );
  }

  const orderedSteps = orderPlanSteps(plan.steps);
  validateStepOwnedPaths(orderedSteps);
  const approvedScopeDigest = computePlanScopeDigest(plan);
  const worktreeEnabled = input.config.worktree?.enabled ?? true;

  let runId: string;
  let branch: string;
  let worktreePath: string;
  let baseCommit: string;

  if (worktreeEnabled) {
    const worktree = await createWorktree(
      input.config.repositoryPath,
      input.runId,
    );
    runId = worktree.runId;
    branch = worktree.branch;
    worktreePath = worktree.worktreePath;
    baseCommit = await getHeadCommit(worktree.worktreePath);
  } else {
    runId = input.runId ?? generateRunId();
    worktreePath = input.config.repositoryPath;
    branch = await getCurrentBranch(worktreePath);
    baseCommit = await getHeadCommit(worktreePath);
  }

  const runState = createInitialRunState({
    runId,
    planId: plan.id,
    planPath: input.planPath,
    branch,
    worktreePath,
    baseCommit,
    orderedSteps,
    stepApprovalMode: input.stepApprovalMode ?? false,
    worktreeEnabled,
    approvedScopeDigest,
  });
  await saveRunState(input.config.repositoryPath, runState);

  return driveExecutionLoop({
    config: input.config,
    plan,
    orderedSteps,
    runState,
    providers: input.providers,
    currentDepth,
    garfRunner: input.garfRunner,
  });
}

export async function resumePlanRun(input: {
  config: OrchestratorConfig;
  runId: string;
  providers: StepExecutorProviders;
  note?: string;
  approve?: boolean;
  cleanStep?: boolean;
  allowPaths?: string[];
  garfRunner?: GarfRunner;
}): Promise<StepExecutionResult> {
  const currentDepth = assertRecursionDepthAllowed();

  let runState = await loadRunState(input.config.repositoryPath, input.runId);
  if (runState.status === "completed") {
    throw new Error(`Run "${input.runId}" is already completed.`);
  }

  if (!(await pathExists(runState.worktreePath))) {
    throw new Error(
      `Worktree for run "${input.runId}" no longer exists at ${runState.worktreePath}.`,
    );
  }

  const actualBranch = await getCurrentBranch(runState.worktreePath);
  if (actualBranch !== runState.branch) {
    throw new Error(
      `Worktree branch mismatch for run "${input.runId}": expected "${runState.branch}", found "${actualBranch}".`,
    );
  }

  if (runState.status === "paused_for_approval" && !input.approve) {
    throw new Error(
      `Run "${input.runId}" is paused for approval. Re-run with --approve to continue.`,
    );
  }

  const plan = await loadPlanArtifact(runState.planPath);
  let orderedSteps = orderPlanSteps(plan.steps);
  validateStepOwnedPaths(orderedSteps);
  const currentScopeDigest = computePlanScopeDigest(plan);

  if (
    runState.approvedScopeDigest &&
    currentScopeDigest !== runState.approvedScopeDigest
  ) {
    if (!input.approve) {
      throw new Error(
        `Plan "${plan.id}" scope changed since approval (approved=${runState.approvedScopeDigest.slice(0, 12)}, current=${currentScopeDigest.slice(0, 12)}). Re-run with --approve to accept the revised scope.`,
      );
    }
    runState.approvedScopeDigest = currentScopeDigest;
  }

  const previousStatus = runState.status;
  runState = syncRunStateSteps(runState, orderedSteps);

  const worktreeEnabled = runState.worktreeEnabled ?? true;
  if (input.cleanStep) {
    if (!worktreeEnabled) {
      throw new Error(
        "Cannot use --clean-step when worktree mode is disabled (running directly on the current branch) because it would discard uncommitted changes. Revert specific files manually instead.",
      );
    }
    await resetWorktreeUncommitted(runState.worktreePath);
  }

  const activeIndex = runState.currentStepIndex;
  const requestedAllowPaths = (input.allowPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  let planModified = false;

  if (requestedAllowPaths.length > 0) {
    if (!input.approve) {
      throw new Error(
        `Expanding ownedPaths via --allow-path changes the approved scope of plan "${plan.id}". Re-run with --approve to confirm.`,
      );
    }
    if (activeIndex >= runState.steps.length) {
      throw new Error(
        `Cannot apply --allow-path: run "${input.runId}" has no active step remaining.`,
      );
    }

    const activeRecord = runState.steps[activeIndex]!;
    const targetStep = plan.steps.find((step) => step.id === activeRecord.stepId);
    if (!targetStep) {
      throw new Error(
        `Active step "${activeRecord.stepId}" not found in plan "${plan.id}".`,
      );
    }

    const existingOwned = targetStep.ownedPaths ?? [];
    const mergedOwned = [...existingOwned];
    const seen = new Set(
      existingOwned.map((item) => normalizeRepoRelativePath(item)),
    );

    for (const rawPath of requestedAllowPaths) {
      const normalized = normalizeRepoRelativePath(rawPath);
      const candidate = normalized.length > 0 ? normalized : rawPath;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        mergedOwned.push(candidate);
      }
    }

    targetStep.ownedPaths = mergedOwned;
    validateStepOwnedPaths(plan.steps);
    orderedSteps = orderPlanSteps(plan.steps);
    runState.approvedScopeDigest = computePlanScopeDigest(plan);
    planModified = true;
  }

  if (activeIndex < runState.steps.length) {
    const activeRecord = runState.steps[activeIndex]!;
    const trimmedNote = input.note?.trim() ?? "";
    if (trimmedNote.length > 0) {
      activeRecord.humanNotes.push(trimmedNote);
      if (previousStatus === "paused_on_blocker") {
        plan.decisions.push({
          question:
            activeRecord.blockerQuestion ?? "Step blocker clarification",
          answer: trimmedNote,
          decidedAt: new Date().toISOString(),
        });
        planModified = true;
      }
    }

    activeRecord.status = "pending";
    activeRecord.attempts = 0;
    activeRecord.blockerQuestion = undefined;
    activeRecord.reassessmentRequired = false;
  }

  if (planModified) {
    await savePlanArtifact(input.config.repositoryPath, plan);
  }

  runState.status = "running";
  await saveRunState(input.config.repositoryPath, runState);

  return driveExecutionLoop({
    config: input.config,
    plan,
    orderedSteps,
    runState,
    providers: input.providers,
    currentDepth,
    garfRunner: input.garfRunner,
  });
}

async function driveExecutionLoop(input: {
  config: OrchestratorConfig;
  plan: PlanArtifact;
  orderedSteps: PlanStep[];
  runState: RunState;
  providers: StepExecutorProviders;
  currentDepth: number;
  garfRunner?: GarfRunner;
}): Promise<StepExecutionResult> {
  const { config, plan, orderedSteps, providers, currentDepth } = input;
  const runState = input.runState;
  const useWorktree = runState.worktreeEnabled ?? true;

  const maxSkillChars = config.maxSkillCharacters ?? 24_000;
  const skillIndex = await loadSkillIndex(runState.worktreePath, undefined, {
    skillDirs: config.skillDirs,
  });
  const verifyEnv: NodeJS.ProcessEnv = {
    ...process.env,
    [RECURSION_DEPTH_ENV]: String(currentDepth + 1),
  };

  let lastImplementation: ImplementationResult | undefined;
  let lastVerification: VerificationSummary | undefined;
  let lastReview: CodeReview | undefined;

  for (let k = runState.currentStepIndex; k < orderedSteps.length; k++) {
    const step = orderedSteps[k]!;
    const stepRecord = runState.steps[k]!;
    stepRecord.status = "in_progress";
    await saveRunState(config.repositoryPath, runState);

    const completedSteps = collectCompletedSteps(runState.steps.slice(0, k));
    const stepVerifyCommands =
      step.verifyCommands !== undefined
        ? step.verifyCommands
        : config.verifyCommands;

    const stepImplSkillNames =
      step.skills && step.skills.length > 0 ? step.skills : plan.selectedSkills;
    const stepReviewSkillNames =
      step.reviewSkills && step.reviewSkills.length > 0
        ? step.reviewSkills
        : plan.reviewSkills && plan.reviewSkills.length > 0
          ? plan.reviewSkills
          : stepImplSkillNames;
    const [stepImplSkills, stepReviewSkills] = await Promise.all([
      loadSelectedSkills(stepImplSkillNames, skillIndex, {
        role: "implementer",
        maxTotalChars: maxSkillChars,
      }),
      loadSelectedSkills(stepReviewSkillNames, skillIndex, {
        role: "reviewer",
        maxTotalChars: maxSkillChars,
      }),
    ]);

    const stepPaths = [
      ...(step.ownedPaths ?? []),
      ...step.expectedFiles,
      ...(step.contextFiles ?? []),
    ];
    const stepMemoryResult = await queryMemoryForPaths(
      config.repositoryPath,
      {
        topics: [step.description],
        paths: stepPaths,
      },
    ).catch(() => undefined);
    const stepMemoryContext = stepMemoryResult
      ? formatMemoryForPrompt(stepMemoryResult)
      : "";

    let repairContext: RepairContext | undefined;
    let stepSucceeded = false;

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      stepRecord.attempts = attempt;
      const requireReassessment =
        attempt >= 3 || stepRecord.reassessmentRequired === true;

      if (repairContext) {
        repairContext = {
          ...repairContext,
          requireRootCauseReassessment: requireReassessment,
        };
      }

      const effort =
        attempt > 1 && config.roles.implementer.retryEffort
          ? config.roles.implementer.retryEffort
          : config.roles.implementer.effort;

      const reviewFindingFiles =
        repairContext?.previousReview?.findings
          .map((f) => f.file)
          .filter((file): file is string => Boolean(file)) ?? [];
      const priorityPaths = [
        ...(step.ownedPaths ?? []),
        ...step.expectedFiles,
        ...reviewFindingFiles,
      ];
      const focusPaths = [
        ...priorityPaths,
        ...(step.contextFiles ?? []),
      ];

      const [repoContext, stepEdgeContext] = await Promise.all([
        collectScopedRepositoryContext(runState.worktreePath, {
          maxCharacters: config.maxContextCharacters,
          focusPaths,
          priorityPaths,
        }),
        collectStepSymbolEdgeContext(runState.worktreePath, {
          targetPaths: focusPaths,
          runner: input.garfRunner,
        }).catch(() => ""),
      ]);

      lastImplementation = await createImplementation(
        providers.implementer,
        plan.objective,
        plan,
        repoContext,
        {
          activeSkills: stepImplSkills,
          repairContext,
          effort,
          memoryContext: stepMemoryContext || undefined,
          symbolEdgeContext: stepEdgeContext || undefined,
          runId: runState.runId,
          stepId: step.id,
          isolateCwd: !useWorktree,
          stepContext: {
            activeStep: step,
            completedSteps,
            decisions: plan.decisions,
            humanNotes: stepRecord.humanNotes,
          },
        },
      );

      if (lastImplementation.rootCauseReassessment) {
        stepRecord.reassessmentSummary = lastImplementation.rootCauseReassessment;
        stepRecord.reassessmentRequired = false;
      }

      if (lastImplementation.blocker) {
        stepRecord.status = "paused";
        stepRecord.blockerQuestion = lastImplementation.blocker.question;
        stepRecord.lastError = lastImplementation.blocker.reason;
        runState.status = "paused_on_blocker";
        await saveRunState(config.repositoryPath, runState);
        return {
          runState,
          plan,
          exitCode: 3,
          lastImplementation,
          lastVerification,
          lastReview,
        };
      }

      const stepDiffPaths =
        step.ownedPaths && step.ownedPaths.length > 0
          ? step.ownedPaths
          : undefined;

      try {
        await applyChanges(runState.worktreePath, lastImplementation, {
          ownedPaths: step.ownedPaths,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stepRecord.lastError = message;
        if (attempt >= 2) {
          stepRecord.reassessmentRequired = true;
        }
        await saveRunState(config.repositoryPath, runState);
        const currentDiff = await getWorktreeDiff(
          runState.worktreePath,
          undefined,
          stepDiffPaths,
        );
        const isScopeError = error instanceof ScopeViolationError;
        repairContext = {
          attempt: attempt + 1,
          gitDiff: currentDiff.diff,
          ...(isScopeError ? { scopeError: message } : { applyError: message }),
          requireRootCauseReassessment:
            attempt + 1 >= 3 || stepRecord.reassessmentRequired === true,
        };
        continue;
      }

      lastVerification = await runVerificationCommands(
        runState.worktreePath,
        stepVerifyCommands,
        { env: verifyEnv },
      );
      const stepDiff = await getWorktreeDiff(
        runState.worktreePath,
        undefined,
        stepDiffPaths,
      );

      if (!lastVerification.allPassed) {
        const failed = lastVerification.results.find((r) => !r.passed);
        stepRecord.lastError = failed
          ? failed.failureReason ??
            `Verification command "${failed.command}" failed (exit ${failed.exitCode}).`
          : "Verification failed.";
        if (attempt >= 2) {
          stepRecord.reassessmentRequired = true;
        }
        await saveRunState(config.repositoryPath, runState);
        repairContext = {
          attempt: attempt + 1,
          gitDiff: stepDiff.diff,
          verifySummary: lastVerification,
          requireRootCauseReassessment:
            attempt + 1 >= 3 || stepRecord.reassessmentRequired === true,
        };
        continue;
      }

      const reviewEdgeContext = await collectStepSymbolEdgeContext(
        runState.worktreePath,
        {
          targetPaths: focusPaths,
          runner: input.garfRunner,
        },
      ).catch(() => "");

      lastReview = enforceReviewDoDGate(
        await reviewStep(providers.reviewer, {
          objective: plan.objective,
          decisions: plan.decisions,
          step,
          implementation: lastImplementation,
          gitDiff: stepDiff.diff,
          verifySummary: lastVerification,
          activeSkills: stepReviewSkills,
          memoryContext: stepMemoryContext || undefined,
          symbolEdgeContext: reviewEdgeContext || undefined,
          cwd: runState.worktreePath,
          runId: runState.runId,
          stepId: step.id,
          isolateCwd: !useWorktree,
        }),
        step.acceptanceCriteria,
      );

      if (lastReview.decision === "approve") {
        let commitHash: string | undefined;
        if (useWorktree) {
          const shortDesc = step.description
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60);
          const commitRes = await commitWorktreeChanges(
            runState.worktreePath,
            `orchestrator(${runState.runId}/${step.id}): ${shortDesc}`,
          );
          commitHash = commitRes.commitHash;
        }
        stepRecord.status = "completed";
        stepRecord.commitHash = commitHash;
        stepRecord.reviewSummary = lastReview.summary;
        stepRecord.lastError = undefined;
        stepRecord.blockerQuestion = undefined;
        stepRecord.reassessmentRequired = false;
        runState.currentStepIndex = k + 1;
        await saveRunState(config.repositoryPath, runState);
        stepSucceeded = true;
        break;
      }

      stepRecord.lastError = `Reviewer requested changes: ${lastReview.summary}`;
      if (attempt >= 2) {
        stepRecord.reassessmentRequired = true;
      }
      await saveRunState(config.repositoryPath, runState);
      repairContext = {
        attempt: attempt + 1,
        gitDiff: stepDiff.diff,
        verifySummary: lastVerification,
        previousReview: lastReview,
        requireRootCauseReassessment:
          attempt + 1 >= 3 || stepRecord.reassessmentRequired === true,
      };
    }

    if (!stepSucceeded) {
      stepRecord.status = "failed";
      runState.status = "paused_on_failure";
      await saveRunState(config.repositoryPath, runState);
      return {
        runState,
        plan,
        exitCode: 2,
        lastImplementation,
        lastVerification,
        lastReview,
      };
    }

    const shouldPauseForApproval =
      step.requiresApproval === true ||
      (runState.stepApprovalMode && k + 1 < orderedSteps.length);
    if (shouldPauseForApproval) {
      runState.status = "paused_for_approval";
      await saveRunState(config.repositoryPath, runState);
      return {
        runState,
        plan,
        exitCode: 3,
        lastImplementation,
        lastVerification,
        lastReview,
      };
    }
  }

  const branchReviewSkillNames =
    plan.reviewSkills && plan.reviewSkills.length > 0
      ? plan.reviewSkills
      : plan.selectedSkills;
  const [branchReviewSkills, fixupImplSkills] = await Promise.all([
    loadSelectedSkills(branchReviewSkillNames, skillIndex, {
      role: "reviewer",
      maxTotalChars: maxSkillChars,
    }),
    loadSelectedSkills(plan.selectedSkills, skillIndex, {
      role: "implementer",
      maxTotalChars: maxSkillChars,
    }),
  ]);

  return runFinalBranchReview({
    config,
    plan,
    runState,
    providers,
    branchReviewSkills,
    fixupImplSkills,
    verifyEnv,
    lastImplementation,
    lastVerification,
  });
}

async function runFinalBranchReview(input: {
  config: OrchestratorConfig;
  plan: PlanArtifact;
  runState: RunState;
  providers: StepExecutorProviders;
  branchReviewSkills: LoadedSkill[];
  fixupImplSkills: LoadedSkill[];
  verifyEnv: NodeJS.ProcessEnv;
  lastImplementation?: ImplementationResult;
  lastVerification?: VerificationSummary;
}): Promise<StepExecutionResult> {
  const {
    config,
    plan,
    runState,
    providers,
    branchReviewSkills,
    fixupImplSkills,
    verifyEnv,
  } = input;
  const finalVerifyCommands =
    plan.validationCommands.length > 0
      ? plan.validationCommands
      : config.verifyCommands;

  let lastImplementation = input.lastImplementation;
  let lastVerification =
    input.lastVerification ??
    (await runVerificationCommands(
      runState.worktreePath,
      finalVerifyCommands,
      { env: verifyEnv },
    ));
  const completedSteps = collectCompletedSteps(runState.steps);

  if (!lastVerification.allPassed) {
    runState.status = "paused_on_failure";
    await saveRunState(config.repositoryPath, runState);
    return {
      runState,
      plan,
      exitCode: 2,
      lastImplementation,
      lastVerification,
    };
  }

  const allPlanPaths = plan.steps.flatMap((s) => [
    ...(s.ownedPaths ?? []),
    ...s.expectedFiles,
    ...(s.contextFiles ?? []),
  ]);
  const branchMemoryResult = await queryMemoryForPaths(config.repositoryPath, {
    topics: [plan.objective],
    paths: allPlanPaths,
  }).catch(() => undefined);
  const branchMemoryContext = branchMemoryResult
    ? formatMemoryForPrompt(branchMemoryResult)
    : "";

  const useWorktree = runState.worktreeEnabled ?? true;
  const allStepsHaveOwnedPaths =
    plan.steps.length > 0 &&
    plan.steps.every((s) => s.ownedPaths && s.ownedPaths.length > 0);
  const unionOwnedPaths = allStepsHaveOwnedPaths
    ? [...new Set(plan.steps.flatMap((s) => s.ownedPaths ?? []))]
    : undefined;
  const branchDiffPaths = useWorktree ? undefined : unionOwnedPaths;

  const initialBranchDiff = await getBranchDiff(
    runState.worktreePath,
    runState.baseCommit,
    undefined,
    branchDiffPaths,
  );
  const initialFinalReview = enforceReviewDoDGate(
    await reviewBranch(providers.reviewer, {
      objective: plan.objective,
      decisions: plan.decisions,
      completedSteps,
      branchDiff: initialBranchDiff.diff,
      verifySummary: lastVerification,
      activeSkills: branchReviewSkills,
      memoryContext: branchMemoryContext || undefined,
      cwd: runState.worktreePath,
      runId: runState.runId,
      stepId: "final-review",
      isolateCwd: !useWorktree,
    }),
  );

  if (initialFinalReview.decision === "approve") {
    const savedCandidates = await persistCandidateLessons(
      config.repositoryPath,
      runState.worktreePath,
      initialFinalReview.candidateLessons ?? [],
    );
    runState.status = "completed";
    runState.finalReview = initialFinalReview;
    if (savedCandidates.length > 0) {
      runState.learnedCandidates = savedCandidates;
    }
    await saveRunState(config.repositoryPath, runState);
    return {
      runState,
      plan,
      exitCode: 0,
      lastImplementation,
      lastVerification,
      lastReview: initialFinalReview,
    };
  }

  let repairContext: RepairContext = {
    attempt: 1,
    gitDiff: initialBranchDiff.diff,
    verifySummary: lastVerification,
    previousReview: initialFinalReview,
  };
  let lastReview: CodeReview = initialFinalReview;

  for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
    const planPriorityPaths = plan.steps.flatMap((s) => [
      ...(s.ownedPaths ?? []),
      ...s.expectedFiles,
    ]);
    const planContextPaths = plan.steps.flatMap((s) => s.contextFiles ?? []);
    const findingFiles = lastReview.findings
      .map((f) => f.file)
      .filter((file): file is string => Boolean(file));
    const priorityPaths = [...findingFiles, ...planPriorityPaths];
    const repoContext = await collectScopedRepositoryContext(
      runState.worktreePath,
      {
        maxCharacters: config.maxContextCharacters,
        focusPaths: [...priorityPaths, ...planContextPaths],
        priorityPaths,
      },
    );
    const effort =
      config.roles.implementer.retryEffort ?? config.roles.implementer.effort;

    lastImplementation = await createImplementation(
      providers.implementer,
      plan.objective,
      plan,
      repoContext,
      {
        activeSkills: fixupImplSkills,
        repairContext: {
          ...repairContext,
          requireRootCauseReassessment: attempt >= 3,
        },
        effort,
        finalFixupMode: true,
        allowedOwnedPaths: unionOwnedPaths,
        runId: runState.runId,
        stepId: "final-fixup",
        isolateCwd: !useWorktree,
      },
    );

    if (lastImplementation.blocker) {
      runState.status = "paused_on_failure";
      runState.finalReview = lastReview;
      await saveRunState(config.repositoryPath, runState);
      return {
        runState,
        plan,
        exitCode: 2,
        lastImplementation,
        lastVerification,
        lastReview,
      };
    }

    try {
      await applyChanges(runState.worktreePath, lastImplementation, {
        ownedPaths: unionOwnedPaths,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isScopeError = error instanceof ScopeViolationError;
      const currentDiff = await getBranchDiff(
        runState.worktreePath,
        runState.baseCommit,
        undefined,
        branchDiffPaths,
      );
      repairContext = {
        attempt: attempt + 1,
        gitDiff: currentDiff.diff,
        verifySummary: lastVerification,
        previousReview: lastReview,
        ...(isScopeError ? { scopeError: message } : { applyError: message }),
        requireRootCauseReassessment: attempt + 1 >= 3,
      };
      continue;
    }
    lastVerification = await runVerificationCommands(
      runState.worktreePath,
      finalVerifyCommands,
      { env: verifyEnv },
    );
    const combinedDiff = await getBranchDiff(
      runState.worktreePath,
      runState.baseCommit,
      undefined,
      branchDiffPaths,
    );

    if (!lastVerification.allPassed) {
      repairContext = {
        attempt: attempt + 1,
        gitDiff: combinedDiff.diff,
        verifySummary: lastVerification,
        requireRootCauseReassessment: attempt + 1 >= 3,
      };
      continue;
    }

    lastReview = enforceReviewDoDGate(
      await reviewBranch(providers.reviewer, {
        objective: plan.objective,
        decisions: plan.decisions,
        completedSteps,
        branchDiff: combinedDiff.diff,
        verifySummary: lastVerification,
        activeSkills: branchReviewSkills,
        memoryContext: branchMemoryContext || undefined,
        cwd: runState.worktreePath,
        runId: runState.runId,
        stepId: "final-review",
        isolateCwd: !useWorktree,
      }),
    );

    if (lastReview.decision === "approve") {
      if (runState.worktreeEnabled ?? true) {
        await commitWorktreeChanges(
          runState.worktreePath,
          `orchestrator(${runState.runId}/final-fixup): address final review findings`,
        );
      }
      const savedCandidates = await persistCandidateLessons(
        config.repositoryPath,
        runState.worktreePath,
        lastReview.candidateLessons ?? [],
      );
      runState.status = "completed";
      runState.finalReview = lastReview;
      if (savedCandidates.length > 0) {
        runState.learnedCandidates = savedCandidates;
      }
      await saveRunState(config.repositoryPath, runState);
      return {
        runState,
        plan,
        exitCode: 0,
        lastImplementation,
        lastVerification,
        lastReview,
      };
    }

    repairContext = {
      attempt: attempt + 1,
      gitDiff: combinedDiff.diff,
      verifySummary: lastVerification,
      previousReview: lastReview,
      requireRootCauseReassessment: attempt + 1 >= 3,
    };
  }

  runState.status = "paused_on_failure";
  runState.finalReview = lastReview;
  await saveRunState(config.repositoryPath, runState);
  return {
    runState,
    plan,
    exitCode: 2,
    lastImplementation,
    lastVerification,
    lastReview,
  };
}

function collectCompletedSteps(
  records: RunState["steps"],
): CompletedStepSummary[] {
  return records
    .filter((record) => record.status === "completed")
    .map((record) => ({
      stepId: record.stepId,
      commitHash: record.commitHash,
      reviewSummary: record.reviewSummary,
    }));
}

async function persistCandidateLessons(
  projectRoot: string,
  worktreePath: string,
  suggestions: CandidateLessonSuggestion[],
): Promise<Array<{ domain: string; id: string }>> {
  const saved: Array<{ domain: string; id: string }> = [];
  for (const suggestion of suggestions) {
    const domain = toKebabSlug(suggestion.domain);
    const id = toKebabSlug(suggestion.id);
    if (!domain || !id) {
      continue;
    }

    try {
      await learnMemory(projectRoot, {
        domain,
        id,
        summary: suggestion.summary,
        sourceFiles: suggestion.sourceFiles,
        sourceRoot: worktreePath,
        keywords: suggestion.keywords,
        status: "candidate",
      });
      saved.push({ domain, id });
    } catch {
      // Best-effort: never overwrite verified lessons or fail a completed run.
    }
  }
  return saved;
}

function toKebabSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}
