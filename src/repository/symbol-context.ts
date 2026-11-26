import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { pathExists } from "../cli/fs-helpers.js";
import { getProjectGarfIndexPath } from "../cli/paths.js";
import {
  assertNoSymlinkInPath,
  normalizeRepoRelativePath,
  resolveSafePath,
} from "./changes.js";

export interface GarfExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GarfRunner = (
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<GarfExecResult>;

export interface ContextPacketResult {
  exitCode: 0 | 1 | 2;
  status: "ok" | "no_match" | "ambiguous" | "error";
  text: string;
  candidates?: Array<{ id: string; file: string; line: number }>;
}

interface SourceSnapshot {
  path: string;
  hash: string;
  lines: string[];
}

interface WindowRange {
  path: string;
  first: number;
  last: number;
  priority: number;
}

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

const ALLOWED_SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".scss",
  ".less",
  ".cs",
  ".csproj",
  ".md",
  ".json",
  ".yml",
  ".yaml",
  ".ps1",
]);

const BLOCKED_SEGMENT_PATTERN =
  /(^|\/)(\.git|node_modules|bin|obj|dist|build|out|coverage|\.next|\.worktrees)(\/|$)/i;

const PRODUCTION_EDGE_KINDS = new Set([
  "calls",
  "instantiates",
  "extends",
  "implements",
  "imports",
]);

const GarfSymbolSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
  language: z.string().optional(),
  qualifiedName: z.string().optional(),
  file: z.string().min(1),
  line: z.number().int(),
  column: z.number().int().optional(),
  signature: z.string().optional(),
});

const GarfEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  kind: z.string().min(1),
  name: z.string().optional(),
  file: z.string().min(1),
  line: z.number().int(),
  column: z.number().int().optional(),
});

const GarfQueryResponseSchema = z.object({
  matches: z.array(
    z.object({
      symbol: GarfSymbolSchema,
      edges: z.array(GarfEdgeSchema).optional().default([]),
    }),
  ),
});

export const defaultGarfRunner: GarfRunner = (args, options) => {
  return new Promise((resolve, reject) => {
    execFile(
      "garf",
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
          });
          return;
        }

        const errWithCode = error as NodeJS.ErrnoException & {
          code?: string | number;
        };
        if (errWithCode.code === "ENOENT") {
          reject(
            new Error(
              "Garf is unavailable. Use explicit source ranges or scoped search.",
            ),
          );
          return;
        }

        const numericCode =
          typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolve({
          exitCode: numericCode,
          stdout: stdout ?? "",
          stderr: stderr ?? error.message,
        });
      },
    );
  });
};

export async function getRangeContextPacket(
  projectRoot: string,
  options: {
    path: string;
    startLine: number;
    endLine: number;
    maxChars?: number;
  },
): Promise<ContextPacketResult> {
  const maxChars = options.maxChars ?? 12_000;
  try {
    validateMaxChars(maxChars);
    const snapshots = new Map<string, SourceSnapshot>();
    const snapshot = await loadSnapshot(projectRoot, options.path, snapshots);

    if (
      !Number.isInteger(options.startLine) ||
      !Number.isInteger(options.endLine) ||
      options.startLine < 1 ||
      options.endLine < options.startLine ||
      options.startLine > snapshot.lines.length
    ) {
      throw new Error("Invalid source range.");
    }

    const notices: string[] = [];
    const last = Math.min(options.endLine, snapshot.lines.length);
    if (last !== options.endLine) {
      notices.push(`EOF: requested end ${options.endLine} clipped to ${last}.`);
    }

    const blocks = renderWindowBlocks(
      [{ path: snapshot.path, first: options.startLine, last, priority: 0 }],
      [],
      snapshots,
    );
    await verifySnapshotsUnchanged(projectRoot, snapshots);

    const continuation = formatRangeExpansion(
      snapshot.path,
      options.startLine,
      last + 30,
    );
    return {
      exitCode: 0,
      status: "ok",
      text: renderPacket({ blocks, notices, continuation, maxChars }),
    };
  } catch (error) {
    return errorPacketResult(error, maxChars);
  }
}

