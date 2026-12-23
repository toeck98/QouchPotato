import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeFsPromises from "node:fs/promises";
import path from "node:path";
import { type AtomicWriteFs, atomicWriteFile } from "./atomic-write.js";

/**
 * Stable appliance identity (`instance_id`, a UUID v4): generated once and stored in
 * `<dataDir>/state/instance-id`, then reused across restarts and updates. Clients (UIs, the Home Assistant
 * integration) use it to recognise the same box after IP or host name changes. Not a secret.
 */

export const INSTANCE_ID_FILE_NAME = "instance-id";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True for a lower-case RFC 4122 UUID v4 (the format `randomUUID()` produces). */
export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

/** `<stateDir>/instance-id`. */
export function instanceIdPath(stateDir: string): string {
  return path.join(stateDir, INSTANCE_ID_FILE_NAME);
}

export type InstanceIdSource = "file" | "generated" | "ephemeral";

export interface InstanceIdResult {
  id: string;
  source: InstanceIdSource;
  /** Non-fatal problems (unreadable/invalid file replaced, persisting failed → ephemeral id). */
  warnings: string[];
}

export interface LoadOrCreateInstanceIdOptions {
  fs?: AtomicWriteFs & Pick<typeof nodeFsPromises, "readFile" | "mkdir">;
  generate?: () => string;
  platform?: NodeJS.Platform;
}

/**
 * Reads the stored id or generates and atomically persists a new one. Never throws: if the file cannot be
 * written the generated id is returned as `ephemeral` (with a warning) so the daemon still starts.
 */
export async function loadOrCreateInstanceId(
  file: string,
  options: LoadOrCreateInstanceIdOptions = {},
): Promise<InstanceIdResult> {
  const fs = options.fs ?? nodeFsPromises;
  const warnings: string[] = [];
  try {
    const stored = String(await fs.readFile(file, "utf8")).trim();
    if (isInstanceId(stored)) return { id: stored, source: "file", warnings };
    warnings.push(`ignoring invalid instance id in ${file}; generating a new one`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      warnings.push(`cannot read ${file} (${(e as Error).message}); generating a new instance id`);
    }
  }
  const id = (options.generate ?? randomUUID)();
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await atomicWriteFile(file, `${id}\n`, {
      fs,
      mode: 0o644,
      ...(options.platform ? { platform: options.platform } : {}),
    });
    return { id, source: "generated", warnings };
  } catch (e) {
    warnings.push(`cannot persist the instance id to ${file} (${(e as Error).message}); using an ephemeral id`);
    return { id, source: "ephemeral", warnings };
  }
}

/** Synchronous read of an already persisted id (`null` if missing or invalid). Never writes. */
export function readInstanceIdSync(file: string, fs: Pick<typeof nodeFs, "readFileSync"> = nodeFs): string | null {
  try {
    const stored = String(fs.readFileSync(file, "utf8")).trim();
    return isInstanceId(stored) ? stored : null;
  } catch {
    return null;
  }
}
