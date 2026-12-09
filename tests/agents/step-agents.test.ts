import test from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";

import {
  createClarificationQuestions,
  createPlan,
} from "../../src/agents/planner.js";
import { createImplementation } from "../../src/agents/implementer.js";
import {
  formatCompactImplementationReport,
  reviewBranch,
  reviewImplementation,
  reviewStep,
} from "../../src/agents/reviewer.js";
import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";
import type { RepositoryContext } from "../../src/repository/context.js";
import type { VerificationSummary } from "../../src/repository/verify.js";
import type { ImplementationResult } from "../../src/schemas/implementation.js";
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
  systemPrompts?: string[],
): ModelProvider {
  return {
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      prompts.push(request.userPrompt);
      systemPrompts?.push(request.systemPrompt);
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

test("createImplementation keeps systemPrompt identical across attempt 1 and retry, compacts plan under stepContext, and orders feedback after repository context", async () => {
  const userPrompts: string[] = [];
  const systemPrompts: string[] = [];
  const provider = createMockProvider(
    userPrompts,
    () => ({
      summary: "Updated src/index.ts",
      changes: [
        {
          operation: "patch",
          path: "src/index.ts",
          hunks: [{ search: "export const a = 1;", replace: "export const a = 2;" }],
        },
      ],
      validationCommands: ["npm test"],
      concerns: [],
    }),
    systemPrompts,
  );

  const step1: PlanStep = {
    id: "step-1",
    description: "Non-active step one",
    expectedFiles: ["src/non-active-only.ts"],
    acceptanceCriteria: ["NON_ACTIVE_CRITERION_SENTINEL"],
    dependencies: [],
  };
  const step2: PlanStep = {
    id: "step-2",
    description: "Active step two",
    expectedFiles: ["src/index.ts"],
    ownedPaths: ["src/index.ts"],
    acceptanceCriteria: ["Exports a = 2"],
    dependencies: ["step-1"],
  };
  const plan: TaskPlan = {
    objective: "Update export",
    assumptions: ["ESM enabled"],
    risks: ["Minimal"],
    selectedSkills: [],
    steps: [step1, step2],
    validationCommands: ["npm test"],
  };

  await createImplementation(provider, "Update export", plan, mockRepository, {
    memoryContext: "Remember index.ts exports a.",
    symbolEdgeContext: "Symbol a has 1 caller.",
    stepContext: {
      activeStep: step2,
      completedSteps: [{ stepId: "step-1", commitHash: "111aaa" }],
      decisions: [],
      humanNotes: [],
    },
  });

  await createImplementation(provider, "Update export", plan, mockRepository, {
    memoryContext: "Remember index.ts exports a.",
    symbolEdgeContext: "Symbol a has 1 caller.",
    stepContext: {
      activeStep: step2,
      completedSteps: [{ stepId: "step-1", commitHash: "111aaa" }],
      decisions: [],
      humanNotes: [],
    },
    repairContext: {
      attempt: 3,
      gitDiff: "diff --git a/src/index.ts b/src/index.ts",
      applyError: "Hunk not found in src/index.ts",
      scopeError: "Path outside ownedPaths",
      requireRootCauseReassessment: true,
    },
  });

  assert.equal(systemPrompts.length, 2);
  assert.equal(systemPrompts[0], systemPrompts[1]);
  assert.match(systemPrompts[0] ?? "", /patch/i);
  assert.match(systemPrompts[0] ?? "", /REPAIR SPECIALIST MODE/);

  const attempt1Prompt = userPrompts[0] ?? "";
  assert.match(attempt1Prompt, /"stepOutline"/);
  assert.doesNotMatch(attempt1Prompt, /NON_ACTIVE_CRITERION_SENTINEL/);
  assert.doesNotMatch(attempt1Prompt, /src\/non-active-only\.ts/);

  const originalIdx = attempt1Prompt.indexOf("ORIGINAL TASK:");
  const planIdx = attempt1Prompt.indexOf("APPROVED PLAN:");
  const skillsIdx = attempt1Prompt.indexOf("ACTIVE SKILLS:");
  const memoryIdx = attempt1Prompt.indexOf("STEP MEMORY");
  const edgesIdx = attempt1Prompt.indexOf("SYMBOL & RELATIONSHIP EDGES");
  const activeStepIdx = attempt1Prompt.indexOf("ACTIVE STEP");
  const attempt1RepoIdx = attempt1Prompt.indexOf("REPOSITORY CONTEXT:");
  assert.ok(originalIdx >= 0, "expected ORIGINAL TASK");
  assert.ok(planIdx > originalIdx, "expected APPROVED PLAN after ORIGINAL TASK");
  assert.ok(skillsIdx > planIdx, "expected ACTIVE SKILLS after APPROVED PLAN");
  assert.ok(memoryIdx > skillsIdx, "expected STEP MEMORY after ACTIVE SKILLS");
  assert.ok(edgesIdx > memoryIdx, "expected SYMBOL & RELATIONSHIP EDGES after STEP MEMORY");
  assert.ok(activeStepIdx > edgesIdx, "expected APPROVED PLAN and prefix sections before ACTIVE STEP");
  assert.ok(attempt1RepoIdx > activeStepIdx, "expected REPOSITORY CONTEXT after ACTIVE STEP");

  const retryPrompt = userPrompts[1] ?? "";
  const repoIdx = retryPrompt.indexOf("REPOSITORY CONTEXT:");
  const feedbackIdx = retryPrompt.indexOf("PREVIOUS ATTEMPT FEEDBACK");
  assert.ok(repoIdx >= 0, "expected REPOSITORY CONTEXT in retry prompt");
  assert.ok(feedbackIdx > repoIdx, "expected PREVIOUS ATTEMPT FEEDBACK after REPOSITORY CONTEXT");
  assert.match(retryPrompt, /CHANGE APPLICATION ERROR:\nHunk not found in src\/index\.ts/);
  assert.match(retryPrompt, /SCOPE VIOLATION ERROR:\nPath outside ownedPaths/);
});

test("createImplementation renders DECLARED OWNED PATHS in finalFixupMode when allowedOwnedPaths is non-empty", async () => {
  const userPrompts: string[] = [];
  const provider = createMockProvider(userPrompts, () => ({
    summary: "Fixup",
    changes: [],
    validationCommands: ["npm test"],
    concerns: [],
  }));

  const plan: TaskPlan = {
    objective: "Fixup",
    assumptions: [],
    risks: [],
    selectedSkills: [],
    steps: [
      {
        id: "step-1",
        description: "Step one",
        expectedFiles: ["src/index.ts"],
        acceptanceCriteria: ["Passes"],
        dependencies: [],
      },
    ],
    validationCommands: ["npm test"],
  };

  await createImplementation(provider, "Fixup", plan, mockRepository, {
    finalFixupMode: true,
    allowedOwnedPaths: ["src/index.ts", "tests/index.test.ts"],
  });

  await createImplementation(provider, "Fixup", plan, mockRepository, {
    finalFixupMode: true,
  });

  assert.match(userPrompts[0] ?? "", /DECLARED OWNED PATHS[\s\S]*- src\/index\.ts/);
  assert.match(userPrompts[1] ?? "", /across the repository/);
});

test("reviewStep and reviewImplementation emit compact IMPLEMENTER REPORT without raw file bodies or patch hunks", async () => {
  const prompts: string[] = [];
  const provider = createMockProvider(prompts, () => ({
    decision: "approve",
    summary: "Looks good",
    findings: [],
    requirementCoverage: [
      {
        requirement: "Works",
        satisfied: true,
        explanation: "Verified",
      },
    ],
  }));

  const implementation: ImplementationResult = {
    summary: "Created and patched files",
    changes: [
      {
        operation: "create",
        path: "src/new.ts",
        content: "RAW_CREATE_BODY_SENTINEL",
      },
      {
        operation: "update",
        path: "src/existing.ts",
        content: "RAW_UPDATE_BODY_SENTINEL",
      },
      {
        operation: "patch",
        path: "src/patched.ts",
        hunks: [
          { search: "RAW_PATCH_SEARCH_1", replace: "RAW_PATCH_REPLACE_1" },
          { search: "RAW_PATCH_SEARCH_2", replace: "RAW_PATCH_REPLACE_2" },
        ],
      },
    ],
    validationCommands: ["npm test"],
    concerns: [],
  };

  const compactReport = formatCompactImplementationReport(implementation);
  assert.doesNotMatch(compactReport, /RAW_CREATE_BODY_SENTINEL/);
  assert.doesNotMatch(compactReport, /RAW_UPDATE_BODY_SENTINEL/);
  assert.doesNotMatch(compactReport, /RAW_PATCH_SEARCH_1/);
  assert.match(compactReport, /"hunkCount": 2/);

  const step: PlanStep = {
    id: "step-1",
    description: "Step one",
    expectedFiles: ["src/new.ts"],
    acceptanceCriteria: ["Works"],
    dependencies: [],
  };
  const plan: TaskPlan = {
    objective: "Test compact review",
    assumptions: [],
    risks: [],
    selectedSkills: [],
    steps: [step],
    validationCommands: ["npm test"],
  };

  await reviewStep(provider, {
    objective: "Test compact review",
    decisions: [],
    step,
    implementation,
    gitDiff: "diff --git a/src/patched.ts b/src/patched.ts\n+DIFF_SENTINEL",
    verifySummary: mockVerifySummary,
  });

  await reviewImplementation(
    provider,
    "Test compact review",
    plan,
    implementation,
    "diff --git a/src/patched.ts b/src/patched.ts\n+DIFF_SENTINEL",
    mockVerifySummary,
  );

  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /RAW_CREATE_BODY_SENTINEL/);
    assert.doesNotMatch(prompt, /RAW_UPDATE_BODY_SENTINEL/);
    assert.doesNotMatch(prompt, /RAW_PATCH_SEARCH_1/);
    assert.match(prompt, /"hunkCount": 2/);
    assert.match(prompt, /DIFF_SENTINEL/);
  }
});

