import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";

import {
  assertNoSymlinkInPath,
  isSensitivePath,
  normalizeRepoRelativePath,
  resolveSafePath,
} from "./changes.js";

const INCLUDED_PATTERNS = [
  "**/*.ts",
  "**/*.tsx",
  "**/*.js",
  "**/*.jsx",
  "**/*.css",
  "**/*.scss",
  "**/*.less",
  "**/*.html",
  "**/*.xml",
  "**/*.cs",
  "**/*.csproj",
  "**/*.sln",
  "**/*.razor",
  "**/*.cshtml",
  "**/*.sql",
  "**/*.sh",
  "**/*.ps1",
  "**/*.json",
  "**/*.md",
  "**/*.yml",
  "**/*.yaml",
];

const IGNORED_PATTERNS = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/bin/**",
  "**/obj/**",
  "**/.git/**",
  "**/.next/**",
  "**/coverage/**",
  "**/*.min.js",
  "**/package-lock.json",
  "**/.worktrees/**",
  "**/.code-orchestrator/memory.json",
  "**/.code-orchestrator/memory/**",
  "**/.code-orchestrator/plans/**",
  "**/.code-orchestrator/runs/**",
  "**/.code-orchestrator/garf-index.json",
  "**/garf-index.json",
];

const ANCHOR_FILES = new Set([
  "agents.md",
  "package.json",
  "tsconfig.json",
]);

export interface RepositoryContext {
  root: string;
  files: string[];
  content: string;
  truncated: boolean;
}

export interface ScopedContextOptions {
  maxCharacters: number;
  focusPaths: string[];
  priorityPaths?: string[];
  maxTreeCharacters?: number;
}

type ReadSafeFileResult =
  | { status: "ok"; content: string }
  | { status: "too_large" }
  | { status: "skip" };

export async function collectRepositoryContext(
  repositoryPath: string,
  maxCharacters: number,
): Promise<RepositoryContext> {
  const safeFiles = await discoverSafeFiles(repositoryPath);

  safeFiles.sort((left, right) => {
    return scoreFile(left) - scoreFile(right) || left.localeCompare(right);
  });

  const sections: string[] = [];
  const includedFiles: string[] = [];
  let currentLength = 0;
  let truncated = false;

  for (const relativePath of safeFiles) {
    const readResult = await readSafeTextFile(
      repositoryPath,
      relativePath,
      maxCharacters - currentLength,
    );
    if (readResult.status === "too_large") {
      truncated = true;
      continue;
    }
    if (readResult.status === "skip") {
      continue;
    }

    const section = formatFileSection(relativePath, readResult.content);

    if (currentLength + section.length > maxCharacters) {
      truncated = true;
      continue;
    }

    sections.push(section);
    includedFiles.push(relativePath);
    currentLength += section.length;
  }

  return {
    root: repositoryPath,
    files: includedFiles,
    content: sections.join("\n"),
    truncated,
  };
}

