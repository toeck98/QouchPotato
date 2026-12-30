/** PR 30: media tools with fixed checksums, signed yt-dlp updates. */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareVersions,
  DownloadRegistry,
  extractZipEntry,
  type LockedDownload,
  ToolInstaller,
  type ToolInstallerOptions,
  TOOLS_LOCK,
  verifyDetachedSignature,
  YT_DLP_CHECK_INTERVAL_MS,
  YT_DLP_SIGNING_KEY,
} from "../src/index.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "yt-dlp");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-tools-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

function zip(files: Record<string, string>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = method === 8 ? deflateRawSync(text) : Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(Buffer.byteLength(text), 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(header, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe("extractZipEntry", () => {
  const extract = (archive: Buffer, entry = "bin/tool.exe", max = 1000) => {
    const file = path.join(dir, "a.zip");
    const target = path.join(dir, "out");
    rmSync(target, { force: true });
    writeFileSync(file, archive);
    return extractZipEntry(file, entry, target, max).then(() => readFileSync(target, "utf8"));
  };

  it("extracts one file, compressed or not", async () => {
    const files = { "readme.txt": "hello", "bin/tool.exe": "the tool".repeat(20) };
    expect(await extract(zip(files))).toBe(files["bin/tool.exe"]);
    expect(await extract(zip(files, 0))).toBe(files["bin/tool.exe"]);
  });

  it("refuses anything unexpected", async () => {
    const good = zip({ "bin/tool.exe": "tool" });
    await expect(extract(good, "other")).rejects.toThrow("not in the ZIP");
    await expect(extract(good, "bin/tool.exe", 3)).rejects.toThrow("unexpected size");
    await expect(extract(Buffer.from("no archive"))).rejects.toThrow("not a ZIP archive");
    const lying = Buffer.from(good);
    lying.writeUInt32LE(2, lying.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 24);
    await expect(extract(lying)).rejects.toThrow("unexpected size");
  });
});

/** Detached OpenPGP v4 signature like the one of yt-dlp. */
const keys = generateKeyPairSync("rsa", { modulusLength: 4096 });
const testKey = keys.publicKey.export({ type: "spki", format: "pem" }) as string;
function signatureOf(data: Buffer): Buffer {
  const hashed = Buffer.from([4, 0, 1, 10, 0, 0]);
  const signed = Buffer.concat([data, hashed, Buffer.from([4, 0xff, 0, 0, 0, hashed.length])]);
  const value = sign("sha512", signed, keys.privateKey);
  const bits = value.length * 8;
  const body = Buffer.concat([hashed, Buffer.from([0, 0, 0, 0, bits >> 8, bits & 0xff]), value]);
  return Buffer.concat([Buffer.from([0x89, body.length >> 8, body.length & 0xff]), body]);
}

describe("verifyDetachedSignature", () => {
  it("accepts a real yt-dlp release and nothing that was changed", () => {
    const sums = readFileSync(path.join(FIXTURES, "SHA2-256SUMS"));
    const signature = readFileSync(path.join(FIXTURES, "SHA2-256SUMS.sig"));
    expect(verifyDetachedSignature(sums, signature, YT_DLP_SIGNING_KEY)).toBe(true);
    expect(verifyDetachedSignature(Buffer.concat([sums, Buffer.from("x")]), signature, YT_DLP_SIGNING_KEY)).toBe(false);
    expect(verifyDetachedSignature(sums, signature, testKey)).toBe(false);
    for (const at of [1, 3, 5, 6, 40, signature.length - 1]) {
      const changed = Buffer.from(signature);
      changed.writeUInt8(changed.readUInt8(at) ^ 1, at);
      // Byte 40 is in the part nobody signs, but only as long as the lengths still fit.
      if (at !== 40) expect(verifyDetachedSignature(sums, changed, YT_DLP_SIGNING_KEY)).toBe(false);
    }
    expect(verifyDetachedSignature(sums, Buffer.alloc(0), YT_DLP_SIGNING_KEY)).toBe(false);
    expect(verifyDetachedSignature(sums, Buffer.concat([signature, signature]), YT_DLP_SIGNING_KEY)).toBe(false);
    // The locked version is the one of this release.
    const locked = TOOLS_LOCK.find((entry) => "yt-dlp" in entry.tools)!;
    expect(sums.toString()).toContain(`${locked.sha256}  yt-dlp.exe`);
  });
});

describe("ToolInstaller", () => {
  const archive = zip({ "x/ffmpeg.exe": "ffmpeg 1", "x/ffprobe.exe": "ffprobe 1" });
  const ytDlp = Buffer.from("yt-dlp 1");
  const REDIRECT = "https://release-assets.githubusercontent.com/file";
  const lock = (): LockedDownload[] => [
    {
      version: "9.1",
      url: "https://github.com/f/ffmpeg.zip",
      bytes: archive.length,
      sha256: sha256(archive),
      tools: { ffmpeg: "x/ffmpeg.exe", ffprobe: "x/ffprobe.exe" },
    },
    {
      version: "2026.12.12",
      url: "https://github.com/y/yt-dlp.exe",
      bytes: ytDlp.length,
      sha256: sha256(ytDlp),
      tools: { "yt-dlp": null },
    },
  ];
  const DOWNLOADS = "https://github.com/yt-dlp/yt-dlp/releases/download";

  function setup(options: Partial<ToolInstallerOptions> = {}) {
    const clock = { now: YT_DLP_CHECK_INTERVAL_MS * 10 };
    const files = new Map<string, Buffer | Response>([
      ["https://github.com/f/ffmpeg.zip", new Response(null, { status: 302, headers: { location: REDIRECT } })],
      [REDIRECT, archive],
      ["https://github.com/y/yt-dlp.exe", ytDlp],
    ]);
    const release = (version: string, content = `yt-dlp ${version}`) => {
      const sums = Buffer.from(`${"0".repeat(64)}  yt-dlp\n${sha256(Buffer.from(content))}  yt-dlp.exe\n`);
      files.set("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest", Buffer.from(`{"tag_name":"${version}"}`));
      files.set(`${DOWNLOADS}/${version}/SHA2-256SUMS`, sums);
      files.set(`${DOWNLOADS}/${version}/SHA2-256SUMS.sig`, signatureOf(sums));
      files.set(`${DOWNLOADS}/${version}/yt-dlp.exe`, Buffer.from(content));
    };
    release("2026.12.12");
    const urls: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const file = files.get(url);
      if (file instanceof Response) return file.clone();
      return file ? new Response(new Uint8Array(file)) : new Response(null, { status: 404 });
    });
    const onYtDlpUpdated = vi.fn();
    const make = () =>
      new ToolInstaller({
        dir,
        fetch,
        lock: lock(),
        signingKey: testKey,
        updateYtDlp: true,
        onYtDlpUpdated,
        now: () => clock.now,
        ...options,
      });
    const ensure = (installer = make()) => installer.ensure(new AbortController().signal);
    return { make, ensure, files, release, urls, clock, onYtDlpUpdated };
  }
  const installed = (tool: string) => readFileSync(path.join(dir, `${tool}.exe`), "utf8");
  const names = () => readdirSync(dir).sort();

  it("installs every tool once, also over a restart", async () => {
    const t = setup();
    const installer = t.make();
    expect(await t.ensure(installer)).toBe(true);
    expect([installed("ffmpeg"), installed("ffprobe"), installed("yt-dlp")]).toEqual([
      "ffmpeg 1",
      "ffprobe 1",
      "yt-dlp 1",
    ]);
    expect(names()).toEqual(["ffmpeg.exe", "ffprobe.exe", "state.json", "yt-dlp.exe"]);
    expect(installer.status()).toEqual({
      ffmpeg: { version: "9.1", error: null },
      ffprobe: { version: "9.1", error: null },
      "yt-dlp": { version: "2026.12.12", error: null },
    });
    t.urls.length = 0;
    expect(await t.ensure()).toBe(true);
    expect(t.urls).toEqual([]);
    // A damaged file is replaced.
    writeFileSync(path.join(dir, "ffprobe.exe"), "broken!!!!");
    await t.ensure();
    expect(installed("ffprobe")).toBe("ffprobe 1");
  });

  it("lists its downloads with their progress and lets a failed one be repeated", async () => {
    const downloads = new DownloadRegistry();
    const retry = vi.fn();
    const t = setup({ downloads, retry });
    t.files.set(REDIRECT, Buffer.alloc(archive.length));
    const installer = t.make();
    expect(await t.ensure(installer)).toBe(false);
    expect(downloads.get("tool:ffmpeg")).toMatchObject({
      kind: "tool",
      title: "ffmpeg, ffprobe",
      status: "failed",
      error: "the checksum of the download is wrong",
      retryable: true,
    });
    expect(downloads.get("tool:yt-dlp")).toMatchObject({
      status: "completed",
      progressPct: 100,
      bytesDownloaded: ytDlp.length,
      bytesTotal: ytDlp.length,
    });
    await downloads.retry("tool:ffmpeg", { source: "launcher" });
    expect(retry).toHaveBeenCalledOnce();
    t.files.set(REDIRECT, archive);
    await t.ensure(installer);
    expect(downloads.get("tool:ffmpeg")).toMatchObject({ status: "completed", bytesDownloaded: archive.length });
    // Asked for again, but already there: nothing stays waiting.
    downloads.set({ id: "tool:ffmpeg", kind: "tool", title: "ffmpeg, ffprobe" }, { status: "queued" });
    await t.ensure(installer);
    expect(downloads.get("tool:ffmpeg")).toBeUndefined();
  });

  it("loads one archive again on request and keeps the old files if that fails", async () => {
    const t = setup();
    const installer = t.make();
    await t.ensure(installer);
    t.urls.length = 0;
    expect(await installer.reinstall("ffmpeg", new AbortController().signal)).toBe(true);
    expect(t.urls).toEqual(["https://github.com/f/ffmpeg.zip", REDIRECT]);
    t.files.set(REDIRECT, Buffer.alloc(archive.length));
    expect(await installer.reinstall("ffprobe", new AbortController().signal)).toBe(false);
    expect([installed("ffmpeg"), installed("ffprobe")]).toEqual(["ffmpeg 1", "ffprobe 1"]);
  });

  it("does not install a wrong download, but the others", async () => {
    const t = setup();
    t.files.set(REDIRECT, Buffer.alloc(archive.length));
    const installer = t.make();
    expect(await t.ensure(installer)).toBe(false);
    expect(names()).toEqual(["state.json", "yt-dlp.exe"]);
    expect(installer.status().ffmpeg).toEqual({ version: null, error: "the checksum of the download is wrong" });
    t.files.set(REDIRECT, Buffer.concat([archive, archive]));
    await t.ensure(installer);
    expect(installer.status().ffmpeg?.error).toBe("the download is larger than expected");
    t.files.set(REDIRECT, archive);
    expect(await t.ensure(installer)).toBe(true);
    expect(installer.status().ffmpeg?.error).toBeNull();
  });

  it.each(["http://github.com/x", "https://evil.example/x", "https://github.com.evil.example/x"])(
    "does not follow a redirect to %s",
    async (location) => {
      const t = setup();
      t.files.set("https://github.com/f/ffmpeg.zip", new Response(null, { status: 302, headers: { location } }));
      await t.ensure();
      expect(existsSync(path.join(dir, "ffmpeg.exe"))).toBe(false);
      expect(t.urls).not.toContain(location);
    },
  );

  it("updates yt-dlp once a week and keeps the newer version", async () => {
    const t = setup();
    await t.ensure();
    t.release("2027.01.02");
    await t.ensure();
    expect(installed("yt-dlp")).toBe("yt-dlp 1");
    t.clock.now += YT_DLP_CHECK_INTERVAL_MS;
    await t.ensure();
    expect(installed("yt-dlp")).toBe("yt-dlp 2027.01.02");
    expect(t.onYtDlpUpdated).toHaveBeenCalledTimes(1);
    t.urls.length = 0;
    const again = t.make();
    await t.ensure(again);
    expect(t.urls).toEqual([]);
    expect(again.status()["yt-dlp"]?.version).toBe("2027.01.02");
    // Without updates only the locked version is allowed.
    await t.ensure(setup({ updateYtDlp: false }).make());
    expect(installed("yt-dlp")).toBe("yt-dlp 1");
  });

  it("refuses an update without a valid signature, a checksum or a sane version", async () => {
    const t = setup();
    await t.ensure();
    const attempt = async (prepare: () => void) => {
      t.clock.now += YT_DLP_CHECK_INTERVAL_MS;
      t.release("2027.01.02");
      prepare();
      const installer = t.make();
      // The installed tools still work.
      expect(await t.ensure(installer)).toBe(true);
      expect(installed("yt-dlp")).toBe("yt-dlp 1");
      return installer.status()["yt-dlp"]?.error;
    };
    const base = `${DOWNLOADS}/2027.01.02`;
    expect(
      await attempt(() => t.files.set(`${base}/SHA2-256SUMS`, Buffer.from(`${"1".repeat(64)}  yt-dlp.exe\n`))),
    ).toContain("signature");
    expect(await attempt(() => t.files.delete(`${base}/SHA2-256SUMS.sig`))).toBe("HTTP 404 from github.com");
    expect(await attempt(() => t.files.set(`${base}/yt-dlp.exe`, Buffer.from("other")))).toContain("checksum");
    expect(await attempt(() => t.release("../../evil"))).toBe("unexpected yt-dlp version");
    expect(t.onYtDlpUpdated).not.toHaveBeenCalled();
    expect(await attempt(() => t.release("2025.01.01"))).toBeNull();
  });

  it("stops when it is told to and cleans up leftovers", async () => {
    writeFileSync(path.join(dir, "ffmpeg.exe.0123abcd.old"), "x");
    const controller = new AbortController();
    controller.abort();
    const t = setup();
    expect(await t.make().ensure(controller.signal)).toBe(false);
    expect(names()).toEqual([]);
  });

  it("compares versions by number", () => {
    expect(compareVersions("2026.10.01", "2026.9.30")).toBeGreaterThan(0);
    expect(compareVersions("2026.10.01", "2026.10.01.1")).toBeLessThan(0);
    expect(compareVersions("9.1", "9.1")).toBe(0);
  });
});
