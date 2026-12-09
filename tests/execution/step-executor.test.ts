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
import { learnMemory, queryMemory } from "../../src/memory/store.js";
import type { GarfRunner } from "../../src/repository/symbol-context.js";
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
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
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
        requirementCoverage: [
          { requirement: "ok", satisfied: true, explanation: "ok" },
        ],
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
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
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
          requirementCoverage: [
            { requirement: "ok", satisfied: true, explanation: "ok" },
          ],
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
        requirementCoverage: [
          { requirement: "ok", satisfied: true, explanation: "ok" },
        ],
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
        requirementCoverage: [
          { requirement: "ok", satisfied: true, explanation: "ok" },
        ],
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
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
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
          requirementCoverage: [
            { requirement: "ok", satisfied: true, explanation: "ok" },
          ],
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

test("executePlanRun enforces DoD gate on reviewer approval and scopes implementer context via contextFiles", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "src", "shared.ts"),
        "export const SHARED_CONST = 42;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "src", "unrelated.ts"),
        "export const UNRELATED_MARKER = 'SECRET_UNRELATED_BODY';\n",
        "utf8",
      );
      await execFileAsync("git", ["add", "."], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "add src files"], {
        cwd: repoDir,
      });

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Create consumer.ts using shared.ts",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create consumer.ts",
              expectedFiles: ["src/consumer.ts"],
              ownedPaths: ["src/consumer.ts"],
              contextFiles: ["src/shared.ts"],
              acceptanceCriteria: ["consumer.ts exports SHARED_CONST", "typed cleanly"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Create consumer.ts",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        return {
          summary: "Created consumer.ts",
          changes: [
            {
              operation: "create",
              path: "src/consumer.ts",
              content: "import { SHARED_CONST } from './shared.js';\nexport const out = SHARED_CONST;\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      let reviewCall = 0;
      const reviewer = mockProvider((_schemaName, userPrompt) => {
        if (userPrompt.includes("ACTIVE STEP UNDER REVIEW")) {
          reviewCall += 1;
          if (reviewCall === 1) {
            // Reviewer says "approve" but fails to satisfy all DoD criteria
            return {
              decision: "approve",
              summary: "Premature approve",
              findings: [],
              requirementCoverage: [
                {
                  requirement: "consumer.ts exports SHARED_CONST",
                  satisfied: false,
                  explanation: "Missing export",
                },
              ],
            };
          }
          return {
            decision: "approve",
            summary: "All DoD met",
            findings: [],
            requirementCoverage: [
              {
                requirement: "consumer.ts exports SHARED_CONST",
                satisfied: true,
                explanation: "Exported",
              },
              {
                requirement: "typed cleanly",
                satisfied: true,
                explanation: "Valid TS",
              },
            ],
          };
        }

        return {
          decision: "approve",
          summary: "Branch approved",
          findings: [],
          requirementCoverage: [
            { requirement: "overall", satisfied: true, explanation: "ok" },
          ],
        };
      });

      const res = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-dod-scoped",
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");
      // First reviewer "approve" was rejected by DoD gate, triggering attempt 2
      assert.equal(reviewCall, 2);
      assert.equal(implPrompts.length, 2);
      assert.match(implPrompts[1] ?? "", /DoD gate rejected approval/);

      // Step-scoped context included shared.ts body + file tree, NOT unrelated.ts body
      assert.match(implPrompts[0] ?? "", /SHARED_CONST = 42/);
      assert.match(implPrompts[0] ?? "", /REPOSITORY FILE TREE/);
      assert.equal(
        (implPrompts[0] ?? "").includes("SECRET_UNRELATED_BODY"),
        false,
      );
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun injects per-step memory and garf edges, and persists candidateLessons without overwriting verified memory", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "src", "service.ts"),
        "export function computeTax(n: number): number {\n  return n * 0.1;\n}\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "src", "caller.ts"),
        "import { computeTax } from './service.js';\nexport const total = computeTax(100);\n",
        "utf8",
      );
      await execFileAsync("git", ["add", "."], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "add service and caller"], {
        cwd: repoDir,
      });

      // Pre-seed one verified lesson matching src/service.ts
      await learnMemory(repoDir, {
        domain: "billing-tax",
        id: "existing-verified-rule",
        summary: "Always round tax to 2 decimals.",
        sourceFiles: ["src/service.ts"],
        keywords: ["tax", "computeTax"],
        status: "verified",
        evidence: "Verified against billing spec.",
      });

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Update computeTax formula",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Update computeTax in src/service.ts",
              expectedFiles: ["src/service.ts"],
              ownedPaths: ["src/service.ts"],
              acceptanceCriteria: ["computeTax updated"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Update computeTax formula",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        return {
          summary: "Updated computeTax",
          changes: [
            {
              operation: "update",
              path: "src/service.ts",
              content:
                "export function computeTax(n: number): number {\n  return Math.round(n * 10) / 100;\n}\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewPrompts: string[] = [];
      const reviewer = mockProvider((_schemaName, userPrompt) => {
        reviewPrompts.push(userPrompt);
        if (userPrompt.includes("FULL BRANCH DIFF")) {
          return {
            decision: "approve",
            summary: "Branch approved",
            findings: [],
            requirementCoverage: [
              { requirement: "overall", satisfied: true, explanation: "ok" },
            ],
            candidateLessons: [
              {
                domain: "billing-tax",
                id: "existing-verified-rule",
                summary: "Attempted overwrite of verified rule should be ignored.",
                sourceFiles: ["src/service.ts"],
                keywords: ["tax"],
              },
              {
                domain: "billing-tax",
                id: "caller-rounding-contract",
                summary: "src/caller.ts consumes computeTax directly and expects rounded cents.",
                sourceFiles: ["src/service.ts", "src/caller.ts"],
                keywords: ["computeTax", "rounding"],
              },
            ],
          };
        }
        return {
          decision: "approve",
          summary: "Step approved",
          findings: [],
          requirementCoverage: [
            { requirement: "computeTax updated", satisfied: true, explanation: "ok" },
          ],
        };
      });

      const garfRunner: GarfRunner = async (args, opts) => {
        if (args[0] === "index") {
          const outRel = args[args.indexOf("-o") + 1]!;
          await fs.writeFile(path.join(opts.cwd, outRel), "{}", "utf8");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            matches: [
              {
                symbol: {
                  id: "fn:computeTax",
                  file: "src/service.ts",
                  line: 1,
                  signature: "function computeTax(n: number): number",
                },
                edges: [
                  {
                    source: "var:total",
                    target: "fn:computeTax",
                    kind: "calls",
                    file: "src/caller.ts",
                    line: 2,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      };

      const res = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-mem-garf",
        garfRunner,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");

      // Step memory + Garf edges injected into both Implementer and Step Reviewer
      assert.match(implPrompts[0] ?? "", /STEP MEMORY \(NAVIGATION ONLY/);
      assert.match(implPrompts[0] ?? "", /Always round tax to 2 decimals/);
      assert.match(implPrompts[0] ?? "", /SYMBOL & RELATIONSHIP EDGES/);
      assert.match(implPrompts[0] ?? "", /REL incoming calls: src\/caller\.ts:2/);
      assert.match(reviewPrompts[0] ?? "", /STEP MEMORY \(NAVIGATION ONLY/);
      assert.match(reviewPrompts[0] ?? "", /REL incoming calls: src\/caller\.ts:2/);

      // Candidate lesson persisted, verified lesson preserved
      assert.deepEqual(res.runState.learnedCandidates, [
        { domain: "billing-tax", id: "caller-rounding-contract" },
      ]);
      const mem = await queryMemory(repoDir, { topic: "billing-tax" });
      const lessons = mem.domains[0]?.lessons ?? [];
      const existingVerified = lessons.find(
        (l) => l.lesson.id === "existing-verified-rule",
      );
      const newCandidate = lessons.find(
        (l) => l.lesson.id === "caller-rounding-contract",
      );
      assert.equal(existingVerified?.lesson.status, "verified");
      assert.equal(
        existingVerified?.lesson.summary,
        "Always round tax to 2 decimals.",
      );
      assert.equal(newCandidate?.lesson.status, "candidate");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun routes per-step and per-role skills and excludes garf-index.json from diffs and commits", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      await fs.mkdir(path.join(repoDir, ".skills", "backend-api"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repoDir, ".skills", "backend-api", "SKILL.md"),
        "---\nname: backend-api\nroles: [planner, implementer]\ndescription: Backend API skill\n---\n\nBACKEND_SKILL_MARKER\n",
        "utf8",
      );
      await fs.mkdir(path.join(repoDir, ".skills", "ui-guide"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repoDir, ".skills", "ui-guide", "SKILL.md"),
        "---\nname: ui-guide\nroles: [implementer]\ndescription: UI guide skill\n---\n\nUI_SKILL_MARKER\n",
        "utf8",
      );
      await fs.mkdir(path.join(repoDir, ".skills", "code-review"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repoDir, ".skills", "code-review", "SKILL.md"),
        "---\nname: code-review\nroles: [reviewer]\ndescription: Code review skill\n---\n\nREVIEW_SKILL_MARKER\n",
        "utf8",
      );
      await execFileAsync("git", ["add", "."], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "add role skills"], {
        cwd: repoDir,
      });

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Test per-step and per-role skill routing",
          assumptions: [],
          risks: [],
          selectedSkills: ["backend-api"],
          reviewSkills: ["code-review"],
          steps: [
            {
              id: "step-1",
              description: "Create backend file",
              expectedFiles: ["be.ts"],
              ownedPaths: ["be.ts"],
              skills: ["backend-api"],
              reviewSkills: ["code-review"],
              acceptanceCriteria: ["be.ts exists"],
              dependencies: [],
            },
            {
              id: "step-2",
              description: "Create UI file",
              expectedFiles: ["ui.ts"],
              ownedPaths: ["ui.ts"],
              skills: ["ui-guide"],
              acceptanceCriteria: ["ui.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Skill routing test",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        const activeSection =
          userPrompt
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
        if (/"id":\s*"step-1"/.test(activeSection)) {
          return {
            summary: "Created be.ts",
            changes: [
              {
                operation: "create",
                path: "be.ts",
                content: "export const be = 1;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Created ui.ts",
          changes: [
            {
              operation: "create",
              path: "ui.ts",
              content: "export const ui = 2;\n",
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
          summary: "Approved",
          findings: [],
          requirementCoverage: [
            { requirement: "ok", satisfied: true, explanation: "ok" },
          ],
        };
      });

      const garfRunner: GarfRunner = async (args, opts) => {
        if (args[0] === "index") {
          const outRel = args[args.indexOf("-o") + 1]!;
          await fs.mkdir(path.dirname(path.join(opts.cwd, outRel)), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(opts.cwd, outRel),
            '{"cached":"SHOULD_NEVER_COMMIT"}',
            "utf8",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ matches: [] }), stderr: "" };
      };

      const res = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-skill-routing",
        garfRunner,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");

      // Step 1 implementer gets backend-api ONLY (not code-review)
      assert.match(implPrompts[0] ?? "", /BACKEND_SKILL_MARKER/);
      assert.equal((implPrompts[0] ?? "").includes("REVIEW_SKILL_MARKER"), false);
      assert.equal((implPrompts[0] ?? "").includes("UI_SKILL_MARKER"), false);

      // Step 2 implementer gets ui-guide ONLY (not backend-api)
      assert.match(implPrompts[1] ?? "", /UI_SKILL_MARKER/);
      assert.equal((implPrompts[1] ?? "").includes("BACKEND_SKILL_MARKER"), false);

      // Step 1, Step 2, and Final Branch Reviewers get code-review ONLY (not backend-api)
      assert.match(reviewPrompts[0] ?? "", /REVIEW_SKILL_MARKER/);
      assert.equal((reviewPrompts[0] ?? "").includes("BACKEND_SKILL_MARKER"), false);
      assert.match(reviewPrompts[1] ?? "", /REVIEW_SKILL_MARKER/);
      assert.match(reviewPrompts[2] ?? "", /REVIEW_SKILL_MARKER/);

      // Ensure garf-index.json never appeared in diffs or commits
      assert.equal(
        (reviewPrompts[2] ?? "").includes("SHOULD_NEVER_COMMIT"),
        false,
      );
      const changedFiles = await execFileAsync(
        "git",
        ["diff", "--name-only", `${res.runState.baseCommit}..${res.runState.branch}`],
        { cwd: repoDir },
      );
      assert.equal(changedFiles.stdout.includes("garf-index.json"), false);
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun with worktree.enabled=false edits current branch directly with zero commits and blocks --clean-step", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const headBefore = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
      ).stdout.trim();
      const branchBefore = (
        await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: repoDir,
        })
      ).stdout.trim();

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Direct-branch edit without worktree or commits",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create direct.ts",
              expectedFiles: ["direct.ts"],
              ownedPaths: ["direct.ts"],
              acceptanceCriteria: ["direct.ts exists"],
              dependencies: [],
              requiresApproval: true,
            },
            {
              id: "step-2",
              description: "Create direct2.ts",
              expectedFiles: ["direct2.ts"],
              ownedPaths: ["direct2.ts"],
              acceptanceCriteria: ["direct2.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Direct branch edit",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implementer = mockProvider((_schemaName, userPrompt) => {
        const activeSection =
          userPrompt
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
        if (/"id":\s*"step-1"/.test(activeSection)) {
          return {
            summary: "Created direct.ts",
            changes: [
              {
                operation: "create",
                path: "direct.ts",
                content: "export const direct = 1;\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Created direct2.ts",
          changes: [
            {
              operation: "create",
              path: "direct2.ts",
              content: "export const direct2 = 2;\n",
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
        requirementCoverage: [
          { requirement: "ok", satisfied: true, explanation: "ok" },
        ],
      }));

      const directConfig: OrchestratorConfig = {
        ...makeConfig(repoDir),
        worktree: { enabled: false },
      };
      const providers = { planner: implementer, implementer, reviewer };

      const paused = await executePlanRun({
        config: directConfig,
        planPath,
        providers,
        runId: "run-direct",
      });

      assert.equal(paused.exitCode, 3);
      assert.equal(paused.runState.worktreeEnabled, false);
      assert.equal(paused.runState.worktreePath, repoDir);
      assert.equal(paused.runState.branch, branchBefore);
      assert.equal(paused.runState.steps[0]?.commitHash, undefined);
      await assert.rejects(() => fs.access(path.join(repoDir, ".worktrees")));
      assert.equal(
        await fs.readFile(path.join(repoDir, "direct.ts"), "utf8"),
        "export const direct = 1;\n",
      );

      // --clean-step must refuse when worktreeEnabled is false
      await assert.rejects(
        () =>
          resumePlanRun({
            config: directConfig,
            runId: "run-direct",
            providers,
            approve: true,
            cleanStep: true,
          }),
        /Cannot use --clean-step when worktree mode is disabled/,
      );

      const completed = await resumePlanRun({
        config: directConfig,
        runId: "run-direct",
        providers,
        approve: true,
      });
      assert.equal(completed.exitCode, 0);
      assert.equal(completed.runState.status, "completed");
      assert.equal(completed.runState.steps[1]?.commitHash, undefined);

      // Files are on disk in repoDir, HEAD is unchanged (zero commits created)
      assert.equal(
        await fs.readFile(path.join(repoDir, "direct2.ts"), "utf8"),
        "export const direct2 = 2;\n",
      );
      const headAfter = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
      ).stdout.trim();
      assert.equal(headAfter, headBefore);
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun retries patch mismatch with CHANGE APPLICATION ERROR", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      await fs.writeFile(
        path.join(repoDir, "target.ts"),
        "export const value = 1;\n",
        "utf8",
      );
      await execFileAsync("git", ["add", "target.ts"], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "add target.ts"], {
        cwd: repoDir,
      });

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Patch target.ts",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Update value in target.ts",
              expectedFiles: ["target.ts"],
              ownedPaths: ["target.ts"],
              acceptanceCriteria: ["target.ts exports value = 2"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Patch target.ts",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        if (implPrompts.length === 1) {
          return {
            summary: "Patch with non-matching search",
            changes: [
              {
                operation: "patch",
                path: "target.ts",
                hunks: [
                  {
                    search: "NON_EXISTENT_SEARCH_LINE",
                    replace: "export const value = 2;",
                  },
                ],
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Patch target.ts cleanly",
          changes: [
            {
              operation: "patch",
              path: "target.ts",
              hunks: [
                {
                  search: "export const value = 1;",
                  replace: "export const value = 2;",
                },
              ],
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
        requirementCoverage: [
          { requirement: "target.ts exports value = 2", satisfied: true, explanation: "ok" },
        ],
      }));

      const res = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-patch-retry",
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");
      assert.equal(implPrompts.length, 2);
      assert.match(implPrompts[1] ?? "", /CHANGE APPLICATION ERROR/);
      assert.doesNotMatch(implPrompts[1] ?? "", /SCOPE VIOLATION ERROR/);
      assert.equal(
        await fs.readFile(
          path.join(res.runState.worktreePath, "target.ts"),
          "utf8",
        ),
        "export const value = 2;\n",
      );
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("runFinalBranchReview enforces unionOwnedPaths and recovers from out-of-scope fixups via SCOPE VIOLATION ERROR", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Enforce union ownedPaths during final fixup",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "step-1",
              description: "Create a.ts",
              expectedFiles: ["a.ts"],
              ownedPaths: ["a.ts"],
              acceptanceCriteria: ["a.ts exists"],
              dependencies: [],
            },
            {
              id: "step-2",
              description: "Create b.ts",
              expectedFiles: ["b.ts"],
              ownedPaths: ["b.ts"],
              acceptanceCriteria: ["b.ts exists"],
              dependencies: ["step-1"],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Final fixup scope",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const fixupPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        if (userPrompt.includes("FINAL BRANCH REVIEW FIXUP")) {
          fixupPrompts.push(userPrompt);
          if (fixupPrompts.length === 1) {
            return {
              summary: "Attempted out-of-scope fixup",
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
          return {
            summary: "Fixed b.ts within unionOwnedPaths",
            changes: [
              {
                operation: "update",
                path: "b.ts",
                content: "export const b = 'fixed';\n",
              },
            ],
            validationCommands: [],
            concerns: [],
          };
        }

        const activeSection =
          userPrompt
            .split("ACTIVE STEP")[1]
            ?.split("COMPLETED PRIOR STEPS")[0]
            ?.split("REPOSITORY CONTEXT:")[0] ?? "";
        if (/"id":\s*"step-1"/.test(activeSection)) {
          return {
            summary: "Created a.ts",
            changes: [
              { operation: "create", path: "a.ts", content: "export const a = 1;\n" },
            ],
            validationCommands: [],
            concerns: [],
          };
        }
        return {
          summary: "Created b.ts",
          changes: [
            { operation: "create", path: "b.ts", content: "export const b = 2;\n" },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      let finalReviewCount = 0;
      const reviewer = mockProvider((_schemaName, userPrompt) => {
        if (userPrompt.includes("FULL BRANCH DIFF")) {
          finalReviewCount += 1;
          if (finalReviewCount === 1) {
            return {
              decision: "request_changes",
              summary: "Update b.ts",
              findings: [
                { severity: "medium", file: "b.ts", message: "Fix b value" },
              ],
              requirementCoverage: [],
            };
          }
        }
        return {
          decision: "approve",
          summary: "Approved",
          findings: [],
          requirementCoverage: [
            { requirement: "ok", satisfied: true, explanation: "ok" },
          ],
        };
      });

      const res = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-final-fixup-scope",
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.runState.status, "completed");
      assert.equal(fixupPrompts.length, 2);
      assert.match(
        fixupPrompts[0] ?? "",
        /DECLARED OWNED PATHS[\s\S]*- a\.ts[\s\S]*- b\.ts/,
      );
      assert.match(fixupPrompts[1] ?? "", /SCOPE VIOLATION ERROR/);
      await assert.rejects(() =>
        fs.access(path.join(res.runState.worktreePath, "unowned.ts")),
      );
      assert.equal(
        await fs.readFile(
          path.join(res.runState.worktreePath, "b.ts"),
          "utf8",
        ),
        "export const b = 'fixed';\n",
      );
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("resumePlanRun expands active step ownedPaths via allowPaths with --approve and unblocks scope blocker", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Record discovery evidence",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "discover",
              description: "Create discovery evidence packet",
              expectedFiles: [],
              ownedPaths: [],
              acceptanceCriteria: ["Evidence packet written"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Record discovery evidence",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      let implCalls = 0;
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        implCalls += 1;
        if (implCalls === 1) {
          return {
            summary: "Scope blocked on empty ownedPaths",
            changes: [],
            validationCommands: [],
            concerns: [],
            blocker: {
              reason: "ownedPaths is empty",
              question: "Allow .code-orchestrator/discovery to write evidence.md?",
            },
          };
        }
        return {
          summary: "Created discovery evidence packet",
          changes: [
            {
              operation: "create",
              path: ".code-orchestrator/discovery/evidence.md",
              content: "# Discovery Evidence\nVerified.\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewer = mockProvider(() => ({
        decision: "approve",
        summary: "Approved",
        findings: [],
        requirementCoverage: [
          {
            requirement: "Evidence packet written",
            satisfied: true,
            explanation: "Created evidence.md",
          },
        ],
      }));

      const firstRes = await executePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-allow-path",
      });
      assert.equal(firstRes.exitCode, 3);
      assert.equal(firstRes.runState.status, "paused_on_blocker");

      await assert.rejects(
        () =>
          resumePlanRun({
            config: makeConfig(repoDir, undefined, 2),
            runId: "run-allow-path",
            providers: { planner: implementer, implementer, reviewer },
            allowPaths: [".code-orchestrator/discovery"],
            approve: false,
          }),
        /--approve/,
      );

      await assert.rejects(
        () =>
          resumePlanRun({
            config: makeConfig(repoDir, undefined, 2),
            runId: "run-allow-path",
            providers: { planner: implementer, implementer, reviewer },
            allowPaths: [".code-orchestrator/discovery/**"],
            approve: true,
          }),
        /not globs/,
      );

      const resumed = await resumePlanRun({
        config: makeConfig(repoDir, undefined, 2),
        runId: "run-allow-path",
        providers: { planner: implementer, implementer, reviewer },
        allowPaths: [".code-orchestrator/discovery"],
        approve: true,
      });

      assert.equal(resumed.exitCode, 0);
      assert.equal(resumed.runState.status, "completed");
      assert.match(
        implPrompts[1] ?? "",
        /DECLARED OWNED PATHS[\s\S]*- \.code-orchestrator\/discovery/,
      );

      const savedPlan = await loadPlanArtifact(planPath);
      assert.deepEqual(savedPlan.steps[0]?.ownedPaths, [
        ".code-orchestrator/discovery",
      ]);
      assert.equal(resumed.runState.approvedScopeDigest, savedPlan.scopeDigest);
      assert.equal(
        await fs.readFile(
          path.join(
            resumed.runState.worktreePath,
            ".code-orchestrator",
            "discovery",
            "evidence.md",
          ),
          "utf8",
        ),
        "# Discovery Evidence\nVerified.\n",
      );
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("executePlanRun prioritizes ownedPaths and expectedFiles (including dot-dirs and .sql) over broad contextFiles", async () => {
  const repoDir = await initTempGitProject();

  try {
    await withCleanRecursionDepth(async () => {
      await fs.mkdir(path.join(repoDir, ".code-orchestrator", "discovery"), {
        recursive: true,
      });
      await fs.mkdir(path.join(repoDir, "client"), { recursive: true });
      await fs.mkdir(path.join(repoDir, "database"), { recursive: true });

      await fs.writeFile(
        path.join(repoDir, ".code-orchestrator", "discovery", "evidence.md"),
        "# Existing Discovery\nEXISTING_EVIDENCE_IN_PROMPT\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "client", "README.md"),
        `# Client README\n${"R".repeat(1500)}\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "client", "big1.tsx"),
        `export const big1 = "${"C".repeat(1500)}";\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "client", "big2.tsx"),
        `export const big2 = "${"D".repeat(1500)}";\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(repoDir, "database", "SeedDatabase.sql"),
        "CREATE TABLE ContractItem (Id INT);\n",
        "utf8",
      );

      await execFileAsync("git", ["add", "."], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "add seed and client"], {
        cwd: repoDir,
      });

      const plan = createPlanArtifact({
        taskPlan: {
          objective: "Update discovery evidence with schema info",
          assumptions: [],
          risks: [],
          selectedSkills: [],
          steps: [
            {
              id: "discover",
              description: "Update evidence packet",
              expectedFiles: [".code-orchestrator/discovery/evidence.md"],
              ownedPaths: [".code-orchestrator/discovery"],
              contextFiles: ["client", "database"],
              acceptanceCriteria: ["Evidence packet updated"],
              dependencies: [],
            },
          ],
          validationCommands: [],
        },
        sourceTask: "Update discovery evidence with schema info",
        status: "approved",
      });
      const planPath = await savePlanArtifact(repoDir, plan);

      const implPrompts: string[] = [];
      const implementer = mockProvider((_schemaName, userPrompt) => {
        implPrompts.push(userPrompt);
        return {
          summary: "Updated evidence packet",
          changes: [
            {
              operation: "update",
              path: ".code-orchestrator/discovery/evidence.md",
              content:
                "# Existing Discovery\nEXISTING_EVIDENCE_IN_PROMPT\n- Added ContractItem\n",
            },
          ],
          validationCommands: [],
          concerns: [],
        };
      });

      const reviewer = mockProvider(() => ({
        decision: "approve",
        summary: "Approved",
        findings: [],
        requirementCoverage: [
          {
            requirement: "Evidence packet updated",
            satisfied: true,
            explanation: "Updated evidence.md",
          },
        ],
      }));

      const cfg = makeConfig(repoDir, undefined, 2);
      cfg.maxContextCharacters = 3_000;

      const res = await executePlanRun({
        config: cfg,
        planPath,
        providers: { planner: implementer, implementer, reviewer },
        runId: "run-priority-context",
      });

      assert.equal(res.exitCode, 0);
      assert.match(implPrompts[0] ?? "", /EXISTING_EVIDENCE_IN_PROMPT/);
      assert.match(implPrompts[0] ?? "", /CREATE TABLE ContractItem/);
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
