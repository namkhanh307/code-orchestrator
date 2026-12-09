import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toJSONSchema, type z } from "zod";

import {
  appendModelConfigHint,
  buildWorkerSubprocessEnv,
  defaultCliRunner,
  formatProviderCliExitError,
  type CliRunner,
} from "./cli-runner.js";
import type {
  ModelProvider,
  ProviderResult,
  ProviderSessionOptions,
  ReasoningEffort,
  StructuredGenerationRequest,
} from "./provider.js";
import {
  cleanupAgySession,
  extractAgyConversationId,
  formatWorkerPrompt,
  resolveWorkerCwd,
  shouldKeepWorkerSessions,
  supportsAgyEphemeralFlag,
} from "./session-cleanup.js";

export type { ProviderSessionOptions } from "./provider.js";

export class AgyCliProvider implements ModelProvider {
  private readonly model: string;

  public constructor(
    model: string,
    private readonly defaultEffort: ReasoningEffort = "medium",
    private readonly runner: CliRunner = defaultCliRunner,
    private readonly sessionOptions: ProviderSessionOptions = {},
  ) {
    this.model = model.trim();
  }

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = JSON.stringify(toJSONSchema(request.schema));
    const effort = request.effort ?? this.defaultEffort;
    const envForSession = request.env ?? process.env;
    const keepSessions = shouldKeepWorkerSessions(
      this.sessionOptions.workerSessions,
      envForSession,
    );
    const shouldProbeEphemeral =
      !keepSessions &&
      (this.sessionOptions.checkEphemeralFlag === true ||
        (this.sessionOptions.checkEphemeralFlag !== false &&
          this.runner === defaultCliRunner));
    const usedEphemeralFlag = shouldProbeEphemeral
      ? await supportsAgyEphemeralFlag(this.runner, {
          checkEphemeralFlag: this.sessionOptions.checkEphemeralFlag,
          timeoutMs: this.sessionOptions.workerSessions?.cleanupTimeoutMs,
        })
      : false;

    const prompt = formatWorkerPrompt(
      [
        "IMPORTANT: Respond ONLY with valid JSON matching the requested schema. Do not invoke any file, shell, browser, or web tools.",
        "",
        "SYSTEM INSTRUCTIONS:",
        request.systemPrompt,
        "",
        "USER REQUEST:",
        request.userPrompt,
      ].join("\n"),
      request.workerMeta,
    );

    const scratchDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "code-orch-agy-"),
    );
    const safeName = request.schemaName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const schemaPath = path.join(scratchDir, `${safeName}.schema.json`);
    let conversationId: string | undefined;

    try {
      const resolvedCwd = this.sessionOptions.repoRoot
        ? await resolveWorkerCwd({
            requestedCwd: request.cwd,
            repoRoot: this.sessionOptions.repoRoot,
            meta: request.workerMeta,
            workerSessions: this.sessionOptions.workerSessions,
          })
        : request.cwd;
      const spawnCwd = resolvedCwd ?? scratchDir;

      await fs.writeFile(schemaPath, jsonSchema, "utf8");

      const args = [
        "--disable-slash-commands",
        "--output-format",
        "json",
        "--model",
        this.model,
        "--effort",
        effort,
        "--json-schema",
        schemaPath,
        ...(usedEphemeralFlag ? ["--ephemeral"] : []),
      ];

      const execResult = await this.runner("agy", args, {
        cwd: spawnCwd,
        stdin: prompt,
        env: buildWorkerSubprocessEnv(request.env),
      });

      conversationId = extractAgyConversationId(execResult.stdout);

      if (execResult.exitCode !== 0) {
        throw new Error(
          formatProviderCliExitError(
            "agy",
            execResult,
            request.schemaName,
            request.workerMeta?.role,
          ),
        );
      }

      const rawText = execResult.stdout.trim();
      if (!rawText) {
        throw new Error(`agy returned empty output for ${request.schemaName}.`);
      }

      const payload = unwrapAgyPayload(
        rawText,
        request.schemaName,
        request.workerMeta?.role,
      );
      return {
        provider: "agy",
        model: this.model,
        output: request.schema.parse(payload),
        rawText,
      };
    } finally {
      if (!keepSessions && conversationId && !usedEphemeralFlag) {
        try {
          await cleanupAgySession(conversationId, {
            runner: this.runner,
            timeoutMs: this.sessionOptions.workerSessions?.cleanupTimeoutMs,
            env: envForSession,
          });
        } catch {
          // Never mask worker result or error
        }
      }
      await fs.rm(scratchDir, { recursive: true, force: true });
    }
  }
}

function unwrapAgyPayload(
  rawText: string,
  schemaName: string,
  role?: string,
): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`agy returned invalid JSON for ${schemaName}.`);
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;

    if (record.status === "ERROR") {
      const errorDetail =
        typeof record.error === "string" && record.error.trim().length > 0
          ? record.error
          : rawText;
      throw new Error(
        appendModelConfigHint(
          `agy returned error status for ${schemaName}: ${errorDetail}`,
          errorDetail,
          role,
        ),
      );
    }

    if (
      record.structured_output !== undefined &&
      record.structured_output !== null
    ) {
      return record.structured_output;
    }

    if (typeof record.response === "string") {
      return parseEmbeddedJsonString(record.response);
    }

    if (typeof record.result === "string") {
      return parseEmbeddedJsonString(record.result);
    }
  }

  return parsed;
}

function parseEmbeddedJsonString(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fencedMatch ? fencedMatch[1].trim() : text;

    try {
      return JSON.parse(candidate);
    } catch {
      const firstBrace = candidate.indexOf("{");
      const lastBrace = candidate.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        } catch {
          // fall through
        }
      }
      return text;
    }
  }
}
