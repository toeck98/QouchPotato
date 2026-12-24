import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CiaoMdnsAdvertiser,
  DAEMON_VERSION,
  NoopMdnsAdvertiser,
  createDaemon,
  isLoopbackBind,
  loadConfig,
  mdnsServiceName,
  mdnsTxtRecord,
  type CiaoResponderLike,
  type CiaoServiceOptionsLike,
  type MdnsAdvertiser,
  type QouchPotatoDaemon,
} from "../src/index.js";

const INSTANCE = "11111111-2222-4333-8444-555555555555";
const INFO = { instanceId: INSTANCE, version: "1.2.3", host: "0.0.0.0", port: 8080 };

function fakeResponder(overrides: Partial<CiaoResponderLike> = {}) {
  const services: CiaoServiceOptionsLike[] = [];
  const advertise = vi.fn(async () => {});
  const responder = {
    createService: vi.fn((options: CiaoServiceOptionsLike) => {
      services.push(options);
      return { advertise };
    }),
    shutdown: vi.fn(async () => {}),
    ...overrides,
  };
  return { responder, services, advertise };
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("mDNS advertiser", () => {
  it("publishes exactly the agreed TXT keys (no secrets)", () => {
    expect(mdnsTxtRecord(INFO)).toEqual({
      id: INSTANCE,
      ver: "1.2.3",
      proto: "2",
      tls: "0",
      port: "8080",
      path: "/ws",
    });
  });

  it("derives a unique service name from the instance id", () => {
    expect(mdnsServiceName(INSTANCE)).toBe("QouchPotato 11111111");
    expect(mdnsServiceName("--")).toBe("QouchPotato");
  });

  it("recognises loopback binds", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "::1", "localhost", "::ffff:127.0.0.1"]) {
      expect(isLoopbackBind(host), host).toBe(true);
    }
    for (const host of ["0.0.0.0", "::", "192.168.1.5"]) expect(isLoopbackBind(host), host).toBe(false);
  });

  it("advertises _qouchpotato._tcp and says goodbye once on stop()", async () => {
    const { responder, services, advertise } = fakeResponder();
    const log = logger();
    const mdns = new CiaoMdnsAdvertiser({ loadResponder: async () => responder, log });
    await mdns.start(INFO);
    await mdns.start(INFO); // idempotent
    expect(services).toEqual([
      {
        name: "QouchPotato 11111111",
        type: "qouchpotato",
        port: 8080,
        txt: { ...mdnsTxtRecord(INFO) },
        disabledIpv6: true,
      },
    ]);
    expect(advertise).toHaveBeenCalledTimes(1);
    await Promise.all([mdns.stop(), mdns.stop()]);
    expect(responder.shutdown).toHaveBeenCalledTimes(1);
    await mdns.start(INFO); // stopped for good
    expect(services).toHaveLength(1);
  });

  it("restricts the records to the bound address and keeps IPv6 for a dual-stack bind", async () => {
    const one = fakeResponder();
    await new CiaoMdnsAdvertiser({ loadResponder: async () => one.responder }).start({ ...INFO, host: "192.168.1.5" });
    expect(one.services[0]?.restrictedAddresses).toEqual(["192.168.1.5"]);
    expect(one.services[0]?.disabledIpv6).toBeUndefined();
    const all = fakeResponder();
    await new CiaoMdnsAdvertiser({ loadResponder: async () => all.responder }).start({ ...INFO, host: "::" });
    expect(all.services[0]?.restrictedAddresses).toBeUndefined();
    expect(all.services[0]?.disabledIpv6).toBeUndefined();
  });

  it("never opens sockets for a loopback-only API", async () => {
    const loadResponder = vi.fn();
    const mdns = new CiaoMdnsAdvertiser({ loadResponder });
    await mdns.start({ ...INFO, host: "127.0.0.1" });
    await mdns.stop();
    expect(loadResponder).not.toHaveBeenCalled();
  });

  it("releases a responder that finished loading after stop()", async () => {
    const { responder, services } = fakeResponder();
    let loaded: (r: CiaoResponderLike) => void = () => {};
    const mdns = new CiaoMdnsAdvertiser({ loadResponder: () => new Promise((resolve) => (loaded = resolve)) });
    const starting = mdns.start(INFO);
    await mdns.stop();
    loaded(responder);
    await starting;
    expect(services).toEqual([]);
    expect(responder.shutdown).toHaveBeenCalledTimes(1);
  });

  it("stop() survives failing and hanging goodbyes", async () => {
    const log = logger();
    const failing = fakeResponder({ shutdown: () => Promise.reject(new Error("EPERM")) });
    const a = new CiaoMdnsAdvertiser({ loadResponder: async () => failing.responder, log });
    await a.start(INFO);
    await expect(a.stop()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith("[mdns] goodbye failed: EPERM");

    const hanging = fakeResponder({ shutdown: () => new Promise(() => {}) });
    const b = new CiaoMdnsAdvertiser({ loadResponder: async () => hanging.responder, stopTimeoutMs: 10 });
    await b.start(INFO);
    await expect(b.stop()).resolves.toBeUndefined();
  });
});

describe("mDNS wiring", () => {
  const daemons: QouchPotatoDaemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  function make(mdns?: MdnsAdvertiser) {
    const config = loadConfig();
    const log = logger();
    const d = createDaemon({
      config: {
        ...config,
        server: { host: "127.0.0.1", port: 0, allow_insecure_no_auth: true },
        cec: { ...config.cec, enabled: false },
        hyperion: { ...config.hyperion, enabled: false },
        mqtt: { ...config.mqtt, enabled: false },
      },
      simulate: true,
      autoLaunch: false,
      staticUi: {},
      instanceId: INSTANCE,
      logger: log,
      ...(mdns ? { mdns } : {}),
    });
    daemons.push(d);
    return { d, log };
  }

  it("simulated daemons use the no-op advertiser", async () => {
    const { d } = make();
    expect(d.mdns).toBeInstanceOf(NoopMdnsAdvertiser);
    await d.start();
    await d.stop();
  });

  it("starts with the real port after the API listens and stops with the daemon", async () => {
    const mdns = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const { d } = make(mdns);
    expect(mdns.start).not.toHaveBeenCalled();
    const info = await d.start();
    expect(mdns.start).toHaveBeenCalledExactlyOnceWith({
      instanceId: INSTANCE,
      version: DAEMON_VERSION,
      host: "127.0.0.1",
      port: info.port,
    });
    await d.stop();
    expect(mdns.stop).toHaveBeenCalledTimes(1);
  });

  it("a failing advertisement is only a warning", async () => {
    const { d, log } = make({ start: () => Promise.reject(new Error("EADDRINUSE")), stop: async () => {} });
    await d.start();
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith("[mdns] advertising failed: EADDRINUSE"));
  });
});
