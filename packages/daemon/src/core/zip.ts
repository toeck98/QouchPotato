import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";

/** Extracts one file of a ZIP archive (stored or deflated, no ZIP64). For archives with a verified checksum. */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
const MAX_DIRECTORY = 16 * 1024 * 1024;

export async function extractZipEntry(archive: string, entry: string, target: string, maxBytes: number): Promise<void> {
  const handle = await fs.open(archive, "r");
  let start: number;
  let found: { method: number; compressed: number; size: number };
  try {
    const read = async (position: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error("the ZIP archive is truncated");
      return buffer;
    };
    const { size: fileSize } = await handle.stat();
    const tailSize = Math.min(fileSize, EOCD_SIZE + MAX_COMMENT);
    const tail = await read(fileSize - tailSize, tailSize);
    let eocd = tail.length - EOCD_SIZE;
    while (eocd >= 0 && tail.readUInt32LE(eocd) !== EOCD_SIGNATURE) eocd -= 1;
    if (eocd < 0) throw new Error("not a ZIP archive");
    const directorySize = tail.readUInt32LE(eocd + 12);
    if (directorySize > MAX_DIRECTORY) throw new Error("the ZIP directory is too large");
    const directory = await read(tail.readUInt32LE(eocd + 16), directorySize);

    let header: (typeof found & { offset: number }) | null = null;
    for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === CENTRAL_SIGNATURE; ) {
      const nameEnd = at + 46 + directory.readUInt16LE(at + 28);
      if (directory.toString("utf8", at + 46, nameEnd) === entry) {
        header = {
          method: directory.readUInt16LE(at + 10),
          compressed: directory.readUInt32LE(at + 20),
          size: directory.readUInt32LE(at + 24),
          offset: directory.readUInt32LE(at + 42),
        };
        break;
      }
      at = nameEnd + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    }
    if (!header) throw new Error(`${entry} is not in the ZIP archive`);
    if (header.method !== 0 && header.method !== 8) throw new Error("unknown ZIP compression");
    if (header.size > maxBytes || header.compressed === 0) throw new Error("unexpected size of a ZIP entry");
    const local = await read(header.offset, 30);
    if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error("the ZIP archive is damaged");
    start = header.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    found = header;
  } finally {
    await handle.close();
  }

  let written = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      written += chunk.length;
      done(written > found.size ? new Error("unexpected size of a ZIP entry") : null, chunk);
    },
  });
  const source = createReadStream(archive, { start, end: start + found.compressed - 1 });
  const out = createWriteStream(target, { flags: "wx", mode: 0o755 });
  if (found.method === 8) await pipeline(source, createInflateRaw(), count, out);
  else await pipeline(source, count, out);
  if (written !== found.size) throw new Error("unexpected size of a ZIP entry");
}
