import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";

import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "./provider.js";

import type { z } from "zod";

export class OpenAIProvider implements ModelProvider {
  private readonly client: OpenAI;

  public constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    this.client = new OpenAI({ apiKey });
  }

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const response = await this.client.responses.parse({
      model: this.model,
      input: [
        {
          role: "system",
          content: request.systemPrompt,
        },
        {
          role: "user",
          content: request.userPrompt,
        },
      ],
      text: {
        format: zodTextFormat(request.schema, request.schemaName),
      },
    });

    if (!response.output_parsed) {
      throw new Error(
        `OpenAI returned no parsed ${request.schemaName} result.`,
      );
    }

    return {
      provider: "openai",
      model: this.model,
      output: response.output_parsed,
      rawText: response.output_text,
    };
  }
}