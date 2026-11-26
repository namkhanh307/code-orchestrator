import { z } from "zod";

export const CandidateLessonSuggestionSchema = z.object({
  domain: z.string().min(1),
  id: z.string().min(1),
  summary: z.string().min(1).max(1200),
  sourceFiles: z.array(z.string().min(1)).min(1),
  keywords: z.array(z.string().min(1)),
});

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

  candidateLessons: z.array(CandidateLessonSuggestionSchema).optional(),
});

export type CandidateLessonSuggestion = z.infer<
  typeof CandidateLessonSuggestionSchema
>;
export type CodeReview = z.infer<typeof CodeReviewSchema>;
