# Phase 3: Model & Effort Routing, Budgets, Observability & HITL Gates

## Goal
Make multi-agent execution predictable, cost-controlled, and auditable by adding normalized reasoning-effort routing, token/cost budgets, structured trace logs, and human approval gates.

---

## Current Gaps
1. `ModelProvider` selects models per role via `src/config.ts`, but has no normalized way to control reasoning effort per session.
2. `ProviderResult` does not return token usage or latency, so `runWorkflow()` has no visibility into cost or runaway loops.
3. No structured run trace or explicit Human-in-the-Loop (HITL) checkpoint exists before accepting changes.

---

## Deliverables

### 1. Normalized Reasoning Effort (`src/providers/`)
Add `effort?: "low" | "medium" | "high"` to provider request types and map it inside each adapter:
* **`OpenAIProvider` (`src/providers/openai-provider.ts`):** Map to `reasoning: { effort }`.
* **`GeminiProvider` (`src/providers/gemini-provider.ts`):** Map to the corresponding thinking level / thinking budget configuration.

**Recommended Role + Effort Routing:**
* **Explorer / Searcher:** Fast model + `low` effort
* **Planner:** Strong reasoning model + `high` effort
* **Implementer:** Coding model + `medium` effort (escalate to `high` on repair retries)
* **Reviewer:** Different model family from Implementer + `medium`/`high` effort (reduces correlated blind spots)

### 2. Token Usage & Hard Budgets
Extend `ProviderResult` (`src/providers/provider.ts`) to return:
```ts
usage?: {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
};
durationMs: number;
```
Enforce run-level limits in `src/config.ts` and `src/orchestrator.ts`:
* `maxRetries` (repair loop cap)
* `maxTotalTokens` / `maxCostUsd` (abort gracefully if exceeded)
* `maxRunDurationMs` (wall-clock timeout)

### 3. Trace-Level Observability
Emit a structured JSON run log (e.g., `.orchestrator-logs/<runId>.json` or OpenTelemetry spans) capturing:
* Each session spawned (role, provider, model, effort)
* Tool calls, arguments, and truncated results
* Verification command exit codes and durations
* Per-step token usage and total workflow summary

### 4. Human-in-the-Loop (HITL) Gateways
Keep autonomous execution strictly scoped to the isolated worktree branch:
* Never auto-push to remote or force-merge into `main` without explicit approval.
* Output a clear final summary (`branch`, `git diff --stat`, verification results, reviewer verdict, total tokens/cost) so a human can inspect and merge with one command.

---

## Acceptance Criteria
- [ ] Every agent invocation can specify `model` and normalized `effort` (`low | medium | high`).
- [ ] Repair retries can escalate effort automatically (e.g., `medium` -> `high`).
- [ ] `WorkflowResult` reports per-step and total token usage + duration, and stops if budgets are exceeded.
- [ ] High-risk actions (merging to `main`, pushing) require explicit human confirmation.
