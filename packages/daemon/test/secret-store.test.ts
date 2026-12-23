import { createHmac, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  API_TOKEN_ENV,
  bootstrapDaemon,
  createDefaultSecretStore,
  createKoffiDpapiAdapter,
  DpapiSecretStore,
  FileSecretStore,
  loadConfig,
  MemorySecretStore,
  migrateLegacyApiToken,
  moveSecrets,
  resolveSecret,
  SECRET_ENV_VARS,
  SECRET_KEYS,
  SecretStoreError,
  type DpapiAdapter,
  type QouchPotatoDaemon,
  type SecretKey,
  type SecretStore,
} from "../src/index.js";

const posixIt = it.skipIf(process.platform === "win32");
const mode = (p: string): number => statSync(p).mode & 0o777;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-secrets-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Fake DPAPI: XOR "encryption" + HMAC, so tampering is detected like with the real CryptUnprotectData. */
class FakeDpapi implements DpapiAdapter {
  private readonly key = randomBytes(32);
  protect(data: Buffer): Buffer {
    const body = Buffer.from(data.map((b) => b ^ 0x5a));
    const mac = createHmac("sha256", this.key).update(body).digest();
    return Buffer.concat([Buffer.from("DPAPI1"), mac, body]);
  }
  unprotect(blob: Buffer): Buffer {
    if (blob.subarray(0, 6).toString() !== "DPAPI1") throw new Error("bad header");
    const mac = blob.subarray(6, 38);
    const body = blob.subarray(38);
    if (!createHmac("sha256", this.key).update(body).digest().equals(mac)) throw new Error("mac mismatch");
    return Buffer.from(body.map((b) => b ^ 0x5a));
  }
}

const SECRET = "s3cr3t-value-that-must-never-leak-0123456789";

async function crud(store: SecretStore): Promise<void> {
  expect(await store.get("jellyfin.api_key")).toBeNull();
  expect(await store.has("jellyfin.api_key")).toBe(false);
  expect(await store.listConfigured()).toEqual([]);
  await store.set("jellyfin.api_key", SECRET);
  await store.set("api.master_token", "token-value-123456");
  expect(await store.get("jellyfin.api_key")).toBe(SECRET);
  expect(await store.has("jellyfin.api_key")).toBe(true);
  await store.set("jellyfin.api_key", `${SECRET}-v2`);
  expect(await store.get("jellyfin.api_key")).toBe(`${SECRET}-v2`);
  // Key names only, in SECRET_KEYS order.
  const listed = await store.listConfigured();
  expect(listed).toEqual(["api.master_token", "jellyfin.api_key"]);
  expect(JSON.stringify(listed)).not.toContain(SECRET);
  await store.delete("jellyfin.api_key");
  await store.delete("jellyfin.api_key"); // idempotent
  expect(await store.get("jellyfin.api_key")).toBeNull();
  expect(await store.listConfigured()).toEqual(["api.master_token"]);
}

async function rejectsBadInput(store: SecretStore): Promise<void> {
  for (const bad of ["../api-token", "api.master_token/../../x", "..\\x", "", "API.MASTER_TOKEN", "unknown.key"]) {
    const err = await store.get(bad as SecretKey).catch((e: unknown) => e);
    expect(err, bad).toBeInstanceOf(SecretStoreError);
    expect((err as SecretStoreError).code).toBe("invalid_key");
    await expect(store.set(bad as SecretKey, "x")).rejects.toThrow(SecretStoreError);
  }
  await expect(store.set("mqtt.password", "")).rejects.toMatchObject({ code: "invalid_value" });
  await expect(store.set("mqtt.password", 42 as unknown as string)).rejects.toMatchObject({ code: "invalid_value" });
}

