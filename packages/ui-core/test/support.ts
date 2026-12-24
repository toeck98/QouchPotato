import type { SystemState } from "@qouchpotato/protocol";
import { act } from "@testing-library/react";
import { vi } from "vitest";

/** Controllable stand-in for the browser WebSocket; the "server side" is driven by the test. */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  static get last(): FakeWebSocket {
    const ws = FakeWebSocket.instances.at(-1);
    if (!ws) throw new Error("no WebSocket was created");
    return ws;
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("InvalidStateError: socket is not open");
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }

  get messages(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }

  serverOpen(): void {
    act(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({});
    });
  }
  serverSend(data: unknown): void {
    act(() => {
      this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
    });
  }
  serverClose(): void {
    act(() => this.close());
  }
}

export function makeState(patch: Partial<SystemState> = {}): SystemState {
  return {
    active_app: "launcher",
    tv_cec_connected: true,
    media: {
      state: "idle",
      title: null,
      artist_or_series: null,
      position_sec: 0,
      duration_sec: 0,
      position_at: null,
      playback_rate: 0,
      source: "none",
    },
    vpn: {
      connected: false,
      provider: "nordvpn",
      mode: "wireguard_service",
      country: null,
      city: null,
      ip: null,
      isp: null,
      countries: ["Germany", "Austria"],
    },
    ambilight: {
      reachable: true,
      enabled: true,
      grabber_active: true,
      brightness: 80,
      mode: "ambilight",
      active_effect: null,
      effects: ["Rainbow Swirl"],
      color_rgb: null,
    },
    bluetooth: { available: true, powered: true, scanning: false, devices: [] },
    ...patch,
  };
}

export const capabilities = {
  protocol_version: 2,
  instance_id: "22222222-2222-4222-8222-222222222222",
  version: "0.2.2",
  install_mode: "user" as const,
  platform: "win32",
  auth_required: true,
  features: {
    pairing: false,
    self_update: false,
    broker: false,
    trailers: false,
    immich: false,
    ambient: false,
    ytmusic: false,
    twitch: false,
  },
};

/** fetch fake: GET /api/v1/state → `state`, GET /api/v1/capabilities → `capabilities`, POSTs → `{ ok: true }`. */
export function installFakes(state: SystemState = makeState()) {
  FakeWebSocket.instances = [];
  const ctx = { state, offline: false };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (ctx.offline) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const body =
      method !== "GET"
        ? { ok: true }
        : url.endsWith("/api/v1/state")
          ? ctx.state
          : url.endsWith("/api/v1/capabilities")
            ? capabilities
            : { ok: false, error: "not_found", message: "nope" };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  return Object.assign(ctx, { fetchMock });
}

export async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}
