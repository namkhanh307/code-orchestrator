# MVP Phase A: CLI Providers & JSON Config (Zero API Keys) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove all LLM API key requirements from `code-orchestrator` and replace direct OpenAI/Gemini API calls with `AgyCliProvider`, `CopilotCliProvider`, and JSON-based per-role (`provider`, `model`, `effort`) configuration.

**Architecture:** Keep `ModelProvider` as the sole abstraction used by `src/agents/*`, extend `StructuredGenerationRequest` with normalized `effort`, implement two subprocess-based CLI providers (`agy` with native `--json-schema`, `copilot` with prompt-level JSON instructions), and replace `.env`-based model/key loading in `src/config.ts` with a Zod-validated JSON config loader (merging `~/.code-orchestrator/config.json` and `.code-orchestrator/workflow.json` with sensible defaults).

**Tech Stack:** TypeScript (ESM, `NodeNext`), `zod` v4, `node:child_process`, `node:test`, `tsx`.

**Spec:** [2026-11-22-coding-mvp-design.md](file:///C:/Users/nakyu/Documents/GitHub/code-orchestrator/docs/superpowers/specs/2026-11-22-coding-mvp-design.md)

## Global Constraints
- ESM + `NodeNext`: all relative imports in `src/` and `tests/` must use `.js` extensions.
- Strict TypeScript (`"strict": true`): no `any`; run `npm run typecheck` after every code change.
- Agents in `src/agents/` must only depend on `ModelProvider` (`src/providers/provider.ts`).
- Zero LLM API keys (`OPENAI_API_KEY`, `GEMINI_API_KEY`) required or loaded.
- Subsequent MVP phases (`init`/`sync` + skills, worktree + verify + repair loop, Logseq memory) will each have their own follow-up plan after Phase A is verified.

---

### Task 1: Extend `ModelProvider` Interface with Normalized `effort`

**Files:**
- Modify: `src/providers/provider.ts:1-21`

**Interfaces:**
- Produces: `ReasoningEffort`, `ProviderName` (`"agy" | "copilot"`), updated `StructuredGenerationRequest<TSchema>` with `effort?: ReasoningEffort`, updated `ProviderResult<T>` with `provider: ProviderName`.

- [ ] **Step 1: Update `src/providers/provider.ts`**

```ts
import type { z } from "zod";

export type ProviderName = "agy" | "copilot";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface StructuredGenerationRequest<TSchema extends z.ZodType> {
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  schema: TSchema;
  effort?: ReasoningEffort;
}

export interface ProviderResult<T> {
  provider: ProviderName;
  model: string;
  output: T;
  rawText: string;
}

export interface ModelProvider {
  generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>>;
}
```

- [ ] **Step 2: Run typecheck to inspect downstream type errors (expected in `openai-provider.ts` / `gemini-provider.ts` until removed in Task 5)**

Run: `npm run typecheck`
Expected: Type errors only in `openai-provider.ts` and `gemini-provider.ts` (if still referencing `"openai" | "gemini"`), zero errors in `provider.ts`.

---

### Task 2: Add Shared Subprocess Runner & `AgyCliProvider`

**Files:**
- Create: `src/providers/cli-runner.ts`
- Create: `src/providers/agy-provider.ts`
- Test: `tests/providers/agy-provider.test.ts`

**Interfaces:**
- Consumes: `ModelProvider`, `ProviderResult`, `ReasoningEffort`, `StructuredGenerationRequest` from `src/providers/provider.js`.
- Produces:
  - `CliExecOptions`, `CliExecResult`, `CliRunner` in `src/providers/cli-runner.ts`
  - `AgyCliProvider(model, effort?, runner?)` in `src/providers/agy-provider.ts`

- [ ] **Step 1: Write the failing test `tests/providers/agy-provider.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { AgyCliProvider } from "../../src/providers/agy-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const SampleSchema = z.object({
  summary: z.string(),
  steps: z.array(z.string()),
});

test("AgyCliProvider builds expected agy args and parses JSON output", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];
  let capturedStdin = "";

  const mockRunner: CliRunner = async (command, args, options) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedStdin = options?.stdin ?? "";
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Plan ready",
        steps: ["Step 1"],
      }),
      stderr: "",
    };
  };

  const provider = new AgyCliProvider("gemini-4-hydrogen", "high", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "You are a planner.",
    userPrompt: "Build feature X.",
  });

  assert.equal(capturedCommand, "agy");
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("--disable-slash-commands"));
  assert.ok(capturedArgs.includes("--output-format"));
  assert.ok(capturedArgs.includes("json"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("gemini-4-hydrogen"));
  assert.ok(capturedArgs.includes("--effort"));
  assert.ok(capturedArgs.includes("high"));
  assert.ok(capturedArgs.includes("--json-schema"));
  assert.match(capturedStdin, /You are a planner\./);
  assert.match(capturedStdin, /Build feature X\./);

  assert.equal(result.provider, "agy");
  assert.equal(result.model, "gemini-4-hydrogen");
  assert.deepEqual(result.output, {
    summary: "Plan ready",
    steps: ["Step 1"],
  });
});

test("AgyCliProvider unwraps agy envelope when result field is present", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      result: JSON.stringify({ summary: "Wrapped", steps: [] }),
    }),
    stderr: "",
  });

  const provider = new AgyCliProvider("gemini-4-hydrogen", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "sample_plan",
    schema: SampleSchema,
    systemPrompt: "sys",
    userPrompt: "usr",
  });

  assert.deepEqual(result.output, { summary: "Wrapped", steps: [] });
});

test("AgyCliProvider throws when agy exits non-zero", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Authentication required",
  });

  const provider = new AgyCliProvider("gemini-4-hydrogen", "low", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "sample_plan",
        schema: SampleSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    /agy exited with code 1.*Authentication required/,
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/providers/agy-provider.test.ts`
Expected: FAIL with module not found (`agy-provider.js`).

- [ ] **Step 3: Create `src/providers/cli-runner.ts` and `src/providers/agy-provider.ts`**

`src/providers/cli-runner.ts`:
```ts
import { spawn } from "node:child_process";

export interface CliExecOptions {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
}

export interface CliExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliRunner = (
  command: string,
  args: string[],
  options?: CliExecOptions,
) => Promise<CliExecResult>;

export const defaultCliRunner: CliRunner = (command, args, options = {}) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeoutMs = options.timeoutMs ?? 300_000;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode: code ?? 1,
          stdout,
          stderr,
        });
      }
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
};
```

`src/providers/agy-provider.ts`:
```ts
import { toJSONSchema, type z } from "zod";

import { defaultCliRunner, type CliRunner } from "./cli-runner.js";
import type {
  ModelProvider,
  ProviderResult,
  ReasoningEffort,
  StructuredGenerationRequest,
} from "./provider.js";

export class AgyCliProvider implements ModelProvider {
  public constructor(
    private readonly model: string,
    private readonly defaultEffort: ReasoningEffort = "medium",
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = JSON.stringify(toJSONSchema(request.schema));
    const effort = request.effort ?? this.defaultEffort;

    const prompt = [
      "SYSTEM INSTRUCTIONS:",
      request.systemPrompt,
      "",
      "USER REQUEST:",
      request.userPrompt,
    ].join("\n");

    const args = [
      "-p",
      "--disable-slash-commands",
      "--output-format",
      "json",
      "--model",
      this.model,
      "--effort",
      effort,
      "--json-schema",
      jsonSchema,
    ];

    const execResult = await this.runner("agy", args, { stdin: prompt });

    if (execResult.exitCode !== 0) {
      throw new Error(
        `agy exited with code ${execResult.exitCode} for ${request.schemaName}: ${execResult.stderr || execResult.stdout}`,
      );
    }

    const rawText = execResult.stdout.trim();
    if (!rawText) {
      throw new Error(`agy returned empty output for ${request.schemaName}.`);
    }

    const payload = unwrapAgyPayload(rawText, request.schemaName);
    return {
      provider: "agy",
      model: this.model,
      output: request.schema.parse(payload),
      rawText,
    };
  }
}

function unwrapAgyPayload(rawText: string, schemaName: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`agy returned invalid JSON for ${schemaName}.`);
  }

  if (
    parsed &&
    typeof parsed === "object" &&
    "result" in parsed &&
    typeof (parsed as { result: unknown }).result === "string"
  ) {
    try {
      return JSON.parse((parsed as { result: string }).result);
    } catch {
      return (parsed as { result: string }).result;
    }
  }

  return parsed;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/providers/agy-provider.test.ts`
Expected: PASS (3/3 tests).

---

### Task 3: Implement `CopilotCliProvider`

**Files:**
- Create: `src/providers/copilot-provider.ts`
- Test: `tests/providers/copilot-provider.test.ts`

**Interfaces:**
- Consumes: `ModelProvider`, `ProviderResult`, `ReasoningEffort`, `StructuredGenerationRequest` from `src/providers/provider.js`, `CliRunner` from `src/providers/cli-runner.js`.
- Produces: `CopilotCliProvider(model, effort?, runner?)`.

- [ ] **Step 1: Write the failing test `tests/providers/copilot-provider.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { CopilotCliProvider } from "../../src/providers/copilot-provider.js";
import type { CliRunner } from "../../src/providers/cli-runner.js";

const ReviewSchema = z.object({
  decision: z.enum(["approve", "request_changes"]),
  summary: z.string(),
});

test("CopilotCliProvider builds expected copilot args and parses JSON block", async () => {
  let capturedCommand = "";
  let capturedArgs: string[] = [];

  const mockRunner: CliRunner = async (command, args) => {
    capturedCommand = command;
    capturedArgs = args;
    return {
      exitCode: 0,
      stdout: "```json\n{\"decision\":\"approve\",\"summary\":\"Looks good\"}\n```",
      stderr: "",
    };
  };

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  const result = await provider.generateStructured({
    schemaName: "code_review",
    schema: ReviewSchema,
    systemPrompt: "You are a reviewer.",
    userPrompt: "Review diff.",
  });

  assert.equal(capturedCommand, "copilot");
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("-s"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("claude-sonnet-4.6"));
  assert.ok(capturedArgs.includes("--allow-all-tools"));
  assert.ok(capturedArgs.includes("--no-ask-user"));
  assert.equal(result.provider, "copilot");
  assert.deepEqual(result.output, {
    decision: "approve",
    summary: "Looks good",
  });
});

