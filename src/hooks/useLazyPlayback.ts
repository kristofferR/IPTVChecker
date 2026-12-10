import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ensureNativeCastStoppedIfUnknown,
  LazyCastActionQueue,
  LazyPlaybackCommandQueue,
  type LazyStreamPlayerController,
} from "../lib/lazyPlaybackQueue";
import type { ArchivePlayOptions, ArchiveSession } from "../lib/playbackMeta";
import { getCastStatus, stopCast as stopCastCommand } from "../lib/tauri";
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
 * cast action is triggered), the lazy `PlaybackRuntime` mounts, drains queued
 * actions on a StrictMode-safe async boundary, and drives live updates.
 */
export function useLazyPlayback(sourceIdentity: string | null) {
  const [activated, setActivated] = useState(false);
  const [runtime, setRuntime] = useState<PlaybackRuntimeSnapshot | null>(null);
  const runtimeRef = useRef<PlaybackRuntimeSnapshot | null>(null);
  const playbackQueueRef = useRef<LazyPlaybackCommandQueue | null>(null);
  const castQueueRef = useRef<LazyCastActionQueue | null>(null);
  const sourceIdentityRef = useRef<string | null>(sourceIdentity);
  const sourceEpochRef = useRef(0);
  const nativeCastCheckedRef = useRef(false);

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

  // Invalidate queued source-bound playback/cast commands whenever the active
  // playlist source switches or closes before PlaybackRuntime finishes loading.
  useEffect(() => {
    if (sourceIdentityRef.current === sourceIdentity) return;
    sourceIdentityRef.current = sourceIdentity;
    sourceEpochRef.current += 1;
    const epoch = sourceEpochRef.current;
    playbackQueueRef.current?.invalidateSource(epoch);
    castQueueRef.current?.invalidateSource(epoch);
  }, [sourceIdentity]);

  const activate = useCallback(() => {
    setActivated((prev) => (prev ? prev : true));
  }, []);

  const syncRuntime = useCallback((next: PlaybackRuntimeSnapshot | null) => {
    runtimeRef.current = next;
    setRuntime(next);
  }, []);

  const drainQueuedCommands = useCallback(() => {
    const live = runtimeRef.current;
    if (!live) return;
    const epoch = sourceEpochRef.current;
    playbackQueueRef.current?.flush(live.streamPlayer, epoch);
    castQueueRef.current?.flush(live.chromecast, epoch);
  }, []);

  const failPendingCommands = useCallback((error: unknown) => {
    runtimeRef.current = null;
    setRuntime(null);
    setActivated(false);
    playbackQueueRef.current?.clear();
    castQueueRef.current?.failAll(error);
  }, []);

  const ensureNativeCastStoppedBeforeAction = useCallback(async () => {
    const castStatusKnown =
      nativeCastCheckedRef.current || Boolean(runtimeRef.current?.chromecast.statusSynced);
    if (castStatusKnown) return false;
    const stopped = await ensureNativeCastStoppedIfUnknown({
      castStatusKnown: false,
      getCastStatus,
      stopCast: stopCastCommand,
    });
    nativeCastCheckedRef.current = true;
    return stopped;
  }, []);

  const play = useCallback(
    (result: ChannelResult) => {
      const live = runtimeRef.current?.streamPlayer;
      const castStatusKnown =
        nativeCastCheckedRef.current || Boolean(runtimeRef.current?.chromecast.statusSynced);
      if (live && castStatusKnown) {
        live.play(result);
        return;
      }
      const epoch = sourceEpochRef.current;
      const dispatch = () => {
        if (sourceEpochRef.current !== epoch) return;
        const currentLive = runtimeRef.current?.streamPlayer;
        if (currentLive) {
          currentLive.play(result);
          return;
        }
        getPlaybackQueue().enqueue({ kind: "play", result, sourceEpoch: epoch });
        activate();
      };
      if (!castStatusKnown) {
        activate();
        void ensureNativeCastStoppedBeforeAction()
          .catch(() => false)
          .then(dispatch);
        return;
      }
      dispatch();
    },
    [activate, ensureNativeCastStoppedBeforeAction, getPlaybackQueue],
  );

  const retry = useCallback(
    (result: ChannelResult) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.retry(result);
        return;
      }
      getPlaybackQueue().enqueue({ kind: "retry", result, sourceEpoch: sourceEpochRef.current });
      activate();
    },
    [activate, getPlaybackQueue],
  );

  const playArchive = useCallback(
    (result: ChannelResult, options: ArchivePlayOptions) => {
      const live = runtimeRef.current?.streamPlayer;
      const castStatusKnown =
        nativeCastCheckedRef.current || Boolean(runtimeRef.current?.chromecast.statusSynced);
      if (live && castStatusKnown) {
        live.playArchive(result, options);
        return;
      }
      const epoch = sourceEpochRef.current;
      const dispatch = () => {
        if (sourceEpochRef.current !== epoch) return;
        const currentLive = runtimeRef.current?.streamPlayer;
        if (currentLive) {
          currentLive.playArchive(result, options);
          return;
        }
        getPlaybackQueue().enqueue({ kind: "playArchive", result, options, sourceEpoch: epoch });
        activate();
      };
      if (!castStatusKnown) {
        activate();
        void ensureNativeCastStoppedBeforeAction()
          .catch(() => false)
          .then(dispatch);
        return;
      }
      dispatch();
    },
    [activate, ensureNativeCastStoppedBeforeAction, getPlaybackQueue],
  );

  const resumeArchive = useCallback(
    (session: ArchiveSession) => {
      const live = runtimeRef.current?.streamPlayer;
      if (live) {
        live.resumeArchive(session);
        return;
      }
      getPlaybackQueue().enqueue({
        kind: "resumeArchive",
        session,
        sourceEpoch: sourceEpochRef.current,
      });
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
      getPlaybackQueue().enqueue({
        kind: "seekArchive",
        toEpochS,
        sourceEpoch: sourceEpochRef.current,
      });
    },
    [getPlaybackQueue],
  );

  const goLive = useCallback(() => {
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      live.goLive();
      return;
    }
    getPlaybackQueue().enqueue({ kind: "goLive", sourceEpoch: sourceEpochRef.current });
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
        getPlaybackQueue().enqueue({
          kind: "setArchiveSession",
          session,
          sourceEpoch: sourceEpochRef.current,
        });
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
    getPlaybackQueue().enqueue({ kind: "togglePause", sourceEpoch: sourceEpochRef.current });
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
      await getCastQueue().enqueueCast(device, request, sourceEpochRef.current);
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
      statusSynced: liveCast?.statusSynced ?? false,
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
    drainQueuedCommands,
    failPendingCommands,
    ensureNativeCastStoppedBeforeAction,
    streamPlayer,
    baseChromecast,
  };
}
