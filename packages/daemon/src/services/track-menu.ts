import { hasTrackChoice, type PlayerTrack, type TrackSelection, trackLabel } from "@qouchpotato/protocol";

/**
 * The track menu mpv shows on top of the video (`show-text`): a cursor over the video, audio and subtitle tracks,
 * driven by the arrow, OK and back keys of the remote. Pure state; the player host talks to mpv.
 */

/** Lines that fit on the OSD besides title and hint. */
const VISIBLE_LINES = 11;

const SECTIONS = [
  { kind: "audio", title: "Ton" },
  { kind: "sub", title: "Untertitel" },
  { kind: "video", title: "Video" },
] as const;

interface Entry {
  selection: TrackSelection;
  section: string;
  label: string;
  selected: boolean;
}

/** `show-text` may expand `${…}`, and a title is one line. */
const plain = (text: string): string => text.replaceAll("$", "").replace(/\s+/g, " ").slice(0, 60);

function entriesOf(tracks: readonly PlayerTrack[]): Entry[] {
  return SECTIONS.flatMap(({ kind, title }) => {
    const own = tracks.filter((t) => t.kind === kind);
    if (own.length === 0 || (kind === "video" && own.length < 2)) return [];
    const entries: Entry[] = own.map((t) => ({
      selection: { kind, id: t.id },
      section: title,
      label: plain(trackLabel(t)),
      selected: t.selected,
    }));
    if (kind === "sub") {
      const off = !own.some((t) => t.selected);
      entries.unshift({ selection: { kind, id: "no" }, section: title, label: "Aus", selected: off });
    }
    return entries;
  });
}

export class TrackMenu {
  private entries: Entry[] = [];
  private cursor = 0;
  private visible = false;

  get isOpen(): boolean {
    return this.visible;
  }

  /** `false`: there is nothing to choose from, the menu stays closed. */
  open(tracks: readonly PlayerTrack[]): boolean {
    if (!hasTrackChoice(tracks)) return false;
    this.entries = entriesOf(tracks);
    this.cursor = Math.max(
      0,
      this.entries.findIndex((e) => e.selected),
    );
    this.visible = true;
    return true;
  }

  close(): void {
    this.visible = false;
  }

  /** New track list or selection; the cursor stays on its entry. */
  update(tracks: readonly PlayerTrack[]): void {
    if (!this.visible) return;
    const current = this.selection();
    this.entries = entriesOf(tracks);
    const same = this.entries.findIndex(
      (e) => e.selection.kind === current?.kind && e.selection.id === current.id,
    );
    this.cursor = same >= 0 ? same : Math.min(this.cursor, Math.max(0, this.entries.length - 1));
  }

  move(step: 1 | -1): void {
    const length = this.entries.length;
    if (length > 0) this.cursor = (this.cursor + step + length) % length;
  }

  selection(): TrackSelection | null {
    return this.entries[this.cursor]?.selection ?? null;
  }

  render(): string {
    const lines: string[] = [];
    let cursorLine = 0;
    let section = "";
    for (const [index, entry] of this.entries.entries()) {
      if (entry.section !== section) {
        section = entry.section;
        lines.push(section);
      }
      if (index === this.cursor) cursorLine = lines.length;
      lines.push(`${index === this.cursor ? "►" : "    "} ${entry.selected ? "●" : "○"} ${entry.label}`);
    }
    const start = Math.max(0, Math.min(cursorLine - Math.floor(VISIBLE_LINES / 2), lines.length - VISIBLE_LINES));
    const shown = lines.slice(start, start + VISIBLE_LINES);
    if (start > 0) shown.unshift("▲");
    if (start + VISIBLE_LINES < lines.length) shown.push("▼");
    return [...shown, "", "OK: wählen   Zurück: schließen"].join("\n");
  }
}