export async function collectScopedRepositoryContext(
  repositoryPath: string,
  options: ScopedContextOptions,
): Promise<RepositoryContext> {
  const normalizedPriority = normalizeFocusList(options.priorityPaths ?? []);
  const normalizedFocus = normalizeFocusList([
    ...normalizedPriority,
    ...options.focusPaths,
  ]);

  if (normalizedFocus.length === 0) {
    return collectRepositoryContext(repositoryPath, options.maxCharacters);
  }

  const safeFiles = (await discoverSafeFiles(repositoryPath)).map((file) =>
    normalizeRepoRelativePath(file),
  );
  const explicitFocusFiles = await discoverExplicitFocusFiles(
    repositoryPath,
    normalizedFocus,
  );
  const allKnownFiles = Array.from(
    new Set([...safeFiles, ...explicitFocusFiles]),
  );

  const tier0 = orderTierFiles(
    allKnownFiles.filter((file) =>
      normalizedPriority.some((focus) => matchesFocusPath(file, focus)),
    ),
    normalizedPriority,
  );
  const tier0Set = new Set(tier0);

  const prioritySet = new Set(normalizedPriority);
  const remainingFocusEntries = normalizedFocus.filter(
    (entry) => !prioritySet.has(entry),
  );
  const tier1 = orderTierFiles(
    allKnownFiles.filter(
      (file) =>
        !tier0Set.has(file) &&
        remainingFocusEntries.some((focus) => matchesFocusPath(file, focus)),
    ),
    remainingFocusEntries,
  );
  const tier01Set = new Set([...tier0, ...tier1]);

  const tier2 = allKnownFiles
    .filter(
      (file) =>
        !tier01Set.has(file) && ANCHOR_FILES.has(file.toLowerCase()),
    )
    .sort(
      (left, right) => scoreFile(left) - scoreFile(right) || left.localeCompare(right),
    );

  const orderedFocusedFiles = [...tier0, ...tier1, ...tier2];
  const orderedFocusedSet = new Set(orderedFocusedFiles);

  const alphabeticalAll = [...allKnownFiles].sort((a, b) => a.localeCompare(b));
  const maxTreeChars = Math.min(
    options.maxTreeCharacters ?? 8_000,
    Math.max(500, Math.floor(options.maxCharacters * 0.25)),
  );
  const treePaths =
    estimateTreeLength(alphabeticalAll) <= maxTreeChars
      ? alphabeticalAll
      : [
          ...orderedFocusedFiles,
          ...alphabeticalAll.filter((file) => !orderedFocusedSet.has(file)),
        ];
  const treeSection = buildFileTreeSection(treePaths, maxTreeChars);

  const sections: string[] = [treeSection];
  const includedFiles: string[] = [];
  let currentLength = treeSection.length;
  let truncated = false;

  for (const relativePath of orderedFocusedFiles) {
    const readResult = await readSafeTextFile(
      repositoryPath,
      relativePath,
      options.maxCharacters - currentLength,
    );
    if (readResult.status === "too_large") {
      truncated = true;
      continue;
    }
    if (readResult.status === "skip") {
      continue;
    }

    const section = formatFileSection(relativePath, readResult.content);
    if (currentLength + section.length > options.maxCharacters) {
      truncated = true;
      continue;
    }

    sections.push(section);
    includedFiles.push(relativePath);
    currentLength += section.length;
  }

  return {
    root: repositoryPath,
    files: includedFiles,
    content: sections.join("\n"),
    truncated,
  };
}

function normalizeFocusList(paths: readonly string[]): string[] {
  return Array.from(
    new Set(
      paths
        .map((item) => normalizeRepoRelativePath(item))
        .filter((item) => Boolean(item) && item !== "."),
    ),
  );
}

function matchesFocusPath(normFile: string, focus: string): boolean {
  return normFile === focus || normFile.startsWith(`${focus}/`);
}

function orderTierFiles(
  candidates: readonly string[],
  focusEntries: readonly string[],
): string[] {
  if (candidates.length === 0 || focusEntries.length === 0) {
    return [];
  }

  const exactIndex = new Map<string, number>();
  for (let index = 0; index < focusEntries.length; index++) {
    const entry = focusEntries[index]!;
    if (!exactIndex.has(entry)) {
      exactIndex.set(entry, index);
    }
  }

  const exactMatches: string[] = [];
  const buckets = new Map<string, string[]>();
  for (const entry of focusEntries) {
    buckets.set(entry, []);
  }

  for (const candidate of candidates) {
    if (exactIndex.has(candidate)) {
      exactMatches.push(candidate);
      continue;
    }
    const owner = focusEntries.find((entry) => matchesFocusPath(candidate, entry));
    if (owner) {
      buckets.get(owner)?.push(candidate);
    }
  }

  exactMatches.sort((left, right) => {
    const leftIdx = exactIndex.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightIdx = exactIndex.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftIdx - rightIdx || left.localeCompare(right);
  });

  const nonEmptyBuckets: string[][] = [];
  for (const entry of focusEntries) {
    const items = buckets.get(entry);
    if (items && items.length > 0) {
      items.sort(
        (left, right) =>
          scoreScopedFile(left) - scoreScopedFile(right) ||
          left.localeCompare(right),
      );
      nonEmptyBuckets.push(items);
    }
  }

  const interleaved: string[] = [];
  let round = 0;
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const bucket of nonEmptyBuckets) {
      if (round < bucket.length) {
        interleaved.push(bucket[round]!);
        if (round + 1 < bucket.length) {
          remaining = true;
        }
      }
    }
    round += 1;
  }

  return [...exactMatches, ...interleaved];
}

