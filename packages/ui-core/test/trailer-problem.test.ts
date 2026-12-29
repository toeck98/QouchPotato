import type { TrailerSyncState } from "@qouchpotato/protocol";
import { describe, expect, it } from "vitest";
import { trailerProblem, trailerSyncLabel } from "../src/trailers.js";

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
    expect(trailerSyncLabel(state({ queued: 3, waiting }))).toContain("Stundenlimit für YouTube erreicht, weiter um");
    expect(trailerSyncLabel(state({ queued: 3 }))).toBe("Wartet auf den nächsten Download");
    expect(trailerSyncLabel(state({ waiting }))).toBe("Alles geladen");
  });
});
