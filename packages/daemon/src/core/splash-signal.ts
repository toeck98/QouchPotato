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

/** Where the launcher's window is: in front, somewhere on the screen, or not there (yet). */
export type WindowPresence = "front" | "visible" | "missing";

/** What the daemon can tell about the launcher as the user sees it. */
export interface LauncherScreen {
  /** A launcher page rendered its first view (`UI_READY`). */
  uiReady(): boolean;
  window(): WindowPresence;
}

/** How long the window has to stay in front: Windows may still shuffle windows around while it opens. */
export const READY_SETTLE_MS = 500;
/** A rendered page whose window never gets the foreground (Windows refused, unknown window) still counts then. */
export const READY_WITHOUT_FOREGROUND_MS = 10_000;

/**
 * `true` once the launcher is really there to be seen: its page is rendered and its window has been in front for a
 * moment. A page that merely opened its connection is not enough, there may be a blank or no window at all.
 */
export function launcherReadiness(screen: LauncherScreen, now: () => number = Date.now): () => boolean {
  let renderedSince: number | null = null;
  let frontSince: number | null = null;
  return () => {
    if (!screen.uiReady()) {
      renderedSince = null;
      frontSince = null;
      return false;
    }
    const at = now();
    renderedSince ??= at;
    if (screen.window() === "front") frontSince ??= at;
    else frontSince = null;
    return (
      (frontSince !== null && at - frontSince >= READY_SETTLE_MS) || at - renderedSince >= READY_WITHOUT_FOREGROUND_MS
    );
  };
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
