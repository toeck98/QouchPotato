import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INSTALLABLE_APPS } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonApiServer, type DaemonApiDeps } from "../src/api/server.js";
import { SettingsStore } from "../src/core/settings-store.js";
import {
  APP_CATALOG,
  DETECT_TTL_MS,
  failureText,
  runWinget,
  WingetAppInstaller,
  windowsAppDetector,
  type WingetRunner,
} from "../src/services/app-installer.js";
import { createSimulatedWinget } from "../src/services/simulated-winget.js";
import { StateStore } from "../src/state/state-store.js";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile,
}));

const NOT_LISTED = 0x8a150014;

/** A winget whose installation ends when the test says so. */
function fakeWinget({ available = true, listed = [] as string[] } = {}) {
  const calls: (readonly string[])[] = [];
  let finish: (code: number | null) => void = () => {};
  const run: WingetRunner = async (args) => {
    calls.push(args);
    if (args[0] === "--version") return { code: available ? 0 : null };
    if (args[0] === "list") return { code: listed.includes(args[2] ?? "") ? 0 : NOT_LISTED };
    return new Promise((resolve) => {
      finish = (code) => resolve({ code });
    });
  };
  const installs = () => calls.filter((args) => args[0] === "install");
  const done = async (code: number | null) => {
    finish(code);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { run, calls, installs, done };
}

const none = () => false;
const of = async (installer: WingetAppInstaller, id: string) => (await installer.status()).find((a) => a.id === id);

describe("WingetAppInstaller", () => {
  it("has a fixed entry for every ID", () => {
    expect(Object.keys(APP_CATALOG)).toEqual([...INSTALLABLE_APPS]);
    expect(APP_CATALOG.steam.wingetId).toBe("Valve.Steam");
    for (const { fallbackUrl } of Object.values(APP_CATALOG)) expect(fallbackUrl).toMatch(/^https:\/\//);
  });

  it("installs with exactly the whitelisted arguments and reports the result", async () => {
    const winget = fakeWinget();
    const installer = new WingetAppInstaller({ run: winget.run, detect: none });
    expect(await of(installer, "steam")).toMatchObject({ state: "idle", winget: true, error: null });
    expect((await installer.install("steam")).state).toBe("installing");
    expect(winget.installs()).toEqual([
      [
        "install",
        "--id",
        "Valve.Steam",
        "-e",
        "--source",
        "winget",
        "--accept-package-agreements",
        "--accept-source-agreements",
      ],
    ]);
    expect((await of(installer, "steam"))?.state).toBe("installing");
    await winget.done(0);
    expect((await of(installer, "steam"))?.state).toBe("installed");
  });

  it("runs one installation at a time", async () => {
    const winget = fakeWinget();
    const installer = new WingetAppInstaller({ run: winget.run, detect: none });
    const both = await Promise.all([installer.install("steam"), installer.install("steam")]);
    expect(both.map((s) => s.state)).toEqual(["installing", "installing"]);
    await expect(installer.install("pear")).rejects.toMatchObject({ code: "install_busy" });
    expect(winget.installs()).toHaveLength(1);
  });

  it("explains a failure and allows another try", async () => {
    const winget = fakeWinget();
    const installer = new WingetAppInstaller({ run: winget.run, detect: none });
    await installer.install("hyperion");
    // Exit codes of Windows processes are unsigned.
    await winget.done(0x8a15010c);
    expect(await of(installer, "hyperion")).toMatchObject({
      state: "failed",
      error: "Die Installation wurde abgebrochen.",
    });
    expect((await installer.install("hyperion")).state).toBe("installing");
    await winget.done(-1978335215);
    expect((await of(installer, "hyperion"))?.error).toBe("Die geladene Datei passt nicht zur Prüfsumme.");
  });

  it("takes already installed as success", async () => {
    const winget = fakeWinget();
    const installer = new WingetAppInstaller({ run: winget.run, detect: none });
    await installer.install("pear");
    await winget.done(0x8a150061);
    expect((await of(installer, "pear"))?.state).toBe("installed");
  });

  it("describes unknown and missing exit codes", () => {
    expect(failureText(0x8a1500ff)).toContain("0x8A1500FF");
    expect(failureText(null)).toContain("nicht fertig");
  });

  it("finds installed apps with winget and remembers the answer for a while", async () => {
    let now = 0;
    const winget = fakeWinget({ listed: ["Valve.Steam"] });
    const installer = new WingetAppInstaller({ run: winget.run, detect: none, now: () => now });
    const lists = () => winget.calls.filter((args) => args[0] === "list").length;
    expect((await of(installer, "steam"))?.state).toBe("installed");
    await installer.status();
    expect(lists()).toBe(3);
    now += DETECT_TTL_MS;
    await installer.status();
    expect(lists()).toBe(6);
    expect((await installer.install("steam")).state).toBe("installed");
    expect(winget.installs()).toHaveLength(0);
  });

  it("without winget still sees installed apps but installs nothing", async () => {
    const winget = fakeWinget({ available: false });
    const installer = new WingetAppInstaller({ run: winget.run, detect: (id) => id === "pear" });
    expect(await of(installer, "pear")).toMatchObject({ state: "installed", winget: false });
    expect(await of(installer, "steam")).toMatchObject({ state: "idle", winget: false });
    await expect(installer.install("steam")).rejects.toMatchObject({ code: "winget_missing" });
    expect(winget.calls.every((args) => args[0] === "--version")).toBe(true);
  });

  it("looks into the usual folders", () => {
    const env = { ProgramFiles: "/pf", "ProgramFiles(x86)": "/pf86", LOCALAPPDATA: "/local" };
    const present = new Set([
      path.join("/pf86", "Steam", "steam.exe"),
      path.join("/local", "Programs", "youtube-music", "YouTube Music.exe"),
    ]);
    const detect = windowsAppDetector(env, (file) => present.has(file));
    expect(INSTALLABLE_APPS.filter(detect)).toEqual(["steam", "pear"]);
  });

  it("calls winget without a shell and hands on its exit code", async () => {
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null));
    expect(await runWinget(["--version"], { timeoutMs: 1000 })).toEqual({ code: 0 });
    expect(execFile).toHaveBeenLastCalledWith("winget", ["--version"], expect.any(Object), expect.any(Function));
    expect(execFile.mock.lastCall?.[2]).not.toHaveProperty("shell");
    execFile.mockImplementation((_file, _args, _options, callback) => callback({ code: 1602 }));
    expect(await runWinget(["--version"], { timeoutMs: 1000 })).toEqual({ code: 1602 });
    execFile.mockImplementation((_file, _args, _options, callback) => callback({ code: "ENOENT" }));
    expect(await runWinget(["--version"], { timeoutMs: 1000 })).toEqual({ code: null });
  });

  it("can be simulated", async () => {
    const installer = new WingetAppInstaller(createSimulatedWinget(1));
    expect((await of(installer, "steam"))?.state).toBe("idle");
    expect((await installer.install("steam")).state).toBe("installing");
    await vi.waitFor(async () => expect((await of(installer, "steam"))?.state).toBe("installed"));
  });
});

