import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { AgyCliProvider } from "../../src/providers/agy-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const SampleSchema = z.object({
  summary: z.string(),
  steps: z.array(z.string()),
});

test("AgyCliProvider passes stdin prompt, isolated cwd, and temp schema file without -p", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];
  let capturedStdin = "";
  let capturedCwd = "";
  let capturedDepth: string | undefined;
  let schemaPathDuringRun = "";
  let schemaFileContents = "";

  const mockRunner: CliRunner = async (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedStdin = options?.stdin ?? "";
    capturedCwd = options?.cwd ?? "";
    capturedDepth = options?.env?.CODE_ORCHESTRATOR_DEPTH;

    const schemaIdx = args.indexOf("--json-schema");
    assert.notEqual(schemaIdx, -1);
    schemaPathDuringRun = args[schemaIdx + 1] ?? "";
    schemaFileContents = await fs.readFile(schemaPathDuringRun, "utf8");

    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        structured_output: {
          summary: "Plan ready",
          steps: ["Step 1"],
        },
        response: "Prose preamble\n{\"summary\":\"Ignored\",\"steps\":[]}",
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
    env: { CODE_ORCHESTRATOR_DEPTH: "0" },
  });

  assert.equal(capturedDepth, "1");

  assert.equal(capturedCommand, "agy");
  assert.equal(capturedArgs.includes("-p"), false);
  assert.ok(capturedArgs.includes("--disable-slash-commands"));
  assert.ok(capturedArgs.includes("--output-format"));
  assert.ok(capturedArgs.includes("json"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("gemini-4-hydrogen"));
  assert.ok(capturedArgs.includes("--effort"));
  assert.ok(capturedArgs.includes("high"));
  assert.ok(capturedArgs.includes("--json-schema"));
  assert.equal(path.dirname(schemaPathDuringRun), capturedCwd);

  const parsedSchema = JSON.parse(schemaFileContents) as Record<string, unknown>;
  assert.equal(parsedSchema.type, "object");
  assert.match(capturedStdin, /Do not invoke any file, shell, browser, or web tools/);
  assert.match(capturedStdin, /You are a planner\./);
  assert.match(capturedStdin, /Build feature X\./);

  // Temp scratch dir and schema file must be cleaned up after completion
  await assert.rejects(() => fs.access(schemaPathDuringRun));

  assert.equal(result.provider, "agy");
  assert.equal(result.model, "gemini-4-hydrogen");
  assert.deepEqual(result.output, {
    summary: "Plan ready",
    steps: ["Step 1"],
  });
});

test("AgyCliProvider unwraps response JSON block and legacy result envelopes", async () => {
  const responseRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      status: "SUCCESS",
      response: "Here is the JSON:\n```json\n{\"summary\":\"From response\",\"steps\":[\"A\"]}\n```",
    }),
    stderr: "",
  });

  const providerFromResponse = new AgyCliProvider("gemini-4-hydrogen", "medium", responseRunner);
  const res1 = await providerFromResponse.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });
  assert.deepEqual(res1.output, { summary: "From response", steps: ["A"] });

  const legacyRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      result: JSON.stringify({ summary: "Wrapped", steps: [] }),
    }),
    stderr: "",
  });

  const providerFromLegacy = new AgyCliProvider("gemini-4-hydrogen", "medium", legacyRunner);
  const res2 = await providerFromLegacy.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });
  assert.deepEqual(res2.output, { summary: "Wrapped", steps: [] });
});

test("AgyCliProvider throws descriptive error on ERROR status envelope", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      status: "ERROR",
      error: "Schema validation failed upstream",
    }),
    stderr: "",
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
    /agy returned error status for sample_plan: Schema validation failed upstream/,
  );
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
