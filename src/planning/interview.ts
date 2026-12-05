import fs from "node:fs/promises";
import readline from "node:readline/promises";

import {
  createClarificationQuestions,
  createPlan,
} from "../agents/planner.js";
import { formatMemoryForPrompt, queryMemory } from "../memory/store.js";
import type { ModelProvider } from "../providers/provider.js";
import { collectRepositoryContext } from "../repository/context.js";
import type {
  ClarificationQuestion,
  PlanArtifact,
  PlanDecision,
} from "../schemas/plan.js";
import {
  loadSelectedSkills,
  loadSkillIndex,
  selectSkillsForPlanning,
} from "../skills/loader.js";
import {
  approvePlanArtifact,
  createPlanArtifact,
  orderPlanSteps,
  savePlanArtifact,
} from "./plan-store.js";

export interface PromptIO {
  isInteractive: boolean;
  writeLine(text: string): void;
  askText(prompt: string): Promise<string>;
  askChoice<T extends string>(
    prompt: string,
    choices: readonly T[],
    defaultChoice?: T,
  ): Promise<T>;
  close?(): void;
}

export function createTerminalPromptIO(): PromptIO {
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = isInteractive
    ? readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      })
    : undefined;

  return {
    isInteractive,
    writeLine(text: string): void {
      console.log(text);
    },
    async askText(prompt: string): Promise<string> {
      if (!rl) {
        throw new Error("Terminal is not interactive.");
      }
      return (await rl.question(`${prompt} `)).trim();
    },
    async askChoice<T extends string>(
      prompt: string,
      choices: readonly T[],
      defaultChoice?: T,
    ): Promise<T> {
      if (!rl) {
        throw new Error("Terminal is not interactive.");
      }

      const label = choices
        .map((choice) => (choice === defaultChoice ? `[${choice}]` : choice))
        .join("/");

      while (true) {
        const raw = (await rl.question(`${prompt} (${label}): `)).trim();
        if (!raw && defaultChoice !== undefined) {
          return defaultChoice;
        }

        const matched = choices.find(
          (choice) => choice.toLowerCase() === raw.toLowerCase(),
        );
        if (matched !== undefined) {
          return matched;
        }

        console.log(`Please enter one of: ${choices.join(", ")}`);
      }
    },
    close(): void {
      rl?.close();
    },
  };
}

export interface InteractivePlanResult {
  action: "approved" | "draft" | "aborted";
  planPath?: string;
  plan?: PlanArtifact;
}

export type HeadlessPlanResult =
  | {
      action: "needs_clarification";
      needsClarification: true;
      rationale: string;
      questions: ClarificationQuestion[];
    }
  | {
      action: "draft" | "approved";
      needsClarification: false;
      rationale: string;
      questions: [];
      planPath: string;
      plan: PlanArtifact;
    };

export function formatHeadlessPlanJson(result: HeadlessPlanResult): string {
  if (result.needsClarification) {
    return JSON.stringify(
      {
        action: result.action,
        needsClarification: true,
        rationale: result.rationale,
        questions: result.questions,
      },
      null,
      2,
    );
  }

  return JSON.stringify(
    {
      action: result.action,
      needsClarification: false,
      rationale: result.rationale,
      questions: result.questions,
      planPath: result.planPath,
      planId: result.plan.id,
      status: result.plan.status,
      stepCount: result.plan.steps.length,
      plan: result.plan,
    },
    null,
    2,
  );
}

