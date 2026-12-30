/** PR 32: signed trailer files with byte ranges, and what the launcher is told about a card. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { trailerPreviewResponseSchema, trailerQueueResponseSchema } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ApiTrailers,
  DaemonApiServer,
  DeviceStore,
  MediaUrlSigner,
  PairingService,
  parseRange,
  StateStore,
  trailerKey,
} from "../src/index.js";

const KEY = trailerKey({ lane: "youtube", ref: "aqz-KE-bpKQ" }, "0a1b2c3d");
const BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const ITEM = { status: "ready", choice: "auto", source: "steam", video: null } as const;
const TOKEN = ["test", "token", "value"].join("-");

describe("parseRange", () => {
  it.each([
    ["bytes=0-99", { start: 0, end: 99 }],
    ["bytes=900-", { start: 900, end: 999 }],
    ["bytes=900-5000", { start: 900, end: 999 }],
    ["bytes=-100", { start: 900, end: 999 }],
    ["bytes=-5000", { start: 0, end: 999 }],
    ["bytes=1000-", "unsatisfiable"],
    ["bytes=-0", "unsatisfiable"],
    ["bytes=5-2", null],
    ["bytes=-", null],
    ["bytes=0-1,5-9", null],
    ["items=0-1", null],
    ["", null],
    [undefined, null],
  ])("%s", (header, expected) => expect(parseRange(header, 1000)).toEqual(expected));

  it("never leaves the file", () => {
    for (let size = 0; size <= 4; size++) {
      for (const first of ["", "0", "1", "3", "4", "9"]) {
        for (const last of ["", "0", "1", "3", "4", "9"]) {
          const range = parseRange(`bytes=${first}-${last}`, size);
          if (range === null || range === "unsatisfiable") continue;
          expect(range.start).toBeGreaterThanOrEqual(0);
          expect(range.end).toBeGreaterThanOrEqual(range.start);
          expect(range.end).toBeLessThan(size);
        }
      }
    }
  });
});

describe("trailer routes", () => {
  let dir: string;
  let api: DaemonApiServer;
  let trailers: ApiTrailers & { ready?: (ids: string[]) => void };
  const signer = new MediaUrlSigner(Buffer.alloc(32, 7));
  const auth = { authorization: `Bearer ${TOKEN}`, host: "localhost" };

  const QUEUE = {
    enabled: true,
    counts: { running: 1, queued: 0, waiting: 0, failed: 0 },
    items: [
      {
        id: "jf:1",
        title: "Film",
        season: null,
        provider: "jellyfin" as const,
        source: "youtube" as const,
        status: "running" as const,
        priority: 1,
        wait: null,
        until: null,
        error: null,
      },
    ],
  };
  const create = (deps: { trailers?: ApiTrailers; pairing?: PairingService; activity?: object }) =>
    new DaemonApiServer(
      { server: { host: "127.0.0.1", port: 0, auth_token: TOKEN } } as never,
      { state: new StateStore(), mediaSigner: signer, ...deps } as never,
    );

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "qp-stream-"));
    const file = path.join(dir, "trailer.mp4");
    writeFileSync(file, BODY);
    trailers = {
      preview: vi.fn(async (id) =>
        id === "jf:1"
          ? {
              status: "ready" as const,
              file: { key: KEY, duration_s: 90, width: 3840, height: 2160, has_audio: true },
            }
          : { status: "pending" as const },
      ),
      file: vi.fn((key) =>
        key === KEY
          ? { path: file, bytes: BODY.length, sha256: createHash("sha256").update(BODY).digest("hex") }
          : null,
      ),
      broken: vi.fn(async () => {}),
      item: vi.fn(async () => ITEM),
      override: vi.fn(async (id) => (id === "jf:1" ? { ...ITEM, choice: "video" as const } : null)),
      sync: vi.fn(async () => {}),
      queue: vi.fn(() => QUEUE),
      youtube: true,
      onReady: (listener) => {
        trailers.ready = listener;
        return () => delete trailers.ready;
      },
    };
    api = create({ trailers });
  });
  afterEach(async () => {
    await api.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const preview = (payload: object, target = api) =>
    target.app.inject({ method: "POST", url: "/api/v1/trailers/preview", headers: auth, payload });
  const signed = (key = KEY) => signer.buildSignedPath("video", "trailer", key, 60);
  const get = (url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
    api.app.inject({ method, url, headers: { host: "localhost", ...headers } });

  it("gives the launcher a signed address that works without a token", async () => {
    const response = await preview({ item_id: "jf:1", codecs: ["av1", "h264"] });
    const body = trailerPreviewResponseSchema.parse(response.json());
    expect(trailers.preview).toHaveBeenCalledWith("jf:1", ["av1", "h264"]);
    expect(body).toMatchObject({ status: "ready", trailer: { key: KEY, height: 2160 } });
    const file = await get(body.trailer?.url ?? "");
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(BODY)).toBe(true);
    expect(file.headers).toMatchObject({
      "content-type": "video/mp4",
      "content-length": "1000",
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    });
    // The same address for a while, so that the browser can use its cache.
    expect((await preview({ item_id: "jf:1" })).json().trailer.url).toBe(body.trailer?.url);
    expect((await preview({ item_id: "jf:2" })).json()).toEqual({ ok: true, status: "pending" });
  });

  it("lists the queue for the settings, with the token only", async () => {
    const url = "/api/v1/trailers/queue";
    const response = await api.app.inject({ method: "GET", url, headers: auth });
    expect(trailerQueueResponseSchema.parse(response.json())).toEqual({ ok: true, ...QUEUE });
    expect((await api.app.inject({ method: "GET", url, headers: { host: "localhost" } })).statusCode).toBe(401);
    const without = create({});
    expect((await without.app.inject({ method: "GET", url, headers: auth })).json()).toMatchObject({
      enabled: false,
      items: [],
    });
    await without.stop();
  });

  it("answers byte ranges", async () => {
    const part = await get(signed(), { range: "bytes=10-19" });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 10-19/1000");
    expect(part.headers["content-length"]).toBe("10");
    expect(part.rawPayload.equals(BODY.subarray(10, 20))).toBe(true);

    const beyond = await get(signed(), { range: "bytes=1000-" });
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers["content-range"]).toBe("bytes */1000");

    const head = await get(signed(), { range: "bytes=0-9" }, "HEAD");
    expect([head.statusCode, head.headers["content-length"], head.rawPayload.length]).toEqual([206, "10", 0]);
  });

  it("respects If-Range and If-None-Match", async () => {
    const { etag } = (await get(signed())).headers as { etag: string };
    expect((await get(signed(), { range: "bytes=0-9", "if-range": etag })).statusCode).toBe(206);
    expect((await get(signed(), { range: "bytes=0-9", "if-range": '"other"' })).statusCode).toBe(200);
    expect((await get(signed(), { "if-none-match": `"x", ${etag}` })).statusCode).toBe(304);
  });

  it("refuses anything that is not signed for exactly this video", async () => {
    const image = signer.buildSignedPath("img", "trailer", KEY, 60).replace("/img/v1", "/video/v1");
    const other = signed("yt-other-0a1b2c3d").replace("yt-other-0a1b2c3d", KEY);
    const expired = new MediaUrlSigner(Buffer.alloc(32, 7), { now: () => Date.now() - 3_600_000 });
    const old = expired.buildSignedPath("video", "trailer", KEY, 60);
    for (const url of [`/video/v1/trailer/${KEY}`, image, other, old, `${signed()}x`]) {
      expect((await get(url)).statusCode, url).toBe(403);
    }
    expect(trailers.file).not.toHaveBeenCalled();
  });

  it("only knows files of the cache", async () => {
    for (const key of ["yt-gone-0a1b2c3d", "../trailer", "..\\trailer", "trailer.mp4\0"]) {
      expect((await get(signed(key))).statusCode, key).toBe(404);
    }
  });

  it("needs the token of the launcher for everything else", async () => {
    const response = await api.app.inject({
      method: "POST",
      url: "/api/v1/trailers/preview",
      headers: { host: "localhost" },
      payload: { item_id: "jf:1" },
    });
    expect(response.statusCode).toBe(401);
    expect((await preview({ item_id: "jf:1", codecs: ["mpeg2"] })).statusCode).toBe(400);
  });

  it("passes on files that cannot be played", async () => {
    const response = await api.app.inject({
      method: "POST",
      url: "/api/v1/trailers/error",
      headers: auth,
      payload: { key: KEY },
    });
    expect(response.json()).toEqual({ ok: true });
    expect(trailers.broken).toHaveBeenCalledWith(KEY);
  });

  it("shows the preview of the launcher in the state without calling it activity", async () => {
    const activity = { recordActivity: vi.fn(), setSoftInhibitor: vi.fn() };
    const state = new StateStore();
    const target = create({ trailers, activity, state } as never);
    const report = (payload: object) =>
      target.app.inject({ method: "POST", url: "/api/v1/trailers/state", headers: auth, payload });
    await report({ phase: "idle", item_id: null, muted: true });
    expect(state.getState().preview).toBeUndefined();
    await report({ phase: "playing", item_id: "jf:1", muted: true });
    const first = state.getState().preview;
    expect(first).toMatchObject({ phase: "playing", item_id: "jf:1", muted: true });
    expect(activity.setSoftInhibitor).toHaveBeenCalledWith("preview_playing", true);
    await report({ phase: "playing", item_id: "jf:1", muted: false });
    expect(state.getState().preview).toEqual({ ...first, muted: false });
    await report({ phase: "idle", item_id: null, muted: true });
    expect(activity.setSoftInhibitor).toHaveBeenLastCalledWith("cinema_mode", false);
    expect((await report({ phase: "flying", item_id: null, muted: true })).statusCode).toBe(400);
    expect(activity.recordActivity).not.toHaveBeenCalled();
    await target.stop();
  });

  it("lets a paired phone choose another trailer and control the downloads", async () => {
    const pairing = new PairingService({ store: new DeviceStore({ file: path.join(dir, "devices.json") }) });
    const { code } = pairing.start();
    const { token } = await pairing.complete({ code, device_name: "Handy" });
    const recordActivity = vi.fn();
    const target = create({ trailers, pairing, activity: { recordActivity } });
    const call = (method: "GET" | "POST", name: string, payload?: object) =>
      target.app.inject({
        method,
        url: `/api/v1/trailers/${name}`,
        headers: { host: "localhost", authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      });
    expect((await call("GET", "item/jf%3A1")).json()).toEqual({ ok: true, ...ITEM });
    const choose = async (item_id: string, video?: string | null) =>
      (await call("POST", "override", { item_id, ...(video === undefined ? {} : { video }) })).statusCode;
    expect(await choose("jf:1", "https://youtu.be/aqz-KE-bpKQ?si=x")).toBe(200);
    expect(await choose("jf:1", null)).toBe(200);
    expect(await choose("jf:1")).toBe(200);
    expect(trailers.override).toHaveBeenNthCalledWith(1, "jf:1", "aqz-KE-bpKQ");
    expect(trailers.override).toHaveBeenNthCalledWith(2, "jf:1", null);
    expect(trailers.override).toHaveBeenNthCalledWith(3, "jf:1", undefined);
    expect(await choose("jf:1", "https://example.com/watch?v=aqz-KE-bpKQ")).toBe(400);
    expect(await choose("jf:2", null)).toBe(404);
    trailers.youtube = false;
    expect(await choose("jf:1", "aqz-KE-bpKQ")).toBe(409);
    expect((await call("POST", "sync", { action: "clear" })).statusCode).toBe(200);
    expect(trailers.sync).toHaveBeenCalledWith("clear");
    expect(recordActivity).toHaveBeenCalled();
    // Files and their addresses stay with the launcher.
    expect((await call("POST", "preview", { item_id: "jf:1" })).statusCode).toBe(403);
    await target.stop();
  });

  it("announces finished trailers and lets go at the end", async () => {
    const broadcast = vi.spyOn(api, "broadcastEvent");
    trailers.ready?.(["jf:1"]);
    expect(broadcast).toHaveBeenCalledWith("trailer_ready", { item_ids: ["jf:1"] }, expect.any(Function));
    expect(api.capabilities().features.trailers).toBe(true);
    await api.stop();
    expect(trailers.ready).toBeUndefined();
  });

  it("says that trailers are off without the service", async () => {
    const plain = create({});
    expect((await preview({ item_id: "jf:1" }, plain)).json()).toEqual({ ok: true, status: "disabled" });
    expect(plain.capabilities().features.trailers).toBe(false);
    await plain.stop();
  });
});
