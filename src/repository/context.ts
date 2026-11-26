import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";

import { isSensitivePath, normalizeRepoRelativePath } from "./changes.js";

const INCLUDED_PATTERNS = [
  "**/*.ts",
  "**/*.tsx",
  "**/*.js",
  "**/*.jsx",
  "**/*.css",
  "**/*.scss",
  "**/*.less",
  "**/*.cs",
  "**/*.csproj",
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
  maxTreeCharacters?: number;
}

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
    const content = await readSafeTextFile(repositoryPath, relativePath);
    if (content === undefined) {
      continue;
    }

    const section = formatFileSection(relativePath, content);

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
  const normalizedFocus = Array.from(
    new Set(
      options.focusPaths
        .map((item) => normalizeRepoRelativePath(item))
        .filter(Boolean),
    ),
  );

  if (normalizedFocus.length === 0) {
    return collectRepositoryContext(repositoryPath, options.maxCharacters);
  }

  const safeFiles = await discoverSafeFiles(repositoryPath);
  const sortedForTree = [...safeFiles].sort((a, b) => a.localeCompare(b));
  const maxTreeChars = Math.min(
    options.maxTreeCharacters ?? 8_000,
    Math.max(500, Math.floor(options.maxCharacters * 0.25)),
  );
  const treeSection = buildFileTreeSection(sortedForTree, maxTreeChars);

  const focusedFiles = safeFiles.filter((file) => {
    const normFile = normalizeRepoRelativePath(file);
    const lower = normFile.toLowerCase();
    if (ANCHOR_FILES.has(lower)) {
      return true;
    }
    return normalizedFocus.some(
      (focus) => normFile === focus || normFile.startsWith(`${focus}/`),
    );
  });

  focusedFiles.sort((left, right) => {
    const leftAnchor = ANCHOR_FILES.has(normalizeRepoRelativePath(left).toLowerCase()) ? 1 : 0;
    const rightAnchor = ANCHOR_FILES.has(normalizeRepoRelativePath(right).toLowerCase()) ? 1 : 0;
    if (leftAnchor !== rightAnchor) {
      return leftAnchor - rightAnchor;
    }
    return scoreFile(left) - scoreFile(right) || left.localeCompare(right);
  });

  const sections: string[] = [treeSection];
  const includedFiles: string[] = [];
  let currentLength = treeSection.length;
  let truncated = false;

  for (const relativePath of focusedFiles) {
    const content = await readSafeTextFile(repositoryPath, relativePath);
    if (content === undefined) {
      continue;
    }

    const section = formatFileSection(relativePath, content);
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
): Promise<string | undefined> {
  const absolutePath = path.join(repositoryPath, relativePath);
  const stat = await fs.lstat(absolutePath).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return undefined;
  }

  const content = await fs.readFile(absolutePath, "utf8");
  if (content.includes("\0")) {
    return undefined;
  }
  return content;
}

function formatFileSection(relativePath: string, content: string): string {
  return [
    `===== FILE: ${relativePath} =====`,
    content,
    `===== END FILE: ${relativePath} =====`,
    "",
  ].join("\n");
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
