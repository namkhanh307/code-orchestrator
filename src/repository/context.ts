import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";

import { isSensitivePath } from "./changes.js";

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
];

export interface RepositoryContext {
  root: string;
  files: string[];
  content: string;
  truncated: boolean;
}

export async function collectRepositoryContext(
  repositoryPath: string,
  maxCharacters: number,
): Promise<RepositoryContext> {
  const files = await fg(INCLUDED_PATTERNS, {
    cwd: repositoryPath,
    ignore: IGNORED_PATTERNS,
    onlyFiles: true,
    unique: true,
    dot: false,
    followSymbolicLinks: false,
  });

  const safeFiles = files.filter((relativePath) => !isSensitivePath(relativePath));

  safeFiles.sort((left, right) => {
    return scoreFile(left) - scoreFile(right) || left.localeCompare(right);
  });

  const sections: string[] = [];
  const includedFiles: string[] = [];
  let currentLength = 0;
  let truncated = false;

  for (const relativePath of safeFiles) {
    const absolutePath = path.join(repositoryPath, relativePath);
    const stat = await fs.lstat(absolutePath).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }

    const content = await fs.readFile(absolutePath, "utf8");
    if (content.includes("\0")) {
      continue;
    }

    const section = [
      `===== FILE: ${relativePath} =====`,
      content,
      `===== END FILE: ${relativePath} =====`,
      "",
    ].join("\n");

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
