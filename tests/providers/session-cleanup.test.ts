import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { CliRunner } from "../../src/providers/cli-runner.js";
import {
  cleanupAgySession,
  cleanupCopilotSession,
  extractAgyConversationId,
  extractCopilotSessionId,
  formatWorkerPrompt,
  resetAgyEphemeralSupportCache,
  resolveWorkerCwd,
  shouldKeepWorkerSessions,
  supportsAgyEphemeralFlag,
} from "../../src/providers/session-cleanup.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("session-cleanup", () => {
  afterEach(() => {
    resetAgyEphemeralSupportCache();
  });

  describe("shouldKeepWorkerSessions", () => {
    it("defaults to false and respects config and env override", () => {
      assert.equal(shouldKeepWorkerSessions(undefined, {}), false);
      assert.equal(
        shouldKeepWorkerSessions({ keepWorkerSessions: true }, {}),
        true,
      );
      assert.equal(
        shouldKeepWorkerSessions(
          { keepWorkerSessions: false },
          { CODE_ORCHESTRATOR_KEEP_WORKER_SESSIONS: "1" },
        ),
        true,
      );
    });
  });

  describe("formatWorkerPrompt", () => {
    it("returns prompt unchanged when meta is omitted", () => {
      assert.equal(formatWorkerPrompt("Implement feature"), "Implement feature");
    });

    it("prefixes prompt with role, runId, and stepId", () => {
      const formatted = formatWorkerPrompt("Implement feature", {
        role: "implementer",
        runId: "run-42",
        stepId: "step-1",
      });
      assert.equal(
        formatted,
        "[WORKER:implementer | run-42 | step-1]\n\nImplement feature",
      );

      const withDefaults = formatWorkerPrompt("Plan feature", {
        role: "planner",
      });
      assert.equal(
        withDefaults,
        "[WORKER:planner | adhoc | none]\n\nPlan feature",
      );
    });
  });

  describe("resolveWorkerCwd", () => {
    it("routes to .code-orchestrator/worker-cwd when isolateCwd is true and requestedCwd matches repoRoot", async () => {
      const repoRoot = await makeTempDir("worker-cwd-repo-");
      try {
        const resolved = await resolveWorkerCwd({
          repoRoot,
          requestedCwd: repoRoot,
          meta: { role: "planner", isolateCwd: true },
          workerSessions: { isolateWorkerCwd: true },
        });
        const expected = path.join(
          repoRoot,
          ".code-orchestrator",
          "worker-cwd",
        );
        assert.equal(resolved, expected);
        const stat = await fs.stat(expected);
        assert.equal(stat.isDirectory(), true);
      } finally {
        await fs.rm(repoRoot, { recursive: true, force: true });
      }
    });

    it("preserves isolated worktree cwd instead of overriding", async () => {
      const repoRoot = await makeTempDir("worker-cwd-wt-");
      const worktreeCwd = path.join(repoRoot, ".worktrees", "run-1");
      try {
        const resolved = await resolveWorkerCwd({
          repoRoot,
          requestedCwd: worktreeCwd,
          meta: { role: "implementer", isolateCwd: true },
          workerSessions: { isolateWorkerCwd: true },
        });
        assert.equal(resolved, worktreeCwd);
      } finally {
        await fs.rm(repoRoot, { recursive: true, force: true });
      }
    });

    it("preserves requestedCwd when isolateWorkerCwd is false or meta.isolateCwd is false", async () => {
      const repoRoot = await makeTempDir("worker-cwd-disabled-");
      try {
        assert.equal(
          await resolveWorkerCwd({
            repoRoot,
            requestedCwd: repoRoot,
            meta: { role: "planner", isolateCwd: true },
            workerSessions: { isolateWorkerCwd: false },
          }),
          repoRoot,
        );
        assert.equal(
          await resolveWorkerCwd({
            repoRoot,
            requestedCwd: repoRoot,
            meta: { role: "planner", isolateCwd: false },
            workerSessions: { isolateWorkerCwd: true },
          }),
          repoRoot,
        );
      } finally {
        await fs.rm(repoRoot, { recursive: true, force: true });
      }
    });
  });

  describe("extractAgyConversationId & extractCopilotSessionId", () => {
    it("extracts IDs from nested JSON and NDJSON streams", () => {
      assert.equal(
        extractAgyConversationId(
          JSON.stringify({ meta: { conversationId: "conv-nested-1" } }),
        ),
        "conv-nested-1",
      );
      assert.equal(
        extractAgyConversationId(
          'noise line\n{"event":"init","conversation_id":"conv-ndjson-2"}\n{"done":true}',
        ),
        "conv-ndjson-2",
      );
      assert.equal(extractAgyConversationId("plain text"), undefined);

      assert.equal(
        extractCopilotSessionId(
          '{"type":"session.start","data":{"sessionId":"sess-ndjson-1"}}\n{"type":"result"}',
        ),
        "sess-ndjson-1",
      );
      assert.equal(
        extractCopilotSessionId(JSON.stringify({ session_id: "sess-top-2" })),
        "sess-top-2",
      );
      assert.equal(extractCopilotSessionId("{not json"), undefined);
    });
  });

  describe("supportsAgyEphemeralFlag", () => {
    it("skips probing custom runners unless checkEphemeralFlag is true and isolates cache per runner", async () => {
      let callsA = 0;
      const runnerA: CliRunner = async () => {
        callsA += 1;
        return { exitCode: 0, stdout: "Usage: agy --ephemeral", stderr: "" };
      };

      assert.equal(await supportsAgyEphemeralFlag(runnerA), false);
      assert.equal(callsA, 0);

      assert.equal(
        await supportsAgyEphemeralFlag(runnerA, { checkEphemeralFlag: true }),
        true,
      );
      assert.equal(
        await supportsAgyEphemeralFlag(runnerA, { checkEphemeralFlag: true }),
        true,
      );
      assert.equal(callsA, 1);

      let callsB = 0;
      const runnerB: CliRunner = async () => {
        callsB += 1;
        return { exitCode: 0, stdout: "Usage: agy --model", stderr: "" };
      };
      assert.equal(
        await supportsAgyEphemeralFlag(runnerB, { checkEphemeralFlag: true }),
        false,
      );
      assert.equal(callsB, 1);

      resetAgyEphemeralSupportCache();
      assert.equal(
        await supportsAgyEphemeralFlag(runnerA, { checkEphemeralFlag: true }),
        true,
      );
      assert.equal(callsA, 2);
    });

    it("returns false without throwing when probe fails", async () => {
      const failingRunner: CliRunner = async () => {
        throw new Error("spawn failed");
      };
      assert.equal(
        await supportsAgyEphemeralFlag(failingRunner, {
          checkEphemeralFlag: true,
        }),
        false,
      );
    });
  });

  describe("cleanupAgySession", () => {
    it("invokes agy conversations clean --yes <id> with timeoutMs", async () => {
      const calls: Array<{ cmd: string; args: string[]; timeoutMs?: number }> =
        [];
      const runner: CliRunner = async (cmd, args, opts) => {
        calls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const ok = await cleanupAgySession("conv-123", {
        runner,
        timeoutMs: 2_500,
      });
      assert.equal(ok, true);
      assert.deepEqual(calls, [
        {
          cmd: "agy",
          args: ["conversations", "clean", "--yes", "conv-123"],
          timeoutMs: 2_500,
        },
      ]);
    });

    it("rejects unsafe tokens containing whitespace, path separators, or leading dash", async () => {
      let invoked = false;
      const runner: CliRunner = async () => {
        invoked = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      for (const bad of [
        undefined,
        "",
        "bad id",
        "bad/id",
        "bad\\id",
        "--force",
        "-y",
      ]) {
        const ok = await cleanupAgySession(bad, { runner, env: {} });
        assert.equal(ok, false);
      }
      assert.equal(invoked, false);
    });

    it("never throws on runner failure and only logs warnings when verbose or DEBUG/CODE_ORCHESTRATOR_VERBOSE=1", async () => {
      const stderrMessages: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrMessages.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;

      try {
        const throwingRunner: CliRunner = async () => {
          throw new Error("boom");
        };

        assert.equal(
          await cleanupAgySession("conv-1", { runner: throwingRunner, env: {} }),
          false,
        );
        assert.equal(stderrMessages.length, 0);

        assert.equal(
          await cleanupAgySession("conv-1", {
            runner: throwingRunner,
            verbose: true,
            env: {},
          }),
          false,
        );
        assert.equal(stderrMessages.length, 1);

        assert.equal(
          await cleanupAgySession("conv-1", {
            runner: throwingRunner,
            env: { CODE_ORCHESTRATOR_VERBOSE: "1" },
          }),
          false,
        );
        assert.equal(stderrMessages.length, 2);

        assert.equal(
          await cleanupAgySession("conv-1", {
            runner: throwingRunner,
            env: { DEBUG: "1" },
          }),
          false,
        );
        assert.equal(stderrMessages.length, 3);
      } finally {
        process.stderr.write = originalWrite;
      }
    });
  });

  describe("cleanupCopilotSession", () => {
    it("removes session directory under configDir, XDG_CONFIG_HOME, or homeDir/.copilot", async () => {
      const tmpRoot = await makeTempDir("copilot-cleanup-");
      try {
        const configDir = path.join(tmpRoot, "explicit");
        const explicitSession = path.join(
          configDir,
          "session-state",
          "sess-1",
        );
        await fs.mkdir(explicitSession, { recursive: true });
        assert.equal(
          await cleanupCopilotSession("sess-1", { configDir }),
          true,
        );
        await assert.rejects(() => fs.stat(explicitSession));

        const xdgDir = path.join(tmpRoot, "xdg");
        const xdgSession = path.join(
          xdgDir,
          "copilot",
          "session-state",
          "sess-2",
        );
        await fs.mkdir(xdgSession, { recursive: true });
        assert.equal(
          await cleanupCopilotSession("sess-2", {
            env: { XDG_CONFIG_HOME: xdgDir },
          }),
          true,
        );
        await assert.rejects(() => fs.stat(xdgSession));

        const homeDir = path.join(tmpRoot, "home");
        const homeSession = path.join(
          homeDir,
          ".copilot",
          "session-state",
          "sess-3",
        );
        await fs.mkdir(homeSession, { recursive: true });
        assert.equal(
          await cleanupCopilotSession("sess-3", { homeDir, env: {} }),
          true,
        );
        await assert.rejects(() => fs.stat(homeSession));
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it("rejects traversal and unsafe sessionId segments without deleting anything", async () => {
      const tmpRoot = await makeTempDir("copilot-traversal-");
      const sentinel = path.join(tmpRoot, "keep.txt");
      try {
        await fs.writeFile(sentinel, "keep", "utf8");
        const configDir = path.join(tmpRoot, "cfg");
        await fs.mkdir(path.join(configDir, "session-state"), {
          recursive: true,
        });

        for (const bad of [
          undefined,
          "",
          "..",
          "../keep.txt",
          "a/b",
          "a\\b",
          "bad\0id",
          "bad id",
        ]) {
          const ok = await cleanupCopilotSession(bad, { configDir, env: {} });
          assert.equal(ok, false);
        }

        assert.equal(await fs.readFile(sentinel, "utf8"), "keep");
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
