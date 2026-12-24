import { atomicWriteFile } from "../../core/atomic-write.js";

/**
 * Valve's KeyValues formats, as far as the local Steam library needs them: text VDF (`libraryfolders.vdf`,
 * `appmanifest_*.acf`, `loginusers.vdf`, `localconfig.vdf`) and binary VDF (`shortcuts.vdf`).
 *
 * The files contain login names, so error messages carry positions only, never content.
 */

export interface VdfObject {
  [key: string]: VdfValue;
}
export type VdfValue = string | VdfObject;

export class VdfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VdfError";
  }
}

const MAX_DEPTH = 32;

/** Without a prototype, so keys such as `__proto__` are plain keys. */
const emptyObject = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

// ---------------------------------------------------------------------------
// Lookup (Steam is not consistent about the case of its keys)
// ---------------------------------------------------------------------------

/** The key of `object` that equals `key` ignoring case. */
export function vdfKey(object: object, key: string): string | undefined {
  if (Object.hasOwn(object, key)) return key;
  const lower = key.toLowerCase();
  return Object.keys(object).find((k) => k.toLowerCase() === lower);
}

/** Value at a path of case-insensitive keys, `undefined` if any step is missing. */
export function vdfGet(object: VdfValue | undefined, ...path: string[]): VdfValue | undefined {
  let current = object;
  for (const step of path) {
    if (typeof current !== "object") return undefined;
    const key = vdfKey(current, step);
    current = key === undefined ? undefined : current[key];
  }
  return current;
}

export function vdfObject(object: VdfValue | undefined, ...path: string[]): VdfObject | undefined {
  const value = vdfGet(object, ...path);
  return typeof value === "object" ? value : undefined;
}

export function vdfString(object: VdfValue | undefined, ...path: string[]): string | undefined {
  const value = vdfGet(object, ...path);
  return typeof value === "string" ? value : undefined;
}

// ---------------------------------------------------------------------------
// Text VDF
// ---------------------------------------------------------------------------

type Token = { type: "string"; value: string } | { type: "open" | "close" | "end" };

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", "\\": "\\", '"': '"' };

