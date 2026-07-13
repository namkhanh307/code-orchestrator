import {
  ImplementationResultSchema,
  type ImplementationResult,
} from "../schemas/implementation.js";

import type { ModelProvider } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import type { TaskPlan } from "../schemas/plan.js";

export async function createImplementation(
  provider: ModelProvider,
  task: string,
  plan: TaskPlan,
  repository: RepositoryContext,
): Promise<ImplementationResult> {
  const result = await provider.generateStructured({
    schemaName: "implementation_result",
    schema: ImplementationResultSchema,

    systemPrompt: `
You are the implementation agent in a coding workflow.

Produce the smallest correct change that satisfies the approved plan.

Rules:
- Follow existing repository conventions.
- Only modify files required by the task.
- For create and update operations, return the COMPLETE final file content.
- Never modify .git files.
- Never include generated dependency folders.
- Do not claim tests passed because you cannot execute commands.
- Put any uncertainty in concerns.
`.trim(),

    userPrompt: `
ORIGINAL TASK:
${task}

APPROVED PLAN:
${JSON.stringify(plan, null, 2)}

REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}