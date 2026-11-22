---
name: self-hosting-orchestrator
description: Architectural guardrails and test conventions for recursively developing code-orchestrator itself.
---

# Self-Hosting `code-orchestrator` Guidelines

- Use ESM `NodeNext` relative imports with `.js` extensions across both `src/` and `tests/` (e.g. `import { applyChanges } from "../../src/repository/changes.js";`).
- Keep TypeScript `"strict": true` clean with zero `any` and explicit module-boundary types.
- Agents in `src/agents/` must only depend on `ModelProvider` (`src/providers/provider.ts`), never directly on CLI runners or provider implementations.
- Validate all structured outputs with `zod` v4 schemas in `src/schemas/`.
- All filesystem mutations must route through `resolveSafePath` against the worktree root (rejecting absolute paths, `..` traversal, and `.git`).
- Add or update unit tests in `tests/` using Node's built-in `node:test` and `node:assert/strict`, cleaning up temporary directories in `finally` blocks.
- Keep changes minimal and strictly scoped to the task; all three checks (`npm run typecheck`, `npm run build`, `npm test`) must pass.
