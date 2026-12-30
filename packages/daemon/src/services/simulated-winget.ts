import type { AppDetector, WingetRunner } from "./app-installer.js";

export const SIMULATED_INSTALL_MS = 3000;

/** winget for simulate mode: no process is started, an "installation" just takes a moment. */
export function createSimulatedWinget(installMs = SIMULATED_INSTALL_MS): { run: WingetRunner; detect: AppDetector } {
  const installed = new Set<string>();
  const run: WingetRunner = async ([command, , id]) => {
    if (command === "install" && id) {
      await new Promise((resolve) => setTimeout(resolve, installMs).unref());
      installed.add(id);
    }
    if (command === "list") return { code: id && installed.has(id) ? 0 : 0x8a150014 };
    return { code: 0 };
  };
  return { run, detect: () => false };
}
