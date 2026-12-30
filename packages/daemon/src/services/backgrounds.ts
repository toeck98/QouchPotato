import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { type BackgroundsResponse, backgroundImageNameSchema } from "@qouchpotato/protocol";
import type { MediaUrlSigner } from "../security/media-signer.js";
import { DEFAULT_IMAGE_MAX_BYTES, type ImageProxy } from "./image-proxy.js";

export const BACKGROUND_IMAGE_PROVIDER = "background";
export const MAX_BACKGROUND_IMAGES = 100;
const URL_TTL_S = 24 * 3600;

export interface BackgroundLibraryOptions {
  /** `<dataDir>/backgrounds` */
  dir: string;
  imageProxy: ImageProxy;
  signer: MediaUrlSigner;
}

/**
 * Pictures the user put into `<dataDir>/backgrounds` for the launcher. They are served through the signed image proxy
 * as local files: it reads nothing outside the folder and only real raster images.
 */
export class BackgroundLibrary {
  constructor(private readonly options: BackgroundLibraryOptions) {
    const { dir, imageProxy } = options;
    imageProxy.registerProvider(BACKGROUND_IMAGE_PROVIDER, {
      allowedLocalDirs: [dir],
      resolveLocalPath: (ref) => (backgroundImageNameSchema.safeParse(ref).success ? path.join(dir, ref) : null),
    });
  }

  async list(): Promise<Omit<BackgroundsResponse, "ok">> {
    const { dir, signer } = this.options;
    const entries = await nodeFs.readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const names = entries
      .filter((entry) => entry.isFile() && backgroundImageNameSchema.safeParse(entry.name).success)
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, "de"));
    const images: BackgroundsResponse["images"] = [];
    for (const name of names) {
      if (images.length >= MAX_BACKGROUND_IMAGES) break;
      // The proxy refuses larger files, so they are not offered.
      const size = await nodeFs.stat(path.join(dir, name)).then(
        (s) => s.size,
        () => null,
      );
      if (size === null || size > DEFAULT_IMAGE_MAX_BYTES) continue;
      images.push({ name, url: signer.buildSignedPath("img", BACKGROUND_IMAGE_PROVIDER, name, URL_TTL_S) });
    }
    return { directory: dir, images };
  }
}
