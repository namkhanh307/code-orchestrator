import { z } from "zod";

export const PlanStepSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  expectedFiles: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  dependencies: z.array(z.string()),
});

export const TaskPlanSchema = z.object({
  objective: z.string().min(1),
  assumptions: z.array(z.string()),
  risks: z.array(z.string()),
  selectedSkills: z.array(z.string()),
  steps: z.array(PlanStepSchema).min(1),
  validationCommands: z.array(z.string()),
});

export type TaskPlan = z.infer<typeof TaskPlanSchema>;