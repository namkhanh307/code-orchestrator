# Plan-Driven Step-by-Step Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add hybrid interactive/spec planning (`plan`, `--spec`, `--plan`), canonical Zod-validated plan artifacts, durable run state, single-worktree step-by-step checkpoint execution, blocker/approval pauses, and deterministic `resume` to `code-orchestrator`.

**Architecture:** Introduce a file-backed state machine with two clean subsystems — `src/planning/` (canonical `PlanArtifact` persistence, topological dependency ordering, interactive `PromptIO` Q&A, Markdown `--spec` compilation) and `src/execution/` (durable `RunState` persistence and headless step-by-step execution inside one `.worktrees/<runId>` worktree with per-step verification, focused cross-family review, checkpoint commits, final branch review, and deterministic `resume`). Keep `src/orchestrator.ts` thin and `run "<simple task>"` fully backwards-compatible.

**Tech Stack:** TypeScript 7 (ESM, `NodeNext`), `zod` v4, `node:child_process`, `node:readline/promises`, `node:test`, `tsx`.

**Spec:** [2026-11-22-plan-driven-step-execution-design.md](file:///C:/Users/nakyu/Documents/GitHub/code-orchestrator/docs/superpowers/specs/2026-11-22-plan-driven-step-execution-design.md)

## Global Constraints
- ESM + `NodeNext`: all relative imports in `src/` and `tests/` MUST use `.js` extensions.
- Strict TypeScript (`"strict": true`): zero `any`; explicit types at all module boundaries.
- Provider abstraction: agents in `src/agents/` MUST depend only on `ModelProvider` (`src/providers/provider.ts`), never on CLI runners or provider classes.
- Schema-first contracts: all persisted plans, run states, and agent outputs MUST be validated with `zod` v4 schemas in `src/schemas/`.
- Headless execution separation: `src/execution/step-executor.ts` MUST have zero `readline`, `process.stdin`, or `process.exit` calls.
- Injectable TTY I/O: `src/planning/interview.ts` MUST accept an injectable `PromptIO` interface so unit tests never touch live stdin/stdout.
- Filesystem & Git safety: all code edits route through `applyChanges()` / `resolveSafePath()` against `worktreePath`; `resetWorktreeUncommitted()` MUST pass `--exclude=node_modules` to preserve Windows directory junctions.
- Exit codes: `0` success, `1` fatal error, `2` failed / `paused_on_failure`, `3` intentional human pause (`paused_for_approval` / `paused_on_blocker`).
- Recursion guard: `CODE_ORCHESTRATOR_DEPTH` (`MAX_RECURSION_DEPTH = 1`) enforced uniformly on `run` and `resume` and propagated into verification commands.
- Run `npm run typecheck` and `npm test` after each task; zero live LLM calls in unit tests.

---

## File Structure

| Path | Action | Responsibility |
| :--- | :--- | :--- |
| `src/schemas/plan.ts` | Modify | Extend `PlanStepSchema`; add `PlanDecisionSchema`, `ClarificationRoundSchema`, `PlanArtifactSchema` |
| `src/schemas/implementation.ts` | Modify | Add optional `blocker` (`ImplementationBlockerSchema`) for mid-step ambiguity pauses |
| `src/schemas/run-state.ts` | Create | Define `RunStatusSchema`, `StepExecutionStatusSchema`, `StepRunRecordSchema`, `RunStateSchema` |
| `src/repository/worktree.ts` | Modify | Add `getHeadCommit`, `getCurrentBranch`, `getBranchDiff`, `resetWorktreeUncommitted` |
| `src/repository/context.ts` | Modify | Ignore `**/.code-orchestrator/runs/**` |
| `src/cli/init.ts` | Modify | Ensure `.code-orchestrator/runs/` is added to `.gitignore` |
| `.gitignore` | Modify | Ignore `.code-orchestrator/runs/` |
| `src/cli/paths.ts` | Modify | Add `getProjectPlansDir` and `getProjectRunsDir` |
| `src/planning/plan-store.ts` | Create | `PlanArtifact` CRUD, `approvePlanArtifact`, and `orderPlanSteps` topological sort |
| `src/execution/run-store.ts` | Create | `RunState` CRUD, listing, and `syncRunStateSteps` |
| `src/agents/planner.ts` | Modify | Add `createClarificationQuestions` and `decisions`/`specContent` support in `createPlan` |
| `src/agents/implementer.ts` | Modify | Add step-scoped prompt context, blocker rule, and `finalFixupMode` |
| `src/agents/reviewer.ts` | Modify | Add `reviewStep` and `reviewBranch` alongside `reviewImplementation` |
| `src/planning/interview.ts` | Create | Interactive Q&A loop and draft approval prompt via injectable `PromptIO` |
| `src/planning/spec-compiler.ts` | Create | Compile Markdown `--spec` file into draft `PlanArtifact` |
| `src/execution/step-executor.ts` | Create | Headless `executePlanRun` and `resumePlanRun` state machine |
| `src/cli/args.ts` | Create | Deterministic CLI subcommand and flag parser |
| `src/orchestrator.ts` | Modify | Wire `plan`, `run`, `resume`, `status`, and backwards-compatible `runWorkflow` |
| `src/index.ts` | Modify | Route parsed CLI commands, interactive TTY gates, and exit codes `0/1/2/3` |
| `AGENTS.md` | Modify | Document new commands and directories |

---

### Task 1: Extend Plan & Implementation Schemas and Add Durable Run-State Schema

**Files:**
- Modify: `src/schemas/plan.ts:1-20`
- Modify: `src/schemas/implementation.ts:1-31`
- Create: `src/schemas/run-state.ts`
- Test: `tests/schemas/plan-and-run-state.test.ts`

**Interfaces:**
- Consumes: `CodeReviewSchema` from `src/schemas/review.js`.
- Produces:
  - `src/schemas/plan.ts`: `PlanStepSchema`, `TaskPlanSchema`, `PlanDecisionSchema`, `ClarificationQuestionSchema`, `ClarificationRoundSchema`, `PlanArtifactSchema` and types `PlanStep`, `TaskPlan`, `PlanDecision`, `ClarificationQuestion`, `ClarificationRound`, `PlanArtifact`.
  - `src/schemas/implementation.ts`: `ImplementationBlockerSchema`, `ImplementationResultSchema`, `ImplementationBlocker`, `ImplementationResult`.
  - `src/schemas/run-state.ts`: `RunStatusSchema`, `StepExecutionStatusSchema`, `StepRunRecordSchema`, `RunStateSchema` and types `RunStatus`, `StepExecutionStatus`, `StepRunRecord`, `RunState`.

- [ ] **Step 1: Write the failing test `tests/schemas/plan-and-run-state.test.ts`**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/schemas/plan-and-run-state.test.ts`
Expected: FAIL with module not found (`../../src/schemas/run-state.js`) and missing exported schemas.

- [ ] **Step 3: Update `src/schemas/plan.ts`, `src/schemas/implementation.ts`, and create `src/schemas/run-state.ts`**

`src/schemas/plan.ts`:
```ts
import { z } from "zod";

export const PlanStepSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  expectedFiles: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  dependencies: z.array(z.string()),
  requiresApproval: z.boolean().optional(),
  verifyCommands: z.array(z.string()).optional(),
});

export const TaskPlanSchema = z.object({
  objective: z.string().min(1),
  assumptions: z.array(z.string()),
  risks: z.array(z.string()),
  selectedSkills: z.array(z.string()),
  steps: z.array(PlanStepSchema).min(1),
  validationCommands: z.array(z.string()),
});

export const PlanDecisionSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
  decidedAt: z.string().min(1),
});

export const ClarificationQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  recommendedOption: z.string().min(1).optional(),
});

export const ClarificationRoundSchema = z.object({
  needsClarification: z.boolean(),
  rationale: z.string().min(1),
  questions: z.array(ClarificationQuestionSchema).max(4),
});

export const PlanArtifactSchema = TaskPlanSchema.extend({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  status: z.enum(["draft", "approved"]),
  sourceTask: z.string().min(1),
  sourceSpecPath: z.string().optional(),
  decisions: z.array(PlanDecisionSchema),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;
export type TaskPlan = z.infer<typeof TaskPlanSchema>;
export type PlanDecision = z.infer<typeof PlanDecisionSchema>;
export type ClarificationQuestion = z.infer<typeof ClarificationQuestionSchema>;
export type ClarificationRound = z.infer<typeof ClarificationRoundSchema>;
export type PlanArtifact = z.infer<typeof PlanArtifactSchema>;
```

`src/schemas/implementation.ts`:
```ts
import { z } from "zod";

export const FileChangeSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("create"),
    path: z.string().min(1),
    content: z.string(),
  }),

  z.object({
    operation: z.literal("update"),
    path: z.string().min(1),
    content: z.string(),
  }),

  z.object({
    operation: z.literal("delete"),
    path: z.string().min(1),
  }),
]);

export const ImplementationBlockerSchema = z.object({
  reason: z.string().min(1),
  question: z.string().min(1),
});

export const ImplementationResultSchema = z.object({
  summary: z.string().min(1),
  changes: z.array(FileChangeSchema),
  validationCommands: z.array(z.string()),
  concerns: z.array(z.string()),
  blocker: ImplementationBlockerSchema.optional(),
});

export type ImplementationBlocker = z.infer<typeof ImplementationBlockerSchema>;
export type ImplementationResult = z.infer<
  typeof ImplementationResultSchema
>;
```

`src/schemas/run-state.ts`:
```ts
import { z } from "zod";

import { CodeReviewSchema } from "./review.js";

export const RunStatusSchema = z.enum([
  "running",
  "paused_for_approval",
  "paused_on_blocker",
  "paused_on_failure",
  "completed",
  "failed",
]);

export const StepExecutionStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "paused",
  "failed",
]);

export const StepRunRecordSchema = z.object({
  stepId: z.string().min(1),
  status: StepExecutionStatusSchema,
  attempts: z.number().int().min(0),
  commitHash: z.string().optional(),
  lastError: z.string().optional(),
  blockerQuestion: z.string().optional(),
  humanNotes: z.array(z.string()),
  reviewSummary: z.string().optional(),
});

export const RunStateSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  planId: z.string().min(1),
  planPath: z.string().min(1),
  branch: z.string().min(1),
  worktreePath: z.string().min(1),
  baseCommit: z.string().min(1),
  status: RunStatusSchema,
  stepApprovalMode: z.boolean(),
  currentStepIndex: z.number().int().min(0),
  steps: z.array(StepRunRecordSchema),
  finalReview: CodeReviewSchema.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type StepExecutionStatus = z.infer<typeof StepExecutionStatusSchema>;
export type StepRunRecord = z.infer<typeof StepRunRecordSchema>;
export type RunState = z.infer<typeof RunStateSchema>;
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/schemas/plan-and-run-state.test.ts`
Expected: PASS (4/4 tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/schemas/plan.ts src/schemas/implementation.ts src/schemas/run-state.ts tests/schemas/plan-and-run-state.test.ts
git commit -m "feat: add plan artifact, blocker, and durable run-state schemas"
```

---

### Task 2: Add Worktree Git Helpers & Ignore `.code-orchestrator/runs/`

**Files:**
- Modify: `src/repository/worktree.ts:85-150`
- Modify: `src/repository/context.ts:18-32`
- Modify: `src/cli/init.ts:65-75`
- Modify: `.gitignore:34-37`
- Test: `tests/repository/worktree.test.ts`, `tests/repository/context.test.ts`, `tests/cli/setup-init-sync.test.ts`

**Interfaces:**
- Produces in `src/repository/worktree.ts`:
  - `getHeadCommit(worktreePath: string): Promise<string>`
  - `getCurrentBranch(worktreePath: string): Promise<string>`
  - `getBranchDiff(worktreePath: string, baseCommit: string, maxChars?: number): Promise<WorktreeDiff>`
  - `resetWorktreeUncommitted(worktreePath: string): Promise<void>`

- [ ] **Step 1: Write the failing tests**

Append to `tests/repository/worktree.test.ts` (and update its top import to include `getBranchDiff`, `getCurrentBranch`, `getHeadCommit`, `resetWorktreeUncommitted`):
```ts
test("getHeadCommit, getCurrentBranch, getBranchDiff, and resetWorktreeUncommitted manage multi-commit worktree state safely", async () => {
  const repoDir = await initTempGitRepo();
  const handle = await createWorktree(repoDir, "run-branch-diff");

  try {
    const baseCommit = await getHeadCommit(handle.worktreePath);
    const branch = await getCurrentBranch(handle.worktreePath);
    assert.equal(branch, handle.branch);
    assert.match(baseCommit, /^[0-9a-f]{40}$/);

    await fs.writeFile(path.join(handle.worktreePath, "step1.ts"), "export const s1 = 1;\n", "utf8");
    await commitWorktreeChanges(handle.worktreePath, "step 1");

    await fs.writeFile(path.join(handle.worktreePath, "step2.ts"), "export const s2 = 2;\n", "utf8");
    await commitWorktreeChanges(handle.worktreePath, "step 2");

    // Simulate node_modules junction/folder and broken uncommitted work
    await fs.mkdir(path.join(handle.worktreePath, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(handle.worktreePath, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    await fs.writeFile(path.join(handle.worktreePath, "step1.ts"), "BROKEN EDIT\n", "utf8");
    await fs.writeFile(path.join(handle.worktreePath, "broken-untracked.ts"), "bad\n", "utf8");

    const branchDiffBeforeReset = await getBranchDiff(handle.worktreePath, baseCommit);
    assert.match(branchDiffBeforeReset.diff, /step1\.ts/);
    assert.match(branchDiffBeforeReset.diff, /step2\.ts/);
    assert.match(branchDiffBeforeReset.diff, /broken-untracked\.ts/);

    await resetWorktreeUncommitted(handle.worktreePath);

    const step1Content = await fs.readFile(path.join(handle.worktreePath, "step1.ts"), "utf8");
    assert.equal(step1Content, "export const s1 = 1;\n");
    await assert.rejects(() => fs.access(path.join(handle.worktreePath, "broken-untracked.ts")));

    // node_modules must survive resetWorktreeUncommitted
    const nmContent = await fs.readFile(path.join(handle.worktreePath, "node_modules", "pkg", "index.js"), "utf8");
    assert.equal(nmContent, "module.exports = 1;\n");

    const branchDiffAfterReset = await getBranchDiff(handle.worktreePath, baseCommit);
    assert.match(branchDiffAfterReset.stat, /step1\.ts/);
    assert.match(branchDiffAfterReset.stat, /step2\.ts/);
    assert.doesNotMatch(branchDiffAfterReset.diff, /BROKEN EDIT/);
  } finally {
    await removeWorktree(handle);
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
```

