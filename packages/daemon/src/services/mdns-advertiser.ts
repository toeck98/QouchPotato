import { isIP } from "node:net";
import { PROTOCOL_VERSION } from "@qouchpotato/protocol";

/**
 * mDNS / DNS-SD advertisement (PR 16): announces the daemon as `_qouchpotato._tcp.local.` so Home Assistant finds
 * the appliance (and follows it to a new IP address through the stable instance id).
 *
 * The TXT record is readable by everyone on the LAN and therefore only carries what `GET /health` reveals as well:
 * no tokens, pairing codes, user names or host names.
 */

/** Service type without protocol/domain: `_qouchpotato._tcp.local.` */
export const MDNS_SERVICE_TYPE = "qouchpotato";
/** WebSocket path announced in the TXT record. */
export const MDNS_WS_PATH = "/ws";
/** Upper bound for the goodbye packets on shutdown; a stuck socket must not block `stop()`. */
export const MDNS_STOP_TIMEOUT_MS = 2000;

export interface MdnsServiceInfo {
  /** Persistent appliance id. */
  instanceId: string;
  /** Daemon version. */
  version: string;
  /** Address the API is bound to (`0.0.0.0`, `::` or one interface address). */
  host: string;
  /** Port the API actually listens on. */
  port: number;
}

/** TXT keys are part of the contract with `custom_components/qouchpotato` (zeroconf step). */
export interface MdnsTxtRecord {
  id: string;
  ver: string;
  proto: string;
  /** `"1"` if the API speaks TLS. The announced port is always the HTTP one. */
  tls: "0" | "1";
  port: string;
  path: string;
}

export interface MdnsAdvertiser {
  /** Starts advertising. Rejects if the service cannot be published (callers treat that as non-fatal). */
  start(info: MdnsServiceInfo): Promise<void>;
  /** Sends the goodbye packets and frees the sockets. Idempotent, never rejects. */
  stop(): Promise<void>;
}

/** The part of a ciao service / responder this module uses (injectable for tests). */
export interface CiaoServiceLike {
  advertise(): Promise<void>;
}
export interface CiaoServiceOptionsLike {
  name: string;
  type: string;
  port: number;
  txt: Record<string, string>;
  disabledIpv6?: boolean;
  restrictedAddresses?: string[];
}
export interface CiaoResponderLike {
  createService(options: CiaoServiceOptionsLike): CiaoServiceLike;
  shutdown(): Promise<void>;
}

export interface CiaoMdnsAdvertiserOptions {
  /** Default: `getResponder()` of `@homebridge/ciao`, loaded on the first `start()`. */
  loadResponder?: () => Promise<CiaoResponderLike>;
  stopTimeoutMs?: number;
  log?: { info(message: string): void; warn(message: string): void };
}

export function mdnsTxtRecord(info: MdnsServiceInfo): MdnsTxtRecord {
  return {
    id: info.instanceId,
    ver: info.version,
    proto: String(PROTOCOL_VERSION),
    tls: "0",
    port: String(info.port),
    path: MDNS_WS_PATH,
  };
}

/** Unique per appliance (two boxes on one LAN) without revealing the computer's host name. */
export function mdnsServiceName(instanceId: string): string {
  const suffix = instanceId.replace(/[^0-9a-z]/gi, "").slice(0, 8);
  return suffix ? `QouchPotato ${suffix}` : "QouchPotato";
}

/** An API that is only bound to loopback cannot be reached from the LAN, so it is not announced either. */
export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "localhost" || h === "::1" || h.startsWith("127.") || h.startsWith("::ffff:127.");
}

// Lazy: importing ciao installs source-map-support globally, which simulated runs and tests do not need.
const loadCiaoResponder = async (): Promise<CiaoResponderLike> => (await import("@homebridge/ciao")).getResponder();

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Advertises through `@homebridge/ciao` (pure JavaScript, no Bonjour service needed on Windows). */
export class CiaoMdnsAdvertiser implements MdnsAdvertiser {
  private readonly loadResponder: () => Promise<CiaoResponderLike>;
  private readonly stopTimeoutMs: number;
  private readonly log: CiaoMdnsAdvertiserOptions["log"];
  private responder: CiaoResponderLike | null = null;
  private started = false;
  private stopping: Promise<void> | null = null;

  constructor(options: CiaoMdnsAdvertiserOptions = {}) {
    this.loadResponder = options.loadResponder ?? loadCiaoResponder;
    this.stopTimeoutMs = options.stopTimeoutMs ?? MDNS_STOP_TIMEOUT_MS;
    this.log = options.log;
  }

  async start(info: MdnsServiceInfo): Promise<void> {
    if (this.started || this.stopping) return;
    this.started = true;
    if (isLoopbackBind(info.host)) {
      this.log?.info("[mdns] API is bound to loopback only, not advertising it");
      return;
    }
    const responder = await this.loadResponder();
    if (this.stopping) {
      // stop() ran while the module was loading and could not see this responder.
      await responder.shutdown();
      return;
    }
    this.responder = responder;
    const service = responder.createService({
      name: mdnsServiceName(info.instanceId),
      type: MDNS_SERVICE_TYPE,
      port: info.port,
      txt: { ...mdnsTxtRecord(info) },
      ...(info.host === "0.0.0.0" ? { disabledIpv6: true } : {}),
      ...(isIP(info.host) !== 0 && info.host !== "0.0.0.0" && info.host !== "::"
        ? { restrictedAddresses: [info.host] }
        : {}),
    });
    await service.advertise();
    if (!this.stopping) this.log?.info(`[mdns] advertising _${MDNS_SERVICE_TYPE}._tcp.local. on port ${info.port}`);
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    const responder = this.responder;
    this.responder = null;
    if (!responder) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.stopTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([responder.shutdown(), timeout]);
    } catch (e) {
      this.log?.warn(`[mdns] goodbye failed: ${errMsg(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Does nothing: `--simulate` runs and tests never open multicast sockets. */
export class NoopMdnsAdvertiser implements MdnsAdvertiser {
  async start(_info: MdnsServiceInfo): Promise<void> {}
  async stop(): Promise<void> {}
}
