import { z } from "zod";

export const PlanStepSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  expectedFiles: z.array(z.string()),
  ownedPaths: z.array(z.string().min(1)).optional(),
  contextFiles: z.array(z.string().min(1)).optional(),
  outOfScope: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  reviewSkills: z.array(z.string().min(1)).optional(),
  acceptanceCriteria: z.array(z.string()).min(1),
  dependencies: z.array(z.string()),
  requiresApproval: z.boolean().optional(),
  verifyCommands: z.array(z.string()).optional(),
});

export const TaskPlanSchema = z.object({
  objective: z.string().min(1),
  assumptions: z.array(z.string()),
  risks: z.array(z.string()),
  selectedSkills: z.array(z.string()),
  reviewSkills: z.array(z.string().min(1)).optional(),
  steps: z.array(PlanStepSchema).min(1),
  validationCommands: z.array(z.string()),
});

export const PlanDecisionSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
  decidedAt: z.string().min(1),
});

export const ClarificationQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  recommendedOption: z.string().min(1).optional(),
});

export const ClarificationRoundSchema = z.object({
  needsClarification: z.boolean(),
  rationale: z.string().min(1),
  questions: z.array(ClarificationQuestionSchema).max(4),
});

export const PlanArtifactSchema = TaskPlanSchema.extend({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  status: z.enum(["draft", "approved"]),
  sourceTask: z.string().min(1),
  sourceSpecPath: z.string().optional(),
  decisions: z.array(PlanDecisionSchema),
  scopeDigest: z.string().regex(/^[A-F0-9]{64}$/).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;
export type TaskPlan = z.infer<typeof TaskPlanSchema>;
export type PlanDecision = z.infer<typeof PlanDecisionSchema>;
export type ClarificationQuestion = z.infer<typeof ClarificationQuestionSchema>;
export type ClarificationRound = z.infer<typeof ClarificationRoundSchema>;
export type PlanArtifact = z.infer<typeof PlanArtifactSchema>;
