import { useCallback, useEffect, useRef, useState } from "react";
import { isSingleConnectionPlaylist, type PlayerState } from "../lib/playback";
import {
  captureVideoFrame,
  enqueueFallbackCapture,
  matchesPlaybackCaptureTarget,
  type PendingFallbackCapture,
} from "../lib/playbackScreenshot";
import { isScanActive } from "../lib/scanState";
import {
  cancelPlaybackScreenshot,
  capturePlaybackScreenshot,
  savePlaybackScreenshot,
} from "../lib/tauri";
import type { ChannelResult, PlaylistPreview, ScreenshotFormat } from "../lib/types";
import { selectResultByIndex, useAppStore } from "../store";

const FIRST_BLANK_RETRY_MS = 400;
const SECOND_BLANK_RETRY_MS = 1000;
const IDLE_FALLBACK_DEBOUNCE_MS = 350;

function playlistSourceKey(playlist: PlaylistPreview | null): string | null {
  return playlist ? (playlist.source_identity ?? playlist.file_path) : null;
}

function attemptKey(sourceKey: string, channelIndex: number, url: string): string {
  return `${sourceKey}::${channelIndex}::${url}`;
}

function hasRunningArchiveProbe(): boolean {
  const state = useAppStore.getState();
  return Object.values(state.archiveProbes).some((probe) => probe.running);
}

export interface UsePlaybackScreenshotOptions {
  activeChannelIndex: number | null;
  activeChannelUrl: string | null;
  activeSourceKey: string | null;
  playerState: PlayerState;
  hasArchiveSession: boolean;
  videoElement: HTMLVideoElement | null;
  skipScreenshots: boolean;
  screenshotFormat: ScreenshotFormat;
  updateResult: (result: ChannelResult) => void;
}

/**
 * Automatically saves a thumbnail frame for channels played in-app that do not
 * already have a scanned screenshot.
 *
 * - Primary path: probes `<canvas>` immediately once `playerState === "playing"`
 *   (zero extra upstream connections for MSE and localhost-proxied routes).
 * - Fallback path: when direct cross-origin native playback taints `<canvas>`
 *   (e.g. native HLS on macOS without CORS), enqueues every played channel into
 *   a bounded LIFO queue and drains sequentially via `capture_playback_screenshot`
 *   (immediately on multi-connection playlists, or once playback goes idle on
 *   single-connection playlists, cancelling and re-queuing if Play/Scan resumes).
 */
