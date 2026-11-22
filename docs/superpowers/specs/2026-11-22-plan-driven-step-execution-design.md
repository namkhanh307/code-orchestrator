# Plan-Driven Step-by-Step Execution Design Specification

**Date:** 2026-11-22  
**Status:** Draft for Review  
**Scope:** Hybrid Interactive/Spec Planning (`plan`, `--spec`, `--plan`), Canonical Plan Artifacts, Durable Run State, Single-Worktree Step-by-Step Checkpoint Execution, Blocker/Approval Pauses, and Deterministic `resume`.

---

## 1. Overview & Problem Statement

Currently, `runWorkflow()` in `src/orchestrator.ts` executes a monolithic pipeline (`Plan -> Implement -> Verify -> Review`) over a single task string. While effective for small, well-defined tasks, this design breaks down on large features that require architectural decisions, human alignment, and staged delivery across many files:

1. **No human decision gate after planning:** `createPlan()` runs from a raw CLI prompt and immediately invokes `createImplementation()`. The user has no opportunity to clarify ambiguous requirements, resolve trade-offs, edit steps, or approve the plan before execution begins.
2. **Monolithic single-shot execution:** Although `TaskPlanSchema` (`src/schemas/plan.ts`) already models multi-step `steps[]` with `dependencies` and `acceptanceCriteria`, `runWorkflow()` hands the entire plan to one `createImplementation()` call. On multi-module tasks, asking one LLM call to emit every file change simultaneously degrades accuracy, inflates repair cycles, and risks partial work loss if retries exhaust.

### Design Approach

This specification adopts a **file-backed state machine with single-worktree checkpoint commits**, aligned with the repository's core mental model (*Orchestrator = OS, Filesystem/Git = Disk*):

- **Human brainstorming and approval** happen before or between steps via either an external tool (such as `agy` `/plan` or `/grill-me` producing a Markdown spec or JSON plan) or a lightweight interactive CLI interview (`code-orchestrator plan`).
- **Canonical Plan Artifacts** (`.code-orchestrator/plans/<planId>.json`) serve as the single contract between human alignment and autonomous execution.
- **Durable Run State** (`.code-orchestrator/runs/<runId>.json`) persists progress across step boundaries inside one isolated `.worktrees/<runId>` worktree, committing each verified and reviewed step incrementally onto `agent/<runId>` and supporting deterministic `resume`.

---

## 2. CLI Surface, Workflows & Exit Codes

### 2.1 Commands & Flags

All entry modes converge on the same canonical `PlanArtifact` JSON and step-by-step execution engine:

```text
# 1. Interactive CLI planning (asks clarifying Q&A, saves draft plan, prompts for approval)
code-orchestrator plan "<goal>"
code-orchestrator plan --spec <path/to/spec.md>

# 2. Execute an approved plan step-by-step
code-orchestrator run --plan <path/to/plan.json> [--step-approval]
code-orchestrator run --spec <path/to/spec.md> [--step-approval]

# 3. Quick 1-shot mode (backwards-compatible for small tasks)
code-orchestrator run "<simple task>" [--step-approval]

# 4. Resume a paused or failed run from its durable state
code-orchestrator resume <runId> [--note "<decision or answer>"] [--approve] [--clean-step]

# 5. Inspect run status and step progress
code-orchestrator status [<runId>]
```

*(Note: Existing `setup`, `init`, and `sync` subcommands remain unchanged; `code-orchestrator "<task>"` without a subcommand continues mapping to `run "<task>"`.)*

#### Command Semantics

1. **`code-orchestrator plan "<goal>"`**
   - Requires an interactive TTY (`process.stdin.isTTY && process.stdout.isTTY`); fails immediately with exit code `1` in non-TTY environments.
   - Runs up to **2 clarification rounds** (`ClarificationRoundSchema`), asking at most 4 targeted questions per round and recording `{ question, answer, decidedAt }` in `decisions[]`.
   - Generates a draft `PlanArtifact`, writes it to `.code-orchestrator/plans/<planId>.json` with `status: "draft"`, prints a readable summary of steps and decisions, and prompts the user to choose:
     - `approve`: Updates `status` to `"approved"` and persists the file.
     - `edit`: Leaves `status: "draft"` so the user can edit the JSON file manually and run `run --plan` later.
     - `abort`: Deletes the temporary draft (or exits without approving) and exits cleanly.
