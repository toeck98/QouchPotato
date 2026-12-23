/**
 * Cross-artefact contract tests: config/default.yaml ↔ daemon code ↔ UI packages ↔ deploy scripts.
 * These catch silent drift between parts of the monorepo that are not linked by the type system.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AMBILIGHT_EFFECT_LIST,
  APP_IDS,
  CEC_KEY_CODE_TOKENS,
  CEC_KEY_PREFIX,
  DEFAULT_REMOTE_KEY_ACTIONS,
  MediaBridgeService,
  REMOTE_KEYS,
  SYSTEM_POWER_ACTIONS,
  UI_COMMANDS,
  createDaemon,
  isGlobalAction,
  isVirtualKeyName,
  normalizeCecKeyName,
} from "../src/index.js";
import { defaultConfig } from "./helpers/fakes.js";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(root(p), "utf8");

/** Extracts the string literals of `export type <name> = "a" | "b" ...;` from a TS source. */
function unionLiterals(source: string, name: string): string[] {
  const m = new RegExp(`export type ${name}\\s*=([^;]+);`).exec(source);
  if (!m) throw new Error(`type ${name} not found`);
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

/** Extracts the string literals of `const <name> = [...]`. */
function arrayLiterals(source: string, name: string): string[] {
  const m = new RegExp(`const ${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(source);
  if (!m) throw new Error(`array ${name} not found`);
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

const config = defaultConfig();
const knownCecTokens = new Set([...Object.values(CEC_KEY_CODE_TOKENS), "AN_RETURN"]);

describe("Contracts: keymaps in config/default.yaml", () => {
  it("every global intercept key maps to a known action and is a VK_* or parsable CEC key", () => {
    for (const [key, action] of Object.entries(config.keymaps.global_intercept_keys)) {
      expect(isGlobalAction(action), `${key} → ${action}`).toBe(true);
      if (key.startsWith(CEC_KEY_PREFIX)) {
        expect(knownCecTokens.has(key.slice(CEC_KEY_PREFIX.length)), key).toBe(true);
      } else {
        expect(isVirtualKeyName(key), key).toBe(true);
      }
    }
  });

  it("every CEC navigation/media key maps to a VK_* name and can actually be produced by the parser", () => {
    for (const [key, vk] of Object.entries(config.keymaps.navigation_and_media_keys)) {
      expect(key.startsWith(CEC_KEY_PREFIX), key).toBe(true);
      expect(knownCecTokens.has(key.slice(CEC_KEY_PREFIX.length)), key).toBe(true);
      expect(isVirtualKeyName(vk), `${key} → ${vk}`).toBe(true);
    }
  });

  it("LG SIMPLINK colour buttons trigger the same actions as the PWA/HA colour keys", () => {
    const cec = config.keymaps.global_intercept_keys;
    expect(cec.CEC_USER_CONTROL_F2_RED).toBe(DEFAULT_REMOTE_KEY_ACTIONS.RED);
    expect(cec.CEC_USER_CONTROL_F3_GREEN).toBe(DEFAULT_REMOTE_KEY_ACTIONS.GREEN);
    expect(cec.CEC_USER_CONTROL_F4_YELLOW).toBe(DEFAULT_REMOTE_KEY_ACTIONS.YELLOW);
    expect(cec.CEC_USER_CONTROL_F1_BLUE).toBe(DEFAULT_REMOTE_KEY_ACTIONS.BLUE);
    expect(cec.CEC_USER_CONTROL_ROOT_MENU).toBe(DEFAULT_REMOTE_KEY_ACTIONS.HOME);
    expect(cec.VK_BROWSER_HOME).toBe(DEFAULT_REMOTE_KEY_ACTIONS.HOME);
  });

  it("the CEC key-name normaliser yields the tokens used in the config for real cec-client names", () => {
    expect(`${CEC_KEY_PREFIX}${normalizeCecKeyName("F2 (red)")}`).toBe("CEC_USER_CONTROL_F2_RED");
    expect(`${CEC_KEY_PREFIX}${normalizeCecKeyName("root menu")}`).toBe("CEC_USER_CONTROL_ROOT_MENU");
    expect(`${CEC_KEY_PREFIX}${normalizeCecKeyName("return")}`).toBe("CEC_USER_CONTROL_AN_RETURN");
  });
});

describe("Contracts: config ↔ apps / deploy", () => {
  it("the YouTube kiosk flags agree with the dedicated url/user_agent fields", () => {
    const yt = config.apps.youtube;
    // buildYoutubeCommand lets user_agent/url override these flags, but keep the defaults consistent anyway.
    expect(yt.flags).toContain(`--user-agent=${yt.user_agent}`);
    expect(yt.flags).toContain(`--app=${yt.url}`);
    expect(yt.flags).toContain("--kiosk");
  });

  it("the launcher URL points at the daemon port", () => {
    expect(new URL(config.apps.launcher.url).port).toBe(String(config.server.port));
  });

  it("deploy script defaults match the daemon config and package layout", () => {
    const ps1 = read("deploy/windows/setup-appliance.ps1");
    expect(ps1).toMatch(new RegExp(`\\[int\\]\\$DaemonPort = ${config.server.port}\\b`));
    expect(config.vpn.wireguard.config_dir).toBe("C:\\ProgramData\\QouchPotato\\vpn");
    expect(ps1).toContain("Join-Path $env:ProgramData 'QouchPotato\\vpn'");
    const pkg = JSON.parse(read("packages/daemon/package.json")) as {
      main: string;
      bin?: Record<string, string>;
    };
    const entrypoint = pkg.bin?.["qouchpotato-daemon"] ?? pkg.main;
    expect(ps1).toContain(`'packages\\daemon\\${entrypoint.replace(/\//g, "\\")}'`);
    for (const file of ["config\\mpv.conf", "config\\jellyfinMediaPlayer.conf"]) {
      expect(ps1).toContain(file);
      expect(() => read(file.replace("\\", "/"))).not.toThrow();
    }
  });

  it("mpv.conf enables the iGPU HDR / bitstreaming pipeline from AGENT_PLAN", () => {
    const opts = new Map(
      read("config/mpv.conf")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith("#"))
        .map((l) => l.split("=").map((s) => s.trim()) as [string, string]),
    );
    expect(opts.get("vo")).toBe("gpu-next");
    expect(opts.get("hwdec")).toBe("d3d11va");
    expect(opts.get("ao")).toBe("wasapi");
    expect(opts.get("audio-exclusive")).toBe("yes");
  });

  it("Jellyfin Media Player runs fullscreen TV mode and leaves the CEC adapter to the daemon", () => {
    const jmp = JSON.parse(read("config/jellyfinMediaPlayer.conf")) as {
      sections: Record<string, Record<string, unknown>>;
    };
    expect(jmp.sections.main).toMatchObject({ webMode: "tv", fullscreen: true });
    expect(jmp.sections.audio).toMatchObject({ exclusive: true, "passthrough.truehd": true });
    // Only one process can own the Pulse-Eight adapter; the daemon's cec-client must win.
    expect(config.cec.enabled).toBe(true);
    expect(jmp.sections.cec).toMatchObject({ enabled: false });
  });

  it("the deploy entrypoint (packages/daemon/dist/main.js) is the CLI wrapper around bootstrapDaemon() → createDaemon()", () => {
    const pkg = JSON.parse(read("packages/daemon/package.json")) as {
      bin: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(pkg.bin["qouchpotato-daemon"]).toBe("dist/main.js");
    expect(pkg.scripts["start"]).toBe("node dist/main.js");
    const main = read("packages/daemon/src/main.ts");
    expect(main).toContain('import { bootstrapDaemon, isSimulateEnv } from "./bootstrap.js"');
    expect(main).toMatch(/bootstrapDaemon\(/);
    // bootstrapDaemon() (async: data dirs, secret store, token migration) ends in createDaemon().
    expect(read("packages/daemon/src/bootstrap.ts")).toMatch(/return createDaemon\(\{/);
    expect(main).toMatch(/daemon\.start\(\)/);
    expect(main).toMatch(/daemon\.stop\(\)/);
    expect(read("deploy/windows/setup-appliance.ps1")).toContain("packages\\daemon\\dist\\main.js");
  });

  it("createDaemon({ simulate: true, autoLaunch: false }) boots, wires every service (incl. media) and stops cleanly", async () => {
    const base = defaultConfig();
    const logs: string[] = [];
    const daemon = createDaemon({
      // Port 0 + no external peers: the contract is the wiring, not the local environment.
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0 },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      env: { QOUCHPOTATO_API_TOKEN: "contract-token" },
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });

    expect(daemon.simulate).toBe(true);
    for (const service of [
      daemon.state,
      daemon.appManager,
      daemon.inputRouter,
      daemon.hotkeyListener,
      daemon.cec,
      daemon.vpn,
      daemon.hyperion,
      daemon.bluetooth,
      daemon.media,
      daemon.mqtt,
      daemon.api,
    ]) {
      expect(service).toBeDefined();
      expect(service).not.toBeNull();
    }
    expect(daemon.media).toBeInstanceOf(MediaBridgeService);

    try {
      const info = await daemon.start();
      expect(info.port).toBeGreaterThan(0);
      expect((await fetch(`${info.url}/health`)).status).toBe(200);
      expect((await fetch(`${info.url}/api/v1/state`)).status).toBe(401); // auth is on by default
      const authed = await fetch(`${info.url}/api/v1/state`, { headers: { authorization: "Bearer contract-token" } });
      const state = (await authed.json()) as {
        active_app: string;
        media: { state: string };
      };
      expect(state.active_app).toBe("launcher"); // autoLaunch: false → no kiosk window was started
      expect(state.media.state).toBe("idle"); // simulated media adapter boots idle
    } finally {
      await daemon.stop();
    }
    await expect(daemon.stop()).resolves.toBeUndefined();
    expect(logs.filter((l) => l.startsWith("[shutdown]"))).toEqual([]);
  });
});

describe("Contracts: daemon ↔ UI packages", () => {
  const launcherTypes = read("packages/ui-launcher/src/types.ts");
  const remoteTypes = read("packages/ui-remote/src/types.ts");

  it("both UIs share an identical copy of the API types", () => {
    expect(remoteTypes).toBe(launcherTypes);
  });

  it("UI union types mirror the daemon's REMOTE_KEYS, power actions and app ids", () => {
    expect(unionLiterals(launcherTypes, "RemoteKey")).toEqual([...REMOTE_KEYS]);
    expect(unionLiterals(launcherTypes, "PowerAction")).toEqual([...SYSTEM_POWER_ACTIONS]);
    expect(unionLiterals(launcherTypes, "AppId")).toEqual([...APP_IDS]);
    expect(unionLiterals(launcherTypes, "VpnMode")).toEqual(["wireguard_service", "nordvpn_cli"]);
  });

  it("the UI's UiCommand union mirrors the daemon's UI_COMMANDS and ServerMessage knows UI_COMMAND", () => {
    expect(unionLiterals(launcherTypes, "UiCommand")).toEqual([...UI_COMMANDS]);
    expect(launcherTypes).toMatch(/type: "UI_COMMAND"; payload: \{ command: UiCommand \}/);
  });

  it("the WebSocket ERROR payload ({ error, message }) is typed in the UIs and sent by the daemon", () => {
    expect(launcherTypes).toMatch(/type: "ERROR"; payload: \{ message: string; error\?: string \}/);
    const server = read("packages/daemon/src/api/server.ts");
    expect(server).toMatch(/type: "ERROR", payload: \{ error: mapped\.code, message: mapped\.message \}/);
    // both UIs surface it through the same hook API
    for (const ui of ["ui-launcher", "ui-remote"]) {
      const hook = read(`packages/${ui}/src/useDaemon.ts`);
      expect(hook).toContain('msg.type === "ERROR"');
      expect(hook).toContain("lastError");
      expect(hook).toContain("clearError");
    }
  });

  it("launcher and remote share one token storage key and send the token the way the daemon expects", () => {
    const key = (src: string) => /TOKEN_STORAGE_KEY = "([^"]+)"/.exec(src)?.[1];
    const launcher = read("packages/ui-launcher/src/useDaemon.ts");
    const remote = read("packages/ui-remote/src/useDaemon.ts");
    expect(key(launcher)).toBeDefined();
    expect(key(remote)).toBe(key(launcher)); // same origin → the PWA picks up a token stored by the launcher
    for (const src of [launcher, remote]) {
      expect(src).toContain("Authorization: `Bearer ${token}`");
      expect(src).toContain('searchParams.set("token", token)');
    }
  });

  it("config/default.yaml ships secure defaults: auth on (generated token), same-origin CORS, Host allow-list", () => {
    expect(config.server.auth_token).toBe(""); // empty → per-user generated token file, never "no auth"
    expect(config.server.allow_insecure_no_auth).toBe(false);
    expect(config.server.cors_origins).toEqual([]);
    expect(config.server.allowed_hosts).toEqual([]);
    expect(config.server.max_ws_per_ip).toBe(20);
    expect(config.apps.launcher.auto_launch).toBe(true);
  });

  it("the UI country list matches config.vpn.countries (otherwise buttons return 400 unknown_country)", () => {
    const m = /VPN_COUNTRIES\s*=\s*\[([^\]]*)\]/.exec(launcherTypes);
    const uiCountries = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(uiCountries).toEqual(config.vpn.countries);
  });

  it("effects offered by the remote PWA are part of the Home Assistant effect list", () => {
    const effects = arrayLiterals(read("packages/ui-remote/src/App.tsx"), "FALLBACK_EFFECTS");
    expect(effects.length).toBeGreaterThan(0);
    for (const e of effects) expect(AMBILIGHT_EFFECT_LIST as readonly string[]).toContain(e);
  });

  it("ambilight.effects exists in the daemon state, both UI type copies, and the remote PWA uses it", () => {
    const daemon = createDaemon({
      config: defaultConfig(),
      simulate: true,
      logger: { info() {}, warn() {}, error() {} },
    });
    expect(daemon.state.getState().ambilight.effects).toEqual([]);
    expect(launcherTypes).toMatch(/effects: string\[\];/);
    expect(remoteTypes).toBe(launcherTypes);
    expect(read("packages/ui-remote/src/App.tsx")).toMatch(/amb\?\.effects/);
  });

  it("the PWA base path is consistent across vite config, manifest and service worker", () => {
    expect(read("packages/ui-remote/vite.config.ts")).toContain('base: "/remote/"');
    const manifest = JSON.parse(read("packages/ui-remote/public/manifest.webmanifest")) as Record<string, string>;
    expect(manifest.start_url).toBe("/remote/");
    expect(manifest.scope).toBe("/remote/");
    const sw = read("packages/ui-remote/public/sw.js");
    expect(sw).toContain('"/remote/"');
    expect(sw).not.toMatch(/\/api\//); // the API must never be served from the cache
  });
});
