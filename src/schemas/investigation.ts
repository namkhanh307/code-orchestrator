import { z } from "zod";

export const EvidenceItemSchema = z.object({
  file: z.string().min(1),
  symbol: z.string().optional(),
  lines: z.string().optional(),
  observation: z.string().min(1),
});

export const InvestigationReportSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
  confidence: z.enum(["high", "medium", "low"]),
  evidence: z.array(EvidenceItemSchema).min(1),
  executionTrace: z.array(z.string()),
  risksAndBlastRadius: z.array(z.string()),
  openQuestions: z.array(z.string()),
  recommendedNextStep: z.enum(["none", "plan_fix", "needs_human_decision"]),
  suggestedSpecMarkdown: z.string().optional(),
});

export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;
export type InvestigationReport = z.infer<typeof InvestigationReportSchema>;
