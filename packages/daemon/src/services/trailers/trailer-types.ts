import { createHash } from "node:crypto";
import type { TrailerCodec } from "@qouchpotato/protocol";
import type { TrailersConfig } from "../../config/schema.js";

/** Where the file of a trailer comes from. Each one has its own queue: a throttled YouTube does not hold up Steam. */
export const TRAILER_LANES = ["jellyfin", "steam", "youtube"] as const;
export type TrailerLaneId = (typeof TRAILER_LANES)[number];

export type TrailerCandidate =
  | { lane: "youtube"; ref: string }
  | { lane: "steam"; ref: string; url: string }
  /** `open` returns the request for the original file or for one converted by the server. */
  | { lane: "jellyfin"; ref: string; open: (converted: boolean) => Promise<TrailerDownload> };

export interface TrailerDownload {
  url: string;
  /** Contains the access token: never part of a command line or a message. */
  headers: Record<string, string>;
}

export type { TrailerCodec };

export type TrailerErrorCode =
  /** The video does not exist (any more), is private or needs a login. */
  | "GONE"
  | "AGE_GATE"
  | "GEO"
  /** No usable format, wrong length, HDR, too large. */
  | "UNSUITABLE"
  | "BOT_CHECK"
  | "RATE_LIMIT"
  /** yt-dlp is out of date or has no JavaScript runtime. */
  | "TOOL_OUTDATED"
  | "TOOL_MISSING"
  | "NETWORK"
  /** Only a software encoder could convert it, and now is not the time for that. */
  | "ENCODE_LATER"
  | "ABORTED"
  | "FAILED";

export class TrailerError extends Error {
  constructor(
    readonly code: TrailerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TrailerError";
  }
}

const PREFIX: Readonly<Record<TrailerLaneId, string>> = { youtube: "yt", steam: "st", jellyfin: "jf" };
/** Shape of every key; it is also the file name. */
export const TRAILER_KEY = /^(yt|st|jf)-([A-Za-z0-9_-]{1,64})-([a-f0-9]{8})$/;

/** Changes with every setting that leads to a different file. */
export function trailerVariant(config: TrailersConfig, codecs: readonly TrailerCodec[], maxHeight: number): string {
  const parts = ["v1", maxHeight, codecs.join("+"), config.loudness.target_lufs, config.loudness.true_peak_db];
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 8);
}

export function trailerKey(candidate: Pick<TrailerCandidate, "lane" | "ref">, variant: string): string {
  const key = `${PREFIX[candidate.lane]}-${candidate.ref}-${variant}`;
  if (!TRAILER_KEY.test(key)) throw new TrailerError("FAILED", "invalid trailer reference");
  return key;
}

export function laneOfKey(key: string): TrailerLaneId | null {
  const prefix = TRAILER_KEY.exec(key)?.[1];
  return TRAILER_LANES.find((lane) => PREFIX[lane] === prefix) ?? null;
}
