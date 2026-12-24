import { useEffect } from "react";
import { navigateByDirection } from "@noriginmedia/norigin-spatial-navigation";

type Direction = "up" | "down" | "left" | "right";

const AXIS_DEADZONE = 0.55;
const INITIAL_REPEAT_MS = 380;
const REPEAT_INTERVAL_MS = 160;

/** Reads the dominant direction from a standard-mapped gamepad (D-Pad or left analog stick). */
export function readGamepadDirection(gp: Gamepad): Direction | null {
  const b = gp.buttons;
  if (b[12]?.pressed) return "up";
  if (b[13]?.pressed) return "down";
  if (b[14]?.pressed) return "left";
  if (b[15]?.pressed) return "right";
  const ax = gp.axes[0] ?? 0;
  const ay = gp.axes[1] ?? 0;
  if (Math.abs(ax) < AXIS_DEADZONE && Math.abs(ay) < AXIS_DEADZONE) return null;
  if (Math.abs(ax) > Math.abs(ay)) return ax > 0 ? "right" : "left";
  return ay > 0 ? "down" : "up";
}

function dispatchSyntheticKey(key: "Enter" | "Escape" | "MediaPlayPause" | "m"): void {
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : window;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

/**
 * Enables 10-Foot Launcher navigation with any standard Bluetooth/USB gamepad
 * (Xbox, PlayStation DualSense/DualShock, 8BitDo, etc.) via the Web Gamepad API: A confirms, B goes back,
 * X plays the focused title (like PLAY_PAUSE on the remote), Y switches the sound of its trailer.
 */
export function useGamepadNavigation(enabled = true): void {
  useEffect(() => {
    if (!enabled || typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") {
      return;
    }

    let rafId = 0;
    let lastDir: Direction | null = null;
    let nextRepeatAt = 0;
    let confirmHeld = false;
    let backHeld = false;
    let playHeld = false;
    let soundHeld = false;

    const tick = (now: number): void => {
      const pads = navigator.getGamepads();
      let dir: Direction | null = null;
      let confirmPressed = false;
      let backPressed = false;
      let playPressed = false;
      let soundPressed = false;

      for (const gp of pads) {
        if (!gp || !gp.connected) continue;
        if (!dir) dir = readGamepadDirection(gp);
        if (gp.buttons[0]?.pressed) confirmPressed = true;
        if (gp.buttons[1]?.pressed) backPressed = true;
        if (gp.buttons[2]?.pressed) playPressed = true;
        if (gp.buttons[3]?.pressed) soundPressed = true;
      }

      if (dir !== lastDir) {
        lastDir = dir;
        if (dir) {
          navigateByDirection(dir, {});
          nextRepeatAt = now + INITIAL_REPEAT_MS;
        }
      } else if (dir && now >= nextRepeatAt) {
        navigateByDirection(dir, {});
        nextRepeatAt = now + REPEAT_INTERVAL_MS;
      }

      if (confirmPressed && !confirmHeld) dispatchSyntheticKey("Enter");
      confirmHeld = confirmPressed;

      if (backPressed && !backHeld) dispatchSyntheticKey("Escape");
      backHeld = backPressed;

      if (playPressed && !playHeld) dispatchSyntheticKey("MediaPlayPause");
      playHeld = playPressed;

      if (soundPressed && !soundHeld) dispatchSyntheticKey("m");
      soundHeld = soundPressed;

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [enabled]);
}
