import { DaemonClient, type PlayerTrack } from "@qouchpotato/ui-core";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TrackSelect } from "../src/TrackSelect";
import { flushAsync } from "./support/daemon-fakes";

const track = (kind: PlayerTrack["kind"], id: number, lang: string, selected = false): PlayerTrack => ({
  id,
  kind,
  title: null,
  lang,
  codec: null,
  channels: null,
  selected,
  default: false,
  forced: false,
  external: false,
});

let calls: { path: string; body: unknown }[];
let status: number;
beforeEach(() => {
  calls = [];
  status = 200;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
    const body = status === 200 ? { ok: true } : { ok: false, error: { code: "not_active", message: "Nothing" } };
    return Response.json(body, { status });
  });
});

const show = (tracks: PlayerTrack[]) =>
  render(<TrackSelect client={new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null })} tracks={tracks} />);

describe("TrackSelect", () => {
  it("is not there without a choice", () => {
    const { container } = show([track("video", 1, "und", true), track("audio", 1, "ger", true)]);
    expect(container).toBeEmptyDOMElement();
  });

  it("switches audio and turns subtitles off", async () => {
    show([track("audio", 1, "ger", true), track("audio", 2, "eng"), track("sub", 1, "ger", true)]);
    fireEvent.click(screen.getByRole("button", { name: "Englisch" }));
    fireEvent.click(screen.getByRole("button", { name: "Aus" }));
    await flushAsync();
    expect(calls).toEqual([
      { path: "/api/v1/player/tracks", body: { kind: "audio", id: 2 } },
      { path: "/api/v1/player/tracks", body: { kind: "sub", id: "no" } },
    ]);
    expect(screen.queryByRole("group", { name: "Video" })).toBeNull();
  });

  it("shows why the daemon refused", async () => {
    status = 409;
    show([track("audio", 1, "ger", true), track("audio", 2, "eng")]);
    fireEvent.click(screen.getByRole("button", { name: "Englisch" }));
    await flushAsync();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
