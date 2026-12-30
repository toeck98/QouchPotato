import type { TrailerSyncState } from "@qouchpotato/protocol";
import { describe, expect, it } from "vitest";
import {
  trailerProblem,
  trailerQueueDetail,
  trailerSyncLabel,
  trailerYoutubeNotice,
  trailerYoutubeStats,
} from "../src/trailers.js";

const state = (patch: Partial<TrailerSyncState> = {}): TrailerSyncState => ({
  phase: "idle",
  paused_reasons: [],
  queued: 0,
  ready: 0,
  failed: 0,
  youtube_breaker: { state: "closed", until: null, reason: null },
  disk_used_mb: 0,
  disk_budget_mb: 0,
  ...patch,
});

describe("trailerProblem", () => {
  it("is silent while nothing is known to be wrong", () => {
    expect(trailerProblem(state())).toBeNull();
    expect(trailerProblem(state({ phase: "disabled", tools: "failed" }))).toBeNull();
  });

  it("names missing tools before single failures", () => {
    expect(trailerProblem(state({ tools: "installing" }))).toContain("werden geladen");
    const failed = state({ tools: "failed", tool_error: "HTTP 404", last_error: "NETWORK" });
    expect(trailerProblem(failed)).toContain("HTTP 404");
    expect(trailerProblem(state({ last_error: "NETWORK" }))).toContain("Netzwerkproblem");
  });
});

describe("trailerSyncLabel", () => {
  it("says what queued downloads wait for", () => {
    const waiting = { reason: "hourly_limit", until: "2026-12-29T12:00:00Z" } as const;
    expect(trailerSyncLabel(state({ queued: 3, waiting }))).toMatch(
      /^Kurze Pause, damit YouTube nicht sperrt\. Weiter um \d\d:\d\d\.$/,
    );
    expect(trailerSyncLabel(state({ queued: 3 }))).toBe("Wartet auf den nächsten Download");
    expect(trailerSyncLabel(state({ waiting }))).toBe("Alles geladen");
  });

  it("says that a daily pause ends tomorrow", () => {
    const until = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const label = trailerSyncLabel(state({ queued: 1, waiting: { reason: "daily_limit", until } }));
    expect(label).toContain("Weiter morgen um");
  });
});

describe("YouTube", () => {
  const stats = { bot_checks: 2, rate_limits: 1, unsuitable: 4, slowed_down_at: "2026-12-29T12:00:00Z" };

  it("says that the pace was reduced and how often it was rejected", () => {
    expect(trailerYoutubeNotice(state({ youtube_stats: stats }))).toContain("„Schonend“");
    expect(trailerYoutubeStats(state({ youtube_stats: stats }))).toContain("2× Bot-Prüfung, 1× zu viele Anfragen");
    expect(trailerYoutubeNotice(state({ youtube_stats: { ...stats, slowed_down_at: null } }))).toBeNull();
    expect(trailerYoutubeStats(state())).toBeNull();
  });

  it("uses the friendly text in the queue", () => {
    const item = {
      id: "jf:1",
      title: "Film",
      season: null,
      provider: "jellyfin",
      source: "youtube",
      status: "waiting",
      priority: 2,
      wait: "hourly_limit",
      until: "2026-12-29T12:00:00Z",
      error: null,
    } as const;
    expect(trailerQueueDetail(item)).toContain("Kurze Pause, damit YouTube nicht sperrt. Weiter um");
  });
});
