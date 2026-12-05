# Implementation Spec: Two-Joint Slash-Command Templates & Global/Repo Scaffolding

## Objective
Package `/plan-task` (Joint 1) and `/run-task` (Joint 2) as first-class skill templates inside `templates/` and update `setup.ts`, `init.ts`, `sync.ts`, `paths.ts`, `config.ts`, `args.ts`, `skills/loader.ts`, `planning/interview.ts`, `planning/spec-compiler.ts`, `orchestrator.ts`, and `index.ts` so:
1. Running `code-orchestrator setup` installs the two joint skills into the global home (`~/.code-orchestrator/skills/`) and syncs them into active AI CLI global skill directories (`~/.gemini/antigravity/skills/` and `~/.copilot/skills/`) so `/plan-task` and `/run-task` are available in **every** new CLI session globally.
2. Running `code-orchestrator init` or `sync` stamps the **Session Entry Protocol** into the target project's `AGENTS.md` (via `templates/AGENTS.md`) and copies/updates `.skills/` cleanly without clobbering user-customized skills.
3. Running `code-orchestrator plan --headless` emits deterministic, machine-parseable JSON to `stdout` for both `needsClarification: true` and `needsClarification: false` outcomes so `/plan-task` can render `ClarificationRound` options interactively inside the host CLI chat without fragile prose scraping.

---

## Step-by-Step Implementation Instructions

### Step 1: Create `templates/skills/plan-task/SKILL.md`
Create the Joint 1 skill template using YAML frontmatter (`disable-model-invocation: true` so it only fires when explicitly invoked via `/plan-task`):

```markdown
---
name: plan-task
description: Operate Joint 1 (Planning) of code-orchestrator in headless mode and handle clarification Q&A interactively in chat.
argument-hint: <goal or spec path>
disable-model-invocation: true
---
You are operating **Joint 1 (Planning)** of `code-orchestrator`. Do NOT write or modify implementation code.

User input: $ARGUMENTS

1. **Resolve Input Spec:**
   - If `$ARGUMENTS` points to an existing `.md` file, use that path as `<specPath>`.
   - Otherwise, write `$ARGUMENTS` (incorporating any relevant architectural context discussed in the current session) to `.code-orchestrator/specs/draft-spec.md` and use `.code-orchestrator/specs/draft-spec.md` as `<specPath>`.

2. **Invoke Headless Planner:**
   Run via terminal tool:
   `code-orchestrator plan --headless --spec "<specPath>"`

3. **Handle Structured Output:**
   Parse the JSON output from `stdout`:
   - **If `needsClarification` is `true`:**
     - Render every item in `questions[]` as a clean numbered list (`1.`, `2.`, ...) showing its `question` text and `options` (explicitly marking `recommendedOption` with `(Recommended)`).
     - Stop and ask the user to reply with their selections (e.g., `1A, 2B` or custom text).
   - **When the user replies with answers:**
     - Append a `## Clarifications` section to `<specPath>` recording each question and the user's answer.
     - Re-run `code-orchestrator plan --headless --spec "<specPath>"`.
   - **When `status` is `"approved"` (or `needsClarification` is `false`):**
     - Output the saved `planPath`, `objective`, and ordered step list (`id` + `description`).
     - Instruct the user: *"Plan approved. Start a fresh session (`/clear` or `/new`) and run `/run-task <planPath>` to execute in an isolated worktree."*
```

---

### Step 2: Create `templates/skills/run-task/SKILL.md`
Create the Joint 2 skill template so execution and pause-recovery happen in a clean session with zero manual flag memorization (using `code-orchestrator run --plan "$ARGUMENTS"` for `.json` plan paths):

```markdown
---
name: run-task
description: Operate Joint 2 (Execution & Resume) of code-orchestrator on an approved plan or paused run.
argument-hint: [planPath | runId [--note "..."] [--clean-step]]
disable-model-invocation: true
---
You are operating **Joint 2 (Execution)** of `code-orchestrator`. Do NOT edit source files directly in chat; delegate all code changes, verification, and reviews to the deterministic harness.

User input: $ARGUMENTS

1. **Determine Target (`planPath` vs `runId`):**
   - If `$ARGUMENTS` is empty:
     - Run `code-orchestrator status --json` to check for an active paused run (`paused_for_approval`, `paused_on_blocker`, or `paused_on_failure`) or inspect `.code-orchestrator/plans/` for the latest approved plan.
     - If a paused run exists, ask the user to confirm resuming it or show its blocker/error; if an approved plan exists with no run yet, execute it.
   - If `$ARGUMENTS` ends with `.json`:
     - Run `code-orchestrator run --plan "$ARGUMENTS"`
   - Otherwise (starts with a `runId` or flags):
     - Run `code-orchestrator resume $ARGUMENTS --approve`

