import { type CatalogItem, type CatalogPlayResult, DaemonClient, type DashboardRow } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { TwitchControls } from "../src/TwitchAccount";
import type { SystemState } from "../src/types";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const ALEX = { id: "acc-alex", name: "Alex", color: "#112233" };
const SAM = { id: "acc-sam", name: "Sam", color: "#445566" };
const STEAM_ALEX = `7656119${"0".repeat(9)}1`;
const STEAM_SAM = `7656119${"0".repeat(9)}2`;

const profiles: NonNullable<SystemState["profiles"]> = {
  jellyfin_active: ALEX.id,
  jellyfin_accounts: [ALEX, SAM].map((a) => ({
    ...a,
    user_id: `user-${a.name}`,
    trailers_enabled: true,
    has_pin: a === SAM,
  })),
  steam_accounts: [
    { steam_id: STEAM_ALEX, persona: "Alex", is_active: true, allow_auto_login: true },
    { steam_id: STEAM_SAM, persona: "SamPlays", is_active: false, allow_auto_login: true },
  ],
};

const episode: CatalogItem = {
  id: "jf:e1",
  provider: "jellyfin",
  kind: "episode",
  title: "Ozark",
  subtitle: "S1 · E2 – Pilot",
  episode: { series: "Ozark", season: 1, episode: 2 },
  progress_pct: 40,
  badges: ["DV"],
  images: { thumb: { url: "/img/v1/jf/x" } },
  actions: ["resume", "restart", "details"],
  accounts: [SAM],
};
const movie: CatalogItem = {
  id: "jf:m1",
  provider: "jellyfin",
  kind: "movie",
  title: "Heat",
  badges: [],
  images: {},
  actions: ["play", "details"],
  accounts: [ALEX, SAM],
};
const game: CatalogItem = {
  id: "steam:400",
  provider: "steam",
  kind: "game",
  title: "Portal",
  badges: ["INSTALLED"],
  images: {},
  actions: ["play", "details"],
  accounts: [{ id: STEAM_SAM, name: "SamPlays" }],
};
const row = (id: string, title: string, items: CatalogItem[]): DashboardRow => ({
  id,
  title,
  layout: "landscape",
  provider: items[0]?.provider ?? "jellyfin",
  items,
});

let fakes: ReturnType<typeof installDaemonFakes>;
let routes: Record<string, (body: any) => { status?: number; body: unknown }>;

beforeEach(() => {
  fakes = installDaemonFakes();
  HTMLDialogElement.prototype.showModal ??= () => {};
  HTMLDialogElement.prototype.close ??= () => {};
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) {
    this.open = true;
  });
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (this: HTMLDialogElement) {
    this.open = false;
  });
  const section = (name: string, rows: DashboardRow[]) => ({
    body: { section: name, generated_at: "2026-01-01T00:00:00Z", rows },
  });
  routes = {
    "GET /api/v1/catalog/home": () =>
      section("home", [row("jf_continue_watching", "Weiterschauen", [episode]), row("jf_latest", "Neu", [movie])]),
    "GET /api/v1/catalog/games": () => section("games", [row("steam_recent", "Zuletzt gespielt", [game])]),
    "GET /api/v1/catalog/item/jf:e1": () => ({ body: { ...episode, overview: "Marty zieht um." } }),
    "GET /api/v1/catalog/item/jf:m1": () => ({ body: movie }),
    "GET /api/v1/catalog/item/steam:400": () => ({ body: game }),
    "POST /api/v1/catalog/play": () => ({ body: { ok: true, started: true } satisfies CatalogPlayResult }),
    "GET /api/v1/settings": () => ({ body: { settings: { jellyfin: { server_url: "http://jf.local:8096/" } } } }),
  };
  const original = fakes.fetchMock.getMockImplementation()!;
  fakes.fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    if (!route) return original(input, init);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    fakes.calls.push({ url: `${url.pathname}${url.search}`, method: init?.method ?? "GET", body });
    const answer = route(body);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const posts = (path: string) => fakes.posts.filter((c) => c.url.endsWith(path)).map((c) => c.body);
async function press(name: string | RegExp) {
  fireEvent.click(button(name));
  await flushAsync();
}
const push = (patch: Partial<SystemState>) =>
  FakeWebSocket.last.serverSend({ type: "STATE_UPDATED", payload: makeState({ profiles, ...patch }) });

async function openLibrary(tab?: string) {
  render(<App />);
  await flushAsync();
  FakeWebSocket.last.serverOpen();
  push({});
  await press("Mediathek");
  if (tab) await press(tab);
}

