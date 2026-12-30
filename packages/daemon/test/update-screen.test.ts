import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pendingUpdateScreen,
  UPDATE_SCREEN_MAX_AGE_MS,
  UpdateScreen,
  updateScreenDir,
} from "../src/core/update-screen.js";

describe("native update screen", () => {
  let root: string;
  let dir: string;
  let splashExe: string;
  let time: number;
  let ids: number;
  const launchBreakaway = vi.fn(async () => ({ pid: 7, mode: "breakaway" as const }));
  const warn = vi.fn();

  const screen = () =>
    new UpdateScreen({
      dir,
      splashExe,
      statusFile: path.join(root, "updates", "status.json"),
      helper: { launchBreakaway },
      now: () => time,
      newId: () => String(++ids),
      log: { warn },
    });
  const written = () => JSON.parse(readFileSync(path.join(dir, "screen.json"), "utf8"));

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "qp-update-screen-"));
    dir = path.join(root, "update-screen");
    splashExe = path.join(root, "app", "bin", "qp-splash.exe");
    mkdirSync(path.dirname(splashExe), { recursive: true });
    writeFileSync(splashExe, "MZ-splash");
    time = Date.parse("2026-12-30T12:00:00Z");
    ids = 0;
    launchBreakaway.mockClear();
    warn.mockClear();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("lives in the user's local app data", () => {
    expect(updateScreenDir({ LOCALAPPDATA: "/l" }, "/t")).toBe(path.join("/l", "QouchPotato", "update-screen"));
    expect(updateScreenDir({}, "/t")).toBe(path.join("/t", "QouchPotato", "update-screen"));
  });

  it("starts a copy of qp-splash outside the app directory and outside every job", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "ready"), "left over");
    const s = screen();
    await s.show("0.3.0");
    await s.show("0.3.0"); // already up

    const runDir = path.join(dir, "run-1");
    expect(launchBreakaway).toHaveBeenCalledTimes(1);
    expect(launchBreakaway).toHaveBeenCalledWith({
      executable: path.join(runDir, "qp-splash.exe"),
      args: [
        "--update",
        "--status-file",
        path.join(root, "updates", "status.json"),
        "--handover",
        dir,
        "--target",
        "0.3.0",
      ],
      cwd: runDir,
    });
    expect(readFileSync(path.join(runDir, "qp-splash.exe"), "utf8")).toBe("MZ-splash");
    expect(existsSync(path.join(dir, "ready"))).toBe(false);
    expect(written()).toEqual({
      state: "running",
      message: null,
      target_version: "0.3.0",
      started_at: "2026-12-30T12:00:00.000Z",
      updated_at: "2026-12-30T12:00:00.000Z",
    });
  });

  it("keeps the screen informed and removes the copies of earlier updates", async () => {
    const s = screen();
    await s.show("0.3.0");
    time += 5000;
    s.keepAlive();
    expect(written()).toMatchObject({ state: "running", updated_at: "2026-12-30T12:00:05.000Z" });

    s.fail("Download fehlgeschlagen");
    expect(written()).toMatchObject({ state: "failed", message: "Download fehlgeschlagen" });
    s.close(); // nothing is up any more: the reason stays readable
    s.keepAlive();
    expect(written().state).toBe("failed");

    await s.show("0.3.0");
    expect(existsSync(path.join(dir, "run-1"))).toBe(false);
    expect(existsSync(path.join(dir, "run-2", "qp-splash.exe"))).toBe(true);
    s.close();
    expect(written().state).toBe("closed");
  });

  it("never fails the update if the screen cannot be started", async () => {
    launchBreakaway.mockRejectedValueOnce(new Error("helper gone"));
    const s = screen();
    await expect(s.show("0.3.0")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[updates] update screen not shown: helper gone");
    await s.show("0.3.0"); // tried again
    expect(launchBreakaway).toHaveBeenCalledTimes(2);
  });

  it("lets the next daemon find the screen it has to close", async () => {
    expect(pendingUpdateScreen(dir, time)).toBeUndefined();
    const s = screen();
    await s.show("0.3.0");
    const ready = path.join(dir, "ready");
    expect(pendingUpdateScreen(dir, time + 60_000)).toBe(ready);
    expect(pendingUpdateScreen(dir, time + UPDATE_SCREEN_MAX_AGE_MS)).toBeUndefined();
    s.close();
    expect(pendingUpdateScreen(dir, time)).toBeUndefined();
    writeFileSync(path.join(dir, "screen.json"), "{half");
    expect(pendingUpdateScreen(dir, time)).toBeUndefined();
  });
});
