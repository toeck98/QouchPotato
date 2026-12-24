/** PR 25: guided Steam account switch – steps, account choice, API and Windows commands. */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalogPlayResultSchema, daemonStateSchema, type SteamSwitchState } from "@qouchpotato/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyConfigDefaults,
  createDaemon,
  createWindowsSteamControl,
  ImageProxy,
  loadConfig,
  MediaUrlSigner,
  type QouchPotatoDaemon,
  SimulatedWindowController,
  STEAM_LOGIN_TIMEOUT_MS,
  STEAM_MANUAL_LOGIN_TIMEOUT_MS,
  SteamAccountSwitcher,
  type SteamControl,
  SteamLibrary,
  steamLibrarySchema,
  SteamProvider,
} from "../src/index.js";
import { FakeAppRunner, waitFor } from "./helpers/fakes.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "steam");
const ALEX = "76561197960276839";
const SAM = "76561197960287950";
const LOGIN_ALEX = "fixture-login-alpha";

let root: string;
const daemons: QouchPotatoDaemon[] = [];
beforeEach(() => {
  root = path.join(mkdtempSync(path.join(tmpdir(), "qp-switch-")), "steam");
  cpSync(FIXTURE, root, { recursive: true });
});
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  rmSync(path.dirname(root), { recursive: true, force: true });
});

/** A Steam client on a fake clock: Sam is signed in, quitting takes 3 s and signing in 5 s. */
class FakeSteam implements SteamControl {
  now = 1_800_000_000_000;
  running = true;
  game = 0;
  active: number | null = 22222;
  autoLogin = "";
  /** Alex signs in this long after the start; `Infinity`: never. */
  signInMs = 5_000;
  quits = true;
  readonly calls: string[] = [];
  private quitAt = Number.POSITIVE_INFINITY;
  private signInAt = Number.POSITIVE_INFINITY;

  readonly sleep = async (ms: number): Promise<void> => {
    this.now += ms;
    if (this.now >= this.quitAt) {
      this.running = false;
      this.active = null;
      this.quitAt = Number.POSITIVE_INFINITY;
    }
    if (this.now >= this.signInAt) this.active = 11111;
  };
  isRunning = async () => this.running;
  runningAppId = async () => this.game;
  requestShutdown = async () => {
    this.calls.push("shutdown");
    if (this.quits) this.quitAt = this.now + 3_000;
  };
  setAutoLoginUser = async (name: string) => {
    this.calls.push(`select running=${this.running}`);
    this.autoLogin = name;
  };
  start = async () => {
    this.calls.push("start");
    this.running = true;
    this.signInAt = this.now + this.signInMs;
  };
}

function make(mode: "guided" | "auto" | "off" = "guided") {
  const steam = new FakeSteam();
  const registry = { steamPath: async () => null, activeUser: async () => steam.active };
  const library = new SteamLibrary({ config: steamLibrarySchema.parse({ steam_path: root }), registry });
  const states: (SteamSwitchState | null)[] = [];
  const warn = vi.fn();
  const showSteam = vi.fn(async () => {});
  const hideSteam = vi.fn(async () => {});
  const onSwitched = vi.fn(async () => library.invalidate());
  const switcher = new SteamAccountSwitcher({
    mode,
    library,
    registry,
    control: steam,
    language: () => "de",
    publish: (state) => states.push(state),
    showProgress: async () => {},
    showSteam,
    hideSteam,
    onSwitched,
    now: () => steam.now,
    sleep: steam.sleep,
    log: { warn },
  });
  const launch = vi.fn(async (_uri: string) => {});
  const provider = new SteamProvider({
    library,
    switcher,
    imageProxy: new ImageProxy({ cacheDir: null }),
    signer: new MediaUrlSigner(["steam", "switch", "signing", "key"].join("-")),
    language: () => "de",
    launch,
  });
  const phases = () => states.map((s) => s?.phase ?? null);
  return { steam, switcher, provider, states, phases, warn, showSteam, hideSteam, onSwitched, launch };
}

