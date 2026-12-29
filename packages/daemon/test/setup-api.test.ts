import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MpvStatus } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonApiServer, type DaemonApiDeps } from "../src/api/server.js";
import { SettingsStore } from "../src/core/settings-store.js";
import { StateStore } from "../src/state/state-store.js";

const TOKEN = "setup-test-token-0123456789";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const MISSING: MpvStatus = { available: false, source: null, installing: false, installable: true, error: null };

let dir: string;
let api: DaemonApiServer;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-setup-"));
});
afterEach(async () => {
  await api.stop();
  rmSync(dir, { recursive: true, force: true });
});

function server(mpv?: DaemonApiDeps["mpv"]) {
  const settings = new SettingsStore({ file: path.join(dir, "settings.json"), debounceMs: 10_000 });
  api = new DaemonApiServer(
    { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } },
    {
      state: new StateStore(),
      apps: { launch: vi.fn() },
      input: { routeKey: vi.fn(), sendText: vi.fn() },
      vpn: { connect: vi.fn(), disconnect: vi.fn() },
      ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
      cec: { powerOnTv: vi.fn(), standbyTv: vi.fn() },
      settings,
      ...(mpv ? { mpv } : {}),
    },
  );
  const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    api.app.inject({ method, url, headers: AUTH, ...(payload ? { payload } : {}) });
  return { call, settings };
}

describe("getting started", () => {
  it("reports mpv and starts its download", async () => {
    const mpv = { status: vi.fn(() => MISSING), install: vi.fn(async () => true) };
    const { call } = server(mpv);
    expect((await call("GET", "/api/v1/player/mpv")).json()).toEqual({ ok: true, ...MISSING });
    expect((await call("POST", "/api/v1/player/mpv/install")).statusCode).toBe(200);
    expect(mpv.install).toHaveBeenCalledOnce();
  });

  it("refuses what it cannot download", async () => {
    const mpv = { status: () => ({ ...MISSING, installable: false }), install: vi.fn(async () => false) };
    const { call } = server(mpv);
    expect((await call("POST", "/api/v1/player/mpv/install")).statusCode).toBe(409);
    expect(mpv.install).not.toHaveBeenCalled();
  });

  it("needs the token and a provider", async () => {
    const { call } = server();
    expect((await api.app.inject({ method: "GET", url: "/api/v1/player/mpv" })).statusCode).toBe(401);
    expect((await call("GET", "/api/v1/player/mpv")).statusCode).toBe(503);
  });

  it("keeps done and skipped steps in the settings", async () => {
    const { call, settings } = server();
    expect(settings.get().setup).toEqual({ finished: false, completed: [], skipped: [] });
    const patch = { setup: { completed: ["jellyfin"], skipped: ["twitch"] } };
    expect((await call("PATCH", "/api/v1/settings", patch)).statusCode).toBe(200);
    expect(settings.get().setup).toEqual({ finished: false, completed: ["jellyfin"], skipped: ["twitch"] });
    expect((await call("PATCH", "/api/v1/settings", { setup: { skipped: ["nope"] } })).statusCode).toBe(400);
  });
});