2. **Report Exit State:**
   - **Exit `0` (`completed`):** Report `runId`, `branch`, `worktreePath`, and `finalReview.summary`. Remind the user to review and merge the branch when ready.
   - **Exit `3` (`paused_on_blocker` or `paused_for_approval`):** Display `blockerQuestion` (or the completed step summary if paused for step approval) and prompt the user to reply with `/run-task <runId> --note "<answer>"` (or `/run-task <runId>` to approve).
   - **Exit `2` (`paused_on_failure`):** Display `lastError`, failed verification command output, and reviewer findings. Ask whether to resume with `--note "<guidance>"`, `--clean-step`, or inspect the worktree diff manually.
```

---

### Step 3: Update `templates/AGENTS.md` and `src/skills/loader.ts`
1. Update `templates/AGENTS.md` so every initialized repository includes the concise **Session Entry Protocol**:

```markdown
# Repository Agent Instructions

## Session Entry Protocol
Every new interactive session enters at one of two workflow joints:
1. **Joint 1 — Planning (`/plan-task <goal-or-spec>`):** Use when starting a multi-file feature, bug investigation, or refactor that does not yet have an approved plan in `.code-orchestrator/plans/`.
2. **Joint 2 — Execution (`/run-task [planPath|runId]`):** Use in a fresh session once an approved plan exists on disk, or when resuming a paused run in `.code-orchestrator/runs/`.

Rules:
- Keep planning and execution in separate sessions; clear context between `/plan-task` and `/run-task`.
- Never bypass `code-orchestrator` on multi-step approved plans by editing files directly in chat.
- Keep `AGENTS.md` concise; place task-specific rules in `.skills/` or `.code-orchestrator/memory/`.
```

2. Update `src/skills/loader.ts` so skills with `disable-model-invocation: true` in YAML frontmatter (and/or named `plan-task` or `run-task`) are treated as conductor-only and excluded from worker roles (`planner`, `implementer`, `reviewer`) by `isConductorSkill` / `loadSkillIndex`, preventing slash-command templates from polluting worker prompts. Add unit tests in `tests/skills/loader.test.ts` verifying `disable-model-invocation: true` and `plan-task`/`run-task` exclusion for worker roles while keeping them visible for `role: "conductor"` / `includeConductorSkills: true`.

---

### Step 4: Wire Global Population in `src/config.ts`, `src/cli/paths.ts`, `src/cli/setup.ts`, `src/cli/init.ts`, `src/cli/sync.ts`, and `src/cli/args.ts`

1. **Config (`src/config.ts` & `tests/config.test.ts`):**
   - Add optional `syncGlobalHostSkills: z.boolean().optional()` to `ConfigFileSchema` and `syncGlobalHostSkills?: boolean` to `OrchestratorConfig`.
   - Set `syncGlobalHostSkills: true` in `DEFAULT_CONFIG`, and merge `projectJson.syncGlobalHostSkills ?? globalJson.syncGlobalHostSkills ?? DEFAULT_CONFIG.syncGlobalHostSkills` in `loadConfig`.
   - Add unit test coverage in `tests/config.test.ts`.

2. **Global Host Skill Paths (`src/cli/paths.ts`):**
   Add exported helpers resolving user-level CLI skill and project spec directories (allowing override via environment variables and options for testing):
   - `getGlobalSkillsDir(overrideHomeDir?: string): string` (`<globalHomeDir>/skills`)
   - `getProjectSpecsDir(projectRoot: string): string` (`<projectRoot>/.code-orchestrator/specs`)
   - `getGlobalHostSkillDirs(options?: { env?: NodeJS.ProcessEnv; userHomeDir?: string; includeMissingParents?: boolean }): string[]` resolving:
     - `~/.gemini/antigravity/skills` (or `AGY_SKILLS_DIR`)
     - `~/.copilot/skills` (or `COPILOT_SKILLS_DIR`)
   - When `includeMissingParents` is false, include a host directory only if its corresponding env var (`AGY_SKILLS_DIR` / `COPILOT_SKILLS_DIR`) is set OR its parent config directory (`~/.gemini/antigravity` or `~/.copilot`) exists on disk.

3. **Global Setup (`src/cli/setup.ts`):**
   - Extend `SetupOptions` with `force?: boolean`, `globalHosts?: boolean`, `hostSkillDirs?: string[]`, `syncGlobalHostSkills?: boolean`, and extend `SetupResult` with `syncedHostSkillDirs: string[]`.
   - Copy all skill directories from `templates/skills/` (including `plan-task` and `run-task`) into `<homeDir>/skills/` using `{ overwriteExisting: Boolean(options.force) }`.
   - Sync the two joint skills (`plan-task`, `run-task`) into resolved host skill directories when `syncGlobalHostSkills` is enabled (reading `syncGlobalHostSkills` from `<homeDir>/config.json` defaulting to `true`, unless overridden by `options.syncGlobalHostSkills`).
   - **Test isolation guardrail:** When `options.homeDir` is explicitly provided AND `options.hostSkillDirs` is NOT provided AND `options.globalHosts` is NOT true AND neither `AGY_SKILLS_DIR` nor `COPILOT_SKILLS_DIR` is set in `process.env`, do NOT write to the real `os.homedir()` host directories! Only resolve real `os.homedir()` host directories when using the default `homeDir` or when `hostSkillDirs`, env overrides, or `globalHosts` are explicitly requested.
   - Preserve user-edited files in `<homeDir>/skills/` and host skill directories unless `force: true`.

4. **Project Init (`src/cli/init.ts`):**
   - Stamp `templates/AGENTS.md` into `<repo>/AGENTS.md` if missing.
   - If `<repo>/AGENTS.md` already exists and does NOT contain a `## Session Entry Protocol` heading, append the `## Session Entry Protocol` section idempotently (running `initProject` twice must not duplicate the heading).
   - Ensure `.code-orchestrator/specs/`, `.code-orchestrator/plans/`, `.code-orchestrator/runs/`, and `.code-orchestrator/memory/domains/` directories are created.
   - Preserve existing root `.gitignore` entries (`.worktrees/`, `.code-orchestrator/runs/`, `.code-orchestrator/garf-index.json`) AND also create/update `.code-orchestrator/.gitignore` idempotently with `runs/` and `specs/draft-spec.md`.
   - Record a SHA-256 sync manifest (e.g., `.code-orchestrator/.skill-sync-manifest.json`) of copied skill files so `syncProject` can distinguish unmodified template-synced files from user-customized project skills.

