import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { CopilotCliProvider } from "../../src/providers/copilot-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const ReviewSchema = z.object({
  decision: z.enum(["approve", "request_changes"]),
  summary: z.string(),
});

test("CopilotCliProvider runs in isolated cwd without --allow-all-tools and propagates recursion depth", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];
  let capturedStdin = "";
  let capturedCwd = "";
  let capturedDepth: string | undefined;

  const mockRunner: CliRunner = async (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedStdin = options?.stdin ?? "";
    capturedCwd = options?.cwd ?? "";
    capturedDepth = options?.env?.CODE_ORCHESTRATOR_DEPTH;
    return {
      exitCode: 0,
      stdout: "```json\n{\"decision\":\"approve\",\"summary\":\"Looks good\"}\n```",
      stderr: "",
    };
  };

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: ReviewSchema,
    systemPrompt: "You are a reviewer.",
    userPrompt: "Review diff.",
    env: { CODE_ORCHESTRATOR_DEPTH: "0" },
  });

  assert.equal(capturedCommand, "copilot");
  assert.equal(capturedArgs.includes("-p"), false);
  assert.equal(capturedArgs.includes("--prompt"), false);
  assert.ok(capturedArgs.includes("-s"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("claude-sonnet-4.6"));
  assert.equal(capturedArgs.includes("--allow-all-tools"), false);
  assert.ok(capturedArgs.includes("--no-ask-user"));
  assert.equal(capturedDepth, "1");
  assert.ok(capturedCwd.length > 0);
  await assert.rejects(() => fs.access(capturedCwd));

  assert.match(capturedStdin, /Do not invoke any file, shell, browser, or web tools/);

  assert.equal(result.provider, "copilot");
  assert.deepEqual(result.output, {
    decision: "approve",
    summary: "Looks good",
  });
});

test("CopilotCliProvider throws when copilot exits non-zero and still cleans temp cwd", async () => {
  let capturedCwd = "";
  const mockRunner: CliRunner = async (_cmd, _args, options) => {
    capturedCwd = options?.cwd ?? "";
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Copilot CLI not installed",
    };
  };

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "code_review",
        schema: ReviewSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    /copilot exited with code 1/,
  );
  await assert.rejects(() => fs.access(capturedCwd));
});

test("CopilotCliProvider cleans up sessionId in finally on success and schema-validation error", async () => {
  const xdgConfigHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-xdg-"));
  const sessionRoot = path.join(xdgConfigHome, "copilot", "session-state");
  const okSessionDir = path.join(sessionRoot, "sess-ok");
  const errSessionDir = path.join(sessionRoot, "sess-err");

  try {
    await fs.mkdir(okSessionDir, { recursive: true });
    await fs.writeFile(path.join(okSessionDir, "events.jsonl"), "{}", "utf8");
    await fs.mkdir(errSessionDir, { recursive: true });
    await fs.writeFile(path.join(errSessionDir, "events.jsonl"), "{}", "utf8");

    const okRunner: CliRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        sessionId: "sess-ok",
        decision: "approve",
        summary: "Clean",
      }),
      stderr: "",
    });
    const okProvider = new CopilotCliProvider("claude-sonnet-4.6", "medium", okRunner);
    const res = await okProvider.generateStructured({
      schemaName: "code_review",
      schema: ReviewSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      env: { XDG_CONFIG_HOME: xdgConfigHome },
    });
    assert.equal(res.output.decision, "approve");
    await assert.rejects(() => fs.access(okSessionDir));

    const errRunner: CliRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        sessionId: "sess-err",
        decision: "invalid_enum",
      }),
      stderr: "",
    });
    const errProvider = new CopilotCliProvider("claude-sonnet-4.6", "medium", errRunner);
    await assert.rejects(() =>
      errProvider.generateStructured({
        schemaName: "code_review",
        schema: ReviewSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
        env: { XDG_CONFIG_HOME: xdgConfigHome },
      }),
    );
    await assert.rejects(() => fs.access(errSessionDir));
  } finally {
    await fs.rm(xdgConfigHome, { recursive: true, force: true });
  }
});

