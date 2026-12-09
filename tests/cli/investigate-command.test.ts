import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { parseCliArgs } from "../../src/cli/args.js";
import { ensureGlobalHome } from "../../src/cli/setup.js";
import type { OrchestratorConfig } from "../../src/config.js";
import { runCli } from "../../src/index.js";
import {
  extractPathHintsFromQuestion,
  resolveNonConflictingFilePath,
  runInvestigation,
} from "../../src/orchestrator.js";
import type { ModelProvider } from "../../src/providers/provider.js";
import type { GarfRunner } from "../../src/repository/symbol-context.js";
import type { InvestigationReport } from "../../src/schemas/investigation.js";

function makeSampleReport(
  overrides: Partial<InvestigationReport> = {},
): InvestigationReport {
  return {
    question: "How does auth work?",
    answer: "CLI providers use local auth without API keys.",
    confidence: "high",
    evidence: [
      {
        file: "src/sample.ts",
        symbol: "greet",
        lines: "1-3",
        observation: "Returns greeting string.",
      },
    ],
    executionTrace: ["src/sample.ts:greet"],
    risksAndBlastRadius: [],
    openQuestions: [],
    recommendedNextStep: "none",
    ...overrides,
  };
}

function makeTestConfig(repoRoot: string): OrchestratorConfig {
  return {
    roles: {
      planner: {
        provider: "agy",
        model: "gemini-4-hydrogen",
        effort: "high",
      },
      implementer: {
        provider: "agy",
        model: "gemini-4-hydrogen",
        effort: "medium",
      },
      reviewer: {
        provider: "agy",
        model: "gemini-4-hydrogen",
        effort: "medium",
      },
    },
    verifyCommands: ["npm run typecheck"],
    maxRetries: 3,
    maxContextCharacters: 50_000,
    repositoryPath: repoRoot,
  };
}

