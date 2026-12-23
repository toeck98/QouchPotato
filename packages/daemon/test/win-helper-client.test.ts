import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ProcessWinHelperClient,
  SimulatedWinHelper,
  WIN_HELPER_METHODS,
  WinHelperError,
  type ProcessWinHelperClientOptions,
  type WinHelperEvent,
} from "../src/index.js";

// Tiny fake helper speaking NDJSON-RPC; behaviour is selected by method name.
const FAKE_HELPER = `
const fs = require("node:fs");
const readline = require("node:readline");
const marker = process.argv[2];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
process.stderr.write("fake helper started\\n");
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const id = req.id;
  switch (req.method) {
    case "helper.ping":
      return out({ id, result: { pong: true, version: "1.0.0", pid: process.pid, platform: "fake", protocolVersion: 1 } });
    case "test.echo":
      return out({ id, result: { method: req.method, params: req.params ?? null } });
    case "test.hang":
      return;
    case "test.error":
      return out({ id, error: { code: "not_supported", message: "nope" } });
    case "test.stderr":
      process.stderr.write("noise line one\\n");
      process.stderr.write('{"id":' + id + ',"result":"spoofed"}\\n');
      process.stdout.write("not json at all\\n");
      return out({ id, result: "clean" });
    case "test.crash":
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, "x");
        process.exit(3);
      }
      return out({ id, result: "recovered" });
    case "test.big":
      process.stdout.write("x".repeat(20000) + "\\n");
      return out({ id, result: "after-big" });
    case "test.event":
      out({ event: "smtc.changed", data: { supported: true } });
      return out({ id, result: "evented" });
    default:
      return out({ id, error: { code: "method_not_found", message: "unknown" } });
  }
});
rl.on("close", () => process.exit(0));
`;

let dir: string;
let script: string;
let seq = 0;
const clients: ProcessWinHelperClient[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-fake-helper-"));
  script = join(dir, "fake-helper.cjs");
  writeFileSync(script, FAKE_HELPER);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
});

async function rejection(promise: Promise<unknown>): Promise<WinHelperError> {
  try {
    await promise;
  } catch (e) {
    return e as WinHelperError;
  }
  throw new Error("expected promise to reject");
}

function makeClient(options: ProcessWinHelperClientOptions = {}): ProcessWinHelperClient {
  const marker = join(dir, `marker-${++seq}`);
  const client = new ProcessWinHelperClient({
    command: process.execPath,
    args: [script, marker],
    restartBaseDelayMs: 10,
    ...options,
  });
  clients.push(client);
  return client;
}