describe("SECRET_KEYS / SECRET_ENV_VARS", () => {
  it("maps every key to an env variable (api.master_token = QOUCHPOTATO_API_TOKEN)", () => {
    expect(SECRET_KEYS).toHaveLength(13);
    expect(SECRET_ENV_VARS["api.master_token"]).toBe(API_TOKEN_ENV);
    expect(SECRET_ENV_VARS["jellyfin.api_key"]).toBe("QOUCHPOTATO_JELLYFIN_API_KEY");
    expect(SECRET_ENV_VARS["media.url_signing_key"]).toBe("QOUCHPOTATO_MEDIA_URL_SIGNING_KEY");
    for (const key of SECRET_KEYS) expect(SECRET_ENV_VARS[key]).toMatch(/^QOUCHPOTATO_[A-Z_]+$/);
  });
});

describe("MemorySecretStore", () => {
  it("CRUD, names-only listing, input validation", async () => {
    const store = new MemorySecretStore();
    expect(store.backend).toBe("memory");
    await crud(store);
    await rejectsBadInput(store);
    expect(await new MemorySecretStore({ "hyperion.token": "abc" }).get("hyperion.token")).toBe("abc");
  });
});

describe("FileSecretStore", () => {
  const secretsDir = () => path.join(dir, "secrets");

  it("CRUD, names-only listing, input validation", async () => {
    const store = new FileSecretStore(secretsDir());
    expect(store.backend).toBe("file");
    await crud(store);
    await rejectsBadInput(store);
  });

  it("keeps every file inside the secrets dir and ignores foreign files when listing", async () => {
    const store = new FileSecretStore(secretsDir());
    await store.set("mqtt.password", "pw-123456");
    writeFileSync(path.join(secretsDir(), "api-token"), "legacy\n");
    writeFileSync(path.join(secretsDir(), "random.secret"), "x");
    expect(store.fileFor("mqtt.password")).toBe(path.join(secretsDir(), "mqtt.password.secret"));
    expect(await store.listConfigured()).toEqual(["mqtt.password"]);
    expect(readdirSync(dir)).toEqual(["secrets"]); // nothing written outside
  });

  it("writes atomically: no temp files are left, a failed write keeps the old value", async () => {
    const store = new FileSecretStore(secretsDir());
    await store.set("tmdb.read_access_token", "first-value");
    const failing = new FileSecretStore(secretsDir(), {
      fs: { ...fsp, rename: async () => Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" })) },
    });
    await expect(failing.set("tmdb.read_access_token", "second-value")).rejects.toThrow("disk full");
    expect(await store.get("tmdb.read_access_token")).toBe("first-value");
    expect(readdirSync(secretsDir())).toEqual(["tmdb.read_access_token.secret"]);
  });

  posixIt("uses 0600 files in a 0700 directory and tightens loose permissions", async () => {
    mkdirSync(secretsDir(), { mode: 0o755 });
    chmodSync(secretsDir(), 0o755);
    const store = new FileSecretStore(secretsDir());
    await store.set("steam.web_api_key", "steam-key-1234");
    const file = store.fileFor("steam.web_api_key");
    expect(mode(file)).toBe(0o600);
    expect(mode(secretsDir())).toBe(0o700);
    chmodSync(file, 0o644);
    expect(await store.get("steam.web_api_key")).toBe("steam-key-1234");
    expect(mode(file)).toBe(0o600);
  });
});

describe("DpapiSecretStore (mock adapter)", () => {
  const secretsDir = () => path.join(dir, "secrets");

  it("round-trips and never writes plaintext to disk", async () => {
    const store = new DpapiSecretStore(secretsDir(), new FakeDpapi());
    expect(store.backend).toBe("dpapi");
    await crud(store);
    await store.set("igdb.client_secret", SECRET);
    const file = store.fileFor("igdb.client_secret");
    expect(path.basename(file)).toBe("igdb.client_secret.dpapi");
    const raw = readFileSync(file);
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    expect(raw.toString("latin1")).not.toContain(SECRET);
    expect(await store.get("igdb.client_secret")).toBe(SECRET);
    await rejectsBadInput(store);
  });

  it("fails clearly (without the value) on a tampered blob", async () => {
    const store = new DpapiSecretStore(secretsDir(), new FakeDpapi());
    await store.set("twitch.refresh_token", SECRET);
    const file = store.fileFor("twitch.refresh_token");
    const blob = readFileSync(file);
    blob[blob.length - 1] = (blob[blob.length - 1] as number) ^ 0xff;
    writeFileSync(file, blob);
    const err = await store.get("twitch.refresh_token").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretStoreError);
    expect((err as SecretStoreError).code).toBe("decrypt_failed");
    expect((err as Error).message).toContain("twitch.refresh_token");
    expect((err as Error).message).not.toContain(SECRET);
  });

  it("a blob from another key/user (different adapter key) does not decrypt", async () => {
    await new DpapiSecretStore(secretsDir(), new FakeDpapi()).set("ytmusic.api_token", SECRET);
    await expect(new DpapiSecretStore(secretsDir(), new FakeDpapi()).get("ytmusic.api_token")).rejects.toMatchObject({
      code: "decrypt_failed",
    });
  });

  it("encryption errors are wrapped without the value", async () => {
    const broken: DpapiAdapter = {
      protect: () => {
        throw new Error(`boom ${SECRET}`);
      },
      unprotect: (b) => b,
    };
    const err = await new DpapiSecretStore(secretsDir(), broken).set("kinocheck.api_key", SECRET).catch((e) => e);
    expect(err).toMatchObject({ code: "encrypt_failed" });
    expect((err as Error).message).not.toContain(SECRET);
  });
});

