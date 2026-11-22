# Phase 1: Isolation, Deterministic Verification & Bounded Repair Loop

## Goal
Move `code-orchestrator` from a **one-shot linear pipeline** (`Plan -> Implement -> Apply -> Review`) to a **safe, self-correcting harness** that isolates changes in Git worktrees and verifies every change with deterministic checks before trusting an LLM review.

---

## Core Mental Model
* **LLM = CPU** (stateless compute)
* **Orchestrator = OS** (manages state, tools, retries, and boundaries)
* **Context Window = RAM** (keep it clean; spawn fresh sessions per role)
* **Filesystem / Git = Disk** (shared, persistent source of truth)

---

## Current Gaps in `src/orchestrator.ts`
1. `applyChanges()` writes directly to `config.repositoryPath`, leaving dirty files in your working tree if a run fails.
2. `implementation.validationCommands` is returned by the implementer schema but never executed.
3. `review.decision === "request_changes"` is returned at the end without triggering any repair.

---

## Deliverables

### 1. Git Worktree Isolation (`src/repository/worktree.ts`)
Provision an isolated working copy per workflow run instead of mutating the main checkout:
* Before `applyChanges()`, create a worktree and branch:
  ```bash
  git worktree add .worktrees/<runId> -b agent/<runId>
  ```
* Point `applyChanges()` and verification commands at the worktree path.
* Keep `.worktrees/` ignored in `.gitignore`.
* On completion:
  * **Approved + Verified:** Leave the branch/diff ready for human review (or fast-forward merge if configured).
  * **Failed:** Clean up or retain for inspection without polluting the main working tree.

### 2. Deterministic Verification Runner (`src/repository/verify.ts`)
Never trust an LLM to verify its own code without ground-truth execution:
* Execute deterministic checks inside the worktree (e.g., `npm run typecheck`, test suite, linter) using an allowlisted command runner.
* Capture `{ command, exitCode, stdout, stderr, durationMs }`.
* Truncate oversized logs before passing them back to an LLM (save full logs to disk if needed).
* **Anti-cheating rule:** Ensure verification runs against the real test/typecheck scripts and that the agent cannot modify `.git` or bypass checks.

### 3. Bounded Repair Loop (`src/orchestrator.ts`)
Replace the single-pass flow with a cyclic loop capped by `maxRetries` (e.g., `3`):

```text
Plan (once)
  └──> Implement (fresh session)
         └──> Apply to Worktree
                └──> Deterministic Verify (typecheck / test / lint)
                       ├── FAIL ──> Loop back to Implement with { plan, gitDiff, verifyErrors }
                       └── PASS ──> Reviewer (fresh session)
                                      ├── request_changes ──> Loop back to Implement with { findings }
                                      └── approve ──────────> Done (ready for human merge)
```

* **Fresh session on cross-role handoff:** Pass `{ task, plan, gitDiff, exactErrorsOrFindings }`—do **not** paste the planner's or previous implementer's full chat history.

---

## Acceptance Criteria
- [ ] Every `runWorkflow` call executes inside an isolated `.worktrees/<runId>` directory.
- [ ] `npm run typecheck` (and configured tests) run automatically after `applyChanges()`.
- [ ] Failed verification or `request_changes` automatically triggers a repair attempt up to `maxRetries`.
- [ ] Main working tree remains clean regardless of whether a run succeeds or fails.
