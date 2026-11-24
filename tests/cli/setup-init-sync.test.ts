import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ensureGlobalHome } from "../../src/cli/setup.js";
import { initProject } from "../../src/cli/init.js";
import { syncProject } from "../../src/cli/sync.js";

test("ensureGlobalHome seeds ~/.code-orchestrator without overwriting existing files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-home-"));
  const homeDir = path.join(tempRoot, ".code-orchestrator");

  await ensureGlobalHome({ homeDir });

  const configRaw = await fs.readFile(path.join(homeDir, "config.json"), "utf8");
  assert.match(configRaw, /"verifyCommands"/);

  const skillPath = path.join(homeDir, "skills", "typescript-strict", "SKILL.md");
  await fs.writeFile(skillPath, "CUSTOM GLOBAL SKILL", "utf8");

  await ensureGlobalHome({ homeDir });
  const afterSecondRun = await fs.readFile(skillPath, "utf8");
  assert.equal(afterSecondRun, "CUSTOM GLOBAL SKILL");
});

test("initProject scaffolds .skills, .code-orchestrator, AGENTS.md, and .gitignore", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-init-"));
  const homeDir = path.join(tempRoot, "global-home");
  const projectDir = path.join(tempRoot, "my-app");
  await fs.mkdir(projectDir, { recursive: true });

  await initProject(projectDir, { homeDir });

  const agentMd = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
  assert.match(agentMd, /# AGENTS\.md/);

  const skillMd = await fs.readFile(
    path.join(projectDir, ".skills", "typescript-strict", "SKILL.md"),
    "utf8",
  );
  assert.match(skillMd, /name: typescript-strict/);

  const workflowRaw = await fs.readFile(
    path.join(projectDir, ".code-orchestrator", "workflow.json"),
    "utf8",
  );
  assert.match(workflowRaw, /verifyCommands/);

  const memoryRaw = await fs.readFile(
    path.join(projectDir, ".code-orchestrator", "memory.json"),
    "utf8",
  );
  assert.deepEqual(JSON.parse(memoryRaw), { entries: [] });

  const gitignore = await fs.readFile(path.join(projectDir, ".gitignore"), "utf8");
  assert.match(gitignore, /\.worktrees\//);
  assert.match(gitignore, /\.code-orchestrator\/runs\//);
});

test("syncProject updates global skills while preserving project-only skills", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sync-"));
  const homeDir = path.join(tempRoot, "global-home");
  const projectDir = path.join(tempRoot, "my-app");
  await fs.mkdir(projectDir, { recursive: true });

  await initProject(projectDir, { homeDir });

  // Add a project-only skill
  const localOnlyDir = path.join(projectDir, ".skills", "local-only");
  await fs.mkdir(localOnlyDir, { recursive: true });
  await fs.writeFile(path.join(localOnlyDir, "SKILL.md"), "LOCAL ONLY", "utf8");

  // Update a global skill
  const globalSkillPath = path.join(homeDir, "skills", "typescript-strict", "SKILL.md");
  await fs.writeFile(
    globalSkillPath,
    "---\nname: typescript-strict\ndescription: Updated desc\n---\n\nUPDATED BODY\n",
    "utf8",
  );

  await syncProject(projectDir, { homeDir });

  const syncedSkill = await fs.readFile(
    path.join(projectDir, ".skills", "typescript-strict", "SKILL.md"),
    "utf8",
  );
  assert.match(syncedSkill, /UPDATED BODY/);

  const preservedLocal = await fs.readFile(path.join(localOnlyDir, "SKILL.md"), "utf8");
  assert.equal(preservedLocal, "LOCAL ONLY");
});