5. **Template Sync (`src/cli/sync.ts`):**
   - Extend `SyncOptions` with `force?: boolean`, `globalHosts?: boolean`, `hostSkillDirs?: string[]`, `syncGlobalHostSkills?: boolean`.
   - Propagate updated bundled `templates/skills/*` into `~/.code-orchestrator/skills/`, `.skills/`, and global host skill directories (`plan-task`, `run-task`), preserving custom project-only skills not in `templates/skills/` / `<homeDir>/skills/`.
   - Skip user-modified files in `.skills/` (and global/host dirs) unless `force: true`, while still updating unmodified previously synced files (using the SHA-256 manifest so when an upstream skill changes and the local project file was NOT customized, `syncProject` updates it; when the local project file WAS customized, `syncProject` skips it unless `force: true`).
   - Also keep `AGENTS.md` / `.code-orchestrator/.gitignore` updated idempotently if missing the Session Entry Protocol or gitignore entries.

6. **CLI Flags (`src/cli/args.ts` & `tests/cli/args.test.ts`):**
   - Allow `--force` and `--global-hosts` on `setup`, and `--force` on `sync` (reject unknown flags with clear error messages).
   - Update `tests/cli/args.test.ts` for both default and flagged forms.

---

### Step 5: Headless Planner JSON Contract & CLI Wiring (`src/planning/interview.ts`, `src/planning/spec-compiler.ts`, `src/orchestrator.ts`, `src/index.ts`)
1. Update `HeadlessPlanResult` in `src/planning/interview.ts` to a clean discriminated union:
   - `{ action: "needs_clarification"; status: "needs_clarification"; needsClarification: true; rationale: string; questions: ClarificationQuestion[] }`
   - `{ action: "approved"; status: "approved"; needsClarification: false; rationale: string; questions: []; planPath: string; plan: PlanArtifact }`
2. In `runHeadlessPlan`, run one clarification check via `createClarificationQuestions` (unless `skipClarification: true` is passed).
   - If `clarification.needsClarification && clarification.questions.length > 0`, return the `needs_clarification` result immediately without calling `createPlan` or writing a plan artifact to disk.
   - Otherwise call `createPlan`, save the approved artifact, and return the `approved` result.
   - Never write non-JSON prose to `stdout` during headless planning (route any progress logs to `stderr` if any exist).
