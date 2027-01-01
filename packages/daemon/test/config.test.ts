import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  applyConfigDefaults,
  deepMerge,
  loadConfig,
  parseConfig,
  uiSettingsDefaults,
} from "../src/index.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-config-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

describe("Config loader", () => {
  it("loads and validates config/default.yaml", () => {
    const cfg = loadConfig();
    expect(DEFAULT_CONFIG_PATH.endsWith(path.join("config", "default.yaml"))).toBe(true);
    expect(cfg.server.port).toBe(8080);
    expect(cfg.apps.youtube.executable).toContain("msedge.exe");
    expect(cfg.apps.youtube.url).toBe("https://www.youtube.com/tv");
    expect(cfg.apps.youtube.user_agent).toContain("Cobalt");
    expect(cfg.apps.youtube.flags).toContain("--kiosk");
    expect(cfg.apps.jellyfin.executable).toContain("JellyfinMediaPlayer.exe");
    expect(cfg.apps.jellyfin.args).toEqual(["--tv", "--fullscreen"]);
    expect(cfg.vpn.mode).toBe("wireguard_service");
    expect(cfg.vpn.lan_bypass_subnets).toEqual(["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12"]);
    expect(cfg.vpn.countries).toHaveLength(6);
    expect(cfg.hyperion.json_rpc_url).toBe("http://127.0.0.1:8090/json-rpc");
    expect(cfg.mqtt.home_assistant.discovery_prefix).toBe("homeassistant");
    expect(cfg.mqtt.home_assistant.node_id).toBe("qouchpotato_win11");
    expect(cfg.keymaps.global_intercept_keys["CEC_USER_CONTROL_F2_RED"]).toBe("ACTION_LAUNCH_YOUTUBE");
    expect(cfg.keymaps.navigation_and_media_keys["CEC_USER_CONTROL_AN_RETURN"]).toBe("VK_ESCAPE");
  });

  it("applies an override file on top of the defaults", () => {
    const file = write(
      "override.yaml",
      "server:\n  port: 9090\nvpn:\n  mode: nordvpn_cli\nhyperion:\n  token: secret\n",
    );
    const cfg = loadConfig({ path: file });
    expect(cfg.server.port).toBe(9090);
    expect(cfg.server.host).toBe("0.0.0.0");
    expect(cfg.vpn.mode).toBe("nordvpn_cli");
    expect(cfg.hyperion.token).toBe("secret");
    expect(cfg.hyperion.json_rpc_url).toBe("http://127.0.0.1:8090/json-rpc");
  });

  it("replaces arrays instead of merging them", () => {
    const file = write("arrays.yaml", 'vpn:\n  countries: ["Germany"]\n');
    expect(loadConfig({ path: file }).vpn.countries).toEqual(["Germany"]);
  });

  it("treats an empty override file as no override", () => {
    expect(loadConfig({ path: write("empty.yaml", "") }).server.port).toBe(8080);
  });

  it("reports a missing file clearly", () => {
    const missing = path.join(dir, "nope.yaml");
    expect(() => loadConfig({ path: missing })).toThrowError(ConfigError);
    expect(() => loadConfig({ path: missing })).toThrowError(/Cannot read config file/);
  });

  it("reports invalid YAML clearly", () => {
    const file = write("broken.yaml", "server: [unclosed\n");
    expect(() => loadConfig({ path: file })).toThrowError(/Invalid YAML/);
  });

  it("rejects a non-mapping override", () => {
    const file = write("list.yaml", "- a\n- b\n");
    expect(() => loadConfig({ path: file })).toThrowError(/must be a YAML mapping/);
  });

  it("reports schema violations with the field path", () => {
    const file = write("bad.yaml", "server:\n  port: 70000\nvpn:\n  mode: openvpn\n");
    try {
      loadConfig({ path: file });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const e = err as ConfigError;
      expect(e.message).toContain("server.port");
      expect(e.message).toContain("vpn.mode");
      expect(e.issues.length).toBeGreaterThanOrEqual(2);
      expect(e.file).toBe(file);
    }
  });

  it("rejects unknown keys (typo protection)", () => {
    const file = write("typo.yaml", "server:\n  prot: 1\n");
    expect(() => loadConfig({ path: file })).toThrowError(/prot/);
  });

  it("rejects a default_country that is not in the list", () => {
    const file = write("country.yaml", "vpn:\n  default_country: Atlantis\n");
    expect(() => loadConfig({ path: file })).toThrowError(/default_country/);
  });

  it("rejects malformed LAN subnets and MQTT URLs", () => {
    const file = write("net.yaml", 'vpn:\n  lan_bypass_subnets: ["lan"]\nmqtt:\n  broker_url: "broker"\n');
    expect(() => loadConfig({ path: file })).toThrowError(/lan_bypass_subnets[\s\S]*broker_url/);
  });

  it("parseConfig validates raw values", () => {
    expect(() => parseConfig({})).toThrowError(ConfigError);
  });
});

