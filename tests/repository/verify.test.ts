import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runVerificationCommands } from "../../src/repository/verify.js";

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
