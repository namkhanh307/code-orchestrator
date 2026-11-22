import { loadConfig } from "./config.js";
import { ensureGlobalHome } from "./cli/setup.js";

import { createProviderForRole } from "./providers/factory.js";

import { createPlan } from "./agents/planner.js";
import { createImplementation, type RepairContext } from "./agents/implementer.js";
import { reviewImplementation } from "./agents/reviewer.js";

import { collectRepositoryContext } from "./repository/context.js";
import { applyChanges } from "./repository/changes.js";
import { runVerificationCommands, type VerificationSummary } from "./repository/verify.js";
import {
  commitWorktreeChanges,
  createWorktree,
  getWorktreeDiff,
} from "./repository/worktree.js";

import { loadSelectedSkills, loadSkillIndex } from "./skills/loader.js";
import type { CodeReview } from "./schemas/review.js";
import type { ImplementationResult } from "./schemas/implementation.js";

export const RECURSION_DEPTH_ENV = "CODE_ORCHESTRATOR_DEPTH";
export const MAX_RECURSION_DEPTH = 1;

export interface WorkflowResult {
  task: string;
  runId: string;
  branch: string;
  worktreePath: string;
  commitHash?: string;
  attempts: number;
  plan: Awaited<ReturnType<typeof createPlan>>;
  implementation: ImplementationResult;
  verification: VerificationSummary;
  review?: CodeReview;
}

export async function runWorkflow(
  task: string,
): Promise<WorkflowResult> {
  const rawDepth = process.env[RECURSION_DEPTH_ENV];
  const currentDepth = rawDepth ? Number.parseInt(rawDepth, 10) : 0;
  if (!Number.isNaN(currentDepth) && currentDepth >= MAX_RECURSION_DEPTH) {
    throw new Error(
      `Refusing nested orchestrator execution (${RECURSION_DEPTH_ENV}=${currentDepth} >= ${MAX_RECURSION_DEPTH}).`,
    );
  }

  await ensureGlobalHome();
  const config = await loadConfig();

  const plannerProvider = createProviderForRole(config.roles.planner);
  const implementerProvider = createProviderForRole(config.roles.implementer);
  const reviewerProvider = createProviderForRole(config.roles.reviewer);

  console.log("\n[1/5] Provisioning worktree & collecting context...");

  const worktree = await createWorktree(config.repositoryPath);
  console.log(`Worktree: ${worktree.worktreePath} (branch ${worktree.branch})`);

  const [initialContext, skillIndex] = await Promise.all([
    collectRepositoryContext(
      worktree.worktreePath,
      config.maxContextCharacters,
    ),
    loadSkillIndex(worktree.worktreePath),
  ]);

  console.log(
    `Collected ${initialContext.files.length} files` +
      (initialContext.truncated ? " (truncated)" : "") +
      `, ${skillIndex.length} skills available`,
  );

  console.log(
    `\n[2/5] ${config.roles.planner.provider} planner (${config.roles.planner.model}, effort=${config.roles.planner.effort}) is creating a plan...`,
  );

  const plan = await createPlan(
    plannerProvider,
    task,
    initialContext,
    skillIndex,
  );

  console.log(JSON.stringify(plan, null, 2));

  const activeSkills = await loadSelectedSkills(plan.selectedSkills, skillIndex);
  if (activeSkills.length > 0) {
    console.log(
      `Loaded ${activeSkills.length} skill(s): ${activeSkills.map((s) => s.name).join(", ")}`,
    );
  }

  let currentContext = initialContext;
  let repairContext: RepairContext | undefined;
  let lastImplementation!: ImplementationResult;
  let lastVerification!: VerificationSummary;
  let lastReview: CodeReview | undefined;
  let attempts = 0;

  for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
    attempts = attempt;
    if (attempt > 1) {
      currentContext = await collectRepositoryContext(
        worktree.worktreePath,
        config.maxContextCharacters,
      );
    }

    const effort =
      attempt > 1 && config.roles.implementer.retryEffort
        ? config.roles.implementer.retryEffort
        : config.roles.implementer.effort;

    console.log(
      `\n[3/5] Attempt ${attempt}/${config.maxRetries}: ${config.roles.implementer.provider} implementer (${config.roles.implementer.model}, effort=${effort})...`,
    );

    lastImplementation = await createImplementation(
      implementerProvider,
      task,
      plan,
      currentContext,
      { activeSkills, repairContext, effort },
    );

    console.log("\n[4/5] Applying changes & running deterministic verification...");
    await applyChanges(worktree.worktreePath, lastImplementation);

    lastVerification = await runVerificationCommands(
      worktree.worktreePath,
      config.verifyCommands,
      {
        env: {
          ...process.env,
          [RECURSION_DEPTH_ENV]: String(
            (Number.isNaN(currentDepth) ? 0 : currentDepth) + 1,
          ),
        },
      },
    );

    const diff = await getWorktreeDiff(worktree.worktreePath);

    if (!lastVerification.allPassed) {
      const failed = lastVerification.results.find((r) => !r.passed);
      console.log(`Verification failed on "${failed?.command ?? "unknown"}" (exit ${failed?.exitCode ?? 1}).`);
      repairContext = {
        attempt: attempt + 1,
        gitDiff: diff.diff,
        verifySummary: lastVerification,
      };
      continue;
    }

    console.log(
      `\n[5/5] ${config.roles.reviewer.provider} reviewer (${config.roles.reviewer.model}, effort=${config.roles.reviewer.effort}) is reviewing diff...`,
    );

    lastReview = await reviewImplementation(
      reviewerProvider,
      task,
      plan,
      lastImplementation,
      diff.diff,
      lastVerification,
      activeSkills,
    );

    if (lastReview.decision === "approve") {
      break;
    }

    console.log("Reviewer requested changes.");
    repairContext = {
      attempt: attempt + 1,
      gitDiff: diff.diff,
      verifySummary: lastVerification,
      previousReview: lastReview,
    };
  }

  let commitHash: string | undefined;
  if (lastVerification.allPassed && lastReview?.decision === "approve") {
    const shortTask = task.replace(/\s+/g, " ").trim().slice(0, 72);
    const commitResult = await commitWorktreeChanges(
      worktree.worktreePath,
      `orchestrator(${worktree.runId}): ${shortTask}`,
    );
    commitHash = commitResult.commitHash;
  }

  return {
    task,
    runId: worktree.runId,
    branch: worktree.branch,
    worktreePath: worktree.worktreePath,
    commitHash,
    attempts,
    plan,
    implementation: lastImplementation,
    verification: lastVerification,
    review: lastReview,
  };
}
