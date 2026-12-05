# Specification: Disposable Worker Session Isolation & Cleanup

## Objective
Prevent headless worker invocations (`planner`, `investigator`, `implementer`, `reviewer`) from polluting interactive `agy` and `copilot` `/resume` session pickers via defense-in-depth:
1. **Workspace `cwd` isolation:** Route `planner`, `investigator`, and non-worktree workers (`isolateCwd: true`) to `<repoRoot>/.code-orchestrator/worker-cwd` while leaving isolated `.worktrees/<runId>` paths untouched.
2. **Safe post-invocation cleanup (`finally`):** Capture spawned `conversationId` / `sessionId` from CLI output before parsing/validation and clean up on exit (`agy conversations clean --yes <id>`, scoped `~/.copilot/session-state/<id>` removal), skipping cleanup when `--ephemeral` is supported by `agy` or when `keepWorkerSessions` / `CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS=1` is active.
3. **Deterministic worker prompt prefix:** Prepend `[WORKER:<role> | <runId> | <stepId>]` on line 1 of every worker prompt.

Preserve full observability in `.code-orchestrator/runs/<runId>.json` and never mask worker results or original errors if cleanup fails.

## Detailed Requirements & Contracts

### 1. Configuration (`src/config.ts`)
- Export:
  ```ts
  export const WorkerSessionsConfigSchema = z.object({
    keepWorkerSessions: z.boolean().default(false),
    isolateWorkerCwd: z.boolean().default(true),
    cleanupTimeoutMs: z.number().int().positive().default(5_000),
  });
  export type WorkerSessionsConfig = z.infer<typeof WorkerSessionsConfigSchema>;
  ```
- Add optional `workerSessions: WorkerSessionsConfigSchema.partial().optional()` to `ConfigFileSchema`.
- Add `workerSessions: WorkerSessionsConfig` to `OrchestratorConfig` and `DEFAULT_CONFIG.workerSessions = { keepWorkerSessions: false, isolateWorkerCwd: true, cleanupTimeoutMs: 5_000 }`.
- In `loadConfig`, merge `DEFAULT_CONFIG.workerSessions`, `globalJson.workerSessions`, and `projectJson.workerSessions`. If `process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS === "1"`, force `keepWorkerSessions: true`.

### 2. Provider Request Contract (`src/providers/provider.ts`)
- Export `export type WorkerRole = "planner" | "investigator" | "implementer" | "reviewer";`.
- Export:
  ```ts
  export interface WorkerSessionMeta {
    role: WorkerRole;
    runId?: string;
    stepId?: string;
    isolateCwd?: boolean; // true for planner/investigator or when worktree is disabled
  }
  ```
- Extend `StructuredGenerationRequest<TSchema extends z.ZodType>` with optional:
  - `workerMeta?: WorkerSessionMeta;`
  - `cwd?: string;`

