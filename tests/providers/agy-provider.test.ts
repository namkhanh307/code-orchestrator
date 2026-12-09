import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { AgyCliProvider } from "../../src/providers/agy-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";
import { resetAgyEphemeralSupportCache } from "../../src/providers/session-cleanup.js";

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

test("AgyCliProvider cleans up conversationId in finally on success and schema-validation error", async () => {
  const calls: string[][] = [];
  const successRunner: CliRunner = async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "conversations") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        conversationId: "conv-success-1",
        structured_output: { summary: "Done", steps: ["1"] },
      }),
      stderr: "",
    };
  };

  const okProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", successRunner);
  await okProvider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["conversations", "clean", "--yes", "conv-success-1"]);

  const errorCalls: string[][] = [];
  const schemaErrorRunner: CliRunner = async (_cmd, args) => {
    errorCalls.push(args);
    if (args[0] === "conversations") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        conversationId: "conv-err-2",
        structured_output: { invalid: true },
      }),
      stderr: "",
    };
  };

  const errProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", schemaErrorRunner);
  await assert.rejects(() =>
    errProvider.generateStructured({
      schemaName: "sample_plan",
      schema: SampleSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
    }),
  );

  assert.equal(errorCalls.length, 2);
  assert.deepEqual(errorCalls[1], ["conversations", "clean", "--yes", "conv-err-2"]);
});

test("AgyCliProvider skips cleanup when keepWorkerSessions is true or env override is set", async () => {
  const calls: string[][] = [];
  const mockRunner: CliRunner = async (_cmd, args) => {
    calls.push(args);
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        conversationId: "conv-keep",
        structured_output: { summary: "Kept", steps: [] },
      }),
      stderr: "",
    };
  };

  const cfgProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner, {
    workerSessions: { keepWorkerSessions: true },
  });
  await cfgProvider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });
  assert.equal(calls.length, 1);

  const envProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner);
  await envProvider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
    env: { CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS: "1" },
  });
  assert.equal(calls.length, 2);
});

test("AgyCliProvider probes --ephemeral when checkEphemeralFlag is true and skips cleanup", async () => {
  resetAgyEphemeralSupportCache();
  const calls: string[][] = [];
  const mockRunner: CliRunner = async (_cmd, args) => {
    calls.push(args);
    if (args.length === 1 && args[0] === "--help") {
      return { exitCode: 0, stdout: "Options:\n  --ephemeral  Do not persist", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        conversationId: "conv-ephem",
        structured_output: { summary: "Ephemeral", steps: [] },
      }),
      stderr: "",
    };
  };

  try {
    const provider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner, {
      checkEphemeralFlag: true,
    });
    await provider.generateStructured({
      schemaName: "sample_plan",
      schema: SampleSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], ["--help"]);
    assert.ok(calls[1].includes("--ephemeral"));
  } finally {
    resetAgyEphemeralSupportCache();
  }
});

test("AgyCliProvider wraps prompt with workerMeta and routes cwd via resolveWorkerCwd", async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-repo-"));
  const capturedCwds: string[] = [];
  let capturedStdin = "";
  let schemaPathDuringRun = "";

  const mockRunner: CliRunner = async (_cmd, args, options) => {
    capturedCwds.push(options?.cwd ?? "");
    capturedStdin = options?.stdin ?? "";
    const idx = args.indexOf("--json-schema");
    schemaPathDuringRun = args[idx + 1] ?? "";
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        structured_output: { summary: "Ok", steps: [] },
      }),
      stderr: "",
    };
  };

  try {
    const provider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner, {
      repoRoot,
    });

    await provider.generateStructured({
      schemaName: "sample_plan",
      schema: SampleSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      workerMeta: {
        role: "planner",
        runId: "run-1",
        stepId: "step-2",
        isolateCwd: true,
      },
    });

    assert.ok(
      capturedStdin.startsWith("[WORKER:planner | run-1 | step-2]\n\n"),
    );
    assert.equal(
      capturedCwds[0],
      path.join(repoRoot, ".code-orchestrator", "worker-cwd"),
    );
    assert.equal(schemaPathDuringRun.startsWith(repoRoot), false);

    const worktreeCwd = path.join(repoRoot, ".worktrees", "run-1");
    await provider.generateStructured({
      schemaName: "sample_plan",
      schema: SampleSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      cwd: worktreeCwd,
      workerMeta: {
        role: "implementer",
        runId: "run-1",
        stepId: "step-2",
        isolateCwd: true,
      },
    });

    assert.equal(capturedCwds[1], worktreeCwd);
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
});

test("AgyCliProvider does not mask worker result or error when cleanup fails", async () => {
  const throwingCleanupRunner: CliRunner = async (_cmd, args) => {
    if (args[0] === "conversations") {
      throw new Error("clean command crashed");
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: "SUCCESS",
        conversationId: "conv-clean-fail",
        structured_output: { summary: "Survived", steps: [] },
      }),
      stderr: "",
    };
  };

  const okProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", throwingCleanupRunner);
  const result = await okProvider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });
  assert.deepEqual(result.output, { summary: "Survived", steps: [] });

  const failingWorkerRunner: CliRunner = async (_cmd, args) => {
    if (args[0] === "conversations") {
      return { exitCode: 1, stdout: "", stderr: "clean failed" };
    }
    return {
      exitCode: 1,
      stdout: JSON.stringify({ conversationId: "conv-worker-fail" }),
      stderr: "primary worker failure",
    };
  };

  const errProvider = new AgyCliProvider("gemini-4-hydrogen", "medium", failingWorkerRunner);
  await assert.rejects(
    () =>
      errProvider.generateStructured({
        schemaName: "sample_plan",
        schema: SampleSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    /primary worker failure/,
  );
});

test("AgyCliProvider trims model whitespace and appends config location hint on model-unavailable errors", async () => {
  let capturedArgs: string[] = [];
  const mockRunner: CliRunner = async (_cmd, args) => {
    capturedArgs = args;
    return {
      exitCode: 1,
      stdout: "",
      stderr: 'Model "gemini-4-hydrogen" is not available.',
    };
  };

  const provider = new AgyCliProvider(" gemini-4-hydrogen ", "medium", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "sample_plan",
        schema: SampleSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
        workerMeta: { role: "planner" },
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /agy exited with code 1/);
      assert.match(error.message, /roles\.planner\.model/);
      assert.match(error.message, /~\/\.code-orchestrator\/config\.json/);
      assert.match(error.message, /\.code-orchestrator\/workflow\.json/);
      return true;
    },
  );

  const modelIdx = capturedArgs.indexOf("--model");
  assert.notEqual(modelIdx, -1);
  assert.equal(capturedArgs[modelIdx + 1], "gemini-4-hydrogen");
});
