import test from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";

import {
  createClarificationQuestions,
  createPlan,
} from "../../src/agents/planner.js";
import { createImplementation } from "../../src/agents/implementer.js";
import { reviewBranch, reviewStep } from "../../src/agents/reviewer.js";
import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";
import type { RepositoryContext } from "../../src/repository/context.js";
import type { VerificationSummary } from "../../src/repository/verify.js";
import type { PlanDecision, PlanStep, TaskPlan } from "../../src/schemas/plan.js";

const mockRepository: RepositoryContext = {
  root: "/tmp/repo",
  files: ["src/index.ts"],
  content: "===== FILE: src/index.ts =====\nexport const a = 1;\n",
  truncated: false,
};

const mockVerifySummary: VerificationSummary = {
  allPassed: true,
  results: [
    {
      command: "npm test",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      durationMs: 10,
      passed: true,
    },
  ],
};

function createMockProvider(
  prompts: string[],
  responder: (schemaName: string) => unknown,
): ModelProvider {
  return {
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      prompts.push(request.userPrompt);
      const rawOutput = responder(request.schemaName);
      return {
        provider: "agy",
        model: "mock-model",
        output: request.schema.parse(rawOutput),
        rawText: JSON.stringify(rawOutput),
      };
    },
  };
}

test("createClarificationQuestions and createPlan include decisions and specContent", async () => {
  const prompts: string[] = [];
  const provider = createMockProvider(prompts, (schemaName) => {
    if (schemaName === "clarification_round") {
      return {
        needsClarification: false,
        rationale: "Specification is sufficiently clear.",
        questions: [],
      };
    }
    return {
      objective: "Implement auth",
      assumptions: [],
      risks: [],
      selectedSkills: [],
      steps: [
        {
          id: "step-1",
          description: "Add auth cookie support",
          expectedFiles: ["src/auth.ts"],
          acceptanceCriteria: ["Uses HttpOnly cookie"],
          dependencies: [],
        },
      ],
      validationCommands: ["npm test"],
    };
  });

  const specContent = "# Auth Spec\nUse cookie sessions.";
  const decisions: PlanDecision[] = [
    {
      question: "Token transport?",
      answer: "HttpOnly Cookie",
      decidedAt: "2026-11-22T08:00:00.000Z",
    },
  ];

  const clar = await createClarificationQuestions(
    provider,
    "Implement auth",
    mockRepository,
    { specContent },
  );
  assert.equal(clar.needsClarification, false);
  assert.match(prompts[0] ?? "", /# Auth Spec/);

  const plan = await createPlan(provider, "Implement auth", mockRepository, [], {
    decisions,
    specContent,
  });
  assert.equal(plan.steps[0]?.id, "step-1");
  assert.match(prompts[1] ?? "", /HttpOnly Cookie/);
  assert.match(prompts[1] ?? "", /# Auth Spec/);
});

test("createImplementation supports step-scoped context, reviewStep, and reviewBranch", async () => {
  const prompts: string[] = [];
  const provider = createMockProvider(prompts, (schemaName) => {
    if (schemaName === "implementation_result") {
      return {
        summary: "Created src/api.ts",
        changes: [
          {
            operation: "create",
            path: "src/api.ts",
            content: "export const status = 200;\n",
          },
        ],
        validationCommands: ["npm test"],
        concerns: [],
      };
    }
    return {
      decision: "approve",
      summary: "All checks passed",
      findings: [],
      requirementCoverage: [],
    };
  });

  const activeStep: PlanStep = {
    id: "step-2",
    description: "Add API endpoint",
    expectedFiles: ["src/api.ts"],
    acceptanceCriteria: ["Returns 200"],
    dependencies: ["step-1"],
  };

  const plan: TaskPlan = {
    objective: "Build API",
    assumptions: [],
    risks: [],
    selectedSkills: [],
    steps: [activeStep],
    validationCommands: ["npm test"],
  };

  const decisions: PlanDecision[] = [
    {
      question: "Error format?",
      answer: "JSON",
      decidedAt: "2026-11-22T08:00:00.000Z",
    },
  ];

  const implementation = await createImplementation(
    provider,
    "Build API",
    plan,
    mockRepository,
    {
      stepContext: {
        activeStep,
        completedSteps: [
          {
            stepId: "step-1",
            commitHash: "abc1234",
            reviewSummary: "Schema ok",
          },
        ],
        decisions,
        humanNotes: ["Return JSON error body"],
      },
    },
  );

  assert.match(prompts[0] ?? "", /ACTIVE STEP[\s\S]*step-2/);
  assert.match(prompts[0] ?? "", /Return JSON error body/);
  assert.match(prompts[0] ?? "", /abc1234/);

  const stepReview = await reviewStep(provider, {
    objective: "Build API",
    decisions,
    step: activeStep,
    implementation,
    gitDiff: "diff --git a/src/api.ts b/src/api.ts",
    verifySummary: mockVerifySummary,
  });
  assert.equal(stepReview.decision, "approve");
  assert.match(prompts[1] ?? "", /ACTIVE STEP[\s\S]*Returns 200/);

  const branchReview = await reviewBranch(provider, {
    objective: "Build API",
    decisions,
    completedSteps: [
      {
        stepId: "step-1",
        commitHash: "abc1234",
        reviewSummary: "Schema ok",
      },
      {
        stepId: "step-2",
        commitHash: "def5678",
        reviewSummary: "All checks passed",
      },
    ],
    branchDiff: "diff --git a/src/api.ts b/src/api.ts",
    verifySummary: mockVerifySummary,
  });
  assert.equal(branchReview.decision, "approve");
  assert.match(prompts[2] ?? "", /FULL BRANCH DIFF/);
});
