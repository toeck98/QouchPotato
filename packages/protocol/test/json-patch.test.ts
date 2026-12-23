import { describe, expect, it } from "vitest";
import {
  applyJsonPatch,
  diffState,
  escapePointerSegment,
  JsonPatchError,
  type JsonPatchOp,
  jsonEqual,
  parsePointer,
  toPointer,
} from "../src/index.js";

const roundTrip = (prev: unknown, next: unknown): JsonPatchOp[] => {
  const ops = diffState(prev, next);
  expect(applyJsonPatch(prev, ops)).toEqual(next);
  return ops;
};

const deepFreeze = <T>(v: T): T => {
  if (typeof v === "object" && v !== null) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
};

describe("JSON pointers (RFC 6901)", () => {
  it("escapes and parses ~ and / in reference tokens", () => {
    expect(escapePointerSegment("a/b~c")).toBe("a~1b~0c");
    expect(toPointer(["a/b", "~", 3])).toBe("/a~1b/~0/3");
    expect(parsePointer("/a~1b/~0/3")).toEqual(["a/b", "~", "3"]);
    expect(parsePointer("")).toEqual([]);
    expect(parsePointer("/")).toEqual([""]);
    expect(parsePointer("/~01")).toEqual(["~1"]);
  });

  it("rejects malformed pointers", () => {
    expect(() => parsePointer("a/b")).toThrow(JsonPatchError);
    expect(() => parsePointer("/a~2")).toThrow(JsonPatchError);
  });
});

describe("diffState", () => {
  it("returns no operations for equal documents", () => {
    const doc = { a: 1, b: { c: [1, 2, { d: null }] } };
    expect(diffState(doc, doc)).toEqual([]);
    expect(diffState(doc, JSON.parse(JSON.stringify(doc)))).toEqual([]);
  });

  it("emits replace for changed leaves, add for new and remove for deleted members (nested)", () => {
    const ops = roundTrip(
      { media: { state: "idle", title: null, extra: 1 }, vpn: { connected: false } },
      { media: { state: "playing", title: "Movie" }, vpn: { connected: false, country: "Germany" } },
    );
    expect(ops).toEqual([
      { op: "remove", path: "/media/extra" },
      { op: "replace", path: "/media/state", value: "playing" },
      { op: "replace", path: "/media/title", value: "Movie" },
      { op: "add", path: "/vpn/country", value: "Germany" },
    ]);
  });

  it("handles null ↔ object/array transitions as replace", () => {
    expect(roundTrip({ c: null }, { c: [1, 2, 3] })).toEqual([{ op: "replace", path: "/c", value: [1, 2, 3] }]);
    expect(roundTrip({ c: { x: 1 } }, { c: null })).toEqual([{ op: "replace", path: "/c", value: null }]);
    expect(roundTrip({ c: [1] }, { c: { 0: 1 } })).toEqual([{ op: "replace", path: "/c", value: { 0: 1 } }]);
  });

  const dev = (id: string, connected = false) => ({ id, name: `Device ${id}`, category: "gamepad", connected });

  it("diffs arrays element-wise, appends with add and truncates from the end", () => {
    const two = [dev("a"), dev("b")];
    expect(roundTrip({ e: two }, { e: [dev("a"), dev("b", true), dev("c")] })).toEqual([
      { op: "replace", path: "/e/1/connected", value: true },
      { op: "add", path: "/e/2", value: dev("c") },
    ]);
    expect(roundTrip({ e: [...two, dev("c"), dev("d")] }, { e: two })).toEqual([
      { op: "remove", path: "/e/3" },
      { op: "remove", path: "/e/2" },
    ]);
    expect(roundTrip({ e: ["x"] }, { e: ["x", "y"] })).toEqual([{ op: "add", path: "/e/1", value: "y" }]);
    expect(roundTrip({ e: ["x", "y"] }, { e: [] })).toEqual([{ op: "replace", path: "/e", value: [] }]);
  });

  it("replaces a whole array when element ops would be larger (shifted lists)", () => {
    const ops = roundTrip({ d: ["b", "c", "d"] }, { d: ["a", "b", "c", "d"] });
    expect(ops).toEqual([{ op: "replace", path: "/d", value: ["a", "b", "c", "d"] }]);
    const shifted = roundTrip({ d: [dev("b"), dev("c")] }, { d: [dev("a"), dev("b"), dev("c")] });
    expect(shifted).toEqual([{ op: "replace", path: "/d", value: [dev("a"), dev("b"), dev("c")] }]);
  });

  it("recurses into objects inside arrays", () => {
    const prev = {
      devices: [
        { id: "1", connected: false },
        { id: "2", connected: false },
      ],
    };
    const next = {
      devices: [
        { id: "1", connected: true },
        { id: "2", connected: false },
      ],
    };
    expect(roundTrip(prev, next)).toEqual([{ op: "replace", path: "/devices/0/connected", value: true }]);
  });

  it("escapes keys with / and ~ in paths", () => {
    expect(roundTrip({ "a/b": 1, "c~d": 1 }, { "a/b": 2, "c~d": 3 })).toEqual([
      { op: "replace", path: "/a~1b", value: 2 },
      { op: "replace", path: "/c~0d", value: 3 },
    ]);
  });

  it("treats undefined members as absent (JSON semantics)", () => {
    expect(diffState({ a: 1, b: undefined }, { a: 1 })).toEqual([]);
    expect(roundTrip({ a: 1 }, { a: 1, b: 2, c: undefined })).toEqual([{ op: "add", path: "/b", value: 2 }]);
  });

  it("replaces the root for different primitive/root types", () => {
    expect(diffState(1, 2)).toEqual([{ op: "replace", path: "", value: 2 }]);
    expect(applyJsonPatch({ a: 1 }, [{ op: "replace", path: "", value: [1] }])).toEqual([1]);
  });

  it("copies values so later mutations of `next` do not leak into the patch", () => {
    const next = { list: [{ x: 1 }] };
    const ops = diffState({}, next);
    next.list[0]!.x = 99;
    expect(ops).toEqual([{ op: "add", path: "/list", value: [{ x: 1 }] }]);
  });

  it("round-trips a realistic daemon state change sequence", () => {
    let doc: unknown = { media: { state: "idle", position_sec: 0 }, ambilight: { effects: [] as string[] } };
    const steps = [
      { media: { state: "playing", position_sec: 1 }, ambilight: { effects: ["Rainbow Swirl"] } },
      { media: { state: "playing", position_sec: 5 }, ambilight: { effects: ["Knight Rider", "Rainbow Swirl"] } },
      { media: { state: "idle", position_sec: 0 }, ambilight: { effects: [] } },
    ];
    for (const next of steps) {
      doc = applyJsonPatch(doc, diffState(doc, next));
      expect(doc).toEqual(next);
    }
  });
});

