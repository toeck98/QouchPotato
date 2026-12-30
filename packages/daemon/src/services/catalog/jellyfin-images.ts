import type { MediaUrlSigner } from "../../security/media-signer.js";

/** Refs of the `"jf"` image proxy provider that the account manager signs itself (profile pictures). */

export const JELLYFIN_IMAGE_PROVIDER = "jf";
export const USER_IMAGE_REF = /^([A-Za-z0-9-]{1,64})~User~([A-Za-z0-9]{1,64})$/;
/** Avatar URLs live in the state document: aligned to days (valid 24–48 h) and re-signed by the account refresh. */
export const USER_IMAGE_URL_BUCKET_S = 24 * 3600;

/** Signed proxy URL of a user's picture, `undefined` if id or tag cannot form a valid ref. */
export function signedUserImageUrl(signer: MediaUrlSigner, userId: string, tag: string): string | undefined {
  const ref = `${userId}~User~${tag}`;
  if (!USER_IMAGE_REF.test(ref)) return undefined;
  const now = signer.nowSec();
  const ttl = (Math.floor(now / USER_IMAGE_URL_BUCKET_S) + 2) * USER_IMAGE_URL_BUCKET_S - now;
  return signer.buildSignedPath("img", JELLYFIN_IMAGE_PROVIDER, ref, ttl);
}
