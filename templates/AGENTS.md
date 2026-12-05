# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project Conventions
- Read existing code and tests before proposing changes.
- Keep changes minimal, focused, and strictly typed.
- Run project verification commands before considering work complete.
- Never modify `.git/` or write outside the repository root.

## Session Entry Protocol
- **Joint 0 (Investigation):** Start diagnostic, root-cause, or codebase-understanding questions with `/co-investigate <question>` for read-only, evidence-backed analysis before planning or editing.
- **Joint 1 (Planning):** Start non-trivial tasks with `/co-plan-task <goal-or-spec>` to clarify requirements, review the draft plan interactively (`Approve & Run now`, `Approve only`, `Revise`, `Reject`), and optionally start execution immediately.
- **Joint 2 (Execution):** Execute a previously approved plan or resume a paused/failed run in a fresh session with `/co-run-task [planPath|runId]`.
- **No-Bypass Rule:** Never bypass `code-orchestrator` by editing repository source files directly in chat during investigation, planning, or multi-step execution; delegate execution via `code-orchestrator run --plan` (after approval in `/co-plan-task`) or `/co-run-task`.
- **Keep `AGENTS.md` Concise:** Store detailed workflows in skills and specs, not in `AGENTS.md`.
