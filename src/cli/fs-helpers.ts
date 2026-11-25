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

export async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const rand = Math.random().toString(36).slice(2, 8);
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${rand}`;

  try {
    await fs.writeFile(tempPath, content, "utf8");
    await renameWithWindowsRetry(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function renameWithWindowsRetry(
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(sourcePath, destinationPath);
      return;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      if ((code === "EPERM" || code === "EACCES") && attempt < maxAttempts) {
        await delay(25 * attempt);
        continue;
      }
      throw error;
    }
  }
}

export interface FileLockOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
}

export async function withFileLock<T>(
  lockFilePath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryDelayMs = options.retryDelayMs ?? 25;
  await fs.mkdir(path.dirname(lockFilePath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let handle: fs.FileHandle | undefined;

  while (!handle) {
    try {
      handle = await fs.open(lockFilePath, "wx");
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }) +
          "\n",
        "utf8",
      );
      await handle.close();
      handle = undefined;
      break;
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = undefined;
      }
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      if (code === "EEXIST") {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for file lock: ${lockFilePath}`,
          );
        }
        await delay(retryDelayMs);
        continue;
      }
      throw error;
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lockFilePath, { force: true }).catch(() => undefined);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
