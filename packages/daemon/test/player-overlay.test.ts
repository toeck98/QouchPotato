import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { playerOverlayActionBodySchema } from "../src/api/server.js";
import { DaemonApiServer, routePermission, StateStore, type DaemonApiDeps } from "../src/index.js";
import { HTML_OVERLAY_PAGE } from "../src/services/player/html-overlay.js";

const TOKEN = "overlay-test-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const PAGE = "/api/v1/player/overlay";

const servers: DaemonApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function setup() {
  const dispatchOverlayAction = vi.fn(async () => true);
  const player = { getTracks: vi.fn(), selectTrack: vi.fn(), dispatchOverlayAction };
  const api = new DaemonApiServer({ server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } }, {
    state: new StateStore(),
    player,
  } as unknown as DaemonApiDeps);
  servers.push(api);
  const act = (payload: unknown, headers: Record<string, string> = AUTH) =>
    api.app.inject({ method: "POST", url: `${PAGE}/action`, headers, payload: payload as object });
  return { api, act, dispatchOverlayAction };
}

describe("player overlay API", () => {
  it("serves the page without a token, state and actions only with one", async () => {
    const { api, act } = setup();
    const page = await api.app.inject({ method: "GET", url: `${PAGE}?token=x` });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect((await api.app.inject({ method: "GET", url: `${PAGE}/state` })).statusCode).toBe(401);
    expect((await act({ type: "play_pause" }, {})).statusCode).toBe(401);
    expect(routePermission("GET", `${PAGE}/state`)).toBe("state.read");
    expect(routePermission("POST", `${PAGE}/action`)).toBe("input");
  });

  it("allows exactly the script of the page", async () => {
    const { api } = setup();
    const page = await api.app.inject({ method: "GET", url: PAGE });
    const start = page.body.toLowerCase().indexOf("<script>");
    const end = page.body.toLowerCase().indexOf("</script>", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(page.body.toLowerCase().indexOf("<script>", start + 1)).toBe(-1);
    const script = page.body.slice(start + "<script>".length, end);
    const csp = String(page.headers["content-security-policy"]);
    expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(() => new Function(script)).not.toThrow();
    expect(HTML_OVERLAY_PAGE).not.toContain("innerHTML");
  });

  it("passes on valid actions and nothing else", async () => {
    const { act, dispatchOverlayAction } = setup();
    const valid = [
      { type: "play_pause" },
      { type: "seek_relative", deltaSec: -10 },
      { type: "select_track", kind: "sub", id: "no" },
      { type: "set_quality", qualityId: "720_8" },
      { type: "set_speed", speed: 0.75 },
      { type: "set_aspect", aspect: "zoom" },
    ];
    for (const action of valid) {
      expect((await act(action)).statusCode, JSON.stringify(action)).toBe(200);
      expect(dispatchOverlayAction).toHaveBeenLastCalledWith(action);
    }
    dispatchOverlayAction.mockClear();
    const invalid = [
      {},
      [],
      { type: "none" },
      { type: "toString" },
      { type: "play_pause", extra: 1 },
      { type: "seek_absolute" },
      { type: "seek_absolute", positionSec: "10" },
      { type: "seek_absolute", positionSec: -1 },
      { type: "seek_relative", deltaSec: 1e300 },
      { type: "select_track", kind: "video", id: 1 },
      { type: "select_track", kind: "audio", id: "../x" },
      { type: "set_subtitle_delay", delayMs: 10_001 },
      { type: "set_quality", qualityId: "8k" },
      { type: "set_speed", speed: 100 },
      { type: "set_aspect", aspect: "wide" },
      { type: "set_accent", accent: "#fff" },
    ];
    for (const action of invalid) {
      const res = await act(action);
      expect(res.statusCode, JSON.stringify(action)).toBe(400);
      expect(res.json()).toMatchObject({ ok: false, error: "validation_error" });
    }
    expect(playerOverlayActionBodySchema.safeParse({ type: "seek_relative", deltaSec: Number.NaN }).success).toBe(
      false,
    );
    expect(dispatchOverlayAction).not.toHaveBeenCalled();
  });
});
