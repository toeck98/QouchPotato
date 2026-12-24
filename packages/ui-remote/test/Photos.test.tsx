import { DaemonClient } from "@qouchpotato/ui-core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhotosSection } from "../src/Photos";
import type { SystemState } from "../src/types";
import { flushAsync, makeState } from "./support/daemon-fakes";

let calls: { path: string; body: unknown }[];
let connected: boolean;
let refuse: boolean;
beforeEach(() => {
  calls = [];
  connected = true;
  refuse = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "POST") {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      if (refuse) {
        return new Response(JSON.stringify({ ok: false, error: "busy", message: "Es läuft ein Spiel." }), {
          status: 409,
        });
      }
    }
    const immich = {
      state: connected ? "ready" : "off",
      server_url: "http://immich.local",
      version: null,
      photos: 1,
      error: null,
    };
    const albums = [{ id: "a", name: "Urlaub", count: 3, selected: false, cover_url: null }];
    return new Response(JSON.stringify(path.endsWith("/albums") ? { ok: true, albums } : { ok: true, immich }));
  });
});

const ambient = (active: boolean): Partial<SystemState> => ({
  ambient: { active, reason: active ? "manual" : null, since: null, inhibited_by: [] },
});
async function renderCard(patch: Partial<SystemState>) {
  const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
  render(<PhotosSection client={client} state={makeState(patch)} />);
  await flushAsync();
  await flushAsync();
}
async function press(name: string | RegExp) {
  await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
  await flushAsync();
}

describe("Remote: screensaver card", () => {
  it("is hidden with a daemon that has no screensaver", async () => {
    await renderCard({});
    expect(screen.queryByText("Bildschirmschoner")).toBeNull();
  });

  it("starts it and chooses albums", async () => {
    await renderCard(ambient(false));
    expect(screen.getByText("1 Foto")).toBeInTheDocument();
    await press("Starten");
    await press("Alben wählen");
    await press(/Urlaub/);
    expect(calls).toEqual([
      { path: "/api/v1/ambient", body: { action: "start" } },
      { path: "/api/v1/immich/selection", body: { album_ids: ["a"] } },
    ]);
    expect(screen.getByRole("button", { name: /Urlaub/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("ends it, and says why something was refused", async () => {
    connected = false;
    refuse = true;
    await renderCard(ambient(true));
    expect(screen.getByText(/Zeigt die Uhrzeit/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Alben wählen" })).toBeNull();
    await press("Beenden");
    expect(calls).toEqual([{ path: "/api/v1/ambient", body: { action: "stop" } }]);
    expect(screen.getByRole("alert")).toHaveTextContent("Es läuft ein Spiel.");
  });
});
