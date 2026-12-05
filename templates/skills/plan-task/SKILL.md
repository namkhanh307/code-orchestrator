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
   - Execute `code-orchestrator plan --headless --spec "<specPath>"` and parse the JSON stdout.
3. **Handle outcome:**
   - If `needsClarification` is `true`, present each question with its `options` and `recommendedOption`, collect the user's answers, append a `## Clarifications` section (Q/A pairs) to `<specPath>`, and re-run `code-orchestrator plan --headless --spec "<specPath>"`.
   - If `needsClarification` is `false` and `status` is `"approved"`, report `planPath`, `planId`, and `stepCount` to the user and instruct them to open a fresh session and run `/run-task <planPath>`.
4. **Boundary:**
   - Stop once the plan is approved; execute the plan in a fresh session via `/run-task <planPath>` rather than editing code or running `code-orchestrator run` in the planning session.