test("CopilotCliProvider skips cleanup when keepWorkerSessions is true or env override is set", async () => {
  const xdgConfigHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-keep-"));
  const sessionRoot = path.join(xdgConfigHome, "copilot", "session-state");
  const cfgDir = path.join(sessionRoot, "sess-keep-cfg");
  const envDir = path.join(sessionRoot, "sess-keep-env");

  try {
    await fs.mkdir(cfgDir, { recursive: true });
    await fs.mkdir(envDir, { recursive: true });

    const cfgRunner: CliRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessionId: "sess-keep-cfg", decision: "approve", summary: "Kept" }),
      stderr: "",
    });
    const cfgProvider = new CopilotCliProvider("claude-sonnet-4.6", "medium", cfgRunner, {
      workerSessions: { keepWorkerSessions: true },
    });
    await cfgProvider.generateStructured({
      schemaName: "code_review",
      schema: ReviewSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      env: { XDG_CONFIG_HOME: xdgConfigHome },
    });
    await fs.access(cfgDir);

    const envRunner: CliRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessionId: "sess-keep-env", decision: "approve", summary: "Kept" }),
      stderr: "",
    });
    const envProvider = new CopilotCliProvider("claude-sonnet-4.6", "medium", envRunner);
    await envProvider.generateStructured({
      schemaName: "code_review",
      schema: ReviewSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      env: {
        XDG_CONFIG_HOME: xdgConfigHome,
        CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS: "1",
      },
    });
    await fs.access(envDir);
  } finally {
    await fs.rm(xdgConfigHome, { recursive: true, force: true });
  }
});

test("CopilotCliProvider wraps prompt with workerMeta and routes cwd via resolveWorkerCwd", async () => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-repo-"));
  const capturedCwds: string[] = [];
  let capturedPrompt = "";

  const mockRunner: CliRunner = async (_cmd, _args, options) => {
    capturedCwds.push(options?.cwd ?? "");
    capturedPrompt = options?.stdin ?? "";
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "approve", summary: "Ok" }),
      stderr: "",
    };
  };

  try {
    const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner, {
      repoRoot,
    });

    await provider.generateStructured({
      schemaName: "code_review",
      schema: ReviewSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      workerMeta: {
        role: "reviewer",
        runId: "run-9",
        stepId: "step-3",
        isolateCwd: true,
      },
    });

    assert.ok(
      capturedPrompt.startsWith("[WORKER:reviewer | run-9 | step-3]\n\n"),
    );
    assert.equal(
      capturedCwds[0],
      path.join(repoRoot, ".code-orchestrator", "worker-cwd"),
    );

    const worktreeCwd = path.join(repoRoot, ".worktrees", "run-9");
    await provider.generateStructured({
      schemaName: "code_review",
      schema: ReviewSchema,
      systemPrompt: "sys",
      userPrompt: "usr",
      cwd: worktreeCwd,
      workerMeta: {
        role: "implementer",
        runId: "run-9",
        stepId: "step-3",
        isolateCwd: true,
      },
    });

    assert.equal(capturedCwds[1], worktreeCwd);
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
});

test("CopilotCliProvider does not mask worker result when cleanup encounters unsafe sessionId", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      sessionId: "../escape",
      decision: "approve",
      summary: "Still succeeds",
    }),
    stderr: "",
  });

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: ReviewSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });

  assert.deepEqual(result.output, {
    decision: "approve",
    summary: "Still succeeds",
  });
});

test("CopilotCliProvider delivers large prompts via stdin without passing prompt in CLI args", async () => {
  let capturedArgs: string[] = [];
  let capturedStdin = "";
  const largePayload = "x".repeat(50_000);

  const mockRunner: CliRunner = async (_cmd, args, options) => {
    capturedArgs = args;
    capturedStdin = options?.stdin ?? "";
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "approve", summary: "Handled large prompt" }),
      stderr: "",
    };
  };

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: ReviewSchema,
    systemPrompt: "sys",
    userPrompt: largePayload,
  });

  assert.equal(capturedArgs.includes("-p"), false);
  assert.equal(capturedArgs.includes("--prompt"), false);
  assert.ok(capturedArgs.join(" ").length < 256);
  assert.ok(capturedStdin.includes(largePayload));
  assert.equal(result.output.decision, "approve");
});

test("CopilotCliProvider trims model whitespace and appends config location hint on model-unavailable errors", async () => {
  let capturedArgs: string[] = [];
  const mockRunner: CliRunner = async (_cmd, args) => {
    capturedArgs = args;
    return {
      exitCode: 1,
      stdout: "",
      stderr: 'Execution failed: Model "gpt-6-luna" is not available.',
    };
  };

  const provider = new CopilotCliProvider(" gpt-6-luna ", "medium", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "implementation_result",
        schema: ReviewSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
        workerMeta: { role: "implementer" },
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /copilot exited with code 1/);
      assert.match(error.message, /roles\.implementer\.model/);
      assert.match(error.message, /~\/\.code-orchestrator\/config\.json/);
      assert.match(error.message, /\.code-orchestrator\/workflow\.json/);
      return true;
    },
  );

  const modelIdx = capturedArgs.indexOf("--model");
  assert.notEqual(modelIdx, -1);
  assert.equal(capturedArgs[modelIdx + 1], "gpt-6-luna");
});
