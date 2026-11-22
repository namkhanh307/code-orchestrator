import { loadConfig } from "./config.js";

import { createProviderForRole } from "./providers/factory.js";

import { createPlan } from "./agents/planner.js";
import { createImplementation } from "./agents/implementer.js";
import { reviewImplementation } from "./agents/reviewer.js";

import { collectRepositoryContext } from "./repository/context.js";
import { applyChanges } from "./repository/changes.js";

export interface WorkflowResult {
  task: string;
  plan: Awaited<ReturnType<typeof createPlan>>;
  implementation: Awaited<ReturnType<typeof createImplementation>>;
  review: Awaited<ReturnType<typeof reviewImplementation>>;
}

export async function runWorkflow(
  task: string,
): Promise<WorkflowResult> {
  const config = await loadConfig();

  const plannerProvider = createProviderForRole(config.roles.planner);
  const implementerProvider = createProviderForRole(config.roles.implementer);
  const reviewerProvider = createProviderForRole(config.roles.reviewer);

  console.log("\n[1/5] Collecting repository context...");

  const initialContext = await collectRepositoryContext(
    config.repositoryPath,
    config.maxContextCharacters,
  );

  console.log(
    `Collected ${initialContext.files.length} files` +
      (initialContext.truncated ? " (truncated)" : ""),
  );

  console.log(
    `\n[2/5] ${config.roles.planner.provider} planner (${config.roles.planner.model}, effort=${config.roles.planner.effort}) is creating a plan...`,
  );

  const plan = await createPlan(
    plannerProvider,
    task,
    initialContext,
  );

  console.log(JSON.stringify(plan, null, 2));

  console.log(
    `\n[3/5] ${config.roles.implementer.provider} implementer (${config.roles.implementer.model}, effort=${config.roles.implementer.effort}) is creating changes...`,
  );

  const implementation = await createImplementation(
    implementerProvider,
    task,
    plan,
    initialContext,
  );

  console.log(JSON.stringify(implementation, null, 2));

  console.log("\n[4/5] Applying proposed changes...");

  await applyChanges(config.repositoryPath, implementation);

  const updatedContext = await collectRepositoryContext(
    config.repositoryPath,
    config.maxContextCharacters,
  );

  console.log(
    `\n[5/5] ${config.roles.reviewer.provider} reviewer (${config.roles.reviewer.model}, effort=${config.roles.reviewer.effort}) is reviewing...`,
  );

  const review = await reviewImplementation(
    reviewerProvider,
    task,
    plan,
    implementation,
    updatedContext.content,
  );

  return {
    task,
    plan,
    implementation,
    review,
  };
}