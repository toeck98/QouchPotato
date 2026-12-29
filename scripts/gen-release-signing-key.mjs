// One-time setup of the release signature (docs/user/updates.md): creates an ECDSA P-256 key pair, stores the public
// key in the source tree and the private key in a file OUTSIDE the repository.
//
//   node scripts/gen-release-signing-key.mjs [private-key-file] [--force]
//
// --force replaces a public key that is already stored (installed apps then need one manual update).
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const publicFile = path.join(repo, "native/src/Qp.Common/Security/release-signing-key.pub.pem");

const args = process.argv.slice(2);
const force = args.includes("--force");
const requested = path.resolve(
  args.find((a) => !a.startsWith("--")) ?? path.join(homedir(), "qouchpotato-release-signing.key.pem"),
);

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Resolve links of the target folder, so a link cannot lead back into the repository.
let privateFile;
try {
  privateFile = path.join(realpathSync(path.dirname(requested)), path.basename(requested));
} catch {
  fail(`The folder ${path.dirname(requested)} does not exist.`);
}
const fromRepo = path.relative(repo, privateFile);
if (!fromRepo.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRepo)) {
  fail("The private key must not be written into the repository.");
}
if (!force && readFileSync(publicFile, "utf8").includes("-----BEGIN PUBLIC KEY-----")) {
  fail(`A public key is already stored in ${publicFile}. Use --force to replace it.`);
}

const { publicKey, privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
try {
  writeFileSync(privateFile, privateKey, { flag: "wx", mode: 0o600 });
} catch (error) {
  fail(`Cannot create ${privateFile} (an existing file is never overwritten): ${error.message}`);
}
writeFileSync(publicFile, publicKey);

console.log(`Private key: ${privateFile}
  1. GitHub → Settings → Environments → release-signing → Environment secrets:
     RELEASE_SIGNING_KEY = the whole content of that file.
  2. Keep an offline copy (password manager), then delete the file.
Public key:  ${publicFile}
  3. Commit it through a pull request. Only releases built after that contain the key.`);