function tokenizer(text: string): () => Token {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const skip = (): void => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i] as string)) i++;
      if (!text.startsWith("//", i)) return;
      while (i < text.length && text[i] !== "\n") i++;
    }
  };
  const next = (): Token => {
    skip();
    const c = text[i];
    if (c === undefined) return { type: "end" };
    if (c === "{" || c === "}") {
      i++;
      return { type: c === "{" ? "open" : "close" };
    }
    if (c === '"') {
      const start = i++;
      let value = "";
      for (;;) {
        const ch = text[i++];
        if (ch === undefined) throw new VdfError(`unterminated string at offset ${start}`);
        if (ch === '"') return { type: "string", value };
        if (ch !== "\\") {
          value += ch;
          continue;
        }
        const escaped = text[i++] ?? "";
        // Unknown escapes keep their backslash.
        value += ESCAPES[escaped] ?? `\\${escaped}`;
      }
    }
    const start = i;
    while (i < text.length && !/[\s{}"]/.test(text[i] as string)) i++;
    const value = text.slice(start, i);
    // Platform conditionals such as `[$WIN32]` carry no data.
    return value.startsWith("[") ? next() : { type: "string", value };
  };
  return next;
}

/** Parses a text VDF document. A repeated key keeps its last value. */
export function parseTextVdf(text: string): VdfObject {
  const next = tokenizer(text);
  const parseBlock = (depth: number): VdfObject => {
    if (depth > MAX_DEPTH) throw new VdfError("nesting is too deep");
    const object = emptyObject<VdfValue>();
    for (;;) {
      const key = next();
      if (key.type === "end") {
        if (depth > 0) throw new VdfError("unexpected end of file (missing '}')");
        return object;
      }
      if (key.type === "close") {
        if (depth === 0) throw new VdfError("unexpected '}'");
        return object;
      }
      if (key.type !== "string") throw new VdfError("expected a key");
      const value = next();
      if (value.type === "string") object[key.value] = value.value;
      else if (value.type === "open") object[key.value] = parseBlock(depth + 1);
      else throw new VdfError("key without a value");
    }
  };
  return parseBlock(0);
}

const quote = (value: string): string =>
  `"${value.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;

/** Writes text VDF in Steam's own layout (tabs, one pair per line). */
export function serializeTextVdf(object: VdfObject, indent = ""): string {
  return Object.entries(object)
    .map(([key, value]) =>
      typeof value === "string"
        ? `${indent}${quote(key)}\t\t${quote(value)}\n`
        : `${indent}${quote(key)}\n${indent}{\n${serializeTextVdf(value, `${indent}\t`)}${indent}}\n`,
    )
    .join("");
}

// ---------------------------------------------------------------------------
// loginusers.vdf
// ---------------------------------------------------------------------------

/**
 * `loginusers.vdf` with `MostRecent` set to `"1"` for `steamId64` and `"0"` for every other account; all other keys
 * and values are preserved. Throws {@link VdfError} if the account is not in the file.
 */
export function setMostRecentUser(text: string, steamId64: string): string {
  const document = parseTextVdf(text);
  const users = vdfObject(document, "users");
  if (!users || typeof users[steamId64] !== "object") throw new VdfError("account is not in loginusers.vdf");
  for (const [id, user] of Object.entries(users)) {
    if (typeof user === "object") user[vdfKey(user, "MostRecent") ?? "MostRecent"] = id === steamId64 ? "1" : "0";
  }
  const serialized = serializeTextVdf(document);
  // Keep the line endings of the file.
  return text.includes("\r\n") ? serialized.replace(/\n/g, "\r\n") : serialized;
}

/** {@link setMostRecentUser} applied to the file, replaced atomically. */
export async function writeMostRecentUser(
  file: string,
  steamId64: string,
  readFile: (file: string) => Promise<string>,
): Promise<void> {
  await atomicWriteFile(file, setMostRecentUser(await readFile(file), steamId64));
}

// ---------------------------------------------------------------------------
// Binary VDF (shortcuts.vdf)
// ---------------------------------------------------------------------------

export interface BinaryVdfObject {
  [key: string]: string | number | BinaryVdfObject;
}

const BINARY_OBJECT = 0x00;
const BINARY_STRING = 0x01;
const BINARY_UINT32 = 0x02;
const BINARY_END = 0x08;

export function parseBinaryVdf(buffer: Buffer): BinaryVdfObject {
  let offset = 0;
  const byte = (): number => {
    const value = buffer[offset++];
    if (value === undefined) throw new VdfError("unexpected end of binary data");
    return value;
  };
  const text = (): string => {
    const end = buffer.indexOf(0, offset);
    if (end < 0) throw new VdfError(`unterminated string at offset ${offset}`);
    const value = buffer.toString("utf8", offset, end);
    offset = end + 1;
    return value;
  };
  const parseBlock = (depth: number): BinaryVdfObject => {
    if (depth > MAX_DEPTH) throw new VdfError("nesting is too deep");
    const object = emptyObject<string | number | BinaryVdfObject>();
    for (;;) {
      const type = byte();
      if (type === BINARY_END) return object;
      const key = text();
      if (type === BINARY_OBJECT) object[key] = parseBlock(depth + 1);
      else if (type === BINARY_STRING) object[key] = text();
      else if (type === BINARY_UINT32) {
        if (offset + 4 > buffer.length) throw new VdfError("unexpected end of binary data");
        object[key] = buffer.readUInt32LE(offset);
        offset += 4;
      } else throw new VdfError(`unsupported type ${type} at offset ${offset}`);
    }
  };
  return parseBlock(0);
}

/** A non-Steam game. */
export interface SteamShortcut {
  /** Unsigned 32-bit id (Steam stores it as int32). */
  appid: number;
  appName: string;
  exe: string;
  startDir: string;
  launchOptions: string;
  /** Unix seconds, 0 = never. */
  lastPlayTime: number;
  tags: string[];
}

/** Entries of `shortcuts.vdf`; those without an id or a name cannot be shown or started and are left out. */
export function parseShortcuts(buffer: Buffer): SteamShortcut[] {
  const root = parseBinaryVdf(buffer);
  const entries = root[vdfKey(root, "shortcuts") ?? "shortcuts"];
  if (typeof entries !== "object") return [];
  const out: SteamShortcut[] = [];
  for (const entry of Object.values(entries)) {
    if (typeof entry !== "object") continue;
    const field = (name: string): string | number | BinaryVdfObject | undefined => {
      const key = vdfKey(entry, name);
      return key === undefined ? undefined : entry[key];
    };
    const str = (name: string): string => {
      const value = field(name);
      return typeof value === "string" ? value : "";
    };
    const num = (name: string): number => {
      const value = field(name);
      return typeof value === "number" ? value >>> 0 : 0;
    };
    const tags = field("tags");
    const shortcut: SteamShortcut = {
      appid: num("appid"),
      appName: str("AppName"),
      exe: str("Exe"),
      startDir: str("StartDir"),
      launchOptions: str("LaunchOptions"),
      lastPlayTime: num("LastPlayTime"),
      tags: typeof tags === "object" ? Object.values(tags).filter((t): t is string => typeof t === "string") : [],
    };
    if (shortcut.appid !== 0 && shortcut.appName !== "") out.push(shortcut);
  }
  return out;
}

/** 64-bit game id of a non-Steam shortcut for `steam://rungameid/<id>`; `appid` may be signed or unsigned. */
export function shortcutGameId(appid: number): string {
  return ((BigInt(appid >>> 0) << 32n) | 0x02000000n).toString();
}
