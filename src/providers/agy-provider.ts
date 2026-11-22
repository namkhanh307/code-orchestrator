import { toJSONSchema, type z } from "zod";

import { defaultCliRunner, type CliRunner } from "./cli-runner.js";
import type {
  ModelProvider,
  ProviderResult,
  ReasoningEffort,
  StructuredGenerationRequest,
} from "./provider.js";

export class AgyCliProvider implements ModelProvider {
  public constructor(
    private readonly model: string,
    private readonly defaultEffort: ReasoningEffort = "medium",
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = JSON.stringify(toJSONSchema(request.schema));
    const effort = request.effort ?? this.defaultEffort;

    const prompt = [
      "SYSTEM INSTRUCTIONS:",
      request.systemPrompt,
      "",
      "USER REQUEST:",
      request.userPrompt,
    ].join("\n");

    const args = [
      "-p",
      "--disable-slash-commands",
      "--output-format",
      "json",
      "--model",
      this.model,
      "--effort",
      effort,
      "--json-schema",
      jsonSchema,
    ];

    const execResult = await this.runner("agy", args, { stdin: prompt });

    if (execResult.exitCode !== 0) {
      throw new Error(
        `agy exited with code ${execResult.exitCode} for ${request.schemaName}: ${execResult.stderr || execResult.stdout}`,
      );
    }

    const rawText = execResult.stdout.trim();
    if (!rawText) {
      throw new Error(`agy returned empty output for ${request.schemaName}.`);
    }

    const payload = unwrapAgyPayload(rawText, request.schemaName);
    return {
      provider: "agy",
      model: this.model,
      output: request.schema.parse(payload),
      rawText,
    };
  }
}

function unwrapAgyPayload(rawText: string, schemaName: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`agy returned invalid JSON for ${schemaName}.`);
  }

  if (
    parsed &&
    typeof parsed === "object" &&
    "result" in parsed &&
    typeof (parsed as { result: unknown }).result === "string"
  ) {
    try {
      return JSON.parse((parsed as { result: string }).result);
    } catch {
      return (parsed as { result: string }).result;
    }
  }

  return parsed;
}
