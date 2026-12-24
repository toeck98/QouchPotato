import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Runs the external media tools: no shell, low priority, bounded output, and nothing survives an abort. */

export const TOOL_NAMES = ["yt-dlp", "ffmpeg", "ffprobe", "deno"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolFailure = "missing" | "timeout" | "aborted";

export class ToolError extends Error {
  constructor(
    readonly reason: ToolFailure,
    readonly tool: ToolName,
  ) {
    super(`${tool}: ${reason}`);
    this.name = "ToolError";
  }
}

export interface ToolRunOptions {
  timeoutMs: number;
  signal: AbortSignal;
  /** Working directory; temporary files of the tool end up here too. */
  cwd: string;
}

export interface ToolResult {
  code: number;
  stdout: string;
  /** The last part of it. */
  stderr: string;
}

export interface ToolRunner {
  /** Resolves with any exit code; rejects with {@link ToolError}. */
  run(tool: ToolName, args: readonly string[], options: ToolRunOptions): Promise<ToolResult>;
  /** Path of a tool, `null` if it is not installed. */
  locate(tool: ToolName): string | null;
}

const MAX_STDOUT = 4 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
/** Everything else (tokens of the daemon!) stays out of the environment of the tools. */
const ENV_ALLOWED = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "LANG", "LC_ALL"];

export interface ProcessToolRunnerOptions {
  /** Installation directory of the tools; searched before `PATH`. */
  toolsDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export class ProcessToolRunner implements ToolRunner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly win: boolean;

  constructor(private readonly options: ProcessToolRunnerOptions) {
    this.env = options.env ?? process.env;
    this.win = (options.platform ?? process.platform) === "win32";
  }

  locate(tool: ToolName): string | null {
    const file = this.win ? `${tool}.exe` : tool;
    const search = (this.env["PATH"] ?? this.env["Path"] ?? "").split(path.delimiter);
    for (const dir of [this.options.toolsDir, ...search]) {
      // Relative entries would depend on the working directory.
      if (!path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, file);
      try {
        accessSync(candidate, this.win ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        /* next */
      }
    }
    return null;
  }

  run(tool: ToolName, args: readonly string[], { timeoutMs, signal, cwd }: ToolRunOptions): Promise<ToolResult> {
    if (signal.aborted) return Promise.reject(new ToolError("aborted", tool));
    const command = this.locate(tool);
    if (!command) return Promise.reject(new ToolError("missing", tool));
    const env: NodeJS.ProcessEnv = { TEMP: cwd, TMP: cwd, TMPDIR: cwd, HOME: cwd, USERPROFILE: cwd };
    for (const name of ENV_ALLOWED) {
      if (this.env[name] !== undefined) env[name] = this.env[name];
    }
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group: yt-dlp starts ffmpeg and deno, a kill has to reach them.
        detached: !this.win,
      });
      let failure: ToolFailure | null = null;
      const stop = (reason: ToolFailure): void => {
        failure ??= reason;
        this.killTree(child.pid);
      };
      const onAbort = (): void => stop("aborted");
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      signal.addEventListener("abort", onAbort);
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };

      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= MAX_STDOUT) stdout.push(chunk);
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-MAX_STDERR);
      });
      child.once("error", () => {
        if (child.pid !== undefined) return;
        cleanup();
        reject(new ToolError("missing", tool));
      });
      child.once("close", (code) => {
        cleanup();
        if (failure) reject(new ToolError(failure, tool));
        else resolve({ code: code ?? -1, stdout: Buffer.concat(stdout).toString("utf8"), stderr });
      });
      if (child.pid !== undefined) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          /* already gone */
        }
      }
    });
  }

  private killTree(pid: number | undefined): void {
    if (pid === undefined) return;
    if (this.win) {
      const taskkill = path.join(this.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe");
      execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
