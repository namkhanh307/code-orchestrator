# Coding MVP Design Specification

**Date:** 2026-11-22  
**Status:** Draft for Review  
**Scope:** Global CLI (`code-orchestrator`), User-Profile Home (`~/.code-orchestrator/`), Project Bootstrap (`init` / `sync`), Hybrid Local + Logseq Memory, and Isolated Coding Execution Loop (`run`).

---

## 1. Overview

`code-orchestrator` is a global CLI tool and multi-agent coding harness. It separates **global personal infrastructure** (living skills, default hooks, workflow templates, and cross-project memory in `~/.code-orchestrator/`) from **per-project execution** (isolated Git worktrees, deterministic verification, and bounded repair loops).

### Core Mental Model
* **LLM = CPU** (stateless reasoning per session)
* **Orchestrator = OS** (manages context, skills, worktrees, verification, and retries)
* **Context Window = RAM** (fresh session per role handoff; pass tight structured payloads, not full chat history)
* **Filesystem / Git / Logseq = Disk** (shared, persistent source of truth)

---

## 2. CLI Surface & Directory Layouts

### 2.1 Package & Binary
* `package.json` exposes `"bin": { "code-orchestrator": "./dist/index.js" }` with `#!/usr/bin/env node` at the top of `src/index.ts`.
* Bundled defaults live in `templates/` inside the package and are copied to `~/.code-orchestrator/` on first run.

### 2.2 Global Home (`~/.code-orchestrator/`)
Created automatically on first command (or explicitly via `code-orchestrator setup`) at `path.join(os.homedir(), ".code-orchestrator")`:

```text
~/.code-orchestrator/
├── config.json            # Global defaults (provider models, effort, Logseq URL/token)
├── skills/                # Living global skills (one folder per skill with SKILL.md)
│   └── typescript-strict/
│       └── SKILL.md
├── hooks/                 # Default lifecycle hook scripts
├── workflows/
│   └── coding.json        # Default coding workflow config (verifyCommands, maxRetries)
└── memory/
    └── global.json        # Global fallback memory store
```

### 2.3 Per-Project Layout (`code-orchestrator init`)
Running `code-orchestrator init` inside a project directory:
1. Ensures `~/.code-orchestrator/` is initialized.
2. Copies skills from `~/.code-orchestrator/skills/` into `.skills/` (copy + `sync` avoids Windows symlink permission issues and allows local overrides).
3. Scaffolds `AGENTS.md` from template if not already present.
4. Creates `.code-orchestrator/`:
   ```text
   .code-orchestrator/
   ├── workflow.json      # Project verifyCommands, maxRetries, model/effort overrides
   ├── hooks/             # Project lifecycle hooks (pre-apply, post-verify, post-run)
   └── memory.json        # Project local memory store + Logseq page link
   ```
5. Ensures `.worktrees/` is listed in `.gitignore`.
6. If Logseq integration is enabled and reachable, creates/links a project page (e.g., `Projects/<project-name>`) in the Logseq graph.

### 2.4 CLI Commands
* `code-orchestrator setup` — Seeds/repairs `~/.code-orchestrator/` from bundled `templates/` without overwriting user-edited skills.
* `code-orchestrator init [--type coding]` — Initializes the current repository with `.skills/`, `AGENTS.md`, `.code-orchestrator/`, and `.gitignore` entry.
* `code-orchestrator sync` — Updates `.skills/` and default hooks in the current project from `~/.code-orchestrator/` (non-destructive for project-specific files).
* `code-orchestrator run "<task>"` — Executes the isolated coding workflow for the given task.

---

## 3. Architecture & Module Boundaries

### 3.1 Skills Loader (`src/skills/loader.ts`)
* Reads `SKILL.md` files from `<repo>/.skills/` (falling back to `~/.code-orchestrator/skills/` if `.skills/` is absent).
* Parses YAML frontmatter (`name`, `description`) and Markdown body.
* **Progressive Disclosure:**
  * **Planner** receives only `{ name, description }[]` to avoid context bloat.
  * **TaskPlan** (`src/schemas/plan.ts`) adds `selectedSkills: string[]` and `targetFiles: string[]`.
  * **Implementer** and **Reviewer** receive the full `SKILL.md` body only for `plan.selectedSkills`.

