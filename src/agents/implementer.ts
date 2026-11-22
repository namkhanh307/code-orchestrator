import {
  ImplementationResultSchema,
  type ImplementationResult,
} from "../schemas/implementation.js";

import type { ModelProvider, ReasoningEffort } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import type { VerificationSummary } from "../repository/verify.js";
import type { TaskPlan } from "../schemas/plan.js";
import type { CodeReview } from "../schemas/review.js";
import { formatActiveSkills, type LoadedSkill } from "../skills/loader.js";

export interface RepairContext {
  attempt: number;
  gitDiff: string;
  verifySummary?: VerificationSummary;
  previousReview?: CodeReview;
}

export interface ImplementOptions {
  activeSkills?: LoadedSkill[];
  repairContext?: RepairContext;
  effort?: ReasoningEffort;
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

  const result = await provider.generateStructured({
    schemaName: "implementation_result",
    schema: ImplementationResultSchema,
    effort: options.effort,

    systemPrompt: `
You are the implementation agent in a coding workflow.

Produce the smallest correct change that satisfies the approved plan.

Rules:
- Follow existing repository conventions and any ACTIVE SKILLS provided.
- Only modify files required by the task.
- For create and update operations, return the COMPLETE final file content.
- Never modify .git files.
- Never include generated dependency folders.
- Do not claim tests passed because you cannot execute commands.
- If PREVIOUS ATTEMPT FEEDBACK is provided, fix every reported verification error and review finding.
- On retry attempts (when PREVIOUS ATTEMPT FEEDBACK is provided), REPOSITORY CONTEXT reflects the current worktree state; return complete content for files you create or update, and emit explicit "delete" operations for any unwanted files from previous attempts.
- Put any uncertainty in concerns.
`.trim(),

    userPrompt: `
ORIGINAL TASK:
${task}

APPROVED PLAN:
${JSON.stringify(plan, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(activeSkills)}

${repairSection}REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

function formatRepairContext(repair: RepairContext): string {
  const parts = [
    `PREVIOUS ATTEMPT FEEDBACK (Attempt #${repair.attempt - 1}):`,
    "",
    "CURRENT GIT DIFF:",
    repair.gitDiff || "(empty diff)",
  ];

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
