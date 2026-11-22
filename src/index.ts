#!/usr/bin/env node
import { initProject } from "./cli/init.js";
import { ensureGlobalHome } from "./cli/setup.js";
import { syncProject } from "./cli/sync.js";
import { runWorkflow } from "./orchestrator.js";

const USAGE = `
Usage:
  code-orchestrator setup                  Initialize ~/.code-orchestrator/ home
  code-orchestrator init                   Initialize current project (.skills, .code-orchestrator, AGENTS.md)
  code-orchestrator sync                   Sync updated skills & hooks from ~/.code-orchestrator/
  code-orchestrator run "<task>"           Run the coding orchestrator workflow
`.trim();

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    if (!command) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "setup") {
    const result = await ensureGlobalHome();
    console.log(`Global home ready at ${result.homeDir}`);
    if (result.seededSkills.length > 0) {
      console.log(`Seeded skills: ${result.seededSkills.join(", ")}`);
    }
    return;
  }

  if (command === "init") {
    const result = await initProject(process.cwd());
    console.log(`Initialized project at ${result.projectRoot}`);
    console.log(
      `Copied ${result.skillsCopied.length} skill(s), ${result.hooksCopied.length} hook(s).`,
    );
    return;
  }

  if (command === "sync") {
    const result = await syncProject(process.cwd());
    console.log(`Synced project at ${result.projectRoot}`);
    console.log(
      `Updated ${result.skillsUpdated.length} skill(s), ${result.hooksUpdated.length} hook(s).`,
    );
    return;
  }

  const task =
    command === "run" ? args.slice(1).join(" ").trim() : args.join(" ").trim();

  if (!task) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const result = await runWorkflow(task);

  console.log("\n========== WORKFLOW SUMMARY ==========");
  console.log(`Run ID:       ${result.runId}`);
  console.log(`Branch:       ${result.branch}`);
  console.log(`Worktree:     ${result.worktreePath}`);
  if (result.commitHash) {
    console.log(`Commit:       ${result.commitHash}`);
  }
  console.log(`Attempts:     ${result.attempts}`);
  console.log(`Verification: ${result.verification.allPassed ? "PASSED" : "FAILED"}`);

  if (result.review) {
    console.log("\n========== FINAL REVIEW ==========");
    console.log(JSON.stringify(result.review, null, 2));
  }

  if (result.verification.allPassed && result.review?.decision === "approve") {
    console.log("\nNext steps (HITL review):");
    console.log(`  git diff HEAD..${result.branch}`);
    console.log(`  git merge --ff-only ${result.branch}`);
    console.log(`  git worktree remove "${result.worktreePath}"`);
  }

  if (!result.verification.allPassed || result.review?.decision === "request_changes") {
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  console.error("\nWorkflow failed:");
  if (error instanceof Error) {
    console.error(error.stack || error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
