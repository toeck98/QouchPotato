// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InputGate } from "../src/index.js";

describe("InputGate", () => {
  let now = 0;
  let stop: () => void;
  let gate: InputGate;
  const onReveal = vi.fn();
  const onActivity = vi.fn();
  const seen: string[] = [];
  const TYPES = ["keydown", "keyup", "pointerdown", "pointerup", "click"];
  const record = (e: Event) => void seen.push(e instanceof KeyboardEvent ? `${e.type}:${e.key}` : e.type);

  beforeEach(() => {
    now = 1000;
    seen.length = 0;
    vi.clearAllMocks();
    gate = new InputGate({ onReveal, onActivity, now: () => now });
    stop = gate.start();
    for (const type of TYPES) window.addEventListener(type, record);
  });
  afterEach(() => {
    stop();
    for (const type of TYPES) window.removeEventListener(type, record);
  });

  const key = (type: "keydown" | "keyup", name: string, repeat = false) => {
    const event = new KeyboardEvent(type, { key: name, code: name, repeat, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const pointer = (type: string, clientX = 0) =>
    document.body.dispatchEvent(new MouseEvent(type, { clientX, bubbles: true, cancelable: true }));

  it("lets everything through while it is open", () => {
    expect(key("keydown", "Enter")).toBe(false);
    key("keyup", "Enter");
    pointer("pointerdown");
    pointer("click");
    expect(seen).toEqual(["keydown:Enter", "keyup:Enter", "pointerdown", "click"]);
    expect(onReveal).not.toHaveBeenCalled();
    expect(onActivity).toHaveBeenCalledTimes(2);
  });

  it("swallows the first key with its repetitions until it is released", () => {
    gate.close();
    expect(key("keydown", "ArrowRight")).toBe(true);
    expect(onReveal).toHaveBeenCalledOnce();
    now += 500; // The first repetition of a keyboard takes longer than the quiet time.
    key("keydown", "ArrowRight", true);
    now += 30;
    key("keydown", "ArrowRight", true);
    key("keyup", "ArrowRight");
    expect(seen).toEqual([]);
    key("keydown", "ArrowRight");
    expect(seen).toEqual(["keydown:ArrowRight"]);
    expect(onReveal).toHaveBeenCalledOnce();
  });

  it("does not wait forever for a missing keyup, and never blocks another key", () => {
    gate.close();
    key("keydown", "ArrowRight");
    now += 200;
    key("keydown", "ArrowRight");
    now += 200;
    key("keydown", "ArrowRight");
    expect(seen).toEqual([]);
    now += 301;
    key("keydown", "ArrowRight");
    expect(seen).toEqual(["keydown:ArrowRight"]);
    gate.close();
    key("keydown", "ArrowRight");
    key("keydown", "Enter");
    expect(seen.at(-1)).toBe("keydown:Enter");
  });

  it("ignores the key press that belongs to a request from outside", () => {
    gate.close();
    gate.reveal();
    expect(onReveal).toHaveBeenCalledOnce();
    now += 50;
    key("keydown", "ArrowRight");
    expect(seen).toEqual([]);
    now += 300;
    key("keydown", "ArrowRight");
    expect(seen).toEqual(["keydown:ArrowRight"]);
    gate.reveal(); // Open already: the next key counts at once.
    key("keydown", "Enter");
    expect(seen.at(-1)).toBe("keydown:Enter");
  });

  it("stays closed for a key that is still held from before", () => {
    gate.close();
    key("keydown", "Enter", true);
    key("keyup", "Enter");
    expect(seen).toEqual([]);
    expect(onReveal).not.toHaveBeenCalled();
    key("keydown", "Enter");
    expect(onReveal).toHaveBeenCalledOnce();
  });

  it("ignores the next key for a moment only if another device opened it", () => {
    gate.close();
    gate.open();
    key("keydown", "Enter");
    expect(seen).toEqual(["keydown:Enter"]);
    gate.close();
    gate.open(true);
    key("keydown", "ArrowUp");
    now += 301;
    key("keydown", "ArrowDown");
    expect(seen).toEqual(["keydown:Enter", "keydown:ArrowDown"]);
    expect(onReveal).not.toHaveBeenCalled();
  });

  it("ignores a trembling mouse, reacts to a real movement and swallows the whole click", () => {
    gate.close();
    for (let i = 0; i < 20; i++) {
      now += 100;
      pointer("pointermove", (i % 2) * 5);
    }
    expect(onReveal).not.toHaveBeenCalled();
    expect(onActivity).not.toHaveBeenCalled();
    now += 1000;
    pointer("pointermove", 0);
    now += 100;
    pointer("pointermove", 30);
    expect(onReveal).toHaveBeenCalledOnce();

    gate.close();
    for (const type of ["pointerdown", "pointerup", "click"]) pointer(type);
    expect(seen).toEqual([]);
    expect(onReveal).toHaveBeenCalledTimes(2);
    for (const type of ["pointerdown", "pointerup", "click"]) pointer(type);
    expect(seen).toEqual(["pointerdown", "pointerup", "click"]);
  });

  it("tells a gamepad when its press only opened the menu", () => {
    expect(gate.press()).toBe(false);
    gate.close();
    expect(gate.press()).toBe(true);
    expect(gate.press()).toBe(false);
    expect(onReveal).toHaveBeenCalledOnce();
  });
});
