import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkerSessionsConfig } from "../config.js";
import { defaultCliRunner, type CliRunner } from "./cli-runner.js";
import type { WorkerSessionMeta } from "./provider.js";

export interface ResolveWorkerCwdOptions {
  requestedCwd?: string;
  repoRoot?: string;
  meta?: WorkerSessionMeta;
  workerSessions?: Partial<WorkerSessionsConfig>;
}

export interface EphemeralSupportOptions {
  checkEphemeralFlag?: boolean;
  command?: string;
  timeoutMs?: number;
}

export interface CleanupAgySessionOptions {
  runner?: CliRunner;
  timeoutMs?: number;
  verbose?: boolean;
  env?: NodeJS.ProcessEnv;
  command?: string;
}

export interface CleanupCopilotSessionOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  verbose?: boolean;
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const AGY_ID_KEYS = [
  "conversationId",
  "conversation_id",
  "sessionId",
  "session_id",
] as const;
const COPILOT_ID_KEYS = [
  "sessionId",
  "session_id",
  "conversationId",
  "conversation_id",
] as const;

let ephemeralSupportCache = new WeakMap<CliRunner, Promise<boolean>>();

export function shouldKeepWorkerSessions(
  config?: Partial<WorkerSessionsConfig>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS === "1") {
    return true;
  }
  return Boolean(config?.keepWorkerSessions ?? false);
}

export function formatWorkerPrompt(
  userPrompt: string,
  meta?: WorkerSessionMeta,
): string {
  if (!meta) {
    return userPrompt;
  }

  return `[WORKER:${meta.role} | ${meta.runId ?? "adhoc"} | ${meta.stepId ?? "none"}]\n\n${userPrompt}`;
}

export async function resolveWorkerCwd(
  options: ResolveWorkerCwdOptions,
): Promise<string | undefined> {
  const isolateWorkerCwd = options.workerSessions?.isolateWorkerCwd ?? true;
  if (!isolateWorkerCwd || !options.meta?.isolateCwd || !options.repoRoot) {
    return options.requestedCwd;
  }

  const resolvedRepoRoot = path.resolve(options.repoRoot);
  if (
    options.requestedCwd !== undefined &&
    path.resolve(options.requestedCwd) !== resolvedRepoRoot
  ) {
    return options.requestedCwd;
  }

  const workerCwd = path.join(
    resolvedRepoRoot,
    ".code-orchestrator",
    "worker-cwd",
  );
  await fs.mkdir(workerCwd, { recursive: true });
  return workerCwd;
}

export function extractAgyConversationId(
  stdout: string,
): string | undefined {
  return extractIdFromOutput(stdout, AGY_ID_KEYS);
}

export function extractCopilotSessionId(stdout: string): string | undefined {
  return extractIdFromOutput(stdout, COPILOT_ID_KEYS);
}

export async function supportsAgyEphemeralFlag(
  runner: CliRunner = defaultCliRunner,
  options: EphemeralSupportOptions = {},
): Promise<boolean> {
  if (runner !== defaultCliRunner && !options.checkEphemeralFlag) {
    return false;
  }

  const cached = ephemeralSupportCache.get(runner);
  if (cached) {
    return cached;
  }

  const probePromise = probeAgyEphemeralSupport(runner, options);
  ephemeralSupportCache.set(runner, probePromise);
  return probePromise;
}

export function resetAgyEphemeralSupportCache(): void {
  ephemeralSupportCache = new WeakMap<CliRunner, Promise<boolean>>();
}

