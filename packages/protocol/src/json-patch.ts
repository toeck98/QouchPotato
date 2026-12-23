/**
 * Minimal RFC 6902 (JSON Patch) support for the WebSocket v2 `PATCH` messages: `add`, `remove` and `replace`
 * with RFC 6901 JSON Pointers. Pure functions without dependencies (no Zod, no DOM/Node APIs), so the module can
 * be used by the daemon, the browser UIs and tests alike.
 *
 * - {@link diffState} computes the operations that turn `prev` into `next`.
 * - {@link applyJsonPatch} applies operations immutably: the input is never mutated, unchanged sub-trees keep
 *   their identity (structural sharing), which keeps React selectors cheap.
 */

export type JsonPatchOp =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown };

export const JSON_PATCH_OPS = ["add", "remove", "replace"] as const;

export class JsonPatchError extends Error {
  constructor(
    message: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = "JsonPatchError";
  }
}

type JsonObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Escapes one reference token (RFC 6901 §3: `~` → `~0`, `/` → `~1`). */
export function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Builds a JSON Pointer from raw segments. `[]` is the whole document (`""`). */
export function toPointer(segments: readonly (string | number)[]): string {
  return segments.map((s) => `/${escapePointerSegment(String(s))}`).join("");
}

/** Splits a JSON Pointer into unescaped segments. Throws {@link JsonPatchError} for malformed pointers. */
export function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new JsonPatchError(`Invalid JSON pointer "${pointer}"`, pointer);
  return pointer
    .slice(1)
    .split("/")
    .map((s) => {
      if (/~(?![01])/.test(s)) throw new JsonPatchError(`Invalid escape in JSON pointer "${pointer}"`, pointer);
      return s.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

/** Deep copy of JSON data (plain objects and arrays). `undefined` object members are dropped like JSON does. */
function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => cloneJson(v)) as T;
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = cloneJson(v);
    return out as T;
  }
  return value;
}

/** JSON equality (key order independent, `undefined` members treated as absent). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

function diffInto(prev: unknown, next: unknown, path: string, ops: JsonPatchOp[]): void {
  if (Object.is(prev, next)) return;
  if (isPlainObject(prev) && isPlainObject(next)) {
    for (const key of Object.keys(prev)) {
      if (prev[key] !== undefined && (!Object.hasOwn(next, key) || next[key] === undefined)) {
        ops.push({ op: "remove", path: `${path}/${escapePointerSegment(key)}` });
      }
    }
    for (const key of Object.keys(next)) {
      const value = next[key];
      if (value === undefined) continue;
      const child = `${path}/${escapePointerSegment(key)}`;
      if (!Object.hasOwn(prev, key) || prev[key] === undefined) ops.push({ op: "add", path: child, value });
      else diffInto(prev[key], value, child, ops);
    }
    return;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    const arrayOps: JsonPatchOp[] = [];
    const common = Math.min(prev.length, next.length);
    for (let i = 0; i < common; i++) diffInto(prev[i], next[i], `${path}/${i}`, arrayOps);
    for (let i = common; i < next.length; i++) arrayOps.push({ op: "add", path: `${path}/${i}`, value: next[i] });
    // Remove from the end so the remaining indices stay valid while the ops are applied in order.
    for (let i = prev.length - 1; i >= common; i--) arrayOps.push({ op: "remove", path: `${path}/${i}` });
    // Shifted lists (an item inserted at the front, …) produce many element ops: send whichever encoding is
    // smaller on the wire (one `replace` of the whole array vs. the element operations).
    const replace: JsonPatchOp = { op: "replace", path, value: next };
    if (arrayOps.length > 1 && JSON.stringify(replace).length <= JSON.stringify(arrayOps).length) ops.push(replace);
    else ops.push(...arrayOps);
    return;
  }
  if (jsonEqual(prev, next)) return;
  ops.push({ op: "replace", path, value: next });
}

/**
 * RFC 6902 operations that turn `prev` into `next` (both JSON documents). Values in the returned operations
 * are copies, so later mutations of `next` cannot leak into an already computed patch.
 */