export function usePlaybackScreenshot({
  activeChannelIndex,
  activeChannelUrl,
  activeSourceKey,
  playerState,
  hasArchiveSession,
  videoElement,
  skipScreenshots,
  screenshotFormat,
  updateResult,
}: UsePlaybackScreenshotOptions) {
  const playlist = useAppStore((s) => s.playlist);
  const scanState = useAppStore((s) => s.scanState);
  const playIntentActive = useAppStore((s) => s.playIntentActive);
  const castActive = useAppStore((s) => s.castActive);
  const externalPlaybackActive = useAppStore((s) => s.externalPlaybackActive);
  const sampleCaptureActive = useAppStore((s) => s.sampleCaptureActive);
  const archiveVerifyRunActive = useAppStore((s) => s.archiveVerifyRun !== null);
  const archiveProbeActive = useAppStore((s) =>
    Object.values(s.archiveProbes).some((probe) => probe.running),
  );

  const sourceKey = playlistSourceKey(playlist);
  const attemptedRef = useRef(new Set<string>());
  const pendingFallbacksRef = useRef<PendingFallbackCapture[]>([]);
  const backendInFlightRef = useRef(false);
  const drainActiveRef = useRef(false);
  const [fallbackQueueTick, setFallbackQueueTick] = useState(0);

  // Clear session state and cancel any fallback capture on playlist change.
  useEffect(() => {
    attemptedRef.current.clear();
    pendingFallbacksRef.current = [];
    if (backendInFlightRef.current) {
      void cancelPlaybackScreenshot().catch(() => {});
    }
  }, [sourceKey]);

  const applySavedScreenshot = useCallback(
    (
      expectedSourceKey: string,
      channelIndex: number,
      channelUrl: string,
      screenshotPath: string,
    ) => {
      const state = useAppStore.getState();
      if (playlistSourceKey(state.playlist) !== expectedSourceKey) return;
      const current = selectResultByIndex(state, channelIndex);
      if (!current || current.url !== channelUrl || current.screenshot_path) return;
      const updated: ChannelResult = {
        ...current,
        screenshot_path: screenshotPath,
        screenshot_error_reason: null,
      };
      updateResult(updated);
      if (state.selectedChannel?.index === channelIndex) {
        state.setSelectedChannel(updated);
      }
    },
    [updateResult],
  );

  // Primary path: probe the playing `<video>` element immediately once playback
  // starts so even fast arrow-key surfing detects tainted native HLS or captures
  // an MSE frame right away.
  useEffect(() => {
    if (
      skipScreenshots ||
      playerState !== "playing" ||
      activeChannelIndex === null ||
      hasArchiveSession ||
      !videoElement ||
      !sourceKey
    ) {
      return;
    }

    const state = useAppStore.getState();
    const existing = selectResultByIndex(state, activeChannelIndex);
    if (
      !existing ||
      !matchesPlaybackCaptureTarget(activeSourceKey, activeChannelUrl, sourceKey, existing.url) ||
      existing.screenshot_path ||
      existing.audio_only
    ) {
      return;
    }

    const key = attemptKey(sourceKey, existing.index, existing.url);
    if (attemptedRef.current.has(key)) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const runCapture = (retryStage: 0 | 1 | 2) => {
      if (cancelled) return;
      const latestState = useAppStore.getState();
      const latestSourceKey = playlistSourceKey(latestState.playlist);
      const current = selectResultByIndex(latestState, activeChannelIndex);
      if (
        !current ||
        !matchesPlaybackCaptureTarget(
          activeSourceKey,
          activeChannelUrl,
          latestSourceKey,
          current.url,
        ) ||
        current.url !== existing.url ||
        current.screenshot_path ||
        current.audio_only ||
        latestState.settings.skip_screenshots
      ) {
        return;
      }

      const capture = captureVideoFrame(videoElement, screenshotFormat);
      if (capture.kind === "not_ready" || capture.kind === "blank") {
        if (retryStage === 0) {
          timer = setTimeout(() => runCapture(1), FIRST_BLANK_RETRY_MS);
          return;
        }
        if (retryStage === 1) {
          timer = setTimeout(() => runCapture(2), SECOND_BLANK_RETRY_MS);
          return;
        }
        attemptedRef.current.add(key);
        return;
      }

      attemptedRef.current.add(key);

      if (capture.kind === "captured") {
        void savePlaybackScreenshot({
          channelIndex: current.index,
          channelName: current.name,
          source: sourceKey,
          format: capture.format,
          dataBase64: capture.dataBase64,
        })
          .then((savedPath) => {
            applySavedScreenshot(sourceKey, current.index, current.url, savedPath);
          })
          .catch(() => {});
        return;
      }

      if (capture.kind === "tainted") {
        enqueueFallbackCapture(pendingFallbacksRef.current, {
          result: current,
          sourceKey,
        });
        if (!drainActiveRef.current) {
          setFallbackQueueTick((tick) => tick + 1);
        }
      }
    };

    // `playerState === "playing"` only fires after a video frame has already
    // been decoded, so probing synchronously detects CORS-tainted native HLS
    // in <1 ms even during rapid arrow-key surfing.
    runCapture(0);

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    activeChannelIndex,
    activeChannelUrl,
    activeSourceKey,
    applySavedScreenshot,
    hasArchiveSession,
    playerState,
    screenshotFormat,
    skipScreenshots,
    sourceKey,
    videoElement,
  ]);

  // Fallback queue drain for cross-origin native HLS channels whose `<canvas>`
  // was tainted. Runs sequentially (most recently viewed channel first) while
  // multi-connection playlists are not scanning, or once single-connection
  // playlists return to idle. Cancels and re-queues immediately if playback,
  // scanning, probing, or sample capture resumes.
  const singleConnection = isSingleConnectionPlaylist(playlist);
  const blockedByActivity =
    isScanActive(scanState) ||
    sampleCaptureActive ||
    (singleConnection &&
      (playerState !== "idle" ||
        playIntentActive ||
        castActive ||
        externalPlaybackActive ||
        archiveProbeActive ||
        archiveVerifyRunActive));

  useEffect(() => {
    if (blockedByActivity) {
      if (backendInFlightRef.current) {
        void cancelPlaybackScreenshot().catch(() => {});
      }
      return;
    }

    if (
      skipScreenshots ||
      !sourceKey ||
      pendingFallbacksRef.current.length === 0 ||
      fallbackQueueTick < 0
    ) {
      return;
    }

    let cancelled = false;
    const drain = async () => {
      if (drainActiveRef.current) return;
      drainActiveRef.current = true;
      try {
        while (!cancelled && pendingFallbacksRef.current.length > 0) {
          const state = useAppStore.getState();
          const isSingle = isSingleConnectionPlaylist(state.playlist);
          if (
            state.settings.skip_screenshots ||
            playlistSourceKey(state.playlist) !== sourceKey ||
            isScanActive(state.scanState) ||
            state.sampleCaptureActive ||
            (isSingle &&
              (state.playIntentActive ||
                state.castActive ||
                state.externalPlaybackActive ||
                state.archiveVerifyRun !== null ||
                hasRunningArchiveProbe()))
          ) {
            return;
          }

          const target = pendingFallbacksRef.current.pop();
          if (!target) return;
          if (target.sourceKey !== sourceKey) continue;

          const current = selectResultByIndex(state, target.result.index);
          if (!current || current.url !== target.result.url || current.screenshot_path) {
            continue;
          }

          backendInFlightRef.current = true;
          let savedPath: string | null = null;
          try {
            savedPath = await capturePlaybackScreenshot(current, target.sourceKey);
          } catch {
            savedPath = null;
          } finally {
            backendInFlightRef.current = false;
          }

          if (savedPath) {
            applySavedScreenshot(target.sourceKey, current.index, current.url, savedPath);
          } else if (cancelled) {
            // Re-queue the interrupted channel so it completes next time idle.
            if (playlistSourceKey(useAppStore.getState().playlist) === target.sourceKey) {
              enqueueFallbackCapture(pendingFallbacksRef.current, target);
            }
            return;
          }
        }
      } finally {
        drainActiveRef.current = false;
      }
    };

    const delayMs = singleConnection ? IDLE_FALLBACK_DEBOUNCE_MS : 0;
    const timer = setTimeout(() => {
      void drain();
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (backendInFlightRef.current) {
        void cancelPlaybackScreenshot().catch(() => {});
      }
    };
  }, [
    applySavedScreenshot,
    blockedByActivity,
    fallbackQueueTick,
    singleConnection,
    skipScreenshots,
    sourceKey,
  ]);
}
