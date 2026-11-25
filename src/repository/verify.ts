import { spawn, type ChildProcess } from "node:child_process";

export type VerificationFailureCategory =
  | "nonzero_exit"
  | "timeout"
  | "output_limit"
  | "zero_tests"
  | "skipped_tests"
  | "inconclusive";

export interface TestRunStats {
  runner: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface VerificationCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  passed: boolean;
  failureCategory?: VerificationFailureCategory;
  failureReason?: string;
  testStats?: TestRunStats;
}

export interface VerificationSummary {
  allPassed: boolean;
  results: VerificationCommandResult[];
}

export interface VerifyOptions {
  timeoutMs?: number;
  maxOutputChars?: number;
  maxCaptureBytes?: number;
  allowSkippedTests?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface TestAnalysisResult {
  ok: boolean;
  failureCategory?: VerificationFailureCategory;
  failureReason?: string;
  testStats?: TestRunStats;
}

const TEST_COMMAND_PATTERN =
  /\b(npm\s+(run\s+)?test|vitest|jest|mocha|pytest|dotnet\s+test|tsx\s+--test|node\s+--test)\b/i;

export async function runVerificationCommands(
  cwd: string,
  commands: string[],
  options: VerifyOptions = {},
): Promise<VerificationSummary> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputChars = options.maxOutputChars ?? 8_000;
  const maxCaptureBytes = options.maxCaptureBytes ?? 512 * 1024;
  const results: VerificationCommandResult[] = [];

