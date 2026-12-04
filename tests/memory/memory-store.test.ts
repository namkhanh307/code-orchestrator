import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  formatMemoryForPrompt,
  learnMemory,
  queryMemory,
  queryMemoryForPaths,
  tokenizeWords,
  verifyMemory,
} from "../../src/memory/store.js";

const execFileAsync = promisify(execFile);

async function initGitRepo(): Promise<string> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-mem-"));
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["config", "user.name", "Test User"], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], {
    cwd: repoDir,
  });
  await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
  await fs.writeFile(
    path.join(repoDir, "src", "area.ts"),
    "export const areaId = 1;\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(repoDir, "src", "other.ts"),
    "export const other = 2;\n",
    "utf8",
  );
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

test("tokenizeWords splits CamelCase and prevents substring false matches", () => {
  assert.deepEqual(tokenizeWords("AreaDbSetExtensions"), [
    "area",
    "db",
    "set",
    "extensions",
  ]);
  assert.deepEqual(tokenizeWords("performance"), ["performance"]);
});

test("learnMemory enforces candidate protection, verified evidence, and captures git provenance", async () => {
  const repoDir = await initGitRepo();

  try {
    // Modify src/area.ts so provenance sees it dirty
    await fs.writeFile(
      path.join(repoDir, "src", "area.ts"),
      "export const areaId = 2;\n",
      "utf8",
    );

    const candidateRes = await learnMemory(repoDir, {
      domain: "area-isolation",
      id: "explicit-area-scope",
      summary: "Area scoping is opt-in per query.",
      sourceFiles: ["src/area.ts"],
      keywords: ["area", "form"],
      status: "candidate",
    });

    assert.equal(candidateRes.lesson.status, "candidate");
    assert.equal(candidateRes.lesson.lastVerifiedAt, null);
    assert.equal(candidateRes.lesson.provenance?.sourcesDirty, true);
    assert.deepEqual(candidateRes.lesson.provenance?.uncommittedSourcePaths, [
      "src/area.ts",
    ]);

    // Verified requires non-empty evidence
    await assert.rejects(
      () =>
        learnMemory(repoDir, {
          domain: "area-isolation",
          id: "explicit-area-scope",
          summary: "Area scoping is opt-in per query.",
          sourceFiles: ["src/area.ts"],
          status: "verified",
          evidence: "   ",
        }),
      /Verified lessons require non-empty evidence/,
    );

    // Promote to verified with evidence
    const verifiedRes = await learnMemory(repoDir, {
      domain: "area-isolation",
      id: "explicit-area-scope",
      summary: "Area scoping is opt-in per query.",
      sourceFiles: ["src/area.ts"],
      status: "verified",
      evidence: "Inspected src/area.ts and verified behavior.",
    });
    assert.equal(verifiedRes.lesson.status, "verified");
    assert.ok(verifiedRes.lesson.lastVerifiedAt);

    // Candidate cannot overwrite verified
    await assert.rejects(
      () =>
        learnMemory(repoDir, {
          domain: "area-isolation",
          id: "explicit-area-scope",
          summary: "Overwrite attempt",
          sourceFiles: ["src/area.ts"],
          status: "candidate",
        }),
      /Cannot overwrite verified lesson/,
    );
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("queryMemory respects whole-word/CamelCase matching, path matching, and truncation caps", async () => {
  const repoDir = await initGitRepo();

  try {
    await learnMemory(repoDir, {
      domain: "ui-form",
      id: "form-rule",
      summary: "Form handling rule.",
      sourceFiles: ["src/other.ts"],
      keywords: ["form"],
    });
    await learnMemory(repoDir, {
      domain: "area-db",
      id: "area-rule-1",
      summary: "Area DB rule 1.",
      sourceFiles: ["src/area.ts"],
      keywords: ["area"],
    });
    await learnMemory(repoDir, {
      domain: "area-db",
      id: "area-rule-2",
      summary: "Area DB rule 2.",
      sourceFiles: ["src/area.ts"],
      keywords: ["area"],
    });
    await learnMemory(repoDir, {
      domain: "area-extra",
      id: "area-rule-3",
      summary: "Area extra rule.",
      sourceFiles: ["src/area.ts"],
      keywords: ["area"],
    });
    await learnMemory(repoDir, {
      domain: "area-third",
      id: "area-rule-4",
      summary: "Area third rule.",
      sourceFiles: ["src/area.ts"],
      keywords: ["area"],
    });

    // "performance" must NOT match keyword "form"
    const noSubstr = await queryMemory(repoDir, { topic: "performance" });
    assert.equal(noSubstr.domains.length, 0);

    // CamelCase symbol "AreaDbSetExtensions" matches "area"
    const camelMatch = await queryMemory(repoDir, {
      topic: "AreaDbSetExtensions",
      maxDomains: 2,
      maxLessonsPerDomain: 1,
    });
    assert.equal(camelMatch.domains.length, 2);
    assert.equal(camelMatch.omittedDomains, 1);
    const areaDbMatch = camelMatch.domains.find((d) => d.id === "area-db");
    assert.ok(areaDbMatch);
    assert.equal(areaDbMatch.lessons.length, 1);
    assert.equal(areaDbMatch.omittedLessons, 1);

    const formatted = formatMemoryForPrompt(camelMatch);
    assert.match(formatted, /NAVIGATION ONLY/);
    assert.match(formatted, /UNCHANGED/);

    // Path query matches path index
    const pathMatch = await queryMemory(repoDir, { topic: "src/other.ts" });
    assert.equal(pathMatch.domains[0]?.id, "ui-form");
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("verifyMemory detects UNCHANGED, STALE (source_changed, missing_from_worktree, missing_on_branch, missing_source) and missing references", async () => {
  const repoDir = await initGitRepo();

  try {
    await fs.writeFile(
      path.join(repoDir, "src", "branch-only.ts"),
      "export const b = 1;\n",
      "utf8",
    );
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "add branch-only"], {
      cwd: repoDir,
    });

    await fs.writeFile(
      path.join(repoDir, "src", "untracked.ts"),
      "export const u = 1;\n",
      "utf8",
    );

    await learnMemory(repoDir, {
      domain: "fresh-domain",
      id: "unchanged-lesson",
      summary: "Matches HEAD.",
      sourceFiles: ["src/area.ts"],
      references: ["src/other.ts"],
    });
    await learnMemory(repoDir, {
      domain: "fresh-domain",
      id: "worktree-deleted",
      summary: "Deleted in worktree only.",
      sourceFiles: ["src/other.ts"],
    });
    await learnMemory(repoDir, {
      domain: "fresh-domain",
      id: "branch-deleted",
      summary: "Removed in later commit.",
      sourceFiles: ["src/branch-only.ts"],
    });
    await learnMemory(repoDir, {
      domain: "fresh-domain",
      id: "untracked-deleted",
      summary: "Untracked and removed.",
      sourceFiles: ["src/untracked.ts"],
    });

    const cleanVerify = await verifyMemory(repoDir);
    assert.equal(cleanVerify.exitCode, 0);
    assert.equal(cleanVerify.staleLessons.length, 0);

    // Commit removal of branch-only.ts so it is missing from HEAD but exists in provenance.commit
    await execFileAsync("git", ["rm", "-f", "src/branch-only.ts"], {
      cwd: repoDir,
    });
    await execFileAsync("git", ["commit", "-m", "remove branch-only"], {
      cwd: repoDir,
    });

    // Modify src/area.ts -> source_changed
    await fs.writeFile(
      path.join(repoDir, "src", "area.ts"),
      "export const areaId = 99;\n",
      "utf8",
    );
    // Delete src/untracked.ts -> missing_source
    await fs.rm(path.join(repoDir, "src", "untracked.ts"));

    const staleOnly = await verifyMemory(repoDir);
    assert.equal(staleOnly.exitCode, 2);
    const byId = new Map(
      staleOnly.staleLessons.map((item) => [item.lessonId, item.files[0]?.state]),
    );
    assert.equal(byId.get("unchanged-lesson"), "source_changed");
    assert.equal(byId.get("branch-deleted"), "missing_on_branch");
    assert.equal(byId.get("untracked-deleted"), "missing_source");

    // Now delete src/other.ts -> missing_from_worktree AND missing reference -> exitCode 1
    await fs.rm(path.join(repoDir, "src", "other.ts"));
    const missingRefVerify = await verifyMemory(repoDir);
    assert.equal(missingRefVerify.exitCode, 1);
    assert.ok(missingRefVerify.missingReferences.length > 0);
    const wtDeleted = missingRefVerify.staleLessons.find(
      (s) => s.lessonId === "worktree-deleted",
    );
    assert.equal(wtDeleted?.files[0]?.state, "missing_from_worktree");
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("learnMemory rejects sensitive files and symlink/junction sources", async () => {
  const repoDir = await initGitRepo();
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-mem-ext-"));

  try {
    await fs.writeFile(path.join(repoDir, ".env"), "SECRET=123\n", "utf8");
    await assert.rejects(
      () =>
        learnMemory(repoDir, {
          domain: "sec",
          id: "env-leak",
          summary: "Should reject .env.",
          sourceFiles: [".env"],
        }),
      /Sensitive files cannot be accessed/,
    );

    await fs.writeFile(path.join(outsideDir, "real.ts"), "export const x = 1;\n", "utf8");
    await fs.symlink(outsideDir, path.join(repoDir, "linked-dir"), "junction");

    await assert.rejects(
      () =>
        learnMemory(repoDir, {
          domain: "sec",
          id: "link-leak",
          summary: "Should reject junction.",
          sourceFiles: ["linked-dir/real.ts"],
        }),
      /Linked paths/,
    );
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
    await fs.rm(outsideDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("queryMemoryForPaths aggregates step paths/topics and learnMemory supports sourceRoot fingerprinting", async () => {
  const projectRoot = await initGitRepo();
  const worktreeRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "orch-mem-wt-"),
  );

  try {
    await fs.mkdir(path.join(worktreeRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(worktreeRoot, "src", "wt-file.ts"),
      "export const fromWorktree = true;\n",
      "utf8",
    );

    const saved = await learnMemory(projectRoot, {
      domain: "worktree-domain",
      id: "wt-rule",
      summary: "Worktree-derived lesson.",
      sourceFiles: ["src/wt-file.ts"],
      sourceRoot: worktreeRoot,
      keywords: ["worktree"],
    });
    assert.equal(saved.lesson.sourceFiles[0]?.path, "src/wt-file.ts");

    await learnMemory(projectRoot, {
      domain: "area-domain",
      id: "area-rule",
      summary: "Area lesson.",
      sourceFiles: ["src/area.ts"],
      keywords: ["isolation"],
    });

    const multi = await queryMemoryForPaths(projectRoot, {
      topics: ["Implement area checks"],
      paths: ["src/wt-file.ts", "src/area.ts"],
    });
    assert.equal(multi.domains.length, 2);
  } finally {
    await fs.rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    await fs.rm(worktreeRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("queryMemory and queryMemoryForPaths exclude historical lessons by default, skip empty domains, and support includeHistorical", async () => {
  const repoDir = await initGitRepo();

  try {
    await learnMemory(repoDir, {
      domain: "hist-only",
      id: "old-rule",
      summary: "Historical-only lesson.",
      sourceFiles: ["src/area.ts"],
      keywords: ["legacy"],
      status: "historical",
    });
    await learnMemory(repoDir, {
      domain: "active-domain",
      id: "active-rule",
      summary: "Active verified lesson.",
      sourceFiles: ["src/other.ts"],
      keywords: ["legacy"],
      status: "verified",
      evidence: "Verified against src/other.ts.",
    });
    await learnMemory(repoDir, {
      domain: "active-domain",
      id: "archived-rule",
      summary: "Archived lesson in active domain.",
      sourceFiles: ["src/other.ts"],
      keywords: ["legacy"],
      status: "historical",
    });
    await learnMemory(repoDir, {
      domain: "backup-domain",
      id: "backup-rule",
      summary: "Backup active lesson.",
      sourceFiles: ["src/other.ts"],
      keywords: ["legacy"],
      status: "candidate",
    });

    const defaultQuery = await queryMemory(repoDir, {
      topic: "legacy",
      maxDomains: 2,
    });
    assert.deepEqual(
      defaultQuery.domains.map((d) => d.id),
      ["active-domain", "backup-domain"],
    );
    assert.equal(defaultQuery.omittedDomains, 0);
    assert.deepEqual(
      defaultQuery.domains[0]?.lessons.map((l) => l.lesson.id),
      ["active-rule"],
    );
    assert.equal(defaultQuery.domains[0]?.omittedLessons, 0);

    const optInQuery = await queryMemory(repoDir, {
      topic: "legacy",
      maxDomains: 2,
      includeHistorical: true,
    });
    assert.equal(optInQuery.domains.length, 2);
    assert.equal(optInQuery.omittedDomains, 1);
    const activeOptIn = optInQuery.domains.find(
      (d) => d.id === "active-domain",
    );
    assert.ok(activeOptIn);
    assert.deepEqual(
      activeOptIn.lessons.map((l) => l.lesson.id),
      ["active-rule", "archived-rule"],
    );

    const defaultPaths = await queryMemoryForPaths(repoDir, {
      topics: ["legacy"],
      paths: ["src/area.ts", "src/other.ts"],
      maxDomains: 2,
    });
    assert.deepEqual(
      defaultPaths.domains.map((d) => d.id),
      ["active-domain", "backup-domain"],
    );
    assert.equal(defaultPaths.omittedDomains, 0);

    const optInPaths = await queryMemoryForPaths(repoDir, {
      topics: ["legacy"],
      paths: ["src/area.ts", "src/other.ts"],
      maxDomains: 2,
      includeHistorical: true,
    });
    assert.equal(optInPaths.domains.length, 2);
    assert.equal(optInPaths.omittedDomains, 1);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("queryMemory checks freshness before slicing and ranks UNCHANGED ahead of alphabetically earlier STALE", async () => {
  const repoDir = await initGitRepo();

  try {
    await learnMemory(repoDir, {
      domain: "ranking-domain",
      id: "a-stale-lesson",
      summary: "Stale lesson from modified file.",
      sourceFiles: ["src/area.ts"],
      keywords: ["ranking"],
      status: "verified",
      evidence: "Verified before edit.",
    });
    await learnMemory(repoDir, {
      domain: "ranking-domain",
      id: "z-unchanged-lesson",
      summary: "Fresh lesson from unchanged file.",
      sourceFiles: ["src/other.ts"],
      keywords: ["ranking"],
      status: "verified",
      evidence: "Verified against src/other.ts.",
    });

    await fs.writeFile(
      path.join(repoDir, "src", "area.ts"),
      "export const areaId = 42;\n",
      "utf8",
    );

    const res = await queryMemory(repoDir, {
      topic: "ranking",
      maxLessonsPerDomain: 1,
    });
    assert.equal(res.domains.length, 1);
    assert.equal(res.domains[0]?.lessons.length, 1);
    assert.equal(res.domains[0]?.lessons[0]?.lesson.id, "z-unchanged-lesson");
    assert.equal(res.domains[0]?.lessons[0]?.freshness.status, "UNCHANGED");
    assert.equal(res.domains[0]?.omittedLessons, 1);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("formatMemoryForPrompt enforces maxChars caps (500 and 50) without dangling Domain headers", async () => {
  const repoDir = await initGitRepo();

  try {
    await learnMemory(repoDir, {
      domain: "first-domain",
      id: "first-lesson",
      summary: "A".repeat(140),
      sourceFiles: ["src/area.ts"],
      keywords: ["cap"],
    });
    await learnMemory(repoDir, {
      domain: "second-domain",
      id: "second-lesson",
      summary: "B".repeat(140),
      sourceFiles: ["src/other.ts"],
      keywords: ["cap"],
    });

    const result = await queryMemory(repoDir, {
      topic: "cap",
      maxDomains: 2,
    });

    const capped500 = formatMemoryForPrompt(result, 500);
    assert.ok(capped500.length > 0);
    assert.ok(capped500.length <= 500);
    const domainBlocks = capped500.split(/(?=^Domain: )/m).filter((b) => b.startsWith("Domain: "));
    assert.ok(domainBlocks.length >= 1);
    for (const block of domainBlocks) {
      assert.match(block, /^- \[/m);
    }

    const capped50 = formatMemoryForPrompt(result, 50);
    assert.ok(capped50.length <= 50);
    assert.equal(capped50, "");
    assert.equal(formatMemoryForPrompt(result, 0), "");

    const emptyLessonsResult = {
      topic: "cap",
      domains: [
        {
          id: "empty-domain",
          references: [],
          lessons: [],
          omittedLessons: 0,
          score: 5,
        },
      ],
      omittedDomains: 0,
    };
    assert.equal(formatMemoryForPrompt(emptyLessonsResult), "");
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