describe("ProcessWinHelperClient", () => {
  it("round-trips ping and generic calls with id correlation", async () => {
    const client = makeClient();
    const ping = await client.ping();
    expect(ping).toMatchObject({ pong: true, platform: "fake", protocolVersion: 1 });
    const [a, b] = await Promise.all([
      client.call<{ params: unknown }>("test.echo", { n: 1 }),
      client.call<{ params: unknown }>("test.echo", { n: 2 }),
    ]);
    expect(a.params).toEqual({ n: 1 });
    expect(b.params).toEqual({ n: 2 });
  });

  it("maps helper error responses to WinHelperError with the stable code", async () => {
    const client = makeClient();
    const err = await rejection(client.call("test.error"));
    expect(err).toBeInstanceOf(WinHelperError);
    expect(err.code).toBe("not_supported");
    expect(WIN_HELPER_METHODS.spawnInJob).toBe("process.spawnInJob");
  });

  it("times out requests that never get a response", async () => {
    const client = makeClient({ requestTimeoutMs: 100 });
    const err = await rejection(client.call("test.hang"));
    expect(err).toBeInstanceOf(WinHelperError);
    expect(err.code).toBe("timeout");
    // The client stays usable afterwards.
    await expect(client.ping()).resolves.toMatchObject({ pong: true });
  });

  it("isolates stderr and garbage stdout from protocol parsing", async () => {
    const stderr: string[] = [];
    const diagnostics: string[] = [];
    const client = makeClient({ onStderr: (l) => stderr.push(l), onDiagnostic: (m) => diagnostics.push(m) });
    await expect(client.call("test.stderr")).resolves.toBe("clean");
    await expect.poll(() => stderr.length).toBeGreaterThanOrEqual(3);
    expect(stderr).toContain("noise line one");
    expect(diagnostics.some((m) => m.includes("not valid JSON"))).toBe(true);
  });

  it("auto-restarts after an unexpected exit and rejects in-flight requests", async () => {
    const diagnostics: string[] = [];
    const client = makeClient({ onDiagnostic: (m) => diagnostics.push(m) });
    const first = await rejection(client.call("test.crash"));
    expect(first).toBeInstanceOf(WinHelperError);
    expect(first.code).toBe("unavailable");
    await expect.poll(() => diagnostics.some((m) => m.includes("restarted")), { timeout: 3000 }).toBe(true);
    await expect(client.call("test.crash")).resolves.toBe("recovered");
  });

  it("gives up after the restart limit when the binary cannot be spawned", async () => {
    const diagnostics: string[] = [];
    const client = new ProcessWinHelperClient({
      command: join(dir, "does-not-exist"),
      maxRestarts: 2,
      restartBaseDelayMs: 5,
      onDiagnostic: (m) => diagnostics.push(m),
    });
    clients.push(client);
    await client.ping().catch(() => undefined);
    await expect.poll(() => diagnostics.some((m) => m.includes("restart limit")), { timeout: 3000 }).toBe(true);
    const err = await rejection(client.ping());
    expect(err.code).toBe("unavailable");
  });

  it("discards oversized stdout lines and keeps working", async () => {
    const diagnostics: string[] = [];
    const client = makeClient({ maxLineBytes: 4096, onDiagnostic: (m) => diagnostics.push(m) });
    await expect(client.call("test.big")).resolves.toBe("after-big");
    expect(diagnostics.some((m) => m.includes("exceeds 4096"))).toBe(true);
    const err = await rejection(client.call("test.echo", { pad: "y".repeat(5000) }));
    expect(err.code).toBe("request_too_large");
  });

  it("delivers helper events to listeners", async () => {
    const client = makeClient();
    const events: WinHelperEvent[] = [];
    const off = client.onEvent((e) => events.push(e));
    await client.call("test.event");
    expect(events).toEqual([{ event: "smtc.changed", data: { supported: true } }]);
    off();
    await client.call("test.event");
    expect(events).toHaveLength(1);
  });

  it("stops cleanly and rejects later calls", async () => {
    const client = makeClient();
    const { pid } = await client.ping();
    await client.stop();
    await client.stop(); // idempotent
    const err = await rejection(client.ping());
    expect(err.code).toBe("stopped");
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("SimulatedWinHelper", () => {
  it("answers every read method deterministically", async () => {
    const sim = new SimulatedWinHelper({ idleMs: 1234, steamRunningAppId: 42 });
    expect((await sim.ping()).platform).toBe("simulated");
    const caps = await sim.getCapabilities();
    expect(caps.methods).toEqual(Object.values(WIN_HELPER_METHODS));
    expect(await sim.getIdleMs()).toEqual({ supported: true, idleMs: 1234 });
    sim.setIdleMs(5);
    expect((await sim.getIdleMs()).idleMs).toBe(5);
    expect((await sim.getSteamRunningAppId()).runningAppId).toBe(42);
    expect((await sim.getAudioEndpoints()).endpoints).toHaveLength(1);
    expect((await sim.getDisplayTopology()).displays[0]?.primary).toBe(true);
    expect(await sim.getSmtcState()).toMatchObject({ supported: true, sessions: [] });
  });

  it("tracks execution state and spawns with increasing pids", async () => {
    const sim = new SimulatedWinHelper({ firstPid: 100 });
    expect(await sim.setExecutionState({ keepAwake: true, keepDisplayOn: true })).toEqual({
      supported: true,
      keepAwake: true,
      keepDisplayOn: true,
    });
    expect((await sim.setExecutionState({ keepAwake: false, keepDisplayOn: true })).keepDisplayOn).toBe(false);
    const a = await sim.spawnInJob({ executable: "C:\\Tools\\app.exe", args: ["--x"] });
    const b = await sim.launchBreakaway({ executable: "C:\\Tools\\app.exe" });
    expect(a).toEqual({ pid: 100, mode: "job" });
    expect(b).toEqual({ pid: 101, mode: "breakaway" });
    expect(sim.spawned).toHaveLength(2);
  });

  it("rejects relative paths and shell hosts like the real helper", async () => {
    const sim = new SimulatedWinHelper();
    await expect(sim.spawnInJob({ executable: "app.exe" })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(sim.spawnInJob({ executable: "C:\\Windows\\System32\\cmd.exe" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("emits smtc events, unsubscribes, and rejects after stop", async () => {
    const sim = new SimulatedWinHelper();
    const events: WinHelperEvent[] = [];
    const off = sim.onEvent((e) => events.push(e));
    sim.setSmtcState({ supported: true, current: null, sessions: [] });
    off();
    sim.setSmtcState({ supported: true, current: null, sessions: [] });
    expect(events.map((e) => e.event)).toEqual(["smtc.changed"]);
    await sim.stop();
    await expect(sim.ping()).rejects.toMatchObject({ code: "stopped" });
  });
});