  for (const command of commands) {
    const startedAt = Date.now();
    const execResult = await runShellCommand(
      cwd,
      command,
      timeoutMs,
      maxCaptureBytes,
      options.env,
    );
    const durationMs = Date.now() - startedAt;

    let passed = execResult.exitCode === 0 && !execResult.failureCategory;
    let failureCategory = execResult.failureCategory;
    let failureReason = execResult.failureReason;
    let testStats: TestRunStats | undefined;

    if (!passed && !failureCategory) {
      failureCategory = "nonzero_exit";
      failureReason = `Command "${command}" exited with code ${execResult.exitCode}.`;
    }

    if (passed) {
      const analysis = analyzeTestCommandOutput(
        command,
        execResult.stdout,
        execResult.stderr,
        { allowSkippedTests: options.allowSkippedTests },
      );
      testStats = analysis.testStats;
      if (!analysis.ok) {
        passed = false;
        failureCategory = analysis.failureCategory;
        failureReason = analysis.failureReason;
      }
    }

    results.push({
      command,
      exitCode: execResult.exitCode,
      stdout: truncateOutput(execResult.stdout, maxOutputChars),
      stderr: truncateOutput(execResult.stderr, maxOutputChars),
      durationMs,
      passed,
      failureCategory,
      failureReason,
      testStats,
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

export function analyzeTestCommandOutput(
  command: string,
  stdout: string,
  stderr: string,
  options: { allowSkippedTests?: boolean } = {},
): TestAnalysisResult {
  const combined = `${stdout}\n${stderr}`;
  const isTestCmd = TEST_COMMAND_PATTERN.test(command);
  const parsedStats = parseTestStats(combined);
  const hasZeroTestsMarker =
    /no test files found/i.test(combined) ||
    /no test matches the given testcase filter/i.test(combined) ||
    /0 tests? (?:found|executed|run)/i.test(combined);

  if (!isTestCmd && !parsedStats && !hasZeroTestsMarker) {
    return { ok: true };
  }

  if (hasZeroTestsMarker || (parsedStats && parsedStats.total === 0)) {
    return {
      ok: false,
      failureCategory: "zero_tests",
      failureReason: "Test command exited 0 but executed 0 tests.",
      testStats: parsedStats ?? {
        runner: "unknown",
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
      },
    };
  }

  if (parsedStats && parsedStats.failed > 0) {
    return {
      ok: false,
      failureCategory: "nonzero_exit",
      failureReason: `Test output reported ${parsedStats.failed} failed test(s).`,
      testStats: parsedStats,
    };
  }

  if (
    parsedStats &&
    parsedStats.skipped > 0 &&
    !options.allowSkippedTests
  ) {
    return {
      ok: false,
      failureCategory: "skipped_tests",
      failureReason: `Test command exited 0 but skipped ${parsedStats.skipped} test(s).`,
      testStats: parsedStats,
    };
  }

  if (isTestCmd && !parsedStats) {
    return { ok: true };
  }

  return {
    ok: true,
    testStats: parsedStats,
  };
}

function parseTestStats(output: string): TestRunStats | undefined {
  // 1. Node test runner TAP summary (`# tests N`, `# pass N`, `# fail N`, `# skipped N`)
  const tapTests = matchLastInt(output, /^#\s+tests\s+(\d+)/gm);
  if (tapTests !== undefined) {
    const passed = matchLastInt(output, /^#\s+pass\s+(\d+)/gm) ?? 0;
    const failed = matchLastInt(output, /^#\s+fail\s+(\d+)/gm) ?? 0;
    const skipped =
      (matchLastInt(output, /^#\s+skipped\s+(\d+)/gm) ?? 0) +
      (matchLastInt(output, /^#\s+todo\s+(\d+)/gm) ?? 0);
    return {
      runner: "node-tap",
      total: tapTests,
      passed,
      failed,
      skipped,
    };
  }

  // 2. dotnet test summary (`Total: N, Failed: N, Passed: N, Skipped: N` or multiline)
  const dotnetTotal = matchLastInt(output, /\bTotal:\s*(\d+)/g);
  const dotnetPassed = matchLastInt(output, /\bPassed:\s*(\d+)/g);
  const dotnetFailed = matchLastInt(output, /\bFailed:\s*(\d+)/g);
  const dotnetSkipped = matchLastInt(output, /\bSkipped:\s*(\d+)/g);
  if (dotnetTotal !== undefined && dotnetPassed !== undefined) {
    return {
      runner: "dotnet-test",
      total: dotnetTotal,
      passed: dotnetPassed,
      failed: dotnetFailed ?? 0,
      skipped: dotnetSkipped ?? 0,
    };
  }

  // 3. Vitest / Jest summary line (`Tests  1 failed | 2 passed (3)` or `Tests: 1 skipped, 2 passed, 3 total`)
  const vitestLineMatch = output.match(/^[ \t]*Tests:?\s+([^\r\n]+)$/im);
  if (vitestLineMatch) {
    const line = vitestLineMatch[1]!;
    const passed = matchFirstInt(line, /(\d+)\s+passed/i) ?? 0;
    const failed = matchFirstInt(line, /(\d+)\s+failed/i) ?? 0;
    const skipped =
      (matchFirstInt(line, /(\d+)\s+skipped/i) ?? 0) +
      (matchFirstInt(line, /(\d+)\s+pending/i) ?? 0) +
      (matchFirstInt(line, /(\d+)\s+todo/i) ?? 0);
    const explicitTotal =
      matchFirstInt(line, /\((\d+)\)\s*$/) ??
      matchFirstInt(line, /(\d+)\s+total/i);
    const total = explicitTotal ?? passed + failed + skipped;

    if (
      explicitTotal !== undefined ||
      /passed|failed|skipped|pending|todo/i.test(line)
    ) {
      return {
        runner: "vitest-jest",
        total,
        passed,
        failed,
        skipped,
      };
    }
  }

  return undefined;
}

function matchLastInt(text: string, regex: RegExp): number | undefined {
  let match: RegExpExecArray | null;
  let last: number | undefined;
  while ((match = regex.exec(text)) !== null) {
    if (match[1] !== undefined) {
      last = Number.parseInt(match[1], 10);
    }
  }
  return last;
}

function matchFirstInt(text: string, regex: RegExp): number | undefined {
  const match = text.match(regex);
  if (!match || match[1] === undefined) {
    return undefined;
  }
  return Number.parseInt(match[1], 10);
}

interface ShellCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  failureCategory?: VerificationFailureCategory;
  failureReason?: string;
}

function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  maxCaptureBytes: number,
  env?: NodeJS.ProcessEnv,
): Promise<ShellCommandResult> {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === "win32";
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      detached: !isWindows,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let abortedResult: ShellCommandResult | undefined;

    const finish = (result: ShellCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const abortProcess = (result: ShellCommandResult): void => {
      if (settled || abortedResult) {
        return;
      }
      abortedResult = result;
      clearTimeout(timer);
      void killProcessTree(child).then(() => {
        finish(result);
      });
    };

    const timer = setTimeout(() => {
      abortProcess({
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
        failureCategory: "timeout",
        failureReason: `Command timed out after ${timeoutMs}ms.`,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || abortedResult) {
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxCaptureBytes) {
        abortProcess({
          exitCode: 125,
          stdout,
          stderr: `${stderr}\nProcess stdout exceeded capture limit (${maxCaptureBytes} bytes).`.trim(),
          failureCategory: "output_limit",
          failureReason: `Process stdout exceeded capture limit (${maxCaptureBytes} bytes).`,
        });
        return;
      }
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || abortedResult) {
        return;
      }
      stderrBytes += chunk.length;
      if (stderrBytes > maxCaptureBytes) {
        abortProcess({
          exitCode: 125,
          stdout,
          stderr: `${stderr}\nProcess stderr exceeded capture limit (${maxCaptureBytes} bytes).`.trim(),
          failureCategory: "output_limit",
          failureReason: `Process stderr exceeded capture limit (${maxCaptureBytes} bytes).`,
        });
        return;
      }
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (!settled && !abortedResult) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on("close", (code) => {
      if (abortedResult) {
        return;
      }
      finish({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
  } catch {
    // Ignore stream destruction errors during forced shutdown.
  }

  const waitForChildClose = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    const fallback = setTimeout(resolve, 1_500);
    child.once("close", () => {
      clearTimeout(fallback);
      resolve();
    });
  });

  if (process.platform === "win32") {
    if (pid !== undefined) {
      return new Promise<void>((resolve) => {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          const safety = setTimeout(() => resolve(), 2_000);
          killer.once("close", () => {
            clearTimeout(safety);
            void waitForChildClose.then(resolve);
          });
          killer.once("error", () => {
            clearTimeout(safety);
            try {
              child.kill();
            } catch {
              // Ignore already-exited process.
            }
            void waitForChildClose.then(resolve);
          });
        } catch {
          try {
            child.kill();
          } catch {
            // Ignore already-exited process.
          }
          void waitForChildClose.then(resolve);
        }
      });
    }
    try {
      child.kill();
    } catch {
      // Ignore already-exited process.
    }
    return waitForChildClose;
  }

  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
      return waitForChildClose;
    } catch {
      // Fallback to direct kill below.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore already-exited process.
  }
  return waitForChildClose;
}

function truncateOutput(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`;
}
