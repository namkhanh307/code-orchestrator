import { z } from "zod";

export const MemoryIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,79}$/,
    "Memory ID must be lowercase kebab-case (1-80 chars, starting with a-z0-9).",
  );

export const Sha256Schema = z
  .string()
  .regex(/^[A-F0-9]{64}$/, "SHA256 digest must be 64 uppercase hex characters.");

export const MemorySourceFileSchema = z.object({
  path: z.string().min(1),
  sha256: Sha256Schema,
});

export const MemoryProvenanceSchema = z.object({
  branch: z.string().min(1),
  commit: z.string().min(1),
  recordedAt: z.string().min(1),
  sourcesDirty: z.boolean(),
  uncommittedSourcePaths: z.array(z.string().min(1)),
});

export const MemoryLessonStatusSchema = z.enum([
  "candidate",
  "verified",
  "historical",
]);

export const MemoryLessonSchema = z
  .object({
    id: MemoryIdSchema,
    summary: z.string().min(1).max(1200),
    status: MemoryLessonStatusSchema,
    sourceFiles: z.array(MemorySourceFileSchema).min(1),
    evidence: z.string(),
    lastVerifiedAt: z.string().min(1).nullable(),
    testFilter: z.string().optional(),
    bugRef: z.string().optional(),
    provenance: MemoryProvenanceSchema.optional(),
  })
  .superRefine((lesson, ctx) => {
    if (lesson.status === "verified") {
      if (lesson.evidence.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: "Verified lessons require non-empty evidence.",
        });
      }
      if (lesson.lastVerifiedAt === null) {
        ctx.addIssue({
          code: "custom",
          path: ["lastVerifiedAt"],
          message: "Verified lessons require a non-null lastVerifiedAt timestamp.",
        });
      }
    } else if (lesson.lastVerifiedAt !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["lastVerifiedAt"],
        message: "Only verified lessons may have a non-null lastVerifiedAt timestamp.",
      });
    }

    if (lesson.provenance) {
      const sourcePathSet = new Set(lesson.sourceFiles.map((s) => s.path));
      for (const dirtyPath of lesson.provenance.uncommittedSourcePaths) {
        if (!sourcePathSet.has(dirtyPath)) {
          ctx.addIssue({
            code: "custom",
            path: ["provenance", "uncommittedSourcePaths"],
            message: `Uncommitted source path "${dirtyPath}" must belong to sourceFiles.`,
          });
        }
      }
    }
  });

export const MemoryDomainCardSchema = z.object({
  schemaVersion: z.literal(1),
  id: MemoryIdSchema,
  references: z.array(z.string().min(1)),
  lessons: z.array(MemoryLessonSchema),
});

export const MemoryIndexEntrySchema = z.object({
  id: MemoryIdSchema,
  keywords: z.array(z.string().min(1)),
  paths: z.array(z.string().min(1)),
});

export const MemoryIndexSchema = z.object({
  schemaVersion: z.literal(1),
  domains: z.array(MemoryIndexEntrySchema),
});

export type MemoryId = z.infer<typeof MemoryIdSchema>;
export type MemorySourceFile = z.infer<typeof MemorySourceFileSchema>;
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;
export type MemoryLessonStatus = z.infer<typeof MemoryLessonStatusSchema>;
export type MemoryLesson = z.infer<typeof MemoryLessonSchema>;
export type MemoryDomainCard = z.infer<typeof MemoryDomainCardSchema>;
export type MemoryIndexEntry = z.infer<typeof MemoryIndexEntrySchema>;
export type MemoryIndex = z.infer<typeof MemoryIndexSchema>;
