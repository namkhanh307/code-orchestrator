import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toJSONSchema, type z } from "zod";

import {
  buildWorkerSubprocessEnv,
  defaultCliRunner,
  type CliRunner,
} from "./cli-runner.js";
import type {
  ModelProvider,
  ProviderResult,
  ReasoningEffort,
  StructuredGenerationRequest,
} from "./provider.js";

export class CopilotCliProvider implements ModelProvider {
  public constructor(
    private readonly model: string,
    private readonly defaultEffort: ReasoningEffort = "medium",
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = JSON.stringify(toJSONSchema(request.schema), null, 2);
    const effort = request.effort ?? this.defaultEffort;

    const prompt = [
      "IMPORTANT: Respond ONLY with valid JSON matching the requested schema. Do not invoke any file, shell, browser, or web tools.",
      "",
      "SYSTEM INSTRUCTIONS:",
      request.systemPrompt,
      "",
      `REASONING EFFORT TARGET: ${effort}`,
      "",
      "OUTPUT CONTRACT:",
      `Return ONLY valid JSON matching this JSON Schema for ${request.schemaName} (no markdown commentary):`,
      jsonSchema,
      "",
      "USER REQUEST:",
      request.userPrompt,
    ].join("\n");

    const args = [
      "-p",
      prompt,
      "-s",
      "--model",
      this.model,
      "--no-ask-user",
    ];

    const scratchDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "code-orch-copilot-"),
    );

    try {
      const execResult = await this.runner("copilot", args, {
        cwd: scratchDir,
        env: buildWorkerSubprocessEnv(request.env),
      });

      if (execResult.exitCode !== 0) {
        throw new Error(
          `copilot exited with code ${execResult.exitCode} for ${request.schemaName}: ${execResult.stderr || execResult.stdout}`,
        );
      }

      const rawText = execResult.stdout.trim();
      if (!rawText) {
        throw new Error(
          `copilot returned empty output for ${request.schemaName}.`,
        );
      }

      const parsedJson = extractJsonObject(rawText, request.schemaName);
      return {
        provider: "copilot",
        model: this.model,
        output: request.schema.parse(parsedJson),
        rawText,
      };
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true });
    }
  }
}

function extractJsonObject(rawText: string, schemaName: string): unknown {
  const fencedMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : rawText;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      } catch {
        // fall through to error
      }
    }
    throw new Error(`copilot returned invalid JSON for ${schemaName}.`);
  }
}
