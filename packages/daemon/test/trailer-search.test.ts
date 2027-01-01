/** The last resort of the trailer search: YouTube by name, through yt-dlp. */
import { describe, expect, it, vi } from "vitest";
import {
  matchTrailers,
  searchTexts,
  searchYoutube,
  type ToolName,
  type ToolResult,
  TrailerError,
  type TrailerQuery,
  youtubeSearchArgs,
} from "../src/index.js";

const yt = (name: string): string => name.padEnd(11, "_");
const entry = (id: string, title: string, more: object = {}) => ({ id: yt(id), title, duration: 140, ...more });
const matrix: TrailerQuery = { kind: "movie", names: ["Matrix", "The Matrix"], year: 1999 };
const dark: TrailerQuery = { kind: "tv", names: ["Dark"], year: 2017 };
const LANGUAGES = ["de", "en"];

describe("matchTrailers", () => {
  const accepts = (query: TrailerQuery, title: string, more: object = {}) =>
    matchTrailers([entry("x", title, more) as never], query, LANGUAGES).length === 1;

  it.each([
    "MATRIX Trailer German Deutsch (1999)",
    "The Matrix (1999) Official Trailer #1 - Sci-Fi Action Movie",
    "Warner Bros. | Matrix | Offizieller Trailer (1999)",
    "Official Trailer: The Matrix (1999)",
    "Matrix Trailer 2000 HD",
  ])("takes %s", (title) => {
    expect(accepts(matrix, title)).toBe(true);
  });

  it.each([
    ["another film of the series", "The Matrix Resurrections Official Trailer (1999)"],
    ["a sequel", "Matrix 2 Trailer (1999)"],
    ["another year", "Matrix Trailer (2021)"],
    ["no year", "Matrix Trailer German Deutsch HD"],
    ["no trailer", "Matrix (1999) Lobby Scene"],
    ["a fan trailer", "Matrix (1999) Fan Made Trailer"],
    ["a reaction", "The Matrix (1999) Trailer Reaction"],
    ["another language", "Matrix (1999) Trailer Español Latino"],
    ["another name around it", "Making the Matrix (1999) Trailer"],
  ])("refuses %s", (_reason, title) => {
    expect(accepts(matrix, title)).toBe(false);
  });

  it("refuses whole films, snippets and live streams", () => {
    const title = "Matrix (1999) Trailer";
    expect(accepts(matrix, title)).toBe(true);
    for (const more of [{ duration: 8160 }, { duration: 8 }, { live_status: "is_live" }]) {
      expect(accepts(matrix, title, more)).toBe(false);
    }
  });

  it("does not hold the words of the name against a film", () => {
    const film = (name: string, year: number): TrailerQuery => ({ kind: "movie", names: [name], year });
    expect(accepts(film("The Italian Job", 2003), "The Italian Job (2003) Official Trailer")).toBe(true);
    expect(accepts(film("A.I.", 2001), "A.I. Trailer (2001)")).toBe(true);
    expect(accepts(film("1917", 2019), "1917 - Official Trailer (2019)")).toBe(true);
    // The year in the name says nothing about the release.
    expect(accepts(film("1917", 2019), "1917 - Official Trailer")).toBe(false);
    expect(accepts(film("Amélie", 2001), "AMELIE Trailer (2001)")).toBe(true);
  });

  it("tells the seasons of a show apart; the trailer of the whole show will do", () => {
    const list = [
      entry("plain", "Dark | Trailer zur Serie | Netflix"),
      entry("s3en", "Dark Season 3 | Official Trailer | Netflix (2020)"),
      entry("s1", "DARK Staffel 1 Trailer German Deutsch (2017)"),
      entry("s3de", "DARK Staffel 3 Trailer German Deutsch (2020)"),
      entry("film", "Dark Trailer"),
      entry("old", "Dark Serie Trailer (1985)"),
    ] as never[];
    expect(matchTrailers(list, { ...dark, season: 3 }, LANGUAGES)).toEqual(["s3de", "s3en", "plain"].map(yt));
    expect(matchTrailers(list, dark, LANGUAGES)).toEqual(["s1", "plain"].map(yt));
  });
});