### 3.2 Git Worktree Isolation (`src/repository/worktree.ts`)
* Pre-flight check: verifies the target is a Git repository.
* `createWorktree(repoRoot, runId)` runs `git worktree add .worktrees/<runId> -b agent/<runId>`.
* All file mutations (`applyChanges`) and verification commands run inside `.worktrees/<runId>`, never touching the main working tree.
* `getWorktreeDiff(worktreePath)` returns `git diff` + `git diff --stat` for the Reviewer and repair prompts.
* On completion, the `agent/<runId>` branch is preserved for human inspection/merge (no auto-merge or auto-push).

### 3.3 Deterministic Verification (`src/repository/verify.ts`)
* Executes configured `verifyCommands` (default: `["npm run typecheck"]`) inside the worktree using `child_process` with a timeout.
* Returns structured results:
  ```ts
  export interface VerificationCommandResult {
    command: string;
    exitCode: number;
    stdout: string; // truncated to safe character budget
    stderr: string; // truncated to safe character budget
    durationMs: number;
    passed: boolean;
  }
  ```
* Runs **before** the LLM Reviewer so the Reviewer only evaluates code that actually compiles/passes checks.

### 3.4 Hybrid Memory Adapter (`src/memory/`)
Defines a single `MemoryAdapter` interface:
```ts
export interface MemoryAdapter {
  recall(projectName: string, query: string): Promise<string[]>;
  save(projectName: string, entry: { title: string; content: string; tags?: string[] }): Promise<void>;
}
```
* **`LocalMemoryAdapter` (`src/memory/local-memory.ts`):** Always active; reads/writes `.code-orchestrator/memory.json` and `~/.code-orchestrator/memory/global.json`.
* **`LogseqMemoryAdapter` (`src/memory/logseq-memory.ts`):** Optional adapter enabled via `~/.code-orchestrator/config.json` (`logseq: { enabled, apiUrl, token }`, default `http://localhost:12315`).
  * Uses Logseq's Local HTTP API (`logseq.Editor.getPage`, `logseq.Editor.createPage`, `logseq.Editor.appendBlockInPage`, `logseq.DB.q`) to read/write the `Projects/<project-name>` page.
  * **Graceful Fallback:** If Logseq desktop app is closed or unreachable, logs a warning and falls back to `LocalMemoryAdapter` so workflows never crash.

### 3.5 Lifecycle Hooks (`src/hooks/runner.ts`)
* Executes optional scripts/commands from `.code-orchestrator/hooks/` at deterministic checkpoints:
  * `pre-apply` (before writing changes to worktree)
  * `post-verify` (after verification commands finish)
  * `post-run` (after workflow finishes)

### 3.6 Execution Loop (`src/orchestrator.ts`)
```text
1. Ensure ~/.code-orchestrator/ exists; load project config, AGENTS.md, Skill Index
2. Recall relevant project context from MemoryAdapter (Local + optional Logseq)
3. Provision Git Worktree (.worktrees/<runId>, branch agent/<runId>)
4. Planner (fresh session) ──> TaskPlan { steps, targetFiles, selectedSkills }
5. Repair Loop (attempt = 1 .. maxRetries):
     a. Implementer (fresh session)
        - Input: task, plan, matched SKILL.md bodies, target file contents,
          and on retry > 1: previous git diff + verification/review errors
     b. Run pre-apply hook -> Apply Changes to worktree
     c. Deterministic Verify (verifyCommands in worktree) -> Run post-verify hook
        - If failed: continue to next retry with verify errors
     d. Reviewer (fresh session, separate model)
        - Input: task, plan, matched SKILL.md bodies, git diff, verify summary
        - If decision === "request_changes": continue to next retry with findings
        - If decision === "approve": break loop
6. Save concise run summary/learnings via MemoryAdapter; run post-run hook
7. Print summary (branch, diff stat, verify status, review decision)
```

---

## 4. Providers & JSON Configuration

