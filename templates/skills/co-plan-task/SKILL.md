---
name: co-plan-task
description: Clarify requirements, generate a draft execution plan via code-orchestrator plan --headless, prompt mandatory interactive review (Approve & Run now / Approve only / Revise / Reject), and optionally execute via code-orchestrator run --plan.
argument-hint: <goal or spec path>
disable-model-invocation: true
---

# Plan Task (Joint 1)

1. **Resolve `<specPath>`:**
   - If `$ARGUMENTS` is an existing `.md` file path, use it as `<specPath>`.
   - Otherwise, write a concise specification from `$ARGUMENTS` (or ask the user for the goal if empty) to a unique file `.code-orchestrator/specs/draft-spec-<slug>-<YYYYMMDD-HHmmss>.md` (derive a short kebab-case `<slug>` from the goal plus a timestamp or short random suffix; if that file already exists, append `-2`, `-3`, etc. so it never conflicts with another task) and use that as `<specPath>`.
   - Because `code-orchestrator` workers have no interactive file-browsing or repository-inspection tools and only see bounded context (`maxContextCharacters`), for large repositories inspect relevant files in the host session (or via `code-orchestrator investigate` / `context`) first and record concrete target file/directory paths in `<specPath>` rather than asking workers to perform whole-repository discovery.
2. **Run headless planning:**
   - Execute `code-orchestrator plan --headless --spec "<specPath>"` (never pass `--approve`) and parse the JSON stdout. If the command exits non-zero or stdout is not valid JSON, report the error/output to the user and stop (for model/provider errors, direct the user to `roles.<role>.model` in `~/.code-orchestrator/config.json` (global) or `.code-orchestrator/workflow.json` (project override) — never `.github/copilot/settings.json`).
3. **Handle clarification (`needsClarification` is `true`):**
   - Prefer your host CLI's native interactive question/choice tool (`ask_question`) when available, mapping each item in `questions[]` to a selectable prompt with `recommendedOption` placed first and prefixed with `(Recommended)` (fall back to a numbered Markdown list with `options` and `(Recommended)` only if no interactive question tool exists).
   - Once the user selects/provides their answers, append a `## Clarifications` section (Q/A pairs) to `<specPath>` and re-run `code-orchestrator plan --headless --spec "<specPath>"`.
4. **Review draft plan (`needsClarification` is `false` and `status` is `"draft"`):**
   - First present a concise summary of the generated draft plan:
     - `plan.objective` and `planPath`
     - Ordered `plan.steps[]` (`id`, `description`, `expectedFiles`/`ownedPaths`, and key `acceptanceCriteria`)
     - `plan.risks` (if any) and `plan.validationCommands`
   - **MANDATORY `ask_question` rule:** In the **same turn**, you MUST call your host CLI's native interactive question/choice tool (`ask_question`) with the 4 options below. Do NOT end the turn with a plain-text question or Markdown bullet list when `ask_question` (or an equivalent interactive choice tool) is available—treat draft review as a mandatory multi-choice tool call, NOT a trivial yes/no confirmation (only fall back to a numbered Markdown list if no interactive question tool exists):
     - `(Recommended) Approve & Run now — approve this plan and execute it immediately`
     - `Approve only — mark approved and run later in a fresh session via /co-run-task`
     - `Revise — adjust the spec with feedback and regenerate the plan`
     - `Reject — discard this draft plan and stop`
   - **Follow-up questions rule:** If the user asks a question about the draft plan instead of selecting one of the 4 actions, answer concisely and **immediately call `ask_question` again in the same turn** with those exact 4 options until an action is chosen.
   - **Handle the user's decision:**
     - **Approve & Run now:**
       1. Run `code-orchestrator plan approve "<planPath>" --json` and verify `"status": "approved"`.
       2. Run `code-orchestrator run --plan "<planPath>"` directly (never edit source files directly in chat; `code-orchestrator run` isolates workers in disposable subprocesses).
       3. Handle exit codes:
          - **Exit `0`:** Report completion, branch/worktree details, and the HITL review commands from stdout.
          - **Exit `2` (failure):** Run `code-orchestrator status <runId>`, surface the failing step and error, and offer `code-orchestrator resume <runId>` (or `--clean-step` / `--note`).
          - **Exit `3` (paused):** Surface the `blockerQuestion` or step-approval prompt; once answered, resume with `code-orchestrator resume <runId> --note "<answer>" --approve` (or `--approve`; for scope-expansion blockers after user approval, pass `--allow-path "<literal-path>" --approve` using literal paths, never globs like `/**`). If a worker pauses requesting repository inspection, never tell the user to "enable repository inspection" (workers have no interactive inspection toggle); inspect the missing files in the host session and supply concise facts via `--note` or reject and replan into file-scoped steps.
     - **Approve only:** Run `code-orchestrator plan approve "<planPath>" --json`, verify `"status": "approved"`, then report `planPath`, `planId`, and `stepCount` and tell the user they can run `/co-run-task <planPath>` in a fresh session whenever ready, then stop.
     - **Revise (or custom revision feedback):** If the user did not already supply concrete revision instructions, ask what to change. Run `code-orchestrator plan reject "<planPath>"` to discard the superseded draft, append a `## Revisions` section with their feedback to `<specPath>`, and re-run `code-orchestrator plan --headless --spec "<specPath>"` (repeating Steps 3–4 until approved or rejected).
     - **Reject:** Run `code-orchestrator plan reject "<planPath>"`, confirm the draft plan was discarded, and stop.
5. **Boundary:**
   - Never pass `--approve` to `plan --headless` and never call `plan approve` or `code-orchestrator run` before explicit user approval via Step 4.
   - Never edit repository source files directly in chat; all code mutations must go through `code-orchestrator run --plan` (on **Approve & Run now**) or `/co-run-task`.
