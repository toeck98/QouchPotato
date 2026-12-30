import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { atomicWriteFile } from "../../core/atomic-write.js";
import { verifyDetachedSignature } from "../../core/openpgp.js";
import { extractZipEntry } from "../../core/zip.js";
import type { ToolName } from "../../platform/tool-runner.js";
import type { DownloadRef, DownloadRegistry, DownloadRetry } from "../downloads.js";
import { type LockedDownload, TOOLS_LOCK, YT_DLP_SIGNING_KEY } from "./tools-lock.js";

/**
 * Installs the media tools into the data directory (Windows). Versions and checksums are part of the release. Only
 * yt-dlp may get newer on its own, because an old one soon stops working: from its official releases, if the checksum
 * list carries the signature of the project.
 */

export const YT_DLP_CHECK_INTERVAL_MS = 7 * 24 * 3_600_000;
const YT_DLP_RELEASES = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const YT_DLP_DOWNLOADS = "https://github.com/yt-dlp/yt-dlp/releases/download";
const YT_DLP_ASSET = "yt-dlp.exe";
const YT_DLP_VERSION = /^\d{4}\.\d{2}\.\d{2}(?:\.\d{1,6})?$/;

const HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_BYTES = 512 * 1024 * 1024;

const stateSchema = z.object({
  // A function: the state is changed in place, a constant would be shared by every instance.
  tools: z.record(z.string(), z.object({ version: z.string(), bytes: z.number().int().positive() })).catch(() => ({})),
  yt_dlp_checked_at: z.number().catch(0),
});
type State = z.output<typeof stateSchema>;

export interface ToolInstallerOptions {
  /** Data directory of the tools; the daemon can write there in both installation modes. */
  dir: string;
  fetch?: typeof fetch;
  lock?: readonly LockedDownload[];
  /** OpenPGP key of yt-dlp as PEM, for tests. */
  signingKey?: string;
  updateYtDlp: boolean;
  /** yt-dlp was replaced: failures of the old one do not count any more. */
  onYtDlpUpdated?: () => void;
  /** Where downloads are listed with their progress. */
  downloads?: DownloadRegistry;
  /** Starts another attempt after a failure. */
  retry?: DownloadRetry;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string): void };
}

export interface ToolStatus {
  version: string | null;
  /** Why it could not be installed or updated. */
  error: string | null;
}

type Report = (bytesDownloaded: number, bytesTotal: number | null) => void;

export class ToolInstaller {
  private state: State | null = null;
  private readonly errors = new Map<ToolName, string>();
  private readonly now: () => number;
  private running: Promise<boolean> | null = null;

