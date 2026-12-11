#!/usr/bin/env node
import { createDaemon, isSimulateEnv } from "./bootstrap.js";

/**
 * CLI entrypoint: `node dist/main.js [--config <file>] [--simulate]`
 * (env: QOUCHPOTATO_CONFIG, QOUCHPOTATO_SIMULATE=1).
 */

export interface CliArgs {
  configPath?: string;
  simulate?: boolean;
  help?: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--simulate") out.simulate = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--config" || a === "-c") {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} requires a file path`);
      out.configPath = v;
    } else if (a.startsWith("--config=")) out.configPath = a.slice("--config=".length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

const USAGE = "Usage: qouchpotato-daemon [--config <file>] [--simulate]";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const daemon = createDaemon({
    ...(args.configPath ? { configPath: args.configPath } : {}),
    ...(args.simulate || isSimulateEnv() ? { simulate: true } : {}),
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] ${signal} received, shutting down…`);
    daemon.stop().then(
      () => process.exit(0),
      (e) => {
        console.error("[daemon] shutdown failed:", e);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const info = await daemon.start();
  console.log(`[daemon] QouchPotato daemon running${daemon.simulate ? " (simulate mode)" : ""}`);
  console.log(`[daemon] listening on ${info.host}:${info.port}`);
  console.log(`[daemon] Launcher:      ${info.url}/`);
  console.log(`[daemon] Mobile Remote: ${info.url}/remote/`);
}

main().catch((e) => {
  console.error("[daemon] fatal:", e instanceof Error ? e.message : e);
  console.error(USAGE);
  process.exit(1);
});
