import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { UseChromecastResult } from "../hooks/useChromecast";
import { t } from "../i18n";
import { errorToString } from "../lib/errors";
import type { LazyStreamPlayerController } from "../lib/lazyPlaybackQueue";
import { logger } from "../lib/logger";
import { supportsPictureInPicture, togglePictureInPicture } from "../lib/pictureInPicture";
import type { ArchivePlayOptions } from "../lib/playbackMeta";
import {
  cacheScreenshot,
  clearScreenshotCache,
  getCachedScreenshot,
  invalidateScreenshot,
  screenshotCacheRevision,
  subscribeScreenshotCache,
} from "../lib/screenshotCache";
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
  const screenshotRevision = useSyncExternalStore(
    subscribeScreenshotCache,
    screenshotCacheRevision,
  );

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
    clearScreenshotCache();
  }, [playlist]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const listener = listen<string>("playback-screenshot://saved", ({ payload }) => {
      if (!disposed) invalidateScreenshot(payload);
    });
    void listener
      .then((stop) => {
        if (disposed) stop();
        else {
          unlisten = stop;
          // A publication may have landed before listener registration completed.
          clearScreenshotCache();
          const path = selectLiveSelectedChannel(getStore())?.screenshot_path;
          if (path) invalidateScreenshot(path);
        }
      })
      .catch((error) => logger.warn("[Screenshot] Could not listen for saved frames:", error));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const path = liveSelectedChannel?.screenshot_path?.trim() || null;

    if (!path) {
      setScreenshotUrl(null);
      setScreenshotLoading(false);
      setScreenshotLoadError(false);
      return;
    }

    const cached = getCachedScreenshot(path);
    if (cached) {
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
        if (!stale && screenshotCacheRevision() === screenshotRevision) {
          cacheScreenshot(path, dataUrl);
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
  }, [liveSelectedChannel?.screenshot_path, screenshotRevision]);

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
