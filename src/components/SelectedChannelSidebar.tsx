import { useCallback, useEffect, useRef, useState } from "react";
import type { UseChromecastResult } from "../hooks/useChromecast";
import { t } from "../i18n";
import { errorToString } from "../lib/errors";
import type { LazyStreamPlayerController } from "../lib/lazyPlaybackQueue";
import { logger } from "../lib/logger";
import { supportsPictureInPicture, togglePictureInPicture } from "../lib/pictureInPicture";
import type { ArchivePlayOptions } from "../lib/playbackMeta";
import { readScreenshot } from "../lib/tauri";
import type { ChannelResult } from "../lib/types";
import { selectResultByIndex, useAppStore } from "../store";
import type { AppStore } from "../store/types";
import type { CastStartHandler } from "./CastMenu";
import { ThumbnailPanel } from "./ThumbnailPanel";

const getStore = () => useAppStore.getState();

const selectLiveSelectedChannel = (state: AppStore): ChannelResult | null => {
  const selected = state.selectedChannel;
  return selected ? (selectResultByIndex(state, selected.index) ?? selected) : null;
};

// LRU-capped: entries are 50-200 KB base64 data URLs, and a long browsing
// session would otherwise retain every screenshot ever viewed.
const SCREENSHOT_CACHE_LIMIT = 50;

interface SelectedChannelSidebarProps {
  sidebarWidth: number;
  onResizeStart: (event: React.MouseEvent) => void;
  streamPlayer: LazyStreamPlayerController;
  chromecast: UseChromecastResult;
  onPlayChannel: (result: ChannelResult) => void;
  onPlayArchive: (result: ChannelResult, options: ArchivePlayOptions) => void;
  onScanChannel: (indices: number[]) => void;
  onCaptureSample: (result: ChannelResult) => Promise<void>;
  onStopPlayer: () => void;
  onCastStart: CastStartHandler;
  onOpenExternal: (result: ChannelResult) => void;
}

export default function SelectedChannelSidebar({
  sidebarWidth,
  onResizeStart,
  streamPlayer,
  chromecast,
  onPlayChannel,
  onPlayArchive,
  onScanChannel,
  onCaptureSample,
  onStopPlayer,
  onCastStart,
  onOpenExternal,
}: SelectedChannelSidebarProps) {
  const liveSelectedChannel = useAppStore(selectLiveSelectedChannel);
  const playlist = useAppStore((s) => s.playlist);
  const scanState = useAppStore((s) => s.scanState);
  const lightboxOpen = useAppStore((s) => s.lightboxOpen);
  const screenshotsEnabled = useAppStore((s) => !s.settings.skip_screenshots);
  const sampleClipDurationSecs = useAppStore((s) => s.settings.sample_clip_duration_secs);
  const [screenshotUrl, setScreenshotUrl] = useState<string | null>(null);
  const [screenshotLoading, setScreenshotLoading] = useState(false);
  const [screenshotLoadError, setScreenshotLoadError] = useState(false);
  const screenshotCacheRef = useRef(new Map<string, string>());

  const playbackVideoElement = streamPlayer.videoElement;
  const handlePip = useCallback(() => {
    const video = playbackVideoElement;
    if (!video) return;
    void togglePictureInPicture(video).catch((error) => {
      logger.warn("[Player] Picture-in-picture failed:", errorToString(error));
      getStore().setPlaybackError(
        t("app.playback.pictureInPictureFailed", { error: errorToString(error) }),
      );
    });
  }, [playbackVideoElement]);

  useEffect(() => {
    screenshotCacheRef.current.clear();
  }, [playlist]);

  useEffect(() => {
    const path = liveSelectedChannel?.screenshot_path?.trim() || null;

    if (!path) {
      setScreenshotUrl(null);
      setScreenshotLoading(false);
      setScreenshotLoadError(false);
      return;
    }

    const cached = screenshotCacheRef.current.get(path);
    if (cached) {
      // Re-insert to refresh recency (Map preserves insertion order).
      screenshotCacheRef.current.delete(path);
      screenshotCacheRef.current.set(path, cached);
      setScreenshotUrl(cached);
      setScreenshotLoading(false);
      setScreenshotLoadError(false);
      return;
    }

    let stale = false;
    setScreenshotLoading(true);
    setScreenshotLoadError(false);
    readScreenshot(path)
      .then((dataUrl) => {
        if (!stale) {
          const cache = screenshotCacheRef.current;
          while (cache.size >= SCREENSHOT_CACHE_LIMIT) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          cache.set(path, dataUrl);
          setScreenshotUrl(dataUrl);
          setScreenshotLoading(false);
          setScreenshotLoadError(false);
        }
      })
      .catch(() => {
        if (!stale) {
          setScreenshotUrl(null);
          setScreenshotLoading(false);
          setScreenshotLoadError(true);
        }
      });
    return () => {
      stale = true;
    };
  }, [liveSelectedChannel?.screenshot_path]);

  if (!liveSelectedChannel) {
    return null;
  }

  return (
    <div
      className="relative border-e border-border-app bg-panel-muted shrink-0"
      style={{ width: `var(--sidebar-width, ${sidebarWidth}px)` }}
    >
      <div
        onMouseDown={onResizeStart}
        className="absolute end-0 top-0 bottom-0 w-1 translate-x-1/2 rtl:-translate-x-1/2 cursor-col-resize z-10 hover:bg-blue-500/30 active:bg-blue-500/40 transition-colors"
      />
      <ThumbnailPanel
        result={liveSelectedChannel}
        screenshotUrl={screenshotUrl}
        screenshotLoading={screenshotLoading}
        screenshotLoadError={screenshotLoadError}
        screenshotsEnabled={screenshotsEnabled}
        scanState={scanState}
        lightboxOpen={lightboxOpen}
        onLightboxChange={(value) => getStore().setLightboxOpen(value)}
        onPlayChannel={onPlayChannel}
        onScanChannel={onScanChannel}
        onCaptureSample={onCaptureSample}
        sampleClipDurationSecs={sampleClipDurationSecs}
        chromecast={chromecast}
        isPlaying={streamPlayer.playerState !== "idle"}
        playerState={streamPlayer.playerState}
        errorMessage={streamPlayer.errorMessage}
        isPaused={streamPlayer.isPaused}
        isRecovering={streamPlayer.isRecovering}
        recoveryAttempt={streamPlayer.recoveryAttempt}
        recoveryMessage={streamPlayer.recoveryMessage}
        volume={streamPlayer.volume}
        muted={streamPlayer.muted}
        videoElement={playbackVideoElement ?? undefined}
        archiveSession={streamPlayer.archiveSession}
        onPlayArchive={onPlayArchive}
        onSeekArchive={streamPlayer.seekArchive}
        onGoLive={streamPlayer.goLive}
        onTogglePause={streamPlayer.togglePause}
        onStopPlayer={onStopPlayer}
        onCastStart={onCastStart}
        onSetVolume={streamPlayer.setVolume}
        onToggleMute={streamPlayer.toggleMute}
        onOpenExternal={onOpenExternal}
        onRetryPlay={streamPlayer.retry}
        onPip={
          playbackVideoElement && supportsPictureInPicture(playbackVideoElement)
            ? handlePip
            : undefined
        }
      />
    </div>
  );
}