### 4.1 Subscription / CLI Providers (Zero API Keys)
For the MVP, `code-orchestrator` runs **entirely via locally authenticated CLI tools**—no LLM API keys (`OPENAI_API_KEY`, `GEMINI_API_KEY`) are required or loaded.

Implement CLI adapters behind the existing `ModelProvider` interface (`src/providers/provider.ts`):
* **`AgyCliProvider` (`src/providers/agy-provider.ts`):** Shells out to `agy` using:
  * `--print` (`-p`) for headless single-turn execution
  * `--output-format json` + `--json-schema <schema>` for native schema-enforced output
  * `--model <model>` and `--effort <low|medium|high|xhigh|max>`
  * `--disable-slash-commands` so prompts are not altered unexpectedly
* **`CopilotCliProvider` (`src/providers/copilot-provider.ts`):** Shells out to `copilot` using:
  * `-p "<prompt>" -s` + `--output-format json`
  * `--model <model>` + `--allow-all-tools` + `--no-ask-user`
  * Prompt-level JSON schema instructions + `zod` parsing (since `copilot` has no `--json-schema` flag)

### 4.2 JSON-First Role Routing (No `.env` Required)
All provider, model, and effort routing lives in structured JSON (`~/.code-orchestrator/config.json`, overridden per project by `.code-orchestrator/workflow.json`):

```json
{
  "roles": {
    "planner": {
      "provider": "agy",
      "model": "gemini-4-hydrogen",
      "effort": "high"
    },
    "implementer": {
      "provider": "agy",
      "model": "gemini-4-hydrogen",
      "effort": "medium",
      "retryEffort": "high"
    },
    "reviewer": {
      "provider": "copilot",
      "model": "claude-sonnet-4.6",
      "effort": "medium"
    }
  },
  "verifyCommands": ["npm run typecheck"],
  "maxRetries": 3,
  "logseq": {
    "enabled": false,
    "apiUrl": "http://localhost:12315",
    "token": ""
  }
}
```

* **Precedence:** Project `.code-orchestrator/workflow.json` overrides global `~/.code-orchestrator/config.json`.
* **No LLM API Keys:** `.env` is not required to run `code-orchestrator`.

---

## 5. Error Handling & Guardrails
* **Path Safety:** Existing `resolveSafePath()` in `src/repository/changes.ts` must always resolve against the **worktree root**, never the main repository root.
* **Bounded Retries:** Hard cap at `maxRetries` (default `3`). If exhausted, return the final `verifyResults` + `review` + worktree branch so the user can inspect the partial state.
* **Offline Resilience:** Logseq unavailability or missing optional hooks must warn, not abort `run`.

---

## 6. Testing Strategy (MVP)
Use Node's built-in test runner (`node --test`) with zero external test framework overhead:
* `skills/loader.test.ts`: Frontmatter parsing, invalid/missing `SKILL.md` handling, project-over-global precedence.
* `repository/worktree.test.ts`: Create worktree, read diff, and cleanup inside a temporary `git init` directory.
* `repository/verify.test.ts`: Passing/failing command exit codes and log truncation.
* `memory/memory.test.ts`: `LocalMemoryAdapter` read/write and `LogseqMemoryAdapter` graceful fallback when HTTP server is unreachable.
* `providers/cli-providers.test.ts`: `AgyCliProvider` / `CopilotCliProvider` CLI argument construction, JSON parsing, and schema validation with mocked subprocesses.
* `config/config.test.ts`: Global + project JSON merging and role/provider validation (with zero API keys).
* `cli/init-sync.test.ts`: `setup`, `init`, and `sync` idempotency in temp directories.

---

## 7. Explicitly Out of Scope for This MVP
Deferred to subsequent phases:
* Direct HTTP API providers requiring API keys (`OpenAIProvider`, `GeminiProvider`—can be re-enabled later if needed).
* Full autonomous tool-calling exploration loop (`list_files`, `search_text`, `read_file`) inside agents (Phase 2).
* Targeted search/replace patches replacing full-file `"update"` (Phase 2).
* Token/cost hard budgets and OpenTelemetry tracing (Phase 3).
* Non-coding domain workflows (marketing, learning) and custom AST/vector indexers.
