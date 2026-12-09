#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import util from "node:util";

import { parseCliArgs } from "./cli/args.js";
import { deinitProject, type DeinitResult } from "./cli/deinit.js";
import { initProject } from "./cli/init.js";
import { ensureGlobalHome } from "./cli/setup.js";
import { syncProject } from "./cli/sync.js";
import { uninstallGlobal, type UninstallResult } from "./cli/uninstall.js";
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
  runInvestigation,
  runPlanCommand,
  runPlanCommandHeadless,
  runWorkflow,
  type RunInvestigationResult,
} from "./orchestrator.js";
import {
  createTerminalPromptIO,
  formatHeadlessPlanJson,
} from "./planning/interview.js";
import {
  approvePlanArtifact,
  computePlanScopeDigest,
  loadPlanArtifact,
  rejectPlanArtifact,
} from "./planning/plan-store.js";

const USAGE = `
Usage:
  code-orchestrator setup [--force] [--global-hosts] Initialize ~/.code-orchestrator/ home
  code-orchestrator init [--force] [--global-hosts]  Initialize project & install global host skills (Antigravity, Copilot)
  code-orchestrator sync [--force]                   Sync updated skills & hooks from ~/.code-orchestrator/
  code-orchestrator deinit [--dry-run] [--yes] [--force]     Remove code-orchestrator files from current project
  code-orchestrator uninstall [--dry-run] [--yes] [--keep-package] Remove ~/.code-orchestrator/, host skills, and global npm package
  code-orchestrator investigate "<question>" [options] Read-only codebase investigation (--path, --symbol, --json, --save-spec)
  code-orchestrator plan "<goal>" [--headless [--approve]] Interactively clarify and create an execution plan
  code-orchestrator plan --spec <file.md> [--headless [--approve]] Compile a Markdown spec into an execution plan
  code-orchestrator plan approve <file.json> [--json] Approve a draft execution plan
  code-orchestrator plan reject <file.json> [--json]  Reject and delete a draft execution plan
  code-orchestrator run "<task>" [--step-approval]   Run the coding orchestrator workflow
  code-orchestrator run --plan <file.json>           Execute an approved plan artifact
  code-orchestrator run --spec <file.md>             Compile a spec and execute the approved plan
  code-orchestrator resume <runId> [--allow-path <p>] [--approve] Resume a paused or failed orchestrator run
  code-orchestrator status [runId]                   Show status for recent runs or a specific run
  code-orchestrator memory query "<topic>"           Query source-backed project memory
  code-orchestrator memory learn --domain ...        Record a candidate or verified memory lesson
  code-orchestrator memory verify                    Validate memory schemas, references, and freshness
  code-orchestrator context --symbol <name>          Retrieve bounded symbol/edge packet via Garf
  code-orchestrator context --path <f> --start <n> --end <n>  Retrieve bounded source line range
  code-orchestrator skills list [--role <role>]      List available skills across global & repo dirs
  code-orchestrator --version                        Show installed package version
`.trim();

