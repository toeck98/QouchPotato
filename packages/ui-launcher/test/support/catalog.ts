import { mergeSettings } from "@qouchpotato/ui-core";
import type { CatalogItem, CatalogItemDetail, CatalogSection, DashboardRow, Settings } from "@qouchpotato/ui-core";
import { vi } from "vitest";
import type { installDaemonFakes } from "./daemon-fakes";

export function makeItem(id: string, patch: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: `jellyfin:${id}`,
    provider: "jellyfin",
    kind: "movie",
    title: `Film ${id}`,
    badges: [],
    images: {},
    actions: ["play"],
    ...patch,
  };
}

export function makeRow(id: string, items: CatalogItem[], patch: Partial<DashboardRow> = {}): DashboardRow {
  return { id, title: `Reihe ${id}`, layout: "poster", provider: "jellyfin", items, ...patch };
}

export function makeSettings(
  ui: Partial<Settings["ui"]> = {},
  experimental: Partial<Settings["experimental"]> = {},
): Settings {
  return {
    updates: { auto_check: true, auto_install: false, idle_minutes: 30 },
    ui: {
      language: "de",
      animations: "full",
      safe_area_pct: 3,
      pixel_shift_enabled: true,
      pixel_shift_px: 4,
      pixel_shift_interval_min: 3,
      max_ui_luminance_pct: 80,
      default_section: "home",
      ...ui,
    },
    experimental: {
      youtube_user_agent_preset: "default",
      youtube_user_agent_custom: "",
      youtube_extension_enabled: false,
      youtube_extension_back_exit: true,
      youtube_extension_pause_on_home: true,
      youtube_extension_kiosk_css: true,
      player_html_overlay: false,
      dashboard_bars: false,
      ...experimental,
    },
  } as Settings;
}

export interface Reply {
  status: number;
  body: unknown;
}

export interface CatalogRoutes {
  sections: Partial<Record<CatalogSection, DashboardRow[]>>;
  /** Answer of every section request instead of the rows. */
  sectionReply: Reply | null;
  details: Record<string, CatalogItemDetail>;
  playReply: Reply;
  settings: Settings;
  settingsReply: Reply | null;
  /** Bodies of `POST /api/v1/catalog/play`. */
  plays: unknown[];
  /** Bodies of `PATCH /api/v1/settings`. */
  patches: { ui?: Partial<Settings["ui"]> }[];
  /** Section of every catalog request. */
  sectionCalls: string[];
}

/** „Start“ with the status bar and the colour key legend. */
export const withBars = (): Settings => makeSettings({}, { dashboard_bars: true });

/** Layers the catalog and settings routes over `installDaemonFakes` (everything else is delegated). */
export function installCatalogRoutes(fakes: ReturnType<typeof installDaemonFakes>): CatalogRoutes {
  const ctx: CatalogRoutes = {
    sections: {},
    sectionReply: null,
    details: {},
    playReply: { status: 200, body: { ok: true, started: true } },
    settings: makeSettings(),
    settingsReply: null,
    plays: [],
    patches: [],
    sectionCalls: [],
  };
  const json = ({ status, body }: Reply) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const base = fakes.fetchMock;
  const prefix = "/api/v1/catalog/";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (path === "/api/v1/settings") {
        if (method === "PATCH") {
          ctx.patches.push(body);
          if (ctx.settingsReply) return json(ctx.settingsReply);
          ctx.settings = mergeSettings(ctx.settings, body);
        }
        return json({ status: 200, body: { ok: true, settings: ctx.settings } });
      }
      if (!path.startsWith(prefix)) return base(input, init);
      const rest = path.slice(prefix.length);
      if (rest === "play") {
        ctx.plays.push(body);
        return json(ctx.playReply);
      }
      if (rest.startsWith("item/")) {
        const detail = ctx.details[decodeURIComponent(rest.slice("item/".length))];
        return json(
          detail
            ? { status: 200, body: detail }
            : { status: 404, body: { ok: false, error: "not_found", message: "–" } },
        );
      }
      ctx.sectionCalls.push(rest);
      if (ctx.sectionReply) return json(ctx.sectionReply);
      const rows = ctx.sections[rest as CatalogSection] ?? [];
      return json({
        status: 200,
        body: { section: rest, profile: null, generated_at: "2026-12-24T10:00:00.000Z", rows },
      });
    }),
  );
  return ctx;
}
