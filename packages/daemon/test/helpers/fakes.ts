/**
 * Shared, hardware-free test doubles for cross-service integration tests.
 *
 * Every fake implements the *injectable* interface of the real service (ProcessRunner, CecProcessRunner,
 * CommandRunner, FetchLike, MqttClientLike, VpnFileSystem), so the production classes run unchanged on Linux
 * CI without koffi, cec-client, wireguard.exe, NordVPN.exe, Hyperion or an MQTT broker.
 */
import { fileURLToPath } from "node:url";
import {
  loadConfig,
  type CecProcess,
  type CecProcessRunner,
  type CommandResult,
  type CommandRunner,
  type ManagedProcess,
  type MqttClientLike,
  type MqttConnectOptions,
  type ProcessExit,
  type ProcessRunner,
  type QouchPotatoConfig,
  type SimulatedWindowController,
  type VpnFileSystem,
} from "../../src/index.js";

export const CONFIG_PATH = fileURLToPath(new URL("../../../../config/default.yaml", import.meta.url));

/** Loads config/default.yaml (fresh object per call, safe to mutate). */
export function defaultConfig(): QouchPotatoConfig {
  return loadConfig({ path: CONFIG_PATH });
}

/** Lets pending promise chains, microtasks and 0 ms timers settle. */
export async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}

/** Polls `fn` until it is truthy (real timers only). */
export async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// App processes (AppManager)
// ---------------------------------------------------------------------------

export class FakeAppProcess implements ManagedProcess {
  killed = false;
  private readonly listeners = new Set<(e: ProcessExit) => void>();
  constructor(
    readonly pid: number,
    private readonly onKill: (p: FakeAppProcess) => void,
  ) {}
  kill(): void {
    this.killed = true;
    this.onKill(this);
    this.exit({ code: null, signal: "SIGTERM" });
  }
  onExit(l: (e: ProcessExit) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  /** Simulates the process ending on its own (crash / user closed it). */
  exit(e: ProcessExit): void {
    for (const l of [...this.listeners]) l(e);
  }
}

/** Spawns fake processes and (optionally) a simulated top-level window per process. */
export class FakeAppRunner implements ProcessRunner {
  readonly spawned: { command: string; args: readonly string[]; proc: FakeAppProcess }[] = [];
  nextPid = 1000;
  createWindow = true;
  constructor(private readonly windows: SimulatedWindowController) {}
  spawn(command: string, args: readonly string[]): ManagedProcess {
    const pid = this.nextPid++;
    const proc = new FakeAppProcess(pid, (p) => this.windows.removeWindowsOfPid(p.pid));
    if (this.createWindow) this.windows.addWindow({ pid, title: `window-${pid}` });
    this.spawned.push({ command, args, proc });
    return proc;
  }
  procOf(pid: number | undefined): FakeAppProcess {
    const hit = this.spawned.find((s) => s.proc.pid === pid);
    if (!hit) throw new Error(`no fake process with pid ${String(pid)}`);
    return hit.proc;
  }
}

// ---------------------------------------------------------------------------
// cec-client
// ---------------------------------------------------------------------------

export class FakeCecProcess implements CecProcess {
  readonly stdin: string[] = [];
  killed = false;
  quitOnQ = true;
  private readonly out = new Set<(l: string) => void>();
  private readonly err = new Set<(l: string) => void>();
  private readonly exits = new Set<(e: ProcessExit) => void>();
  write(line: string): void {
    this.stdin.push(line);
    if (line === "q" && this.quitOnQ) this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.killed = true;
    this.exit({ code: null, signal: "SIGTERM" });
  }
  onStdout(l: (line: string) => void): () => void {
    this.out.add(l);
    return () => this.out.delete(l);
  }
  onStderr(l: (line: string) => void): () => void {
    this.err.add(l);
    return () => this.err.delete(l);
  }
  onExit(l: (e: ProcessExit) => void): () => void {
    this.exits.add(l);
    return () => this.exits.delete(l);
  }
  stdout(line: string): void {
    for (const l of [...this.out]) l(line);
  }
  stderr(line: string): void {
    for (const l of [...this.err]) l(line);
  }
  exit(e: ProcessExit): void {
    for (const l of [...this.exits]) l(e);
  }
}

export class FakeCecRunner implements CecProcessRunner {
  readonly spawned: FakeCecProcess[] = [];
  throwOnSpawn = false;
  spawn(): CecProcess {
    if (this.throwOnSpawn) throw new Error("spawn ENOENT");
    const proc = new FakeCecProcess();
    this.spawned.push(proc);
    return proc;
  }
  get last(): FakeCecProcess {
    const p = this.spawned.at(-1);
    if (!p) throw new Error("cec-client was never spawned");
    return p;
  }
}

// ---------------------------------------------------------------------------
// wireguard.exe / NordVPN.exe, IP insights, profile files
// ---------------------------------------------------------------------------

export class FakeCommandRunner implements CommandRunner {
  readonly calls: { command: string; args: string[] }[] = [];
  /** Optional per-call result queue; default exit 0. */
  readonly results: CommandResult[] = [];
  /** Called before a call resolves (e.g. to simulate NordVPN.exe stealing focus). */
  onRun: ((command: string, args: readonly string[]) => void) | null = null;
  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    this.calls.push({ command, args: [...args] });
    this.onRun?.(command, args);
    return this.results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
  }
  get lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(" "));
  }
}

