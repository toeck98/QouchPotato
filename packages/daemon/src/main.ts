#!/usr/bin/env node
import { bootstrapDaemon, isSimulateEnv } from "./bootstrap.js";
import { type CliArgs, parseArgs, USAGE } from "./cli.js";
import { createIcaclsAclRepairHook, formatRepairSummary, runRepair } from "./core/repair.js";
import { launcherReadiness, signalSplash, takeSplashSignal } from "./core/splash-signal.js";
import { pendingUpdateScreen, updateScreenDir } from "./core/update-screen.js";
import { openFromShortcut } from "./open.js";

/**
 * CLI entrypoint:
 * `node dist/main.js [--config <file>] [--data-dir <dir>] [--install-mode <system|user|dev>] [--simulate]`
 * `node dist/main.js open` (the start menu / desktop shortcut, see `open.ts`)
 * `node dist/main.js repair [--data-dir <dir>] [--install-mode <system|user|dev>] [--json]`
 * (env: QOUCHPOTATO_CONFIG, QOUCHPOTATO_DATA_DIR, QOUCHPOTATO_INSTALL_MODE, QOUCHPOTATO_SIMULATE=1,
 * QOUCHPOTATO_LOG_LEVEL, QOUCHPOTATO_LOG_FILE).
 */

export { type CliArgs, parseArgs };

/** Longer than the launch screen stays by itself (`SplashOptions.DefaultTimeoutSeconds`). */
const SPLASH_WAIT_MS = 90_000;

/** `repair` sub command: exit code 0 = ok, 1 = fatal errors. */
async function repair(args: CliArgs): Promise<number> {
  const summary = await runRepair({
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.installMode ? { mode: args.installMode } : {}),
    aclRepairHook: process.platform === "win32" ? createIcaclsAclRepairHook() : null,
  });
  console.log(args.json ? JSON.stringify(summary, null, 2) : formatRepairSummary(summary));
  return summary.ok ? 0 : 1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.command === "repair") {
    process.exitCode = await repair(args);
    return;
  }
  const splashSignal = takeSplashSignal(process.env);
  if (args.command === "open") {
    process.exitCode = await openFromShortcut(args, splashSignal);
    return;
  }
  const daemon = await bootstrapDaemon({
    ...(args.configPath ? { configPath: args.configPath } : {}),
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.installMode ? { installMode: args.installMode } : {}),
    ...(args.simulate || isSimulateEnv() ? { simulate: true } : {}),
    // Self-update handoff: the daemon already said BYE and stopped; exiting lets qp-updater install.
    onUpdateShutdown: () => process.exit(0),
    // Exit code 0: the scheduled task only restarts a daemon that failed.
    onQuit: () => process.exit(0),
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
  // The launch screen of this start, and the update screen a previous daemon left open (it covers a launch screen).
  const screens = [splashSignal, pendingUpdateScreen(updateScreenDir(process.env))].filter((f) => f !== undefined);
  if (screens.length > 0) {
    const rendered = launcherReadiness(daemon.launcherScreen);
    // Without auto launch there is no launcher to wait for, and another app on the screen needs no cover.
    const ready = () =>
      !daemon.config.apps.launcher.auto_launch || daemon.state.getState().active_app !== "launcher" || rendered();
    for (const file of screens) void signalSplash(file, { ready, timeoutMs: SPLASH_WAIT_MS });
  }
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