export async function getSymbolContextPacket(
  projectRoot: string,
  options: {
    symbol: string;
    path?: string;
    maxChars?: number;
    relatedLimit?: number;
    timeoutMs?: number;
    indexPath?: string;
    runner?: GarfRunner;
    autoIndex?: boolean;
  },
): Promise<ContextPacketResult> {
  const maxChars = options.maxChars ?? 12_000;
  const relatedLimit = options.relatedLimit ?? 5;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const runner = options.runner ?? defaultGarfRunner;

  try {
    validateMaxChars(maxChars);
    if (relatedLimit < 0 || relatedLimit > 20) {
      throw new Error("RelatedLimit must be between 0 and 20.");
    }
    if (
      !options.symbol.trim() ||
      options.symbol.length > 500 ||
      /[\r\n]/.test(options.symbol)
    ) {
      throw new Error(
        "Symbol must be a nonblank single-line query of at most 500 characters.",
      );
    }

    const indexRelOrAbs = await resolveGarfIndex(projectRoot, {
      indexPath: options.indexPath,
      autoIndex: options.autoIndex ?? false,
      runner,
      timeoutMs,
    });

    const filterPath = options.path
      ? await resolveSafeSourcePath(projectRoot, options.path)
      : undefined;

    const queryResult = await runner(
      [
        "query",
        options.symbol,
        "-i",
        indexRelOrAbs,
        "-f",
        "json",
        "--limit",
        "10",
        "--refs",
        "5",
      ],
      { cwd: projectRoot, timeoutMs },
    );

    if (queryResult.exitCode !== 0) {
      throw new Error(
        `Garf exited with code ${queryResult.exitCode}; dependency diagnostics withheld. Retry directly or use scoped source ranges.`,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(queryResult.stdout);
    } catch {
      throw new Error("Garf returned malformed JSON; no cached source was used.");
    }

    const parsed = GarfQueryResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error("Invalid Garf response: matches must be an array.");
    }

    let matches = parsed.data.matches;
    if (filterPath) {
      const filtered = [];
      for (const m of matches) {
        try {
          const norm = await resolveSafeSourcePath(projectRoot, m.symbol.file);
          if (norm === filterPath) {
            filtered.push(m);
          }
        } catch {
          // Ignore unsafe/non-source match paths when filtering.
        }
      }
      matches = filtered;
    }

    if (matches.length !== 1) {
      const state = matches.length > 0 ? "AMBIGUOUS" : "NO MATCH";
      const candidates: Array<{ id: string; file: string; line: number }> = [];
      const blocks: string[] = [
        `${state} within limited Garf results. Use a qualified symbol/path or explicit source range.`,
      ];

      for (const m of matches.slice(0, 5)) {
        try {
          const rel = await resolveSafeSourcePath(projectRoot, m.symbol.file);
          candidates.push({ id: m.symbol.id, file: rel, line: m.symbol.line });
          blocks.push(`- Candidate: ${m.symbol.id} at ${rel}:${m.symbol.line}`);
        } catch {
          // Skip unsafe candidate paths.
        }
      }

      return {
        exitCode: 2,
        status: matches.length > 0 ? "ambiguous" : "no_match",
        candidates,
        text: renderPacket({
          blocks,
          notices: [
            "Upstream omitted candidates/relationships: unknown; bounded results do not prove absence.",
          ],
          continuation:
            "Use --path <relative-source> --start <first> --end <last> to inspect directly.",
          maxChars,
        }),
      };
    }

    const match = matches[0]!;
    const snapshots = new Map<string, SourceSnapshot>();
    const declSnapshot = await loadSnapshot(
      projectRoot,
      match.symbol.file,
      snapshots,
    );
    const declLine = match.symbol.line;
    if (declLine < 1 || declLine > declSnapshot.lines.length) {
      throw new Error(
        "Indexed source location is outside the current file; retry Garf or use explicit ranges.",
      );
    }

    const blocks: string[] = [
      `Symbol: ${match.symbol.id}\nNavigation signature: ${match.symbol.signature ?? match.symbol.qualifiedName ?? match.symbol.id}`,
    ];
    const ranges: WindowRange[] = [
      {
        path: declSnapshot.path,
        first: Math.max(1, declLine - 3),
        last: Math.min(declSnapshot.lines.length, declLine + 15),
        priority: 0,
      },
    ];
    const continuation = formatRangeExpansion(
      declSnapshot.path,
      Math.max(1, declLine - 3),
      Math.min(declSnapshot.lines.length, declLine + 45),
    );

    const uniqueEdges = sortAndDeduplicateEdges(match.edges, match.symbol.id);
    const selectedEdges = uniqueEdges.slice(0, relatedLimit);
    blocks.push(
      `Relationships: ${selectedEdges.length} returned; ${uniqueEdges.length - selectedEdges.length} returned edges omitted. Upstream omissions: unknown.`,
    );

    const relationshipLines: string[] = [];
    for (const edge of selectedEdges) {
      const relSnapshot = await loadSnapshot(
        projectRoot,
        edge.file,
        snapshots,
      );
      if (edge.line < 1 || edge.line > relSnapshot.lines.length) {
        throw new Error(
          "Indexed relationship location is outside the current file.",
        );
      }

      const direction = classifyEdgeDirection(
        relSnapshot.path,
        edge,
        match.symbol.id,
      );
      relationshipLines.push(
        `- REL ${direction} ${edge.kind}: ${relSnapshot.path}:${edge.line}`,
      );
      ranges.push({
        path: relSnapshot.path,
        first: Math.max(1, edge.line - 2),
        last: Math.min(relSnapshot.lines.length, edge.line + 3),
        priority: 1,
      });
    }

    const merged = mergeWindowRanges(ranges);
    blocks.push(...renderWindowBlocks(merged, relationshipLines, snapshots));
    await verifySnapshotsUnchanged(projectRoot, snapshots);

    return {
      exitCode: 0,
      status: "ok",
      text: renderPacket({ blocks, notices: [], continuation, maxChars }),
    };
  } catch (error) {
    return errorPacketResult(error, maxChars);
  }
}

