#!/usr/bin/env node
import { bootstrapDaemon, isSimulateEnv } from "./bootstrap.js";
import { INSTALL_MODES, isInstallMode, type InstallMode } from "./core/install-context.js";

/**
 * CLI entrypoint:
 * `node dist/main.js [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>] [--simulate]`
 * (env: QOUCHPOTATO_CONFIG, QOUCHPOTATO_DATA_DIR, QOUCHPOTATO_INSTALL_MODE, QOUCHPOTATO_SIMULATE=1,
 * QOUCHPOTATO_LOG_LEVEL, QOUCHPOTATO_LOG_FILE).
 */

export interface CliArgs {
  configPath?: string;
  dataDir?: string;
  installMode?: InstallMode;
  simulate?: boolean;
  help?: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {};
  const value = (flag: string, i: number, what: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} requires ${what}`);
    return v;
  };
  const setMode = (v: string): void => {
    if (!isInstallMode(v)) throw new Error(`--install-mode must be one of ${INSTALL_MODES.join(", ")} (got "${v}")`);
    out.installMode = v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--simulate") out.simulate = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--config" || a === "-c") out.configPath = value(a, ++i, "a file path");
    else if (a.startsWith("--config=")) out.configPath = a.slice("--config=".length);
    else if (a === "--data-dir") out.dataDir = value(a, ++i, "a directory");
    else if (a.startsWith("--data-dir=")) out.dataDir = a.slice("--data-dir=".length);
    else if (a === "--install-mode") setMode(value(a, ++i, "a mode"));
    else if (a.startsWith("--install-mode=")) setMode(a.slice("--install-mode=".length));
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

const USAGE =
  "Usage: qouchpotato-daemon [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>] [--simulate]";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const daemon = await bootstrapDaemon({
    ...(args.configPath ? { configPath: args.configPath } : {}),
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.installMode ? { installMode: args.installMode } : {}),
    ...(args.simulate || isSimulateEnv() ? { simulate: true } : {}),
  });
  const log = daemon.logger;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`[daemon] ${signal} received, shutting down…`);
    daemon.stop().then(
      () => process.exit(0),
      (e) => {
        console.error("[daemon] shutdown failed:", e instanceof Error ? e.message : e);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const info = await daemon.start();
  log.info(`[daemon] QouchPotato daemon running${daemon.simulate ? " (simulate mode)" : ""}`);
  log.info(`[daemon] listening on ${info.host}:${info.port}`);
  log.info(`[daemon] Launcher:      ${info.url}/`);
  log.info(`[daemon] Mobile Remote: ${info.url}/remote/`);
}

main().catch((e) => {
  console.error("[daemon] fatal:", e instanceof Error ? e.message : e);
  console.error(USAGE);
  process.exit(1);
});
