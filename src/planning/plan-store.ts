import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  pathExists,
  withFileLock,
  writeFileAtomic,
} from "../cli/fs-helpers.js";
import { getProjectPlansDir } from "../cli/paths.js";
import {
  isSensitivePath,
  normalizeRepoRelativePath,
} from "../repository/changes.js";
import {
  PlanArtifactSchema,
  type PlanArtifact,
  type PlanDecision,
  type PlanStep,
  type TaskPlan,
} from "../schemas/plan.js";

export interface CreatePlanArtifactInput {
  taskPlan: TaskPlan;
  sourceTask: string;
  sourceSpecPath?: string;
  decisions?: PlanDecision[];
  status?: "draft" | "approved";
  id?: string;
  now?: Date;
}

export function validateStepOwnedPaths(steps: PlanStep[]): void {
  for (const step of steps) {
    for (const rawOwned of step.ownedPaths ?? []) {
      if (rawOwned.includes("\0")) {
        throw new Error(
          `Step "${step.id}" has ownedPath containing null byte: "${rawOwned}".`,
        );
      }
      if (/[*?[\]]/.test(rawOwned)) {
        throw new Error(
          `Step "${step.id}" ownedPaths must be literal repository-relative file or directory paths, not globs: "${rawOwned}" (for a directory, omit wildcards like "/*" or "/**").`,
        );
      }
      if (path.isAbsolute(rawOwned) || rawOwned.includes(":")) {
        throw new Error(
          `Step "${step.id}" ownedPath must be repository-relative: "${rawOwned}".`,
        );
      }

      const normalized = normalizeRepoRelativePath(rawOwned);
      if (
        !normalized ||
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.includes("/../")
      ) {
        throw new Error(
          `Step "${step.id}" ownedPath escapes repository root: "${rawOwned}".`,
        );
      }

      if (normalized === ".git" || normalized.startsWith(".git/")) {
        throw new Error(
          `Step "${step.id}" ownedPath cannot target .git: "${rawOwned}".`,
        );
      }

      if (isSensitivePath(normalized)) {
        throw new Error(
          `Step "${step.id}" ownedPath cannot target sensitive file: "${rawOwned}".`,
        );
      }
    }
  }
}

export function computePlanScopeDigest(
  plan: Pick<
    PlanArtifact,
    "objective" | "selectedSkills" | "reviewSkills" | "validationCommands" | "steps"
  >,
): string {
  const canonicalPayload = {
    objective: plan.objective,
    selectedSkills: [...plan.selectedSkills],
    reviewSkills: plan.reviewSkills ? [...plan.reviewSkills] : [],
    validationCommands: [...plan.validationCommands],
    steps: plan.steps.map((step) => ({
      id: step.id,
      description: step.description,
      expectedFiles: [...step.expectedFiles],
      ownedPaths: step.ownedPaths
        ? step.ownedPaths.map((item) => normalizeRepoRelativePath(item))
        : [],
      contextFiles: step.contextFiles
        ? step.contextFiles.map((item) => normalizeRepoRelativePath(item))
        : [],
      outOfScope: step.outOfScope ? [...step.outOfScope] : [],
      skills: step.skills ? [...step.skills] : [],
      reviewSkills: step.reviewSkills ? [...step.reviewSkills] : [],
      acceptanceCriteria: [...step.acceptanceCriteria],
      dependencies: [...step.dependencies],
      requiresApproval: step.requiresApproval ?? false,
      verifyCommands: step.verifyCommands ?? null,
    })),
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex")
    .toUpperCase();
}

export function generatePlanId(label: string, now = new Date()): string {
  const datePart = now.toISOString().slice(0, 10);
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/g, "") || "plan";
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `${datePart}-${slug}-${rand}`;
}

export function getPlanArtifactPath(projectRoot: string, planId: string): string {
  return path.join(getProjectPlansDir(projectRoot), `${planId}.json`);
}

