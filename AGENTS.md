# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project Overview
`coding-orchestrator` is a TypeScript (ESM) multi-agent coding orchestrator that coordinates specialized roles (`planner`, `implementer`, `reviewer`) via locally authenticated CLI providers (`AgyCliProvider`, `CopilotCliProvider`) using `zod`-validated structured outputs and zero LLM API keys.

## Commands
- **Typecheck:** `npm run typecheck` (`tsc --noEmit`)
- **Build:** `npm run build` (`tsc` -> `dist/`)
- **Test:** `npm test` (`tsx --test tests/**/*.test.ts`)
- **Run (dev):** `npm run dev -- "Describe the coding task"`
- **Run (built):** `npm start -- "Describe the coding task"`
- **Interactive Plan:** `npm run dev -- plan "Describe goal"` or `npm run dev -- plan --spec path/to/spec.md`
- **Execute Approved Plan:** `npm run dev -- run --plan .code-orchestrator/plans/<id>.json`
- **Resume / Status:** `npm run dev -- resume <runId> [--note "..."] [--allow-path <path>] [--approve] [--clean-step]` and `npm run dev -- status`
- **Source-Backed Memory:** `npm run dev -- memory query "<topic>"`, `npm run dev -- memory learn --domain <id> --id <id> --summary "..." --source <file>`, and `npm run dev -- memory verify`
- **Bounded Source & Garf Context:** `npm run dev -- context --symbol <name> [--auto-index]` and `npm run dev -- context --path <file> --start <n> --end <m>`
- **Role-Aware Skills:** `npm run dev -- skills list [--role conductor|planner|implementer|reviewer] [--json]`
- **Project & Global Teardown:** `npm run dev -- deinit [--dry-run] [--yes] [--force]` (reverse of `init`) and `npm run dev -- uninstall [--dry-run] [--yes] [--keep-package]` (reverse of `setup`)

Always run `npm run typecheck` and `npm test` after making code changes.

## Configuration (Zero API Keys)
Configured via JSON (`src/config.ts`), with project config overriding global config:
- **Global:** `~/.code-orchestrator/config.json`
- **Project:** `.code-orchestrator/workflow.json`
- **Role fields:** `roles.<planner|implementer|reviewer>` -> `{ provider: "agy" | "copilot", model, effort, retryEffort? }`
- **Workflow fields:** `verifyCommands`, `maxRetries`, `maxContextCharacters`, `worktree: { enabled }` (`true` = isolated `.worktrees/<runId>` with checkpoint commits; `false` = edit directly on current branch with zero commits)

## Repository Structure
- `src/index.ts` — CLI entry point
- `src/config.ts` — JSON configuration loading and validation
- `src/orchestrator.ts` — Main `runWorkflow` coordination pipeline
- `src/agents/` — Role prompts and agent invocations (`planner.ts`, `implementer.ts`, `reviewer.ts`)
- `src/providers/` — `ModelProvider` interface, `cli-runner.ts`, `factory.ts`, and CLI adapters (`agy-provider.ts`, `copilot-provider.ts`)
- `src/repository/` — Repository context collection (`context.ts`), Garf symbol/edge packets (`symbol-context.ts`), safe file mutations (`changes.ts`), Git worktree isolation (`worktree.ts`), and deterministic verification (`verify.ts`)
- `src/planning/` — Canonical plan store & topological step ordering (`plan-store.ts`), interactive Q&A (`interview.ts`), Markdown spec compiler (`spec-compiler.ts`)
- `src/execution/` — Durable run state store (`run-store.ts`) and headless step-by-step checkpoint executor (`step-executor.ts`)
- `src/memory/` — Source-backed local memory store with SHA256 freshness and Git provenance (`store.ts`, `freshness.ts`)
- `src/schemas/` — `zod` schemas for structured agent outputs (`plan.ts`, `implementation.ts`, `review.ts`, `run-state.ts`, `memory.ts`)
- `tests/` — Node built-in test runner unit tests
- `docs/` — Architecture roadmap, MVP design spec, and phased implementation plans

## Code Conventions & Guardrails
- **ESM + NodeNext Imports:** `tsconfig.json` uses `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`. Always use `.js` extensions on relative imports (e.g., `import { runWorkflow } from "./orchestrator.js";`).
- **Strict TypeScript:** `"strict": true` is enabled; avoid `any` and keep types explicit at module boundaries.
- **Provider Abstraction:** Agents in `src/agents/` must only depend on `ModelProvider` (`src/providers/provider.ts`), never directly on CLI runners or provider implementations.
- **Schema-First Contracts:** Define and validate all structured agent outputs with `zod` schemas in `src/schemas/`.
- **Filesystem Safety:** All repository file writes/deletes must validate paths against the repository root (no absolute paths, no `..` traversal, and never modify `.git/`).
