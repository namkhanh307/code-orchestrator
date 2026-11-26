import type { z } from "zod";

export type ProviderName = "agy" | "copilot";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface StructuredGenerationRequest<TSchema extends z.ZodType> {
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  schema: TSchema;
  effort?: ReasoningEffort;
  env?: NodeJS.ProcessEnv;
}

export interface ProviderResult<T> {
  provider: ProviderName;
  model: string;
  output: T;
  rawText: string;
}

export interface ModelProvider {
  generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>>;
}
