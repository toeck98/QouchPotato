import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { TOKEN_STORAGE_KEY } from "../src/useDaemon";
import { FakeWebSocket, flushAsync, installDaemonFakes, makeState } from "./support/daemon-fakes";

/**
 * PR 10: the remote pairs with a one-time 6-digit code – automatically from the launcher's QR code (`?pair=`,
 * scrubbed from the URL right away) or typed in manually when the daemon rejects the token.
 */

const ORIGIN = "http://htpc.local:8080";
// Runtime-built synthetic device token (no realistic secret literal in the repository).
const DEVICE_TOKEN = ["device", "token", "abc"].join("-");
let completeResponse: () => Response;
let fakes: ReturnType<typeof installDaemonFakes>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const paired = () =>
  json(
    { ok: true, device_id: "d1", token: DEVICE_TOKEN, role: "device", name: "iPhone", created_at: "2026-01-01" },
    201,
  );

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/remote/");
  completeResponse = paired;
  fakes = installDaemonFakes();
  fakes.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace(ORIGIN, "");
    const method = init?.method ?? "GET";
    fakes.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/v1/pairing/complete") return completeResponse();
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (auth !== `Bearer ${DEVICE_TOKEN}`) return json({ ok: false, error: "unauthorized" }, 401);
    if (url === "/api/v1/state") return json(makeState());
    return json({ ok: true });
  });
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  window.history.replaceState(null, "", "/remote/");
});

const completeCalls = () => fakes.calls.filter((c) => c.url === "/api/v1/pairing/complete");

describe("Remote: ?pair=<code> from the QR code", () => {
  it("scrubs the code from the URL before the exchange, stores the device token and connects with it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    completeResponse = paired;
    const original = fakes.fetchMock.getMockImplementation();
    fakes.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/v1/pairing/complete")) await gate;
      return (original as NonNullable<typeof original>)(input, init);
    });
    window.history.replaceState(null, "", "/remote/?pair=042917&lang=de#top");
    render(<App />);
    // Scrubbed immediately – while the exchange is still in flight.
    expect(window.location.search).toBe("?lang=de");
    expect(window.location.hash).toBe("#top");
    expect(screen.getByRole("status")).toHaveTextContent("Kopplung läuft");
    expect(FakeWebSocket.instances).toEqual([]);

    await act(async () => {
      release();
    });
    await flushAsync();
    expect(completeCalls()).toHaveLength(1);
    expect(completeCalls()[0]?.body).toEqual({ code: "042917", device_name: expect.any(String), role: "device" });
    const init = fakes.fetchMock.mock.calls.find(([u]) => String(u).endsWith("/pairing/complete"))?.[1];
    expect(init).toBeDefined();
    expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBeUndefined();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(DEVICE_TOKEN);
    await waitFor(() => expect(FakeWebSocket.last.url).toBe(`ws://htpc.local:8080/ws?token=${DEVICE_TOKEN}`));
    await waitFor(() => expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "Mit dem TV koppeln" })).toBeNull();
  });

  it("exchanges the code only once (StrictMode-safe) and ignores malformed codes", async () => {
    const { StrictMode } = await import("react");
    window.history.replaceState(null, "", "/remote/?pair=123456");
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    await flushAsync();
    await waitFor(() => expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(DEVICE_TOKEN));
    expect(completeCalls()).toHaveLength(1);

    window.history.replaceState(null, "", "/remote/?pair=12ab");
    fakes.calls.length = 0;
    render(<App />);
    await flushAsync();
    expect(completeCalls()).toHaveLength(0);
    expect(window.location.search).toBe("");
  });

  it("a failed exchange shows the pairing form with the reason", async () => {
    completeResponse = () =>
      json({ ok: false, error: "invalid_code", message: "x", details: { remaining_attempts: 4 } }, 401);
    window.history.replaceState(null, "", "/remote/?pair=000000");
    render(<App />);
    await flushAsync();
    const form = await screen.findByRole("region", { name: "Mit dem TV koppeln" });
    expect(form).toHaveTextContent("Falscher Code – noch 4 Versuche");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(window.location.search).toBe("");
  });
});

describe("Remote: manual 6-digit pairing", () => {
  async function renderUnpaired() {
    render(<App />);
    await flushAsync();
    return screen.findByRole("region", { name: "Mit dem TV koppeln" });
  }

  it("shows the form when the daemon answers 401 and hides the remote controls", async () => {
    await renderUnpaired();
    expect(screen.queryByRole("button", { name: "OK" })).toBeNull();
    expect(screen.getByLabelText("Kopplungscode")).toBeInTheDocument();
    expect(screen.getByLabelText("Gerätename")).toHaveValue("Smartphone");
  });

  it("accepts digits only and enables 'Koppeln' at exactly 6 digits", async () => {
    await renderUnpaired();
    const input = screen.getByLabelText("Kopplungscode");
    const button = screen.getByRole("button", { name: "Koppeln" });
    fireEvent.change(input, { target: { value: "12a3-45" } });
    expect(input).toHaveValue("12345");
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: "1234567" } });
    expect(input).toHaveValue("123456");
    expect(button).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Gerätename"), { target: { value: "  " } });
    expect(button).toBeDisabled();
  });

  it("pairs, stores the device token and reconnects the remote with it", async () => {
    await renderUnpaired();
    const sockets = FakeWebSocket.instances.length;
    fireEvent.change(screen.getByLabelText("Kopplungscode"), { target: { value: "654321" } });
    fireEvent.change(screen.getByLabelText("Gerätename"), { target: { value: "Küchen-Tablet" } });
    fireEvent.click(screen.getByRole("button", { name: "Koppeln" }));
    await flushAsync();
    expect(completeCalls().map((c) => c.body)).toEqual([
      { code: "654321", device_name: "Küchen-Tablet", role: "device" },
    ]);
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(DEVICE_TOKEN);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(sockets));
    expect(FakeWebSocket.last.url).toBe(`ws://htpc.local:8080/ws?token=${DEVICE_TOKEN}`);
    await waitFor(() => expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "Mit dem TV koppeln" })).toBeNull();
  });

  it.each([
    [() => json({ ok: false, error: "invalid_code", details: { remaining_attempts: 1 } }, 401), "noch 1 Versuch"],
    [() => json({ ok: false, error: "invalid_code" }, 401), "ungültig oder abgelaufen"],
    [() => json({ ok: false, error: "pairing_locked" }, 429), "Zu viele Fehlversuche"],
    [() => json({ ok: false, error: "rate_limited" }, 429), "bitte kurz warten"],
  ])("explains failures (%#) and clears the code field", async (response, text) => {
    completeResponse = response;
    const form = await renderUnpaired();
    fireEvent.change(screen.getByLabelText("Kopplungscode"), { target: { value: "111111" } });
    fireEvent.click(screen.getByRole("button", { name: "Koppeln" }));
    await waitFor(() => expect(within(form).getByRole("alert")).toHaveTextContent(text));
    expect(screen.getByLabelText("Kopplungscode")).toHaveValue("");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("shows the form after the daemon revoked the token (BYE token_revoked)", async () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, DEVICE_TOKEN);
    render(<App />);
    await flushAsync();
    expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    ws.serverSend({ type: "BYE", reason: "token_revoked", message: "device pairing revoked" });
    expect(await screen.findByRole("region", { name: "Mit dem TV koppeln" })).toBeInTheDocument();
  });
});
