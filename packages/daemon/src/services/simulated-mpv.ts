import { Duplex } from "node:stream";
import type { ManagedProcess, ProcessExit, ProcessRunner } from "./app-manager.js";
import type { SocketConnector } from "./player-host.js";

/** A film with a choice, so the track selection can be tried without mpv. */
const SIMULATED_TRACKS = [
  { id: 1, type: "video", codec: "hevc", selected: true },
  { id: 1, type: "audio", lang: "ger", codec: "ac3", "demux-channel-count": 6, selected: true },
  { id: 2, type: "audio", lang: "eng", codec: "eac3", "demux-channel-count": 6 },
  { id: 1, type: "sub", lang: "ger", codec: "subrip" },
];

/**
 * In-memory stand-in for mpv (`--simulate`): a fake process plus a JSON-IPC peer that keeps `pause` and the
 * position, so a simulated playback shows up in `state.media` and reacts to transport commands.
 */
export function createSimulatedMpv(): {
  processSpawner: ProcessRunner;
  socketConnector: SocketConnector;
  ipcFiles: false;
} {
  const processes = new Map<string, (exit: ProcessExit) => void>();
  let pid = 5000;

  const processSpawner: ProcessRunner = {
    spawn(_command, args): ManagedProcess {
      const ipcPath = args.find((a) => a.startsWith("--input-ipc-server="))?.slice("--input-ipc-server=".length) ?? "";
      const listeners = new Set<(exit: ProcessExit) => void>();
      const exit = (result: ProcessExit): void => {
        if (!processes.delete(ipcPath)) return;
        for (const listener of [...listeners]) listener(result);
      };
      processes.set(ipcPath, exit);
      return {
        pid: pid++,
        kill: () => queueMicrotask(() => exit({ code: null, signal: "SIGTERM" })),
        onExit: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };

  const socketConnector: SocketConnector = async (ipcPath) => {
    if (!processes.has(ipcPath)) throw new Error("no simulated mpv");
    const properties: Record<string, unknown> = { pause: false, "time-pos": 0, "audio-device-list": [] };
    const observed = new Map<string, number>();
    let buffer = "";
    const peer: Duplex = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        buffer += String(chunk);
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          const { command, request_id } = JSON.parse(buffer.slice(0, nl)) as { command: unknown; request_id: number };
          buffer = buffer.slice(nl + 1);
          handle(command, request_id);
        }
        callback();
      },
    });
    const send = (message: object): void => {
      if (!peer.destroyed) peer.push(`${JSON.stringify(message)}\n`);
    };
    const set = (name: string, value: unknown): void => {
      properties[name] = value;
      const id = observed.get(name);
      if (id !== undefined) send({ event: "property-change", id, name, data: value });
    };
    function handle(command: unknown, request_id: number): void {
      // Commands with named arguments (`osd-overlay`) are an object; there is nothing to simulate for them.
      const [name, first, second] = Array.isArray(command) ? command : [];
      send({ request_id, error: "success", data: name === "get_property" ? properties[String(first)] : null });
      if (name === "observe_property") {
        observed.set(String(second), Number(first));
        set(String(second), properties[String(second)] ?? null);
      } else if (name === "set_property") {
        set(first === "start" ? "time-pos" : String(first), first === "start" ? Number(second) : second);
      } else if (name === "cycle" && first === "pause") {
        set("pause", properties["pause"] !== true);
      } else if (name === "seek") {
        send({ event: "seek" });
        set("time-pos", Number(first));
        send({ event: "playback-restart" });
      } else if (name === "loadfile") {
        set("track-list", SIMULATED_TRACKS);
        send({ event: "file-loaded" });
      } else if (name === "quit") {
        queueMicrotask(() => processes.get(ipcPath)?.({ code: 0, signal: null }));
      }
    }
    return peer;
  };

  return { processSpawner, socketConnector, ipcFiles: false };
}
