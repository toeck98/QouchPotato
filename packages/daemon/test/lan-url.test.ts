import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { lanAddresses, lanRemoteUrls } from "../src/index.js";

const nic = (address: string, extra: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo =>
  ({
    address,
    family: "IPv4",
    internal: false,
    mac: "aa:bb:cc:00:11:22",
    netmask: "255.255.255.0",
    cidr: null,
    ...extra,
  }) as NetworkInterfaceInfo;
const LOOPBACK = { lo: [nic("127.0.0.1", { internal: true, mac: "00:00:00:00:00:00" })] };
const addresses = (interfaces: Record<string, NetworkInterfaceInfo[]>) =>
  lanAddresses(() => ({ ...LOOPBACK, ...interfaces }));

describe("lanAddresses", () => {
  it("prefers cable over Wi-Fi and private over public addresses", () => {
    expect(
      addresses({
        Öffentlich: [nic("203.0.113.7")],
        WLAN: [nic("192.168.1.30")],
        Ethernet: [nic("fe80::1", { family: "IPv6" }), nic("192.168.1.20")],
      }),
    ).toEqual(["192.168.1.20", "192.168.1.30", "203.0.113.7"]);
  });

  it("skips loopback and link-local addresses", () => {
    expect(addresses({ Ethernet: [nic("169.254.10.1")], "Wi-Fi": [nic("10.0.0.5")] })).toEqual(["10.0.0.5"]);
  });

  it.each([
    ["vEthernet (WSL)", {}],
    ["vEthernet (Default Switch)", {}],
    ["Ethernet 3", { mac: "00:15:5d:01:02:03" }],
    ["VirtualBox Host-Only Network", {}],
    ["Ethernet 4", { mac: "0a:00:27:00:00:0b" }],
    ["VMware Network Adapter VMnet8", {}],
    ["NordLynx", {}],
    ["Tailscale", {}],
    ["wg0", {}],
    ["tun0", {}],
    ["docker0", {}],
    ["br-0123456789ab", {}],
    ["veth12ab", {}],
    ["Ethernet 5", { netmask: "255.255.255.255" }],
    ["Ethernet 6", { mac: "00:00:00:00:00:00" }],
  ])("leaves out the virtual adapter %s", (name, extra) => {
    expect(addresses({ [name]: [nic("172.20.0.1", extra)], Ethernet: [nic("192.168.1.20")] })).toEqual([
      "192.168.1.20",
    ]);
  });

  it("recognises Tailscale by its address", () => {
    expect(addresses({ x: [nic("100.101.102.103")], "Wi-Fi": [nic("192.168.1.20")] })).toEqual(["192.168.1.20"]);
  });

  it("keeps an external Hyper-V switch, which carries the real network", () => {
    expect(addresses({ "vEthernet (Extern)": [nic("192.168.1.20")] })).toEqual(["192.168.1.20"]);
  });

  it("takes virtual adapters if there is nothing else (the appliance is a virtual machine)", () => {
    expect(addresses({ Ethernet: [nic("192.168.1.20", { mac: "00:0c:29:01:02:03" })] })).toEqual(["192.168.1.20"]);
  });

  it("never throws", () => {
    expect(
      lanAddresses(() => {
        throw new Error("sandbox");
      }),
    ).toEqual([]);
  });
});

describe("lanRemoteUrls", () => {
  const base = {
    host: "0.0.0.0",
    port: 8080,
    networkInterfaces: () => ({ ...LOOPBACK, Ethernet: [nic("192.168.1.20")] }),
    hostname: () => "htpc",
  };

  it("lists the address first, then the host name", () => {
    expect(lanRemoteUrls(base)).toEqual([
      "http://192.168.1.20:8080/remote",
      "http://htpc.local:8080/remote",
      "http://htpc:8080/remote",
    ]);
    expect(lanRemoteUrls({ ...base, host: "::", port: 80 })[0]).toBe("http://192.168.1.20/remote");
  });

  it("falls back to the host name without a network address", () => {
    const offline = { ...base, networkInterfaces: () => LOOPBACK };
    expect(lanRemoteUrls(offline)[0]).toBe("http://htpc.local:8080/remote");
    expect(lanRemoteUrls({ ...offline, hostname: () => "htpc.example.org" })).toEqual([
      "http://htpc.example.org:8080/remote",
    ]);
    expect(lanRemoteUrls({ ...offline, hostname: () => "localhost" })).toEqual([]);
    expect(lanRemoteUrls({ ...offline, hostname: () => "bad name/" })).toEqual([]);
  });

  it("prefers HTTPS with the names of the certificate", () => {
    const hostnames = ["tv.example.org", "*.example.org", "localhost"];
    expect(lanRemoteUrls({ ...base, tls: { port: 8443, hostnames } }).slice(0, 2)).toEqual([
      "https://tv.example.org:8443/remote",
      "http://192.168.1.20:8080/remote",
    ]);
    expect(lanRemoteUrls({ ...base, tls: { port: 443, hostnames } })[0]).toBe("https://tv.example.org/remote");
    // Without names nobody knows what the certificate is for.
    expect(lanRemoteUrls({ ...base, tls: { port: 8443, hostnames: [] } })[0]).toBe("http://192.168.1.20:8080/remote");
  });

  it("only offers the address the daemon is bound to", () => {
    expect(lanRemoteUrls({ ...base, host: "192.168.1.99" })).toEqual(["http://192.168.1.99:8080/remote"]);
    expect(lanRemoteUrls({ ...base, host: "fd00::5" })).toEqual(["http://[fd00::5]:8080/remote"]);
  });

  it.each(["127.0.0.1", "localhost", "::1"])("is empty if the daemon only listens on %s", (host) => {
    expect(lanRemoteUrls({ ...base, host, tls: { port: 8443, hostnames: ["tv.example.org"] } })).toEqual([]);
  });
});
