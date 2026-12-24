import { verify } from "node:crypto";

/**
 * Checks a detached binary OpenPGP signature (RFC 9580, version 4, RSA with SHA-256 or SHA-512) against a pinned
 * key. Anything else is refused.
 */

const HASHES: Readonly<Record<number, string>> = { 8: "sha256", 10: "sha512" };

export function verifyDetachedSignature(data: Uint8Array, signature: Uint8Array, publicKeyPem: string): boolean {
  try {
    const packet = signaturePacket(Buffer.from(signature));
    const [version, type, algorithm, hashId = 0] = packet;
    const hash = HASHES[hashId];
    if (version !== 4 || type !== 0 || algorithm !== 1 || !hash) return false;
    const hashedEnd = 6 + packet.readUInt16BE(4);
    const unhashedEnd = hashedEnd + 2 + packet.readUInt16BE(hashedEnd);
    // Behind the unhashed part: two check bytes, then the length in bits and the number itself.
    const bits = packet.readUInt16BE(unhashedEnd + 2);
    const value = packet.subarray(unhashedEnd + 4);
    if (value.length !== Math.ceil(bits / 8)) return false;
    const trailer = Buffer.alloc(6);
    trailer.writeUInt16BE(0x04ff, 0);
    trailer.writeUInt32BE(hashedEnd, 2);
    const signed = Buffer.concat([data, packet.subarray(0, hashedEnd), trailer]);
    // Leading zeros are not stored.
    const padded = Buffer.concat([Buffer.alloc(Math.max(512 - value.length, 0)), value]);
    return verify(hash, signed, publicKeyPem, padded);
  } catch {
    return false;
  }
}

/** Body of the only packet; throws if there is anything else. */
function signaturePacket(bytes: Buffer): Buffer {
  const tag = bytes.readUInt8(0);
  let start: number;
  let length: number;
  if ((tag & 0xc0) === 0xc0) {
    if ((tag & 0x3f) !== 2) throw new Error("not a signature");
    const first = bytes.readUInt8(1);
    if (first < 192) [start, length] = [2, first];
    else if (first < 224) [start, length] = [3, ((first - 192) << 8) + bytes.readUInt8(2) + 192];
    else throw new Error("unsupported length");
  } else {
    if ((tag & 0xc0) !== 0x80 || ((tag >> 2) & 0x0f) !== 2) throw new Error("not a signature");
    const size = [1, 2, 4][tag & 3];
    if (size === undefined) throw new Error("unsupported length");
    [start, length] = [1 + size, bytes.readUIntBE(1, size)];
  }
  if (bytes.length !== start + length) throw new Error("unexpected data");
  return bytes.subarray(start);
}