2. **`code-orchestrator plan --spec <path/to/spec.md>`**
   - Reads the Markdown spec/plan file and invokes the compiler (`src/planning/spec-compiler.ts`) to produce a canonical `PlanArtifact`.
   - Runs at most **1 clarification round** if the spec leaves material implementation gaps.
   - Writes `.code-orchestrator/plans/<planId>.json`, displays the step breakdown, and runs the same `approve` / `edit` / `abort` prompt.
3. **`code-orchestrator run --plan <path/to/plan.json> [--step-approval]`**
   - Loads and validates the `PlanArtifact`.
   - If `status === "draft"`:
     - In a TTY, displays the plan summary and prompts to approve (`status: "approved"` persisted back to disk) before provisioning a worktree.
     - In a non-TTY environment, exits with code `1` and instructs the user to approve the plan first (`"status": "approved"`) or run interactively.
   - Executes all steps sequentially in topological order inside one `.worktrees/<runId>` worktree. When `--step-approval` is set, pauses after every committed step (`paused_for_approval`).
4. **`code-orchestrator run --spec <path/to/spec.md> [--step-approval]`**
   - Compiles `--spec <file.md>` through the same `plan --spec` flow (including its human approval gate), and on approval immediately enters step-by-step execution.
5. **`code-orchestrator run "<simple task>" [--step-approval]`**
   - Backwards-compatible quick path: skips interactive clarification, invokes `createPlan()` once, persists an `"approved"` `PlanArtifact` under `.code-orchestrator/plans/`, and executes via the same step engine.
6. **`code-orchestrator resume <runId> [--note "<text>"] [--approve] [--clean-step]`**
   - Loads `.code-orchestrator/runs/<runId>.json`, re-reads `planPath` from disk, verifies `.worktrees/<runId>` exists on branch `agent/<runId>`, applies any `--clean-step` / `--note` / `--approve` actions, and continues execution from `currentStepIndex` (or final branch review if all steps are already committed).
7. **`code-orchestrator status [<runId>]`**
   - Without `<runId>`: prints a table of all runs in `.code-orchestrator/runs/` (`runId`, `planId`, `status`, `currentStepIndex/totalSteps`, `branch`, `updatedAt`).
   - With `<runId>`: prints detailed per-step state (`stepId`, `status`, `attempts`, `commitHash`, `blockerQuestion`, `lastError`) and exact next-step resume commands.

### 2.2 Exit Codes

| Exit Code | Meaning | When Returned |
| :--- | :--- | :--- |
| **`0`** | Success | Workflow completed with all verification passing and final review `"approve"`, or `plan` / `status` completed cleanly. |
| **`1`** | Fatal Error | Invalid CLI arguments or config, Zod validation error, missing/cyclic step dependency, missing worktree on `resume`, non-TTY interactive requirement, or `CODE_ORCHESTRATOR_DEPTH` recursion guard triggered. |
| **`2`** | Failed / Paused on Failure | Step execution or final fixup exhausted `maxRetries` (`paused_on_failure` or `failed`). Prior step commits remain preserved on `agent/<runId>`. |
| **`3`** | Paused Awaiting Human Input | Run intentionally stopped at `paused_for_approval` (step milestone or `--step-approval`) or `paused_on_blocker` (implementer raised `blocker`). |

### 2.3 Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Planning: plan or run
    Planning --> Clarifying: ambiguity detected
    Clarifying --> Planning: decisions recorded
    Planning --> AwaitingPlanApproval: draft saved to plans/
    AwaitingPlanApproval --> ExecutingStep: plan approved
    ExecutingStep --> StepVerify: implementer emitted changes
    ExecutingStep --> PausedOnBlocker: implementer raised blocker
    StepVerify --> ExecutingStep: verification failed and retries left
    StepVerify --> StepReview: verification passed
    StepReview --> ExecutingStep: request_changes and retries left
    StepVerify --> PausedOnFailure: retries exhausted
    StepReview --> PausedOnFailure: retries exhausted
    StepReview --> CheckpointCommitted: step approved and committed
    CheckpointCommitted --> PausedForApproval: requiresApproval or stepApprovalMode
    CheckpointCommitted --> ExecutingStep: next pending step
    CheckpointCommitted --> FinalReview: all steps completed
    PausedForApproval --> ExecutingStep: resume with approve
    PausedOnBlocker --> ExecutingStep: resume with note
    PausedOnFailure --> ExecutingStep: resume after fix or clean-step
    FinalReview --> FinalFixup: request_changes
    FinalFixup --> FinalReview: fixup verified and reviewed
    FinalFixup --> PausedOnFailure: fixup retries exhausted
    FinalReview --> Completed: branch review approved
    Completed --> [*]
