import { expect, openLauncher, test } from "../support/fixtures.js";

/** Stands in for the player of Twitch: a page of theirs must not be needed for a test. */
const PLAYER = `window.Twitch = { Player: class {
  static READY = "ready"; static PLAYING = "playing"; static PAUSE = "pause";
  static OFFLINE = "offline"; static ENDED = "ended"; static PLAYBACK_BLOCKED = "blocked";
  constructor(id, { channel }) {
    this.box = document.getElementById(id); this.on = {}; this.setChannel(channel);
    setTimeout(() => this.on.ready(), 50);
  }
  addEventListener(event, fn) { this.on[event] = fn; }
  setChannel(channel) { this.box.textContent = channel; setTimeout(() => this.on.playing(), 100); }
  isPaused() { return !!this.paused; }
  pause() { this.paused = true; this.on.pause(); }
  play() { this.paused = false; this.on.playing(); }
} };`;

test("signs in, plays a channel, changes it and returns", async ({ page, tv, context }) => {
  await context.route("https://player.twitch.tv/js/embed/v1.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: PLAYER }),
  );
  await context.route("https://www.twitch.tv/embed/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "Chat" }),
  );
  await openLauncher(page, tv);
  await page.getByRole("button", { name: "Einstellungen", exact: true }).click();
  await page.getByRole("button", { name: "Twitch", exact: true }).click();
  await page.getByRole("textbox", { name: "Client-ID" }).fill("a".repeat(30));
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page.getByText("Angemeldet als Demo")).toBeVisible();

  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page
    .getByRole("button", { name: /PixelPia/ })
    .first()
    .click();
  await page.getByRole("button", { name: /^(Abspielen|Ansehen)/ }).click();
  await expect.poll(() => tv.daemon.state.getState().active_app).toBe("twitch");

  // The daemon opens the window; here it is a second tab.
  const url = /--app=(\S+)/.exec(tv.started().at(-1) ?? "")?.[1] ?? "";
  const player = await context.newPage();
  await player.goto(url);
  await expect(player.locator("#video")).toHaveText("pixelpia");
  await expect(player.frameLocator("#chat").locator("body")).toHaveText("Chat");
  await expect.poll(() => tv.daemon.state.getState().media).toMatchObject({ source: "twitch", state: "playing" });
  await player.keyboard.press("ArrowUp");
  await expect(player.locator("#video")).toHaveText("brettbernd");
  await expect.poll(() => tv.daemon.state.getState().media.artist_or_series).toBe("BrettBernd · Brettspiele");

  // The chat takes the focus, and the pointer of a mouse nobody uses rests above it: the keys still arrive.
  const focused = () => player.evaluate<string>("document.activeElement.tagName");
  await player.mouse.move(1800, 500);
  await player.locator("#chat").focus();
  await expect.poll(focused).toBe("BODY");
  await player.keyboard.press("ArrowDown");
  await expect(player.locator("#video")).toHaveText("pixelpia");
  // The remote of the TV does not press keys at all.
  tv.daemon.inputRouter.routeKey("UP");
  await expect(player.locator("#video")).toHaveText("brettbernd");
  // With a mouse in use the chat keeps the focus, to type.
  await player.mouse.move(1700, 600);
  await player.mouse.move(600, 600);
  await player.mouse.move(1700, 600);
  await player.locator("#chat").focus();
  await player.waitForTimeout(1200);
  expect(await focused()).toBe("IFRAME");
  await player.mouse.move(600, 600);
  await expect.poll(focused).toBe("BODY");

  await player.keyboard.press("Escape");
  await expect.poll(() => tv.daemon.state.getState().active_app).toBe("launcher");
  expect(tv.daemon.appManager.isRunning("twitch")).toBe(false);
});
