import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createInitialRunState,
  getRunStatePath,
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
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-run-store-"));

  try {
    const run1 = createInitialRunState({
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
    const savedPath1 = await saveRunState(tempRoot, run1);
    assert.equal(savedPath1, getRunStatePath(tempRoot, "run-1"));

    await new Promise((resolve) => setTimeout(resolve, 15));

    const run2 = createInitialRunState({
      runId: "run-2",
      planId: "plan-2",
      planPath: ".code-orchestrator/plans/plan-2.json",
      branch: "agent/run-2",
      worktreePath: ".worktrees/run-2",
      baseCommit: "2222222",
      orderedSteps: [step("s1")],
      stepApprovalMode: true,
    });
    await saveRunState(tempRoot, run2);

    const loadedRun1 = await loadRunState(tempRoot, "run-1");
    assert.equal(loadedRun1.steps.length, 2);
    assert.equal(loadedRun1.steps[0]?.status, "pending");

    const listed = await listRunStates(tempRoot);
    assert.equal(listed.length, 2);
    assert.equal(listed[0]?.runId, "run-2");

    await assert.rejects(
      () => loadRunState(tempRoot, "missing-run"),
      /Run state not found/,
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("syncRunStateSteps preserves completed steps and aligns pending edits", () => {
  const state = createInitialRunState({
    runId: "run-sync",
    planId: "plan-sync",
    planPath: ".code-orchestrator/plans/plan-sync.json",
    branch: "agent/run-sync",
    worktreePath: ".worktrees/run-sync",
    baseCommit: "1111111",
    orderedSteps: [step("s1"), step("s2"), step("s3")],
    stepApprovalMode: false,
  });

  state.steps[0] = {
    stepId: "s1",
    status: "completed",
    attempts: 1,
    commitHash: "abc1234",
    humanNotes: [],
    reviewSummary: "Looks good",
  };
  state.steps[1] = {
    stepId: "s2",
    status: "failed",
    attempts: 2,
    lastError: "Compile error",
    humanNotes: ["Use strict return type"],
  };

  const synced = syncRunStateSteps(state, [step("s1"), step("s2"), step("s2b")]);
  assert.equal(synced.currentStepIndex, 1);
  assert.equal(synced.steps[0]?.commitHash, "abc1234");
  assert.equal(synced.steps[1]?.humanNotes[0], "Use strict return type");
  assert.equal(synced.steps[2]?.stepId, "s2b");
  assert.equal(synced.steps[2]?.status, "pending");
});

test("saveRunState increments version and rejects stale expectedVersion", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-run-ver-"));

  try {
    const run = createInitialRunState({
      runId: "run-ver",
      planId: "plan-ver",
      planPath: ".code-orchestrator/plans/plan-ver.json",
      branch: "agent/run-ver",
      worktreePath: ".worktrees/run-ver",
      baseCommit: "1111111",
      orderedSteps: [step("s1")],
      stepApprovalMode: false,
    });
    assert.equal(run.version, 0);

    await saveRunState(tempRoot, run, { expectedVersion: 0 });
    assert.equal(run.version, 1);

    await assert.rejects(
      () => saveRunState(tempRoot, run, { expectedVersion: 0 }),
      /Run state version conflict/,
    );

    await saveRunState(tempRoot, run, { expectedVersion: 1 });
    assert.equal(run.version, 2);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
