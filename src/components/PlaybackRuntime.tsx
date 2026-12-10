import { useEffect, useLayoutEffect } from "react";
import { useChromecast } from "../hooks/useChromecast";
import type { PlaybackRuntimeSnapshot } from "../hooks/useLazyPlayback";
import { useStreamPlayer } from "../hooks/useStreamPlayer";
import type { ChannelResult } from "../lib/types";

interface PlaybackRuntimeProps {
  onPlaybackFailed: (result: ChannelResult, affectsChannelHealth: boolean) => void;
  onPlaybackFinished: () => void;
  onSync: (snapshot: PlaybackRuntimeSnapshot | null) => void;
  onDrain: () => void;
}

/**
 * Lazily mounted headless host for `useStreamPlayer` and `useChromecast`.
 * Stays completely unmounted on cold StartScreen until a channel sidebar opens
 * or playback/casting is invoked, keeping ~140 KB of playback/telemetry/cast
 * code and `<video>` + Tauri event listeners off the initial load path.
 *
 * Queued commands are drained on a cancellable microtask inside `useEffect`
 * so React StrictMode's synchronous mount #1 -> cleanup #1 cycle cancels
 * before draining and mount #2 drains once onto the surviving `<video>`.
 */
export default function PlaybackRuntime({
  onPlaybackFailed,
  onPlaybackFinished,
  onSync,
  onDrain,
}: PlaybackRuntimeProps) {
  const streamPlayer = useStreamPlayer({
    onPlaybackFailed,
    onPlaybackFinished,
  });
  const chromecast = useChromecast();

  useLayoutEffect(() => {
    onSync({ streamPlayer, chromecast });
  }, [onSync, streamPlayer, chromecast]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        onDrain();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [onDrain]);

  useEffect(() => {
    return () => {
      onSync(null);
    };
  }, [onSync]);

  return null;
}
