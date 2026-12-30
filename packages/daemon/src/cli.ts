import { INSTALL_MODES, type InstallMode, isInstallMode } from "./core/install-context.js";

/**
 * Argument parsing of the `qouchpotato-daemon` CLI (kept free of side effects so it can be unit tested; `main.ts`
 * runs the daemon as soon as it is imported).
 *
 * - `qouchpotato-daemon [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>] [--simulate]`
 * - `qouchpotato-daemon open` (start menu / desktop shortcut: start the daemon if needed, show the launcher)
 * - `qouchpotato-daemon repair [--data-dir <dir>] [--install-mode <system|user|dev>] [--json]`
 */

export type CliCommand = "run" | "repair" | "open";

export interface CliArgs {
  /** Sub command; omitted = run the daemon. */
  command?: CliCommand;
  configPath?: string;
  dataDir?: string;
  installMode?: InstallMode;
  simulate?: boolean;
  help?: boolean;
  /** `repair --json`: print the summary as JSON. */
  json?: boolean;
}

export const USAGE = [
  "Usage: qouchpotato-daemon [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>] [--simulate]",
  "       qouchpotato-daemon open [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>]",
  "       qouchpotato-daemon repair [--data-dir <dir>] [--install-mode <system|user|dev>] [--json]",
].join("\n");

/** Flags accepted by `repair` (everything else is rejected so typos do not silently repair the wrong place). */
const REPAIR_FLAGS = new Set(["--data-dir", "--install-mode", "--help", "-h", "--json"]);

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {};
  let start = 0;
  if (argv[0] === "repair" || argv[0] === "open") {
    out.command = argv[0];
    start = 1;
  }
  const repair = out.command === "repair";
  const value = (flag: string, i: number, what: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} requires ${what}`);
    return v;
  };
  const setMode = (v: string): void => {
    if (!isInstallMode(v)) throw new Error(`--install-mode must be one of ${INSTALL_MODES.join(", ")} (got "${v}")`);
    out.installMode = v;
  };
  for (let i = start; i < argv.length; i++) {
    const a = argv[i] as string;
    if (repair && a.startsWith("-") && !REPAIR_FLAGS.has(a.split("=", 1)[0] as string)) {
      throw new Error(`${a} is not supported by "repair"`);
    }
    if (a === "--simulate") out.simulate = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--json" && repair) out.json = true;
    else if (a === "--config" || a === "-c") out.configPath = value(a, ++i, "a file path");
    else if (a.startsWith("--config=")) out.configPath = a.slice("--config=".length);
    else if (a === "--data-dir") out.dataDir = value(a, ++i, "a directory");
    else if (a.startsWith("--data-dir=")) out.dataDir = a.slice("--data-dir=".length);
    else if (a === "--install-mode") setMode(value(a, ++i, "a mode"));
    else if (a.startsWith("--install-mode=")) setMode(a.slice("--install-mode=".length));
    else if (a === "repair" || a === "open") throw new Error(`"${a}" must be the first argument`);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}
