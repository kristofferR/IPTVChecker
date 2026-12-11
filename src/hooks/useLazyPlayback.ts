import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isArchiveVerificationBlockingPlayback } from "../lib/externalPlayback";
import {
  type CastStopOutcome,
  type ConnectionCastCheckOutcome,
  LazyCastActionQueue,
  LazyPlaybackCommandQueue,
  type LazyStreamPlayerController,
  NativeCastReadinessController,
} from "../lib/lazyPlaybackQueue";
import {
  type ArchivePlayOptions,
  type ArchiveSession,
  isSingleConnectionPlaylist,
} from "../lib/playbackMeta";
import { isScanActive } from "../lib/scanState";
import { getCastStatus as tauriGetCastStatus, stopCast as tauriStopCast } from "../lib/tauri";
import type { CastMediaRequest, CastSession, ChannelResult, ChromecastDevice } from "../lib/types";
import { useAppStore } from "../store";
import type { UseChromecastResult } from "./useChromecast";
import type { UseStreamPlayerReturn } from "./useStreamPlayer";

export interface PlaybackRuntimeSnapshot {
  streamPlayer: UseStreamPlayerReturn;
  chromecast: UseChromecastResult;
}

export interface UseLazyPlaybackOptions {
  getCastStatus?: () => Promise<CastSession | null>;
  stopCast?: () => Promise<void>;
  onCastStopFailed?: (error: unknown) => void;
  onActionSuperseded?: () => void;
}

function isPlaybackBlockedByConnectionGuard(allowedScanRunToken: number | null = null): boolean {
  const state = useAppStore.getState();
  if (!isSingleConnectionPlaylist(state.playlist)) {
    return false;
  }
  const blockedByScan =
    isScanActive(state.scanState) &&
    (allowedScanRunToken === null || state.scanRunToken !== allowedScanRunToken);
  return blockedByScan || state.sampleCaptureActive || isArchiveVerificationBlockingPlayback();
}

const EMPTY_DEVICES: ChromecastDevice[] = [];

/**
 * Lightweight facade over `useStreamPlayer` + `useChromecast`.
 *
 * Keeps cold StartScreen completely free of `<video>` creation, Tauri cast/
 * playback listeners, and the ~140 KB playback/telemetry/cast subsystem.
 * Coordinates a unified monotonic `playActionToken`, `sourceEpoch`, and
 * `NativeCastReadinessController` so playlist switches, Stop clicks,
 * out-of-order cast probes, runtime load errors, and post-reload native casts
 * are all handled race-free.
 */