export async function extractExportedSymbolsFromFiles(
  repositoryRoot: string,
  relativePaths: string[],
  maxSymbols = 5,
): Promise<Array<{ symbol: string; file: string }>> {
  const results: Array<{ symbol: string; file: string }> = [];
  const seen = new Set<string>();

  for (const rawPath of relativePaths) {
    if (results.length >= maxSymbols) {
      break;
    }

    let safeRel: string;
    try {
      safeRel = await resolveSafeSourcePath(repositoryRoot, rawPath);
    } catch {
      continue;
    }

    const ext = path.extname(safeRel).toLowerCase();
    if (![".ts", ".tsx", ".js", ".jsx", ".cs"].includes(ext)) {
      continue;
    }

    const absPath = path.join(repositoryRoot, safeRel);
    const content = await fs.readFile(absPath, "utf8").catch(() => undefined);
    if (!content) {
      continue;
    }

    const regexes =
      ext === ".cs"
        ? [
            /\bpublic\s+(?:sealed\s+|abstract\s+|static\s+|partial\s+)*(?:class|interface|record|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
            /\bpublic\s+(?:static\s+|async\s+|virtual\s+|override\s+)*(?:[A-Za-z0-9_<>,?[\]]+\s+)+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g,
          ]
        : [
            /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
          ];

    for (const regex of regexes) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const symbol = match[1];
        if (!symbol) {
          continue;
        }
        const key = `${safeRel}::${symbol}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        results.push({ symbol, file: safeRel });
        if (results.length >= maxSymbols) {
          break;
        }
      }
      if (results.length >= maxSymbols) {
        break;
      }
    }
  }

  return results;
}

export async function collectStepSymbolEdgeContext(
  worktreePath: string,
  options: {
    targetPaths: string[];
    symbols?: string[];
    maxChars?: number;
    relatedLimit?: number;
    runner?: GarfRunner;
    indexPath?: string;
  },
): Promise<string> {
  const maxChars = options.maxChars ?? 12_000;
  const runner = options.runner ?? defaultGarfRunner;

  let extracted: Array<{ symbol: string; file?: string }> = [];
  if (options.symbols && options.symbols.length > 0) {
    extracted = options.symbols.map((symbol) => ({ symbol }));
  } else {
    extracted = await extractExportedSymbolsFromFiles(
      worktreePath,
      options.targetPaths,
      5,
    );
  }

  if (extracted.length === 0) {
    return "";
  }

  // Ensure Garf index is available (auto-index when garf exists; fail-closed to "" if absent)
  let resolvedIndex: string;
  try {
    resolvedIndex = await resolveGarfIndex(worktreePath, {
      indexPath: options.indexPath,
      autoIndex: true,
      runner,
      timeoutMs: 30_000,
    });
  } catch {
    return "";
  }

  const packets: string[] = [];
  let totalChars = 0;

  for (const item of extracted) {
    const remaining = maxChars - totalChars;
    if (remaining < 1200) {
      break;
    }

    const packet = await getSymbolContextPacket(worktreePath, {
      symbol: item.symbol,
      path: item.file,
      maxChars: Math.min(remaining, 6_000),
      relatedLimit: options.relatedLimit ?? 5,
      indexPath: resolvedIndex,
      runner,
      autoIndex: false,
    });

    if (packet.exitCode === 0 && packet.text.trim()) {
      packets.push(packet.text.trim());
      totalChars += packet.text.length + 2;
    }
  }

  return packets.join("\n\n");
}

async function resolveGarfIndex(
  projectRoot: string,
  options: {
    indexPath?: string;
    autoIndex: boolean;
    runner: GarfRunner;
    timeoutMs: number;
  },
): Promise<string> {
  if (options.indexPath) {
    const abs = path.isAbsolute(options.indexPath)
      ? options.indexPath
      : path.resolve(projectRoot, options.indexPath);
    if (!(await pathExists(abs))) {
      throw new Error(`Missing Garf index at ${options.indexPath}.`);
    }
    return options.indexPath;
  }

  const projectIndexAbs = getProjectGarfIndexPath(projectRoot);
  if (await pathExists(projectIndexAbs)) {
    return normalizeRepoRelativePath(
      path.relative(projectRoot, projectIndexAbs),
    );
  }

  const rootIndexAbs = path.join(projectRoot, "garf-index.json");
  if (await pathExists(rootIndexAbs)) {
    return "garf-index.json";
  }

  if (!options.autoIndex) {
    throw new Error(
      "Missing Garf index. Run: garf index . -o .code-orchestrator/garf-index.json (or pass --auto-index).",
    );
  }

  await fs.mkdir(path.dirname(projectIndexAbs), { recursive: true });
  const targetRel = normalizeRepoRelativePath(
    path.relative(projectRoot, projectIndexAbs),
  );
  const indexRes = await options.runner(
    ["index", ".", "-o", targetRel],
    { cwd: projectRoot, timeoutMs: options.timeoutMs },
  );
  if (indexRes.exitCode !== 0 || !(await pathExists(projectIndexAbs))) {
    throw new Error("Failed to build Garf index.");
  }

  return targetRel;
}

async function resolveSafeSourcePath(
  projectRoot: string,
  requestedPath: string,
): Promise<string> {
  const absolute = resolveSafePath(projectRoot, requestedPath);
  const relative = normalizeRepoRelativePath(path.relative(projectRoot, absolute));
  if (!relative || BLOCKED_SEGMENT_PATTERN.test(relative)) {
    throw new Error(
      `Generated or restricted source path is not supported: ${requestedPath}`,
    );
  }
  const ext = path.extname(relative).toLowerCase();
  if (!ALLOWED_SOURCE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported source extension: ${requestedPath}`);
  }
  await assertNoSymlinkInPath(projectRoot, absolute);
  return relative;
}

