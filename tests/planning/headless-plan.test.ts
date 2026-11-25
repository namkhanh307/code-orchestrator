import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";

import { runHeadlessPlan } from "../../src/planning/interview.js";
import { compileSpecToPlanHeadless } from "../../src/planning/spec-compiler.js";
import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "../../src/providers/provider.js";

function makePlannerProvider(): ModelProvider & {
  getPlanCalls(): number;
  getClarifyCalls(): number;
  lastOptions: { decisions?: unknown; specContent?: unknown };
} {
  let planCalls = 0;
  let clarifyCalls = 0;
  let lastOptions: { decisions?: unknown; specContent?: unknown } = {};

  return {
    getPlanCalls(): number {
      return planCalls;
    },
    getClarifyCalls(): number {
      return clarifyCalls;
    },
    lastOptions,
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      if (request.schemaName === "clarification_round") {
        clarifyCalls += 1;
        throw new Error("Headless plan must not call clarification_round");
      }

      planCalls += 1;
      lastOptions = {
        decisions: (request as { userPrompt?: string }).userPrompt,
        specContent: (request as { userPrompt?: string }).userPrompt,
      };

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

test("runHeadlessPlan produces an approved artifact with decisions flowing through", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-headless-"));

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

    assert.equal(res.action, "approved");
    assert.equal(res.plan.status, "approved");
    assert.equal(res.plan.decisions.length, 1);
    assert.equal(res.plan.decisions[0]?.answer, "TypeScript");
    assert.equal(provider.getPlanCalls(), 1);
    assert.equal(provider.getClarifyCalls(), 0);
    assert.ok(res.planPath);

    const saved = await fs.readFile(res.planPath, "utf8");
    assert.match(saved, /"status": "approved"/);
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

    assert.equal(res.action, "approved");
    assert.equal(res.plan.status, "approved");
    assert.equal(res.plan.sourceSpecPath, specPath);
    assert.equal(provider.getClarifyCalls(), 0);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
