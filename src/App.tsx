import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, ProgressBarStatus } from "@tauri-apps/api/window";
import {
  lazy,
  Profiler,
  type ProfilerOnRenderCallback,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { setLiquidGlassEffect } from "tauri-plugin-liquid-glass-api";
import { AppBanners, CastSessionBanner } from "./components/AppBanners";
import { channelTableLazy, dispatcharrTableLazy } from "./components/channelTableLoader";
import { LazyFeature } from "./components/FeatureErrorBoundary";
import { FilterBar } from "./components/FilterBar";
import { ProgressBar } from "./components/ProgressBar";
import { StartScreen } from "./components/StartScreen";
import { preloadStatsPanel, StatsPanel } from "./components/StatsPanel";
import { preloadToolbar, Toolbar } from "./components/Toolbar";
import type { UseChromecastResult } from "./hooks/useChromecast";
import { useDispatcharrStatsPush } from "./hooks/useDispatcharrStatsPush";
import { useLazyPlayback } from "./hooks/useLazyPlayback";
import { useMenuEventBridge } from "./hooks/useMenuEventBridge";
import { usePlaybackAutoStop } from "./hooks/usePlaybackAutoStop";
import { usePlaybackScreenshot } from "./hooks/usePlaybackScreenshot";
import { usePlaylistSources } from "./hooks/usePlaylistSources";
import { useScan } from "./hooks/useScan";
import { firstResultInChunks } from "./hooks/useScan.helpers";
import { useSettings } from "./hooks/useSettings";
import { useUpdateCheck } from "./hooks/useUpdateCheck";
import { getLanguageSuggestion, getLocale, localeDirection, t } from "./i18n";
import { resolveArchivePlayback } from "./lib/archive";
import { registerArchiveTimezoneResolver } from "./lib/archiveTimezone";
import { buildCastRequest, isCastSessionActive } from "./lib/cast";
import {
  type DispatcharrModule,
  finalizeScanLaunch,
  getLoadedDispatcharrModule,
  hasDispatcharrSource,
  hasDispatcharrWriteInFlight,
  isDispatcharrPlaceholderFast,
  resolveDispatcharrLinkedForScan,
} from "./lib/dispatcharrMeta";
import {
  blockPlaybackDuringArchiveVerification,
  hasPendingExternalLaunch,
  isArchiveVerificationBlockingPlayback,
  openExternalWithGuards,
} from "./lib/externalPlayback";
import { formatNumber } from "./lib/format";
import { createRetryableLazy } from "./lib/lazyWithRetry";
import {
  captureSampleClip,
  checkFfmpegAvailable,
  clearScanHistory,
  getScanHistory,
  getTitleBarVisibility,
  quickCheckChannel,
  testXtreamServers,
} from "./lib/tauri";
import type {
  AppSettings,
  ChannelResult,
  ChromecastDevice,
  SampleClip,
  ScanConfig,
} from "./lib/types";
import { selectResultByIndex, useAppStore } from "./store";
import type { OpenSourceDialogState } from "./store/types";

const archiveVerifyBarLazy = createRetryableLazy(() =>
  import("./components/ArchiveVerifyBar").then((m) => ({ default: m.ArchiveVerifyBar })),
);
const guideViewLazy = createRetryableLazy(() =>
  import("./components/GuideView").then((m) => ({ default: m.GuideView })),
);
const playlistReportPanelLazy = createRetryableLazy(() =>
  import("./components/PlaylistReportPanel").then((m) => ({ default: m.PlaylistReportPanel })),
);
const dispatcharrFindPanelLazy = createRetryableLazy(() =>
  import("./components/DispatcharrFindPanel").then((m) => ({ default: m.DispatcharrFindPanel })),
);
const selectedChannelSidebarLazy = createRetryableLazy(
  () => import("./components/SelectedChannelSidebar"),
);
const playbackRuntimeLazy = createRetryableLazy(() => import("./components/PlaybackRuntime"));
const EMPTY_COMPONENT_PROPS: Record<string, never> = {};
const KeyboardShortcutsDialog = lazy(() => import("./components/KeyboardShortcutsDialog"));
const LanguagePromptDialog = lazy(() => import("./components/LanguagePromptDialog"));
const HistoryPanel = lazy(() => import("./components/HistoryPanel"));
const OpenSourceDialog = lazy(() => import("./components/OpenSourceDialog"));
const ServerTestModal = lazy(() => import("./components/ServerTestModal"));
const SavedPlaylistsDialog = lazy(() => import("./components/SavedPlaylistsDialog"));
const SavedPlaylistEditorDialog = lazy(() => import("./components/SavedPlaylistEditorDialog"));

import { AlertTriangle } from "lucide-react";
import { cancelArchiveVerificationBridge } from "./lib/archiveVerifyCancelBridge";
import { mergeSuccessfulPlaybackResult, toPendingChannelResult } from "./lib/channelResults";
import { errorToString } from "./lib/errors";
import { HapticFeedbackPattern, PerformanceTime, triggerHaptic } from "./lib/haptics";
import { logger } from "./lib/logger";
import { recordUiPerf, startLongTaskObserver, uiPerfEnabled } from "./lib/perf";
import { detectPlatform } from "./lib/platform";
import { type ArchivePlayOptions, isSingleConnectionPlaylist } from "./lib/playbackMeta";
import { shouldAutoRevealReportPanel } from "./lib/playlistReportVisibility";
import { withSampleClip } from "./lib/sampleClip";
import { isScanActive } from "./lib/scanState";
import { isInputLikeTarget, isPrimaryModifierPressed } from "./lib/shortcuts";
import { normalizeSourceFilter, validateSourceFilterPattern } from "./lib/sourceFilter";
import { captureTableSelection } from "./lib/tableSelection";

async function loadWebviewWindow() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return WebviewWindow;
}

async function runVerifyAllArchives(
  expectedGeneration: number,
  expectedScanToken: number,
): Promise<{ ok: true } | { ok: false; kind: "load" | "blocked"; error: unknown }> {
  let verifier: typeof import("./lib/archiveVerifyRun");
  try {
    verifier = await import("./lib/archiveVerifyRun");
  } catch (error) {
    logger.warn("[App] Failed to load archive verification module:", error);
    return { ok: false, kind: "load", error };
  }
  try {
    const { archiveVerifyBlockedReason, verifyAllArchives } = verifier;
    const state = getStore();
    if (
      state.archiveProbeGeneration !== expectedGeneration ||
      state.scanRunToken !== expectedScanToken ||
      isScanActive(state.scanState)
    ) {
      return { ok: true };
    }
    const outcome = await verifyAllArchives(undefined, expectedGeneration, expectedScanToken);
    const message = archiveVerifyBlockedReason(outcome);
    if (message) return { ok: false, kind: "blocked", error: message };
    return { ok: true };
  } catch (error) {
    logger.warn("[App] Archive verification failed:", error);
    return { ok: false, kind: "blocked", error };
  }
}

async function runCancelArchiveProbes(): Promise<void> {
  const { cancelArchiveProbes } = await import("./lib/archiveProbe");
  await cancelArchiveProbes();
}

async function registerNotificationAction(
  handler: () => void,
): Promise<{ unregister: () => Promise<void> }> {
  const { onAction } = await import("@tauri-apps/plugin-notification");
  return onAction(handler);
}

function sourceIdentityOf(
  playlist: { source_identity?: string | null; file_path: string } | null,
): string | null {
  return playlist ? (playlist.source_identity ?? playlist.file_path) : null;
}

async function restoreAndFocusWindow(window: {
  unminimize: () => Promise<void>;
  show: () => Promise<void>;
  setFocus: () => Promise<void>;
}): Promise<void> {
  await window.unminimize().catch(() => {});
  await window.show().catch(() => {});
  await window.setFocus();
}

async function openSecondaryWindow(kind: "settings" | "log", platform: string): Promise<void> {
  const title = kind === "settings" ? t("app.windows.settings") : t("app.windows.log");
  try {
    const WebviewWindow = await loadWebviewWindow();
    const existing = await WebviewWindow.getByLabel(kind);
    if (existing) {
      await restoreAndFocusWindow(existing);
      return;
    }
    const devUrl = "http://localhost:1420";
    const baseUrl = import.meta.env.DEV ? devUrl : window.location.origin;
    const geometry =
      kind === "settings"
        ? {
            width: 620,
            height: 680,
            minWidth: 520,
            minHeight: 400,
            minimizable: false,
            maximizable: false,
          }
        : {
            width: 900,
            height: 600,
            minWidth: 500,
            minHeight: 300,
            minimizable: true,
            maximizable: true,
          };
    new WebviewWindow(kind, {
      url: `${baseUrl}?window=${kind}`,
      ...(platform === "windows" ? { dataDirectory: `${kind}-webview` } : {}),
      ...(platform === "linux" ? { decorations: await getTitleBarVisibility() } : {}),
      title,
      ...geometry,
      resizable: true,
      center: true,
      hiddenTitle: true,
      titleBarStyle: "overlay",
    });
  } catch (error) {
    logger.warn(`[App] Failed to open ${kind} window:`, error);
    getStore().setMenuInfo(`${title}: ${errorToString(error)}`, "warn");
  }
}

function isPlaylistLikePath(path: string): boolean {
  const normalized = path.toLowerCase();
  return normalized.endsWith(".m3u") || normalized.endsWith(".m3u8");
}

const OS_PROGRESS_UPDATE_INTERVAL_MS = 2000;
const TABLE_PROFILER_ROW_LIMIT = 50_000;

// Non-reactive store access for writes inside callbacks/effects.
const getStore = () => useAppStore.getState();
// Xtream panels interpret timeshift starts in their own timezone.
registerArchiveTimezoneResolver(() => getStore().playlist?.xtream_account_info?.timezone ?? null);

