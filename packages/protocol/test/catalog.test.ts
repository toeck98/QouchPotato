import { describe, expect, it } from "vitest";
import {
  CATALOG_BADGES,
  CATALOG_INVALIDATED_EVENT,
  CATALOG_ITEM_KINDS,
  CATALOG_PROVIDERS,
  CATALOG_ROW_LAYOUTS,
  CATALOG_SECTIONS,
  type CatalogItem,
  type CatalogItemDetail,
  type CatalogResponse,
  catalogInvalidatedPayloadSchema,
  catalogItemDetailSchema,
  catalogItemSchema,
  catalogPlayRequestSchema,
  catalogPlayResultSchema,
  catalogResponseSchema,
  PROFILES_UPDATED_EVENT,
  settingsSchema,
} from "../src/index.js";

const item: CatalogItem = {
  id: "jf:episode-1",
  provider: "jellyfin",
  kind: "episode",
  title: "Pilot",
  subtitle: "Folge 1",
  year: 2024,
  runtime_min: 52,
  rating: { community: 8.4, official: "FSK 16" },
  episode: { series: "Serie", season: 1, episode: 1 },
  progress_pct: 42,
  badges: ["4K", "DV", "SOMETHING_NEW"],
  overview: "Text",
  images: { backdrop: { url: "/api/v1/images/jellyfin/a", blurhash: "000000", w: 1920, h: 1080 } },
  actions: ["resume", "restart", "details"],
  accounts: [{ id: "p1", name: "Anna", color: "#884422" }],
  meta: { audio: "de", bitrate: 12 },
};

const minimal: CatalogItem = {
  id: "steam:10",
  provider: "steam",
  kind: "game",
  title: "Spiel",
  badges: [],
  images: {},
  actions: [],
};

describe("catalog schemas", () => {
  it("exposes the fixed enumerations and event names", () => {
    expect(CATALOG_PROVIDERS).toEqual(["jellyfin", "steam", "twitch", "ytmusic"]);
    expect(CATALOG_SECTIONS).toEqual(["home", "movies", "series", "games", "live", "music", "photos"]);
    expect(CATALOG_ITEM_KINDS).toHaveLength(7);
    expect(CATALOG_ROW_LAYOUTS).toEqual(["poster", "landscape", "hero", "square"]);
    expect(CATALOG_BADGES).toContain("HEURISTIC");
    expect(CATALOG_INVALIDATED_EVENT).toBe("catalog_invalidated");
    expect(PROFILES_UPDATED_EVENT).toBe("profiles_updated");
  });

  it("accepts full and minimal items unchanged, including unknown badges", () => {
    expect(catalogItemSchema.parse(item)).toEqual(item);
    expect(catalogItemSchema.parse(minimal)).toEqual(minimal);
    const detail: CatalogItemDetail = {
      ...item,
      genres: ["Drama"],
      directors: ["Regie"],
      cast: ["Person A"],
      media_streams: [{ type: "audio", codec: "truehd", language: "de", channels: 8 }],
    };
    expect(catalogItemDetailSchema.parse(detail)).toEqual(detail);
  });

  it.each([
    ["unknown provider", { ...minimal, provider: "netflix" }],
    ["unknown kind", { ...minimal, kind: "book" }],
    ["unknown action", { ...minimal, actions: ["delete"] }],
    ["progress above 100", { ...minimal, progress_pct: 101 }],
    ["empty id", { ...minimal, id: "" }],
    ["image without url", { ...minimal, images: { poster: { w: 1 } } }],
    ["missing badges", { ...minimal, badges: undefined }],
  ])("rejects an item with %s", (_name, bad) => {
    expect(catalogItemSchema.safeParse(bad).success).toBe(false);
  });

  it("validates section responses", () => {
    const res: CatalogResponse = {
      section: "home",
      profile: null,
      generated_at: "2026-12-23T10:00:00.000Z",
      rows: [{ id: "jf:resume", title: "Weiterschauen", layout: "landscape", provider: "jellyfin", items: [item] }],
    };
    expect(catalogResponseSchema.parse(res)).toEqual(res);
    expect(catalogResponseSchema.safeParse({ ...res, section: "settings" }).success).toBe(false);
    expect(catalogResponseSchema.safeParse({ ...res, generated_at: "yesterday" }).success).toBe(false);
  });

  it("the play request is strict, the result is a success document", () => {
    const request = { id: "jf:1", resume: true, profile: "p1" };
    expect(catalogPlayRequestSchema.parse(request)).toEqual(request);
    const invalid = [{}, { id: "" }, { id: "jf:1", extra: 1 }, { id: "jf:1", resume: "yes" }, { id: "x".repeat(257) }];
    for (const bad of invalid) {
      expect(catalogPlayRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const pending = { ok: true, started: false, confirmation_required: true, message: "Installieren?" };
    expect(catalogPlayResultSchema.parse(pending)).toEqual(pending);
    expect(catalogPlayResultSchema.safeParse({ ok: false, started: false }).success).toBe(false);
  });

  it("carries selectable streams and the play request's choice of them", () => {
    const detail = {
      ...minimal,
      media_item_id: "jf:episode-1",
      media_streams: [{ type: "Audio", index: 1, is_default: true }],
    };
    expect(catalogItemDetailSchema.parse(detail)).toEqual(detail);
    const request = { id: "jf:1", audio_track_index: 0, subtitle_track_index: -1, media_item_id: "jf:2" };
    expect(catalogPlayRequestSchema.parse(request)).toEqual(request);
    for (const bad of [{ audio_track_index: -1 }, { subtitle_track_index: -2 }, { audio_track_index: 1.5 }]) {
      expect(catalogPlayRequestSchema.safeParse({ id: "jf:1", ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("invalidation payloads name known providers only", () => {
    expect(catalogInvalidatedPayloadSchema.parse({})).toEqual({});
    expect(catalogInvalidatedPayloadSchema.safeParse({ provider: "steam", profile: "p1" }).success).toBe(true);
    expect(catalogInvalidatedPayloadSchema.safeParse({ provider: "nope" }).success).toBe(false);
  });
});

describe("ui settings (OLED protection)", () => {
  it("an existing settings file without the new fields keeps parsing (schema_version 1)", () => {
    const old = { language: "en", animations: "reduced", safe_area_pct: 5, pixel_shift_enabled: false };
    expect(settingsSchema.parse({ schema_version: 1, ui: old }).ui).toEqual({
      ...old,
      pixel_shift_px: 4,
      pixel_shift_interval_min: 3,
      max_ui_luminance_pct: 80,
      default_section: "home",
      idle_background: "default",
      idle_background_image: "",
    });
  });

  it.each([
    { pixel_shift_px: 17 },
    { pixel_shift_px: 1.5 },
    { pixel_shift_interval_min: 0 },
    { pixel_shift_interval_min: 31 },
    { max_ui_luminance_pct: 49 },
    { max_ui_luminance_pct: 101 },
    { default_section: "settings" },
  ])("rejects %j", (ui) => {
    expect(settingsSchema.safeParse({ ui }).success).toBe(false);
  });
});
