import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_SWITCH_TO_LAUNCHER,
  YoutubeBridge,
  createDaemon,
  loadConfig,
  type QouchPotatoDaemon,
} from "../src/index.js";
import { FakeVideo, fakePage, loadContentScript, loadServiceWorker } from "./support/youtube-extension.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-bridge-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const configOf = (target: string) =>
  JSON.parse(readFileSync(path.join(target, "config.json"), "utf8")) as { base: string; token: string };

describe("YoutubeBridge", () => {
  const make = (options: Partial<ConstructorParameters<typeof YoutubeBridge>[0]> = {}) =>
    new YoutubeBridge({ port: () => 8123, holdMs: 20, pauseTimeoutMs: 100, ...options });

  it("copies the extension with a new loopback token for every start", () => {
    const bridge = make();
    const target = path.join(dir, "youtube-bridge");
    expect(bridge.prepare(target)).toBe(target);
    for (const file of ["manifest.json", "page-state.js", "content.js", "background.js", "kiosk.css"]) {
      expect(existsSync(path.join(target, file)), file).toBe(true);
    }
    const first = configOf(target);
    expect(first.base).toBe("http://127.0.0.1:8123");
    expect(bridge.authorize(first.token)).toBe(true);

    bridge.prepare(target);
    expect(bridge.authorize(first.token)).toBe(false);
    expect(bridge.authorize(configOf(target).token)).toBe(true);
  });

  it("applies individual features: omits kiosk.css, returns flags in heartbeat, skips empty extension", async () => {
    const bridge = make();
    const target = path.join(dir, "youtube-bridge-features");
    expect(bridge.prepare(target, { backExit: false, pauseOnHome: true, kioskCss: false })).toBe(target);
    expect(existsSync(path.join(target, "kiosk.css"))).toBe(false);
    const manifest = JSON.parse(readFileSync(path.join(target, "manifest.json"), "utf8")) as {
      content_scripts: { css?: string[] }[];
    };
    expect(manifest.content_scripts[0]!.css).toBeUndefined();
    expect(await bridge.heartbeat(null)).toMatchObject({ backExit: false, pauseOnHome: true });

    expect(bridge.prepare(target, { backExit: false, pauseOnHome: false, kioskCss: false })).toBeNull();
  });

  it("accepts no token before a start, after it, or a wrong one", () => {
    const bridge = make();
    expect(bridge.authorize("")).toBe(false);
    bridge.prepare(dir);
    const { token } = configOf(dir);
    expect(bridge.authorize(undefined)).toBe(false);
    expect(bridge.authorize(`${token}x`)).toBe(false);
    bridge.revoke();
    expect(bridge.authorize(token)).toBe(false);
  });

  it("goes without the extension if it cannot be written or the path holds a comma", () => {
    const onError = vi.fn();
    expect(make({ assetsDir: path.join(dir, "missing"), onError }).prepare(path.join(dir, "a"))).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(make().prepare(path.join(dir, "a,b"))).toBeNull();
  });

  it("confirms a pause with the heartbeat that carries the new state number", async () => {
    const bridge = make();
    expect(bridge.connected).toBe(false);
    await expect(bridge.background()).resolves.toBe(false);

    const hello = await bridge.heartbeat(null);
    expect(hello.foreground).toBe(true);
    expect(bridge.connected).toBe(false); // nothing confirmed yet
    const held = bridge.heartbeat(hello.seq);
    expect(bridge.connected).toBe(true);

    const paused = bridge.background();
    const next = await held;
    expect(next).toEqual({ seq: hello.seq + 1, foreground: false, backExit: true, pauseOnHome: true });
    const following = bridge.heartbeat(next.seq);
    await expect(paused).resolves.toBe(true);

    bridge.bringToForeground();
    await expect(following).resolves.toMatchObject({ foreground: true });
  });

  it("reports a pause that nobody confirms", async () => {
    const bridge = make();
    const { seq } = await bridge.heartbeat(null);
    await bridge.heartbeat(seq); // held until it times out
    await expect(bridge.background()).resolves.toBe(false);
  });

  it("counts as gone once no heartbeat arrives any more", async () => {
    const bridge = make({ aliveMs: 1 });
    const { seq } = await bridge.heartbeat(null);
    await bridge.heartbeat(seq);
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.connected).toBe(false);
  });
});