describe("SteamAccountSwitcher", () => {
  it("quits Steam, selects the account while it is closed, starts it and runs the follow-up", async () => {
    const t = make();
    const then = vi.fn(async () => {});
    await t.switcher.switchTo(ALEX, then);
    await t.switcher.idle();
    expect(t.steam.calls).toEqual(["shutdown", "select running=false", "start"]);
    expect(t.steam.autoLogin).toBe(LOGIN_ALEX);
    expect(t.phases()).toEqual(["shutting_down", "starting", null]);
    expect(then).toHaveBeenCalledOnce();
    expect(t.onSwitched.mock.invocationCallOrder[0]).toBeLessThan(then.mock.invocationCallOrder[0] as number);
    expect(t.showSteam).not.toHaveBeenCalled();

    const file = path.join(root, "config", "loginusers.vdf");
    const mostRecent = (text: string) =>
      Object.fromEntries([...text.matchAll(/"(7656119\d+)"[^}]*?"MostRecent"\s+"(\d)"/gi)].map((m) => [m[1], m[2]]));
    expect(mostRecent(readFileSync(file, "utf8"))).toMatchObject({ [ALEX]: "1", [SAM]: "0" });
    expect(readFileSync(`${file}.qp-backup`, "utf8")).toBe(
      readFileSync(path.join(FIXTURE, "config", "loginusers.vdf"), "utf8"),
    );
    expect(JSON.stringify([t.states, t.warn.mock.calls])).not.toContain("fixture-login");
  });

  it("does not quit Steam if it is not running", async () => {
    const t = make();
    t.steam.running = false;
    await t.switcher.switchTo(ALEX);
    await t.switcher.idle();
    expect(t.steam.calls).toEqual(["select running=false", "start"]);
  });

  it("changes nothing if Steam does not quit", async () => {
    const t = make();
    t.steam.quits = false;
    const then = vi.fn(async () => {});
    await t.switcher.switchTo(ALEX, then);
    await t.switcher.idle();
    expect(t.steam.calls).toEqual(["shutdown"]);
    expect(existsSync(path.join(root, "config", "loginusers.vdf.qp-backup"))).toBe(false);
    expect(then).not.toHaveBeenCalled();
    expect(t.states.find((s) => s?.phase === "failed")?.message).toContain("nichts geändert");
    // The failure disappears by itself.
    await waitFor(() => t.states.at(-1) === null);
  });

  it("waits for a sign-in by hand", async () => {
    const t = make();
    t.steam.signInMs = STEAM_LOGIN_TIMEOUT_MS + 90_000;
    const then = vi.fn(async () => {});
    await t.switcher.switchTo(ALEX, then);
    await t.switcher.idle();
    expect(t.phases()).toEqual(["shutting_down", "starting", "waiting_for_login", null]);
    expect(t.showSteam).toHaveBeenCalledOnce();
    expect(t.hideSteam).toHaveBeenCalledOnce();
    expect(then).toHaveBeenCalledOnce();
  });

  it("gives up if nobody signs in", async () => {
    const t = make();
    t.steam.signInMs = Number.POSITIVE_INFINITY;
    const start = t.steam.now;
    await t.switcher.switchTo(ALEX);
    await t.switcher.idle();
    expect(t.states.find((s) => s?.phase === "failed")?.message).toContain("nicht abgeschlossen");
    expect(t.steam.now - start).toBeGreaterThanOrEqual(STEAM_LOGIN_TIMEOUT_MS + STEAM_MANUAL_LOGIN_TIMEOUT_MS);
    expect(t.hideSteam).toHaveBeenCalledOnce();
  });

  it("can be cancelled during the sign-in only", async () => {
    const t = make();
    t.steam.signInMs = Number.POSITIVE_INFINITY;
    expect(t.switcher.cancel()).toBe(false);
    const then = vi.fn(async () => {});
    t.showSteam.mockImplementation(async () => {
      expect(t.switcher.cancel()).toBe(true);
    });
    await t.switcher.switchTo(ALEX, then);
    expect(t.switcher.cancel()).toBe(false);
    await t.switcher.idle();
    expect(t.phases()).toEqual(["shutting_down", "starting", "waiting_for_login", null]);
    expect(then).not.toHaveBeenCalled();
  });

  it("refuses unknown accounts, running games and a second switch", async () => {
    const t = make();
    await expect(t.switcher.switchTo("76561197960265729")).rejects.toMatchObject({ code: "not_found" });
    t.steam.game = 440;
    await expect(t.switcher.switchTo(ALEX)).rejects.toMatchObject({ code: "conflict" });
    expect(t.states).toEqual([]);
    t.steam.game = 0;
    await t.switcher.switchTo(ALEX);
    await expect(t.switcher.switchTo(ALEX)).rejects.toMatchObject({ code: "conflict" });
    await t.switcher.idle();
    await expect(make("off").switcher.switchTo(ALEX)).rejects.toMatchObject({ code: "conflict" });
  });

  it("stops before quitting Steam if a game was started in the meantime", async () => {
    const t = make();
    t.steam.runningAppId = vi.fn().mockResolvedValueOnce(0).mockResolvedValue(440);
    await t.switcher.switchTo(ALEX);
    await t.switcher.idle();
    expect(t.steam.calls).toEqual([]);
    expect(t.states.find((s) => s?.phase === "failed")?.message).toContain("Spiel");
  });

  it("goes on without loginusers.vdf and reports a Steam that does not start", async () => {
    const t = make();
    t.steam.setAutoLoginUser = async () => rmSync(path.join(root, "config", "loginusers.vdf"));
    t.steam.start = async () => {
      throw new Error("steam.exe could not be started");
    };
    await t.switcher.switchTo(ALEX);
    await t.switcher.idle();
    expect(t.warn.mock.calls.join("\n")).toContain("loginusers.vdf was not changed (ENOENT)");
    expect(t.states.some((s) => s?.phase === "failed")).toBe(true);
  });
});

