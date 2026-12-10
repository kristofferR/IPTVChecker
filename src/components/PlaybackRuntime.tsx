import { useEffect, useLayoutEffect } from "react";
import { useChromecast } from "../hooks/useChromecast";
import type { PlaybackRuntimeSnapshot } from "../hooks/useLazyPlayback";
import { useStreamPlayer } from "../hooks/useStreamPlayer";
import type { ChannelResult } from "../lib/types";

interface PlaybackRuntimeProps {
  onPlaybackFailed: (result: ChannelResult, affectsChannelHealth: boolean) => void;
  onPlaybackFinished: () => void;
  onSync: (snapshot: PlaybackRuntimeSnapshot | null) => void;
}

/**
 * Lazily mounted headless host for `useStreamPlayer` and `useChromecast`.
 * Stays completely unmounted on cold StartScreen until a channel sidebar opens
 * or playback/casting is invoked, keeping ~140 KB of playback/telemetry/cast
 * code and `<video>` + Tauri event listeners off the initial load path.
 */
export default function PlaybackRuntime({
  onPlaybackFailed,
  onPlaybackFinished,
  onSync,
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
    return () => {
      onSync(null);
    };
  }, [onSync]);

  return null;
}
