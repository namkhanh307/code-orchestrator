import {
  InvestigationReportSchema,
  type InvestigationReport,
} from "../schemas/investigation.js";
import type {
  ModelProvider,
  ReasoningEffort,
} from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import {
  formatActiveSkills,
  type LoadedSkill,
} from "../skills/loader.js";

/**
 * Input parameters for running a read-only codebase investigation.
 */
export interface InvestigateQuestionInput {
  provider: ModelProvider;
  question: string;
  repositoryContext: RepositoryContext | string;
  symbolContext?: string;
  memoryContext?: string;
  skillsContext?: LoadedSkill[] | string;
  effort?: ReasoningEffort;
  timeoutMs?: number;
}

const INVESTIGATOR_SYSTEM_PROMPT = `
You are the read-only investigation agent in a coding workflow.

Your responsibility is to answer questions about the codebase accurately by tracing execution paths, dependencies, and invariants from the provided context without modifying any files.

Rules:
- Strictly read-only mode: do not propose file edits, patches, or workspace mutations.
- Base every claim on observed source windows, symbol/relationship edges, and repository context.
- Every item in evidence[] must cite a concrete repository-relative file path and, whenever observed, lines and/or symbol along with a factual observation.
- Never fabricate file paths, symbol names, or line numbers. If a detail is not present in the provided context, record the gap in openQuestions and lower confidence accordingly.
- Treat PROJECT MEMORY strictly as navigation hints, never as authoritative truth over source code.
- Trace execution flow in executionTrace[] and call out affected callers, contracts, or edge cases in risksAndBlastRadius[].
- Set recommendedNextStep to "none" when no code change is needed, "plan_fix" when a concrete fix or feature should be planned, or "needs_human_decision" when a human decision is required first.
- Populate suggestedSpecMarkdown ONLY when recommendedNextStep === "plan_fix"; omit suggestedSpecMarkdown otherwise.
`.trim();

/**
 * Runs a read-only investigation against the provided repository, symbol, memory,
 * and diagnostic skill context, returning a schema-validated InvestigationReport.
 */
export async function investigateQuestion(
  input: InvestigateQuestionInput,
): Promise<InvestigationReport> {
  const repositorySection = formatRepositorySection(input.repositoryContext);
  const symbolSection = input.symbolContext?.trim()
    ? `\nSYMBOL & RELATIONSHIP CONTEXT:\n${input.symbolContext.trim()}\n`
    : "";
  const memorySection = input.memoryContext?.trim()
    ? `\nPROJECT MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${input.memoryContext.trim()}\n`
    : "";
  const formattedSkills = formatSkillsSection(input.skillsContext);
  const skillsSection = formattedSkills
    ? `\nACTIVE DIAGNOSTIC SKILLS:\n${formattedSkills}\n`
    : "";

  const userPrompt = `
INVESTIGATION QUESTION:
${input.question}
${symbolSection}${memorySection}${skillsSection}
${repositorySection}
`.trim();

  const cwd =
    typeof input.repositoryContext === "string"
      ? undefined
      : input.repositoryContext.root;

  const result = await withOptionalTimeout(
    input.provider.generateStructured({
      schemaName: "investigation_report",
      schema: InvestigationReportSchema,
      systemPrompt: INVESTIGATOR_SYSTEM_PROMPT,
      userPrompt,
      ...(cwd !== undefined ? { cwd } : {}),
      workerMeta: {
        role: "investigator",
        isolateCwd: true,
      },
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    }),
    input.timeoutMs,
  );

  return InvestigationReportSchema.parse(result.output);
}

function formatRepositorySection(
  repositoryContext: RepositoryContext | string,
): string {
  if (typeof repositoryContext === "string") {
    return `REPOSITORY CONTEXT:\n${repositoryContext}`;
  }

  return `
REPOSITORY ROOT:
${repositoryContext.root}

CONTEXT TRUNCATED:
${repositoryContext.truncated}

AVAILABLE REPOSITORY CONTEXT:
${repositoryContext.content}
`.trim();
}

function formatSkillsSection(
  skillsContext: LoadedSkill[] | string | undefined,
): string {
  if (!skillsContext) {
    return "";
  }
  if (typeof skillsContext === "string") {
    return skillsContext.trim();
  }
  if (skillsContext.length === 0) {
    return "";
  }
  return formatActiveSkills(skillsContext);
}

/**
 * Bounds waiting on a provider call when `timeoutMs` is configured.
 * `StructuredGenerationRequest` does not currently accept an `AbortSignal`,
 * so timing out rejects the awaited race without cancelling the underlying
 * provider process.
 */
async function withOptionalTimeout<T>(
  promise: Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (
    timeoutMs === undefined ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return promise;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Investigation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
