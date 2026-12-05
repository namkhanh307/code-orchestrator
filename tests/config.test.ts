import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";

test("loadConfig returns defaults with zero API keys when no JSON files exist", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-"));
  const config = await loadConfig({
    globalConfigPath: path.join(tempRoot, "missing-global.json"),
    projectRoot: tempRoot,
  });

  assert.equal(config.roles.planner.provider, DEFAULT_CONFIG.roles.planner.provider);
  assert.equal(config.roles.implementer.effort, "medium");
  assert.equal(config.worktree?.enabled, true);
  assert.equal(config.syncGlobalHostSkills, true);
  assert.equal(config.repositoryPath, path.resolve(tempRoot));
});

test("loadConfig merges global config and project workflow.json with project precedence", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-merge-"));
  const globalPath = path.join(tempRoot, "global.json");
  const projectDir = path.join(tempRoot, "repo");
  await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

  await fs.writeFile(
    globalPath,
    JSON.stringify({
      roles: {
        planner: { provider: "agy", model: "gemini-4-hydrogen", effort: "high" },
        implementer: { provider: "agy", model: "gemini-4-hydrogen", effort: "medium" },
        reviewer: { provider: "agy", model: "gemini-4-hydrogen", effort: "low" },
      },
      maxRetries: 2,
      worktree: { enabled: false },
    }),
  );

  await fs.writeFile(
    path.join(projectDir, ".code-orchestrator", "workflow.json"),
    JSON.stringify({
      roles: {
        reviewer: { provider: "copilot", model: "claude-sonnet-4.6", effort: "high" },
      },
      maxRetries: 4,
    }),
  );

  const config = await loadConfig({
    globalConfigPath: globalPath,
    projectRoot: projectDir,
  });

  assert.equal(config.roles.planner.effort, "high");
  assert.equal(config.roles.reviewer.provider, "copilot");
  assert.equal(config.roles.reviewer.model, "claude-sonnet-4.6");
  assert.equal(config.roles.reviewer.effort, "high");
  assert.equal(config.maxRetries, 4);
  assert.equal(config.worktree?.enabled, false);

  // Project workflow.json overrides global worktree.enabled
  await fs.writeFile(
    path.join(projectDir, ".code-orchestrator", "workflow.json"),
    JSON.stringify({
      worktree: { enabled: true },
    }),
  );
  const overridden = await loadConfig({
    globalConfigPath: globalPath,
    projectRoot: projectDir,
  });
  assert.equal(overridden.worktree?.enabled, true);
});

test("loadConfig merges syncGlobalHostSkills with project precedence", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-host-"));
  try {
    const globalPath = path.join(tempRoot, "global.json");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

    await fs.writeFile(
      globalPath,
      JSON.stringify({ syncGlobalHostSkills: false }),
    );

    const globalDisabled = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.equal(globalDisabled.syncGlobalHostSkills, false);

    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({ syncGlobalHostSkills: true }),
    );

    const projectEnabled = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.equal(projectEnabled.syncGlobalHostSkills, true);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
