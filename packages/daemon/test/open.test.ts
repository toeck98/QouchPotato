import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli.js";
import { localBaseUrl, openLauncher, readMasterToken } from "../src/open.js";

const BASE = "http://127.0.0.1:8080";

/** A daemon that answers `/health` from the `upAfter`-th request on. */
function fakeDaemon(upAfter = 0, launchStatus = 200) {
  const launches: RequestInit[] = [];
  let probes = 0;
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === `${BASE}/health`) {
      if (probes++ < upAfter) throw new TypeError("fetch failed");
      return new Response("{}");
    }
    expect(String(url)).toBe(`${BASE}/api/v1/apps/launch`);
    launches.push(init as RequestInit);
    return new Response("{}", { status: launchStatus });
  }) as typeof fetch;
  return { request, launches };
}

function deps(daemon: ReturnType<typeof fakeDaemon>, token = "secret") {
  let time = 0;
  return {
    baseUrl: BASE,
    fetch: daemon.request,
    token: async () => token,
    startDaemon: vi.fn(async () => undefined),
    sleep: async (ms: number) => {
      time += ms;
    },
    now: () => time,
  };
}

describe("open (start menu / desktop shortcut)", () => {
  it("only launches the launcher when the daemon already runs", async () => {
    const daemon = fakeDaemon();
    const d = deps(daemon);
    await openLauncher(d);
    expect(d.startDaemon).not.toHaveBeenCalled();
    expect(daemon.launches).toHaveLength(1);
    expect(daemon.launches[0]?.method).toBe("POST");
    expect(daemon.launches[0]?.body).toBe('{"app":"launcher"}');
    expect(daemon.launches[0]?.headers).toMatchObject({ Authorization: "Bearer secret" });
  });

  it("starts the daemon first and waits for it", async () => {
    const daemon = fakeDaemon(3);
    const d = deps(daemon);
    await openLauncher(d);
    expect(d.startDaemon).toHaveBeenCalledTimes(1);
    expect(daemon.launches).toHaveLength(1);
  });

  it("gives up if the daemon never answers", async () => {
    const daemon = fakeDaemon(Number.POSITIVE_INFINITY);
    await expect(openLauncher(deps(daemon))).rejects.toThrow("did not answer");
    expect(daemon.launches).toHaveLength(0);
  });

  it("reports a refused launch and sends no token without authentication", async () => {
    const daemon = fakeDaemon(0, 401);
    await expect(openLauncher(deps(daemon, ""))).rejects.toThrow("HTTP 401");
    expect(daemon.launches[0]?.headers).not.toHaveProperty("Authorization");
  });

  it("reaches a wildcard bind through loopback", () => {
    expect(localBaseUrl("0.0.0.0", 8080)).toBe(BASE);
    expect(localBaseUrl("::", 9000)).toBe("http://127.0.0.1:9000");
    expect(localBaseUrl("192.168.1.5", 8080)).toBe("http://192.168.1.5:8080");
    expect(localBaseUrl("::1", 8080)).toBe("http://[::1]:8080");
  });

  it("is a CLI command that must come first", () => {
    expect(parseArgs(["open"])).toEqual({ command: "open" });
    expect(() => parseArgs(["--simulate", "open"])).toThrow("first argument");
  });

  describe("master token", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "qp-open-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const read = (env: NodeJS.ProcessEnv, stored: string | null, configToken = "", allowInsecure = false) =>
      readMasterToken({
        env,
        secrets: { get: async () => stored },
        configToken,
        allowInsecure,
        tokenFile: path.join(dir, "api-token"),
      });

    it("follows the daemon's precedence", async () => {
      expect(await read({ QOUCHPOTATO_API_TOKEN: "from-env" }, "stored", "yaml")).toBe("from-env");
      expect(await read({}, "stored", "yaml")).toBe("stored");
      expect(await read({}, null, "yaml")).toBe("yaml");
      expect(await read({}, null, "", true)).toBe("");
      expect(await read({}, null)).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
