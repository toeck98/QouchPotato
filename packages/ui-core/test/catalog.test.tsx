import type { CatalogItem, CatalogSection, DashboardRow } from "@qouchpotato/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonClient,
  DaemonHttpError,
  fetchCatalogDetail,
  fetchCatalogSection,
  playCatalogItem,
  useCatalogDetail,
  useCatalogSection,
} from "../src/index.js";
import { capabilities, FakeWebSocket, flushAsync, makeState } from "./support.js";

const BASE = "http://htpc.local:8080";

const item = (id: string): CatalogItem => ({
  id,
  provider: "jellyfin",
  kind: "movie",
  title: id,
  badges: [],
  images: {},
  actions: ["play"],
});
const rows = (...ids: string[]): DashboardRow[] => [
  { id: "row", title: "Reihe", layout: "poster", provider: "jellyfin", items: ids.map(item) },
];
const sectionBody = (section: string, list: DashboardRow[]) => ({
  section,
  profile: null,
  generated_at: "2026-12-23T10:00:00.000Z",
  rows: list,
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
}
interface Answer {
  status?: number;
  body?: unknown;
  etag?: string;
  /** Answer only once this promise resolved. */
  after?: Promise<unknown>;
}

let calls: Call[];
let answer: (call: Call) => Answer;

beforeEach(() => {
  calls = [];
  answer = () => ({ status: 404, body: { ok: false, error: "not_found", message: "Route nicht gefunden" } });
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).slice(BASE.length);
      const signal = init?.signal as AbortSignal;
      if (url === "/api/v1/state") return new Response(JSON.stringify(makeState()), { status: 200 });
      const call: Call = {
        method: init?.method ?? "GET",
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        signal,
      };
      calls.push(call);
      const { status = 200, body, etag, after } = answer(call);
      if (after) {
        await Promise.race([
          after,
          new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
        ]);
      }
      return new Response(status === 304 ? null : JSON.stringify(body), {
        status,
        ...(etag ? { headers: { ETag: etag } } : {}),
      });
    }),
  );
});

/** Opens the fake socket as a negotiated v2 connection. */
function openV2(): FakeWebSocket {
  const ws = FakeWebSocket.last;
  ws.serverOpen();
  ws.serverSend({
    type: "HELLO_ACK",
    protocol_version: 2,
    instance_id: "id",
    server_version: "0.2.9",
    capabilities,
  });
  ws.serverSend({ type: "SNAPSHOT", seq: 1, state: makeState() });
  return ws;
}
const invalidate = (ws: FakeWebSocket, payload: object = {}) =>
  ws.serverSend({ type: "EVENT", name: "catalog_invalidated", payload, ts: "2026-12-23T10:00:00Z" });

const makeClient = () => new DaemonClient({ baseUrl: BASE, token: "t" });

describe("catalog REST helpers", () => {
  it("fetchCatalogSection returns rows and ETag and sends token and profile", async () => {
    answer = () => ({ body: sectionBody("movies", rows("jf:1")), etag: '"v1"' });
    const result = await fetchCatalogSection({ client: makeClient(), section: "movies", profile: "an na" });
    expect(result).toEqual({ notModified: false, data: sectionBody("movies", rows("jf:1")), etag: '"v1"' });
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/v1/catalog/movies?profile=an%20na" });
    expect(calls[0]?.headers).toEqual({ Authorization: "Bearer t" });
  });

  it("sends If-None-Match for a known ETag and reports 304", async () => {
    answer = () => ({ status: 304 });
    const result = await fetchCatalogSection({ client: makeClient(), section: "home", etag: '"v1"' });
    expect(result).toEqual({ notModified: true, etag: '"v1"' });
    expect(calls[0]?.headers["If-None-Match"]).toBe('"v1"');
  });

  it("404 and unexpected bodies are an empty section, other errors throw", async () => {
    const client = makeClient();
    for (const a of [{ status: 404, body: {} }, { body: { ok: true } }, { body: null }]) {
      answer = () => a;
      const result = await fetchCatalogSection({ client, section: "home" });
      expect(result).toMatchObject({ notModified: false, data: { section: "home", rows: [] }, etag: null });
    }
    answer = () => ({ status: 403, body: { error: "forbidden", message: "Nicht erlaubt" } });
    await expect(fetchCatalogSection({ client, section: "home" })).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Nicht erlaubt",
    });
  });

  it("fetchCatalogDetail encodes the id; 404 and unexpected bodies are null", async () => {
    const client = makeClient();
    answer = () => ({ body: { ...item("jf:a/b"), genres: ["Drama"] } });
    expect(await fetchCatalogDetail({ client, id: "jf:a/b" })).toMatchObject({ id: "jf:a/b", genres: ["Drama"] });
    expect(calls[0]?.url).toBe("/api/v1/catalog/item/jf%3Aa%2Fb");
    answer = () => ({ status: 404, body: { error: "not_found" } });
    expect(await fetchCatalogDetail({ client, id: "jf:x" })).toBeNull();
    answer = () => ({ body: { ok: true } });
    expect(await fetchCatalogDetail({ client, id: "jf:x" })).toBeNull();
    answer = () => ({ status: 500, body: {} });
    await expect(fetchCatalogDetail({ client, id: "jf:x" })).rejects.toBeInstanceOf(DaemonHttpError);
  });

  it("playCatalogItem posts only what was given and passes the daemon's error on", async () => {
    const client = makeClient();
    answer = () => ({ body: { ok: true, started: true } });
    expect(await playCatalogItem({ client, id: "jf:1" })).toEqual({ ok: true, started: true });
    await playCatalogItem({ client, id: "jf:1", resume: false, profile: "anna" });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["POST", "/api/v1/catalog/play", { id: "jf:1" }],
      ["POST", "/api/v1/catalog/play", { id: "jf:1", resume: false, profile: "anna" }],
    ]);
    answer = () => ({ status: 503, body: { error: "provider_unavailable", message: "Jellyfin fehlt" } });
    await expect(playCatalogItem({ client, id: "jf:1" })).rejects.toThrow("Jellyfin fehlt");
  });
});