describe("createDefaultSecretStore / createKoffiDpapiAdapter", () => {
  it("non-Windows: no DPAPI, file store", () => {
    const reasons: string[] = [];
    expect(createKoffiDpapiAdapter({ platform: "linux", onUnavailable: (r) => reasons.push(r) })).toBeNull();
    expect(reasons[0]).toMatch(/only available on Windows/);
    expect(createDefaultSecretStore({ secretsDir: dir, platform: "linux" }).backend).toBe("file");
  });

  it("Windows without koffi: falls back to the file store with a warning", () => {
    const warnings: string[] = [];
    const store = createDefaultSecretStore({
      secretsDir: dir,
      platform: "win32",
      loadKoffi: () => {
        throw new Error("Cannot find module 'koffi'");
      },
      onWarning: (m) => warnings.push(m),
    });
    expect(store.backend).toBe("file");
    expect(warnings.join("\n")).toMatch(/koffi.*Cannot find module/s);
  });

  it("Windows with a working adapter: DPAPI; forced backends are honoured", () => {
    expect(
      createDefaultSecretStore({ secretsDir: dir, platform: "win32", dpapiAdapter: new FakeDpapi() }).backend,
    ).toBe("dpapi");
    expect(createDefaultSecretStore({ secretsDir: dir, backend: "memory" }).backend).toBe("memory");
    expect(createDefaultSecretStore({ secretsDir: dir, platform: "win32", backend: "file" }).backend).toBe("file");
  });

  it("moveSecrets encrypts plaintext files into DPAPI and removes them", async () => {
    const plain = new FileSecretStore(dir);
    await plain.set("mqtt.password", "mqtt-pw-1");
    await plain.set("hyperion.token", "hyp-token-1");
    const dpapi = new DpapiSecretStore(dir, new FakeDpapi());
    await dpapi.set("hyperion.token", "already-encrypted");
    expect(await moveSecrets(plain, dpapi)).toEqual(["mqtt.password"]);
    expect(await dpapi.get("mqtt.password")).toBe("mqtt-pw-1");
    expect(await dpapi.get("hyperion.token")).toBe("already-encrypted");
    expect(await plain.listConfigured()).toEqual(["hyperion.token"]);
  });
});