  constructor(private readonly options: ToolInstallerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Installs what is missing or outdated; concurrent calls share one pass. `true`: every tool is there. */
  ensure(signal: AbortSignal): Promise<boolean> {
    this.running ??= this.run(signal).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Loads a tool (and those from the same archive) again. The old files stay in place until the new ones are there.
   */
  async reinstall(tool: ToolName, signal: AbortSignal): Promise<boolean> {
    await this.running?.catch(() => false);
    const state = await this.readState();
    const entry = this.lock.find(({ tools }) => tool in tools);
    if (!entry) return false;
    for (const name of Object.keys(entry.tools)) delete state.tools[name];
    // The pinned version comes first, then whatever is newer.
    if (tool === "yt-dlp") state.yt_dlp_checked_at = 0;
    await this.writeState(state);
    return this.ensure(signal);
  }

  status(): Partial<Record<ToolName, ToolStatus>> {
    const result: Partial<Record<ToolName, ToolStatus>> = {};
    for (const { tools } of this.lock) {
      for (const tool of Object.keys(tools) as ToolName[]) {
        result[tool] = { version: this.state?.tools[tool]?.version ?? null, error: this.errors.get(tool) ?? null };
      }
    }
    return result;
  }

  private get lock(): readonly LockedDownload[] {
    return this.options.lock ?? TOOLS_LOCK;
  }

  private async run(signal: AbortSignal): Promise<boolean> {
    await fs.mkdir(this.options.dir, { recursive: true });
    await this.removeLeftovers();
    const state = await this.readState();
    let complete = true;
    for (const entry of this.lock) {
      const tools = Object.keys(entry.tools) as ToolName[];
      if (await this.isInstalled(state, entry, tools)) {
        for (const tool of tools) this.errors.delete(tool);
        const id = `tool:${tools[0]}`;
        // A failed look for a newer yt-dlp is only over once a later look worked.
        const looks = tools[0] === "yt-dlp" && this.options.updateYtDlp;
        const status = this.options.downloads?.get(id)?.status;
        if ((status === "failed" || status === "queued") && !looks) this.options.downloads?.remove(id);
        continue;
      }
      const work = (report: Report) => this.install(entry, signal, report);
      if (!(await this.attempt(tools, signal, work))) complete = false;
    }
    if (this.options.updateYtDlp && this.now() - state.yt_dlp_checked_at >= YT_DLP_CHECK_INTERVAL_MS) {
      // A failure keeps the installed version; the next pass tries again.
      const work = (report: Report) => this.updateYtDlp(state, signal, report);
      if (await this.attempt(["yt-dlp"], signal, work)) {
        state.yt_dlp_checked_at = this.now();
        await this.writeState(state);
      }
    }
    return complete;
  }

  private async attempt(
    tools: readonly ToolName[],
    signal: AbortSignal,
    work: (report: Report) => Promise<void>,
  ): Promise<boolean> {
    const { downloads } = this.options;
    const retry = this.options.retry ?? null;
    const ref: DownloadRef = { id: `tool:${tools[0]}`, kind: "tool", title: tools.join(", ") };
    let loading = false;
    const report: Report = (bytesDownloaded, bytesTotal) => {
      const progressPct = bytesTotal ? (bytesDownloaded / bytesTotal) * 100 : null;
      const state = { status: "downloading" as const, progressPct, bytesDownloaded, bytesTotal };
      downloads?.set(ref, state, retry);
      loading = true;
    };
    try {
      await work(report);
      for (const tool of tools) this.errors.delete(tool);
      if (loading) downloads?.set(ref, { status: "completed" });
      // An earlier failure is over, although nothing had to be loaded.
      else if (downloads?.get(ref.id)?.status !== "completed") downloads?.remove(ref.id);
      return true;
    } catch (e) {
      if (signal.aborted) {
        if (loading) downloads?.set(ref, { status: "cancelled" });
        return false;
      }
      const reason = e instanceof Error ? e.message : String(e);
      for (const tool of tools) this.errors.set(tool, reason);
      downloads?.set(ref, { status: "failed", error: reason }, retry);
      this.options.log?.warn(`[tools] installing ${tools.join(", ")} failed: ${reason}`);
      return false;
    }
  }

  private async isInstalled(state: State, entry: LockedDownload, tools: readonly ToolName[]): Promise<boolean> {
    for (const tool of tools) {
      const known = state.tools[tool];
      const stat = await fs.stat(this.target(tool)).catch(() => null);
      if (!known || stat?.size !== known.bytes) return false;
      const newer = tool === "yt-dlp" && this.options.updateYtDlp && compareVersions(known.version, entry.version) > 0;
      if (known.version !== entry.version && !newer) return false;
    }
    return true;
  }

  private install(entry: LockedDownload, signal: AbortSignal, report: Report): Promise<void> {
    return this.withTempDir(async (tmp) => {
      const archive = path.join(tmp, "download");
      await this.download(entry.url, archive, entry.bytes, entry.sha256, signal, report);
      for (const [tool, member] of Object.entries(entry.tools) as [ToolName, string | null][]) {
        let file = archive;
        if (member !== null) {
          file = path.join(tmp, `${tool}.exe`);
          await extractZipEntry(archive, member, file, MAX_TOOL_BYTES);
        }
        await this.activate(tool, entry.version, file);
      }
    });
  }

  private async updateYtDlp(state: State, signal: AbortSignal, report: Report): Promise<void> {
    const release = z.object({ tag_name: z.string() }).parse(JSON.parse(await this.text(YT_DLP_RELEASES, signal)));
    const version = release.tag_name;
    if (!YT_DLP_VERSION.test(version)) throw new Error("unexpected yt-dlp version");
    if (compareVersions(version, state.tools["yt-dlp"]?.version ?? "0") <= 0) return;
    const base = `${YT_DLP_DOWNLOADS}/${version}`;
    const sums = await this.bytes(`${base}/SHA2-256SUMS`, signal);
    const signature = await this.bytes(`${base}/SHA2-256SUMS.sig`, signal);
    if (!verifyDetachedSignature(sums, signature, this.options.signingKey ?? YT_DLP_SIGNING_KEY)) {
      throw new Error("the signature of the yt-dlp release is not valid");
    }
    const line = sums
      .toString("utf8")
      .split("\n")
      .find((l) => l.trimEnd().endsWith(`  ${YT_DLP_ASSET}`));
    const sha256 = /^[a-f0-9]{64}(?= )/.exec(line ?? "")?.[0];
    if (!sha256) throw new Error("the yt-dlp release has no checksum for Windows");
    await this.withTempDir(async (tmp) => {
      const file = path.join(tmp, "download");
      await this.download(`${base}/${YT_DLP_ASSET}`, file, null, sha256, signal, report);
      await this.activate("yt-dlp", version, file);
    });
    this.options.onYtDlpUpdated?.();
  }

  /** The tool may be running: Windows then refuses to replace it, but lets it be renamed. */
  private async activate(tool: ToolName, version: string, file: string): Promise<void> {
    const target = this.target(tool);
    const { size } = await fs.stat(file);
    const old = `${target}.${randomBytes(4).toString("hex")}.old`;
    const moved = await fs.rename(target, old).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return false;
        throw new Error(`${tool} is in use (${e.code})`);
      },
    );
    try {
      await fs.rename(file, target);
    } catch (e) {
      if (moved) await fs.rename(old, target).catch(() => {});
      throw new Error(`${tool} cannot be replaced (${(e as NodeJS.ErrnoException).code})`);
    }
    if (moved) await fs.rm(old, { force: true }).catch(() => {});
    const state = await this.readState();
    state.tools[tool] = { version, bytes: size };
    await this.writeState(state);
    this.options.log?.info(`[tools] ${tool} ${version} installed`);
  }