describe("useCatalogSection", () => {
  it("loads the rows, then revalidates with the ETag and keeps the same data on 304", async () => {
    answer = () => ({ body: sectionBody("home", rows("jf:1")), etag: '"v1"' });
    const client = makeClient();
    const { result } = renderHook(() => useCatalogSection("home", { client }));
    expect(result.current).toMatchObject({ loading: true, data: null, rows: [] });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const data = result.current.data;
    expect(data?.rows[0]?.items[0]?.id).toBe("jf:1");

    answer = () => ({ status: 304 });
    act(() => result.current.refresh());
    await flushAsync();
    expect(calls[1]?.headers["If-None-Match"]).toBe('"v1"');
    expect(result.current.data).toBe(data);
  });

  it("switching sections never shows foreign rows and shows known rows at once (stale-while-revalidate)", async () => {
    answer = (c) => ({ body: sectionBody("x", rows(c.url)), etag: `"${c.url}"` });
    const client = makeClient();
    const { result, rerender } = renderHook(({ section }) => useCatalogSection(section, { client }), {
      initialProps: { section: "home" as CatalogSection },
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    rerender({ section: "movies" });
    expect(result.current).toMatchObject({ loading: true, rows: [] });
    await waitFor(() => expect(result.current.rows[0]?.items[0]?.id).toBe("/api/v1/catalog/movies"));
    rerender({ section: "home" });
    expect(result.current.loading).toBe(false);
    expect(result.current.rows[0]?.items[0]?.id).toBe("/api/v1/catalog/home");
    await flushAsync();
    expect(calls.map((c) => c.url.split("/").at(-1))).toEqual(["home", "movies", "home"]);
  });

  it("aborts a superseded request; its late answer is ignored", async () => {
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = () =>
      calls.length === 1
        ? { body: sectionBody("home", rows("jf:old")), after: slow }
        : { body: sectionBody("home", rows("jf:new")) };
    const client = makeClient();
    const { result, unmount } = renderHook(() => useCatalogSection("home", { client }));
    act(() => result.current.refresh());
    expect(calls[0]?.signal.aborted).toBe(true);
    release();
    await waitFor(() => expect(result.current.rows[0]?.items[0]?.id).toBe("jf:new"));
    await flushAsync();
    expect(result.current.rows[0]?.items[0]?.id).toBe("jf:new");
    expect(result.current.error).toBeNull();

    answer = () => ({ body: {}, after: new Promise(() => {}) });
    act(() => result.current.refresh());
    unmount();
    expect(calls[2]?.signal.aborted).toBe(true);
  });

  it("re-fetches on a matching catalog_invalidated only", async () => {
    answer = () => ({ body: sectionBody("home", rows("jf:1")) });
    const client = makeClient();
    const { result } = renderHook(() =>
      useCatalogSection("home", { client, profile: "anna", providers: ["jellyfin", "steam"] }),
    );
    act(() => client.start());
    const ws = openV2();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(calls).toHaveLength(1);

    for (const payload of [{ provider: "twitch" }, { profile: "ben" }, { provider: "jellyfin", profile: "ben" }]) {
      invalidate(ws, payload);
    }
    ws.serverSend({ type: "EVENT", name: "profiles_updated", payload: {}, ts: "x" });
    await flushAsync();
    expect(calls).toHaveLength(1);

    let expected = 1;
    for (const payload of [{}, { provider: "steam" }, { profile: "anna" }]) {
      invalidate(ws, payload);
      await flushAsync();
      expect(calls).toHaveLength(++expected);
    }
    client.stop();
  });

  it("the view across all profiles reacts to every profile; disabled hooks do nothing", async () => {
    answer = () => ({ body: sectionBody("home", []) });
    const client = makeClient();
    const { rerender } = renderHook(({ enabled }) => useCatalogSection("home", { client, enabled }), {
      initialProps: { enabled: true },
    });
    act(() => client.start());
    const ws = openV2();
    await flushAsync();
    invalidate(ws, { profile: "ben" });
    await flushAsync();
    expect(calls).toHaveLength(2);
    rerender({ enabled: false });
    invalidate(ws);
    await flushAsync();
    expect(calls).toHaveLength(2);
    client.stop();
  });

  it("keeps the last rows on an error and recovers after a reconnect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      answer = () => ({ body: sectionBody("home", rows("jf:1")) });
      const client = makeClient();
      const { result } = renderHook(() => useCatalogSection("home", { client }));
      act(() => client.start());
      openV2();
      await flushAsync();
      await flushAsync();
      expect(result.current.rows).toHaveLength(1);
      answer = () => ({ status: 500, body: { error: "internal_error", message: "kaputt" } });
      act(() => result.current.refresh());
      await flushAsync();
      await flushAsync();
      expect(result.current).toMatchObject({ error: "kaputt", loading: false });
      expect(result.current.rows).toHaveLength(1);

      answer = () => ({ body: sectionBody("home", rows("jf:1", "jf:2")) });
      const before = calls.length;
      FakeWebSocket.last.serverClose();
      act(() => vi.advanceTimersByTime(20_000));
      openV2();
      await flushAsync();
      await flushAsync();
      expect(calls.length).toBe(before + 1);
      expect(result.current.error).toBeNull();
      expect(result.current.rows[0]?.items).toHaveLength(2);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed first request once the daemon is connected", async () => {
    answer = () => ({ status: 503, body: { error: "starting", message: "Startet" } });
    const client = makeClient();
    const { result } = renderHook(() => useCatalogSection("home", { client }));
    await waitFor(() => expect(result.current.error).toBe("Startet"));
    answer = () => ({ body: sectionBody("home", rows("jf:1")) });
    act(() => client.start());
    openV2();
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    client.stop();
  });
});

describe("useCatalogDetail", () => {
  it("loads, switches, and clears details", async () => {
    answer = (c) => ({ body: item(decodeURIComponent(c.url.split("/").at(-1) as string)) });
    const client = makeClient();
    const { result, rerender } = renderHook(({ id }) => useCatalogDetail(id, { client }), {
      initialProps: { id: "jf:1" as string | null },
    });
    expect(result.current).toMatchObject({ loading: true, detail: null });
    await waitFor(() => expect(result.current.detail?.id).toBe("jf:1"));
    rerender({ id: "jf:2" });
    expect(result.current).toMatchObject({ loading: true, detail: null });
    await waitFor(() => expect(result.current.detail?.id).toBe("jf:2"));
    rerender({ id: null });
    expect(result.current).toMatchObject({ loading: false, detail: null, error: null });
  });

  it("unknown items settle as null, failures keep what is known", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useCatalogDetail("jf:1", { client }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current).toMatchObject({ detail: null, error: null });
    answer = () => ({ body: item("jf:1") });
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.detail?.id).toBe("jf:1"));
    answer = () => ({ status: 503, body: { message: "weg" } });
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.error).toBe("weg"));
    expect(result.current.detail?.id).toBe("jf:1");
  });

  it("re-fetches when the item's provider is invalidated", async () => {
    answer = () => ({ body: item("jf:1") });
    const client = makeClient();
    const { result } = renderHook(() => useCatalogDetail("jf:1", { client }));
    act(() => client.start());
    const ws = openV2();
    await waitFor(() => expect(result.current.detail).not.toBeNull());
    invalidate(ws, { provider: "steam" });
    await flushAsync();
    expect(calls).toHaveLength(1);
    invalidate(ws, { provider: "jellyfin" });
    await flushAsync();
    expect(calls).toHaveLength(2);
    client.stop();
  });
});
