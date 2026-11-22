import { spawn } from "node:child_process";

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  passed: boolean;
}

export interface VerificationSummary {
  allPassed: boolean;
  results: VerificationCommandResult[];
}

export interface VerifyOptions {
  timeoutMs?: number;
  maxOutputChars?: number;
  env?: NodeJS.ProcessEnv;
}

export async function runVerificationCommands(
  cwd: string,
  commands: string[],
  options: VerifyOptions = {},
): Promise<VerificationSummary> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputChars = options.maxOutputChars ?? 8_000;
  const results: VerificationCommandResult[] = [];

  for (const command of commands) {
    const startedAt = Date.now();
    const execResult = await runShellCommand(
      cwd,
      command,
      timeoutMs,
      options.env,
    );
    const durationMs = Date.now() - startedAt;
    const passed = execResult.exitCode === 0;

    results.push({
      command,
      exitCode: execResult.exitCode,
      stdout: truncateOutput(execResult.stdout, maxOutputChars),
      stderr: truncateOutput(execResult.stderr, maxOutputChars),
      durationMs,
      passed,
    });

    if (!passed) {
      return {
        allPassed: false,
        results,
      };
    }
  }

  return {
    allPassed: true,
    results,
  };
}

function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({
          exitCode: 124,
          stdout,
          stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
        });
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
  });
}

function truncateOutput(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`;
}
