import type { Page } from "@playwright/test";
import { expect, focused, moveDownTo, openLauncher, test } from "../support/fixtures.js";

/** Records a short film in the browser: the bundled Chromium plays WebM, but no H.264. */
async function recordFilm(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(`(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 180 });
    const draw = canvas.getContext("2d");
    let hue = 0;
    const timer = setInterval(() => { draw.fillStyle = "hsl(" + (hue += 5) + " 60% 40%)"; draw.fillRect(0, 0, 320, 180); }, 40);
    const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/webm" });
    const chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.start();
    await new Promise((r) => setTimeout(r, 9000));
    clearInterval(timer);
    await new Promise((r) => { recorder.onstop = r; recorder.stop(); });
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  })()`);
  return Buffer.from(bytes as number[]);
}

test("plays a trailer behind the menu, hides the menu and brings it back", async ({ page, tv, context }) => {
  await tv.daemon.settings.patch({ trailers: { enabled: true, cinema_idle_s: 1, debounce_ms: 800 } });
  tv.daemon.state.setTrailers({
    phase: "idle",
    paused_reasons: [],
    queued: 0,
    ready: 1,
    failed: 0,
    youtube_breaker: { state: "closed", until: null, reason: null },
    disk_used_mb: 1,
    disk_budget_mb: 1000,
  });
  const blank = await context.newPage();
  await blank.goto(`${tv.url}/health`);
  const film = await recordFilm(blank);
  await blank.close();
  // Trailers need tools that do not run here; everything around them does.
  await context.route("**/api/v1/trailers/preview", (route) =>
    route.fulfill({
      json: {
        ok: true,
        status: "ready",
        trailer: { key: "demo", url: "/video/v1/demo", duration_s: 9, width: 320, height: 180, has_audio: false },
      },
    }),
  );
  await context.route("**/api/v1/trailers/state", (route) => route.fulfill({ json: { ok: true } }));
  await context.route("**/video/v1/demo", (route) => route.fulfill({ contentType: "video/webm", body: film }));

  await openLauncher(page, tv);
  await moveDownTo(page, /Gleis 9/);
  const menu = page.locator("header");
  await expect(page.locator("video")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-cinema", /.+/, { timeout: 10_000 });
  await expect(menu).toBeHidden();
  // The first key only brings the menu back.
  await page.keyboard.press("ArrowRight");
  await expect(menu).toBeVisible();
  await expect(focused(page)).toHaveAccessibleName(/Gleis 9/);
});
