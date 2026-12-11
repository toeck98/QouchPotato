// Test-Wrapper: übersetzt `--grep <pattern>` (wie in AGENT_PLAN.yaml verwendet)
// in vitests `-t <pattern>` und ignoriert ein von pnpm durchgereichtes `--`.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const vitestPkgPath = require.resolve("vitest/package.json");
const vitestPkg = JSON.parse(readFileSync(vitestPkgPath, "utf8"));
const vitestBin = typeof vitestPkg.bin === "string" ? vitestPkg.bin : vitestPkg.bin.vitest;
const vitestEntry = resolve(dirname(vitestPkgPath), vitestBin);

const args = [];
let grep;
const raw = process.argv.slice(2);
for (let i = 0; i < raw.length; i++) {
  const a = raw[i];
  if (a === "--") continue;
  if (a === "--grep" || a === "-g") {
    grep = raw[++i];
  } else if (a.startsWith("--grep=")) {
    grep = a.slice("--grep=".length);
  } else {
    args.push(a);
  }
}

const vitestArgs = ["run", "--passWithNoTests=false"];
if (grep !== undefined) {
  vitestArgs.push("-t", grep);
  // Bei Filter darf es Testdateien ohne Treffer geben, aber mind. ein Test muss laufen.
}
vitestArgs.push(...args);

const result = spawnSync(process.execPath, [vitestEntry, ...vitestArgs], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
