import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";

import { runCli } from "../../src/index.js";
import { runPlanCommandHeadless } from "../../src/orchestrator.js";
import {
  formatHeadlessPlanJson,
  runHeadlessPlan,
} from "../../src/planning/interview.js";
import { compileSpecToPlanHeadless } from "../../src/planning/spec-compiler.js";
import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";
import type { ClarificationRound } from "../../src/schemas/plan.js";

function makePlannerProvider(
  clarificationResponse: ClarificationRound = {
    needsClarification: false,
    rationale: "Requirements are clear.",
    questions: [],
  },
): ModelProvider & {
  getPlanCalls(): number;
  getClarifyCalls(): number;
} {
  let planCalls = 0;
  let clarifyCalls = 0;

  return {
    getPlanCalls(): number {
      return planCalls;
    },
    getClarifyCalls(): number {
      return clarifyCalls;
    },
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      if (request.schemaName === "clarification_round") {
        clarifyCalls += 1;
        return {
          provider: "agy",
          model: "mock-planner",
          output: request.schema.parse(clarificationResponse),
          rawText: JSON.stringify(clarificationResponse),
        };
      }

      planCalls += 1;
      const rawOutput = {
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
      };

      return {
        provider: "agy",
        model: "mock-planner",
        output: request.schema.parse(rawOutput),
        rawText: JSON.stringify(rawOutput),
      };
    },
  };
}