function formatScanNotificationBody(stats: {
  alive: number;
  drm: number;
  dead: number;
  geoblocked: number;
  playlist_score?: { overall: number } | null;
}): string {
  const parts = [
    t("app.scanNotification.alive", { count: stats.alive }),
    ...(stats.drm > 0 ? [t("app.scanNotification.drm", { count: stats.drm })] : []),
    t("app.scanNotification.dead", { count: stats.dead }),
    t("app.scanNotification.geoblocked", { count: stats.geoblocked }),
  ];
  if (stats.playlist_score) {
    const score = formatNumber(stats.playlist_score.overall, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    parts.push(t("app.scanNotification.score", { score }));
  }
  return parts.join(" | ");
}

async function sendScanCompleteNotification(
  requiresPermission: boolean,
  title: string,
  body: string,
): Promise<void> {
  try {
    const notifications = await import("@tauri-apps/plugin-notification");
    if (requiresPermission) {
      try {
        const granted = await notifications.isPermissionGranted();
        if (!granted) {
          const permission = await notifications.requestPermission();
          if (permission !== "granted") return;
        }
      } catch {
        return;
      }
    }

    notifications.sendNotification({
      title,
      body,
      autoCancel: true,
    });
  } catch (error) {
    logger.warn("Failed to send scan notification", error);
  }
}

function ScanPauseBanners() {
  const scanState = useAppStore((s) => s.scanState);
  const screenshotsPaused = useAppStore((s) => s.screenshotsPaused);
  const networkPaused = useAppStore((s) => s.networkPaused);
  const busyAccounts = useAppStore((s) => s.busyAccounts);

  return (
    <>
      {screenshotsPaused && isScanActive(scanState) && (
        <div className="flex items-center gap-2 px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 text-amber-400 text-[13px]">
          <span className="flex-1">{t("banners.capturePaused")}</span>
        </div>
      )}

      {networkPaused && isScanActive(scanState) && (
        <div className="flex items-center gap-2 px-4 py-2 bg-orange-500/10 border-b border-orange-500/20 text-orange-400 text-[13px]">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="flex-1">{t("banners.networkPaused")}</span>
        </div>
      )}

      {busyAccounts.length > 0 && isScanActive(scanState) && (
        <div className="flex items-center gap-2 px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 text-amber-400 text-[13px]">
          <span className="flex-1">
            {t("banners.busyAccounts", { accounts: busyAccounts.join(", ") })}
          </span>
        </div>
      )}
    </>
  );
}

function purgeLegacyCatchupVerdicts(): void {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith("catchup-verdicts:")) localStorage.removeItem(key);
    }
  } catch {
    // Storage can be unavailable; old entries are never read again.
  }
}

async function runSampleCaptureScoped(
  result: ChannelResult,
  sourceKey: string,
): Promise<SampleClip> {
  getStore().setSampleCaptureActive(true);
  try {
    return await captureSampleClip(result, sourceKey);
  } finally {
    getStore().setSampleCaptureActive(false);
  }
}

function ScanRuntimeEffects({ refreshHistory }: { refreshHistory: () => Promise<void> }) {
  const playlist = useAppStore((s) => s.playlist);
  const progress = useAppStore((s) => s.progress);
  const summary = useAppStore((s) => s.summary);
  const scanState = useAppStore((s) => s.scanState);
  const isMac = useAppStore((s) => s.isMac);
  const networkPaused = useAppStore((s) => s.networkPaused);
  const scanNotifications = useAppStore((s) => s.settings.scan_notifications);
  const reportAutoReveal = useAppStore((s) => s.settings.report_auto_reveal);
  const showReportPanel = useAppStore((s) => s.showReportPanel);
  const previousScanStateRef = useRef(scanState);
  const reportAutoRevealPreviousScanStateRef = useRef(scanState);
  const osProgressTimerRef = useRef<number | null>(null);
  const lastOsProgressUpdateMsRef = useRef(0);

  useEffect(() => {
    getStore().resetReportAutoReveal();
  }, [playlist]);

  useEffect(() => {
    const previous = reportAutoRevealPreviousScanStateRef.current;
    const scanJustStarted = scanState === "scanning" && !isScanActive(previous);

    if (scanJustStarted) {
      getStore().prepareReportAutoRevealForScanStart();
    }

    reportAutoRevealPreviousScanStateRef.current = scanState;
  }, [scanState, showReportPanel]);

  useEffect(() => {
    if (!playlist || showReportPanel) {
      return;
    }
    if (!reportAutoReveal) {
      return;
    }
    const { reportAutoRevealBlocked, reportAutoRevealDone } = getStore();
    if (reportAutoRevealBlocked || reportAutoRevealDone) {
      return;
    }

    const active = scanState === "scanning" || scanState === "paused" || scanState === "complete";
    if (!active) {
      return;
    }
    if (!shouldAutoRevealReportPanel(progress, playlist.total_channels)) {
      return;
    }

    getStore().autoRevealReportPanel();
  }, [playlist, progress, reportAutoReveal, scanState, showReportPanel]);

  useEffect(() => {
    const previousScanState = previousScanStateRef.current;
    previousScanStateRef.current = scanState;
    const justFinished = isScanActive(previousScanState);

    if (scanState === "complete" && playlist) {
      void refreshHistory();
    }

    if (!justFinished) return;

    if (scanState === "complete") {
      void triggerHaptic(HapticFeedbackPattern.Generic, PerformanceTime.DrawCompleted);
    }

    if (!scanNotifications || !summary) return;
    if (scanState !== "complete" && scanState !== "cancelled") return;

    const title =
      scanState === "complete"
        ? t("app.scanNotification.complete")
        : t("app.scanNotification.cancelled");
    const playlistPrefix = playlist ? `${playlist.file_name} | ` : "";
    const body = `${playlistPrefix}${formatScanNotificationBody(summary)}`;

    void sendScanCompleteNotification(isMac, title, body);
  }, [scanNotifications, scanState, summary, playlist, refreshHistory, isMac]);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    const clearScheduledUpdate = () => {
      if (osProgressTimerRef.current !== null) {
        window.clearTimeout(osProgressTimerRef.current);
        osProgressTimerRef.current = null;
      }
    };

    const applyNativeProgressIndicators = () => {
      const progressPercent =
        progress && progress.total > 0
          ? Math.min(100, Math.max(0, (progress.completed / progress.total) * 100))
          : 0;
      const status = networkPaused
        ? ProgressBarStatus.Error
        : scanState === "paused"
          ? ProgressBarStatus.Paused
          : progress
            ? ProgressBarStatus.Normal
            : ProgressBarStatus.Indeterminate;

      void appWindow
        .setProgressBar({
          status,
          progress: progressPercent,
        })
        .catch(() => {});

      if (isMac) {
        const badgeLabel = progress ? `${progress.alive + progress.drm}/${progress.dead}` : "...";
        void appWindow.setBadgeLabel(badgeLabel).catch(() => {});
      }
    };

    const clearNativeProgressIndicators = () => {
      clearScheduledUpdate();
      lastOsProgressUpdateMsRef.current = 0;

      void appWindow
        .setProgressBar({
          status: ProgressBarStatus.None,
        })
        .catch(() => {});

      if (isMac) {
        void appWindow.setBadgeLabel(undefined).catch(() => {});
      }
    };

    if (isScanActive(scanState)) {
      const now = Date.now();
      const elapsed = now - lastOsProgressUpdateMsRef.current;
      const shouldUpdateNow =
        lastOsProgressUpdateMsRef.current === 0 || elapsed >= OS_PROGRESS_UPDATE_INTERVAL_MS;

      clearScheduledUpdate();
      if (shouldUpdateNow) {
        lastOsProgressUpdateMsRef.current = now;
        applyNativeProgressIndicators();
      } else {
        osProgressTimerRef.current = window.setTimeout(() => {
          lastOsProgressUpdateMsRef.current = Date.now();
          osProgressTimerRef.current = null;
          applyNativeProgressIndicators();
        }, OS_PROGRESS_UPDATE_INTERVAL_MS - elapsed);
      }

      return clearScheduledUpdate;
    }

    clearNativeProgressIndicators();
    return clearScheduledUpdate;
  }, [scanState, progress, isMac, networkPaused]);

  return null;
}

/** Resolve concurrency for a scan.
 *  0 = auto: 10 for multi-server, xtream max for xtream, 1 for single-server.
 *  1-20 = explicit user choice (but still capped at xtream max if applicable). */
function resolveSmartConcurrency(
  settingsConcurrency: number,
  singleProvider: boolean,
  xtreamMaxConnections: number | null,
): number {
  const auto = settingsConcurrency === 0;
  const clampedSettings = Math.max(1, Math.min(20, Math.round(settingsConcurrency)));

  if (
    xtreamMaxConnections != null &&
    Number.isFinite(xtreamMaxConnections) &&
    xtreamMaxConnections > 0
  ) {
    const xtreamMax = Math.max(1, Math.min(20, Math.round(xtreamMaxConnections)));
    if (auto) return xtreamMax;
    return Math.min(clampedSettings, xtreamMax);
  }

  if (auto) {
    return singleProvider ? 1 : 10;
  }

  return clampedSettings;
}

