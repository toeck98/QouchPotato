import { useState } from "react";
import { KeyRound, Link2 } from "lucide-react";
import {
  completePairing,
  DaemonHttp,
  DaemonHttpError,
  defaultDeviceName,
  isPairingCode,
  type PairingCompleteResponse,
} from "@qouchpotato/ui-core";
import { DAEMON_URL } from "./useDaemon";

/** User-facing text for a failed code exchange (never echoes the code). */
export function pairingErrorMessage(e: unknown): string {
  if (e instanceof DaemonHttpError) {
    const remaining = (e.body as { details?: { remaining_attempts?: unknown } } | undefined)?.details
      ?.remaining_attempts;
    switch (e.code) {
      case "invalid_code":
        return typeof remaining === "number"
          ? `Falscher Code – noch ${remaining} ${remaining === 1 ? "Versuch" : "Versuche"}`
          : "Code ungültig oder abgelaufen – am TV einen neuen Code anzeigen";
      case "pairing_locked":
        return "Zu viele Fehlversuche – am TV „Handy koppeln“ erneut öffnen";
      case "rate_limited":
        return "Zu viele Versuche – bitte kurz warten";
      case "validation_error":
        return "Bitte einen 6-stelligen Code und einen Gerätenamen eingeben";
      default:
        return e.message;
    }
  }
  return "Daemon nicht erreichbar";
}

/** Exchanges a pairing code for a device token (`POST /api/v1/pairing/complete`, no token needed). */
export function exchangePairingCode(code: string, deviceName: string): Promise<PairingCompleteResponse> {
  return completePairing(new DaemonHttp({ baseUrl: DAEMON_URL }), code, deviceName, "device");
}

/**
 * Manual pairing: the 6-digit code shown on the TV under „Handy koppeln“ plus an optional device name. Shown when
 * the daemon rejects (401) or revokes the token, so a phone can pair without scanning the QR code.
 */
export function PairingForm({
  onPaired,
  initialError = null,
}: {
  onPaired: (result: PairingCompleteResponse) => void;
  initialError?: string | null;
}) {
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => defaultDeviceName());
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState(false);
  const valid = isPairingCode(code) && name.trim() !== "";

  const submit = async (): Promise<void> => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await exchangePairingCode(code, name);
      onPaired(result);
    } catch (e) {
      setError(pairingErrorMessage(e));
      setCode("");
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Mit dem TV koppeln"
      className="flex flex-col gap-4 rounded-3xl bg-white/5 p-5 ring-1 ring-white/10"
    >
      <h2 className="flex items-center gap-2 text-lg font-bold">
        <Link2 className="h-5 w-5 text-indigo-300" /> Mit dem TV koppeln
      </h2>
      <p className="text-sm text-slate-300">
        Am TV „Handy koppeln“ wählen und den QR-Code scannen – oder den 6-stelligen Code hier eingeben.
      </p>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Kopplungscode
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            placeholder="123456"
            aria-label="Kopplungscode"
            className="rounded-2xl bg-black/40 px-4 py-3 text-center font-mono text-3xl tracking-[0.4em] text-white outline-none ring-1 ring-white/15 focus:ring-indigo-400"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm text-slate-300">
          Gerätename
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 64))}
            maxLength={64}
            aria-label="Gerätename"
            className="rounded-2xl bg-black/40 px-4 py-3 text-base text-white outline-none ring-1 ring-white/15 focus:ring-indigo-400"
          />
        </label>
        {error && (
          <div role="alert" className="rounded-2xl bg-red-700/80 px-4 py-2 text-sm font-semibold">
            {error}
          </div>
        )}
        <button
          type="submit"
          disabled={!valid || busy}
          className="flex items-center justify-center gap-2 rounded-2xl bg-indigo-600 px-3 py-3 text-base font-bold transition-colors active:bg-indigo-400 disabled:opacity-40"
        >
          <KeyRound className="h-5 w-5" /> {busy ? "Kopple …" : "Koppeln"}
        </button>
      </form>
    </section>
  );
}
