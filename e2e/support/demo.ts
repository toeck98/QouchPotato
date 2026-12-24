import { type CatalogProvider, CatalogError } from "@qouchpotato/daemon";
import type { CatalogItem, CatalogItemDetail, DashboardRow } from "@qouchpotato/protocol";

/** Invented films and series: nothing in the tests or screenshots belongs to somebody else. */

const image = (name: string, w: number, h: number) => ({
  url: `/img/v1/demo/${encodeURIComponent(name)}~${w}x${h}`,
  w,
  h,
});

interface Film {
  id: string;
  title: string;
  year: number;
  overview: string;
  kind?: CatalogItem["kind"];
  progress?: number;
}
const FILMS: readonly Film[] = [
  {
    id: "nordlicht",
    title: "Nordlicht",
    year: 2024,
    overview: "Eine Funkerin auf einer verlassenen Wetterstation empfängt Signale, die es nicht geben dürfte.",
    progress: 42,
  },
  { id: "gleis9", title: "Gleis 9", year: 2022, overview: "Ein Nachtzug, elf Fahrgäste und ein Koffer zu viel." },
  { id: "salz", title: "Salz und Asche", year: 2021, overview: "Zwei Schwestern erben eine Saline und ein Geheimnis." },
  { id: "kartograf", title: "Der Kartograf", year: 2023, overview: "Er zeichnet Orte, bevor sie entstehen." },
  { id: "mondfahrt", title: "Kleine Mondfahrt", year: 2020, overview: "Drei Kinder bauen im Garten eine Rakete." },
  { id: "tiefsee", title: "Tiefsee", year: 2025, overview: "In 8000 Metern Tiefe geht das Licht an." },
  { id: "herbst", title: "Ein halber Herbst", year: 2019, overview: "Ein Orchester probt ohne Dirigentin." },
];

const item = ({ id, title, year, overview, kind = "movie", progress }: Film): CatalogItem => ({
  id: `jf:${id}`,
  provider: "jellyfin",
  kind,
  title,
  year,
  runtime_min: 95 + title.length,
  overview,
  badges: ["4K", "HDR"],
  images: { poster: image(title, 600, 900), thumb: image(title, 640, 360), backdrop: image(title, 1920, 1080) },
  actions: progress === undefined ? ["play", "details"] : ["resume", "play", "details"],
  ...(progress === undefined ? {} : { progress_pct: progress }),
});

export class DemoProvider implements CatalogProvider {
  readonly id = "jellyfin";
  readonly sections = ["home", "movies"] as const;
  /** What was started. */
  readonly played: { id: string; resume: boolean }[] = [];

  constructor(private readonly start: () => Promise<unknown>) {}

  async rows(): Promise<DashboardRow[]> {
    const all = FILMS.map(item);
    return [
      { id: "resume", title: "Weiterschauen", layout: "landscape", provider: this.id, items: all.slice(0, 1) },
      { id: "latest", title: "Neu hinzugefügt", layout: "poster", provider: this.id, items: all.slice(1) },
    ];
  }

  async detail(itemId: string): Promise<CatalogItemDetail | null> {
    const film = FILMS.find((f) => `jf:${f.id}` === itemId);
    return film ? item(film) : null;
  }

  async play(itemId: string, { resume = false }: { resume?: boolean }) {
    if (!(await this.detail(itemId))) throw new CatalogError("not_found", "Unknown film");
    this.played.push({ id: itemId, resume });
    await this.start();
    return { ok: true as const, started: true, app_id: "jellyfin" };
  }
}

/** Artwork for a signed image path: a landscape in colours of its own, with the title on posters. */
export function artwork(pathname: string): string {
  const [name = "", size = "640x360"] = decodeURIComponent(pathname.split("/").at(-1) ?? "").split("~");
  const [w = 640, h = 360] = size.split("x").map(Number);
  let seed = 7;
  for (const c of name) seed = (seed * 31 + c.charCodeAt(0)) % 360;
  const hill = (y: number, bend: number, l: number): string =>
    `<path d="M0 ${h * y} C ${w * 0.3} ${h * (y - bend)}, ${w * 0.6} ${h * (y + bend)}, ${w} ${h * (y - bend / 2)} V ${h} H 0 Z" fill="hsl(${seed} 45% ${l}%)"/>`;
  const text =
    h > w
      ? `<text x="50%" y="${h * 0.86}" text-anchor="middle" font-family="sans-serif" font-weight="800" font-size="${Math.min(w / 8, (w * 1.5) / name.length)}" fill="#fff">${name.replace(/[<&]/g, "")}</text>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="hsl(${(seed + 200) % 360} 55% 22%)"/><stop offset="1" stop-color="hsl(${(seed + 30) % 360} 70% 55%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${w * 0.72}" cy="${h * 0.32}" r="${Math.min(w, h) * 0.11}" fill="#fff" opacity=".75"/>${hill(0.62, 0.14, 26)}${hill(0.74, 0.1, 17)}${hill(0.86, 0.06, 9)}${text}</svg>`;
}

const LIVE = [
  ["pixelpia", "PixelPia", "Kreatives", "Wir malen eine Stadt im Regen", 1840],
  ["brettbernd", "BrettBernd", "Brettspiele", "Finale der Couchliga", 960],
  ["nachtradio", "Nachtradio", "Musik", "Leise Töne bis zum Morgen", 410],
] as const;

/** Answers of Twitch: a login that is confirmed at once and three live channels. */
export const fakeTwitch: typeof fetch = async (input) => {
  const { pathname } = new URL(String(input));
  if (pathname === "/oauth2/device") {
    return Response.json({
      device_code: "device",
      user_code: "DEMOCODE",
      verification_uri: "https://www.twitch.tv/activate",
      expires_in: 1800,
      interval: 1,
    });
  }
  if (pathname === "/oauth2/token") return Response.json({ access_token: "a", refresh_token: "b" });
  if (pathname === "/helix/users") {
    return Response.json({ data: [{ id: "1", login: "demo", display_name: "Demo" }] });
  }
  if (pathname.startsWith("/helix/streams")) {
    const started_at = new Date(Date.now() - 100 * 60_000).toISOString();
    const data = LIVE.map(([user_login, user_name, game_name, title, viewer_count]) => ({
      user_login,
      user_name,
      game_name,
      title,
      viewer_count,
      started_at,
      type: "live",
    }));
    return Response.json({ data });
  }
  return Response.json({ data: [] });
};
