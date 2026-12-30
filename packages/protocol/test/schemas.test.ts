import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildJsonSchemas,
  capabilitiesResponseSchema,
  clientMessageSchema,
  type DaemonState,
  daemonStateSchema,
  defaultFeatureFlags,
  defaultSettings,
  diagnosticsResponseSchema,
  FEATURE_FLAGS,
  keyBodySchema,
  MEDIA_TRANSPORT_ACTIONS,
  manualInhibitorBodySchema,
  mediaTransportActionSchema,
  PROTOCOL_VERSION,
  powerBodySchema,
  serializeJsonSchema,
  serverMessageSchema,
  settingsSchema,
  backgroundImageNameSchema,
  systemStateSchema,
  VOLUME_KEYS,
} from "../src/index.js";

export function sampleState(): DaemonState {
  return {
    active_app: "launcher",
    tv_cec_connected: true,
    media: {
      state: "playing",
      title: "Movie",
      artist_or_series: null,
      position_sec: 12,
      duration_sec: 3600,
      position_at: "2026-01-01T00:00:00.000Z",
      playback_rate: 1,
      source: "smtc",
    },
    vpn: {
      connected: false,
      provider: "nordvpn",
      mode: "wireguard_service",
      country: null,
      city: null,
      ip: null,
      isp: null,
      countries: ["Germany", "Austria"],
    },
    ambilight: {
      reachable: true,
      enabled: true,
      grabber_active: true,
      brightness: 80,
      mode: "effect",
      active_effect: "Rainbow Swirl",
      effects: ["Rainbow Swirl", "Knight Rider"],
      color_rgb: [1, 2, 3],
    },
    bluetooth: {
      available: true,
      powered: true,
      scanning: false,
      devices: [
        {
          id: "dev-1",
          name: "Pad",
          category: "gamepad",
          paired: true,
          connected: true,
          battery_percent: 50,
          rssi: null,
        },
      ],
    },
  };
}

describe("protocol constants", () => {
  it("is protocol version 2", () => {
    expect(PROTOCOL_VERSION).toBe(2);
  });
});

