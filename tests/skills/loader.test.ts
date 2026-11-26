import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  filterSkillsForRole,
  loadSelectedSkills,
  loadSkillIndex,
  parseSkillMarkdown,
  selectSkillsForPlanning,
} from "../../src/skills/loader.js";

test("parseSkillMarkdown extracts YAML frontmatter name, description, roles, and body", () => {
  const parsed = parseSkillMarkdown(
    [
      "---",
      "name: my-skill",
      "description: Helpful skill description",
      "roles: [planner, reviewer]",
      "audience: worker",
      "---",
      "",
      "# Instructions",
      "Do the thing.",
    ].join("\n"),
    "/tmp/my-skill/SKILL.md",
  );

  assert.equal(parsed.name, "my-skill");
  assert.equal(parsed.description, "Helpful skill description");
  assert.deepEqual(parsed.roles, ["planner", "reviewer"]);
  assert.equal(parsed.audience, "worker");
  assert.equal(parsed.body, "# Instructions\nDo the thing.");
});

test("loadSkillIndex merges global, .github/skills, and .skills with project precedence", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-skills-"));
  const globalSkillsDir = path.join(tempRoot, "global-skills");
  const projectDir = path.join(tempRoot, "repo");

  try {
    await fs.mkdir(path.join(globalSkillsDir, "alpha"), { recursive: true });
    await fs.writeFile(
      path.join(globalSkillsDir, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Global alpha\n---\n\nGlobal alpha body",
    );
    await fs.mkdir(path.join(globalSkillsDir, "shared"), { recursive: true });
    await fs.writeFile(
      path.join(globalSkillsDir, "shared", "SKILL.md"),
      "---\nname: shared\ndescription: Global shared\n---\n\nGlobal shared body",
    );

    await fs.mkdir(path.join(projectDir, ".github", "skills", "gh-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projectDir, ".github", "skills", "gh-skill", "SKILL.md"),
      "---\nname: gh-skill\ndescription: From .github/skills\n---\n\nGH body",
    );

    await fs.mkdir(path.join(projectDir, ".skills", "shared"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".skills", "shared", "SKILL.md"),
      "---\nname: shared\ndescription: Local override\n---\n\nLocal shared body",
    );

    const index = await loadSkillIndex(projectDir, globalSkillsDir);
    assert.deepEqual(
      index.map((s) => s.name),
      ["alpha", "gh-skill", "shared"],
    );
    assert.equal(
      index.find((s) => s.name === "shared")?.description,
      "Local override",
    );

    const loaded = await loadSelectedSkills(["shared", "nonexistent"], index);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.body, "Local shared body");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("role filtering, maxTotalChars budget, and selectSkillsForPlanning route skills accurately", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-skills-role-"));
  const globalSkillsDir = path.join(tempRoot, "empty-global");
  const projectDir = path.join(tempRoot, "repo");

  try {
    await fs.mkdir(path.join(projectDir, ".skills", "conductor"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".skills", "conductor", "SKILL.md"),
      "---\nname: conductor\naudience: conductor\ndescription: Orchestrate workers\n---\n\nRun code-orchestrator",
    );

    await fs.mkdir(path.join(projectDir, ".skills", "api-integration"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projectDir, ".skills", "api-integration", "SKILL.md"),
      "---\nname: api-integration\nroles: [planner, implementer]\ndescription: Backend API endpoints, DTOs, and repository layering.\n---\n\n" +
        "A".repeat(400),
    );

    await fs.mkdir(path.join(projectDir, ".skills", "eep-review"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projectDir, ".skills", "eep-review", "SKILL.md"),
      "---\nname: eep-review\nroles: [reviewer]\ndescription: Read-only code review for backend API endpoints.\n---\n\nReview checklist",
    );

    const workerIndex = await loadSkillIndex(projectDir, globalSkillsDir);
    assert.deepEqual(
      workerIndex.map((s) => s.name),
      ["api-integration", "eep-review"],
    );

    assert.deepEqual(
      filterSkillsForRole(workerIndex, "implementer").map((s) => s.name),
      ["api-integration"],
    );
    assert.deepEqual(
      filterSkillsForRole(workerIndex, "reviewer").map((s) => s.name),
      ["eep-review"],
    );

    // loadSelectedSkills enforces role & maxTotalChars
    const implLoaded = await loadSelectedSkills(
      ["api-integration", "eep-review", "conductor"],
      workerIndex,
      { role: "implementer", maxTotalChars: 250 },
    );
    assert.deepEqual(
      implLoaded.map((s) => s.name),
      ["api-integration"],
    );
    assert.match(implLoaded[0]?.body ?? "", /skill truncated to fit character budget/);

    const revLoaded = await loadSelectedSkills(
      ["api-integration", "eep-review"],
      workerIndex,
      { role: "reviewer" },
    );
    assert.deepEqual(
      revLoaded.map((s) => s.name),
      ["eep-review"],
    );

    // Conductor role sees conductor + domain skills
    const conductorIndex = await loadSkillIndex(projectDir, globalSkillsDir, {
      includeConductorSkills: true,
      role: "conductor",
    });
    assert.deepEqual(
      conductorIndex.map((s) => s.name),
      ["api-integration", "conductor", "eep-review"],
    );

    // selectSkillsForPlanning selects planner-eligible matching skills and excludes reviewer-only skills
    const plannerPicked = selectSkillsForPlanning(
      "Add backend API endpoints and DTOs for notifications",
      undefined,
      workerIndex,
    );
    assert.deepEqual(
      plannerPicked.map((s) => s.name),
      ["api-integration"],
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
