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
import type { PlanStep, TaskPlan } from "../../src/schemas/plan.js";

function makeStep(id: string, dependencies: string[] = []): PlanStep {
  return {
    id,
    description: `Execute ${id}`,
    expectedFiles: [`src/${id}.ts`],
    acceptanceCriteria: [`${id} passes`],
    dependencies,
  };
}

test("orderPlanSteps topologically orders dependencies while preserving author order on ties", () => {
  const steps: PlanStep[] = [
    makeStep("api", ["schema"]),
    makeStep("ui", ["api", "styles"]),
    makeStep("schema"),
    makeStep("styles"),
  ];

  const ordered = orderPlanSteps(steps);
  assert.deepEqual(
    ordered.map((step) => step.id),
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
  const planId = generatePlanId(
    "Add OAuth Login!",
    new Date("2026-11-22T08:00:00.000Z"),
  );
  assert.match(planId, /^2026-11-22-add-oauth-login-[a-z0-9]{4}$/);

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-plan-store-"));

  try {
    const taskPlan: TaskPlan = {
      objective: "Add OAuth login",
      assumptions: [],
      risks: [],
      selectedSkills: [],
      steps: [makeStep("oauth")],
      validationCommands: ["npm run typecheck"],
    };

    const draftPlan = createPlanArtifact({
      taskPlan,
      sourceTask: "Add OAuth Login!",
      id: planId,
      now: new Date("2026-11-22T08:00:00.000Z"),
    });
    assert.equal(draftPlan.status, "draft");

    const savedPath = await savePlanArtifact(tempRoot, draftPlan);
    assert.equal(
      savedPath,
      path.join(tempRoot, ".code-orchestrator", "plans", `${planId}.json`),
    );

    const loadedDraft = await loadPlanArtifact(savedPath);
    assert.equal(loadedDraft.status, "draft");

    const approvedPlan = await approvePlanArtifact(savedPath);
    assert.equal(approvedPlan.status, "approved");

    const listed = await listPlanArtifacts(tempRoot);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.plan.status, "approved");
    assert.equal(listed[0]?.path, savedPath);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
