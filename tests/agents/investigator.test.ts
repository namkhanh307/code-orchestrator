import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { investigateQuestion } from "../../src/agents/investigator.js";
import type { ModelProvider } from "../../src/providers/provider.js";
import {
  InvestigationReportSchema,
  type InvestigationReport,
} from "../../src/schemas/investigation.js";

function makeValidReport(
  overrides: Partial<InvestigationReport> = {},
): InvestigationReport {
  return {
    question: "How does runWorkflow dispatch steps?",
    answer: "runWorkflow creates a plan artifact and executes it via executePlanRun.",
    confidence: "high",
    evidence: [
      {
        file: "src/orchestrator.ts",
        symbol: "runWorkflow",
        lines: "73-114",
        observation: "Loads config, builds a plan, and invokes executePlanRun.",
      },
    ],
    executionTrace: [
      "src/index.ts:runCli -> src/orchestrator.ts:runWorkflow",
      "src/orchestrator.ts:runWorkflow -> src/execution/step-executor.ts:executePlanRun",
    ],
    risksAndBlastRadius: ["Changes to executePlanRun affect both run and resume."],
    openQuestions: [],
    recommendedNextStep: "none",
    ...overrides,
  };
}

describe("InvestigationReportSchema", () => {
  it("accepts a valid investigation report", () => {
    const report = makeValidReport({
      recommendedNextStep: "plan_fix",
      suggestedSpecMarkdown: "# Fix Plan\n\nUpdate step execution.",
    });
    const parsed = InvestigationReportSchema.parse(report);
    assert.equal(parsed.question, report.question);
    assert.equal(parsed.confidence, "high");
    assert.equal(parsed.evidence.length, 1);
    assert.equal(parsed.suggestedSpecMarkdown, report.suggestedSpecMarkdown);
  });

  it("rejects an empty evidence array", () => {
    const invalid = makeValidReport({ evidence: [] });
    assert.throws(() => InvestigationReportSchema.parse(invalid));
  });

  it("rejects an invalid confidence value", () => {
    const invalid = {
      ...makeValidReport(),
      confidence: "certain",
    };
    assert.throws(() => InvestigationReportSchema.parse(invalid));
  });
});

describe("investigateQuestion", () => {
  it("passes repository, symbol, memory, and skills contexts to the provider", async () => {
    const report = makeValidReport();
    let capturedRequest:
      | Parameters<ModelProvider["generateStructured"]>[0]
      | undefined;

    const provider = {
      generateStructured: async (
        request: Parameters<ModelProvider["generateStructured"]>[0],
      ) => {
        capturedRequest = request;
        return {
          output: report,
          rawText: JSON.stringify(report),
        };
      },
    } as unknown as ModelProvider;

    const result = await investigateQuestion({
      provider,
      question: "How is config loaded?",
      repositoryContext: "FILE: src/config.ts\nexport async function loadConfig() {}",
      symbolContext: "Symbol: loadConfig (src/config.ts:102)",
      memoryContext: "- [config/load] Reads global then project JSON",
      skillsContext: "### Skill: diagnosing-bugs\nTrace root cause first.",
      effort: "high",
    });

    assert.deepEqual(result, report);
    assert.ok(capturedRequest);
    assert.equal(capturedRequest.schemaName, "investigation_report");
    assert.equal(capturedRequest.schema, InvestigationReportSchema);
    assert.equal(capturedRequest.effort, "high");
    assert.match(capturedRequest.userPrompt, /INVESTIGATION QUESTION:\s+How is config loaded\?/);
    assert.match(
      capturedRequest.userPrompt,
      /SYMBOL & RELATIONSHIP CONTEXT:[\s\S]*Symbol: loadConfig/,
    );
    assert.match(
      capturedRequest.userPrompt,
      /PROJECT MEMORY \(NAVIGATION ONLY — NOT AUTHORITY\):[\s\S]*Reads global then project JSON/,
    );
    assert.match(
      capturedRequest.userPrompt,
      /ACTIVE DIAGNOSTIC SKILLS:[\s\S]*diagnosing-bugs/,
    );
    assert.match(
      capturedRequest.userPrompt,
      /REPOSITORY CONTEXT:[\s\S]*src\/config\.ts/,
    );
  });

  it("rejects when timeoutMs elapses before provider resolves", async () => {
    const slowProvider = {
      generateStructured: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              output: makeValidReport(),
              rawText: "{}",
            });
          }, 60);
        }),
    } as unknown as ModelProvider;

    await assert.rejects(
      () =>
        investigateQuestion({
          provider: slowProvider,
          question: "Why does it hang?",
          repositoryContext: "src/index.ts",
          timeoutMs: 10,
        }),
      /Investigation timed out after 10ms/,
    );
  });
});
