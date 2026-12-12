import { useCallback, useEffect, useRef, useState } from "react";
import { isSingleConnectionPlaylist, type PlayerState } from "../lib/playbackMeta";
import {
  blocksPlaybackScreenshot,
  blocksPlaybackScreenshotForPlayer,
  captureVideoFrame,
  enqueueFallbackCapture,
  fallbackTarget,
  matchesPlaybackCaptureTarget,
  needsPlaybackScreenshot,
  PlaybackCaptureQueue,
} from "../lib/playbackScreenshot";
import { invalidateScreenshot } from "../lib/screenshotCache";
import {
  cancelPlaybackScreenshot,
  capturePlaybackScreenshot,
  reservePlaybackConnection,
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

// Keep the reservation across related IPCs and after handing a stream to
// an external player. A store subscription sees pending launches synchronously.
function trackProviderActivity() {
  let release: (() => void) | undefined;
  const sync = () => {
    if (blocksPlaybackScreenshot(useAppStore.getState())) {
      if (release) return;
      const connection = reservePlaybackConnection();
      release = connection.release;
      void connection.ready.catch(() => {});
    } else {
      release?.();
      release = undefined;
    }
  };
  sync();
  const unsubscribe = useAppStore.subscribe(sync);
  return () => {
    unsubscribe();
    release?.();
  };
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
  const busy = useAppStore(blocksPlaybackScreenshot);
  const sourceKey = playlistSourceKey(playlist);
  const queue = useRef(new PlaybackCaptureQueue());
  const [wake, setWake] = useState({ interrupted: false });

  useEffect(trackProviderActivity, []);
  useEffect(() => {
    queue.current = new PlaybackCaptureQueue();
  }, [sourceKey]);

  const applySavedScreenshot = useCallback(
    (
      expectedSourceKey: string,
      channelIndex: number,
      channelUrl: string,
      screenshotPath: string,
    ) => {
      invalidateScreenshot(screenshotPath);
      const state = useAppStore.getState();
      if (playlistSourceKey(state.playlist) !== expectedSourceKey) return;
      const current = selectResultByIndex(state, channelIndex);
      if (!needsPlaybackScreenshot(current) || current.url !== channelUrl) return;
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
      !needsPlaybackScreenshot(existing) ||
      !matchesPlaybackCaptureTarget(activeSourceKey, activeChannelUrl, sourceKey, existing.url) ||
      queue.current.has(sourceKey, existing)
    ) {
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
        !needsPlaybackScreenshot(current) ||
        !matchesPlaybackCaptureTarget(
          activeSourceKey,
          activeChannelUrl,
          latestSourceKey,
          current.url,
        ) ||
        current.url !== existing.url ||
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
        return;
      }

      if (capture.kind === "captured") {
        void queue.current
          .save(sourceKey, current, async () => {
            const savedPath = await savePlaybackScreenshot({
              channelIndex: current.index,
              channelName: current.name,
              channelUrl: current.url,
              source: sourceKey,
              format: capture.format,
              dataBase64: capture.dataBase64,
            });
            applySavedScreenshot(sourceKey, current.index, current.url, savedPath);
          })
          .catch(() => {});
      } else if (capture.kind === "tainted") {
        enqueueFallbackCapture(queue.current.pending, {
          result: fallbackTarget(current, videoElement.getAttribute("src")),
          sourceKey,
        });
        if (!queue.current.running) setWake({ interrupted: false });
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

  const singleConnection = isSingleConnectionPlaylist(playlist);
  const blockedByActivity =
    busy || blocksPlaybackScreenshotForPlayer(singleConnection, playerState);

  useEffect(() => {
    const captures = queue.current;
    if (blockedByActivity || skipScreenshots || !sourceKey || !captures.pending.length) return;

    // Another window can keep the provider busy without changing our store.
    const delay = wake.interrupted ? 1000 : singleConnection ? IDLE_FALLBACK_DEBOUNCE_MS : 0;
    const timer = setTimeout(() => {
      const state = useAppStore.getState();
      if (
        blocksPlaybackScreenshot(state) ||
        state.settings.skip_screenshots ||
        playlistSourceKey(state.playlist) !== sourceKey
      )
        return;

      void captures.runNext(
        async (target) => {
          const current = selectResultByIndex(state, target.result.index);
          if (!needsPlaybackScreenshot(current) || current.url !== target.result.url) return;
          const savedPath = await capturePlaybackScreenshot(target.result, target.sourceKey);
          if (savedPath === null) return "interrupted";
          applySavedScreenshot(target.sourceKey, current.index, current.url, savedPath);
        },
        (interrupted) => {
          if (queue.current === captures) setWake({ interrupted });
        },
      );
    }, delay);

    return () => {
      clearTimeout(timer);
      if (captures.running) void cancelPlaybackScreenshot().catch(() => {});
    };
  }, [applySavedScreenshot, blockedByActivity, wake, singleConnection, skipScreenshots, sourceKey]);
}