test("runHeadlessPlan returns needs_clarification without calling createPlan or writing a plan file", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-clarify-"));

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider({
      needsClarification: true,
      rationale: "Target runtime is ambiguous.",
      questions: [
        {
          id: "q1",
          question: "Which runtime should be targeted?",
          options: ["Node 20", "Deno"],
          recommendedOption: "Node 20",
        },
      ],
    });

    const res = await runHeadlessPlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(res.action, "needs_clarification");
    assert.equal(res.needsClarification, true);
    assert.equal(res.rationale, "Target runtime is ambiguous.");
    assert.equal(res.questions.length, 1);
    assert.equal(res.questions[0]?.id, "q1");
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 0);

    await assert.rejects(
      fs.access(path.join(tempRoot, ".code-orchestrator", "plans")),
    );

    const jsonPayload = JSON.parse(formatHeadlessPlanJson(res)) as {
      action: string;
      needsClarification: boolean;
      rationale: string;
      questions: Array<{ id: string }>;
    };
    assert.equal(jsonPayload.action, "needs_clarification");
    assert.equal(jsonPayload.needsClarification, true);
    assert.equal(jsonPayload.rationale, "Target runtime is ambiguous.");
    assert.equal(jsonPayload.questions[0]?.id, "q1");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runHeadlessPlan produces a draft artifact by default with decisions flowing through and clean JSON output", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-"));
  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider();

    const decisions = [
      {
        question: "Which language?",
        answer: "TypeScript",
        decidedAt: new Date().toISOString(),
      },
    ];

    const res = await runHeadlessPlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      specContent: "# Spec\nBuild module X.\n",
      decisions,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(logged.length, 0);
    assert.equal(res.action, "draft");
    assert.equal(res.needsClarification, false);
    assert.equal(res.rationale, "Requirements are clear.");
    assert.deepEqual(res.questions, []);
    assert.equal(res.plan.status, "draft");
    assert.equal(res.plan.decisions.length, 1);
    assert.equal(res.plan.decisions[0]?.answer, "TypeScript");
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 1);
    assert.ok(res.planPath);

    const saved = await fs.readFile(res.planPath, "utf8");
    assert.match(saved, /"status": "draft"/);

    const jsonPayload = JSON.parse(formatHeadlessPlanJson(res)) as {
      action: string;
      needsClarification: boolean;
      planPath: string;
      planId: string;
      status: string;
      stepCount: number;
      plan: { id: string };
    };
    assert.equal(jsonPayload.action, "draft");
    assert.equal(jsonPayload.needsClarification, false);
    assert.equal(jsonPayload.planPath, res.planPath);
    assert.equal(jsonPayload.planId, res.plan.id);
    assert.equal(jsonPayload.status, "draft");
    assert.equal(jsonPayload.stepCount, 1);
    assert.equal(jsonPayload.plan.id, res.plan.id);
  } finally {
    console.log = originalLog;
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runHeadlessPlan returns approved when autoApprove is true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-autoapprove-"));

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider();

    const res = await runHeadlessPlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      autoApprove: true,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(res.action, "approved");
    assert.equal(res.plan.status, "approved");
    const saved = await fs.readFile(res.planPath, "utf8");
    assert.match(saved, /"status": "approved"/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runHeadlessPlan skips clarification when skipClarification is true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-skip-"));

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider({
      needsClarification: true,
      rationale: "Would ask if not skipped.",
      questions: [
        {
          id: "q1",
          question: "Should not be asked?",
        },
      ],
    });

    const res = await runHeadlessPlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      skipClarification: true,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(res.action, "draft");
    assert.equal(res.needsClarification, false);
    assert.equal(provider.getClarifyCalls(), 0);
    assert.equal(provider.getPlanCalls(), 1);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("compileSpecToPlanHeadless reads a spec file and sets sourceSpecPath", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-spec-"));

  try {
    const specPath = "spec.md";
    await fs.writeFile(
      path.join(tempRoot, specPath),
      "# Spec\nBuild module X.\n",
      "utf8",
    );
    const provider = makePlannerProvider();

    const res = await compileSpecToPlanHeadless({
      projectRoot: tempRoot,
      specPath,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(res.action, "draft");
    assert.equal(res.needsClarification, false);
    assert.equal(res.plan.status, "draft");
    assert.equal(res.plan.sourceSpecPath, specPath);
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 1);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runHeadlessPlan proceeds to plan when needsClarification is true with empty questions", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-emptyq-"));

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider({
      needsClarification: true,
      rationale: "Ambiguous without concrete questions.",
      questions: [],
    });

    const res = await runHeadlessPlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
    });

    assert.equal(res.action, "draft");
    assert.equal(res.needsClarification, false);
    assert.equal(
      res.rationale,
      "Planner flagged clarification without questions; proceeding to plan.",
    );
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 1);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runCli plan --headless emits single valid JSON object and exit code 0 for needsClarification: true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-headless-clarify-"));
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-home-"));
  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider({
      needsClarification: true,
      rationale: "Need target environment.",
      questions: [
        {
          id: "env",
          question: "Which Node version?",
          options: ["20", "22"],
          recommendedOption: "20",
        },
      ],
    });

    const exitCode = await runCli(["plan", "--headless", "Build feature"], {
      runPlanCommandHeadless: (opts) =>
        runPlanCommandHeadless({
          ...opts,
          projectRoot: tempRoot,
          homeDir: tempHome,
          plannerProvider: provider,
        }),
    });

    assert.equal(exitCode, 0);
    assert.equal(logged.length, 1);
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 0);

    const payload = JSON.parse(logged[0]!) as {
      action: string;
      needsClarification: boolean;
      rationale: string;
      questions: Array<{ id: string }>;
    };
    assert.equal(payload.action, "needs_clarification");
    assert.equal(payload.needsClarification, true);
    assert.equal(payload.rationale, "Need target environment.");
    assert.equal(payload.questions[0]?.id, "env");

    await assert.rejects(
      fs.access(path.join(tempRoot, ".code-orchestrator", "plans")),
    );
  } finally {
    console.log = originalLog;
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("runCli plan --headless emits single valid JSON object and exit code 0 for draft outcome by default", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-headless-ok-"));
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-home-"));
  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider();

    const exitCode = await runCli(["plan", "--headless", "Build feature"], {
      runPlanCommandHeadless: (opts) =>
        runPlanCommandHeadless({
          ...opts,
          projectRoot: tempRoot,
          homeDir: tempHome,
          plannerProvider: provider,
        }),
    });

    assert.equal(exitCode, 0);
    assert.equal(logged.length, 1);
    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(provider.getPlanCalls(), 1);

    const payload = JSON.parse(logged[0]!) as {
      action: string;
      needsClarification: boolean;
      rationale: string;
      questions: unknown[];
      planPath: string;
      planId: string;
      status: string;
      stepCount: number;
      plan: { id: string; status: string };
    };
    assert.equal(payload.action, "draft");
    assert.equal(payload.needsClarification, false);
    assert.equal(payload.rationale, "Requirements are clear.");
    assert.deepEqual(payload.questions, []);
    assert.ok(payload.planPath);
    assert.equal(payload.planId, payload.plan.id);
    assert.equal(payload.status, "draft");
    assert.equal(payload.stepCount, 1);

    const saved = await fs.readFile(payload.planPath, "utf8");
    assert.match(saved, /"status": "draft"/);

    // Approve via `plan approve <planPath> --json`
    const approveLogs: string[] = [];
    const approveExit = await runCli(
      ["plan", "approve", payload.planPath, "--json"],
      {
        projectRoot: tempRoot,
        log: (text) => approveLogs.push(text),
      },
    );
    assert.equal(approveExit, 0);
    assert.equal(approveLogs.length, 1);
    const approvePayload = JSON.parse(approveLogs[0]!) as {
      action: string;
      planPath: string;
      planId: string;
      status: string;
      stepCount: number;
      scopeDigest: string;
    };
    assert.equal(approvePayload.action, "approved");
    assert.equal(approvePayload.planId, payload.planId);
    assert.equal(approvePayload.status, "approved");
    assert.equal(approvePayload.stepCount, 1);
    assert.match(approvePayload.scopeDigest, /^[A-F0-9]{64}$/);
    const approvedDisk = await fs.readFile(payload.planPath, "utf8");
    assert.match(approvedDisk, /"status": "approved"/);

    // Reject via `plan reject <planPath> --json`
    const rejectLogs: string[] = [];
    const rejectExit = await runCli(
      ["plan", "reject", payload.planPath, "--json"],
      {
        projectRoot: tempRoot,
        log: (text) => rejectLogs.push(text),
      },
    );
    assert.equal(rejectExit, 0);
    assert.equal(rejectLogs.length, 1);
    const rejectPayload = JSON.parse(rejectLogs[0]!) as {
      action: string;
      planPath: string;
      planId: string;
      deleted: boolean;
    };
    assert.equal(rejectPayload.action, "rejected");
    assert.equal(rejectPayload.planId, payload.planId);
    assert.equal(rejectPayload.deleted, true);
    await assert.rejects(fs.access(payload.planPath));
  } finally {
    console.log = originalLog;
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("runCli plan --headless --approve auto-approves when explicitly requested", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-headless-approve-"));
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-home-"));
  const logged: string[] = [];

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const provider = makePlannerProvider();

    const exitCode = await runCli(
      ["plan", "--headless", "--approve", "Build feature"],
      {
        runPlanCommandHeadless: (opts) =>
          runPlanCommandHeadless({
            ...opts,
            projectRoot: tempRoot,
            homeDir: tempHome,
            plannerProvider: provider,
          }),
        log: (text) => logged.push(text),
      },
    );

    assert.equal(exitCode, 0);
    const payload = JSON.parse(logged[0]!) as {
      action: string;
      status: string;
      planPath: string;
    };
    assert.equal(payload.action, "approved");
    assert.equal(payload.status, "approved");
    const saved = await fs.readFile(payload.planPath, "utf8");
    assert.match(saved, /"status": "approved"/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("co-plan-task skill requires mandatory ask_question review with Approve & Run now / Approve only / Revise / Reject", async () => {
  const skillPath = path.resolve(
    process.cwd(),
    "templates",
    "skills",
    "co-plan-task",
    "SKILL.md",
  );
  const content = await fs.readFile(skillPath, "utf8");
  assert.match(content, /ask_question/);
  assert.match(content, /Approve & Run now/);
  assert.match(content, /Approve only/);
  assert.match(content, /Revise/);
  assert.match(content, /Reject/);
  assert.match(content, /code-orchestrator plan approve/);
  assert.match(content, /code-orchestrator plan reject/);
  assert.match(content, /code-orchestrator run --plan/);
});

test("runCli plan --headless rejects cleanly on failure without writing prose to stdout", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-headless-err-"));
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cli-home-"));
  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };

  try {
    await fs.writeFile(path.join(tempRoot, "empty-spec.md"), "   \n", "utf8");
    const provider = makePlannerProvider();

    await assert.rejects(
      runCli(["plan", "--headless", "--spec", "empty-spec.md"], {
        runPlanCommandHeadless: (opts) =>
          runPlanCommandHeadless({
            ...opts,
            projectRoot: tempRoot,
            homeDir: tempHome,
            plannerProvider: provider,
          }),
      }),
      /Specification file is empty/,
    );
    assert.equal(logged.length, 0);
  } finally {
    console.log = originalLog;
    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("runCli forwards setup and sync flags to ensureGlobalHome and syncProject", async () => {
  let receivedSetupOptions: { force?: boolean; globalHosts?: boolean } | undefined;
  let receivedSyncOptions: { force?: boolean } | undefined;
  const logs: string[] = [];

  const setupExitCode = await runCli(["setup", "--force", "--global-hosts"], {
    ensureGlobalHome: async (options) => {
      receivedSetupOptions = options;
      return {
        homeDir: "/tmp/orch-home",
        seededSkills: ["plan-task"],
        syncedHostSkillDirs: ["/tmp/host-skills"],
      };
    },
    log: (text) => logs.push(text),
  });

  assert.equal(setupExitCode, 0);
  assert.deepEqual(receivedSetupOptions, { force: true, globalHosts: true });

  const syncExitCode = await runCli(["sync", "--force"], {
    syncProject: async (_root, options) => {
      receivedSyncOptions = options;
      return {
        projectRoot: "/tmp/proj",
        skillsUpdated: ["run-task"],
        skillsSkipped: [],
        hooksUpdated: [],
        syncedHostSkillDirs: ["/tmp/host-skills"],
      };
    },
    log: (text) => logs.push(text),
  });

  assert.equal(syncExitCode, 0);
  assert.deepEqual(receivedSyncOptions, { force: true });

  let receivedInitOptions:
    | { force?: boolean; globalHosts?: boolean }
    | undefined;
  const initLogs: string[] = [];
  const initExitCode = await runCli(["init", "--force", "--global-hosts"], {
    initProject: async (_root, options) => {
      receivedInitOptions = options;
      return {
        projectRoot: "/tmp/proj",
        skillsCopied: ["investigate", "plan-task", "run-task"],
        hooksCopied: [],
        syncedHostSkillDirs: [
          "/tmp/user/.gemini/config/skills",
          "/tmp/user/.copilot/skills",
        ],
      };
    },
    log: (text) => initLogs.push(text),
  });

  assert.equal(initExitCode, 0);
  assert.deepEqual(receivedInitOptions, { force: true, globalHosts: true });
  assert.ok(
    initLogs.some((line) =>
      line.includes(
        "Synced host skills: /tmp/user/.gemini/config/skills, /tmp/user/.copilot/skills",
      ),
    ),
  );
});
