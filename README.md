# code-orchestrator

`code-orchestrator` (`coding-orchestrator`) is a multi-agent coding orchestrator that coordinates specialized **Planner**, **Implementer**, and **Reviewer** roles via locally authenticated CLI providers (`agy` / `copilot`) using `zod`-validated structured outputs and **zero LLM API keys**.

## Key Capabilities

- **Zero API Keys:** Runs through your locally authenticated `agy` (Antigravity CLI) or GitHub `copilot` CLI subscription.
- **Worktree Isolation or Direct Branch Mode:** Isolates runs in `.worktrees/<runId>` with per-step checkpoint commits (`worktree.enabled: true`), or edits directly on your current branch with zero commits (`worktree.enabled: false`).
- **Plan-Driven Step Execution:** Clarifies requirements, compiles Markdown specs, enforces topological step order, supports `--step-approval` / `resume` / `status`, and validates plan `scopeDigest` + `ownedPaths`.
- **Deterministic Verification & DoD Gates:** Captures bounded process output, kills full process trees on timeout/overflow, rejects zero-executed or skipped tests even on exit `0`, and enforces `requirementCoverage` before approving steps.
- **Source-Backed Memory & Garf Context:** Stores domain lessons with SHA256 source fingerprints and Git provenance (`memory query|learn|verify`), and extracts live bounded symbol/caller windows via `garf` (`context --symbol` / `--path`).
- **Role-Aware Progressive Skills:** Merges global (`~/.code-orchestrator/skills/`), `.github/skills/`, and `.skills/`, filtering by role (`conductor`, `planner`, `implementer`, `reviewer`).

---

## Prerequisites

1. **Node.js ≥ 20.0.0** and **npm**
2. **Git**
3. **At least one authenticated CLI provider on `PATH`:**
   - [Antigravity CLI](https://antigravity.google) (`agy`) signed in, **or**
   - [GitHub Copilot CLI](https://github.com/features/copilot/cli) (`copilot`) signed in
4. *(Optional)* **`garf`** on `PATH` for automatic symbol/caller relationship edges.

---

## Install on Your Machine

### Option 1: Install Prebuilt GitHub Release (Recommended)

Check the latest release tag on [GitHub Releases](https://github.com/namkhanh307/code-orchestrator/releases), then install globally:

```bash
npm install -g https://github.com/namkhanh307/code-orchestrator/releases/download/v1.0.0/coding-orchestrator-1.0.0.tgz
```

### Option 2: Install Directly from GitHub Tag

Requires Git on `PATH` (`npm` automatically compiles TypeScript via the `prepare` script):

```bash
npm install -g github:namkhanh307/code-orchestrator#v1.0.0
```

### Option 3: Local Clone (Contributors / Self-Dev)

```bash
git clone https://github.com/namkhanh307/code-orchestrator.git
cd code-orchestrator
npm ci
npm run build
npm link
```

Verify the binary is available globally:

```bash
code-orchestrator --version
```

---

## First-Time Machine Setup

Seed `~/.code-orchestrator/` (`config.json`, default workflows, and bundled skills: `co-conductor`, `co-typescript-strict`, `co-tdd`, `co-diagnosing-bugs`, `co-codebase-design`, `co-code-review`, `co-domain-modeling`, `co-grilling`, `co-writing-for-agents`, `co-investigate`, `co-plan-task`, and `co-run-task`):

```bash
code-orchestrator setup
```

Edit `~/.code-orchestrator/config.json` to choose providers, models, effort levels, and worktree behavior:

```json
{
  "roles": {
    "planner": { "provider": "agy", "model": "gemini-4-hydrogen", "effort": "high" },
    "implementer": { "provider": "agy", "model": "gemini-4-hydrogen", "effort": "medium", "retryEffort": "high" },
    "reviewer": { "provider": "agy", "model": "gemini-4-hydrogen", "effort": "medium" }
  },
  "worktree": { "enabled": true },
  "verifyCommands": ["npm run typecheck"],
  "maxRetries": 3,
  "maxContextCharacters": 120000
}
```

- Set `"worktree": { "enabled": false }` globally (or per repo in `.code-orchestrator/workflow.json`) to edit directly on your current Git branch without creating `.worktrees/` or making commits.

---

## Using `code-orchestrator` in Any Repository

### Bootstrap a Project

```bash
cd path/to/your-repo
code-orchestrator init
```

This creates `.skills/`, `.code-orchestrator/workflow.json`, `.code-orchestrator/memory/`, `AGENTS.md` (if missing), and updates `.gitignore`. Run `code-orchestrator sync` anytime to refresh global skills into `.skills/` without overwriting project-specific skills.

### Daily Workflow Commands

```bash
# Plan interactively (or compile a Markdown spec)
code-orchestrator plan "Add user profile endpoint"
code-orchestrator plan --spec spec.md [--headless [--approve]]
code-orchestrator plan approve .code-orchestrator/plans/<plan-id>.json [--json]
code-orchestrator plan reject .code-orchestrator/plans/<plan-id>.json [--json]

# Execute an approved plan (pause after each step with --step-approval)
code-orchestrator run --plan .code-orchestrator/plans/<plan-id>.json [--step-approval]
code-orchestrator run "Quick single-task shortcut"

# Inspect and resume paused/failed runs
code-orchestrator status [<runId>] [--json]
code-orchestrator resume <runId> [--approve] [--note "<decision>"] [--clean-step]

# Source-backed memory & bounded Garf context
code-orchestrator memory query "<topic or path>"
code-orchestrator memory learn --domain <slug> --id <slug> --summary "<rule>" --source <file>
code-orchestrator memory verify
code-orchestrator context --symbol <SymbolName> --auto-index
code-orchestrator context --path <relative-file> --start 1 --end 80

# Role-aware skill discovery
code-orchestrator skills list [--role conductor|planner|implementer|reviewer] [--json]
```

---

## Updating & Uninstalling

- **Update:** Re-run `npm install -g` with the newer release URL or `#vX.Y.Z` tag.
- **Remove from a project (reverse of `init`):**
  ```bash
  code-orchestrator deinit [--dry-run] [--yes] [--force]
  ```
  Removes `.code-orchestrator/`, `.worktrees/`, unmodified managed skills in `.skills/`, the `## Session Entry Protocol` section in `AGENTS.md`, and orchestrator `.gitignore` entries while preserving project-only skills and unrelated files. Pass `--force` to also remove locally modified managed skills.
- **Uninstall globally (reverse of `setup`):**
  ```bash
  code-orchestrator uninstall [--dry-run] [--yes] [--keep-package]
  ```
  Removes `~/.code-orchestrator/`, removes `co-investigate`, `co-plan-task`, and `co-run-task` (plus any legacy unprefixed `investigate`, `plan-task`, `run-task`) from detected Antigravity/Copilot global skill directories, and runs `npm uninstall -g coding-orchestrator` (skip with `--keep-package`). Use `--dry-run` to preview or `--yes` (`-y`) to skip interactive confirmation.

---

## Maintainer Release Guide

1. Ensure `master` is clean and all checks pass locally:
   ```bash
   npm run release:check
   ```
2. Bump the version, tag, and push:
   ```bash
   npm version patch   # or minor / major
   git push origin master --follow-tags
   ```
3. GitHub Actions ([.github/workflows/release.yml](.github/workflows/release.yml)) will verify the tag matches `package.json`, run `typecheck` + `npm test` + `build` on Ubuntu and Windows, smoke-test the packed `.tgz` install, generate `SHA256SUMS.txt`, and publish the GitHub Release.
