import { pathExists } from "../cli/fs-helpers.js";
import type { OrchestratorConfig } from "../config.js";
import {
  createImplementation,
  type CompletedStepSummary,
  type RepairContext,
} from "../agents/implementer.js";
import { reviewBranch, reviewStep } from "../agents/reviewer.js";
import type { ModelProvider } from "../providers/provider.js";
import { applyChanges } from "../repository/changes.js";
import { collectRepositoryContext } from "../repository/context.js";
import {
  runVerificationCommands,
  type VerificationSummary,
} from "../repository/verify.js";
import {
  commitWorktreeChanges,
  createWorktree,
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
import type { CodeReview } from "../schemas/review.js";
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

export const RECURSION_DEPTH_ENV = "CODE_ORCHESTRATOR_DEPTH";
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

  const worktree = await createWorktree(input.config.repositoryPath, input.runId);
  const baseCommit = await getHeadCommit(worktree.worktreePath);

  const runState = createInitialRunState({
    runId: worktree.runId,
    planId: plan.id,
    planPath: input.planPath,
    branch: worktree.branch,
    worktreePath: worktree.worktreePath,
    baseCommit,
    orderedSteps,
    stepApprovalMode: input.stepApprovalMode ?? false,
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
  });
}

export async function resumePlanRun(input: {
  config: OrchestratorConfig;
  runId: string;
  providers: StepExecutorProviders;
  note?: string;
  approve?: boolean;
  cleanStep?: boolean;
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
  const orderedSteps = orderPlanSteps(plan.steps);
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

  if (input.cleanStep) {
    await resetWorktreeUncommitted(runState.worktreePath);
  }

  const activeIndex = runState.currentStepIndex;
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
        await savePlanArtifact(input.config.repositoryPath, plan);
      }
    }

    activeRecord.status = "pending";
    activeRecord.attempts = 0;
    activeRecord.blockerQuestion = undefined;
    activeRecord.reassessmentRequired = false;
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
  });
}

async function driveExecutionLoop(input: {
  config: OrchestratorConfig;
  plan: PlanArtifact;
  orderedSteps: PlanStep[];
  runState: RunState;
  providers: StepExecutorProviders;
  currentDepth: number;
}): Promise<StepExecutionResult> {
  const { config, plan, orderedSteps, providers, currentDepth } = input;
  const runState = input.runState;

  const skillIndex = await loadSkillIndex(runState.worktreePath);
  const activeSkills = await loadSelectedSkills(
    plan.selectedSkills,
    skillIndex,
  );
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

      const repoContext = await collectRepositoryContext(
        runState.worktreePath,
        config.maxContextCharacters,
      );

      lastImplementation = await createImplementation(
        providers.implementer,
        plan.objective,
        plan,
        repoContext,
        {
          activeSkills,
          repairContext,
          effort,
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
        const currentDiff = await getWorktreeDiff(runState.worktreePath);
        repairContext = {
          attempt: attempt + 1,
          gitDiff: currentDiff.diff,
          scopeError: message,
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
      const stepDiff = await getWorktreeDiff(runState.worktreePath);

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

      lastReview = await reviewStep(providers.reviewer, {
        objective: plan.objective,
        decisions: plan.decisions,
        step,
        implementation: lastImplementation,
        gitDiff: stepDiff.diff,
        verifySummary: lastVerification,
        activeSkills,
      });

      if (lastReview.decision === "approve") {
        const shortDesc = step.description
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60);
        const commitRes = await commitWorktreeChanges(
          runState.worktreePath,
          `orchestrator(${runState.runId}/${step.id}): ${shortDesc}`,
        );
        stepRecord.status = "completed";
        stepRecord.commitHash = commitRes.commitHash;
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

  return runFinalBranchReview({
    config,
    plan,
    runState,
    providers,
    activeSkills,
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
  activeSkills: LoadedSkill[];
  verifyEnv: NodeJS.ProcessEnv;
  lastImplementation?: ImplementationResult;
  lastVerification?: VerificationSummary;
}): Promise<StepExecutionResult> {
  const { config, plan, runState, providers, activeSkills, verifyEnv } = input;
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

  const initialBranchDiff = await getBranchDiff(
    runState.worktreePath,
    runState.baseCommit,
  );
  const initialFinalReview = await reviewBranch(providers.reviewer, {
    objective: plan.objective,
    decisions: plan.decisions,
    completedSteps,
    branchDiff: initialBranchDiff.diff,
    verifySummary: lastVerification,
    activeSkills,
  });

  if (initialFinalReview.decision === "approve") {
    runState.status = "completed";
    runState.finalReview = initialFinalReview;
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
    const repoContext = await collectRepositoryContext(
      runState.worktreePath,
      config.maxContextCharacters,
    );
    const effort =
      config.roles.implementer.retryEffort ?? config.roles.implementer.effort;

    lastImplementation = await createImplementation(
      providers.implementer,
      plan.objective,
      plan,
      repoContext,
      {
        activeSkills,
        repairContext: {
          ...repairContext,
          requireRootCauseReassessment: attempt >= 3,
        },
        effort,
        finalFixupMode: true,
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

    await applyChanges(runState.worktreePath, lastImplementation);
    lastVerification = await runVerificationCommands(
      runState.worktreePath,
      finalVerifyCommands,
      { env: verifyEnv },
    );
    const combinedDiff = await getBranchDiff(
      runState.worktreePath,
      runState.baseCommit,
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

    lastReview = await reviewBranch(providers.reviewer, {
      objective: plan.objective,
      decisions: plan.decisions,
      completedSteps,
      branchDiff: combinedDiff.diff,
      verifySummary: lastVerification,
      activeSkills,
    });

    if (lastReview.decision === "approve") {
      await commitWorktreeChanges(
        runState.worktreePath,
        `orchestrator(${runState.runId}/final-fixup): address final review findings`,
      );
      runState.status = "completed";
      runState.finalReview = lastReview;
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
