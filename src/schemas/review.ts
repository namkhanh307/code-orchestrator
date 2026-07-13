import { z } from "zod";

export const CodeReviewSchema = z.object({
  decision: z.enum(["approve", "request_changes"]),
  summary: z.string().min(1),

  findings: z.array(
    z.object({
      severity: z.enum(["low", "medium", "high"]),
      file: z.string().optional(),
      message: z.string().min(1),
      suggestedFix: z.string().optional(),
    }),
  ),

  requirementCoverage: z.array(
    z.object({
      requirement: z.string(),
      satisfied: z.boolean(),
      explanation: z.string(),
    }),
  ),
});

export type CodeReview = z.infer<typeof CodeReviewSchema>;