test("CopilotCliProvider throws when copilot exits non-zero", async () => {
  const mockRunner: CliRunner = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Copilot CLI not installed",
  });

  const provider = new CopilotCliProvider("claude-sonnet-4.6", "medium", mockRunner);
  await assert.rejects(
    () =>
      provider.generateStructured({
        schemaName: "code_review",
        schema: ReviewSchema,
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    /copilot exited with code 1/,
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/providers/copilot-provider.test.ts`
Expected: FAIL with module not found (`copilot-provider.js`).

- [ ] **Step 3: Create `src/providers/copilot-provider.ts`**

```ts
import { toJSONSchema, type z } from "zod";

import { defaultCliRunner, type CliRunner } from "./cli-runner.js";
import type {
  ModelProvider,
  ProviderResult,
  ReasoningEffort,
  StructuredGenerationRequest,
} from "./provider.js";

export class CopilotCliProvider implements ModelProvider {
  public constructor(
    private readonly model: string,
    private readonly defaultEffort: ReasoningEffort = "medium",
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  public async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<ProviderResult<z.infer<TSchema>>> {
    const jsonSchema = JSON.stringify(toJSONSchema(request.schema), null, 2);
    const effort = request.effort ?? this.defaultEffort;

    const prompt = [
      "SYSTEM INSTRUCTIONS:",
      request.systemPrompt,
      "",
      `REASONING EFFORT TARGET: ${effort}`,
      "",
      "OUTPUT CONTRACT:",
      `Return ONLY valid JSON matching this JSON Schema for ${request.schemaName} (no markdown commentary):`,
      jsonSchema,
      "",
      "USER REQUEST:",
      request.userPrompt,
    ].join("\n");

    const args = [
      "-p",
      prompt,
      "-s",
      "--model",
      this.model,
      "--allow-all-tools",
      "--no-ask-user",
    ];

    const execResult = await this.runner("copilot", args);

    if (execResult.exitCode !== 0) {
      throw new Error(
        `copilot exited with code ${execResult.exitCode} for ${request.schemaName}: ${execResult.stderr || execResult.stdout}`,
      );
    }

    const rawText = execResult.stdout.trim();
    if (!rawText) {
      throw new Error(`copilot returned empty output for ${request.schemaName}.`);
    }

    const parsedJson = extractJsonObject(rawText, request.schemaName);
    return {
      provider: "copilot",
      model: this.model,
      output: request.schema.parse(parsedJson),
      rawText,
    };
  }
}

function extractJsonObject(rawText: string, schemaName: string): unknown {
  const fencedMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : rawText;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      } catch {
        // fall through to error
      }
    }
    throw new Error(`copilot returned invalid JSON for ${schemaName}.`);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/providers/copilot-provider.test.ts`
Expected: PASS (2/2 tests).

---

### Task 4: Replace `.env` API-Key Config with JSON-First Config (`src/config.ts`)

**Files:**
- Modify: `src/config.ts:1-31`
- Test: `tests/config.test.ts`

**Interfaces:**
- Consumes: `ProviderName`, `ReasoningEffort` from `src/providers/provider.js`.
- Produces: `RoleConfig`, `OrchestratorConfig`, `DEFAULT_CONFIG`, `loadConfig(options?)` in `src/config.ts`.

- [ ] **Step 1: Write the failing test `tests/config.test.ts`**

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";

test("loadConfig returns defaults with zero API keys when no JSON files exist", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-"));
  const config = await loadConfig({
    globalConfigPath: path.join(tempRoot, "missing-global.json"),
    projectRoot: tempRoot,
  });

  assert.equal(config.roles.planner.provider, DEFAULT_CONFIG.roles.planner.provider);
  assert.equal(config.roles.implementer.effort, "medium");
  assert.equal(config.repositoryPath, path.resolve(tempRoot));
});

test("loadConfig merges global config and project workflow.json with project precedence", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-merge-"));
  const globalPath = path.join(tempRoot, "global.json");
  const projectDir = path.join(tempRoot, "repo");
  await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

  await fs.writeFile(
    globalPath,
    JSON.stringify({
      roles: {
        planner: { provider: "agy", model: "gemini-4-hydrogen", effort: "high" },
        implementer: { provider: "agy", model: "gemini-4-hydrogen", effort: "medium" },
        reviewer: { provider: "agy", model: "gemini-4-hydrogen", effort: "low" },
      },
      maxRetries: 2,
    }),
  );

  await fs.writeFile(
    path.join(projectDir, ".code-orchestrator", "workflow.json"),
    JSON.stringify({
      roles: {
        reviewer: { provider: "copilot", model: "claude-sonnet-4.6", effort: "high" },
      },
      maxRetries: 4,
    }),
  );

  const config = await loadConfig({
    globalConfigPath: globalPath,
    projectRoot: projectDir,
  });

  assert.equal(config.roles.planner.effort, "high");
  assert.equal(config.roles.reviewer.provider, "copilot");
  assert.equal(config.roles.reviewer.model, "claude-sonnet-4.6");
  assert.equal(config.roles.reviewer.effort, "high");
  assert.equal(config.maxRetries, 4);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/config.test.ts`
Expected: FAIL because `loadConfig` and `DEFAULT_CONFIG` do not exist yet.

- [ ] **Step 3: Rewrite `src/config.ts` with JSON config loading & Zod validation**

```ts
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const ProviderNameSchema = z.enum(["agy", "copilot"]);
const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

const RoleConfigSchema = z.object({
  provider: ProviderNameSchema,
  model: z.string().min(1),
  effort: EffortSchema.default("medium"),
  retryEffort: EffortSchema.optional(),
});

const PartialRoleConfigSchema = RoleConfigSchema.partial();

const ConfigFileSchema = z.object({
  roles: z
    .object({
      planner: PartialRoleConfigSchema.optional(),
      implementer: PartialRoleConfigSchema.optional(),
      reviewer: PartialRoleConfigSchema.optional(),
    })
    .optional(),
  verifyCommands: z.array(z.string()).optional(),
  maxRetries: z.number().int().min(1).max(10).optional(),
  maxContextCharacters: z.number().int().positive().optional(),
});

export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export interface OrchestratorConfig {
  roles: {
    planner: RoleConfig;
    implementer: RoleConfig;
    reviewer: RoleConfig;
  };
  verifyCommands: string[];
  maxRetries: number;
  maxContextCharacters: number;
  repositoryPath: string;
}

export const DEFAULT_CONFIG: Omit<OrchestratorConfig, "repositoryPath"> = {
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
      retryEffort: "high",
    },
    reviewer: {
      provider: "agy",
      model: "gemini-4-hydrogen",
      effort: "medium",
    },
  },
  verifyCommands: ["npm run typecheck"],
  maxRetries: 3,
  maxContextCharacters: 120_000,
};

export interface LoadConfigOptions {
  globalConfigPath?: string;
  projectRoot?: string;
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<OrchestratorConfig> {
  const repositoryPath = path.resolve(options.projectRoot ?? process.cwd());
  const globalConfigPath =
    options.globalConfigPath ??
    path.join(os.homedir(), ".code-orchestrator", "config.json");
  const projectConfigPath = path.join(
    repositoryPath,
    ".code-orchestrator",
    "workflow.json",
  );

  const globalJson = await readOptionalConfigFile(globalConfigPath);
  const projectJson = await readOptionalConfigFile(projectConfigPath);

  return {
    roles: {
      planner: {
        ...DEFAULT_CONFIG.roles.planner,
        ...globalJson.roles?.planner,
        ...projectJson.roles?.planner,
      },
      implementer: {
        ...DEFAULT_CONFIG.roles.implementer,
        ...globalJson.roles?.implementer,
        ...projectJson.roles?.implementer,
      },
      reviewer: {
        ...DEFAULT_CONFIG.roles.reviewer,
        ...globalJson.roles?.reviewer,
        ...projectJson.roles?.reviewer,
      },
    },
    verifyCommands:
      projectJson.verifyCommands ??
      globalJson.verifyCommands ??
      DEFAULT_CONFIG.verifyCommands,
    maxRetries:
      projectJson.maxRetries ??
      globalJson.maxRetries ??
      DEFAULT_CONFIG.maxRetries,
    maxContextCharacters:
      projectJson.maxContextCharacters ??
      globalJson.maxContextCharacters ??
      DEFAULT_CONFIG.maxContextCharacters,
    repositoryPath,
  };
}

async function readOptionalConfigFile(
  filePath: string,
): Promise<z.infer<typeof ConfigFileSchema>> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return ConfigFileSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return {};
    }
    throw error;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/config.test.ts`
Expected: PASS (2/2 tests).

---

### Task 5: Wire CLI Providers in `src/orchestrator.ts` & Remove API-Key Dependencies

**Files:**
- Create: `src/providers/factory.ts`
- Modify: `src/orchestrator.ts:1-96`
- Delete: `src/providers/openai-provider.ts`, `src/providers/gemini-provider.ts`, `.env.example`
- Modify: `package.json` (remove unused `openai`, `@google/genai`, `dotenv` dependencies, add `"test"` script)

**Interfaces:**
- Consumes: `loadConfig`, `RoleConfig` from `src/config.js`, `AgyCliProvider` from `src/providers/agy-provider.js`, `CopilotCliProvider` from `src/providers/copilot-provider.js`.
- Produces: `createProviderForRole(role: RoleConfig): ModelProvider` in `src/providers/factory.ts`.

- [ ] **Step 1: Create `src/providers/factory.ts`**

```ts
import type { RoleConfig } from "../config.js";
import { AgyCliProvider } from "./agy-provider.js";
import { CopilotCliProvider } from "./copilot-provider.js";
import type { ModelProvider } from "./provider.js";

export function createProviderForRole(role: RoleConfig): ModelProvider {
  switch (role.provider) {
    case "agy":
      return new AgyCliProvider(role.model, role.effort);
    case "copilot":
      return new CopilotCliProvider(role.model, role.effort);
  }
}
```

- [ ] **Step 2: Update `src/orchestrator.ts` to use `loadConfig()` and `createProviderForRole()`**

```ts
import { loadConfig } from "./config.js";
import { createProviderForRole } from "./providers/factory.js";
```
Replace lines 20–36 in `src/orchestrator.ts`:
```ts
export async function runWorkflow(
  task: string,
): Promise<WorkflowResult> {
  const config = await loadConfig();

  const plannerProvider = createProviderForRole(config.roles.planner);
  const implementerProvider = createProviderForRole(config.roles.implementer);
  const reviewerProvider = createProviderForRole(config.roles.reviewer);
```
And update the `console.log` labels at lines 50, 60, 80 to log `${config.roles.<role>.provider} (${config.roles.<role>.model}, effort=${config.roles.<role>.effort})`.

- [ ] **Step 3: Remove `src/providers/openai-provider.ts`, `src/providers/gemini-provider.ts`, `.env.example`, and unused packages (`openai`, `@google/genai`, `dotenv`) from `package.json`; add `"test": "tsx --test tests/**/*.test.ts"` to `package.json`**

- [ ] **Step 4: Run full typecheck, build, and all unit tests**

Run: `npm run typecheck && npm run build && npm test`
Expected: `tsc --noEmit` passes with 0 errors, `tsc` builds `dist/`, and all 7 tests across `tests/providers/*.test.ts` and `tests/config.test.ts` pass.

- [ ] **Step 5: Update `AGENTS.md` to reflect CLI providers + JSON config (zero API keys)**

- [ ] **Step 6: Commit Phase A**

```bash
git add -A
git commit -m "feat(phase-a): replace API-key providers with agy/copilot CLI providers and JSON config"
```
