import { defaultSettings, type Settings } from "@qouchpotato/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonClient,
  DEFAULT_UI_SETTINGS,
  fetchSettings,
  mergeSettings,
  patchSettings,
  uiSettingsOf,
  useSettings,
} from "../src/index.js";
import { FakeWebSocket, flushAsync, makeState } from "./support.js";

const BASE = "http://htpc.local:8080";

let server: Settings;
let patches: unknown[];
let gets: number;
/** Overrides the next answers (`null`: regular behaviour). */
let fail: { status: number; body: unknown } | null;
/** Holds PATCH answers back until released. */
let gate: Promise<void> | null;

beforeEach(() => {
  server = defaultSettings();
  patches = [];
  gets = 0;
  fail = null;
  gate = null;
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (String(input).endsWith("/api/v1/state")) return json(makeState());
      const answer = fail;
      if (init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as object;
        patches.push(patch);
        if (gate) await gate;
        if (answer) return json(answer.body, answer.status);
        server = mergeSettings(server, patch);
      } else {
        gets++;
        if (answer) return json(answer.body, answer.status);
      }
      return json({ ok: true, settings: server });
    }),
  );
});

const makeClient = () => new DaemonClient({ baseUrl: BASE });
const rejected = { status: 400, body: { ok: false, error: "validation_error", message: "Ungültiger Wert" } };

describe("settings helpers", () => {
  it("DEFAULT_UI_SETTINGS are the protocol defaults", () => {
    expect(DEFAULT_UI_SETTINGS).toEqual(defaultSettings().ui);
  });

  it("uiSettingsOf fills everything an older daemon does not send", () => {
    expect(uiSettingsOf(null)).toEqual(DEFAULT_UI_SETTINGS);
    expect(uiSettingsOf({ updates: {} } as unknown as Settings)).toEqual(DEFAULT_UI_SETTINGS);
    const old = { ui: { language: "en", safe_area_pct: 5 } } as unknown as Settings;
    expect(uiSettingsOf(old)).toEqual({ ...DEFAULT_UI_SETTINGS, language: "en", safe_area_pct: 5 });
  });

  it("mergeSettings merges sections and replaces values without touching its input", () => {
    const before = defaultSettings();
    const next = mergeSettings(before, { ui: { language: "en" }, immich: { album_ids: ["a"] } });
    expect(next).toEqual({
      ...before,
      ui: { ...before.ui, language: "en" },
      immich: { ...before.immich, album_ids: ["a"] },
    });
    expect(before).toEqual(defaultSettings());
  });

  it("fetchSettings / patchSettings return the settings, null for foreign bodies, and throw on errors", async () => {
    const client = makeClient();
    expect(await fetchSettings(client)).toEqual(defaultSettings());
    expect((await patchSettings(client, { ui: { safe_area_pct: 4 } }))?.ui.safe_area_pct).toBe(4);
    expect(patches).toEqual([{ ui: { safe_area_pct: 4 } }]);
    fail = { status: 200, body: { ok: true } };
    expect(await fetchSettings(client)).toBeNull();
    fail = rejected;
    await expect(patchSettings(client, { ui: { safe_area_pct: 99 } })).rejects.toThrow("Ungültiger Wert");
  });
});

describe("useSettings", () => {
  it("optimistic update: visible before the daemon answered, kept afterwards", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useSettings(client));
    expect(result.current).toMatchObject({ settings: null, loading: true, saving: false });
    await waitFor(() => expect(result.current.loading).toBe(false));

    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    let done: Promise<boolean> | undefined;
    act(() => {
      done = result.current.save({ ui: { animations: "reduced" } });
    });
    expect(result.current.settings?.ui.animations).toBe("reduced");
    expect(result.current.saving).toBe(true);
    release();
    await act(async () => expect(await done).toBe(true));
    expect(result.current).toMatchObject({ saving: false, error: null });
    expect(result.current.settings).toEqual(server);
  });

  it("a rejected change is undone and the error is shown until the next success", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useSettings(client));
    await waitFor(() => expect(result.current.settings).not.toBeNull());
    fail = rejected;
    await act(async () => expect(await result.current.save({ ui: { pixel_shift_px: 99 } })).toBe(false));
    expect(result.current.settings?.ui.pixel_shift_px).toBe(4);
    expect(result.current).toMatchObject({ error: "Ungültiger Wert", saving: false });
    fail = null;
    await act(async () => expect(await result.current.save({ ui: { pixel_shift_px: 5 } })).toBe(true));
    expect(result.current.error).toBeNull();
    expect(result.current.settings?.ui.pixel_shift_px).toBe(5);
  });

  it("fast successive changes are sent one after another and never flicker back", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useSettings(client));
    await waitFor(() => expect(result.current.settings).not.toBeNull());
    const seen: (number | undefined)[] = [];
    let all: Promise<boolean[]> | undefined;
    act(() => {
      all = Promise.all([1, 2, 3].map((n) => result.current.save({ ui: { safe_area_pct: n } })));
    });
    seen.push(result.current.settings?.ui.safe_area_pct);
    await act(async () => {
      await all;
    });
    seen.push(result.current.settings?.ui.safe_area_pct);
    expect(seen).toEqual([3, 3]);
    expect(patches).toEqual([1, 2, 3].map((n) => ({ ui: { safe_area_pct: n } })));
  });

  it("a failed first load is reported and repeated when the daemon connects", async () => {
    fail = { status: 503, body: { error: "settings_unavailable", message: "Nicht verfügbar" } };
    const client = makeClient();
    const { result } = renderHook(() => useSettings(client));
    await waitFor(() => expect(result.current.error).toBe("Nicht verfügbar"));
    expect(result.current).toMatchObject({ settings: null, loading: false });
    fail = null;
    act(() => client.start());
    FakeWebSocket.last.serverOpen();
    await waitFor(() => expect(result.current.settings).toEqual(server));
    expect(result.current.error).toBeNull();
    await flushAsync();
    expect(gets).toBe(2);
    client.stop();
  });
});
