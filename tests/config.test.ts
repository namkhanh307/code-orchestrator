import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_CONFIG,
  WorkerSessionsConfigSchema,
  loadConfig,
} from "../src/config.js";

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

test("loadConfig returns workerSessions defaults and WorkerSessionsConfigSchema validates values", async () => {
  assert.deepEqual(DEFAULT_CONFIG.workerSessions, {
    keepWorkerSessions: false,
    isolateWorkerCwd: true,
    cleanupTimeoutMs: 5_000,
  });
  assert.deepEqual(WorkerSessionsConfigSchema.parse({}), {
    keepWorkerSessions: false,
    isolateWorkerCwd: true,
    cleanupTimeoutMs: 5_000,
  });
  assert.throws(() =>
    WorkerSessionsConfigSchema.parse({ cleanupTimeoutMs: 0 }),
  );

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-ws-"));
  const prevKeep = process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
  delete process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
  try {
    const config = await loadConfig({
      globalConfigPath: path.join(tempRoot, "missing-global.json"),
      projectRoot: tempRoot,
    });
    assert.deepEqual(config.workerSessions, {
      keepWorkerSessions: false,
      isolateWorkerCwd: true,
      cleanupTimeoutMs: 5_000,
    });
  } finally {
    if (prevKeep === undefined) {
      delete process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
    } else {
      process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS = prevKeep;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("loadConfig merges workerSessions across global and project configs with project precedence", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-ws-merge-"));
  const prevKeep = process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
  delete process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
  try {
    const globalPath = path.join(tempRoot, "global.json");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

    await fs.writeFile(
      globalPath,
      JSON.stringify({
        workerSessions: {
          keepWorkerSessions: true,
          cleanupTimeoutMs: 8_000,
        },
      }),
    );

    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({
        workerSessions: {
          cleanupTimeoutMs: 12_000,
        },
      }),
    );

    const merged = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.deepEqual(merged.workerSessions, {
      keepWorkerSessions: true,
      isolateWorkerCwd: true,
      cleanupTimeoutMs: 12_000,
    });

    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({
        workerSessions: {
          keepWorkerSessions: false,
          isolateWorkerCwd: false,
        },
      }),
    );

    const overridden = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.deepEqual(overridden.workerSessions, {
      keepWorkerSessions: false,
      isolateWorkerCwd: false,
      cleanupTimeoutMs: 8_000,
    });
  } finally {
    if (prevKeep === undefined) {
      delete process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
    } else {
      process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS = prevKeep;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS=1 forces keepWorkerSessions to true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-ws-env-"));
  const prevKeep = process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
  try {
    const globalPath = path.join(tempRoot, "global.json");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

    await fs.writeFile(
      globalPath,
      JSON.stringify({ workerSessions: { keepWorkerSessions: false } }),
    );
    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({ workerSessions: { keepWorkerSessions: false } }),
    );

    process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS = "1";
    const forced = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.equal(forced.workerSessions?.keepWorkerSessions, true);

    process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS = "0";
    const notForced = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.equal(notForced.workerSessions?.keepWorkerSessions, false);
  } finally {
    if (prevKeep === undefined) {
      delete process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS;
    } else {
      process.env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS = prevKeep;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("loadConfig trims leading/trailing whitespace in role model names and rejects blank models", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cfg-trim-"));
  try {
    const globalPath = path.join(tempRoot, "global.json");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(projectDir, ".code-orchestrator"), { recursive: true });

    await fs.writeFile(
      globalPath,
      JSON.stringify({
        roles: {
          implementer: { provider: "copilot", model: " gpt-6-luna ", effort: "high" },
        },
      }),
    );
    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({
        roles: {
          reviewer: { model: "  claude-sonnet-4.6  " },
        },
      }),
    );

    const config = await loadConfig({
      globalConfigPath: globalPath,
      projectRoot: projectDir,
    });
    assert.equal(config.roles.implementer.model, "gpt-6-luna");
    assert.equal(config.roles.reviewer.model, "claude-sonnet-4.6");

    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({
        roles: {
          planner: { model: "   " },
        },
      }),
    );
    await assert.rejects(() =>
      loadConfig({
        globalConfigPath: globalPath,
        projectRoot: projectDir,
      }),
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