Update `tests/repository/context.test.ts` (inside the existing test after `memory.json`) to also write `.code-orchestrator/runs/run-1.json` and assert `fullCtx.files.some((file) => file.includes("runs/")) === false`.

Update `tests/cli/setup-init-sync.test.ts` (inside `initProject` test) to also assert `assert.match(gitignore, /\.code-orchestrator\/runs\//);`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx tsx --test tests/repository/worktree.test.ts tests/repository/context.test.ts tests/cli/setup-init-sync.test.ts`
Expected: FAIL because `getHeadCommit`, `getCurrentBranch`, `getBranchDiff`, `resetWorktreeUncommitted` are not exported yet and `.code-orchestrator/runs/` is not ignored.

- [ ] **Step 3: Implement worktree helpers and ignore rules**

In `src/repository/worktree.ts`, add a shared `formatWorktreeDiff` helper and the four new exports:
```ts
export async function getHeadCommit(worktreePath: string): Promise<string> {
  const res = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: worktreePath,
  });
  return res.stdout.trim();
}

export async function getCurrentBranch(worktreePath: string): Promise<string> {
  const res = await execFileAsync(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { cwd: worktreePath },
  );
  return res.stdout.trim();
}

export async function getWorktreeDiff(
  worktreePath: string,
  maxChars = 60_000,
): Promise<WorktreeDiff> {
  return getDiffAgainstTarget(worktreePath, undefined, maxChars);
}

export async function getBranchDiff(
  worktreePath: string,
  baseCommit: string,
  maxChars = 60_000,
): Promise<WorktreeDiff> {
  return getDiffAgainstTarget(worktreePath, baseCommit, maxChars);
}

async function getDiffAgainstTarget(
  worktreePath: string,
  baseRef: string | undefined,
  maxChars: number,
): Promise<WorktreeDiff> {
  // Intent-to-add ensures newly created untracked files are included in git diff
  await execFileAsync("git", ["add", "-N", "."], { cwd: worktreePath });

  const statArgs = baseRef ? ["diff", "--stat", baseRef] : ["diff", "--stat"];
  const diffArgs = baseRef ? ["diff", baseRef] : ["diff"];

  const [statRes, diffRes] = await Promise.all([
    execFileAsync("git", statArgs, { cwd: worktreePath }),
    execFileAsync("git", diffArgs, {
      cwd: worktreePath,
      maxBuffer: 10 * 1024 * 1024,
    }),
  ]);

  const rawDiff = diffRes.stdout;
  const truncated = rawDiff.length > maxChars;
  const diff = truncated
    ? `${rawDiff.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`
    : rawDiff;

  return {
    stat: statRes.stdout.trim(),
    diff,
    truncated,
  };
}

export async function resetWorktreeUncommitted(
  worktreePath: string,
): Promise<void> {
  await execFileAsync("git", ["reset", "--hard", "HEAD"], {
    cwd: worktreePath,
  });
  await execFileAsync("git", ["clean", "-fd", "--exclude=node_modules"], {
    cwd: worktreePath,
  });
}
```

In `src/repository/context.ts`, add `"**/.code-orchestrator/runs/**"` to `IGNORED_PATTERNS`:
```ts
  "**/.worktrees/**",
  "**/.code-orchestrator/memory.json",
  "**/.code-orchestrator/runs/**",
```

In `src/cli/init.ts:67`, add `.code-orchestrator/runs/` alongside `.worktrees/`:
```ts
  await ensureGitignoreEntry(resolvedRoot, ".worktrees/");
  await ensureGitignoreEntry(resolvedRoot, ".code-orchestrator/runs/");
```

In `.gitignore:36`, append:
```gitignore
.code-orchestrator/runs/
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/repository/worktree.test.ts tests/repository/context.test.ts tests/cli/setup-init-sync.test.ts`
Expected: PASS (all tests in all three files pass).

- [ ] **Step 5: Commit**

```bash
git add src/repository/worktree.ts src/repository/context.ts src/cli/init.ts .gitignore tests/repository/worktree.test.ts tests/repository/context.test.ts tests/cli/setup-init-sync.test.ts
git commit -m "feat: add multi-commit worktree diff/reset helpers and ignore runs dir"
```

---

### Task 3: Plan Store & Topological Step Ordering

**Files:**
- Modify: `src/cli/paths.ts:19-25`
- Create: `src/planning/plan-store.ts`
- Test: `tests/planning/plan-store.test.ts`

**Interfaces:**
- Consumes: `getProjectOrchestratorDir` from `src/cli/paths.js`; `PlanArtifact`, `PlanArtifactSchema`, `PlanDecision`, `PlanStep`, `TaskPlan` from `src/schemas/plan.js`.
- Produces:
  - `src/cli/paths.ts`: `getProjectPlansDir(projectRoot: string): string`, `getProjectRunsDir(projectRoot: string): string`
  - `src/planning/plan-store.ts`:
    - `generatePlanId(label: string, now?: Date): string`
    - `getPlanArtifactPath(projectRoot: string, planId: string): string`
    - `createPlanArtifact(input: CreatePlanArtifactInput): PlanArtifact`
    - `orderPlanSteps(steps: PlanStep[]): PlanStep[]`
    - `savePlanArtifact(projectRoot: string, plan: PlanArtifact): Promise<string>`
    - `loadPlanArtifact(planFilePath: string): Promise<PlanArtifact>`
    - `approvePlanArtifact(planFilePath: string): Promise<PlanArtifact>`
    - `listPlanArtifacts(projectRoot: string): Promise<Array<{ path: string; plan: PlanArtifact }>>`

- [ ] **Step 1: Write the failing test `tests/planning/plan-store.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  approvePlanArtifact,
  createPlanArtifact,
  generatePlanId,
  listPlanArtifacts,
  loadPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "../../src/planning/plan-store.js";
import type { PlanStep } from "../../src/schemas/plan.js";

function makeStep(id: string, dependencies: string[] = []): PlanStep {
  return {
    id,
    description: `Step ${id}`,
    expectedFiles: [`src/${id}.ts`],
    acceptanceCriteria: [`${id} passes`],
    dependencies,
  };
}

test("orderPlanSteps topologically orders dependencies while preserving author order on ties", () => {
  const steps = [
    makeStep("api", ["schema"]),
    makeStep("ui", ["api", "styles"]),
    makeStep("schema"),
    makeStep("styles"),
  ];

  const ordered = orderPlanSteps(steps);
  assert.deepEqual(
    ordered.map((s) => s.id),
    ["schema", "api", "styles", "ui"],
  );
});

test("orderPlanSteps rejects duplicate IDs, unknown dependencies, and dependency cycles", () => {
  assert.throws(
    () => orderPlanSteps([makeStep("dup"), makeStep("dup")]),
    /Duplicate plan step ID: dup/,
  );

  assert.throws(
    () => orderPlanSteps([makeStep("a", ["missing"])]),
    /Step "a" depends on unknown step "missing"/,
  );

  assert.throws(
    () => orderPlanSteps([makeStep("a", ["b"]), makeStep("b", ["a"])]),
    /Dependency cycle detected involving steps: a, b/,
  );
});

test("savePlanArtifact, loadPlanArtifact, approvePlanArtifact, and listPlanArtifacts round-trip cleanly", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-plans-"));

  try {
    const id = generatePlanId("Add OAuth Login!", new Date("2026-11-22T08:00:00.000Z"));
    assert.match(id, /^2026-11-22-add-oauth-login-[a-z0-9]{4}$/);

    const draft = createPlanArtifact({
      id,
      sourceTask: "Add OAuth Login",
      status: "draft",
      taskPlan: {
        objective: "Add OAuth login",
        assumptions: [],
        risks: [],
        selectedSkills: [],
        steps: [makeStep("step-1")],
        validationCommands: ["npm run typecheck"],
      },
    });

    const savedPath = await savePlanArtifact(tempRoot, draft);
    assert.equal(savedPath, path.join(tempRoot, ".code-orchestrator", "plans", `${id}.json`));

    const loaded = await loadPlanArtifact(savedPath);
    assert.equal(loaded.status, "draft");

    const approved = await approvePlanArtifact(savedPath);
    assert.equal(approved.status, "approved");

    const listed = await listPlanArtifacts(tempRoot);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.plan.status, "approved");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/planning/plan-store.test.ts`
Expected: FAIL with module not found (`../../src/planning/plan-store.js`).

- [ ] **Step 3: Update `src/cli/paths.ts` and create `src/planning/plan-store.ts`**

Add to `src/cli/paths.ts`:
```ts
export function getProjectPlansDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "plans");
}

export function getProjectRunsDir(projectRoot: string): string {
  return path.join(getProjectOrchestratorDir(projectRoot), "runs");
}
```

Create `src/planning/plan-store.ts`:
```ts
import fs from "node:fs/promises";
import path from "node:path";

import { pathExists } from "../cli/fs-helpers.js";
import { getProjectPlansDir } from "../cli/paths.js";
import {
  PlanArtifactSchema,
  type PlanArtifact,
  type PlanDecision,
  type PlanStep,
  type TaskPlan,
} from "../schemas/plan.js";

export interface CreatePlanArtifactInput {
  taskPlan: TaskPlan;
  sourceTask: string;
  sourceSpecPath?: string;
  decisions?: PlanDecision[];
  status?: "draft" | "approved";
  id?: string;
  now?: Date;
}

export function generatePlanId(label: string, now = new Date()): string {
  const datePart = now.toISOString().slice(0, 10);
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "plan";
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `${datePart}-${slug}-${rand}`;
}

export function getPlanArtifactPath(projectRoot: string, planId: string): string {
  return path.join(getProjectPlansDir(projectRoot), `${planId}.json`);
}

