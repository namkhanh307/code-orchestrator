import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { deinitProject, type DeinitResult } from "../../src/cli/deinit.js";
import { initProject } from "../../src/cli/init.js";
import {
  ensureGlobalHome,
  HOST_SKILL_NAMES,
  LEGACY_HOST_SKILL_NAMES,
} from "../../src/cli/setup.js";
import { uninstallGlobal, type UninstallResult } from "../../src/cli/uninstall.js";
import { runCli } from "../../src/index.js";
import type { PromptIO } from "../../src/planning/interview.js";
import { createWorktree } from "../../src/repository/worktree.js";

const execFileAsync = promisify(execFile);

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("deinitProject cleanly reverses initProject and reports nothingToRemove on second run", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-rt-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "project");
    await fs.mkdir(projectDir, { recursive: true });

    await initProject(projectDir, { homeDir });

    assert.equal(await pathExists(path.join(projectDir, ".code-orchestrator")), true);
    assert.equal(await pathExists(path.join(projectDir, ".skills")), true);
    assert.equal(await pathExists(path.join(projectDir, "AGENTS.md")), true);
    assert.equal(await pathExists(path.join(projectDir, ".gitignore")), true);

    const result = await deinitProject(projectDir, { homeDir });
    assert.equal(result.nothingToRemove, false);
    assert.equal(result.agentsMdAction, "deleted");
    assert.equal(result.gitignoreAction, "deleted");
    assert.ok(result.removedPaths.includes(".code-orchestrator"));
    assert.ok(result.removedPaths.includes(".skills"));
    assert.ok(result.removedPaths.includes("AGENTS.md"));
    assert.ok(result.removedPaths.includes(".gitignore"));
    assert.ok(result.skillsRemoved.includes("co-typescript-strict"));
    assert.deepEqual(result.skillsSkipped, []);
    assert.deepEqual(result.skillsPreserved, []);

    assert.equal(await pathExists(path.join(projectDir, ".code-orchestrator")), false);
    assert.equal(await pathExists(path.join(projectDir, ".skills")), false);
    assert.equal(await pathExists(path.join(projectDir, "AGENTS.md")), false);
    assert.equal(await pathExists(path.join(projectDir, ".gitignore")), false);

    const second = await deinitProject(projectDir, { homeDir });
    assert.equal(second.nothingToRemove, true);
    assert.deepEqual(second.removedPaths, []);
    assert.deepEqual(second.updatedPaths, []);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("deinitProject --dry-run previews planned removals without modifying disk", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-dry-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "project");
    await fs.mkdir(projectDir, { recursive: true });

    await initProject(projectDir, { homeDir });

    const preview = await deinitProject(projectDir, { homeDir, dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.nothingToRemove, false);
    assert.ok(preview.removedPaths.includes(".code-orchestrator"));
    assert.ok(preview.removedPaths.includes(".skills"));

    assert.equal(await pathExists(path.join(projectDir, ".code-orchestrator")), true);
    assert.equal(await pathExists(path.join(projectDir, ".skills")), true);
    assert.equal(await pathExists(path.join(projectDir, "AGENTS.md")), true);
    assert.equal(await pathExists(path.join(projectDir, ".gitignore")), true);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("deinitProject strips only Session Entry Protocol from custom AGENTS.md and preserves unrelated .gitignore entries", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-preserve-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "project");
    const templatesDir = path.join(tempRoot, "templates");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(path.join(templatesDir, "skills"), { recursive: true });

    await fs.writeFile(
      path.join(templatesDir, "config.json"),
      JSON.stringify({ verifyCommands: [] }, null, 2),
      "utf8",
    );
    await fs.writeFile(
      path.join(templatesDir, "workflow.json"),
      JSON.stringify({ verifyCommands: [] }, null, 2),
      "utf8",
    );
    await fs.writeFile(
      path.join(templatesDir, "AGENTS.md"),
      [
        "# Template AGENTS",
        "",
        "## Session Entry Protocol",
        "- Entry 1",
        "- Entry 2",
        "",
      ].join("\n"),
      "utf8",
    );

    // Case 1: Session Entry Protocol followed by another heading
    await fs.writeFile(
      path.join(projectDir, "AGENTS.md"),
      [
        "# Custom Project",
        "",
        "## Build Rules",
        "- Run tests",
        "",
        "## Session Entry Protocol",
        "- Entry 1",
        "- Entry 2",
        "",
        "## Deployment",
        "- Deploy carefully",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(projectDir, ".gitignore"),
      "node_modules/\ndist/\n",
      "utf8",
    );

    await initProject(projectDir, { homeDir, templatesDir });

    const res = await deinitProject(projectDir, { homeDir, templatesDir });
    assert.equal(res.agentsMdAction, "section_removed");
    assert.equal(res.gitignoreAction, "updated");
    assert.ok(res.updatedPaths.includes("AGENTS.md"));
    assert.ok(res.updatedPaths.includes(".gitignore"));

    const agentsAfter = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    assert.match(agentsAfter, /# Custom Project/);
    assert.match(agentsAfter, /## Build Rules/);
    assert.match(agentsAfter, /## Deployment/);
    assert.doesNotMatch(agentsAfter, /## Session Entry Protocol/);
    assert.doesNotMatch(agentsAfter, /- Entry 1/);

    const gitignoreAfter = await fs.readFile(path.join(projectDir, ".gitignore"), "utf8");
    assert.equal(gitignoreAfter, "node_modules/\ndist/\n");

    // Case 2: Session Entry Protocol at EOF
    await initProject(projectDir, { homeDir, templatesDir });
    const resAtEof = await deinitProject(projectDir, { homeDir, templatesDir });
    assert.equal(resAtEof.agentsMdAction, "section_removed");
    const agentsAfterEof = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    assert.match(agentsAfterEof, /## Deployment/);
    assert.doesNotMatch(agentsAfterEof, /## Session Entry Protocol/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("deinitProject preserves project-only skills and skips locally modified managed skills unless force is true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-skills-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "project");
    await fs.mkdir(projectDir, { recursive: true });

    await initProject(projectDir, { homeDir });

    const customSkillDir = path.join(projectDir, ".skills", "custom-skill");
    await fs.mkdir(customSkillDir, { recursive: true });
    await fs.writeFile(path.join(customSkillDir, "SKILL.md"), "CUSTOM SKILL", "utf8");

    const modifiedSkillPath = path.join(projectDir, ".skills", "co-code-review", "SKILL.md");
    await fs.writeFile(modifiedSkillPath, "USER MODIFIED", "utf8");

    const first = await deinitProject(projectDir, { homeDir });
    assert.deepEqual(first.skillsPreserved, ["custom-skill"]);
    assert.deepEqual(first.skillsSkipped, ["co-code-review"]);
    assert.ok(first.skillsRemoved.includes("co-typescript-strict"));
    assert.ok(first.updatedPaths.includes(".skills"));
    assert.equal(await pathExists(path.join(projectDir, ".skills", "co-typescript-strict")), false);
    assert.equal(await fs.readFile(modifiedSkillPath, "utf8"), "USER MODIFIED");
    assert.equal(await fs.readFile(path.join(customSkillDir, "SKILL.md"), "utf8"), "CUSTOM SKILL");

    const forced = await deinitProject(projectDir, { homeDir, force: true });
    assert.deepEqual(forced.skillsPreserved, ["custom-skill"]);
    assert.deepEqual(forced.skillsSkipped, []);
    assert.deepEqual(forced.skillsRemoved, ["co-code-review"]);
    assert.equal(await pathExists(path.join(projectDir, ".skills", "co-code-review")), false);
    assert.equal(await fs.readFile(path.join(customSkillDir, "SKILL.md"), "utf8"), "CUSTOM SKILL");

    // Removing the remaining custom skill leaves .skills empty so deinit removes .skills itself
    await fs.rm(customSkillDir, { recursive: true, force: true });
    const cleanupEmpty = await deinitProject(projectDir, { homeDir });
    assert.ok(cleanupEmpty.removedPaths.includes(".skills"));
    assert.equal(await pathExists(path.join(projectDir, ".skills")), false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("deinitProject cleans up real Git worktrees under .worktrees/ including symlinked node_modules", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-wt-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const repoDir = path.join(tempRoot, "repo");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "node_modules", "pkg", "index.js"), "export {};\n", "utf8");
    await fs.writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
    await fs.writeFile(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");

    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["add", "README.md", ".gitignore"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    await initProject(repoDir, { homeDir });
    const wt = await createWorktree(repoDir, "run-deinit-1");
    assert.equal(wt.linkedNodeModules, true);
    assert.equal(await pathExists(wt.worktreePath), true);

    const res = await deinitProject(repoDir, { homeDir });
    assert.ok(res.worktreesRemoved.includes(".worktrees/run-deinit-1"));
    assert.ok(res.removedPaths.includes(".worktrees"));
    assert.equal(await pathExists(path.join(repoDir, ".worktrees")), false);
    assert.equal(await pathExists(path.join(repoDir, "node_modules", "pkg", "index.js")), true);

    const { stdout: wtList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
    });
    assert.doesNotMatch(wtList, /run-deinit-1/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("uninstallGlobal reverses ensureGlobalHome, removes only orchestrator host skills, and handles package uninstall modes", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-uninstall-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const agyHostDir = path.join(tempRoot, "agy-skills");
    const copilotHostDir = path.join(tempRoot, "copilot-skills");

    await ensureGlobalHome({
      homeDir,
      hostSkillDirs: [agyHostDir, copilotHostDir],
      syncGlobalHostSkills: true,
    });

    // Unrelated host skill must survive
    const unrelatedDir = path.join(agyHostDir, "my-other-skill");
    await fs.mkdir(unrelatedDir, { recursive: true });
    await fs.writeFile(path.join(unrelatedDir, "SKILL.md"), "KEEP ME", "utf8");

    // Dry run must leave everything intact and NOT invoke package uninstaller
    let packageCalls: string[] = [];
    const preview = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [agyHostDir, copilotHostDir],
      dryRun: true,
      uninstallGlobalPackage: async (pkg) => {
        packageCalls.push(pkg);
        return { ok: true };
      },
    });
    assert.equal(preview.globalHomeRemoved, true);
    assert.equal(preview.removedHostSkills.length, HOST_SKILL_NAMES.length * 2);
    assert.equal(preview.packageUninstallStatus, "planned");
    assert.deepEqual(packageCalls, []);
    assert.equal(await pathExists(homeDir), true);

    // Keep package mode
    const keepResult = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [agyHostDir, copilotHostDir],
      keepPackage: true,
      uninstallGlobalPackage: async (pkg) => {
        packageCalls.push(pkg);
        return { ok: true };
      },
    });
    assert.equal(keepResult.globalHomeRemoved, true);
    assert.equal(keepResult.packageUninstallStatus, "skipped");
    assert.deepEqual(packageCalls, []);
    assert.equal(await pathExists(homeDir), false);
    for (const skillName of HOST_SKILL_NAMES) {
      assert.equal(await pathExists(path.join(agyHostDir, skillName)), false);
      assert.equal(await pathExists(path.join(copilotHostDir, skillName)), false);
    }
    assert.equal(await fs.readFile(path.join(unrelatedDir, "SKILL.md"), "utf8"), "KEEP ME");

    // Second run with keepPackage reports nothingToRemove
    const emptyKeep = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [agyHostDir, copilotHostDir],
      keepPackage: true,
    });
    assert.equal(emptyKeep.nothingToRemove, true);

    // Re-seed and test default package uninstall + failure case
    await ensureGlobalHome({
      homeDir,
      hostSkillDirs: [agyHostDir],
      syncGlobalHostSkills: true,
    });
    const successResult = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [agyHostDir],
      uninstallGlobalPackage: async (pkg) => {
        packageCalls.push(pkg);
        return { ok: true };
      },
    });
    assert.equal(successResult.packageUninstallStatus, "removed");
    assert.deepEqual(packageCalls, ["coding-orchestrator"]);

    await ensureGlobalHome({
      homeDir,
      hostSkillDirs: [agyHostDir],
      syncGlobalHostSkills: true,
    });
    const failResult = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [agyHostDir],
      uninstallGlobalPackage: async () => ({
        ok: false,
        detail: "EACCES permission denied",
      }),
    });
    assert.equal(failResult.globalHomeRemoved, true);
    assert.equal(failResult.packageUninstallStatus, "failed");
    assert.equal(failResult.packageUninstallDetail, "EACCES permission denied");
    assert.equal(await pathExists(homeDir), false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("uninstallGlobal with isolated homeDir only checks env-override host dirs", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-uninstall-iso-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const customAgy = path.join(tempRoot, "custom-agy");
    await ensureGlobalHome({ homeDir, hostSkillDirs: [customAgy], syncGlobalHostSkills: true });

    await withEnv(
      { AGY_SKILLS_DIR: customAgy, COPILOT_SKILLS_DIR: undefined },
      async () => {
        const res = await uninstallGlobal({
          homeDir,
          keepPackage: true,
        });
        assert.equal(res.globalHomeRemoved, true);
        assert.equal(res.removedHostSkills.length, HOST_SKILL_NAMES.length);
        assert.ok(res.removedHostSkills.every((s) => s.hostDir === path.resolve(customAgy)));
      },
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

function makeMockPromptIO(options: {
  isInteractive: boolean;
  choice?: "yes" | "no";
}): { io: PromptIO; getClosed: () => boolean } {
  let closed = false;
  return {
    io: {
      isInteractive: options.isInteractive,
      writeLine: () => undefined,
      askText: async () => "",
      askChoice: async (_prompt, choices) => {
        const target = options.choice ?? "no";
        return choices.find((c) => c === target) ?? choices[0]!;
      },
      close: () => {
        closed = true;
      },
    },
    getClosed: () => closed,
  };
}

function makeDeinitResult(overrides: Partial<DeinitResult> = {}): DeinitResult {
  return {
    projectRoot: "/tmp/project",
    dryRun: Boolean(overrides.dryRun),
    removedPaths: [".code-orchestrator", ".skills"],
    updatedPaths: [],
    skillsRemoved: ["co-typescript-strict"],
    skillsSkipped: [],
    skillsPreserved: [],
    worktreesRemoved: [],
    agentsMdAction: "deleted",
    gitignoreAction: "deleted",
    gitignoreEntriesRemoved: [".worktrees/"],
    nothingToRemove: false,
    ...overrides,
  };
}

function makeUninstallResult(overrides: Partial<UninstallResult> = {}): UninstallResult {
  return {
    homeDir: "/tmp/.code-orchestrator",
    dryRun: Boolean(overrides.dryRun),
    globalHomeRemoved: true,
    removedHostSkills: [
      {
        hostDir: "/tmp/agy",
        skillName: "co-plan-task",
        skillPath: "/tmp/agy/co-plan-task",
      },
    ],
    packageName: "coding-orchestrator",
    packageUninstallStatus: overrides.dryRun ? "planned" : "removed",
    nothingToRemove: false,
    ...overrides,
  };
}

test("runCli deinit handles --dry-run, non-interactive confirmation errors, interactive abort/confirm, and --yes", async () => {
  const dryCalls: boolean[] = [];
  const dryLogs: string[] = [];
  const dryExit = await runCli(["deinit", "--dry-run"], {
    deinitProject: async (_root, opts) => {
      dryCalls.push(Boolean(opts?.dryRun));
      return makeDeinitResult({ dryRun: Boolean(opts?.dryRun) });
    },
    log: (text) => dryLogs.push(text),
  });
  assert.equal(dryExit, 0);
  assert.deepEqual(dryCalls, [true]);
  assert.ok(dryLogs.some((line) => line.includes("Dry run complete")));

  // Non-interactive without --yes throws
  const nonInteractive = makeMockPromptIO({ isInteractive: false });
  await assert.rejects(
    () =>
      runCli(["deinit"], {
        deinitProject: async (_root, opts) =>
          makeDeinitResult({ dryRun: Boolean(opts?.dryRun) }),
        createPromptIO: () => nonInteractive.io,
        log: () => undefined,
      }),
    /Re-run with --yes/,
  );
  assert.equal(nonInteractive.getClosed(), true);

  // Interactive "no" aborts with exit code 3 without invoking real removal
  const abortPrompt = makeMockPromptIO({ isInteractive: true, choice: "no" });
  const abortCalls: boolean[] = [];
  const abortLogs: string[] = [];
  const abortExit = await runCli(["deinit"], {
    deinitProject: async (_root, opts) => {
      abortCalls.push(Boolean(opts?.dryRun));
      return makeDeinitResult({ dryRun: Boolean(opts?.dryRun) });
    },
    createPromptIO: () => abortPrompt.io,
    log: (text) => abortLogs.push(text),
  });
  assert.equal(abortExit, 3);
  assert.deepEqual(abortCalls, [true]);
  assert.equal(abortPrompt.getClosed(), true);
  assert.ok(abortLogs.includes("Deinit aborted."));

  // Interactive "yes" runs real removal
  const confirmPrompt = makeMockPromptIO({ isInteractive: true, choice: "yes" });
  const confirmCalls: boolean[] = [];
  const confirmExit = await runCli(["deinit"], {
    deinitProject: async (_root, opts) => {
      confirmCalls.push(Boolean(opts?.dryRun));
      return makeDeinitResult({ dryRun: Boolean(opts?.dryRun) });
    },
    createPromptIO: () => confirmPrompt.io,
    log: () => undefined,
  });
  assert.equal(confirmExit, 0);
  assert.deepEqual(confirmCalls, [true, false]);
  assert.equal(confirmPrompt.getClosed(), true);

  // -y skips prompt and runs real removal
  const yesCalls: boolean[] = [];
  const yesExit = await runCli(["deinit", "-y", "--force"], {
    deinitProject: async (_root, opts) => {
      yesCalls.push(Boolean(opts?.dryRun));
      return makeDeinitResult({ dryRun: Boolean(opts?.dryRun) });
    },
    createPromptIO: () => {
      throw new Error("Should not prompt with -y");
    },
    log: () => undefined,
  });
  assert.equal(yesExit, 0);
  assert.deepEqual(yesCalls, [true, false]);
});

test("runCli uninstall handles --dry-run, confirmation, --yes, and package uninstall failure exit code", async () => {
  const dryCalls: boolean[] = [];
  const dryExit = await runCli(["uninstall", "--dry-run"], {
    uninstallGlobal: async (opts) => {
      dryCalls.push(Boolean(opts?.dryRun));
      return makeUninstallResult({ dryRun: Boolean(opts?.dryRun) });
    },
    log: () => undefined,
  });
  assert.equal(dryExit, 0);
  assert.deepEqual(dryCalls, [true]);

  const nonInteractive = makeMockPromptIO({ isInteractive: false });
  await assert.rejects(
    () =>
      runCli(["uninstall"], {
        uninstallGlobal: async (opts) =>
          makeUninstallResult({ dryRun: Boolean(opts?.dryRun) }),
        createPromptIO: () => nonInteractive.io,
        log: () => undefined,
      }),
    /Re-run with --yes/,
  );

  const abortPrompt = makeMockPromptIO({ isInteractive: true, choice: "no" });
  const abortCalls: boolean[] = [];
  const abortExit = await runCli(["uninstall"], {
    uninstallGlobal: async (opts) => {
      abortCalls.push(Boolean(opts?.dryRun));
      return makeUninstallResult({ dryRun: Boolean(opts?.dryRun) });
    },
    createPromptIO: () => abortPrompt.io,
    log: () => undefined,
  });
  assert.equal(abortExit, 3);
  assert.deepEqual(abortCalls, [true]);

  const errorLogs: string[] = [];
  const failExit = await runCli(["uninstall", "--yes"], {
    uninstallGlobal: async (opts) =>
      makeUninstallResult({
        dryRun: Boolean(opts?.dryRun),
        packageUninstallStatus: opts?.dryRun ? "planned" : "failed",
        packageUninstallDetail: "npm not found",
      }),
    log: () => undefined,
    errorLog: (text) => errorLogs.push(text),
  });
  assert.equal(failExit, 1);
  assert.ok(errorLogs.some((line) => line.includes("npm uninstall -g coding-orchestrator")));

  const okLogs: string[] = [];
  const okExit = await runCli(["uninstall", "--yes", "--keep-package"], {
    uninstallGlobal: async (opts) =>
      makeUninstallResult({
        dryRun: Boolean(opts?.dryRun),
        packageUninstallStatus: "skipped",
      }),
    log: (text) => okLogs.push(text),
  });
  assert.equal(okExit, 0);
  assert.ok(okLogs.some((line) => line.includes("code-orchestrator deinit")));
});

test("deinitProject cleans up untouched legacy unprefixed skills without manifest while skipping modified legacy skills", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-deinit-legacy-"));
  try {
    const projectDir = path.join(tempRoot, "project");
    const tsDir = path.join(projectDir, ".skills", "typescript-strict");
    const codeReviewDir = path.join(projectDir, ".skills", "code-review");
    const customDir = path.join(projectDir, ".skills", "my-custom");
    await fs.mkdir(tsDir, { recursive: true });
    await fs.mkdir(codeReviewDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });

    const templateTs = await fs.readFile(
      path.resolve("templates", "skills", "co-typescript-strict", "SKILL.md"),
      "utf8",
    );
    await fs.writeFile(
      path.join(tsDir, "SKILL.md"),
      templateTs.replace(/name:\s*co-typescript-strict/, "name: typescript-strict"),
      "utf8",
    );
    await fs.writeFile(
      path.join(codeReviewDir, "SKILL.md"),
      "CUSTOM MODIFIED LEGACY CODE REVIEW",
      "utf8",
    );
    await fs.writeFile(path.join(customDir, "SKILL.md"), "MY CUSTOM", "utf8");

    const first = await deinitProject(projectDir);
    assert.deepEqual(first.skillsRemoved, ["typescript-strict"]);
    assert.deepEqual(first.skillsSkipped, ["code-review"]);
    assert.deepEqual(first.skillsPreserved, ["my-custom"]);
    assert.equal(await pathExists(tsDir), false);
    assert.equal(await pathExists(codeReviewDir), true);
    assert.equal(await pathExists(customDir), true);

    const forced = await deinitProject(projectDir, { force: true });
    assert.deepEqual(forced.skillsRemoved, ["code-review"]);
    assert.deepEqual(forced.skillsSkipped, []);
    assert.deepEqual(forced.skillsPreserved, ["my-custom"]);
    assert.equal(await pathExists(codeReviewDir), false);
    assert.equal(await pathExists(customDir), true);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("uninstallGlobal removes both co- prefixed and legacy unprefixed host skills", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-uninstall-legacy-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const hostDir = path.join(tempRoot, "host-skills");
    await ensureGlobalHome({
      homeDir,
      hostSkillDirs: [hostDir],
      syncGlobalHostSkills: true,
    });

    for (const legacySkill of LEGACY_HOST_SKILL_NAMES) {
      const legacyDir = path.join(hostDir, legacySkill);
      await fs.mkdir(legacyDir, { recursive: true });
      await fs.writeFile(path.join(legacyDir, "SKILL.md"), `name: ${legacySkill}`, "utf8");
    }

    const unrelatedDir = path.join(hostDir, "other-tool-skill");
    await fs.mkdir(unrelatedDir, { recursive: true });
    await fs.writeFile(path.join(unrelatedDir, "SKILL.md"), "KEEP", "utf8");

    const res = await uninstallGlobal({
      homeDir,
      hostSkillDirs: [hostDir],
      keepPackage: true,
    });

    const removedNames = res.removedHostSkills.map((item) => item.skillName).sort();
    assert.deepEqual(
      removedNames,
      [...HOST_SKILL_NAMES, ...LEGACY_HOST_SKILL_NAMES].sort(),
    );
    for (const skillName of [...HOST_SKILL_NAMES, ...LEGACY_HOST_SKILL_NAMES]) {
      assert.equal(await pathExists(path.join(hostDir, skillName)), false);
    }
    assert.equal(await fs.readFile(path.join(unrelatedDir, "SKILL.md"), "utf8"), "KEEP");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
