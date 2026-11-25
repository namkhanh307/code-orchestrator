import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  analyzeTestCommandOutput,
  runVerificationCommands,
} from "../../src/repository/verify.js";

test("runVerificationCommands runs commands and stops on first failure", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "orch-verify-"));

  const summary = await runVerificationCommands(cwd, [
    "node -e \"console.log('ok-step')\"",
    "node -e \"console.error('boom-error'); process.exit(2)\"",
    "node -e \"console.log('should-not-run')\"",
  ]);

  assert.equal(summary.allPassed, false);
  assert.equal(summary.results.length, 2);
  assert.equal(summary.results[0]?.passed, true);
  assert.match(summary.results[0]?.stdout ?? "", /ok-step/);
  assert.equal(summary.results[1]?.passed, false);
  assert.equal(summary.results[1]?.exitCode, 2);
  assert.match(summary.results[1]?.stderr ?? "", /boom-error/);
});

test("runVerificationCommands truncates oversized output", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "orch-verify-trunc-"));

  const summary = await runVerificationCommands(
    cwd,
    ["node -e \"console.log('a'.repeat(500))\""],
    { maxOutputChars: 100 },
  );

  assert.equal(summary.allPassed, true);
  assert.ok((summary.results[0]?.stdout.length ?? 0) <= 140);
  assert.match(summary.results[0]?.stdout ?? "", /truncated/);
});

test("analyzeTestCommandOutput rejects zero-executed and skipped tests even on exit 0", () => {
  const zeroTap = analyzeTestCommandOutput(
    "npx tsx --test empty.test.ts",
    "# tests 0\n# pass 0\n# fail 0\n# skipped 0\n",
    "",
  );
  assert.equal(zeroTap.ok, false);
  assert.equal(zeroTap.failureCategory, "zero_tests");

  const skippedVitest = analyzeTestCommandOutput(
    "npm test",
    "Tests  1 skipped | 3 passed (4)",
    "",
  );
  assert.equal(skippedVitest.ok, false);
  assert.equal(skippedVitest.failureCategory, "skipped_tests");

  const allowedSkipped = analyzeTestCommandOutput(
    "npm test",
    "Tests  1 skipped | 3 passed (4)",
    "",
    { allowSkippedTests: true },
  );
  assert.equal(allowedSkipped.ok, true);

  const nonTest = analyzeTestCommandOutput(
    "npm run typecheck",
    "tsc exited cleanly",
    "",
  );
  assert.equal(nonTest.ok, true);
});

test("runVerificationCommands aborts on output capture limit and timeout", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "orch-verify-limits-"));

  try {
    const zeroExec = await runVerificationCommands(cwd, [
      "node -e \"console.log('# tests 0\\n# pass 0\\n# fail 0')\"",
    ]);
    assert.equal(zeroExec.allPassed, false);
    assert.equal(zeroExec.results[0]?.failureCategory, "zero_tests");

    const overflow = await runVerificationCommands(
      cwd,
      ["node -e \"console.log('x'.repeat(5000))\""],
      { maxCaptureBytes: 512 },
    );
    assert.equal(overflow.allPassed, false);
    assert.equal(overflow.results[0]?.failureCategory, "output_limit");

    const timedOut = await runVerificationCommands(
      cwd,
      ["node -e \"setTimeout(() => {}, 5000)\""],
      { timeoutMs: 120 },
    );
    assert.equal(timedOut.allPassed, false);
    assert.equal(timedOut.results[0]?.failureCategory, "timeout");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});