export async function runInteractivePlan(input: {
  projectRoot: string;
  goal: string;
  specContent?: string;
  sourceSpecPath?: string;
  maxClarificationRounds?: number;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  skillDirs?: string[];
  io: PromptIO;
}): Promise<InteractivePlanResult> {
  if (!input.io.isInteractive) {
    throw new Error(
      "Interactive planning requires a TTY terminal. Use `code-orchestrator run --plan <approved-plan.json>` for non-interactive runs.",
    );
  }

  const maxRounds = input.maxClarificationRounds ?? 2;
  const [repoContext, skillIndex, memoryResult] = await Promise.all([
    collectRepositoryContext(input.projectRoot, input.maxContextCharacters),
    loadSkillIndex(input.projectRoot, undefined, { skillDirs: input.skillDirs }),
    queryMemory(input.projectRoot, { topic: input.goal }).catch(() => undefined),
  ]);
  const memoryContext = memoryResult ? formatMemoryForPrompt(memoryResult) : "";
  const plannerMatched = selectSkillsForPlanning(
    input.goal,
    input.specContent,
    skillIndex,
  );
  const activePlannerSkills = await loadSelectedSkills(
    plannerMatched.map((s) => s.name),
    skillIndex,
    { role: "planner", maxTotalChars: 12_000 },
  );

  const decisions: PlanDecision[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    input.io.writeLine(
      `\n[Clarification ${round}/${maxRounds}] Checking requirement clarity...`,
    );
    const clarification = await createClarificationQuestions(
      input.plannerProvider,
      input.goal,
      repoContext,
      {
        priorDecisions: decisions,
        specContent: input.specContent,
        memoryContext: memoryContext || undefined,
        activePlannerSkills,
      },
    );

    if (!clarification.needsClarification || clarification.questions.length === 0) {
      break;
    }

    input.io.writeLine(clarification.rationale);

    for (const q of clarification.questions) {
      input.io.writeLine(`\n${q.question}`);
      if (q.options && q.options.length > 0) {
        for (let i = 0; i < q.options.length; i++) {
          const option = q.options[i]!;
          const recommendedTag =
            option === q.recommendedOption ? " (Recommended)" : "";
          input.io.writeLine(`  ${i + 1}. ${option}${recommendedTag}`);
        }
      }

      const hint = q.recommendedOption
        ? `Answer [Enter for "${q.recommendedOption}"]:`
        : "Answer:";
      const rawAnswer = await input.io.askText(hint);
      const answer = resolveOptionOrText(
        rawAnswer,
        q.options,
        q.recommendedOption,
      );

      decisions.push({
        question: q.question,
        answer,
        decidedAt: new Date().toISOString(),
      });
    }
  }

  input.io.writeLine("\nGenerating draft execution plan...");
  const taskPlan = await createPlan(
    input.plannerProvider,
    input.goal,
    repoContext,
    skillIndex,
    {
      decisions,
      specContent: input.specContent,
      memoryContext: memoryContext || undefined,
      activePlannerSkills,
    },
  );

  const orderedSteps = orderPlanSteps(taskPlan.steps);
  const draftArtifact = createPlanArtifact({
    taskPlan: {
      ...taskPlan,
      steps: orderedSteps,
    },
    sourceTask: input.goal,
    sourceSpecPath: input.sourceSpecPath,
    decisions,
    status: "draft",
  });

  const planPath = await savePlanArtifact(input.projectRoot, draftArtifact);

  input.io.writeLine(`\nDraft plan saved to: ${planPath}`);
  input.io.writeLine(`Objective: ${draftArtifact.objective}`);
  for (let idx = 0; idx < draftArtifact.steps.length; idx++) {
    const step = draftArtifact.steps[idx]!;
    const approvalTag = step.requiresApproval ? " [requiresApproval]" : "";
    input.io.writeLine(
      `  ${idx + 1}. [${step.id}] ${step.description}${approvalTag}`,
    );
  }

  const choice = await input.io.askChoice(
    "\nPlan decision",
    ["approve", "edit", "abort"] as const,
    "approve",
  );

  if (choice === "approve") {
    const approved = await approvePlanArtifact(planPath);
    input.io.writeLine(`Plan approved: ${planPath}`);
    return {
      action: "approved",
      planPath,
      plan: approved,
    };
  }

  if (choice === "edit") {
    input.io.writeLine(
      `Draft left for editing. Run: code-orchestrator run --plan "${planPath}"`,
    );
    return {
      action: "draft",
      planPath,
      plan: draftArtifact,
    };
  }

  await fs.rm(planPath, { force: true });
  input.io.writeLine("Plan aborted and draft deleted.");
  return {
    action: "aborted",
  };
}

export async function runHeadlessPlan(input: {
  projectRoot: string;
  goal: string;
  specContent?: string;
  sourceSpecPath?: string;
  decisions?: PlanDecision[];
  skipClarification?: boolean;
  autoApprove?: boolean;
  plannerProvider: ModelProvider;
  maxContextCharacters: number;
  skillDirs?: string[];
}): Promise<HeadlessPlanResult> {
  const [repoContext, skillIndex, memoryResult] = await Promise.all([
    collectRepositoryContext(input.projectRoot, input.maxContextCharacters),
    loadSkillIndex(input.projectRoot, undefined, { skillDirs: input.skillDirs }),
    queryMemory(input.projectRoot, { topic: input.goal }).catch(() => undefined),
  ]);
  const memoryContext = memoryResult ? formatMemoryForPrompt(memoryResult) : "";
  const plannerMatched = selectSkillsForPlanning(
    input.goal,
    input.specContent,
    skillIndex,
  );
  const activePlannerSkills = await loadSelectedSkills(
    plannerMatched.map((s) => s.name),
    skillIndex,
    { role: "planner", maxTotalChars: 12_000 },
  );

  let rationale = "Clarification skipped.";
  if (!input.skipClarification) {
    const clarification = await createClarificationQuestions(
      input.plannerProvider,
      input.goal,
      repoContext,
      {
        priorDecisions: input.decisions ?? [],
        specContent: input.specContent,
        memoryContext: memoryContext || undefined,
        activePlannerSkills,
      },
    );
    if (clarification.needsClarification && clarification.questions.length > 0) {
      return {
        action: "needs_clarification",
        needsClarification: true,
        rationale: clarification.rationale,
        questions: clarification.questions,
      };
    }
    rationale =
      clarification.needsClarification && clarification.questions.length === 0
        ? "Planner flagged clarification without questions; proceeding to plan."
        : clarification.rationale;
  }

  const taskPlan = await createPlan(
    input.plannerProvider,
    input.goal,
    repoContext,
    skillIndex,
    {
      decisions: input.decisions ?? [],
      specContent: input.specContent,
      memoryContext: memoryContext || undefined,
      activePlannerSkills,
    },
  );

  const orderedSteps = orderPlanSteps(taskPlan.steps);
  const status = input.autoApprove ? "approved" : "draft";
  const artifact = createPlanArtifact({
    taskPlan: {
      ...taskPlan,
      steps: orderedSteps,
    },
    sourceTask: input.goal,
    sourceSpecPath: input.sourceSpecPath,
    decisions: input.decisions ?? [],
    status,
  });

  const planPath = await savePlanArtifact(input.projectRoot, artifact);

  return {
    action: status,
    needsClarification: false,
    rationale,
    questions: [],
    planPath,
    plan: artifact,
  };
}

function resolveOptionOrText(
  rawAnswer: string,
  options?: string[],
  recommendedOption?: string,
): string {
  const trimmed = rawAnswer.trim();
  if (!trimmed) {
    return recommendedOption ?? "No preference / use default";
  }

  if (options && options.length > 0 && /^\d+$/.test(trimmed)) {
    const index = Number.parseInt(trimmed, 10) - 1;
    if (index >= 0 && index < options.length) {
      const selected = options[index];
      if (selected !== undefined) {
        return selected;
      }
    }
  }

  return trimmed;
}
