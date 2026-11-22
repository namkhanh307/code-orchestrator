import {
  CodeReviewSchema,
  type CodeReview,
} from "../schemas/review.js";

import type { ModelProvider } from "../providers/provider.js";
import type { VerificationSummary } from "../repository/verify.js";
import type { TaskPlan } from "../schemas/plan.js";
import type { ImplementationResult } from "../schemas/implementation.js";
import { formatActiveSkills, type LoadedSkill } from "../skills/loader.js";

export async function reviewImplementation(
  provider: ModelProvider,
  task: string,
  plan: TaskPlan,
  implementation: ImplementationResult,
  gitDiff: string,
  verifySummary: VerificationSummary,
  activeSkills: LoadedSkill[] = [],
): Promise<CodeReview> {
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,

    systemPrompt: `
You are an independent code reviewer.

Review the implementation against the original task, approved plan, deterministic verification results, and any ACTIVE SKILLS.

Rules:
- Do not approve merely because the implementer says it is correct.
- Check requirement coverage, correctness, regressions, security,
  maintainability and consistency with repository conventions.
- Request changes for any high-severity issue or failed verification.
- Request changes when a primary requirement is unsatisfied.
- Keep findings concrete and reference files where possible.
`.trim(),

    userPrompt: `
ORIGINAL TASK:
${task}

APPROVED PLAN:
${JSON.stringify(plan, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(activeSkills)}

DETERMINISTIC VERIFICATION RESULTS:
${JSON.stringify(verifySummary, null, 2)}

IMPLEMENTER REPORT:
${JSON.stringify(implementation, null, 2)}

GIT DIFF:
${gitDiff || "(no diff)"}
`.trim(),
  });

  return result.output;
}
