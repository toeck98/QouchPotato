/**
 * Cross-artefact contract tests: config/default.yaml ↔ daemon code ↔ UI packages ↔ deploy scripts.
 * These catch silent drift between parts of the monorepo that are not linked by the type system.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import * as protocol from "@qouchpotato/protocol";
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
  VPN_MODES,
  createDaemon,
  defaultSettings,
  isGlobalAction,
  isVirtualKeyName,
  parseHotkey,
  normalizeCecKeyName,
  type DiagnosticsReport,
} from "../src/index.js";
import { defaultConfig } from "./helpers/fakes.js";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(root(p), "utf8");

// Compile-time contract: the daemon's diagnostics report is a valid protocol DTO.
const _diagnosticsIsProtocolDto: protocol.Equals<
  DiagnosticsReport extends protocol.DiagnosticsReport ? true : false,
  true
> = true;
void _diagnosticsIsProtocolDto;

const config = defaultConfig();
const knownCecTokens = new Set([...Object.values(CEC_KEY_CODE_TOKENS), "AN_RETURN"]);

describe("Contracts: keymaps in config/default.yaml", () => {
  it("every global intercept key maps to a known action and is a VK_* or parsable CEC key", () => {
    for (const [key, action] of Object.entries(config.keymaps.global_intercept_keys)) {
      expect(isGlobalAction(action), `${key} → ${action}`).toBe(true);
      if (key.startsWith(CEC_KEY_PREFIX)) {
        expect(knownCecTokens.has(key.slice(CEC_KEY_PREFIX.length)), key).toBe(true);
      } else {
        expect(parseHotkey(key), key).not.toBeNull();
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

  it("AGENT_PLAN.yaml names only files and scripts that exist", () => {
    const plan = parse(read("AGENT_PLAN.yaml")) as {
      sources: Record<string, string>;
      layout: Record<string, string>;
      commands: Record<string, string>;
    };
    for (const p of [...Object.values(plan.sources), ...Object.keys(plan.layout)]) {
      expect(existsSync(root(p)), p).toBe(true);
    }
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const [, name] of Object.values(plan.commands)
      .join("\n")
      .matchAll(/^pnpm (?:run )?([\w:-]+)/gm)) {
      expect([...Object.keys(scripts), "install"]).toContain(name);
    }
  });

  it("mpv.conf enables the iGPU HDR / bitstreaming pipeline", () => {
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
      const auth = { headers: { authorization: "Bearer contract-token" } };
      const authed = await fetch(`${info.url}/api/v1/state`, auth);
      // The wire document is exactly the protocol's DaemonState: parsing strips unknown keys, so equality also
      // proves the daemon emits no field the protocol does not know about.
      const raw = await authed.json();
      const state = protocol.daemonStateSchema.parse(raw);
      expect(state).toEqual(raw);
      expect(state.active_app).toBe("launcher"); // autoLaunch: false → no kiosk window was started
      expect(state.media.state).toBe("idle"); // simulated media adapter boots idle
      const caps = await (await fetch(`${info.url}/api/v1/capabilities`, auth)).json();
      expect(protocol.capabilitiesResponseSchema.parse(caps)).toEqual(caps);
      const diag = await (await fetch(`${info.url}/api/v1/diagnostics`, auth)).json();
      expect(protocol.diagnosticsResponseSchema.safeParse(diag).success).toBe(true);
      const settings = await (await fetch(`${info.url}/api/v1/settings`, auth)).json();
      // Built-in defaults plus the `ui` start values of config/default.yaml (only the overscan margin differs).
      const defaults = defaultSettings();
      expect(protocol.settingsResponseSchema.parse(settings)).toEqual({
        ok: true,
        settings: { ...defaults, ui: { ...defaults.ui, safe_area_pct: 3 } },
      });
      const rawCatalog = await (await fetch(`${info.url}/api/v1/catalog/home`, auth)).json();
      const catalog = protocol.catalogResponseSchema.parse(rawCatalog);
      expect(catalog).toEqual(rawCatalog);
      expect(catalog.rows).toEqual([]); // no provider is connected yet
    } finally {
      await daemon.stop();
    }
    await expect(daemon.stop()).resolves.toBeUndefined();
    expect(logs.filter((l) => l.startsWith("[shutdown]"))).toEqual([]);
  });
});

describe("Contracts: daemon ↔ @qouchpotato/protocol ↔ UI packages", () => {
  const uis = ["ui-launcher", "ui-remote"] as const;

  it("the daemon's enums are the protocol's (single source of truth, no copies)", () => {
    expect(REMOTE_KEYS).toBe(protocol.REMOTE_KEYS);
    expect(SYSTEM_POWER_ACTIONS).toBe(protocol.SYSTEM_POWER_ACTIONS);
    expect(APP_IDS).toBe(protocol.APP_IDS);
    expect(VPN_MODES).toBe(protocol.VPN_MODES);
    expect(UI_COMMANDS).toBe(protocol.UI_COMMANDS);
    for (const command of UI_COMMANDS) {
      expect(protocol.serverMessageSchema.safeParse({ type: "UI_COMMAND", payload: { command } }).success).toBe(true);
    }
  });

  it("both UIs take every API type from the protocol (via ui-core) instead of keeping their own copies", () => {
    const launcherTypes = read("packages/ui-launcher/src/types.ts");
    expect(read("packages/ui-remote/src/types.ts")).toBe(launcherTypes);
    expect(launcherTypes).toContain('from "@qouchpotato/ui-core"');
    // only type re-exports: no local interfaces, unions or constant lists that could drift
    expect(launcherTypes).not.toMatch(/\binterface\b|export type \w+\s*=|export const/);
    for (const ui of uis) {
      const pkg = JSON.parse(read(`packages/${ui}/package.json`)) as { dependencies: Record<string, string> };
      expect(pkg.dependencies["@qouchpotato/ui-core"]).toBe("workspace:*");
      const hook = read(`packages/${ui}/src/useDaemon.ts`);
      expect(hook).toContain('from "@qouchpotato/ui-core"');
      expect(hook).not.toContain("new WebSocket"); // the connection lives in ui-core only
    }
  });

  it("the WebSocket ERROR payload ({ error, message }) is a protocol message, sent by the daemon, handled by ui-core", () => {
    expect(
      protocol.serverMessageSchema.safeParse({ type: "ERROR", payload: { error: "invalid_json", message: "x" } })
        .success,
    ).toBe(true);
    const server = read("packages/daemon/src/api/server.ts");
    expect(server).toMatch(/type: "ERROR", payload: \{ error: mapped\.code, message: mapped\.message \}/);
    expect(read("packages/ui-core/src/client.ts")).toContain('case "ERROR"');
    const hook = read("packages/ui-core/src/react.ts");
    expect(hook).toContain("lastError");
    expect(hook).toContain("clearError");
  });

  it("launcher and remote share one token storage key and send the token the way the daemon expects", () => {
    expect(read("packages/ui-core/src/token.ts")).toContain('TOKEN_STORAGE_KEY = "qouchpotato.apiToken"');
    expect(read("packages/ui-core/src/http.ts")).toContain("Authorization: `Bearer ${token}`");
    expect(read("packages/ui-core/src/token.ts")).toContain('searchParams.set("token", token)');
    for (const ui of uis) expect(read(`packages/${ui}/src/useDaemon.ts`)).toMatch(/TOKEN_STORAGE_KEY,?\s/);
  });

  it("config/default.yaml ships secure defaults: auth on (generated token), same-origin CORS, Host allow-list", () => {
    expect(config.server.auth_token).toBe(""); // empty → per-user generated token file, never "no auth"
    expect(config.server.allow_insecure_no_auth).toBe(false);
    expect(config.server.cors_origins).toEqual([]);
    expect(config.server.allowed_hosts).toEqual([]);
    expect(config.server.max_ws_per_ip).toBe(20);
    expect(config.apps.launcher.auto_launch).toBe(true);
  });

  it("VPN countries come from the daemon state (= config.vpn.countries); the UI fallback matches the default config", () => {
    const daemon = createDaemon({
      config: defaultConfig(),
      simulate: true,
      logger: { info() {}, warn() {}, error() {} },
    });
    expect(daemon.state.getState().vpn.countries).toEqual(config.vpn.countries);
    // Fallback for daemons ≤ 0.2 that do not report the list (otherwise buttons return 400 unknown_country).
    expect([...protocol.DEFAULT_VPN_COUNTRIES]).toEqual(config.vpn.countries);
    for (const ui of uis) {
      const app = read(`packages/${ui}/src/App.tsx`);
      expect(app).toContain("vpnCountriesOf(state)");
      expect(app).not.toContain("VPN_COUNTRIES");
    }
  });

  it("ambilight.effects exists in the daemon state, the remote uses it, and the fallback is a known HA effect", () => {
    const daemon = createDaemon({
      config: defaultConfig(),
      simulate: true,
      logger: { info() {}, warn() {}, error() {} },
    });
    expect(daemon.state.getState().ambilight.effects).toEqual([]);
    expect(protocol.daemonStateSchema.shape.ambilight.shape.effects.safeParse(["Rainbow Swirl"]).success).toBe(true);
    expect(read("packages/ui-remote/src/App.tsx")).toContain("ambilightEffectsOf(state)");
    expect(protocol.DEFAULT_AMBILIGHT_EFFECTS.length).toBeGreaterThan(0);
    for (const e of protocol.DEFAULT_AMBILIGHT_EFFECTS) expect(AMBILIGHT_EFFECT_LIST as readonly string[]).toContain(e);
  });

  it("the initial daemon state is a valid protocol DaemonState without extra fields", () => {
    const daemon = createDaemon({
      config: defaultConfig(),
      simulate: true,
      logger: { info() {}, warn() {}, error() {} },
    });
    const json = JSON.parse(JSON.stringify(daemon.state.getState()));
    expect(protocol.daemonStateSchema.parse(json)).toEqual(json);
    expect(protocol.systemStateSchema.safeParse(json).success).toBe(true);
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

  it("every icon the PWA and the launcher reference exists", () => {
    const manifest = JSON.parse(read("packages/ui-remote/public/manifest.webmanifest")) as { icons: { src: string }[] };
    const remote = [...manifest.icons.map((i) => i.src), "/remote/apple-touch-icon.png"];
    for (const src of remote)
      expect(existsSync(root(src.replace("/remote/", "packages/ui-remote/public/"))), src).toBe(true);
    for (const page of ["index.html", "twitch.html"]) {
      for (const icon of ["favicon.ico", "logo.svg"]) {
        expect(read(`packages/ui-launcher/${page}`)).toContain(`href="/${icon}"`);
        expect(existsSync(root(`packages/ui-launcher/public/${icon}`)), icon).toBe(true);
      }
    }
  });
});
