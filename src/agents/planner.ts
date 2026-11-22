import {
  TaskPlanSchema,
  type TaskPlan,
} from "../schemas/plan.js";

import type { ModelProvider } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import type { SkillSummary } from "../skills/loader.js";

export async function createPlan(
  provider: ModelProvider,
  task: string,
  repository: RepositoryContext,
  availableSkills: SkillSummary[] = [],
): Promise<TaskPlan> {
  const skillsCatalog =
    availableSkills.length === 0
      ? "None"
      : availableSkills
          .map((skill) => `- ${skill.name}: ${skill.description}`)
          .join("\n");

  const result = await provider.generateStructured({
    schemaName: "task_plan",
    schema: TaskPlanSchema,

    systemPrompt: `
You are the planning agent in a coding workflow.

Your responsibility is to analyze the task and repository context and
produce a minimal, executable implementation plan.

Rules:
- Do not write implementation code.
- Do not invent files that are not needed.
- Prefer modifying existing patterns over introducing new abstractions.
- Include measurable acceptance criteria.
- Include validation commands only when they are visible in the repository.
- Select relevant skill names from AVAILABLE SKILLS in selectedSkills (or [] if none apply).
- Explicitly state assumptions and risks.
`.trim(),

    userPrompt: `
TASK:
${task}

AVAILABLE SKILLS:
${skillsCatalog}

REPOSITORY ROOT:
${repository.root}

CONTEXT TRUNCATED:
${repository.truncated}

AVAILABLE REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}
