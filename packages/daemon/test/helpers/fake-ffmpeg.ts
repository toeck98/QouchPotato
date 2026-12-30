import { writeFileSync } from "node:fs";
import type { ToolRunner, ToolRunOptions } from "../../src/platform/tool-runner.js";

/** Stands in for ffmpeg: writes a BGRA file of the size the `scale` filter asks for. */
export class FakeFfmpeg implements ToolRunner {
  readonly runs: { args: readonly string[]; options: ToolRunOptions }[] = [];
  installed = true;
  code = 0;

  locate(): string | null {
    return this.installed ? "/tools/ffmpeg" : null;
  }

  async run(_tool: string, args: readonly string[], options: ToolRunOptions) {
    this.runs.push({ args, options });
    const [, width, height] = /scale=(\d+):(\d+)/.exec(args[args.indexOf("-vf") + 1] ?? "") ?? [];
    if (this.code === 0) writeFileSync(args.at(-1) as string, Buffer.alloc(Number(width) * Number(height) * 4));
    return { code: this.code, stdout: "", stderr: "" };
  }
}

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

/** `Trickplay` of a Jellyfin item: 720 pictures in sheets of 100. */
export const trickplayOf = (mediaSourceId: string) => ({
  [mediaSourceId]: {
    "320": { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 720, Interval: 10_000 },
  },
});
