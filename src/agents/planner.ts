import {
  ClarificationRoundSchema,
  TaskPlanSchema,
  type ClarificationRound,
  type PlanDecision,
  type TaskPlan,
} from "../schemas/plan.js";

import type { ModelProvider } from "../providers/provider.js";
import type { RepositoryContext } from "../repository/context.js";
import {
  formatActiveSkills,
  type LoadedSkill,
  type SkillSummary,
} from "../skills/loader.js";

export interface CreatePlanOptions {
  decisions?: PlanDecision[];
  specContent?: string;
  memoryContext?: string;
  activePlannerSkills?: LoadedSkill[];
}

export async function createClarificationQuestions(
  provider: ModelProvider,
  task: string,
  repository: RepositoryContext,
  options: {
    priorDecisions?: PlanDecision[];
    specContent?: string;
    memoryContext?: string;
    activePlannerSkills?: LoadedSkill[];
  } = {},
): Promise<ClarificationRound> {
  const specSection = options.specContent
    ? `\nSOURCE SPECIFICATION:\n${options.specContent}\n`
    : "";
  const memorySection = options.memoryContext
    ? `\nPROJECT MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${options.memoryContext}\n`
    : "";
  const plannerSkillsSection =
    options.activePlannerSkills && options.activePlannerSkills.length > 0
      ? `\nACTIVE PLANNER SKILLS:\n${formatActiveSkills(options.activePlannerSkills)}\n`
      : "";
  const priorDecisionsSection = formatDecisions(options.priorDecisions ?? []);

  const result = await provider.generateStructured({
    schemaName: "clarification_round",
    schema: ClarificationRoundSchema,
    cwd: repository.root,
    workerMeta: {
      role: "planner",
      isolateCwd: true,
    },

    systemPrompt: `
You are a senior software architect conducting a brief pre-implementation clarification pass.

Rules:
- Only ask questions whose answers materially affect architecture, interfaces, file boundaries, or acceptance criteria.
- Do not ask trivial questions or questions already answered in the task, specification, or prior decisions.
- Set needsClarification to false and return an empty questions array when the requirements are clear enough to plan.
- Return at most 4 concise, high-impact questions with concrete options and a recommendedOption when helpful.
`.trim(),

    userPrompt: `
TASK / GOAL:
${task}
${specSection}${memorySection}${plannerSkillsSection}
PRIOR HUMAN DECISIONS:
${priorDecisionsSection}

REPOSITORY ROOT:
${repository.root}

AVAILABLE REPOSITORY CONTEXT:
${repository.content}
`.trim(),
  });

  return result.output;
}

export async function createPlan(
  provider: ModelProvider,
  task: string,
  repository: RepositoryContext,
  availableSkills: SkillSummary[] = [],
  options: CreatePlanOptions = {},
): Promise<TaskPlan> {
  const skillsCatalog =
    availableSkills.length === 0
      ? "None"
      : availableSkills
          .map((skill) => {
            const rolesLabel =
              skill.roles && skill.roles.length > 0
                ? ` [roles: ${skill.roles.join(", ")}]`
                : "";
            return `- ${skill.name}${rolesLabel}: ${skill.description}`;
          })
          .join("\n");

  const decisionsSection = formatDecisions(options.decisions ?? []);
  const specSection = options.specContent
    ? `\nSOURCE SPECIFICATION:\n${options.specContent}\n`
    : "";
  const memorySection = options.memoryContext
    ? `\nPROJECT MEMORY (NAVIGATION ONLY — NOT AUTHORITY):\n${options.memoryContext}\n`
    : "";
  const plannerSkillsSection =
    options.activePlannerSkills && options.activePlannerSkills.length > 0
      ? `\nACTIVE PLANNER SKILLS:\n${formatActiveSkills(options.activePlannerSkills)}\n`
      : "";

  const result = await provider.generateStructured({
    schemaName: "task_plan",
    schema: TaskPlanSchema,
    cwd: repository.root,
    workerMeta: {
      role: "planner",
      isolateCwd: true,
    },

    systemPrompt: `
You are the planning agent in a coding workflow.

Your responsibility is to analyze the task and repository context and
produce a minimal, executable step-by-step implementation plan.

Rules:
- Workers executing plan steps are stateless, single-shot agents without file-browsing, shell, database, or browser tools; they can only return structured file edits (changes[]) within ownedPaths based on provided context.
- Do not write implementation code.
- Do not invent files that are not needed.
- Prefer modifying existing patterns over introducing new abstractions.
- Follow any ACTIVE PLANNER SKILLS contracts while decomposing steps and defining boundaries.
- Decompose non-trivial work into small, sequentially verifiable steps with explicit dependencies and measurable acceptanceCriteria.
- Never emit read-only "discover", "investigate", or "inspect" steps with expectedFiles: [] and ownedPaths: [] (upfront exploration belongs before planning via investigate or clarification). If a step must write an inventory, analysis, or evidence artifact, declare a concrete literal file or directory path in both expectedFiles and ownedPaths (no globs or wildcards like /**).
- Never emit standalone no-op "verify" or "review" steps with expectedFiles: [] and ownedPaths: []; attach deterministic verifyCommands directly to implementation steps instead (independent step and branch review run automatically).
- Populate ownedPaths with literal repository-relative file or directory paths (for a directory, use the literal directory path like \`database\` or \`.code-orchestrator/discovery\`, never \`database/**\`) and outOfScope when step boundaries are clear.
- Populate contextFiles with the small set of read-only reference files (interfaces, types, schemas, direct callers, test helpers) each step needs so workers receive focused context instead of full-repo dumps.
- Assign step-specific implementer skill names in step.skills (avoid mixing unrelated backend/UI skills across steps) and reviewer skill names in step.reviewSkills or plan.reviewSkills when specialized review skills exist.
- Scope verifyCommands proportionally to changed behavior and directly affected consumers/contracts rather than running unrelated suites by habit.
- Respect all HUMAN DECISIONS and any SOURCE SPECIFICATION provided.
- Treat PROJECT MEMORY strictly as navigation hints; verify claims against current repository source before relying on them.
- Set requiresApproval to true only on high-risk or irreversible milestones.
- Include validation commands only when they are visible in the repository.
- Select relevant skill names from AVAILABLE SKILLS in selectedSkills (or [] if none apply).
- Explicitly state assumptions and risks.
`.trim(),

    userPrompt: `
TASK:
${task}
${specSection}${memorySection}${plannerSkillsSection}
HUMAN DECISIONS:
${decisionsSection}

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

function formatDecisions(decisions: PlanDecision[]): string {
  if (decisions.length === 0) {
    return "None";
  }
  return decisions
    .map(
      (decision, index) =>
        `${index + 1}. Q: ${decision.question}\n   A: ${decision.answer}`,
    )
    .join("\n");
}