export function diffState(prev: unknown, next: unknown): JsonPatchOp[] {
  const ops: JsonPatchOp[] = [];
  diffInto(prev, next, "", ops);
  return ops.map((op) => (op.op === "remove" ? op : { ...op, value: cloneJson(op.value) }));
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function arrayIndex(token: string, length: number, allowEnd: boolean, path: string): number {
  if (allowEnd && token === "-") return length;
  if (!/^(0|[1-9][0-9]*)$/.test(token)) throw new JsonPatchError(`Invalid array index "${token}"`, path);
  const i = Number(token);
  if (i > length || (!allowEnd && i === length)) throw new JsonPatchError(`Array index ${i} out of bounds`, path);
  return i;
}

function applyAt(node: unknown, segs: readonly string[], idx: number, op: JsonPatchOp): unknown {
  const key = segs[idx] as string;
  const last = idx === segs.length - 1;
  if (Array.isArray(node)) {
    const copy = node.slice();
    if (last) {
      if (op.op === "add") {
        copy.splice(arrayIndex(key, copy.length, true, op.path), 0, cloneJson(op.value));
      } else {
        const i = arrayIndex(key, copy.length, false, op.path);
        if (op.op === "remove") copy.splice(i, 1);
        else copy[i] = cloneJson(op.value);
      }
      return copy;
    }
    const i = arrayIndex(key, copy.length, false, op.path);
    copy[i] = applyAt(copy[i], segs, idx + 1, op);
    return copy;
  }
  if (isPlainObject(node)) {
    if (FORBIDDEN_KEYS.has(key)) throw new JsonPatchError(`Forbidden key "${key}"`, op.path);
    const exists = Object.hasOwn(node, key);
    const copy: JsonObject = { ...node };
    if (last) {
      if (op.op === "add") {
        copy[key] = cloneJson(op.value);
      } else {
        if (!exists) throw new JsonPatchError(`Path "${op.path}" does not exist`, op.path);
        if (op.op === "remove") delete copy[key];
        else copy[key] = cloneJson(op.value);
      }
      return copy;
    }
    if (!exists) throw new JsonPatchError(`Path "${op.path}" does not exist`, op.path);
    copy[key] = applyAt(node[key], segs, idx + 1, op);
    return copy;
  }
  throw new JsonPatchError(`Path "${op.path}" traverses a non-container value`, op.path);
}

function checkOp(op: unknown): asserts op is JsonPatchOp {
  const o = op as { op?: unknown; path?: unknown } | null;
  if (typeof o !== "object" || o === null) throw new JsonPatchError("Patch operation must be an object");
  if (typeof o.path !== "string") throw new JsonPatchError("Patch operation needs a string path");
  if (o.op !== "add" && o.op !== "remove" && o.op !== "replace") {
    throw new JsonPatchError(`Unsupported patch operation "${String(o.op)}"`, o.path);
  }
  if (o.op !== "remove" && !Object.hasOwn(o, "value")) {
    throw new JsonPatchError(`"${o.op}" needs a value`, o.path);
  }
}

/**
 * Applies `ops` in order and returns the new document; `target` is never mutated. Throws
 * {@link JsonPatchError} (nothing is applied) if any operation is invalid for the document.
 */
export function applyJsonPatch<T>(target: T, ops: readonly JsonPatchOp[]): T {
  let doc: unknown = target;
  for (const op of ops) {
    checkOp(op);
    const segs = parsePointer(op.path);
    if (segs.length === 0) {
      if (op.op === "remove") throw new JsonPatchError("Cannot remove the document root", op.path);
      doc = cloneJson(op.value);
      continue;
    }
    doc = applyAt(doc, segs, 0, op);
  }
  return doc as T;
}
