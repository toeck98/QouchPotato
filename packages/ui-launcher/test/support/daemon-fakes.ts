import { act } from "@testing-library/react";
import type { CapabilitiesResponse, Settings } from "@qouchpotato/ui-core";
import { vi } from "vitest";
import type { SystemState } from "../../src/types";

/** Capabilities of a system install with broker, without the native helper (PR 12 `CapabilityProbe`). */
export function makeCapabilities(patch: Partial<CapabilitiesResponse> = {}): CapabilitiesResponse {
  return {
    protocol_version: 2,
    instance_id: "11111111-1111-4111-8111-111111111111",
    version: "0.3.0",
    install_mode: "system",
    platform: "win32",
    auth_required: true,
    features: {
      pairing: true,
      self_update: true,
      broker: true,
      trailers: false,
      immich: false,
      ambient: false,
      ytmusic: false,
      twitch: false,
    },
    capabilities: {
      pairing: { available: true, source: "daemon" },
      vpn: {
        available: true,
        degraded: true,
        reason: "QouchPotatoBroker nicht erreichbar – VPN über die NordVPN-App",
        source: "nordvpn_cli",
      },
      self_update: { available: true, source: "broker" },
      smtc: {
        available: false,
        reason: "Windows-Hilfsprogramm (qp-winhelper) nicht erreichbar",
        source: "win_helper",
      },
    },
    ...patch,
  };
}

/** Protocol v2 control frames the shared client sends on its own (handshake/resync), not UI commands. */
const PROTOCOL_FRAMES = new Set(["HELLO", "SUBSCRIBE", "PING", "UI_READY"]);

/** Controllable stand-in for the browser WebSocket (the "server side" is driven by the test). */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  /** Every frame the client sent, including the protocol v2 handshake (HELLO / SUBSCRIBE). */
  readonly rawSent: string[] = [];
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
    this.rawSent.push(data);
  }

  /** Frames sent by the UI (commands) – the protocol handshake is filtered out. */
  get sent(): string[] {
    return this.rawSent.filter((s) => !PROTOCOL_FRAMES.has((JSON.parse(s) as { type?: string }).type ?? ""));
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }

  /** Parsed client → daemon messages. */
  get messages(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }

  // ---- server side ----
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
  serverError(): void {
    act(() => this.onerror?.({}));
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
    },
    ambilight: {
      reachable: true,
      enabled: true,
      grabber_active: true,
      brightness: 80,
      mode: "ambilight",
      active_effect: null,
      effects: [],
      color_rgb: null,
    },
    ...patch,
  };
}

export interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

/**
 * Installs fetch + WebSocket fakes. GET /api/v1/state answers with `state()`, POSTs answer `{ok:true}`.
 * Set `offline = true` to make every request reject like an unreachable daemon.
 */
export function installDaemonFakes(initial: SystemState = makeState()) {
  FakeWebSocket.instances = [];
  const ctx = {
    state: initial,
    /** Served by GET /api/v1/capabilities when set (otherwise `{ ok: true }` like every other route). */
    capabilities: null as CapabilitiesResponse | null,
    /** Served by GET /api/v1/settings when set. */
    settings: null as Settings | null,
    offline: false,
    calls: [] as FetchCall[],
    get posts(): FetchCall[] {
      return ctx.calls.filter((c) => c.method === "POST");
    },
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    ctx.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (ctx.offline) throw new TypeError("Failed to fetch");
    const body =
      method === "GET" && url.endsWith("/api/v1/state")
        ? ctx.state
        : method === "GET" && url.endsWith("/api/v1/capabilities") && ctx.capabilities
          ? ctx.capabilities
          : method === "GET" && url.endsWith("/api/v1/settings") && ctx.settings
            ? { ok: true, settings: ctx.settings }
            : { ok: true };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  return Object.assign(ctx, { fetchMock });
}

/** Lets pending fetch promises resolve inside act(). */
export async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}
