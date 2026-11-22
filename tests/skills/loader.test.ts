import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  loadSelectedSkills,
  loadSkillIndex,
  parseSkillMarkdown,
} from "../../src/skills/loader.js";

test("parseSkillMarkdown extracts YAML frontmatter name, description, and body", () => {
  const parsed = parseSkillMarkdown(
    [
      "---",
      "name: my-skill",
      "description: Helpful skill description",
      "---",
      "",
      "# Instructions",
      "Do the thing.",
    ].join("\n"),
    "/tmp/my-skill/SKILL.md",
  );

  assert.equal(parsed.name, "my-skill");
  assert.equal(parsed.description, "Helpful skill description");
  assert.equal(parsed.body, "# Instructions\nDo the thing.");
});

test("loadSkillIndex prefers project .skills over global skills and loads selected bodies", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-skills-"));
  const globalSkillsDir = path.join(tempRoot, "global-skills");
  const projectDir = path.join(tempRoot, "repo");

  await fs.mkdir(path.join(globalSkillsDir, "alpha"), { recursive: true });
  await fs.writeFile(
    path.join(globalSkillsDir, "alpha", "SKILL.md"),
    "---\nname: alpha\ndescription: Global alpha\n---\n\nGlobal body",
  );

  await fs.mkdir(path.join(projectDir, ".skills", "beta"), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, ".skills", "beta", "SKILL.md"),
    "---\nname: beta\ndescription: Local beta\n---\n\nLocal beta body",
  );

  // Project has .skills/, so loadSkillIndex reads .skills/
  const index = await loadSkillIndex(projectDir, globalSkillsDir);
  assert.equal(index.length, 1);
  assert.equal(index[0]?.name, "beta");

  const loaded = await loadSelectedSkills(["beta", "nonexistent"], index);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.name, "beta");
  assert.equal(loaded[0]?.body, "Local beta body");
});