describe("Config: auth token, CORS origins and launcher auto-launch", () => {
  it("overrides auth_token, cors_origins and auto_launch (token is trimmed)", () => {
    const file = write(
      "appliance.yaml",
      'server:\n  auth_token: "  secret  "\n  cors_origins: ["http://ha.local:8123", "https://dash.example/", "*"]\napps:\n  launcher:\n    auto_launch: false\n',
    );
    const cfg = loadConfig({ path: file });
    expect(cfg.server.auth_token).toBe("secret");
    expect(cfg.server.cors_origins).toEqual(["http://ha.local:8123", "https://dash.example/", "*"]);
    expect(cfg.apps.launcher.auto_launch).toBe(false);
    expect(cfg.apps.launcher.url).toBe("http://127.0.0.1:8080/");
  });

  it("fills the defaults when a (custom) base config predates the new fields", () => {
    const raw = structuredClone(loadConfig()) as unknown as {
      server: Record<string, unknown>;
      apps: { launcher: Record<string, unknown> };
    };
    delete raw.server["auth_token"];
    delete raw.server["cors_origins"];
    delete raw.apps.launcher["auto_launch"];
    const cfg = parseConfig(raw);
    expect(cfg.server.auth_token).toBe("");
    expect(cfg.server.cors_origins).toEqual([]);
    expect(cfg.apps.launcher.auto_launch).toBe(true);
  });

  it.each([
    ["a path", "http://ha.local:8123/lovelace"],
    ["no scheme", "ha.local:8123"],
    ["a non-http scheme", "ftp://ha.local"],
    ["an empty string", ""],
    ["a query", "http://ha.local?x=1"],
  ])("rejects a CORS origin with %s", (_label, origin) => {
    const file = write("cors-bad.yaml", `server:\n  cors_origins: [${JSON.stringify(origin)}]\n`);
    expect(() => loadConfig({ path: file })).toThrowError(/server\.cors_origins\.0/);
  });

  it("rejects wrongly typed values", () => {
    expect(() => loadConfig({ path: write("t1.yaml", "server:\n  auth_token: 1234\n") })).toThrowError(
      /server\.auth_token/,
    );
    expect(() => loadConfig({ path: write("t2.yaml", "server:\n  cors_origins: http://x\n") })).toThrowError(
      /server\.cors_origins/,
    );
    expect(() =>
      loadConfig({ path: write("t3.yaml", "apps:\n  launcher:\n    auto_launch: yes please\n") }),
    ).toThrowError(/apps\.launcher\.auto_launch/);
  });
});

describe("Config: media section", () => {
  it("default.yaml enables SMTC and keeps Jellyfin disabled", () => {
    expect(loadConfig().media).toEqual({
      enabled: true,
      poll_interval_ms: 2000,
      smtc: { enabled: true },
      jellyfin: { enabled: false, server_url: "", api_key: "", device_name: "QouchPotato" },
    });
  });

  it("merges a partial override over the defaults", () => {
    const file = write(
      "media.yaml",
      'media:\n  poll_interval_ms: 500\n  jellyfin:\n    enabled: true\n    server_url: "http://192.168.1.10:8096"\n    api_key: abc\n',
    );
    const cfg = loadConfig({ path: file });
    expect(cfg.media.poll_interval_ms).toBe(500);
    expect(cfg.media.smtc.enabled).toBe(true);
    expect(cfg.media.jellyfin).toEqual({
      enabled: true,
      server_url: "http://192.168.1.10:8096",
      api_key: "abc",
      device_name: "QouchPotato",
    });
  });

  it("a config without any media section (older files / embedders) falls back to the defaults", () => {
    const raw = structuredClone(loadConfig()) as unknown as Record<string, unknown>;
    delete raw["media"];
    expect(parseConfig(raw).media).toEqual(loadConfig().media);
    // partially given sections too
    raw["media"] = { jellyfin: { enabled: true } };
    expect(parseConfig(raw).media).toMatchObject({
      enabled: true,
      smtc: { enabled: true },
      jellyfin: { enabled: true, server_url: "", device_name: "QouchPotato" },
    });
  });

  it.each([
    [
      "server_url without scheme",
      "media:\n  jellyfin:\n    server_url: jf.local:8096\n",
      /media\.jellyfin\.server_url/,
    ],
    [
      "server_url with a non-http scheme",
      "media:\n  jellyfin:\n    server_url: ftp://jf\n",
      /media\.jellyfin\.server_url/,
    ],
    ["a too small poll interval", "media:\n  poll_interval_ms: 100\n", /media\.poll_interval_ms/],
    ["a fractional poll interval", "media:\n  poll_interval_ms: 500.5\n", /media\.poll_interval_ms/],
    ["a mistyped flag", "media:\n  smtc:\n    enabled: maybe\n", /media\.smtc\.enabled/],
    ["unknown keys in media", "media:\n  pol_interval_ms: 1000\n", /pol_interval_ms/],
    ["unknown keys in media.jellyfin", "media:\n  jellyfin:\n    token: x\n", /token/],
    ["a non-string api_key", "media:\n  jellyfin:\n    api_key: 1234\n", /media\.jellyfin\.api_key/],
  ])("rejects %s", (_label, yaml, pattern) => {
    expect(() => loadConfig({ path: write(`media-bad-${Math.random()}.yaml`, yaml) })).toThrowError(pattern);
  });

  it("accepts an empty and an https server_url", () => {
    expect(
      loadConfig({ path: write("m-empty.yaml", 'media:\n  jellyfin:\n    server_url: ""\n') }).media.jellyfin
        .server_url,
    ).toBe("");
    const cfg = loadConfig({
      path: write("m-https.yaml", 'media:\n  jellyfin:\n    server_url: "https://jf.example.org"\n'),
    });
    expect(cfg.media.jellyfin.server_url).toBe("https://jf.example.org");
  });

  it("applyConfigDefaults fills a missing or partial media section of hand-built configs", () => {
    const full = loadConfig();
    const { media: _omitted, ...legacy } = full;
    expect(applyConfigDefaults(legacy).media).toEqual(full.media);
    const partial = applyConfigDefaults({
      ...legacy,
      media: { enabled: false, jellyfin: { enabled: true } },
    });
    expect(partial.media).toEqual({
      enabled: false,
      poll_interval_ms: 2000,
      smtc: { enabled: true },
      jellyfin: { enabled: true, server_url: "", api_key: "", device_name: "QouchPotato" },
    });
    // an already complete media section is preserved verbatim
    const custom = { ...full.media, poll_interval_ms: 777 };
    expect(applyConfigDefaults({ ...legacy, media: custom }).media).toEqual(custom);
  });
});

