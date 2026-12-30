import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  launcherReadiness,
  READY_SETTLE_MS,
  READY_WITHOUT_FOREGROUND_MS,
  SPLASH_SIGNAL_ENV,
  signalSplash,
  takeSplashSignal,
  type WindowPresence,
} from "../src/core/splash-signal.js";
import { remoteLauncherReadiness } from "../src/open.js";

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

  describe("launcher readiness", () => {
    let rendered: boolean;
    let presence: WindowPresence;
    let ready: () => boolean;

    beforeEach(() => {
      rendered = false;
      presence = "missing";
      ready = launcherReadiness({ uiReady: () => rendered, window: () => presence }, () => time);
    });

    const after = (ms: number): boolean => {
      time += ms;
      return ready();
    };

    it("does not count a window before its page is rendered", () => {
      presence = "front";
      expect(after(0)).toBe(false);
      expect(after(60_000)).toBe(false);
    });

    it("wants a rendered page whose window stays in front", () => {
      rendered = true;
      expect(after(0)).toBe(false);
      presence = "front";
      expect(after(100)).toBe(false);
      expect(after(READY_SETTLE_MS - 1)).toBe(false);
      presence = "visible"; // something else came to the front: start over
      expect(after(1)).toBe(false);
      presence = "front";
      expect(after(100)).toBe(false);
      expect(after(READY_SETTLE_MS)).toBe(true);
    });

    it("accepts a rendered page without the foreground after a while", () => {
      rendered = true;
      presence = "visible";
      expect(after(0)).toBe(false);
      expect(after(READY_WITHOUT_FOREGROUND_MS - 1)).toBe(false);
      expect(after(1)).toBe(true);
    });
  });

  it("asks the daemon over its API whether the launcher is there", async () => {
    let body: object = { connected: true, ui_ready: false, window: "front" };
    let status = 200;
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("http://x/api/v1/apps/launcher");
      expect(init?.headers).toEqual({ Authorization: "Bearer t" });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    const ready = remoteLauncherReadiness("http://x", "t", request, () => time);

    expect(await ready()).toBe(false); // connected, nothing rendered yet
    body = { connected: true, ui_ready: true, window: "front" };
    expect(await ready()).toBe(false);
    time += READY_SETTLE_MS;
    expect(await ready()).toBe(true);
    status = 404;
    expect(await ready()).toBe(true);
  });
});
