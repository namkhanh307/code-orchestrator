import {
  ImplementationResultSchema,
  type ImplementationResult,
} from "../schemas/implementation.js";

import type { ModelProvider, ReasoningEffort } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import type { VerificationSummary } from "../repository/verify.js";
import type { PlanDecision, PlanStep, TaskPlan } from "../schemas/plan.js";
import type { CodeReview } from "../schemas/review.js";
import { formatActiveSkills, type LoadedSkill } from "../skills/loader.js";

export interface RepairContext {
  attempt: number;
  gitDiff: string;
  verifySummary?: VerificationSummary;
  previousReview?: CodeReview;
  scopeError?: string;
  requireRootCauseReassessment?: boolean;
}

export interface CompletedStepSummary {
  stepId: string;
  commitHash?: string;
  reviewSummary?: string;
}

export interface StepImplementContext {
  activeStep: PlanStep;
  completedSteps: CompletedStepSummary[];
  decisions: PlanDecision[];
  humanNotes: string[];
}

export interface ImplementOptions {
  activeSkills?: LoadedSkill[];
  repairContext?: RepairContext;
  effort?: ReasoningEffort;
  stepContext?: StepImplementContext;
  finalFixupMode?: boolean;
  memoryContext?: string;
  symbolEdgeContext?: string;
}

export async function createImplementation(
  provider: ModelProvider,
  task: string,
  plan: TaskPlan,
  repository: RepositoryContext,
  options: ImplementOptions = {},
): Promise<ImplementationResult> {
  const activeSkills = options.activeSkills ?? [];
  const repairSection = options.repairContext
    ? formatRepairContext(options.repairContext)
    : "";
  const scopeSection = options.stepContext
    ? formatStepContext(options.stepContext)
    : options.finalFixupMode
      ? "MODE: FINAL BRANCH REVIEW FIXUP — fix every finding from the final branch review across the repository.\n\n"
      : "";
  const memorySection = options.memoryContext
    ? `\nSTEP MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${options.memoryContext}\n`
    : "";
  const symbolEdgeSection = options.symbolEdgeContext
    ? `\nSYMBOL & RELATIONSHIP EDGES (PARTIAL LIVE SNAPSHOTS):\n${options.symbolEdgeContext}\n`
    : "";
  const stepScopeRule = options.stepContext
    ? "\n- When an ACTIVE STEP is provided, produce the smallest change scoped STRICTLY to the ACTIVE STEP and within its declared ownedPaths (if present)."
    : "";
  const repairSpecialistRules = options.repairContext
    ? `\n- REPAIR SPECIALIST MODE: Diagnose the root cause directly from the verification errors, review findings, or scope errors rather than guessing.
- Never weaken acceptance criteria, delete/skip failing tests, or bypass validation checks to force a green build.
- Strictly stay within declared ownedPaths; if a fix requires modifying files outside ownedPaths, leave changes empty and return blocker: { reason, question } requesting scope expansion.${
        options.repairContext.requireRootCauseReassessment
          ? "\n- MANDATORY ROOT-CAUSE REASSESSMENT: Because prior repair attempts failed, you MUST populate `rootCauseReassessment` explaining why earlier attempts failed and how this change addresses the root cause."
          : ""
      }`
    : "";

  const result = await provider.generateStructured({
    schemaName: "implementation_result",
    schema: ImplementationResultSchema,
    effort: options.effort,

    systemPrompt: `
You are the implementation agent in a coding workflow.

Produce the smallest correct change that satisfies the approved plan.

Rules:
- Follow existing repository conventions and any ACTIVE SKILLS provided.${stepScopeRule}
- Only modify files required by the task.
- For create and update operations, return the COMPLETE final file content.
- Never modify .git files or sensitive files (.env, secrets, credentials, keys).
- Never include generated dependency folders.
- Do not claim tests passed because you cannot execute commands.
- If PREVIOUS ATTEMPT FEEDBACK is provided, fix every reported verification error and review finding.${repairSpecialistRules}
- On retry attempts (when PREVIOUS ATTEMPT FEEDBACK is provided), REPOSITORY CONTEXT reflects the current worktree state; return complete content for files you create or update, and emit explicit "delete" operations for any unwanted files from previous attempts.
- If a blocking ambiguity makes safe implementation impossible without a human decision, leave changes empty and return blocker: { reason, question }. Do not invent blockers for clear tasks.
- Put any uncertainty in concerns.
`.trim(),

    userPrompt: `
ORIGINAL TASK:
${task}

${scopeSection}APPROVED PLAN:
${JSON.stringify(plan, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(activeSkills)}
${memorySection}${symbolEdgeSection}
${repairSection}REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

function formatStepContext(stepCtx: StepImplementContext): string {
  const lines = [
    "ACTIVE STEP (implement ONLY this step now):",
    JSON.stringify(stepCtx.activeStep, null, 2),
    "",
  ];

  if (stepCtx.activeStep.ownedPaths && stepCtx.activeStep.ownedPaths.length > 0) {
    lines.push(
      "DECLARED OWNED PATHS (changes outside these paths will be rejected):",
      ...stepCtx.activeStep.ownedPaths.map((p) => `- ${p}`),
      "",
    );
  }

  if (stepCtx.activeStep.outOfScope && stepCtx.activeStep.outOfScope.length > 0) {
    lines.push(
      "EXPLICITLY OUT OF SCOPE:",
      ...stepCtx.activeStep.outOfScope.map((item) => `- ${item}`),
      "",
    );
  }

  if (stepCtx.completedSteps.length > 0) {
    lines.push(
      "COMPLETED PRIOR STEPS (already committed to worktree):",
      JSON.stringify(stepCtx.completedSteps, null, 2),
      "",
    );
  }

  if (stepCtx.decisions.length > 0) {
    lines.push(
      "HUMAN DECISIONS:",
      JSON.stringify(stepCtx.decisions, null, 2),
      "",
    );
  }

  if (stepCtx.humanNotes.length > 0) {
    lines.push(
      "HUMAN NOTES FOR THIS STEP:",
      ...stepCtx.humanNotes.map((note, index) => `${index + 1}. ${note}`),
      "",
    );
  }

  lines.push("");
  return lines.join("\n");
}

function formatRepairContext(repair: RepairContext): string {
  const parts = [
    `PREVIOUS ATTEMPT FEEDBACK (Attempt #${repair.attempt - 1}):`,
  ];

  if (repair.requireRootCauseReassessment) {
    parts.push(
      "",
      "ROOT-CAUSE REASSESSMENT REQUIRED: Multiple attempts failed. Populate `rootCauseReassessment` with the underlying root cause before proposing changes.",
    );
  }

  if (repair.scopeError) {
    parts.push("", "SCOPE VIOLATION ERROR:", repair.scopeError);
  }

  parts.push("", "CURRENT GIT DIFF:", repair.gitDiff || "(empty diff)");

  if (repair.verifySummary) {
    parts.push(
      "",
      "VERIFICATION RESULTS:",
      JSON.stringify(repair.verifySummary, null, 2),
    );
  }

  if (repair.previousReview) {
    parts.push(
      "",
      "REVIEWER FINDINGS:",
      JSON.stringify(repair.previousReview, null, 2),
    );
  }

  parts.push("", "");
  return parts.join("\n");
}