describe("searchYoutube", () => {
  function setup(answers: (Partial<ToolResult> | unknown[])[], installed = true) {
    const calls: string[][] = [];
    const onContact = vi.fn();
    const tools = {
      locate: (tool: ToolName) => (installed ? `/tools/${tool}` : null),
      run: async (_tool: ToolName, args: readonly string[]): Promise<ToolResult> => {
        calls.push([...args]);
        const answer = answers[calls.length - 1] ?? [];
        const ok = { code: 0, stdout: "", stderr: "" };
        return Array.isArray(answer) ? { ...ok, stdout: JSON.stringify({ entries: answer }) } : { ...ok, ...answer };
      },
    };
    const abort = new AbortController();
    const search = (query: TrailerQuery) =>
      searchYoutube(
        query,
        { dir: "/tmp/job", signal: abort.signal, onContact },
        {
          tools,
          cacheDir: "/cache",
          languages: LANGUAGES,
        },
      );
    return { calls, onContact, abort, search, texts: () => calls.map((args) => args.at(-1)) };
  }

  it("never uses an account and puts the name where it cannot be an option or an address", () => {
    const tools = { locate: (tool: ToolName) => `/tools/${tool}`, run: () => Promise.reject(new Error("unused")) };
    const args = youtubeSearchArgs("--exec=calc https://x", { tools, cacheDir: "/cache", languages: ["de"] });
    expect(args.slice(-2)).toEqual(["--", "ytsearch10:--exec=calc https://x"]);
    expect(args).toEqual(
      expect.arrayContaining(["--ignore-config", "--no-cookies", "--no-cookies-from-browser", "--flat-playlist"]),
    );
  });

  it("asks in German first, then with the original name", async () => {
    const t = setup([[entry("no", "Something else")], [entry("hit", "The Matrix (1999) Trailer"), { id: "broken" }]]);
    expect(await t.search(matrix)).toEqual([yt("hit")]);
    expect(t.texts()).toEqual([
      "ytsearch10:Matrix 1999 Trailer German Deutsch",
      "ytsearch10:The Matrix 1999 Official Trailer",
    ]);
    expect(t.onContact).toHaveBeenCalledTimes(2);
    expect(searchTexts({ ...dark, season: 2 }, ["en", "de"])).toEqual(["Dark Season 2 Official Trailer"]);
  });

  it("stops at the first hit and does not guess without a year", async () => {
    const t = setup([[entry("hit", "Matrix Trailer (1999)")]]);
    expect(await t.search(matrix)).toEqual([yt("hit")]);
    expect(t.calls).toHaveLength(1);
    expect(await t.search({ ...matrix, year: null })).toEqual([]);
    expect(t.calls).toHaveLength(1);
  });

  it("explains failures without the name that was searched for", async () => {
    const codeOf = (work: Promise<unknown>) => work.then(String, (e: TrailerError) => e);
    const bot = await codeOf(
      setup([{ code: 1, stderr: "ERROR: [youtube:search] Matrix: Sign in to confirm you're not a bot" }]).search(
        matrix,
      ),
    );
    expect(bot).toBeInstanceOf(TrailerError);
    expect(bot).toMatchObject({ code: "BOT_CHECK", message: expect.not.stringContaining("Matrix") });
    expect(await codeOf(setup([{ stdout: "<html>" }]).search(matrix))).toMatchObject({ code: "FAILED" });
    const missing = setup([], false);
    expect(await codeOf(missing.search(matrix))).toMatchObject({ code: "TOOL_MISSING" });
    const aborted = setup([]);
    aborted.abort.abort();
    expect(await codeOf(aborted.search(matrix))).toMatchObject({ code: "ABORTED" });
    expect([...missing.onContact.mock.calls, ...aborted.onContact.mock.calls]).toEqual([]);
  });
});
