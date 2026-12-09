import type { SkillRole } from "../skills/loader.js";

export type ParsedCliCommand =
  | { command: "help"; exitCode: 0 | 1 }
  | { command: "version" }
  | { command: "setup"; force: boolean; globalHosts: boolean }
  | { command: "init"; force: boolean; globalHosts: boolean }
  | { command: "sync"; force: boolean }
  | { command: "deinit"; yes: boolean; dryRun: boolean; force: boolean }
  | {
      command: "uninstall";
      yes: boolean;
      dryRun: boolean;
      keepPackage: boolean;
    }
  | {
      command: "plan";
      action: "create";
      goal?: string;
      specPath?: string;
      headless: boolean;
      approve: boolean;
    }
  | {
      command: "plan";
      action: "approve" | "reject";
      planPath: string;
      json: boolean;
    }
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
      allowPaths?: string[];
    }
  | { command: "status"; runId?: string; json: boolean }
  | {
      command: "memory";
      action: "query";
      topic: string;
      limit?: number;
      lessonLimit?: number;
      json: boolean;
    }
  | {
      command: "memory";
      action: "learn";
      domain: string;
      id: string;
      summary: string;
      sourceFiles: string[];
      keywords: string[];
      paths: string[];
      status: "candidate" | "verified" | "historical";
      evidence?: string;
      testFilter?: string;
      bugRef?: string;
      json: boolean;
    }
  | { command: "memory"; action: "verify"; json: boolean }
  | {
      command: "context";
      mode: "symbol";
      symbol: string;
      path?: string;
      maxChars?: number;
      relatedLimit?: number;
      autoIndex: boolean;
    }
  | {
      command: "context";
      mode: "range";
      path: string;
      startLine: number;
      endLine: number;
      maxChars?: number;
    }
  | {
      command: "skills";
      action: "list";
      role?: SkillRole;
      json: boolean;
    }
  | {
      command: "investigate";
      question: string;
      paths: string[];
      symbols: string[];
      json: boolean;
      saveSpecPath?: string;
    };

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  if (argv.length === 0) {
    return { command: "help", exitCode: 1 };
  }

  const head = argv[0];
  if (head === "--help" || head === "-h" || head === "help") {
    return { command: "help", exitCode: 0 };
  }

  if (head === "--version" || head === "-v" || head === "version") {
    return { command: "version" };
  }

  if (head === "setup") {
    let force = false;
    let globalHosts = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--force") {
        force = true;
      } else if (token === "--global-hosts") {
        globalHosts = true;
      } else {
        throw new Error(`Unknown flag for setup: ${token}`);
      }
    }
    return { command: "setup", force, globalHosts };
  }

  if (head === "init") {
    let force = false;
    let globalHosts = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--force") {
        force = true;
      } else if (token === "--global-hosts") {
        globalHosts = true;
      } else {
        throw new Error(`Unknown flag for init: ${token}`);
      }
    }
    return { command: "init", force, globalHosts };
  }

  if (head === "sync") {
    let force = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--force") {
        force = true;
      } else {
        throw new Error(`Unknown flag for sync: ${token}`);
      }
    }
    return { command: "sync", force };
  }

  if (head === "deinit") {
    let yes = false;
    let dryRun = false;
    let force = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--yes" || token === "-y") {
        yes = true;
      } else if (token === "--dry-run") {
        dryRun = true;
      } else if (token === "--force") {
        force = true;
      } else {
        throw new Error(`Unknown flag for deinit: ${token}`);
      }
    }
    return { command: "deinit", yes, dryRun, force };
  }

  if (head === "uninstall") {
    let yes = false;
    let dryRun = false;
    let keepPackage = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--yes" || token === "-y") {
        yes = true;
      } else if (token === "--dry-run") {
        dryRun = true;
      } else if (token === "--keep-package") {
        keepPackage = true;
      } else {
        throw new Error(`Unknown flag for uninstall: ${token}`);
      }
    }
    return { command: "uninstall", yes, dryRun, keepPackage };
  }

  if (head === "status") {
    let runId: string | undefined;
    let json = false;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--json") {
        json = true;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown flag for status: ${token}`);
      } else {
        runId = token;
      }
    }
    return { command: "status", runId, json };
  }

  if (head === "memory") {
    return parseMemoryArgs(argv.slice(1));
  }

  if (head === "context") {
    return parseContextArgs(argv.slice(1));
  }

  if (head === "skills") {
    return parseSkillsArgs(argv.slice(1));
  }

  if (head === "investigate") {
    return parseInvestigateArgs(argv.slice(1));
  }

  if (head === "plan") {
    return parsePlanArgs(argv.slice(1));
  }

  if (head === "resume") {
    const runId = argv[1];
    if (!runId || runId.startsWith("--")) {
      throw new Error("Provide a <runId> for `resume`.");
    }

    let note: string | undefined;
    let approve = false;
    let cleanStep = false;
    const allowPaths: string[] = [];

    for (let i = 2; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--note") {
        note = takeFlagValue(argv, i, "--note");
        i++;
      } else if (token === "--approve") {
        approve = true;
      } else if (token === "--clean-step") {
        cleanStep = true;
      } else if (token === "--allow-path") {
        allowPaths.push(takeFlagValue(argv, i, "--allow-path"));
        i++;
      } else {
        throw new Error(`Unknown flag for resume: ${token}`);
      }
    }

    return {
      command: "resume",
      runId,
      note,
      approve,
      cleanStep,
      ...(allowPaths.length > 0 ? { allowPaths } : {}),
    };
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

function parsePlanArgs(tokens: string[]): ParsedCliCommand {
  const action = tokens[0];
  if (action === "approve" || action === "reject") {
    let planPath: string | undefined;
    let json = false;

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "--json") {
        json = true;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown flag for plan ${action}: ${token}`);
      } else if (planPath !== undefined) {
        throw new Error(
          `Unexpected extra argument for \`plan ${action}\`: ${token}`,
        );
      } else {
        planPath = token;
      }
    }

    if (!planPath) {
      throw new Error(`Provide a <planPath> for \`plan ${action}\`.`);
    }

    return { command: "plan", action, planPath, json };
  }

  let specPath: string | undefined;
  let headless = false;
  let approve = false;
  const goalParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--spec") {
      specPath = takeFlagValue(tokens, i, "--spec");
      i++;
    } else if (token === "--headless") {
      headless = true;
    } else if (token === "--approve") {
      approve = true;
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
  if (approve && !headless) {
    throw new Error("Flag --approve requires --headless in `plan`.");
  }

  return { command: "plan", action: "create", goal, specPath, headless, approve };
}

