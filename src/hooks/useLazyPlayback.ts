import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { resolveArchivePlayback } from "../lib/archive";
import { isCastSessionActive } from "../lib/cast";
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

/** The scan run a playback request was made in, and whether it may overlap it. */
interface PlaybackScanContext {
  scanRunToken: number;
  /** The request was made during that (active) scan, e.g. via "Proceed". */
  allowActiveScan: boolean;
}

function isPlaybackBlockedByConnectionGuard(context: PlaybackScanContext | null = null): boolean {
  const state = useAppStore.getState();
  if (!isSingleConnectionPlaylist(state.playlist)) {
    return false;
  }
  // A scan that started after the request blocks it even if it already ended:
  // a delayed start must not replay a request the scan superseded.
  const blockedByScan = context
    ? state.scanRunToken !== context.scanRunToken ||
      (isScanActive(state.scanState) && !context.allowActiveScan)
    : isScanActive(state.scanState);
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
  const [pendingStart, setPendingStart] = useState<{
    channelIndex: number;
    token: number;
    liveDispatched: boolean;
  } | null>(null);
  const runtimeRef = useRef<PlaybackRuntimeSnapshot | null>(null);
  const pendingStartRef = useRef<{
    channelIndex: number;
    token: number;
    liveDispatched: boolean;
  } | null>(null);
  const playbackQueueRef = useRef<LazyPlaybackCommandQueue | null>(null);
  const castQueueRef = useRef<LazyCastActionQueue | null>(null);
  const castReadinessRef = useRef<NativeCastReadinessController | null>(null);
  const sourceIdentityRef = useRef<string | null>(sourceIdentity);
  const storeSourceGenRef = useRef(useAppStore.getState().playlistSourceGeneration);
  const sourceEpochRef = useRef(0);
  const playActionTokenRef = useRef(0);

  const updatePendingStart = useCallback(
    (next: { channelIndex: number; token: number; liveDispatched: boolean } | null) => {
      pendingStartRef.current = next;
      setPendingStart(next);
    },
    [],
  );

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
    updatePendingStart(null);
    const epoch = sourceEpochRef.current;
    playbackQueueRef.current?.invalidateSource(epoch);
    castQueueRef.current?.invalidateSource(epoch);
    onActionSupersededRef.current?.();
  }, [updatePendingStart]);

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
      const previous = runtimeRef.current;
      runtimeRef.current = next;
      if (next) {
        // Cast stop and local archive playback can arrive in one snapshot.
        // Clear only the cast's archive session, never a local replacement.
        if (
          isCastSessionActive(previous?.chromecast.session ?? null) &&
          !isCastSessionActive(next.chromecast.session) &&
          next.streamPlayer.archiveSession &&
          next.streamPlayer.archiveSession === previous?.streamPlayer.archiveSession
        ) {
          next.streamPlayer.setArchiveSession(null);
        }
        getCastReadiness().syncFromRuntime(
          next.chromecast.session,
          Boolean(next.chromecast.statusSynced && next.chromecast.statusListenerActive),
        );
        const pending = pendingStartRef.current;
        if (pending) {
          const liveIdx = next.streamPlayer.activeChannelIndex;
          const liveSettled =
            next.streamPlayer.playerState === "idle" || next.streamPlayer.playerState === "error";
          if (liveIdx === pending.channelIndex || (pending.liveDispatched && liveSettled)) {
            updatePendingStart(null);
          }
        }
      }
      setRuntime(next);
    },
    [getCastReadiness, updatePendingStart],
  );

  const scanContextRef = useRef<PlaybackScanContext | null>(null);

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
    if (isPlaybackBlockedByConnectionGuard(scanContextRef.current)) {
      playbackQueueRef.current?.cancelPendingStarts();
      updatePendingStart(null);
      if (latestState.playIntentActive) {
        latestState.setPlayIntentActive(false);
      }
    } else if (
      pendingStartRef.current &&
      !pendingStartRef.current.liveDispatched &&
      playbackQueueRef.current?.hasPendingStart(epoch)
    ) {
      pendingStartRef.current = { ...pendingStartRef.current, liveDispatched: true };
    }
    playbackQueueRef.current?.flush(live.streamPlayer, epoch);
    castQueueRef.current?.flush(live.chromecast, epoch);
  }, [invalidateCurrentSource, updatePendingStart]);

  const failPendingCommands = useCallback(
    (error: unknown) => {
      playActionTokenRef.current += 1;
      scanContextRef.current = null;
      updatePendingStart(null);
      runtimeRef.current = null;
      setRuntime(null);
      setActivated(false);
      playbackQueueRef.current?.clear();
      castQueueRef.current?.failAll(error);
    },
    [updatePendingStart],
  );

  const dispatchStartAction = useCallback(
    (
      channelIndex: number,
      runLive: (live: UseStreamPlayerReturn) => void,
      enqueueForEpoch: (queue: LazyPlaybackCommandQueue, epoch: number) => void,
    ) => {
      const initialState = useAppStore.getState();
      const capturedGen = initialState.playlistSourceGeneration;
      const capturedEpoch = sourceEpochRef.current;
      const capturedToken = ++playActionTokenRef.current;
      // Claiming a new start supersedes queued playback even while cast readiness waits.
      playbackQueueRef.current?.cancelPendingStarts();
      // If playback was explicitly requested while a scan was already active
      // (e.g., user confirmed "Proceed" in the scan-interference dialog), allow
      // that exact scan run while still cancelling if a *new* scan starts.
      const scanContext: PlaybackScanContext = {
        scanRunToken: initialState.scanRunToken,
        allowActiveScan: isScanActive(initialState.scanState),
      };
      scanContextRef.current = scanContext;
      const isStillCurrent = () => {
        const state = useAppStore.getState();
        if (
          state.playlistSourceGeneration !== capturedGen ||
          sourceEpochRef.current !== capturedEpoch ||
          playActionTokenRef.current !== capturedToken
        ) {
          return false;
        }
        if (isPlaybackBlockedByConnectionGuard(scanContext)) {
          if (state.playIntentActive) {
            state.setPlayIntentActive(false);
          }
          return false;
        }
        return true;
      };
      if (!isStillCurrent()) {
        updatePendingStart(null);
        return;
      }
      const readiness = getCastReadiness();
      const liveNow = runtimeRef.current?.streamPlayer;

      if (liveNow && readiness.state === "stopped") {
        // Publish the target channel synchronously in App's render batch so
        // selecting + playing a new channel (e.g. ArrowUp/ArrowDown surfing)
        // never lets App's auto-stop effect observe the previous channel index
        // before PlaybackRuntime's layout effect syncs back.
        updatePendingStart({ channelIndex, token: capturedToken, liveDispatched: true });
        // Supersede any queued play from before runtime mount so a delayed
        // drain cannot play an older request after this live play starts.
        playbackQueueRef.current?.cancelPendingStarts();
        runLive(liveNow);
        return;
      }

      updatePendingStart({ channelIndex, token: capturedToken, liveDispatched: false });
      activate();

      if (readiness.state === "stopped") {
        enqueueForEpoch(getPlaybackQueue(), capturedEpoch);
        return;
      }

      void readiness
        .ensureStoppedForAction({
          getCastStatus: getCastStatusFn,
          // The mounted runtime's stop also clears its cast session; raw IPC
          // would leave it reporting the stopped cast.
          stopCast: () => runtimeRef.current?.chromecast.stop() ?? stopCastFn(),
          isStillCurrent,
        })
        .then((outcome) => {
          if (outcome.kind === "aborted_stale") {
            if (pendingStartRef.current?.token === capturedToken) {
              updatePendingStart(null);
            }
            return;
          }
          if (outcome.kind === "failed") {
            if (pendingStartRef.current?.token === capturedToken) {
              updatePendingStart(null);
            }
            if (isStillCurrent()) {
              onCastStopFailedRef.current?.(outcome.error);
            }
            return;
          }
          if (!isStillCurrent()) {
            if (pendingStartRef.current?.token === capturedToken) {
              updatePendingStart(null);
            }
            return;
          }
          const currentLive = runtimeRef.current?.streamPlayer;
          if (currentLive) {
            if (pendingStartRef.current?.token === capturedToken) {
              pendingStartRef.current = { ...pendingStartRef.current, liveDispatched: true };
            }
            playbackQueueRef.current?.cancelPendingStarts();
            runLive(currentLive);
            return;
          }
          enqueueForEpoch(getPlaybackQueue(), capturedEpoch);
        });
    },
    [activate, getCastReadiness, getCastStatusFn, getPlaybackQueue, stopCastFn, updatePendingStart],
  );

  const play = useCallback(
    (result: ChannelResult) => {
      dispatchStartAction(
        result.index,
        (live) => live.play(result),
        (queue, epoch) => queue.enqueue({ kind: "play", result, sourceEpoch: epoch }),
      );
    },
    [dispatchStartAction],
  );

  const retry = useCallback(
    (result: ChannelResult) => {
      dispatchStartAction(
        result.index,
        (live) => live.retry(result),
        (queue, epoch) => queue.enqueue({ kind: "retry", result, sourceEpoch: epoch }),
      );
    },
    [dispatchStartAction],
  );

  const playArchive = useCallback(
    (result: ChannelResult, archiveOptions: ArchivePlayOptions) => {
      if (!resolveArchivePlayback(result, archiveOptions)) {
        return;
      }
      dispatchStartAction(
        result.index,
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
        session.baseResult.index,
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

  const stop = useCallback(
    (stopOptions?: { preserveArchiveSession?: boolean }) => {
      playActionTokenRef.current += 1;
      updatePendingStart(null);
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
    },
    [updatePendingStart],
  );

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
    try {
      await getCastQueue().enqueueRefreshDevices();
    } catch {
      // Device discovery is best-effort; runtime load errors are already
      // surfaced via playbackError, so avoid unhandled promise rejections.
    }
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
   * Probes native cast readiness for a connection-limited action when the lazy
   * playback runtime has not yet mounted.
   */
  const checkNativeCastActiveForConnection =
    useCallback(async (): Promise<ConnectionCastCheckOutcome> => {
      const capturedGen = useAppStore.getState().playlistSourceGeneration;
      const capturedEpoch = sourceEpochRef.current;
      const hasSyncedListener =
        runtimeRef.current?.chromecast.statusSynced === true &&
        runtimeRef.current?.chromecast.statusListenerActive === true;
      const status = await getCastReadiness().checkActiveForConnection({
        getCastStatus: getCastStatusFn,
        isStillCurrent: () =>
          useAppStore.getState().playlistSourceGeneration === capturedGen &&
          sourceEpochRef.current === capturedEpoch,
        forceFreshProbe: !hasSyncedListener,
      });
      // Restore controls for a cast that survived reload. Let the runtime publish
      // castActive so a failed import stays recoverable through a fresh probe.
      if (status.kind === "active" && !runtimeRef.current) activate();
      return status;
    }, [activate, getCastReadiness, getCastStatusFn]);

  // Archive actions can run before any row mounts the playback runtime.
  useLayoutEffect(() => {
    useAppStore.setState({ checkNativeCastActiveForConnection });
    return () => useAppStore.setState({ checkNativeCastActiveForConnection: null });
  }, [checkNativeCastActiveForConnection]);

  const getPlaybackActionToken = useCallback(() => playActionTokenRef.current, []);

  const hasActiveCastSession = useCallback(() => {
    const live = runtimeRef.current?.chromecast;
    if (!live) return false;
    if (live.hasActiveSession) return live.hasActiveSession();
    return Boolean(
      live.session && live.session.state !== "stopped" && live.session.state !== "error",
    );
  }, []);

  const livePlayer = runtime?.streamPlayer ?? null;
  const isPendingSwitch =
    pendingStart !== null && pendingStart.channelIndex !== (livePlayer?.activeChannelIndex ?? null);
  const streamPlayer = useMemo<LazyStreamPlayerController>(
    () => ({
      playerState: isPendingSwitch ? "loading" : (livePlayer?.playerState ?? "idle"),
      errorMessage: isPendingSwitch ? null : (livePlayer?.errorMessage ?? null),
      volume: livePlayer?.volume ?? 1,
      muted: livePlayer?.muted ?? false,
      isPaused: isPendingSwitch ? false : (livePlayer?.isPaused ?? false),
      isRecovering: isPendingSwitch ? false : (livePlayer?.isRecovering ?? false),
      recoveryAttempt: isPendingSwitch ? null : (livePlayer?.recoveryAttempt ?? null),
      recoveryMessage: isPendingSwitch ? null : (livePlayer?.recoveryMessage ?? null),
      activeChannelIndex: isPendingSwitch
        ? pendingStart.channelIndex
        : (livePlayer?.activeChannelIndex ?? null),
      // Unknown until the runtime starts the new stream, so a frame of the
      // previous one is never captured for the pending channel.
      activeChannelUrl: isPendingSwitch ? null : (livePlayer?.activeChannelUrl ?? null),
      activeSourceKey: isPendingSwitch ? null : (livePlayer?.activeSourceKey ?? null),
      videoElement: livePlayer?.videoElement ?? null,
      streamMetadata: isPendingSwitch ? null : (livePlayer?.streamMetadata ?? null),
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
      isPendingSwitch,
      pendingStart,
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
      statusListenerActive: liveCast?.statusListenerActive ?? false,
      hasActiveSession: hasActiveCastSession,
      refreshDevices,
      cast,
      stop: stopCast,
    }),
    [liveCast, hasActiveCastSession, refreshDevices, cast, stopCast],
  );

  return {
    activated,
    activate,
    syncRuntime,
    drainQueuedCommands,
    failPendingCommands,
    prepareExternalPlayback,
    checkNativeCastActiveForConnection,
    getPlaybackActionToken,
    streamPlayer,
    baseChromecast,
  };
}
