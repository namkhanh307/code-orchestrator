import { z } from "zod";

import { CodeReviewSchema } from "./review.js";

export const RunStatusSchema = z.enum([
  "running",
  "paused_for_approval",
  "paused_on_blocker",
  "paused_on_failure",
  "completed",
  "failed",
]);

export const StepExecutionStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "paused",
  "failed",
]);

export const StepRunRecordSchema = z.object({
  stepId: z.string().min(1),
  status: StepExecutionStatusSchema,
  attempts: z.number().int().min(0),
  commitHash: z.string().optional(),
  lastError: z.string().optional(),
  blockerQuestion: z.string().optional(),
  humanNotes: z.array(z.string()),
  reviewSummary: z.string().optional(),
  reassessmentRequired: z.boolean().optional(),
  reassessmentSummary: z.string().optional(),
});

export const RunStateSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  planId: z.string().min(1),
  planPath: z.string().min(1),
  branch: z.string().min(1),
  worktreePath: z.string().min(1),
  baseCommit: z.string().min(1),
  status: RunStatusSchema,
  stepApprovalMode: z.boolean(),
  worktreeEnabled: z.boolean().optional(),
  currentStepIndex: z.number().int().min(0),
  steps: z.array(StepRunRecordSchema),
  finalReview: CodeReviewSchema.optional(),
  learnedCandidates: z
    .array(
      z.object({
        domain: z.string().min(1),
        id: z.string().min(1),
      }),
    )
    .optional(),
  approvedScopeDigest: z.string().regex(/^[A-F0-9]{64}$/).optional(),
  version: z.number().int().min(0).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type StepExecutionStatus = z.infer<typeof StepExecutionStatusSchema>;
export type StepRunRecord = z.infer<typeof StepRunRecordSchema>;
export type RunState = z.infer<typeof RunStateSchema>;
