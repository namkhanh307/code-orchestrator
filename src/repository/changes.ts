import fs from "node:fs/promises";
import path from "node:path";

import type {
  ImplementationResult,
  PatchHunk,
} from "../schemas/implementation.js";

const SAFE_ENV_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SAFE_APPSETTINGS_BASENAMES = new Set([
  "appsettings.example.json",
  "appsettings.sample.json",
]);

export class ScopeViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeViolationError";
  }
}

export class PatchApplicationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchApplicationError";
  }
}

export function normalizeRepoRelativePath(requestedPath: string): string {
  return requestedPath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
}

export function isSensitivePath(relativePath: string): boolean {
  const normalized = normalizeRepoRelativePath(relativePath).toLowerCase();
  if (!normalized) {
    return false;
  }

  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1] ?? "";

  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return !SAFE_ENV_BASENAMES.has(baseName);
  }

  if (
    baseName.endsWith(".pem") ||
    baseName.endsWith(".key") ||
    baseName.endsWith(".pfx") ||
    baseName.endsWith(".p12") ||
    baseName === "id_rsa" ||
    baseName === "id_ed25519"
  ) {
    return true;
  }

  if (
    baseName.startsWith("secrets.") ||
    baseName.startsWith("credentials.")
  ) {
    return true;
  }

  if (
    baseName.endsWith(".json") &&
    (baseName.includes("secret") || baseName.includes("credential"))
  ) {
    return true;
  }

  if (baseName.startsWith("appsettings") && baseName.endsWith(".json")) {
    return !SAFE_APPSETTINGS_BASENAMES.has(baseName);
  }

  return false;
}

export interface ApplyChangesOptions {
  ownedPaths?: string[];
}

export function applyPatchHunks(
  content: string,
  hunks: readonly PatchHunk[],
  filePath: string,
): string {
  if (hunks.length === 0) {
    return content;
  }

  const hasCrlf = content.includes("\r\n");
  let normalized = content.replace(/\r\n/g, "\n");

  for (let index = 0; index < hunks.length; index++) {
    const hunk = hunks[index]!;
    const search = hunk.search.replace(/\r\n/g, "\n");
    if (search.length === 0) {
      throw new PatchApplicationError(
        `Patch hunk #${index + 1} in "${filePath}" has an empty search string.`,
      );
    }

    const firstMatch = normalized.indexOf(search);
    if (firstMatch === -1) {
      throw new PatchApplicationError(
        `Patch hunk #${index + 1} search block not found in "${filePath}".`,
      );
    }

    const secondMatch = normalized.indexOf(search, firstMatch + 1);
    if (secondMatch !== -1) {
      throw new PatchApplicationError(
        `Patch hunk #${index + 1} search block is ambiguous (matched multiple locations) in "${filePath}".`,
      );
    }

    const replace = hunk.replace.replace(/\r\n/g, "\n");
    normalized =
      normalized.slice(0, firstMatch) +
      replace +
      normalized.slice(firstMatch + search.length);
  }

  return hasCrlf ? normalized.replace(/\n/g, "\r\n") : normalized;
}

