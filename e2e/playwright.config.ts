import { defineConfig } from "@playwright/test";

/** The built UIs in Chromium against a simulated daemon with invented media. Needs `pnpm build` first. */
export default defineConfig({
  testDir: "tests",
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: !!process.env["CI"],
  retries: process.env["CI"] ? 1 : 0,
  workers: process.env["CI"] ? 2 : 4,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    browserName: "chromium",
    viewport: { width: 1920, height: 1080 },
    locale: "de-DE",
    timezoneId: "Europe/Berlin",
    trace: "retain-on-failure",
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  projects: [
    { name: "e2e", testMatch: "*.spec.ts" },
    // Pictures for the documentation, on demand: `pnpm docs:screenshots`.
    { name: "screenshots", testMatch: "screenshots.ts" },
  ],
});
