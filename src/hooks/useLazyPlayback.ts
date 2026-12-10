import { useCallback, useMemo, useRef, useState } from "react";
import {
  LazyCastActionQueue,
  LazyPlaybackCommandQueue,
  type LazyStreamPlayerController,
} from "../lib/lazyPlaybackQueue";
import type { ArchivePlayOptions, ArchiveSession } from "../lib/playbackMeta";
import type { CastMediaRequest, ChannelResult, ChromecastDevice } from "../lib/types";
import type { UseChromecastResult } from "./useChromecast";
import type { UseStreamPlayerReturn } from "./useStreamPlayer";

export interface PlaybackRuntimeSnapshot {
  streamPlayer: UseStreamPlayerReturn;
  chromecast: UseChromecastResult;
}

const EMPTY_DEVICES: ChromecastDevice[] = [];

/**
 * Lightweight facade over `useStreamPlayer` + `useChromecast`.
 *
 * Keeps cold StartScreen completely free of `<video>` creation, Tauri cast/
 * playback listeners, and the ~140 KB playback/telemetry/cast subsystem.
 * Once `activate()` is called (when the inspector sidebar opens OR any play/
 * cast action is triggered), the lazy `PlaybackRuntime` mounts, flushes any
 * queued actions, and drives live updates through `syncRuntime`.
 */
