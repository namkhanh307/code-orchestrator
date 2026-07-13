import type { z } from "zod";

export interface StructuredGenerationRequest<TSchema extends z.ZodType> {
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  schema: TSchema;
}

export interface ProviderResult<T> {
  provider: "openai" | "gemini";
  model: string;
  output: T;
  rawText: string;
}

export interface ModelProvider {
  generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>>;
}