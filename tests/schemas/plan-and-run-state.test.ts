import test from "node:test";
import assert from "node:assert/strict";

import {
  ClarificationRoundSchema,
  PlanArtifactSchema,
  TaskPlanSchema,
} from "../../src/schemas/plan.js";
import { ImplementationResultSchema } from "../../src/schemas/implementation.js";
import { RunStateSchema } from "../../src/schemas/run-state.js";

test("TaskPlanSchema stays backwards-compatible and PlanArtifactSchema validates decisions and step controls", () => {
  const legacyPlan = TaskPlanSchema.parse({
    objective: "Add helper",
    assumptions: [],
    risks: [],
    selectedSkills: [],
    steps: [
      {
        id: "step-1",
        description: "Write helper",
        expectedFiles: ["src/helper.ts"],
        acceptanceCriteria: ["Typechecks cleanly"],
        dependencies: [],
      },
    ],
    validationCommands: ["npm run typecheck"],
  });

  assert.equal(legacyPlan.steps[0]?.requiresApproval, undefined);

  const artifact = PlanArtifactSchema.parse({
    schemaVersion: 1,
    id: "2026-11-22-helper",
    status: "draft",
    sourceTask: "Add helper",
    sourceSpecPath: "docs/spec.md",
    decisions: [
      {
        question: "Sync or async?",
        answer: "Async",
        decidedAt: "2026-11-22T08:00:00.000Z",
      },
    ],
    ...legacyPlan,
    steps: [
      {
        ...legacyPlan.steps[0]!,
        requiresApproval: true,
        verifyCommands: ["npm test"],
      },
    ],
    createdAt: "2026-11-22T08:00:00.000Z",
    updatedAt: "2026-11-22T08:00:00.000Z",
  });

  assert.equal(artifact.status, "draft");
  assert.equal(artifact.steps[0]?.requiresApproval, true);
  assert.deepEqual(artifact.steps[0]?.verifyCommands, ["npm test"]);
});

test("ClarificationRoundSchema enforces max 4 questions per round", () => {
  const validRound = ClarificationRoundSchema.parse({
    needsClarification: true,
    rationale: "Need storage choice",
    questions: [
      {
        id: "q1",
        question: "Where should state live?",
        options: ["JSON files", "SQLite"],
        recommendedOption: "JSON files",
      },
    ],
  });
  assert.equal(validRound.questions.length, 1);

  assert.throws(() =>
    ClarificationRoundSchema.parse({
      needsClarification: true,
      rationale: "Too many questions",
      questions: [
        { id: "q1", question: "Q1" },
        { id: "q2", question: "Q2" },
        { id: "q3", question: "Q3" },
        { id: "q4", question: "Q4" },
        { id: "q5", question: "Q5" },
      ],
    }),
  );
});

test("ImplementationResultSchema supports optional blocker without breaking normal results", () => {
  const blocked = ImplementationResultSchema.parse({
    summary: "Blocked on schema choice",
    changes: [],
    validationCommands: [],
    concerns: [],
    blocker: {
      reason: "Ambiguous auth token format",
      question: "Should tokens use JWT or opaque strings?",
    },
  });
  assert.equal(blocked.blocker?.question, "Should tokens use JWT or opaque strings?");

  const normal = ImplementationResultSchema.parse({
    summary: "Implemented",
    changes: [{ operation: "create", path: "src/a.ts", content: "export const a = 1;\n" }],
    validationCommands: [],
    concerns: [],
  });
  assert.equal(normal.blocker, undefined);
});

test("RunStateSchema validates durable execution records", () => {
  const state = RunStateSchema.parse({
    schemaVersion: 1,
    runId: "run-001",
    planId: "plan-001",
    planPath: ".code-orchestrator/plans/plan-001.json",
    branch: "agent/run-001",
    worktreePath: ".worktrees/run-001",
    baseCommit: "abcdef1234567890",
    status: "paused_on_blocker",
    stepApprovalMode: false,
    currentStepIndex: 0,
    steps: [
      {
        stepId: "step-1",
        status: "paused",
        attempts: 1,
        blockerQuestion: "Use JSON or YAML?",
        humanNotes: [],
      },
    ],
    createdAt: "2026-11-22T08:00:00.000Z",
    updatedAt: "2026-11-22T08:01:00.000Z",
  });

  assert.equal(state.status, "paused_on_blocker");
  assert.equal(state.steps[0]?.blockerQuestion, "Use JSON or YAML?");
});
