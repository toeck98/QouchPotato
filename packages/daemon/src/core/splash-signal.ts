import { writeFileSync } from "node:fs";

/**
 * The native launch screen (`qp-splash.exe`, `native/src/Qp.Splash`) covers the screen while this process starts
 * and names a file here. Creating the file closes it; without that it closes after its own timeout.
 */
export const SPLASH_SIGNAL_ENV = "QOUCHPOTATO_SPLASH_SIGNAL";

const POLL_MS = 100;

/** The signal file, removed from `env`: programs started from here have nothing to report to the splash. */
export function takeSplashSignal(env: NodeJS.ProcessEnv): string | undefined {
  const file = env[SPLASH_SIGNAL_ENV]?.trim();
  delete env[SPLASH_SIGNAL_ENV];
  return file || undefined;
}

export interface SplashSignalOptions {
  /** The launcher is there to be seen. */
  ready(): boolean | Promise<boolean>;
  /** Signal after this long even if it never gets ready. */
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Waits for the launcher, then creates the signal file. Never fails: the splash has its own timeout. */
export async function signalSplash(file: string, options: SplashSignalOptions): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  try {
    while (!(await options.ready()) && now() < deadline) await sleep(POLL_MS);
  } catch {
    // Cannot tell: better show what is there.
  }
  try {
    writeFileSync(file, "ready\n");
  } catch {
    // The temp directory is gone or not writable.
  }
}
