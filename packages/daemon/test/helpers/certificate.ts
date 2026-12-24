import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import net from "node:net";

/** Certificates made on the fly: no key material in the repository, no `openssl` on the test machine. */

const der = (tag: number, ...content: Buffer[]): Buffer => {
  const body = Buffer.concat(content);
  const size = body.length;
  const length = size < 0x80 ? [size] : size < 0x100 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...content: Buffer[]): Buffer => der(0x30, ...content);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, "hex"));
const name = (cn: string): Buffer => seq(der(0x31, seq(oid("550403"), der(0x0c, Buffer.from(cn)))));
const time = (date: Date): Buffer =>
  der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`, "latin1"));

const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${body.toString("base64").replace(/.{64}(?=.)/g, "$&\n")}\n-----END ${label}-----\n`;

export interface TestCertificateOptions {
  names?: readonly string[];
  notBefore?: Date;
  notAfter?: Date;
  /** Default: self-signed. */
  issuer?: string;
}

export function testCertificate(options: TestCertificateOptions = {}): { cert: string; key: string } {
  // OpenSSL finds an issuer by name: two certificates of the same name could not be trusted side by side.
  const subject = `QouchPotato test ${randomBytes(4).toString("hex")}`;
  const {
    names = ["localhost"],
    notBefore = new Date(Date.now() - 86_400_000),
    notAfter = new Date(Date.now() + 90 * 86_400_000),
    issuer = subject,
  } = options;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256 = seq(oid("2a8648ce3d040302"));
  const altNames = names.map((n) =>
    net.isIPv4(n) ? der(0x87, Buffer.from(n.split(".").map(Number))) : der(0x82, Buffer.from(n, "latin1")),
  );
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(8)])),
    ecdsaSha256,
    name(issuer),
    seq(time(notBefore), time(notAfter)),
    name(subject),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(seq(oid("551d11"), der(0x04, seq(...altNames))))),
  );
  const signature = der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey));
  return {
    cert: pem("CERTIFICATE", seq(tbs, ecdsaSha256, signature)),
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}