export function useLazyPlayback() {
  const [activated, setActivated] = useState(false);
  const [runtime, setRuntime] = useState<PlaybackRuntimeSnapshot | null>(null);
  const runtimeRef = useRef<PlaybackRuntimeSnapshot | null>(null);
  const playbackQueueRef = useRef<LazyPlaybackCommandQueue | null>(null);
  const castQueueRef = useRef<LazyCastActionQueue | null>(null);

  const getPlaybackQueue = useCallback(() => {
    if (!playbackQueueRef.current) {
      playbackQueueRef.current = new LazyPlaybackCommandQueue();
    }
    return playbackQueueRef.current;
  }, []);

  const getCastQueue = useCallback(() => {
    if (!castQueueRef.current) {
      castQueueRef.current = new LazyCastActionQueue();
    }
    return castQueueRef.current;
  }, []);

  const activate = useCallback(() => {
    setActivated((prev) => (prev ? prev : true));
  }, []);

  const syncRuntime = useCallback(
    (next: PlaybackRuntimeSnapshot | null) => {
      runtimeRef.current = next;
      setRuntime(next);
      if (next) {
        getPlaybackQueue().flush(next.streamPlayer);
        getCastQueue().flush(next.chromecast);
      }
    },
    [getCastQueue, getPlaybackQueue],
  );

  const play = useCallback(
    (result: ChannelResult) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.play(result);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "play", result });
      activate();
    },
    [activate, getPlaybackQueue],
  );

  const retry = useCallback(
    (result: ChannelResult) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.retry(result);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "retry", result });
      activate();
    },
    [activate, getPlaybackQueue],
  );

  const playArchive = useCallback(
    (result: ChannelResult, options: ArchivePlayOptions) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.playArchive(result, options);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "playArchive", result, options });
      activate();
    },
    [activate, getPlaybackQueue],
  );

  const resumeArchive = useCallback(
    (session: ArchiveSession) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.resumeArchive(session);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "resumeArchive", session });
      activate();
    },
    [activate, getPlaybackQueue],
  );

  const seekArchive = useCallback(
    (toEpochS: number) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.seekArchive(toEpochS);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "seekArchive", toEpochS });
    },
    [getPlaybackQueue],
  );

  const goLive = useCallback(() => {
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      live.goLive();
      return;
    }
    getPlaybackQueue().enqueue({ kind: "goLive" });
  }, [getPlaybackQueue]);

  const stop = useCallback((options?: { preserveArchiveSession?: boolean }) => {
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      live.stop(options);
      return;
    }
    // Do not activate the playback engine solely because stop() was called while idle.
    if (playbackQueueRef.current && playbackQueueRef.current.length > 0) {
      playbackQueueRef.current.enqueue({ kind: "stop", options });
    }
  }, []);

  const setArchiveSession = useCallback(
    (session: ArchiveSession | null) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.setArchiveSession(session);
        return;
      }
      if (session !== null || (playbackQueueRef.current && playbackQueueRef.current.length > 0)) {
        getPlaybackQueue().enqueue({ kind: "setArchiveSession", session });
      }
    },
    [getPlaybackQueue],
  );

  const togglePause = useCallback(() => {
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      live.togglePause();
      return;
    }
    getPlaybackQueue().enqueue({ kind: "togglePause" });
  }, [getPlaybackQueue]);

  const setVolume = useCallback(
    (value: number) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.setVolume(value);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "setVolume", value });
    },
    [getPlaybackQueue],
  );

  const toggleMute = useCallback(() => {
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      live.toggleMute();
      return;
    }
    getPlaybackQueue().enqueue({ kind: "toggleMute" });
  }, [getPlaybackQueue]);

  const refreshDevices = useCallback(async () => {
    const live = runtimeRef.current?.chromecast;
    if (live) {
      await live.refreshDevices();
      return;
    }
    activate();
    await getCastQueue().enqueueRefreshDevices();
  }, [activate, getCastQueue]);

  const cast = useCallback(
    async (device: ChromecastDevice, request: CastMediaRequest) => {
      const live = runtimeRef.current?.chromecast;
      if (live) {
        await live.cast(device, request);
        return;
      }
      activate();
      await getCastQueue().enqueueCast(device, request);
    },
    [activate, getCastQueue],
  );

  const stopCast = useCallback(async () => {
    const live = runtimeRef.current?.chromecast;
    if (live) {
      await live.stop();
      return;
    }
    if (castQueueRef.current) {
      await castQueueRef.current.enqueueStop();
    }
  }, []);

  const livePlayer = runtime?.streamPlayer ?? null;
  const streamPlayer = useMemo<LazyStreamPlayerController>(
    () => ({
      playerState: livePlayer?.playerState ?? "idle",
      errorMessage: livePlayer?.errorMessage ?? null,
      volume: livePlayer?.volume ?? 1,
      muted: livePlayer?.muted ?? false,
      isPaused: livePlayer?.isPaused ?? false,
      isRecovering: livePlayer?.isRecovering ?? false,
      recoveryAttempt: livePlayer?.recoveryAttempt ?? null,
      recoveryMessage: livePlayer?.recoveryMessage ?? null,
      activeChannelIndex: livePlayer?.activeChannelIndex ?? null,
      videoElement: livePlayer?.videoElement ?? null,
      streamMetadata: livePlayer?.streamMetadata ?? null,
      archiveSession: livePlayer?.archiveSession ?? null,
      setArchiveSession,
      resumeArchive,
      play,
      retry,
      playArchive,
      seekArchive,
      goLive,
      stop,
      togglePause,
      setVolume,
      toggleMute,
    }),
    [
      livePlayer,
      setArchiveSession,
      resumeArchive,
      play,
      retry,
      playArchive,
      seekArchive,
      goLive,
      stop,
      togglePause,
      setVolume,
      toggleMute,
    ],
  );

  const liveCast = runtime?.chromecast ?? null;
  const baseChromecast = useMemo<UseChromecastResult>(
    () => ({
      devices: liveCast?.devices ?? EMPTY_DEVICES,
      discovering: liveCast?.discovering ?? false,
      session: liveCast?.session ?? null,
      error: liveCast?.error ?? null,
      refreshDevices,
      cast,
      stop: stopCast,
    }),
    [liveCast, refreshDevices, cast, stopCast],
  );

  return {
    activated,
    activate,
    syncRuntime,
    streamPlayer,
    baseChromecast,
  };
}