function parseMemoryArgs(tokens: string[]): ParsedCliCommand {
  const action = tokens[0];
  if (!action || action.startsWith("--")) {
    throw new Error("Provide a memory action: query, learn, or verify.");
  }

  if (action === "verify") {
    let json = false;
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag for memory verify: ${token}`);
      }
    }
    return { command: "memory", action: "verify", json };
  }

  if (action === "query") {
    let limit: number | undefined;
    let lessonLimit: number | undefined;
    let json = false;
    const topicParts: string[] = [];

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "--limit") {
        limit = takePositiveInt(tokens, i, "--limit");
        i++;
      } else if (token === "--lesson-limit") {
        lessonLimit = takePositiveInt(tokens, i, "--lesson-limit");
        i++;
      } else if (token === "--json") {
        json = true;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown flag for memory query: ${token}`);
      } else {
        topicParts.push(token);
      }
    }

    const topic = topicParts.join(" ").trim();
    if (!topic) {
      throw new Error("Provide a <topic> for `memory query`.");
    }

    return {
      command: "memory",
      action: "query",
      topic,
      limit,
      lessonLimit,
      json,
    };
  }

  if (action === "learn") {
    let domain: string | undefined;
    let id: string | undefined;
    let summary: string | undefined;
    const sourceFiles: string[] = [];
    const keywords: string[] = [];
    const paths: string[] = [];
    let status: "candidate" | "verified" | "historical" = "candidate";
    let evidence: string | undefined;
    let testFilter: string | undefined;
    let bugRef: string | undefined;
    let json = false;

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "--domain") {
        domain = takeFlagValue(tokens, i, "--domain");
        i++;
      } else if (token === "--id") {
        id = takeFlagValue(tokens, i, "--id");
        i++;
      } else if (token === "--summary") {
        summary = takeFlagValue(tokens, i, "--summary");
        i++;
      } else if (token === "--source") {
        sourceFiles.push(...splitListArg(takeFlagValue(tokens, i, "--source")));
        i++;
      } else if (token === "--keyword") {
        keywords.push(...splitListArg(takeFlagValue(tokens, i, "--keyword")));
        i++;
      } else if (token === "--path") {
        paths.push(...splitListArg(takeFlagValue(tokens, i, "--path")));
        i++;
      } else if (token === "--status") {
        const rawStatus = takeFlagValue(tokens, i, "--status");
        if (
          rawStatus !== "candidate" &&
          rawStatus !== "verified" &&
          rawStatus !== "historical"
        ) {
          throw new Error(
            `Invalid --status for memory learn: "${rawStatus}". Use candidate, verified, or historical.`,
          );
        }
        status = rawStatus;
        i++;
      } else if (token === "--evidence") {
        evidence = takeFlagValue(tokens, i, "--evidence");
        i++;
      } else if (token === "--test-filter") {
        testFilter = takeFlagValue(tokens, i, "--test-filter");
        i++;
      } else if (token === "--bug-ref") {
        bugRef = takeFlagValue(tokens, i, "--bug-ref");
        i++;
      } else if (token === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown flag for memory learn: ${token}`);
      }
    }

    if (!domain) {
      throw new Error("Provide --domain <slug> for `memory learn`.");
    }
    if (!id) {
      throw new Error("Provide --id <slug> for `memory learn`.");
    }
    if (!summary) {
      throw new Error("Provide --summary <text> for `memory learn`.");
    }
    if (sourceFiles.length === 0) {
      throw new Error(
        "Provide at least one --source <file> for `memory learn`.",
      );
    }

    return {
      command: "memory",
      action: "learn",
      domain,
      id,
      summary,
      sourceFiles,
      keywords,
      paths,
      status,
      evidence,
      testFilter,
      bugRef,
      json,
    };
  }

  throw new Error(
    `Unknown memory action "${action}". Use query, learn, or verify.`,
  );
}

function parseContextArgs(tokens: string[]): ParsedCliCommand {
  let symbol: string | undefined;
  let filePath: string | undefined;
  let startLine: number | undefined;
  let endLine: number | undefined;
  let maxChars: number | undefined;
  let relatedLimit: number | undefined;
  let autoIndex = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--symbol") {
      symbol = takeFlagValue(tokens, i, "--symbol");
      i++;
    } else if (token === "--path") {
      filePath = takeFlagValue(tokens, i, "--path");
      i++;
    } else if (token === "--start") {
      startLine = takePositiveInt(tokens, i, "--start");
      i++;
    } else if (token === "--end") {
      endLine = takePositiveInt(tokens, i, "--end");
      i++;
    } else if (token === "--max-chars") {
      maxChars = takePositiveInt(tokens, i, "--max-chars");
      i++;
    } else if (token === "--related-limit") {
      relatedLimit = takeNonNegativeInt(tokens, i, "--related-limit");
      i++;
    } else if (token === "--auto-index") {
      autoIndex = true;
    } else {
      throw new Error(`Unknown flag for context: ${token}`);
    }
  }

  const hasRangeFlags = startLine !== undefined || endLine !== undefined;
  if (symbol && hasRangeFlags) {
    throw new Error("Cannot combine --symbol with --start or --end in `context`.");
  }

  if (symbol) {
    return {
      command: "context",
      mode: "symbol",
      symbol,
      path: filePath,
      maxChars,
      relatedLimit,
      autoIndex,
    };
  }

  if (!filePath || startLine === undefined || endLine === undefined) {
    throw new Error(
      "Provide either --symbol <name> or --path <file> --start <n> --end <n> for `context`.",
    );
  }

  return {
    command: "context",
    mode: "range",
    path: filePath,
    startLine,
    endLine,
    maxChars,
  };
}

function parseSkillsArgs(tokens: string[]): ParsedCliCommand {
  const action = tokens[0];
  if (action !== "list") {
    throw new Error('Provide a skills action: `skills list [--role <role>] [--json]`.');
  }

  let role: SkillRole | undefined;
  let json = false;

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--role") {
      const rawRole = takeFlagValue(tokens, i, "--role");
      if (
        rawRole !== "conductor" &&
        rawRole !== "planner" &&
        rawRole !== "implementer" &&
        rawRole !== "reviewer"
      ) {
        throw new Error(
          `Invalid --role "${rawRole}". Use conductor, planner, implementer, or reviewer.`,
        );
      }
      role = rawRole;
      i++;
    } else if (token === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown flag for skills list: ${token}`);
    }
  }

  return { command: "skills", action: "list", role, json };
}