export interface CliDependencies {
  projectRoot?: string;
  ensureGlobalHome?: typeof ensureGlobalHome;
  initProject?: typeof initProject;
  syncProject?: typeof syncProject;
  deinitProject?: typeof deinitProject;
  uninstallGlobal?: typeof uninstallGlobal;
  createPromptIO?: typeof createTerminalPromptIO;
  runPlanCommandHeadless?: typeof runPlanCommandHeadless;
  runInvestigation?: typeof runInvestigation;
  log?: (text: string) => void;
  errorLog?: (text: string) => void;
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  deps: CliDependencies = {},
): Promise<number> {
  const setupHome = deps.ensureGlobalHome ?? ensureGlobalHome;
  const runInit = deps.initProject ?? initProject;
  const runSync = deps.syncProject ?? syncProject;
  const runDeinit = deps.deinitProject ?? deinitProject;
  const runUninstall = deps.uninstallGlobal ?? uninstallGlobal;
  const createPrompt = deps.createPromptIO ?? createTerminalPromptIO;
  const runHeadless = deps.runPlanCommandHeadless ?? runPlanCommandHeadless;
  const investigate = deps.runInvestigation ?? runInvestigation;
  const log = deps.log ?? ((text: string) => console.log(text));
  const errorLog = deps.errorLog ?? ((text: string) => console.error(text));

  const parsed = parseCliArgs(argv);

  if (parsed.command === "help") {
    log(USAGE);
    return parsed.exitCode;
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
    log(`${pkg.name ?? "coding-orchestrator"} v${pkg.version ?? "0.0.0"}`);
    return 0;
  }

  if (parsed.command === "setup") {
    const result = await setupHome({
      force: parsed.force,
      globalHosts: parsed.globalHosts,
    });
    log(`Global home ready at ${result.homeDir}`);
    if (result.seededSkills.length > 0) {
      log(`Seeded skills: ${result.seededSkills.join(", ")}`);
    }
    if (result.syncedHostSkillDirs.length > 0) {
      log(`Synced host skills: ${result.syncedHostSkillDirs.join(", ")}`);
    }
    return 0;
  }

  if (parsed.command === "init") {
    const result = await runInit(process.cwd(), {
      force: parsed.force,
      globalHosts: parsed.globalHosts,
    });
    log(`Initialized project at ${result.projectRoot}`);
    log(
      `Copied ${result.skillsCopied.length} skill(s), ${result.hooksCopied.length} hook(s).`,
    );
    if (result.syncedHostSkillDirs.length > 0) {
      log(`Synced host skills: ${result.syncedHostSkillDirs.join(", ")}`);
    }
    return 0;
  }

  if (parsed.command === "sync") {
    const result = await runSync(process.cwd(), {
      force: parsed.force,
    });
    log(`Synced project at ${result.projectRoot}`);
    log(
      `Updated ${result.skillsUpdated.length} skill(s), ${result.hooksUpdated.length} hook(s).`,
    );
    if (result.skillsSkipped.length > 0) {
      log(
        `Skipped locally modified skill(s): ${result.skillsSkipped.join(", ")}`,
      );
    }
    if (result.syncedHostSkillDirs.length > 0) {
      log(`Synced host skills: ${result.syncedHostSkillDirs.join(", ")}`);
    }
    return 0;
  }

  if (parsed.command === "deinit") {
    const projectRoot = process.cwd();
    const preview = await runDeinit(projectRoot, {
      dryRun: true,
      force: parsed.force,
    });

    if (preview.nothingToRemove) {
      log(
        `Nothing to remove: no code-orchestrator project files found at ${preview.projectRoot}`,
      );
      if (preview.skillsSkipped.length > 0) {
        log(
          `Skipped locally modified skill(s): ${preview.skillsSkipped.join(", ")} (pass --force to remove)`,
        );
      }
      if (preview.skillsPreserved.length > 0) {
        log(
          `Preserved project-only skill(s): ${preview.skillsPreserved.join(", ")}`,
        );
      }
      return 0;
    }

    for (const line of formatDeinitSummary(preview, true)) {
      log(line);
    }

    if (parsed.dryRun) {
      log("Dry run complete. No files were modified.");
      return 0;
    }

    if (!parsed.yes) {
      const confirmed = await confirmDestructiveAction(
        createPrompt,
        "Proceed with removing these project orchestrator files?",
      );
      if (!confirmed) {
        log("Deinit aborted.");
        return 3;
      }
    }

    const result = await runDeinit(projectRoot, {
      dryRun: false,
      force: parsed.force,
    });
    for (const line of formatDeinitSummary(result, false)) {
      log(line);
    }
    return 0;
  }

  if (parsed.command === "uninstall") {
    const preview = await runUninstall({
      dryRun: true,
      keepPackage: parsed.keepPackage,
    });

    if (preview.nothingToRemove) {
      log("Nothing to remove: no global code-orchestrator installation found.");
      return 0;
    }

    for (const line of formatUninstallSummary(preview, true)) {
      log(line);
    }

    if (parsed.dryRun) {
      log("Dry run complete. No files were modified.");
      return 0;
    }

    if (!parsed.yes) {
      const confirmed = await confirmDestructiveAction(
        createPrompt,
        "Proceed with uninstalling code-orchestrator globally?",
      );
      if (!confirmed) {
        log("Uninstall aborted.");
        return 3;
      }
    }

    const result = await runUninstall({
      dryRun: false,
      keepPackage: parsed.keepPackage,
    });
    for (const line of formatUninstallSummary(result, false)) {
      log(line);
    }
    log(
      "Note: Per-project files were left untouched. Run `code-orchestrator deinit` inside repositories if needed.",
    );

    if (result.packageUninstallStatus === "failed") {
      errorLog(
        `Failed to uninstall global npm package "${result.packageName}": ${result.packageUninstallDetail ?? "unknown error"}`,
      );
      errorLog(`Run manually: npm uninstall -g ${result.packageName}`);
      return 1;
    }
    return 0;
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
        log(JSON.stringify(result, null, 2));
        return 0;
      }
      const formatted = formatMemoryForPrompt(result, Number.POSITIVE_INFINITY);
      log(formatted || "NO MATCH");
      return 0;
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
        log(JSON.stringify(result, null, 2));
      } else {
        log(
          `Saved ${result.lesson.status} lesson "${result.lesson.id}" in ${result.domainPath}`,
        );
      }
      return 0;
    }

    const verifyResult = await verifyMemory(projectRoot);
    if (parsed.json) {
      log(JSON.stringify(verifyResult, null, 2));
    } else {
      log(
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
    return verifyResult.exitCode;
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
    log(packet.text);
    return packet.exitCode;
  }

  if (parsed.command === "skills") {
    const config = await loadConfig();
    const skills = await loadSkillIndex(config.repositoryPath, undefined, {
      skillDirs: config.skillDirs,
      includeConductorSkills: true,
      role: parsed.role,
    });
    if (parsed.json) {
      log(JSON.stringify(skills, null, 2));
      return 0;
    }
    if (skills.length === 0) {
      log("No matching skills found.");
      return 0;
    }
    for (const skill of skills) {
      const rolesTag =
        skill.roles && skill.roles.length > 0
          ? ` [${skill.roles.join(", ")}]`
          : skill.audience === "conductor"
            ? " [conductor]"
            : "";
      log(`${skill.name}${rolesTag} — ${skill.description}`);
    }
    return 0;
  }

  if (parsed.command === "status") {
    const { runs } = await getWorkflowStatus(parsed.runId);
    if (parsed.json) {
      log(JSON.stringify(runs, null, 2));
      return 0;
    }
    if (runs.length === 0) {
      log("No orchestrator runs found in .code-orchestrator/runs/.");
      return 0;
    }

    for (const run of runs) {
      log(
        `${run.runId} | ${run.status} | step ${run.currentStepIndex}/${run.steps.length} | ${run.branch}`,
      );
      if (parsed.runId) {
        for (const step of run.steps) {
          log(
            `  - ${step.stepId}: ${step.status} (attempts=${step.attempts}${step.commitHash ? `, commit=${step.commitHash}` : ""})`,
          );
          if (step.blockerQuestion) {
            log(`    Blocker: ${step.blockerQuestion}`);
          }
          if (step.lastError) {
            log(`    Error: ${step.lastError}`);
          }
        }
      }
    }
    return 0;
  }

  if (parsed.command === "investigate") {
    const invokeInvestigate = () =>
      investigate({
        question: parsed.question,
        paths: parsed.paths.length > 0 ? parsed.paths : undefined,
        symbols: parsed.symbols.length > 0 ? parsed.symbols : undefined,
        saveSpecPath: parsed.saveSpecPath,
      });

    const result = parsed.json
      ? await withConsoleStdoutToStderr(invokeInvestigate, errorLog)
      : await invokeInvestigate();
    if (parsed.json) {
      log(
        JSON.stringify(
          {
            ...result.report,
            savedSpecPath: result.savedSpecPath,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    log(formatInvestigationReport(result));
    return 0;
  }

  if (parsed.command === "plan") {
    if (parsed.action === "create") {
      if (parsed.headless) {
        const result = await runHeadless({
          goal: parsed.goal,
          specPath: parsed.specPath,
          autoApprove: parsed.approve,
        });
        log(formatHeadlessPlanJson(result));
        return 0;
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
      return 0;
    }

    const projectRoot = deps.projectRoot ?? process.cwd();
    if (parsed.action === "approve") {
      const resolvedPlanPath = path.resolve(projectRoot, parsed.planPath);
      const approved = await approvePlanArtifact(resolvedPlanPath);
      if (parsed.json) {
        log(
          JSON.stringify(
            {
              action: "approved",
              planPath: resolvedPlanPath,
              planId: approved.id,
              status: approved.status,
              stepCount: approved.steps.length,
              scopeDigest: approved.scopeDigest,
            },
            null,
            2,
          ),
        );
      } else {
        log(
          `Plan approved: ${resolvedPlanPath} (${approved.id}, ${approved.steps.length} step(s))`,
        );
      }
      return 0;
    }

    const rejected = await rejectPlanArtifact(parsed.planPath, {
      projectRoot,
    });
    if (parsed.json) {
      log(
        JSON.stringify(
          {
            action: "rejected",
            planPath: rejected.planPath,
            planId: rejected.plan.id,
            deleted: true,
          },
          null,
          2,
        ),
      );
    } else {
      log(
        `Plan rejected and deleted: ${rejected.planPath} (${rejected.plan.id})`,
      );
    }
    return 0;
  }

  if (parsed.command === "resume") {
    let approve = parsed.approve;
    const hasAllowPaths = Boolean(parsed.allowPaths && parsed.allowPaths.length > 0);
    if (!approve) {
      const config = await loadConfig();
      const runState = await loadRunState(config.repositoryPath, parsed.runId);
      const plan = await loadPlanArtifact(runState.planPath);
      const scopeDrifted = Boolean(
        runState.approvedScopeDigest &&
          computePlanScopeDigest(plan) !== runState.approvedScopeDigest,
      );

      if (runState.status === "paused_for_approval" || scopeDrifted || hasAllowPaths) {
        const reason = scopeDrifted
          ? `Plan "${plan.id}" scope changed since approval.`
          : hasAllowPaths
            ? `Expanding ownedPaths (${parsed.allowPaths!.join(", ")}) alters approved plan "${plan.id}" scope.`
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
            log("Resume aborted.");
            return 3;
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
      allowPaths: parsed.allowPaths,
    });
    printStepExecutionSummary(res);
    return res.exitCode;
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
      return planResult.action === "draft" ? 3 : 0;
    }

    const res = await runApprovedPlanWorkflow(planResult.planPath, {
      stepApprovalMode: parsed.stepApproval,
    });
    printStepExecutionSummary(res);
    return res.exitCode;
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
          log("Execution aborted.");
          return 3;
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
    return res.exitCode;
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
    return exitCode;
  } else if (
    !result.verification.allPassed ||
    result.review?.decision === "request_changes"
  ) {
    return 2;
  }

  return 0;
}

async function withConsoleStdoutToStderr<T>(
  fn: () => Promise<T>,
  writeStderr: (text: string) => void,
): Promise<T> {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  const originalWarn = console.warn;
  const forwardToStderr = (...args: unknown[]) => {
    writeStderr(util.format(...args));
  };
  console.log = forwardToStderr;
  console.info = forwardToStderr;
  console.debug = forwardToStderr;
  console.warn = forwardToStderr;
  try {
    return await fn();
  } finally {
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
    console.warn = originalWarn;
  }
}

async function confirmDestructiveAction(
  createPrompt: typeof createTerminalPromptIO,
  prompt: string,
): Promise<boolean> {
  const io = createPrompt();
  try {
    if (!io.isInteractive) {
      throw new Error(
        "Confirmation required in non-interactive mode. Re-run with --yes (or --dry-run to preview).",
      );
    }
    const choice = await io.askChoice(prompt, ["yes", "no"] as const, "no");
    return choice === "yes";
  } finally {
    io.close?.();
  }
}

function formatDeinitSummary(result: DeinitResult, isPreview: boolean): string[] {
  const lines: string[] = [
    isPreview
      ? `Planned project deinit at ${result.projectRoot}:`
      : `Deinitialized project at ${result.projectRoot}:`,
  ];

  if (result.removedPaths.length > 0) {
    lines.push(
      `  ${isPreview ? "Will remove" : "Removed"}: ${result.removedPaths.join(", ")}`,
    );
  }
  if (result.updatedPaths.length > 0) {
    lines.push(
      `  ${isPreview ? "Will update" : "Updated"}: ${result.updatedPaths.join(", ")}`,
    );
  }
  if (result.skillsRemoved.length > 0) {
    lines.push(
      `  ${isPreview ? "Will remove skill(s)" : "Removed skill(s)"}: ${result.skillsRemoved.join(", ")}`,
    );
  }
  if (result.worktreesRemoved.length > 0) {
    lines.push(
      `  ${isPreview ? "Will clean worktree(s)" : "Cleaned worktree(s)"}: ${result.worktreesRemoved.join(", ")}`,
    );
  }
  if (result.gitignoreEntriesRemoved.length > 0) {
    lines.push(
      `  ${isPreview ? "Will remove .gitignore entries" : "Removed .gitignore entries"}: ${result.gitignoreEntriesRemoved.join(", ")}`,
    );
  }
  if (result.skillsSkipped.length > 0) {
    lines.push(
      `  Skipped locally modified skill(s): ${result.skillsSkipped.join(", ")} (pass --force to remove)`,
    );
  }
  if (result.skillsPreserved.length > 0) {
    lines.push(
      `  Preserved project-only skill(s): ${result.skillsPreserved.join(", ")}`,
    );
  }
  return lines;
}

function formatUninstallSummary(
  result: UninstallResult,
  isPreview: boolean,
): string[] {
  const lines: string[] = [
    isPreview
      ? "Planned global uninstall:"
      : "Global uninstall summary:",
  ];

  if (result.globalHomeRemoved) {
    lines.push(
      `  ${isPreview ? "Will remove" : "Removed"} global home: ${result.homeDir}`,
    );
  }
  if (result.removedHostSkills.length > 0) {
    lines.push(
      `  ${isPreview ? "Will remove" : "Removed"} host skill(s): ${result.removedHostSkills.map((item) => item.skillPath).join(", ")}`,
    );
  }
  if (result.packageUninstallStatus === "planned") {
    lines.push(
      `  Will run: npm uninstall -g ${result.packageName}`,
    );
  } else if (result.packageUninstallStatus === "removed") {
    lines.push(
      `  Uninstalled global npm package: ${result.packageName}`,
    );
  } else if (result.packageUninstallStatus === "skipped") {
    lines.push(
      `  Kept global npm package (--keep-package): ${result.packageName}`,
    );
  }
  return lines;
}

function formatInvestigationReport(result: RunInvestigationResult): string {
  const { report, savedSpecPath } = result;
  const lines: string[] = [
    `Question: ${report.question}`,
    "",
    `Answer: ${report.answer}`,
    `Confidence: ${report.confidence}`,
    "",
    "Evidence:",
    ...report.evidence.map((item) => {
      const location =
        [item.file, item.lines].filter(Boolean).join(":") || "(unknown)";
      const symbol = item.symbol ? ` (${item.symbol})` : "";
      return `  - ${location}${symbol}: ${item.observation}`;
    }),
    "",
    "Execution Trace:",
    ...(report.executionTrace.length > 0
      ? report.executionTrace.map((step) => `  - ${step}`)
      : ["  - (none)"]),
    "",
    "Risks / Blast Radius:",
    ...(report.risksAndBlastRadius.length > 0
      ? report.risksAndBlastRadius.map((risk) => `  - ${risk}`)
      : ["  - (none)"]),
    "",
    "Open Questions:",
    ...(report.openQuestions.length > 0
      ? report.openQuestions.map((item) => `  - ${item}`)
      : ["  - (none)"]),
    "",
    `Recommended Next Step: ${report.recommendedNextStep}`,
  ];

  if (savedSpecPath) {
    lines.push(`Saved Spec: ${savedSpecPath}`);
  }

  return lines.join("\n");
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

async function isDirectExecution(): Promise<boolean> {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    const [resolvedEntry, resolvedModule] = await Promise.all([
      fs.realpath(path.resolve(entry)),
      fs.realpath(modulePath),
    ]);
    return resolvedEntry === resolvedModule;
  } catch {
    return path.resolve(entry) === modulePath;
  }
}

void isDirectExecution().then((direct) => {
  if (!direct) {
    return;
  }
  return runCli(process.argv.slice(2))
    .then((exitCode) => {
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    })
    .catch((error: unknown) => {
      console.error("\nWorkflow failed:");
      if (error instanceof Error) {
        console.error(error.stack || error.message);
      } else {
        console.error(error);
      }
      process.exitCode = 1;
    });
});
