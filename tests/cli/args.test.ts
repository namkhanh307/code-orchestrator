import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../../src/cli/args.js";

test("parseCliArgs handles setup, init, sync, help, and status commands", () => {
  assert.deepEqual(parseCliArgs([]), { command: "help", exitCode: 1 });
  assert.deepEqual(parseCliArgs(["--help"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["-h"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["help"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["setup"]), { command: "setup" });
  assert.deepEqual(parseCliArgs(["init"]), { command: "init" });
  assert.deepEqual(parseCliArgs(["sync"]), { command: "sync" });
  assert.deepEqual(parseCliArgs(["status"]), {
    command: "status",
    runId: undefined,
  });
  assert.deepEqual(parseCliArgs(["status", "run-1"]), {
    command: "status",
    runId: "run-1",
  });
});

test("parseCliArgs handles plan, run, bare fallback, and resume commands", () => {
  assert.deepEqual(parseCliArgs(["plan", "Build auth"]), {
    command: "plan",
    goal: "Build auth",
    specPath: undefined,
  });

  assert.deepEqual(parseCliArgs(["plan", "--spec", "spec.md"]), {
    command: "plan",
    goal: undefined,
    specPath: "spec.md",
  });

  assert.deepEqual(
    parseCliArgs(["run", "--plan", "plan.json", "--step-approval"]),
    {
      command: "run",
      task: undefined,
      planPath: "plan.json",
      specPath: undefined,
      stepApproval: true,
    },
  );

  assert.deepEqual(parseCliArgs(["run", "--spec", "spec.md"]), {
    command: "run",
    task: undefined,
    planPath: undefined,
    specPath: "spec.md",
    stepApproval: false,
  });

  assert.deepEqual(parseCliArgs(["run", "Fix typo"]), {
    command: "run",
    task: "Fix typo",
    planPath: undefined,
    specPath: undefined,
    stepApproval: false,
  });

  assert.deepEqual(parseCliArgs(["Fix", "typo"]), {
    command: "run",
    task: "Fix typo",
    planPath: undefined,
    specPath: undefined,
    stepApproval: false,
  });

  assert.deepEqual(
    parseCliArgs([
      "resume",
      "run-1",
      "--note",
      "Use JSON",
      "--approve",
      "--clean-step",
    ]),
    {
      command: "resume",
      runId: "run-1",
      note: "Use JSON",
      approve: true,
      cleanStep: true,
    },
  );
});

test("parseCliArgs rejects invalid combinations, missing arguments, and unknown flags", () => {
  assert.throws(() => parseCliArgs(["plan"]), /Provide a goal or --spec/);
  assert.throws(
    () => parseCliArgs(["run", "--plan", "p.json", "--spec", "s.md"]),
    /Cannot combine/,
  );
  assert.throws(
    () => parseCliArgs(["run", "--plan", "p.json", "extra"]),
    /Cannot combine/,
  );
  assert.throws(() => parseCliArgs(["resume"]), /runId/);
  assert.throws(() => parseCliArgs(["run", "--unknown"]), /Unknown flag/);
});
