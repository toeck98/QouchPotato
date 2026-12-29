import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BrowserContext, type Page, test as base, expect } from "@playwright/test";
import {
  createDaemon,
  loadConfig,
  type QouchPotatoDaemon,
  SimulatedInputInjector,
  SimulatedProcessRunner,
  SimulatedWindowController,
} from "@qouchpotato/daemon";
import { artwork, DemoProvider, fakeTwitch } from "./demo.js";

export { expect };

/** A running daemon without any hardware, and what happened to it. */
export interface Appliance {
  daemon: QouchPotatoDaemon;
  url: string;
  token: string;
  catalog: DemoProvider;
  /** Keys and texts for the app on the screen. */
  input: SimulatedInputInjector;
  /** Command lines of the started apps. */
  started: () => string[];
}

async function boot(dataDir: string): Promise<Appliance> {
  const config = loadConfig();
  const token = randomUUID();
  const windows = new SimulatedWindowController();
  const runner = new SimulatedProcessRunner(windows);
  const injector = new SimulatedInputInjector();
  const daemon = createDaemon({
    simulate: true,
    // Never the settings of whoever runs the tests.
    dataDir,
    env: {},
    config: {
      ...config,
      server: { ...config.server, host: "127.0.0.1", port: 0, auth_token: token },
      apps: { ...config.apps, launcher: { ...config.apps.launcher, auto_launch: false } },
      cec: { ...config.cec, enabled: false },
      hyperion: { ...config.hyperion, enabled: false },
      mqtt: { ...config.mqtt, enabled: false },
    },
    // Every test has its own address book, but all come from the same address.
    apiOptions: { rateLimit: false },
    windows,
    appRunner: runner,
    injector,
    hotkeyApi: null,
    twitchFetch: fakeTwitch,
    logger: { info: () => {}, warn: () => {}, error: console.error },
  });
  const catalog = new DemoProvider(() => daemon.appManager.launch("jellyfin"));
  daemon.catalog.registerProvider(catalog);
  const { port } = await daemon.start();
  // The tests are about the launcher, not about its getting-started guide.
  await daemon.settings.patch({ setup: { finished: true } });
  return {
    daemon,
    url: `http://localhost:${port}`,
    token,
    catalog,
    input: injector,
    started: () => runner.spawned.map(({ command, args }) => [command, ...args].join(" ")),
  };
}

/** Pictures come from here instead of a media server, everything outside of the daemon stays silent. */
export async function isolate(context: BrowserContext): Promise<void> {
  await context.route(
    (url) => url.hostname !== "localhost",
    (route) => route.abort(),
  );
  await context.route("**/img/v1/**", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: artwork(new URL(route.request().url()).pathname) }),
  );
}

/** The launcher as the kiosk opens it. */
export async function openLauncher(page: Page, { url, token }: Appliance): Promise<void> {
  await page.goto(`${url}/?token=${token}`);
  await expect(page.getByRole("button", { name: /Nordlicht/ }).first()).toBeVisible();
}

export const focused = (page: Page) => page.locator(".is-focused");

/** Goes down with the arrow key until `name` is focused. */
export async function moveDownTo(page: Page, name: RegExp): Promise<void> {
  await expect(async () => {
    await page.keyboard.press("ArrowDown");
    await expect(focused(page)).toHaveAccessibleName(name, { timeout: 300 });
  }).toPass({ intervals: [50] });
}

export const test = base.extend<{ tv: Appliance }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names of the fixtures from this pattern.
  tv: async ({}, use) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "qp-e2e-"));
    const tv = await boot(dataDir);
    await use(tv);
    await tv.daemon.stop();
    await rm(dataDir, { recursive: true, force: true });
  },
  context: async ({ context }, use) => {
    await isolate(context);
    const errors: string[] = [];
    context.on("weberror", (e) => errors.push(String(e.error())));
    await use(context);
    expect(errors, "errors in the page").toEqual([]);
  },
});
