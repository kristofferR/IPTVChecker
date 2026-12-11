import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  BarChart3,
  BookmarkPlus,
  ChevronDown,
  Download,
  Folder,
  FolderOpen,
  History,
  KeyRound,
  Library,
  Link2,
  Network,
  Pause,
  Play,
  Radar,
  Settings,
  Square,
} from "lucide-react";
import { memo, type PointerEvent, useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { createRetryableLazy } from "../lib/lazyWithRetry";
import { useAppStore } from "../store";
import { LazyFeature } from "./FeatureErrorBoundary";
import {
  SFChevronDown,
  SFClockArrow,
  SFDocumentViewfinder,
  SFFolder,
  SFGearshape,
  SFLink,
  SFPauseFill,
  SFPlayFill,
  SFSquareArrowUp,
  SFStopFill,
} from "./SFSymbols";
import type { ToolbarProps } from "./ToolbarFull";

const toolbarFullLazy = createRetryableLazy(() => import("./ToolbarFull"));

export function preloadToolbar(): void {
  void toolbarFullLazy.preload();
}

const toolbarBtn =
  "flex items-center gap-2 px-3 py-1.5 min-h-9 text-[14px] rounded-md toolbar-btn disabled:opacity-40 disabled:pointer-events-none";

const toolbarBtnText =
  "flex flex-col items-center justify-center gap-1 px-3 py-1.5 min-h-[3.15rem] text-[11px] leading-none text-center whitespace-nowrap rounded-md toolbar-btn disabled:opacity-40 disabled:pointer-events-none";

const toolbarBtnMac =
  "flex items-center justify-center px-3 py-[6px] toolbar-btn disabled:opacity-40 disabled:pointer-events-none";

const toolbarBtnMacText =
  "flex flex-col items-center justify-center gap-1 px-3 py-[6px] min-h-[3.05rem] text-[11px] leading-none text-center whitespace-nowrap toolbar-btn disabled:opacity-40 disabled:pointer-events-none";

const dragIgnoreSelector =
  "button, input, textarea, select, a, [role='button'], [contenteditable='true'], [data-no-window-drag]";

/**
 * Cold StartScreen toolbar: renders the exact same top bar (Open menu,
 * Saved Playlists, Settings, and disabled Scan/Save/Export/Report/History
 * buttons) without pulling `filters.ts`, `archiveVerification.ts`,
 * `ExportMenu`, or Dispatcharr helpers into the initial cold-start bundle.
 */
const StartScreenToolbar = memo(function StartScreenToolbar({
  onOpen,
  onOpenFolder,
  onOpenUrl,
  onOpenXtream,
  onOpenDispatcharr,
  onManageSavedPlaylists,
  onPauseScan,
  onResumeScan,
  onStopScan,
  onOpenSettings,
  onRetryToolbar,
  retryToolbarLabel,
}: Pick<
  ToolbarProps,
  | "onOpen"
  | "onOpenFolder"
  | "onOpenUrl"
  | "onOpenXtream"
  | "onOpenDispatcharr"
  | "onManageSavedPlaylists"
  | "onPauseScan"
  | "onResumeScan"
  | "onStopScan"
  | "onOpenSettings"
> & {
  onRetryToolbar?: () => void;
  retryToolbarLabel?: string;
}) {
  const platform = useAppStore((s) => s.platform);
  const showHeaderButtonText = useAppStore((s) => s.settings.show_header_button_text);
  const scanState = useAppStore((s) => s.scanState);
  const openMenuRef = useRef<HTMLDivElement | null>(null);
  const [openMenuVisible, setOpenMenuVisible] = useState(false);

  const isMac = platform === "macos";
  const useWindowDragRegion = platform !== "linux";
  const showButtonText = showHeaderButtonText;
  const scanning = scanState === "scanning";
  const paused = scanState === "paused";
  const cancelling = scanState === "cancelling";
  const inScanSession = scanning || paused || cancelling;

  useEffect(() => {
    if (!openMenuVisible) return;
    const handlePointerDownOutside = (event: MouseEvent) => {
      if (openMenuRef.current && !openMenuRef.current.contains(event.target as Node)) {
        setOpenMenuVisible(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenMenuVisible(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDownOutside);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [openMenuVisible]);

  const IconOpen = isMac ? SFDocumentViewfinder : FolderOpen;
  const IconChevron = isMac ? SFChevronDown : ChevronDown;
  const IconFolder = isMac ? SFFolder : Folder;
  const IconLink = isMac ? SFLink : Link2;
  const IconExport = isMac ? SFSquareArrowUp : Download;
  const IconSettings = isMac ? SFGearshape : Settings;
  const IconHistory = isMac ? SFClockArrow : History;
  const IconPlay = isMac ? SFPlayFill : Play;
  const IconPause = isMac ? SFPauseFill : Pause;
  const IconStop = isMac ? SFStopFill : Square;

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!useWindowDragRegion) return;
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(dragIgnoreSelector)) return;
    void getCurrentWindow().startDragging();
  };

  const handleOpenAction = (action: "file" | "folder" | "url" | "xtream" | "dispatcharr") => {
    setOpenMenuVisible(false);
    if (action === "file") {
      onOpen();
      return;
    }
    if (action === "folder") {
      onOpenFolder();
      return;
    }
    if (action === "xtream") {
      onOpenXtream();
      return;
    }
    if (action === "dispatcharr") {
      onOpenDispatcharr();
      return;
    }
    onOpenUrl();
  };

  useEffect(() => {
    if (inScanSession) {
      setOpenMenuVisible(false);
    }
  }, [inScanSession]);

  const dragRegionAttr = useWindowDragRegion ? true : undefined;
  const btn = showButtonText
    ? isMac
      ? toolbarBtnMacText
      : toolbarBtnText
    : isMac
      ? toolbarBtnMac
      : `${toolbarBtn} justify-center px-2.5`;
  const btnWithOptionalText = (extraClasses = "") => `${btn} ${extraClasses}`.trim();
  const toolbarSurface = isMac ? "" : "bg-panel";
  const toolbarHorizontalPadding = isMac
    ? "pl-[var(--toolbar-pl)] pr-[var(--toolbar-pr,0.75rem)]"
    : "ps-[var(--toolbar-pl)] pe-3";

  return (
    <div
      onPointerDown={handlePointerDown}
      data-tauri-drag-region={dragRegionAttr}
      className={`relative toolbar-layout ${toolbarSurface}`}
    >
      <div
        data-tauri-drag-region={dragRegionAttr}
        className={`toolbar-actions flex flex-wrap items-center pt-[var(--toolbar-pt)] pb-1 ${toolbarHorizontalPadding} ${isMac ? "gap-3" : "gap-1.5"}`}
      >
        <div
          className={
            isMac
              ? "toolbar-group toolbar-group-prominent -ml-[calc(var(--toolbar-pl)-0.75rem)] rtl:ml-0 me-2"
              : "flex items-center gap-1.5"
          }
        >
          {inScanSession ? (
            <div className="relative flex items-center gap-1.5" data-no-window-drag>
              {cancelling ? (
                <button
                  type="button"
                  disabled
                  className={btnWithOptionalText("toolbar-btn-stop")}
                  title={t("toolbar.scan.stopping")}
                  aria-label={t("toolbar.scan.stopping")}
                >
                  <IconStop className="w-[22px] h-[22px]" />
                  {showButtonText && t("toolbar.scan.stoppingShort")}
                </button>
              ) : (
                <>
                  {scanning ? (
                    <button
                      type="button"
                      onClick={onPauseScan}
                      className={btnWithOptionalText()}
                      title={t("toolbar.scan.pause")}
                      aria-label={t("toolbar.scan.pause")}
                    >
                      <IconPause className="w-[22px] h-[22px]" />
                      {showButtonText && t("toolbar.scan.pauseShort")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onResumeScan}
                      className={btnWithOptionalText("toolbar-btn-primary")}
                      title={t("toolbar.scan.resume")}
                      aria-label={t("toolbar.scan.resume")}
                    >
                      <IconPlay className="w-[22px] h-[22px]" />
                      {showButtonText && t("toolbar.scan.resumeShort")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onStopScan}
                    className={btnWithOptionalText("toolbar-btn-stop")}
                    title={t("toolbar.scan.stop")}
                    aria-label={t("toolbar.scan.stop")}
                  >
                    <IconStop className="w-[22px] h-[22px]" />
                    {showButtonText && t("toolbar.scan.stopShort")}
                  </button>
                </>
              )}
            </div>
          ) : (
            <div className="relative flex items-center" data-no-window-drag>
              <button
                type="button"
                disabled
                title={t("toolbar.scan.scan")}
                className={btnWithOptionalText("toolbar-btn-primary")}
                aria-label={t("toolbar.scan.scan")}
              >
                <Radar className="w-[22px] h-[22px]" />
                {showButtonText && t("toolbar.scan.scan")}
              </button>
            </div>
          )}
        </div>

        <div className={isMac ? "toolbar-group" : "flex items-center gap-1.5"}>
          <div className="relative" ref={openMenuRef} data-no-window-drag>
            <button
              type="button"
              disabled={inScanSession}
              onClick={() => {
                if (!inScanSession) setOpenMenuVisible((visible) => !visible);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (!inScanSession) setOpenMenuVisible(true);
              }}
              className={btnWithOptionalText("gap-1.5")}
              title={t("toolbar.open.title")}
              aria-label={t("toolbar.open.title")}
              aria-haspopup="menu"
              aria-expanded={openMenuVisible}
            >
              <IconOpen className="w-[22px] h-[22px]" />
              {showButtonText ? (
                <span className="inline-flex items-center gap-1 leading-none">
                  <span>{t("common.open")}</span>
                  <IconChevron className="h-3 w-3 opacity-70" />
                </span>
              ) : (
                <IconChevron className="h-3.5 w-3.5 opacity-70" />
              )}
            </button>

            {openMenuVisible && (
              <div
                className={
                  isMac
                    ? "macos-popover absolute start-0 top-full mt-1 z-50 w-52 rounded-lg border border-border-app bg-dropdown py-1 shadow-xl backdrop-blur-xl"
                    : "absolute start-0 top-full mt-1 z-50 w-52 rounded-lg border border-border-app bg-dropdown/95 p-1.5 shadow-xl backdrop-blur-xl"
                }
                role="menu"
                aria-label={t("toolbar.open.menuLabel")}
              >
                <button
                  type="button"
                  onClick={() => handleOpenAction("file")}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-[13px] text-text-primary transition-colors hover:bg-btn-hover"
                  role="menuitem"
                >
                  <IconOpen className="h-4 w-4 shrink-0" />
                  <span>{t("toolbar.open.file")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAction("folder")}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-[13px] text-text-primary transition-colors hover:bg-btn-hover"
                  role="menuitem"
                >
                  <IconFolder className="h-4 w-4 shrink-0" />
                  <span>{t("toolbar.open.folder")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAction("url")}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-[13px] text-text-primary transition-colors hover:bg-btn-hover"
                  role="menuitem"
                >
                  <IconLink className="h-4 w-4 shrink-0" />
                  <span>{t("toolbar.open.url")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAction("xtream")}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-[13px] text-text-primary transition-colors hover:bg-btn-hover"
                  role="menuitem"
                >
                  <KeyRound className="h-4 w-4 shrink-0" />
                  <span>{t("toolbar.open.xtream")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAction("dispatcharr")}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-[13px] text-text-primary transition-colors hover:bg-btn-hover"
                  role="menuitem"
                >
                  <Network className="h-4 w-4 shrink-0" />
                  <span>{t("toolbar.open.dispatcharr")}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <div className={isMac ? "toolbar-group" : "flex items-center gap-1.5"}>
          <button
            type="button"
            disabled
            className={btnWithOptionalText()}
            title={t("toolbar.savePlaylist")}
            aria-label={t("toolbar.savePlaylist")}
          >
            <BookmarkPlus className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.saveShort")}
          </button>

          <button
            type="button"
            onClick={onManageSavedPlaylists}
            className={btnWithOptionalText()}
            title={t("toolbar.savedPlaylists")}
            aria-label={t("toolbar.savedPlaylists")}
          >
            <Library className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.savedShort")}
          </button>
        </div>

        <div
          className={`${isMac ? "toolbar-group" : "flex items-center gap-1.5"} ms-auto shrink-0`}
        >
          <div className="relative">
            <button
              type="button"
              disabled
              title={t("exportMenu.button")}
              className={
                showButtonText
                  ? isMac
                    ? "flex flex-col items-center justify-center gap-1 px-3 py-[6px] min-h-[3.05rem] text-[11px] leading-none text-center whitespace-nowrap toolbar-btn disabled:opacity-40 disabled:pointer-events-none"
                    : "flex flex-col items-center justify-center gap-1 px-3 py-1.5 min-h-[3.15rem] text-[11px] leading-none text-center whitespace-nowrap rounded-md toolbar-btn disabled:opacity-40 disabled:pointer-events-none"
                  : isMac
                    ? "flex items-center justify-center px-3 py-[6px] toolbar-btn disabled:opacity-40 disabled:pointer-events-none"
                    : "flex items-center justify-center px-2.5 py-1.5 min-h-9 text-[14px] rounded-md toolbar-btn disabled:opacity-40 disabled:pointer-events-none"
              }
              aria-label={t("exportMenu.button")}
            >
              <IconExport className={isMac ? "w-[22px] h-[22px]" : "w-4 h-4"} />
              {showButtonText && (
                <span className="inline-flex items-center gap-1 leading-none">
                  <span>{t("exportMenu.button")}</span>
                  <IconChevron className="h-3 w-3" />
                </span>
              )}
            </button>
          </div>

          <button
            type="button"
            disabled
            className={btnWithOptionalText()}
            title={t("toolbar.showReport")}
            aria-label={t("toolbar.showReport")}
          >
            <BarChart3 className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.report")}
          </button>

          <button
            type="button"
            disabled
            className={btnWithOptionalText()}
            title={t("toolbar.history")}
            aria-label={t("toolbar.history")}
          >
            <IconHistory className="w-[22px] h-[22px] rtl:-scale-x-100" />
            {showButtonText && t("toolbar.history")}
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className={btnWithOptionalText("min-w-9")}
            title={t("toolbar.settings")}
            aria-label={t("toolbar.settings")}
          >
            <IconSettings className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.settings")}
          </button>

          {onRetryToolbar && (
            <button
              type="button"
              onClick={onRetryToolbar}
              className="px-2.5 py-1 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
            >
              {retryToolbarLabel ?? t("app.errorBoundary.tryAgain")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export const Toolbar = memo(function Toolbar(props: ToolbarProps) {
  const hasPlaylist = useAppStore((s) => s.playlist !== null);
  const fallback = (
    <StartScreenToolbar
      onOpen={props.onOpen}
      onOpenFolder={props.onOpenFolder}
      onOpenUrl={props.onOpenUrl}
      onOpenXtream={props.onOpenXtream}
      onOpenDispatcharr={props.onOpenDispatcharr}
      onManageSavedPlaylists={props.onManageSavedPlaylists}
      onPauseScan={props.onPauseScan}
      onResumeScan={props.onResumeScan}
      onStopScan={props.onStopScan}
      onOpenSettings={props.onOpenSettings}
    />
  );

  if (!hasPlaylist) {
    return fallback;
  }

  return (
    <LazyFeature
      loader={toolbarFullLazy}
      componentProps={props}
      featureName="ToolbarFull"
      suspenseFallback={fallback}
      errorFallback={(retry, _error, { attempt, reload }) => {
        const useReload = attempt >= 1;
        return (
          <StartScreenToolbar
            onOpen={props.onOpen}
            onOpenFolder={props.onOpenFolder}
            onOpenUrl={props.onOpenUrl}
            onOpenXtream={props.onOpenXtream}
            onOpenDispatcharr={props.onOpenDispatcharr}
            onManageSavedPlaylists={props.onManageSavedPlaylists}
            onPauseScan={props.onPauseScan}
            onResumeScan={props.onResumeScan}
            onStopScan={props.onStopScan}
            onOpenSettings={props.onOpenSettings}
            onRetryToolbar={useReload ? reload : retry}
            retryToolbarLabel={
              useReload ? t("banners.providerDown.reload") : t("app.errorBoundary.tryAgain")
            }
          />
        );
      }}
    />
  );
});
