import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** What `qp-updater` writes to `<dataDir>/updates/status.json` on every transition. */
export function writeUpdaterStatus(
  updatesDir: string,
  status: { state: string; version: string; at: number; message?: string },
): void {
  mkdirSync(updatesDir, { recursive: true });
  writeFileSync(
    path.join(updatesDir, "status.json"),
    JSON.stringify({
      schema_version: 1,
      state: status.state,
      target_version: status.version,
      updated_at: new Date(status.at).toISOString(),
      message: status.message ?? null,
    }),
  );
}
