import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type DaemonApi, DaemonClient } from "@qouchpotato/ui-core";
import { init } from "@noriginmedia/norigin-spatial-navigation";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIREWALL_DISMISSED_KEY } from "../src/LanFirewallNotice";

/** The launcher on the TV runs on `http://127.0.0.1:8080`: QR code and text need an address that a phone can reach. */

const daemonUrl = vi.hoisted(() => ({ value: "http://127.0.0.1:8080" }));
vi.mock("../src/useDaemon", () => ({
  get DAEMON_URL() {
    return daemonUrl.value;
  },
}));
const { PairPhoneOverlay } = await import("../src/PairPhoneOverlay");

const LAN = "http://192.168.1.20:8080/remote";
type Reply = { status?: number; body: unknown };
let session: Record<string, unknown>;
let firewall: Reply;
let allow: () => Promise<Reply> | Reply;
let allowed = 0;
let starts = 0;

function daemon(): DaemonApi {
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const reply = async (): Promise<Reply> => {
      if (path === "/api/v1/capabilities") return { body: { features: { pairing: true } } };
      if (path === "/api/v1/pairing/devices") return { body: { ok: true, devices: [] } };
      if (path === "/api/v1/pairing/start") {
        starts++;
        const expires_at = new Date(Date.now() + 120_000).toISOString();
        return { body: { ok: true, code: "042917", expires_at, ttl_s: 120, max_attempts: 5, ...session } };
      }
      if (path === "/api/v1/pairing/firewall") {
        if (init?.method !== "POST") return firewall;
        allowed++;
        return allow();
      }
      return { status: 404, body: { ok: false, error: "not_found" } };
    };
    const { status = 200, body } = await reply();
    return new Response(JSON.stringify(body), { status });
  };
  const client = new DaemonClient({ baseUrl: daemonUrl.value, token: "tv", fetch: fetchMock as typeof fetch });
  return { client, token: "tv" } as unknown as DaemonApi;
}

beforeEach(() => {
  init();
  localStorage.clear();
  daemonUrl.value = "http://127.0.0.1:8080";
  session = { remote_url: LAN, remote_urls: [LAN, "http://htpc.local:8080/remote"] };
  firewall = { body: { ok: true, status: "active", method: "broker" } };
  allow = () => ({ body: { ok: true, status: "active", method: "broker" } });
  allowed = 0;
  starts = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const onClose = vi.fn();
async function open(): Promise<void> {
  onClose.mockClear();
  render(<PairPhoneOverlay daemon={daemon()} onClose={onClose} />);
  await waitFor(() => expect(screen.getByTestId("pair-code")).toHaveTextContent("042917"));
}
const notice = () => screen.queryByRole("region", { name: "Windows-Firewall" });
const allowButton = () => screen.getByRole("button", { name: "Firewall freigeben" });

describe("address of the mobile remote", () => {
  it("uses the LAN address of the daemon for QR code and text", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL");
    await open();
    expect(screen.getByText(LAN)).toBeInTheDocument();
    expect(screen.getByText("http://htpc.local:8080/remote")).toBeInTheDocument();
    await waitFor(() => expect(qr.mock.calls.map((c) => c[0])).toEqual([`${LAN}?pair=042917`]));
    expect(screen.getByRole("dialog").textContent).not.toContain("127.0.0.1");
  });

  it("keeps the address the launcher was opened with if it is not loopback", async () => {
    daemonUrl.value = "https://tv.example.org";
    await open();
    expect(screen.getByText("https://tv.example.org/remote")).toBeInTheDocument();
    expect(screen.queryByText(LAN)).toBeNull();
  });

  it("says so if only this PC can reach the daemon", async () => {
    session = { remote_url: null, remote_urls: [] };
    firewall = { body: { ok: true, status: "missing", method: "broker" } };
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent("nur auf diesem PC erreichbar");
    expect(screen.queryByAltText("QR-Code Mobile Remote")).toBeNull();
    expect(notice()).toBeNull();
  });
});

describe("Windows firewall on first use", () => {
  beforeEach(() => {
    firewall = { body: { ok: true, status: "missing", method: "broker" } };
  });

  it("opens it only at the press of a button and confirms", async () => {
    await open();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(allowed).toBe(0);
    fireEvent.click(allowButton());
    await waitFor(() => expect(screen.getByText("Firewall freigegeben")).toBeInTheDocument());
    expect(allowed).toBe(1);
    expect(notice()).toBeNull();
  });

  it("shows why it failed and can be tried again", async () => {
    firewall = { body: { ok: true, status: "missing", method: "uac" } };
    const message = "Die Windows-Abfrage (UAC) wurde abgelehnt.";
    allow = () => ({ status: 409, body: { ok: false, error: "firewall_declined", message } });
    await open();
    await waitFor(() => expect(notice()).toHaveTextContent("Maus oder Tastatur"));
    fireEvent.click(allowButton());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(message));
    expect(allowButton()).not.toHaveAttribute("aria-disabled");
  });

  it("remembers 'Nicht jetzt' and keeps a short way back", async () => {
    await open();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Firewall nicht jetzt freigeben" }));
    expect(localStorage.getItem(FIREWALL_DISMISSED_KEY)).toBe("1");
    expect(notice()).not.toHaveTextContent("Die Freigabe gilt nur");
    expect(screen.queryByRole("button", { name: "Firewall nicht jetzt freigeben" })).toBeNull();
    fireEvent.click(allowButton());
    await waitFor(() => expect(screen.getByText("Firewall freigegeben")).toBeInTheDocument());
    expect(localStorage.getItem(FIREWALL_DISMISSED_KEY)).toBeNull();
  });

  it.each([
    { body: { ok: true, status: "active", method: "broker" } },
    { body: { ok: true, status: "unsupported", method: null } },
    { body: { ok: true } },
    { status: 404, body: { ok: false, error: "not_found" } },
  ])("shows nothing for %j", async (reply) => {
    firewall = reply;
    await open();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notice()).toBeNull();
    expect(screen.queryByText(/Firewall/)).toBeNull();
  });

  it("mentions an unknown state", async () => {
    firewall = { body: { ok: true, status: "unknown", method: "broker" } };
    await open();
    await waitFor(() => expect(screen.getByText(/Windows-Firewall ist nicht bekannt/)).toBeInTheDocument());
  });

  it("stays open with a new code while Windows waits for an answer", async () => {
    session = { ...session, expires_at: new Date(Date.now() + 300).toISOString() };
    let answer: (reply: Reply) => void = () => undefined;
    allow = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await open();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    session = { remote_url: LAN };
    fireEvent.click(allowButton());
    await waitFor(() => expect(starts).toBe(2));
    expect(onClose).not.toHaveBeenCalled();
    answer({ status: 409, body: { ok: false, error: "firewall_failed", message: "Ging nicht." } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Ging nicht."));
  });
});
