import { z } from "zod";

export const FileChangeSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("create"),
    path: z.string().min(1),
    content: z.string(),
  }),

  z.object({
    operation: z.literal("update"),
    path: z.string().min(1),
    content: z.string(),
  }),

  z.object({
    operation: z.literal("delete"),
    path: z.string().min(1),
  }),
]);

export const ImplementationBlockerSchema = z.object({
  reason: z.string().min(1),
  question: z.string().min(1),
});

export const ImplementationResultSchema = z.object({
  summary: z.string().min(1),
  changes: z.array(FileChangeSchema),
  validationCommands: z.array(z.string()),
  concerns: z.array(z.string()),
  rootCauseReassessment: z.string().min(1).optional(),
  blocker: ImplementationBlockerSchema.optional(),
});

export type ImplementationBlocker = z.infer<typeof ImplementationBlockerSchema>;
export type ImplementationResult = z.infer<
  typeof ImplementationResultSchema
>;
