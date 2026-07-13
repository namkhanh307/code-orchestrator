import { GoogleGenAI } from "@google/genai";
import { toJSONSchema, type z } from "zod";

import type {
  ModelProvider,
  ProviderResult,
  StructuredGenerationRequest,
} from "./provider.js";

export class GeminiProvider implements ModelProvider {
  private readonly client: GoogleGenAI;

  public constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    this.client = new GoogleGenAI({ apiKey });
  }

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = toJSONSchema(request.schema);

    const interaction = await this.client.interactions.create({
      model: this.model,
      input: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: [
                "SYSTEM INSTRUCTIONS:",
                request.systemPrompt,
                "",
                "USER REQUEST:",
                request.userPrompt,
              ].join("\n"),
            },
          ],
        },
      ],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: jsonSchema,
      },
    });

    const rawText = interaction.output_text;

    if (!rawText) {
      throw new Error(
        `Gemini returned no ${request.schemaName} output.`,
      );
    }

    let parsedJson: unknown;

    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new Error(
        `Gemini returned invalid JSON for ${request.schemaName}.`,
      );
    }

    return {
      provider: "gemini",
      model: this.model,
      output: request.schema.parse(parsedJson),
      rawText,
    };
  }
}