describe("SteamProvider account choice", () => {
  // Fixture: Sam is signed in; the shortcut belongs to Alex.
  const ALEX_GAME = "steam:3294967296";

  it("asks before it starts a game of another account", async () => {
    const t = make();
    const answer = catalogPlayResultSchema.parse(await t.provider.play(ALEX_GAME));
    expect(answer).toMatchObject({
      started: false,
      confirmation_required: true,
      confirmation: { kind: "steam_account", steam_id: ALEX, persona: "Alex" },
    });
    expect(t.steam.calls).toEqual([]);
    expect(t.launch).not.toHaveBeenCalled();
    await expect(t.provider.play(ALEX_GAME, { confirm: true })).resolves.toMatchObject({ started: true });
    expect(t.launch).not.toHaveBeenCalled();
    await t.switcher.idle();
    expect(t.launch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^steam:\/\/rungameid\/\d+$/));
  });

  it("starts games of the signed-in account directly and ignores Jellyfin profiles", async () => {
    const t = make();
    await expect(t.provider.play("steam:620", { profileId: "jellyfin-user" })).resolves.toMatchObject({
      started: true,
    });
    await expect(t.provider.play("steam:620", { profileId: SAM })).resolves.toMatchObject({ started: true });
    expect(t.launch).toHaveBeenCalledTimes(2);
    expect(t.steam.calls).toEqual([]);
  });

  it("plays with the chosen account", async () => {
    const t = make();
    await expect(t.provider.play("steam:620", { profileId: ALEX })).resolves.toMatchObject({
      confirmation: { steam_id: ALEX },
    });
  });

  it("switches without asking (auto) or never (off)", async () => {
    const auto = make("auto");
    await expect(auto.provider.play(ALEX_GAME)).resolves.toMatchObject({ started: true });
    await auto.switcher.idle();
    expect(auto.steam.calls).toContain("start");
    const off = make("off");
    await off.provider.play(ALEX_GAME, { confirm: true });
    expect(off.launch).toHaveBeenCalledOnce();
    expect(off.steam.calls).toEqual([]);
  });
});

