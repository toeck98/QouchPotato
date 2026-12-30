import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPLASH_SIGNAL_ENV, signalSplash, takeSplashSignal } from "../src/core/splash-signal.js";
import { isLauncherConnected } from "../src/open.js";

describe("native splash signal", () => {
  let dir: string;
  let file: string;
  let time: number;
  const clock = {
    sleep: async (ms: number) => {
      time += ms;
    },
    now: () => time,
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-splash-"));
    file = path.join(dir, "splash.ready");
    time = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("takes the file out of the environment so that child processes do not see it", () => {
    const env: NodeJS.ProcessEnv = { [SPLASH_SIGNAL_ENV]: file };
    expect(takeSplashSignal(env)).toBe(file);
    expect(env).toEqual({});
    expect(takeSplashSignal(env)).toBeUndefined();
  });

  it("creates the file once the launcher is ready", async () => {
    let polls = 0;
    const ready = () => {
      expect(existsSync(file)).toBe(false);
      return ++polls === 3;
    };
    await signalSplash(file, { ready, timeoutMs: 10_000, ...clock });
    expect(existsSync(file)).toBe(true);
    expect(time).toBe(200);
  });

  it("signals after the timeout or if the state cannot be read", async () => {
    await signalSplash(file, { ready: () => false, timeoutMs: 500, ...clock });
    expect(time).toBe(500);
    expect(existsSync(file)).toBe(true);

    const other = path.join(dir, "other.ready");
    await signalSplash(other, { ready: () => Promise.reject(new Error("gone")), timeoutMs: 500, ...clock });
    expect(existsSync(other)).toBe(true);
  });

  it("does not fail if the file cannot be written", async () => {
    await expect(
      signalSplash(path.join(dir, "missing", "splash.ready"), { ready: () => true, timeoutMs: 1, ...clock }),
    ).resolves.toBeUndefined();
  });

  it("waits only if the daemon says that no launcher is connected", async () => {
    const answer = (body: object, status = 200) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe("http://x/api/v1/apps/launcher");
        expect(init?.headers).toEqual({ Authorization: "Bearer t" });
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
    expect(await isLauncherConnected("http://x", "t", answer({ connected: false }))).toBe(false);
    expect(await isLauncherConnected("http://x", "t", answer({ connected: true }))).toBe(true);
    expect(await isLauncherConnected("http://x", "t", answer({}, 404))).toBe(true);
  });
});
