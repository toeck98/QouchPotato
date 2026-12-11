import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { destroy, init, setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { afterEach, beforeEach } from "vitest";

// Same spatial-navigation setup as src/main.tsx (offset-based layout measurement, window key listeners).
const initNavigation = () => init({ debug: false, visualDebug: false, shouldFocusDOMNode: true });

beforeEach(() => {
  initNavigation();
});

afterEach(async () => {
  cleanup();
  // Unmounting a focused element schedules norigin's debounced "auto-restore focus", which would leak into the
  // next test. Any setFocus() cancels it; with the root key and no force-focusable container it is a no-op.
  await setFocus("SN:ROOT");
  destroy();
});