test("createPlan forbids zero-write discovery/verify steps and globs, and createImplementation surfaces read-only ownedPaths guidance", async () => {
  const userPrompts: string[] = [];
  const systemPrompts: string[] = [];
  const provider = createMockProvider(
    userPrompts,
    (schemaName) => {
      if (schemaName === "task_plan") {
        return {
          objective: "Write artifact",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create artifact",
              expectedFiles: ["docs/out.md"],
              ownedPaths: ["docs/out.md"],
              acceptanceCriteria: ["Artifact created"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        };
      }
      return {
        summary: "No edits",
        changes: [],
        validationCommands: [],
        concerns: [],
      };
    },
    systemPrompts,
  );

  await createPlan(provider, "Document UI", mockRepository, []);
  const plannerSys = systemPrompts[0] ?? "";
  assert.match(plannerSys, /without file-browsing, shell, database, or browser tools/);
  assert.match(plannerSys, /Never emit read-only/);
  assert.match(plannerSys, /Never emit standalone no-op/);
  assert.match(plannerSys, /never `database\/\*\*`/);

  const emptyOwnedStep: PlanStep = {
    id: "discover",
    description: "Inspect repository",
    expectedFiles: [],
    ownedPaths: [],
    acceptanceCriteria: ["Evidence written"],
    dependencies: [],
  };
  await createImplementation(
    provider,
    "Document UI",
    {
      objective: "Document UI",
      assumptions: [],
      risks: [],
      selectedSkills: [],
      steps: [emptyOwnedStep],
      validationCommands: [],
    },
    mockRepository,
    {
      stepContext: {
        activeStep: emptyOwnedStep,
        completedSteps: [],
        decisions: [],
        humanNotes: [],
      },
    },
  );

  const implSys = systemPrompts[1] ?? "";
  const implUser = userPrompts[1] ?? "";
  assert.match(implSys, /literal repository-relative file or directory path\(s\) to add via --allow-path/);
  assert.match(implSys, /no interactive file-browsing.*inspection toggle|never ask the user to "enable repository inspection"/i);
  assert.match(implSys, /never ask the user to .*enable repository inspection/i);
  assert.match(implUser, /DECLARED OWNED PATHS: none \(read-only step/);
  assert.match(implUser, /--allow-path without wildcards/);
});
