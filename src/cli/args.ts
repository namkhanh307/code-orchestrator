export type ParsedCliCommand =
  | { command: "help"; exitCode: 0 | 1 }
  | { command: "setup" }
  | { command: "init" }
  | { command: "sync" }
  | { command: "plan"; goal?: string; specPath?: string }
  | {
      command: "run";
      task?: string;
      planPath?: string;
      specPath?: string;
      stepApproval: boolean;
    }
  | {
      command: "resume";
      runId: string;
      note?: string;
      approve: boolean;
      cleanStep: boolean;
    }
  | { command: "status"; runId?: string };

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  if (argv.length === 0) {
    return { command: "help", exitCode: 1 };
  }

  const head = argv[0];
  if (head === "--help" || head === "-h" || head === "help") {
    return { command: "help", exitCode: 0 };
  }

  if (head === "setup") {
    return { command: "setup" };
  }

  if (head === "init") {
    return { command: "init" };
  }

  if (head === "sync") {
    return { command: "sync" };
  }

  if (head === "status") {
    return { command: "status", runId: argv[1] };
  }

  if (head === "plan") {
    let specPath: string | undefined;
    const goalParts: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--spec") {
        specPath = takeFlagValue(argv, i, "--spec");
        i++;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown flag for plan: ${token}`);
      } else {
        goalParts.push(token);
      }
    }

    const goal = goalParts.join(" ").trim() || undefined;
    if (!goal && !specPath) {
      throw new Error("Provide a goal or --spec <file.md> for `plan`.");
    }
    if (goal && specPath) {
      throw new Error("Cannot combine --spec with a positional goal in `plan`.");
    }

    return { command: "plan", goal, specPath };
  }

  if (head === "resume") {
    const runId = argv[1];
    if (!runId || runId.startsWith("--")) {
      throw new Error("Provide a <runId> for `resume`.");
    }

    let note: string | undefined;
    let approve = false;
    let cleanStep = false;

    for (let i = 2; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--note") {
        note = takeFlagValue(argv, i, "--note");
        i++;
      } else if (token === "--approve") {
        approve = true;
      } else if (token === "--clean-step") {
        cleanStep = true;
      } else {
        throw new Error(`Unknown flag for resume: ${token}`);
      }
    }

    return { command: "resume", runId, note, approve, cleanStep };
  }

  const tokens = head === "run" ? argv.slice(1) : argv;
  let planPath: string | undefined;
  let specPath: string | undefined;
  let stepApproval = false;
  const taskParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--plan") {
      planPath = takeFlagValue(tokens, i, "--plan");
      i++;
    } else if (token === "--spec") {
      specPath = takeFlagValue(tokens, i, "--spec");
      i++;
    } else if (token === "--step-approval") {
      stepApproval = true;
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown flag for run: ${token}`);
    } else {
      taskParts.push(token);
    }
  }

  const task = taskParts.join(" ").trim() || undefined;
  const sources = [planPath, specPath, task].filter(Boolean).length;
  if (sources === 0) {
    throw new Error("Provide a task, --plan <file.json>, or --spec <file.md>.");
  }
  if (sources > 1) {
    throw new Error(
      "Cannot combine --plan, --spec, and a positional task in `run`.",
    );
  }

  return { command: "run", task, planPath, specPath, stepApproval };
}

function takeFlagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
}
