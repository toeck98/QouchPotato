import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { APP_LAUNCH_PATH } from "../src/ProfilePickerOverlay";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

const account = (id: string, name: string, has_pin = false) => ({
  id,
  user_id: `u-${id}`,
  name,
  color: "#3366ff",
  trailers_enabled: true,
  has_pin,
});
const profiles = {
  jellyfin_active: "bob",
  jellyfin_accounts: [account("alice", "Alice", true), account("bob", "Bob")],
};

let fakes: ReturnType<typeof installDaemonFakes>;
beforeEach(() => {
  localStorage.clear();
  fakes = installDaemonFakes(makeState({ profiles }));
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const dialog = () => screen.queryByRole("dialog", { name: "Wer schaut?" });
const launches = () => fakes.posts.filter((c) => c.url.endsWith(APP_LAUNCH_PATH)).map((c) => c.body);
const button = (name: string) => screen.getByRole("button", { name });
/** Account names also appear on the filter chips behind the overlay. */
const tile = (name: string) => within(dialog() as HTMLElement).getByRole("button", { name });
const press = async (name: string): Promise<void> => {
  fireEvent.click(button(name));
  await flushAsync();
};
const key = async (value: string): Promise<void> => {
  await act(async () => {
    fireEvent.keyDown(window, { key: value });
  });
};

async function renderApp(): Promise<void> {
  render(<App />);
  await flushAsync();
  // The accounts arrived with the state.
  await screen.findAllByText("Bob");
}

async function openByTile(): Promise<void> {
  await renderApp();
  await press("Jellyfin");
  expect(dialog()).toBeInTheDocument();
}

/** The next app-launch request answers with this error. */
function refuse(status: number, error: string): void {
  fakes.fetchMock.mockImplementationOnce(
    async () =>
      new Response(JSON.stringify({ ok: false, error, message: error }), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

describe("Launcher: „Wer schaut?“", () => {
  it("opens from the Jellyfin tile and lists the accounts, focused on the active one", async () => {
    await openByTile();
    expect(button("Alice, mit PIN")).toBeInTheDocument();
    expect(tile("Bob")).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(tile("Bob")).toHaveClass("is-focused"));
    expect(launches()).toEqual([]);
  });

  it("opens on the daemon's UI command", async () => {
    await renderApp();
    FakeWebSocket.last.serverOpen();
    FakeWebSocket.last.serverSend({ type: "UI_COMMAND", payload: { command: "open_jellyfin_profile_picker" } });
    expect(dialog()).toBeInTheDocument();
  });

  it("starts an account without PIN right away and closes", async () => {
    await openByTile();
    fireEvent.click(tile("Bob"));
    await flushAsync();
    expect(launches()).toEqual([{ account_id: "bob" }]);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("asks for the PIN, shows wrong and locked PINs, then launches", async () => {
    await openByTile();
    await press("Alice, mit PIN");
    expect(launches()).toEqual([]);
    const enter = async (digits: string) => {
      for (const digit of digits) await press(digit);
      await press("OK");
    };

    refuse(403, "invalid_pin");
    await enter("1111");
    expect(screen.getByRole("alert")).toHaveTextContent("Falsche PIN");
    expect(screen.getByLabelText("0 Ziffern eingegeben")).toBeInTheDocument();

    refuse(429, "pin_locked");
    await enter("1111");
    expect(screen.getByRole("alert")).toHaveTextContent("Zu viele Versuche");

    await press("1");
    await press("2");
    await press("Ziffer löschen");
    for (const digit of "468") await key(digit);
    await press("OK");
    expect(fakes.posts.at(-1)?.body).toEqual({ account_id: "alice", pin: "1468" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("does not submit a PIN that is too short", async () => {
    await openByTile();
    await press("Alice, mit PIN");
    for (const digit of "123") await press(digit);
    await press("OK");
    expect(launches()).toEqual([]);
  });

  it("goes back from the PIN step to the accounts, then closes", async () => {
    await openByTile();
    await press("Alice, mit PIN");
    await key("Escape");
    expect(dialog()).toBeInTheDocument();
    await key("Escape");
    expect(dialog()).toBeNull();
    // A mouse click did not move the focus: it is back where it was.
    await waitFor(() => expect(button("YouTube TV")).toHaveClass("is-focused"));
  });

  it("closes with the close button", async () => {
    await openByTile();
    await press("Profilauswahl schließen");
    expect(dialog()).toBeNull();
    expect(launches()).toEqual([]);
  });

  it("launches the tile directly with a single account", async () => {
    fakes.state = makeState({ profiles: { jellyfin_active: null, jellyfin_accounts: [account("bob", "Bob")] } });
    await renderApp();
    await press("Jellyfin");
    expect(dialog()).toBeNull();
    expect(fakes.posts.map((c) => c.body)).toEqual([{ app: "jellyfin" }]);
  });
});