describe("createWindowsSteamControl", () => {
  it("uses fixed programs with separate arguments", async () => {
    const run = vi.fn(
      async (_file: string, args: readonly string[]): Promise<string> =>
        args.includes("RunningAppID")
          ? "\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    RunningAppID    REG_DWORD    0x1b8\r\n"
          : '"steam.exe","1234","Console","1","200.000 K"\r\n',
    );
    const start = vi.fn(async () => {});
    const control = createWindowsSteamControl(run, start);
    expect(await control.isRunning()).toBe(true);
    expect(await control.runningAppId()).toBe(440);
    await control.setAutoLoginUser("some_login");
    expect(run.mock.calls.at(-2)?.[1]).toEqual([
      "add",
      "HKCU\\Software\\Valve\\Steam",
      "/v",
      "AutoLoginUser",
      "/t",
      "REG_SZ",
      "/d",
      "some_login",
      "/f",
    ]);
    await control.requestShutdown("C:\\Steam");
    await control.start("C:\\Steam");
    expect(start.mock.calls).toEqual([
      ["C:\\Steam\\steam.exe", ["-shutdown"]],
      ["C:\\Steam\\steam.exe", ["-silent"]],
    ]);
    run.mockResolvedValue("INFO: No tasks are running which match the specified criteria.");
    expect(await control.isRunning()).toBe(false);
    run.mockRejectedValue(new Error("reg.exe failed"));
    expect(await control.runningAppId()).toBe(0);
  });

  it.each(["/f", "a b", 'x"y', "", "-x"])("refuses the login name %j without repeating it", async (name) => {
    const run = vi.fn(async () => "");
    await expect(createWindowsSteamControl(run).setAutoLoginUser(name)).rejects.toThrow(
      /^unexpected characters in the login name$/,
    );
    expect(run).not.toHaveBeenCalled();
  });
});

describe("Steam switch API", () => {
  function start(withControl = true) {
    const base = loadConfig();
    const steam = new FakeSteam();
    steam.signInMs = 0;
    // Real time: quits and signs in at once.
    steam.requestShutdown = async () => {
      steam.running = false;
      steam.active = null;
    };
    steam.start = async () => {
      steam.running = true;
      steam.active = 11111;
    };
    const daemon = createDaemon({
      config: applyConfigDefaults({
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        apps: {
          ...base.apps,
          launcher: { ...base.apps.launcher, auto_launch: false },
          steam: { ...base.apps.steam, library: { steam_path: root } },
        },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
      }),
      simulate: true,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      staticUi: {},
      appRunner: new FakeAppRunner(new SimulatedWindowController()),
      steamRegistry: { steamPath: async () => null, activeUser: async () => steam.active },
      ...(withControl ? { steamControl: steam } : {}),
    });
    daemons.push(daemon);
    return daemon;
  }
  const post = async (port: number, route: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/steam/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("switches the account and publishes state and accounts", async () => {
    const daemon = start();
    const { port } = await daemon.start();
    const seen: (string | null)[] = [];
    daemon.state.subscribe(({ diff }) => {
      if (diff.steam_switch !== undefined) seen.push(diff.steam_switch?.phase ?? null);
    });
    expect((await post(port, "switch-account", { steam_id: "x" })).status).toBe(400);
    expect(await post(port, "switch-account", { steam_id: ALEX })).toEqual({ status: 200, body: { ok: true } });
    await daemon.steam.switcher.idle();
    expect(seen).toEqual(["shutting_down", "starting", null]);
    const state = daemonStateSchema.parse(daemon.state.getState());
    expect(state.profiles?.steam_accounts?.find((a) => a.is_active)?.persona).toBe("Alex");
    expect(await post(port, "switch-account/cancel", {})).toEqual({
      status: 200,
      body: { ok: true, cancelled: false },
    });
  });

  it("answers 409 where accounts cannot be switched", async () => {
    const daemon = start(false);
    const { port } = await daemon.start();
    expect((await post(port, "switch-account", { steam_id: ALEX })).status).toBe(409);
    expect(daemon.state.getState().steam_switch).toBeUndefined();
  });
});
