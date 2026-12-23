/**
 * Test isolation for the generated API token file: every test file gets its own temporary config/home
 * directory, so `createDaemon()` never reads or writes the developer's real `~/.config/qouchpotato/secrets`.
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
delete process.env["QOUCHPOTATO_API_TOKEN"];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