describe("Config: ui section (launcher shell defaults)", () => {
  const UI_DEFAULTS = {
    safe_area_pct: 3,
    animations: "full",
    default_section: "home",
    oled_protection: { pixel_shift_px: 4, pixel_shift_interval_min: 3, max_ui_luminance_pct: 80 },
  };

  it("default.yaml documents exactly the schema defaults; configs without the section stay valid", () => {
    expect(loadConfig().ui).toEqual(UI_DEFAULTS);
    const raw = structuredClone(loadConfig()) as unknown as Record<string, unknown>;
    delete raw["ui"];
    expect(parseConfig(raw).ui).toEqual(UI_DEFAULTS);
    raw["ui"] = { oled_protection: { pixel_shift_px: 0 } };
    expect(parseConfig(raw).ui).toEqual({
      ...UI_DEFAULTS,
      oled_protection: { ...UI_DEFAULTS.oled_protection, pixel_shift_px: 0 },
    });
  });

  it("applyConfigDefaults fills a missing or partial ui section of hand-built configs", () => {
    const { ui: _omitted, ...legacy } = loadConfig();
    expect(applyConfigDefaults(legacy).ui).toEqual(UI_DEFAULTS);
    expect(applyConfigDefaults({ ...legacy, ui: { animations: "reduced" } }).ui).toEqual({
      ...UI_DEFAULTS,
      animations: "reduced",
    });
  });

  it("uiSettingsDefaults flattens the section into settings.ui fields", () => {
    expect(uiSettingsDefaults(loadConfig().ui)).toEqual({
      safe_area_pct: 3,
      animations: "full",
      default_section: "home",
      pixel_shift_px: 4,
      pixel_shift_interval_min: 3,
      max_ui_luminance_pct: 80,
    });
  });

  it.each([
    ["safe_area_pct above 15", "ui:\n  safe_area_pct: 16\n", /ui\.safe_area_pct/],
    ["an unknown section", "ui:\n  default_section: settings\n", /ui\.default_section/],
    [
      "a pixel shift above 16",
      "ui:\n  oled_protection:\n    pixel_shift_px: 17\n",
      /ui\.oled_protection\.pixel_shift_px/,
    ],
    ["unknown keys", "ui:\n  theme: light\n", /theme/],
  ])("rejects %s", (label, yaml, pattern) => {
    expect(() => loadConfig({ path: write(`ui-bad-${label.replace(/\W/g, "-")}.yaml`, yaml) })).toThrowError(pattern);
  });
});

describe("Config: cec.device_name is optional (osd_name is authoritative)", () => {
  it("default.yaml no longer defines a redundant device_name", () => {
    const cfg = loadConfig();
    expect(cfg.cec.device_name).toBeUndefined();
    expect(cfg.cec.osd_name).toBe("QouchPotato");
  });

  it("still accepts a legacy device_name", () => {
    const cfg = loadConfig({ path: write("cec-legacy.yaml", 'cec:\n  device_name: "Legacy"\n') });
    expect(cfg.cec.device_name).toBe("Legacy");
  });
});

describe("deepMerge", () => {
  it("merges objects recursively and replaces scalars/arrays", () => {
    expect(deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({
      a: { b: 1, c: [3] },
      d: 1,
      e: 2,
    });
  });
});
