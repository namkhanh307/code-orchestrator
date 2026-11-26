import fs from "node:fs/promises";
import path from "node:path";

import {
  pathExists,
  withFileLock,
  writeFileAtomic,
} from "../cli/fs-helpers.js";
import { getProjectRunsDir } from "../cli/paths.js";
import type { PlanStep } from "../schemas/plan.js";
import {
  RunStateSchema,
  type RunState,
  type StepRunRecord,
} from "../schemas/run-state.js";

export interface CreateRunStateInput {
  runId: string;
  planId: string;
  planPath: string;
  branch: string;
  worktreePath: string;
  baseCommit: string;
  orderedSteps: PlanStep[];
  stepApprovalMode: boolean;
  worktreeEnabled?: boolean;
  approvedScopeDigest?: string;
  now?: Date;
}

export interface SaveRunStateOptions {
  expectedVersion?: number;
}

export function getRunStatePath(projectRoot: string, runId: string): string {
  return path.join(getProjectRunsDir(projectRoot), `${runId}.json`);
}

export function createInitialRunState(input: CreateRunStateInput): RunState {
  const timestamp = (input.now ?? new Date()).toISOString();
  return RunStateSchema.parse({
    schemaVersion: 1,
    runId: input.runId,
    planId: input.planId,
    planPath: input.planPath,
    branch: input.branch,
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    status: "running",
    stepApprovalMode: input.stepApprovalMode,
    worktreeEnabled: input.worktreeEnabled ?? true,
    currentStepIndex: 0,
    steps: input.orderedSteps.map((step) => ({
      stepId: step.id,
      status: "pending",
      attempts: 0,
      humanNotes: [],
    })),
    approvedScopeDigest: input.approvedScopeDigest,
    version: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export async function saveRunState(
  projectRoot: string,
  state: RunState,
  options: SaveRunStateOptions = {},
): Promise<string> {
  const runsDir = getProjectRunsDir(projectRoot);
  const filePath = getRunStatePath(projectRoot, state.runId);
  const lockPath = path.join(runsDir, ".write.lock");

  await withFileLock(lockPath, async () => {
    let baseVersion = state.version ?? 0;

    if (options.expectedVersion !== undefined) {
      if (await pathExists(filePath)) {
        const existingRaw = await fs.readFile(filePath, "utf8");
        const existing = RunStateSchema.parse(JSON.parse(existingRaw));
        const existingVersion = existing.version ?? 0;
        if (existingVersion !== options.expectedVersion) {
          throw new Error(
            `Run state version conflict for "${state.runId}": expected ${options.expectedVersion}, found ${existingVersion}.`,
          );
        }
        baseVersion = existingVersion;
      } else if (options.expectedVersion !== 0) {
        throw new Error(
          `Run state version conflict for "${state.runId}": expected ${options.expectedVersion}, found none.`,
        );
      }
    }

    const nextVersion = baseVersion + 1;
    const validated = RunStateSchema.parse({
      ...state,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
    });

    await writeFileAtomic(
      filePath,
      JSON.stringify(validated, null, 2) + "\n",
    );

    state.version = validated.version;
    state.updatedAt = validated.updatedAt;
  });

  return filePath;
}

export async function loadRunState(
  projectRoot: string,
  runId: string,
): Promise<RunState> {
  const filePath = getRunStatePath(projectRoot, runId);
  if (!(await pathExists(filePath))) {
    throw new Error(
      `Run state not found for run ID "${runId}" (${filePath}).`,
    );
  }

  const raw = await fs.readFile(filePath, "utf8");
  return RunStateSchema.parse(JSON.parse(raw));
}

export async function listRunStates(projectRoot: string): Promise<RunState[]> {
  const runsDir = getProjectRunsDir(projectRoot);
  if (!(await pathExists(runsDir))) {
    return [];
  }

  const entries = await fs.readdir(runsDir, { withFileTypes: true });
  const states: RunState[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(runsDir, entry.name);
    const raw = await fs.readFile(filePath, "utf8");
    states.push(RunStateSchema.parse(JSON.parse(raw)));
  }

  states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return states;
}

export function syncRunStateSteps(
  state: RunState,
  orderedSteps: PlanStep[],
): RunState {
  const existingByStepId = new Map<string, StepRunRecord>(
    state.steps.map((record) => [record.stepId, record]),
  );

  const nextSteps: StepRunRecord[] = orderedSteps.map((step) => {
    const existing = existingByStepId.get(step.id);
    if (existing) {
      return existing;
    }
    return {
      stepId: step.id,
      status: "pending",
      attempts: 0,
      humanNotes: [],
    };
  });

  const firstIncompleteIndex = nextSteps.findIndex(
    (record) => record.status !== "completed",
  );
  const currentStepIndex =
    firstIncompleteIndex === -1 ? orderedSteps.length : firstIncompleteIndex;

  return {
    ...state,
    steps: nextSteps,
    currentStepIndex,
  };
}
