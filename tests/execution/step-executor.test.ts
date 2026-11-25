import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { z } from "zod";

import type { OrchestratorConfig } from "../../src/config.js";
import { loadRunState } from "../../src/execution/run-store.js";
import {
  RECURSION_DEPTH_ENV,
  executePlanRun,
  resumePlanRun,
} from "../../src/execution/step-executor.js";
import {
  createPlanArtifact,
  loadPlanArtifact,
  savePlanArtifact,
} from "../../src/planning/plan-store.js";
import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";

const execFileAsync = promisify(execFile);

async function withCleanRecursionDepth<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env[RECURSION_DEPTH_ENV];
  delete process.env[RECURSION_DEPTH_ENV];
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env[RECURSION_DEPTH_ENV];
    } else {
      process.env[RECURSION_DEPTH_ENV] = previous;
    }
  }
}

async function initTempGitProject(): Promise<string> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-step-exec-"));
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["config", "user.name", "Test User"], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], {
    cwd: repoDir,
  });
  await fs.writeFile(
    path.join(repoDir, ".gitignore"),
    ".worktrees/\n.code-orchestrator/runs/\n",
    "utf8",
  );
  await fs.writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

function makeConfig(
  repoRoot: string,
  verifyCommands: string[] = ['node -e "process.exit(0)"'],
  maxRetries = 2,
): OrchestratorConfig {
  return {
    roles: {
      planner: { provider: "agy", model: "mock", effort: "high" },
      implementer: {
        provider: "agy",
        model: "mock",
        effort: "medium",
        retryEffort: "high",
      },
      reviewer: { provider: "agy", model: "mock", effort: "medium" },
    },
    verifyCommands,
    maxRetries,
    maxContextCharacters: 100_000,
    repositoryPath: repoRoot,
  };
}

function mockProvider(
  fn: (schemaName: string, userPrompt: string) => unknown,
): ModelProvider {
  return {
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      const raw = fn(request.schemaName, request.userPrompt);
      return {
        provider: "agy",
        model: "mock",
        rawText: "{}",
        output: request.schema.parse(raw),
      };
    },
  };
}

