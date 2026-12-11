import { useCallback, useEffect, useRef } from "react";
import { isSingleConnectionPlaylist, type PlayerState } from "../lib/playback";
import { captureVideoFrame } from "../lib/playbackScreenshot";
import { isScanActive } from "../lib/scanState";
import {
  cancelPlaybackScreenshot,
  capturePlaybackScreenshot,
  savePlaybackScreenshot,
} from "../lib/tauri";
import type { ChannelResult, PlaylistPreview, ScreenshotFormat } from "../lib/types";
import { selectResultByIndex, useAppStore } from "../store";

const INITIAL_CAPTURE_DELAY_MS = 250;
const BLANK_RETRY_DELAY_MS = 1000;
const IDLE_FALLBACK_DEBOUNCE_MS = 350;

interface PendingBackendFallback {
  result: ChannelResult;
  sourceKey: string;
}

function playlistSourceKey(playlist: PlaylistPreview | null): string | null {
  return playlist ? (playlist.source_identity ?? playlist.file_path) : null;
}

function attemptKey(sourceKey: string, channelIndex: number, url: string): string {
  return `${sourceKey}::${channelIndex}::${url}`;
}

export interface UsePlaybackScreenshotOptions {
  activeChannelIndex: number | null;
  playerState: PlayerState;
  hasArchiveSession: boolean;
  videoElement: HTMLVideoElement | null;
  skipScreenshots: boolean;
  screenshotFormat: ScreenshotFormat;
  updateResult: (result: ChannelResult) => void;
}

/**
 * Automatically saves a thumbnail frame for channels played in-app that do not
 * already have a scanned screenshot, using zero-connection `<canvas>` readback
 * while playing and falling back to a cancellable backend capture only when
 * direct cross-origin native playback taints the canvas.
 */
export function usePlaybackScreenshot({
  activeChannelIndex,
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
  const pendingFallbackRef = useRef<PendingBackendFallback | null>(null);
  const backendInFlightRef = useRef(false);

  // Clear session state and cancel any fallback capture on playlist change.
  useEffect(() => {
    attemptedRef.current.clear();
    pendingFallbackRef.current = null;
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

  // Cancel any in-flight backend fallback the moment a competing connection-
  // sensitive activity begins on a single-connection source.
  useEffect(() => {
    const busy =
      playIntentActive ||
      castActive ||
      externalPlaybackActive ||
      isScanActive(scanState) ||
      sampleCaptureActive ||
      archiveProbeActive ||
      archiveVerifyRunActive;
    if (busy && backendInFlightRef.current && isSingleConnectionPlaylist(playlist)) {
      void cancelPlaybackScreenshot().catch(() => {});
    }
  }, [
    archiveProbeActive,
    archiveVerifyRunActive,
    castActive,
    externalPlaybackActive,
    playIntentActive,
    playlist,
    sampleCaptureActive,
    scanState,
  ]);

  // Primary path: capture directly from the playing `<video>` element.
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
    if (!existing || existing.screenshot_path || existing.audio_only) {
      return;
    }

    const key = attemptKey(sourceKey, existing.index, existing.url);
    if (attemptedRef.current.has(key)) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frameCallbackId: number | null = null;

    const triggerBackendFallback = (target: ChannelResult, expectedSource: string) => {
      const latest = useAppStore.getState();
      if (
        !isSingleConnectionPlaylist(latest.playlist) &&
        !isScanActive(latest.scanState) &&
        !latest.sampleCaptureActive
      ) {
        backendInFlightRef.current = true;
        void capturePlaybackScreenshot(target, expectedSource)
          .then((savedPath) => {
            if (savedPath) {
              applySavedScreenshot(expectedSource, target.index, target.url, savedPath);
            }
          })
          .catch(() => {})
          .finally(() => {
            backendInFlightRef.current = false;
          });
      } else {
        // Wait until playback stops so single-connection providers never see a
        // competing ffmpeg connection while the user is watching.
        pendingFallbackRef.current = { result: target, sourceKey: expectedSource };
      }
    };

    const runCapture = (allowBlankRetry: boolean) => {
      if (cancelled) return;
      const latestState = useAppStore.getState();
      const current = selectResultByIndex(latestState, activeChannelIndex);
      if (
        !current ||
        current.url !== existing.url ||
        current.screenshot_path ||
        current.audio_only ||
        latestState.settings.skip_screenshots
      ) {
        return;
      }

      const capture = captureVideoFrame(videoElement, screenshotFormat);
      if (capture.kind === "not_ready" || (capture.kind === "blank" && allowBlankRetry)) {
        timer = setTimeout(() => runCapture(false), BLANK_RETRY_DELAY_MS);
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
        triggerBackendFallback(current, sourceKey);
      }
    };

    const scheduleCapture = () => {
      if (cancelled) return;
      timer = setTimeout(() => runCapture(true), INITIAL_CAPTURE_DELAY_MS);
    };

    if (typeof videoElement.requestVideoFrameCallback === "function") {
      frameCallbackId = videoElement.requestVideoFrameCallback(() => {
        frameCallbackId = null;
        scheduleCapture();
      });
    } else {
      scheduleCapture();
    }

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (frameCallbackId !== null && typeof videoElement.cancelVideoFrameCallback === "function") {
        videoElement.cancelVideoFrameCallback(frameCallbackId);
      }
    };
  }, [
    activeChannelIndex,
    hasArchiveSession,
    playerState,
    screenshotFormat,
    skipScreenshots,
    sourceKey,
    videoElement,
    applySavedScreenshot,
  ]);

  // Fallback path for single-connection playlists where direct native HLS
  // tainted `<canvas>`: run once playback returns to idle and nothing else holds
  // the upstream slot.
  useEffect(() => {
    const pending = pendingFallbackRef.current;
    if (!pending || skipScreenshots || !sourceKey || pending.sourceKey !== sourceKey) {
      return;
    }
    if (
      playerState !== "idle" ||
      playIntentActive ||
      castActive ||
      externalPlaybackActive ||
      isScanActive(scanState) ||
      sampleCaptureActive ||
      archiveProbeActive ||
      archiveVerifyRunActive
    ) {
      return;
    }

    const timer = setTimeout(() => {
      const target = pendingFallbackRef.current;
      if (!target || target.sourceKey !== sourceKey) return;
      const state = useAppStore.getState();
      if (
        state.settings.skip_screenshots ||
        state.playIntentActive ||
        state.castActive ||
        state.externalPlaybackActive ||
        isScanActive(state.scanState) ||
        state.sampleCaptureActive ||
        state.archiveVerifyRun !== null ||
        Object.values(state.archiveProbes).some((probe) => probe.running)
      ) {
        return;
      }
      const current = selectResultByIndex(state, target.result.index);
      if (!current || current.url !== target.result.url || current.screenshot_path) {
        pendingFallbackRef.current = null;
        return;
      }
      pendingFallbackRef.current = null;
      backendInFlightRef.current = true;
      void capturePlaybackScreenshot(current, target.sourceKey)
        .then((savedPath) => {
          if (savedPath) {
            applySavedScreenshot(target.sourceKey, current.index, current.url, savedPath);
          }
        })
        .catch(() => {})
        .finally(() => {
          backendInFlightRef.current = false;
        });
    }, IDLE_FALLBACK_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [
    applySavedScreenshot,
    archiveProbeActive,
    archiveVerifyRunActive,
    castActive,
    externalPlaybackActive,
    playIntentActive,
    playerState,
    sampleCaptureActive,
    scanState,
    skipScreenshots,
    sourceKey,
  ]);
}