describe("app installation API", () => {
  const TOKEN = "apps-test-token-0123456789";
  let dir: string;
  let api: DaemonApiServer;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-apps-"));
  });
  afterEach(async () => {
    await api.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  function server(winget?: ReturnType<typeof fakeWinget>) {
    const appInstaller: DaemonApiDeps["appInstaller"] = winget
      ? new WingetAppInstaller({ run: winget.run, detect: none })
      : undefined;
    api = new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
      {
        state: new StateStore(),
        apps: { launch: vi.fn() },
        input: { routeKey: vi.fn(), sendText: vi.fn() },
        vpn: { connect: vi.fn(), disconnect: vi.fn() },
        ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
        cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
        settings: new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 10_000 }),
        ...(appInstaller ? { appInstaller } : {}),
      },
    );
    return (
      method: "GET" | "POST",
      url: string,
      options: { token?: string; headers?: Record<string, string>; from?: string; payload?: object } = {},
    ) =>
      api.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${options.token ?? TOKEN}`, ...options.headers },
        ...(options.from ? { remoteAddress: options.from } : {}),
        ...(options.payload ? { payload: options.payload } : {}),
      });
  }

  const install = (id: string) => `/api/v1/setup/apps/${id}/install`;

  it("lists the apps and installs one for the launcher", async () => {
    const winget = fakeWinget();
    const call = server(winget);
    const list = (await call("GET", "/api/v1/setup/apps")).json();
    expect(list.apps.map((a: { id: string }) => a.id)).toEqual([...INSTALLABLE_APPS]);
    const response = await call("POST", install("steam"), { payload: {} });
    expect(response.json()).toMatchObject({ ok: true, app: { id: "steam", state: "installing" } });
    expect(winget.installs()).toHaveLength(1);
    expect((await call("POST", install("pear"))).json()).toMatchObject({ error: "install_busy" });
  });

  it("takes nothing but a whitelisted ID", async () => {
    const winget = fakeWinget();
    const call = server(winget);
    for (const id of ["Valve.Steam", "calc", "__proto__", "steam%20%26%20calc"]) {
      expect((await call("POST", install(id))).statusCode).toBe(400);
    }
    expect((await call("POST", install("steam"), { payload: { wingetId: "Evil.App" } })).statusCode).toBe(400);
    expect(winget.installs()).toHaveLength(0);
  });

  it("is left to the launcher on this PC", async () => {
    const winget = fakeWinget();
    const call = server(winget);
    for (const source of ["remote", "ha"]) {
      const headers = { "x-qp-update-source": source };
      expect((await call("POST", install("steam"), { headers })).statusCode).toBe(403);
    }
    expect((await call("POST", install("steam"), { from: "192.168.1.50" })).statusCode).toBe(403);
    for (const role of ["device", "ha"] as const) {
      const started = api.pairing.start();
      const paired = await api.pairing.complete({ code: started.code, device_name: role, role });
      expect((await call("POST", install("steam"), { token: paired.token })).statusCode).toBe(403);
      expect((await call("GET", "/api/v1/setup/apps", { token: paired.token })).statusCode).toBe(403);
    }
    expect((await call("POST", install("steam"), { token: "wrong-token-0123456789" })).statusCode).toBe(401);
    expect(winget.installs()).toHaveLength(0);
  });

  it("says why it cannot install", async () => {
    const call = server(fakeWinget({ available: false }));
    const response = await call("POST", install("steam"));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "winget_missing" });
  });

  it("needs a provider", async () => {
    const call = server();
    expect((await call("GET", "/api/v1/setup/apps")).statusCode).toBe(503);
  });
});