describe("YouTube bridge of the daemon", () => {
  const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  // Built at runtime: no token-looking literal in the history.
  const master = ["youtube", "bridge", "test"].join("-");
  let daemon: QouchPotatoDaemon;
  let bridge: YoutubeBridge;
  let extensionDir: string;
  let close: (() => void) | null = null;

  beforeEach(async () => {
    extensionDir = path.join(dir, "extension");
    const config = loadConfig();
    let port = 0;
    // Writes the extension where the test can read it, whatever profile directory the daemon names.
    class TestBridge extends YoutubeBridge {
      override prepare(): string | null {
        return super.prepare(extensionDir);
      }
    }
    bridge = new TestBridge({ port: () => port, pauseTimeoutMs: 500 });
    daemon = createDaemon({
      config: {
        ...config,
        server: { ...config.server, host: "127.0.0.1", port: 0, auth_token: master },
        cec: { ...config.cec, enabled: false },
        hyperion: { ...config.hyperion, enabled: false },
        mqtt: { ...config.mqtt, enabled: false },
      },
      simulate: true,
      dataDir: path.join(dir, "data"),
      logger: quietLogger,
      staticUi: {},
      autoLaunch: false,
      youtubeBridge: bridge,
    });
    port = (await daemon.start()).port;
    const enabled = await daemon.api.app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: { authorization: `Bearer ${master}` },
      payload: { experimental: { youtube_extension_enabled: true } },
    });
    expect(enabled.statusCode).toBe(200);
  });
  afterEach(async () => {
    close?.();
    close = null;
    await daemon.stop();
  });

  const post = (route: string, headers: Record<string, string>, options: { from?: string; body?: object } = {}) =>
    daemon.api.app.inject({
      method: "POST",
      url: `/api/v1/youtube-bridge/${route}`,
      remoteAddress: options.from ?? "127.0.0.1",
      headers,
      payload: options.body ?? (route === "heartbeat" ? { seq: null } : {}),
    });
  const bridgeHeader = () => ({ "x-qp-bridge-token": configOf(extensionDir).token });

  it("opens its two routes only to the running YouTube on this PC", async () => {
    // YouTube is not running: there is no token.
    expect((await post("heartbeat", { "x-qp-bridge-token": "guess" })).statusCode).toBe(401);
    await daemon.appManager.launch("youtube");

    for (const route of ["heartbeat", "exit"]) {
      expect((await post(route, {})).statusCode).toBe(401);
      expect((await post(route, { "x-qp-bridge-token": "guess" })).statusCode).toBe(401);
      expect((await post(route, { authorization: `Bearer ${master}` })).statusCode).toBe(401);
      expect((await post(route, bridgeHeader(), { from: "192.168.1.20" })).statusCode).toBe(401);
    }
    expect(daemon.state.getState().active_app).toBe("youtube");
    expect((await post("heartbeat", bridgeHeader())).json()).toMatchObject({ ok: true, foreground: true });
    expect((await post("heartbeat", bridgeHeader(), { body: { seq: "1" } })).statusCode).toBe(400);
  });

  it("gives the bridge token no other rights", async () => {
    await daemon.appManager.launch("youtube");
    const { token } = configOf(extensionDir);
    for (const headers of [{ authorization: `Bearer ${token}` }, { "x-qp-bridge-token": token }]) {
      const res = await daemon.api.app.inject({ method: "GET", url: "/api/v1/state", headers });
      expect(res.statusCode).toBe(401);
    }
  });

  it("works with the real extension: Home pauses and keeps YouTube, Back on the start page leaves it", async () => {
    await daemon.appManager.launch("youtube");
    const pid = daemon.appManager.getPid("youtube");
    const oldToken = configOf(extensionDir).token;
    const page = fakePage("#/watch?v=abc");
    const video = new FakeVideo();
    page.document.videos = [video];
    const script = loadContentScript(page, loadServiceWorker(extensionDir));
    close = script.close;
    await vi.waitFor(() => expect(bridge.connected).toBe(true));

    daemon.inputRouter.routeKey("HOME");
    await vi.waitFor(() => expect(video.paused).toBe(true));
    expect(daemon.state.getState().active_app).toBe("launcher");
    await new Promise((r) => setTimeout(r, 700)); // past the pause timeout
    expect(daemon.appManager.getPid("youtube")).toBe(pid);

    await daemon.appManager.launch("youtube");
    expect(daemon.appManager.getPid("youtube")).toBe(pid);

    page.location.hash = "#/";
    expect(script.keydown()).toBe(true);
    await vi.waitFor(() => expect(daemon.appManager.isRunning("youtube")).toBe(false));
    expect(daemon.state.getState().active_app).toBe("launcher");
    expect(bridge.authorize(oldToken)).toBe(false);
  });

  it("closes YouTube on a held BACK and leaves it open for HOME", async () => {
    const exit = vi.spyOn(daemon.appManager, "exit");
    const launch = vi.spyOn(daemon.appManager, "launch");
    await daemon.appManager.launch("youtube");
    launch.mockClear();

    daemon.cec.emit("action", ACTION_SWITCH_TO_LAUNCHER, "CEC_USER_CONTROL_ROOT_MENU");
    await vi.waitFor(() => expect(daemon.state.getState().active_app).toBe("launcher"));
    expect(exit).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledWith("launcher");

    await daemon.appManager.launch("youtube");
    daemon.cec.emit("action", ACTION_SWITCH_TO_LAUNCHER, "CEC_USER_CONTROL_AN_RETURN", true);
    expect(exit).toHaveBeenCalledExactlyOnceWith("youtube");
    await vi.waitFor(() => expect(daemon.appManager.isRunning("youtube")).toBe(false));
    expect(daemon.state.getState().active_app).toBe("launcher");
  });
});