  private target(tool: ToolName): string {
    return path.join(this.options.dir, `${tool}.exe`);
  }

  // ---- files -----------------------------------------------------------------

  private async withTempDir(work: (dir: string) => Promise<void>): Promise<void> {
    // Next to the target: renaming only works on the same drive.
    const tmp = path.join(this.options.dir, `.tmp-${randomBytes(6).toString("hex")}`);
    await fs.mkdir(tmp);
    try {
      await work(tmp);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  private async removeLeftovers(): Promise<void> {
    for (const name of await fs.readdir(this.options.dir)) {
      if (!/^\.tmp-[a-f0-9]{12}$|\.exe\.[a-f0-9]{8}\.old$/.test(name)) continue;
      await fs.rm(path.join(this.options.dir, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  private async readState(): Promise<State> {
    if (!this.state) {
      const text = await fs.readFile(path.join(this.options.dir, "state.json"), "utf8").catch(() => "{}");
      let value: unknown = {};
      try {
        value = JSON.parse(text);
      } catch {
        /* everything is installed again */
      }
      this.state = stateSchema.safeParse(value).data ?? { tools: {}, yt_dlp_checked_at: 0 };
    }
    return this.state;
  }

  private writeState(state: State): Promise<void> {
    return atomicWriteFile(path.join(this.options.dir, "state.json"), JSON.stringify(state));
  }

  // ---- HTTP ------------------------------------------------------------------

  /** Follows redirects itself: every hop has to be HTTPS on a host of GitHub. */
  private async get(url: string, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const { protocol, hostname } = new URL(current);
      if (protocol !== "https:" || !HOSTS.has(hostname)) throw new Error(`unexpected download host ${hostname}`);
      const response = await (this.options.fetch ?? globalThis.fetch)(current, {
        redirect: "manual",
        signal,
        headers: { "User-Agent": "QouchPotato" },
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!location) {
        if (response.ok) return response;
        await response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${response.status} from ${hostname}`);
      }
      await response.body?.cancel().catch(() => {});
      current = new URL(location, current).toString();
    }
    throw new Error("too many redirects");
  }

  private async bytes(url: string, signal: AbortSignal): Promise<Buffer> {
    const response = await this.get(url, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_TEXT_BYTES) throw new Error("the answer is too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  private async text(url: string, signal: AbortSignal): Promise<string> {
    return (await this.bytes(url, signal)).toString("utf8");
  }

  private async download(
    url: string,
    file: string,
    bytes: number | null,
    sha256: string,
    signal: AbortSignal,
    report: Report,
  ): Promise<void> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    const response = await this.get(url, limited);
    if (!response.body) throw new Error("empty download");
    const hash = createHash("sha256");
    let size = 0;
    const total = bytes ?? (Number(response.headers.get("content-length")) || null);
    report(0, total);
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        hash.update(chunk);
        report(size, total);
        done(size > (bytes ?? MAX_TOOL_BYTES) ? new Error("the download is larger than expected") : null, chunk);
      },
    });
    const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(body, check, createWriteStream(file, { flags: "wx", mode: 0o755 }), { signal: limited });
    if (hash.digest("hex") !== sha256) throw new Error("the checksum of the download is wrong");
  }
}

/** Numbers separated by dots. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < Math.max(x?.length ?? 0, y?.length ?? 0); i++) {
    const difference = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
