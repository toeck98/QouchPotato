#!/usr/bin/env node
// Regenerates packages/protocol/schema/*.json from the live Zod schemas of @qouchpotato/protocol.
// Requires a built protocol package: `pnpm --filter @qouchpotato/protocol build` (dist/ is imported).
//
//   node scripts/gen-protocol-schema.mjs           write the files
//   node scripts/gen-protocol-schema.mjs --check   exit 1 if a checked-in file is missing, stale or extra
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const protocolDir = path.join(root, "packages", "protocol");
const entry = path.join(protocolDir, "dist", "index.js");
const outDir = path.join(protocolDir, "schema");
const check = process.argv.includes("--check");

if (!existsSync(entry)) {
  console.error(`Missing ${path.relative(root, entry)}: run "pnpm --filter @qouchpotato/protocol build" first.`);
  process.exit(1);
}

const { buildJsonSchemas, serializeJsonSchema } = await import(pathToFileURL(entry).href);
const docs = buildJsonSchemas();
const wanted = new Map(Object.entries(docs).map(([name, doc]) => [`${name}.json`, serializeJsonSchema(doc)]));

mkdirSync(outDir, { recursive: true });
const existing = readdirSync(outDir).filter((f) => f.endsWith(".json"));
const problems = [];

for (const [file, content] of wanted) {
  const target = path.join(outDir, file);
  const current = existsSync(target) ? readFileSync(target, "utf8").replace(/\r\n/g, "\n") : null;
  if (current === content) continue;
  if (check) problems.push(`${current === null ? "missing" : "stale"}: schema/${file}`);
  else writeFileSync(target, content);
}
for (const file of existing) {
  if (wanted.has(file)) continue;
  if (check) problems.push(`unexpected: schema/${file}`);
  else unlinkSync(path.join(outDir, file));
}

if (check && problems.length > 0) {
  console.error(
    `Protocol JSON Schemas are out of date (run node scripts/gen-protocol-schema.mjs):\n  ${problems.join("\n  ")}`,
  );
  process.exit(1);
}
console.log(`${check ? "Checked" : "Wrote"} ${wanted.size} JSON Schema files in ${path.relative(root, outDir)}`);
