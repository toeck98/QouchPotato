/** PR 23: local multi-account Steam library – VDF parsers, catalog rows, artwork serving and game detection. */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonStateSchema } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivityTracker,
  accountId32,
  applyConfigDefaults,
  CatalogError,
  createDaemon,
  createWindowsSteamRegistry,
  FocusGuard,
  HyperionAmbilightService,
  ImageProxy,
  isInside,
  loadConfig,
  MediaUrlSigner,
  parseBinaryVdf,
  parseShortcuts,
  parseTextVdf,
  type QouchPotatoConfig,
  type QouchPotatoDaemon,
  serializeTextVdf,
  setMostRecentUser,
  shortcutGameId,
  SimulatedWindowController,
  SimulatedWinHelper,
  SteamGameWatcher,
  SteamLibrary,
  steamLibrarySchema,
  SteamProvider,
  type SteamRegistry,
  StateStore,
  vdfString,
  VdfError,
  writeMostRecentUser,
} from "../src/index.js";
import { FakeAppRunner, waitFor } from "./helpers/fakes.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "steam");
const ALEX = "76561197960276839";
const SAM = "76561197960287950";
const LOGINS = ["fixture-login-alpha", "fixture-login-bravo"];
const SHORTCUT = 3294967296;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let tmp: string;
const daemons: QouchPotatoDaemon[] = [];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "qp-steam-")));
});
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const registry = (activeUser: number | null = 22222, steamPath: string | null = null): SteamRegistry => ({
  steamPath: async () => steamPath,
  activeUser: async () => activeUser,
});
const libraryConfig = (patch: Record<string, unknown> = {}) =>
  steamLibrarySchema.parse({ steam_path: FIXTURE, ...patch });

function makeProvider(patch: Record<string, unknown> = {}) {
  const library = new SteamLibrary({ config: libraryConfig(patch), registry: registry() });
  const imageProxy = new ImageProxy({ cacheDir: null });
  const launch = vi.fn(async (_uri: string) => {});
  const signer = new MediaUrlSigner(["steam", "test", "signing", "key"].join("-"));
  const provider = new SteamProvider({ library, imageProxy, signer, language: () => "de", launch });
  provider.registerImages(FIXTURE);
  return { library, provider, imageProxy, launch };
}

const rowsOf = async (provider: SteamProvider, profileId?: string) => {
  const rows = await provider.rows({ section: "games", ...(profileId ? { profileId } : {}) });
  return Object.fromEntries(rows.map((r) => [r.id, r]));
};
const ids = (row: { items: { id: string }[] } | undefined) => row?.items.map((i) => i.id);
const refOf = (url: string | undefined) => (url ?? "").split("?")[0]?.split("/").pop() ?? "";

