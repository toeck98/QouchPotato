import { devices } from "@playwright/test";
import { expect, isolate, openLauncher, test } from "../support/fixtures.js";

test("pairs a phone, controls the TV with it and can be thrown out", async ({ page, tv, browser }) => {
  await openLauncher(page, tv);
  await page.getByRole("button", { name: "Schnelleinstellungen" }).click();
  await page.getByRole("button", { name: "Handy koppeln" }).last().click();
  const label = await page.getByLabel(/^Kopplungscode/).getAttribute("aria-label");
  const code = label?.replace(/\D/g, "") ?? "";
  expect(code).toHaveLength(6);

  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"];
  const context = await browser.newContext({ ...pixel, locale: "de-DE" });
  await isolate(context);
  const phone = await context.newPage();
  await phone.goto(`${tv.url}/remote/`);
  await phone.getByRole("textbox", { name: "Kopplungscode" }).fill(code);
  await phone.getByRole("button", { name: /koppeln/i }).click();
  await expect(phone.getByText("Verbunden", { exact: true })).toBeVisible();

  // Keys arrive at the TV, and it knows which app runs.
  await phone.getByRole("button", { name: "Lauter" }).click();
  await expect.poll(() => tv.input.virtualKeys).toContain(0xaf);
  await phone.getByRole("button", { name: "Jellyfin", exact: true }).click();
  await expect.poll(() => tv.daemon.state.getState().active_app).toBe("jellyfin");
  await phone.getByRole("button", { name: "Home", exact: true }).click();
  await expect.poll(() => tv.daemon.state.getState().active_app).toBe("launcher");

  // A paired phone gets a token of its own.
  const [device] = tv.daemon.pairing.list();
  expect(device?.role).toBe("device");
  await page.request.delete(`${tv.url}/api/v1/pairing/devices/${device?.id}`, {
    headers: { authorization: `Bearer ${tv.token}` },
  });
  await expect(phone.getByLabel("Mit dem TV koppeln")).toBeVisible();
  await context.close();
});

test("starts a film from the phone", async ({ page, tv }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto(`${tv.url}/remote/?token=${tv.token}`);
  await page.getByRole("button", { name: "Mediathek" }).click();
  await page
    .getByRole("button", { name: /Tiefsee/ })
    .first()
    .click();
  await page.getByRole("button", { name: /Abspielen|Am TV/ }).click();
  await expect.poll(() => tv.catalog.played).toEqual([{ id: "jf:tiefsee", resume: false }]);
});
