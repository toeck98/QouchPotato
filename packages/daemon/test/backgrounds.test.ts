import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaUrlSigner } from "../src/security/media-signer.js";
import { BackgroundLibrary } from "../src/services/backgrounds.js";
import { ImageProxy } from "../src/services/image-proxy.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

let root: string;
let dir: string;
let proxy: ImageProxy;
let library: BackgroundLibrary;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "qp-backgrounds-"));
  dir = path.join(root, "backgrounds");
  proxy = new ImageProxy({ cacheDir: null });
  library = new BackgroundLibrary({ dir, imageProxy: proxy, signer: new MediaUrlSigner("k".repeat(32)) });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function makeDir() {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir);
}

describe("BackgroundLibrary", () => {
  it("is empty without the folder", async () => {
    expect(await library.list()).toEqual({ directory: dir, images: [] });
  });

  it("lists pictures with signed URLs and serves them", async () => {
    await makeDir();
    writeFileSync(path.join(dir, "Berge am See.JPG"), JPEG);
    writeFileSync(path.join(dir, "notizen.txt"), "x");
    writeFileSync(path.join(dir, ".versteckt.png"), JPEG);
    const { images } = await library.list();
    expect(images.map((i) => i.name)).toEqual(["Berge am See.JPG"]);
    expect(images[0]?.url).toMatch(/^\/img\/v1\/background\/Berge%20am%20See\.JPG\?exp=\d+&sig=/);
    expect((await proxy.get("background", "Berge am See.JPG")).contentType).toBe("image/jpeg");
  });

  it("reads nothing outside the folder and nothing that is not a picture", async () => {
    await makeDir();
    writeFileSync(path.join(root, "secret.jpg"), JPEG);
    writeFileSync(path.join(dir, "fake.jpg"), "<svg/>");
    const notFound = { code: "not_found" };
    await expect(proxy.get("background", "../secret.jpg")).rejects.toMatchObject(notFound);
    await expect(proxy.get("background", "http://169.254.169.254/a.jpg")).rejects.toMatchObject(notFound);
    await expect(proxy.get("background", "fake.jpg")).rejects.toMatchObject({ code: "unsupported_type" });
    if (process.platform !== "win32") {
      symlinkSync(path.join(root, "secret.jpg"), path.join(dir, "link.jpg"));
      await expect(proxy.get("background", "link.jpg")).rejects.toMatchObject(notFound);
      expect((await library.list()).images.map((i) => i.name)).toEqual(["fake.jpg"]);
    }
  });
});
