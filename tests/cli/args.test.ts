import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../../src/cli/args.js";

test("parseCliArgs handles setup, init, sync, help, and status commands", () => {
  assert.deepEqual(parseCliArgs([]), { command: "help", exitCode: 1 });
  assert.deepEqual(parseCliArgs(["--help"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["-h"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["help"]), { command: "help", exitCode: 0 });
  assert.deepEqual(parseCliArgs(["--version"]), { command: "version" });
  assert.deepEqual(parseCliArgs(["-v"]), { command: "version" });
  assert.deepEqual(parseCliArgs(["version"]), { command: "version" });
  assert.deepEqual(parseCliArgs(["setup"]), {
    command: "setup",
    force: false,
    globalHosts: false,
  });
  assert.deepEqual(parseCliArgs(["setup", "--force", "--global-hosts"]), {
    command: "setup",
    force: true,
    globalHosts: true,
  });
  assert.deepEqual(parseCliArgs(["init"]), {
    command: "init",
    force: false,
    globalHosts: false,
  });
  assert.deepEqual(parseCliArgs(["init", "--force", "--global-hosts"]), {
    command: "init",
    force: true,
    globalHosts: true,
  });
  assert.deepEqual(parseCliArgs(["sync"]), {
    command: "sync",
    force: false,
  });
  assert.deepEqual(parseCliArgs(["sync", "--force"]), {
    command: "sync",
    force: true,
  });
  assert.deepEqual(parseCliArgs(["deinit"]), {
    command: "deinit",
    yes: false,
    dryRun: false,
    force: false,
  });
  assert.deepEqual(parseCliArgs(["deinit", "--dry-run", "--yes", "--force"]), {
    command: "deinit",
    yes: true,
    dryRun: true,
    force: true,
  });
  assert.deepEqual(parseCliArgs(["deinit", "-y"]), {
    command: "deinit",
    yes: true,
    dryRun: false,
    force: false,
  });
  assert.deepEqual(parseCliArgs(["uninstall"]), {
    command: "uninstall",
    yes: false,
    dryRun: false,
    keepPackage: false,
  });
  assert.deepEqual(
    parseCliArgs(["uninstall", "--dry-run", "--yes", "--keep-package"]),
    {
      command: "uninstall",
      yes: true,
      dryRun: true,
      keepPackage: true,
    },
  );
  assert.deepEqual(parseCliArgs(["uninstall", "-y"]), {
    command: "uninstall",
    yes: true,
    dryRun: false,
    keepPackage: false,
  });
  assert.deepEqual(parseCliArgs(["status"]), {
    command: "status",
    runId: undefined,
    json: false,
  });
  assert.deepEqual(parseCliArgs(["status", "run-1"]), {
    command: "status",
    runId: "run-1",
    json: false,
  });
});

test("parseCliArgs handles status --json and plan --headless flags", () => {
  assert.deepEqual(parseCliArgs(["status", "--json"]), {
    command: "status",
    runId: undefined,
    json: true,
  });
  assert.deepEqual(parseCliArgs(["status", "run-1", "--json"]), {
    command: "status",
    runId: "run-1",
    json: true,
  });
  assert.deepEqual(parseCliArgs(["status", "--json", "run-1"]), {
    command: "status",
    runId: "run-1",
    json: true,
  });

  assert.deepEqual(parseCliArgs(["plan", "--headless", "Build auth"]), {
    command: "plan",
    action: "create",
    goal: "Build auth",
    specPath: undefined,
    headless: true,
    approve: false,
  });
  assert.deepEqual(parseCliArgs(["plan", "--spec", "spec.md", "--headless"]), {
    command: "plan",
    action: "create",
    goal: undefined,
    specPath: "spec.md",
    headless: true,
    approve: false,
  });
  assert.deepEqual(
    parseCliArgs(["plan", "--headless", "--approve", "--spec", "spec.md"]),
    {
      command: "plan",
      action: "create",
      goal: undefined,
      specPath: "spec.md",
      headless: true,
      approve: true,
    },
  );
  assert.deepEqual(parseCliArgs(["plan", "Build auth"]), {
    command: "plan",
    action: "create",
    goal: "Build auth",
    specPath: undefined,
    headless: false,
    approve: false,
  });
  assert.deepEqual(parseCliArgs(["plan", "approve", "plan.json"]), {
    command: "plan",
    action: "approve",
    planPath: "plan.json",
    json: false,
  });
  assert.deepEqual(parseCliArgs(["plan", "approve", "plan.json", "--json"]), {
    command: "plan",
    action: "approve",
    planPath: "plan.json",
    json: true,
  });
  assert.deepEqual(parseCliArgs(["plan", "reject", "plan.json", "--json"]), {
    command: "plan",
    action: "reject",
    planPath: "plan.json",
    json: true,
  });
});

test("parseCliArgs handles plan, run, bare fallback, and resume commands", () => {
  assert.deepEqual(parseCliArgs(["plan", "Build auth"]), {
    command: "plan",
    action: "create",
    goal: "Build auth",
    specPath: undefined,
    headless: false,
    approve: false,
  });

  assert.deepEqual(parseCliArgs(["plan", "--spec", "spec.md"]), {
    command: "plan",
    action: "create",
    goal: undefined,
    specPath: "spec.md",
    headless: false,
    approve: false,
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

  assert.deepEqual(
    parseCliArgs([
      "resume",
      "run-1",
      "--allow-path",
      ".code-orchestrator/discovery",
      "--allow-path",
      "docs/notes.md",
      "--approve",
      "--note",
      "Expanded scope",
    ]),
    {
      command: "resume",
      runId: "run-1",
      note: "Expanded scope",
      approve: true,
      cleanStep: false,
      allowPaths: [".code-orchestrator/discovery", "docs/notes.md"],
    },
  );
});

test("parseCliArgs rejects invalid combinations, missing arguments, and unknown flags", () => {
  assert.throws(() => parseCliArgs(["plan"]), /Provide a goal or --spec/);
  assert.throws(
    () => parseCliArgs(["plan", "--approve", "Build auth"]),
    /Flag --approve requires --headless/,
  );
  assert.throws(
    () => parseCliArgs(["plan", "approve"]),
    /Provide a <planPath> for `plan approve`/,
  );
  assert.throws(
    () => parseCliArgs(["plan", "reject"]),
    /Provide a <planPath> for `plan reject`/,
  );
  assert.throws(
    () => parseCliArgs(["plan", "approve", "a.json", "--unknown"]),
    /Unknown flag for plan approve/,
  );
  assert.throws(
    () => parseCliArgs(["plan", "reject", "a.json", "b.json"]),
    /Unexpected extra argument for `plan reject`/,
  );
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
  assert.throws(() => parseCliArgs(["setup", "--unknown"]), /Unknown flag for setup/);
  assert.throws(() => parseCliArgs(["init", "--unknown"]), /Unknown flag for init/);
  assert.throws(() => parseCliArgs(["sync", "--global-hosts"]), /Unknown flag for sync/);
  assert.throws(() => parseCliArgs(["deinit", "--unknown"]), /Unknown flag for deinit/);
  assert.throws(() => parseCliArgs(["deinit", "--keep-package"]), /Unknown flag for deinit/);
  assert.throws(() => parseCliArgs(["uninstall", "--unknown"]), /Unknown flag for uninstall/);
  assert.throws(() => parseCliArgs(["uninstall", "--force"]), /Unknown flag for uninstall/);
});

test("parseCliArgs handles memory query, learn, and verify commands", () => {
  assert.deepEqual(
    parseCliArgs(["memory", "query", "area", "isolation", "--limit", "3", "--lesson-limit", "10", "--json"]),
    {
      command: "memory",
      action: "query",
      topic: "area isolation",
      limit: 3,
      lessonLimit: 10,
      json: true,
    },
  );

  assert.deepEqual(
    parseCliArgs([
      "memory",
      "learn",
      "--domain",
      "auth",
      "--id",
      "token-rule",
      "--summary",
      "Validate tokens.",
      "--source",
      "src/auth.ts,src/jwt.ts",
      "--source",
      "tests/auth.test.ts",
      "--keyword",
      "auth",
      "--path",
      "src/auth.ts",
      "--status",
      "verified",
      "--evidence",
      "Checked tests",
      "--json",
    ]),
    {
      command: "memory",
      action: "learn",
      domain: "auth",
      id: "token-rule",
      summary: "Validate tokens.",
      sourceFiles: ["src/auth.ts", "src/jwt.ts", "tests/auth.test.ts"],
      keywords: ["auth"],
      paths: ["src/auth.ts"],
      status: "verified",
      evidence: "Checked tests",
      testFilter: undefined,
      bugRef: undefined,
      json: true,
    },
  );

  assert.deepEqual(parseCliArgs(["memory", "verify"]), {
    command: "memory",
    action: "verify",
    json: false,
  });

  assert.throws(() => parseCliArgs(["memory"]), /Provide a memory action/);
  assert.throws(() => parseCliArgs(["memory", "query"]), /Provide a <topic>/);
  assert.throws(
    () => parseCliArgs(["memory", "learn", "--domain", "auth"]),
    /Provide --id/,
  );
});

test("parseCliArgs handles context symbol and range modes", () => {
  assert.deepEqual(
    parseCliArgs([
      "context",
      "--symbol",
      "computeTax",
      "--path",
      "src/service.ts",
      "--max-chars",
      "8000",
      "--related-limit",
      "3",
      "--auto-index",
    ]),
    {
      command: "context",
      mode: "symbol",
      symbol: "computeTax",
      path: "src/service.ts",
      maxChars: 8000,
      relatedLimit: 3,
      autoIndex: true,
    },
  );

  assert.deepEqual(
    parseCliArgs([
      "context",
      "--path",
      "src/service.ts",
      "--start",
      "10",
      "--end",
      "25",
    ]),
    {
      command: "context",
      mode: "range",
      path: "src/service.ts",
      startLine: 10,
      endLine: 25,
      maxChars: undefined,
    },
  );

  assert.throws(
    () =>
      parseCliArgs([
        "context",
        "--symbol",
        "foo",
        "--start",
        "1",
        "--end",
        "5",
      ]),
    /Cannot combine --symbol/,
  );
  assert.throws(
    () => parseCliArgs(["context", "--path", "src/a.ts"]),
    /Provide either --symbol/,
  );
});

test("parseCliArgs handles skills list command", () => {
  assert.deepEqual(parseCliArgs(["skills", "list"]), {
    command: "skills",
    action: "list",
    role: undefined,
    json: false,
  });

  assert.deepEqual(
    parseCliArgs(["skills", "list", "--role", "reviewer", "--json"]),
    {
      command: "skills",
      action: "list",
      role: "reviewer",
      json: true,
    },
  );

  assert.throws(
    () => parseCliArgs(["skills"]),
    /Provide a skills action/,
  );
  assert.throws(
    () => parseCliArgs(["skills", "list", "--role", "wizard"]),
    /Invalid --role/,
  );
});
