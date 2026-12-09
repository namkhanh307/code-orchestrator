---
name: co-run-task
description: Execute an approved plan or resume a paused or failed run via code-orchestrator in a fresh session.
argument-hint: [<planPath> | <runId> [--note "..."] [--allow-path <path>] [--clean-step]]
disable-model-invocation: true
---

# Run Task (Joint 2)

1. **Route `$ARGUMENTS`:**
   - **Empty:** Run `code-orchestrator status --json` to check runs in `.code-orchestrator/runs/` and inspect `.code-orchestrator/plans/` for approved plans, then ask the user which `planPath` or `runId` to execute.
   - **`.json` path:** Run `code-orchestrator run --plan "$ARGUMENTS"`.
   - **`<runId>` (with optional flags):** Run `code-orchestrator resume $ARGUMENTS --approve`.
2. **Handle exit codes:**
   - **Exit `0`:** Report completion, branch/worktree details, and the HITL review commands from stdout.
   - **Exit `2` (failure):** Run `code-orchestrator status <runId>`, surface the failing step and error, and offer `code-orchestrator resume <runId>` (or `--clean-step`).
   - **Exit `3` (paused):** Surface the `blockerQuestion` or step-approval prompt; once the user responds, resume with `code-orchestrator resume <runId> --note "<answer>" --approve` (or `--approve` for step approval). If a blocker requests expanding `ownedPaths`, once approved by the user, resume with `code-orchestrator resume <runId> --allow-path "<literal-path>" --approve` (repeatable; use literal file/directory paths like `.code-orchestrator/discovery`, never globs like `/**`).
   - **Model/provider errors:** Worker providers and models are configured in `~/.code-orchestrator/config.json` (global) or `.code-orchestrator/workflow.json` (project override) under `roles.<role>.model` — never direct the user to `.github/copilot/settings.json` or host IDE settings.
