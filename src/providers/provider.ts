import type { z } from "zod";

import type { WorkerSessionsConfig } from "../config.js";

export type ProviderName = "agy" | "copilot";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type WorkerRole =
  | "planner"
  | "investigator"
  | "implementer"
  | "reviewer";

export interface WorkerSessionMeta {
  role: WorkerRole;
  runId?: string;
  stepId?: string;
  isolateCwd?: boolean;
}

export interface ProviderSessionOptions {
  repoRoot?: string;
  workerSessions?: Partial<WorkerSessionsConfig>;
  checkEphemeralFlag?: boolean;
}

export interface StructuredGenerationRequest<TSchema extends z.ZodType> {
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  schema: TSchema;
  effort?: ReasoningEffort;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  workerMeta?: WorkerSessionMeta;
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