describe("state schemas", () => {
  it("accept a full daemon state and keep it unchanged", () => {
    const s = sampleState();
    expect(daemonStateSchema.parse(s)).toEqual(s);
    expect(systemStateSchema.parse(s)).toEqual(s);
  });

  it("the client view tolerates older daemons (no bluetooth, no vpn.countries)", () => {
    const { bluetooth: _bt, ...old } = sampleState();
    const { countries: _c, ...vpn } = old.vpn;
    const legacy = { ...old, vpn };
    expect(systemStateSchema.safeParse(legacy).success).toBe(true);
    expect(daemonStateSchema.safeParse(legacy).success).toBe(false);
  });

  it("media.source defaults to 'none' for daemons that do not send it", () => {
    const s = sampleState();
    const { source: _source, ...media } = s.media;
    expect(systemStateSchema.parse({ ...s, media }).media.source).toBe("none");
  });

  it("activity is optional and strictly typed", () => {
    const s = sampleState();
    expect(daemonStateSchema.parse({ ...s, activity: { manual_inhibitor: true } }).activity).toEqual({
      manual_inhibitor: true,
    });
    expect(daemonStateSchema.safeParse({ ...s, activity: { manual_inhibitor: "yes" } }).success).toBe(false);
  });

  it("rejects invalid values", () => {
    const s = sampleState();
    for (const bad of [
      { ...s, media: { ...s.media, source: "vlc" } },
      { ...s, active_app: "netflix" },
      { ...s, media: { ...s.media, state: "buffering" } },
      { ...s, ambilight: { ...s.ambilight, brightness: 101 } },
      { ...s, ambilight: { ...s.ambilight, color_rgb: [1, 2, 300] } },
      { ...s, vpn: { ...s.vpn, provider: "other" } },
    ]) {
      expect(systemStateSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("capabilities", () => {
  it("validates the PR 09 baseline response and accepts future feature flags", () => {
    const caps = {
      protocol_version: 2,
      instance_id: "00000000-0000-4000-8000-000000000000",
      version: "0.2.2",
      install_mode: "dev",
      platform: "linux",
      auth_required: true,
      features: defaultFeatureFlags(),
    };
    expect(capabilitiesResponseSchema.parse(caps)).toEqual(caps);
    expect(Object.keys(caps.features)).toEqual([...FEATURE_FLAGS]);
    expect(Object.values(caps.features).every((v) => v === false)).toBe(true);
    const future = { ...caps, features: { ...caps.features, karaoke: true } };
    expect(capabilitiesResponseSchema.parse(future).features["karaoke"]).toBe(true);
    expect(capabilitiesResponseSchema.safeParse({ ...caps, features: { pairing: "yes" } }).success).toBe(false);
    expect(capabilitiesResponseSchema.safeParse({ ...caps, install_mode: "portable" }).success).toBe(false);

    const extended = { ...caps, integrations: { mqtt_discovery: true }, network: { wol_mac: "02:00:00:00:00:01" } };
    expect(capabilitiesResponseSchema.parse(extended)).toEqual(extended);
    expect(capabilitiesResponseSchema.safeParse({ ...caps, network: { wol_mac: null } }).success).toBe(true);
    expect(capabilitiesResponseSchema.safeParse({ ...caps, network: { wol_mac: "02-00-00" } }).success).toBe(false);
    expect(capabilitiesResponseSchema.safeParse({ ...caps, integrations: {} }).success).toBe(false);
  });
});

describe("command bodies", () => {
  it("media transport: every action, position_s only with seek", () => {
    for (const action of MEDIA_TRANSPORT_ACTIONS) {
      const body = action === "seek" ? { action, position_s: 42.5 } : { action };
      expect(mediaTransportActionSchema.parse(body)).toEqual(body);
    }
    for (const bad of [
      {},
      { action: "rewind" },
      { action: "seek" },
      { action: "seek", position_s: -1 },
      { action: "seek", position_s: Number.POSITIVE_INFINITY },
      { action: "seek", position_s: 604_801 },
      { action: "seek", position_s: "10" },
      { action: "play", position_s: 1 },
      { action: "play", extra: true },
    ]) {
      expect(mediaTransportActionSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("key target 'cec' is limited to volume keys", () => {
    for (const key of VOLUME_KEYS) expect(keyBodySchema.safeParse({ key, target: "cec" }).success).toBe(true);
    expect(keyBodySchema.safeParse({ key: "HOME", target: "windows" }).success).toBe(true);
    expect(keyBodySchema.safeParse({ key: "HOME", target: "cec" }).success).toBe(false);
    expect(keyBodySchema.safeParse({ key: "MUTE", target: "tv" }).success).toBe(false);
  });

  it("power and manual inhibitor bodies are strict", () => {
    expect(powerBodySchema.safeParse({ action: "tv_on" }).success).toBe(true);
    expect(powerBodySchema.safeParse({ action: "explode" }).success).toBe(false);
    expect(manualInhibitorBodySchema.safeParse({ active: true, reason: "Party" }).success).toBe(true);
    expect(manualInhibitorBodySchema.safeParse({}).success).toBe(false);
    expect(manualInhibitorBodySchema.safeParse({ active: true, reason: "x".repeat(129) }).success).toBe(false);
    expect(manualInhibitorBodySchema.safeParse({ active: true, minutes: 5 }).success).toBe(false);
  });
});

describe("settings and diagnostics", () => {
  it("defaults parse and unknown settings fields are rejected", () => {
    expect(settingsSchema.parse(defaultSettings())).toEqual(defaultSettings());
    expect(settingsSchema.safeParse({ unknown: 1 }).success).toBe(false);
  });

  it("diagnostics response requires instance_id", () => {
    const diagnostics = {
      version: "0.2.2",
      instance_id: "abc",
      install_mode: "user",
      data_dir: "/data",
      config_path: "/data/config/config.yaml",
      secret_backend: "file",
      simulate: false,
      uptime_s: 3,
      node_version: "v24.0.0",
      platform: "win32",
      services: { api: { auth_enabled: true, ws_clients: 1 }, media: { source: null } },
      configured_secrets: ["api.master_token"],
      recent_errors: [{ ts: "2026-01-01T00:00:00.000Z", level: "error", msg: "boom", component: "vpn" }],
    };
    expect(diagnosticsResponseSchema.parse({ ok: true, diagnostics })).toEqual({ ok: true, diagnostics });
    const { instance_id: _id, ...without } = diagnostics;
    expect(diagnosticsResponseSchema.safeParse({ ok: true, diagnostics: without }).success).toBe(false);
  });
});

describe("WebSocket v2 envelopes", () => {
  it("accepts every client message type", () => {
    const valid = [
      { type: "HELLO", protocol_version: 2 },
      { type: "HELLO", protocol_version: 2, client_name: "launcher", client_version: "0.2.2", client_kind: "launcher" },
      { type: "SUBSCRIBE" },
      { type: "SUBSCRIBE", topics: ["state", "events", "diagnostics"] },
      { type: "REQUEST", id: "r1", method: "state.get" },
      { type: "REQUEST", id: 7, method: "apps.launch", params: { app: "youtube" } },
      { type: "PING" },
      { type: "INPUT_KEY", payload: { key: "UP" } },
      { type: "INPUT_TEXT", payload: { text: "hi", submit: true } },
      { type: "LAUNCH_APP", payload: { app: "steam" } },
      { type: "VPN_ACTION", payload: { action: "connect", country: "Germany" } },
      { type: "AMBILIGHT_ACTION", payload: { mode: "bias_light", color_rgb: [1, 2, 3] } },
    ];
    for (const msg of valid) expect(clientMessageSchema.safeParse(msg).success, JSON.stringify(msg)).toBe(true);
  });

  it("rejects malformed client messages", () => {
    const invalid = [
      {},
      { type: "HELLO" },
      { type: "HELLO", protocol_version: "2" },
      { type: "HELLO", protocol_version: 2, client_kind: "toaster" },
      { type: "SUBSCRIBE", topics: "state" },
      { type: "SUBSCRIBE", topics: Array.from({ length: 33 }, () => "state") },
      { type: "REQUEST", id: "", method: "x" },
      { type: "REQUEST", id: "r1" },
      { type: "INPUT_KEY", payload: { key: "SPACE" } },
      { type: "VPN_ACTION", payload: { action: "connect" } },
      { type: "AMBILIGHT_ACTION", payload: {} },
      { type: "LAUNCH_APP", payload: { app: "youtube", extra: 1 } },
    ];
    for (const msg of invalid) expect(clientMessageSchema.safeParse(msg).success, JSON.stringify(msg)).toBe(false);
  });

  it("accepts every server message type", () => {
    const caps = {
      protocol_version: 2,
      instance_id: "id",
      version: "0.2.2",
      install_mode: "dev",
      platform: "linux",
      auth_required: true,
      features: defaultFeatureFlags(),
    };
    const valid = [
      { type: "HELLO_ACK", protocol_version: 2, instance_id: "id", server_version: "0.2.2", capabilities: caps },
      { type: "SNAPSHOT", seq: 0, state: sampleState() },
      { type: "PATCH", seq: 2, base_seq: 1, ops: [{ op: "replace", path: "/active_app", value: "steam" }] },
      { type: "PATCH", seq: 3, base_seq: 2, ops: [{ op: "remove", path: "/x" }] },
      { type: "RESPONSE", id: "r1", ok: true, result: { a: 1 } },
      { type: "RESPONSE", id: 1, ok: false, error: { code: "unknown_method", message: "nope" } },
      { type: "EVENT", name: "ui_command", payload: { command: "toggle_vpn_overlay" }, ts: "2026-01-01T00:00:00Z" },
      { type: "BYE", reason: "shutdown" },
      { type: "BYE", reason: "token_revoked", message: "bye" },
      { type: "PONG" },
      { type: "STATE_UPDATED", payload: sampleState() },
      { type: "UI_COMMAND", payload: { command: "toggle_vpn_overlay" } },
      { type: "ERROR", payload: { error: "invalid_json", message: "Invalid JSON message" } },
    ];
    for (const msg of valid) expect(serverMessageSchema.safeParse(msg).success, JSON.stringify(msg)).toBe(true);
  });

  it("rejects malformed server messages", () => {
    const invalid = [
      { type: "SNAPSHOT", seq: -1, state: sampleState() },
      { type: "PATCH", seq: 1, base_seq: 0, ops: [{ op: "move", path: "/a", from: "/b" }] },
      { type: "BYE", reason: "because" },
      { type: "EVENT", name: "", payload: null, ts: "x" },
      { type: "NOPE" },
    ];
    for (const msg of invalid) expect(serverMessageSchema.safeParse(msg).success, JSON.stringify(msg)).toBe(false);
  });
});

describe("JSON Schema export", () => {
  const schemaDir = fileURLToPath(new URL("../schema/", import.meta.url));

  it("the checked-in packages/protocol/schema/*.json match the live Zod schemas (run gen-protocol-schema)", () => {
    const live = buildJsonSchemas();
    const files = readdirSync(schemaDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    expect(files).toEqual(
      Object.keys(live)
        .map((n) => `${n}.json`)
        .sort(),
    );
    for (const [name, doc] of Object.entries(live)) {
      const onDisk = readFileSync(`${schemaDir}${name}.json`, "utf8").replace(/\r\n/g, "\n");
      expect(onDisk, `schema/${name}.json is stale – run: node scripts/gen-protocol-schema.mjs`).toBe(
        serializeJsonSchema(doc),
      );
    }
  });

  it("generation is deterministic and documents are draft 2020-12 with a versioned $id", () => {
    const a = buildJsonSchemas();
    const b = buildJsonSchemas();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    for (const [name, doc] of Object.entries(a)) {
      expect(doc["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(doc["$id"]).toBe(`https://qouchpotato.local/schema/v2/${name}.json`);
    }
  });
});

describe("idle background settings", () => {
  it("defaults to the dark background, also for files written before", () => {
    const ui = settingsSchema.parse({ ui: { language: "de" } }).ui;
    expect(ui.idle_background).toBe("default");
    expect(ui.idle_background_image).toBe("");
  });

  it("takes file names only, never paths or URLs", () => {
    for (const name of ["a.jpg", "Berge am See.JPEG", "nacht.webp"]) {
      expect(backgroundImageNameSchema.safeParse(name).success, name).toBe(true);
    }
    for (const name of ["../a.jpg", "a/b.png", "C:\\a.png", "http://x/a.jpg", ".a.jpg", "a.svg", ""]) {
      expect(backgroundImageNameSchema.safeParse(name).success, name).toBe(false);
    }
  });
});