export function createPlanArtifact(input: CreatePlanArtifactInput): PlanArtifact {
  validateStepOwnedPaths(input.taskPlan.steps);
  const timestamp = (input.now ?? new Date()).toISOString();
  const scopeDigest = computePlanScopeDigest(input.taskPlan);
  return PlanArtifactSchema.parse({
    schemaVersion: 1,
    id: input.id ?? generatePlanId(input.sourceTask, input.now),
    status: input.status ?? "draft",
    sourceTask: input.sourceTask,
    sourceSpecPath: input.sourceSpecPath,
    decisions: input.decisions ?? [],
    ...input.taskPlan,
    scopeDigest,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export function orderPlanSteps(steps: PlanStep[]): PlanStep[] {
  const stepById = new Map<string, PlanStep>();
  const originalIndex = new Map<string, number>();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    if (stepById.has(step.id)) {
      throw new Error(`Duplicate plan step ID: ${step.id}`);
    }
    stepById.set(step.id, step);
    originalIndex.set(step.id, index);
    inDegree.set(step.id, 0);
    dependents.set(step.id, []);
  }

  for (const step of steps) {
    const uniqueDeps = new Set(step.dependencies);
    for (const depId of uniqueDeps) {
      if (!stepById.has(depId)) {
        throw new Error(
          `Step "${step.id}" depends on unknown step "${depId}".`,
        );
      }
      dependents.get(depId)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  const ready: string[] = [];
  for (const step of steps) {
    if ((inDegree.get(step.id) ?? 0) === 0) {
      ready.push(step.id);
    }
  }

  const ordered: PlanStep[] = [];
  while (ready.length > 0) {
    ready.sort(
      (a, b) => (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0),
    );
    const currentId = ready.shift()!;
    ordered.push(stepById.get(currentId)!);

    for (const dependentId of dependents.get(currentId) ?? []) {
      const nextDegree = (inDegree.get(dependentId) ?? 0) - 1;
      inDegree.set(dependentId, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependentId);
      }
    }
  }

  if (ordered.length !== steps.length) {
    const orderedIds = new Set(ordered.map((step) => step.id));
    const remainingIds = steps
      .filter((step) => !orderedIds.has(step.id))
      .map((step) => step.id);
    throw new Error(
      `Dependency cycle detected involving steps: ${remainingIds.join(", ")}`,
    );
  }

  return ordered;
}

export async function savePlanArtifact(
  projectRoot: string,
  plan: PlanArtifact,
): Promise<string> {
  validateStepOwnedPaths(plan.steps);
  const plansDir = getProjectPlansDir(projectRoot);
  const filePath = getPlanArtifactPath(projectRoot, plan.id);
  const lockPath = path.join(plansDir, ".write.lock");

  await withFileLock(lockPath, async () => {
    const validated = PlanArtifactSchema.parse({
      ...plan,
      scopeDigest: computePlanScopeDigest(plan),
      updatedAt: new Date().toISOString(),
    });
    await writeFileAtomic(
      filePath,
      JSON.stringify(validated, null, 2) + "\n",
    );
  });

  return filePath;
}

export async function loadPlanArtifact(
  planFilePath: string,
): Promise<PlanArtifact> {
  const resolvedPath = path.resolve(planFilePath);
  const raw = await fs.readFile(resolvedPath, "utf8");
  return PlanArtifactSchema.parse(JSON.parse(raw));
}

export async function approvePlanArtifact(
  planFilePath: string,
): Promise<PlanArtifact> {
  const resolvedPath = path.resolve(planFilePath);
  const lockPath = path.join(path.dirname(resolvedPath), ".write.lock");

  return withFileLock(lockPath, async () => {
    const plan = await loadPlanArtifact(resolvedPath);
    validateStepOwnedPaths(plan.steps);
    const approved = PlanArtifactSchema.parse({
      ...plan,
      status: "approved",
      scopeDigest: computePlanScopeDigest(plan),
      updatedAt: new Date().toISOString(),
    });
    await writeFileAtomic(
      resolvedPath,
      JSON.stringify(approved, null, 2) + "\n",
    );
    return approved;
  });
}

export async function rejectPlanArtifact(
  planFilePath: string,
  options: { projectRoot?: string } = {},
): Promise<{ planPath: string; plan: PlanArtifact }> {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const plansDir = path.resolve(getProjectPlansDir(projectRoot));
  const resolvedPath = path.resolve(projectRoot, planFilePath);

  const rel = path.relative(plansDir, resolvedPath);
  if (
    !rel ||
    rel === "." ||
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    !resolvedPath.toLowerCase().endsWith(".json")
  ) {
    throw new Error(
      `Refusing to reject plan outside "${plansDir}" or non-.json file: "${planFilePath}".`,
    );
  }

  const stat = await fs.lstat(resolvedPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Plan path must be a regular file (not a symlink or directory): "${planFilePath}".`,
    );
  }

  const lockPath = path.join(plansDir, ".write.lock");
  return withFileLock(lockPath, async () => {
    const plan = await loadPlanArtifact(resolvedPath);
    await fs.rm(resolvedPath, { force: true });
    return { planPath: resolvedPath, plan };
  });
}

export async function listPlanArtifacts(
  projectRoot: string,
): Promise<Array<{ path: string; plan: PlanArtifact }>> {
  const plansDir = getProjectPlansDir(projectRoot);
  if (!(await pathExists(plansDir))) {
    return [];
  }

  const entries = await fs.readdir(plansDir, { withFileTypes: true });
  const results: Array<{ path: string; plan: PlanArtifact }> = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(plansDir, entry.name);
    const plan = await loadPlanArtifact(filePath);
    results.push({ path: filePath, plan });
  }

  results.sort((a, b) => b.plan.updatedAt.localeCompare(a.plan.updatedAt));
  return results;
}
