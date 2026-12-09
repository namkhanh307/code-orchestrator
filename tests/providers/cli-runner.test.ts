import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defaultCliRunner } from "../../src/providers/cli-runner.js";

describe("defaultCliRunner", () => {
  it("streams large stdin (>40KB) without ENAMETOOLONG", async () => {
    const payload = "a".repeat(50_000);
    const result = await defaultCliRunner(
      process.execPath,
      [
        "-e",
        "let s=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => s += c); process.stdin.on('end', () => process.stdout.write(String(s.length)));",
      ],
      { stdin: payload },
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "50000");
  });

  it("ignores EPIPE on stdin when child exits early", async () => {
    const payload = "b".repeat(250_000);
    const result = await defaultCliRunner(
      process.execPath,
      ["-e", "process.exit(2)"],
      { stdin: payload },
    );

    assert.equal(result.exitCode, 2);
  });
});
