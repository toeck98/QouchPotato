import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "../../core/atomic-write.js";
import type { WinHelperClient } from "../../platform/win-helper-client.js";
import { MusicError } from "./music-backend.js";

/**
 * The installed desktop app "YouTube Music" (pear-devs/pear-desktop, see docs/adr/0001): finds, configures, starts
 * and ends it. Its `config.json` may only be written while it is not running, it would overwrite the changes.
 */

export const PEAR_EXECUTABLE = "YouTube Music.exe";
export const PEAR_HOME = "https://music.youtube.com";
const DEFAULT_PORT = 26_538;

export interface PearApi {
  port: number;
  clients: readonly string[];
}

export interface PearApp {
  isInstalled(): boolean;
  /** How its API is configured; `null`: not at all. */
  api(): Promise<PearApi | null>;
  isRunning(): Promise<boolean>;
  /** Only while it is not running. `url`: what it opens (and plays) next, absent = where it was. */
  configure(options: { client: string; url?: string | undefined }): Promise<void>;
  /** In the background, without a window. */
  launch(): Promise<void>;
  quit(): Promise<void>;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const record = (v: unknown): Json => (isRecord(v) ? v : {});

/** The configuration QouchPotato needs; everything else stays as the user left it. */
export function pearConfig(current: Json, { client, url }: { client: string; url?: string | undefined }): Json {
  const plugins = record(current["plugins"]);
  const api = record(plugins["api-server"]);
  const known = Array.isArray(api["authorizedClients"]) ? api["authorizedClients"] : [];
  const { secret } = api;
  return {
    ...current,
    ...(url === undefined ? {} : { url }),
    options: {
      ...record(current["options"]),
      tray: true,
      appVisible: false,
      resumeOnStart: true,
      // Its dialog would cover the TV.
      autoUpdates: false,
    },
    plugins: {
      ...plugins,
      "api-server": {
        ...api,
        enabled: true,
        // The default is every network interface.
        hostname: "127.0.0.1",
        port: typeof api["port"] === "number" ? api["port"] : DEFAULT_PORT,
        useHttps: false,
        authStrategy: "AUTH_AT_FIRST",
        // The app itself takes the current time.
        secret: typeof secret === "string" && secret.length >= 32 ? secret : randomBytes(32).toString("hex"),
        authorizedClients: [...known.filter((c) => c !== client), client],
      },
    },
  };
}

export type PearCommandRunner = (command: string, args: readonly string[]) => Promise<string>;

const runCommand: PearCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { windowsHide: true, timeout: 10_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

export interface WindowsPearAppOptions {
  env?: NodeJS.ProcessEnv;
  helper?: Partial<Pick<WinHelperClient, "launchBreakaway">> | null;
  run?: PearCommandRunner;
  exists?: (file: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export class WindowsPearApp implements PearApp {
  private readonly run: PearCommandRunner;
  private readonly exists: (file: string) => boolean;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: WindowsPearAppOptions = {}) {
    this.run = options.run ?? runCommand;
    this.exists = options.exists ?? fs.existsSync;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  isInstalled(): boolean {
    return this.executable() !== null;
  }

  async api(): Promise<PearApi | null> {
    const config = await this.read();
    const api = record(record(config["plugins"])["api-server"]);
    if (api["enabled"] !== true || api["useHttps"] === true) return null;
    const { port, authorizedClients: clients } = api;
    return {
      port: typeof port === "number" ? port : DEFAULT_PORT,
      clients: Array.isArray(clients) ? clients.filter((c): c is string => typeof c === "string") : [],
    };
  }

  async isRunning(): Promise<boolean> {
    const list = await this.run("tasklist.exe", ["/FI", `IMAGENAME eq ${PEAR_EXECUTABLE}`, "/FO", "CSV", "/NH"]);
    return list.includes(`"${PEAR_EXECUTABLE}"`);
  }

  async configure(options: { client: string; url?: string | undefined }): Promise<void> {
    const file = this.configFile();
    const next = pearConfig(await this.read(), options);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await atomicWriteFile(file, JSON.stringify(next, null, "\t"), { mode: 0o600 });
  }

  async launch(): Promise<void> {
    const executable = this.executable();
    if (!executable) throw new MusicError("music_not_installed");
    const { helper } = this.options;
    // The music goes on while the daemon restarts, e.g. for an update.
    if (helper?.launchBreakaway) {
      await helper.launchBreakaway({ executable, cwd: path.dirname(executable) });
      return;
    }
    const child = spawn(executable, [], { detached: true, stdio: "ignore", cwd: path.dirname(executable) });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  }

  async quit(): Promise<void> {
    if (!(await this.isRunning())) return;
    // It hides in the tray when its window is closed. All of its processes share the name.
    await this.run("taskkill.exe", ["/F", "/IM", PEAR_EXECUTABLE]).catch(() => {});
    for (let i = 0; i < 20; i++) {
      if (!(await this.isRunning())) return;
      await this.sleep(250);
    }
    throw new MusicError("music_start_failed");
  }

  private executable(): string | null {
    const { LOCALAPPDATA, ProgramFiles } = (this.options.env ?? process.env) as Record<string, string | undefined>;
    const roots = [LOCALAPPDATA && path.join(LOCALAPPDATA, "Programs"), ProgramFiles].filter((r) => r !== undefined);
    return (
      roots
        .flatMap((root) => ["youtube-music", "YouTube Music"].map((dir) => path.join(root, dir, PEAR_EXECUTABLE)))
        .find((file) => this.exists(file)) ?? null
    );
  }

  private configFile(): string {
    const { APPDATA } = this.options.env ?? process.env;
    if (!APPDATA) throw new MusicError("music_config_unreadable");
    return path.join(APPDATA, "YouTube Music", "config.json");
  }

  /** `{}` before the first start of the app. */
  private async read(): Promise<Json> {
    try {
      const config: unknown = JSON.parse(await fs.promises.readFile(this.configFile(), "utf8"));
      if (isRecord(config)) return config;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new MusicError("music_config_unreadable", { cause });
    }
    throw new MusicError("music_config_unreadable");
  }
}
