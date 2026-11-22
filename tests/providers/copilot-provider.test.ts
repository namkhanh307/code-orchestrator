import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { CopilotCliProvider } from "../../src/providers/copilot-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const ReviewSchema = z.object({
  decision: z.enum(["approve", "request_changes"]),
  summary: z.string(),
});

test("CopilotCliProvider builds expected copilot args and parses JSON block", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];

  const mockRunner: CliRunner = async (command, args) => {
    capturedCommand = command;
    capturedArgs = args;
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
  });

  assert.equal(capturedCommand, "copilot");
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("-s"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("claude-sonnet-4.6"));
  assert.ok(capturedArgs.includes("--allow-all-tools"));
  assert.ok(capturedArgs.includes("--no-ask-user"));
  assert.equal(result.provider, "copilot");
  assert.deepEqual(result.output, {
    decision: "approve",
    summary: "Looks good",
  });
});

test("CopilotCliProvider throws when copilot exits non-zero", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Copilot CLI not installed",
  });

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
});
