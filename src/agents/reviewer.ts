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
- Include one requirementCoverage entry for every declared acceptanceCriterion. Do not return decision="approve" unless every requirementCoverage item has satisfied=true and there are zero high-severity findings.
- Request changes when a primary requirement is unsatisfied.
- Keep findings concrete and reference files where possible.
`.trim();

export function formatCompactImplementationReport(
  implementation: ImplementationResult,
): string {
  const compactChanges = implementation.changes.map((change) => {
    if (change.operation === "patch") {
      return {
        operation: change.operation,
        path: change.path,
        hunkCount: change.hunks.length,
      };
    }
    return {
      operation: change.operation,
      path: change.path,
    };
  });

  return JSON.stringify(
    {
      summary: implementation.summary,
      changes: compactChanges,
      validationCommands: implementation.validationCommands,
      concerns: implementation.concerns,
      ...(implementation.rootCauseReassessment !== undefined
        ? { rootCauseReassessment: implementation.rootCauseReassessment }
        : {}),
      ...(implementation.blocker !== undefined
        ? { blocker: implementation.blocker }
        : {}),
    },
    null,
    2,
  );
}

export function enforceReviewDoDGate(
  review: CodeReview,
  expectedCriteria: string[] = [],
): CodeReview {
  if (review.decision !== "approve") {
    return review;
  }

  const violations: string[] = [];
  const highFindings = review.findings.filter((f) => f.severity === "high");
  if (highFindings.length > 0) {
    violations.push(
      `${highFindings.length} high-severity finding(s) reported`,
    );
  }

  const unsatisfied = review.requirementCoverage.filter((r) => !r.satisfied);
  if (unsatisfied.length > 0) {
    violations.push(
      `unsatisfied requirement(s): ${unsatisfied.map((u) => u.requirement || "unnamed").join(", ")}`,
    );
  }

  if (
    expectedCriteria.length > 0 &&
    review.requirementCoverage.length < expectedCriteria.length
  ) {
    violations.push(
      `requirementCoverage (${review.requirementCoverage.length}) does not cover all ${expectedCriteria.length} acceptanceCriteria`,
    );
  }

  if (violations.length === 0) {
    return review;
  }

  return {
    ...review,
    decision: "request_changes",
    summary: `DoD gate rejected approval: ${violations.join("; ")}.`,
    findings: [
      ...review.findings,
      {
        severity: "high",
        message: `Programmatic DoD gate blocked approval: ${violations.join("; ")}.`,
      },
    ],
  };
}

export interface ReviewImplementationOptions {
  cwd?: string;
  runId?: string;
  stepId?: string;
  isolateCwd?: boolean;
}

export async function reviewImplementation(
  provider: ModelProvider,
  task: string,
  plan: TaskPlan,
  implementation: ImplementationResult,
  gitDiff: string,
  verifySummary: VerificationSummary,
  activeSkills: LoadedSkill[] = [],
  options: ReviewImplementationOptions = {},
): Promise<CodeReview> {
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,
    cwd: options.cwd,
    workerMeta: {
      role: "reviewer",
      runId: options.runId,
      stepId: options.stepId,
      isolateCwd: options.isolateCwd,
    },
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
${formatCompactImplementationReport(implementation)}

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
    memoryContext?: string;
    symbolEdgeContext?: string;
    cwd?: string;
    runId?: string;
    stepId?: string;
    isolateCwd?: boolean;
  },
): Promise<CodeReview> {
  const memorySection = input.memoryContext
    ? `\nSTEP MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${input.memoryContext}\n`
    : "";
  const symbolEdgeSection = input.symbolEdgeContext
    ? `\nSYMBOL & RELATIONSHIP EDGES (PARTIAL LIVE SNAPSHOTS):\n${input.symbolEdgeContext}\n`
    : "";

  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,
    cwd: input.cwd,
    workerMeta: {
      role: "reviewer",
      runId: input.runId,
      stepId: input.stepId ?? input.step.id,
      isolateCwd: input.isolateCwd,
    },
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
${memorySection}${symbolEdgeSection}
DETERMINISTIC VERIFICATION RESULTS:
${JSON.stringify(input.verifySummary, null, 2)}

IMPLEMENTER REPORT:
${formatCompactImplementationReport(input.implementation)}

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
    memoryContext?: string;
    cwd?: string;
    runId?: string;
    stepId?: string;
    isolateCwd?: boolean;
  },
): Promise<CodeReview> {
  const memorySection = input.memoryContext
    ? `\nPROJECT MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${input.memoryContext}\n`
    : "";

  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: CodeReviewSchema,
    cwd: input.cwd,
    workerMeta: {
      role: "reviewer",
      runId: input.runId,
      stepId: input.stepId,
      isolateCwd: input.isolateCwd,
    },
    systemPrompt: `${REVIEWER_SYSTEM_PROMPT}\n- On final branch review, optionally populate candidateLessons with 0-3 durable, non-obvious architectural boundaries, gotchas, or repair root-causes discovered during this run (lowercase kebab-case domain/id and real repository-relative sourceFiles). Leave candidateLessons empty for routine changes.`,

    userPrompt: `
OVERALL OBJECTIVE:
${input.objective}

HUMAN DECISIONS:
${JSON.stringify(input.decisions, null, 2)}

COMPLETED STEP COMMITS:
${JSON.stringify(input.completedSteps, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(input.activeSkills ?? [])}
${memorySection}
FULL BRANCH VERIFICATION RESULTS:
${JSON.stringify(input.verifySummary, null, 2)}

FULL BRANCH DIFF:
${input.branchDiff || "(no diff)"}
`.trim(),
  });

  return result.output;
}
