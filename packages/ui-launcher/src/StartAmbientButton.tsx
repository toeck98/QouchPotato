import { useState } from "react";
import { Play } from "lucide-react";
import { controlAmbient, type DaemonClient, daemonErrorMessage } from "@qouchpotato/ui-core";
import { Focusable } from "./Focusable";

/** Starts the screensaver now. */
export function StartAmbientButton({
  client,
  focusKey,
  label,
}: {
  client: DaemonClient;
  focusKey: string;
  label: string;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Focusable
        focusKey={focusKey}
        onPress={() => {
          setError(null);
          controlAmbient(client, "start").catch((e: unknown) => setError(daemonErrorMessage(e)));
        }}
        className="flex items-center gap-[0.6rem] rounded-[1rem] bg-white/10 px-[1.2rem] py-[0.7rem] text-[1.3rem] font-semibold"
      >
        <Play className="h-[1.5rem] w-[1.5rem]" aria-hidden="true" /> {label}
      </Focusable>
      {error && (
        <span role="alert" className="text-[1.3rem] text-rose-300">
          {error}
        </span>
      )}
    </>
  );
}
