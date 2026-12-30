import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKDROP_DEBOUNCE_MS, BackdropStage } from "../src/BackdropStage";
import { DECODED_CACHE_SIZE, ImageLoadError, ImageLoader, MAX_CONCURRENT_IMAGES } from "../src/imageLoader";

/** Image whose loading and decoding is driven by the test. */
class FakeImage {
  static all: FakeImage[] = [];
  static of(url: string): FakeImage {
    const hit = FakeImage.all.find((i) => i.src === url);
    if (!hit) throw new Error(`${url} was not requested`);
    return hit;
  }
  src = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  resolveDecode: () => void = () => {};
  rejectDecode: (e: Error) => void = () => {};
  decode?: () => Promise<void>;
  constructor(withDecode = true) {
    FakeImage.all.push(this);
    if (withDecode) {
      const decoded = new Promise<void>((resolve, reject) => {
        this.resolveDecode = resolve;
        this.rejectDecode = reject;
      });
      this.decode = () => decoded;
    }
  }
}

const newLoader = (withDecode = true) =>
  new ImageLoader({ createImage: () => new FakeImage(withDecode) as unknown as HTMLImageElement });
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const requested = () => FakeImage.all.map((i) => i.src);

beforeEach(() => {
  FakeImage.all = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ImageLoader", () => {
  it(`runs at most ${MAX_CONCURRENT_IMAGES} requests at once and starts the latest waiting one next`, async () => {
    const loader = newLoader();
    for (let i = 0; i < 9; i++) void loader.load(`/i${i}`);
    await settle();
    expect(loader.activeCount).toBe(6);
    expect(requested()).toEqual(["/i0", "/i1", "/i2", "/i3", "/i4", "/i5"]);
    FakeImage.of("/i0").resolveDecode();
    await settle();
    expect(loader.activeCount).toBe(6);
    expect(requested().at(-1)).toBe("/i8");
  });

  it("never requests a queued image nobody wants any more", async () => {
    const loader = newLoader();
    for (let i = 0; i < 6; i++) void loader.load(`/i${i}`);
    const controller = new AbortController();
    const unwanted = loader.load("/unwanted", controller.signal);
    controller.abort();
    await expect(unwanted).rejects.toBeInstanceOf(ImageLoadError);
    FakeImage.of("/i0").resolveDecode();
    await settle();
    expect(requested()).not.toContain("/unwanted");
    expect(loader.activeCount).toBe(5);
  });

  it(`keeps the ${DECODED_CACHE_SIZE} most recently used images`, async () => {
    const loader = newLoader();
    const load = async (url: string) => {
      const done = loader.load(url);
      await settle();
      FakeImage.of(url).resolveDecode();
      await done;
    };
    for (let i = 0; i < 40; i++) await load(`/i${i}`);
    expect(loader.has("/i0")).toBe(true); // used again: /i1 is the oldest now
    await load("/i40");
    expect(loader.cachedCount).toBe(40);
    expect(loader.has("/i0")).toBe(true);
    expect(loader.has("/i1")).toBe(false);
    await loader.load("/i0");
    expect(requested().filter((u) => u === "/i0")).toHaveLength(1);
  });

  it("falls back to the load event when decode() rejects or does not exist", async () => {
    for (const withDecode of [true, false]) {
      FakeImage.all = [];
      const loader = newLoader(withDecode);
      const done = loader.load("/a");
      await settle();
      FakeImage.of("/a").rejectDecode(new Error("EncodingError"));
      await settle();
      expect(loader.has("/a")).toBe(false);
      FakeImage.of("/a").onload?.();
      await done;
      expect(loader.has("/a")).toBe(true);
    }
  });

  it("rejects broken and hanging images and frees their slots", async () => {
    const loader = newLoader();
    const broken = expect(loader.load("/broken")).rejects.toThrow("could not be loaded");
    const hanging = expect(loader.load("/hanging")).rejects.toThrow("timed out");
    await settle();
    FakeImage.of("/broken").onerror?.();
    await broken;
    await vi.advanceTimersByTimeAsync(20_000);
    await hanging;
    expect(loader.activeCount).toBe(0);
  });
});

