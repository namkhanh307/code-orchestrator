import fs from "node:fs/promises";
import path from "node:path";

import type { ModelProvider } from "../providers/provider.js";
import {
  runHeadlessPlan,
  runInteractivePlan,
  type HeadlessPlanResult,
  type InteractivePlanResult,
  type PromptIO,
} from "./interview.js";

export async function compileSpecFileToPlan(input: {
  projectRoot: string;
  specPath: string;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  skillDirs?: string[];
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  const resolvedSpecPath = path.resolve(input.projectRoot, input.specPath);
  const specContent = (await fs.readFile(resolvedSpecPath, "utf8")).trim();

  if (!specContent) {
    throw new Error(`Specification file is empty: ${input.specPath}`);
  }

  return runInteractivePlan({
    projectRoot: input.projectRoot,
    goal: `Implement the specification in ${input.specPath}`,
    specContent,
    sourceSpecPath: input.specPath,
    maxClarificationRounds: 1,
    plannerProvider: input.plannerProvider,
    maxContextCharacters: input.maxContextCharacters,
    skillDirs: input.skillDirs,
    io: input.io,
  });
}

export async function compileSpecToPlanHeadless(input: {
  projectRoot: string;
  specPath: string;
  skipClarification?: boolean;
  autoApprove?: boolean;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  skillDirs?: string[];
}): Promise<HeadlessPlanResult> {
  const resolvedSpecPath = path.resolve(input.projectRoot, input.specPath);
  const specContent = (await fs.readFile(resolvedSpecPath, "utf8")).trim();

  if (!specContent) {
    throw new Error(`Specification file is empty: ${input.specPath}`);
  }

  return runHeadlessPlan({
    projectRoot: input.projectRoot,
    goal: `Implement the specification in ${input.specPath}`,
    specContent,
    sourceSpecPath: input.specPath,
    skipClarification: input.skipClarification,
    autoApprove: input.autoApprove,
    plannerProvider: input.plannerProvider,
    maxContextCharacters: input.maxContextCharacters,
    skillDirs: input.skillDirs,
  });
}