export function useLazyPlayback(
  sourceIdentity: string | null,
  options: UseLazyPlaybackOptions = {},
) {
  const getCastStatusFn = options.getCastStatus ?? tauriGetCastStatus;
  const stopCastFn = options.stopCast ?? tauriStopCast;
  const onCastStopFailedRef = useRef(options.onCastStopFailed);
  const onActionSupersededRef = useRef(options.onActionSuperseded);
  useEffect(() => {
    onCastStopFailedRef.current = options.onCastStopFailed;
    onActionSupersededRef.current = options.onActionSuperseded;
  }, [options.onCastStopFailed, options.onActionSuperseded]);

  const [activated, setActivated] = useState(false);
  const [runtime, setRuntime] = useState<PlaybackRuntimeSnapshot | null>(null);
  const runtimeRef = useRef<PlaybackRuntimeSnapshot | null>(null);
  const playbackQueueRef = useRef<LazyPlaybackCommandQueue | null>(null);
  const castQueueRef = useRef<LazyCastActionQueue | null>(null);
  const castReadinessRef = useRef<NativeCastReadinessController | null>(null);
  const sourceIdentityRef = useRef<string | null>(sourceIdentity);
  const storeSourceGenRef = useRef(useAppStore.getState().playlistSourceGeneration);
  const sourceEpochRef = useRef(0);
  const playActionTokenRef = useRef(0);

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

  const getCastReadiness = useCallback(() => {
    if (!castReadinessRef.current) {
      castReadinessRef.current = new NativeCastReadinessController();
    }
    return castReadinessRef.current;
  }, []);

  const invalidateCurrentSource = useCallback(() => {
    sourceEpochRef.current += 1;
    playActionTokenRef.current += 1;
    const epoch = sourceEpochRef.current;
    playbackQueueRef.current?.invalidateSource(epoch);
    castQueueRef.current?.invalidateSource(epoch);
    onActionSupersededRef.current?.();
  }, []);

  // Synchronously observe store-committed playlist source switches without
  // waiting for React's passive commit/effect cycle.
  useEffect(() => {
    return useAppStore.subscribe((nextState) => {
      if (nextState.playlistSourceGeneration === storeSourceGenRef.current) return;
      storeSourceGenRef.current = nextState.playlistSourceGeneration;
      sourceIdentityRef.current = nextState.playlist
        ? (nextState.playlist.source_identity ?? nextState.playlist.file_path)
        : null;
      invalidateCurrentSource();
    });
  }, [invalidateCurrentSource]);

  // Also handle prop-driven source changes (e.g. isolated harnesses without store commits).
  useEffect(() => {
    if (sourceIdentityRef.current === sourceIdentity) return;
    sourceIdentityRef.current = sourceIdentity;
    invalidateCurrentSource();
  }, [sourceIdentity, invalidateCurrentSource]);

  const activate = useCallback(() => {
    setActivated((prev) => (prev ? prev : true));
  }, []);

  const syncRuntime = useCallback(
    (next: PlaybackRuntimeSnapshot | null) => {
      runtimeRef.current = next;
      if (next) {
        getCastReadiness().syncFromRuntime(
          next.chromecast.session,
          Boolean(next.chromecast.statusSynced),
        );
      }
      setRuntime(next);
    },
    [getCastReadiness],
  );

  const allowedScanRunTokenRef = useRef<number | null>(null);

  const drainQueuedCommands = useCallback(() => {
    const live = runtimeRef.current;
    if (!live) return;
    const latestState = useAppStore.getState();
    if (latestState.playlistSourceGeneration !== storeSourceGenRef.current) {
      storeSourceGenRef.current = latestState.playlistSourceGeneration;
      sourceIdentityRef.current = latestState.playlist
        ? (latestState.playlist.source_identity ?? latestState.playlist.file_path)
        : null;
      invalidateCurrentSource();
    }
    const epoch = sourceEpochRef.current;
    if (isPlaybackBlockedByConnectionGuard(allowedScanRunTokenRef.current)) {
      playbackQueueRef.current?.cancelPendingStarts();
      if (latestState.playIntentActive) {
        latestState.setPlayIntentActive(false);
      }
    }
    playbackQueueRef.current?.flush(live.streamPlayer, epoch);
    castQueueRef.current?.flush(live.chromecast, epoch);
  }, [invalidateCurrentSource]);

  const failPendingCommands = useCallback((error: unknown) => {
    playActionTokenRef.current += 1;
    allowedScanRunTokenRef.current = null;
    runtimeRef.current = null;
    setRuntime(null);
    setActivated(false);
    playbackQueueRef.current?.clear();
    castQueueRef.current?.failAll(error);
  }, []);

  const dispatchStartAction = useCallback(
    (
      runLive: (live: UseStreamPlayerReturn) => void,
      enqueueForEpoch: (queue: LazyPlaybackCommandQueue, epoch: number) => void,
    ) => {
      const initialState = useAppStore.getState();
      const capturedGen = initialState.playlistSourceGeneration;
      const capturedEpoch = sourceEpochRef.current;
      const capturedToken = ++playActionTokenRef.current;
      // If playback was explicitly requested while a scan was already active
      // (e.g., user confirmed "Proceed" in the scan-interference dialog), allow
      // that exact scan run while still cancelling if a *new* scan starts.
      const allowedScanToken = isScanActive(initialState.scanState)
        ? initialState.scanRunToken
        : null;
      allowedScanRunTokenRef.current = allowedScanToken;
      const isStillCurrent = () => {
        const state = useAppStore.getState();
        if (
          state.playlistSourceGeneration !== capturedGen ||
          sourceEpochRef.current !== capturedEpoch ||
          playActionTokenRef.current !== capturedToken
        ) {
          return false;
        }
        if (isPlaybackBlockedByConnectionGuard(allowedScanToken)) {
          if (state.playIntentActive) {
            state.setPlayIntentActive(false);
          }
          return false;
        }
        return true;
      };
      if (!isStillCurrent()) {
        return;
      }
      const readiness = getCastReadiness();
      const liveNow = runtimeRef.current?.streamPlayer;

      if (liveNow && readiness.state === "stopped") {
        // Supersede any queued play from before runtime mount so a delayed
        // drain cannot play an older request after this live play starts.
        playbackQueueRef.current?.cancelPendingStarts();
        runLive(liveNow);
        return;
      }

      activate();

      if (readiness.state === "stopped") {
        enqueueForEpoch(getPlaybackQueue(), capturedEpoch);
        return;
      }

      void readiness
        .ensureStoppedForAction({
          getCastStatus: getCastStatusFn,
          stopCast: stopCastFn,
          isStillCurrent,
        })
        .then((outcome) => {
          if (outcome.kind === "aborted_stale") {
            return;
          }
          if (outcome.kind === "failed") {
            if (isStillCurrent()) {
              onCastStopFailedRef.current?.(outcome.error);
            }
            return;
          }
          if (!isStillCurrent()) {
            return;
          }
          const currentLive = runtimeRef.current?.streamPlayer;
          if (currentLive) {
            playbackQueueRef.current?.cancelPendingStarts();
            runLive(currentLive);
            return;
          }
          enqueueForEpoch(getPlaybackQueue(), capturedEpoch);
        });
    },
    [activate, getCastReadiness, getCastStatusFn, getPlaybackQueue, stopCastFn],
  );

  const play = useCallback(
    (result: ChannelResult) => {
      dispatchStartAction(
        (live) => live.play(result),
        (queue, epoch) => queue.enqueue({ kind: "play", result, sourceEpoch: epoch }),
      );
    },
    [dispatchStartAction],
  );

  const retry = useCallback(
    (result: ChannelResult) => {
      dispatchStartAction(
        (live) => live.retry(result),
        (queue, epoch) => queue.enqueue({ kind: "retry", result, sourceEpoch: epoch }),
      );
    },
    [dispatchStartAction],
  );

  const playArchive = useCallback(
    (result: ChannelResult, archiveOptions: ArchivePlayOptions) => {
      dispatchStartAction(
        (live) => live.playArchive(result, archiveOptions),
        (queue, epoch) =>
          queue.enqueue({
            kind: "playArchive",
            result,
            options: archiveOptions,
            sourceEpoch: epoch,
          }),
      );
    },
    [dispatchStartAction],
  );

  const resumeArchive = useCallback(
    (session: ArchiveSession) => {
      dispatchStartAction(
        (live) => live.resumeArchive(session),
        (queue, epoch) => queue.enqueue({ kind: "resumeArchive", session, sourceEpoch: epoch }),
      );
    },
    [dispatchStartAction],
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

  const stop = useCallback((stopOptions?: { preserveArchiveSession?: boolean }) => {
    playActionTokenRef.current += 1;
    const live = runtimeRef.current?.streamPlayer;
    if (live) {
      // Drop any queued playback starts not yet drained by the microtask so
      // `stop()` can never be followed by a stale queued `play()`.
      playbackQueueRef.current?.cancelPendingStarts();
      live.stop(stopOptions);
      return;
    }
    // Do not activate the playback engine solely because stop() was called while idle.
    if (playbackQueueRef.current && playbackQueueRef.current.length > 0) {
      playbackQueueRef.current.enqueue({ kind: "stop", options: stopOptions });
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
      const capturedGen = useAppStore.getState().playlistSourceGeneration;
      const capturedEpoch = sourceEpochRef.current;
      const live = runtimeRef.current?.chromecast;
      if (live) {
        await live.cast(device, request);
        getCastReadiness().markActive();
        return;
      }
      activate();
      if (
        useAppStore.getState().playlistSourceGeneration !== capturedGen ||
        sourceEpochRef.current !== capturedEpoch
      ) {
        throw new Error("Playlist changed before cast started");
      }
      await getCastQueue().enqueueCast(device, request, capturedEpoch);
      getCastReadiness().markActive();
    },
    [activate, getCastQueue, getCastReadiness],
  );

  const stopCast = useCallback(async () => {
    const live = runtimeRef.current?.chromecast;
    if (live) {
      await live.stop();
      getCastReadiness().markStopped();
      return;
    }
    if (castQueueRef.current) {
      await castQueueRef.current.enqueueStop();
      getCastReadiness().markStopped();
    }
  }, [getCastReadiness]);

  /**
   * Claims a fresh action token and ensures any active native Chromecast
   * session is stopped before opening an external player on a single-connection
   * source. Returns `{ outcome, isStillCurrent }` so the caller can revalidate
   * source/token/guards after the async IPC before launching the player.
   */
  const prepareExternalPlayback = useCallback(async (): Promise<{
    outcome: CastStopOutcome;
    isStillCurrent: () => boolean;
  }> => {
    const capturedGen = useAppStore.getState().playlistSourceGeneration;
    const capturedEpoch = sourceEpochRef.current;
    const capturedToken = ++playActionTokenRef.current;
    const isStillCurrent = () =>
      useAppStore.getState().playlistSourceGeneration === capturedGen &&
      sourceEpochRef.current === capturedEpoch &&
      playActionTokenRef.current === capturedToken;
    const live = runtimeRef.current?.chromecast;
    const outcome = await getCastReadiness().ensureStoppedForAction({
      getCastStatus: getCastStatusFn,
      stopCast: live ? () => live.stop() : stopCastFn,
      isStillCurrent,
    });
    return { outcome, isStillCurrent };
  }, [getCastReadiness, getCastStatusFn, stopCastFn]);

  /**
   * Probes native cast readiness for a connection-limited scan when the lazy
   * playback runtime has not yet mounted.
   */
  const checkNativeCastActiveForConnection =
    useCallback(async (): Promise<ConnectionCastCheckOutcome> => {
      const capturedGen = useAppStore.getState().playlistSourceGeneration;
      const capturedEpoch = sourceEpochRef.current;
      const hasSyncedListener = runtimeRef.current?.chromecast.statusSynced === true;
      return getCastReadiness().checkActiveForConnection({
        getCastStatus: getCastStatusFn,
        isStillCurrent: () =>
          useAppStore.getState().playlistSourceGeneration === capturedGen &&
          sourceEpochRef.current === capturedEpoch,
        forceFreshProbe: !hasSyncedListener,
      });
    }, [getCastReadiness, getCastStatusFn]);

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
    prepareExternalPlayback,
    checkNativeCastActiveForConnection,
    streamPlayer,
    baseChromecast,
  };
}
