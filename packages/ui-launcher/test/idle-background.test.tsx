import { DaemonClient, DEFAULT_UI_SETTINGS, type Settings, useSettings } from "@qouchpotato/ui-core";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IdleBackground, type IdleBackgroundProps } from "../src/IdleBackground";
import { SettingsPage } from "../src/SettingsPage";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";

const PICTURE = "/img/v1/background/berge.jpg?exp=1&sig=x";
let requests: string[];
let settings: Settings;
let patches: unknown[];
let slides: { id: string; url: string }[];

beforeEach(() => {
  installDaemonFakes();
  requests = [];
  patches = [];
  slides = [{ id: "a", url: "/img/v1/immich/a?exp=1&sig=x" }];
  settings = { ui: { ...DEFAULT_UI_SETTINGS }, immich: { enabled: false } } as unknown as Settings;
  const base = fetch;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/v1/backgrounds") {
      return json({ ok: true, directory: "C:\\QP\\backgrounds", images: [{ name: "berge.jpg", url: PICTURE }] });
    }
    if (path === "/api/v1/photos/playlist") return json({ ok: true, slides, cursor: null, total: slides.length });
    if (path === "/api/v1/settings") {
      if (init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as { ui: Partial<Settings["ui"]> };
        patches.push(patch);
        settings = { ...settings, ui: { ...settings.ui, ...patch.ui } };
      }
      return json({ ok: true, settings });
    }
    return base(input, init);
  });
});

const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
const loads = vi.fn(async (_url: string) => {});

async function settle() {
  await flushAsync();
  await flushAsync();
}

function view(props: Partial<IdleBackgroundProps>) {
  const all: IdleBackgroundProps = {
    client,
    mode: "default",
    image: "",
    immich: false,
    visible: true,
    paused: false,
    load: loads,
    ...props,
  };
  return <IdleBackground {...all} />;
}

const shown = () => screen.queryByTestId("idle-background");
const sources = () => [...(shown()?.querySelectorAll("img") ?? [])].map((i) => i.getAttribute("src"));

describe("IdleBackground", () => {
  it("stays dark by default and asks for nothing", async () => {
    render(view({ immich: true }));
    await settle();
    expect(shown()).toBeNull();
    expect(requests).toEqual([]);
  });

  it("shows the chosen picture and fades it out for a selected title", async () => {
    const { rerender } = render(view({ mode: "static", image: "berge.jpg" }));
    await settle();
    expect(sources()).toEqual([PICTURE]);
    expect(shown()?.style.opacity).toBe("1");
    rerender(view({ mode: "static", image: "berge.jpg", visible: false }));
    expect(shown()?.style.opacity).toBe("0");
    rerender(view({ mode: "default" }));
    expect(shown()).toBeNull();
  });

  it("falls back to dark for a picture that is gone or does not load", async () => {
    const { rerender } = render(view({ mode: "static", image: "weg.jpg" }));
    await settle();
    expect(shown()).toBeNull();
    rerender(view({ mode: "static", image: "berge.jpg", load: () => Promise.reject(new Error("broken")) }));
    await settle();
    expect(shown()).toBeNull();
  });

  it("shows photos of Immich, only if it is set up and the launcher is seen", async () => {
    const { rerender } = render(view({ mode: "immich" }));
    await settle();
    rerender(view({ mode: "immich", immich: true, paused: true }));
    await settle();
    expect(requests).toEqual([]);
    rerender(view({ mode: "immich", immich: true }));
    await settle();
    expect(sources()).toEqual([slides[0]?.url]);
    // A pause keeps the picture.
    rerender(view({ mode: "immich", immich: true, paused: true }));
    expect(sources()).toEqual([slides[0]?.url]);
  });

  it("stays dark without photos", async () => {
    slides = [];
    render(view({ mode: "immich", immich: true }));
    await settle();
    expect(shown()).toBeNull();
  });
});

describe("background settings", () => {
  function Page() {
    return <SettingsPage client={client} store={useSettings(client)} />;
  }

  it("picks a mode and a picture and resets it", async () => {
    render(<Page />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Eigenes Bild" }));
    await settle();
    expect(screen.getByText(/C:\\QP\\backgrounds/)).toBeTruthy();
    fireEvent.click(screen.getByText("berge.jpg"));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Zurücksetzen" }));
    await settle();
    expect(patches).toEqual([
      { ui: { idle_background: "static" } },
      { ui: { idle_background_image: "berge.jpg" } },
      { ui: { idle_background_image: "" } },
    ]);
  });

  it("says why the slideshow stays dark without Immich", async () => {
    render(<Page />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Immich-Diashow" }));
    await settle();
    expect(screen.getByText(/Immich ist nicht verbunden/)).toBeTruthy();
  });
});