function isExcludedFocusPath(relativePath: string): boolean {
  const norm = normalizeRepoRelativePath(relativePath).toLowerCase();
  if (!norm) {
    return true;
  }

  const segments = norm.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (
      seg === ".git" ||
      seg === "node_modules" ||
      seg === ".worktrees" ||
      seg === ".next"
    ) {
      return true;
    }
    if (seg === ".code-orchestrator" && i + 1 < segments.length) {
      const next = segments[i + 1]!;
      if (
        next === "runs" ||
        next === "plans" ||
        next === "memory" ||
        next === "memory.json" ||
        next === "garf-index.json"
      ) {
        return true;
      }
    }
  }

  const baseName = segments[segments.length - 1] ?? "";
  if (
    baseName === "garf-index.json" ||
    baseName === "package-lock.json" ||
    baseName.endsWith(".min.js")
  ) {
    return true;
  }

  return isSensitivePath(norm);
}

async function discoverExplicitFocusFiles(
  repositoryPath: string,
  focusPaths: readonly string[],
): Promise<string[]> {
  const discovered = new Set<string>();

  for (const rawFocus of focusPaths) {
    const normFocus = normalizeRepoRelativePath(rawFocus);
    if (!normFocus || normFocus === ".") {
      continue;
    }

    let absolutePath: string;
    try {
      absolutePath = resolveSafePath(repositoryPath, normFocus);
      await assertNoSymlinkInPath(repositoryPath, absolutePath);
    } catch {
      continue;
    }

    const stat = await fs.lstat(absolutePath).catch(() => undefined);
    if (!stat || stat.isSymbolicLink()) {
      continue;
    }

    if (stat.isFile()) {
      if (!isExcludedFocusPath(normFocus)) {
        discovered.add(normFocus);
      }
      continue;
    }

    if (
      stat.isDirectory() &&
      normFocus.split("/").some((seg) => seg.startsWith(".") && seg !== ".")
    ) {
      const innerFiles = await fg(INCLUDED_PATTERNS, {
        cwd: absolutePath,
        ignore: IGNORED_PATTERNS,
        onlyFiles: true,
        unique: true,
        dot: true,
        followSymbolicLinks: false,
      });

      for (const rel of innerFiles) {
        const repoRel = normalizeRepoRelativePath(
          path.posix.join(normFocus, rel.replace(/\\/g, "/")),
        );
        if (!repoRel || isExcludedFocusPath(repoRel)) {
          continue;
        }
        try {
          const resolved = resolveSafePath(repositoryPath, repoRel);
          await assertNoSymlinkInPath(repositoryPath, resolved);
          discovered.add(repoRel);
        } catch {
          // Skip invalid, traversing, or sensitive entries.
        }
      }
    }
  }

  return Array.from(discovered);
}

async function discoverSafeFiles(repositoryPath: string): Promise<string[]> {
  const files = await fg(INCLUDED_PATTERNS, {
    cwd: repositoryPath,
    ignore: IGNORED_PATTERNS,
    onlyFiles: true,
    unique: true,
    dot: false,
    followSymbolicLinks: false,
  });

  return files.filter((relativePath) => !isSensitivePath(relativePath));
}

