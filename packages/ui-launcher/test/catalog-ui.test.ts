import type { CatalogItem } from "@qouchpotato/ui-core";
import { describe, expect, it } from "vitest";
import { badgeLabel, primaryAction } from "../src/catalog-ui.js";

const game = (badges: string[]): CatalogItem => ({
  id: "steam:400",
  provider: "steam",
  kind: "game",
  title: "Portal",
  badges,
  images: {},
  actions: ["play", "details"],
});

describe("catalog-ui", () => {
  it("offers to install a game that is not installed", () => {
    expect(primaryAction(game(["NOT_INSTALLED"]))).toEqual({ label: "Installieren" });
    expect(primaryAction(game(["INSTALLED"]))).toEqual({ label: "Abspielen" });
    expect(badgeLabel("NOT_INSTALLED")).toBe("Nicht installiert");
  });
});
