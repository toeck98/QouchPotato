import { createReadStream } from "node:fs";
import type { FastifyReply, FastifyRequest } from "fastify";

/** Byte ranges of a file (RFC 9110): browsers need them to seek in a video. */

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

/**
 * `null`: send the whole file (no header, another unit, several ranges, or nonsense, which the RFC tells to ignore).
 * `"unsatisfiable"`: 416.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/i.exec(header?.trim() ?? "");
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "") {
    if (last === "") return null;
    const length = Number(last);
    return length === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(size - length, 0), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (last !== "" && Number(last) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}

export interface ServedFile {
  path: string;
  bytes: number;
  contentType: string;
  /** Strong entity tag including the quotes; the content behind a URL never changes. */
  etag: string;
}

const CHUNK_BYTES = 256 * 1024;

/** Answers GET and HEAD. The caller has checked that the client may have the file. */
export function sendFile(req: FastifyRequest, reply: FastifyReply, file: ServedFile, maxAgeS: number): FastifyReply {
  const { bytes, etag } = file;
  reply
    .header("Accept-Ranges", "bytes")
    .header("ETag", etag)
    .header("Cache-Control", `private, max-age=${maxAgeS}, immutable`)
    .header("X-Content-Type-Options", "nosniff")
    .header("Cross-Origin-Resource-Policy", "same-origin");
  const known = req.headers["if-none-match"]?.split(",").map((tag) => tag.trim());
  if (known?.some((tag) => tag === etag || tag === "*")) return reply.code(304).send();

  // `If-Range` with another tag: the client has a part of a different file and needs all of this one.
  const condition = req.headers["if-range"];
  const range = condition === undefined || condition === etag ? parseRange(req.headers.range, bytes) : null;
  if (range === "unsatisfiable") {
    return reply.code(416).header("Content-Range", `bytes */${bytes}`).header("Cache-Control", "no-store").send();
  }
  const { start, end } = range ?? { start: 0, end: bytes - 1 };
  reply.header("Content-Type", file.contentType).header("Content-Length", end - start + 1);
  if (range) reply.code(206).header("Content-Range", `bytes ${start}-${end}/${bytes}`);
  if (req.method === "HEAD") return reply.send();
  // Fastify destroys the stream when the client goes away; browsers do that at every jump.
  return reply.send(createReadStream(file.path, { start, end, highWaterMark: CHUNK_BYTES }));
}