export async function applyChanges(
  repositoryRoot: string,
  implementation: ImplementationResult,
  options: ApplyChangesOptions = {},
): Promise<void> {
  const ownedPaths = options.ownedPaths;
  const stagedContent = new Map<string, string | null>();
  const validated: Array<{
    operation: "create" | "update" | "patch" | "delete";
    absolutePath: string;
    content?: string;
  }> = [];

  for (const change of implementation.changes) {
    const absolutePath = resolveSafePath(repositoryRoot, change.path);
    await assertNoSymlinkInPath(repositoryRoot, absolutePath);

    if (ownedPaths !== undefined) {
      if (ownedPaths.length === 0) {
        throw new ScopeViolationError(
          `Path "${change.path}" cannot be modified because the active step declared empty ownedPaths ([]). Expand scope via \`--allow-path <path> --approve\` if writes are required.`,
        );
      }
      assertPathWithinOwnedPaths(change.path, ownedPaths);
    }

    if (change.operation === "delete") {
      stagedContent.set(absolutePath, null);
      validated.push({
        operation: "delete",
        absolutePath,
      });
      continue;
    }

    if (change.operation === "patch") {
      let baseContent: string;
      if (stagedContent.has(absolutePath)) {
        const staged = stagedContent.get(absolutePath);
        if (staged === null || staged === undefined) {
          throw new PatchApplicationError(
            `Cannot patch "${change.path}": file was deleted earlier in the batch.`,
          );
        }
        baseContent = staged;
      } else {
        try {
          baseContent = await fs.readFile(absolutePath, "utf8");
        } catch (error) {
          const code =
            error && typeof error === "object" && "code" in error
              ? String(error.code)
              : "";
          if (code === "ENOENT") {
            throw new PatchApplicationError(
              `Cannot patch "${change.path}": target file does not exist.`,
            );
          }
          throw error;
        }
      }

      const patchedContent = applyPatchHunks(
        baseContent,
        change.hunks,
        change.path,
      );
      stagedContent.set(absolutePath, patchedContent);
      validated.push({
        operation: "patch",
        absolutePath,
        content: patchedContent,
      });
      continue;
    }

    stagedContent.set(absolutePath, change.content);
    validated.push({
      operation: change.operation,
      absolutePath,
      content: change.content,
    });
  }

  for (const entry of validated) {
    if (entry.operation === "delete") {
      await fs.rm(entry.absolutePath, { force: true });
      continue;
    }

    await fs.mkdir(path.dirname(entry.absolutePath), {
      recursive: true,
    });

    await fs.writeFile(entry.absolutePath, entry.content ?? "", "utf8");
  }
}

export function resolveSafePath(
  repositoryRoot: string,
  requestedPath: string,
): string {
  if (requestedPath.includes("\0")) {
    throw new Error(`Invalid path containing null byte: ${requestedPath}`);
  }

  if (path.isAbsolute(requestedPath)) {
    throw new Error(
      `Absolute paths are not allowed: ${requestedPath}`,
    );
  }

  if (requestedPath.includes(":")) {
    throw new Error(
      `Colon or drive-qualified paths are not allowed: ${requestedPath}`,
    );
  }

  const normalizedRoot = path.resolve(repositoryRoot);
  const resolvedPath = path.resolve(normalizedRoot, requestedPath);

  const relativePath = path.relative(normalizedRoot, resolvedPath);

  if (
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(
      `Path escapes repository root: ${requestedPath}`,
    );
  }

  if (
    relativePath === ".git" ||
    relativePath.startsWith(`.git${path.sep}`)
  ) {
    throw new Error("Agents cannot modify the .git directory.");
  }

  if (isSensitivePath(relativePath)) {
    throw new Error(
      `Sensitive files cannot be accessed or modified: ${requestedPath}`,
    );
  }

  return resolvedPath;
}

export async function assertNoSymlinkInPath(
  repositoryRoot: string,
  resolvedPath: string,
): Promise<void> {
  const normalizedRoot = path.resolve(repositoryRoot);
  const relative = path.relative(normalizedRoot, path.resolve(resolvedPath));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return;
  }

  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = normalizedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Linked paths (symlinks/junctions) are not allowed: ${relative}`,
        );
      }
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      if (code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
}

export function assertPathWithinOwnedPaths(
  relativePath: string,
  ownedPaths: string[],
): void {
  const normPath = normalizeRepoRelativePath(relativePath);
  const matched = ownedPaths.some((owned) => {
    const normOwned = normalizeRepoRelativePath(owned);
    if (!normOwned) {
      return false;
    }
    return normPath === normOwned || normPath.startsWith(`${normOwned}/`);
  });

  if (!matched) {
    throw new ScopeViolationError(
      `Path "${relativePath}" is outside declared step ownedPaths (${ownedPaths.join(", ")}).`,
    );
  }
}
