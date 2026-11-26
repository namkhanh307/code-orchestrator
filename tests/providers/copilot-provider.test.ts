import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
  let capturedCwd = "";
  let capturedDepth: string | undefined;

  const mockRunner: CliRunner = async (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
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
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("-s"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("claude-sonnet-4.6"));
  assert.equal(capturedArgs.includes("--allow-all-tools"), false);
  assert.ok(capturedArgs.includes("--no-ask-user"));
  assert.equal(capturedDepth, "1");
  assert.ok(capturedCwd.length > 0);
  await assert.rejects(() => fs.access(capturedCwd));

  const promptArg = capturedArgs[capturedArgs.indexOf("-p") + 1] ?? "";
  assert.match(promptArg, /Do not invoke any file, shell, browser, or web tools/);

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
