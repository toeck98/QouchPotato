import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG_PATH, deepMerge, loadConfig, parseConfig } from "../src/index.js";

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
    expect(cfg.apps.youtube.user_agent).toContain("Tizen");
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
    const file = write("bad.yaml", 'server:\n  port: 70000\nvpn:\n  mode: openvpn\n');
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

describe("deepMerge", () => {
  it("merges objects recursively and replaces scalars/arrays", () => {
    expect(deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({
      a: { b: 1, c: [3] },
      d: 1,
      e: 2,
    });
  });
});
