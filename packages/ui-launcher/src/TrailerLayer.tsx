import { memo, useEffect, useRef, useState } from "react";
import {
  type DaemonClient,
  fetchTrailer,
  onTrailerReady,
  reportBrokenTrailer,
  type TrailerCodec,
  type TrailerRef,
} from "@qouchpotato/ui-core";
import { probeCodecs, TrailerPlayer, type TrailerPlayerPhase } from "./trailer-player";

export interface TrailerStatus {
  itemId: string;
  phase: TrailerPlayerPhase;
  hasAudio: boolean;
  /** The sound actually comes out of the speakers. */
  audible: boolean;
}

/** What the pages need to know to show a trailer; `null` = trailers are off. */
export interface TrailerSession {
  client: DaemonClient;
  /** The focus has to rest on a card for this long. */
  debounceMs: number;
  sound: boolean;
  onStatus: (status: TrailerStatus | null) => void;
}

export interface TrailerLayerProps {
  /** `null`: nothing to play. */
  itemId: string | null;
  session: TrailerSession;
}

let codecs: Promise<TrailerCodec[]> | null = null;

/** Trailer of the focused card above its backdrop. */
export const TrailerLayer = memo(function TrailerLayer({ itemId, session }: TrailerLayerProps) {
  const { client, debounceMs, sound, onStatus } = session;
  const videoRef = useRef<HTMLVideoElement>(null);
  const player = useRef<TrailerPlayer | null>(null);
  const [view, setView] = useState({ visible: false, fadeMs: 0 });
  /** Trailer that is (or was last) in the player, with its card. */
  const current = useRef<{ itemId: string; trailer: TrailerRef } | null>(null);
  const latest = useRef({ sound, client, onStatus });
  latest.current = { sound, client, onStatus };

  useEffect(() => {
    if (!videoRef.current) return;
    let phase: TrailerPlayerPhase = "idle";
    let audible = false;
    const report = (): void => {
      const playing = current.current;
      latest.current.onStatus(
        playing ? { itemId: playing.itemId, phase, hasAudio: playing.trailer.has_audio, audible } : null,
      );
    };
    const instance = new TrailerPlayer(videoRef.current, {
      onPhase: (next) => {
        phase = next;
        report();
      },
      onAudible: (next) => {
        audible = next;
        report();
      },
      onVisible: (visible, fadeMs) => setView({ visible, fadeMs }),
      onBroken: () => {
        if (current.current) reportBrokenTrailer(latest.current.client, current.current.trailer.key);
      },
    });
    player.current = instance;
    return () => {
      instance.leave(0);
      instance.dispose();
      player.current = null;
    };
  }, []);

  useEffect(() => {
    if (itemId === null) return;
    const abort = new AbortController();
    let waiting = false;
    let played = false;
    const load = async (): Promise<void> => {
      waiting = false;
      codecs ??= probeCodecs();
      const { status, trailer } = await fetchTrailer(client, itemId, { codecs: await codecs, signal: abort.signal });
      if (abort.signal.aborted) return;
      waiting = status === "pending";
      if (!trailer) return;
      played = true;
      current.current = { itemId, trailer };
      player.current?.play(trailer.url, latest.current.sound && trailer.has_audio);
    };
    // Without an answer the backdrop stays, there is nothing the viewer could do about it.
    const start = (): void => void load().catch(() => {});
    const timer = window.setTimeout(start, debounceMs);
    const unsubscribe = onTrailerReady(client, (ids) => {
      if (waiting && !played && ids.includes(itemId)) start();
    });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
      abort.abort();
      player.current?.leave();
    };
  }, [itemId, client, debounceMs]);

  useEffect(() => {
    player.current?.setSound(sound && current.current?.trailer.has_audio === true);
  }, [sound]);

  return (
    <video
      ref={videoRef}
      data-testid="trailer"
      aria-hidden="true"
      tabIndex={-1}
      muted
      playsInline
      disablePictureInPicture
      preload="auto"
      style={{ opacity: view.visible ? 1 : 0, ...(view.visible ? {} : { transitionDuration: `${view.fadeMs}ms` }) }}
      className="qp-trailer absolute inset-0 h-full w-full object-cover"
    />
  );
});