export async function cleanupAgySession(
  conversationId: string | undefined,
  options: CleanupAgySessionOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  if (!isSafeAgyToken(conversationId)) {
    logCleanupWarning(
      "Skipping agy session cleanup: invalid or unsafe conversation ID.",
      options.verbose,
      env,
    );
    return false;
  }

  const runner = options.runner ?? defaultCliRunner;
  const command = options.command ?? "agy";
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;

  try {
    const result = await runner(
      command,
      ["conversations", "clean", "--yes", conversationId],
      { timeoutMs, env },
    );
    if (result.exitCode !== 0) {
      logCleanupWarning(
        `agy conversations clean exited with code ${result.exitCode}: ${result.stderr.trim()}`,
        options.verbose,
        env,
      );
      return false;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logCleanupWarning(
      `agy session cleanup failed: ${message}`,
      options.verbose,
      env,
    );
    return false;
  }
}

export async function cleanupCopilotSession(
  sessionId: string | undefined,
  options: CleanupCopilotSessionOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  if (!isSafeSessionSegment(sessionId)) {
    logCleanupWarning(
      "Skipping copilot session cleanup: invalid or unsafe session ID.",
      options.verbose,
      env,
    );
    return false;
  }

  const sessionStateRoot = resolveCopilotSessionStateRoot(options, env);
  const targetPath = path.resolve(sessionStateRoot, sessionId);
  const relative = path.relative(sessionStateRoot, targetPath);

  if (
    !relative ||
    relative === "." ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    logCleanupWarning(
      "Skipping copilot session cleanup: resolved target escapes session-state root.",
      options.verbose,
      env,
    );
    return false;
  }

  try {
    await fs.rm(targetPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logCleanupWarning(
      `copilot session cleanup failed: ${message}`,
      options.verbose,
      env,
    );
    return false;
  }
}

function resolveCopilotSessionStateRoot(
  options: CleanupCopilotSessionOptions,
  env: NodeJS.ProcessEnv,
): string {
  if (options.configDir) {
    return path.join(path.resolve(options.configDir), "session-state");
  }
  if (env.XDG_CONFIG_HOME) {
    return path.join(
      path.resolve(env.XDG_CONFIG_HOME),
      "copilot",
      "session-state",
    );
  }
  return path.join(
    path.resolve(options.homeDir ?? os.homedir()),
    ".copilot",
    "session-state",
  );
}

function isSafeAgyToken(value: string | undefined): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (/\s/.test(value) || value.includes("\0")) {
    return false;
  }
  if (value.includes("/") || value.includes("\\")) {
    return false;
  }
  if (value.startsWith("-")) {
    return false;
  }
  return true;
}

function isSafeSessionSegment(value: string | undefined): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    value.includes("\0") ||
    /\s/.test(value)
  ) {
    return false;
  }
  return true;
}

function isVerboseLoggingEnabled(
  verbose: boolean | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (verbose) {
    return true;
  }
  if (env.CODE_ORCHESTRATOR_VERBOSE === "1") {
    return true;
  }
  if (env.DEBUG && env.DEBUG !== "0" && env.DEBUG !== "false") {
    return true;
  }
  return false;
}

function logCleanupWarning(
  message: string,
  verbose: boolean | undefined,
  env: NodeJS.ProcessEnv,
): void {
  if (isVerboseLoggingEnabled(verbose, env)) {
    process.stderr.write(`[session-cleanup] ${message}\n`);
  }
}

async function probeAgyEphemeralSupport(
  runner: CliRunner,
  options: EphemeralSupportOptions,
): Promise<boolean> {
  const command = options.command ?? "agy";
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  try {
    const result = await runner(command, ["--help"], { timeoutMs });
    if (result.exitCode !== 0) {
      return false;
    }
    const combined = `${result.stdout}\n${result.stderr}`;
    return /--ephemeral\b/.test(combined);
  } catch {
    return false;
  }
}

function extractIdFromOutput(
  stdout: string,
  keys: readonly string[],
): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const found = findIdInValue(parsed, keys, 0);
    if (found) {
      return found;
    }
  } catch {
    // Fall through to line-by-line NDJSON parsing.
  }

  for (const line of trimmed.split(/\r?\n/)) {
    const lineTrimmed = line.trim();
    if (!lineTrimmed.startsWith("{") && !lineTrimmed.startsWith("[")) {
      continue;
    }
    try {
      const parsedLine: unknown = JSON.parse(lineTrimmed);
      const found = findIdInValue(parsedLine, keys, 0);
      if (found) {
        return found;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  return undefined;
}

function findIdInValue(
  value: unknown,
  keys: readonly string[],
  depth: number,
): string | undefined {
  if (depth > 10 || value === null || typeof value !== "object") {
    return undefined;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findIdInValue(item, keys, depth + 1);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  for (const nested of Object.values(record)) {
    const found = findIdInValue(nested, keys, depth + 1);
    if (found) {
      return found;
    }
  }

  return undefined;
}
