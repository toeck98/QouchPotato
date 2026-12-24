import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, moveDownTo, openLauncher, test } from "../support/fixtures.js";

/** Pictures for the README, with invented media only. */
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(import.meta.dirname, "..", "..", "docs", "images", `${name}.jpg`), quality: 80 });

test.use({ viewport: { width: 1280, height: 720 } });

test("launcher", async ({ page, tv }) => {
  await openLauncher(page, tv);
  await moveDownTo(page, /Gleis 9/);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(1500);
  await shot(page, "launcher");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("details-page")).toBeVisible();
  await page.waitForTimeout(1000);
  await shot(page, "details");
});

test("live", async ({ page, tv }) => {
  await tv.daemon.settings.patch({ twitch: { client_id: "a".repeat(30) } });
  const headers = { authorization: `Bearer ${tv.token}` };
  await page.request.post(`${tv.url}/api/v1/twitch/auth/device`, { headers, data: {} });
  await openLauncher(page, tv);
  await expect(page.getByRole("region", { name: "Live – Gefolgt" })).toBeAttached();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await moveDownTo(page, /PixelPia/);
  await page.waitForTimeout(1500);
  await shot(page, "live");
});

test("ambient", async ({ page, tv, context }) => {
  const names = ["Bergsee", "Leuchtturm", "Winterwald"];
  await context.route("**/api/v1/photos/playlist*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        cursor: "0.0",
        total: names.length,
        slides: names.map((name) => ({
          id: name,
          url: `/img/v1/demo/${name}~1920x1080`,
          width: 1920,
          height: 1080,
          thumbhash: null,
          taken_at: "2023-08-12T18:00:00.000Z",
          city: "Musterstadt",
          country: "Deutschland",
          album: "Urlaub",
          memory_year: null,
        })),
      },
    }),
  );
  await openLauncher(page, tv);
  const headers = { authorization: `Bearer ${tv.token}` };
  await page.request.post(`${tv.url}/api/v1/ambient`, { headers, data: { action: "start" } });
  await expect(page.getByTestId("ambient")).toBeVisible();
  await page.waitForTimeout(3500);
  await shot(page, "ambient");
});

test("remote", async ({ page, tv }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto(`${tv.url}/remote/?token=${tv.token}`);
  await expect(page.getByText("Verbunden", { exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, "remote");
  await page.getByRole("button", { name: "Mediathek" }).click();
  await expect(page.getByRole("button", { name: /Tiefsee/ }).first()).toBeVisible();
  await page.waitForTimeout(800);
  await shot(page, "remote-library");
});