describe("applyJsonPatch", () => {
  it("never mutates the (frozen) input and shares unchanged sub-trees", () => {
    const doc = deepFreeze({ a: { x: 1 }, b: { y: [1, 2] } });
    const out = applyJsonPatch(doc, [{ op: "replace", path: "/b/y/1", value: 3 }]);
    expect(out).toEqual({ a: { x: 1 }, b: { y: [1, 3] } });
    expect(doc.b.y).toEqual([1, 2]);
    expect(out.a).toBe(doc.a);
    expect(out.b).not.toBe(doc.b);
  });

  it("supports array insert (index and -) and remove", () => {
    const doc = { l: [1, 2, 3] };
    expect(applyJsonPatch(doc, [{ op: "add", path: "/l/1", value: 9 }]).l).toEqual([1, 9, 2, 3]);
    expect(applyJsonPatch(doc, [{ op: "add", path: "/l/-", value: 4 }]).l).toEqual([1, 2, 3, 4]);
    expect(applyJsonPatch(doc, [{ op: "add", path: "/l/3", value: 4 }]).l).toEqual([1, 2, 3, 4]);
    expect(applyJsonPatch(doc, [{ op: "remove", path: "/l/0" }]).l).toEqual([2, 3]);
  });

  it("adds null values and replaces with null", () => {
    expect(applyJsonPatch({ a: 1 }, [{ op: "add", path: "/b", value: null }])).toEqual({ a: 1, b: null });
    expect(applyJsonPatch({ a: 1 }, [{ op: "replace", path: "/a", value: null }])).toEqual({ a: null });
  });

  it("rejects invalid operations without partially applying them", () => {
    const doc = { a: { b: 1 }, l: [1] };
    const bad: unknown[][] = [
      [{ op: "remove", path: "/missing" }],
      [{ op: "replace", path: "/missing", value: 1 }],
      [{ op: "add", path: "/missing/deep", value: 1 }],
      [{ op: "add", path: "/l/5", value: 1 }],
      [{ op: "remove", path: "/l/1" }],
      [{ op: "replace", path: "/l/01", value: 1 }],
      [{ op: "add", path: "/a/b/c", value: 1 }],
      [{ op: "move", path: "/a", from: "/l" }],
      [{ op: "add", path: "/x" }],
      [{ op: "remove", path: "" }],
      [{ op: "add", path: "/__proto__", value: { polluted: true } }],
      [{ op: "add", path: "/a/constructor", value: 1 }],
      [null],
      [{ op: "add", path: 5, value: 1 }],
    ];
    for (const ops of bad) {
      expect(() => applyJsonPatch(doc, ops as JsonPatchOp[]), JSON.stringify(ops)).toThrow(JsonPatchError);
    }
    expect(doc).toEqual({ a: { b: 1 }, l: [1] });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("jsonEqual", () => {
  it("compares JSON structurally", () => {
    expect(jsonEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(jsonEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: "1" })).toBe(false);
  });
});