async function readSafeTextFile(
  repositoryPath: string,
  relativePath: string,
  maxRemainingCharacters?: number,
): Promise<ReadSafeFileResult> {
  let absolutePath: string;
  try {
    absolutePath = resolveSafePath(repositoryPath, relativePath);
    await assertNoSymlinkInPath(repositoryPath, absolutePath);
  } catch {
    return { status: "skip" };
  }

  const stat = await fs.lstat(absolutePath).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { status: "skip" };
  }

  if (
    maxRemainingCharacters !== undefined &&
    stat.size > Math.max(0, maxRemainingCharacters) * 3
  ) {
    return { status: "too_large" };
  }

  const content = await fs.readFile(absolutePath, "utf8");
  if (content.includes("\0")) {
    return { status: "skip" };
  }
  return { status: "ok", content };
}

function formatFileSection(relativePath: string, content: string): string {
  return [
    `===== FILE: ${relativePath} =====`,
    content,
    `===== END FILE: ${relativePath} =====`,
    "",
  ].join("\n");
}

function estimateTreeLength(paths: readonly string[]): number {
  const header = "===== REPOSITORY FILE TREE (paths only) =====";
  const footer = "===== END REPOSITORY FILE TREE =====";
  let length = header.length + footer.length + 2;
  for (const filePath of paths) {
    length += filePath.length + 3;
  }
  return length;
}

function buildFileTreeSection(
  sortedPaths: string[],
  maxChars: number,
): string {
  const header = "===== REPOSITORY FILE TREE (paths only) =====";
  const footer = "===== END REPOSITORY FILE TREE =====";
  const lines: string[] = [header];
  let length = header.length + footer.length + 2;
  let omitted = 0;

  for (const filePath of sortedPaths) {
    const nextLine = `- ${filePath}`;
    if (length + nextLine.length + 1 > maxChars) {
      omitted += 1;
      continue;
    }
    lines.push(nextLine);
    length += nextLine.length + 1;
  }

  if (omitted > 0) {
    lines.push(`... (${omitted} additional path(s) omitted)`);
  }
  lines.push(footer, "");
  return lines.join("\n");
}

function scoreScopedFile(file: string): number {
  const normalized = file.replace(/\\/g, "/").toLowerCase();
  const baseName = path.posix.basename(normalized);

  if (baseName.includes("readme")) return 14;
  if (normalized.startsWith("docs/superpowers/plans/")) return 16;

  const isTestFile =
    normalized.startsWith("tests/") ||
    normalized.includes("/tests/") ||
    normalized.includes(".test.") ||
    normalized.includes(".spec.") ||
    normalized.includes("__tests__");

  if (
    normalized.endsWith(".ts") ||
    normalized.endsWith(".tsx") ||
    normalized.endsWith(".js") ||
    normalized.endsWith(".jsx") ||
    normalized.endsWith(".cs") ||
    normalized.endsWith(".sql") ||
    normalized.endsWith(".razor") ||
    normalized.endsWith(".cshtml")
  ) {
    return isTestFile ? 8 : 4;
  }

  if (
    normalized.endsWith(".csproj") ||
    normalized.endsWith(".sln") ||
    normalized.endsWith(".json") ||
    normalized.endsWith(".yml") ||
    normalized.endsWith(".yaml") ||
    normalized.endsWith(".xml")
  ) {
    return 6;
  }

  if (
    normalized.endsWith(".css") ||
    normalized.endsWith(".scss") ||
    normalized.endsWith(".less") ||
    normalized.endsWith(".html")
  ) {
    return 7;
  }

  if (normalized.endsWith(".md")) {
    return 10;
  }

  return 12;
}

function scoreFile(file: string): number {
  const normalized = file.replace(/\\/g, "/").toLowerCase();

  if (normalized === "agents.md") return 0;
  if (normalized === "package.json" || normalized === "tsconfig.json") return 1;
  if (normalized.endsWith(".csproj")) return 2;
  if (normalized.includes("readme")) return 3;
  if (normalized.includes("architecture")) return 4;
  if (normalized.startsWith("src/")) return 5;
  if (normalized.startsWith("templates/")) return 8;
  if (normalized.startsWith("tests/") || normalized.includes("test")) return 12;
  if (normalized.startsWith("docs/superpowers/plans/")) return 30;
  if (normalized.startsWith("docs/")) return 22;

  return 10;
}