describe("investigate CLI command", () => {
  it("parses investigate with repeatable --path/--symbol, --json, and --save-spec", () => {
    const parsed = parseCliArgs([
      "investigate",
      "How",
      "does",
      "runWorkflow",
      "work?",
      "--path",
      "src/orchestrator.ts",
      "--path",
      "src/index.ts",
      "--symbol",
      "runWorkflow",
      "--symbol",
      "createPlan",
      "--json",
      "--save-spec",
      "docs/fix-spec.md",
    ]);

    assert.deepEqual(parsed, {
      command: "investigate",
      question: "How does runWorkflow work?",
      paths: ["src/orchestrator.ts", "src/index.ts"],
      symbols: ["runWorkflow", "createPlan"],
      json: true,
      saveSpecPath: "docs/fix-spec.md",
    });
  });

  it("rejects investigate without a question or with an unknown flag", () => {
    assert.throws(
      () => parseCliArgs(["investigate", "--json"]),
      /Provide a "<question>" for `investigate`/,
    );
    assert.throws(
      () => parseCliArgs(["investigate", "Why?", "--bogus"]),
      /Unknown flag for investigate: --bogus/,
    );
  });

  it("emits clean parseable JSON to stdout and redirects console logs to stderr under --json", async () => {
    const report = makeSampleReport();
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runCli(
      ["investigate", "How does auth work?", "--json"],
      {
        runInvestigation: async () => {
          console.log("diagnostic stdout noise");
          console.warn("diagnostic warning");
          return { report };
        },
        log: (text) => stdout.push(text),
        errorLog: (text) => stderr.push(text),
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(stdout.length, 1);
    const parsed = JSON.parse(stdout[0]!) as InvestigationReport;
    assert.deepEqual(parsed, report);
    assert.deepEqual(stderr, ["diagnostic stdout noise", "diagnostic warning"]);
  });

  it("stays read-only with no worktree or run artifacts and writes --save-spec only when passed", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-cmd-"));
    try {
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "src", "sample.ts"),
        "export function greet(): string { return 'hi'; }\n",
        "utf8",
      );

      const report = makeSampleReport({
        recommendedNextStep: "plan_fix",
        suggestedSpecMarkdown: "# Fix Spec\n\nUpdate greet return value.",
      });
      const mockProvider = {
        generateStructured: async () => ({
          output: report,
          rawText: JSON.stringify(report),
        }),
      } as unknown as ModelProvider;

      const readOnlyResult = await runInvestigation({
        repoRoot: tmpDir,
        question: "How does src/sample.ts work?",
        paths: ["src/sample.ts"],
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });

      assert.equal(readOnlyResult.savedSpecPath, undefined);
      await assert.rejects(
        () => fs.access(path.join(tmpDir, ".worktrees")),
        { code: "ENOENT" },
      );
      await assert.rejects(
        () => fs.access(path.join(tmpDir, ".code-orchestrator", "runs")),
        { code: "ENOENT" },
      );
      await assert.rejects(
        () => fs.access(path.join(tmpDir, "specs")),
        { code: "ENOENT" },
      );
      assert.equal(
        await fs.readFile(path.join(tmpDir, "src", "sample.ts"), "utf8"),
        "export function greet(): string { return 'hi'; }\n",
      );

      const withSpecResult = await runInvestigation({
        repoRoot: tmpDir,
        question: "How does src/sample.ts work?",
        paths: ["src/sample.ts"],
        saveSpecPath: "specs/investigation-spec.md",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });

      const expectedSpecPath = path.join(
        tmpDir,
        "specs",
        "investigation-spec.md",
      );
      assert.equal(withSpecResult.savedSpecPath, expectedSpecPath);
      const specContent = await fs.readFile(expectedSpecPath, "utf8");
      assert.equal(specContent, "# Fix Spec\n\nUpdate greet return value.\n");
      await assert.rejects(
        () => fs.access(path.join(tmpDir, ".worktrees")),
        { code: "ENOENT" },
      );
      await assert.rejects(
        () => fs.access(path.join(tmpDir, ".code-orchestrator", "runs")),
        { code: "ENOENT" },
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("syncs the investigate skill into global host skill directories", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-sync-"));
    const tmpHome = path.join(tmpRoot, "home");
    const tmpHostSkills = path.join(tmpRoot, "host-skills");
    try {
      const result = await ensureGlobalHome({
        homeDir: tmpHome,
        hostSkillDirs: [tmpHostSkills],
        syncGlobalHostSkills: true,
      });

      assert.ok(result.syncedHostSkillDirs.includes(path.resolve(tmpHostSkills)));
      const investigateSkill = await fs.readFile(
        path.join(tmpHostSkills, "co-investigate", "SKILL.md"),
        "utf8",
      );
      assert.match(investigateSkill, /name:\s*co-investigate/);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("extractPathHintsFromQuestion normalizes relative, Windows backslash, and in-repo absolute paths while ignoring URLs and out-of-repo paths", () => {
    assert.deepEqual(
      extractPathHintsFromQuestion("How does src/sample.ts work?"),
      ["src/sample.ts"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion("Check docs\\features\\ui"),
      ["docs/features/ui"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "investigate what should we add to the contract ui d:\\EEP\\Nex.EEP-knvn-refactor-ui\\docs\\features\\ui",
        "D:\\EEP\\Nex.EEP-knvn-refactor-ui",
      ),
      ["docs/features/ui"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "inspect /tmp/repo/docs/features/ui/",
        "/tmp/repo",
      ),
      ["docs/features/ui"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "investigate C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\investigate-scope-abc\\docs\\features\\ui",
        "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\investigate-scope-abc",
      ),
      ["docs/features/ui"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion("inspect ~/.code-orchestrator/config.json"),
      [],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "compare https://example.com/a/b with C:\\other\\repo\\file.ts and /outside/file.ts",
        "D:\\EEP\\Nex.EEP-knvn-refactor-ui",
      ),
      [],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "compare https://example.com/a/b with /outside/file.ts",
        "/tmp/repo",
      ),
      [],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "investigate on @client\\src\\shared\\ui\\app-search-bar\\app-search-bar.tsx if its search logic is on type or fire after click",
      ),
      ["client/src/shared/ui/app-search-bar/app-search-bar.tsx"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "check @client/src/shared/ui/app-search-bar/app-search-bar.tsx:10-45 and src/sample.ts#L1-L20 and src/sample.ts:12:4",
      ),
      [
        "client/src/shared/ui/app-search-bar/app-search-bar.tsx",
        "src/sample.ts",
      ],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "inspect @D:\\EEP\\Nex.EEP-knvn-refactor-ui\\docs\\features\\ui",
        "D:\\EEP\\Nex.EEP-knvn-refactor-ui",
      ),
      ["docs/features/ui"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "inspect @/tmp/repo/src/app.ts",
        "/tmp/repo",
      ),
      ["src/app.ts"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion("inspect app/@modal/page.tsx"),
      ["app/@modal/page.tsx"],
    );

    assert.deepEqual(
      extractPathHintsFromQuestion(
        "check @~/.code-orchestrator/config.json and https://example.com:8080/a/b",
      ),
      [],
    );
  });

  it("runInvestigation strips @ mentions, validates hints against disk, passes extracted hints to garf, and preserves literal @ dirs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-at-hints-"));
    try {
      await fs.mkdir(
        path.join(tmpDir, "client", "src", "shared", "ui", "app-search-bar"),
        { recursive: true },
      );
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "@modal"), { recursive: true });

      await fs.writeFile(
        path.join(
          tmpDir,
          "client",
          "src",
          "shared",
          "ui",
          "app-search-bar",
          "app-search-bar.tsx",
        ),
        "export function AppSearchBar() { return 'SEARCH_BAR_MARKER'; }\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "src", "unrelated.ts"),
        "export const unrelatedMarker = 'UNRELATED_MARKER';\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "@modal", "page.tsx"),
        "export const ModalPage = 'LITERAL_AT_DIR_MARKER';\n",
        "utf8",
      );

      const prompts: string[] = [];
      const garfCalls: string[][] = [];
      const report = makeSampleReport();
      const mockProvider = {
        generateStructured: async (
          req: Parameters<ModelProvider["generateStructured"]>[0],
        ) => {
          prompts.push(req.userPrompt);
          return {
            output: report,
            rawText: JSON.stringify(report),
          };
        },
      } as unknown as ModelProvider;

      const mockGarfRunner: GarfRunner = async (args) => {
        garfCalls.push(args);
        return { exitCode: 0, stdout: '{"files":[]}', stderr: "" };
      };

      // 1. @path mention + non-existent slash prose (type/click) -> includes target file, excludes unrelated, invokes garf
      await runInvestigation({
        repoRoot: tmpDir,
        question:
          "investigate on @client\\src\\shared\\ui\\app-search-bar\\app-search-bar.tsx if its search logic is type/click",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
        garfRunner: mockGarfRunner,
      });

      assert.match(prompts[0] ?? "", /SEARCH_BAR_MARKER/);
      assert.equal((prompts[0] ?? "").includes("UNRELATED_MARKER"), false);
      assert.ok(garfCalls.length > 0);
      assert.ok(
        (prompts[0] ?? "").includes("client/src/shared/ui/app-search-bar/app-search-bar.tsx"),
      );

      // 2. Explicit --path with @ prefix and :line suffix -> includes target file
      await runInvestigation({
        repoRoot: tmpDir,
        question: "Does search fire on change?",
        paths: ["@client\\src\\shared\\ui\\app-search-bar\\app-search-bar.tsx:1-25"],
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });
      assert.match(prompts[1] ?? "", /SEARCH_BAR_MARKER/);

      // 3. Only non-existent slash prose (read/write or @tanstack/react-query) -> drops invalid hints, falls back to repo files
      await runInvestigation({
        repoRoot: tmpDir,
        question: "Does search support read/write or @tanstack/react-query?",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });
      assert.match(prompts[2] ?? "", /UNRELATED_MARKER/);

      // 4. Literal @modal directory on disk -> preserves @modal/page.tsx
      await runInvestigation({
        repoRoot: tmpDir,
        question: "check @modal/page.tsx",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });
      assert.match(prompts[3] ?? "", /LITERAL_AT_DIR_MARKER/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scopes repository context when investigation question contains an absolute path inside repoRoot", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-scope-"));
    try {
      await fs.mkdir(path.join(tmpDir, "docs", "features", "ui"), {
        recursive: true,
      });
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "docs", "features", "ui", "contract-ui.md"),
        "# Contract UI Spec\nFOCUSED_UI_CONTRACT_MARKER\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "src", "unrelated.ts"),
        "export const unrelatedMarker = 'UNRELATED_BODY_MARKER';\n",
        "utf8",
      );

      let capturedUserPrompt = "";
      const report = makeSampleReport();
      const mockProvider = {
        generateStructured: async (
          req: Parameters<ModelProvider["generateStructured"]>[0],
        ) => {
          capturedUserPrompt = req.userPrompt;
          return {
            output: report,
            rawText: JSON.stringify(report),
          };
        },
      } as unknown as ModelProvider;

      const targetAbsolutePath = path.join(tmpDir, "docs", "features", "ui");
      await runInvestigation({
        repoRoot: tmpDir,
        question: `investigate what should we add to the contract ui ${targetAbsolutePath}`,
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });

      assert.ok(capturedUserPrompt.includes("FOCUSED_UI_CONTRACT_MARKER"));
      assert.equal(capturedUserPrompt.includes("UNRELATED_BODY_MARKER"), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolveNonConflictingFilePath appends timestamp and numeric collision suffixes when target already exists", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-suffix-"));
    try {
      const targetPath = path.join(tmpDir, "draft-spec.md");
      const now = new Date("2026-12-09T11:02:07Z");

      assert.equal(
        await resolveNonConflictingFilePath(targetPath, now),
        targetPath,
      );

      await fs.writeFile(targetPath, "first", "utf8");
      const firstSuffixed = path.join(tmpDir, "draft-spec-20261209-110207.md");
      assert.equal(
        await resolveNonConflictingFilePath(targetPath, now),
        firstSuffixed,
      );

      await fs.writeFile(firstSuffixed, "second", "utf8");
      const secondSuffixed = path.join(tmpDir, "draft-spec-20261209-110207-2.md");
      assert.equal(
        await resolveNonConflictingFilePath(targetPath, now),
        secondSuffixed,
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("runInvestigation appends a non-conflicting suffix when --save-spec target already exists", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "investigate-save-collision-"));
    try {
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "src", "sample.ts"),
        "export const sample = 1;\n",
        "utf8",
      );

      let callCount = 0;
      const mockProvider = {
        generateStructured: async () => {
          callCount += 1;
          const report = makeSampleReport({
            recommendedNextStep: "plan_fix",
            suggestedSpecMarkdown: `# Spec Run ${callCount}`,
          });
          return {
            output: report,
            rawText: JSON.stringify(report),
          };
        },
      } as unknown as ModelProvider;

      const first = await runInvestigation({
        repoRoot: tmpDir,
        question: "How does src/sample.ts work?",
        paths: ["src/sample.ts"],
        saveSpecPath: "specs/draft-spec.md",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });

      const expectedFirstPath = path.join(tmpDir, "specs", "draft-spec.md");
      assert.equal(first.savedSpecPath, expectedFirstPath);
      assert.equal(
        await fs.readFile(expectedFirstPath, "utf8"),
        "# Spec Run 1\n",
      );

      const second = await runInvestigation({
        repoRoot: tmpDir,
        question: "How does src/sample.ts work?",
        paths: ["src/sample.ts"],
        saveSpecPath: "specs/draft-spec.md",
        config: makeTestConfig(tmpDir),
        provider: mockProvider,
      });

      assert.ok(second.savedSpecPath);
      assert.notEqual(second.savedSpecPath, expectedFirstPath);
      assert.match(
        second.savedSpecPath,
        /draft-spec-\d{8}-\d{6}(?:-\d+)?\.md$/,
      );
      assert.equal(
        await fs.readFile(second.savedSpecPath, "utf8"),
        "# Spec Run 2\n",
      );
      assert.equal(
        await fs.readFile(expectedFirstPath, "utf8"),
        "# Spec Run 1\n",
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
