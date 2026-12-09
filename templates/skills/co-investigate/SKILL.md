---
name: co-investigate
description: Operate Joint 0 (Read-Only Investigation) via code-orchestrator without polluting chat context or editing files.
argument-hint: <question, bug, or symbol> [--path <file>] [--symbol <name>] [--save-spec <path>]
disable-model-invocation: true
---
You are operating **Joint 0 (Read-Only Investigation)** of `code-orchestrator`.
STRICT RULE: Do NOT create, edit, delete, or format any repository source files. Do NOT run `plan` or `run`.

User input: $ARGUMENTS

1. **Delegate Investigation to Isolated Subprocess:**
   Build and run the command via terminal tool:
   `code-orchestrator investigate "<question>" [--path "<repo-relative-path>"] [--symbol "<name>"] --json`
   - **Always quote `<question>`** so shells (especially PowerShell) never treat `@path` mentions as `@` splatting or misparse punctuation/backslashes.
   - If `$ARGUMENTS` contains `@path/to/file` (or `@path/to/file:line` / `#Lline`) mentions, strip any leading `@` and line suffix and pass each target file/directory via repeatable `--path "<repo-relative-path>"` (preserving any `--symbol` or `--save-spec` flags and always including `--json`).
   If the command exits non-zero or stdout is not valid JSON, report the error/output to the user and stop (for model/provider errors, direct the user to `roles.<role>.model` in `~/.code-orchestrator/config.json` (global) or `.code-orchestrator/workflow.json` (project override) — never `.github/copilot/settings.json`).

2. **Present the Structured Report:**
   Parse the JSON output from `stdout` and present a concise summary:
   - **Answer** (include `confidence`)
   - **Evidence & Trace** (`evidence` items with `file`, `symbol`, `lines`, `observation`, plus `executionTrace`)
   - **Blast Radius / Open Questions** (`risksAndBlastRadius`, `openQuestions`, and `savedSpecPath` if present)

3. **Offer Clean Handoff to Joint 1 (Only If Actionable):**
   - If `recommendedNextStep` is `"plan_fix"` (or `suggestedSpecMarkdown` is present), ask the user:
     *"Want me to save this finding as a spec and hand it to `/co-plan-task`?"*
   - If the user says yes, write `suggestedSpecMarkdown` to a unique file `.code-orchestrator/specs/investigation-<slug>-<YYYYMMDD-HHmmss>.md` (or use `savedSpecPath` if `--save-spec` was passed; if the target file already exists, append `-2`, `-3`, etc. so it never conflicts with another task) and instruct them to run `/co-plan-task <specPath>`.
