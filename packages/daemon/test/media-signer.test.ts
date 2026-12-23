/** PR 10: HMAC-signed media URLs (`/img/v1/*`, `/video/v1/*`). */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapDaemon,
  buildSignedPath,
  loadConfig,
  loadOrCreateMediaSigningKey,
  MediaUrlSigner,
  MemorySecretStore,
  type SecretStore,
} from "../src/index.js";

// Synthetic key built at runtime (never a realistic literal secret in the git history).
const KEY = `test-${"media-".repeat(4)}key`;
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

afterEach(() => {
  vi.useRealTimers();
});

function signer(now = () => T0) {
  return new MediaUrlSigner(KEY, { now });
}

describe("MediaUrlSigner", () => {
  it("round-trips sign → verify (number and string exp)", () => {
    const s = signer();
    const { exp, sig } = s.sign("img", "steam:570", 600);
    expect(exp).toBe(T0 / 1000 + 600);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.verify("img", "steam:570", exp, sig)).toBe(true);
    expect(s.verify("img", "steam:570", String(exp), sig)).toBe(true);
  });

  it("is deterministic for the same key and differs for another key", () => {
    const a = signer().sign("img", "x:1", 60);
    const b = signer().sign("img", "x:1", 60);
    expect(a).toEqual(b);
    const other = new MediaUrlSigner(randomBytes(32), { now: () => T0 });
    expect(other.verify("img", "x:1", a.exp, a.sig)).toBe(false);
  });

  it("rejects expired signatures (fake timers)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const s = new MediaUrlSigner(KEY);
    const { exp, sig } = s.sign("img", "a:b", 30);
    vi.setSystemTime(T0 + 29_000);
    expect(s.verify("img", "a:b", exp, sig)).toBe(true);
    vi.setSystemTime(T0 + 30_000);
    expect(s.verify("img", "a:b", exp, sig)).toBe(false);
  });

  it("rejects tampered signature, ref and exp", () => {
    const s = signer();
    const { exp, sig } = s.sign("img", "jellyfin:abc", 600);
    const flipped = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
    expect(s.verify("img", "jellyfin:abc", exp, flipped)).toBe(false);
    expect(s.verify("img", "jellyfin:abd", exp, sig)).toBe(false);
    expect(s.verify("img", "steam:abc", exp, sig)).toBe(false);
    expect(s.verify("img", "jellyfin:abc", exp + 1, sig)).toBe(false);
    expect(s.verify("img", "jellyfin:abc", exp - 1, sig)).toBe(false);
  });

  it("rejects cross-scope replay (img ↔ video)", () => {
    const s = signer();
    const img = s.sign("img", "immich:42", 600);
    const video = s.sign("video", "immich:42", 600);
    expect(img.sig).not.toBe(video.sig);
    expect(s.verify("video", "immich:42", img.exp, img.sig)).toBe(false);
    expect(s.verify("img", "immich:42", video.exp, video.sig)).toBe(false);
    expect(s.verify("other" as "img", "immich:42", img.exp, img.sig)).toBe(false);
  });

  it.each([
    ["NaN", Number.NaN],
    ["negative", -5],
    ["fraction", 1.5],
    ["infinity", Number.POSITIVE_INFINITY],
    ["string fraction", "1767268800.5"],
    ["hex string", "0x1"],
    ["empty string", ""],
    ["undefined", undefined],
  ])("rejects a %s exp", (_label, exp) => {
    const s = signer();
    const { sig } = s.sign("img", "a:b", 600);
    expect(s.verify("img", "a:b", exp as number, sig)).toBe(false);
  });

  it("rejects empty ref / sig and malformed signatures", () => {
    const s = signer();
    const { exp, sig } = s.sign("img", "a:b", 600);
    expect(s.verify("img", "", exp, sig)).toBe(false);
    expect(s.verify("img", "a:b", exp, "")).toBe(false);
    expect(s.verify("img", "a:b", exp, undefined)).toBe(false);
    expect(s.verify("img", "a:b", exp, `${sig}=`)).toBe(false);
    expect(s.verify("img", "a:b", exp, sig.slice(0, 20))).toBe(false);
    expect(() => s.sign("img", "")).toThrow(TypeError);
  });

  it("clamps the TTL and refuses short keys", () => {
    const s = signer();
    expect(s.sign("img", "a:b", 0).exp).toBe(T0 / 1000 + 1);
    expect(s.sign("img", "a:b", 10 ** 9).exp).toBe(T0 / 1000 + 7 * 24 * 3600);
    expect(s.sign("img", "a:b").exp).toBe(T0 / 1000 + 3600);
    expect(() => new MediaUrlSigner("short")).toThrow(RangeError);
  });

  it("buildSignedPath encodes provider/ref and signs `${provider}:${ref}`", () => {
    const s = signer();
    const p = buildSignedPath(s, "img", "jellyfin", "items/1 2", 120);
    const u = new URL(p, "http://x");
    expect(u.pathname).toBe("/img/v1/jellyfin/items%2F1%202");
    const exp = u.searchParams.get("exp") as string;
    const sig = u.searchParams.get("sig") as string;
    expect(Number(exp)).toBe(T0 / 1000 + 120);
    expect(s.verify("img", "jellyfin:items/1 2", exp, sig)).toBe(true);
    expect(s.buildSignedPath("video", "immich", "v1", 60)).toMatch(/^\/video\/v1\/immich\/v1\?exp=\d+&sig=/);
  });
});

