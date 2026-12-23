import type { UpdateStatusDto } from "@qouchpotato/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkForUpdates,
  DaemonClient,
  getUpdateStatus,
  patchUpdateSettings,
  useUpdateRestart,
  useUpdates,
  useUpdateSettings,
} from "../src/index.js";
import { FakeWebSocket, capabilities, flushAsync, makeState } from "./support.js";

const BASE = "http://htpc.local:8080";

export function makeStatus(patch: Partial<UpdateStatusDto> = {}): UpdateStatusDto {
  return {
    state: "available",
    current_version: "0.2.8",
    latest_version: "0.3.0",
    release_url: "https://github.com/toeck98/QouchPotato/releases/tag/v0.3.0",
    release_notes: "## Neu\n- Dinge",
    published_at: "2026-12-20T10:00:00Z",
    installer_asset: "QouchPotato-Setup-0.3.0-x64.exe",
    installer_size: 1000,
    progress_pct: null,
    can_install: true,
    install_mode: "system",
    reason: null,
    last_check_at: null,
    last_result: null,
    blocked_versions: [],
    deferred_source: null,
    install_pending: false,
    ...patch,
  };
}

interface Call {
  method: string;
  path: string;
  body: string | undefined;
  headers: Record<string, string>;
}

let calls: Call[];
let routes: Record<string, () => { status?: number; body: unknown }>;

beforeEach(() => {
  calls = [];
  routes = {};
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path: url.pathname,
        body: init?.body as string | undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const route = routes[`${method} ${url.pathname}`];
      if (!route)
        return new Response(JSON.stringify({ ok: false, error: "not_found", message: "nope" }), { status: 404 });
      const { status = 200, body } = route();
      return new Response(JSON.stringify(body), { status });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
});

const ok =
  (updates: UpdateStatusDto, extra: object = {}) =>
  () => ({ body: { ok: true, updates, ...extra } });