function parseInvestigateArgs(tokens: string[]): ParsedCliCommand {
  const paths: string[] = [];
  const symbols: string[] = [];
  let json = false;
  let saveSpecPath: string | undefined;
  const questionParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--path") {
      paths.push(takeFlagValue(tokens, i, "--path"));
      i++;
    } else if (token === "--symbol") {
      symbols.push(takeFlagValue(tokens, i, "--symbol"));
      i++;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--save-spec") {
      saveSpecPath = takeFlagValue(tokens, i, "--save-spec");
      i++;
    } else if (token.startsWith("--")) {
      throw new Error(`Unknown flag for investigate: ${token}`);
    } else {
      questionParts.push(token);
    }
  }

  const question = questionParts.join(" ").trim();
  if (!question) {
    throw new Error('Provide a "<question>" for `investigate`.');
  }

  return {
    command: "investigate",
    question,
    paths,
    symbols,
    json,
    saveSpecPath,
  };
}

function takeNonNegativeInt(
  argv: string[],
  index: number,
  flag: string,
): number {
  const raw = takeFlagValue(argv, index, flag);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw) {
    throw new Error(`Flag ${flag} requires a non-negative integer.`);
  }
  return parsed;
}

function splitListArg(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function takePositiveInt(
  argv: string[],
  index: number,
  flag: string,
): number {
  const raw = takeFlagValue(argv, index, flag);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== raw) {
    throw new Error(`Flag ${flag} requires a positive integer.`);
  }
  return parsed;
}

function takeFlagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
}
