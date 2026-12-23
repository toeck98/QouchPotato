import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolveSecret, type SecretStore } from "../core/secret-store.js";

/**
 * Signed media URLs (PR 10). Browsers load `<img>` / `<video>` without an `Authorization` header, so media routes
 * (`/img/v1/...`, later `/video/v1/...`) are authorised by a short-lived HMAC signature in the query string
 * instead of the API token:
 *
 *   sig = base64url(HMAC-SHA256(key, `${scope}\n${ref}\n${exp}`))      exp = unix seconds
 *
 * The scope is part of the MAC, so an `img` signature never validates for `video` (and vice versa). The key is
 * `media.url_signing_key` from the SecretStore (generated on first start by `bootstrapDaemon()`); it is never
 * logged or sent to a client.
 */

export const MEDIA_SCOPES = ["img", "video"] as const;
export type MediaScope = (typeof MEDIA_SCOPES)[number];

/** Default lifetime of a signed URL (1 h). */
export const DEFAULT_MEDIA_URL_TTL_S = 3600;
/** Longest lifetime a caller may request (7 days). */
export const MAX_MEDIA_URL_TTL_S = 7 * 24 * 3600;
/** 256-bit keys are generated; shorter configured keys (env) must still have at least 16 bytes. */
export const MEDIA_SIGNING_KEY_BYTES = 32;
export const MIN_MEDIA_SIGNING_KEY_LENGTH = 16;
/** Longest accepted `ref` (the provider-specific media id). */
export const MAX_MEDIA_REF_LENGTH = 1024;

const PATH_PREFIX: Readonly<Record<MediaScope, string>> = Object.freeze({ img: "/img/v1", video: "/video/v1" });
const SIG_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes base64url, unpadded
const EXP_PATTERN = /^\d{1,12}$/;

/** Fresh random signing key (256 bit, base64url). */
export function generateMediaSigningKey(): string {
  return randomBytes(MEDIA_SIGNING_KEY_BYTES).toString("base64url");
}

export interface SignedMedia {
  /** Expiry (unix seconds). */
  exp: number;
  /** base64url HMAC-SHA256. */
  sig: string;
}

export interface MediaUrlSignerOptions {
  /** Default TTL of {@link MediaUrlSigner.sign} (seconds, default 1 h). */
  defaultTtlSec?: number;
  now?: () => number;
}

export class MediaUrlSigner {
  private readonly key: Buffer;
  private readonly defaultTtlSec: number;
  private readonly now: () => number;

  constructor(key: string | Uint8Array, options: MediaUrlSignerOptions = {}) {
    const buf = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
    if (buf.length < MIN_MEDIA_SIGNING_KEY_LENGTH) {
      throw new RangeError(`media URL signing key must have at least ${MIN_MEDIA_SIGNING_KEY_LENGTH} bytes`);
    }
    this.key = buf;
    this.defaultTtlSec = options.defaultTtlSec ?? DEFAULT_MEDIA_URL_TTL_S;
    this.now = options.now ?? (() => Date.now());
  }

  /** Current time in unix seconds. */
  nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private mac(scope: MediaScope, ref: string, exp: number): Buffer {
    return createHmac("sha256", this.key).update(`${scope}\n${ref}\n${exp}`, "utf8").digest();
  }

  /** Signature for `ref` in `scope`, valid for `ttlSec` (clamped to 1 s … 7 days). */
  sign(scope: MediaScope, ref: string, ttlSec: number = this.defaultTtlSec): SignedMedia {
    if (!(MEDIA_SCOPES as readonly string[]).includes(scope)) throw new TypeError("unknown media scope");
    if (typeof ref !== "string" || ref === "" || ref.length > MAX_MEDIA_REF_LENGTH) {
      throw new TypeError(`media ref must be a non-empty string of at most ${MAX_MEDIA_REF_LENGTH} characters`);
    }
    const ttl = Math.min(MAX_MEDIA_URL_TTL_S, Math.max(1, Math.floor(Number.isFinite(ttlSec) ? ttlSec : 0)));
    const exp = this.nowSec() + ttl;
    return { exp, sig: this.mac(scope, ref, exp).toString("base64url") };
  }