async function loadSnapshot(
  projectRoot: string,
  requestedPath: string,
  cache: Map<string, SourceSnapshot>,
): Promise<SourceSnapshot> {
  const safeRelative = await resolveSafeSourcePath(projectRoot, requestedPath);
  const cached = cache.get(safeRelative);
  if (cached) {
    return cached;
  }

  const absolute = path.join(projectRoot, safeRelative);
  const stat = await fs.lstat(absolute).catch(() => undefined);
  if (!stat || !stat.isFile()) {
    throw new Error(`Source file is missing: ${safeRelative}`);
  }
  if (stat.size > MAX_SOURCE_BYTES) {
    throw new Error(
      `Source file is too large for bounded retrieval: ${safeRelative}`,
    );
  }

  const bytes = await fs.readFile(absolute);
  if (bytes.includes(0)) {
    throw new Error(`Binary source is not supported: ${safeRelative}`);
  }

  const hash = crypto
    .createHash("sha256")
    .update(bytes)
    .digest("hex")
    .toUpperCase();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split(/\r\n|\n|\r/);
  if (text.endsWith("\n") || text.endsWith("\r")) {
    lines.pop();
  }

  const snapshot: SourceSnapshot = { path: safeRelative, hash, lines };
  cache.set(safeRelative, snapshot);
  return snapshot;
}