3. Ensure `compileSpecToPlanHeadless` (`src/planning/spec-compiler.ts`) and `runPlanCommandHeadless` (`src/orchestrator.ts`) return the updated `HeadlessPlanResult`.
4. In `src/index.ts`:
   - Wire `setup` (`force`, `globalHosts`) and `sync` (`force`) options from parsed CLI args into `ensureGlobalHome` and `syncProject`.
   - In `parsed.command === "plan" && parsed.headless`, print ONLY a single valid JSON object to `stdout` and exit cleanly (`0`) for both outcomes:
     - If `result.needsClarification` is `true`:
       ```json
       {
         "status": "needs_clarification",
         "needsClarification": true,
         "rationale": "...",
         "questions": [...]
       }
       ```
     - Otherwise (`approved`):
       ```json
       {
         "status": "approved",
         "needsClarification": false,
         "rationale": "...",
         "questions": [],
         "planPath": "...",
         "planId": "...",
         "stepCount": 3,
         "plan": { ... }
       }
       ```

---

### Step 6: Update Tests (`tests/cli/setup-init-sync.test.ts`, `tests/planning/headless-plan.test.ts`, `tests/skills/loader.test.ts`, `tests/cli/args.test.ts`, `tests/config.test.ts`)
Add unit and integration tests covering:
1. `setup` installs `plan-task/SKILL.md` and `run-task/SKILL.md` into `~/.code-orchestrator/skills/` and configured/detected host skill directories without overwriting customized files unless `force: true` is passed.
2. `init` creates `AGENTS.md` with the `## Session Entry Protocol` block, appends it idempotently if `AGENTS.md` already exists without it, creates `.code-orchestrator/specs/`, and updates `.code-orchestrator/.gitignore`.
3. `sync` propagates updated template skills while preserving custom project skills and skipping user-modified synced skills unless `force: true`.
4. `plan --headless` outputs clean parseable JSON to `stdout` for both `needsClarification: true` (does not call `createPlan` or write a plan file) and `needsClarification: false` (returns approved plan + `planPath`), and `src/skills/loader.ts` excludes `disable-model-invocation: true` / joint slash-command skills from worker roles.
5. Clean up all temporary directories in `finally` blocks.

---

## Decisions
- **Q1:** How should isolated worktree and step-approval be handled?
  - **A1:** Use isolated worktree (`worktree.enabled: true`) with `--step-approval`.
- **Q2:** Fix `run "$ARGUMENTS"` in `templates/skills/run-task/SKILL.md` and include missing files in Owned Paths?
  - **A2:** Yes: use `code-orchestrator run --plan "$ARGUMENTS"` for `.json` arguments in `templates/skills/run-task/SKILL.md`, and include `src/skills/loader.ts`, `src/config.ts`, `src/cli/args.ts`, `src/planning/spec-compiler.ts`, `src/orchestrator.ts`, and `src/index.ts` in Owned Paths.
- **Q3:** How should `disable-model-invocation: true` skills be kept out of worker prompts?
  - **A3:** Treat `disable-model-invocation: true` frontmatter (and/or `plan-task`, `run-task`) as conductor-only in `src/skills/loader.ts` so `planner`, `implementer`, and `reviewer` do not load slash-command skills into worker prompts.
- **Q4:** How should `setup` tests avoid mutating the developer's real `~/.gemini/antigravity/skills` or `~/.copilot/skills`?
  - **A4:** When `options.homeDir` is explicitly provided without `hostSkillDirs`, `globalHosts: true`, or `AGY_SKILLS_DIR`/`COPILOT_SKILLS_DIR` env overrides, skip syncing to real `os.homedir()` host directories.

---

## Owned Paths
Plan into 3 strictly scoped sequential steps matching these owned paths:
1. **Step 1 (`templates-and-skill-loader`):**
   - `templates/skills/plan-task/SKILL.md`
   - `templates/skills/run-task/SKILL.md`
   - `templates/AGENTS.md`
   - `src/skills/loader.ts`
   - `tests/skills/loader.test.ts`
2. **Step 2 (`scaffolding-setup-init-sync`):**
   - `src/config.ts`
   - `src/cli/paths.ts`
   - `src/cli/setup.ts`
   - `src/cli/init.ts`
   - `src/cli/sync.ts`
   - `src/cli/args.ts`
   - `tests/cli/setup-init-sync.test.ts`
   - `tests/cli/args.test.ts`
   - `tests/config.test.ts`
3. **Step 3 (`headless-plan-contract-and-cli`):**
   - `src/planning/interview.ts`
   - `src/planning/spec-compiler.ts`
   - `src/orchestrator.ts`
   - `src/index.ts`
   - `tests/planning/headless-plan.test.ts`

---

## Out of Scope
- `docs/`
- `templates/config.json`
- `.code-orchestrator/`
- `src/providers/`
- `src/execution/`
- `src/memory/`

---

## Verification Commands
Run after each step and before completion:
- `npm run typecheck`
- `npm run build`
- `npm test`