### 3. Session Isolation & Cleanup Utilities (`src/providers/session-cleanup.ts`)
Create `src/providers/session-cleanup.ts` exporting:
- `shouldKeepWorkerSessions(keepWorkerSessions?: boolean, env?: NodeJS.ProcessEnv): boolean` — returns `true` when `keepWorkerSessions === true` or `(env ?? process.env).CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS === "1"`.
- `formatWorkerPrompt(prompt: string, meta?: WorkerSessionMeta): string` — returns `prompt` unchanged if `meta` is undefined; otherwise returns `` `[WORKER:${meta.role} | ${meta.runId ?? "adhoc"} | ${meta.stepId ?? "none"}]\n\n${prompt}` ``.
- `resolveWorkerCwd(repoRoot: string, requestedCwd: string, meta?: WorkerSessionMeta, isolate = true): Promise<string>` — if `isolate && meta?.isolateCwd && path.resolve(requestedCwd) === path.resolve(repoRoot)`, create `path.join(repoRoot, ".code-orchestrator", "worker-cwd")` with `fs.mkdir(..., { recursive: true })` and return it; otherwise return `requestedCwd`.
- `extractAgyConversationId(rawText: string): string | undefined` — non-throwing parser supporting JSON object or NDJSON lines, checking `conversationId`, `conversation_id`, `sessionId`, `session_id` at top level or nested under `metadata` / `session`.
- `extractCopilotSessionId(rawText: string): string | undefined` — non-throwing parser for JSON/envelope checking `sessionId` and `session_id` (and nested `metadata`/`session`).
- `supportsAgyEphemeralFlag(runner?: CliRunner, timeoutMs?: number): Promise<boolean>` and `resetAgyEphemeralSupportCache(): void` — caches a one-time `agy --help` check per process when using `defaultCliRunner` (when a custom `runner` is passed, invokes that runner without poisoning the default cache, and `resetAgyEphemeralSupportCache()` clears cache for tests). Checks if `--ephemeral` appears in stdout/stderr; returns `false` on any error.
- `cleanupAgySession(conversationId: string, timeoutMs: number, options?: { runner?: CliRunner; verbose?: boolean }): Promise<void>` — validates `conversationId` is a safe non-empty token (no whitespace, path separators, or leading `-`), invokes `runner("agy", ["conversations", "clean", "--yes", conversationId], { timeoutMs })`, logs warnings to `stderr` only when `options?.verbose` or `DEBUG`/`CODE_ORCHESTRATOR_VERBOSE=1`, and never throws.
- `cleanupCopilotSession(sessionId: string, options?: { configDir?: string; verbose?: boolean }): Promise<void>` — validates `sessionId` is a safe single path segment (no `/`, `\`, `..`, or null bytes), computes session-state root (`options?.configDir ? path.join(options.configDir, "session-state") : process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "copilot", "session-state") : path.join(os.homedir(), ".copilot", "session-state")`), verifies `path.resolve(root, sessionId)` stays strictly inside `path.resolve(root)`, removes with `fs.rm(..., { recursive: true, force: true })` inside `try/catch`, and never throws.

### 4. Providers & Factory (`src/providers/agy-provider.ts`, `src/providers/copilot-provider.ts`, `src/providers/factory.ts`)
- Export `ProviderSessionOptions`:
  ```ts
  export interface ProviderSessionOptions {
    repoRoot?: string;
    requestedCwd?: string;
    workerSessions?: Partial<WorkerSessionsConfig>;
    checkEphemeralFlag?: boolean;
    copilotConfigDir?: string;
  }
  ```
- Both `AgyCliProvider` and `CopilotCliProvider` accept optional 4th constructor parameter `private readonly sessionOptions?: ProviderSessionOptions`.
- Keep `scratchDir` (`os.tmpdir()`) for temporary schema files and always remove it in `finally`.
- Resolve `spawnCwd`: if `sessionOptions?.repoRoot` is set, call `resolveWorkerCwd(sessionOptions.repoRoot, request.cwd ?? sessionOptions.requestedCwd ?? sessionOptions.repoRoot, request.workerMeta, isolateWorkerCwd)`; otherwise use `scratchDir` (preserving existing standalone unit test behavior).
- Wrap the constructed prompt using `formatWorkerPrompt(basePrompt, request.workerMeta)`.
- In `AgyCliProvider`:
  - Compute `keepSessions = shouldKeepWorkerSessions(this.sessionOptions?.workerSessions?.keepWorkerSessions, request.env ?? process.env)`.
  - Probe `supportsAgyEphemeralFlag(this.runner, cleanupTimeoutMs)` only when `!keepSessions` AND (`this.sessionOptions?.checkEphemeralFlag === true` || (`this.sessionOptions?.checkEphemeralFlag !== false && this.runner === defaultCliRunner`)). If true, push `"--ephemeral"` to `args` and set `usedEphemeralFlag = true`.
  - Capture `conversationId = extractAgyConversationId(execResult.stdout)` immediately after `this.runner(...)` returns, BEFORE exit-code checks, error-status checks, `unwrapAgyPayload`, and `request.schema.parse`.
  - In `finally`: remove `scratchDir`, and if `!keepSessions && conversationId && !usedEphemeralFlag`, call `await cleanupAgySession(conversationId, cleanupTimeoutMs, { runner: this.runner })`.
- In `CopilotCliProvider`:
  - Capture `sessionId = extractCopilotSessionId(execResult.stdout)` immediately after `this.runner(...)` returns, BEFORE exit-code checks, `extractJsonObject`, and `request.schema.parse`.
  - In `finally`: remove `scratchDir`, and if `!keepSessions && sessionId`, call `await cleanupCopilotSession(sessionId, { configDir: this.sessionOptions?.copilotConfigDir })`.
- In `src/providers/factory.ts`: update `createProviderForRole(role: RoleConfig, sessionOptions?: ProviderSessionOptions): ModelProvider` to pass `sessionOptions` to `AgyCliProvider` and `CopilotCliProvider`.

### 5. Agents, Orchestrator & Step Executor Wiring
- `src/agents/planner.ts`: pass `cwd: repository.root` and `workerMeta: { role: "planner", isolateCwd: true }` to `provider.generateStructured` in both `createClarificationQuestions` and `createPlan`.
- `src/agents/investigator.ts`: pass `cwd: typeof input.repositoryContext === "string" ? undefined : input.repositoryContext.root` and `workerMeta: { role: "investigator", isolateCwd: true }` in `investigateQuestion`.
- `src/agents/implementer.ts`: add optional `runId?: string; stepId?: string; isolateCwd?: boolean;` to `ImplementOptions`; pass `cwd: repository.root` and `workerMeta: { role: "implementer", runId: options.runId, stepId: options.stepId ?? options.stepContext?.activeStep.id, isolateCwd: options.isolateCwd ?? false }`.
- `src/agents/reviewer.ts`: add optional `cwd?: string; runId?: string; stepId?: string; isolateCwd?: boolean;` to `reviewStep`, `reviewBranch`, and optional `options` argument on `reviewImplementation`; pass `cwd: input.cwd` (or `options?.cwd`) and `workerMeta: { role: "reviewer", runId, stepId, isolateCwd: isolateCwd ?? false }`.
- `src/orchestrator.ts`: pass `{ repoRoot: config.repositoryPath, workerSessions: config.workerSessions }` to `createProviderForRole` in `runPlanCommand`, `runPlanCommandHeadless`, `runInvestigation`, and `createProviders`.
- `src/execution/step-executor.ts`: pass `runId: runState.runId`, `stepId` (`step.id`, `"final-fixup"`, or `"final-review"`), `isolateCwd: !useWorktree`, and `cwd: runState.worktreePath` to `createImplementation`, `reviewStep`, and `reviewBranch`.

### 6. Gitignore Scaffolding (`src/cli/init.ts`, `.gitignore`)
- In `src/cli/init.ts` (`ensureProjectGitignores`), add `"worker-cwd/"` to `.code-orchestrator/.gitignore` entries and `".code-orchestrator/worker-cwd/"` to root `.gitignore` entries.
- Add `.code-orchestrator/worker-cwd/` to this repository's `.gitignore`.

### 7. Tests
- Create `tests/providers/session-cleanup.test.ts` testing `formatWorkerPrompt`, `resolveWorkerCwd`, `shouldKeepWorkerSessions`, `extractAgyConversationId`, `extractCopilotSessionId`, `supportsAgyEphemeralFlag`, `cleanupAgySession`, and `cleanupCopilotSession` (including traversal rejection).
- Update `tests/providers/agy-provider.test.ts` verifying cleanup in `finally` on success and schema-validation error, skipping cleanup when `keepWorkerSessions: true` or `CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS=1`, skipping cleanup when `--ephemeral` is supported, `[WORKER:...]` prompt prefix, `resolveWorkerCwd` routing, and non-masking cleanup errors.
- Update `tests/providers/copilot-provider.test.ts` verifying prompt prefix, `resolveWorkerCwd`, `sessionId` cleanup in `finally` (on success and schema error), `keepWorkerSessions` / env override skip, and non-masking cleanup errors.
- Update `tests/config.test.ts` verifying `workerSessions` defaults, config merging, and `CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS=1` override.
- Update `tests/cli/setup-init-sync.test.ts` asserting `worker-cwd/` in `.code-orchestrator/.gitignore` and `.code-orchestrator/worker-cwd/` in root `.gitignore`.

## Decisions
- `src/providers/provider.ts` is used instead of `src/providers/types.ts` (which does not exist), extending `StructuredGenerationRequest`.
- `src/providers/agy-provider.ts` and `src/providers/copilot-provider.ts` are used instead of `src/providers/agy.ts` and `src/providers/copilot.ts`.
- `tests/providers/agy-provider.test.ts` and `tests/providers/copilot-provider.test.ts` are used instead of `tests/providers/agy.test.ts` and `tests/providers/copilot.test.ts`.
- `agy conversations clean --yes <id>` is used because `agy conversations clean --help` requires `--yes` to skip confirmation.
- Existing provider tests without `repoRoot` keep using `scratchDir` as `cwd` and skip probing `agy --help` via mock runners unless `checkEphemeralFlag` is enabled or `defaultCliRunner` is used.

## Owned Paths
- `src/config.ts`
- `src/providers/provider.ts`
- `src/providers/session-cleanup.ts`
- `src/providers/agy-provider.ts`
- `src/providers/copilot-provider.ts`
- `src/providers/factory.ts`
- `src/agents/planner.ts`
- `src/agents/investigator.ts`
- `src/agents/implementer.ts`
- `src/agents/reviewer.ts`
- `src/orchestrator.ts`
- `src/execution/step-executor.ts`
- `src/cli/init.ts`
- `.gitignore`
- `tests/providers/session-cleanup.test.ts`
- `tests/providers/agy-provider.test.ts`
- `tests/providers/copilot-provider.test.ts`
- `tests/config.test.ts`
- `tests/cli/setup-init-sync.test.ts`

## Out of Scope
- `docs/`
- `.code-orchestrator/workflow.json`

## Validation Commands
- `npm run typecheck`
- `npm run build`
- `npm test`