  /**
   * True only for an unexpired, untampered signature of exactly this scope + ref. Rejects empty refs/sigs,
   * non-integer / negative / NaN expiries and malformed signatures; the MAC comparison is constant time.
   */
  verify(scope: MediaScope, ref: string, exp: number | string | undefined, sig: string | undefined): boolean {
    if (!(MEDIA_SCOPES as readonly string[]).includes(scope)) return false;
    if (typeof ref !== "string" || ref === "" || ref.length > MAX_MEDIA_REF_LENGTH) return false;
    if (typeof sig !== "string" || !SIG_PATTERN.test(sig)) return false;
    let expNum: number;
    if (typeof exp === "number") {
      expNum = exp;
    } else if (typeof exp === "string" && EXP_PATTERN.test(exp)) {
      expNum = Number(exp);
    } else {
      return false;
    }
    if (!Number.isSafeInteger(expNum) || expNum < 0) return false;
    if (expNum <= this.nowSec()) return false;
    const expected = this.mac(scope, ref, expNum);
    const provided = Buffer.from(sig, "base64url");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  /** Seconds until `exp` (0 if expired or invalid). */
  remainingSec(exp: number | string): number {
    const n = Number(exp);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n) - this.nowSec()) : 0;
  }

  /**
   * Signed relative URL, e.g. `/img/v1/steam/123?exp=…&sig=…`. The signed ref is `${provider}:${ref}`, exactly
   * what the media route verifies.
   */
  buildSignedPath(scope: MediaScope, provider: string, ref: string, ttlSec?: number): string {
    const { exp, sig } = this.sign(scope, `${provider}:${ref}`, ttlSec);
    return `${PATH_PREFIX[scope]}/${encodeURIComponent(provider)}/${encodeURIComponent(ref)}?exp=${exp}&sig=${sig}`;
  }
}

export type MediaSigningKeySource = "env" | "store" | "generated" | "ephemeral";

export interface MediaSigningKeyResult {
  key: string;
  /** `ephemeral`: could not be persisted – signed URLs stop working after a restart. */
  source: MediaSigningKeySource;
}

/**
 * `media.url_signing_key`: env `QOUCHPOTATO_MEDIA_URL_SIGNING_KEY` > SecretStore > newly generated 256-bit key
 * (stored in the SecretStore). Keys shorter than 16 bytes are ignored. Warnings never contain the key.
 */
export async function loadOrCreateMediaSigningKey(
  store: SecretStore,
  options: { env?: NodeJS.ProcessEnv; warn?: (message: string) => void } = {},
): Promise<MediaSigningKeyResult> {
  const warn = options.warn ?? (() => {});
  const resolved = await resolveSecret("media.url_signing_key", {
    ...(options.env ? { env: options.env } : {}),
    store,
    warn,
  });
  if (resolved.value !== null) {
    if (Buffer.byteLength(resolved.value, "utf8") >= MIN_MEDIA_SIGNING_KEY_LENGTH) {
      return { key: resolved.value, source: resolved.source === "env" ? "env" : "store" };
    }
    warn(`[media] media.url_signing_key is shorter than ${MIN_MEDIA_SIGNING_KEY_LENGTH} bytes and was ignored`);
    if (resolved.source === "env") {
      // A bad env override must not silently replace the stored key.
      return { key: generateMediaSigningKey(), source: "ephemeral" };
    }
  }
  const key = generateMediaSigningKey();
  try {
    await store.set("media.url_signing_key", key);
    return { key, source: "generated" };
  } catch (e) {
    warn(`[media] storing media.url_signing_key in the ${store.backend} store failed: ${(e as Error).message}`);
    return { key, source: "ephemeral" };
  }
}

/** Standalone helper: see {@link MediaUrlSigner.buildSignedPath}. */
export function buildSignedPath(
  signer: MediaUrlSigner,
  scope: MediaScope,
  provider: string,
  ref: string,
  ttlSec?: number,
): string {
  return signer.buildSignedPath(scope, provider, ref, ttlSec);
}
