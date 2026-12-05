---
name: plan-task
description: Clarify requirements and compile an approved execution plan via code-orchestrator plan --headless before running /run-task.
argument-hint: <goal or spec path>
disable-model-invocation: true
---

# Plan Task (Joint 1)

1. **Resolve `<specPath>`:**
   - If `$ARGUMENTS` is an existing `.md` file path, use it as `<specPath>`.
   - Otherwise, write a concise specification from `$ARGUMENTS` (or ask the user for the goal if empty) to `.code-orchestrator/specs/draft-spec.md` and use that as `<specPath>`.
2. **Run headless planning:**
   - Execute `code-orchestrator plan --headless --spec "<specPath>"` and parse the JSON stdout. If the command exits non-zero or stdout is not valid JSON, report the error/output to the user and stop.
3. **Handle outcome:**
   - If `needsClarification` is `true`:
     - Prefer your host CLI's native interactive question/choice tool (e.g., `ask_question`) when available, mapping each item in `questions[]` to a selectable prompt with `recommendedOption` placed first and prefixed with `(Recommended)` (fall back to a numbered Markdown list with `options` and `(Recommended)` only if no interactive question tool exists).
     - Once the user selects/provides their answers, append a `## Clarifications` section (Q/A pairs) to `<specPath>` and re-run `code-orchestrator plan --headless --spec "<specPath>"`.
   - If `needsClarification` is `false` and `status` is `"approved"`, report `planPath`, `planId`, and `stepCount` to the user and instruct them to open a fresh session and run `/run-task <planPath>`.
4. **Boundary:**
   - Stop once the plan is approved; execute the plan in a fresh session via `/run-task <planPath>` rather than editing code or running `code-orchestrator run` in the planning session.
