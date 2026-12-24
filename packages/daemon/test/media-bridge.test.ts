import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JellyfinMediaAdapter,
  MediaBridgeService,
  SimulatedMediaAdapter,
  StateStore,
  WindowsSmtcAdapter,
  loadConfig,
  parseJellyfinSessions,
  parseSmtcOutput,
  type MediaTelemetryAdapter,
  type MediaTelemetrySnapshot,
  type MediaTransportCommand,
  type QouchPotatoConfig,
} from "../src/index.js";

const CONFIG_PATH = fileURLToPath(new URL("../../../config/default.yaml", import.meta.url));

function makeConfig(media: Partial<QouchPotatoConfig["media"]> = {}): QouchPotatoConfig {
  const base = loadConfig({ path: CONFIG_PATH });
  return { ...base, media: { ...base.media, ...media } };
}

const playing = (patch: Partial<MediaTelemetrySnapshot> = {}): MediaTelemetrySnapshot => ({
  state: "playing",
  title: "Song",
  artist_or_series: "Artist",
  position_sec: 10,
  duration_sec: 200,
  ...patch,
});

/** Scriptable adapter: `snapshot` (or a thrown `error`) is returned by `poll()`. */
class FakeAdapter implements MediaTelemetryAdapter {
  snapshot: MediaTelemetrySnapshot | null = null;
  error: Error | null = null;
  polls = 0;
  disposed = false;
  transportResult: boolean | Error = true;
  readonly commands: MediaTransportCommand[] = [];
  /** When set, `poll()` waits for this promise before answering. */
  gate: Promise<void> | null = null;
  constructor(
    readonly name: string,
    snapshot: MediaTelemetrySnapshot | null = null,
  ) {
    this.snapshot = snapshot;
  }
  async poll(): Promise<MediaTelemetrySnapshot | null> {
    this.polls++;
    if (this.gate) await this.gate;
    if (this.error) throw this.error;
    return this.snapshot ? { ...this.snapshot } : null;
  }
  async sendTransport(command: MediaTransportCommand): Promise<boolean> {
    this.commands.push(command);
    if (this.transportResult instanceof Error) throw this.transportResult;
    return this.transportResult;
  }
  dispose(): void {
    this.disposed = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// SMTC
// ---------------------------------------------------------------------------

describe("parseSmtcOutput", () => {
  it("maps a playing session", () => {
    const out = JSON.stringify({
      session: true,
      status: "Playing",
      title: "Blinding Lights",
      artist: "The Weeknd",
      albumArtist: "The Weeknd",
      subtitle: "",
      position: 42,
      end: 200,
      app: "Spotify.exe",
    });
    expect(parseSmtcOutput(out)).toEqual({
      state: "playing",
      title: "Blinding Lights",
      artist_or_series: "The Weeknd",
      position_sec: 42,
      duration_sec: 200,
      source: "smtc",
    });
  });

  it("maps Paused → paused and Stopped / Closed / unknown → idle", () => {
    const state = (status: unknown): string | undefined =>
      parseSmtcOutput(JSON.stringify({ session: true, status, title: "T" }))?.state;
    expect(state("Paused")).toBe("paused");
    expect(state("Stopped")).toBe("idle");
    expect(state("Closed")).toBe("idle");
    expect(state("Changing")).toBe("idle");
    expect(state(4)).toBe("idle");
    expect(state(undefined)).toBe("idle");
    expect(state("playing")).toBe("playing"); // case-insensitive
  });

  it("falls back from Artist to AlbumArtist to Subtitle, and to null", () => {
    const artist = (raw: Record<string, unknown>): string | null | undefined =>
      parseSmtcOutput(JSON.stringify({ session: true, status: "Playing", ...raw }))?.artist_or_series;
    expect(artist({ artist: "A", albumArtist: "B", subtitle: "C" })).toBe("A");
    expect(artist({ artist: " ", albumArtist: "B", subtitle: "C" })).toBe("B");
    expect(artist({ albumArtist: "", subtitle: "Season 1" })).toBe("Season 1");
    expect(artist({})).toBeNull();
  });

  it("normalises titles, negative / fractional / non-numeric timeline values", () => {
    const snap = parseSmtcOutput(
      JSON.stringify({ session: true, status: "Playing", title: "  ", position: -5, end: 12.9 }),
    );
    expect(snap).toMatchObject({ title: null, position_sec: 0, duration_sec: 12 });
    expect(
      parseSmtcOutput(JSON.stringify({ session: true, status: "Paused", position: "x", end: null })),
    ).toMatchObject({
      position_sec: 0,
      duration_sec: 0,
    });
  });

  it("returns null without a session or for unusable output", () => {
    expect(parseSmtcOutput('{"session":false}')).toBeNull();
    expect(parseSmtcOutput("")).toBeNull();
    expect(parseSmtcOutput("   \r\n")).toBeNull();
    expect(parseSmtcOutput("Some warning")).toBeNull();
    expect(parseSmtcOutput("{not json}")).toBeNull();
    expect(parseSmtcOutput("[1,2]")).toBeNull();
    expect(parseSmtcOutput("null")).toBeNull();
  });

  it("ignores PowerShell noise before the JSON line and handles CRLF + unicode", () => {
    const json = JSON.stringify({
      session: true,
      status: "Playing",
      title: "Größe – 進撃",
      artist: "Ärzte",
    });
    const snap = parseSmtcOutput(`WARNING: something\r\n${json}\r\n`);
    expect(snap).toMatchObject({
      state: "playing",
      title: "Größe – 進撃",
      artist_or_series: "Ärzte",
    });
  });
});

describe("WindowsSmtcAdapter", () => {
  it("polls through the injected PowerShell runner and parses the result", async () => {
    const run = vi.fn(async () =>
      JSON.stringify({
        session: true,
        status: "Paused",
        title: "Film",
        subtitle: "Ep 1",
        position: 5,
        end: 60,
      }),
    );
    const adapter = new WindowsSmtcAdapter({ platform: "win32", run, timeoutMs: 1234 });
    expect(adapter.name).toBe("smtc");
    expect(await adapter.poll()).toEqual({
      state: "paused",
      title: "Film",
      artist_or_series: "Ep 1",
      position_sec: 5,
      duration_sec: 60,
      source: "smtc",
    });
    expect(run).toHaveBeenCalledTimes(1);
    const [script, timeout] = run.mock.calls[0] as unknown as [string, number];
    expect(timeout).toBe(1234);
    for (const api of [
      "GlobalSystemMediaTransportControlsSessionManager",
      "GetCurrentSession",
      "GetPlaybackInfo",
      "TryGetMediaPropertiesAsync",
      "GetTimelineProperties",
      "ConvertTo-Json",
    ]) {
      expect(script).toContain(api);
    }
  });

  it("asks for another session while the background music has the focus", async () => {
    const run = vi.fn(async (_script: string) => '{"session":false}');
    const adapter = new WindowsSmtcAdapter({ platform: "win32", run });
    await adapter.poll();
    await adapter.sendTransport("pause");
    for (const [script] of run.mock.calls) {
      expect(script).toContain("SourceAppUserModelId -ne 'com.github.th-ch.youtube-music'");
    }
  });

  it("returns null when there is no media session", async () => {
    const adapter = new WindowsSmtcAdapter({
      platform: "win32",
      run: async () => '{"session":false}',
    });
    expect(await adapter.poll()).toBeNull();
  });

  it("propagates runner failures (the bridge reports them as media_error)", async () => {
    const adapter = new WindowsSmtcAdapter({
      platform: "win32",
      run: async () => {
        throw new Error("PowerShell timed out");
      },
    });
    await expect(adapter.poll()).rejects.toThrow("PowerShell timed out");
    await expect(adapter.sendTransport("play")).rejects.toThrow("PowerShell timed out");
  });

  it("does nothing off Windows", async () => {
    const run = vi.fn(async () => "");
    const adapter = new WindowsSmtcAdapter({ platform: "linux", run });
    expect(await adapter.poll()).toBeNull();
    expect(await adapter.sendTransport("pause")).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["play", "TryPlayAsync"],
    ["pause", "TryPauseAsync"],
    ["play_pause", "TryTogglePlayPauseAsync"],
    ["stop", "TryStopAsync"],
    ["next", "TrySkipNextAsync"],
    ["prev", "TrySkipPreviousAsync"],
  ] as const)("sendTransport(%s) calls %s and reports the outcome", async (command, method) => {
    const run = vi.fn(async () => "true");
    const adapter = new WindowsSmtcAdapter({ platform: "win32", run });
    expect(await adapter.sendTransport(command)).toBe(true);
    const script = (run.mock.calls[0] as unknown as [string])[0];
    expect(script).toContain(`$session.${method}()`);
    // exactly one transport method is invoked
    expect(script.match(/\.Try[A-Za-z]+Async\(\)/g)?.filter((m) => !m.includes("Properties"))).toEqual([
      `.${method}()`,
    ]);

    run.mockResolvedValueOnce("False");
    expect(await adapter.sendTransport(command)).toBe(false);
    run.mockResolvedValueOnce("");
    expect(await adapter.sendTransport(command)).toBe(false);
    run.mockResolvedValueOnce("some noise\r\ntrue\r\n");
    expect(await adapter.sendTransport(command)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Jellyfin
// ---------------------------------------------------------------------------

const ticks = (sec: number): number => sec * 10_000_000;

const jfSession = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  Id: "sess-1",
  DeviceName: "Living Room",
  Client: "Jellyfin Media Player",
  PlayState: { IsPaused: false, PositionTicks: ticks(61) },
  NowPlayingItem: { Type: "Movie", Name: "Dune", ProductionYear: 2021, RunTimeTicks: ticks(9300) },
  ...patch,
});

describe("parseJellyfinSessions", () => {
  it("maps a movie: title, production year, ticks → seconds", () => {
    expect(parseJellyfinSessions([jfSession()])).toEqual({
      sessionId: "sess-1",
      snapshot: {
        state: "playing",
        title: "Dune",
        artist_or_series: "2021",
        position_sec: 61,
        duration_sec: 9300,
        source: "jellyfin",
      },
    });
  });

  it("movie without a production year has no artist_or_series; other types behave like movies", () => {
    const item = { Type: "MusicVideo", Name: "Clip", RunTimeTicks: ticks(10) };
    expect(parseJellyfinSessions([jfSession({ NowPlayingItem: item })])?.snapshot.artist_or_series).toBeNull();
    const noType = { Name: "X", ProductionYear: 1999 };
    expect(parseJellyfinSessions([jfSession({ NowPlayingItem: noType })])?.snapshot.artist_or_series).toBe("1999");
  });

  it("maps an episode to its series name", () => {
    const item = {
      Type: "Episode",
      Name: "Pilot",
      SeriesName: "Lost",
      ProductionYear: 2004,
      RunTimeTicks: ticks(2600),
    };
    expect(parseJellyfinSessions([jfSession({ NowPlayingItem: item })])?.snapshot).toMatchObject({
      title: "Pilot",
      artist_or_series: "Lost",
      duration_sec: 2600,
    });
    expect(
      parseJellyfinSessions([jfSession({ NowPlayingItem: { Type: "Episode", Name: "Orphan" } })])?.snapshot
        .artist_or_series,
    ).toBeNull();
  });

  it("maps audio to the first artist, then the album artist", () => {
    const audio = (extra: Record<string, unknown>): Record<string, unknown> =>
      jfSession({ NowPlayingItem: { Type: "Audio", Name: "Track", ...extra } });
    expect(
      parseJellyfinSessions([audio({ Artists: ["A1", "A2"], AlbumArtist: "AA" })])?.snapshot.artist_or_series,
    ).toBe("A1");
    expect(parseJellyfinSessions([audio({ Artists: [], AlbumArtist: "AA" })])?.snapshot.artist_or_series).toBe("AA");
    expect(parseJellyfinSessions([audio({ AlbumArtist: "AA" })])?.snapshot.artist_or_series).toBe("AA");
    expect(parseJellyfinSessions([audio({})])?.snapshot.artist_or_series).toBeNull();
  });

  it("reports paused sessions and floors / clamps ticks", () => {
    const s = jfSession({
      PlayState: { IsPaused: true, PositionTicks: ticks(5) + 9_999_999 },
      NowPlayingItem: { Name: "N", RunTimeTicks: -50 },
    });
    expect(parseJellyfinSessions([s])?.snapshot).toMatchObject({
      state: "paused",
      position_sec: 5,
      duration_sec: 0,
    });
    // missing PlayState / ticks
    const bare = jfSession({ PlayState: undefined, NowPlayingItem: { Name: "N" } });
    expect(parseJellyfinSessions([bare])?.snapshot).toMatchObject({
      state: "playing",
      position_sec: 0,
      duration_sec: 0,
    });
  });

  it("only considers sessions with a NowPlayingItem and an id", () => {
    expect(parseJellyfinSessions([])).toBeNull();
    expect(parseJellyfinSessions([jfSession({ NowPlayingItem: undefined })])).toBeNull();
    expect(parseJellyfinSessions([jfSession({ Id: undefined })])).toBeNull();
    expect(parseJellyfinSessions([jfSession({ Id: "" })])).toBeNull();
    expect(parseJellyfinSessions([null, 5, "x", [], jfSession({ Id: "ok" })])?.sessionId).toBe("ok");
  });

  it("rejects non-array input", () => {
    expect(parseJellyfinSessions(null)).toBeNull();
    expect(parseJellyfinSessions(undefined)).toBeNull();
    expect(parseJellyfinSessions({ Sessions: [] })).toBeNull();
    expect(parseJellyfinSessions("[]")).toBeNull();
  });

  it("without a device filter the first playing session wins", () => {
    const sessions = [
      jfSession({ Id: "idle", NowPlayingItem: undefined }),
      jfSession({ Id: "a" }),
      jfSession({ Id: "b" }),
    ];
    expect(parseJellyfinSessions(sessions)?.sessionId).toBe("a");
    expect(parseJellyfinSessions(sessions, "")?.sessionId).toBe("a");
    expect(parseJellyfinSessions(sessions, "   ")?.sessionId).toBe("a");
  });

  it("filters by DeviceName or Client (case-insensitive substring)", () => {
    const sessions = [
      jfSession({ Id: "phone", DeviceName: "Pixel 8", Client: "Jellyfin Android" }),
      jfSession({ Id: "htpc", DeviceName: "QOUCHPOTATO-PC", Client: "Jellyfin Media Player" }),
      jfSession({ Id: "web", DeviceName: "Firefox", Client: "QouchPotato Web" }),
    ];
    expect(parseJellyfinSessions(sessions, "qouchpotato")?.sessionId).toBe("htpc");
    expect(parseJellyfinSessions([sessions[0]!, sessions[2]!], "QouchPotato")?.sessionId).toBe("web");
    expect(parseJellyfinSessions(sessions, "pixel")?.sessionId).toBe("phone");
  });

  it("returns null if a device filter is set but no session matches", () => {
    expect(parseJellyfinSessions([jfSession({ DeviceName: "Pixel 8", Client: "Android" })], "QouchPotato")).toBeNull();
    expect(parseJellyfinSessions([jfSession({ DeviceName: undefined, Client: undefined })], "x")).toBeNull();
  });

  it("prefers an actively playing session over a paused one", () => {
    const sessions = [
      jfSession({ Id: "paused", PlayState: { IsPaused: true } }),
      jfSession({ Id: "live", PlayState: { IsPaused: false } }),
    ];
    expect(parseJellyfinSessions(sessions)?.sessionId).toBe("live");
    expect(parseJellyfinSessions([sessions[0]!])?.sessionId).toBe("paused");
  });
});

interface FetchCall {
  url: string;
  init: RequestInit;
}

function fakeFetch(responder: (call: FetchCall) => Response | Promise<Response>): {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (input, init = {}) => {
      const call = { url: input, init };
      calls.push(call);
      return responder(call);
    },
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("JellyfinMediaAdapter", () => {
  it("GETs /Sessions with the MediaBrowser token, a normalised base URL and a timeout signal", async () => {
    const f = fakeFetch(() => json([jfSession()]));
    const adapter = new JellyfinMediaAdapter({
      server_url: "http://jf.local:8096///",
      api_key: "SECRET-KEY",
      device_name: "living",
      fetch: f.fetch,
    });
    const snap = await adapter.poll();
    expect(snap).toMatchObject({ state: "playing", title: "Dune", source: "jellyfin" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe("http://jf.local:8096/Sessions");
    expect(f.calls[0]!.init.method).toBe("GET");
    expect((f.calls[0]!.init.headers as Record<string, string>)["Authorization"]).toBe(
      'MediaBrowser Token="SECRET-KEY"',
    );
    expect(f.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(adapter.name).toBe("jellyfin");
    expect(adapter.activeSessionId).toBe("sess-1");
  });

  it("sends no Authorization header (and does not crash) without an api key", async () => {
    const f = fakeFetch(() => json([jfSession()]));
    const adapter = new JellyfinMediaAdapter({ server_url: "http://jf:8096", fetch: f.fetch });
    expect(await adapter.poll()).not.toBeNull();
    expect(f.calls[0]!.init.headers).not.toHaveProperty("Authorization");
    const blank = new JellyfinMediaAdapter({
      server_url: "http://jf:8096",
      api_key: "  ",
      fetch: f.fetch,
    });
    await blank.poll();
    expect(f.calls[1]!.init.headers).not.toHaveProperty("Authorization");
  });

  it("returns null when nothing matches and forgets the previous session", async () => {
    let body: unknown = [jfSession()];
    const f = fakeFetch(() => json(body));
    const adapter = new JellyfinMediaAdapter({ server_url: "http://jf", fetch: f.fetch });
    await adapter.poll();
    expect(adapter.activeSessionId).toBe("sess-1");
    body = [];
    expect(await adapter.poll()).toBeNull();
    expect(adapter.activeSessionId).toBeNull();
  });

  it("applies the device filter", async () => {
    const f = fakeFetch(() => json([jfSession({ DeviceName: "Phone", Client: "Android" })]));
    const adapter = new JellyfinMediaAdapter({
      server_url: "http://jf",
      device_name: "QouchPotato",
      fetch: f.fetch,
    });
    expect(await adapter.poll()).toBeNull();
  });

  it("rejects on HTTP errors, network errors and invalid JSON – without leaking the api key", async () => {
    const key = "TOP-SECRET-KEY";
    const http = new JellyfinMediaAdapter({
      server_url: "http://jf",
      api_key: key,
      fetch: fakeFetch(() => new Response("nope", { status: 401 })).fetch,
    });
    await expect(http.poll()).rejects.toThrow("Jellyfin /Sessions failed: HTTP 401");
    await http.poll().catch((e: Error) => expect(e.message).not.toContain(key));

    const net = new JellyfinMediaAdapter({
      server_url: "http://jf",
      api_key: key,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(net.poll()).rejects.toThrow("fetch failed");

    const bad = new JellyfinMediaAdapter({
      server_url: "http://jf",
      api_key: key,
      fetch: fakeFetch(() => new Response("<html>", { status: 200 })).fetch,
    });
    await expect(bad.poll()).rejects.toThrow("invalid JSON");
  });

  it("an empty server_url is inert", async () => {
    const f = fakeFetch(() => json([]));
    const adapter = new JellyfinMediaAdapter({ server_url: " ", fetch: f.fetch });
    expect(await adapter.poll()).toBeNull();
    expect(await adapter.sendTransport("play")).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it.each([
    ["play", "Unpause"],
    ["pause", "Pause"],
    ["play_pause", "PlayPause"],
    ["stop", "Stop"],
    ["next", "NextTrack"],
    ["prev", "PreviousTrack"],
  ] as const)("sendTransport(%s) POSTs /Playing/%s for the active session", async (command, endpoint) => {
    const f = fakeFetch((c) =>
      c.init.method === "POST" ? new Response(null, { status: 204 }) : json([jfSession({ Id: "a/b c" })]),
    );
    const adapter = new JellyfinMediaAdapter({
      server_url: "https://jf.example/",
      api_key: "k",
      fetch: f.fetch,
    });
    await adapter.poll();
    expect(await adapter.sendTransport(command)).toBe(true);
    const post = f.calls.at(-1)!;
    expect(post.init.method).toBe("POST");
    expect(post.url).toBe(`https://jf.example/Sessions/a%2Fb%20c/Playing/${endpoint}`);
    expect((post.init.headers as Record<string, string>)["Authorization"]).toBe('MediaBrowser Token="k"');
  });

  it("sendTransport is false without a known session and when the server refuses", async () => {
    let status = 204;
    const f = fakeFetch((c) => (c.init.method === "POST" ? new Response(null, { status }) : json([jfSession()])));
    const adapter = new JellyfinMediaAdapter({ server_url: "http://jf", fetch: f.fetch });
    expect(await adapter.sendTransport("pause")).toBe(false);
    expect(f.calls).toEqual([]);
    await adapter.poll();
    status = 404;
    expect(await adapter.sendTransport("pause")).toBe(false);
    adapter.dispose();
    expect(adapter.activeSessionId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Simulated adapter
// ---------------------------------------------------------------------------

describe("SimulatedMediaAdapter", () => {
  it("starts idle (poll → null) so a simulated boot never triggers playback auto-sync", async () => {
    const a = new SimulatedMediaAdapter();
    expect(a.name).toBe("simulated");
    expect(await a.poll()).toBeNull();
    expect(a.sentCommands).toEqual([]);
  });

  it("setNowPlaying / clear drive poll()", async () => {
    const a = new SimulatedMediaAdapter();
    a.setNowPlaying(playing({ title: "Sim" }));
    expect(await a.poll()).toMatchObject({ state: "playing", title: "Sim", source: "simulated" });
    // polls hand out copies
    const snap = (await a.poll())!;
    snap.title = "mutated";
    expect((await a.poll())!.title).toBe("Sim");
    a.clear();
    expect(await a.poll()).toBeNull();
    a.setNowPlaying(playing());
    a.setNowPlaying(null);
    expect(await a.poll()).toBeNull();
  });

  it("records transport commands and applies the obvious state transitions", async () => {
    const a = new SimulatedMediaAdapter(playing({ position_sec: 50 }));
    expect(await a.sendTransport("pause")).toBe(true);
    expect((await a.poll())!.state).toBe("paused");
    await a.sendTransport("play");
    expect((await a.poll())!.state).toBe("playing");
    await a.sendTransport("play_pause");
    expect((await a.poll())!.state).toBe("paused");
    await a.sendTransport("play_pause");
    expect((await a.poll())!.state).toBe("playing");
    await a.sendTransport("next");
    expect((await a.poll())!.position_sec).toBe(0);
    await a.sendTransport("stop");
    expect(await a.poll()).toBeNull();
    expect(await a.sendTransport("prev")).toBe(true); // nothing playing: still recorded
    expect(a.sentCommands).toEqual(["pause", "play", "play_pause", "play_pause", "next", "stop", "prev"]);
  });
});

// ---------------------------------------------------------------------------
// MediaBridgeService
// ---------------------------------------------------------------------------

function setup(
  adapters: MediaTelemetryAdapter[],
  media: Partial<QouchPotatoConfig["media"]> = {},
): {
  state: StateStore;
  bridge: MediaBridgeService;
  updates: MediaTelemetrySnapshot[];
  errors: Error[];
  stateChanges: unknown[];
} {
  const state = new StateStore();
  const bridge = new MediaBridgeService(makeConfig(media), { state, adapters });
  const updates: MediaTelemetrySnapshot[] = [];
  const errors: Error[] = [];
  const stateChanges: unknown[] = [];
  bridge.on("updated", (s) => updates.push(s));
  bridge.on("media_error", (e) => errors.push(e));
  state.subscribe((e) => {
    if (e.diff.media) stateChanges.push(e.diff.media);
  });
  return { state, bridge, updates, errors, stateChanges };
}

const IDLE = {
  state: "idle",
  title: null,
  artist_or_series: null,
  position_sec: 0,
  duration_sec: 0,
};

const IDLE_STATE = { ...IDLE, position_at: null, playback_rate: 0, source: "none" };

describe("MediaBridgeService: state sync", () => {
  it("stays idle (no state change, no event) while every adapter reports null / idle", async () => {
    const smtc = new FakeAdapter("smtc", playing({ state: "idle", title: "Stopped thing" }));
    const jf = new FakeAdapter("jellyfin");
    const ctx = setup([jf, smtc]);
    const snap = await ctx.bridge.pollNow();
    expect(snap).toMatchObject(IDLE);
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
    expect(ctx.updates).toEqual([]);
    expect(ctx.stateChanges).toEqual([]);
    expect(ctx.bridge.activeSource).toBeNull();
  });

  it("writes a playing snapshot into the StateStore and emits `updated` (without the source in the state)", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toEqual({
      state: "playing",
      title: "Song",
      artist_or_series: "Artist",
      position_sec: 10,
      duration_sec: 200,
      position_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      playback_rate: 1,
      source: "smtc",
    });
    expect(ctx.updates).toEqual([{ ...playing(), source: "smtc" }]);
    expect(ctx.bridge.activeSource).toBe("smtc");
  });

  it("avoids redundant StateStore updates and `updated` events for an unchanged snapshot", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    await ctx.bridge.pollNow();
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(1);
    expect(ctx.stateChanges).toHaveLength(1);
    expect(a.polls).toBe(3);

    // a seek far away from the interpolated position is a real change
    a.snapshot = playing({ position_sec: 120 });
    await ctx.bridge.pollNow();
    expect(ctx.updates).toHaveLength(2);
    expect(ctx.stateChanges).toEqual([expect.anything(), expect.objectContaining({ position_sec: 120 })]);
  });

  it("resets the state cleanly to idle when playback ends", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    a.snapshot = null;
    const snap = await ctx.bridge.pollNow();
    expect(snap).toMatchObject(IDLE);
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
    expect(ctx.updates.at(-1)).toEqual(IDLE);
    expect(ctx.bridge.activeSource).toBeNull();
    // and an idle-state snapshot from the adapter resets as well
    a.snapshot = playing();
    await ctx.bridge.pollNow();
    a.snapshot = playing({ state: "idle" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
  });

  it("tracks play → pause transitions", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    a.snapshot = playing({ state: "paused" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.state).toBe("paused");
    expect(ctx.updates.map((u) => u.state)).toEqual(["playing", "paused"]);
  });

  it("sanitises adapter output (negative / fractional / NaN seconds)", async () => {
    const a = new FakeAdapter("smtc", playing({ position_sec: -3, duration_sec: 99.9 }));
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ position_sec: 0, duration_sec: 99 });
    a.snapshot = playing({ position_sec: Number.NaN, duration_sec: Number.POSITIVE_INFINITY });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ position_sec: 0, duration_sec: 0 });
  });
});

describe("MediaBridgeService: adapter priority", () => {
  it("Jellyfin wins over SMTC whenever it reports an active session", async () => {
    const smtc = new FakeAdapter("smtc", playing({ title: "From SMTC" }));
    const jf = new FakeAdapter("jellyfin", playing({ title: "From Jellyfin", artist_or_series: "Series" }));
    // order must not matter
    for (const adapters of [
      [smtc, jf],
      [jf, smtc],
    ]) {
      const ctx = setup(adapters);
      await ctx.bridge.pollNow();
      expect(ctx.state.getState().media.title).toBe("From Jellyfin");
      expect(ctx.bridge.activeSource).toBe("jellyfin");
    }
  });

  it("a paused Jellyfin session still wins over a playing SMTC session", async () => {
    const smtc = new FakeAdapter("smtc", playing({ title: "From SMTC" }));
    const jf = new FakeAdapter("jellyfin", playing({ title: "From Jellyfin", state: "paused" }));
    const ctx = setup([smtc, jf]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ title: "From Jellyfin", state: "paused" });
  });

  it("falls back to SMTC when Jellyfin is idle / has no session, and back again", async () => {
    const smtc = new FakeAdapter("smtc", playing({ title: "From SMTC" }));
    const jf = new FakeAdapter("jellyfin", null);
    const ctx = setup([jf, smtc]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.title).toBe("From SMTC");
    jf.snapshot = playing({ title: "From Jellyfin" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.title).toBe("From Jellyfin");
    jf.snapshot = playing({ state: "idle" });
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.title).toBe("From SMTC");
  });

  it("without Jellyfin the first adapter with an active snapshot wins", async () => {
    const a = new FakeAdapter("a", null);
    const b = new FakeAdapter("b", playing({ title: "B" }));
    const c = new FakeAdapter("c", playing({ title: "C" }));
    const ctx = setup([a, b, c]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.title).toBe("B");
    expect(ctx.bridge.activeSource).toBe("b");
  });

  it("uses the adapter name as `source` when the snapshot has none", async () => {
    const ctx = setup([new FakeAdapter("custom", playing())]);
    await ctx.bridge.pollNow();
    expect(ctx.updates[0]!.source).toBe("custom");
  });
});

describe("MediaBridgeService: robustness", () => {
  it("a failing adapter reports a non-fatal media_error and does not block the others", async () => {
    const broken = new FakeAdapter("jellyfin");
    broken.error = new Error("HTTP 500");
    const smtc = new FakeAdapter("smtc", playing({ title: "Still works" }));
    const ctx = setup([broken, smtc]);
    await expect(ctx.bridge.pollNow()).resolves.toMatchObject({ title: "Still works" });
    expect(ctx.state.getState().media.title).toBe("Still works");
    expect(ctx.errors).toHaveLength(1);
    expect(ctx.errors[0]!.message).toBe("[jellyfin] HTTP 500");
    expect(ctx.errors[0]!.cause).toBe(broken.error);
  });

  it("reports an unchanged failure once and again after the adapter recovered", async () => {
    const a = new FakeAdapter("smtc");
    a.error = new Error("PowerShell timed out");
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    await ctx.bridge.pollNow();
    expect(ctx.errors).toHaveLength(1);
    a.error = new Error("different failure");
    await ctx.bridge.pollNow();
    expect(ctx.errors).toHaveLength(2);
    a.error = null;
    await ctx.bridge.pollNow();
    a.error = new Error("different failure");
    await ctx.bridge.pollNow();
    expect(ctx.errors).toHaveLength(3);
  });

  it("wraps non-Error rejections", async () => {
    const a = new FakeAdapter("x");
    a.poll = async () => {
      throw "boom";
    };
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    expect(ctx.errors[0]!.message).toBe("[x] boom");
  });

  it("keeps the last known playback out of the state when the only adapter fails (→ idle)", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a]);
    await ctx.bridge.pollNow();
    a.error = new Error("gone");
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
    expect(ctx.errors).toHaveLength(1);
  });

  it("overlapping polls share one in-flight poll (polling guard)", async () => {
    let release!: () => void;
    const a = new FakeAdapter("smtc", playing());
    a.gate = new Promise<void>((r) => (release = r));
    const ctx = setup([a]);
    const p1 = ctx.bridge.pollNow();
    const p2 = ctx.bridge.pollNow();
    release();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(a.polls).toBe(1);
    expect(s1).toEqual(s2);
    expect(ctx.updates).toHaveLength(1);
    // the guard is released afterwards
    await ctx.bridge.pollNow();
    expect(a.polls).toBe(2);
  });

  it("works without adapters", async () => {
    const ctx = setup([]);
    await expect(ctx.bridge.start()).resolves.toBeUndefined();
    expect(await ctx.bridge.pollNow()).toMatchObject(IDLE);
    expect(await ctx.bridge.sendTransport("play")).toBe(false);
    await ctx.bridge.dispose();
  });
});

describe("MediaBridgeService: lifecycle", () => {
  it("start() polls immediately and then every poll_interval_ms; stop() ends the loop", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a], { poll_interval_ms: 1000 });
    await ctx.bridge.start();
    expect(a.polls).toBe(1);
    expect(ctx.state.getState().media.state).toBe("playing");
    await vi.advanceTimersByTimeAsync(999);
    expect(a.polls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.polls).toBe(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.polls).toBe(5);

    ctx.bridge.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.polls).toBe(5);
  });

  it("start() is idempotent while running", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc");
    const ctx = setup([a], { poll_interval_ms: 1000 });
    await ctx.bridge.start();
    await ctx.bridge.start();
    expect(a.polls).toBe(1);
    ctx.bridge.stop();
  });

  it("an adapter error during the loop does not stop the polling", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc");
    a.error = new Error("x");
    const ctx = setup([a], { poll_interval_ms: 500 });
    ctx.state.setActiveApp("jellyfin"); // a player in the foreground keeps the normal cadence
    await ctx.bridge.start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(a.polls).toBe(4);
    expect(ctx.errors).toHaveLength(1);
    ctx.bridge.stop();
  });

  it("a disabled bridge never polls, resets the media state and refuses transport commands", async () => {
    const a = new FakeAdapter("smtc", playing());
    const ctx = setup([a], { enabled: false });
    ctx.state.setMedia({
      state: "playing",
      title: "stale",
      artist_or_series: null,
      position_sec: 1,
      duration_sec: 2,
      position_at: null,
      playback_rate: 0,
      source: "none",
    });
    expect(ctx.bridge.enabled).toBe(false);
    await ctx.bridge.start();
    await ctx.bridge.pollNow();
    expect(a.polls).toBe(0);
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
    expect(await ctx.bridge.sendTransport("play")).toBe(false);
    expect(a.commands).toEqual([]);
  });

  it("dispose() stops polling, disposes adapters (even failing ones) and removes listeners", async () => {
    vi.useFakeTimers();
    const a = new FakeAdapter("smtc", playing());
    const b = new FakeAdapter("jellyfin");
    b.dispose = () => {
      throw new Error("dispose failed");
    };
    const ctx = setup([a, b], { poll_interval_ms: 1000 });
    await ctx.bridge.start();
    await expect(ctx.bridge.dispose()).resolves.toBeUndefined();
    expect(a.disposed).toBe(true);
    expect(ctx.bridge.listenerCount("updated")).toBe(0);
    expect(ctx.bridge.listenerCount("media_error")).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.polls).toBe(1);
    // idempotent; start()/pollNow()/sendTransport() are inert afterwards
    await expect(ctx.bridge.dispose()).resolves.toBeUndefined();
    await ctx.bridge.start();
    await ctx.bridge.pollNow();
    expect(await ctx.bridge.sendTransport("play")).toBe(false);
    expect(a.polls).toBe(1);
    expect(a.commands).toEqual([]);
  });

  it("does not publish a poll that finishes after dispose()", async () => {
    let release!: () => void;
    const a = new FakeAdapter("smtc", playing());
    a.gate = new Promise<void>((r) => (release = r));
    const ctx = setup([a]);
    const pending = ctx.bridge.pollNow();
    const disposing = ctx.bridge.dispose();
    release();
    await Promise.all([pending, disposing]);
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
  });
});

describe("MediaBridgeService: transport", () => {
  it("asks the adapter that supplies the state first", async () => {
    const smtc = new FakeAdapter("smtc", playing());
    const jf = new FakeAdapter("jellyfin", null);
    const ctx = setup([jf, smtc]);
    await ctx.bridge.pollNow();
    expect(await ctx.bridge.sendTransport("pause")).toBe(true);
    expect(smtc.commands).toEqual(["pause"]);
    expect(jf.commands).toEqual([]);
  });

  it("falls through to the next adapter when one declines or fails", async () => {
    const jf = new FakeAdapter("jellyfin", playing());
    jf.transportResult = false;
    const smtc = new FakeAdapter("smtc");
    const ctx = setup([jf, smtc]);
    await ctx.bridge.pollNow();
    expect(await ctx.bridge.sendTransport("next")).toBe(true);
    expect(jf.commands).toEqual(["next"]);
    expect(smtc.commands).toEqual(["next"]);

    jf.transportResult = new Error("HTTP 500");
    expect(await ctx.bridge.sendTransport("prev")).toBe(true);
    expect(ctx.errors.map((e) => e.message)).toEqual(["[jellyfin] HTTP 500"]);
  });

  it("returns false when no adapter handled the command (caller falls back to key injection)", async () => {
    const a = new FakeAdapter("smtc");
    a.transportResult = false;
    const noTransport: MediaTelemetryAdapter = { name: "readonly", poll: async () => null };
    const ctx = setup([noTransport, a]);
    expect(await ctx.bridge.sendTransport("stop")).toBe(false);
    expect(a.commands).toEqual(["stop"]);
  });

  it("works end-to-end with the simulated adapter", async () => {
    const sim = new SimulatedMediaAdapter();
    const ctx = setup([sim]);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.state).toBe("idle");
    sim.setNowPlaying(playing({ title: "Sim" }));
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toMatchObject({ state: "playing", title: "Sim" });
    expect(await ctx.bridge.sendTransport("pause")).toBe(true);
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media.state).toBe("paused");
    expect(sim.sentCommands).toEqual(["pause"]);
    sim.clear();
    await ctx.bridge.pollNow();
    expect(ctx.state.getState().media).toEqual(IDLE_STATE);
  });
});

describe("media config", () => {
  it("default.yaml carries the documented media defaults", () => {
    expect(makeConfig().media).toEqual({
      enabled: true,
      poll_interval_ms: 2000,
      smtc: { enabled: true },
      jellyfin: { enabled: false, server_url: "", api_key: "", device_name: "QouchPotato" },
    });
  });
});
