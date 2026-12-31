import * as fsp from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultSettings,
  migrateSettings,
  SETTINGS_SCHEMA_VERSION,
  SettingsMigrationError,
  SettingsStore,
  SettingsValidationError,
  type SettingsFs,
} from "../src/index.js";

let dir: string;
let file: string;
const stores: SettingsStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "qp-settings-"));
  file = path.join(dir, "state", "settings.json");
});
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close().catch(() => {})));
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const make = (opts: Partial<ConstructorParameters<typeof SettingsStore>[0]> = {}): SettingsStore => {
  const s = new SettingsStore({ file, debounceMs: 50, ...opts });
  stores.push(s);
  return s;
};
const onDisk = (): any => JSON.parse(readFileSync(file, "utf8"));
const writeRaw = (content: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};

describe("defaults & schema", () => {
  it("has schema_version 1 and safe defaults for every section", async () => {
    const s = make();
    expect(await s.load()).toEqual([]);
    const v = s.get();
    expect(SETTINGS_SCHEMA_VERSION).toBe(1);
    expect(v.schema_version).toBe(1);
    expect(v.updates).toEqual({
      channel: "stable",
      auto_check: true,
      auto_install: false,
      check_interval_hours: 24,
      idle_minutes: 30,
      deferred_version: null,
      last_check_at: null,
    });
    expect(v.ui).toEqual({
      language: "de",
      animations: "full",
      safe_area_pct: 0,
      pixel_shift_enabled: true,
      pixel_shift_px: 4,
      pixel_shift_interval_min: 3,
      max_ui_luminance_pct: 80,
      default_section: "home",
      idle_background: "default",
      idle_background_image: "",
    });
    expect(v.jellyfin).toEqual({
      enabled: false,
      server_url: "",
      player_mode: "auto",
      active_profile_id: null,
      accounts: [],
      default_account_id: null,
      dashboard_mode: "all",
    });
    expect(v.immich).toMatchObject({ enabled: false, album_ids: [], memories_enabled: true });
    expect(v.music).toEqual({ enabled: false, resume_on_return: "ask", on_game: "pause", favorites: [] });
    expect(v.twitch).toEqual({
      enabled: false,
      client_id: "",
      user_id: "",
      user_login: "",
      user_name: "",
      chat: true,
      player: "embed",
    });
    expect(v.trailers).toMatchObject({ enabled: true, start_muted: true, max_height: 1080 });
    expect(v.pairing).toEqual({ pin_ttl_s: 120, max_attempts: 5 });
    expect(Object.isFrozen(v) && Object.isFrozen(v.ui)).toBe(true);
    expect(existsSync(file)).toBe(false); // defaults are not written until something changes
  });

  it("moves the timing of the slideshow out of the immich section", async () => {
    const immich = { enabled: true, album_ids: ["a"], slide_duration_s: 10, max_duration_minutes: 60 };
    writeRaw({ schema_version: 1, immich: { ...immich, idle_start_minutes: 25 } });
    const s = make();
    expect(await s.load()).toEqual([]);
    expect(s.get().immich).toEqual({ enabled: true, album_ids: ["a"], server_url: "", memories_enabled: true });
    // 10 s was the old default, nobody chose it.
    expect(s.get().ambient).toEqual({ ...defaultSettings().ambient, idle_start_minutes: 25 });
  });

  it("loads a valid file", async () => {
    writeRaw({ schema_version: 1, ui: { language: "en" } });
    const s = make();
    expect(await s.load()).toEqual([]);
    expect(s.get().ui).toMatchObject({ language: "en", animations: "full" });
  });
});