describe("media.url_signing_key", () => {
  it("is generated once, stored in the SecretStore and reused", async () => {
    const store = new MemorySecretStore();
    const first = await loadOrCreateMediaSigningKey(store, { env: {} });
    expect(first.source).toBe("generated");
    expect(Buffer.from(first.key, "base64url")).toHaveLength(32);
    expect(await store.get("media.url_signing_key")).toBe(first.key);
    const second = await loadOrCreateMediaSigningKey(store, { env: {} });
    expect(second).toEqual({ key: first.key, source: "store" });
  });

  it("env wins; a too short env key is ignored without replacing the stored key", async () => {
    const store = new MemorySecretStore();
    const envKey = `env-${"k".repeat(20)}`;
    const env = { QOUCHPOTATO_MEDIA_URL_SIGNING_KEY: envKey };
    expect(await loadOrCreateMediaSigningKey(store, { env })).toEqual({ key: envKey, source: "env" });
    const stored = (await loadOrCreateMediaSigningKey(store, { env: {} })).key;
    const warnings: string[] = [];
    const short = await loadOrCreateMediaSigningKey(store, {
      env: { QOUCHPOTATO_MEDIA_URL_SIGNING_KEY: "tiny" },
      warn: (m) => warnings.push(m),
    });
    expect(short.source).toBe("ephemeral");
    expect(await store.get("media.url_signing_key")).toBe(stored);
    expect(warnings.join()).not.toContain("tiny");
  });

  it("falls back to an ephemeral key when the store cannot be written (never logging the key)", async () => {
    const broken: SecretStore = Object.assign(new MemorySecretStore(), {
      set: async () => {
        throw new Error("disk full");
      },
    });
    const warnings: string[] = [];
    const r = await loadOrCreateMediaSigningKey(broken, { env: {}, warn: (m) => warnings.push(m) });
    expect(r.source).toBe("ephemeral");
    expect(warnings.join()).toContain("disk full");
    expect(warnings.join()).not.toContain(r.key);
  });

  it("bootstrapDaemon auto-generates and persists the key; URLs survive a restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qp-media-key-"));
    const store = new MemorySecretStore();
    const logs: string[] = [];
    const base = loadConfig();
    const options = {
      config: {
        ...base,
        server: { ...base.server, auth_token: ["media", "boot", "test"].join("-") },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      dataDir: path.join(dir, "data"),
      env: {},
      secretStore: store,
      logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: () => {} },
    };
    const a = await bootstrapDaemon(options);
    const b = await bootstrapDaemon(options);
    try {
      const key = await store.get("media.url_signing_key");
      expect(key).toEqual(expect.any(String));
      expect(logs.join("\n")).toContain("generated media.url_signing_key");
      expect(logs.join("\n")).not.toContain(key as string);
      const url = new URL(a.mediaSigner.buildSignedPath("img", "steam", "570", 300), "http://x");
      expect(
        b.mediaSigner.verify("img", "steam:570", url.searchParams.get("exp") ?? "", url.searchParams.get("sig") ?? ""),
      ).toBe(true);
      expect(a.api.mediaSigner).toBe(a.mediaSigner);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
