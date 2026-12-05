# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project Conventions
- Read existing code and tests before proposing changes.
- Keep changes minimal, focused, and strictly typed.
- Run project verification commands before considering work complete.
- Never modify `.git/` or write outside the repository root.

## Session Entry Protocol
- **Joint 0 (Investigation):** Start diagnostic, root-cause, or codebase-understanding questions with `/investigate <question>` for read-only, evidence-backed analysis before planning or editing.
- **Joint 1 (Planning):** Start non-trivial tasks with `/plan-task <goal-or-spec>` to clarify requirements and produce an approved plan artifact.
- **Joint 2 (Execution):** Execute the approved plan in a separate, fresh session with `/run-task [planPath|runId]`.
- **No-Bypass Rule:** Route multi-step implementation through `/plan-task` and `/run-task` instead of running `code-orchestrator run` or editing code directly in the investigation or planning session.
- **Keep `AGENTS.md` Concise:** Store detailed workflows in skills and specs, not in `AGENTS.md`.