async function verifySnapshotsUnchanged(
  projectRoot: string,
  cache: Map<string, SourceSnapshot>,
): Promise<void> {
  for (const snapshot of cache.values()) {
    const abs = path.join(projectRoot, snapshot.path);
    const bytes = await fs.readFile(abs);
    const currentHash = crypto
      .createHash("sha256")
      .update(bytes)
      .digest("hex")
      .toUpperCase();
    if (currentHash !== snapshot.hash) {
      throw new Error(
        "Source changed during packet assembly; retry. No mixed snapshot returned.",
      );
    }
  }
}

function sortAndDeduplicateEdges(
  edges: z.infer<typeof GarfEdgeSchema>[],
  symbolId: string,
): z.infer<typeof GarfEdgeSchema>[] {
  const sorted = [...edges].sort((a, b) => {
    const rankDiff = edgeRank(a, symbolId) - edgeRank(b, symbolId);
    if (rankDiff !== 0) return rankDiff;
    return (
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.kind.localeCompare(b.kind) ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target)
    );
  });

  const deduped: z.infer<typeof GarfEdgeSchema>[] = [];
  const seen = new Set<string>();
  for (const edge of sorted) {
    const key = `${edge.file}|${edge.line}|${edge.kind}|${edge.source}|${edge.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(edge);
  }
  return deduped;
}

function edgeRank(
  edge: z.infer<typeof GarfEdgeSchema>,
  symbolId: string,
): number {
  const norm = normalizeRepoRelativePath(edge.file);
  if (/(^|\/)(docs?|documents)(\/|$)/i.test(norm) || norm.toLowerCase().endsWith(".md")) {
    return 3;
  }
  if (PRODUCTION_EDGE_KINDS.has(edge.kind)) {
    return 0;
  }
  if (edge.source !== symbolId) {
    return 1;
  }
  return 2;
}

function classifyEdgeDirection(
  normalizedPath: string,
  edge: z.infer<typeof GarfEdgeSchema>,
  symbolId: string,
): "documentation" | "outgoing" | "incoming" | "unresolved" {
  if (
    /(^|\/)(docs?|documents)(\/|$)/i.test(normalizedPath) ||
    normalizedPath.toLowerCase().endsWith(".md")
  ) {
    return "documentation";
  }
  if (edge.source === symbolId) {
    return "outgoing";
  }
  if (edge.target === symbolId) {
    return "incoming";
  }
  return "unresolved";
}

function mergeWindowRanges(ranges: WindowRange[]): WindowRange[] {
  const sorted = [...ranges].sort(
    (a, b) => a.path.localeCompare(b.path) || a.first - b.first,
  );
  const merged: WindowRange[] = [];

  for (const range of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.path === range.path && range.first <= prev.last + 1) {
      prev.last = Math.max(prev.last, range.last);
      prev.priority = Math.min(prev.priority, range.priority);
      continue;
    }
    merged.push({ ...range });
  }

  return merged.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.path.localeCompare(b.path) ||
      a.first - b.first,
  );
}

function renderWindowBlocks(
  mergedRanges: WindowRange[],
  relationshipLines: string[],
  snapshots: Map<string, SourceSnapshot>,
): string[] {
  const blocks: string[] = [];
  let relationshipsEmitted = false;

  for (const range of mergedRanges) {
    if (range.priority > 0 && !relationshipsEmitted && relationshipLines.length > 0) {
      blocks.push(...relationshipLines);
      relationshipsEmitted = true;
    }

    const snapshot = snapshots.get(range.path);
    if (!snapshot) {
      continue;
    }

    const lines: string[] = [
      `\nSource: ${range.path}:${range.first}-${range.last} (partial window; file SHA256 ${snapshot.hash})`,
    ];
    for (let i = range.first; i <= range.last; i++) {
      lines.push(`L${i}: ${snapshot.lines[i - 1] ?? ""}`);
    }
    blocks.push(lines.join("\n"));
  }

  if (!relationshipsEmitted && relationshipLines.length > 0) {
    blocks.push(...relationshipLines);
  }

  return blocks;
}

function renderPacket(input: {
  blocks: string[];
  notices: string[];
  continuation: string;
  maxChars: number;
}): string {
  const header = [
    "# Source context",
    "Status: PARTIAL source windows; not complete symbols or completed investigation.",
    "Relationships are index-limited, not exhaustive; contracts/tests/DI remain unresolved.",
    "Index signatures are navigation only. Missing static callers do not prove disuse.",
    "",
  ].join("\n");

  const footer = `\nExpand: ${input.continuation}\nPacket characters: 0000000000 / ${input.maxChars}.`;
  const omittedNotice =
    "\nOMITTED: output budget excluded lines/metadata; expand explicitly.";

  let available =
    input.maxChars - header.length - footer.length - omittedNotice.length - 1;
  const bodyLines: string[] = [];
  let omitted = false;
  let sourceVisible = false;

  for (const block of [...input.blocks, ...input.notices]) {
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("Source: ")) {
        sourceVisible = false;
      }
      if (/^L\d+:/.test(line) && !sourceVisible) {
        omitted = true;
        continue;
      }
      if (line.length + 1 <= available) {
        bodyLines.push(line);
        available -= line.length + 1;
        if (line.startsWith("Source: ")) {
          sourceVisible = true;
        }
      } else {
        omitted = true;
      }
    }
  }

  let text = header + bodyLines.map((l) => `${l}\n`).join("");
  if (omitted) {
    text += omittedNotice;
  }
  const totalCount = text.length + footer.length;
  return (
    text +
    footer.replace(
      "Packet characters: 0000000000",
      `Packet characters: ${String(totalCount).padStart(10, "0")}`,
    )
  );
}

function formatRangeExpansion(
  relativePath: string,
  startLine: number,
  endLine: number,
): string {
  return `code-orchestrator context --path "${relativePath}" --start ${startLine} --end ${endLine}`;
}

function validateMaxChars(maxChars: number): void {
  if (!Number.isInteger(maxChars) || maxChars < 1200 || maxChars > 100_000) {
    throw new Error("MaxChars must be between 1200 and 100000.");
  }
}

function errorPacketResult(
  error: unknown,
  requestedMaxChars: number,
): ContextPacketResult {
  const safeMax =
    Number.isInteger(requestedMaxChars) &&
    requestedMaxChars >= 1200 &&
    requestedMaxChars <= 100_000
      ? requestedMaxChars
      : 12_000;

  let message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  if (code === "EACCES" || code === "EPERM" || message.length > 1000) {
    message =
      "Source/dependency access failed; retry after resolving access or concurrent writes.";
  }

  return {
    exitCode: 1,
    status: "error",
    text: renderPacket({
      blocks: [`ERROR: ${message}`],
      notices: [],
      continuation:
        "Use --path <relative-source> --start <first> --end <last> or check the Garf index.",
      maxChars: safeMax,
    }),
  };
}
