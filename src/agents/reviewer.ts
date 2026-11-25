import {
  CodeReviewSchema,
  type CodeReview,
} from "../schemas/review.js";

import type { ModelProvider } from "../providers/provider.js";
import type { VerificationSummary } from "../repository/verify.js";
import type { PlanDecision, PlanStep, TaskPlan } from "../schemas/plan.js";
import type { ImplementationResult } from "../schemas/implementation.js";
import { formatActiveSkills, type LoadedSkill } from "../skills/loader.js";
import type { CompletedStepSummary } from "./implementer.js";

const REVIEWER_SYSTEM_PROMPT = `
You are an independent code reviewer.

Review the implementation against the original task, approved plan, deterministic verification results, and any ACTIVE SKILLS.

Rules:
- Worker completion claims are never proof of acceptance; independently evaluate the diff and verification results.
- Check requirement coverage, correctness, regressions, security, maintainability and consistency with repository conventions.
- Check cross-layer and producer-to-consumer wiring: verify all callers, types, schemas, mappers, and exports are updated consistently.
- Check failure paths: ensure errors are surfaced explicitly rather than swallowed or turned into success-shaped outcomes.
- Check test boundaries: tests must exercise real changed behavior/boundaries rather than only mocks, sibling paths, or happy paths.
- Request changes for any high-severity issue, failed verification, zero-executed tests, skipped tests, weakened assertions, or edits outside declared ownedPaths/outOfScope.
- Request changes when a primary requirement is unsatisfied.
- Keep findings concrete and reference files where possible.
`.trim();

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
    systemPrompt: REVIEWER_SYSTEM_PROMPT,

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

export async function reviewStep(
  provider: ModelProvider,
  input: {
    objective: string;
    decisions: PlanDecision[];
    step: PlanStep;
    implementation: ImplementationResult;
    gitDiff: string;
    verifySummary: VerificationSummary;
    activeSkills?: LoadedSkill[];
  },
): Promise<CodeReview> {
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,
    systemPrompt: REVIEWER_SYSTEM_PROMPT,

    userPrompt: `
OVERALL OBJECTIVE:
${input.objective}

HUMAN DECISIONS:
${JSON.stringify(input.decisions, null, 2)}

ACTIVE STEP UNDER REVIEW:
${JSON.stringify(input.step, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(input.activeSkills ?? [])}

DETERMINISTIC VERIFICATION RESULTS:
${JSON.stringify(input.verifySummary, null, 2)}

IMPLEMENTER REPORT:
${JSON.stringify(input.implementation, null, 2)}

STEP GIT DIFF:
${input.gitDiff || "(no diff)"}
`.trim(),
  });

  return result.output;
}

export async function reviewBranch(
  provider: ModelProvider,
  input: {
    objective: string;
    decisions: PlanDecision[];
    completedSteps: CompletedStepSummary[];
    branchDiff: string;
    verifySummary: VerificationSummary;
    activeSkills?: LoadedSkill[];
  },
): Promise<CodeReview> {
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,
    systemPrompt: REVIEWER_SYSTEM_PROMPT,

    userPrompt: `
OVERALL OBJECTIVE:
${input.objective}

HUMAN DECISIONS:
${JSON.stringify(input.decisions, null, 2)}

COMPLETED STEP COMMITS:
${JSON.stringify(input.completedSteps, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(input.activeSkills ?? [])}

FULL BRANCH VERIFICATION RESULTS:
${JSON.stringify(input.verifySummary, null, 2)}

FULL BRANCH DIFF:
${input.branchDiff || "(no diff)"}
`.trim(),
  });

  return result.output;
}
