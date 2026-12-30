import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

/** Runs the external media tools: no shell, low priority, bounded output, and nothing survives an abort. */

export const TOOL_NAMES = ["yt-dlp", "ffmpeg", "ffprobe", "deno", "mpv"] as const;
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
  /** Called with the output while the tool runs, e.g. for a progress bar. */
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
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
  /**
   * `qp-winhelper.exe` (Windows): runs the tool in a job object, so that everything it started ends with it. Without
   * it only the tool itself can be stopped.
   */
  jobHost?: string | null;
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

  run(tool: ToolName, args: readonly string[], options: ToolRunOptions): Promise<ToolResult> {
    const { timeoutMs, signal, cwd, onOutput } = options;
    if (signal.aborted) return Promise.reject(new ToolError("aborted", tool));
    const command = this.locate(tool);
    if (!command) return Promise.reject(new ToolError("missing", tool));
    const env: NodeJS.ProcessEnv = { TEMP: cwd, TMP: cwd, TMPDIR: cwd, HOME: cwd, USERPROFILE: cwd };
    for (const name of ENV_ALLOWED) {
      if (this.env[name] !== undefined) env[name] = this.env[name];
    }
    const { jobHost } = this.options;
    const [file, argv] = jobHost ? [jobHost, ["--run-job", command, ...args]] : [command, args];
    return new Promise((resolve, reject) => {
      const child = spawn(file, argv, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        // The job host ends the job when its stdin closes, i.e. also when the daemon crashes.
        stdio: [jobHost ? "pipe" : "ignore", "pipe", "pipe"],
        // Own process group: yt-dlp starts ffmpeg and deno, a kill has to reach them.
        detached: !this.win && !jobHost,
      });
      let failure: ToolFailure | null = null;
      const stop = (reason: ToolFailure): void => {
        failure ??= reason;
        this.kill(child);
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
      // A listener is only for show: whatever it does must not break the run.
      const report = (chunk: string, stream: "stdout" | "stderr"): void => {
        try {
          onOutput?.(chunk, stream);
        } catch {
          /* ignored */
        }
      };
      const decoder = new StringDecoder("utf8");
      child.stdin?.on("error", () => {});
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= MAX_STDOUT) stdout.push(chunk);
        if (onOutput) report(decoder.write(chunk), "stdout");
      });
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-MAX_STDERR);
        report(chunk, "stderr");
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

  private kill(child: ChildProcess): void {
    if (this.win || this.options.jobHost || child.pid === undefined) {
      child.kill("SIGKILL");
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
