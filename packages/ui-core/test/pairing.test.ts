import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DaemonHttp,
  DaemonHttpError,
  TOKEN_STORAGE_KEY,
  completePairing,
  defaultDeviceName,
  allowLanFirewall,
  fetchLanFirewall,
  isLoopbackUrl,
  isPairingCode,
  listPairedDevices,
  pairingUrl,
  remoteUrlFor,
  readPairCodeFromUrl,
  revokeDevice,
  scrubPairCodeFromUrl,
  startPairing,
  storeApiToken,
} from "../src/index.js";

const BASE = "http://htpc.local:8080";
const MASTER = ["ui", "core", "master"].join("-");

function fakeFetch(respond: (url: string, init: RequestInit) => Response) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init ?? {}));
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("pairing REST helpers", () => {
  it("startPairing posts with the master token", async () => {
    const fetch = fakeFetch(() =>
      json({ ok: true, code: "012345", expires_at: "2026-01-01T00:02:00.000Z", ttl_s: 120, max_attempts: 5 }),
    );
    const http = new DaemonHttp({ baseUrl: BASE, token: MASTER, fetch });
    const r = await startPairing(http);
    expect(r.code).toBe("012345");
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/pairing/start`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${MASTER}`);
  });

  it("completePairing needs no token and sends code, trimmed name and role", async () => {
    const fetch = fakeFetch(() =>
      json({ ok: true, device_id: "d1", token: "dev-token", role: "device", name: "Pixel", created_at: "x" }, 201),
    );
    const http = new DaemonHttp({ baseUrl: BASE, fetch });
    const r = await completePairing(http, " 123456 ", "  Pixel ");
    expect(r.token).toBe("dev-token");
    const init = fetch.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ code: "123456", device_name: "Pixel", role: "device" });
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("completePairing surfaces invalid_code with the remaining attempts", async () => {
    const fetch = fakeFetch(() =>
      json({ ok: false, error: "invalid_code", message: "nope", details: { remaining_attempts: 2 } }, 401),
    );
    const err = await completePairing(new DaemonHttp({ baseUrl: BASE, fetch }), "000000", "X").catch((e) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect(err).toMatchObject({ status: 401, code: "invalid_code" });
    expect((err as DaemonHttpError).body).toMatchObject({ details: { remaining_attempts: 2 } });
  });

  it("listPairedDevices and revokeDevice (DELETE without body/content type)", async () => {
    const fetch = fakeFetch((_url, init) =>
      init.method === "DELETE"
        ? json({ ok: true, revoked: true, device_id: "a b" })
        : json({ ok: true, devices: [{ id: "a b", name: "P", role: "device", created_at: "x", last_used_at: null }] }),
    );
    const http = new DaemonHttp({ baseUrl: BASE, token: MASTER, fetch });
    expect((await listPairedDevices(http)).map((d) => d.id)).toEqual(["a b"]);
    await revokeDevice(http, "a b");
    const [url, init] = fetch.mock.calls[1] as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/pairing/devices/a%20b`);
    expect(init).toEqual({
      method: "DELETE",
      headers: { Authorization: `Bearer ${MASTER}` },
      signal: expect.any(AbortSignal),
    });
  });
});

describe("LAN firewall", () => {
  it("reads the status; daemons that do not know it have none", async () => {
    let body: unknown = { ok: true, status: "missing", method: "uac" };
    const http = new DaemonHttp({ baseUrl: BASE, token: MASTER, fetch: fakeFetch(() => json(body)) });
    await expect(fetchLanFirewall(http)).resolves.toEqual({ status: "missing", method: "uac" });
    body = { ok: true };
    await expect(fetchLanFirewall(http)).resolves.toBeNull();
  });

  it("asks for the rule without any parameters", async () => {
    const fetch = fakeFetch(() => json({ ok: true, status: "active", method: "broker" }));
    const http = new DaemonHttp({ baseUrl: BASE, token: MASTER, fetch });
    await expect(allowLanFirewall(http)).resolves.toMatchObject({ status: "active" });
    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/api/v1/pairing/firewall`);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "POST", body: "{}" });
  });
});

describe("pairing URL helpers", () => {
  it.each(["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080", "http://127.1.2.3"])(
    "%s only works on the TV: the daemon's LAN address is used",
    (url) => {
      const remote_url = "http://192.168.1.20:8080/remote";
      expect(isLoopbackUrl(url)).toBe(true);
      expect(remoteUrlFor(url, { remote_url })).toBe(remote_url);
      expect(remoteUrlFor(url, { remote_url: null })).toBeNull();
      // Older daemon: nothing better known.
      expect(remoteUrlFor(url, {})).toBe(`${url}/remote`);
    },
  );

  it.each(["http://192.168.1.5:8080", "https://tv.example.org", BASE])("%s is kept", (url) => {
    expect(isLoopbackUrl(url)).toBe(false);
    expect(remoteUrlFor(url, { remote_url: "http://192.168.1.20:8080/remote" })).toBe(`${url}/remote`);
    expect(remoteUrlFor(url, { remote_url: null })).toBe(`${url}/remote`);
  });

  it("builds the QR URL with ?pair= and without any token", () => {
    expect(pairingUrl(`${BASE}/remote?token=leak`, "004711")).toBe(`${BASE}/remote?pair=004711`);
  });

  it("reads a valid ?pair= code purely and scrubs it from the address bar", () => {
    window.history.replaceState(null, "", "/remote/?pair=123456&x=1#h");
    expect(readPairCodeFromUrl()).toBe("123456");
    expect(window.location.search).toBe("?pair=123456&x=1");
    scrubPairCodeFromUrl();
    expect(window.location.search).toBe("?x=1");
    expect(window.location.hash).toBe("#h");
    window.history.replaceState(null, "", "/remote/?pair=12ab56");
    expect(readPairCodeFromUrl()).toBeNull();
  });

  it("validates codes, stores tokens and derives device names", () => {
    expect(isPairingCode("000000")).toBe(true);
    expect(isPairingCode("12345")).toBe(false);
    expect(isPairingCode(123456)).toBe(false);
    storeApiToken("dev");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe("dev");
    expect(defaultDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("iPhone");
    expect(defaultDeviceName("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile")).toBe("Android-Handy");
    expect(defaultDeviceName("")).toBe("Smartphone");
  });
});
