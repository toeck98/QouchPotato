/** Where mpv comes from, and what happens without it. */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mpvConfigSchema } from "../src/config/index.js";
import {
  DownloadRegistry,
  type LockedDownload,
  MPV_LOCK,
  MpvProvider,
  type MpvProviderOptions,
  PlayerHost,
} from "../src/index.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-mpv-provider-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

const env = {
  PATH: ["relative", "C:\\tools"].join(";"),
  ProgramFiles: "C:\\Program Files",
  LOCALAPPDATA: "C:\\Users\\tv\\AppData\\Local",
};

/** A Windows computer on which only `files` exist. */
const onWindows = (files: string[], options: Partial<MpvProviderOptions> = {}) =>
  new MpvProvider({
    config: mpvConfigSchema.parse({}),
    dir: "C:\\data\\tools\\mpv",
    platform: "win32",
    arch: "x64",
    env,
    exists: (file) => files.includes(file),
    ...options,
  });

describe("MpvProvider.locate", () => {
  it("prefers an own installation over the loaded copy and skips relative PATH entries", () => {
    const managed = "C:\\data\\tools\\mpv\\mpv.exe";
    const program = "C:\\Program Files\\mpv\\mpv.exe";
    expect(onWindows([]).locate()).toBeNull();
    expect(onWindows(["relative\\mpv.exe"]).locate()).toBeNull();
    expect(onWindows([managed]).locate()).toEqual({ file: managed, source: "managed" });
    expect(onWindows([managed, program]).locate()).toEqual({ file: program, source: "system" });
    expect(onWindows([program, "C:\\tools\\mpv.exe"]).locate()?.file).toBe("C:\\tools\\mpv.exe");
  });

  it("takes a configured path literally", () => {
    const config = mpvConfigSchema.parse({ executable: "D:\\mpv\\mpv.exe" });
    const provider = onWindows(["C:\\tools\\mpv.exe"], { config });
    expect(provider.locate()).toBeNull();
    expect(provider.status()).toMatchObject({ available: false, installable: false });
    expect(provider.missingMessage()).toContain("player.mpv.executable");
  });

  it("only offers a download where it works and is allowed", () => {
    expect(onWindows([]).status().installable).toBe(true);
    expect(onWindows([], { arch: "arm64" }).status().installable).toBe(false);
    expect(onWindows([], { download: false }).status().installable).toBe(false);
    expect(onWindows([], { config: mpvConfigSchema.parse({ auto_install: false }) }).status().installable).toBe(false);
    expect(onWindows([], { platform: "linux" }).status().installable).toBe(false);
  });
});

/** ZIP with one deflated file. */
function zip(name: string, text: string): Buffer {
  const data = deflateRawSync(text);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(8, 10);
  header.writeUInt32LE(data.length, 20);
  header.writeUInt32LE(Buffer.byteLength(text), 24);
  header.writeUInt16LE(name.length, 28);
  const directory = Buffer.concat([header, Buffer.from(name)]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, Buffer.from(name), data, directory, end]);
}

describe("MpvProvider.install", () => {
  const archive = zip("mpv.exe", "the player");
  const lock: LockedDownload[] = [
    {
      version: "1.0",
      url: "https://github.com/mpv-player/mpv/releases/download/v1/mpv.zip",
      bytes: archive.length,
      sha256: createHash("sha256").update(archive).digest("hex"),
      tools: { mpv: "mpv.exe" },
    },
  ];
  // The provider under test builds Windows paths; on the test machine they are looked up in the temp directory.
  const provider = (fetchImpl: typeof fetch) =>
    onWindows([], {
      dir,
      lock,
      fetch: fetchImpl,
      env: {},
      exists: (file) => existsSync(path.join(dir, path.win32.basename(file))),
    });

  it("loads mpv once, however often it is asked for", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(archive)));
    const mpv = provider(fetchImpl);
    expect(mpv.missingMessage()).toContain("wird gerade geladen");
    expect(mpv.status().installing).toBe(true);
    await expect(mpv.install()).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mpv.status()).toMatchObject({ available: true, source: "managed", installing: false, error: null });
  });

  it("says why it did not work", async () => {
    const mpv = provider(async () => new Response("nope", { status: 404 }));
    await expect(mpv.install()).resolves.toBe(false);
    expect(mpv.status().error).toContain("404");
    expect(mpv.missingMessage()).toContain("404");
    mpv.dispose();
  });

  it("repeats a failed new load, although the old copy is still there", async () => {
    let answer = () => new Response(new Uint8Array(archive));
    const fetchImpl = vi.fn<typeof fetch>(async () => answer());
    const downloads = new DownloadRegistry();
    const mpv = onWindows([], {
      dir,
      lock,
      fetch: fetchImpl,
      env: {},
      downloads,
      // The target of the installer and the Windows path of the provider meet in the temp directory.
      exists: (file) => existsSync(path.join(dir, path.win32.basename(file))),
    });
    await expect(mpv.install()).resolves.toBe(true);
    answer = () => new Response("nope", { status: 404 });
    expect(mpv.reload()).toBe(true);
    await vi.waitFor(() => expect(downloads.get("tool:mpv")?.status).toBe("failed"));
    expect(mpv.status().available).toBe(true);

    answer = () => new Response(new Uint8Array(archive));
    await downloads.retry("tool:mpv", { source: "launcher" });
    await vi.waitFor(() => expect(downloads.get("tool:mpv")?.status).toBe("completed"));
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("pins a release of the mpv project", () => {
    expect(MPV_LOCK).toHaveLength(1);
    expect(MPV_LOCK[0]?.url).toMatch(/^https:\/\/github\.com\/mpv-player\/mpv\/releases\/download\//);
    expect(MPV_LOCK[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("PlayerHost without mpv", () => {
  const spawn = vi.fn();
  const host = (mpv: ConstructorParameters<typeof PlayerHost>[0]["mpv"]) =>
    new PlayerHost({
      config: mpvConfigSchema.parse({}),
      stateDir: dir,
      ipcFiles: false,
      processSpawner: { spawn },
      mpv: mpv ?? null,
    });

  it("explains it instead of starting anything", async () => {
    const player = host({ locate: () => null, missingMessage: () => "mpv fehlt" });
    await expect(player.play({ url: "http://x/y" })).rejects.toMatchObject({
      code: "player_unavailable",
      message: "mpv fehlt",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("turns a raw ENOENT of the process into the same kind of message", async () => {
    const error = Object.assign(new Error("spawn mpv ENOENT"), { code: "ENOENT" });
    const player = new PlayerHost({
      config: mpvConfigSchema.parse({}),
      stateDir: dir,
      ipcFiles: false,
      connectTimeoutMs: 500,
      socketConnector: async () => {
        throw new Error("no socket");
      },
      processSpawner: {
        spawn: () => ({
          pid: undefined,
          kill: () => {},
          onExit: (listener) => {
            queueMicrotask(() => listener({ code: null, signal: null, error }));
            return () => {};
          },
        }),
      },
    });
    const failure = await player.play({ url: "http://x/y" }).catch((e: Error) => e.message);
    expect(failure).toContain("mpv ist nicht installiert");
    expect(failure).not.toContain("ENOENT");
  });
});