export default function App() {
  // Individual selectors — only re-render when the specific value changes
  const playlist = useAppStore((s) => s.playlist);
  const playlistLoading = useAppStore((s) => s.playlistLoading);
  const playlistLoadProgress = useAppStore((s) => s.playlistLoadProgress);
  const recentPlaylists = useAppStore((s) => s.recentPlaylists);
  const savedPlaylists = useAppStore((s) => s.savedPlaylists);
  const platform = useAppStore((s) => s.platform);
  const isMac = useAppStore((s) => s.isMac);
  const sidebarHidden = useAppStore((s) => s.sidebarHidden);
  const viewMode = useAppStore((s) => s.viewMode);
  const verifyCatchupAfterScan = useAppStore((s) => s.verifyCatchupAfterScan);
  const scanState = useAppStore((s) => s.scanState);
  const archiveProbeGeneration = useAppStore((s) => s.archiveProbeGeneration);
  const scanRunToken = useAppStore((s) => s.scanRunToken);
  const playIntentActive = useAppStore((s) => s.playIntentActive);
  const castActive = useAppStore((s) => s.castActive);
  const sampleCaptureActive = useAppStore((state) => state.sampleCaptureActive);
  const externalLaunchPendingCount = useAppStore((s) => s.externalLaunchPendingCount);
  const rowArchiveProbeActive = useAppStore((s) => s.runningArchiveProbeCount > 0);
  const guideArchiveTestRunning = useAppStore((s) => s.archiveGuideTestRunning);
  const verifyCatchupScanStartedRef = useRef(false);
  const postScanVerifyRequestRef = useRef<{ generation: number; scanToken: number } | null>(null);
  const [postScanVerifyFailure, setPostScanVerifyFailure] = useState<{
    kind: "load" | "blocked";
    expectedGeneration: number;
    expectedScanToken: number;
    attempts: number;
    message: string;
  } | null>(null);
  useDispatcharrStatsPush();

  useEffect(() => {
    setPostScanVerifyFailure((prev) =>
      prev &&
      prev.expectedGeneration === archiveProbeGeneration &&
      prev.expectedScanToken === scanRunToken &&
      !isScanActive(scanState)
        ? prev
        : null,
    );
  }, [archiveProbeGeneration, scanRunToken, scanState]);

  const startPostScanVerification = useCallback(
    (expectedGeneration: number, expectedScanToken: number, attempts = 0) => {
      const pending = postScanVerifyRequestRef.current;
      if (pending?.generation === expectedGeneration && pending.scanToken === expectedScanToken)
        return;
      const request = { generation: expectedGeneration, scanToken: expectedScanToken };
      postScanVerifyRequestRef.current = request;
      setPostScanVerifyFailure(null);
      void runVerifyAllArchives(expectedGeneration, expectedScanToken)
        .then((outcome) => {
          if (!outcome.ok) {
            const latest = getStore();
            if (
              latest.archiveProbeGeneration === expectedGeneration &&
              latest.scanRunToken === expectedScanToken &&
              !isScanActive(latest.scanState)
            ) {
              setPostScanVerifyFailure({
                kind: outcome.kind,
                expectedGeneration,
                expectedScanToken,
                attempts,
                message: errorToString(outcome.error),
              });
            }
          }
        })
        .finally(() => {
          if (postScanVerifyRequestRef.current === request) postScanVerifyRequestRef.current = null;
        });
    },
    [],
  );

  const handleVerifyAllCompleted = useCallback((generation: number, scanToken: number) => {
    setPostScanVerifyFailure((failure) =>
      failure?.expectedGeneration === generation && failure.expectedScanToken === scanToken
        ? null
        : failure,
    );
  }, []);

  // Opt-in "Scan + Verify Catch-up": run the verification pass once the scan
  // finishes; a cancelled or reset scan drops the request. Also re-check when
  // sample capture, a pending external-player launch, or a row or Guide
  // catch-up test releases the provider. The verifier keeps the request when it is busy.
  useEffect(() => {
    if (!verifyCatchupAfterScan) {
      verifyCatchupScanStartedRef.current = false;
      return;
    }
    if (!verifyCatchupScanStartedRef.current) return;
    if (scanState === "complete") {
      if (rowArchiveProbeActive || guideArchiveTestRunning) return;
      if (
        (playIntentActive || castActive || sampleCaptureActive || externalLaunchPendingCount > 0) &&
        isSingleConnectionPlaylist(playlist)
      ) {
        return;
      }
      const current = getStore();
      startPostScanVerification(current.archiveProbeGeneration, current.scanRunToken, 0);
    } else if (scanState === "idle" || scanState === "cancelled") {
      getStore().setVerifyCatchupAfterScan(false);
    }
  }, [
    verifyCatchupAfterScan,
    scanState,
    playIntentActive,
    castActive,
    sampleCaptureActive,
    externalLaunchPendingCount,
    rowArchiveProbeActive,
    guideArchiveTestRunning,
    playlist,
    startPostScanVerification,
  ]);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const showReportPanel = useAppStore((s) => s.showReportPanel);
  const dispatcharrFind = useAppStore((s) => s.dispatcharrFind);
  const reportSidebarWidth = useAppStore((s) => s.reportSidebarWidth);
  const showKeyboardShortcuts = useAppStore((s) => s.showKeyboardShortcuts);
  const languageSetting = useAppStore((s) => s.settings.language);
  const settingsHydrated = useAppStore((s) => s.settingsHydrated);
  const languageSuggestion = getLanguageSuggestion();
  const isDragOver = useAppStore((s) => s.isDragOver);
  const ffmpegWarning = useAppStore((s) => s.ffmpegWarning);
  const openSourceDialogState = useAppStore((s) => s.openSourceDialogState);
  const pendingPlaybackChannel = useAppStore((s) => s.pendingPlaybackChannel);
  const [pendingPlaybackReason, setPendingPlaybackReason] = useState<
    "scan" | "archive_probe" | "sample_capture" | null
  >(null);
  const archiveProbeActive = useAppStore((state) => state.runningArchiveProbeCount > 0);
  const archiveVerifyRunActive = useAppStore((state) => state.archiveVerifyRun !== null);
  const selectedChannelIndex = useAppStore((s) => s.selectedChannel?.index ?? null);
  const showHistory = useAppStore((s) => s.showHistory);
  const modKey = isMac ? "Cmd" : "Ctrl";

  const appShellRef = useRef<HTMLDivElement>(null);
  const sidebarDragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
  } | null>(null);
  const reportSidebarDragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
  } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingSearchFocusRef = useRef<number | null>(null);
  const pendingArchivePlaybackRef = useRef<ArchivePlayOptions | null>(null);
  const playlistSourceIdentity = playlist ? (playlist.source_identity ?? playlist.file_path) : null;

  const handlePlaybackFailedRef = useRef<((result: ChannelResult) => void) | undefined>(undefined);
  const handlePlaybackRuntimeFailed = useCallback(
    (result: ChannelResult, affectsChannelHealth: boolean) => {
      getStore().setPlayIntentActive(false);
      if (affectsChannelHealth) {
        handlePlaybackFailedRef.current?.(result);
      }
    },
    [],
  );
  const handlePlaybackRuntimeFinished = useCallback(() => {
    getStore().setPlayIntentActive(false);
  }, []);
  const handleCastStopFailed = useCallback((error: unknown) => {
    getStore().setPlayIntentActive(false);
    getStore().setPlaybackError(errorToString(error));
  }, []);
  const handlePlaybackActionSuperseded = useCallback(() => {
    getStore().setPlayIntentActive(false);
  }, []);
  const {
    activated: playbackActivated,
    activate: activatePlayback,
    syncRuntime: syncPlaybackRuntime,
    drainQueuedCommands,
    failPendingCommands,
    prepareExternalPlayback,
    checkNativeCastActiveForConnection,
    getPlaybackActionToken,
    streamPlayer,
    baseChromecast,
  } = useLazyPlayback(playlistSourceIdentity, {
    onCastStopFailed: handleCastStopFailed,
    onActionSuperseded: handlePlaybackActionSuperseded,
  });
  const handlePlaybackRuntimeLoadError = useCallback(
    (error: Error) => {
      playbackRuntimeLazy.reset();
      failPendingCommands(error);
      getStore().setPlayIntentActive(false);
      getStore().setPlaybackError(errorToString(error));
    },
    [failPendingCommands],
  );
  const {
    activeChannelIndex: playbackChannelIndex,
    play: playStream,
    playArchive: playArchiveStream,
    resumeArchive,
    stop: stopStream,
    setArchiveSession,
  } = streamPlayer;

  // Activate the lazy playback/cast runtime when the channel sidebar opens.
  useEffect(() => {
    if (selectedChannelIndex !== null && !sidebarHidden) {
      activatePlayback();
    }
  }, [selectedChannelIndex, sidebarHidden, activatePlayback]);

  // Idle-prefetch workspace chunks on StartScreen and immediately prefetch when
  // opening a playlist starts, so opening a playlist has zero extra latency.
  useEffect(() => {
    const prefetchWorkspace = () => {
      void channelTableLazy.preload();
      preloadToolbar();
      preloadStatsPanel();
    };
    if (playlist || playlistLoading) {
      prefetchWorkspace();
      return;
    }
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(prefetchWorkspace, { timeout: 2000 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(prefetchWorkspace, 1500);
    return () => window.clearTimeout(timer);
  }, [playlist, playlistLoading]);
  // mDNS discovery is best-effort; the device list can drop a device between
  // scans even while a cast is live. Stash the device every time we cast so
  // redirect attempts can fall back to it instead of giving up.
  const lastCastDeviceRef = useRef<ChromecastDevice | null>(null);
  const pendingCastCountRef = useRef(0);
  const [castPendingCount, setCastPendingCount] = useState(0);
  const baseChromecastRef = useRef(baseChromecast);
  useEffect(() => {
    baseChromecastRef.current = baseChromecast;
  }, [baseChromecast]);
  const baseCastFn = baseChromecast.cast;
  const wrappedCast = useCallback<UseChromecastResult["cast"]>(
    async (device, request) => {
      if (blockPlaybackDuringArchiveVerification()) {
        throw new Error(t("app.playback.blockedByArchiveVerification"));
      }
      lastCastDeviceRef.current = device;
      const nextCount = pendingCastCountRef.current + 1;
      pendingCastCountRef.current = nextCount;
      setCastPendingCount(nextCount);
      getStore().setCastActive(true);
      let castError: unknown = null;
      let failed = false;
      try {
        await baseCastFn(device, request);
      } catch (err) {
        failed = true;
        castError = err;
      }
      const remaining = Math.max(0, pendingCastCountRef.current - 1);
      pendingCastCountRef.current = remaining;
      setCastPendingCount(remaining);
      const receiverOccupied =
        baseChromecastRef.current.hasActiveSession?.() ??
        isCastSessionActive(baseChromecastRef.current.session);
      getStore().setCastActive(remaining > 0 || receiverOccupied);
      if (failed) {
        throw castError;
      }
    },
    [baseCastFn],
  );
  const chromecast = useMemo<UseChromecastResult>(
    () => ({ ...baseChromecast, cast: wrappedCast }),
    [baseChromecast, wrappedCast],
  );
  const chromecastRef = useRef(chromecast);
  useEffect(() => {
    chromecastRef.current = chromecast;
  }, [chromecast]);
  const castSession = baseChromecast.session;
  const isCasting = isCastSessionActive(castSession);

  useEffect(() => {
    getStore().setCastActive(isCasting || castPendingCount > 0);
  }, [isCasting, castPendingCount]);

  const { settings, save: saveSettings, applyExternal: applyExternalSettings } = useSettings();
  const {
    start,
    cancel,
    pause,
    resume,
    initFromPlaylist,
    syncFromPlaylist,
    updateResult,
    applyArchiveUpdates,
  } = useScan();
  const { checkForUpdates, installUpdate } = useUpdateCheck();
  const invalidatePendingArchivePlayback = useCallback(() => {
    pendingArchivePlaybackRef.current = null;
  }, []);
  const {
    handleClearRecentPlaylists,
    handleOpen,
    handleOpenFolder,
    openPlaylistPath,
    openPlaylistUrlValue,
    openPlaylistXtreamValue,
    openPlaylistStalkerValue,
    openPlaylistDispatcharrValue,
    convertSavedPlaylistToDispatcharr,
    handleOpenSaved,
    handleOpenRecent,
    handleManageSavedPlaylists,
    editSavedPlaylist,
    handleSaveCurrentPlaylist,
    handleSavePlaylistDraft,
    handleDeleteSavedPlaylistById,
    handlePreferSavedXtreamServer,
    ensureSourceFilterApplied,
    handleApplySourceFilter,
    reloadCurrentSource,
    savedPlaylistsDialogOpen,
    setSavedPlaylistsDialogOpen,
    savedPlaylistEditorDraft,
    setSavedPlaylistEditorDraft,
    savedXtreamTestEntry,
    setSavedXtreamTestEntry,
  } = usePlaylistSources({
    initFromPlaylist,
    syncFromPlaylist,
    applyArchiveUpdates,
    invalidatePendingArchivePlayback,
  });

  useEffect(() => {
    pendingArchivePlaybackRef.current = null;
  }, [playlist?.file_path, playlist?.source_identity]);

  useEffect(() => {
    document.documentElement.dataset.platform = platform;
    if (platform !== "macos") return;

    let cancelled = false;
    const applyLiquidGlass = (attempt = 0) => {
      setLiquidGlassEffect({}).catch(() => {
        if (cancelled || attempt >= 5) return;
        window.setTimeout(() => applyLiquidGlass(attempt + 1), 120 * (attempt + 1));
      });
    };

    applyLiquidGlass();
    return () => {
      cancelled = true;
    };
  }, [platform]);

  // Remove verdicts saved by older builds. Probe results are session-only.
  useEffect(() => {
    purgeLegacyCatchupVerdicts();
  }, []);

  useEffect(() => {
    const title = playlist ? `${playlist.file_name} | IPTV Checker` : "IPTV Checker";
    document.title = title;
    void getCurrentWindow()
      .setTitle(title)
      .catch(() => {});
  }, [playlist]);

  // Detect platform via native plugin and refresh the initial fallback.
  useEffect(() => {
    detectPlatform()
      .then((p) => {
        getStore().setPlatform(p);
      })
      .catch(() => {
        // Keep navigator-based fallback when plugin-os isn't available yet.
      });
  }, []);

  useEffect(() => {
    document.documentElement.classList.add("no-transitions");
    document.documentElement.dataset.theme = settings.theme;
    requestAnimationFrame(() => {
      document.documentElement.classList.remove("no-transitions");
    });
  }, [settings.theme]);

  // Sync settings changes from the settings window
  useEffect(() => {
    let cancelled = false;
    let off: (() => void) | undefined;
    listen<AppSettings>("settings-changed", (event) => {
      applyExternalSettings(event.payload);
    }).then((unlisten) => {
      // Release immediately if cleanup ran while listen() was in flight.
      if (cancelled) {
        unlisten();
        return;
      }
      off = unlisten;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [applyExternalSettings]);

  useEffect(() => {
    startLongTaskObserver();
  }, []);

  // Check ffmpeg on mount. A failed IPC check counts as unavailable.
  useEffect(() => {
    checkFfmpegAvailable()
      .then(([ffmpeg, ffprobe]) => {
        if (!ffmpeg || !ffprobe) {
          getStore().setFfmpegWarning(true);
        }
      })
      .catch(() => {
        getStore().setFfmpegWarning(true);
      });
  }, []);

  const openSourceDialog = useCallback((state: OpenSourceDialogState) => {
    getStore().setOpenSourceDialogState(state);
  }, []);

  const handleOpenUrl = useCallback(() => {
    openSourceDialog({
      mode: "url",
      initialUrl: "",
      initialXtream: null,
      initialStalker: null,
      initialDispatcharr: null,
    });
  }, [openSourceDialog]);

  const handleOpenXtream = useCallback(() => {
    openSourceDialog({
      mode: "xtream",
      initialUrl: "",
      initialXtream: null,
      initialStalker: null,
      initialDispatcharr: null,
    });
  }, [openSourceDialog]);

  const handleOpenDispatcharr = useCallback(() => {
    openSourceDialog({
      mode: "dispatcharr",
      initialUrl: "",
      initialXtream: null,
      initialStalker: null,
      initialDispatcharr: null,
    });
  }, [openSourceDialog]);

  const refreshHistory = useCallback(async () => {
    if (!playlist) {
      getStore().setHistoryEntries([]);
      getStore().setHistoryError(null);
      return;
    }

    getStore().setHistoryLoading(true);
    getStore().setHistoryError(null);
    try {
      const items = await getScanHistory(playlist.file_path, playlist.source_identity);
      getStore().setHistoryEntries(items);
    } catch (err) {
      getStore().setHistoryError(errorToString(err));
    }
    getStore().setHistoryLoading(false);
  }, [playlist]);

  const handleClearHistory = useCallback(async () => {
    if (!playlist) return;

    getStore().setHistoryClearing(true);
    getStore().setHistoryError(null);
    try {
      await clearScanHistory(playlist.file_path, playlist.source_identity);
      await refreshHistory();
    } catch (err) {
      getStore().setHistoryError(errorToString(err));
    }
    getStore().setHistoryClearing(false);
  }, [playlist, refreshHistory]);

  const openHistoryPanel = useCallback(() => {
    if (!playlist) {
      getStore().setMenuInfo(t("app.notices.openPlaylistForHistory"));
      return;
    }
    getStore().setShowHistory(true);
    void refreshHistory();
  }, [playlist, refreshHistory]);

  const hasPlaylistLoaded = playlist !== null;
  useEffect(() => {
    if (!hasPlaylistLoaded) return;
    let active = true;
    let actionListener: { unregister: () => Promise<void> } | null = null;

    void registerNotificationAction(() => {
      if (!active) return;
      const mainWindow = getCurrentWindow();
      void mainWindow.unminimize().catch(() => {});
      void mainWindow.show().catch(() => {});
      void mainWindow.setFocus().catch(() => {});
    })
      .then((listener) => {
        if (!active) {
          void listener.unregister();
          return;
        }
        actionListener = listener;
      })
      .catch(() => {
        // Notification action listener unavailable on this platform/runtime.
      });

    return () => {
      active = false;
      if (actionListener) {
        void actionListener.unregister();
      }
    };
  }, [hasPlaylistLoaded]);

  useEffect(() => {
    if (!playlist) {
      getStore().setHistoryEntries([]);
      getStore().setHistoryError(null);
      getStore().setShowHistory(false);
      return;
    }

    void refreshHistory();
  }, [playlist, refreshHistory]);

  const handleExternalOpenPaths = useCallback(
    (paths: string[]) => {
      const targetPath = paths.find((path) => path.trim().length > 0) ?? null;
      if (!targetPath) {
        return;
      }

      if (paths.length > 1) {
        getStore().setMenuInfo(t("app.notices.openedMultiple", { count: paths.length }));
      }

      void restoreAndFocusWindow(getCurrentWindow()).catch(() => {});
      void openPlaylistPath(targetPath);
    },
    [openPlaylistPath],
  );

  const handleDroppedPaths = useCallback(
    (paths: string[]) => {
      const playlistPath = paths.find((path) => isPlaylistLikePath(path));

      if (!playlistPath) {
        getStore().setMenuInfo(t("app.notices.droppedNotPlaylist"), "warn");
        return;
      }

      void openPlaylistPath(playlistPath);
    },
    [openPlaylistPath],
  );

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | null = null;

    getCurrentWindow()
      .onDragDropEvent((event) => {
        if (!mounted) return;
        const payload = event.payload;
        if (payload.type === "over" || payload.type === "enter") {
          getStore().setIsDragOver(true);
          return;
        }
        if (payload.type === "drop") {
          getStore().setIsDragOver(false);
          handleDroppedPaths(payload.paths);
          return;
        }
        getStore().setIsDragOver(false);
      })
      .then((off) => {
        unlisten = off;
      })
      .catch(() => {
        // Ignore drag-drop hook errors; fallback is file picker.
      });

    return () => {
      mounted = false;
      getStore().setIsDragOver(false);
      unlisten?.();
    };
  }, [handleDroppedPaths]);

  useEffect(() => {
    const handler = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable='true'], [data-allow-native-context]",
        )
      ) {
        return;
      }
      event.preventDefault();
    };

    window.addEventListener("contextmenu", handler);
    return () => window.removeEventListener("contextmenu", handler);
  }, []);

  /** Playback holds a connection a single-connection or limited Dispatcharr
   *  account allows; a scan would take another. Says so and returns true. */
  const playbackHoldsProvider = useCallback(() => {
    const state = getStore();
    if (!isSingleConnectionPlaylist(state.playlist)) return false;
    // Never allow a scan (or offer "confirm closed") while an external player
    // launch IPC is still in flight on any single-connection playlist.
    if (hasPendingExternalLaunch()) {
      state.setScanInputError(t("app.scan.stopPlaybackFirst"));
      return true;
    }
    // The app cannot see an external player close; ask, as catch-up does.
    if (
      state.externalPlaybackActive &&
      !state.playIntentActive &&
      !state.castActive &&
      window.confirm(t("app.scan.confirmCloseExternalPlayer"))
    ) {
      state.setExternalPlaybackActive(false);
      return false;
    }
    if (!(state.playIntentActive || state.castActive || state.externalPlaybackActive)) {
      return false;
    }
    state.setScanInputError(t("app.scan.stopPlaybackFirst"));
    return true;
  }, []);

  const startScanWithSelection = useCallback(
    async (selection: number[], verifyCatchup = false) => {
      const state = getStore();
      const initialSourceGeneration = state.playlistSourceGeneration;
      const initialSourceIdentity = sourceIdentityOf(state.playlist);
      const selectionSourceFilter = state.lastAppliedSourceFilter;
      if (!state.playlist) {
        return false;
      }
      if (
        state.archiveVerifyRun ||
        state.archiveGuideTestRunning ||
        state.runningArchiveProbeCount > 0 ||
        // A scan resets the clip path a finishing capture would attach.
        state.sampleCaptureActive
      ) {
        return false;
      }
      if (playbackHoldsProvider()) return false;
      if (isSingleConnectionPlaylist(state.playlist) && !state.castActive) {
        const castStatus = await checkNativeCastActiveForConnection();
        if (castStatus.kind === "aborted_stale") return false;
        if (castStatus.kind === "active") {
          getStore().setScanInputError(t("app.scan.stopPlaybackFirst"));
          return false;
        }
        if (castStatus.kind === "unknown") {
          getStore().setScanInputError(errorToString(castStatus.error));
          return false;
        }
      }
      // A scan snapshots the stream order; one still being written would
      // change underneath it.
      const preFilterState = getStore();
      if (
        !preFilterState.playlist ||
        preFilterState.playlistSourceGeneration !== initialSourceGeneration ||
        sourceIdentityOf(preFilterState.playlist) !== initialSourceIdentity
      ) {
        return false;
      }
      if (hasDispatcharrWriteInFlight(preFilterState.dispatcharrRowStates)) {
        preFilterState.setScanInputError(t("app.scan.waitForDispatcharrSave"));
        return false;
      }
      const currentChannelSearchError = validateSourceFilterPattern(preFilterState.channelSearch);

      if (currentChannelSearchError) {
        preFilterState.setScanInputError(
          t("app.scan.invalidSourceFilter", { error: currentChannelSearchError }),
        );
        return false;
      }

      const applyResult = await ensureSourceFilterApplied();
      if (!applyResult.ok) {
        return false;
      }
      if (applyResult.reapplied && selection.length > 0) {
        return false;
      }

      const appliedState = getStore();
      if (appliedState.runningArchiveProbeCount > 0) {
        await runCancelArchiveProbes();
      }

      const postProbeState = getStore();
      if (
        !postProbeState.playlist ||
        postProbeState.playlistSourceGeneration !== initialSourceGeneration ||
        sourceIdentityOf(postProbeState.playlist) !== initialSourceIdentity ||
        postProbeState.archiveVerifyRun ||
        postProbeState.archiveGuideTestRunning ||
        postProbeState.runningArchiveProbeCount > 0 ||
        postProbeState.sampleCaptureActive ||
        isScanActive(postProbeState.scanState)
      ) {
        return false;
      }
      const explicitSelection = selection;
      // Scans of a Dispatcharr source skip streams unlinked this session.
      let dispatcharrMod: Pick<DispatcharrModule, "dispatcharrLinkedIndices"> | null = null;
      if (hasDispatcharrSource(postProbeState.playlist, postProbeState.resultChunks)) {
        const resolved = await resolveDispatcharrLinkedForScan({
          initialSourceGeneration,
          initialSourceIdentity,
          getState: getStore,
          isScanActive,
          computeLinked: false,
        });
        if (resolved.kind === "stale") {
          return false;
        }
        if (resolved.kind === "writing") {
          getStore().setScanInputError(t("app.scan.waitForDispatcharrSave"));
          return false;
        }
        if (resolved.kind === "load_failed") {
          logger.warn("[Scan] Failed to load Dispatcharr helper:", resolved.error);
          getStore().setScanInputError(errorToString(resolved.error));
          return false;
        }
        dispatcharrMod = resolved.dispatcharrMod;
      }

      // Final synchronous revalidation after ALL awaits with zero intervening
      // awaits before calling `start(...)`.
      const finalized = finalizeScanLaunch({
        initialSourceGeneration,
        initialSourceIdentity,
        explicitSelection,
        selectionSourceFilter,
        dispatcharrMod,
        getState: getStore,
        isScanActive,
        playbackHoldsProvider,
      });
      if (finalized.kind === "stale" || finalized.kind === "blocked_playback") {
        return false;
      }
      if (finalized.kind === "writing") {
        getStore().setScanInputError(t("app.scan.waitForDispatcharrSave"));
        return false;
      }
      if (finalized.kind === "reload_to_scan_linked") {
        // Only streams linked from Find streams are left; the source has no
        // row to scan them from until it is reloaded.
        getStore().setMenuInfo(t("app.scan.reloadToScanLinked"));
        return false;
      }
      if (finalized.kind === "selected_streams_removed") {
        // Everything selected was unlinked; an empty selection must not
        // widen into a scan of the whole playlist.
        getStore().setMenuInfo(t("app.scan.selectedStreamsRemoved"));
        return false;
      }

      const { state: finalState, playlist: currentPlaylist, effectiveSelection } = finalized;
      const finalSearchError = validateSourceFilterPattern(finalState.channelSearch);
      if (finalSearchError) {
        getStore().setScanInputError(
          t("app.scan.invalidSourceFilter", { error: finalSearchError }),
        );
        return false;
      }
      const appliedChannelSearch = normalizeSourceFilter(finalState.lastAppliedSourceFilter);
      const draftChannelSearch = normalizeSourceFilter(finalState.channelSearch);
      if (draftChannelSearch !== appliedChannelSearch) {
        getStore().setScanInputError(t("filters.applyHint"));
        return false;
      }
      const currentChannelSearch = appliedChannelSearch;
      const currentGroupFilter = finalState.groupFilter;
      const currentSettings = finalState.settings;

      const config: ScanConfig = {
        file_path: currentPlaylist.file_path,
        source_identity: currentPlaylist.source_identity ?? null,
        playlist_display_name: currentPlaylist.file_name,
        group_filter: currentGroupFilter !== "all" ? currentGroupFilter : null,
        channel_search: currentChannelSearch || null,
        selected_indices: effectiveSelection.length > 0 ? effectiveSelection : null,
        hide_vod_content: currentSettings.hide_vod_content,
        timeout: currentSettings.timeout,
        extended_timeout: currentSettings.extended_timeout,
        concurrency: resolveSmartConcurrency(
          currentSettings.concurrency,
          currentPlaylist.single_provider,
          currentPlaylist.xtream_max_connections ?? null,
        ),
        retries: currentSettings.retries,
        retry_backoff: currentSettings.retry_backoff,
        user_agent: currentSettings.user_agent,
        skip_screenshots: currentSettings.skip_screenshots,
        profile_bitrate: currentSettings.profile_bitrate,
        ffprobe_timeout_secs: currentSettings.ffprobe_timeout_secs,
        ffmpeg_bitrate_timeout_secs: currentSettings.ffmpeg_bitrate_timeout_secs,
        accept_invalid_certs: currentSettings.accept_invalid_certs,
        proxy_file: currentSettings.proxy_file,
        test_geoblock: currentSettings.test_geoblock,
        screenshots_dir: currentSettings.screenshots_dir,
        auto_capture_sample_clips: currentSettings.auto_capture_sample_clips,
        sample_clip_duration_secs: currentSettings.sample_clip_duration_secs,
        client_capabilities: {
          event_batch_v1: true,
        },
      };

      verifyCatchupScanStartedRef.current = verifyCatchup;
      finalState.setVerifyCatchupAfterScan(verifyCatchup);
      await start(config, currentPlaylist.total_channels, effectiveSelection);
      return true;
    },
    [checkNativeCastActiveForConnection, ensureSourceFilterApplied, playbackHoldsProvider, start],
  );

  const handleStartScan = useCallback(
    async (verifyCatchup = false) => {
      const started = await startScanWithSelection(
        getStore().selectedChannelIndices,
        verifyCatchup,
      );
      if (started) {
        void triggerHaptic(HapticFeedbackPattern.LevelChange, PerformanceTime.Now);
      }
    },
    [startScanWithSelection],
  );

  const handleScanSelected = useCallback(
    (indices: number[]) => {
      void (async () => {
        const started = await startScanWithSelection(indices);
        if (started) {
          void triggerHaptic(HapticFeedbackPattern.LevelChange, PerformanceTime.Now);
        }
      })();
    },
    [startScanWithSelection],
  );

  useEffect(() => {
    handlePlaybackFailedRef.current = (result) => {
      // Set "checking" status immediately, then run a lightweight backend check
      const latestResult = selectResultByIndex(getStore(), result.index) ?? result;
      const checking = { ...latestResult, status: "checking" as const };
      updateResult(checking);
      quickCheckChannel(latestResult).then(
        (checked) => updateResult(checked),
        () => updateResult({ ...latestResult, status: "dead" as const }),
      );
    };
  }, [updateResult]);

  const handleSidebarDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const initialWidth = getStore().sidebarWidth;
    sidebarDragRef.current = {
      startX: e.clientX,
      startWidth: initialWidth,
      currentWidth: initialWidth,
    };
    // The sidebar sits at the inline start; in RTL that is the right edge.
    const grow = localeDirection(getLocale()) === "rtl" ? -1 : 1;

    const onMouseMove = (ev: MouseEvent) => {
      if (!sidebarDragRef.current) return;
      const delta = (ev.clientX - sidebarDragRef.current.startX) * grow;
      const newWidth = Math.max(100, Math.min(600, sidebarDragRef.current.startWidth + delta));
      sidebarDragRef.current.currentWidth = newWidth;
      appShellRef.current?.style.setProperty("--sidebar-width", `${newWidth}px`);
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      const finalWidth = sidebarDragRef.current?.currentWidth;
      sidebarDragRef.current = null;
      if (finalWidth !== undefined) {
        getStore().setSidebarWidth(finalWidth);
      }
      appShellRef.current?.style.removeProperty("--sidebar-width");
    };

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  const handleReportSidebarDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const initialWidth = getStore().reportSidebarWidth;
    reportSidebarDragRef.current = {
      startX: e.clientX,
      startWidth: initialWidth,
      currentWidth: initialWidth,
    };
    // The report sits at the inline end; in RTL that is the left edge.
    const grow = localeDirection(getLocale()) === "rtl" ? -1 : 1;

    const onMouseMove = (ev: MouseEvent) => {
      if (!reportSidebarDragRef.current) return;
      const delta = (reportSidebarDragRef.current.startX - ev.clientX) * grow;
      const newWidth = Math.max(
        260,
        Math.min(700, reportSidebarDragRef.current.startWidth + delta),
      );
      reportSidebarDragRef.current.currentWidth = newWidth;
      appShellRef.current?.style.setProperty("--report-sidebar-width", `${newWidth}px`);
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      const finalWidth = reportSidebarDragRef.current?.currentWidth;
      reportSidebarDragRef.current = null;
      if (finalWidth !== undefined) {
        getStore().setReportSidebarWidth(finalWidth);
      }
      appShellRef.current?.style.removeProperty("--report-sidebar-width");
    };

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  useEffect(() => {
    localStorage.setItem("sidebar-width", String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    localStorage.setItem("report-sidebar-width", String(reportSidebarWidth));
  }, [reportSidebarWidth]);

  const handleSelectChannel = useCallback((result: ChannelResult) => {
    getStore().setSelectedChannel(result);
  }, []);

  const handleOpenSettings = useCallback(async () => {
    await openSecondaryWindow("settings", platform);
  }, [platform]);

  const handleOpenLog = useCallback(async () => {
    await openSecondaryWindow("log", platform);
  }, [platform]);

  const handleToggleReport = useCallback(() => {
    getStore().toggleReportPanel();
  }, []);

  const handleCloseReport = useCallback(() => {
    getStore().setReportPanelManually(false);
  }, []);

  const handleStopPlayer = useCallback(() => {
    getStore().setPlayIntentActive(false);
    stopStream();
  }, [stopStream]);

  const handleCastStart = useCallback(() => {
    const capturedSourceGen = getStore().playlistSourceGeneration;
    const archiveSession = streamPlayer.archiveSession;
    const liveChannel =
      archiveSession || playbackChannelIndex == null
        ? null
        : selectResultByIndex(getStore(), playbackChannelIndex);
    getStore().setPlayIntentActive(false);
    stopStream({ preserveArchiveSession: true });
    // Capture token AFTER stopStream so any subsequent source switch or newer
    // playback action discards this rollback closure.
    const capturedActionToken = getPlaybackActionToken();
    const canRollback = () =>
      getStore().playlistSourceGeneration === capturedSourceGen &&
      getPlaybackActionToken() === capturedActionToken;
    if (archiveSession) {
      return () => {
        if (!canRollback()) return;
        getStore().setPlayIntentActive(true);
        resumeArchive(archiveSession);
      };
    }
    if (liveChannel) {
      return () => {
        if (!canRollback()) return;
        getStore().setPlayIntentActive(true);
        playStream(liveChannel);
      };
    }
  }, [
    getPlaybackActionToken,
    playStream,
    playbackChannelIndex,
    resumeArchive,
    stopStream,
    streamPlayer.archiveSession,
  ]);

  const handleOpenExternal = useCallback(
    async (result: ChannelResult) => {
      await openExternalWithGuards({
        result,
        handleStopPlayer,
        prepareExternalPlayback,
      });
    },
    [handleStopPlayer, prepareExternalPlayback],
  );

  const handlePlayInApp = useCallback(
    (result: ChannelResult) => {
      getStore().setSelectedChannel(result);
      // Playing a row of the current selection keeps that selection: the table
      // still shows it, and scans and exports of "selected" follow the store.
      if (!getStore().selectedChannelIndices.includes(result.index)) {
        // A Dispatcharr channel stands for all of its streams (Guide playback).
        const currentState = getStore();
        const dispatcharr = hasDispatcharrSource(currentState.playlist, currentState.resultChunks)
          ? getLoadedDispatcharrModule()
          : null;
        const view = dispatcharr
          ? dispatcharr.getDispatcharrView(
              currentState.resultChunks,
              currentState.dispatcharrOrders,
            )
          : null;
        const expanded = dispatcharr
          ? dispatcharr.expandDispatcharrSelection(view, [result.index])
          : [result.index];
        currentState.setSelectedChannelIndices(
          expanded,
          1,
          captureTableSelection(view, [result.index]),
        );
      }
      getStore().setSidebarHidden(false);
      pendingArchivePlaybackRef.current = null;
      if (isDispatcharrPlaceholderFast(result)) return;
      if (isScanActive(getStore().scanState) && isSingleConnectionPlaylist(getStore().playlist)) {
        pendingArchivePlaybackRef.current = null;
        getStore().setPendingPlaybackChannel(result);
        setPendingPlaybackReason("scan");
        return;
      }
      if (
        isSingleConnectionPlaylist(getStore().playlist) &&
        getStore().runningArchiveProbeCount > 0
      ) {
        pendingArchivePlaybackRef.current = null;
        getStore().setPendingPlaybackChannel(result);
        setPendingPlaybackReason("archive_probe");
        return;
      }
      if (isSingleConnectionPlaylist(getStore().playlist) && getStore().sampleCaptureActive) {
        getStore().setPendingPlaybackChannel(result);
        setPendingPlaybackReason("sample_capture");
        return;
      }
      if (blockPlaybackDuringArchiveVerification()) return;
      // While a cast session is active, redirect the cast to the new channel
      // instead of starting a competing local stream. Single-connection IPTV
      // upstreams can only feed one consumer; starting local play would kick
      // the cast pipeline's ffmpeg off the upstream.
      const currentChromecast = chromecastRef.current;
      if (isCastSessionActive(currentChromecast.session)) {
        const session = currentChromecast.session;
        const device =
          currentChromecast.devices.find((d) => d.id === session.deviceId) ??
          (lastCastDeviceRef.current?.id === session.deviceId ? lastCastDeviceRef.current : null);
        if (device) {
          void currentChromecast
            .cast(device, buildCastRequest(result))
            .then(() => setArchiveSession(null))
            .catch(() => {});
          return;
        }
        // Fall through to local play if we can't resolve the device — better
        // than silently doing nothing.
      }
      getStore().setPlayIntentActive(true);
      playStream(result);
    },
    [playStream, setArchiveSession],
  );

  const playGuideArchive = useCallback(
    (result: ChannelResult, options: ArchivePlayOptions) => {
      const currentChromecast = chromecastRef.current;
      if (isCastSessionActive(currentChromecast.session)) {
        const session = currentChromecast.session;
        const device =
          currentChromecast.devices.find((candidate) => candidate.id === session.deviceId) ??
          (lastCastDeviceRef.current?.id === session.deviceId ? lastCastDeviceRef.current : null);
        const playback = resolveArchivePlayback(result, options);
        if (device && playback) {
          void currentChromecast
            .cast(
              device,
              buildCastRequest({
                ...result,
                name: options.title ?? result.name,
                url: playback.url,
                content_type: "movie",
                stream_url: null,
              }),
            )
            .then(() => setArchiveSession(null))
            .catch(() => {});
          return;
        }
      }
      getStore().setPlayIntentActive(true);
      playArchiveStream(result, options);
    },
    [setArchiveSession, playArchiveStream],
  );

  // Guide playback also selects the channel so the sidebar player shows it.
  const handleGuidePlayArchive = useCallback(
    (result: ChannelResult, options: ArchivePlayOptions) => {
      // The result may be a channel's catch-up stream; select the whole channel.
      const currentState = getStore();
      const dispatcharr = hasDispatcharrSource(currentState.playlist, currentState.resultChunks)
        ? getLoadedDispatcharrModule()
        : null;
      const view = dispatcharr
        ? dispatcharr.getDispatcharrView(currentState.resultChunks, currentState.dispatcharrOrders)
        : null;
      const primary = dispatcharr ? dispatcharr.channelPrimary(view, result) : result;
      currentState.setSelectedChannel(primary);
      currentState.setSelectedChannelIndices(
        dispatcharr
          ? dispatcharr.expandDispatcharrSelection(view, [primary.index])
          : [primary.index],
        1,
        captureTableSelection(view, [primary.index]),
      );
      getStore().setSidebarHidden(false);
      const state = getStore();
      const singleConnection = isSingleConnectionPlaylist(state.playlist);
      if (isScanActive(state.scanState) && singleConnection) {
        pendingArchivePlaybackRef.current = options;
        state.setPendingPlaybackChannel(result);
        setPendingPlaybackReason("scan");
        return;
      }
      if (singleConnection && state.runningArchiveProbeCount > 0) {
        pendingArchivePlaybackRef.current = options;
        state.setPendingPlaybackChannel(result);
        setPendingPlaybackReason("archive_probe");
        return;
      }
      if (singleConnection && state.sampleCaptureActive) {
        pendingArchivePlaybackRef.current = options;
        state.setPendingPlaybackChannel(result);
        setPendingPlaybackReason("sample_capture");
        return;
      }
      if (blockPlaybackDuringArchiveVerification()) return;
      pendingArchivePlaybackRef.current = null;
      playGuideArchive(result, options);
    },
    [playGuideArchive],
  );

  const handleProceedPlayback = useCallback(() => {
    setPendingPlaybackReason(null);
    if (!pendingPlaybackChannel) return;
    if (blockPlaybackDuringArchiveVerification()) return;
    const channel = pendingPlaybackChannel;
    const archiveOptions = pendingArchivePlaybackRef.current;
    pendingArchivePlaybackRef.current = null;
    getStore().setPendingPlaybackChannel(null);
    if (archiveOptions) {
      playGuideArchive(channel, archiveOptions);
      return;
    }
    getStore().setPlayIntentActive(true);
    playStream(channel);
  }, [pendingPlaybackChannel, playGuideArchive, playStream]);

  // A queued play waiting on catch-up probes or a sample capture resumes once
  // they finish, unless a single-provider scan is still holding the connection.
  useEffect(() => {
    const released =
      (pendingPlaybackReason === "archive_probe" && !archiveProbeActive) ||
      (pendingPlaybackReason === "sample_capture" && !sampleCaptureActive);
    if (released) {
      const state = getStore();
      // A playlist load started meanwhile: the queued channel belongs to the
      // source being replaced, so drop it instead of playing it.
      if (state.playlistLoading) {
        pendingArchivePlaybackRef.current = null;
        state.setPendingPlaybackChannel(null);
        setPendingPlaybackReason(null);
        return;
      }
      if (isScanActive(state.scanState) && isSingleConnectionPlaylist(state.playlist)) {
        setPendingPlaybackReason("scan");
        return;
      }
      handleProceedPlayback();
    }
  }, [archiveProbeActive, handleProceedPlayback, pendingPlaybackReason, sampleCaptureActive]);

  // Successful playback is itself a channel check. Keep the result row and
  // detail panel in sync with everything the active player can establish.
  useEffect(() => {
    const idx = streamPlayer.activeChannelIndex;
    if (idx === null || streamPlayer.playerState !== "playing" || streamPlayer.archiveSession)
      return;

    const state = getStore();
    const existing = selectResultByIndex(state, idx);
    if (!existing) return;

    const updated = mergeSuccessfulPlaybackResult(
      existing,
      streamPlayer.streamMetadata,
      settings.low_fps_threshold,
    );
    if (updated !== existing) {
      updateResult(updated);
      if (state.selectedChannel?.index === idx) {
        getStore().setSelectedChannel(updated);
      }
    }
  }, [
    settings.low_fps_threshold,
    streamPlayer.activeChannelIndex,
    streamPlayer.archiveSession,
    streamPlayer.playerState,
    streamPlayer.streamMetadata,
    updateResult,
  ]);

  usePlaybackScreenshot({
    activeChannelIndex: streamPlayer.activeChannelIndex,
    activeChannelUrl: streamPlayer.activeChannelUrl,
    activeSourceKey: streamPlayer.activeSourceKey,
    playerState: streamPlayer.playerState,
    hasArchiveSession: streamPlayer.archiveSession !== null,
    videoElement: streamPlayer.videoElement,
    skipScreenshots: settings.skip_screenshots,
    screenshotFormat: settings.screenshot_format,
    updateResult,
  });

  const handleCaptureSample = useCallback(
    async (result: ChannelResult) => {
      const initial = getStore();
      if (isSingleConnectionPlaylist(initial.playlist) && !initial.castActive) {
        const capturedActionToken = getPlaybackActionToken();
        const status = await checkNativeCastActiveForConnection();
        const latest = getStore();
        if (
          status.kind === "aborted_stale" ||
          getPlaybackActionToken() !== capturedActionToken ||
          latest.playlistSourceGeneration !== initial.playlistSourceGeneration
        )
          return;
        if (isScanActive(latest.scanState)) throw new Error(t("toolbar.verify.busyScanning"));
        if (latest.scanRunToken !== initial.scanRunToken) return;
        if (status.kind === "active") throw new Error(t("app.sample.stopCasting"));
        if (status.kind === "unknown") throw status.error;
      }
      const captureTarget = selectResultByIndex(getStore(), result.index);
      if (!captureTarget || captureTarget.url !== result.url) return;
      const {
        playlist: playlistAtStart,
        playIntentActive,
        castActive,
        externalPlaybackActive,
        externalLaunchPendingCount,
        sampleCaptureActive,
      } = getStore();
      // One capture at a time: the shared flag gates scans and playback.
      if (sampleCaptureActive) {
        throw new Error(t("app.sample.alreadyCapturing"));
      }
      // Single-connection providers reject a second stream, so the capture
      // would fail or kick the viewer.
      if (isSingleConnectionPlaylist(playlistAtStart)) {
        if (castActive) {
          throw new Error(t("app.sample.stopCasting"));
        }
        if (externalLaunchPendingCount > 0) {
          throw new Error(t("app.scan.stopPlaybackFirst"));
        }
        // The app cannot see an external player exit, so ask instead of
        // refusing forever, matching the catch-up flows.
        if (externalPlaybackActive) {
          if (!window.confirm(t("app.sample.confirmCloseExternalPlayer"))) {
            return;
          }
          getStore().setExternalPlaybackActive(false);
        }
        if (isArchiveVerificationBlockingPlayback()) {
          throw new Error(t("app.sample.waitForCatchup"));
        }
        if (playIntentActive) handleStopPlayer();
      }
      const sourceKey = (playlist: typeof playlistAtStart) =>
        playlist ? (playlist.source_identity ?? playlist.file_path) : null;
      const clip = await runSampleCaptureScoped(captureTarget, sourceKey(playlistAtStart) ?? "");
      const state = getStore();
      // Indices restart per playlist, so a capture that outlives its playlist
      // must not land on an unrelated channel. Compare the source, not the
      // object: enrichment replaces the playlist object for the same source.
      const current = selectResultByIndex(state, result.index);
      if (sourceKey(state.playlist) !== sourceKey(playlistAtStart) || current?.url !== result.url) {
        return;
      }
      const updated = withSampleClip(current, clip);
      updateResult(updated);
      if (state.selectedChannel?.index === result.index) {
        getStore().setSelectedChannel(updated);
      }
    },
    [checkNativeCastActiveForConnection, getPlaybackActionToken, handleStopPlayer, updateResult],
  );

  const handleToggleSidebar = useCallback(() => {
    const state = getStore();
    const sidebarVisible = !state.sidebarHidden && !!state.selectedChannel;
    if (sidebarVisible) {
      getStore().setSidebarHidden(true);
    } else {
      if (!state.selectedChannel) {
        const firstResult = firstResultInChunks(state.resultChunks);
        if (firstResult) {
          getStore().setSelectedChannel(firstResult);
        } else if (state.playlist && state.playlist.channels.length > 0) {
          getStore().setSelectedChannel(toPendingChannelResult(state.playlist.channels[0]));
        }
      }
      getStore().setSidebarHidden(false);
    }
  }, []);

  // Native menu events dispatch through a single ref-mirrored handler object,
  // so listeners register once and never miss a handler update.
  useMenuEventBridge({
    handleOpen,
    handleOpenFolder,
    handleOpenUrl,
    handleExternalOpenPaths,
    handleOpenRecent,
    handleOpenSaved,
    handleClearRecentPlaylists,
    handleManageSavedPlaylists,
    handleToggleSidebar,
    handleToggleReport,
    handleStartScan,
    pause,
    resume,
    cancel,
    openHistoryPanel,
    handleOpenSettings,
    handleOpenLog,
    checkForUpdates,
    settings,
    saveSettings,
  });

  // Keyboard shortcuts. Handlers are mirrored into a layout-synchronized ref
  // so the window listener registers once per platform change.
  const shortcutHandlersRef = useRef({
    handleOpen,
    handleOpenSettings,
    handleOpenLog,
    handleStartScan,
    cancel,
  });
  useLayoutEffect(() => {
    shortcutHandlersRef.current = {
      handleOpen,
      handleOpenSettings,
      handleOpenLog,
      handleStartScan,
      cancel,
    };
  }, [handleOpen, handleOpenSettings, handleOpenLog, handleStartScan, cancel]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const inputLikeTarget = isInputLikeTarget(e.target);
      const hasPrimaryModifier = isPrimaryModifierPressed(e, isMac) && !e.altKey;
      const lowerKey = e.key.toLowerCase();

      if (hasPrimaryModifier && !e.shiftKey && lowerKey === "o") {
        e.preventDefault();
        void shortcutHandlersRef.current.handleOpen();
      }
      if (hasPrimaryModifier && !e.shiftKey && lowerKey === "f") {
        if (searchInputRef.current) {
          e.preventDefault();
          searchInputRef.current.focus();
          searchInputRef.current.select();
        } else if (getStore().playlist !== null) {
          e.preventDefault();
          pendingSearchFocusRef.current = getStore().playlistSourceGeneration;
        }
      }
      if (hasPrimaryModifier && !e.shiftKey && (e.key === "," || e.code === "Comma")) {
        e.preventDefault();
        void shortcutHandlersRef.current.handleOpenSettings();
      }
      if (hasPrimaryModifier && (e.key === "/" || e.code === "Slash")) {
        e.preventDefault();
        getStore().setShowKeyboardShortcuts(true);
      }
      if (e.altKey && isPrimaryModifierPressed(e, isMac) && lowerKey === "l") {
        e.preventDefault();
        void shortcutHandlersRef.current.handleOpenLog();
      }
      if (
        !e.repeat &&
        !inputLikeTarget &&
        !hasPrimaryModifier &&
        !e.shiftKey &&
        !e.altKey &&
        lowerKey === "s"
      ) {
        e.preventDefault();
        if (isScanActive(getStore().scanState)) {
          void shortcutHandlersRef.current.cancel();
        } else {
          void shortcutHandlersRef.current.handleStartScan();
        }
        return;
      }
      if (!e.repeat && e.key === " " && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        if (inputLikeTarget) return;
        e.preventDefault();
        getStore().toggleLightboxOpen();
      }
      if (e.key === "Escape") {
        const state = getStore();
        if (state.lightboxOpen) {
          state.setLightboxOpen(false);
          return;
        }
        if (state.pendingPlaybackChannel) {
          state.setPendingPlaybackChannel(null);
          pendingArchivePlaybackRef.current = null;
          setPendingPlaybackReason(null);
          return;
        }
        if (state.openSourceDialogState) {
          state.setOpenSourceDialogState(null);
          return;
        }
        if (state.showKeyboardShortcuts) {
          state.setShowKeyboardShortcuts(false);
          return;
        }
        if (state.showHistory) {
          state.setShowHistory(false);
          return;
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isMac]);

  const handleTableProfilerRender = useCallback<ProfilerOnRenderCallback>(
    (id, phase, actualDuration, baseDuration) => {
      recordUiPerf({
        metric: "react.commit",
        valueMs: actualDuration,
        meta: {
          id,
          phase,
          baseDuration,
        },
      });
    },
    [],
  );
  usePlaybackAutoStop(selectedChannelIndex, playbackChannelIndex, stopStream);

  const headerPortalRef = useRef<HTMLDivElement>(null);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const tableProfilerEnabled =
    uiPerfEnabled() && (playlist?.channels.length ?? 0) <= TABLE_PROFILER_ROW_LIMIT;
  const channelTableElement = (
    <LazyFeature
      key={hasDispatcharrSource(playlist) ? "DispatcharrTable" : "ChannelTable"}
      loader={hasDispatcharrSource(playlist) ? dispatcharrTableLazy : channelTableLazy}
      featureName="ChannelTable"
      suspenseFallback={<div className="flex-1 min-h-0" />}
      componentProps={{
        onSelectChannel: handleSelectChannel,
        onOpenChannel: handlePlayInApp,
        onOpenExternal: handleOpenExternal,
        onScanSelected: handleScanSelected,
        isCasting,
        headerPortalRef: isMac ? headerPortalRef : undefined,
        toolbarHeight,
      }}
    />
  );
  const toolbarMeasureRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = toolbarMeasureRef.current;
    if (!el) return;
    const update = () => {
      const nextToolbarHeight = el.offsetHeight;
      setToolbarHeight((prev) => (prev === nextToolbarHeight ? prev : nextToolbarHeight));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const tableChromeStyle = isMac
    ? {
        marginInlineStart:
          selectedChannelIndex !== null && !sidebarHidden
            ? `var(--sidebar-width, ${sidebarWidth}px)`
            : undefined,
        marginInlineEnd:
          playlist && showReportPanel
            ? `var(--report-sidebar-width, ${reportSidebarWidth}px)`
            : undefined,
      }
    : undefined;

  return (
    <div ref={appShellRef} className="flex flex-col h-screen bg-surface">
      <ScanRuntimeEffects refreshHistory={refreshHistory} />
      {playbackActivated && (
        <LazyFeature
          key="PlaybackRuntime"
          loader={playbackRuntimeLazy}
          featureName="PlaybackRuntime"
          silent
          onError={handlePlaybackRuntimeLoadError}
          componentProps={{
            onPlaybackFailed: handlePlaybackRuntimeFailed,
            onPlaybackFinished: handlePlaybackRuntimeFinished,
            onSync: syncPlaybackRuntime,
            onDrain: drainQueuedCommands,
          }}
        />
      )}
      <div
        ref={toolbarMeasureRef}
        className={`relative z-20 ${isMac && playlist ? "glass-material bg-panel" : ""} ${isMac && !playlist ? "pb-4" : ""}`}
      >
        {isMac && !playlist && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
            <div className="absolute inset-0 glass-material bg-panel" />
          </div>
        )}
        <div className="relative z-10">
          <Toolbar
            onOpen={handleOpen}
            onOpenFolder={handleOpenFolder}
            onOpenUrl={handleOpenUrl}
            onOpenXtream={handleOpenXtream}
            onOpenDispatcharr={handleOpenDispatcharr}
            onSavePlaylist={handleSaveCurrentPlaylist}
            onManageSavedPlaylists={handleManageSavedPlaylists}
            onStartScan={handleStartScan}
            onPauseScan={pause}
            onResumeScan={resume}
            onStopScan={cancel}
            onOpenSettings={handleOpenSettings}
            onToggleReport={handleToggleReport}
            searchInputRef={searchInputRef}
            pendingSearchFocusRef={pendingSearchFocusRef}
          />
          {isMac && playlist && (
            <div className="flex flex-col" style={tableChromeStyle}>
              <div ref={headerPortalRef} />
              <FilterBar onApply={handleApplySourceFilter} variant="chrome" />
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col flex-1 min-h-0">
        {ffmpegWarning && (
          <div className="flex items-center gap-2 px-4 py-2.5 bg-yellow-500/10 border-b border-yellow-500/20 text-yellow-400 text-[13px]">
            <AlertTriangle className="w-4 h-4" />
            {t("banners.ffmpegMissing")}
          </div>
        )}
        <ScanPauseBanners />

        {isCasting && (selectedChannelIndex === null || sidebarHidden) && (
          <CastSessionBanner chromecast={chromecast} />
        )}

        <AppBanners
          onInstallUpdate={installUpdate}
          onScanRows={handleScanSelected}
          onReloadSource={reloadCurrentSource}
        />

        <div className="flex flex-col flex-1 min-h-0">
          <div className="flex flex-1 min-h-0 bg-content">
            {selectedChannelIndex !== null && !sidebarHidden && (
              <LazyFeature
                key="SelectedChannelSidebar"
                loader={selectedChannelSidebarLazy}
                featureName="SelectedChannelSidebar"
                suspenseFallback={
                  <div
                    className="relative border-e border-border-app bg-panel-muted shrink-0"
                    style={{ width: `var(--sidebar-width, ${sidebarWidth}px)` }}
                  />
                }
                componentProps={{
                  sidebarWidth,
                  onResizeStart: handleSidebarDragStart,
                  streamPlayer,
                  chromecast,
                  onPlayChannel: handlePlayInApp,
                  onPlayArchive: handleGuidePlayArchive,
                  onScanChannel: handleScanSelected,
                  onCaptureSample: handleCaptureSample,
                  onStopPlayer: handleStopPlayer,
                  onCastStart: handleCastStart,
                  onOpenExternal: handleOpenExternal,
                }}
              />
            )}
            <div className="flex flex-col flex-1 min-w-0">
              {!isMac && <FilterBar onApply={handleApplySourceFilter} />}
              {playlist ? (
                viewMode === "guide" ? (
                  <LazyFeature
                    key="GuideView"
                    loader={guideViewLazy}
                    featureName="GuideView"
                    suspenseFallback={<div className="flex-1 min-h-0" />}
                    componentProps={{
                      onPlayArchive: handleGuidePlayArchive,
                      onPlayLive: handlePlayInApp,
                      headerPortalRef: isMac ? headerPortalRef : undefined,
                    }}
                  />
                ) : tableProfilerEnabled ? (
                  <Profiler id="ChannelTable" onRender={handleTableProfilerRender}>
                    {channelTableElement}
                  </Profiler>
                ) : (
                  channelTableElement
                )
              ) : (
                <StartScreen
                  playlistLoading={playlistLoading}
                  playlistLoadProgress={playlistLoadProgress}
                  modKey={modKey}
                  recentPlaylists={recentPlaylists}
                  savedPlaylists={savedPlaylists}
                  onOpen={handleOpen}
                  onOpenFolder={handleOpenFolder}
                  onOpenUrl={handleOpenUrl}
                  onOpenXtream={handleOpenXtream}
                  onOpenDispatcharr={handleOpenDispatcharr}
                  onManageSavedPlaylists={handleManageSavedPlaylists}
                  onOpenSaved={handleOpenSaved}
                  onOpenRecent={handleOpenRecent}
                  onClearRecent={handleClearRecentPlaylists}
                />
              )}
            </div>

            {playlist && dispatcharrFind ? (
              <LazyFeature
                key="DispatcharrFindPanel"
                loader={dispatcharrFindPanelLazy}
                featureName="DispatcharrFindPanel"
                componentProps={EMPTY_COMPONENT_PROPS}
              />
            ) : (
              playlist &&
              showReportPanel && (
                <LazyFeature
                  key="PlaylistReportPanel"
                  loader={playlistReportPanelLazy}
                  featureName="PlaylistReportPanel"
                  componentProps={{
                    placement: "right",
                    widthPx: reportSidebarWidth,
                    onResizeStart: handleReportSidebarDragStart,
                    onClose: handleCloseReport,
                    onVerifyAllCompleted: handleVerifyAllCompleted,
                  }}
                />
              )
            )}
          </div>

          <StatsPanel />
          {postScanVerifyFailure && (
            <div
              className="flex items-center justify-between gap-2 px-4 py-2 border-t border-red-500/20 bg-red-500/10 text-[12px] text-red-400"
              title={postScanVerifyFailure.message}
            >
              <span>
                {t("toolbar.verify.label")}:{" "}
                {postScanVerifyFailure.kind === "blocked"
                  ? postScanVerifyFailure.message
                  : t("app.errorBoundary.title")}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (
                    postScanVerifyFailure.kind === "load" &&
                    postScanVerifyFailure.attempts >= 1
                  ) {
                    window.location.reload();
                    return;
                  }
                  const latest = getStore();
                  if (
                    latest.archiveProbeGeneration !== postScanVerifyFailure.expectedGeneration ||
                    latest.scanRunToken !== postScanVerifyFailure.expectedScanToken ||
                    isScanActive(latest.scanState)
                  ) {
                    setPostScanVerifyFailure(null);
                    return;
                  }
                  startPostScanVerification(
                    postScanVerifyFailure.expectedGeneration,
                    postScanVerifyFailure.expectedScanToken,
                    postScanVerifyFailure.kind === "load" ? postScanVerifyFailure.attempts + 1 : 0,
                  );
                }}
                className="px-2.5 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
              >
                {postScanVerifyFailure.kind === "load" && postScanVerifyFailure.attempts >= 1
                  ? t("banners.providerDown.reload")
                  : t("app.errorBoundary.tryAgain")}
              </button>
            </div>
          )}
          {archiveVerifyRunActive && (
            <LazyFeature
              key="ArchiveVerifyBar"
              loader={archiveVerifyBarLazy}
              featureName="ArchiveVerifyBar"
              suspenseFallback={
                <div className="flex items-center justify-between gap-3 px-4 py-2 border-t border-border-app bg-panel-subtle glass-material text-[12px]">
                  <span className="font-medium text-violet-300">{t("toolbar.verify.label")}</span>
                  <button
                    type="button"
                    onClick={cancelArchiveVerificationBridge}
                    className="shrink-0 rounded-md border border-border-app bg-btn px-2 py-0.5 text-[11px] text-text-primary hover:bg-btn-hover transition-colors"
                  >
                    {t("common.cancel")}
                  </button>
                </div>
              }
              errorFallback={(retry, _err, { attempt, reload }) => (
                <div className="flex items-center justify-between gap-3 px-4 py-2 border-t border-red-500/20 bg-red-500/10 text-[12px] text-red-400">
                  <span>
                    {t("toolbar.verify.label")}: {t("app.errorBoundary.title")}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={attempt > 0 ? reload : retry}
                      className="px-2.5 py-0.5 text-[11px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                    >
                      {attempt > 0
                        ? t("banners.providerDown.reload")
                        : t("app.errorBoundary.tryAgain")}
                    </button>
                    <button
                      type="button"
                      onClick={cancelArchiveVerificationBridge}
                      className="shrink-0 rounded-md border border-border-app bg-btn px-2 py-0.5 text-[11px] text-text-primary hover:bg-btn-hover transition-colors"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              )}
              componentProps={EMPTY_COMPONENT_PROPS}
            />
          )}
          <ProgressBar />
        </div>
      </div>

      {openSourceDialogState && (
        <Suspense fallback={null}>
          <OpenSourceDialog
            initialMode={openSourceDialogState.mode}
            initialUrl={openSourceDialogState.initialUrl}
            initialXtream={openSourceDialogState.initialXtream}
            initialStalker={openSourceDialogState.initialStalker}
            initialDispatcharr={openSourceDialogState.initialDispatcharr}
            onOpenUrl={openPlaylistUrlValue}
            onOpenXtream={openPlaylistXtreamValue}
            onOpenStalker={openPlaylistStalkerValue}
            convertSaved={openSourceDialogState.convertSaved ?? null}
            onOpenDispatcharr={(source, rememberSecrets) => {
              const convert = openSourceDialogState.convertSaved;
              return convert
                ? convertSavedPlaylistToDispatcharr(convert.id, source)
                : openPlaylistDispatcharrValue(source, rememberSecrets);
            }}
            onClose={() => getStore().setOpenSourceDialogState(null)}
          />
        </Suspense>
      )}

      {savedPlaylistsDialogOpen && (
        <Suspense fallback={null}>
          <SavedPlaylistsDialog
            playlists={savedPlaylists}
            onOpen={(id) => handleOpenSaved(id)}
            onEdit={(entry) => editSavedPlaylist(entry)}
            onDelete={(id) => void handleDeleteSavedPlaylistById(id)}
            onTestServers={(entry) => setSavedXtreamTestEntry(entry)}
            onClose={() => setSavedPlaylistsDialogOpen(false)}
          />
        </Suspense>
      )}

      {savedPlaylistEditorDraft && (
        <Suspense fallback={null}>
          <SavedPlaylistEditorDialog
            draft={savedPlaylistEditorDraft}
            onClose={() => setSavedPlaylistEditorDraft(null)}
            onSave={(draft) => void handleSavePlaylistDraft(draft)}
          />
        </Suspense>
      )}

      {savedXtreamTestEntry?.kind === "xtream" && (
        <Suspense fallback={null}>
          <ServerTestModal
            eyebrow="Xtream"
            initialServersText={savedXtreamTestEntry.servers.join("\n")}
            currentServer={savedXtreamTestEntry.preferred_server}
            runTest={(servers) =>
              testXtreamServers(
                servers,
                savedXtreamTestEntry.username,
                savedXtreamTestEntry.password ?? "",
              )
            }
            onSelectServer={(server) => {
              setSavedXtreamTestEntry(null);
              void handlePreferSavedXtreamServer(savedXtreamTestEntry, server);
            }}
            onClose={() => setSavedXtreamTestEntry(null)}
          />
        </Suspense>
      )}

      {languageSuggestion && settingsHydrated && languageSetting === null && (
        <Suspense fallback={null}>
          <LanguagePromptDialog suggestion={languageSuggestion} />
        </Suspense>
      )}

      {showKeyboardShortcuts && (
        <Suspense fallback={null}>
          <KeyboardShortcutsDialog
            modifierLabel={modKey}
            onClose={() => getStore().setShowKeyboardShortcuts(false)}
          />
        </Suspense>
      )}

      {showHistory && playlist && (
        <Suspense fallback={null}>
          <HistoryPanel
            playlistName={playlist.file_name}
            onRefresh={() => {
              void refreshHistory();
            }}
            onClear={() => {
              void handleClearHistory();
            }}
            onClose={() => getStore().setShowHistory(false)}
          />
        </Suspense>
      )}

      {isDragOver && (
        <div className="fixed inset-0 z-40 pointer-events-none">
          <div className="absolute inset-0 bg-blue-500/12 backdrop-blur-[1px]" />
          <div className="absolute inset-0 flex items-center justify-center px-4">
            <div className="rounded-2xl border-2 border-dashed border-blue-400/70 bg-overlay/90 px-8 py-6 text-center shadow-2xl">
              <p className="text-[11px] uppercase tracking-[0.08em] text-blue-300 mb-1">
                {t("app.dropOverlay.title")}
              </p>
              <p className="text-[16px] font-semibold text-text-primary">
                {t("app.dropOverlay.hint")}
              </p>
            </div>
          </div>
        </div>
      )}

      {pendingPlaybackChannel && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="w-full max-w-xl rounded-xl border border-border-app bg-overlay p-5 shadow-2xl">
            <h2 className="text-[16px] font-semibold mb-2">
              {pendingPlaybackReason === "archive_probe"
                ? t("app.pendingPlayback.archiveProbeTitle")
                : pendingPlaybackReason === "sample_capture"
                  ? t("app.pendingPlayback.sampleCaptureTitle")
                  : t("app.pendingPlayback.scanTitle")}
            </h2>
            <p className="text-[14px] text-text-secondary leading-relaxed">
              {pendingPlaybackReason === "archive_probe"
                ? t("app.pendingPlayback.archiveProbeBody")
                : pendingPlaybackReason === "sample_capture"
                  ? t("app.pendingPlayback.sampleCaptureBody")
                  : t("app.pendingPlayback.scanBody")}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                onClick={() => {
                  getStore().setPendingPlaybackChannel(null);
                  pendingArchivePlaybackRef.current = null;
                  setPendingPlaybackReason(null);
                }}
                className="macos-btn px-3 py-2 min-h-9 text-[13px] bg-btn hover:bg-btn-hover rounded-md"
                type="button"
              >
                {t("common.cancel")}
              </button>
              {pendingPlaybackReason === "scan" && (
                <button
                  onClick={handleProceedPlayback}
                  className="macos-btn macos-btn-primary px-3 py-2 min-h-9 text-[13px] font-medium bg-blue-600 hover:bg-blue-500 rounded-md"
                  type="button"
                >
                  {t("app.pendingPlayback.proceed")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
