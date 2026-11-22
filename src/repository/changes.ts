import fs from "node:fs/promises";
import path from "node:path";

import type { ImplementationResult } from "../schemas/implementation.js";

export async function applyChanges(
  repositoryRoot: string,
  implementation: ImplementationResult,
): Promise<void> {
  for (const change of implementation.changes) {
    const absolutePath = resolveSafePath(repositoryRoot, change.path);

    if (change.operation === "delete") {
      await fs.rm(absolutePath, { force: true });
      continue;
    }

    await fs.mkdir(path.dirname(absolutePath), {
      recursive: true,
    });

    await fs.writeFile(absolutePath, change.content, "utf8");
  }
}

export function resolveSafePath(
  repositoryRoot: string,
  requestedPath: string,
): string {
  if (path.isAbsolute(requestedPath)) {
    throw new Error(
      `Absolute paths are not allowed: ${requestedPath}`,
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

  return resolvedPath;
}
