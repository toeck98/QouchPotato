import { DaemonClient, metaParts, TWITCH_LOGIN_POLL_MS, type TwitchStatus, useSettings } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../src/SettingsPage";
import { installCatalogRoutes, makeItem } from "./support/catalog";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";

const CLIENT = "a".repeat(30);
const OFF: TwitchStatus = { state: "off", client_id: "", user_name: null, login: null, error: null };
const READY: TwitchStatus = { ...OFF, state: "ready", client_id: CLIENT, user_name: "Anna_TV" };
const PENDING: TwitchStatus = {
  ...OFF,
  state: "pending",
  login: {
    user_code: "ABCDEFGH",
    verification_uri: "https://www.twitch.tv/activate",
    expires_at: "2026-12-24T12:30:00Z",
  },
};

let status: TwitchStatus | null;
let calls: { path: string; body: unknown }[];

beforeEach(() => {
  installCatalogRoutes(installDaemonFakes());
  status = OFF;
  calls = [];
  const base = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (!path.startsWith("/api/v1/twitch")) return base(input, init);
    if (!status) return Response.json({ error: "not_found" }, { status: 404 });
    if (init?.method && init.method !== "GET") {
      calls.push({ path: `${init.method} ${path}`, body: init.body ? JSON.parse(String(init.body)) : undefined });
      status = init.method === "POST" ? PENDING : OFF;
    }
    return Response.json({ ok: true, twitch: status });
  });
});
afterEach(() => vi.useRealTimers());

function Page({ client }: { client: DaemonClient }) {
  const store = useSettings(client);
  return <SettingsPage client={client} store={store} initialTab="twitch" />;
}
async function open() {
  render(<Page client={new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null })} />);
  await flushAsync();
  await flushAsync();
}
async function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  await flushAsync();
}

describe("Twitch settings", () => {
  it("signs in with a code and out again", async () => {
    await open();
    expect(screen.getByRole("button", { name: "Anmelden" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(screen.getByRole("textbox", { name: "Client-ID" }), { target: { value: ` ${CLIENT} ` } });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Anmelden" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(calls).toEqual([{ path: "POST /api/v1/twitch/auth/device", body: { client_id: CLIENT } }]);
    expect(screen.getByLabelText("Twitch-Code")).toHaveTextContent("ABCDEFGH");
    status = READY;
    await act(() => vi.advanceTimersByTimeAsync(TWITCH_LOGIN_POLL_MS));
    vi.useRealTimers();
    expect(screen.getByText("Angemeldet als Anna_TV")).toBeInTheDocument();
    await press("Abmelden");
    expect(calls).toHaveLength(1);
    await press("Wirklich abmelden?");
    expect(calls[1]?.path).toBe("DELETE /api/v1/twitch/auth");
  });

  it("cancels a login", async () => {
    status = PENDING;
    await open();
    await press("Abbrechen");
    expect(calls[0]?.path).toBe("DELETE /api/v1/twitch/auth/device");
    expect(screen.getByRole("button", { name: "Anmelden" })).toBeInTheDocument();
  });

  it("hides the chat", async () => {
    status = { ...READY, chat: true };
    await open();
    await press("Aus");
    expect(calls).toEqual([{ path: "POST /api/v1/twitch/chat", body: { enabled: false } }]);
  });

  it("chooses the player and says where the chat is shown", async () => {
    status = { ...READY, chat: true, player: "embed" };
    await open();
    expect(screen.queryByText("Den Chat gibt es nur im Embed-Modus.")).not.toBeInTheDocument();
    await press("mpv (ohne Maus)");
    expect(calls).toEqual([{ path: "POST /api/v1/twitch/player", body: { mode: "mpv" } }]);
  });

  it("points out that mpv shows no chat", async () => {
    status = { ...READY, chat: true, player: "mpv" };
    await open();
    expect(screen.getByText("Den Chat gibt es nur im Embed-Modus.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "mpv (ohne Maus)" })).toHaveAttribute("aria-pressed", "true");
  });

  it("says what is wrong with the account", async () => {
    status = { ...OFF, state: "error", client_id: CLIENT, error: { code: "login_expired", message: "Abgelaufen." } };
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent("Abgelaufen.");
    expect(screen.getByRole("textbox", { name: "Client-ID" })).toHaveValue(CLIENT);
  });

  it("copes with a daemon without Twitch", async () => {
    status = null;
    await open();
    expect(screen.getByText("Twitch ist gerade nicht verfügbar.")).toBeInTheDocument();
  });
});

it("shows viewers and duration of a live stream", () => {
  const started_at = new Date(Date.now() - 125 * 60_000).toISOString();
  const live = makeItem("x", { kind: "stream", meta: { viewers: 12_345, started_at } });
  expect(metaParts(live)).toEqual(["12.345 Zuschauer", "seit 2 Std. 5 Min."]);
  expect(metaParts(makeItem("y", { kind: "stream" }))).toEqual([]);
});