describe("Steam VDF", () => {
  it("parses nested objects, escapes, comments and unquoted tokens", () => {
    const doc = parseTextVdf(
      '\ufeff// head\n"Root"\n{\n  "path" "C:\\\\Games" // tail\n  "quote" "a \\"b\\"\\n\\tc" [$WIN32]\n  bare value\n  "Sub" { "K" "v" }\n}\n',
    );
    expect(vdfString(doc, "root", "PATH")).toBe("C:\\Games");
    expect(vdfString(doc, "Root", "quote")).toBe('a "b"\n\tc');
    expect(vdfString(doc, "root", "bare")).toBe("value");
    expect(vdfString(doc, "root", "sub", "k")).toBe("v");
    expect(vdfString(doc, "root", "missing", "k")).toBeUndefined();
    expect(Object.hasOwn(parseTextVdf('"__proto__" { "x" "1" }'), "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });

  it.each([
    ['"a" "open', "unterminated"],
    ['"a" {', "end of file"],
    ["}", "unexpected"],
    ['"a"', "without a value"],
    ["{", "expected a key"],
    [`${'"a" {'.repeat(40)}`, "too deep"],
  ])("rejects malformed text %#", (text, message) => {
    expect(() => parseTextVdf(text)).toThrow(VdfError);
    expect(() => parseTextVdf(text)).toThrow(message);
  });

  it("never quotes file content in errors", () => {
    expect(() => parseTextVdf(`"AccountName" "${LOGINS[0]}`)).toThrow(/^unterminated string at offset \d+$/);
  });

  it("parses the binary shortcuts file", () => {
    const buffer = readFileSync(path.join(FIXTURE, "userdata", "11111", "config", "shortcuts.vdf"));
    expect(parseShortcuts(buffer)).toEqual([
      {
        appid: SHORTCUT,
        appName: "Emulated Classic",
        exe: '"C:\\Games\\classic.exe"',
        startDir: '"C:\\Games\\"',
        launchOptions: "-fullscreen",
        lastPlayTime: 1763000000,
        tags: ["Retro"],
      },
    ]);
  });

  it("rejects malformed binary data", () => {
    expect(() => parseBinaryVdf(Buffer.from([0x00, 0x61]))).toThrow(VdfError);
    expect(() => parseBinaryVdf(Buffer.from([0x01, 0x61, 0x00, 0x62]))).toThrow("unterminated");
    expect(() => parseBinaryVdf(Buffer.from([0x02, 0x61, 0x00, 0x01]))).toThrow("end of binary data");
    expect(() => parseBinaryVdf(Buffer.from([0x07, 0x61, 0x00]))).toThrow("unsupported type");
    expect(() => parseBinaryVdf(Buffer.alloc(0))).toThrow("end of binary data");
  });

  it("computes the 64-bit game id of shortcuts from signed and unsigned ids", () => {
    const expected = ((BigInt(SHORTCUT) << 32n) | 0x02000000n).toString();
    expect(shortcutGameId(SHORTCUT)).toBe(expected);
    expect(shortcutGameId(-1000000000)).toBe(expected);
    expect(accountId32(ALEX)).toBe("11111");
  });

  it("switches MostRecent and keeps everything else", async () => {
    const original = readFileSync(path.join(FIXTURE, "config", "loginusers.vdf"), "utf8");
    const file = path.join(tmp, "loginusers.vdf");
    writeFileSync(file, original);
    await writeMostRecentUser(file, SAM, async (f) => readFileSync(f, "utf8"));
    const written = readFileSync(file, "utf8");
    const expected = parseTextVdf(original);
    const users = expected["users"] as Record<string, Record<string, string>>;
    (users[ALEX] as Record<string, string>)["MostRecent"] = "0";
    (users[SAM] as Record<string, string>)["MostRecent"] = "1";
    expect(parseTextVdf(written)).toEqual(expected);
    // Switching back restores the file byte for byte.
    expect(setMostRecentUser(written, ALEX)).toBe(original);
    expect(() => setMostRecentUser(original, "76561197960265999")).toThrow(VdfError);
    const odd = { key: 'a\\b "c"\n\t' };
    expect({ ...parseTextVdf(serializeTextVdf(odd)) }).toEqual(odd);
  });
});

describe("Steam library", () => {
  it("reads the registry through reg.exe output", async () => {
    const reg = createWindowsSteamRegistry(async (key, name) =>
      name === "SteamPath"
        ? `\r\n${key}\r\n    SteamPath    REG_SZ    c:/program files (x86)/steam\r\n\r\n`
        : "    ActiveUser    REG_DWORD    0x2b67\r\n",
    );
    expect(await reg.steamPath()).toBe("c:/program files (x86)/steam");
    expect(await reg.activeUser()).toBe(11111);
    const empty = createWindowsSteamRegistry(async () => null);
    expect([await empty.steamPath(), await empty.activeUser()]).toEqual([null, null]);
  });

  it("finds the installation from the configuration, then the registry", async () => {
    expect(await new SteamLibrary({ config: libraryConfig() }).root()).toBe(path.resolve(FIXTURE));
    const config = steamLibrarySchema.parse({});
    expect(await new SteamLibrary({ config, registry: registry(null, FIXTURE) }).root()).toBe(path.resolve(FIXTURE));
    expect(await new SteamLibrary({ config }).root()).toBeNull();
    expect(await new SteamLibrary({ config, registry: registry(null, path.join(tmp, "nope")) }).root()).toBeNull();
    expect((await new SteamLibrary({ config }).snapshot()).games.size).toBe(0);
  });

  it("merges accounts and library folders, hides tools and flags pending updates", async () => {
    const { library, provider } = makeProvider();
    const snapshot = await library.snapshot();
    expect([...snapshot.games.keys()].sort((a, b) => a - b)).toEqual([440, 620, 1145360, SHORTCUT]);
    expect(snapshot.games.get(620)).toMatchObject({ installed: true, updatePending: true, sizeOnDisk: 12000000000 });

    const rows = await rowsOf(provider);
    expect(rows["steam_recent"]?.title).toBe("Zuletzt gespielt");
    expect(ids(rows["steam_recent"])).toEqual(["steam:620", "steam:440", `steam:${SHORTCUT}`]);
    expect(rows["steam_recent"]?.items[0]?.accounts?.map((a) => a.name)).toEqual(["Sam", "Alex"]);
    expect(ids(rows["steam_continue"])).toEqual(["steam:620"]);
    expect(rows["steam_continue"]?.heuristic).toBe(true);
    expect(rows["steam_continue"]?.items[0]?.badges).toEqual(["INSTALLED", "UPDATE_PENDING", "HEURISTIC"]);
    expect(rows["steam_continue"]?.items[0]?.accounts?.map((a) => a.id)).toEqual([SAM]);
    expect(ids(rows["steam_installed"])).toEqual([`steam:${SHORTCUT}`, "steam:1145360", "steam:620", "steam:440"]);
    expect(rows["steam_installed"]?.items[1]?.accounts?.map((a) => a.id)).toEqual([SAM]);
    expect(ids(rows["steam_unplayed"])).toEqual(["steam:1145360"]);
    expect(ids(rows["steam_updated"])).toEqual(["steam:620", "steam:1145360", "steam:440"]);
  });

  it("narrows rows to a Steam profile and ignores foreign profile ids", async () => {
    const { provider } = makeProvider();
    expect(ids((await rowsOf(provider, SAM))["steam_recent"])).toEqual(["steam:620", "steam:440"]);
    expect(ids((await rowsOf(provider, "jellyfin-account"))["steam_recent"])).toHaveLength(3);
    const only = makeProvider({ accounts: ALEX });
    expect((await only.provider.getAccountSummaries()).map((a) => a.steam_id)).toEqual([ALEX]);
  });

  it("prefers grid artwork over both librarycache layouts", async () => {
    const { library, provider } = makeProvider();
    const snapshot = await library.snapshot();
    const file = (appid: number, kind: "hero" | "logo" | "poster" | "header") => {
      const art = snapshot.games.get(appid)?.artwork[kind];
      return art ? path.relative(FIXTURE, art.file).split(path.sep).join("/") : undefined;
    };
    expect(file(440, "hero")).toBe("userdata/11111/config/grid/440_hero.png");
    expect(file(440, "poster")).toBe("userdata/11111/config/grid/440p.png");
    expect(file(440, "logo")).toBe("appcache/librarycache/440_logo.png");
    expect(file(440, "header")).toBe("appcache/librarycache/440_header.jpg");
    expect(file(620, "header")).toBe("userdata/22222/config/grid/620.jpg");
    expect(file(620, "hero")).toBe("appcache/librarycache/620/library_hero.jpg");
    expect(file(SHORTCUT, "poster")).toBe("userdata/11111/config/grid/3294967296p.png");
    expect(snapshot.games.get(1145360)?.artwork).toEqual({});
    const detail = await provider.detail("steam:1145360");
    expect(detail?.images).toEqual({});
  });

  it("returns details and launches with the right game id", async () => {
    const { provider, launch } = makeProvider();
    expect(await provider.detail("steam:440")).toMatchObject({
      title: "Team Fortress 2",
      subtitle: "11 h gespielt",
      meta: { appid: 440, playtime_min: 630, size_bytes: 25000000000 },
    });
    expect(await provider.detail("steam:228980")).toBeNull();
    expect(await provider.play("steam:440")).toEqual({ ok: true, started: true, app_id: "steam" });
    await provider.play(`steam:${SHORTCUT}`);
    expect(launch.mock.calls).toEqual([["steam://rungameid/440"], [`steam://rungameid/${shortcutGameId(SHORTCUT)}`]]);
    await expect(provider.play("steam:999")).rejects.toThrow(CatalogError);
    launch.mockRejectedValueOnce(new Error("spawn"));
    await expect(provider.play("steam:440")).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("never exposes login names", async () => {
    const { provider } = makeProvider();
    const accounts = await provider.getAccountSummaries();
    expect(accounts.map((a) => [a.persona, a.is_active, a.allow_auto_login])).toEqual([
      ["Alex", false, true],
      ["Sam", true, false],
    ]);
    const everything = JSON.stringify([
      accounts,
      await provider.rows({ section: "home" }),
      await provider.detail("steam:440"),
    ]);
    for (const login of LOGINS) expect(everything).not.toContain(login);
    expect(everything).not.toContain("AccountName");
    expect(everything).not.toContain("account_name");
  });
});

describe("local image provider", () => {
  const setup = (files: Record<string, string>, maxBytes?: number) => {
    const root = path.join(tmp, "allowed");
    mkdirSync(path.join(root, "dir"), { recursive: true });
    writeFileSync(path.join(root, "ok.png"), PNG);
    writeFileSync(path.join(root, "text.png"), "<svg/>");
    writeFileSync(path.join(tmp, "outside.png"), PNG);
    const proxy = new ImageProxy({
      cacheDir: null,
      ...(maxBytes ? { maxBytes } : {}),
      fetch: () => Promise.reject(new Error("local files must not use HTTP")),
    });
    proxy.registerProvider("local", { allowedLocalDirs: [root], resolveLocalPath: (ref) => files[ref] ?? null });
    return { proxy, root };
  };

  it("serves raster files inside the allowed directory without any request", async () => {
    const root = path.join(tmp, "allowed");
    const { proxy } = setup({ ok: path.join(root, "ok.png") });
    await expect(proxy.get("local", "ok")).resolves.toMatchObject({ contentType: "image/png", body: PNG });
    expect(proxy.upstreamRequests).toBe(0);
  });

  it("rejects traversal, outside files, null bytes, directories and non-images", async () => {
    const root = path.join(tmp, "allowed");
    const { proxy } = setup({
      traversal: `${root}${path.sep}..${path.sep}outside.png`,
      inner: `${root}${path.sep}dir${path.sep}..${path.sep}ok.png`,
      outside: path.join(tmp, "outside.png"),
      nul: `${path.join(root, "ok.png")}\0.png`,
      dir: path.join(root, "dir"),
      root,
      missing: path.join(root, "missing.png"),
    });
    for (const ref of ["traversal", "inner", "outside", "nul", "dir", "root", "missing", "unknown"]) {
      await expect(proxy.get("local", ref), ref).rejects.toMatchObject({ code: "not_found" });
    }
    const text = setup({ text: path.join(root, "text.png") });
    await expect(text.proxy.get("local", "text")).rejects.toMatchObject({ code: "unsupported_type" });
    const small = setup({ ok: path.join(root, "ok.png") }, 4);
    await expect(small.proxy.get("local", "ok")).rejects.toMatchObject({ code: "too_large" });
    expect(isInside(root, path.join(root, "a"))).toBe(true);
    expect(isInside(root, `${root}-other`)).toBe(false);
  });

  it("rejects a symlink that leaves the allowed directory", async ({ skip }) => {
    const root = path.join(tmp, "allowed");
    const { proxy } = setup({ link: path.join(root, "link.png") });
    try {
      symlinkSync(path.join(tmp, "outside.png"), path.join(root, "link.png"), "file");
    } catch (e) {
      // Windows without developer mode cannot create symlinks.
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      skip();
    }
    await expect(proxy.get("local", "link")).rejects.toMatchObject({ code: "not_found" });
  });

  it("serves Steam artwork by reference only", async () => {
    const { provider, imageProxy } = makeProvider();
    const detail = await provider.detail("steam:440");
    const ref = refOf(detail?.images.poster?.url);
    await expect(imageProxy.get("steam", ref)).resolves.toMatchObject({ contentType: "image/png" });
    await expect(imageProxy.get("steam", "../config/loginusers.vdf")).rejects.toMatchObject({ code: "not_found" });
  });

  it("validates local providers", () => {
    const proxy = new ImageProxy({ cacheDir: null });
    expect(() => proxy.registerProvider("x", { resolveLocalPath: () => null } as never)).toThrow("allowedLocalDirs");
    expect(() => proxy.registerProvider("x", { resolveLocalPath: 1 } as never)).toThrow("resolveLocalPath");
  });
});

function manualTimers() {
  let pending: { fn: () => void; ms: number } | null = null;
  return {
    setTimeout: (fn: () => void, ms: number) => {
      pending = { fn, ms };
      return pending;
    },
    clearTimeout: (handle: unknown) => {
      if (handle === pending) pending = null;
    },
    delay: () => pending?.ms,
    fire: () => {
      const next = pending;
      pending = null;
      next?.fn();
    },
  };
}

describe("SteamGameWatcher", () => {
  function setup(returnTo: "launcher" | "bigpicture" = "launcher") {
    const config = loadConfig();
    const state = new StateStore();
    const windows = new SimulatedWindowController();
    const focusGuard = new FocusGuard(windows);
    const suspend = vi.spyOn(focusGuard, "suspend");
    const resume = vi.spyOn(focusGuard, "resume");
    const activity = new ActivityTracker();
    const hyperion = new HyperionAmbilightService(config, { state, hyperionTransport: { close() {} } as never });
    const gamingMode = vi.spyOn(hyperion, "setMode").mockResolvedValue(undefined as never);
    hyperion.attachStateStore();
    const helper = new SimulatedWinHelper();
    const timers = manualTimers();
    const returnToApp = vi.fn(async (_target: string) => state.setActiveApp("launcher"));
    const onGameExit = vi.fn();
    const watcher = new SteamGameWatcher({
      helper,
      state,
      focusGuard,
      activity,
      describeGame: async (appid) => ({ title: `Game ${appid}`, accountId: ALEX }),
      returnTo,
      returnToApp,
      onGameExit,
      timers,
      now: () => Date.parse("2026-01-02T03:04:05Z"),
    });
    const inhibited = () => activity.getSnapshot().hard_inhibitors.some((i) => i.kind === "gaming");
    return { state, helper, timers, watcher, suspend, resume, gamingMode, returnToApp, onGameExit, inhibited };
  }

  it("follows a game from start to exit", async () => {
    const t = setup();
    t.watcher.start();
    await t.watcher.poll();
    await waitFor(() => t.timers.delay() === 10_000);
    expect(t.state.getState().gaming).toBeNull();

    t.state.setActiveApp("steam");
    expect(t.timers.delay()).toBe(2_000);
    expect(t.gamingMode).toHaveBeenCalledTimes(1);

    t.helper.setSteamRunningAppId(440);
    t.timers.fire();
    await waitFor(() => t.state.getState().active_app === "steam_game");
    expect(t.state.getState().gaming).toEqual({
      running_appid: 440,
      title: "Game 440",
      started_at: "2026-01-02T03:04:05.000Z",
      source: "steam",
      account_id: ALEX,
    });
    expect(t.suspend).toHaveBeenCalledOnce();
    expect(t.inhibited()).toBe(true);
    // Big Picture → game is one gaming session: a manual Ambilight choice is not overwritten.
    expect(t.gamingMode).toHaveBeenCalledTimes(1);

    t.helper.setSteamRunningAppId(0);
    await t.watcher.poll();
    expect(t.state.getState().gaming).toBeNull();
    expect(t.inhibited()).toBe(false);
    expect(t.resume).toHaveBeenCalledOnce();
    expect(t.returnToApp).toHaveBeenCalledWith("launcher");
    expect(t.onGameExit).toHaveBeenCalledOnce();
    t.watcher.stop();
    expect(t.timers.delay()).toBeUndefined();
  });

  it("switches the Ambilight for a game started outside Big Picture and normalises shortcut ids", async () => {
    const t = setup("bigpicture");
    t.helper.setSteamRunningAppId(-1000000000);
    await t.watcher.poll();
    expect(t.state.getState().gaming?.running_appid).toBe(SHORTCUT);
    expect(t.gamingMode).toHaveBeenCalledWith("ambilight");
    t.helper.setSteamRunningAppId(0);
    await t.watcher.poll();
    expect(t.returnToApp).toHaveBeenCalledWith("bigpicture");
  });

  it("does not pull the screen away from another app and survives failures", async () => {
    const t = setup();
    t.helper.setSteamRunningAppId(440);
    await t.watcher.poll();
    t.state.setActiveApp("youtube");
    t.helper.setSteamRunningAppId(0);
    await t.watcher.poll();
    expect(t.returnToApp).not.toHaveBeenCalled();

    t.helper.setSteamRunningAppId(440);
    await t.watcher.poll();
    t.returnToApp.mockRejectedValueOnce(new Error("spawn"));
    t.helper.setSteamRunningAppId(0);
    await t.watcher.poll();
    expect(t.state.getState().active_app).toBe("launcher");

    vi.spyOn(t.helper, "getSteamRunningAppId").mockRejectedValueOnce(new Error("helper gone"));
    await expect(t.watcher.poll()).resolves.toBeUndefined();
  });

  it("releases everything when stopped during a game", async () => {
    const t = setup();
    t.watcher.start();
    t.helper.setSteamRunningAppId(440);
    await t.watcher.poll();
    t.timers.fire();
    await waitFor(() => t.inhibited());
    t.watcher.stop();
    expect(t.inhibited()).toBe(false);
    expect(t.resume).toHaveBeenCalled();
  });
});

describe("Steam wiring", () => {
  function make(patch: (config: QouchPotatoConfig) => QouchPotatoConfig = (c) => c) {
    const base = loadConfig();
    const config = patch(
      applyConfigDefaults({
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        apps: {
          ...base.apps,
          launcher: { ...base.apps.launcher, auto_launch: false },
          steam: { ...base.apps.steam, library: { steam_path: FIXTURE } },
        },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
      }),
    );
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const windows = new SimulatedWindowController();
    const appRunner = new FakeAppRunner(windows);
    const helper = new SimulatedWinHelper();
    const daemon = createDaemon({
      config,
      simulate: true,
      logger: log,
      staticUi: {},
      windows,
      appRunner,
      winHelper: helper,
      steamRegistry: registry(),
    });
    daemons.push(daemon);
    return { daemon, log, appRunner, helper };
  }

  it("serves library, artwork and accounts through the API without login names", async () => {
    const { daemon, log, appRunner, helper } = make();
    const { port } = await daemon.start();
    const get = (url: string) => fetch(`http://127.0.0.1:${port}${url}`);

    const state = await (await get("/api/v1/state")).text();
    expect(JSON.parse(state).profiles.steam_accounts.map((a: { persona: string }) => a.persona)).toEqual([
      "Alex",
      "Sam",
    ]);
    const games = await (await get("/api/v1/catalog/games")).text();
    const detail = await (await get("/api/v1/catalog/item/steam%3A440")).text();
    const poster = JSON.parse(detail).images.poster.url as string;
    const image = await get(poster);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toMatch(/^private, max-age=\d+$/);
    expect((await get(poster.split("?")[0] as string)).status).toBe(403);

    const play = await fetch(`http://127.0.0.1:${port}/api/v1/catalog/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "steam:440" }),
    });
    expect(play.status).toBe(200);
    expect(appRunner.spawned.at(-1)?.args).toContain("steam://rungameid/440");
    expect(daemon.state.getState().active_app).toBe("steam");

    const invalidate = vi.spyOn(daemon.catalog, "invalidate");
    helper.setSteamRunningAppId(440);
    await waitFor(() => daemon.steam.watcher !== null);
    await daemon.steam.watcher?.poll();
    await waitFor(() => daemon.state.getState().gaming?.title === "Team Fortress 2");
    expect(daemon.state.getState().gaming?.account_id).toBe(SAM);
    expect(daemon.activity.getSnapshot().hard_inhibitors.map((i) => i.kind)).toContain("gaming");
    await expect(daemon.appManager.restoreFocus()).resolves.toBe(false);
    await expect(daemon.appManager.launch("steam_game")).resolves.toMatchObject({ started: false });
    helper.setSteamRunningAppId(0);
    await daemon.steam.watcher?.poll();
    expect(daemon.state.getState()).toMatchObject({ gaming: null, active_app: "launcher" });
    expect(invalidate).toHaveBeenCalledWith({ provider: "steam" });
    await expect(daemon.appManager.launch("steam_game")).rejects.toMatchObject({ code: "unsupported" });

    const everything = [state, games, detail, JSON.stringify(daemon.state.getState()), JSON.stringify(log.warn.mock)];
    everything.push(JSON.stringify([log.info.mock.calls, log.error.mock.calls]));
    for (const login of LOGINS) expect(everything.join("\n")).not.toContain(login);
  });

  it("registers nothing without a Steam installation", async () => {
    const empty = path.join(tmp, "no-steam");
    const { daemon } = make((c) => ({
      ...c,
      apps: { ...c.apps, steam: { ...c.apps.steam, library: libraryConfig({ steam_path: empty }) } },
    }));
    await daemon.start();
    expect(daemon.catalog.providerIds).not.toContain("steam");
    expect(daemon.steam.watcher).toBeNull();
    expect(daemon.state.getState().profiles).toBeUndefined();
  });

  it("does nothing when disabled", async () => {
    const { daemon } = make((c) => ({
      ...c,
      apps: { ...c.apps, steam: { ...c.apps.steam, library: libraryConfig({ enabled: false }) } },
    }));
    await daemon.start();
    expect(daemon.catalog.providerIds).not.toContain("steam");
  });

  it("works on a copied installation with a broken file", async () => {
    const copy = path.join(tmp, "steam");
    cpSync(FIXTURE, copy, { recursive: true });
    writeFileSync(path.join(copy, "userdata", "22222", "config", "localconfig.vdf"), '"broken" {');
    const warn = vi.fn();
    const library = new SteamLibrary({ config: libraryConfig({ steam_path: copy }), log: { warn } });
    expect((await library.snapshot()).games.size).toBe(4);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("localconfig.vdf"));
  });
});

describe("Steam state blocks", () => {
  const account = { steam_id: ALEX, persona: "Alex", is_active: true, allow_auto_login: false };

  it("keeps Steam accounts when the Jellyfin profiles are republished", () => {
    const state = new StateStore();
    expect(state.setSteamAccounts([])).toBeNull();
    expect(state.getState().profiles).toBeUndefined();
    state.setSteamAccounts([account]);
    state.setProfiles({ jellyfin_active: "a1", jellyfin_accounts: [] });
    expect(state.getState().profiles).toEqual({
      jellyfin_active: "a1",
      jellyfin_accounts: [],
      steam_accounts: [account],
    });
    state.setSteamAccounts([]);
    expect(state.getState().profiles?.steam_accounts).toEqual([]);
  });

  it("drops a login name that reaches the protocol schema", () => {
    const profiles = {
      jellyfin_active: null,
      jellyfin_accounts: [],
      steam_accounts: [{ ...account, account_name: LOGINS[0] }],
    };
    const parsed = daemonStateSchema.parse({ ...new StateStore().getState(), gaming: null, profiles });
    expect(JSON.stringify(parsed)).not.toContain("account_name");
  });

  it("keeps the line endings of loginusers.vdf", () => {
    const text = readFileSync(path.join(FIXTURE, "config", "loginusers.vdf"), "utf8").replace(/\r?\n/g, "\r\n");
    expect(setMostRecentUser(text, ALEX)).toBe(text);
  });
});
