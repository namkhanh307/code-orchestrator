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
