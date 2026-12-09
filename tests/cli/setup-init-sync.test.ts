import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  detectGlobalHostSkillTargets,
  getBundledTemplatesDir,
  getGlobalHostSkillDirs,
} from "../../src/cli/paths.js";
import { ensureGlobalHome } from "../../src/cli/setup.js";
import {
  ensureAgentsSessionEntryProtocol,
  initProject,
} from "../../src/cli/init.js";
import { syncProject } from "../../src/cli/sync.js";

test("getGlobalHostSkillDirs resolves host skill paths with includeMissingParents gating", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-host-dirs-"));
  try {
    const emptyHome = path.join(tempRoot, "empty-home");
    await fs.mkdir(emptyHome, { recursive: true });

    assert.deepEqual(
      getGlobalHostSkillDirs({
        userHomeDir: emptyHome,
        env: {},
        includeMissingParents: false,
      }),
      [],
    );

    assert.deepEqual(
      getGlobalHostSkillDirs({
        userHomeDir: emptyHome,
        env: {},
        includeMissingParents: true,
      }),
      [
        path.join(emptyHome, ".gemini", "config", "skills"),
        path.join(emptyHome, ".copilot", "skills"),
      ],
    );

    await fs.mkdir(path.join(emptyHome, ".copilot"), { recursive: true });
    assert.deepEqual(
      getGlobalHostSkillDirs({
        userHomeDir: emptyHome,
        env: {},
        includeMissingParents: false,
      }),
      [path.join(emptyHome, ".copilot", "skills")],
    );

    const customAgy = path.join(tempRoot, "custom-agy");
    const customCopilot = path.join(tempRoot, "custom-copilot");
    assert.deepEqual(
      getGlobalHostSkillDirs({
        userHomeDir: emptyHome,
        env: { AGY_SKILLS_DIR: customAgy, COPILOT_SKILLS_DIR: customCopilot },
        includeMissingParents: false,
      }),
      [customAgy, customCopilot],
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("ensureGlobalHome seeds ~/.code-orchestrator without overwriting existing files and skips real host dirs when homeDir is isolated", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-home-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const result = await ensureGlobalHome({ homeDir });

    assert.deepEqual(result.syncedHostSkillDirs, []);

    const configRaw = await fs.readFile(path.join(homeDir, "config.json"), "utf8");
    assert.match(configRaw, /"verifyCommands"/);

    const skillPath = path.join(homeDir, "skills", "co-typescript-strict", "SKILL.md");
    await fs.writeFile(skillPath, "CUSTOM GLOBAL SKILL", "utf8");

    await ensureGlobalHome({ homeDir });
    const afterSecondRun = await fs.readFile(skillPath, "utf8");
    assert.equal(afterSecondRun, "CUSTOM GLOBAL SKILL");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("ensureGlobalHome syncs co-plan-task and co-run-task into hostSkillDirs unless customized, overwriting only with force", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-host-sync-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const hostDir = path.join(tempRoot, "host-skills");

    const first = await ensureGlobalHome({ homeDir, hostSkillDirs: [hostDir] });
    assert.deepEqual(first.syncedHostSkillDirs, [hostDir]);

    const planTaskPath = path.join(hostDir, "co-plan-task", "SKILL.md");
    const runTaskPath = path.join(hostDir, "co-run-task", "SKILL.md");
    assert.match(await fs.readFile(planTaskPath, "utf8"), /name: co-plan-task/);
    assert.match(await fs.readFile(runTaskPath, "utf8"), /name: co-run-task/);

    await fs.writeFile(planTaskPath, "CUSTOM HOST PLAN TASK", "utf8");
    await ensureGlobalHome({ homeDir, hostSkillDirs: [hostDir] });
    assert.equal(await fs.readFile(planTaskPath, "utf8"), "CUSTOM HOST PLAN TASK");

    await ensureGlobalHome({ homeDir, hostSkillDirs: [hostDir], force: true });
    assert.match(await fs.readFile(planTaskPath, "utf8"), /name: co-plan-task/);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("initProject scaffolds .skills, .code-orchestrator, AGENTS.md, .gitignore, and manifest idempotently", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-init-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "my-app");
    await fs.mkdir(projectDir, { recursive: true });

    await fs.writeFile(path.join(projectDir, ".gitignore"), "node_modules/\n", "utf8");
    await fs.writeFile(path.join(projectDir, "AGENTS.md"), "# Existing AGENTS\n", "utf8");

    await initProject(projectDir, { homeDir });

    const agentMd = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    assert.match(agentMd, /# Existing AGENTS/);
    assert.match(agentMd, /## Session Entry Protocol/);
    assert.equal(agentMd.match(/## Session Entry Protocol/g)?.length, 1);

    await initProject(projectDir, { homeDir });
    const agentMdSecond = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    assert.equal(agentMdSecond.match(/## Session Entry Protocol/g)?.length, 1);

    const skillMd = await fs.readFile(
      path.join(projectDir, ".skills", "co-typescript-strict", "SKILL.md"),
      "utf8",
    );
    assert.match(skillMd, /name: co-typescript-strict/);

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

    await fs.access(path.join(projectDir, ".code-orchestrator", "specs"));
    await fs.access(path.join(projectDir, ".code-orchestrator", "plans"));
    await fs.access(path.join(projectDir, ".code-orchestrator", "runs"));
    await fs.access(path.join(projectDir, ".code-orchestrator", "memory", "domains"));

    const manifestRaw = await fs.readFile(
      path.join(projectDir, ".code-orchestrator", ".skill-sync-manifest.json"),
      "utf8",
    );
    const manifest = JSON.parse(manifestRaw) as { schemaVersion: number; files: Record<string, string> };
    assert.equal(manifest.schemaVersion, 1);
    assert.ok(manifest.files["co-typescript-strict/SKILL.md"]);

    const rootGitignore = await fs.readFile(path.join(projectDir, ".gitignore"), "utf8");
    assert.match(rootGitignore, /node_modules\//);
    assert.match(rootGitignore, /\.worktrees\//);
    assert.match(rootGitignore, /\.code-orchestrator\/runs\//);
    assert.match(rootGitignore, /\.code-orchestrator\/worker-cwd\//);

    const orchGitignore = await fs.readFile(
      path.join(projectDir, ".code-orchestrator", ".gitignore"),
      "utf8",
    );
    assert.match(orchGitignore, /runs\//);
    assert.match(orchGitignore, /specs\/draft-spec\.md/);
    assert.match(orchGitignore, /specs\/draft-spec-\*\.md/);
    assert.match(orchGitignore, /worker-cwd\//);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("syncProject updates unmodified skills, skips user-modified skills unless force, and preserves project-only skills", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sync-"));
  try {
    const homeDir = path.join(tempRoot, "global-home");
    const projectDir = path.join(tempRoot, "my-app");
    const hostDir = path.join(tempRoot, "host-skills");
    await fs.mkdir(projectDir, { recursive: true });

    await initProject(projectDir, { homeDir });

    // Add a project-only skill
    const localOnlyDir = path.join(projectDir, ".skills", "local-only");
    await fs.mkdir(localOnlyDir, { recursive: true });
    await fs.writeFile(path.join(localOnlyDir, "SKILL.md"), "LOCAL ONLY", "utf8");

    // Customize one project skill locally
    const projectCodeReviewPath = path.join(projectDir, ".skills", "co-code-review", "SKILL.md");
    await fs.writeFile(projectCodeReviewPath, "USER MODIFIED CODE REVIEW", "utf8");

    // Update global skills
    const globalTsPath = path.join(homeDir, "skills", "co-typescript-strict", "SKILL.md");
    await fs.writeFile(
      globalTsPath,
      "---\nname: co-typescript-strict\ndescription: Updated desc\n---\n\nUPDATED BODY\n",
      "utf8",
    );
    const globalCodeReviewPath = path.join(homeDir, "skills", "co-code-review", "SKILL.md");
    await fs.writeFile(
      globalCodeReviewPath,
      "---\nname: co-code-review\ndescription: Updated review\n---\n\nUPSTREAM REVIEW\n",
      "utf8",
    );

    const syncResult = await syncProject(projectDir, {
      homeDir,
      hostSkillDirs: [hostDir],
    });

    assert.ok(syncResult.skillsUpdated.includes("co-typescript-strict"));
    assert.ok(syncResult.skillsSkipped.includes("co-code-review"));
    assert.deepEqual(syncResult.syncedHostSkillDirs, [hostDir]);

    const syncedSkill = await fs.readFile(
      path.join(projectDir, ".skills", "co-typescript-strict", "SKILL.md"),
      "utf8",
    );
    assert.match(syncedSkill, /UPDATED BODY/);

    assert.equal(
      await fs.readFile(projectCodeReviewPath, "utf8"),
      "USER MODIFIED CODE REVIEW",
    );
    assert.equal(
      await fs.readFile(path.join(localOnlyDir, "SKILL.md"), "utf8"),
      "LOCAL ONLY",
    );

    const forcedResult = await syncProject(projectDir, {
      homeDir,
      hostSkillDirs: [hostDir],
      force: true,
    });
    assert.ok(forcedResult.skillsUpdated.includes("co-code-review"));
    assert.match(await fs.readFile(projectCodeReviewPath, "utf8"), /name: co-code-review/);
    assert.equal(
      await fs.readFile(path.join(localOnlyDir, "SKILL.md"), "utf8"),
      "LOCAL ONLY",
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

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

test("ensureGlobalHome with isolated homeDir syncs only env-override host skill dirs", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-env-host-"));
  try {
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const customAgy = path.join(tempRoot, "agy-skills");

    await withEnv(
      { AGY_SKILLS_DIR: customAgy, COPILOT_SKILLS_DIR: undefined },
      async () => {
        const result = await ensureGlobalHome({ homeDir });
        assert.deepEqual(result.syncedHostSkillDirs, [path.resolve(customAgy)]);
        assert.match(
          await fs.readFile(path.join(customAgy, "co-plan-task", "SKILL.md"), "utf8"),
          /name: co-plan-task/,
        );
      },
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("syncProject without homeDir syncs env host skill dirs and respects syncGlobalHostSkills: false", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sync-default-"));
  try {
    const fakeUserHome = path.join(tempRoot, "user-home");
    const projectDir = path.join(tempRoot, "repo");
    const agyDir = path.join(tempRoot, "agy-skills");
    const copilotDir = path.join(tempRoot, "copilot-skills");
    await fs.mkdir(fakeUserHome, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    await withEnv(
      {
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        AGY_SKILLS_DIR: agyDir,
        COPILOT_SKILLS_DIR: copilotDir,
      },
      async () => {
        await initProject(projectDir);
        const syncResult = await syncProject(projectDir);

        assert.deepEqual(syncResult.syncedHostSkillDirs, [
          path.resolve(agyDir),
          path.resolve(copilotDir),
        ]);
        assert.match(
          await fs.readFile(path.join(agyDir, "co-plan-task", "SKILL.md"), "utf8"),
          /name: co-plan-task/,
        );
        assert.match(
          await fs.readFile(path.join(copilotDir, "co-run-task", "SKILL.md"), "utf8"),
          /name: co-run-task/,
        );
      },
    );

    const disabledAgy = path.join(tempRoot, "disabled-agy");
    const disabledCopilot = path.join(tempRoot, "disabled-copilot");
    await fs.writeFile(
      path.join(projectDir, ".code-orchestrator", "workflow.json"),
      JSON.stringify({ syncGlobalHostSkills: false }, null, 2),
      "utf8",
    );

    await withEnv(
      {
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        AGY_SKILLS_DIR: disabledAgy,
        COPILOT_SKILLS_DIR: disabledCopilot,
      },
      async () => {
        const disabledResult = await syncProject(projectDir);
        assert.deepEqual(disabledResult.syncedHostSkillDirs, []);
        await assert.rejects(
          fs.access(path.join(disabledAgy, "co-plan-task", "SKILL.md")),
        );
      },
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("ensureAgentsSessionEntryProtocol appends only the Session Entry Protocol section when followed by another heading", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-agents-sec-"));
  try {
    const templatesDir = path.join(tempRoot, "templates");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(templatesDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    await fs.writeFile(
      path.join(templatesDir, "AGENTS.md"),
      [
        "# Template",
        "",
        "## Intro",
        "- Before",
        "",
        "## Session Entry Protocol",
        "- Entry 1",
        "- Entry 2",
        "",
        "## Trailing Section",
        "- Should not copy",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(path.join(projectDir, "AGENTS.md"), "# Project\n", "utf8");

    await ensureAgentsSessionEntryProtocol(projectDir, templatesDir);
    await ensureAgentsSessionEntryProtocol(projectDir, templatesDir);

    const content = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    assert.match(content, /# Project/);
    assert.match(content, /## Session Entry Protocol/);
    assert.match(content, /- Entry 1/);
    assert.match(content, /- Entry 2/);
    assert.doesNotMatch(content, /## Trailing Section/);
    assert.doesNotMatch(content, /Should not copy/);
    assert.equal(content.match(/## Session Entry Protocol/g)?.length, 1);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("detectGlobalHostSkillTargets detects Antigravity and Copilot via config dirs and PATH executables", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-detect-hosts-"));
  try {
    for (const marker of [
      [".gemini", "config"],
      [".gemini", "antigravity-cli"],
      [".gemini", "antigravity"],
    ]) {
      const home = path.join(tempRoot, `agy-${marker.join("-")}`);
      await fs.mkdir(path.join(home, ...marker), { recursive: true });
      const targets = detectGlobalHostSkillTargets({
        userHomeDir: home,
        env: {},
      });
      assert.deepEqual(targets, [
        {
          provider: "agy",
          skillsDir: path.join(home, ".gemini", "config", "skills"),
        },
      ]);
    }

    const emptyHome = path.join(tempRoot, "path-only-home");
    const binDir = path.join(tempRoot, "bin");
    await fs.mkdir(emptyHome, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });

    const agyExe = path.join(
      binDir,
      process.platform === "win32" ? "agy.cmd" : "agy",
    );
    const copilotExe = path.join(
      binDir,
      process.platform === "win32" ? "copilot.cmd" : "copilot",
    );
    await fs.writeFile(agyExe, "echo agy\n", "utf8");
    await fs.writeFile(copilotExe, "echo copilot\n", "utf8");
    if (process.platform !== "win32") {
      await fs.chmod(agyExe, 0o755);
      await fs.chmod(copilotExe, 0o755);
    }

    const pathEnv: NodeJS.ProcessEnv =
      process.platform === "win32"
        ? { PATH: binDir, PATHEXT: ".CMD;.EXE" }
        : { PATH: binDir };

    assert.deepEqual(
      detectGlobalHostSkillTargets({
        userHomeDir: emptyHome,
        env: pathEnv,
      }),
      [
        {
          provider: "agy",
          skillsDir: path.join(emptyHome, ".gemini", "config", "skills"),
        },
        {
          provider: "copilot",
          skillsDir: path.join(emptyHome, ".copilot", "skills"),
        },
      ],
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("ensureGlobalHome reads syncGlobalHostSkills: false from <homeDir>/config.json unless globalHosts is true", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-setup-cfg-"));
  try {
    const fakeUserHome = path.join(tempRoot, "user-home");
    const homeDir = path.join(tempRoot, ".code-orchestrator");
    const customAgy = path.join(tempRoot, "agy-skills");
    const customCopilot = path.join(tempRoot, "copilot-skills");
    await fs.mkdir(fakeUserHome, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
    await fs.writeFile(
      path.join(homeDir, "config.json"),
      JSON.stringify({ syncGlobalHostSkills: false }, null, 2),
      "utf8",
    );

    await withEnv(
      {
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        AGY_SKILLS_DIR: customAgy,
        COPILOT_SKILLS_DIR: customCopilot,
      },
      async () => {
        const skipped = await ensureGlobalHome({ homeDir });
        assert.deepEqual(skipped.syncedHostSkillDirs, []);
        await assert.rejects(
          fs.access(path.join(customAgy, "co-plan-task", "SKILL.md")),
        );

        const forcedGlobalHosts = await ensureGlobalHome({
          homeDir,
          globalHosts: true,
        });
        assert.deepEqual(forcedGlobalHosts.syncedHostSkillDirs, [
          path.resolve(customAgy),
          path.resolve(customCopilot),
        ]);
        assert.match(
          await fs.readFile(path.join(customAgy, "co-plan-task", "SKILL.md"), "utf8"),
          /name: co-plan-task/,
        );
        assert.match(
          await fs.readFile(path.join(customCopilot, "co-plan-task", "SKILL.md"), "utf8"),
          /name: co-plan-task/,
        );
      },
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("initProject detects Antigravity and Copilot and installs joint skills into both global host directories", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-init-hosts-"));
  try {
    const fakeUserHome = path.join(tempRoot, "user-home");
    const projectDir = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(fakeUserHome, ".gemini", "antigravity-cli"), {
      recursive: true,
    });
    await fs.mkdir(path.join(fakeUserHome, ".copilot"), { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    const agySkillsDir = path.join(fakeUserHome, ".gemini", "config", "skills");
    const copilotSkillsDir = path.join(fakeUserHome, ".copilot", "skills");

    await withEnv(
      {
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        AGY_SKILLS_DIR: undefined,
        COPILOT_SKILLS_DIR: undefined,
        PATH: "",
        Path: "",
      },
      async () => {
        const initRes = await initProject(projectDir);
        assert.deepEqual(initRes.syncedHostSkillDirs, [
          agySkillsDir,
          copilotSkillsDir,
        ]);

        for (const hostDir of [agySkillsDir, copilotSkillsDir]) {
          for (const skillName of ["co-investigate", "co-plan-task", "co-run-task"]) {
            const content = await fs.readFile(
              path.join(hostDir, skillName, "SKILL.md"),
              "utf8",
            );
            assert.match(content, new RegExp(`name: ${skillName}`));
          }
        }

        const customMarker = "CUSTOM_LOCAL_HOST_EDIT";
        const targetSkill = path.join(agySkillsDir, "co-plan-task", "SKILL.md");
        await fs.writeFile(targetSkill, customMarker, "utf8");

        await initProject(projectDir);
        assert.equal(await fs.readFile(targetSkill, "utf8"), customMarker);

        await initProject(projectDir, { force: true });
        assert.match(
          await fs.readFile(targetSkill, "utf8"),
          /name: co-plan-task/,
        );
      },
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("bundled co-plan-task and co-investigate skills specify non-conflicting suffixed spec filenames", async () => {
  const templatesDir = getBundledTemplatesDir();
  const planSkill = await fs.readFile(
    path.join(templatesDir, "skills", "co-plan-task", "SKILL.md"),
    "utf8",
  );
  const investigateSkill = await fs.readFile(
    path.join(templatesDir, "skills", "co-investigate", "SKILL.md"),
    "utf8",
  );
  const runSkill = await fs.readFile(
    path.join(templatesDir, "skills", "co-run-task", "SKILL.md"),
    "utf8",
  );

  assert.match(planSkill, /draft-spec-<slug>-<YYYYMMDD-HHmmss>\.md/);
  assert.equal(planSkill.includes(".code-orchestrator/specs/draft-spec.md"), false);
  assert.match(investigateSkill, /investigation-<slug>-<YYYYMMDD-HHmmss>\.md/);
  assert.match(investigateSkill, /PowerShell|splatting/i);
  assert.match(investigateSkill, /--path/);
  assert.match(investigateSkill, /@/);

  for (const skillContent of [planSkill, investigateSkill, runSkill]) {
    assert.match(skillContent, /~\/\.code-orchestrator\/config\.json/);
    assert.match(skillContent, /\.code-orchestrator\/workflow\.json/);
  }

  for (const skillContent of [planSkill, runSkill]) {
    assert.match(skillContent, /--allow-path/);
  }

  const conductorSkill = await fs.readFile(
    path.join(templatesDir, "skills", "co-conductor", "SKILL.md"),
    "utf8",
  );
  for (const skillContent of [planSkill, runSkill, conductorSkill]) {
    assert.match(skillContent, /enable repository inspection/i);
    assert.match(skillContent, /no interactive .*inspection/i);
  }
});
