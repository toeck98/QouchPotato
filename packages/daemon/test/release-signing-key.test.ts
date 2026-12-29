import { spawnSync } from "node:child_process";
import { createPublicKey, sign, verify } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** `scripts/gen-release-signing-key.mjs`, run against a throwaway copy of the repository layout. */
const SCRIPT = fileURLToPath(new URL("../../../scripts/gen-release-signing-key.mjs", import.meta.url));

let root: string;
let repo: string;
let publicFile: string;
let privateFile: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "qp-signing-"));
  repo = path.join(root, "repo");
  publicFile = path.join(repo, "native", "src", "Qp.Common", "Security", "release-signing-key.pub.pem");
  privateFile = path.join(root, "release.key.pem");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.dirname(publicFile), { recursive: true });
  copyFileSync(SCRIPT, path.join(repo, "scripts", "gen.mjs"));
  writeFileSync(publicFile, "PLACEHOLDER\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(repo, "scripts", "gen.mjs"), ...args], { encoding: "utf8" });

describe("release signing key setup", () => {
  it("writes a matching P-256 pair: public key into the sources, private key outside", () => {
    const r = run(privateFile);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("PRIVATE KEY");
    const publicPem = readFileSync(publicFile, "utf8");
    expect(publicPem).toContain("-----BEGIN PUBLIC KEY-----");
    expect(publicPem).not.toContain("PRIVATE");
    expect(createPublicKey(publicPem).asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    const data = Buffer.from("SHA256SUMS");
    expect(verify("sha256", data, publicPem, sign("sha256", data, readFileSync(privateFile, "utf8")))).toBe(true);
  });

  it("refuses a target inside the repository, an existing file and a silent key replacement", () => {
    const inside = path.join(repo, "release.key.pem");
    expect(run(inside).status).toBe(1);
    expect(existsSync(inside)).toBe(false);

    writeFileSync(privateFile, "keep me");
    expect(run(privateFile).status).toBe(1);
    expect(readFileSync(privateFile, "utf8")).toBe("keep me");
    expect(readFileSync(publicFile, "utf8")).toBe("PLACEHOLDER\n");

    expect(run(path.join(root, "first.pem")).status).toBe(0);
    const stored = readFileSync(publicFile, "utf8");
    expect(run(path.join(root, "second.pem")).status).toBe(1);
    expect(readFileSync(publicFile, "utf8")).toBe(stored);
    expect(run(path.join(root, "second.pem"), "--force").status).toBe(0);
    expect(readFileSync(publicFile, "utf8")).not.toBe(stored);
  });
});
