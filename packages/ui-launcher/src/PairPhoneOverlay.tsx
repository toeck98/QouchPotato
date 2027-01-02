import { useCallback, useEffect, useRef, useState } from "react";
import { FocusContext, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import QRCode from "qrcode";
import { CheckCircle2, Home, RefreshCw, Smartphone, Trash2, X } from "lucide-react";
import {
  type DaemonApi,
  DaemonHttpError,
  listPairedDevices,
  PAIRING_COMPLETED_EVENT,
  PAIRING_REVOKED_EVENT,
  type PairedDevice,
  type PairingStartResponse,
  pairingUrl,
  remoteUrlFor,
  revokeDevice,
  startPairing,
  useCapabilities,
} from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";
import { LanFirewallNotice } from "./LanFirewallNotice";
import { DAEMON_URL } from "./useDaemon";

const REMOTE_URL_OVERRIDE = (import.meta.env.VITE_REMOTE_URL as string | undefined) || null;
/** Without a pairing session, i.e. for daemons that cannot tell their LAN address. */
export const REMOTE_URL: string = REMOTE_URL_OVERRIDE ?? `${DAEMON_URL}/remote`;

/**
 * Legacy QR URL (daemons without pairing, ≤ 0.2.x): the QR code carries the API token so the phone is
 * authenticated right away. Daemons with `features.pairing` get a one-time 6-digit code instead (`?pair=`).
 */
export function remoteQrUrl(base: string, token: string | null): string {
  if (!token) return base;
  try {
    const u = new URL(base);
    u.searchParams.set("token", token);
    return u.toString();
  } catch {
    return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
  }
}

/** The legacy token QR code disappears on its own after this long (a pairing code lives until it expires). */
export const PAIR_QR_TIMEOUT_MS = 60_000;

const ROLE_LABELS: Record<PairedDevice["role"], string> = { device: "Handy", ha: "Home Assistant" };

function QrImage({ target }: { target: string }) {
  const [src, setSrc] = useState<string>("");
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(target, {
      margin: 1,
      width: 480,
      color: { dark: "#05060a", light: "#ffffff" },
    })
      .then((url) => !cancelled && setSrc(url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [target]);
  return src ? (
    <img src={src} alt="QR-Code Mobile Remote" className="h-[20rem] w-[20rem] rounded-[1rem] bg-white" />
  ) : (
    <div className="h-[20rem] w-[20rem]" />
  );
}

type Mode =
  | { kind: "loading" }
  /** Daemon without pairing: QR code with the API token (unchanged pre-PR-10 behaviour). */
  | { kind: "legacy" }
  | { kind: "pairing"; session: PairingStartResponse }
  | { kind: "error"; message: string };

const errorText = (e: unknown): string =>
  e instanceof DaemonHttpError ? e.message : e instanceof Error ? e.message : String(e);

/**
 * "Handy koppeln" overlay. With a pairing-capable daemon it starts a pairing session (`POST /api/v1/pairing/start`)
 * and shows the 6-digit code, its countdown and a QR code with `?pair=<code>` – the master token never leaves the
 * TV. It also lists the paired devices with an „Entfernen“ (revoke) button. Older daemons fall back to the
 * token QR code. Closes via the close button, the backdrop, Back/Escape (App key handler) or automatically when
 * the code expires (legacy: after {@link PAIR_QR_TIMEOUT_MS}).
 */
export function PairPhoneOverlay({ daemon, onClose }: { daemon: DaemonApi; onClose: () => void }) {
  const { ref, focusKey, focusSelf } = useFocusable<object, HTMLDivElement>({
    focusKey: "PAIR_OVERLAY",
    isFocusBoundary: true,
    focusBoundaryDirections: ["up", "down", "left", "right"],
    saveLastFocusedChild: false,
  });
  useEffect(() => {
    focusSelf();
  }, [focusSelf]);

  const { client, token } = daemon;
  const { capabilities, error: capsError } = useCapabilities(client);
  const pairingSupported = capabilities?.features?.pairing === true;
  const [mode, setMode] = useState<Mode>({ kind: "loading" });
  const [devices, setDevices] = useState<PairedDevice[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deadline, setDeadline] = useState(() => Date.now() + PAIR_QR_TIMEOUT_MS);
  const [now, setNow] = useState(() => Date.now());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true; // (StrictMode re-runs effects after a simulated unmount)
    return () => {
      mounted.current = false;
    };
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const refreshDevices = useCallback(async (): Promise<void> => {
    try {
      const list = await listPairedDevices(client.http);
      if (mounted.current) setDevices(list);
    } catch {
      /* the list is optional; the code still works */
    }
  }, [client]);

  const newCode = useCallback(async (): Promise<void> => {
    try {
      const session = await startPairing(client.http);
      if (!mounted.current) return;
      setMode({ kind: "pairing", session });
      const expires = Date.parse(session.expires_at);
      setDeadline(Number.isFinite(expires) ? expires : Date.now() + session.ttl_s * 1000);
      setNow(Date.now());
    } catch (e) {
      if (!mounted.current) return;
      // A daemon that advertises pairing but lacks the route is older than it claims: degrade to the token QR.
      if (e instanceof DaemonHttpError && e.status === 404) setMode({ kind: "legacy" });
      else setMode({ kind: "error", message: `Kopplung nicht möglich: ${errorText(e)}` });
    }
  }, [client]);

  // Decide the mode once the capabilities are known (fetch errors → legacy QR, like before PR 10).
  const decided = useRef(false);
  useEffect(() => {
    if (decided.current) return;
    if (pairingSupported) {
      decided.current = true;
      void newCode();
      void refreshDevices();
    } else if (capabilities || capsError) {
      decided.current = true;
      setMode({ kind: "legacy" });
    }
  }, [pairingSupported, capabilities, capsError, newCode, refreshDevices]);

  // Newly paired / revoked devices (v2 EVENTs for master connections): refresh the list; a used code is gone, so
  // a fresh one is shown for the next phone.
  useEffect(
    () =>
      client.onEvent((event) => {
        if (event.type !== "event") return;
        if (event.name === PAIRING_COMPLETED_EVENT) {
          const name = (event.payload as { name?: unknown } | null)?.name;
          setNotice(typeof name === "string" ? `${name} gekoppelt` : "Gerät gekoppelt");
          void refreshDevices();
          void newCode();
        } else if (event.name === PAIRING_REVOKED_EVENT) {
          void refreshDevices();
        }
      }),
    [client, refreshDevices, newCode],
  );

  // One close timer per deadline (legacy: 60 s from opening, pairing: code expiry).
  // While Windows asks about the firewall the dialog stays open, with a new code, to show how that went.
  const firewallBusy = useRef(false);
  useEffect(() => {
    const expire = (): void => {
      if (firewallBusy.current) void newCode();
      else onCloseRef.current();
    };
    const t = window.setTimeout(expire, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(t);
  }, [deadline, newCode]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const session = mode.kind === "pairing" ? mode.session : null;
  const remoteUrl = REMOTE_URL_OVERRIDE ?? remoteUrlFor(DAEMON_URL, session);
  // The next best address, e.g. if the PC is connected by cable and by Wi-Fi.
  const alternative =
    remoteUrl !== null && remoteUrl === session?.remote_url ? session.remote_urls?.find((u) => u !== remoteUrl) : null;
  const remaining = Math.max(0, Math.ceil((deadline - now) / 1000));

  const revoke = async (device: PairedDevice): Promise<void> => {
    try {
      await revokeDevice(client.http, device.id);
      setNotice(`${device.name} entfernt`);
    } catch (e) {
      setNotice(`Entfernen fehlgeschlagen: ${errorText(e)}`);
    }
    await refreshDevices();
  };

  return (
    <FocusContext.Provider value={focusKey}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: backdrop click is a mouse convenience; Back/Escape is handled globally */}
      <div
        data-testid="pair-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose(); // clicks inside the panel do not close it
        }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/80"
      >
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label="QR-Code zum Koppeln"
          className="flex max-h-[95vh] w-[44rem] flex-col items-center gap-[1.2rem] overflow-y-auto rounded-[2.4rem] bg-[#0b0d16] p-[2.5rem] shadow-2xl ring-1 ring-white/10"
        >
          <div className="flex w-full items-center justify-between">
            <h2 className="flex items-center gap-[1rem] text-[2.4rem] font-extrabold">
              <Smartphone className="h-[2.6rem] w-[2.6rem] text-indigo-300" /> Handy koppeln
            </h2>
            <Focusable
              focusKey="PAIR_CLOSE"
              onPress={onClose}
              label="QR-Code schließen"
              className="rounded-full bg-white/10 p-[0.9rem]"
            >
              <X className="h-[2rem] w-[2rem]" />
            </Focusable>
          </div>

          {mode.kind === "loading" && <div className="h-[20rem] text-[1.3rem] text-slate-400">Lade …</div>}

          {mode.kind === "legacy" && (
            <>
              <QrImage target={remoteQrUrl(REMOTE_URL, token)} />
              <div className="text-[1.3rem] text-slate-300">QR scannen oder öffnen:</div>
              {/* The token itself is only inside the QR code, never printed on the TV. */}
              <div className="break-all text-center text-[1.4rem] font-mono text-indigo-200">{REMOTE_URL}</div>
              {token && <div className="text-[1.15rem] text-slate-400">QR-Code enthält den Zugangs-Token</div>}
              <div className="text-[1.15rem] tabular-nums text-slate-400" aria-live="polite">
                Wird in {remaining} s automatisch ausgeblendet
              </div>
            </>
          )}

          {mode.kind === "pairing" && (
            <>
              {/* The firewall does not matter as long as the daemon only listens on this PC. */}
              {remoteUrl !== null && (
                <LanFirewallNotice http={client.http} returnFocusKey="PAIR_NEW_CODE" busyRef={firewallBusy} />
              )}
              {remoteUrl !== null ? (
                <>
                  <QrImage target={pairingUrl(remoteUrl, mode.session.code)} />
                  <div className="text-[1.3rem] text-slate-300">QR scannen oder in der Fernbedienung eingeben:</div>
                </>
              ) : (
                <div role="alert" className="rounded-[1.2rem] bg-amber-600/30 px-[1.6rem] py-[1rem] text-[1.3rem]">
                  QouchPotato ist nur auf diesem PC erreichbar. Damit sich ein Handy verbinden kann, muss in der
                  Konfiguration <span className="font-mono">server.host</span> auf 0.0.0.0 stehen.
                </div>
              )}
              <output
                data-testid="pair-code"
                aria-label={`Kopplungscode ${mode.session.code.split("").join(" ")}`}
                className="font-mono text-[4.6rem] font-black tracking-[0.5em] text-white tabular-nums"
              >
                {mode.session.code}
              </output>
              {remoteUrl !== null && (
                <div className="break-all text-center text-[1.3rem] font-mono text-indigo-200">{remoteUrl}</div>
              )}
              {alternative && (
                <div className="break-all text-center text-[1.1rem] text-slate-400">
                  Falls das nicht geht: <span className="font-mono">{alternative}</span>
                </div>
              )}
              <div className="text-[1.15rem] tabular-nums text-slate-400" aria-live="polite">
                Code gültig noch {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")} min · einmalig
                verwendbar
              </div>
              <Focusable
                focusKey="PAIR_NEW_CODE"
                onPress={() => void newCode()}
                label="Neuer Code"
                className="flex items-center gap-[0.7rem] rounded-full bg-white/10 px-[1.4rem] py-[0.7rem] text-[1.25rem] font-semibold"
              >
                <RefreshCw className="h-[1.5rem] w-[1.5rem]" /> Neuer Code
              </Focusable>
            </>
          )}

          {mode.kind === "error" && (
            <div role="alert" className="rounded-[1.2rem] bg-red-700/60 px-[1.6rem] py-[1rem] text-[1.4rem]">
              {mode.message}
            </div>
          )}

          {notice && (
            <div
              aria-live="polite"
              className="flex items-center gap-[0.7rem] text-[1.35rem] font-semibold text-emerald-300"
            >
              <CheckCircle2 className="h-[1.6rem] w-[1.6rem]" /> {notice}
            </div>
          )}

          {pairingSupported && devices !== null && (
            <section aria-label="Gekoppelte Geräte" className="w-full">
              <h3 className="mb-[0.6rem] text-[1.2rem] font-bold uppercase tracking-wider text-slate-400">
                Gekoppelte Geräte
              </h3>
              {devices.length === 0 ? (
                <div className="text-[1.25rem] text-slate-500">Noch keine Geräte gekoppelt</div>
              ) : (
                <ul className="flex flex-col gap-[0.6rem]">
                  {devices.map((d) => (
                    <li
                      key={d.id}
                      className="flex items-center justify-between gap-[1rem] rounded-[1.2rem] bg-white/5 px-[1.4rem] py-[0.8rem]"
                    >
                      <span className="flex min-w-0 items-center gap-[0.8rem] text-[1.4rem]">
                        {d.role === "ha" ? (
                          <Home className="h-[1.6rem] w-[1.6rem] shrink-0 text-sky-300" />
                        ) : (
                          <Smartphone className="h-[1.6rem] w-[1.6rem] shrink-0 text-indigo-300" />
                        )}
                        <span className="truncate font-semibold">{d.name}</span>
                        <span className="text-[1.1rem] text-slate-400">{ROLE_LABELS[d.role]}</span>
                      </span>
                      <Focusable
                        focusKey={`PAIR_REVOKE_${d.id}`}
                        onPress={() => void revoke(d)}
                        label={`${d.name} entfernen`}
                        className="flex items-center gap-[0.5rem] rounded-full bg-rose-600/40 px-[1.2rem] py-[0.5rem] text-[1.2rem] font-semibold"
                      >
                        <Trash2 className="h-[1.4rem] w-[1.4rem]" /> Entfernen
                      </Focusable>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </FocusContext.Provider>
  );
}
