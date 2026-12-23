import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";

/**
 * Crash-safe file replacement: the data goes to a private temp file in the same directory, is fsynced (best
 * effort) and then renamed over the target. Readers therefore see either the old or the new content, never a
 * partially written file. The temp file is removed again if anything fails.
 */

/** File system subset used by {@link atomicWriteFile} (injectable for tests). */
export type AtomicWriteFs = Pick<typeof nodeFs, "open" | "rename" | "unlink">;

export interface AtomicWriteOptions {
  /** File mode of the new file (default `0o644`); enforced with `chmod` on POSIX (the umask may mask bits). */
  mode?: number;
  fs?: AtomicWriteFs;
  platform?: NodeJS.Platform;
  /** Retries of the final `rename` on Windows (virus scanners / indexers briefly lock files). Default 5. */
  renameRetries?: number;
}

const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function atomicWriteFile(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const fs = options.fs ?? nodeFs;
  const win = (options.platform ?? process.platform) === "win32";
  const mode = options.mode ?? 0o644;
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: nodeFs.FileHandle | undefined;
  try {
    handle = await fs.open(tmp, "wx", mode);
    await handle.writeFile(data);
    if (!win) await handle.chmod(mode);
    try {
      await handle.sync();
    } catch {
      /* fsync is best effort (not supported on every file system) */
    }
    await handle.close();
    handle = undefined;
    await renameWithRetry(fs, tmp, file, win ? (options.renameRetries ?? 5) : 0);
  } catch (e) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}

async function renameWithRetry(fs: AtomicWriteFs, from: string, to: string, retries: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (attempt >= retries || code === undefined || !RETRYABLE_RENAME.has(code)) throw e;
      await sleep(20 * (attempt + 1));
    }
  }
}
