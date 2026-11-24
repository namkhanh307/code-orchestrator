import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";

import {
  runInteractivePlan,
  type PromptIO,
} from "../../src/planning/interview.js";
import { compileSpecFileToPlan } from "../../src/planning/spec-compiler.js";
import type {
  ModelProvider,
  ProviderResult,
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

  const io: PromptIO = {
    isInteractive,
    writeLine(text: string): void {
      lines.push(text);
    },
    async askText(_prompt: string): Promise<string> {
      return answers[ansIdx++] ?? "";
    },
    async askChoice<T extends string>(
      _prompt: string,
      available: readonly T[],
      defaultChoice?: T,
    ): Promise<T> {
      const raw = choices[choiceIdx++];
      if (raw !== undefined && (available as readonly string[]).includes(raw)) {
        return raw as T;
      }
      return defaultChoice ?? available[0]!;
    },
  };

  return { io, lines };
}

function makePlannerProvider(
  maxClarifyTrueRounds: number,
): ModelProvider & { getClarifyCalls(): number } {
  let clarifyCalls = 0;

  return {
    getClarifyCalls(): number {
      return clarifyCalls;
    },
    async generateStructured<TSchema extends z.ZodType>(
      request: StructuredGenerationRequest<TSchema>,
    ): Promise<ProviderResult<z.infer<TSchema>>> {
      if (request.schemaName === "clarification_round") {
        clarifyCalls += 1;
        const needsClarification = clarifyCalls <= maxClarifyTrueRounds;
        const rawOutput = {
          needsClarification,
          rationale: needsClarification
            ? `Need clarification for round ${clarifyCalls}`
            : "Requirements are clear.",
          questions: needsClarification
            ? [
                {
                  id: `q${clarifyCalls}`,
                  question: `Decision round ${clarifyCalls}?`,
                  options: ["Option A", "Option B"],
                  recommendedOption: "Option A",
                },
              ]
            : [],
        };

        return {
          provider: "agy",
          model: "mock-planner",
          output: request.schema.parse(rawOutput),
          rawText: JSON.stringify(rawOutput),
        };
      }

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

test("runInteractivePlan rejects non-TTY environments clearly", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-interview-nontty-"));

  try {
    const { io } = makeMockIO([], [], false);
    const provider = makePlannerProvider(0);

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
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-interview-approve-"));

  try {
    await fs.writeFile(
      path.join(tempRoot, "index.ts"),
      "export const ready = true;\n",
      "utf8",
    );
    const { io } = makeMockIO(["Option B", ""], ["approve"]);
    const provider = makePlannerProvider(5);

    const res = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Build feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io,
    });

    assert.equal(provider.getClarifyCalls(), 2);
    assert.equal(res.action, "approved");
    assert.equal(res.plan?.status, "approved");
    assert.equal(res.plan?.decisions.length, 2);
    assert.equal(res.plan?.decisions[0]?.answer, "Option B");
    assert.equal(res.plan?.decisions[1]?.answer, "Option A");
    assert.ok(res.planPath);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("runInteractivePlan handles edit (draft) and abort choices", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-interview-choices-"));

  try {
    const provider = makePlannerProvider(0);

    const editIO = makeMockIO([], ["edit"]);
    const draftRes = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Draft feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io: editIO.io,
    });
    assert.equal(draftRes.action, "draft");
    assert.equal(draftRes.plan?.status, "draft");
    assert.ok(draftRes.planPath);
    await fs.access(draftRes.planPath);

    const abortIO = makeMockIO([], ["abort"]);
    const abortRes = await runInteractivePlan({
      projectRoot: tempRoot,
      goal: "Abort feature",
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io: abortIO.io,
    });
    assert.equal(abortRes.action, "aborted");
    assert.equal(abortRes.planPath, undefined);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("compileSpecFileToPlan reads spec markdown and caps clarification at 1 round", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-spec-compiler-"));

  try {
    const specPath = "spec.md";
    await fs.writeFile(
      path.join(tempRoot, specPath),
      "# Spec\nBuild module X.\n",
      "utf8",
    );
    const { io } = makeMockIO(["Use Option A"], ["approve"]);
    const provider = makePlannerProvider(3);

    const res = await compileSpecFileToPlan({
      projectRoot: tempRoot,
      specPath,
      plannerProvider: provider,
      maxContextCharacters: 50_000,
      io,
    });

    assert.equal(provider.getClarifyCalls(), 1);
    assert.equal(res.action, "approved");
    assert.equal(res.plan?.sourceSpecPath, specPath);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