describe("library", () => {
  it("shows the rows and resumes an item on the TV as the account of its card", async () => {
    await openLibrary();
    expect(screen.getByRole("region", { name: "Weiterschauen" })).toHaveTextContent("Sam");
    await press("Ozark, S1 · E2 – Pilot");
    const sheet = screen.getByRole("dialog", { name: /Ozark/ });
    expect(sheet).toHaveTextContent("Marty zieht um.");
    expect(sheet).toHaveTextContent("Dolby Vision");
    await press("Fortsetzen auf dem TV");
    expect(posts("/catalog/play")).toEqual([{ id: "jf:e1", profile: SAM.id, resume: true }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("„Ozark“ startet auf dem TV.")).toBeInTheDocument();
  });

  it("starts from the beginning", async () => {
    await openLibrary();
    await press("Ozark, S1 · E2 – Pilot");
    await press("Von vorn");
    expect(posts("/catalog/play")).toEqual([{ id: "jf:e1", profile: SAM.id, resume: false }]);
  });

  it("leaves the account of a shared item to the daemon unless one is picked", async () => {
    await openLibrary();
    await press("Heat");
    await press("Abspielen auf dem TV");
    await press("Heat");
    fireEvent.click(within(screen.getByRole("group", { name: "Abspielen als" })).getByText("Sam"));
    await flushAsync();
    await press("Abspielen auf dem TV");
    expect(posts("/catalog/play")).toEqual([{ id: "jf:m1" }, { id: "jf:m1", profile: SAM.id }]);
  });

  it("filters by account", async () => {
    await openLibrary();
    fireEvent.click(within(screen.getByRole("group", { name: "Konto filtern" })).getByText("Sam"));
    await flushAsync();
    expect(fakes.calls.some((c) => c.url === `/api/v1/catalog/home?profile=${SAM.id}`)).toBe(true);
  });

  it("shows why an item did not start", async () => {
    routes["POST /api/v1/catalog/play"] = () => ({ status: 409, body: { error: "conflict", message: "Geht nicht" } });
    await openLibrary();
    await press("Heat");
    await press("Abspielen auf dem TV");
    expect(screen.getByRole("alert")).toHaveTextContent("Heat: Geht nicht");
  });

  it("asks before Steam switches the account", async () => {
    routes["POST /api/v1/catalog/play"] = (body) => ({
      body: body.confirm
        ? { ok: true, started: true }
        : {
            ok: true,
            started: false,
            confirmation_required: true,
            confirmation: { kind: "steam_account", steam_id: STEAM_SAM, persona: "SamPlays", eta_s: 30 },
          },
    });
    await openLibrary("Spiele");
    await press("Portal");
    await press("Abspielen auf dem TV");
    expect(screen.getByRole("region", { name: "Steam-Konto wechseln?" })).toHaveTextContent("SamPlays");
    await press("Wechseln");
    expect(posts("/catalog/play")).toEqual([
      { id: "steam:400", profile: STEAM_SAM },
      { id: "steam:400", profile: STEAM_SAM, confirm: true },
    ]);
  });
});

describe("accounts", () => {
  it("switches who is watching, with the PIN if the account has one", async () => {
    await openLibrary("Konten");
    await press("Alex schaut");
    routes["POST /api/v1/jellyfin/profiles/active"] = ({ pin }) =>
      pin === "1234" ? { body: { ok: true } } : { status: 403, body: { error: "invalid_pin", message: "x" } };
    await press("Sam schaut");
    const field = screen.getByLabelText("PIN für Sam", { selector: "input" });
    fireEvent.change(field, { target: { value: "99x99" } });
    await press("OK");
    expect(screen.getByRole("alert")).toHaveTextContent("Falsche PIN");
    fireEvent.change(field, { target: { value: "1234" } });
    await press("OK");
    expect(posts("/profiles/active")).toEqual([
      { id: ALEX.id },
      { id: SAM.id, pin: "9999" },
      { id: SAM.id, pin: "1234" },
    ]);
    expect(screen.queryByLabelText("PIN für Sam", { selector: "input" })).toBeNull();
  });

  it("connects an account with Quick Connect", async () => {
    await openLibrary("Konten");
    vi.useFakeTimers();
    let status = "pending";
    routes["POST /api/v1/jellyfin/profiles/quickconnect"] = () => ({ body: { session_id: "s1", code: "123456" } });
    routes["GET /api/v1/jellyfin/profiles/quickconnect/s1"] = () => ({ body: { status } });
    await press("Quick Connect");
    expect(screen.getByLabelText("Quick-Connect-Code")).toHaveTextContent("123456");
    expect(screen.getByRole("link", { name: "Jellyfin öffnen" })).toHaveAttribute(
      "href",
      "http://jf.local:8096/web/index.html#/quickconnect",
    );
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByLabelText("Quick-Connect-Code")).toBeInTheDocument();
    status = "approved";
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText("Konto verbunden.")).toBeInTheDocument();
  });

  it("signs in with a password and forgets it", async () => {
    await openLibrary("Konten");
    let ok = false;
    routes["POST /api/v1/jellyfin/profiles/login"] = () =>
      ok ? { body: { ok: true } } : { status: 403, body: { error: "auth_failed", message: "Abgelehnt" } };
    await press("Mit Passwort");
    expect(button("Anmelden")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Benutzername"), { target: { value: " kim " } });
    fireEvent.change(screen.getByLabelText("Passwort"), { target: { value: "example" } });
    await press("Anmelden");
    expect(posts("/profiles/login")).toEqual([{ username: "kim", password: "example" }]);
    expect(screen.getByRole("alert")).toHaveTextContent("Abgelehnt");
    expect(screen.getByLabelText("Passwort")).toHaveValue("");
    ok = true;
    await press("Anmelden");
    expect(screen.getByText("Konto verbunden.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Passwort")).toBeNull();
  });

  it("switches the Steam account and shows the progress on every page", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await openLibrary("Konten");
    expect(button("Steam-Konto Alex")).toBeDisabled();
    await press("Steam-Konto SamPlays");
    expect(posts("/steam/switch-account")).toEqual([]);
    confirm.mockReturnValue(true);
    await press("Steam-Konto SamPlays");
    expect(posts("/steam/switch-account")).toEqual([{ steam_id: STEAM_SAM }]);

    const progress = { steam_id: STEAM_SAM, persona: "SamPlays", started_at: "2026-01-01T00:00:00Z" };
    push({ steam_switch: { ...progress, phase: "shutting_down" } });
    expect(button("Steam-Konto SamPlays")).toBeDisabled();
    await press("Fernbedienung");
    expect(screen.getByText("Steam wechselt zu SamPlays")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Wechsel abbrechen" })).toBeNull();
    push({ steam_switch: { ...progress, phase: "waiting_for_login" } });
    await press("Wechsel abbrechen");
    expect(posts("/steam/switch-account/cancel")).toHaveLength(1);
    push({ steam_switch: { ...progress, phase: "failed", message: "Nicht angemeldet" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Nicht angemeldet");
    push({ steam_switch: null });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("trailers", () => {
  const info = { ok: true, status: "ready", choice: "auto", source: "steam", video: null };
  const trailers: NonNullable<SystemState["trailers"]> = {
    phase: "idle",
    paused_reasons: [],
    queued: 0,
    ready: 12,
    failed: 3,
    youtube_breaker: { state: "closed", until: null, reason: null },
    disk_used_mb: 2560,
    disk_budget_mb: 51_200,
  };

  it("replaces a wrong trailer and goes back to the automatic choice", async () => {
    const chosen: unknown[] = [];
    routes["GET /api/v1/trailers/item/jf:m1"] = () => ({ body: info });
    routes["POST /api/v1/trailers/override"] = (body) => {
      chosen.push(body);
      if (body.video === "nonsense") return { status: 400, body: { ok: false, message: "Das ist kein YouTube-Link." } };
      return { body: { ...info, source: "youtube", choice: body.video ? "video" : "auto" } };
    };
    await openLibrary();
    await press(/^Heat/);
    const box = screen.getByRole("region", { name: "Trailer" });
    expect(box).toHaveTextContent("Trailer von Steam");
    await press("Falscher Trailer?");
    const enter = async (value: string) => {
      fireEvent.change(screen.getByRole("textbox", { name: "YouTube-Link" }), { target: { value } });
      await press("Diesen Trailer verwenden");
    };
    await enter("nonsense");
    expect(within(box).getByRole("alert")).toHaveTextContent("Das ist kein YouTube-Link.");
    await enter(" https://youtu.be/aqz-KE-bpKQ ");
    expect(box).toHaveTextContent("Trailer von YouTube (von dir gewählt)");
    await press("Falscher Trailer?");
    await press("Automatisch wählen");
    expect(chosen.slice(1)).toEqual([
      { item_id: "jf:m1", video: "https://youtu.be/aqz-KE-bpKQ" },
      { item_id: "jf:m1" },
    ]);
  });

  it("says nothing about trailers where there are none", async () => {
    routes["GET /api/v1/trailers/item/jf:m1"] = () => ({ body: { ...info, status: "disabled" } });
    await openLibrary();
    await press(/^Heat/);
    expect(screen.queryByRole("region", { name: "Trailer" })).toBeNull();
  });

  it("shows the state of the downloads, pauses them and asks before it empties the cache", async () => {
    const actions: unknown[] = [];
    routes["POST /api/v1/trailers/sync"] = (body) => {
      actions.push(body.action);
      return { body: { ok: true } };
    };
    await openLibrary();
    push({ trailers });
    await press("System");
    expect(screen.getByText("Alles geladen")).toBeInTheDocument();
    expect(screen.getByText("12 bereit · 0 ausstehend · 3 ohne Trailer")).toBeInTheDocument();
    expect(screen.getByText("2,5 von 50 GB belegt")).toBeInTheDocument();
    await press("Anhalten");
    push({
      trailers: {
        ...trailers,
        phase: "paused",
        paused_reasons: ["manual", "vpn"],
        youtube_breaker: { state: "open", until: null, reason: "BOT_CHECK" },
      },
    });
    expect(screen.getByText("Angehalten: von Hand angehalten")).toBeInTheDocument();
    expect(screen.getByText("YouTube lehnt gerade Downloads ab.")).toBeInTheDocument();
    await press("Fortsetzen");
    await press("Cache leeren");
    expect(actions).toEqual(["pause", "resume"]);
    await press("Löschen");
    expect(actions.at(-1)).toBe("clear");
  });
});

describe("Twitch", () => {
  const twitch = (patch: object) => ({
    body: { ok: true, twitch: { state: "off", client_id: "", user_name: null, login: null, error: null, ...patch } },
  });

  it("signs the TV in from the phone", async () => {
    const login = {
      user_code: "ABCDEFGH",
      verification_uri: "https://www.twitch.tv/activate?device-code=ABCDEFGH",
      expires_at: "2026-12-24T12:30:00Z",
    };
    routes["GET /api/v1/twitch/auth"] = () => twitch({});
    routes["POST /api/v1/twitch/auth/device"] = () => twitch({ state: "pending", login });
    await openLibrary("Konten");
    fireEvent.change(screen.getByLabelText("Client-ID"), { target: { value: "A".repeat(30) } });
    await press("Anmelden");
    expect(posts("/twitch/auth/device")).toEqual([{ client_id: "a".repeat(30) }]);
    expect(screen.getByLabelText("Twitch-Code")).toHaveTextContent("ABCDEFGH");
    expect(screen.getByRole("link", { name: "Twitch öffnen" })).toHaveAttribute("href", login.verification_uri);
  });

  it("names the account and hides the section for older daemons", async () => {
    routes["GET /api/v1/twitch/auth"] = () => twitch({ state: "ready", user_name: "Anna_TV" });
    await openLibrary("Konten");
    expect(screen.getByText("Anna_TV")).toBeInTheDocument();
    expect(screen.queryByLabelText("Client-ID")).toBeNull();
  });

  it("changes channel and chat while Twitch is on the screen", async () => {
    let chat = true;
    routes["GET /api/v1/twitch/auth"] = () => twitch({ state: "ready", chat });
    routes["POST /api/v1/twitch/chat"] = () => {
      chat = false;
      return twitch({ state: "ready", chat });
    };
    routes["POST /api/v1/media/transport"] = () => ({ body: { ok: true } });
    render(<TwitchControls client={new DaemonClient({ baseUrl: "http://htpc.local:8080", token: "t" })} />);
    await press("Nächster Kanal");
    await press("Vorheriger Kanal");
    expect(posts("/media/transport")).toEqual([{ action: "next" }, { action: "previous" }]);
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
    await press("Chat");
    expect(posts("/twitch/chat")).toEqual([{ enabled: false }]);
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "false");
  });

  it("lists live streams without the filter for Jellyfin accounts", async () => {
    const live: CatalogItem = {
      ...movie,
      id: "tw:anna",
      provider: "twitch",
      kind: "stream",
      title: "Anna",
      accounts: [],
    };
    routes["GET /api/v1/catalog/live"] = () => ({
      body: {
        section: "live",
        generated_at: "2026-01-01T00:00:00Z",
        rows: [row("followed", "Live – Gefolgt", [live])],
      },
    });
    await openLibrary("Live");
    expect(screen.getByRole("region", { name: "Live – Gefolgt" })).toHaveTextContent("Anna");
    expect(screen.queryByRole("group", { name: "Konto filtern" })).toBeNull();
  });
});