test("executePlanRun commits each step sequentially and completes after final branch review", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Create modules a and b",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create a.ts",
              expectedFiles: ["a.ts"],
              acceptanceCriteria: ["a.ts exists"],
              dependencies: [],
            },
            {
              id: "step-2",
              description: "Create b.ts",
              expectedFiles: ["b.ts"],
              acceptanceCriteria: ["b.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Create modules a and b",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implCalls: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implCalls.push(userPrompt);
        const activeSection =
          userPrompt
            .split("COMPLETED PRIOR STEPS")[0]
            ?.split("APPROVED PLAN:")[0] ?? "";
        if (/"id":\s*"step-1"/.test(activeSection)) {
          return {
            summary: "Created a.ts",
            changes: [
              {
                operation: "create",
                path: "a.ts",
                content: "export const a = 1;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Created b.ts",
          changes: [
            {
              operation: "create",
              path: "b.ts",
              content: "export const b = 2;\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewPrompts: string[] = [];
      const reviewer = mockProvider((_schemaName, userPrompt) => {
        reviewPrompts.push(userPrompt);
        return {
          decision: "approve",
          summary: "Looks good",
          findings: [],
          requirementCoverage: [
            { requirement: "ok", satisfied: true, explanation: "ok" },
          ],
        };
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
      assert.equal(implCalls.length, 2);
      assert.equal(reviewPrompts.length, 3);
      assert.match(reviewPrompts[2] ?? "", /FULL BRANCH DIFF/);

      await assert.rejects(() => fs.access(path.join(repoDir, "a.ts")));

      const logRes = await execFileAsync(
        "git",
        ["log", "--oneline", res.runState.branch],
        { cwd: repoDir },
      );
      assert.match(logRes.stdout, /step-1/);
      assert.match(logRes.stdout, /step-2/);
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun pauses on blocker without applying changes and resume --note persists decision", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Write config",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create cfg.ts",
              expectedFiles: ["cfg.ts"],
              acceptanceCriteria: ["cfg.ts exists"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Write config",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implementer = mockProvider((_schemaName, userPrompt) => {
        if (!userPrompt.includes("Use JSON format")) {
          return {
            summary: "Need format decision",
            changes: [
              {
                operation: "create",
                path: "should-not-write.ts",
                content: "bad",
              },
            ],
            validationCommands: [],
            concerns: [],
            blocker: {
              reason: "Format unspecified",
              question: "Should config use JSON or TOML?",
            },
          };
        }
        return {
          summary: "Created cfg.ts",
          changes: [
            {
              operation: "create",
              path: "cfg.ts",
              content: "export const fmt = 'json';\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewer = mockProvider(() => ({
        decision: "approve",
        summary: "Looks good",
        findings: [],
        requirementCoverage: [],
      }));

      const providers = { planner: implementer, implementer, reviewer };

      const paused = await executePlanRun({
        config: makeConfig(repoDir),
        planPath,
        providers,
        runId: "run-blocker",
      });

      assert.equal(paused.exitCode, 3);
      assert.equal(paused.runState.status, "paused_on_blocker");
      assert.equal(
        paused.runState.steps[0]?.blockerQuestion,
        "Should config use JSON or TOML?",
      );
      await assert.rejects(() =>
        fs.access(path.join(paused.runState.worktreePath, "should-not-write.ts")),
      );

      const resumed = await resumePlanRun({
        config: makeConfig(repoDir),
        runId: "run-blocker",
        providers,
        note: "Use JSON format",
      });

      assert.equal(resumed.exitCode, 0);
      assert.equal(resumed.runState.status, "completed");

      const updatedPlan = await loadPlanArtifact(planPath);
      assert.equal(updatedPlan.decisions.length, 1);
      assert.equal(
        updatedPlan.decisions[0]?.question,
        "Should config use JSON or TOML?",
      );
      assert.equal(updatedPlan.decisions[0]?.answer, "Use JSON format");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun pauses on requiresApproval, failure preserves prior commit, and --clean-step + final fixup work", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Build gated steps",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create s1.ts",
              expectedFiles: ["s1.ts"],
              acceptanceCriteria: ["s1.ts exists"],
              dependencies: [],
              requiresApproval: true,
            },
            {
              id: "step-2",
              description: "Create s2.ts",
              expectedFiles: ["s2.ts"],
              acceptanceCriteria: ["s2.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Build gated steps",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      let failStep2 = true;
      let finalReviewCount = 0;

      const implementer = mockProvider((_schemaName, userPrompt) => {
        if (userPrompt.includes("FINAL BRANCH REVIEW FIXUP")) {
          return {
            summary: "Fixed s2.ts",
            changes: [
              {
                operation: "update",
                path: "s2.ts",
                content: "export const s2 = 'fixed';\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }

        const activeSection =
          userPrompt
            .split("COMPLETED PRIOR STEPS")[0]
            ?.split("APPROVED PLAN:")[0] ?? "";
        if (/"id":\s*"step-1"/.test(activeSection)) {
          return {
            summary: "Created s1.ts",
            changes: [
              {
                operation: "create",
                path: "s1.ts",
                content: "export const s1 = 1;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }

        return {
          summary: "Created s2.ts",
          changes: [
            {
              operation: "create",
              path: "s2.ts",
              content: failStep2 ? "BROKEN" : "export const s2 = 'ok';\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewer = mockProvider((_schemaName, userPrompt) => {
        if (userPrompt.includes("ACTIVE STEP UNDER REVIEW")) {
          const activeReviewSection =
            userPrompt.split("ACTIVE SKILLS:")[0] ?? "";
          if (/"id":\s*"step-2"/.test(activeReviewSection) && failStep2) {
            return {
              decision: "request_changes",
              summary: "Broken s2",
              findings: [
                {
                  severity: "high",
                  file: "s2.ts",
                  message: "Broken content",
                },
              ],
              requirementCoverage: [],
            };
          }
        }

        if (userPrompt.includes("FULL BRANCH DIFF")) {
          finalReviewCount += 1;
          if (finalReviewCount === 1) {
            return {
              decision: "request_changes",
              summary: "Rename value",
              findings: [
                {
                  severity: "medium",
                  file: "s2.ts",
                  message: "Rename value",
                },
              ],
              requirementCoverage: [],
            };
          }
        }

        return {
          decision: "approve",
          summary: "Looks good",
          findings: [],
          requirementCoverage: [],
        };
      });

      const providers = { planner: implementer, implementer, reviewer };

      const step1Pause = await executePlanRun({
        config: makeConfig(repoDir, undefined, 1),
        planPath,
        providers,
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
            providers,
            approve: false,
          }),
        /--approve/,
      );

      const step2Fail = await resumePlanRun({
        config: makeConfig(repoDir, undefined, 1),
        runId: "run-gate",
        providers,
        approve: true,
      });
      assert.equal(step2Fail.exitCode, 2);
      assert.equal(step2Fail.runState.status, "paused_on_failure");
      assert.equal(
        await fs.readFile(
          path.join(step2Fail.runState.worktreePath, "s2.ts"),
          "utf8",
        ),
        "BROKEN",
      );

      failStep2 = false;
      const completed = await resumePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        runId: "run-gate",
        providers,
        cleanStep: true,
      });
      assert.equal(completed.exitCode, 0);
      assert.equal(completed.runState.status, "completed");

      const persisted = await loadRunState(repoDir, "run-gate");
      assert.equal(persisted.status, "completed");
      assert.equal(
        await fs.readFile(
          path.join(completed.runState.worktreePath, "s2.ts"),
          "utf8",
        ),
        "export const s2 = 'fixed';\n",
      );
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a step with verifyCommands: [] skips project-default verification instead of falling back to it", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Add data-only files without any verification step",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "data-only",
              description: "Create data.json",
              expectedFiles: ["data.json"],
              acceptanceCriteria: ["data.json exists"],
              dependencies: [],
              verifyCommands: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Add data-only files",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implementer = mockProvider(() => ({
        summary: "Created data.json",
        changes: [
          { operation: "create", path: "data.json", content: "{}" },
        ],
        validationCommands: [],
        concerns: [],
      }));
      const reviewer = mockProvider(() => ({
        decision: "approve",
        summary: "Looks good",
        findings: [],
        requirementCoverage: [],
      }));

      // config.verifyCommands is a command that would FAIL if it ran
      const res = await executePlanRun({
        config: makeConfig(repoDir, ['node -e "process.exit(1)"'], 1),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-skip-verify",
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("final branch review uses plan validationCommands instead of failing config.verifyCommands", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Add a data file and verify with a passing command",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "data-only",
              description: "Create data.json",
              expectedFiles: ["data.json"],
              acceptanceCriteria: ["data.json exists"],
              dependencies: [],
              verifyCommands: [],
            },
          ],
          validationCommands: ['node -e "process.exit(0)"'],
        },
        sourceTask: "Add data file",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implementer = mockProvider(() => ({
        summary: "Created data.json",
        changes: [{ operation: "create", path: "data.json", content: "{}" }],
        validationCommands: [],
        concerns: [],
      }));
      const reviewer = mockProvider(() => ({
        decision: "approve",
        summary: "Looks good",
        findings: [],
        requirementCoverage: [],
      }));

      // config.verifyCommands is a FAILING command; plan.validationCommands is passing.
      const res = await executePlanRun({
        config: makeConfig(repoDir, ['node -e "process.exit(1)"'], 1),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-final-verify",
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun enforces ownedPaths, triggers root-cause reassessment on attempt 3, and resume detects scopeDigest drift", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Scoped module creation",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create only owned.ts",
              expectedFiles: ["owned.ts"],
              ownedPaths: ["owned.ts"],
              acceptanceCriteria: ["owned.ts exists"],
              dependencies: [],
              requiresApproval: true,
            },
            {
              id: "step-2",
              description: "Create second.ts",
              expectedFiles: ["second.ts"],
              ownedPaths: ["second.ts"],
              acceptanceCriteria: ["second.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Scoped module creation",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      let implAttempt = 0;
      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        const activeSection =
          userPrompt
            .split("COMPLETED PRIOR STEPS")[0]
            ?.split("APPROVED PLAN:")[0] ?? "";
        if (/"id":\s*"step-2"/.test(activeSection)) {
          return {
            summary: "Created second.ts",
            changes: [
              {
                operation: "create",
                path: "second.ts",
                content: "export const second = 2;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }

        implAttempt += 1;
        if (implAttempt === 1) {
          return {
            summary: "Touched unowned file",
            changes: [
              {
                operation: "create",
                path: "unowned.ts",
                content: "export const bad = true;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        if (implAttempt === 2) {
          return {
            summary: "Still missing export",
            changes: [
              {
                operation: "create",
                path: "owned.ts",
                content: "export const owned = 0;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Fixed owned.ts after reassessment",
          changes: [
            {
              operation: "create",
              path: "owned.ts",
              content: "export const owned = 1;\n",
            },
          ],
          validationCommands: [],
          concerns: [],
          rootCauseReassessment:
            "Attempt 1 violated ownedPaths; attempt 2 exported wrong value.",
        };
      });

      const reviewer = mockProvider((_schemaName, userPrompt) => {
        if (
          userPrompt.includes("ACTIVE STEP UNDER REVIEW") &&
          userPrompt.includes("export const owned = 0;")
        ) {
          return {
            decision: "request_changes",
            summary: "owned must equal 1",
            findings: [
              {
                severity: "high",
                file: "owned.ts",
                message: "Expected owned = 1",
              },
            ],
            requirementCoverage: [],
          };
        }
        return {
          decision: "approve",
          summary: "Looks good",
          findings: [],
          requirementCoverage: [],
        };
      });

      const providers = { planner: implementer, implementer, reviewer };

      const paused = await executePlanRun({
        config: makeConfig(repoDir, undefined, 3),
        planPath,
        providers,
        runId: "run-scope",
      });

      assert.equal(paused.exitCode, 3);
      assert.equal(paused.runState.status, "paused_for_approval");
      assert.equal(implAttempt, 3);
      assert.match(implPrompts[1] ?? "", /SCOPE VIOLATION ERROR/);
      assert.match(implPrompts[2] ?? "", /ROOT-CAUSE REASSESSMENT REQUIRED/);
      assert.equal(
        paused.runState.steps[0]?.reassessmentSummary,
        "Attempt 1 violated ownedPaths; attempt 2 exported wrong value.",
      );
      await assert.rejects(() =>
        fs.access(path.join(paused.runState.worktreePath, "unowned.ts")),
      );

      // Mutate plan objective -> scopeDigest changes
      const editedPlan = await loadPlanArtifact(planPath);
      editedPlan.objective = "Modified objective after approval";
      await savePlanArtifact(repoDir, editedPlan);

      // Note: run-scope is paused_for_approval, and even if running/paused_on_failure, scope drift requires --approve
      const persisted = await loadRunState(repoDir, "run-scope");
      assert.ok(persisted.approvedScopeDigest);

      await assert.rejects(
        () =>
          resumePlanRun({
            config: makeConfig(repoDir, undefined, 3),
            runId: "run-scope",
            providers,
            approve: false,
          }),
        /--approve/,
      );

      const resumed = await resumePlanRun({
        config: makeConfig(repoDir, undefined, 3),
        runId: "run-scope",
        providers,
        approve: true,
      });
      assert.equal(resumed.exitCode, 0);
      assert.equal(resumed.runState.status, "completed");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