describe("update REST helpers", () => {
  it("send the POSTs without any request parameters and return the typed status", async () => {
    routes["GET /api/v1/updates/status"] = ok(makeStatus());
    routes["POST /api/v1/updates/check"] = ok(makeStatus({ state: "up_to_date" }));
    const client = new DaemonClient({ baseUrl: BASE, token: "t" });
    expect((await getUpdateStatus(client))?.state).toBe("available");
    expect((await checkForUpdates(client))?.state).toBe("up_to_date");
    const post = calls.find((c) => c.method === "POST");
    // The parameterless API: nothing but the empty JSON object the shared HTTP client sends for every body-less POST.
    expect(post?.body).toBe("{}");
  });

  it("returns null for a daemon without the update API body shape", async () => {
    routes["GET /api/v1/updates/status"] = () => ({ body: { ok: true } });
    expect(await getUpdateStatus(new DaemonClient({ baseUrl: BASE }))).toBeNull();
  });

  it("patchUpdateSettings rejects out-of-range idle minutes locally", async () => {
    const client = new DaemonClient({ baseUrl: BASE });
    await expect(patchUpdateSettings(client, { idle_minutes: 0 })).rejects.toThrow(RangeError);
    await expect(patchUpdateSettings(client, { idle_minutes: 1441 })).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("useUpdates", () => {
  it("loads the status, then check / install / cancel update it without a body", async () => {
    routes["GET /api/v1/updates/status"] = ok(makeStatus());
    routes["POST /api/v1/updates/check"] = ok(makeStatus({ state: "up_to_date", latest_version: "0.2.8" }));
    routes["POST /api/v1/updates/install"] = ok(makeStatus({ state: "deferred", install_pending: true }), {
      status: "deferred",
    });
    routes["POST /api/v1/updates/cancel"] = ok(makeStatus(), { cancelled: true });
    const client = new DaemonClient({ baseUrl: BASE, token: "t" });
    const { result } = renderHook(() => useUpdates(client));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.status?.latest_version).toBe("0.3.0");

    await act(() => result.current.check());
    expect(result.current.status?.state).toBe("up_to_date");
    await act(() => result.current.install());
    expect(result.current.status?.state).toBe("deferred");
    await act(() => result.current.cancel());
    expect(result.current.status?.state).toBe("available");
    expect(result.current.error).toBeNull();

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.path)).toEqual([
      "/api/v1/updates/check",
      "/api/v1/updates/install",
      "/api/v1/updates/cancel",
    ]);
    for (const p of posts) {
      expect(p.body).toBe("{}");
      expect(p.headers.Authorization).toBe("Bearer t");
    }
  });

  it("surfaces a 409 with the daemon's message and keeps the old status", async () => {
    routes["GET /api/v1/updates/status"] = ok(makeStatus({ state: "up_to_date" }));
    routes["POST /api/v1/updates/install"] = () => ({
      status: 409,
      body: { ok: false, error: "up_to_date", message: "Bereits auf dem neuesten Stand" },
    });
    const client = new DaemonClient({ baseUrl: BASE });
    const { result } = renderHook(() => useUpdates(client));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.install());
    expect(result.current.error).toBe("Bereits auf dem neuesten Stand");
    expect(result.current.installing).toBe(false);
    expect(result.current.status?.state).toBe("up_to_date");
  });

  it("reports an unreachable daemon", async () => {
    const client = new DaemonClient({ baseUrl: BASE });
    routes["GET /api/v1/updates/status"] = ok(makeStatus());
    const { result } = renderHook(() => useUpdates(client));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await act(() => result.current.check());
    expect(result.current.error).toBe("Daemon nicht erreichbar");
  });

  it("follows the WS v2 `updates` state slice", async () => {
    routes["GET /api/v1/updates/status"] = ok(makeStatus());
    const client = new DaemonClient({ baseUrl: BASE });
    client.start();
    const { result } = renderHook(() => useUpdates(client));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "HELLO_ACK", protocol_version: 2, instance_id: "i", server_version: "0.2.8", capabilities });
    ws.serverSend({
      type: "SNAPSHOT",
      seq: 1,
      state: makeState({ updates: makeStatus({ state: "downloading", progress_pct: 40 }) } as never),
    });
    await flushAsync();
    expect(result.current.status?.state).toBe("downloading");
    ws.serverSend({
      type: "PATCH",
      seq: 2,
      base_seq: 1,
      ops: [{ op: "replace", path: "/updates/state", value: "installing" }],
    });
    await flushAsync();
    expect(result.current.status?.state).toBe("installing");
    client.stop();
  });

  it("polls when pollMs is set", async () => {
    vi.useFakeTimers();
    routes["GET /api/v1/updates/status"] = ok(makeStatus());
    const client = new DaemonClient({ baseUrl: BASE });
    renderHook(() => useUpdates(client, { pollMs: 1000 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(calls.filter((c) => c.path === "/api/v1/updates/status").length).toBeGreaterThanOrEqual(3);
  });
});

describe("useUpdateSettings", () => {
  it("loads settings and persists a patch via PATCH /api/v1/settings", async () => {
    const updates = { auto_check: true, auto_install: false, idle_minutes: 30, channel: "stable" };
    routes["GET /api/v1/settings"] = () => ({ body: { ok: true, settings: { updates } } });
    routes["PATCH /api/v1/settings"] = () => ({
      body: { ok: true, settings: { updates: { ...updates, auto_install: true } } },
    });
    const client = new DaemonClient({ baseUrl: BASE });
    const { result } = renderHook(() => useUpdateSettings(client));
    await waitFor(() => expect(result.current.settings?.idle_minutes).toBe(30));
    await act(async () => {
      expect(await result.current.save({ auto_install: true })).toBe(true);
    });
    expect(result.current.settings?.auto_install).toBe(true);
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")?.body ?? "{}")).toEqual({
      updates: { auto_install: true },
    });
    await act(async () => {
      expect(await result.current.save({ idle_minutes: 0 })).toBe(false);
    });
    expect(result.current.error).toMatch(/1 bis 1440/);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });
});

describe("useUpdateRestart", () => {
  it("waits for BYE update, probes until the version changes, then calls onReady once", async () => {
    vi.useFakeTimers();
    let version = "0.2.8";
    let down = false;
    routes["GET /health"] = () => ({ body: { ok: true } });
    const client = new DaemonClient({ baseUrl: BASE });
    client.start();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({
      type: "HELLO_ACK",
      protocol_version: 2,
      instance_id: "i",
      server_version: version,
      capabilities: { ...capabilities, version },
    });
    ws.serverSend({ type: "SNAPSHOT", seq: 1, state: makeState({ updates: makeStatus() } as never) });
    const fetchOk = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (down) throw new TypeError("Failed to fetch");
        const path = new URL(String(input)).pathname;
        if (path === "/api/v1/capabilities") return new Response(JSON.stringify({ ...capabilities, version }));
        return fetchOk(input, init);
      }),
    );
    const onReady = vi.fn();
    const { result } = renderHook(() => useUpdateRestart(client, { onReady, pollMs: 1000 }));
    expect(result.current.restarting).toBe(false);
    ws.serverSend({ type: "BYE", reason: "update" });
    expect(result.current).toEqual({ restarting: true, targetVersion: "0.3.0" });

    down = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(onReady).not.toHaveBeenCalled();
    down = false; // back, but still the old version
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(onReady).not.toHaveBeenCalled();
    version = "0.3.0";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    client.stop();
  });

  it("ignores other BYE reasons", () => {
    const client = new DaemonClient({ baseUrl: BASE });
    client.start();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    const { result } = renderHook(() => useUpdateRestart(client, { onReady: vi.fn() }));
    ws.serverSend({ type: "BYE", reason: "shutdown" });
    expect(result.current.restarting).toBe(false);
    client.stop();
  });
});
