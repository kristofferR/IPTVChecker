import { Cast, CircleAlert, Download, ExternalLink, Info, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { UseChromecastResult } from "../hooks/useChromecast";
import { dismissUpdateNotice } from "../hooks/useUpdateCheck";
import { formatCount, t } from "../i18n";
import type { ArchiveDownload } from "../lib/archiveDownload";
import { dispatcharrServerOfProxyPlaylist, hasDispatcharrSource } from "../lib/dispatcharrMeta";
import { errorToString } from "../lib/errors";
import { formatBytes, formatNumber } from "../lib/format";
import { createRetryableLazy } from "../lib/lazyWithRetry";
import { isScanActive } from "../lib/scanState";
import { validateSourceFilterPattern } from "../lib/sourceFilter";
import type { XtreamAccountInfo } from "../lib/types";
import {
  isManualInstall,
  updateActionLabel,
  updateBannerMessage,
  updateConfirmMessage,
} from "../lib/updateState";
import { countRefusedChannels, formatAccountDate, isUnusableAccount } from "../lib/xtreamAccount";
import { useAppStore } from "../store";
import { LazyFeature } from "./FeatureErrorBoundary";

// Non-reactive store access for writes inside callbacks/effects.
const getStore = () => useAppStore.getState();

/** Keep a surviving cast stoppable without selecting or redirecting a channel. */
export function CastSessionBanner({ chromecast }: { chromecast: UseChromecastResult }) {
  return (
    <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-500/10 border-b border-blue-500/20 text-blue-400 text-[13px]">
      <Cast className="w-4 h-4 shrink-0" />
      <span className="flex-1">{t("cast.casting")}</span>
      <button
        type="button"
        onClick={() => {
          void chromecast.stop().catch((error: unknown) => {
            getStore().setMenuInfo(errorToString(error));
          });
        }}
        className="rounded border border-blue-400/30 px-2.5 py-1 hover:bg-blue-500/15 transition-colors"
      >
        {t("cast.stopCasting")}
      </button>
    </div>
  );
}

const dispatcharrProviderDownBannersLazy = createRetryableLazy(
  () => import("./DispatcharrProviderDownBanners"),
);

async function requestCancelArchiveDownload(id: string): Promise<void> {
  const { cancelArchiveDownload } = await import("../lib/archiveDownload");
  await cancelArchiveDownload(id);
}

const CONVERT_DISMISSED_KEY = "dispatcharr-convert-dismissed";

function readConvertDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CONVERT_DISMISSED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((value) => typeof value === "string") : [];
  } catch {
    return [];
  }
}

/** Offers to turn a Dispatcharr M3U export into a native Dispatcharr source,
 *  replacing the saved playlist when it came from one. Dismissal sticks per
 *  source. */
