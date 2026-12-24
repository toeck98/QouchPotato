import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Clock, formatClock } from "../src/Clock";
import { MediaProgress, interpolatePosition } from "../src/MediaProgress";
import type { MediaState } from "../src/types";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Clock", () => {
  it("formats HH:MM in German locale", () => {
    expect(formatClock(new Date(2026, 0, 1, 7, 5))).toBe("07:05");
  });

  it("renders the current time and advances on its own without a parent re-render", () => {
    vi.setSystemTime(new Date(2026, 0, 1, 12, 34, 50));
    const { container } = render(<Clock className="clk" />);
    expect(screen.getByText("12:34")).toBeInTheDocument();
    expect(container.querySelector(".clk")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText("12:35")).toBeInTheDocument();
  });

  it("does not re-render when the displayed minute is unchanged and clears its interval on unmount", () => {
    vi.setSystemTime(new Date(2026, 0, 1, 12, 34, 0));
    const spy = vi.spyOn(window, "clearInterval");
    const { unmount } = render(<Clock />);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("12:34")).toBeInTheDocument();
    unmount();
    expect(spy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

const media = (patch: Partial<MediaState> = {}): MediaState => ({
  state: "playing",
  title: "Ozark",
  artist_or_series: null,
  position_sec: 60,
  duration_sec: 600,
  position_at: new Date(Date.now()).toISOString(),
  playback_rate: 1,
  source: "smtc",
  ...patch,
});

describe("interpolatePosition", () => {
  const t0 = Date.parse("2026-01-01T12:00:00.000Z");

  it("advances by elapsed time × playback_rate and clamps to the duration", () => {
    const m = media({ position_at: "2026-01-01T12:00:00.000Z" });
    expect(interpolatePosition(m, t0 + 5000)).toBe(65);
    expect(interpolatePosition({ ...m, playback_rate: 2 }, t0 + 5000)).toBe(70);
    expect(interpolatePosition(m, t0 + 10_000_000)).toBe(600);
  });

  it("does not advance while paused, without position_at, or for a clock skew into the future", () => {
    const m = media({ position_at: "2026-01-01T12:00:00.000Z" });
    expect(interpolatePosition({ ...m, playback_rate: 0 }, t0 + 5000)).toBe(60);
    expect(interpolatePosition({ ...m, position_at: null }, t0 + 5000)).toBe(60);
    expect(interpolatePosition(m, t0 - 5000)).toBe(60);
  });
});

describe("MediaProgress", () => {
  it("ticks every second from the interpolation basis", () => {
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    render(<MediaProgress media={media({ position_at: "2026-01-01T12:00:00.000Z" })} />);
    expect(screen.getByText("1:00 / 10:00")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("1:05 / 10:00")).toBeInTheDocument();
  });

  it("stays static (and runs no timer) while paused", () => {
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    render(<MediaProgress media={media({ state: "paused", playback_rate: 0 })} />);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("1:00 / 10:00")).toBeInTheDocument();
  });
});