```

---

## 3. Schemas & Persistence Contracts

All persisted files are validated on read and write using `zod` v4 schemas.

### 3.1 Plan Schemas (`src/schemas/plan.ts`)

`PlanStepSchema` preserves existing fields (`id`, `description`, `expectedFiles`, `acceptanceCriteria`, `dependencies`) and adds two optional per-step controls:

```ts
export const PlanStepSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  expectedFiles: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  dependencies: z.array(z.string()),
  requiresApproval: z.boolean().optional(),
  verifyCommands: z.array(z.string()).optional(),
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
```

### 3.2 Implementer Blocker Signal (`src/schemas/implementation.ts`)

`ImplementationResultSchema` adds an optional `blocker` field so the implementer can halt safely rather than invent missing requirements:

```ts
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
```

When `blocker` is present, `changes` is ignored and not applied to the worktree.

### 3.3 Durable Run State (`src/schemas/run-state.ts`)

```ts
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
```

### 3.4 Persistence Layout & Git Hygiene

```text
.code-orchestrator/
├── workflow.json               # Project workflow configuration (tracked)
├── hooks/                      # Optional project hooks (tracked)
├── plans/
│   └── <planId>.json           # Canonical human-reviewable PlanArtifact (tracked or kept in repo)
├── runs/                       # Local durable run state tied to .worktrees/ (GITIGNORED)
│   └── <runId>.json
└── memory.json                 # Local memory store (GITIGNORED)
```

- `.gitignore` and `initProject()` (`src/cli/init.ts`) ensure both `.worktrees/` and `.code-orchestrator/runs/` are ignored.
- `IGNORED_PATTERNS` in `src/repository/context.ts` adds `"**/.code-orchestrator/runs/**"` so local run telemetry never bloats `RepositoryContext`.

---

## 4. Step-by-Step Execution Engine, Checkpointing & Resume

### 4.1 Dependency Validation & Topological Ordering

Before provisioning a worktree, `orderPlanSteps(steps)` in `src/planning/plan-store.ts`:

1. Verifies every `step.id` is unique (rejects duplicates).
2. Verifies every entry in `step.dependencies` refers to a valid `step.id` in the same plan (rejects unknown IDs).
3. Performs a deterministic topological sort (Kahn's algorithm preserving original step array order when multiple steps have in-degree 0).
4. Throws an explicit cycle error naming the involved step IDs if any cycle exists.

### 4.2 Scoped Per-Step Execution Loop

For each step at index `k` starting from `runState.currentStepIndex` inside `.worktrees/<runId>`:

1. **Refresh Context & Build Scoped Implementer Input:**
   - Collect current worktree context (`collectRepositoryContext(worktreePath, config.maxContextCharacters)`), reflecting all committed changes from Steps `0 .. k-1`.
   - Pass `createImplementation()` only:
     - `plan.objective` and `plan.decisions[]`
     - Compact summary of completed prior steps (`{ stepId, commitHash, reviewSummary }` — no raw historical diffs)
     - Active `PlanStep` (`id`, `description`, `expectedFiles`, `acceptanceCriteria`)
     - Any `stepRecord.humanNotes[]`
     - Current worktree `RepositoryContext`, `activeSkills`, and `repairContext` (on retry `attempt > 1`)
2. **Blocker Short-Circuit:**
   - If `implementation.blocker` is present:
     - Do **not** call `applyChanges()`.
     - Update `stepRecord.status = "paused"`, `stepRecord.blockerQuestion = implementation.blocker.question`, `runState.status = "paused_on_blocker"`, and persist `runs/<runId>.json`.
     - Print the blocker reason, question, and exact resume command (`code-orchestrator resume <runId> --note "<your answer>"`), and return exit code `3`.
3. **Apply & Deterministic Verification:**
   - Call `applyChanges(worktreePath, implementation)`.
   - Determine checks: `const commands = step.verifyCommands ?? config.verifyCommands;`.
   - Run `runVerificationCommands(worktreePath, commands, { env: { ...process.env, [RECURSION_DEPTH_ENV]: String(nextDepth) } })`.
   - If verification fails: capture `getWorktreeDiff(worktreePath)`, populate `repairContext`, increment `stepRecord.attempts`, persist `runs/<runId>.json`, and continue retry loop (up to `config.maxRetries`).
4. **Focused Step-Diff Review:**
   - Because Steps `0 .. k-1` are already committed onto `agent/<runId>`, `getWorktreeDiff(worktreePath)` returns **only the uncommitted diff produced by Step `k`**.
   - Invoke cross-family `reviewStep()` (`src/agents/reviewer.ts`) with the task objective, `activeStep`, `implementation`, step diff, `verifySummary`, and `activeSkills`.
   - If `decision === "request_changes"`: populate `repairContext` with `previousReview`, persist state, and retry up to `config.maxRetries`.
5. **Checkpoint Commit & Approval Gate:**
   - On `decision === "approve"`:
     - Commit Step `k` onto `agent/<runId>` via `commitWorktreeChanges(worktreePath, "orchestrator(<runId>/<stepId>): <short description>")`.
     - Set `stepRecord.status = "completed"`, `stepRecord.commitHash = commitResult.commitHash`, `stepRecord.reviewSummary = review.summary`, `stepRecord.lastError = undefined`, `stepRecord.blockerQuestion = undefined`, and advance `runState.currentStepIndex = k + 1`.
     - Persist `runs/<runId>.json`.
     - If `step.requiresApproval || (runState.stepApprovalMode && k + 1 < orderedSteps.length)`: set `runState.status = "paused_for_approval"`, persist state, print `git show <commitHash>` and `code-orchestrator resume <runId> --approve`, and return exit code `3`. (Explicit `step.requiresApproval: true` always pauses after that step commits; `--step-approval` pauses between steps and hands off to the final review + HITL merge gate after the last step.)
6. **Retry Exhaustion:**
   - If `attempts === config.maxRetries` without passing verification and step review:
     - Set `stepRecord.status = "failed"`, `stepRecord.lastError = <verification failure or review summary>`, `runState.status = "paused_on_failure"`, and persist `runs/<runId>.json`.
     - Leave the uncommitted failed diff in `.worktrees/<runId>` for human inspection (prior step commits remain untouched on `agent/<runId>`), print diagnostics and resume options (`--note`, `--clean-step`), and return exit code `2`.

### 4.3 Final Holistic Branch Review & Fixup Loop

Once `runState.currentStepIndex === orderedSteps.length`:

1. Ensure deterministic verification (`config.verifyCommands`) passes on the final committed tree.
2. Compute the combined branch diff from the starting point using `getBranchDiff(worktreePath, runState.baseCommit)` (`git diff <baseCommit>..HEAD`).
3. Invoke cross-family `reviewBranch()` (`src/agents/reviewer.ts`) with `plan.objective`, `plan.decisions[]`, per-step commit summaries, full `verifySummary`, and full branch diff.
4. **If `finalReview.decision === "approve"`:**
   - Set `runState.status = "completed"`, `runState.finalReview = finalReview`, persist `runs/<runId>.json`.
   - Print HITL merge and worktree cleanup commands (`git diff HEAD..<branch>`, `git merge --ff-only <branch>`, `git worktree remove "<worktreePath>"`) and exit `0`.
5. **If `finalReview.decision === "request_changes"`:**
   - Enter a bounded final-fixup loop (up to `config.maxRetries` attempts) passing `finalReview.findings` and the full branch diff to `createImplementation()`.
   - Each attempt applies changes, runs full `config.verifyCommands`, and re-runs `reviewBranch()` over the combined branch diff (`git diff <baseCommit>..HEAD` plus uncommitted working changes via `git diff <baseCommit>` after `git add -N .`).
   - On approval, commit `orchestrator(<runId>/final-fixup): address final review findings`, set `runState.status = "completed"`, persist state, and exit `0`.
   - If exhausted, set `runState.status = "paused_on_failure"`, persist state, and exit `2`.

### 4.4 Deterministic Resume (`code-orchestrator resume <runId>`)

1. Load `.code-orchestrator/runs/<runId>.json` via `run-store.ts`. Reject with exit code `1` if missing or `status === "completed"`.
2. Verify `worktreePath` exists on disk and its active Git branch matches `runState.branch`; otherwise throw an actionable fatal error (exit code `1`).
3. Re-read `runState.planPath` from disk and validate with `PlanArtifactSchema` + `orderPlanSteps()`:
   - Completed step records (`status === "completed"`) keep their existing `commitHash` and are not re-run.
   - Any edits the user made to pending/current steps in `<planPath>` take effect immediately; if a new step was inserted after completed steps or remaining steps changed, sync `runState.steps` for pending indices while preserving completed records.
4. Apply resume modifiers:
   - **`--clean-step`:** Call `resetWorktreeUncommitted(worktreePath)` (`git reset --hard HEAD && git clean -fd --exclude=node_modules`) to discard uncommitted broken edits while preserving all step commits and the Windows `node_modules` directory junction.
   - **`--note "<text>"`:** Append `<text>` to `currentStep.humanNotes`. If resuming from `paused_on_blocker`, also append `{ question: currentStep.blockerQuestion ?? "Step blocker clarification", answer: text, decidedAt }` to `plan.decisions[]` and persist the updated plan file back to `runState.planPath`.
   - **`paused_for_approval` gate:** Require either `--approve` flag or interactive TTY confirmation; in non-TTY without `--approve`, fail with exit code `1`.
5. Reset `currentStep.attempts = 0`, `currentStep.status = "pending"`, `currentStep.blockerQuestion = undefined`, set `runState.status = "running"`, persist state, and resume execution from `runState.currentStepIndex` (or directly into Final Holistic Branch Review if `currentStepIndex >= orderedSteps.length`).

---

## 5. Architecture & Module Boundaries

### 5.1 Directory & File Layout

```text
src/
├── schemas/
│   ├── plan.ts                 # [MODIFY] PlanStep (+requiresApproval, +verifyCommands), PlanDecision, ClarificationRound, PlanArtifact
│   ├── implementation.ts       # [MODIFY] +ImplementationBlockerSchema, optional blocker field
│   └── run-state.ts            # [NEW] RunStatus, StepRunRecord, RunState schemas
├── planning/
│   ├── plan-store.ts           # [NEW] PlanArtifact CRUD, slug/ID generation, orderPlanSteps() topological sort
│   ├── interview.ts            # [NEW] Interactive Q&A + approval prompt via injectable PromptIO interface
│   └── spec-compiler.ts        # [NEW] Compile Markdown --spec file into draft PlanArtifact
├── execution/
│   ├── run-store.ts            # [NEW] RunState CRUD & listing under .code-orchestrator/runs/
│   └── step-executor.ts        # [NEW] Headless executePlanRun() and resumePlanRun() state machine
├── agents/
│   ├── planner.ts              # [MODIFY] +createClarificationQuestions(), +decisions/specContent support in createPlan()
│   ├── implementer.ts          # [MODIFY] +step-scoped context (activeStep, completedSteps, decisions, humanNotes), blocker instruction
│   └── reviewer.ts             # [MODIFY] +reviewStep() and reviewBranch() (preserving reviewImplementation compatibility)
├── repository/
│   ├── worktree.ts             # [MODIFY] +getHeadCommit(), +getBranchDiff(), +resetWorktreeUncommitted()
│   └── context.ts              # [MODIFY] Ignore **/.code-orchestrator/runs/**
├── cli/
│   ├── args.ts                 # [NEW] Pure deterministic CLI argument parser for subcommands & flags
│   └── init.ts                 # [MODIFY] Add .code-orchestrator/runs/ to ensured .gitignore entries
├── orchestrator.ts             # [MODIFY] Keep runWorkflow(task) API intact; delegate through plan/step-executor + recursion guard
└── index.ts                    # [MODIFY] Wire plan, run, resume, status subcommands & exit codes 0/1/2/3
```

### 5.2 Dependency & Guardrail Rules

All conventions from `AGENTS.md` remain strictly enforced:

- **ESM + `NodeNext`:** Every relative import in `src/` and `tests/` uses explicit `.js` extensions.
- **Strict TypeScript:** Zero `any`; explicit module-boundary interfaces and Zod types.
- **Provider Abstraction:** Agents in `src/agents/` depend strictly on `ModelProvider` (`src/providers/provider.ts`).
- **Testable I/O Separation:**
  - `src/execution/step-executor.ts` contains **zero** `readline`, `process.stdin`, or `process.exit` calls. It accepts dependencies/callbacks and returns a structured `StepExecutionResult` (`{ runState, exitCode }`).
  - `src/planning/interview.ts` accepts an injectable `PromptIO` interface (`askText`, `askChoice`, `confirm`, `writeLine`) implemented with `node:readline/promises` in CLI mode and mocked cleanly in unit tests.
- **Filesystem Safety:** All code mutations continue flowing exclusively through `applyChanges()` and `resolveSafePath()` targeting `worktreePath`.

---

## 6. Error Handling, Guardrails & Edge Cases

1. **Invalid Plan Dependency Graph:** `orderPlanSteps()` runs before worktree creation so missing dependency IDs or cycles fail fast with exit code `1` and zero dirty branches/worktrees.
2. **Missing Worktree or Branch Mismatch on `resume`:** If `.worktrees/<runId>` was manually removed or checked out to a different branch, `resumePlanRun()` aborts immediately with exit code `1` and explains the mismatch instead of silently creating a new worktree from `HEAD`.
3. **Non-TTY Interactive Safeguard:** Running `plan`, `run --spec`, `run --plan` on a `"draft"` plan, or `resume` on `paused_for_approval` without `--approve` in a non-TTY stream (`!process.stdin.isTTY`) exits immediately with code `1` and states the exact non-interactive flags required.
4. **Windows `node_modules` Junction Safety:** `resetWorktreeUncommitted()` executes `git reset --hard HEAD` followed by `git clean -fd --exclude=node_modules` so untracked failed test files are removed without touching the Windows directory junction pointing to the main repository's `node_modules`.
5. **Recursion Depth Guard (`CODE_ORCHESTRATOR_DEPTH`):** Enforced uniformly at the entry of `executePlanRun()` and `resumePlanRun()` (preserving the `MAX_RECURSION_DEPTH = 1` contract in `src/orchestrator.ts`) and propagated into verification command environments.
6. **Plan Edits Between Pause and `resume`:** Completed step commits remain immutable; remaining steps reload dynamically from `planPath` on resume. If the user removes or modifies a pending step, `run-store` aligns remaining pending `StepRunRecord` entries cleanly while preserving completed records.

---

## 7. Testing Strategy (Node Built-in `node:test`)

All new tests use Node's built-in test runner (`tsx --test` via `npm test`) with mocked `ModelProvider`, mocked `PromptIO`, and temporary Git repositories—requiring zero live LLM calls:

- **`tests/cli/args.test.ts`:** Parse `plan`, `plan --spec`, `run --plan`, `run --spec`, `run "<task>"`, `resume <id> --note --approve --clean-step`, `status`, legacy bare task fallback, and invalid flag combinations.
- **`tests/planning/plan-store.test.ts`:** Plan artifact save/load/list, Zod validation errors, `approve` transitions, topological sorting of multi-branch DAGs, and rejection of unknown dependencies, duplicate IDs, and cycles.
- **`tests/planning/interview.test.ts`:** Mocked `PromptIO` + mocked `ModelProvider` verifying 0-round, 1-round, and 2-round cap clarification flows, `--spec` 1-round cap, `decisions[]` persistence, and `approve` / `edit` (draft) / `abort` outcomes.
- **`tests/execution/run-store.test.ts`:** Run state creation, updates, listing, and schema validation under `.code-orchestrator/runs/`.
- **`tests/execution/step-executor.test.ts`:** Full multi-step integration tests in temporary Git repos with mocked `ModelProvider` covering:
  - Sequential multi-step checkpoint commits (`git log` has 1 commit per step) + final holistic branch review + final approval.
  - Step verification failure retry recovery and retry exhaustion pausing as `paused_on_failure` while preserving prior step commits.
  - Blocker signal pausing without mutating worktree (`paused_on_blocker`), followed by `resume --note` persisting the decision and completing remaining steps.
  - `requiresApproval: true` and `stepApprovalMode` pausing (`paused_for_approval`), followed by `resume --approve`.
  - `--clean-step` discarding broken uncommitted edits while keeping prior checkpoint commits and any `node_modules` directory intact.
  - Final holistic branch review `request_changes` triggering bounded fixup commit.
- **`tests/repository/worktree.test.ts`:** Additional tests for `getHeadCommit()`, `getBranchDiff(worktreePath, baseCommit)`, and `resetWorktreeUncommitted()` (including `--exclude=node_modules`).

---

## 8. Explicitly Out of Scope

Deferred to separate roadmap phases and orthogonal to this design:

- **Parallel multi-branch DAG step execution:** Running independent steps concurrently in separate worktrees and merging them.
- **Targeted `"patch"` search/replace edits (Phase 2):** Replaces full-file `"update"` payloads inside `FileChangeSchema`; orthogonal and directly compatible once added.
- **Token/cost hard budgets & OpenTelemetry run traces (Phase 3):** Will wrap `ModelProvider` calls cleanly across both single-step and multi-step runs.
- **Interactive web/TUI dashboard:** Terminal CLI output and JSON plan files cover the MVP interaction surface.