function DispatcharrConvertBanner() {
  const playlist = useAppStore((s) => s.playlist);
  // Converting replaces the whole source, so judge the unfiltered one: a
  // source filter or Hide VOD can hide the channels that make it mixed.
  const fullSource = useAppStore((s) => s.cachedSourcePreview ?? s.playlist);
  const savedPlaylists = useAppStore((s) => s.savedPlaylists);
  const server = useMemo(() => dispatcharrServerOfProxyPlaylist(fullSource), [fullSource]);
  const [dismissed, setDismissed] = useState(readConvertDismissed);
  const sourceKey = playlist?.source_identity ?? playlist?.file_path ?? "";
  if (!server || dismissed.includes(sourceKey)) return null;

  const saved = savedPlaylists.find((entry) => entry.id === playlist?.saved_playlist_id);
  const convert = () =>
    getStore().setOpenSourceDialogState({
      mode: "dispatcharr",
      initialUrl: "",
      initialXtream: null,
      initialStalker: null,
      initialDispatcharr: { server },
      convertSaved: saved ? { id: saved.id, name: saved.display_name } : null,
    });
  const dismiss = () => {
    const next = [...dismissed, sourceKey];
    localStorage.setItem(CONVERT_DISMISSED_KEY, JSON.stringify(next));
    setDismissed(next);
  };

  return (
    <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-500/10 border-b border-blue-500/20 text-blue-400 text-[13px]">
      <Info className="w-4 h-4" />
      <span className="flex-1">{t("banners.dispatcharrConvert.message")}</span>
      <button
        type="button"
        onClick={convert}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-blue-400/30 hover:bg-blue-500/15 transition-colors"
      >
        {t("banners.dispatcharrConvert.convert")}
      </button>
      <button
        onClick={dismiss}
        className="p-1 hover:bg-blue-500/20 rounded transition-colors"
        type="button"
        aria-label={t("banners.dispatcharrConvert.dismiss")}
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

function xtreamAccountMessage(account: XtreamAccountInfo): string | null {
  const expires = account.expires_at_epoch;
  switch (account.state) {
    case "ok":
      return null;
    case "expiring_soon":
      return expires
        ? t("banners.xtreamAccount.expiringSoon", { date: formatAccountDate(expires) })
        : null;
    case "expired":
      return expires
        ? t("banners.xtreamAccount.expired", { date: formatAccountDate(expires) })
        : t("banners.xtreamAccount.expiredUndated");
    case "disabled":
      return t("banners.xtreamAccount.disabled", { status: account.status ?? "" });
    case "rejected":
      return t("banners.xtreamAccount.rejected");
  }
}

/** Warns when the open playlist's Xtream account has expired, been disabled
 *  or rejected, or expires within a week. After a scan it also says when the
 *  account explains why most channels were refused. Dismissal lasts until
 *  the source is opened again. */
function XtreamAccountBanner() {
  const account = useAppStore((s) => s.playlist?.xtream_account_info ?? null);
  const unusable = account != null && isUnusableAccount(account.state);
  // Gate resultChunks subscription while scanning or when account is usable
  // so scan flushes never re-render this banner unnecessarily.
  const resultChunks = useAppStore((s) =>
    unusable && !isScanActive(s.scanState) ? s.resultChunks : null,
  );
  const [dismissed, setDismissed] = useState<XtreamAccountInfo | null>(null);
  const refusals = useMemo(
    () => (unusable && resultChunks ? countRefusedChannels(resultChunks) : null),
    [unusable, resultChunks],
  );
  const message = account && dismissed !== account ? xtreamAccountMessage(account) : null;
  if (!account || !message) return null;

  const explainsScan =
    refusals != null && refusals.refused > 0 && refusals.refused * 2 >= refusals.checked;
  const tone = unusable
    ? "bg-red-500/10 border-red-500/20 text-red-400"
    : "bg-amber-500/10 border-amber-500/20 text-amber-400";
  return (
    <div className={`flex items-center gap-2 px-4 py-2.5 border-b text-[13px] ${tone}`}>
      <CircleAlert className="w-4 h-4 shrink-0" />
      <span className="flex-1 min-w-0">
        {message}
        {explainsScan &&
          ` ${t("banners.xtreamAccount.refused", {
            refused: formatCount(refusals.refused),
            count: refusals.checked,
          })}`}
      </span>
      <button
        onClick={() => setDismissed(account)}
        className="p-1 hover:bg-white/10 rounded transition-colors"
        type="button"
        aria-label={t("banners.xtreamAccount.dismiss")}
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

/** Shared banner auto-dismiss shape: whenever `value` becomes truthy, run
 *  `onShow` (optional) and schedule `dismiss` after `timeoutMs`. */
function useAutoDismiss(
  value: unknown,
  timeoutMs: number,
  dismiss: () => void,
  onShow?: () => void,
  enabled = true,
) {
  useEffect(() => {
    if (!value || !enabled) return;
    onShow?.();
    const timer = setTimeout(dismiss, timeoutMs);
    return () => clearTimeout(timer);
    // Callbacks are stable store writes; only the banner value and dismissal policy re-arm it.
  }, [value, enabled]);
}

function downloadLabel(download: ArchiveDownload): string {
  return download.title ? `${download.title} (${download.channelName})` : download.channelName;
}

/** One banner per recording: progress while running, then the outcome until dismissed. */
function ArchiveDownloadBanner({ download }: { download: ArchiveDownload }) {
  const dismiss = () => getStore().removeArchiveDownload(download.id);
  useAutoDismiss(download.status === "done", 12_000, dismiss);
  if (download.status === "running") {
    const percent = Math.min(
      100,
      Math.round((download.outTimeS / Math.max(1, download.durationS)) * 100),
    );
    return (
      <div className="flex items-center gap-3 px-4 py-2 bg-violet-500/10 border-b border-violet-500/20 text-violet-300 text-[13px]">
        <Download className="w-4 h-4 shrink-0" />
        <span className="min-w-0 truncate">
          {t("banners.recording.progress", { title: downloadLabel(download) })}
        </span>
        <div className="flex-1 h-1.5 min-w-16 rounded-full bg-violet-500/20 overflow-hidden">
          <div className="h-full bg-violet-400 rounded-full" style={{ width: `${percent}%` }} />
        </div>
        <span className="tabular-nums shrink-0 text-violet-200">
          {formatNumber(percent / 100, { style: "percent" })} · {formatBytes(download.bytes)}
        </span>
        <button
          onClick={() => void requestCancelArchiveDownload(download.id)}
          className="shrink-0 rounded border border-violet-400/40 px-2 py-0.5 text-[12px] hover:bg-violet-500/20 transition-colors"
          type="button"
        >
          {t("common.cancel")}
        </button>
      </div>
    );
  }
  const tone =
    download.status === "done"
      ? "bg-green-500/10 border-green-500/20 text-green-400"
      : download.status === "failed"
        ? "bg-red-500/10 border-red-500/20 text-red-400"
        : "bg-panel-muted border-border-subtle text-text-secondary";
  const message =
    download.status === "done"
      ? t("banners.recording.saved", { title: downloadLabel(download), path: download.path })
      : download.status === "failed"
        ? t("banners.recording.failed", {
            title: downloadLabel(download),
            error: download.error ?? t("banners.recording.unknownError"),
          })
        : t("banners.recording.cancelled", { title: downloadLabel(download) });
  return (
    <div className={`flex items-center gap-2 px-4 py-2 border-b text-[13px] ${tone}`}>
      <span className="flex-1 min-w-0 truncate" title={message}>
        {message}
      </span>
      <button
        onClick={dismiss}
        className="p-1 rounded hover:bg-white/10 transition-colors"
        type="button"
        aria-label={t("banners.recording.dismiss")}
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

interface AppBannersProps {
  /** Installs the discovered update, or opens the distribution's update page
   *  for package-manager-owned installations. */
  onInstallUpdate: () => void | Promise<void>;
  /** Scans the given rows (a provider account's streams). */
  onScanRows: (indices: number[]) => void;
  /** Loads the current source again, for stream URLs a refresh changed. */
  onReloadSource: () => void;
}

/** Error/info banners shown under the toolbar, with optional auto-dismiss
 *  timers. The update banner is always persistent. */
export function AppBanners({ onInstallUpdate, onScanRows, onReloadSource }: AppBannersProps) {
  const scanError = useAppStore((s) => s.scanError);
  const errorDismissed = useAppStore((s) => s.errorDismissed);
  const playbackError = useAppStore((s) => s.playbackError);
  const playlistOpenError = useAppStore((s) => s.playlistOpenError);
  const scanInputError = useAppStore((s) => s.scanInputError);
  const menuInfo = useAppStore((s) => s.menuInfo);
  const menuInfoPersistent = useAppStore((s) => s.menuInfoPersistent);
  const updateNotice = useAppStore((s) => s.updateNotice);
  const updatePhase = useAppStore((s) => s.updatePhase);
  const appVersion = useAppStore((s) => s.appVersion);
  const channelSearch = useAppStore((s) => s.channelSearch);
  const archiveDownloads = useAppStore((s) => s.archiveDownloads);
  const hasDispatcharr = useAppStore((s) => hasDispatcharrSource(s.playlist, s.resultChunks));
  const channelSearchError = useMemo(
    () => validateSourceFilterPattern(channelSearch),
    [channelSearch],
  );

  // Auto-dismiss error banner after 10 seconds
  useAutoDismiss(
    scanError,
    10000,
    () => getStore().setErrorDismissed(true),
    () => getStore().setErrorDismissed(false),
  );
  useAutoDismiss(playbackError, 10000, () => getStore().setPlaybackError(null));
  useAutoDismiss(playlistOpenError, 10000, () => getStore().setPlaylistOpenError(null));
  useAutoDismiss(scanInputError, 8000, () => getStore().setScanInputError(null));
  useAutoDismiss(
    menuInfo,
    8000,
    () => getStore().setMenuInfo(null),
    undefined,
    !menuInfoPersistent,
  );

  // Clear any stale scan-input error once the source filter becomes valid.
  useEffect(() => {
    if (!channelSearchError) {
      getStore().setScanInputError(null);
    }
  }, [channelSearchError]);

  return (
    <>
      {Object.values(archiveDownloads).map((download) => (
        <ArchiveDownloadBanner key={download.id} download={download} />
      ))}
      {scanError && !errorDismissed && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-red-500/10 border-b border-red-500/20 text-red-400 text-[13px]">
          <span className="flex-1">{scanError}</span>
          <button
            onClick={() => getStore().setErrorDismissed(true)}
            className="p-1 hover:bg-red-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.dismissScanError")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {playbackError && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-red-500/10 border-b border-red-500/20 text-red-400 text-[13px]">
          <span className="flex-1">{playbackError}</span>
          <button
            onClick={() => getStore().setPlaybackError(null)}
            className="p-1 hover:bg-red-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.dismissPlaybackError")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {playlistOpenError && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-red-500/10 border-b border-red-500/20 text-red-400 text-[13px]">
          <span className="flex-1">{playlistOpenError}</span>
          <button
            onClick={() => getStore().setPlaylistOpenError(null)}
            className="p-1 hover:bg-red-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.dismissPlaylistError")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {scanInputError && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-red-500/10 border-b border-red-500/20 text-red-400 text-[13px]">
          <span className="flex-1">{scanInputError}</span>
          <button
            onClick={() => getStore().setScanInputError(null)}
            className="p-1 hover:bg-red-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.dismissInputError")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <XtreamAccountBanner />
      <DispatcharrConvertBanner />
      {hasDispatcharr && (
        <LazyFeature
          loader={dispatcharrProviderDownBannersLazy}
          featureName="DispatcharrProviderDownBanners"
          errorFallback={(retry, _err, { attempt, reload }) => (
            <div className="flex items-center justify-between gap-2 px-4 py-2 bg-red-500/10 border-b border-red-500/20 text-red-400 text-[12px]">
              <span>{t("app.errorBoundary.title")}</span>
              <button
                type="button"
                onClick={attempt > 0 ? reload : retry}
                className="px-2.5 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
              >
                {attempt > 0 ? t("banners.providerDown.reload") : t("app.errorBoundary.tryAgain")}
              </button>
            </div>
          )}
          componentProps={{ onRescan: onScanRows, onReload: onReloadSource }}
        />
      )}

      {menuInfo && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-500/10 border-b border-blue-500/20 text-blue-400 text-[13px]">
          <Info className="w-4 h-4" />
          <span className="flex-1">{menuInfo}</span>
          <button
            onClick={() => getStore().setMenuInfo(null)}
            className="p-1 hover:bg-blue-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.dismissNotification")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {updateNotice && (
        <div className="flex items-center gap-2 px-4 py-2.5 bg-emerald-500/10 border-b border-emerald-500/20 text-emerald-300 text-[13px]">
          <span className="flex-1">{updateBannerMessage(updateNotice, appVersion)}</span>
          <button
            type="button"
            disabled={updatePhase === "installing"}
            onClick={() => {
              if (!window.confirm(updateConfirmMessage(updateNotice))) return;
              void onInstallUpdate();
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-emerald-400/30 hover:bg-emerald-500/15 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {updateActionLabel(updateNotice, updatePhase)}
            {isManualInstall(updateNotice.installMode) ? (
              <ExternalLink className="w-3.5 h-3.5 rtl:-scale-x-100" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            onClick={dismissUpdateNotice}
            className="p-1 hover:bg-emerald-500/20 rounded transition-colors"
            type="button"
            aria-label={t("banners.update.dismiss")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </>
  );
}
