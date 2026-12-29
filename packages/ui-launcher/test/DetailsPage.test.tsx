import { act, fireEvent, render, screen } from "@testing-library/react";
import { getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { type CatalogItem, type CatalogItemDetail, DaemonClient } from "@qouchpotato/ui-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DetailsPage } from "../src/DetailsPage";
import { installCatalogRoutes, makeItem } from "./support/catalog";
import { flushAsync, installDaemonFakes } from "./support/daemon-fakes";

let routes: ReturnType<typeof installCatalogRoutes>;

beforeEach(() => {
  routes = installCatalogRoutes(installDaemonFakes());
});

async function renderDetails(preview: CatalogItem, detail?: CatalogItemDetail) {
  if (detail) routes.details[detail.id] = detail;
  const client = new DaemonClient({ baseUrl: "http://htpc.local:8080", token: null });
  const onPlay = vi.fn();
  const onClose = vi.fn();
  render(<DetailsPage item={preview} client={client} onPlay={onPlay} onClose={onClose} />);
  await flushAsync();
  await flushAsync();
  return { onPlay, onClose };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("DetailsPage", () => {
  it("shows the loaded metadata, genres, cast and media streams", async () => {
    const preview = makeItem("1");
    await renderDetails(preview, {
      ...preview,
      year: 2024,
      runtime_min: 125,
      overview: "Eine Geschichte.",
      genres: ["Drama", "Krimi"],
      directors: ["Dana Regie"],
      cast: Array.from({ length: 13 }, (_, i) => `Person ${i + 1}`),
      media_streams: [
        { type: "video", codec: "hevc" },
        { type: "audio", language: "deu", codec: "eac3", channels: 6 },
        { type: "subtitle", title: "Deutsch (SDH)" },
      ],
    } as CatalogItemDetail);

    expect(screen.getByRole("heading", { level: 1, name: "Film 1" })).toBeInTheDocument();
    expect(screen.getByTestId("item-meta")).toHaveTextContent("20242 Std. 5 Min.");
    expect(screen.getByText("Eine Geschichte.")).toBeInTheDocument();
    expect(screen.getByText("Drama, Krimi")).toBeInTheDocument();
    expect(screen.getByText("Dana Regie")).toBeInTheDocument();
    expect(screen.getByText(/^Person 1, .*Person 12 …$/)).toBeInTheDocument();
    expect(screen.getByText("HEVC")).toBeInTheDocument();
    expect(screen.getByText("DEU EAC3 5.1")).toBeInTheDocument();
    expect(screen.getByText("Deutsch (SDH)")).toBeInTheDocument();
  });

  it("focuses „Abspielen“ and offers no account choice without accounts", async () => {
    const item = makeItem("1");
    const { onPlay } = await renderDetails(item, item);
    expect(getCurrentFocusKey()).toBe("DETAILS_PLAY");
    fireEvent.click(button("Abspielen"));
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), {});
    expect(screen.queryByRole("button", { name: /Abspielen als/ })).toBeNull();
  });

  it("resumes or restarts a partly watched item", async () => {
    const item = makeItem("1", { actions: ["resume", "restart"], progress_pct: 30 });
    const { onPlay } = await renderDetails(item, item);
    fireEvent.click(button("Fortsetzen"));
    fireEvent.click(button("Von vorne"));
    expect(onPlay.mock.calls.map((c) => c[1])).toEqual([{ resume: true }, { resume: false }]);
  });

  it("offers no choice for a single account but plays as it", async () => {
    const item = makeItem("1", { accounts: [{ id: "a1", name: "Anna Berg" }] });
    const { onPlay } = await renderDetails(item, item);
    const slot = button("Abspielen als Anna Berg");
    expect(slot).toHaveAttribute("aria-disabled", "true");
    expect(slot).toHaveTextContent("AB");
    fireEvent.click(button("Abspielen"));
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), { profile: "a1" });
  });

  it("lets the user pick which account plays", async () => {
    const item = makeItem("1", {
      accounts: [
        { id: "a1", name: "Anna" },
        { id: "b2", name: "Ben" },
      ],
    });
    const { onPlay } = await renderDetails(item, item);
    fireEvent.click(button("Abspielen als Anna"));
    fireEvent.click(button("Ben"));
    await flushAsync();
    expect(button("Abspielen als Ben")).toBeInTheDocument();
    fireEvent.click(button("Abspielen"));
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), { profile: "b2" });
  });

  const streams = [
    { type: "Audio", index: 1, title: "Deutsch", is_default: true },
    { type: "Audio", index: 2, title: "Englisch" },
    { type: "Subtitle", index: 3, title: "Deutsch SDH" },
  ];

  const enter = async (focusKey: string) => {
    await act(async () => {
      await setFocus(focusKey);
    });
    fireEvent.keyDown(window, { key: "Enter", keyCode: 13 });
    fireEvent.keyUp(window, { key: "Enter", keyCode: 13 });
    await flushAsync();
  };

  it("picks audio and subtitles with the D-pad before playing", async () => {
    const item = makeItem("1");
    const { onPlay } = await renderDetails(item, { ...item, media_streams: streams });
    expect(getCurrentFocusKey()).toBe("DETAILS_PLAY");
    expect(button("Ton: Deutsch")).toBeInTheDocument();
    expect(button("Untertitel: Aus")).toBeInTheDocument();

    await enter("DETAILS_TRACK_audio");
    await enter("DETAILS_TRACK_audio_2");
    expect(getCurrentFocusKey()).toBe("DETAILS_TRACK_audio");
    expect(button("Ton: Englisch")).toBeInTheDocument();
    await enter("DETAILS_TRACK_subtitle");
    await enter("DETAILS_TRACK_subtitle_3");
    expect(button("Untertitel: Deutsch SDH")).toBeInTheDocument();
    await enter("DETAILS_TRACK_subtitle");
    await enter("DETAILS_TRACK_subtitle_-1");

    await enter("DETAILS_PLAY");
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), {
      audioTrackIndex: 2,
      subtitleTrackIndex: -1,
    });
  });

  it("sends nothing untouched, and names the episode a series pick was made for", async () => {
    const item = makeItem("1", { kind: "series" });
    const { onPlay } = await renderDetails(item, { ...item, media_item_id: "jf:e1", media_streams: streams });
    await enter("DETAILS_PLAY");
    await enter("DETAILS_TRACK_audio");
    await enter("DETAILS_TRACK_audio_2");
    await enter("DETAILS_PLAY");
    expect(onPlay.mock.calls.map((c) => c[1])).toEqual([{}, { audioTrackIndex: 2, mediaItemId: "jf:e1" }]);
  });

  it("offers no track choice without one", async () => {
    const item = makeItem("1");
    await renderDetails(item, { ...item, media_streams: [{ type: "Audio", index: 1, title: "Deutsch" }] });
    expect(screen.queryByRole("button", { name: /^(Ton|Untertitel):/ })).toBeNull();
  });

  it("keeps the preview for unknown items and closes with „Zurück“", async () => {
    const { onClose } = await renderDetails(makeItem("9"));
    expect(screen.getByRole("heading", { level: 1, name: "Film 9" })).toBeInTheDocument();
    fireEvent.click(button("Zurück"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