describe("appliance defaults (config section ui)", () => {
  const defaults = { ui: { safe_area_pct: 3, pixel_shift_px: 6 } };

  it("apply without a settings file and are not written on their own", async () => {
    const s = make({ defaults });
    expect(s.get().ui).toEqual({ ...defaultSettings().ui, ...defaults.ui });
    expect(await s.load()).toEqual([]);
    expect(s.get().ui).toEqual({ ...defaultSettings().ui, ...defaults.ui });
    expect(s.pendingWrite).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("only fill what the file does not contain: persisted values win, even if they equal the built-in default", async () => {
    writeRaw({ schema_version: 1, ui: { safe_area_pct: 0, language: "en" } });
    const s = make({ defaults });
    expect(await s.load()).toEqual([]);
    expect(s.get().ui).toMatchObject({ safe_area_pct: 0, language: "en", pixel_shift_px: 6 });
    expect(s.pendingWrite).toBe(false);
  });

  it("a broken section falls back to the appliance defaults", async () => {
    writeRaw({ schema_version: 1, ui: { language: "fr" } });
    const s = make({ defaults });
    expect((await s.load()).join("\n")).toMatch(/section "ui" reset to defaults/);
    expect(s.get().ui).toEqual({ ...defaultSettings().ui, ...defaults.ui });
  });

  it("invalid defaults are a programming error", () => {
    expect(() => make({ defaults: { ui: { pixel_shift_px: 99 } } })).toThrow();
  });
});

describe("migrations", () => {
  it("migrateSettings walks the registered steps up to the current version", () => {
    const migrations = {
      0: (raw: Record<string, unknown>) => {
        const { lang, ...rest } = raw;
        return { ...rest, ui: { language: lang }, schema_version: 1 };
      },
    };
    expect(migrateSettings({ lang: "en" }, migrations)).toEqual({
      data: { ui: { language: "en" }, schema_version: 1 },
      fromVersion: 0,
      migrated: true,
    });
    expect(migrateSettings({ schema_version: 1 }).migrated).toBe(false);
    expect(() => migrateSettings({ schema_version: 2 })).toThrow(SettingsMigrationError);
    expect(() => migrateSettings({ schema_version: "1" })).toThrow(/invalid schema_version/);
    expect(() => migrateSettings([])).toThrow(/JSON object/);
    expect(() => migrateSettings({ schema_version: 0 }, { 0: (r) => r })).toThrow(/did not advance/);
    expect(() => migrateSettings({ schema_version: 0 }, {})).toThrow(/no migration from schema_version 0/);
  });

  it("the store applies the hook on load and persists the migrated file", async () => {
    writeRaw({ lang: "en" });
    const s = make({
      migrations: {
        0: ({ lang, ...rest }) => ({ ...rest, ui: { language: lang }, schema_version: 1 }),
      },
    });
    expect(await s.load()).toEqual([`migrated ${file} from schema_version 0`]);
    expect(s.get().ui.language).toBe("en");
    await s.flush();
    expect(onDisk()).toMatchObject({ schema_version: 1, ui: { language: "en" } });
    expect(onDisk().lang).toBeUndefined();
  });

  it("replaces the old trailer delay that nobody chose, and keeps a chosen one", async () => {
    const load = async (trailers: object): Promise<number> => {
      writeRaw({ schema_version: 1, trailers: { min_free_gb: 100, ...trailers } });
      const s = make();
      await s.load();
      return s.get().trailers.debounce_ms;
    };
    expect(await load({ debounce_ms: 800 })).toBe(3000);
    expect(await load({ debounce_ms: 1500 })).toBe(1500);
    expect(await load({ debounce_ms: 800, cinema_sound: false })).toBe(800);
  });

  it("a file from a newer version is backed up and not lost", async () => {
    writeRaw({ schema_version: 7, ui: { language: "en" } });
    const s = make();
    const warnings = await s.load();
    expect(warnings.join("\n")).toMatch(/newer version/);
    expect(s.get().ui.language).toBe("de");
    const backups = readdirSync(path.dirname(file)).filter((f) => f.includes(".unsupported-"));
    expect(backups).toHaveLength(1);
  });

  it("corrupt JSON and invalid sections fall back to defaults (with backup) instead of failing the start", async () => {
    writeRaw("{ nope");
    const corrupt = make();
    expect((await corrupt.load()).join("\n")).toMatch(/not valid JSON/);
    expect(corrupt.get()).toEqual(defaultSettings());

    writeRaw({ schema_version: 1, ui: { language: "fr" }, music: { enabled: true }, bogus: 1 });
    const partial = make();
    const warnings = (await partial.load()).join("\n");
    expect(warnings).toMatch(/section "ui" reset to defaults \(ui\.language/);
    expect(warnings).toMatch(/dropped unknown settings keys: bogus/);
    expect(partial.get().ui.language).toBe("de");
    expect(partial.get().music.enabled).toBe(true); // valid sections survive
  });
});

describe("patch", () => {
  it("deep-merges partial patches and validates the result", async () => {
    const s = make();
    await s.load();
    const r = await s.patch({ ui: { language: "en" }, immich: { album_ids: ["a", "b"] } });
    expect(r.ui).toEqual({ ...defaultSettings().ui, language: "en" });
    expect(r.immich.album_ids).toEqual(["a", "b"]);
    // arrays are replaced, nullable fields accept null
    await s.patch({ immich: { album_ids: ["c"] }, updates: { deferred_version: "1.2.3" } });
    await s.patch({ updates: { deferred_version: null, last_check_at: "2026-12-23T10:00:00Z" } });
    expect(s.get().immich.album_ids).toEqual(["c"]);
    expect(s.get().updates).toMatchObject({ deferred_version: null, last_check_at: "2026-12-23T10:00:00Z" });
  });

  it("rejects invalid patches with structured issues and leaves the settings untouched", async () => {
    const s = make();
    await s.load();
    const before = s.get();
    const cases: [unknown, string][] = [
      [{ ui: { language: "fr" } }, "ui.language"],
      [{ ui: { unknown_field: true } }, "ui"],
      [{ secrets: { token: "x" } }, ""],
      [{ trailers: { max_height: "1080" } }, "trailers.max_height"],
      [{ pairing: { max_attempts: 0 } }, "pairing.max_attempts"],
      [{ schema_version: 2 }, "schema_version"],
      [{ jellyfin: { server_url: "ftp://x" } }, "jellyfin.server_url"],
      // credentials in URLs would be secrets in settings.json
      [{ immich: { server_url: "https://user:pass@immich.local" } }, "immich.server_url"],
      [{ ui: "en" }, "ui"],
      [JSON.parse('{"__proto__": {"polluted": true}}'), ""],
      [[{ ui: {} }], ""],
      ["text", ""],
    ];
    for (const [patch, issuePath] of cases) {
      const err = await s.patch(patch).catch((e: unknown) => e);
      expect(err, JSON.stringify(patch)).toBeInstanceOf(SettingsValidationError);
      expect((err as SettingsValidationError).issues[0]?.path, JSON.stringify(patch)).toBe(issuePath);
    }
    expect(s.get()).toBe(before);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    await s.flush();
    expect(existsSync(file)).toBe(false);
  });

  it("notifies subscribers only on real changes", async () => {
    const s = make();
    const seen: string[] = [];
    s.subscribe((next, prev) => seen.push(`${prev.ui.language}->${next.ui.language}`));
    await s.patch({ ui: { language: "en" } });
    await s.patch({ ui: { language: "en" } });
    expect(seen).toEqual(["de->en"]);
  });
});

describe("persistence", () => {
  it("debounces writes; flush() writes immediately; close() flushes pending changes (shutdown)", async () => {
    vi.useFakeTimers();
    const s = make({ debounceMs: 1000 });
    await s.load();
    await s.patch({ ui: { language: "en" } });
    await s.patch({ ui: { animations: "reduced" } });
    expect(s.pendingWrite).toBe(true);
    expect(existsSync(file)).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(existsSync(file)).toBe(false);
    vi.useRealTimers();
    await s.flush();
    expect(s.writeCount).toBe(1); // both patches in one write
    expect(onDisk().ui).toMatchObject({ language: "en", animations: "reduced" });

    await s.patch({ music: { enabled: true } });
    await s.close();
    expect(onDisk().music.enabled).toBe(true);
    expect(s.writeCount).toBe(2);
  });

  it("the debounce timer writes on its own", async () => {
    const s = make({ debounceMs: 10 });
    await s.patch({ pairing: { pin_ttl_s: 300 } });
    await vi.waitFor(() => expect(existsSync(file) && onDisk().pairing.pin_ttl_s).toBe(300));
  });

  it("writes atomically (temp file + rename) and leaves no temp files", async () => {
    const calls: string[] = [];
    const fs: SettingsFs = {
      ...fsp,
      open: ((p: string, ...rest: unknown[]) => {
        calls.push(`open ${path.basename(p)}`);
        return (fsp.open as (...a: unknown[]) => unknown)(p, ...rest);
      }) as SettingsFs["open"],
      rename: async (from, to) => {
        calls.push(`rename ${path.basename(String(from))} -> ${path.basename(String(to))}`);
        return fsp.rename(from, to);
      },
    };
    const s = make({ fs });
    await s.patch({ ui: { language: "en" } }, { flush: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^open \.settings\.json\.\d+\.[0-9a-f]+\.tmp$/);
    expect(calls[1]).toMatch(/^rename \.settings\.json\..+\.tmp -> settings\.json$/);
    expect(readdirSync(path.dirname(file))).toEqual(["settings.json"]);
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
  });

  it("a failed write keeps the previous file and is retried by the next flush", async () => {
    let fail = true;
    const fs: SettingsFs = {
      ...fsp,
      rename: async (from, to) => {
        if (fail) throw Object.assign(new Error("EBUSY"), { code: "ENOSPC" });
        return fsp.rename(from, to);
      },
    };
    const s = make({ fs });
    await expect(s.patch({ ui: { language: "en" } }, { flush: true })).rejects.toThrow("EBUSY");
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(path.dirname(file))).toEqual([]); // temp file cleaned up
    fail = false;
    await s.flush();
    expect(onDisk().ui.language).toBe("en");
  });

  it("concurrent patches are serialized: writes never overlap and the last state wins", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fs: SettingsFs = {
      ...fsp,
      rename: async (from, to) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await fsp.rename(from, to);
        } finally {
          inFlight--;
        }
      },
    };
    const s = make({ fs });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => s.patch({ trailers: { debounce_ms: i * 10 } }, { flush: i % 2 === 0 })),
    );
    await s.flush();
    expect(maxInFlight).toBe(1);
    expect(onDisk().trailers.debounce_ms).toBe(190);
    expect(s.get().trailers.debounce_ms).toBe(190);
  });
});
