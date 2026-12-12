import {
  CircleHelp,
  ExternalLink,
  Fullscreen,
  ImageOff,
  LoaderCircle,
  Play,
  RotateCw,
  Shrink,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { UseChromecastResult } from "../hooks/useChromecast";
import type { ArchivePlayOptions, ArchiveSession } from "../hooks/useStreamPlayer";
import { formatCount, t } from "../i18n";
import { translateReason } from "../i18n/reasons";
import { buildCastRequest, isCastSessionActive } from "../lib/cast";
import { getChannelErrorReason } from "../lib/channelResults";
import {
  getDispatcharrView,
  isDispatcharrPlaceholder,
  selectedArchiveStream,
} from "../lib/dispatcharr";
import { formatAudioInfo, formatVideoBitrate, formatVideoInfo, statusLabel } from "../lib/format";
import {
  LIGHTBOX_CLOSE_MS,
  type RectLike,
  runLightboxFlip,
  sidebarMediaRect,
} from "../lib/lightboxFlip";
import { isScanActive, type ScanState } from "../lib/scanState";
import { setPlayerFullscreen } from "../lib/tauri";
import { getThumbnailDisplayState } from "../lib/thumbnailState";
import type { ChannelResult } from "../lib/types";
import { useAppStore } from "../store";
import { ArchiveCard } from "./ArchiveCard";
import { CastMenu, type CastStartHandler } from "./CastMenu";
import { PlaybackDiagnostics } from "./PlaybackDiagnostics";
import { SampleClipRow } from "./SampleClipRow";
import { StatusBadge } from "./StatusBadge";
import { StreamPlayer } from "./StreamPlayer";

interface ThumbnailPanelProps {
  result: ChannelResult | null;
  screenshotUrl: string | null;
  screenshotLoading: boolean;
  screenshotLoadError: boolean;
  screenshotsEnabled: boolean;
  scanState: ScanState;
  lightboxOpen: boolean;
  onLightboxChange: (open: boolean) => void;
  onPlayChannel?: (result: ChannelResult) => void;
  onScanChannel?: (indices: number[]) => void;
  onCaptureSample?: (result: ChannelResult) => Promise<void>;
  sampleClipDurationSecs?: number;
  /**
   * Shared chromecast hook lifted up from App.tsx so the play handler there
   * can intercept channel selection and redirect the cast instead of starting
   * a competing local stream.
   */
  chromecast: UseChromecastResult;
  // Stream player props
  isPlaying?: boolean;
  playerState?: "idle" | "loading" | "playing" | "error";
  errorMessage?: string | null;
  isPaused?: boolean;
  isRecovering?: boolean;
  recoveryAttempt?: number | null;
  recoveryMessage?: string | null;
  volume?: number;
  muted?: boolean;
  videoElement?: HTMLVideoElement;
  onTogglePause?: () => void;
  onStopPlayer?: () => void;
  onCastStart?: CastStartHandler;
  onSetVolume?: (v: number) => void;
  onToggleMute?: () => void;
  onOpenExternal?: (result: ChannelResult) => void;
  onRetryPlay?: (result: ChannelResult) => void;
  onPip?: () => void;
  archiveSession?: ArchiveSession | null;
  onPlayArchive?: (result: ChannelResult, options: ArchivePlayOptions) => void;
  onSeekArchive?: (epochS: number) => void;
  onGoLive?: () => void;
}

export function ThumbnailPanel(props: ThumbnailPanelProps) {
  const {
    result,
    screenshotUrl,
    screenshotLoading,
    screenshotLoadError,
    screenshotsEnabled,
    scanState,
    lightboxOpen,
    onLightboxChange,
    onPlayChannel,
    onScanChannel,
    onCaptureSample,
    chromecast,
    isPlaying,
    errorMessage: playerErrorMessage,
    isPaused,
    isRecovering,
    recoveryAttempt,
    recoveryMessage,
    volume,
    muted,
    videoElement,
    onTogglePause,
    onStopPlayer,
    onCastStart,
    onSetVolume,
    onToggleMute,
    onOpenExternal,
    onRetryPlay,
    onPip,
    archiveSession,
    onPlayArchive,
    onSeekArchive,
    onGoLive,
  } = props;
  const sampleClipDurationSecs = props.sampleClipDurationSecs ?? 5;
  const playerState = props.playerState ?? "idle";
  const [lightboxRendered, setLightboxRendered] = useState(false);
  const [lightboxVisible, setLightboxVisible] = useState(false);
  const [theaterMode, setTheaterMode] = useState(false);
  const [theaterHover, setTheaterHover] = useState(false);
  const [resolvedUrlCopied, setResolvedUrlCopied] = useState(false);

  const sidebarPlayerRef = useRef<HTMLDivElement>(null);
  const sidebarMediaRef = useRef<HTMLDivElement>(null);
  const sidebarScreenshotRef = useRef<HTMLImageElement>(null);
  const lightboxPlayerRef = useRef<HTMLDivElement>(null);
  const lightboxMediaRef = useRef<HTMLDivElement>(null);
  const closingMediaRef = useRef<HTMLDivElement | null>(null);
  const mediaAnimRef = useRef<Animation | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOpenRectRef = useRef<RectLike | null>(null);
  const prevLightboxOpenRef = useRef(false);
  const closingFromTheaterRef = useRef(false);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  // Move the imperative video element between sidebar and lightbox containers.
  // Keep the video in the lightbox until `lightboxRendered` flips false after
  // the close FLIP animation lands on the sidebar thumbnail, so the handoff is
  // seamless in both directions without clipping or black flashes.
  useLayoutEffect(() => {
    if (!isPlaying || !videoElement) return;

    const target =
      lightboxRendered && lightboxPlayerRef.current
        ? lightboxPlayerRef.current
        : sidebarPlayerRef.current;
    if (!target || videoElement.parentNode === target) return;

    target.appendChild(videoElement);

    // Resume if browser paused due to DOM detachment
    if (playerState === "playing" && videoElement.paused) {
      videoElement.play().catch(() => {});
    }
  }, [isPlaying, videoElement, lightboxRendered, playerState]);

  const closeLightbox = useCallback(() => {
    if (theaterMode) {
      closingFromTheaterRef.current = true;
      setTheaterMode(false);
    }
    onLightboxChange(false);
  }, [onLightboxChange, theaterMode]);

  // Synchronous close path used before native Picture-in-Picture so the video
  // element returns to the sidebar container within the same user activation.
  const closeLightboxImmediate = useCallback(() => {
    clearCloseTimer();
    mediaAnimRef.current?.cancel();
    mediaAnimRef.current = null;
    closingMediaRef.current = null;
    if (theaterMode) {
      setTheaterMode(false);
    }
    setLightboxVisible(false);
    setLightboxRendered(false);
    onLightboxChange(false);
  }, [clearCloseTimer, onLightboxChange, theaterMode]);

  const openLightbox = useCallback(() => {
    if (!screenshotUrl) return;
    onLightboxChange(true);
  }, [screenshotUrl, onLightboxChange]);

  // Capture the sidebar thumbnail rect and mount the lightbox portal before
  // paint when opening, and exit theater mode if closed externally (e.g. Space/Esc).
  useLayoutEffect(() => {
    if (lightboxOpen) {
      clearCloseTimer();
      if (!lightboxRendered) {
        pendingOpenRectRef.current = sidebarMediaRect(
          sidebarMediaRef.current,
          sidebarScreenshotRef.current,
        );
        setLightboxRendered(true);
      }
    } else if (theaterMode) {
      closingFromTheaterRef.current = true;
      setTheaterMode(false);
    }
  }, [lightboxOpen, lightboxRendered, theaterMode, clearCloseTimer]);

  // Run the spatial FLIP open/close animation between the sidebar thumbnail
  // box and the Quick Look media box, and fade backdrop/chrome around it.
  useLayoutEffect(() => {
    const wasOpen = prevLightboxOpenRef.current;

    if (lightboxOpen) {
      if (!lightboxRendered) return;
      if (wasOpen) return;
      prevLightboxOpenRef.current = true;
      closingFromTheaterRef.current = false;

      const mediaEl = lightboxMediaRef.current;
      closingMediaRef.current = null;
      const sidebarRect =
        pendingOpenRectRef.current ??
        sidebarMediaRect(sidebarMediaRef.current, sidebarScreenshotRef.current);
      pendingOpenRectRef.current = null;

      if (mediaEl) {
        let anim: Animation | null = null;
        anim = runLightboxFlip({
          element: mediaEl,
          direction: "open",
          sidebarRect,
          previousAnimation: mediaAnimRef.current,
          onFinish: () => {
            if (mediaAnimRef.current === anim) {
              mediaAnimRef.current = null;
            }
          },
        });
        mediaAnimRef.current = anim;
      }

      // Double-rAF guarantees the portal paints once at opacity-0/bg-black/0
      // before transitioning backdrop and chrome in, even on fast WebKit commits.
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setLightboxVisible(true);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }

    if (!wasOpen) return;
    prevLightboxOpenRef.current = false;
    setLightboxVisible(false);

    if (!lightboxRendered) return;

    clearCloseTimer();
    const skipSpatial = closingFromTheaterRef.current;
    closingFromTheaterRef.current = false;
    let finished = false;
    const finishClose = () => {
      if (finished || prevLightboxOpenRef.current) return;
      finished = true;
      clearCloseTimer();
      mediaAnimRef.current = null;
      closingMediaRef.current = null;
      setLightboxRendered(false);
    };

    const mediaEl = lightboxMediaRef.current;
    closingMediaRef.current = mediaEl;
    const sidebarRect = sidebarMediaRect(sidebarMediaRef.current, sidebarScreenshotRef.current);

    if (mediaEl) {
      mediaAnimRef.current = runLightboxFlip({
        element: mediaEl,
        direction: "close",
        sidebarRect,
        previousAnimation: mediaAnimRef.current,
        skipSpatial,
        onFinish: finishClose,
      });
    }

    closeTimerRef.current = setTimeout(
      finishClose,
      mediaAnimRef.current ? LIGHTBOX_CLOSE_MS + 60 : LIGHTBOX_CLOSE_MS,
    );
  }, [lightboxOpen, lightboxRendered, clearCloseTimer]);

  // A stopped player can be replaced by a screenshot during close. Remove the
  // portal before paint instead of showing replacement media without its fade.
  useLayoutEffect(() => {
    if (!lightboxOpen && lightboxRendered && closingMediaRef.current !== lightboxMediaRef.current) {
      clearCloseTimer();
      mediaAnimRef.current?.cancel();
      mediaAnimRef.current = null;
      closingMediaRef.current = null;
      setLightboxRendered(false);
    }
  });

  useEffect(() => {
    return () => {
      clearCloseTimer();
      mediaAnimRef.current?.cancel();
      mediaAnimRef.current = null;
      closingMediaRef.current = null;
    };
  }, [clearCloseTimer]);

  // Theater mode owns window fullscreen, so every way out of it (Escape,
  // closing the lightbox, unmounting) also restores the window and menu bar.
  useEffect(() => {
    if (!theaterMode) return;
    void setPlayerFullscreen(true);
    return () => void setPlayerFullscreen(false);
  }, [theaterMode]);

  // Escape in theater mode exits fullscreen but keeps lightbox open
  useEffect(() => {
    if (!theaterMode) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setTheaterMode(false);
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [theaterMode]);

  // Every hook below must run unconditionally, so the "no selection" early
  // return lives after them — bailing out first would change the hook count
  // between renders as soon as a channel is selected.
  const resolvedUrl = result?.stream_url?.trim() || null;
  const archiveResult = useAppStore((s) =>
    result
      ? selectedArchiveStream(
          result,
          getDispatcharrView(s.resultChunks, s.dispatcharrOrders),
          s.selectedChannelIndices,
        )
      : null,
  );
  const activeArchiveSession =
    archiveSession &&
    (archiveSession.baseResult.index === result?.index ||
      archiveSession.baseResult.index === archiveResult?.index)
      ? archiveSession
      : null;

  // Memoized so the prop identity is stable across renders — without this, any
  // useEffect downstream of `castRequest` would tear down and re-fire on every
  // parent re-render even when none of its inputs actually changed.
  const castRequest = useMemo(() => {
    if (!result) return null;
    if (!activeArchiveSession) return buildCastRequest(result);
    return buildCastRequest({
      ...activeArchiveSession.baseResult,
      url: activeArchiveSession.url,
      content_type: "movie",
      stream_url: null,
    });
  }, [activeArchiveSession, result]);

  const externalPlaybackResult = useMemo(() => {
    if (!activeArchiveSession) return result;
    return {
      ...activeArchiveSession.baseResult,
      url: activeArchiveSession.url,
      content_type: "movie" as const,
      stream_url: null,
    };
  }, [activeArchiveSession, result]);

  const handleCopyResolvedUrl = useCallback(async () => {
    if (!resolvedUrl) return;
    try {
      await navigator.clipboard.writeText(resolvedUrl);
      setResolvedUrlCopied(true);
    } catch {
      setResolvedUrlCopied(false);
    }
  }, [resolvedUrl]);

  useEffect(() => {
    if (!resolvedUrlCopied) return;
    const timer = window.setTimeout(() => setResolvedUrlCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [resolvedUrlCopied]);

  useEffect(() => {
    setResolvedUrlCopied(false);
  }, [result?.index, result?.stream_url, result?.url]);

  if (!result || !castRequest) {
    return (
      <div className="flex items-center justify-center h-full text-text-tertiary text-[12px]">
        {t("player.panel.selectChannel")}
      </div>
    );
  }

  const retryCount = result.retry_count ?? 0;
  const lastErrorReason = getChannelErrorReason(result);
  const thumbnailState = getThumbnailDisplayState({
    result,
    screenshotUrl,
    screenshotLoading,
    screenshotLoadError,
    screenshotsEnabled,
    scanState,
  });
  const scanActive = isScanActive(scanState);
  const playable = !isDispatcharrPlaceholder(result);
  const showResolvedUrl = !!resolvedUrl && resolvedUrl !== result.url;
  const mediaFrameClass =
    "relative w-full aspect-video overflow-hidden rounded-lg border border-border-app";
  const lightboxPlaceholderClass =
    "w-[400px] max-w-[88vw] aspect-video rounded-xl border border-white/15 bg-black/60 shadow-[0_35px_90px_rgba(0,0,0,0.55),0_5px_18px_rgba(0,0,0,0.28)]";

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden p-4 select-none">
      <div className="flex shrink-0 flex-col gap-3">
        <div className="flex items-center gap-2">
          <StatusBadge status={result.status} />
          <h3 dir="auto" className="text-[14px] font-semibold truncate">
            {result.name}
          </h3>
        </div>

        <div ref={sidebarMediaRef} className="w-full">
          {isPlaying &&
          !lightboxRendered &&
          videoElement &&
          onTogglePause &&
          onStopPlayer &&
          onSetVolume &&
          onToggleMute ? (
            <StreamPlayer
              containerRef={sidebarPlayerRef}
              playerState={playerState}
              errorMessage={playerErrorMessage ?? null}
              isPaused={isPaused ?? false}
              isRecovering={isRecovering ?? false}
              recoveryAttempt={recoveryAttempt ?? null}
              recoveryMessage={recoveryMessage ?? null}
              volume={volume ?? 0.75}
              muted={muted ?? false}
              onTogglePause={onTogglePause}
              onStop={onStopPlayer}
              onSetVolume={onSetVolume}
              onToggleMute={onToggleMute}
              onCastStart={onCastStart}
              onOpenExternal={() =>
                externalPlaybackResult && onOpenExternal?.(externalPlaybackResult)
              }
              onRetry={() => onRetryPlay?.(result)}
              onFullscreen={() => onLightboxChange(true)}
              onPip={onPip}
              castRequest={castRequest}
              compact
              chromecast={chromecast}
              archiveSession={activeArchiveSession}
              videoElement={videoElement}
              onSeekArchive={onSeekArchive}
              onGoLive={onGoLive}
            />
          ) : screenshotUrl ? (
            <button
              type="button"
              onClick={openLightbox}
              className={`${mediaFrameClass} bg-black cursor-zoom-in group`}
            >
              <img
                ref={isPlaying ? null : sidebarScreenshotRef}
                src={screenshotUrl}
                alt={result.name}
                className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.015]"
              />
              <div className="absolute inset-x-0 bottom-0 px-2 py-1 text-[11px] text-white/90 bg-black/45 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                {t("player.panel.clickToEnlarge")}
              </div>
            </button>
          ) : thumbnailState.showLoadingPlaceholder ? (
            <div className={`${mediaFrameClass} bg-panel-subtle isolate`}>
              <div className="absolute inset-0 rounded-[inherit] bg-gradient-to-br from-panel to-panel-subtle" />
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-text-secondary">
                <LoaderCircle className="h-5 w-5 animate-spin" />
                <span className="text-[11px] font-medium">
                  {thumbnailState.waitingForScanResult
                    ? t("player.panel.waitingForScanResult")
                    : t("player.panel.loadingThumbnail")}
                </span>
              </div>
            </div>
          ) : thumbnailState.showStoredScreenshotLoadError ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 text-center">
              <ImageOff className="h-9 w-9 text-red-300/90" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-red-200">
                {t("player.panel.thumbnailUnavailable")}
              </p>
              <p className="text-[11px] text-red-200/80">
                {t("player.panel.screenshotUnreadable")}
              </p>
            </div>
          ) : thumbnailState.showCaptureError ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 text-center">
              <ImageOff className="h-9 w-9 text-red-300/90" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-red-200">
                {t("player.panel.thumbnailUnavailable")}
              </p>
              <p className="text-[11px] text-red-200/80">
                {t("player.panel.captureFailed", {
                  reason: translateReason(thumbnailState.screenshotErrorReason ?? ""),
                })}
              </p>
            </div>
          ) : thumbnailState.showDrmPlaceholder ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-3 text-center">
              <CircleHelp className="h-8 w-8 text-cyan-300/90" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-cyan-200">
                {t("player.panel.drmProtected")}
              </p>
              <p className="text-[11px] text-cyan-200/80">
                {result.drm_system
                  ? t("player.panel.drmDetectedSystem", {
                      system: translateReason(result.drm_system),
                    })
                  : t("player.panel.drmEncryptedRequirements")}
              </p>
            </div>
          ) : thumbnailState.showNoThumbnailCaptured ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-border-subtle bg-panel-subtle px-3 text-center">
              <CircleHelp className="h-8 w-8 text-text-tertiary" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-text-secondary">
                {t("player.panel.noThumbnailCaptured")}
              </p>
              <p className="text-[11px] text-text-tertiary">{t("player.panel.noFrameSaved")}</p>
            </div>
          ) : thumbnailState.showUnscannedPlaceholder ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-border-subtle bg-panel-subtle px-3 text-center">
              <CircleHelp className="h-8 w-8 text-text-tertiary" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-text-secondary">
                {t("player.panel.unscanned")}
              </p>
              <p className="text-[11px] text-text-tertiary">
                {t("player.panel.startScanToCapture")}
              </p>
            </div>
          ) : thumbnailState.showScreenshotsDisabled ? (
            <div className="flex w-full aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-border-subtle bg-panel-subtle px-3 text-center">
              <CircleHelp className="h-8 w-8 text-text-tertiary" strokeWidth={1.75} />
              <p className="text-[12px] font-medium text-text-secondary">
                {t("player.panel.screenshotsDisabled")}
              </p>
              <p className="text-[11px] text-text-tertiary">
                {t("player.panel.enableScreenshots")}
              </p>
            </div>
          ) : null}
        </div>

        {(onPlayChannel || onScanChannel) && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {onPlayChannel &&
              playable &&
              (isPlaying ? (
                <button
                  type="button"
                  onClick={onStopPlayer}
                  className="flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[12px] font-medium rounded-md bg-red-600 hover:bg-red-500 text-white shadow-sm transition-colors"
                  title={t("player.panel.stopPlayback")}
                >
                  <Square className="w-3.5 h-3.5" />
                  {t("player.stop")}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onPlayChannel(result)}
                  className="flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[12px] font-medium rounded-md bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-colors"
                  title={t("player.panel.previewInApp")}
                >
                  <Play className="w-3.5 h-3.5" />
                  {t("player.play")}
                </button>
              ))}
            {onOpenExternal && playable && (
              <button
                type="button"
                onClick={() => externalPlaybackResult && onOpenExternal(externalPlaybackResult)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium rounded-md bg-btn hover:bg-btn-hover text-text-primary border border-border-app shadow-sm transition-colors"
                title={t("player.panel.openInExternalPlayer")}
              >
                <ExternalLink className="w-3.5 h-3.5 rtl:-scale-x-100" />
              </button>
            )}
            {onScanChannel && (
              <button
                type="button"
                disabled={scanActive}
                onClick={() => onScanChannel([result.index])}
                className="flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[12px] font-medium rounded-md bg-btn hover:bg-btn-hover text-text-primary border border-border-app shadow-sm transition-colors disabled:opacity-40 disabled:pointer-events-none"
                title={
                  scanActive
                    ? t("player.panel.scanInProgress")
                    : result.status === "pending" || result.status === "checking"
                      ? t("player.panel.scanChannel")
                      : t("player.panel.rescanChannel")
                }
              >
                <RotateCw className="w-3.5 h-3.5 rtl:-scale-x-100" />
                {result.status === "pending" || result.status === "checking"
                  ? t("player.panel.scan")
                  : t("player.panel.rescan")}
              </button>
            )}
          </div>
        )}

        {(() => {
          // Keep the row visible while a session is active so the user can
          // still hit Stop after we've torn down the local player. The
          // lightbox-open carve-out matters for casts started from the
          // lightbox: starting a cast unmounts the lightbox StreamPlayer
          // (onStopPlayer fires), and without this fallback the user would
          // have to manually close the lightbox to find a way to stop or
          // retarget the cast.
          const hasCastSession = isCastSessionActive(chromecast.session);
          // An active cast keeps its Stop control; only starting one needs a
          // playable row.
          if (!hasCastSession && (!playable || !isPlaying)) return null;
          if (lightboxOpen && !hasCastSession) return null;
          return (
            <CastMenu
              chromecast={chromecast}
              castRequest={castRequest}
              mode="inline"
              onCastStart={
                onCastStart ??
                (() => {
                  onStopPlayer?.();
                  return undefined;
                })
              }
            />
          );
        })()}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto [&>*]:shrink-0">
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <div>
            <span className="text-text-tertiary">{t("player.panel.status")}</span>
            <p className="font-medium text-[12px]">{statusLabel(result.status)}</p>
          </div>
          <div>
            <span className="text-text-tertiary">{t("player.panel.group")}</span>
            <p className="font-medium text-[12px]">
              <bdi>{result.group}</bdi>
            </p>
          </div>
          {(result.status === "alive" || result.resolution || result.codec) && (
            <>
              <div>
                <span className="text-text-tertiary">{t("player.panel.video")}</span>
                <p className="font-medium text-[12px]">{formatVideoInfo(result)}</p>
              </div>
              <div>
                <span className="text-text-tertiary">{t("player.panel.audio")}</span>
                <p className="font-medium text-[12px]">{formatAudioInfo(result)}</p>
              </div>
              {result.resolution && (
                <div>
                  <span className="text-text-tertiary">{t("player.panel.resolution")}</span>
                  <p className="font-medium text-[12px]">
                    {result.width}x{result.height}
                  </p>
                </div>
              )}
              {result.fps && (
                <div>
                  <span className="text-text-tertiary">{t("player.panel.frameRate")}</span>
                  <p className="font-medium text-[12px]">
                    {t("player.panel.fps", { fps: formatCount(result.fps) })}
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        <PlaybackDiagnostics channelIndex={result.index} />

        {onCaptureSample && (
          <SampleClipRow
            key={`sample-clip-${result.index}`}
            result={result}
            scanActive={scanActive}
            durationSecs={sampleClipDurationSecs}
            onCapture={onCaptureSample}
          />
        )}

        {onPlayArchive && (
          <ArchiveCard
            key={archiveResult?.index ?? result.index}
            result={archiveResult ?? result}
            archiveSession={activeArchiveSession}
            isCasting={isCastSessionActive(chromecast.session)}
            onPlayArchive={onPlayArchive}
          />
        )}

        {result.status === "drm" && (
          <div className="p-2 rounded bg-cyan-500/10 border border-cyan-500/20">
            <p className="text-[12px] font-medium text-cyan-300 light:text-cyan-800">
              {t("player.panel.drmDetection")}
            </p>
            <p className="text-[11px] text-cyan-200/90 light:text-cyan-700 mt-1">
              {t("player.panel.drmSystem", {
                system: result.drm_system
                  ? translateReason(result.drm_system)
                  : t("player.panel.encryptedStream"),
              })}
            </p>
          </div>
        )}

        {result.label_mismatches.length > 0 && (
          <div className="p-2 rounded bg-orange-500/10 border border-orange-500/20">
            <p className="text-[12px] font-medium text-orange-400 light:text-orange-700">
              {t("player.panel.labelMismatch")}
            </p>
            {result.label_mismatches.map((m, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: plain-text list; mismatch strings can repeat, so index is the only stable key.
              <p key={i} className="text-[11px] text-orange-300 light:text-orange-700">
                {translateReason(m)}
              </p>
            ))}
          </div>
        )}

        {result.low_framerate && (
          <div className="p-2 rounded bg-orange-500/10 border border-orange-500/20">
            <p className="text-[11px] text-orange-400 light:text-orange-700">
              {t("player.panel.lowFramerate", {
                fps: result.fps == null ? "" : formatCount(result.fps),
              })}
            </p>
          </div>
        )}

        {result.frozen_video && (
          <div className="p-2 rounded bg-sky-500/10 border border-sky-500/20">
            <p className="text-[11px] text-sky-300 light:text-sky-700">{t("table.frozenVideo")}</p>
          </div>
        )}

        {result.low_bitrate && (
          <div className="p-2 rounded bg-orange-500/10 border border-orange-500/20">
            <p className="text-[11px] text-orange-400 light:text-orange-700">
              {t("player.panel.lowBitrate", {
                bitrate: result.video_bitrate ? formatVideoBitrate(result.video_bitrate) : "",
              })}
            </p>
          </div>
        )}

        {(retryCount > 0 || lastErrorReason) && (
          <div className="p-2 rounded bg-panel-subtle border border-border-subtle">
            <p className="text-[12px] font-medium text-text-primary">
              {t("player.panel.diagnostics")}
            </p>
            {retryCount > 0 && (
              <p className="text-[11px] text-text-secondary mt-1">
                {t("player.panel.retriesUsed", { count: formatCount(retryCount) })}
              </p>
            )}
            {lastErrorReason && (
              <p className="text-[11px] text-text-secondary mt-1 break-words">
                {t("player.panel.lastError", { reason: translateReason(lastErrorReason) })}
              </p>
            )}
          </div>
        )}

        {showResolvedUrl && (
          <div className="p-2 rounded bg-panel-subtle border border-border-subtle">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] font-medium text-text-primary">
                {t("player.panel.resolvedUrl")}
              </p>
              <button
                type="button"
                onClick={handleCopyResolvedUrl}
                className="macos-btn px-2 py-1 text-[11px] bg-btn hover:bg-btn-hover rounded-md"
              >
                {resolvedUrlCopied ? t("common.copied") : t("common.copy")}
              </button>
            </div>
            <p dir="ltr" className="text-[11px] text-text-secondary mt-1 break-all">
              {resolvedUrl}
            </p>
          </div>
        )}
      </div>

      {lightboxRendered &&
        createPortal(
          <div
            className={`fixed inset-0 z-[80] flex items-center justify-center transition-colors duration-200 ${
              theaterMode ? "p-0" : "px-6 py-10"
            } ${lightboxVisible ? (theaterMode ? "bg-black" : "bg-black/70") : "bg-black/0"}`}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                closeLightbox();
              }
            }}
          >
            <button
              type="button"
              onClick={closeLightbox}
              className={`absolute top-5 end-5 p-2 rounded-full bg-black/35 text-white hover:bg-black/55 transition-all duration-200 ${
                theaterMode ? "hidden" : lightboxVisible ? "opacity-100" : "opacity-0"
              }`}
              aria-label={t("player.panel.closeImagePreview")}
            >
              <X className="w-5 h-5" />
            </button>
            <div
              className={`flex flex-col items-center ${
                theaterMode ? "w-full h-full gap-0" : "max-h-full max-w-full gap-3"
              }`}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {!theaterMode && (
                <h2
                  dir="auto"
                  className={`text-white text-[15px] font-semibold truncate max-w-[88vw] text-center drop-shadow-lg transition-opacity duration-200 ${
                    lightboxVisible ? "opacity-100" : "opacity-0"
                  }`}
                >
                  {result.name}
                </h2>
              )}
              {isPlaying &&
              videoElement &&
              onTogglePause &&
              onStopPlayer &&
              onSetVolume &&
              onToggleMute ? (
                <div
                  className={`relative ${theaterMode ? "w-full h-full" : "mb-14 mt-2"}`}
                  style={theaterMode ? undefined : { width: "min(calc(84vh * 16 / 9), 88vw)" }}
                  onMouseEnter={() => setTheaterHover(true)}
                  onMouseLeave={() => setTheaterHover(false)}
                >
                  <div
                    ref={lightboxMediaRef}
                    className={
                      theaterMode
                        ? "w-full h-full [&>div]:rounded-none [&>div]:border-0 [&>div]:shadow-none [&>div]:aspect-auto [&>div]:h-full"
                        : "w-full [&>div]:rounded-xl [&>div]:border-white/15 [&>div]:shadow-[0_35px_90px_rgba(0,0,0,0.55),0_5px_18px_rgba(0,0,0,0.28)]"
                    }
                  >
                    <StreamPlayer
                      containerRef={lightboxPlayerRef}
                      playerState={playerState}
                      errorMessage={playerErrorMessage ?? null}
                      isPaused={isPaused ?? false}
                      isRecovering={isRecovering ?? false}
                      recoveryAttempt={recoveryAttempt ?? null}
                      recoveryMessage={recoveryMessage ?? null}
                      volume={volume ?? 0.75}
                      muted={muted ?? false}
                      onTogglePause={onTogglePause}
                      onStop={onStopPlayer}
                      onSetVolume={onSetVolume}
                      onToggleMute={onToggleMute}
                      onCastStart={onCastStart}
                      onOpenExternal={() =>
                        externalPlaybackResult && onOpenExternal?.(externalPlaybackResult)
                      }
                      onRetry={() => onRetryPlay?.(result)}
                      onPip={
                        onPip
                          ? () => {
                              // Finish moving the video before starting native PiP,
                              // while this click still supplies user activation.
                              flushSync(() => closeLightboxImmediate());
                              onPip();
                            }
                          : undefined
                      }
                      castRequest={castRequest}
                      chromecast={chromecast}
                      archiveSession={activeArchiveSession}
                      videoElement={videoElement}
                      onSeekArchive={onSeekArchive}
                      onGoLive={onGoLive}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setTheaterMode((on) => !on)}
                    className={`absolute top-3 end-3 p-2.5 rounded-xl bg-black/50 text-white hover:bg-black/70 transition-all duration-200 ${
                      lightboxVisible && theaterHover ? "opacity-100" : "opacity-0"
                    }`}
                    title={theaterMode ? t("player.exitFullscreen") : t("player.fullscreen")}
                  >
                    {theaterMode ? (
                      <Shrink className="w-6 h-6" />
                    ) : (
                      <Fullscreen className="w-6 h-6" />
                    )}
                  </button>
                  {!theaterMode && (
                    <button
                      type="button"
                      onClick={onStopPlayer}
                      className={`absolute -bottom-14 left-1/2 -translate-x-1/2 flex items-center gap-2 px-6 py-3 text-[15px] font-medium rounded-xl bg-red-600 hover:bg-red-500 text-white shadow-lg transition-all duration-200 ${
                        lightboxVisible ? "opacity-100" : "opacity-0"
                      }`}
                    >
                      <Square className="w-4 h-4" />
                      {t("player.stop")}
                    </button>
                  )}
                </div>
              ) : screenshotUrl ? (
                <div ref={lightboxMediaRef}>
                  <img
                    src={screenshotUrl}
                    alt={result.name}
                    className="block max-h-[84vh] max-w-[88vw] rounded-xl border border-white/15 shadow-[0_35px_90px_rgba(0,0,0,0.55),0_5px_18px_rgba(0,0,0,0.28)]"
                  />
                </div>
              ) : result.screenshot_path ? (
                <div ref={lightboxMediaRef} className={lightboxPlaceholderClass} />
              ) : (
                <div
                  ref={lightboxMediaRef}
                  className={`flex flex-col items-center justify-center gap-2 ${lightboxPlaceholderClass}`}
                >
                  {result.status === "checking" ? (
                    <LoaderCircle
                      className="w-24 h-24 text-white/40 animate-spin"
                      strokeWidth={1.5}
                    />
                  ) : result.status === "pending" ? (
                    <>
                      <CircleHelp className="w-24 h-24 text-white/40" strokeWidth={1.5} />
                      <span className="text-white/50 text-[14px] font-medium">
                        {t("player.panel.unscanned")}
                      </span>
                    </>
                  ) : result.status === "alive" ? (
                    <>
                      <CircleHelp className="w-24 h-24 text-white/40" strokeWidth={1.5} />
                      <span className="text-white/50 text-[14px] font-medium">
                        {screenshotsEnabled
                          ? t("player.panel.noThumbnailCaptured")
                          : t("player.panel.screenshotsDisabled")}
                      </span>
                    </>
                  ) : (
                    <X className="w-24 h-24 text-red-500/80" strokeWidth={2.5} />
                  )}
                </div>
              )}
              {!theaterMode && !isPlaying && (onPlayChannel || onScanChannel) && (
                <div
                  className={`flex items-center gap-2 mt-1 transition-opacity duration-200 ${
                    lightboxVisible ? "opacity-100" : "opacity-0"
                  }`}
                >
                  {onPlayChannel && (
                    <button
                      type="button"
                      onClick={() => onPlayChannel(result)}
                      className="flex items-center gap-2 px-4 py-2 text-[13px] font-medium rounded-lg bg-white/10 hover:bg-white/20 text-white backdrop-blur-sm transition-colors"
                    >
                      <Play className="w-4 h-4" />
                      {t("player.play")}
                    </button>
                  )}
                  {onScanChannel && (
                    <button
                      type="button"
                      disabled={scanActive}
                      onClick={() => onScanChannel([result.index])}
                      className="flex items-center gap-2 px-4 py-2 text-[13px] font-medium rounded-lg bg-white/10 hover:bg-white/20 text-white backdrop-blur-sm transition-colors disabled:opacity-40 disabled:pointer-events-none"
                    >
                      <RotateCw className="w-4 h-4 rtl:-scale-x-100" />
                      {result.status === "pending" || result.status === "checking"
                        ? t("player.panel.scan")
                        : t("player.panel.rescan")}
                    </button>
                  )}
                </div>
              )}
              <div
                className={`flex items-center justify-center gap-2 mt-2 min-h-[24px] transition-opacity duration-200 ${
                  theaterMode ? "hidden" : lightboxVisible ? "opacity-100" : "opacity-0"
                }`}
              >
                {result.status === "alive" && (
                  <>
                    {result.resolution && result.resolution !== "Unknown" && (
                      <span
                        dir="ltr"
                        className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm"
                      >
                        {result.width}x{result.height}
                      </span>
                    )}
                    {result.fps && (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm">
                        {t("player.panel.fps", { fps: formatCount(result.fps) })}
                      </span>
                    )}
                    {result.video_bitrate &&
                      result.video_bitrate !== "Unknown" &&
                      result.video_bitrate !== "N/A" && (
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm">
                          {formatVideoBitrate(result.video_bitrate)}
                        </span>
                      )}
                    {result.hdr_format && (
                      <span
                        dir="ltr"
                        className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm"
                      >
                        {result.hdr_format}
                      </span>
                    )}
                    {result.audio_bitrate && (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm">
                        {t("player.panel.audioBitrate", { bitrate: result.audio_bitrate })}
                      </span>
                    )}
                    {result.audio_channel_layout && (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] text-white/80 bg-white/10 backdrop-blur-sm">
                        {t("player.panel.audioLayout", { layout: result.audio_channel_layout })}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
