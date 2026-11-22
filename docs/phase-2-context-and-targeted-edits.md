# Phase 2: Progressive Disclosure, Tool Calling & Targeted Patches

## Goal
Eliminate full-repository context dumps and full-file overwrites so the orchestrator scales to larger codebases without token explosion or accidental code deletion.

---

## Current Gaps
1. `collectRepositoryContext()` in `src/repository/context.ts` globs and concatenates up to `maxContextCharacters` (`120_000`) **twice** per run (once before planning, once before reviewing).
2. `FileChangeSchema` in `src/schemas/implementation.ts` requires returning the **complete final file content** on every `"update"` operation, wasting output tokens and risking truncation on larger files.

---

## Deliverables

### 1. Diff-Based Review Context (Quick Win)
Update `reviewImplementation()` in `src/agents/reviewer.ts` and `src/orchestrator.ts`:
* Remove the second `collectRepositoryContext()` call.
* Pass the Reviewer:
  * Original `task` and `plan`
  * `git diff` from the worktree
  * Deterministic verification output (`exitCode`, summary)
  * Targeted contents of modified files only if needed

### 2. Tool-Calling Loop in `ModelProvider` (`src/providers/`)
Extend `ModelProvider` to support an `Observe -> Think -> Act` tool loop alongside `generateStructured`:
* Define a minimal, read-only discovery toolset for Planner & Implementer:
  * `list_files(glob?)` — discover repository structure
  * `search_text(query, glob?)` — locate symbols, imports, and call sites
  * `read_file(path, startLine?, endLine?)` — read only relevant line ranges
* **Output Interception:** Cap tool outputs (e.g., max lines/bytes per call) so a noisy search cannot blow up the context window.
* **Step Budget:** Enforce `maxToolSteps` per agent session so an agent cannot loop indefinitely on exploration.

### 3. Targeted Patch / Search-and-Replace Edits
Upgrade `FileChangeSchema` (`src/schemas/implementation.ts`) and `applyChanges()` (`src/repository/changes.ts`):
* Add an `"edit"` / `"patch"` operation alongside `"create"` and `"delete"`:
  ```ts
  {
    operation: "patch",
    path: string,
    edits: Array<{
      target: string;      // exact existing snippet
      replacement: string; // new snippet
    }>
  }
  ```
* Validate that `target` matches uniquely in the file before applying; if it does not match, return a clear error so the repair loop can fix the edit.
* Keep `"create"` for new files and `"delete"` for removals.

---

## Acceptance Criteria
- [ ] Reviewer receives `git diff` + verification results instead of a full-repo dump.
- [ ] Planner and Implementer can inspect files on demand via `list_files`, `search_text`, and `read_file`.
- [ ] Existing files are modified via targeted patches rather than full-file rewrites.
- [ ] Tool loops are bounded by `maxToolSteps` and output size limits.
