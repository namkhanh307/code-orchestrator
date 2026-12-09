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
  rejectPlanArtifact,
  savePlanArtifact,
  validateStepOwnedPaths,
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

test("rejectPlanArtifact deletes valid plans inside .code-orchestrator/plans and rejects unsafe paths", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-plan-reject-"));

  try {
    const taskPlan: TaskPlan = {
      objective: "Draft to reject",
      assumptions: [],
      risks: [],
      selectedSkills: [],
      steps: [makeStep("step-1")],
      validationCommands: ["npm run typecheck"],
    };

    const draftPlan = createPlanArtifact({
      taskPlan,
      sourceTask: "Reject me",
      id: "2026-12-05-reject-me-0001",
    });
    const savedPath = await savePlanArtifact(tempRoot, draftPlan);

    const rejected = await rejectPlanArtifact(savedPath, { projectRoot: tempRoot });
    assert.equal(rejected.plan.id, "2026-12-05-reject-me-0001");
    await assert.rejects(fs.access(savedPath));

    const outsideFile = path.join(tempRoot, "outside.json");
    await fs.writeFile(outsideFile, "{}", "utf8");
    await assert.rejects(
      () => rejectPlanArtifact("../outside.json", { projectRoot: tempRoot }),
      /Refusing to reject plan outside/,
    );
    await assert.rejects(
      () => rejectPlanArtifact(outsideFile, { projectRoot: tempRoot }),
      /Refusing to reject plan outside/,
    );
    await fs.access(outsideFile);

    const plansDir = path.join(tempRoot, ".code-orchestrator", "plans");
    const nonJsonPath = path.join(plansDir, "notes.txt");
    await fs.writeFile(nonJsonPath, "not a plan", "utf8");
    await assert.rejects(
      () => rejectPlanArtifact(nonJsonPath, { projectRoot: tempRoot }),
      /non-\.json file/,
    );

    const invalidPlanPath = path.join(plansDir, "invalid.json");
    await fs.writeFile(invalidPlanPath, JSON.stringify({ bogus: true }), "utf8");
    await assert.rejects(() =>
      rejectPlanArtifact(invalidPlanPath, { projectRoot: tempRoot }),
    );
    await fs.access(invalidPlanPath);

    const targetForSymlink = path.join(tempRoot, "target.json");
    await fs.writeFile(targetForSymlink, "{}", "utf8");
    const symlinkPath = path.join(plansDir, "link.json");
    try {
      await fs.symlink(targetForSymlink, symlinkPath);
      await assert.rejects(
        () => rejectPlanArtifact(symlinkPath, { projectRoot: tempRoot }),
        /not a symlink/,
      );
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "EPERM"
        )
      ) {
        throw error;
      }
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("validateStepOwnedPaths rejects globs with wildcard guidance and accepts literal directory paths", () => {
  assert.doesNotThrow(() =>
    validateStepOwnedPaths([
      {
        ...makeStep("discover"),
        ownedPaths: [".code-orchestrator/discovery"],
      },
    ]),
  );

  assert.throws(
    () =>
      validateStepOwnedPaths([
        {
          ...makeStep("discover"),
          ownedPaths: [".code-orchestrator/discovery/**"],
        },
      ]),
    /not globs.*omit wildcards/,
  );
});
