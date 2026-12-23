import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonApiServer, StateStore, type DaemonApiDeps, type StaticUiOptions } from "../src/index.js";

// Behaviour tests without auth: the insecure mode has to be opted into explicitly (see api-security.test.ts).
const serverCfg = { server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true } };

function makeDeps(staticUi?: StaticUiOptions): DaemonApiDeps {
  const state = new StateStore();
  return {
    state,
    apps: { launch: vi.fn(async (app: string) => ({ app, started: true, focused: true, pid: 1 })) },
    input: { routeKey: vi.fn(), sendText: vi.fn() },
    vpn: { connect: vi.fn(), disconnect: vi.fn() },
    ambilight: { applyState: vi.fn(), handleTvStandby: vi.fn(), handleTvWake: vi.fn() },
    cec: { powerOnTv: vi.fn(() => true), standbyTv: vi.fn(() => true) },
    power: { suspend: vi.fn(), reboot: vi.fn(), poweroff: vi.fn() },
    ...(staticUi ? { staticUi } : {}),
  } as unknown as DaemonApiDeps;
}

describe("Api static UI delivery", () => {
  let tmp: string;
  let launcherDir: string;
  let remoteDir: string;
  let api: DaemonApiServer | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "qp-ui-"));
    launcherDir = path.join(tmp, "launcher");
    remoteDir = path.join(tmp, "remote");
    mkdirSync(path.join(launcherDir, "assets"), { recursive: true });
    mkdirSync(path.join(remoteDir, "assets"), { recursive: true });
    writeFileSync(path.join(launcherDir, "index.html"), "<html>LAUNCHER</html>");
    writeFileSync(path.join(launcherDir, "assets", "app.js"), "console.log('launcher')");
    writeFileSync(path.join(remoteDir, "index.html"), "<html>REMOTE</html>");
    writeFileSync(path.join(remoteDir, "assets", "app.js"), "console.log('remote')");
    writeFileSync(path.join(remoteDir, "manifest.webmanifest"), "{}");
  });
  afterEach(async () => {
    await api?.close();
    api = undefined;
    rmSync(tmp, { recursive: true, force: true });
  });

  const make = (ui?: StaticUiOptions) => {
    api = new DaemonApiServer(serverCfg, makeDeps(ui));
    return api;
  };
  const get = (url: string) => api!.app.inject({ method: "GET", url });

  it("serves the launcher at / and its assets", async () => {
    make({ launcherDistDir: launcherDir, remoteDistDir: remoteDir });
    const root = await get("/");
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain("LAUNCHER");
    expect(root.headers["content-type"]).toContain("text/html");
    const asset = await get("/assets/app.js");
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain("launcher");
  });

  it("redirects /remote to /remote/ and serves the remote UI", async () => {
    make({ launcherDistDir: launcherDir, remoteDistDir: remoteDir });
    const redirect = await get("/remote");
    expect(redirect.statusCode).toBeGreaterThanOrEqual(301);
    expect(redirect.statusCode).toBeLessThanOrEqual(308);
    expect(redirect.headers.location).toBe("/remote/");
    const page = await get("/remote/");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("REMOTE");
    expect((await get("/remote/assets/app.js")).body).toContain("remote");
    expect((await get("/remote/manifest.webmanifest")).statusCode).toBe(200);
  });

  it("falls back to the matching index.html for SPA routes", async () => {
    make({ launcherDistDir: launcherDir, remoteDistDir: remoteDir });
    const l = await get("/settings/vpn");
    expect(l.statusCode).toBe(200);
    expect(l.body).toContain("LAUNCHER");
    const r = await get("/remote/some/deep/route");
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("REMOTE");
    // remote routes never fall back to the launcher
    expect((await get("/remote/x")).body).not.toContain("LAUNCHER");
  });

  it("does not shadow API routes, WebSocket path or missing assets", async () => {
    make({ launcherDistDir: launcherDir, remoteDistDir: remoteDir });
    const state = await get("/api/v1/state");
    expect(state.statusCode).toBe(200);
    expect(state.json().active_app).toBe("launcher");

    const unknownApi = await get("/api/v1/nope");
    expect(unknownApi.statusCode).toBe(404);
    expect(unknownApi.json().error).toBe("not_found");

    const ws = await get("/ws");
    expect(ws.statusCode).toBe(404);
    expect(ws.body).not.toContain("LAUNCHER");

    const missing = await get("/assets/missing.js");
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("not_found");

    // non-GET requests never get the SPA page
    const post = await api!.app.inject({ method: "POST", url: "/settings", payload: {} });
    expect(post.statusCode).toBe(404);
  });

  it("serves only the remote UI when the launcher dir is missing", async () => {
    make({ launcherDistDir: path.join(tmp, "nope"), remoteDistDir: remoteDir });
    expect((await get("/remote/")).body).toContain("REMOTE");
    expect((await get("/")).statusCode).toBe(404);
    expect((await get("/anything")).statusCode).toBe(404);
  });

  it("serves only the launcher when the remote dir is missing", async () => {
    make({ launcherDistDir: launcherDir, remoteDistDir: path.join(tmp, "nope") });
    expect((await get("/")).body).toContain("LAUNCHER");
    expect((await get("/remote")).statusCode).toBe(404);
  });

  it("skips mounting without crashing when no dist directories exist", async () => {
    make({ launcherDistDir: path.join(tmp, "a"), remoteDistDir: path.join(tmp, "b") });
    expect((await get("/")).statusCode).toBe(404);
    expect((await get("/remote/")).statusCode).toBe(404);
    expect((await get("/api/v1/state")).statusCode).toBe(200);
  });

  it("skips a dist directory that has no index.html", async () => {
    const empty = path.join(tmp, "empty");
    mkdirSync(empty);
    make({ launcherDistDir: empty });
    expect((await get("/")).statusCode).toBe(404);
  });

  it("works without any staticUi option", async () => {
    make();
    expect((await get("/")).statusCode).toBe(404);
    expect((await get("/api/v1/state")).statusCode).toBe(200);
  });
});
