#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseCliArgs } from "./cli/args.js";
import { initProject } from "./cli/init.js";
import { ensureGlobalHome } from "./cli/setup.js";
import { syncProject } from "./cli/sync.js";
import { loadConfig } from "./config.js";
import { loadRunState } from "./execution/run-store.js";
import type { StepExecutionResult } from "./execution/step-executor.js";
import {
  formatMemoryForPrompt,
  learnMemory,
  queryMemory,
  verifyMemory,
} from "./memory/store.js";
import {
  getRangeContextPacket,
  getSymbolContextPacket,
} from "./repository/symbol-context.js";
import { loadSkillIndex } from "./skills/loader.js";
import {
  getWorkflowStatus,
  resumeWorkflow,
  runApprovedPlanWorkflow,
  runPlanCommand,
  runPlanCommandHeadless,
  runWorkflow,
} from "./orchestrator.js";
import { createTerminalPromptIO } from "./planning/interview.js";
import {
  approvePlanArtifact,
  computePlanScopeDigest,
  loadPlanArtifact,
} from "./planning/plan-store.js";

const USAGE = `
Usage:
  code-orchestrator setup                            Initialize ~/.code-orchestrator/ home
  code-orchestrator init                             Initialize current project (.skills, .code-orchestrator, AGENTS.md)
  code-orchestrator sync                             Sync updated skills & hooks from ~/.code-orchestrator/
  code-orchestrator plan "<goal>"                    Interactively clarify and create an execution plan
  code-orchestrator plan --spec <file.md>            Compile a Markdown spec into an execution plan
  code-orchestrator run "<task>" [--step-approval]   Run the coding orchestrator workflow
  code-orchestrator run --plan <file.json>           Execute an approved plan artifact
  code-orchestrator run --spec <file.md>             Compile a spec and execute the approved plan
  code-orchestrator resume <runId>                   Resume a paused or failed orchestrator run
  code-orchestrator status [runId]                   Show status for recent runs or a specific run
  code-orchestrator memory query "<topic>"           Query source-backed project memory
  code-orchestrator memory learn --domain ...        Record a candidate or verified memory lesson
  code-orchestrator memory verify                    Validate memory schemas, references, and freshness
  code-orchestrator context --symbol <name>          Retrieve bounded symbol/edge packet via Garf
  code-orchestrator context --path <f> --start <n> --end <n>  Retrieve bounded source line range
  code-orchestrator skills list [--role <role>]      List available skills across global & repo dirs
  code-orchestrator --version                        Show installed package version
`.trim();

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.command === "help") {
    console.log(USAGE);
    if (parsed.exitCode !== 0) {
      process.exitCode = parsed.exitCode;
    }
    return;
  }

  if (parsed.command === "version") {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as {
      name?: string;
      version?: string;
    };
    console.log(`${pkg.name ?? "coding-orchestrator"} v${pkg.version ?? "0.0.0"}`);
    return;
  }

  if (parsed.command === "setup") {
    const result = await ensureGlobalHome();
    console.log(`Global home ready at ${result.homeDir}`);
    if (result.seededSkills.length > 0) {
      console.log(`Seeded skills: ${result.seededSkills.join(", ")}`);
    }
    return;
  }

  if (parsed.command === "init") {
    const result = await initProject(process.cwd());
    console.log(`Initialized project at ${result.projectRoot}`);
    console.log(
      `Copied ${result.skillsCopied.length} skill(s), ${result.hooksCopied.length} hook(s).`,
    );
    return;
  }

  if (parsed.command === "sync") {
    const result = await syncProject(process.cwd());
    console.log(`Synced project at ${result.projectRoot}`);
    console.log(
      `Updated ${result.skillsUpdated.length} skill(s), ${result.hooksUpdated.length} hook(s).`,
    );
    return;
  }

  if (parsed.command === "memory") {
    const projectRoot = process.cwd();
    if (parsed.action === "query") {
      const result = await queryMemory(projectRoot, {
        topic: parsed.topic,
        maxDomains: parsed.limit,
        maxLessonsPerDomain: parsed.lessonLimit,
      });
      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const formatted = formatMemoryForPrompt(result, Number.POSITIVE_INFINITY);
      console.log(formatted || "NO MATCH");
      return;
    }

    if (parsed.action === "learn") {
      const result = await learnMemory(projectRoot, {
        domain: parsed.domain,
        id: parsed.id,
        summary: parsed.summary,
        sourceFiles: parsed.sourceFiles,
        keywords: parsed.keywords,
        paths: parsed.paths,
        status: parsed.status,
        evidence: parsed.evidence,
        testFilter: parsed.testFilter,
        bugRef: parsed.bugRef,
      });
      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Saved ${result.lesson.status} lesson "${result.lesson.id}" in ${result.domainPath}`,
        );
      }
      return;
    }

    const verifyResult = await verifyMemory(projectRoot);
    if (parsed.json) {
      console.log(JSON.stringify(verifyResult, null, 2));
    } else {
      console.log(
        `Memory verify: domains=${verifyResult.totalDomains}, lessons=${verifyResult.totalLessons}, errors=${verifyResult.errors.length}, missingRefs=${verifyResult.missingReferences.length}, stale=${verifyResult.staleLessons.length}`,
      );
      for (const err of verifyResult.errors) {
        console.error(`  ERROR: ${err}`);
      }
      for (const ref of verifyResult.missingReferences) {
        console.error(`  MISSING REF: ${ref}`);
      }
      for (const stale of verifyResult.staleLessons) {
        console.warn(
          `  STALE: ${stale.domain}/${stale.lessonId} (${stale.files.filter((f) => f.state !== "unchanged").map((f) => `${f.path}:${f.state}`).join(", ")})`,
        );
      }
    }
    process.exitCode = verifyResult.exitCode;
    return;
  }

  if (parsed.command === "context") {
    const projectRoot = process.cwd();
    const packet =
      parsed.mode === "symbol"
        ? await getSymbolContextPacket(projectRoot, {
            symbol: parsed.symbol,
            path: parsed.path,
            maxChars: parsed.maxChars,
            relatedLimit: parsed.relatedLimit,
            autoIndex: parsed.autoIndex,
          })
        : await getRangeContextPacket(projectRoot, {
            path: parsed.path,
            startLine: parsed.startLine,
            endLine: parsed.endLine,
            maxChars: parsed.maxChars,
          });
    console.log(packet.text);
    process.exitCode = packet.exitCode;
    return;
  }

  if (parsed.command === "skills") {
    const config = await loadConfig();
    const skills = await loadSkillIndex(config.repositoryPath, undefined, {
      skillDirs: config.skillDirs,
      includeConductorSkills: true,
      role: parsed.role,
    });
    if (parsed.json) {
      console.log(JSON.stringify(skills, null, 2));
      return;
    }
    if (skills.length === 0) {
      console.log("No matching skills found.");
      return;
    }
    for (const skill of skills) {
      const rolesTag =
        skill.roles && skill.roles.length > 0
          ? ` [${skill.roles.join(", ")}]`
          : skill.audience === "conductor"
            ? " [conductor]"
            : "";
      console.log(`${skill.name}${rolesTag} — ${skill.description}`);
    }
    return;
  }

  if (parsed.command === "status") {
    const { runs } = await getWorkflowStatus(parsed.runId);
    if (parsed.json) {
      console.log(JSON.stringify(runs, null, 2));
      return;
    }
    if (runs.length === 0) {
      console.log("No orchestrator runs found in .code-orchestrator/runs/.");
      return;
    }

    for (const run of runs) {
      console.log(
        `${run.runId} | ${run.status} | step ${run.currentStepIndex}/${run.steps.length} | ${run.branch}`,
      );
      if (parsed.runId) {
        for (const step of run.steps) {
          console.log(
            `  - ${step.stepId}: ${step.status} (attempts=${step.attempts}${step.commitHash ? `, commit=${step.commitHash}` : ""})`,
          );
          if (step.blockerQuestion) {
            console.log(`    Blocker: ${step.blockerQuestion}`);
          }
          if (step.lastError) {
            console.log(`    Error: ${step.lastError}`);
          }
        }
      }
    }
    return;
  }

  if (parsed.command === "plan") {
    if (parsed.headless) {
      const result = await runPlanCommandHeadless({
        goal: parsed.goal,
        specPath: parsed.specPath,
      });
      console.log(
        JSON.stringify(
          {
            planPath: result.planPath,
            planId: result.plan.id,
            status: result.plan.status,
            stepCount: result.plan.steps.length,
          },
          null,
          2,
        ),
      );
      return;
    }

    const io = createTerminalPromptIO();
    try {
      await runPlanCommand({
        goal: parsed.goal,
        specPath: parsed.specPath,
        io,
      });
    } finally {
      io.close?.();
    }
    return;
  }

  if (parsed.command === "resume") {
    let approve = parsed.approve;
    if (!approve) {
      const config = await loadConfig();
      const runState = await loadRunState(config.repositoryPath, parsed.runId);
      const plan = await loadPlanArtifact(runState.planPath);
      const scopeDrifted = Boolean(
        runState.approvedScopeDigest &&
          computePlanScopeDigest(plan) !== runState.approvedScopeDigest,
      );

      if (runState.status === "paused_for_approval" || scopeDrifted) {
        const reason = scopeDrifted
          ? `Plan "${plan.id}" scope changed since approval.`
          : `Run "${parsed.runId}" is paused for approval at step ${runState.currentStepIndex}/${runState.steps.length}.`;
        const io = createTerminalPromptIO();
        try {
          if (!io.isInteractive) {
            throw new Error(
              `${reason} Re-run with --approve in non-interactive environments.`,
            );
          }
          const choice = await io.askChoice(
            `${reason} Continue?`,
            ["approve", "abort"] as const,
            "approve",
          );
          if (choice === "abort") {
            console.log("Resume aborted.");
            process.exitCode = 3;
            return;
          }
          approve = true;
        } finally {
          io.close?.();
        }
      }
    }

    const res = await resumeWorkflow(parsed.runId, {
      note: parsed.note,
      approve,
      cleanStep: parsed.cleanStep,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  if (parsed.specPath) {
    const io = createTerminalPromptIO();
    let planResult;
    try {
      planResult = await runPlanCommand({ specPath: parsed.specPath, io });
    } finally {
      io.close?.();
    }

    if (planResult.action !== "approved" || !planResult.planPath) {
      process.exitCode = planResult.action === "draft" ? 3 : 0;
      return;
    }

    const res = await runApprovedPlanWorkflow(planResult.planPath, {
      stepApprovalMode: parsed.stepApproval,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  if (parsed.planPath) {
    const loaded = await loadPlanArtifact(parsed.planPath);
    if (loaded.status === "draft") {
      const io = createTerminalPromptIO();
      try {
        if (!io.isInteractive) {
          throw new Error(
            `Plan "${parsed.planPath}" is in "draft" status and requires interactive approval before execution.`,
          );
        }
        const choice = await io.askChoice(
          `Plan "${parsed.planPath}" is a draft (${loaded.steps.length} step(s)). Approve and execute?`,
          ["approve", "abort"] as const,
          "approve",
        );
        if (choice === "abort") {
          console.log("Execution aborted.");
          process.exitCode = 3;
          return;
        }
        await approvePlanArtifact(parsed.planPath);
      } finally {
        io.close?.();
      }
    }

    const res = await runApprovedPlanWorkflow(parsed.planPath, {
      stepApprovalMode: parsed.stepApproval,
    });
    printStepExecutionSummary(res);
    process.exitCode = res.exitCode;
    return;
  }

  const result = await runWorkflow(parsed.task ?? "", {
    stepApprovalMode: parsed.stepApproval,
  });

  if (result.runState) {
    const exitCode =
      result.exitCode ?? (result.verification.allPassed ? 0 : 2);
    printStepExecutionSummary({
      runState: result.runState,
      plan: await loadPlanArtifact(result.runState.planPath),
      exitCode,
      lastVerification: result.verification,
      lastReview: result.review,
    });
    process.exitCode = exitCode;
  } else if (
    !result.verification.allPassed ||
    result.review?.decision === "request_changes"
  ) {
    process.exitCode = 2;
  }
}

function printStepExecutionSummary(result: StepExecutionResult): void {
  const worktreeEnabled = result.runState.worktreeEnabled ?? true;

  console.log("\n========== WORKFLOW SUMMARY ==========");
  console.log(`Run ID:   ${result.runState.runId}`);
  console.log(`Status:   ${result.runState.status}`);
  console.log(`Branch:   ${result.runState.branch}`);
  if (worktreeEnabled) {
    console.log(`Worktree: ${result.runState.worktreePath}`);
  } else {
    console.log("Mode:     direct (current branch, uncommitted)");
    console.log(`Directory: ${result.runState.worktreePath}`);
  }
  console.log(
    `Progress: ${result.runState.currentStepIndex}/${result.runState.steps.length} step(s)`,
  );

  if (result.lastReview) {
    console.log("\n========== FINAL REVIEW ==========");
    console.log(JSON.stringify(result.lastReview, null, 2));
  }

  if (result.runState.status === "paused_on_blocker") {
    const pausedStep = result.runState.steps[result.runState.currentStepIndex];
    console.log("\nExecution paused on blocker:");
    if (pausedStep?.blockerQuestion) {
      console.log(`  Question: ${pausedStep.blockerQuestion}`);
    }
    console.log(
      `  Resume:   code-orchestrator resume ${result.runState.runId} --note "<your answer>"`,
    );
  } else if (result.runState.status === "paused_for_approval") {
    console.log("\nExecution paused for step approval:");
    console.log(
      worktreeEnabled
        ? `  Inspect:  git diff HEAD..${result.runState.branch}`
        : "  Inspect:  git diff",
    );
    console.log(
      `  Resume:   code-orchestrator resume ${result.runState.runId} --approve`,
    );
  } else if (result.runState.status === "paused_on_failure") {
    console.log("\nExecution paused on failure:");
    console.log(`  Status:   code-orchestrator status ${result.runState.runId}`);
    console.log(`  Retry:    code-orchestrator resume ${result.runState.runId}`);
    if (worktreeEnabled) {
      console.log(
        `  Reset:    code-orchestrator resume ${result.runState.runId} --clean-step`,
      );
    }
  } else if (result.runState.status === "completed") {
    if (
      result.runState.learnedCandidates &&
      result.runState.learnedCandidates.length > 0
    ) {
      console.log(
        `\nCaptured ${result.runState.learnedCandidates.length} candidate memory lesson(s): ${result.runState.learnedCandidates.map((c) => `${c.domain}/${c.id}`).join(", ")}`,
      );
    }
    if (worktreeEnabled) {
      console.log("\nNext steps (HITL review):");
      console.log(`  git diff HEAD..${result.runState.branch}`);
      console.log(`  git merge --ff-only ${result.runState.branch}`);
      console.log(`  git worktree remove "${result.runState.worktreePath}"`);
    } else {
      console.log("\nNext steps (changes left uncommitted on current branch):");
      console.log("  git status -s");
      console.log("  git diff");
    }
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
