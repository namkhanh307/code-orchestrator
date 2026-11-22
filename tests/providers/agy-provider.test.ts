import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { AgyCliProvider } from "../../src/providers/agy-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const SampleSchema = z.object({
  summary: z.string(),
  steps: z.array(z.string()),
});

test("AgyCliProvider builds expected agy args and parses JSON output", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];
  let capturedStdin = "";

  const mockRunner: CliRunner = async (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedStdin = options?.stdin ?? "";
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Plan ready",
        steps: ["Step 1"],
      }),
      stderr: "",
    };
  };

  const provider = new AgyCliProvider("gemini-4-hydrogen", "high", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "You are a planner.",
    userPrompt: "Build feature X.",
  });

  assert.equal(capturedCommand, "agy");
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("--disable-slash-commands"));
  assert.ok(capturedArgs.includes("--output-format"));
  assert.ok(capturedArgs.includes("json"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("gemini-4-hydrogen"));
  assert.ok(capturedArgs.includes("--effort"));
  assert.ok(capturedArgs.includes("high"));
  assert.ok(capturedArgs.includes("--json-schema"));
  assert.match(capturedStdin, /You are a planner\./);
  assert.match(capturedStdin, /Build feature X\./);

  assert.equal(result.provider, "agy");
  assert.equal(result.model, "gemini-4-hydrogen");
  assert.deepEqual(result.output, {
    summary: "Plan ready",
    steps: ["Step 1"],
  });
});

test("AgyCliProvider unwraps agy envelope when result field is present", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      result: JSON.stringify({ summary: "Wrapped", steps: [] }),
    }),
    stderr: "",
  });

  const provider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });

  assert.deepEqual(result.output, { summary: "Wrapped", steps: [] });
});

test("AgyCliProvider throws when agy exits non-zero", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Authentication required",
  });

  const provider = new AgyCliProvider("gemini-4-hydrogen", "low", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "sample_plan",
        schema: SampleSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    /agy exited with code 1.*Authentication required/,
  );
});