describe("resolveSecret: env > SecretStore > legacy YAML", () => {
  it("follows the precedence and warns (without the value) on the YAML fallback", async () => {
    const store = new MemorySecretStore({ "jellyfin.api_key": "from-store" });
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const legacyValue = "from-yaml-plaintext";
    const legacyField = "media.jellyfin.api_key";

    expect(
      await resolveSecret("jellyfin.api_key", {
        env: { QOUCHPOTATO_JELLYFIN_API_KEY: " from-env " },
        store,
        legacyValue,
        warn,
      }),
    ).toEqual({ key: "jellyfin.api_key", value: "from-env", source: "env" });
    expect(await resolveSecret("jellyfin.api_key", { env: {}, store, legacyValue, warn })).toEqual({
      key: "jellyfin.api_key",
      value: "from-store",
      source: "store",
    });
    expect(warnings).toEqual([]);

    await store.delete("jellyfin.api_key");
    expect(await resolveSecret("jellyfin.api_key", { env: {}, store, legacyValue, legacyField, warn })).toEqual({
      key: "jellyfin.api_key",
      value: legacyValue,
      source: "legacy_yaml",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /jellyfin\.api_key.*plaintext YAML.*media\.jellyfin\.api_key.*QOUCHPOTATO_JELLYFIN_API_KEY/,
    );
    expect(warnings[0]).not.toContain(legacyValue);

    expect(await resolveSecret("jellyfin.api_key", { env: {}, store, legacyValue: "  ", warn })).toMatchObject({
      value: null,
      source: "none",
    });
  });

  it("an unreadable store entry falls through to YAML with a safe warning", async () => {
    const tampered = new DpapiSecretStore(dir, {
      protect: (b) => b,
      unprotect: () => {
        throw new Error("bad");
      },
    });
    await tampered.set("mqtt.password", "stored-pw");
    const warnings: string[] = [];
    const r = await resolveSecret("mqtt.password", {
      env: {},
      store: tampered,
      legacyValue: "yaml-pw",
      warn: (m) => warnings.push(m),
    });
    expect(r).toMatchObject({ value: "yaml-pw", source: "legacy_yaml" });
    expect(warnings[0]).toMatch(/reading mqtt\.password from the dpapi store failed/);
    expect(warnings.join("\n")).not.toContain("stored-pw");
  });
});

describe("PR 03 migration: <secretsDir>/api-token → api.master_token", () => {
  const legacy = () => path.join(dir, "api-token");
  const TOKEN = "a".repeat(64);

  it("migrates the trimmed token and keeps the legacy file", async () => {
    writeFileSync(legacy(), `  ${TOKEN}\n`);
    const store = new FileSecretStore(dir);
    expect(await migrateLegacyApiToken(store, legacy())).toEqual({ status: "migrated", path: legacy() });
    expect(await store.get("api.master_token")).toBe(TOKEN);
    expect(readFileSync(legacy(), "utf8")).toBe(`  ${TOKEN}\n`);
    // second run: nothing to do
    expect((await migrateLegacyApiToken(store, legacy())).status).toBe("already_present");
  });

  it("never overwrites a stored token, ignores missing/unusable files", async () => {
    const store = new MemorySecretStore({ "api.master_token": "stored-token-0000000" });
    writeFileSync(legacy(), TOKEN);
    expect((await migrateLegacyApiToken(store, legacy())).status).toBe("already_present");
    expect(await store.get("api.master_token")).toBe("stored-token-0000000");

    const empty = new MemorySecretStore();
    expect((await migrateLegacyApiToken(empty, path.join(dir, "missing"))).status).toBe("no_legacy_file");
    writeFileSync(legacy(), "short");
    expect((await migrateLegacyApiToken(empty, legacy())).status).toBe("invalid_legacy_file");
    expect(await empty.has("api.master_token")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// bootstrapDaemon: end-to-end wiring of the migration and the precedence
// ---------------------------------------------------------------------------------------------------------

describe("bootstrapDaemon secrets wiring", () => {
  const daemons: QouchPotatoDaemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  const boot = async (opts: {
    env?: NodeJS.ProcessEnv;
    authToken?: string;
    jellyfinKey?: string;
    store?: SecretStore;
  }) => {
    const base = loadConfig();
    const lines: string[] = [];
    const record = (m: string) => lines.push(m);
    const d = await bootstrapDaemon({
      config: {
        ...base,
        server: { ...base.server, host: "127.0.0.1", port: 0, auth_token: opts.authToken ?? "" },
        cec: { ...base.cec, enabled: false },
        hyperion: { ...base.hyperion, enabled: false },
        mqtt: { ...base.mqtt, enabled: false },
        media: { ...base.media, jellyfin: { ...base.media.jellyfin, api_key: opts.jellyfinKey ?? "" } },
        vpn: { ...base.vpn, mode: "nordvpn_cli" as const },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      dataDir: path.join(dir, "data"),
      env: opts.env ?? {},
      secretStore: opts.store ?? new FileSecretStore(path.join(dir, "data", "secrets")),
      logger: { info: record, warn: record, error: record },
    });
    daemons.push(d);
    return { d, lines };
  };
  const legacyFile = () => path.join(dir, "data", "secrets", "api-token");

  it("first start generates the token file and mirrors it into the store; restart reads the store", async () => {
    const first = await boot({});
    expect(first.d.apiToken).toMatchObject({ source: "file", created: true, path: legacyFile() });
    const token = readFileSync(legacyFile(), "utf8").trim();
    expect(await first.d.secrets.get("api.master_token")).toBe(token);
    await first.d.stop();

    const second = await boot({});
    expect(second.d.apiToken).toEqual({ source: "secret_store" });
    const info = await second.d.start();
    const res = await fetch(`${info.url}/api/v1/state`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(second.lines.join("\n")).not.toContain(token);
  });

  it("migrates an existing PR 03 token file (legacy file kept)", async () => {
    mkdirSync(path.dirname(legacyFile()), { recursive: true });
    writeFileSync(legacyFile(), `${"b".repeat(64)}\n`);
    const { d, lines } = await boot({});
    expect(d.apiToken).toEqual({ source: "secret_store" });
    expect(await d.secrets.get("api.master_token")).toBe("b".repeat(64));
    expect(readFileSync(legacyFile(), "utf8")).toBe(`${"b".repeat(64)}\n`);
    expect(lines.some((l) => l.includes("migrated the API token"))).toBe(true);
    expect(lines.join("\n")).not.toContain("b".repeat(64));
  });

  it("env wins; a YAML token is used (with a warning) only while the store is empty", async () => {
    const env = await boot({ env: { [API_TOKEN_ENV]: "env-token-12345678" }, authToken: "yaml-token-12345678" });
    expect(env.d.apiToken).toEqual({ source: "env" });

    const yaml = await boot({ authToken: "yaml-token-12345678" });
    expect(yaml.d.apiToken).toEqual({ source: "config" });
    const warning = yaml.lines.find((l) => l.includes("server.auth_token"));
    expect(warning).toMatch(/plaintext YAML/);
    expect(yaml.lines.join("\n")).not.toContain("yaml-token-12345678");
    // a YAML token blocks the migration of a stale PR 03 file (PR 03: config > file)
    expect(await yaml.d.secrets.has("api.master_token")).toBe(false);

    await yaml.d.secrets.set("api.master_token", "store-token-12345678");
    const stored = await boot({ authToken: "yaml-token-12345678" });
    expect(stored.d.apiToken).toEqual({ source: "secret_store" });
    expect(stored.lines.some((l) => l.includes("server.auth_token in the config is ignored"))).toBe(true);
  });

  it("other secrets: env > store > YAML (warning) end up in the service config", async () => {
    const store = new MemorySecretStore({ "hyperion.token": "hyperion-from-store" });
    const { d, lines } = await boot({
      store,
      jellyfinKey: "jellyfin-from-yaml",
      env: { QOUCHPOTATO_MQTT_PASSWORD: "mqtt-env" },
    });
    expect(d.config.hyperion.token).toBe("hyperion-from-store");
    expect(d.config.media.jellyfin.api_key).toBe("jellyfin-from-yaml");
    expect(d.config.mqtt.password).toBe("mqtt-env");
    expect(lines.filter((l) => l.includes("plaintext YAML")).map((l) => /\] (\S+)/.exec(l)?.[1])).toEqual([
      "jellyfin.api_key",
    ]);
    expect(lines.join("\n")).not.toContain("jellyfin-from-yaml");
  });
});
