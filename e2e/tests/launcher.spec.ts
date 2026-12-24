import { expect, focused, moveDownTo, openLauncher, test } from "../support/fixtures.js";

test("is used with the arrow keys from the menu to a film and back", async ({ page, tv }) => {
  await openLauncher(page, tv);
  await expect(focused(page)).toHaveCount(1);
  await moveDownTo(page, /Gleis 9/);
  await page.keyboard.press("ArrowRight");
  await expect(focused(page)).toHaveAccessibleName(/Salz und Asche/);
  await page.keyboard.press("ArrowLeft");

  await page.keyboard.press("Enter");
  const details = page.getByTestId("details-page");
  await expect(details.getByRole("heading", { name: "Gleis 9" })).toBeVisible();
  await expect(details.getByText("Ein Nachtzug, elf Fahrgäste")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(focused(page)).toHaveAccessibleName(/Gleis 9/);
});

test("starts a film and shows what runs", async ({ page, tv }) => {
  await openLauncher(page, tv);
  await moveDownTo(page, /Nordlicht/);
  await page.keyboard.press("Enter");
  await expect(focused(page)).toHaveText("Fortsetzen");
  await page.keyboard.press("Enter");
  await expect.poll(() => tv.catalog.played).toEqual([{ id: "jf:nordlicht", resume: true }]);
  await expect.poll(() => tv.daemon.state.getState().active_app).toBe("jellyfin");
});

test("keeps settings", async ({ page, tv }) => {
  await openLauncher(page, tv);
  await page.getByRole("button", { name: "Einstellungen", exact: true }).click();
  const tabs = page.getByRole("navigation", { name: "Einstellungsbereiche" });
  await tabs.getByRole("button", { name: "Musik" }).click();
  await page.getByRole("button", { name: "Weiterspielen" }).click();
  await expect.poll(() => tv.daemon.settings.get().music.on_game).toBe("keep");
  await tabs.getByRole("button", { name: "Steam" }).click();
  await tabs.getByRole("button", { name: "Musik" }).click();
  await expect(page.getByRole("button", { name: "Weiterspielen" })).toHaveAttribute("aria-pressed", "true");
});

test("becomes a screensaver and ends it with the first key", async ({ page, tv }) => {
  await openLauncher(page, tv);
  const headers = { authorization: `Bearer ${tv.token}` };
  const res = await page.request.post(`${tv.url}/api/v1/ambient`, { headers, data: { action: "start" } });
  expect(res.ok(), await res.text()).toBe(true);
  await expect(page.getByTestId("ambient")).toBeVisible();
  const before = await focused(page).getAttribute("aria-label");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("ambient")).toBeHidden();
  // The key only woke the screen up.
  expect(await focused(page).getAttribute("aria-label")).toBe(before);
  expect(tv.daemon.state.getState().ambient?.active).toBe(false);
});