describe("BackdropStage", () => {
  const HASH = "LEHV6nWB2yk8pyo0adR*.7kCMdnj"; // example of the BlurHash documentation
  const layer = (name: "a" | "b") => screen.getByTestId(`backdrop-layer-${name}`);
  const placeholder = () => screen.queryByTestId("backdrop-placeholder");
  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("shows the BlurHash at once, fades the decoded picture in and crossfades to the next layer", async () => {
    const loader = newLoader();
    const { rerender } = render(<BackdropStage image={{ url: "/a.jpg", blurhash: HASH }} loader={loader} />);
    await wait(0);
    expect(placeholder()).toHaveAttribute("src", expect.stringMatching(/^data:image\//));
    expect([layer("a").style.opacity, layer("b").style.opacity]).toEqual(["0", "0"]);

    FakeImage.of("/a.jpg").resolveDecode();
    await wait(0);
    expect(layer("a")).toHaveAttribute("src", "/a.jpg");
    expect([layer("a").style.opacity, layer("b").style.opacity]).toEqual(["1", "0"]);

    rerender(<BackdropStage image={{ url: "/b.jpg" }} loader={loader} />);
    await wait(BACKDROP_DEBOUNCE_MS);
    // Without a BlurHash the old picture stays until the new one is decoded.
    expect(layer("a").style.opacity).toBe("1");
    FakeImage.of("/b.jpg").resolveDecode();
    await wait(0);
    expect(layer("b")).toHaveAttribute("src", "/b.jpg");
    expect(layer("a")).toHaveAttribute("src", "/a.jpg"); // still there while it fades out
    expect([layer("a").style.opacity, layer("b").style.opacity]).toEqual(["0", "1"]);

    // Back to a decoded picture: no second request.
    rerender(<BackdropStage image={{ url: "/a.jpg", blurhash: HASH }} loader={loader} />);
    await wait(BACKDROP_DEBOUNCE_MS);
    expect([layer("a").style.opacity, layer("b").style.opacity]).toEqual(["1", "0"]);
    expect(requested()).toEqual(["/a.jpg", "/b.jpg"]);
  });

  it("waits until the focus has rested for 180 ms", async () => {
    expect(BACKDROP_DEBOUNCE_MS).toBe(180);
    const loader = newLoader();
    const { rerender } = render(<BackdropStage image={{ url: "/0.jpg" }} loader={loader} />);
    await wait(0);
    for (const n of [1, 2, 3]) {
      rerender(<BackdropStage image={{ url: `/${n}.jpg` }} loader={loader} />);
      await wait(179);
    }
    expect(requested()).toEqual(["/0.jpg"]);
    await wait(1);
    expect(requested()).toEqual(["/0.jpg", "/3.jpg"]);
  });

  it("ignores a picture that arrives after the focus moved on", async () => {
    const loader = newLoader();
    const { rerender } = render(<BackdropStage image={{ url: "/slow.jpg" }} loader={loader} />);
    await wait(0);
    rerender(<BackdropStage image={{ url: "/next.jpg" }} loader={loader} />);
    FakeImage.of("/slow.jpg").resolveDecode();
    await wait(BACKDROP_DEBOUNCE_MS);
    expect(layer("a")).not.toHaveAttribute("src");
    FakeImage.of("/next.jpg").resolveDecode();
    await wait(0);
    expect(layer("a")).toHaveAttribute("src", "/next.jpg");
  });

  it("keeps the placeholder when the picture is broken and fades out without a picture", async () => {
    const loader = newLoader();
    const { rerender } = render(<BackdropStage image={{ url: "/x.jpg", blurhash: HASH }} loader={loader} />);
    await wait(0);
    FakeImage.of("/x.jpg").onerror?.();
    await wait(0);
    expect(placeholder()).toBeInTheDocument();
    expect([layer("a").style.opacity, layer("b").style.opacity]).toEqual(["0", "0"]);
    rerender(<BackdropStage image={null} loader={loader} />);
    await wait(BACKDROP_DEBOUNCE_MS);
    expect(placeholder()).toBeNull();
  });

  it("zooms only on request", () => {
    const { container, rerender } = render(<BackdropStage image={null} />);
    expect(container.querySelector(".qp-ken-burns")).toBeNull();
    rerender(<BackdropStage image={null} kenBurns />);
    expect(container.querySelector(".qp-ken-burns")).not.toBeNull();
  });
});

describe("ImageLoader after a reload", () => {
  it("requests failed and forgotten pictures again", async () => {
    const loader = newLoader(false);
    const failed = loader.load("/broken");
    failed.catch(() => undefined);
    await settle();
    FakeImage.of("/broken").onerror?.();
    await expect(failed).rejects.toBeInstanceOf(ImageLoadError);
    const good = loader.load("/good");
    await settle();
    FakeImage.of("/good").onload?.();
    await good;
    loader.reset();
    expect(loader.has("/good")).toBe(false);
    void loader.load("/good");
    loader.load("/broken").catch(() => undefined);
    await settle();
    expect(requested()).toEqual(["/broken", "/good", "/good", "/broken"]);
  });
});
