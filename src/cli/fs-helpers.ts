import fs from "node:fs/promises";
import path from "node:path";

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function copyFileIfMissing(
  sourcePath: string,
  destinationPath: string,
): Promise<boolean> {
  if (await pathExists(destinationPath)) {
    return false;
  }
  await fs.mkdir(path.dirname(destinationPath), { recursive: true });
  await fs.copyFile(sourcePath, destinationPath);
  return true;
}

export interface SyncDirectoryOptions {
  overwriteExisting: boolean;
}

/**
 * Copies immediate subdirectories/files from `sourceDir` into `destinationDir`.
 * When `overwriteExisting` is false, existing entries in `destinationDir` are preserved.
 * When `overwriteExisting` is true, matching entries are replaced while unrelated entries in `destinationDir` remain untouched.
 */
export async function copyDirectoryEntries(
  sourceDir: string,
  destinationDir: string,
  options: SyncDirectoryOptions,
): Promise<string[]> {
  if (!(await pathExists(sourceDir))) {
    return [];
  }

  await fs.mkdir(destinationDir, { recursive: true });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  const copied: string[] = [];

  for (const entry of entries) {
    const srcEntry = path.join(sourceDir, entry.name);
    const destEntry = path.join(destinationDir, entry.name);
    const exists = await pathExists(destEntry);

    if (exists && !options.overwriteExisting) {
      continue;
    }

    if (exists && options.overwriteExisting) {
      await fs.rm(destEntry, { recursive: true, force: true });
    }

    await fs.cp(srcEntry, destEntry, { recursive: true });
    copied.push(entry.name);
  }

  return copied;
}
