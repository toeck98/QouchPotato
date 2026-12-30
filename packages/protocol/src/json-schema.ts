import { z } from "zod";
import { capabilitiesResponseSchema } from "./capabilities.js";
import { catalogItemDetailSchema, catalogResponseSchema } from "./catalog.js";
import { PROTOCOL_VERSION } from "./constants.js";
import { diagnosticsResponseSchema } from "./diagnostics.js";
import { downloadsResponseSchema } from "./downloads.js";
import { settingsSchema } from "./settings.js";
import { daemonStateSchema, systemStateSchema } from "./state.js";
import { updateStatusSchema } from "./updates.js";
import { clientMessageSchema, serverMessageSchema } from "./ws.js";

/**
 * JSON Schema export of the public DTOs (for the Home Assistant integration and other non-TypeScript clients).
 * `scripts/gen-protocol-schema.mjs` writes them to `packages/protocol/schema/<name>.json`; a test fails if the
 * checked-in files drift from the live Zod schemas.
 */

interface SchemaEntry {
  schema: z.ZodType;
  title: string;
  /**
   * `output`: the exact document this version emits (objects closed with `additionalProperties: false`).
   * `input`: what a consumer should accept (open objects, so newer daemons/clients with extra fields validate).
   */
  io: "input" | "output";
}

export const JSON_SCHEMA_ENTRIES: Readonly<Record<string, SchemaEntry>> = Object.freeze({
  "daemon-state": { schema: daemonStateSchema, title: "QouchPotato daemon state (exact, this version)", io: "output" },
  "system-state": { schema: systemStateSchema, title: "QouchPotato state as accepted by clients", io: "input" },
  capabilities: { schema: capabilitiesResponseSchema, title: "GET /api/v1/capabilities", io: "input" },
  "catalog-item-detail": { schema: catalogItemDetailSchema, title: "GET /api/v1/catalog/item/:id", io: "input" },
  "catalog-response": { schema: catalogResponseSchema, title: "GET /api/v1/catalog/:section", io: "input" },
  settings: { schema: settingsSchema, title: "QouchPotato runtime settings", io: "output" },
  "diagnostics-response": { schema: diagnosticsResponseSchema, title: "GET /api/v1/diagnostics", io: "input" },
  "downloads-response": { schema: downloadsResponseSchema, title: "GET /api/v1/downloads", io: "input" },
  "update-status": { schema: updateStatusSchema, title: "Self-update status (state.updates)", io: "input" },
  "ws-client-message": { schema: clientMessageSchema, title: "WebSocket client → daemon message", io: "input" },
  "ws-server-message": { schema: serverMessageSchema, title: "WebSocket daemon → client message", io: "input" },
});

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** JSON Schema documents keyed by file base name (keys sorted recursively → deterministic output). */
export function buildJsonSchemas(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const name of Object.keys(JSON_SCHEMA_ENTRIES).sort()) {
    const entry = JSON_SCHEMA_ENTRIES[name] as SchemaEntry;
    const doc = z.toJSONSchema(entry.schema, { io: entry.io, unrepresentable: "any" }) as Record<string, unknown>;
    out[name] = sortKeys({
      ...doc,
      $id: `https://qouchpotato.local/schema/v${PROTOCOL_VERSION}/${name}.json`,
      title: entry.title,
    }) as Record<string, unknown>;
  }
  return out;
}

/** Canonical file content of a generated schema (2-space JSON + trailing newline, LF only). */
export function serializeJsonSchema(doc: unknown): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
