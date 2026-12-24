import type {
  CatalogItem,
  CatalogItemDetail,
  CatalogPlayResult,
  CatalogSection,
  DashboardRow,
} from "@qouchpotato/protocol";
import type { MediaUrlSigner } from "../../security/media-signer.js";
import type { ImageProvider, ImageProxy } from "../image-proxy.js";
import type { TwitchStream } from "../twitch/twitch-client.js";
import type { TwitchService } from "../twitch/twitch-service.js";
import { CatalogError, type CatalogProvider, type CatalogProviderContext } from "./catalog-service.js";

/** Live streams on Twitch: followed channels, popular ones and the most watched categories. */

export const TWITCH_IMAGE_PROVIDER = "twitch";
const PREVIEW_HOST = "static-cdn.jtvnw.net";
const ITEM_ID = /^tw:([a-z0-9_]{1,25})$/;
const IMAGE_REF = /^([a-z0-9_]{1,25})\.(s|l)\.\d{1,12}$/;
const SIZES = { s: [640, 360], l: [1920, 1080] } as const;
/** Twitch renews the previews about every five minutes; the reference changes with them. */
const PREVIEW_MS = 5 * 60_000;
const URL_TTL_S = 3600;
const HOME_LIMIT = 20;
const FOLLOWED_LIMIT = 40;
const ROW_LIMIT = 20;
const GAME_ROWS = 3;

const TEXT = {
  de: { followed: "Live – Gefolgt", popular: "Beliebt auf Deutsch" },
  en: { followed: "Live – followed", popular: "Popular in English" },
};

export interface TwitchProviderOptions {
  twitch: Pick<TwitchService, "followed" | "streams" | "topGames">;
  imageProxy: ImageProxy;
  signer: MediaUrlSigner;
  language: () => "de" | "en";
  /** Opens a channel on the TV; without it streams are only listed. */
  play?: (login: string) => Promise<CatalogPlayResult>;
  now?: () => number;
}

export class TwitchProvider implements CatalogProvider {
  readonly id = "twitch";
  readonly sections: readonly CatalogSection[] = ["home", "live"];
  private readonly now: () => number;

  constructor(private readonly options: TwitchProviderOptions) {
    this.now = options.now ?? Date.now;
    options.imageProxy.registerProvider(TWITCH_IMAGE_PROVIDER, this.imageProvider());
  }

  async rows({ section }: CatalogProviderContext): Promise<DashboardRow[]> {
    const { twitch } = this.options;
    const language = this.options.language();
    const text = TEXT[language];
    const followed = await twitch.followed();
    const mine = this.row(
      "followed",
      text.followed,
      followed.slice(0, section === "home" ? HOME_LIMIT : FOLLOWED_LIMIT),
    );
    if (section === "home") return mine;
    const [popular, ...games] = await Promise.all([
      twitch.streams({ language, first: ROW_LIMIT }),
      ...(await twitch.topGames(GAME_ROWS)).map(async ({ id, name }) =>
        this.row(`game-${id}`, name, await twitch.streams({ gameId: id, language, first: ROW_LIMIT })),
      ),
    ]);
    return [...mine, ...this.row("popular", text.popular, popular), ...games.flat()];
  }

  async detail(itemId: string): Promise<CatalogItemDetail | null> {
    const login = ITEM_ID.exec(itemId)?.[1];
    if (!login) return null;
    const known = (await this.options.twitch.followed()).find((s) => s.login === login);
    const stream = known ?? (await this.options.twitch.streams({ login, first: 1 }))[0];
    return stream ? this.item(stream) : null;
  }

  async play(itemId: string): Promise<CatalogPlayResult> {
    const login = ITEM_ID.exec(itemId)?.[1];
    if (!login) throw new CatalogError("not_found", "Unknown Twitch channel");
    if (!this.options.play) throw new CatalogError("provider_unavailable", "Twitch cannot be played here");
    return this.options.play(login);
  }

  private row(id: string, title: string, streams: readonly TwitchStream[]): DashboardRow[] {
    if (streams.length === 0) return [];
    return [{ id, title, layout: "landscape", provider: this.id, items: streams.map((s) => this.item(s)) }];
  }

  private item({ login, name, game, title, viewers, startedAt }: TwitchStream): CatalogItem {
    return {
      id: `tw:${login}`,
      provider: this.id,
      kind: "stream",
      title: name,
      ...(game ? { subtitle: game } : {}),
      ...(title ? { overview: title } : {}),
      badges: ["LIVE"],
      images: { thumb: this.image(login, "s"), backdrop: this.image(login, "l") },
      actions: this.options.play ? ["play", "details"] : ["details"],
      meta: { viewers, ...(startedAt ? { started_at: startedAt } : {}) },
    };
  }

  private image(login: string, size: keyof typeof SIZES): { url: string; w: number; h: number } {
    const { signer } = this.options;
    const ref = `${login}.${size}.${Math.floor(this.now() / PREVIEW_MS)}`;
    // Expiry aligned to the preview, so that the URL stays the same meanwhile.
    const ttl = URL_TTL_S - (signer.nowSec() % (PREVIEW_MS / 1000));
    const [w, h] = SIZES[size];
    return { url: signer.buildSignedPath("img", TWITCH_IMAGE_PROVIDER, ref, ttl), w, h };
  }

  private imageProvider(): ImageProvider {
    return {
      allowedHosts: [PREVIEW_HOST],
      // They are outdated after minutes.
      cache: false,
      resolve: (ref) => {
        const [, login, size] = IMAGE_REF.exec(ref) ?? [];
        if (!login || !size) return null;
        const [w, h] = SIZES[size as keyof typeof SIZES];
        return { url: `https://${PREVIEW_HOST}/previews-ttv/live_user_${login}-${w}x${h}.jpg` };
      },
    };
  }
}