export function createPlanArtifact(
  input: CreatePlanArtifactInput,
): PlanArtifact {
  const timestamp = (input.now ?? new Date()).toISOString();
  return PlanArtifactSchema.parse({
    schemaVersion: 1,
    id: input.id ?? generatePlanId(input.sourceTask, input.now),
    status: input.status ?? "draft",
    sourceTask: input.sourceTask,
    sourceSpecPath: input.sourceSpecPath,
    decisions: input.decisions ?? [],
    ...input.taskPlan,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export function orderPlanSteps(steps: PlanStep[]): PlanStep[] {
  const indexById = new Map<string, number>();
  const stepById = new Map<string, PlanStep>();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (stepById.has(step.id)) {
      throw new Error(`Duplicate plan step ID: ${step.id}`);
    }
    stepById.set(step.id, step);
    indexById.set(step.id, i);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const step of steps) {
    inDegree.set(step.id, 0);
    dependents.set(step.id, []);
  }

  for (const step of steps) {
    const uniqueDeps = new Set(step.dependencies);
    for (const depId of uniqueDeps) {
      if (!stepById.has(depId)) {
        throw new Error(
          `Step "${step.id}" depends on unknown step "${depId}".`,
        );
      }
      dependents.get(depId)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  const ready: string[] = steps
    .filter((step) => (inDegree.get(step.id) ?? 0) === 0)
    .map((step) => step.id);

  const ordered: PlanStep[] = [];
  while (ready.length > 0) {
    // Keep lowest original step index first for deterministic execution order
    ready.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    const currentId = ready.shift()!;
    ordered.push(stepById.get(currentId)!);

    for (const nextId of dependents.get(currentId) ?? []) {
      const nextDegree = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDegree);
      if (nextDegree === 0) {
        ready.push(nextId);
      }
    }
  }

  if (ordered.length !== steps.length) {
    const remaining = steps
      .filter((s) => !ordered.some((o) => o.id === s.id))
      .map((s) => s.id);
    throw new Error(
      `Dependency cycle detected involving steps: ${remaining.join(", ")}`,
    );
  }

  return ordered;
}

export async function savePlanArtifact(
  projectRoot: string,
  plan: PlanArtifact,
): Promise<string> {
  const plansDir = getProjectPlansDir(projectRoot);
  await fs.mkdir(plansDir, { recursive: true });

  const validated = PlanArtifactSchema.parse({
    ...plan,
    updatedAt: new Date().toISOString(),
  });

  const filePath = getPlanArtifactPath(projectRoot, validated.id);
  await fs.writeFile(filePath, JSON.stringify(validated, null, 2) + "\n", "utf8");
  return filePath;
}

export async function loadPlanArtifact(
  planFilePath: string,
): Promise<PlanArtifact> {
  const resolved = path.resolve(planFilePath);
  const raw = await fs.readFile(resolved, "utf8");
  return PlanArtifactSchema.parse(JSON.parse(raw));
}

export async function approvePlanArtifact(
  planFilePath: string,
): Promise<PlanArtifact> {
  const plan = await loadPlanArtifact(planFilePath);
  const updated = PlanArtifactSchema.parse({
    ...plan,
    status: "approved",
    updatedAt: new Date().toISOString(),
  });
  await fs.writeFile(
    path.resolve(planFilePath),
    JSON.stringify(updated, null, 2) + "\n",
    "utf8",
  );
  return updated;
}

export async function listPlanArtifacts(
  projectRoot: string,
): Promise<Array<{ path: string; plan: PlanArtifact }>> {
  const plansDir = getProjectPlansDir(projectRoot);
  if (!(await pathExists(plansDir))) {
    return [];
  }

  const entries = await fs.readdir(plansDir, { withFileTypes: true });
  const results: Array<{ path: string; plan: PlanArtifact }> = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const fullPath = path.join(plansDir, entry.name);
    const plan = await loadPlanArtifact(fullPath);
    results.push({ path: fullPath, plan });
  }

  results.sort((a, b) => b.plan.updatedAt.localeCompare(a.plan.updatedAt));
  return results;
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/planning/plan-store.test.ts`
Expected: PASS (3/3 tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/cli/paths.ts src/planning/plan-store.ts tests/planning/plan-store.test.ts
git commit -m "feat: add plan artifact store and topological step ordering"
```

---

### Task 4: Durable Run State Store

**Files:**
- Create: `src/execution/run-store.ts`
- Test: `tests/execution/run-store.test.ts`

**Interfaces:**
- Consumes: `pathExists` from `src/cli/fs-helpers.js`; `getProjectRunsDir` from `src/cli/paths.js`; `PlanStep` from `src/schemas/plan.js`; `RunState`, `RunStateSchema`, `StepRunRecord` from `src/schemas/run-state.js`.
- Produces:
  - `getRunStatePath(projectRoot: string, runId: string): string`
  - `createInitialRunState(input: CreateRunStateInput): RunState`
  - `saveRunState(projectRoot: string, state: RunState): Promise<string>`
  - `loadRunState(projectRoot: string, runId: string): Promise<RunState>`
  - `listRunStates(projectRoot: string): Promise<RunState[]>`
  - `syncRunStateSteps(state: RunState, orderedSteps: PlanStep[]): RunState`

- [ ] **Step 1: Write the failing test `tests/execution/run-store.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createInitialRunState,
  listRunStates,
  loadRunState,
  saveRunState,
  syncRunStateSteps,
} from "../../src/execution/run-store.js";
import type { PlanStep } from "../../src/schemas/plan.js";

function step(id: string): PlanStep {
  return {
    id,
    description: `Step ${id}`,
    expectedFiles: [`src/${id}.ts`],
    acceptanceCriteria: ["Passes"],
    dependencies: [],
  };
}

test("run-store saves, loads, and lists run states sorted by updatedAt", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-runs-"));

  try {
    const state1 = createInitialRunState({
      runId: "run-1",
      planId: "plan-1",
      planPath: ".code-orchestrator/plans/plan-1.json",
      branch: "agent/run-1",
      worktreePath: ".worktrees/run-1",
      baseCommit: "1111111",
      orderedSteps: [step("s1"), step("s2")],
      stepApprovalMode: false,
      now: new Date("2026-11-22T08:00:00.000Z"),
    });
    await saveRunState(tempRoot, state1);

    await new Promise((r) => setTimeout(r, 15));

    const state2 = createInitialRunState({
      runId: "run-2",
      planId: "plan-1",
      planPath: ".code-orchestrator/plans/plan-1.json",
      branch: "agent/run-2",
      worktreePath: ".worktrees/run-2",
      baseCommit: "1111111",
      orderedSteps: [step("s1")],
      stepApprovalMode: true,
    });
    await saveRunState(tempRoot, state2);

    const loaded = await loadRunState(tempRoot, "run-1");
    assert.equal(loaded.steps.length, 2);
    assert.equal(loaded.steps[0]?.status, "pending");

    const all = await listRunStates(tempRoot);
    assert.equal(all.length, 2);
    assert.equal(all[0]?.runId, "run-2");

    await assert.rejects(() => loadRunState(tempRoot, "missing-run"), /Run state not found/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("syncRunStateSteps preserves completed steps and aligns pending edits", () => {
  const initial = createInitialRunState({
    runId: "run-sync",
    planId: "plan-sync",
    planPath: "plan.json",
    branch: "agent/run-sync",
    worktreePath: ".worktrees/run-sync",
    baseCommit: "aaaaaaa",
    orderedSteps: [step("s1"), step("s2"), step("s3")],
    stepApprovalMode: false,
  });

  initial.steps[0] = {
    stepId: "s1",
    status: "completed",
    attempts: 1,
    commitHash: "abc1234",
    humanNotes: [],
    reviewSummary: "Looks good",
  };
  initial.steps[1] = {
    stepId: "s2",
    status: "failed",
    attempts: 2,
    lastError: "Compile error",
    humanNotes: ["Use strict return type"],
  };

  // User removed s3 and inserted s2b after s2
  const synced = syncRunStateSteps(initial, [step("s1"), step("s2"), step("s2b")]);
  assert.equal(synced.currentStepIndex, 1);
  assert.equal(synced.steps[0]?.commitHash, "abc1234");
  assert.equal(synced.steps[1]?.humanNotes[0], "Use strict return type");
  assert.equal(synced.steps[2]?.stepId, "s2b");
  assert.equal(synced.steps[2]?.status, "pending");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/execution/run-store.test.ts`
Expected: FAIL with module not found (`../../src/execution/run-store.js`).

- [ ] **Step 3: Create `src/execution/run-store.ts`**

```ts
import fs from "node:fs/promises";
import path from "node:path";

import { pathExists } from "../cli/fs-helpers.js";
import { getProjectRunsDir } from "../cli/paths.js";
import type { PlanStep } from "../schemas/plan.js";
import {
  RunStateSchema,
  type RunState,
  type StepRunRecord,
} from "../schemas/run-state.js";

export interface CreateRunStateInput {
  runId: string;
  planId: string;
  planPath: string;
  branch: string;
  worktreePath: string;
  baseCommit: string;
  orderedSteps: PlanStep[];
  stepApprovalMode: boolean;
  now?: Date;
}

export function getRunStatePath(projectRoot: string, runId: string): string {
  return path.join(getProjectRunsDir(projectRoot), `${runId}.json`);
}

export function createInitialRunState(input: CreateRunStateInput): RunState {
  const timestamp = (input.now ?? new Date()).toISOString();
  return RunStateSchema.parse({
    schemaVersion: 1,
    runId: input.runId,
    planId: input.planId,
    planPath: input.planPath,
    branch: input.branch,
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    status: "running",
    stepApprovalMode: input.stepApprovalMode,
    currentStepIndex: 0,
    steps: input.orderedSteps.map((step) => ({
      stepId: step.id,
      status: "pending",
      attempts: 0,
      humanNotes: [],
    })),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export async function saveRunState(
  projectRoot: string,
  state: RunState,
): Promise<string> {
  const runsDir = getProjectRunsDir(projectRoot);
  await fs.mkdir(runsDir, { recursive: true });

  const validated = RunStateSchema.parse({
    ...state,
    updatedAt: new Date().toISOString(),
  });

  const filePath = getRunStatePath(projectRoot, validated.runId);
  await fs.writeFile(filePath, JSON.stringify(validated, null, 2) + "\n", "utf8");
  return filePath;
}

export async function loadRunState(
  projectRoot: string,
  runId: string,
): Promise<RunState> {
  const filePath = getRunStatePath(projectRoot, runId);
  if (!(await pathExists(filePath))) {
    throw new Error(`Run state not found for run ID "${runId}" (${filePath}).`);
  }
  const raw = await fs.readFile(filePath, "utf8");
  return RunStateSchema.parse(JSON.parse(raw));
}

export async function listRunStates(projectRoot: string): Promise<RunState[]> {
  const runsDir = getProjectRunsDir(projectRoot);
  if (!(await pathExists(runsDir))) {
    return [];
  }

  const entries = await fs.readdir(runsDir, { withFileTypes: true });
  const runs: RunState[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = await fs.readFile(path.join(runsDir, entry.name), "utf8");
    runs.push(RunStateSchema.parse(JSON.parse(raw)));
  }

  runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return runs;
}

export function syncRunStateSteps(
  state: RunState,
  orderedSteps: PlanStep[],
): RunState {
  const existingById = new Map<string, StepRunRecord>(
    state.steps.map((record) => [record.stepId, record]),
  );

  const nextSteps: StepRunRecord[] = orderedSteps.map((step) => {
    const existing = existingById.get(step.id);
    if (existing) {
      return existing;
    }
    return {
      stepId: step.id,
      status: "pending",
      attempts: 0,
      humanNotes: [],
    };
  });

  const firstPendingIndex = nextSteps.findIndex(
    (record) => record.status !== "completed",
  );

  return {
    ...state,
    steps: nextSteps,
    currentStepIndex:
      firstPendingIndex === -1 ? nextSteps.length : firstPendingIndex,
  };
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/execution/run-store.test.ts`
Expected: PASS (2/2 tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/execution/run-store.ts tests/execution/run-store.test.ts
git commit -m "feat: add durable run state persistence and step sync"
```

---

### Task 5: Extend Agents (`planner.ts`, `implementer.ts`, `reviewer.ts`)

**Files:**
- Modify: `src/agents/planner.ts:1-62`
- Modify: `src/agents/implementer.ts:1-104`
- Modify: `src/agents/reviewer.ts:1-61`
- Test: `tests/agents/step-agents.test.ts`

**Interfaces:**
- Consumes: `ClarificationRound`, `ClarificationRoundSchema`, `PlanDecision`, `PlanStep`, `TaskPlan`, `TaskPlanSchema` (`src/schemas/plan.js`); `ImplementationResult`, `ImplementationResultSchema` (`src/schemas/implementation.js`); `CodeReview`, `CodeReviewSchema` (`src/schemas/review.js`); `ModelProvider`, `ReasoningEffort` (`src/providers/provider.js`); `RepositoryContext` (`src/repository/context.js`); `VerificationSummary` (`src/repository/verify.js`); `LoadedSkill`, `SkillSummary`, `formatActiveSkills` (`src/skills/loader.js`).
- Produces:
  - `src/agents/planner.ts`: `CreatePlanOptions`, `createClarificationQuestions`, updated `createPlan`
  - `src/agents/implementer.ts`: `CompletedStepSummary`, `StepImplementContext`, updated `ImplementOptions` (`stepContext?`, `finalFixupMode?`), updated `createImplementation`
  - `src/agents/reviewer.ts`: `reviewImplementation` (unchanged behavior), `reviewStep`, `reviewBranch`

- [ ] **Step 1: Write the failing test `tests/agents/step-agents.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";

import {
  createClarificationQuestions,
  createPlan,
} from "../../src/agents/planner.js";
import { createImplementation } from "../../src/agents/implementer.js";
import { reviewBranch, reviewStep } from "../../src/agents/reviewer.js";
import type {
  ModelProvider,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";
import type { RepositoryContext } from "../../src/repository/context.js";
import type { VerificationSummary } from "../../src/repository/verify.js";
import type { PlanStep, TaskPlan } from "../../src/schemas/plan.js";

const mockRepo: RepositoryContext = {
  root: "/tmp/repo",
  files: ["src/index.ts"],
  content: "===== FILE: src/index.ts =====\nexport const a = 1;\n",
  truncated: false,
};

const mockVerify: VerificationSummary = {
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

test("createClarificationQuestions and createPlan include decisions and specContent", async () => {
  const prompts: Array<{ schemaName: string; userPrompt: string }> = [];

  const provider: ModelProvider = {
    async generateStructured<TSchema extends import("zod").ZodType>(
      req: StructuredGenerationRequest<TSchema>,
    ) {
      prompts.push({ schemaName: req.schemaName, userPrompt: req.userPrompt });
      if (req.schemaName === "clarification_round") {
        return {
          provider: "agy",
          model: "test-model",
          rawText: "{}",
          output: req.schema.parse({
            needsClarification: false,
            rationale: "Clear enough",
            questions: [],
          }),
        };
      }
      return {
        provider: "agy",
        model: "test-model",
        rawText: "{}",
        output: req.schema.parse({
          objective: "Implement feature",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create module",
              expectedFiles: ["src/mod.ts"],
              acceptanceCriteria: ["Exports mod"],
              dependencies: [],
            },
          ],
          validationCommands: ["npm run typecheck"],
        }),
      };
    },
  };

  const clar = await createClarificationQuestions(provider, "Build auth", mockRepo, {
    specContent: "# Auth Spec\nUse cookies",
  });
  assert.equal(clar.needsClarification, false);
  assert.match(prompts[0]?.userPrompt ?? "", /# Auth Spec/);

  const plan = await createPlan(provider, "Build auth", mockRepo, [], {
    decisions: [
      {
        question: "Cookie or Bearer?",
        answer: "HttpOnly Cookie",
        decidedAt: "2026-11-22T08:00:00.000Z",
      },
    ],
    specContent: "# Auth Spec",
  });
  assert.equal(plan.steps[0]?.id, "step-1");
  assert.match(prompts[1]?.userPrompt ?? "", /HttpOnly Cookie/);
  assert.match(prompts[1]?.userPrompt ?? "", /# Auth Spec/);
});

test("createImplementation supports step-scoped context, reviewStep, and reviewBranch", async () => {
  const capturedPrompts: string[] = [];
  const step: PlanStep = {
    id: "step-2",
    description: "Add endpoint",
    expectedFiles: ["src/api.ts"],
    acceptanceCriteria: ["Returns 200"],
    dependencies: ["step-1"],
  };
  const plan: TaskPlan = {
    objective: "Build API",
    assumptions: [],
    risks: [],
    selectedSkills: [],
    steps: [step],
    validationCommands: ["npm test"],
  };

  const provider: ModelProvider = {
    async generateStructured<TSchema extends import("zod").ZodType>(
      req: StructuredGenerationRequest<TSchema>,
    ) {
      capturedPrompts.push(req.userPrompt);
      if (req.schemaName === "implementation_result") {
        return {
          provider: "agy",
          model: "test-model",
          rawText: "{}",
          output: req.schema.parse({
            summary: "Added api",
            changes: [{ operation: "create", path: "src/api.ts", content: "export const ok = true;\n" }],
            validationCommands: ["npm test"],
            concerns: [],
          }),
        };
      }
      return {
        provider: "agy",
        model: "test-model",
        rawText: "{}",
        output: req.schema.parse({
          decision: "approve",
          summary: "Approved",
          findings: [],
          requirementCoverage: [
            { requirement: "Returns 200", satisfied: true, explanation: "Covered" },
          ],
        }),
      };
    },
  };

  const impl = await createImplementation(provider, "Build API", plan, mockRepo, {
    stepContext: {
      activeStep: step,
      completedSteps: [{ stepId: "step-1", commitHash: "abc1234", reviewSummary: "Schema ok" }],
      decisions: [{ question: "REST or RPC?", answer: "REST", decidedAt: "2026-11-22T08:00:00.000Z" }],
      humanNotes: ["Return JSON error body"],
    },
  });

  assert.match(capturedPrompts[0] ?? "", /ACTIVE STEP[\s\S]*step-2/);
  assert.match(capturedPrompts[0] ?? "", /Return JSON error body/);
  assert.match(capturedPrompts[0] ?? "", /abc1234/);

  const stepReview = await reviewStep(provider, {
    objective: "Build API",
    decisions: [{ question: "REST or RPC?", answer: "REST", decidedAt: "2026-11-22T08:00:00.000Z" }],
    step,
    implementation: impl,
    gitDiff: "+export const ok = true;",
    verifySummary: mockVerify,
  });
  assert.equal(stepReview.decision, "approve");
  assert.match(capturedPrompts[1] ?? "", /ACTIVE STEP[\s\S]*Returns 200/);

  const branchReview = await reviewBranch(provider, {
    objective: "Build API",
    decisions: [],
    completedSteps: [{ stepId: "step-1", commitHash: "abc1234", reviewSummary: "Schema ok" }],
    branchDiff: "+full branch diff",
    verifySummary: mockVerify,
  });
  assert.equal(branchReview.decision, "approve");
  assert.match(capturedPrompts[2] ?? "", /FULL BRANCH DIFF/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/agents/step-agents.test.ts`
Expected: FAIL because `createClarificationQuestions`, `reviewStep`, and `reviewBranch` do not exist yet.

- [ ] **Step 3: Update `src/agents/planner.ts`, `src/agents/implementer.ts`, and `src/agents/reviewer.ts`**

`src/agents/planner.ts`:
```ts
import {
  ClarificationRoundSchema,
  TaskPlanSchema,
  type ClarificationRound,
  type PlanDecision,
  type TaskPlan,
} from "../schemas/plan.js";

import type { ModelProvider } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import type { SkillSummary } from "../skills/loader.js";

export interface CreatePlanOptions {
  decisions?: PlanDecision[];
  specContent?: string;
}

export async function createClarificationQuestions(
  provider: ModelProvider,
  task: string,
  repository: RepositoryContext,
  options: { priorDecisions?: PlanDecision[]; specContent?: string } = {},
): Promise<ClarificationRound> {
  const priorSection = formatDecisions(options.priorDecisions ?? []);
  const specSection = options.specContent
    ? `SOURCE SPECIFICATION:\n${options.specContent}\n\n`
    : "";

  const result = await provider.generateStructured({
    schemaName: "clarification_round",
    schema: ClarificationRoundSchema,
    systemPrompt: `
You are a senior software architect conducting a brief pre-implementation clarification pass.

Rules:
- Only ask questions whose answers materially affect architecture, interfaces, file boundaries, or acceptance criteria.
- Do not ask trivial questions or questions already answered by the task, spec, prior decisions, or repository code.
- If the task/spec is already clear enough to plan cleanly, set needsClarification to false and return an empty questions array.
- Return at most 4 concise, high-impact questions. Include concrete options and a recommendedOption whenever helpful.
`.trim(),
    userPrompt: `
TASK / GOAL:
${task}

${specSection}PRIOR HUMAN DECISIONS:
${priorSection}

REPOSITORY ROOT:
${repository.root}

AVAILABLE REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

export async function createPlan(
  provider: ModelProvider,
  task: string,
  repository: RepositoryContext,
  availableSkills: SkillSummary[] = [],
  options: CreatePlanOptions = {},
): Promise<TaskPlan> {
  const skillsCatalog =
    availableSkills.length === 0
      ? "None"
      : availableSkills
          .map((skill) => `- ${skill.name}: ${skill.description}`)
          .join("\n");

  const decisionsSection = formatDecisions(options.decisions ?? []);
  const specSection = options.specContent
    ? `\nSOURCE SPECIFICATION:\n${options.specContent}\n`
    : "";

  const result = await provider.generateStructured({
    schemaName: "task_plan",
    schema: TaskPlanSchema,

    systemPrompt: `
You are the planning agent in a coding workflow.

Your responsibility is to analyze the task, human decisions, and repository context and
produce a minimal, step-by-step executable implementation plan.

Rules:
- Do not write implementation code.
- Do not invent files that are not needed.
- Prefer modifying existing patterns over introducing new abstractions.
- Decompose non-trivial work into small, sequentially verifiable steps with explicit dependencies and measurable acceptanceCriteria.
- Respect every entry in HUMAN DECISIONS and SOURCE SPECIFICATION.
- Set requiresApproval: true only on high-risk or irreversible milestone steps when warranted.
- Include validation commands only when they are visible in the repository.
- Select relevant skill names from AVAILABLE SKILLS in selectedSkills (or [] if none apply).
- Explicitly state assumptions and risks.
`.trim(),

    userPrompt: `
TASK:
${task}
${specSection}
HUMAN DECISIONS:
${decisionsSection}

AVAILABLE SKILLS:
${skillsCatalog}

REPOSITORY ROOT:
${repository.root}

CONTEXT TRUNCATED:
${repository.truncated}

AVAILABLE REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

function formatDecisions(decisions: PlanDecision[]): string {
  if (decisions.length === 0) {
    return "None";
  }
  return decisions
    .map((d, idx) => `${idx + 1}. Q: ${d.question}\n   A: ${d.answer}`)
    .join("\n");
}
```

`src/agents/implementer.ts`:
```ts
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

  const result = await provider.generateStructured({
    schemaName: "implementation_result",
    schema: ImplementationResultSchema,
    effort: options.effort,

    systemPrompt: `
You are the implementation agent in a coding workflow.

Produce the smallest correct change that satisfies the approved plan${options.stepContext ? " (scoped strictly to the ACTIVE STEP)" : ""}.

Rules:
- Follow existing repository conventions and any ACTIVE SKILLS provided.
- Only modify files required by the ${options.stepContext ? "ACTIVE STEP" : "task"}.
- For create and update operations, return the COMPLETE final file content.
- Never modify .git files.
- Never include generated dependency folders.
- Do not claim tests passed because you cannot execute commands.
- If a blocking ambiguity makes safe implementation impossible without a human decision, leave changes empty and return blocker: { reason, question }. Do not invent blockers for clear tasks.
- If PREVIOUS ATTEMPT FEEDBACK is provided, fix every reported verification error and review finding.
- On retry attempts (when PREVIOUS ATTEMPT FEEDBACK is provided), REPOSITORY CONTEXT reflects the current worktree state; return complete content for files you create or update, and emit explicit "delete" operations for any unwanted files from previous attempts.
- Put any uncertainty in concerns.
`.trim(),

    userPrompt: `
ORIGINAL TASK:
${task}

${scopeSection}APPROVED PLAN:
${JSON.stringify(plan, null, 2)}

ACTIVE SKILLS:
${formatActiveSkills(activeSkills)}

${repairSection}REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

function formatStepContext(stepCtx: StepImplementContext): string {
  const lines: string[] = [
    "ACTIVE STEP (implement ONLY this step now):",
    JSON.stringify(stepCtx.activeStep, null, 2),
    "",
  ];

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
      ...stepCtx.humanNotes.map((n, idx) => `${idx + 1}. ${n}`),
      "",
    );
  }

  lines.push("");
  return lines.join("\n");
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
```

`src/agents/reviewer.ts`:
```ts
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

Review the implementation against the requirements, deterministic verification results, and any ACTIVE SKILLS.

Rules:
- Do not approve merely because the implementer says it is correct.
- Check requirement coverage, correctness, regressions, security,
  maintainability and consistency with repository conventions.
- Request changes for any high-severity issue or failed verification.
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
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/agents/step-agents.test.ts`
Expected: PASS (2/2 tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/agents/planner.ts src/agents/implementer.ts src/agents/reviewer.ts tests/agents/step-agents.test.ts
git commit -m "feat: add clarification, step-scoped implementation, and step/branch review agent prompts"
```

---

### Task 6: Interactive Planning Interview & Markdown Spec Compiler

**Files:**
- Create: `src/planning/interview.ts`
- Create: `src/planning/spec-compiler.ts`
- Test: `tests/planning/interview.test.ts`

**Interfaces:**
- Consumes: `createClarificationQuestions`, `createPlan` (`src/agents/planner.js`); `createPlanArtifact`, `orderPlanSteps`, `savePlanArtifact`, `approvePlanArtifact` (`src/planning/plan-store.js`); `ModelProvider` (`src/providers/provider.js`); `collectRepositoryContext` (`src/repository/context.js`); `loadSkillIndex` (`src/skills/loader.js`); `PlanArtifact`, `PlanDecision` (`src/schemas/plan.js`).
- Produces:
  - `src/planning/interview.ts`: `PromptIO`, `createTerminalPromptIO`, `InteractivePlanResult`, `runInteractivePlan`
  - `src/planning/spec-compiler.ts`: `compileSpecFileToPlan`

- [ ] **Step 1: Write the failing test `tests/planning/interview.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  runInteractivePlan,
  type PromptIO,
} from "../../src/planning/interview.js";
import { compileSpecFileToPlan } from "../../src/planning/spec-compiler.js";
import type {
  ModelProvider,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";

function makeMockIO(
  answers: string[],
  choices: string[],
  isInteractive = true,
): { io: PromptIO; lines: string[] } {
  const lines: string[] = [];
  let ansIdx = 0;
  let choiceIdx = 0;

  return {
    lines,
    io: {
      isInteractive,
      writeLine(text: string) {
        lines.push(text);
      },
      async askText() {
        return answers[ansIdx++] ?? "";
      },
      async askChoice<T extends string>(_prompt: string, available: readonly T[], def?: T): Promise<T> {
        const picked = choices[choiceIdx++];
        if (picked && (available as readonly string[]).includes(picked)) {
          return picked as T;
        }
        return def ?? available[0]!;
      },
    },
  };
}

function makePlannerProvider(maxClarifyTrueRounds: number): {
  provider: ModelProvider;
  getClarifyCalls: () => number;
} {
  let clarifyCalls = 0;
  const provider: ModelProvider = {
    async generateStructured<TSchema extends import("zod").ZodType>(
      req: StructuredGenerationRequest<TSchema>,
    ) {
      if (req.schemaName === "clarification_round") {
        clarifyCalls += 1;
        const needs = clarifyCalls <= maxClarifyTrueRounds;
        return {
          provider: "agy",
          model: "mock-planner",
          rawText: "{}",
          output: req.schema.parse({
            needsClarification: needs,
            rationale: needs ? "Need user choice" : "All clear",
            questions: needs
              ? [
                  {
                    id: `q${clarifyCalls}`,
                    question: `Decision round ${clarifyCalls}?`,
                    options: ["Option A", "Option B"],
                    recommendedOption: "Option A",
                  },
                ]
              : [],
          }),
        };
      }

      return {
        provider: "agy",
        model: "mock-planner",
        rawText: "{}",
        output: req.schema.parse({
          objective: "Build feature",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Implement core",
              expectedFiles: ["src/core.ts"],
              acceptanceCriteria: ["Compiles"],
              dependencies: [],
            },
          ],
          validationCommands: ["npm run typecheck"],
        }),
      };
    },
  };

  return { provider, getClarifyCalls: () => clarifyCalls };
}

test("runInteractivePlan rejects non-TTY environments clearly", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-int-nontty-"));
  const { io } = makeMockIO([], [], false);
  const { provider } = makePlannerProvider(0);

  try {
    await assert.rejects(
      () =>
        runInteractivePlan({
          projectRoot: tempRoot,
          goal: "Build feature",
          plannerProvider: provider,
          maxContextCharacters: 50_000,
          io,
        }),
      /Interactive planning requires a TTY terminal/,
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runInteractivePlan caps clarification at 2 rounds, records decisions, and approves plan", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-int-ok-"));
  await fs.writeFile(path.join(tempRoot, "index.ts"), "export const x = 1;\n", "utf8");

  const { io } = makeMockIO(["Option B", ""], ["approve"]);
  const { provider, getClarifyCalls } = makePlannerProvider(5);

  try {
    const res = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io,
    });

    assert.equal(getClarifyCalls(), 2);
    assert.equal(res.action, "approved");
    assert.equal(res.plan?.status, "approved");
    assert.equal(res.plan?.decisions.length, 2);
    assert.equal(res.plan?.decisions[0]?.answer, "Option B");
    // Empty answer uses recommendedOption
    assert.equal(res.plan?.decisions[1]?.answer, "Option A");
    assert.ok(res.planPath);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runInteractivePlan handles edit (draft) and abort choices", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-int-draft-"));
  const { provider } = makePlannerProvider(0);

  try {
    const draftIO = makeMockIO([], ["edit"]);
    const draftRes = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Draft plan",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io: draftIO.io,
    });
    assert.equal(draftRes.action, "draft");
    assert.equal(draftRes.plan?.status, "draft");
    assert.ok(draftRes.planPath);
    await fs.access(draftRes.planPath);

    const abortIO = makeMockIO([], ["abort"]);
    const abortRes = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Aborted plan",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io: abortIO.io,
    });
    assert.equal(abortRes.action, "aborted");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("compileSpecFileToPlan reads spec markdown and caps clarification at 1 round", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-spec-"));
  const specPath = path.join(tempRoot, "spec.md");
  await fs.writeFile(specPath, "# Spec\nBuild module X.\n", "utf8");

  const { io } = makeMockIO(["Use Option A"], ["approve"]);
  const { provider, getClarifyCalls } = makePlannerProvider(3);

  try {
    const res = await compileSpecFileToPlan({
      projectRoot: tempRoot,
      specPath,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io,
    });

    assert.equal(getClarifyCalls(), 1);
    assert.equal(res.action, "approved");
    assert.equal(res.plan?.sourceSpecPath, specPath);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/planning/interview.test.ts`
Expected: FAIL with module not found (`../../src/planning/interview.js`).

- [ ] **Step 3: Create `src/planning/interview.ts` and `src/planning/spec-compiler.ts`**

`src/planning/interview.ts`:
```ts
import fs from "node:fs/promises";
import readline from "node:readline/promises";

import {
  createClarificationQuestions,
  createPlan,
} from "../agents/planner.js";
import type { ModelProvider } from "../providers/provider.js";
import { collectRepositoryContext } from "../repository/context.js";
import type { PlanArtifact, PlanDecision } from "../schemas/plan.js";
import { loadSkillIndex } from "../skills/loader.js";
import {
  approvePlanArtifact,
  createPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "./plan-store.js";

export interface PromptIO {
  isInteractive: boolean;
  writeLine(text: string): void;
  askText(prompt: string): Promise<string>;
  askChoice<T extends string>(
    prompt: string,
    choices: readonly T[],
    defaultChoice?: T,
  ): Promise<T>;
  close?(): void;
}

export function createTerminalPromptIO(): PromptIO {
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = isInteractive
    ? readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      })
    : undefined;

  return {
    isInteractive,
    writeLine(text: string) {
      console.log(text);
    },
    async askText(prompt: string): Promise<string> {
      if (!rl) {
        throw new Error("Terminal is not interactive.");
      }
      return (await rl.question(`${prompt} `)).trim();
    },
    async askChoice<T extends string>(
      prompt: string,
      choices: readonly T[],
      defaultChoice?: T,
    ): Promise<T> {
      if (!rl) {
        throw new Error("Terminal is not interactive.");
      }
      const label = choices
        .map((c) => (c === defaultChoice ? `[${c}]` : c))
        .join("/");
      while (true) {
        const raw = (await rl.question(`${prompt} (${label}): `))
          .trim()
          .toLowerCase();
        if (!raw && defaultChoice) {
          return defaultChoice;
        }
        const match = choices.find((c) => c.toLowerCase() === raw);
        if (match) {
          return match;
        }
        console.log(`Please enter one of: ${choices.join(", ")}`);
      }
    },
    close() {
      rl?.close();
    },
  };
}

export interface InteractivePlanResult {
  action: "approved" | "draft" | "aborted";
  planPath?: string;
  plan?: PlanArtifact;
}

export async function runInteractivePlan(input: {
  projectRoot: string;
  goal: string;
  specContent?: string;
  sourceSpecPath?: string;
  maxClarificationRounds?: number;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  if (!input.io.isInteractive) {
    throw new Error(
      "Interactive planning requires a TTY terminal. Use `code-orchestrator run --plan <approved-plan.json>` for non-interactive runs.",
    );
  }

  const maxRounds = input.maxClarificationRounds ?? 2;
  const [repoContext, skillIndex] = await Promise.all([
    collectRepositoryContext(input.projectRoot, input.maxContextCharacters),
    loadSkillIndex(input.projectRoot),
  ]);

  const decisions: PlanDecision[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    input.io.writeLine(`\nChecking requirements clarity (round ${round}/${maxRounds})...`);
    const clarification = await createClarificationQuestions(
      input.plannerProvider,
      input.goal,
      repoContext,
      {
        priorDecisions: decisions,
        specContent: input.specContent,
      },
    );

    if (!clarification.needsClarification || clarification.questions.length === 0) {
      break;
    }

    input.io.writeLine(`\nClarification needed: ${clarification.rationale}`);
    for (const q of clarification.questions) {
      input.io.writeLine(`\n- ${q.question}`);
      if (q.options && q.options.length > 0) {
        q.options.forEach((opt, idx) => {
          const rec = opt === q.recommendedOption ? " (Recommended)" : "";
          input.io.writeLine(`  ${idx + 1}. ${opt}${rec}`);
        });
      }

      const defaultHint = q.recommendedOption
        ? `Answer [Enter for "${q.recommendedOption}"]:`
        : "Answer:";
      const rawAnswer = await input.io.askText(defaultHint);
      const chosenOption = resolveOptionOrText(
        rawAnswer,
        q.options,
        q.recommendedOption,
      );

      decisions.push({
        question: q.question,
        answer: chosenOption,
        decidedAt: new Date().toISOString(),
      });
    }
  }

  input.io.writeLine("\nGenerating draft execution plan...");
  const taskPlan = await createPlan(
    input.plannerProvider,
    input.goal,
    repoContext,
    skillIndex,
    {
      decisions,
      specContent: input.specContent,
    },
  );

  // Validate dependency graph before saving draft
  const orderedSteps = orderPlanSteps(taskPlan.steps);
  const draftArtifact = createPlanArtifact({
    taskPlan: { ...taskPlan, steps: orderedSteps },
    sourceTask: input.goal,
    sourceSpecPath: input.sourceSpecPath,
    decisions,
    status: "draft",
  });

  const planPath = await savePlanArtifact(input.projectRoot, draftArtifact);

  input.io.writeLine(`\nDraft plan saved: ${planPath}`);
  input.io.writeLine(`Objective: ${draftArtifact.objective}`);
  input.io.writeLine("Steps:");
  draftArtifact.steps.forEach((step, idx) => {
    const approvalTag = step.requiresApproval ? " [requiresApproval]" : "";
    input.io.writeLine(
      `  ${idx + 1}. [${step.id}] ${step.description}${approvalTag}`,
    );
  });

  const choice = await input.io.askChoice(
    "\nPlan decision",
    ["approve", "edit", "abort"] as const,
    "approve",
  );

  if (choice === "approve") {
    const approved = await approvePlanArtifact(planPath);
    input.io.writeLine(`Plan approved: ${planPath}`);
    return { action: "approved", planPath, plan: approved };
  }

  if (choice === "edit") {
    input.io.writeLine(
      `Left plan as draft for manual editing. Run \`code-orchestrator run --plan "${planPath}"\` when ready.`,
    );
    return { action: "draft", planPath, plan: draftArtifact };
  }

  await fs.rm(planPath, { force: true });
  input.io.writeLine("Plan aborted and draft deleted.");
  return { action: "aborted" };
}

function resolveOptionOrText(
  rawAnswer: string,
  options?: string[],
  recommendedOption?: string,
): string {
  const trimmed = rawAnswer.trim();
  if (!trimmed) {
    return recommendedOption ?? "No preference / use default";
  }

  if (options && options.length > 0 && /^\d+$/.test(trimmed)) {
    const index = Number.parseInt(trimmed, 10) - 1;
    if (index >= 0 && index < options.length) {
      return options[index]!;
    }
  }

  return trimmed;
}
```

`src/planning/spec-compiler.ts`:
```ts
import fs from "node:fs/promises";
import path from "node:path";

import type { ModelProvider } from "../providers/provider.js";
import {
  runInteractivePlan,
  type InteractivePlanResult,
  type PromptIO,
} from "./interview.js";

export async function compileSpecFileToPlan(input: {
  projectRoot: string;
  specPath: string;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  const resolvedSpecPath = path.resolve(input.projectRoot, input.specPath);
  const specContent = (await fs.readFile(resolvedSpecPath, "utf8")).trim();

  if (!specContent) {
    throw new Error(`Specification file is empty: ${input.specPath}`);
  }

  return runInteractivePlan({
    projectRoot: input.projectRoot,
    goal: `Implement the specification in ${input.specPath}`,
    specContent,
    sourceSpecPath: input.specPath,
    maxClarificationRounds: 1,
    plannerProvider: input.plannerProvider,
    maxContextCharacters: input.maxContextCharacters,
    io: input.io,
  });
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/planning/interview.test.ts`
Expected: PASS (4/4 tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/planning/interview.ts src/planning/spec-compiler.ts tests/planning/interview.test.ts
git commit -m "feat: add interactive planning interview and markdown spec compiler"
```

---

### Task 7: Headless Step-by-Step Executor & Deterministic Resume

**Files:**
- Create: `src/execution/step-executor.ts`
- Test: `tests/execution/step-executor.test.ts`

**Interfaces:**
- Consumes: `OrchestratorConfig` (`src/config.js`); `ModelProvider` (`src/providers/provider.js`); `createImplementation`, `type CompletedStepSummary`, `type RepairContext` (`src/agents/implementer.js`); `reviewBranch`, `reviewStep` (`src/agents/reviewer.js`); `applyChanges` (`src/repository/changes.js`); `collectRepositoryContext` (`src/repository/context.js`); `runVerificationCommands`, `type VerificationSummary` (`src/repository/verify.js`); `commitWorktreeChanges`, `createWorktree`, `getBranchDiff`, `getCurrentBranch`, `getHeadCommit`, `getWorktreeDiff`, `resetWorktreeUncommitted` (`src/repository/worktree.js`); `loadPlanArtifact`, `orderPlanSteps`, `savePlanArtifact` (`src/planning/plan-store.js`); `createInitialRunState`, `loadRunState`, `saveRunState`, `syncRunStateSteps` (`src/execution/run-store.js`); `loadSelectedSkills`, `loadSkillIndex` (`src/skills/loader.js`); `type ImplementationResult` (`src/schemas/implementation.js`); `type PlanArtifact`, `type PlanStep` (`src/schemas/plan.js`); `type CodeReview` (`src/schemas/review.js`); `type RunState`, `type StepRunRecord` (`src/schemas/run-state.js`).
- Produces:
  - `RECURSION_DEPTH_ENV`, `MAX_RECURSION_DEPTH`, `assertRecursionDepthAllowed`
  - `StepExecutorProviders`, `StepExecutionResult`
  - `executePlanRun(input)` and `resumePlanRun(input)`

- [ ] **Step 1: Write the failing test `tests/execution/step-executor.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { OrchestratorConfig } from "../../src/config.js";
import {
  executePlanRun,
  resumePlanRun,
} from "../../src/execution/step-executor.js";
import { loadRunState } from "../../src/execution/run-store.js";
import {
  createPlanArtifact,
  loadPlanArtifact,
  savePlanArtifact,
} from "../../src/planning/plan-store.js";
import type {
  ModelProvider,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";
import type { ImplementationResult } from "../../src/schemas/implementation.js";
import type { CodeReview } from "../../src/schemas/review.js";

const execFileAsync = promisify(execFile);

async function initTempGitProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-exec-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await fs.writeFile(path.join(dir, ".gitignore"), ".worktrees/\n.code-orchestrator/runs/\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "# Demo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

function makeConfig(
  repoRoot: string,
  verifyCommands: string[] = ["node -e \"process.exit(0)\""],
  maxRetries = 2,
): OrchestratorConfig {
  return {
    roles: {
      planner: { provider: "agy", model: "mock", effort: "high" },
      implementer: { provider: "agy", model: "mock", effort: "medium", retryEffort: "high" },
      reviewer: { provider: "agy", model: "mock", effort: "medium" },
    },
    verifyCommands,
    maxRetries,
    maxContextCharacters: 100_000,
    repositoryPath: repoRoot,
  };
}

function mockProvider(fn: (schemaName: string, userPrompt: string) => unknown): ModelProvider {
  return {
    async generateStructured<TSchema extends import("zod").ZodType>(
      req: StructuredGenerationRequest<TSchema>,
    ) {
      return {
        provider: "agy",
        model: "mock",
        rawText: "{}",
        output: req.schema.parse(fn(req.schemaName, req.userPrompt)),
      };
    },
  };
}

test("executePlanRun commits each step sequentially and completes after final branch review", async () => {
  const repoDir = await initTempGitProject();
  try {
    const plan = createPlanArtifact({
      id: "multi-step",
      status: "approved",
      sourceTask: "Two step build",
      taskPlan: {
        objective: "Two step build",
        assumptions: [],
        risks: [],
        selectedSkills: [],
        steps: [
          {
            id: "step-1",
            description: "Create file a",
            expectedFiles: ["a.ts"],
            acceptanceCriteria: ["a.ts exists"],
            dependencies: [],
          },
          {
            id: "step-2",
            description: "Create file b",
            expectedFiles: ["b.ts"],
            acceptanceCriteria: ["b.ts exists"],
            dependencies: ["step-1"],
          },
        ],
        validationCommands: [],
      },
    });
    const planPath = await savePlanArtifact(repoDir, plan);

    const implCalls: string[] = [];
    const reviewPrompts: string[] = [];

    const implementer = mockProvider((_name, prompt) => {
      implCalls.push(prompt);
      if (prompt.includes("step-1")) {
        return {
          summary: "Created a.ts",
          changes: [{ operation: "create", path: "a.ts", content: "export const a = 1;\n" }],
          validationCommands: [],
          concerns: [],
        } satisfies ImplementationResult;
      }
      return {
        summary: "Created b.ts",
        changes: [{ operation: "create", path: "b.ts", content: "export const b = 2;\n" }],
        validationCommands: [],
        concerns: [],
      } satisfies ImplementationResult;
    });

    const reviewer = mockProvider((_name, prompt) => {
      reviewPrompts.push(prompt);
      return {
        decision: "approve",
        summary: "Looks good",
        findings: [],
        requirementCoverage: [{ requirement: "ok", satisfied: true, explanation: "ok" }],
      } satisfies CodeReview;
    });

    const res = await executePlanRun({
      config: makeConfig(repoDir),
      planPath,
      providers: { planner: implementer, implementer, reviewer },
      runId: "run-happy",
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.runState.status, "completed");
    assert.equal(res.runState.steps.length, 2);
    assert.ok(res.runState.steps[0]?.commitHash);
    assert.ok(res.runState.steps[1]?.commitHash);
    assert.equal(reviewPrompts.length, 3); // 2 step reviews + 1 final branch review
    assert.match(reviewPrompts[2] ?? "", /FULL BRANCH DIFF/);

    // Main repo remains clean and untouched
    await assert.rejects(() => fs.access(path.join(repoDir, "a.ts")));
    const logRes = await execFileAsync("git", ["log", "--oneline", res.runState.branch], { cwd: repoDir });
    assert.match(logRes.stdout, /step-1/);
    assert.match(logRes.stdout, /step-2/);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("executePlanRun pauses on blocker without applying changes and resume --note persists decision", async () => {
  const repoDir = await initTempGitProject();
  try {
    const plan = createPlanArtifact({
      id: "blocker-plan",
      status: "approved",
      sourceTask: "Configurable module",
      taskPlan: {
        objective: "Configurable module",
        assumptions: [],
        risks: [],
        selectedSkills: [],
        steps: [
          {
            id: "step-1",
            description: "Write config",
            expectedFiles: ["cfg.ts"],
            acceptanceCriteria: ["cfg.ts exists"],
            dependencies: [],
          },
        ],
        validationCommands: [],
      },
    });
    const planPath = await savePlanArtifact(repoDir, plan);

    const implementer = mockProvider((_name, prompt) => {
      if (!prompt.includes("Use JSON format")) {
        return {
          summary: "Need format decision",
          changes: [{ operation: "create", path: "should-not-write.ts", content: "bad" }],
          validationCommands: [],
          concerns: [],
          blocker: {
            reason: "Format unspecified",
            question: "Should config use JSON or TOML?",
          },
        } satisfies ImplementationResult;
      }
      return {
        summary: "Created JSON config",
        changes: [{ operation: "create", path: "cfg.ts", content: "export const fmt = 'json';\n" }],
        validationCommands: [],
        concerns: [],
      } satisfies ImplementationResult;
    });

    const reviewer = mockProvider(() => ({
      decision: "approve",
      summary: "Approved",
      findings: [],
      requirementCoverage: [],
    }));

    const paused = await executePlanRun({
      config: makeConfig(repoDir),
      planPath,
      providers: { planner: implementer, implementer, reviewer },
      runId: "run-blocker",
    });

    assert.equal(paused.exitCode, 3);
    assert.equal(paused.runState.status, "paused_on_blocker");
    assert.equal(paused.runState.steps[0]?.blockerQuestion, "Should config use JSON or TOML?");
    // Blocked implementation changes must NOT be applied
    await assert.rejects(() => fs.access(path.join(paused.runState.worktreePath, "should-not-write.ts")));

    const resumed = await resumePlanRun({
      config: makeConfig(repoDir),
      runId: "run-blocker",
      providers: { planner: implementer, implementer, reviewer },
      note: "Use JSON format",
    });

    assert.equal(resumed.exitCode, 0);
    assert.equal(resumed.runState.status, "completed");

    const updatedPlan = await loadPlanArtifact(planPath);
    assert.equal(updatedPlan.decisions.length, 1);
    assert.equal(updatedPlan.decisions[0]?.question, "Should config use JSON or TOML?");
    assert.equal(updatedPlan.decisions[0]?.answer, "Use JSON format");
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("executePlanRun pauses on requiresApproval, failure preserves prior commit, and --clean-step + final fixup work", async () => {
  const repoDir = await initTempGitProject();
  try {
    const plan = createPlanArtifact({
      id: "approval-and-fixup",
      status: "approved",
      sourceTask: "Two step approval",
      taskPlan: {
        objective: "Two step approval",
        assumptions: [],
        risks: [],
        selectedSkills: [],
        steps: [
          {
            id: "step-1",
            description: "Foundation",
            expectedFiles: ["s1.ts"],
            acceptanceCriteria: ["s1 ready"],
            dependencies: [],
            requiresApproval: true,
          },
          {
            id: "step-2",
            description: "Consumer",
            expectedFiles: ["s2.ts"],
            acceptanceCriteria: ["s2 ready"],
            dependencies: ["step-1"],
          },
        ],
        validationCommands: [],
      },
    });
    const planPath = await savePlanArtifact(repoDir, plan);

    let failStep2 = true;
    let finalReviewCount = 0;

    const implementer = mockProvider((_name, prompt) => {
      if (prompt.includes("FINAL BRANCH REVIEW FIXUP")) {
        return {
          summary: "Fixed final review note",
          changes: [{ operation: "update", path: "s2.ts", content: "export const s2 = 'fixed';\n" }],
          validationCommands: [],
          concerns: [],
        } satisfies ImplementationResult;
      }
      if (prompt.includes("step-1")) {
        return {
          summary: "Added s1",
          changes: [{ operation: "create", path: "s1.ts", content: "export const s1 = 1;\n" }],
          validationCommands: [],
          concerns: [],
        } satisfies ImplementationResult;
      }
      return {
        summary: "Added s2",
        changes: [
          {
            operation: "create",
            path: "s2.ts",
            content: failStep2 ? "BROKEN" : "export const s2 = 'ok';\n",
          },
        ],
        validationCommands: [],
        concerns: [],
      } satisfies ImplementationResult;
    });

    const reviewer = mockProvider((_name, prompt) => {
      if (prompt.includes("ACTIVE STEP UNDER REVIEW") && prompt.includes("step-2") && failStep2) {
        return {
          decision: "request_changes",
          summary: "s2 broken",
          findings: [{ severity: "high", file: "s2.ts", message: "Broken content" }],
          requirementCoverage: [],
        } satisfies CodeReview;
      }
      if (prompt.includes("FULL BRANCH DIFF")) {
        finalReviewCount += 1;
        if (finalReviewCount === 1) {
          return {
            decision: "request_changes",
            summary: "Final tweak needed",
            findings: [{ severity: "medium", file: "s2.ts", message: "Rename value" }],
            requirementCoverage: [],
          } satisfies CodeReview;
        }
      }
      return {
        decision: "approve",
        summary: "Approved",
        findings: [],
        requirementCoverage: [],
      } satisfies CodeReview;
    });

    const step1Pause = await executePlanRun({
      config: makeConfig(repoDir, ["node -e \"process.exit(0)\""], 1),
      planPath,
      providers: { planner: implementer, implementer, reviewer },
      runId: "run-gate",
    });
    assert.equal(step1Pause.exitCode, 3);
    assert.equal(step1Pause.runState.status, "paused_for_approval");
    assert.ok(step1Pause.runState.steps[0]?.commitHash);

    await assert.rejects(
      () =>
        resumePlanRun({
          config: makeConfig(repoDir),
          runId: "run-gate",
          providers: { planner: implementer, implementer, reviewer },
          approve: false,
        }),
      /--approve/,
    );

    // Step 2 fails on attempt 1 (maxRetries=1) -> pauses on failure leaving s2.ts uncommitted
    const step2Fail = await resumePlanRun({
      config: makeConfig(repoDir, ["node -e \"process.exit(0)\""], 1),
      runId: "run-gate",
      providers: { planner: implementer, implementer, reviewer },
      approve: true,
    });
    assert.equal(step2Fail.exitCode, 2);
    assert.equal(step2Fail.runState.status, "paused_on_failure");
    const s2OnDisk = await fs.readFile(path.join(step2Fail.runState.worktreePath, "s2.ts"), "utf8");
    assert.equal(s2OnDisk, "BROKEN");

    // Clean step resets uncommitted s2.ts, fixes step 2, then passes final fixup
    failStep2 = false;
    const completed = await resumePlanRun({
      config: makeConfig(repoDir, ["node -e \"process.exit(0)\""], 2),
      runId: "run-gate",
      providers: { planner: implementer, implementer, reviewer },
      cleanStep: true,
    });

    assert.equal(completed.exitCode, 0);
    assert.equal(completed.runState.status, "completed");
    const persisted = await loadRunState(repoDir, "run-gate");
    assert.equal(persisted.status, "completed");
    const finalS2 = await fs.readFile(path.join(completed.runState.worktreePath, "s2.ts"), "utf8");
    assert.equal(finalS2, "export const s2 = 'fixed';\n");
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/execution/step-executor.test.ts`
Expected: FAIL with module not found (`../../src/execution/step-executor.js`).

- [ ] **Step 3: Create `src/execution/step-executor.ts`**

```ts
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
  loadPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "../planning/plan-store.js";
import type { ImplementationResult } from "../schemas/implementation.js";
import type { PlanArtifact, PlanStep } from "../schemas/plan.js";
import type { CodeReview } from "../schemas/review.js";
import type { RunState } from "../schemas/run-state.js";
import { loadSelectedSkills, loadSkillIndex, type LoadedSkill } from "../skills/loader.js";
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
  const currentDepth = rawDepth ? Number.parseInt(rawDepth, 10) : 0;
  if (!Number.isNaN(currentDepth) && currentDepth >= MAX_RECURSION_DEPTH) {
    throw new Error(
      `Refusing nested orchestrator execution (${RECURSION_DEPTH_ENV}=${currentDepth} >= ${MAX_RECURSION_DEPTH}).`,
    );
  }
  return Number.isNaN(currentDepth) ? 0 : currentDepth;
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
  const worktree = await createWorktree(input.config.repositoryPath, input.runId);
  const baseCommit = await getHeadCommit(worktree.worktreePath);

  let runState = createInitialRunState({
    runId: worktree.runId,
    planId: plan.id,
    planPath: input.planPath,
    branch: worktree.branch,
    worktreePath: worktree.worktreePath,
    baseCommit,
    orderedSteps,
    stepApprovalMode: input.stepApprovalMode ?? false,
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

  let plan = await loadPlanArtifact(runState.planPath);
  const orderedSteps = orderPlanSteps(plan.steps);
  runState = syncRunStateSteps(runState, orderedSteps);

  if (input.cleanStep) {
    await resetWorktreeUncommitted(runState.worktreePath);
  }

  const activeIndex = runState.currentStepIndex;
  if (activeIndex < runState.steps.length) {
    const activeRecord = runState.steps[activeIndex]!;
    if (input.note && input.note.trim().length > 0) {
      const trimmedNote = input.note.trim();
      activeRecord.humanNotes = [...activeRecord.humanNotes, trimmedNote];

      if (runState.status === "paused_on_blocker") {
        plan = {
          ...plan,
          decisions: [
            ...plan.decisions,
            {
              question:
                activeRecord.blockerQuestion ?? "Step blocker clarification",
              answer: trimmedNote,
              decidedAt: new Date().toISOString(),
            },
          ],
        };
        await savePlanArtifact(input.config.repositoryPath, plan);
      }
    }

    activeRecord.status = "pending";
    activeRecord.attempts = 0;
    activeRecord.blockerQuestion = undefined;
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
  let runState = input.runState;

  const skillIndex = await loadSkillIndex(runState.worktreePath);
  const activeSkills = await loadSelectedSkills(plan.selectedSkills, skillIndex);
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
      step.verifyCommands && step.verifyCommands.length > 0
        ? step.verifyCommands
        : config.verifyCommands;

    let repairContext: RepairContext | undefined;
    let stepSucceeded = false;

    for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
      stepRecord.attempts = attempt;
      const effort =
        attempt > 1 && config.roles.implementer.retryEffort
          ? config.roles.implementer.retryEffort
          : config.roles.implementer.effort;

      const repoContext = await collectRepositoryContext(
        runState.worktreePath,
        config.maxContextCharacters,
      );

      console.log(
        `\n[Step ${k + 1}/${orderedSteps.length}: ${step.id}] Attempt ${attempt}/${config.maxRetries} (effort=${effort})...`,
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

      await applyChanges(runState.worktreePath, lastImplementation);

      lastVerification = await runVerificationCommands(
        runState.worktreePath,
        stepVerifyCommands,
        { env: verifyEnv },
      );

      const stepDiff = await getWorktreeDiff(runState.worktreePath);

      if (!lastVerification.allPassed) {
        const failed = lastVerification.results.find((r) => !r.passed);
        stepRecord.lastError = `Verification failed on "${failed?.command ?? "unknown"}" (exit ${failed?.exitCode ?? 1})`;
        await saveRunState(config.repositoryPath, runState);
        repairContext = {
          attempt: attempt + 1,
          gitDiff: stepDiff.diff,
          verifySummary: lastVerification,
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
        const shortDesc = step.description.replace(/\s+/g, " ").trim().slice(0, 60);
        const commitRes = await commitWorktreeChanges(
          runState.worktreePath,
          `orchestrator(${runState.runId}/${step.id}): ${shortDesc}`,
        );

        stepRecord.status = "completed";
        stepRecord.commitHash = commitRes.commitHash;
        stepRecord.reviewSummary = lastReview.summary;
        stepRecord.lastError = undefined;
        stepRecord.blockerQuestion = undefined;
        runState.currentStepIndex = k + 1;
        await saveRunState(config.repositoryPath, runState);

        stepSucceeded = true;
        break;
      }

      stepRecord.lastError = `Reviewer requested changes: ${lastReview.summary}`;
      await saveRunState(config.repositoryPath, runState);
      repairContext = {
        attempt: attempt + 1,
        gitDiff: stepDiff.diff,
        verifySummary: lastVerification,
        previousReview: lastReview,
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
  const { config, plan, providers, activeSkills, verifyEnv } = input;
  let runState = input.runState;
  let lastImplementation = input.lastImplementation;
  let lastVerification =
    input.lastVerification ??
    (await runVerificationCommands(runState.worktreePath, config.verifyCommands, {
      env: verifyEnv,
    }));

  const completedSteps = collectCompletedSteps(runState.steps);

  if (lastVerification.allPassed) {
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
          repairContext,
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
        config.verifyCommands,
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

function collectCompletedSteps(records: RunState["steps"]): CompletedStepSummary[] {
  return records
    .filter((r) => r.status === "completed")
    .map((r) => ({
      stepId: r.stepId,
      commitHash: r.commitHash,
      reviewSummary: r.reviewSummary,
    }));
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/execution/step-executor.test.ts`
Expected: PASS (3/3 integration tests) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/execution/step-executor.ts tests/execution/step-executor.test.ts
git commit -m "feat: implement headless step-by-step checkpoint executor and resume"
```

---

### Task 8: CLI Argument Parser & Orchestrator / Entrypoint Wiring

**Files:**
- Create: `src/cli/args.ts`
- Modify: `src/orchestrator.ts:1-207`
- Modify: `src/index.ts:1-100`
- Test: `tests/cli/args.test.ts`
- Modify: `tests/orchestrator-recursion.test.ts`

**Interfaces:**
- Consumes: `ensureGlobalHome` (`src/cli/setup.js`), `initProject` (`src/cli/init.js`), `syncProject` (`src/cli/sync.js`), `loadConfig` (`src/config.js`), `createProviderForRole` (`src/providers/factory.js`), `createPlan` (`src/agents/planner.js`), `collectRepositoryContext` (`src/repository/context.js`), `loadSkillIndex` (`src/skills/loader.js`), `createPlanArtifact`, `approvePlanArtifact`, `loadPlanArtifact`, `orderPlanSteps`, `savePlanArtifact` (`src/planning/plan-store.js`), `createTerminalPromptIO`, `runInteractivePlan`, `type InteractivePlanResult`, `type PromptIO` (`src/planning/interview.js`), `compileSpecFileToPlan` (`src/planning/spec-compiler.js`), `listRunStates`, `loadRunState` (`src/execution/run-store.js`), `executePlanRun`, `resumePlanRun`, `assertRecursionDepthAllowed`, `RECURSION_DEPTH_ENV`, `MAX_RECURSION_DEPTH`, `type StepExecutionResult` (`src/execution/step-executor.js`).
- Produces:
  - `src/cli/args.ts`: `ParsedCliCommand`, `parseCliArgs(argv: string[]): ParsedCliCommand`
  - `src/orchestrator.ts`: `RECURSION_DEPTH_ENV`, `MAX_RECURSION_DEPTH`, `WorkflowResult`, `runWorkflow`, `runPlanCommand`, `runApprovedPlanWorkflow`, `runSpecWorkflow`, `resumeWorkflow`, `getWorkflowStatus`

- [ ] **Step 1: Write the failing test `tests/cli/args.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../../src/cli/args.js";

test("parseCliArgs parses setup, init, sync, help, and status commands", () => {
  assert.deepEqual(parseCliArgs([]), { command: "help", exitCode: 1 });
  assert.deepEqual(parseCliArgs(["--help"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["setup"]), { command: "setup" });
  assert.deepEqual(parseCliArgs(["init"]), { command: "init" });
  assert.deepEqual(parseCliArgs(["sync"]), { command: "sync" });
  assert.deepEqual(parseCliArgs(["status"]), { command: "status", runId: undefined });
  assert.deepEqual(parseCliArgs(["status", "run-1"]), { command: "status", runId: "run-1" });
});

test("parseCliArgs parses plan, run, resume, and legacy bare-task modes", () => {
  assert.deepEqual(parseCliArgs(["plan", "Build", "auth"]), {
    command: "plan",
    goal: "Build auth",
    specPath: undefined,
  });

  assert.deepEqual(parseCliArgs(["plan", "--spec", "docs/spec.md"]), {
    command: "plan",
    goal: undefined,
    specPath: "docs/spec.md",
  });

  assert.deepEqual(parseCliArgs(["run", "--plan", "plan.json", "--step-approval"]), {
    command: "run",
    planPath: "plan.json",
    specPath: undefined,
    task: undefined,
    stepApproval: true,
  });

  assert.deepEqual(parseCliArgs(["run", "--spec", "spec.md"]), {
    command: "run",
    planPath: undefined,
    specPath: "spec.md",
    task: undefined,
    stepApproval: false,
  });

  assert.deepEqual(parseCliArgs(["run", "Fix", "typo"]), {
    command: "run",
    planPath: undefined,
    specPath: undefined,
    task: "Fix typo",
    stepApproval: false,
  });

  assert.deepEqual(parseCliArgs(["Fix", "typo"]), {
    command: "run",
    planPath: undefined,
    specPath: undefined,
    task: "Fix typo",
    stepApproval: false,
  });

  assert.deepEqual(
    parseCliArgs(["resume", "run-1", "--note", "Use JSON", "--approve", "--clean-step"]),
    {
      command: "resume",
      runId: "run-1",
      note: "Use JSON",
      approve: true,
      cleanStep: true,
    },
  );
});

test("parseCliArgs rejects invalid flag combinations", () => {
  assert.throws(() => parseCliArgs(["plan"]), /Provide a goal or --spec/);
  assert.throws(() => parseCliArgs(["run", "--plan", "p.json", "--spec", "s.md"]), /Cannot combine/);
  assert.throws(() => parseCliArgs(["run", "--plan", "p.json", "extra"]), /Cannot combine/);
  assert.throws(() => parseCliArgs(["resume"]), /runId/);
  assert.throws(() => parseCliArgs(["run", "--unknown"]), /Unknown flag/);
});
```

Also add a test in `tests/orchestrator-recursion.test.ts` verifying `resumeWorkflow` enforces the same recursion guard:
```ts
import {
  MAX_RECURSION_DEPTH,
  RECURSION_DEPTH_ENV,
  resumeWorkflow,
  runWorkflow,
} from "../src/orchestrator.js";

test("resumeWorkflow refuses nested execution when recursion depth reaches limit", async () => {
  const previousDepth = process.env[RECURSION_DEPTH_ENV];
  process.env[RECURSION_DEPTH_ENV] = String(MAX_RECURSION_DEPTH);

  try {
    await assert.rejects(
      () => resumeWorkflow("run-any"),
      /Refusing nested orchestrator execution/,
    );
  } finally {
    if (previousDepth === undefined) {
      delete process.env[RECURSION_DEPTH_ENV];
    } else {
      process.env[RECURSION_DEPTH_ENV] = previousDepth;
    }
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/cli/args.test.ts`
Expected: FAIL with module not found (`../../src/cli/args.js`).

- [ ] **Step 3: Create `src/cli/args.ts` and update `src/orchestrator.ts` and `src/index.ts`**

`src/cli/args.ts`:
```ts
export type ParsedCliCommand =
  | { command: "help"; exitCode: 0 | 1 }
  | { command: "setup" }
  | { command: "init" }
  | { command: "sync" }
  | { command: "plan"; goal?: string; specPath?: string }
  | {
      command: "run";
      task?: string;
      planPath?: string;
      specPath?: string;
      stepApproval: boolean;
    }
  | {
      command: "resume";
      runId: string;
      note?: string;
      approve: boolean;
      cleanStep: boolean;
    }
  | { command: "status"; runId?: string };

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  const head = argv[0];

  if (!head) {
    return { command: "help", exitCode: 1 };
  }

  if (head === "--help" || head === "-h" || head === "help") {
    return { command: "help", exitCode: 0 };
  }

  if (head === "setup") return { command: "setup" };
  if (head === "init") return { command: "init" };
  if (head === "sync") return { command: "sync" };

  if (head === "status") {
    return { command: "status", runId: argv[1] };
  }

  if (head === "plan") {
    let specPath: string | undefined;
    const positionals: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--spec") {
        specPath = takeFlagValue(argv, i, "--spec");
        i += 1;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown flag for plan: ${token}`);
      } else {
        positionals.push(token);
      }
    }

    const goal = positionals.join(" ").trim() || undefined;
    if (!specPath && !goal) {
      throw new Error("Provide a goal or --spec <file.md> for `plan`.");
    }
    if (specPath && goal) {
      throw new Error("Cannot combine --spec with a positional goal in `plan`.");
    }

    return { command: "plan", goal, specPath };
  }

  if (head === "resume") {
    const runId = argv[1];
    if (!runId || runId.startsWith("--")) {
      throw new Error("Provide a <runId> for `resume`.");
    }

    let note: string | undefined;
    let approve = false;
    let cleanStep = false;

    for (let i = 2; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--note") {
        note = takeFlagValue(argv, i, "--note");
        i += 1;
      } else if (token === "--approve") {
        approve = true;
      } else if (token === "--clean-step") {
        cleanStep = true;
      } else {
        throw new Error(`Unknown flag for resume: ${token}`);
      }
    }

    return { command: "resume", runId, note, approve, cleanStep };
  }

  const runTokens = head === "run" ? argv.slice(1) : argv;
  let planPath: string | undefined;
  let specPath: string | undefined;
  let stepApproval = false;
  const taskParts: string[] = [];

  for (let i = 0; i < runTokens.length; i++) {
    const token = runTokens[i]!;
    if (token === "--plan") {
      planPath = takeFlagValue(runTokens, i, "--plan");
      i += 1;
    } else if (token === "--spec") {
      specPath = takeFlagValue(runTokens, i, "--spec");
      i += 1;
    } else if (token === "--step-approval") {
      stepApproval = true;
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown flag for run: ${token}`);
    } else {
      taskParts.push(token);
    }
  }

  const task = taskParts.join(" ").trim() || undefined;
  const sourceCount = [planPath, specPath, task].filter(Boolean).length;
  if (sourceCount === 0) {
    throw new Error("Provide a task, --plan <file.json>, or --spec <file.md>.");
  }
  if (sourceCount > 1) {
    throw new Error(
      "Cannot combine --plan, --spec, and a positional task in `run`.",
    );
  }

  return { command: "run", task, planPath, specPath, stepApproval };
}

function takeFlagValue(argv: string[], index: number, flag: string): string {
  const val = argv[index + 1];
  if (!val || val.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return val;
}
```

`src/orchestrator.ts`:
```ts
import { loadConfig } from "./config.js";
import { ensureGlobalHome } from "./cli/setup.js";

import { createProviderForRole } from "./providers/factory.js";

import { createPlan } from "./agents/planner.js";
import { collectRepositoryContext } from "./repository/context.js";
import type { VerificationSummary } from "./repository/verify.js";
import { loadSkillIndex } from "./skills/loader.js";

import {
  createPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "./planning/plan-store.js";
import {
  runInteractivePlan,
  type InteractivePlanResult,
  type PromptIO,
} from "./planning/interview.js";
import { compileSpecFileToPlan } from "./planning/spec-compiler.js";

import { listRunStates, loadRunState } from "./execution/run-store.js";
import {
  assertRecursionDepthAllowed,
  executePlanRun,
  MAX_RECURSION_DEPTH,
  RECURSION_DEPTH_ENV,
  resumePlanRun,
  type StepExecutionResult,
} from "./execution/step-executor.js";

import type { CodeReview } from "./schemas/review.js";
import type { ImplementationResult } from "./schemas/implementation.js";
import type { TaskPlan } from "./schemas/plan.js";
import type { RunState } from "./schemas/run-state.js";

export { MAX_RECURSION_DEPTH, RECURSION_DEPTH_ENV };

export interface WorkflowResult {
  task: string;
  runId: string;
  branch: string;
  worktreePath: string;
  commitHash?: string;
  attempts: number;
  plan: TaskPlan;
  implementation: ImplementationResult;
  verification: VerificationSummary;
  review?: CodeReview;
  exitCode?: 0 | 2 | 3;
  runState?: RunState;
}

export async function runWorkflow(
  task: string,
  options: { stepApprovalMode?: boolean } = {},
): Promise<WorkflowResult> {
  assertRecursionDepthAllowed();

  await ensureGlobalHome();
  const config = await loadConfig();

  const providers = {
    planner: createProviderForRole(config.roles.planner),
    implementer: createProviderForRole(config.roles.implementer),
    reviewer: createProviderForRole(config.roles.reviewer),
  };

  console.log("\n[1/5] Collecting repository context & creating plan...");
  const [initialContext, skillIndex] = await Promise.all([
    collectRepositoryContext(
      config.repositoryPath,
      config.maxContextCharacters,
    ),
    loadSkillIndex(config.repositoryPath),
  ]);

  const rawPlan = await createPlan(
    providers.planner,
    task,
    initialContext,
    skillIndex,
  );
  const orderedSteps = orderPlanSteps(rawPlan.steps);
  const planArtifact = createPlanArtifact({
    taskPlan: { ...rawPlan, steps: orderedSteps },
    sourceTask: task,
    status: "approved",
  });
  const planPath = await savePlanArtifact(config.repositoryPath, planArtifact);

  const execResult = await executePlanRun({
    config,
    planPath,
    providers,
    stepApprovalMode: options.stepApprovalMode,
  });

  return toWorkflowResult(task, execResult);
}

export async function runPlanCommand(options: {
  goal?: string;
  specPath?: string;
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  await ensureGlobalHome();
  const config = await loadConfig();
  const plannerProvider = createProviderForRole(config.roles.planner);

  if (options.specPath) {
    return compileSpecFileToPlan({
      projectRoot: config.repositoryPath,
      specPath: options.specPath,
      plannerProvider,
      maxContextCharacters: config.maxContextCharacters,
      io: options.io,
    });
  }

  return runInteractivePlan({
    projectRoot: config.repositoryPath,
    goal: options.goal ?? "",
    plannerProvider,
    maxContextCharacters: config.maxContextCharacters,
    io: options.io,
  });
}

export async function runApprovedPlanWorkflow(
  planPath: string,
  options: { stepApprovalMode?: boolean } = {},
): Promise<StepExecutionResult> {
  assertRecursionDepthAllowed();
  await ensureGlobalHome();
  const config = await loadConfig();

  return executePlanRun({
    config,
    planPath,
    providers: {
      planner: createProviderForRole(config.roles.planner),
      implementer: createProviderForRole(config.roles.implementer),
      reviewer: createProviderForRole(config.roles.reviewer),
    },
    stepApprovalMode: options.stepApprovalMode,
  });
}

export async function resumeWorkflow(
  runId: string,
  options: { note?: string; approve?: boolean; cleanStep?: boolean } = {},
): Promise<StepExecutionResult> {
  assertRecursionDepthAllowed();
  await ensureGlobalHome();
  const config = await loadConfig();

  return resumePlanRun({
    config,
    runId,
    providers: {
      planner: createProviderForRole(config.roles.planner),
      implementer: createProviderForRole(config.roles.implementer),
      reviewer: createProviderForRole(config.roles.reviewer),
    },
    note: options.note,
    approve: options.approve,
    cleanStep: options.cleanStep,
  });
}

export async function getWorkflowStatus(
  runId?: string,
): Promise<{ runs: RunState[] }> {
  const config = await loadConfig();
  if (runId) {
    const run = await loadRunState(config.repositoryPath, runId);
    return { runs: [run] };
  }
  const runs = await listRunStates(config.repositoryPath);
  return { runs };
}

function toWorkflowResult(
  task: string,
  execResult: StepExecutionResult,
): WorkflowResult {
  const totalAttempts = execResult.runState.steps.reduce(
    (sum, s) => sum + s.attempts,
    0,
  );
  const lastCommitted = [...execResult.runState.steps]
    .reverse()
    .find((s) => Boolean(s.commitHash));

  return {
    task,
    runId: execResult.runState.runId,
    branch: execResult.runState.branch,
    worktreePath: execResult.runState.worktreePath,
    commitHash: lastCommitted?.commitHash,
    attempts: Math.max(1, totalAttempts),
    plan: execResult.plan,
    implementation: execResult.lastImplementation ?? {
      summary: execResult.runState.status,
      changes: [],
      validationCommands: [],
      concerns: [],
    },
    verification: execResult.lastVerification ?? {
      allPassed: execResult.exitCode === 0,
      results: [],
    },
    review: execResult.lastReview,
    exitCode: execResult.exitCode,
    runState: execResult.runState,
  };
}
```

`src/index.ts`:
```ts
#!/usr/bin/env node
import { parseCliArgs } from "./cli/args.js";
import { initProject } from "./cli/init.js";
import { ensureGlobalHome } from "./cli/setup.js";
import { syncProject } from "./cli/sync.js";
import {
  getWorkflowStatus,
  resumeWorkflow,
  runApprovedPlanWorkflow,
  runPlanCommand,
  runWorkflow,
} from "./orchestrator.js";
import { loadRunState } from "./execution/run-store.js";
import type { StepExecutionResult } from "./execution/step-executor.js";
import { createTerminalPromptIO } from "./planning/interview.js";
import {
  approvePlanArtifact,
  loadPlanArtifact,
} from "./planning/plan-store.js";
import { loadConfig } from "./config.js";

const USAGE = `
Usage:
  code-orchestrator setup                                         Initialize ~/.code-orchestrator/ home
  code-orchestrator init                                          Initialize current project
  code-orchestrator sync                                          Sync skills & hooks from ~/.code-orchestrator/
  code-orchestrator plan "<goal>"                                 Interactive Q&A + plan approval
  code-orchestrator plan --spec <file.md>                         Compile Markdown spec to canonical plan
  code-orchestrator run "<task>" [--step-approval]                Execute task end-to-end
  code-orchestrator run --plan <file.json> [--step-approval]      Execute approved plan step-by-step
  code-orchestrator run --spec <file.md> [--step-approval]        Compile, approve, and execute spec
  code-orchestrator resume <runId> [--note "..."] [--approve] [--clean-step]
  code-orchestrator status [<runId>]                              Inspect active/paused runs
`.trim();

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.command === "help") {
    console.log(USAGE);
    if (parsed.exitCode !== 0) {
      process.exitCode = parsed.exitCode;
    }
    return;
  }

  if (parsed.command === "setup") {
    const result = await ensureGlobalHome();
    console.log(`Global home ready at ${result.homeDir}`);
    if (result.seededSkills.length > 0) {
      console.log(`Seeded skills: ${result.seededSkills.join(", ")}`);
    }
    return;
  }

  if (parsed.command === "init") {
    const result = await initProject(process.cwd());
    console.log(`Initialized project at ${result.projectRoot}`);
    console.log(
      `Copied ${result.skillsCopied.length} skill(s), ${result.hooksCopied.length} hook(s).`,
    );
    return;
  }

  if (parsed.command === "sync") {
    const result = await syncProject(process.cwd());
    console.log(`Synced project at ${result.projectRoot}`);
    console.log(
      `Updated ${result.skillsUpdated.length} skill(s), ${result.hooksUpdated.length} hook(s).`,
    );
    return;
  }

  if (parsed.command === "status") {
    const { runs } = await getWorkflowStatus(parsed.runId);
    if (runs.length === 0) {
      console.log("No orchestrator runs found in .code-orchestrator/runs/.");
      return;
    }
    for (const run of runs) {
      console.log(
        `${run.runId} | ${run.status} | step ${run.currentStepIndex}/${run.steps.length} | ${run.branch}`,
      );
      if (parsed.runId) {
        for (const step of run.steps) {
          console.log(
            `  - ${step.stepId}: ${step.status} (attempts=${step.attempts}${step.commitHash ? `, commit=${step.commitHash}` : ""})`,
          );
          if (step.blockerQuestion) {
            console.log(`    Blocker: ${step.blockerQuestion}`);
          }
          if (step.lastError) {
            console.log(`    Error:   ${step.lastError}`);
          }
        }
      }
    }
    return;
  }

  if (parsed.command === "plan") {
    const io = createTerminalPromptIO();
    try {
      await runPlanCommand({
        goal: parsed.goal,
        specPath: parsed.specPath,
        io,
      });
    } finally {
      io.close?.();
    }
    return;
  }

  if (parsed.command === "resume") {
    let approve = parsed.approve;
    if (!approve) {
      const config = await loadConfig();
      const existing = await loadRunState(config.repositoryPath, parsed.runId);
      if (existing.status === "paused_for_approval") {
        const io = createTerminalPromptIO();
        try {
          if (!io.isInteractive) {
            throw new Error(
              `Run "${parsed.runId}" is paused for approval. Re-run with --approve in non-interactive environments.`,
            );
          }
          const choice = await io.askChoice(
            `Approve step checkpoint and resume run ${parsed.runId}?`,
            ["approve", "abort"] as const,
            "approve",
          );
          if (choice !== "approve") {
            console.log("Resume cancelled.");
            process.exitCode = 3;
            return;
          }
          approve = true;
        } finally {
          io.close?.();
        }
      }
    }

    const res = await resumeWorkflow(parsed.runId, {
      note: parsed.note,
      approve,
      cleanStep: parsed.cleanStep,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  if (parsed.specPath) {
    const io = createTerminalPromptIO();
    let planResult;
    try {
      planResult = await runPlanCommand({ specPath: parsed.specPath, io });
    } finally {
      io.close?.();
    }
    if (planResult.action !== "approved" || !planResult.planPath) {
      process.exitCode = planResult.action === "draft" ? 3 : 0;
      return;
    }
    const res = await runApprovedPlanWorkflow(planResult.planPath, {
      stepApprovalMode: parsed.stepApproval,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  if (parsed.planPath) {
    const loaded = await loadPlanArtifact(parsed.planPath);
    if (loaded.status === "draft") {
      const io = createTerminalPromptIO();
      try {
        if (!io.isInteractive) {
          throw new Error(
            `Plan "${parsed.planPath}" is still a draft. Approve it interactively or set "status": "approved" before running non-interactively.`,
          );
        }
        io.writeLine(`Plan "${loaded.id}" (${loaded.objective}) has ${loaded.steps.length} step(s) and is currently a draft.`);
        const choice = await io.askChoice(
          "Approve and execute this plan?",
          ["approve", "abort"] as const,
          "approve",
        );
        if (choice !== "approve") {
          console.log("Execution cancelled; plan remains a draft.");
          process.exitCode = 3;
          return;
        }
        await approvePlanArtifact(parsed.planPath);
      } finally {
        io.close?.();
      }
    }

    const res = await runApprovedPlanWorkflow(parsed.planPath, {
      stepApprovalMode: parsed.stepApproval,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  const result = await runWorkflow(parsed.task ?? "", {
    stepApprovalMode: parsed.stepApproval,
  });

  if (result.runState) {
    printStepExecutionSummary({
      runState: result.runState,
      plan: await loadPlanArtifact(result.runState.planPath),
      exitCode: result.exitCode ?? (result.verification.allPassed ? 0 : 2),
      lastVerification: result.verification,
      lastReview: result.review,
    });
    process.exitCode = result.exitCode ?? 0;
    return;
  }

  if (!result.verification.allPassed || result.review?.decision === "request_changes") {
    process.exitCode = 2;
  }
}

function printStepExecutionSummary(result: StepExecutionResult): void {
  const { runState } = result;
  console.log("\n========== WORKFLOW SUMMARY ==========");
  console.log(`Run ID:       ${runState.runId}`);
  console.log(`Status:       ${runState.status}`);
  console.log(`Branch:       ${runState.branch}`);
  console.log(`Worktree:     ${runState.worktreePath}`);
  console.log(`Progress:     ${runState.currentStepIndex}/${runState.steps.length} step(s)`);

  if (result.lastReview) {
    console.log("\n========== FINAL REVIEW ==========");
    console.log(JSON.stringify(result.lastReview, null, 2));
  }

  if (runState.status === "paused_on_blocker") {
    const step = runState.steps[runState.currentStepIndex];
    console.log("\nPaused on blocker:");
    console.log(`  Question: ${step?.blockerQuestion ?? "See run state"}`);
    console.log(`  Resume:   code-orchestrator resume ${runState.runId} --note "<your answer>"`);
    return;
  }

  if (runState.status === "paused_for_approval") {
    const prev = runState.steps[Math.max(0, runState.currentStepIndex - 1)];
    console.log("\nPaused for milestone approval:");
    if (prev?.commitHash) {
      console.log(`  Inspect:  git -C "${runState.worktreePath}" show ${prev.commitHash}`);
    }
    console.log(`  Resume:   code-orchestrator resume ${runState.runId} --approve`);
    return;
  }

  if (runState.status === "paused_on_failure") {
    console.log("\nPaused on failure (prior step commits remain intact):");
    console.log(`  Inspect:  code-orchestrator status ${runState.runId}`);
    console.log(`  Retry:    code-orchestrator resume ${runState.runId} --note "<guidance>"`);
    console.log(`  Reset:    code-orchestrator resume ${runState.runId} --clean-step --note "<guidance>"`);
    return;
  }

  if (runState.status === "completed") {
    console.log("\nNext steps (HITL review):");
    console.log(`  git diff HEAD..${runState.branch}`);
    console.log(`  git merge --ff-only ${runState.branch}`);
    console.log(`  git worktree remove "${runState.worktreePath}"`);
  }
}

main().catch((error: unknown) => {
  console.error("\nWorkflow failed:");
  if (error instanceof Error) {
    console.error(error.stack || error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
```

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test tests/cli/args.test.ts tests/orchestrator-recursion.test.ts`
Expected: PASS (all tests in both files pass) and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/cli/args.ts src/orchestrator.ts src/index.ts tests/cli/args.test.ts tests/orchestrator-recursion.test.ts
git commit -m "feat: wire plan, run, resume, and status CLI commands into step executor"
```

---

### Task 9: Final Full-Suite Verification & `AGENTS.md` Update

**Files:**
- Modify: `AGENTS.md:8-35`

- [ ] **Step 1: Update `AGENTS.md` to document new CLI commands and directories**

Add under `## Commands`:
```markdown
- **Interactive Plan:** `npm run dev -- plan "Describe goal"` or `npm run dev -- plan --spec path/to/spec.md`
- **Execute Approved Plan:** `npm run dev -- run --plan .code-orchestrator/plans/<id>.json`
- **Resume / Status:** `npm run dev -- resume <runId> [--note "..."] [--approve] [--clean-step]` and `npm run dev -- status`
```
Add under `## Repository Structure`:
```markdown
- `src/planning/` — Canonical plan store & topological step ordering (`plan-store.ts`), interactive Q&A (`interview.ts`), Markdown spec compiler (`spec-compiler.ts`)
- `src/execution/` — Durable run state store (`run-store.ts`) and headless step-by-step checkpoint executor (`step-executor.ts`)
```

- [ ] **Step 2: Run full build, typecheck, test suite, and CLI smoke commands**

Run: `npm run typecheck && npm run build && npm test && node dist/index.js --help && node dist/index.js status`
Expected:
- `tsc --noEmit` exits `0`.
- `tsc` compiles `dist/` cleanly.
- `npm test` runs all tests with zero failures.
- `node dist/index.js --help` prints all commands (`plan`, `run`, `resume`, `status`).
- `node dist/index.js status` exits `0`.

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md
git commit -m "docs: document plan, resume, status commands and planning/execution modules"
```
