/**
 * Test isolation for the data directory (API token file, secrets, settings, logs): every test file gets its own
 * temporary config/home directory, so `createDaemon()` never reads or writes the developer's real
 * `~/.config/qouchpotato`. Env overrides that would point the daemon elsewhere are removed, and daily log files
 * stay off unless a test enables them explicitly.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const root = mkdtempSync(path.join(tmpdir(), "qp-test-home-"));
process.env["HOME"] = root;
process.env["USERPROFILE"] = root;
process.env["XDG_CONFIG_HOME"] = path.join(root, ".config");
process.env["LOCALAPPDATA"] = path.join(root, "AppData", "Local");
process.env["ProgramData"] = path.join(root, "ProgramData");
process.env["QOUCHPOTATO_LOG_FILE"] = "0";
for (const name of [
  "QOUCHPOTATO_API_TOKEN",
  "QOUCHPOTATO_CONFIG",
  "QOUCHPOTATO_DATA_DIR",
  "QOUCHPOTATO_INSTALL_MODE",
  "QOUCHPOTATO_INSTALL_DIR",
  "QOUCHPOTATO_LOG_LEVEL",
  "QOUCHPOTATO_JELLYFIN_API_KEY",
  "QOUCHPOTATO_MQTT_PASSWORD",
  "QOUCHPOTATO_HYPERION_TOKEN",
]) {
  delete process.env[name];
}

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