/** NordVPN "get_user_info_data" double that follows the tunnel state of the fake runner. */
export class FakeIpInsights {
  protected_ = false;
  country = "Germany";
  down = false;
  requests = 0;
  fetch = async (): Promise<Response> => {
    this.requests++;
    if (this.down) throw new TypeError("fetch failed");
    return this.protected_
      ? jsonResponse({
          status: true,
          ip: "185.1.2.3",
          country: this.country,
          city: "Frankfurt",
          isp: "M247",
        })
      : jsonResponse({
          status: false,
          ip: "93.0.0.1",
          country: "Germany",
          city: "Berlin",
          isp: "Telekom",
        });
  };
}

export class MemoryFs implements VpnFileSystem {
  readonly files = new Map<string, string>();
  readonly writes: string[] = [];
  async readFile(path: string): Promise<string> {
    const v = this.files.get(path);
    if (v === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return v;
  }
  async writeFile(path: string, data: string): Promise<void> {
    this.writes.push(path);
    this.files.set(path, data);
  }
}

// ---------------------------------------------------------------------------
// Hyperion JSON-RPC
// ---------------------------------------------------------------------------

interface Priority {
  priority: number;
  componentId: string;
  visible: boolean;
  owner?: string;
  value?: { RGB: number[] };
}

/** Stateful Hyperion.NG double: serverinfo reflects all previously sent commands. */
export class FakeHyperion {
  readonly requests: Record<string, any>[] = [];
  components: Record<string, boolean> = { ALL: true, LEDDEVICE: true, GRABBER: true };
  brightness = 80;
  priorities: Priority[] = [{ priority: 250, componentId: "GRABBER", visible: true, owner: "DX11" }];
  down = false;

  fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
    if (this.down) throw new TypeError("fetch failed");
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    this.requests.push(body);
    const ok = (extra: object = {}) => jsonResponse({ command: body.command, success: true, tan: 0, ...extra });
    switch (body.command) {
      case "serverinfo":
        return ok({
          info: {
            components: Object.entries(this.components).map(([name, enabled]) => ({
              name,
              enabled,
            })),
            adjustment: [{ brightness: this.brightness }],
            priorities: this.priorities,
          },
        });
      case "componentstate":
        this.components[body.componentstate.component] = body.componentstate.state;
        return ok();
      case "adjustment":
        this.brightness = body.adjustment.brightness;
        return ok();
      case "color":
        this.priorities = [
          {
            priority: body.priority,
            componentId: "COLOR",
            visible: true,
            value: { RGB: body.color },
          },
        ];
        return ok();
      case "effect":
        this.priorities = [
          {
            priority: body.priority,
            componentId: "EFFECT",
            visible: true,
            owner: body.effect.name,
          },
        ];
        return ok();
      case "clear":
        this.priorities = [{ priority: 250, componentId: "GRABBER", visible: true, owner: "DX11" }];
        return ok();
      default:
        return ok();
    }
  };

  /** Commands except the (very frequent) serverinfo polls. */
  commands(): Record<string, any>[] {
    return this.requests.filter((r) => r.command !== "serverinfo");
  }
}

// ---------------------------------------------------------------------------
// MQTT broker
// ---------------------------------------------------------------------------

export class FakeMqttClient implements MqttClientLike {
  readonly published: { topic: string; payload: string; retain?: boolean }[] = [];
  readonly subscribed: string[] = [];
  ended = false;
  private readonly listeners = new Map<string, ((...a: any[]) => void)[]>();
  publish(topic: string, payload: string, options: { retain?: boolean }, cb?: (e?: Error | null) => void): void {
    this.published.push({ topic, payload, retain: options.retain });
    cb?.(null);
  }
  subscribe(topic: string | string[], cb?: (e: Error | null) => void): void {
    this.subscribed.push(...(Array.isArray(topic) ? topic : [topic]));
    cb?.(null);
  }
  on(event: string, l: (...a: any[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), l]);
  }
  end(_force?: boolean, _opts?: object, cb?: () => void): void {
    this.ended = true;
    cb?.();
  }
  /** Broker side: emits client events (`connect`, `message`, `close`, `error`). */
  emit(event: string, ...args: any[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
  last(topic: string): string | undefined {
    return [...this.published].reverse().find((p) => p.topic === topic)?.payload;
  }
  count(topic: string): number {
    return this.published.filter((p) => p.topic === topic).length;
  }
}

export function fakeMqttFactory(client: FakeMqttClient) {
  const calls: { url: string; options: MqttConnectOptions }[] = [];
  const factory = (url: string, options: MqttConnectOptions): MqttClientLike => {
    calls.push({ url, options });
    return client;
  };
  return { factory, calls };
}
