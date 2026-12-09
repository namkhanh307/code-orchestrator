import { spawn } from "node:child_process";

export const RECURSION_DEPTH_ENV = "CODE_ORCHESTRATOR_DEPTH";

export function buildWorkerSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const rawDepth = baseEnv[RECURSION_DEPTH_ENV];
  const parsed = rawDepth ? Number.parseInt(rawDepth, 10) : 0;
  const depth = Number.isNaN(parsed) ? 0 : parsed;
  return {
    ...baseEnv,
    [RECURSION_DEPTH_ENV]: String(depth + 1),
  };
}

export interface CliExecOptions {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
}

export interface CliExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const MODEL_ERROR_PATTERN =
  /\bmodel\b[\s\S]{0,80}\b(?:not available|unavailable|not found|invalid|unknown|unsupported|not supported)\b/i;

/**
 * Appends a configuration location hint when a provider error indicates an
 * invalid or unavailable model name.
 */
export function appendModelConfigHint(
  message: string,
  detail: string,
  role?: string,
): string {
  if (!MODEL_ERROR_PATTERN.test(detail)) {
    return message;
  }
  const roleKey = role ? `roles.${role}.model` : "roles.<role>.model";
  return `${message}\nHint: Update ${roleKey} in ~/.code-orchestrator/config.json (global) or .code-orchestrator/workflow.json (project override).`;
}

/**
 * Formats a non-zero provider CLI exit error and attaches model configuration
 * guidance when the error indicates an unavailable model.
 */
export function formatProviderCliExitError(
  provider: "agy" | "copilot",
  execResult: Pick<CliExecResult, "exitCode" | "stdout" | "stderr">,
  schemaName: string,
  role?: string,
): string {
  const detail = execResult.stderr || execResult.stdout;
  const base = `${provider} exited with code ${execResult.exitCode} for ${schemaName}: ${detail}`;
  return appendModelConfigHint(base, detail, role);
}

export type CliRunner = (
  command: string,
  args: string[],
  options?: CliExecOptions,
) => Promise<CliExecResult>;

export const defaultCliRunner: CliRunner = (command, args, options = {}) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: options.shell ?? false,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeoutMs = options.timeoutMs ?? 300_000;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode: code ?? 1,
          stdout,
          stderr,
        });
      }
    });

    child.stdin.on("error", () => {
      // Ignore broken-pipe / EOF errors when child exits early or fails to spawn;
      // child "error" or "close" handlers settle the promise.
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
};
