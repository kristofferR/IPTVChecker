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
  Loader2,
  Network,
  Pause,
  Play,
  Radar,
  Search,
  Settings,
  Square,
} from "lucide-react";
import type { PointerEvent, RefObject } from "react";
import {
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useDispatcharrModuleState } from "../hooks/useDispatcharrModule";
import { flattenResultChunks, resultAtIndex } from "../hooks/useScan.helpers";
import { formatCount, getLocale, localeDirection, type MessageKey, t } from "../i18n";
import { hasArchive } from "../lib/archive";
import { type ArchiveVerifyMode, archiveVerdict } from "../lib/archiveVerification";
import type { DispatcharrOrders } from "../lib/dispatcharr";
import {
  type DispatcharrStatusFilter,
  hasDispatcharrSource,
  isDispatcharrPreview,
} from "../lib/dispatcharrMeta";
import { errorToString } from "../lib/errors";
import { defaultExportScope, type ExportScope } from "../lib/exportScope";
import {
  CATCHUP_VERDICT_FILTERS,
  countStatusOptions,
  filterResultsShared,
  sharedSearchTextCache,
} from "../lib/filters";
import { createRetryableLazy } from "../lib/lazyWithRetry";
import { measureUiPerf } from "../lib/perf";
import { isSingleConnectionPlaylist } from "../lib/playbackMeta";
import { validateSourceFilterPattern } from "../lib/sourceFilter";
import { expandTableSelection } from "../lib/tableSelection";
import type { ChannelResult } from "../lib/types";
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

const exportMenuLazy = createRetryableLazy(() =>
  import("./ExportMenu").then((m) => ({ default: m.ExportMenu })),
);
const dispatcharrFindButtonLazy = createRetryableLazy(() =>
  import("./DispatcharrFindPanel").then((m) => ({ default: m.DispatcharrFindButton })),
);
const dispatcharrFixAllLazy = createRetryableLazy(() =>
  import("./DispatcharrFixAll").then((m) => ({ default: m.DispatcharrFixAll })),
);

export function preloadExportMenu(): Promise<void> {
  return exportMenuLazy.preload();
}

const VERIFY_MODE_STORAGE_KEY = "catchup-verify-mode";

function readArchiveVerifyMode(): ArchiveVerifyMode {
  try {
    return localStorage.getItem(VERIFY_MODE_STORAGE_KEY) === "full" ? "full" : "quick";
  } catch {
    return "quick";
  }
}

function storeArchiveVerifyMode(mode: ArchiveVerifyMode): void {
  try {
    localStorage.setItem(VERIFY_MODE_STORAGE_KEY, mode);
  } catch {
    // Preference only; nothing to recover.
  }
}

type VerifyTargets = Parameters<typeof import("../lib/archiveVerifyRun")["verifyArchives"]>[0];

interface VerifyRequest {
  scope: ExportScope;
  targets: VerifyTargets;
  mode: ArchiveVerifyMode;
  expectedGeneration: number;
  expectedScanToken: number;
  expectedSourceGeneration: number;
  /** Order used to resolve the targets, including on retry. */
  dispatcharrOrders: DispatcharrOrders;
  playlist: ReturnType<typeof useAppStore.getState>["playlist"];
}

export async function runVerifyArchives(
  request: VerifyRequest,
): Promise<{ kind: "blocked" | "load"; message: string } | { kind: "stale" } | null> {
  try {
    const { archiveVerifyBlockedReason, verifyArchives } = await import("../lib/archiveVerifyRun");
    const current = useAppStore.getState();
    if (
      current.playlist !== request.playlist ||
      current.playlistSourceGeneration !== request.expectedSourceGeneration
    ) {
      return { kind: "stale" };
    }
    const outcome = await verifyArchives(
      request.targets,
      request.mode,
      request.expectedGeneration,
      request.expectedScanToken,
      request.dispatcharrOrders,
    );
    if (outcome === "stale") return { kind: "stale" };
    const message = archiveVerifyBlockedReason(outcome);
    return message ? { kind: "blocked", message } : null;
  } catch (error) {
    console.warn("[Toolbar] Failed to load archive verification module:", error);
    return { kind: "load", message: errorToString(error) };
  }
}

export interface ToolbarProps {
  onOpen: () => void;
  onOpenFolder: () => void;
  onOpenUrl: () => void;
  onOpenXtream: () => void;
  onOpenDispatcharr: () => void;
  onSavePlaylist: () => void;
  onManageSavedPlaylists: () => void;
  onStartScan: (verifyCatchup?: boolean) => void;
  onPauseScan: () => void;
  onResumeScan: () => void;
  onStopScan: () => void;
  onOpenSettings: () => void;
  onToggleReport: () => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  pendingSearchFocusRef?: RefObject<number | null>;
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

const EMPTY_GROUPS: string[] = [];
const DISPATCHARR_STATUS_LABELS = {
  primary_dead: "toolbar.status.primaryDead",
  has_dead: "toolbar.status.hasDead",
  all_dead: "toolbar.status.allDead",
} as const satisfies Record<DispatcharrStatusFilter, MessageKey>;
const CATCHUP_VERDICT_INDENT = "\u00a0\u00a0\u00a0\u00a0";
const ToolbarFull = memo(function ToolbarFull({
  onOpen,
  onOpenFolder,
  onOpenUrl,
  onOpenXtream,
  onOpenDispatcharr,
  onSavePlaylist,
  onManageSavedPlaylists,
  onStartScan,
  onPauseScan,
  onResumeScan,
  onStopScan,
  onOpenSettings,
  onToggleReport,
  searchInputRef,
  pendingSearchFocusRef,
}: ToolbarProps) {
  // --- Store reads ---
  const platform = useAppStore((s) => s.platform);
  const scanState = useAppStore((s) => s.scanState);
  const search = useAppStore((s) => s.search);
  const deferredSearch = useDeferredValue(search);
  const channelSearch = useAppStore((s) => s.channelSearch);
  const groupFilter = useAppStore((s) => s.groupFilter);
  const statusFilter = useAppStore((s) => s.statusFilter);
  const viewMode = useAppStore((s) => s.viewMode);
  const setViewMode = useAppStore((s) => s.setViewMode);
  const archiveVerifyRun = useAppStore((s) => s.archiveVerifyRun);
  const archiveGuideTestRunning = useAppStore((s) => s.archiveGuideTestRunning);
  const archiveProbeRunning = useAppStore((s) => s.runningArchiveProbeCount > 0);
  const archiveProbeGeneration = useAppStore((s) => s.archiveProbeGeneration);
  const scanRunToken = useAppStore((s) => s.scanRunToken);
  const externalLaunchPendingCount = useAppStore((s) => s.externalLaunchPendingCount);
  const singleConnectionPlaylist = useAppStore((s) => isSingleConnectionPlaylist(s.playlist));
  const archiveProbes = useAppStore((s) => s.archiveProbes);
  const resultChunks = useAppStore((s) => s.resultChunks);
  const resultCount = useAppStore((s) => s.resultCount);
  const resultPositions = useAppStore((s) => s.resultPositions);
  const statusCounts = useAppStore((s) => s.statusCounts);
  const duplicateIndices = useAppStore((s) => s.duplicateIndices);
  const menuExportRequest = useAppStore((s) => s.menuExportRequest);
  const showReport = useAppStore((s) => s.playlist !== null && s.showReportPanel);
  const hasPlaylist = useAppStore((s) => s.playlist !== null);
  // A reopened Dispatcharr export shows channels but cannot write to them.
  const dispatcharrConnected = useAppStore((s) => isDispatcharrPreview(s.playlist));
  const currentSourceDescriptor = useAppStore((s) => s.currentSourceDescriptor);
  const playlistName = useAppStore((s) => s.playlist?.file_name ?? "");
  const playlistPath = useAppStore((s) => s.playlist?.file_path ?? "");
  const playlistSourceIdentity = useAppStore((s) =>
    s.playlist ? (s.playlist.source_identity ?? s.playlist.file_path) : null,
  );
  const consumeMenuExportRequest = useAppStore((s) => s.consumeMenuExportRequest);
  const groups = useAppStore((s) => s.playlist?.groups ?? EMPTY_GROUPS);
  const savedSelectedIndices = useAppStore((s) => s.selectedChannelIndices);
  const selectedTableSelection = useAppStore((s) => s.selectedTableSelection);
  const exportDefaultScope = useAppStore((s) => defaultExportScope(s.selectedRowCount));
  const separatePlaceholder = useAppStore((s) => s.settings.separate_placeholder_status);
  const showHeaderButtonText = useAppStore((s) => s.settings.show_header_button_text);
  const openMenuRef = useRef<HTMLDivElement | null>(null);
  const [openMenuVisible, setOpenMenuVisible] = useState(false);
  const scanMenuRef = useRef<HTMLDivElement | null>(null);
  const scanMenuId = useId();
  const [scanMenuVisible, setScanMenuVisible] = useState(false);
  const verifyMenuRef = useRef<HTMLDivElement | null>(null);
  const verifyPopoverRef = useRef<HTMLDivElement | null>(null);
  const [verifyPosition, setVerifyPosition] = useState<{ top: number; left: number } | null>(null);
  const [verifyMenuVisible, setVerifyMenuVisible] = useState(false);
  const [verifyScopeChanged, setVerifyScopeChanged] = useState(false);
  const verifyStartingRef = useRef(false);
  const [verifyStarting, setVerifyStarting] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [verifyMode, setVerifyMode] = useState<ArchiveVerifyMode>(readArchiveVerifyMode);
  const [verifyScope, setVerifyScope] = useState<ExportScope>("all");
  // A request that did not start: the module failed to load, or the provider
  // became busy while it loaded. Keeps the resolved targets so a retry
  // verifies the same rows.
  const [verifyLoadFailure, setVerifyLoadFailure] = useState<{
    kind: "load" | "blocked";
    request: VerifyRequest;
    attempts: number;
    message: string;
  } | null>(null);

  useEffect(() => {
    setVerifyScopeChanged(false);
    setVerifyLoadFailure((prev) =>
      prev &&
      prev.request.expectedGeneration === archiveProbeGeneration &&
      prev.request.expectedScanToken === scanRunToken
        ? prev
        : null,
    );
  }, [archiveProbeGeneration, scanRunToken]);

  const dispatcharrOrders = useAppStore((s) => s.dispatcharrOrders);
  const playlistSourceGeneration = useAppStore((s) => s.playlistSourceGeneration);
  const hasDispatcharr = useAppStore((s) => hasDispatcharrSource(s.playlist, s.resultChunks));
  const {
    mod: dispatcharrMod,
    error: dispatcharrError,
    retry: retryDispatcharrMod,
  } = useDispatcharrModuleState(hasDispatcharr);
  const dispatcharrView = useMemo(
    () =>
      dispatcharrMod ? dispatcharrMod.getDispatcharrView(resultChunks, dispatcharrOrders) : null,
    [dispatcharrMod, resultChunks, dispatcharrOrders],
  );
  const selectedIndices = useMemo(
    () =>
      selectedTableSelection?.sourceGeneration === playlistSourceGeneration &&
      (!hasDispatcharr || dispatcharrView)
        ? expandTableSelection(dispatcharrView, selectedTableSelection.rows)
        : savedSelectedIndices,
    [
      selectedTableSelection,
      playlistSourceGeneration,
      hasDispatcharr,
      dispatcharrView,
      savedSelectedIndices,
    ],
  );
  // Dispatcharr sources filter channels (by their primary stream).
  const visibleDispatcharrPrimaries = useMemo(
    () =>
      dispatcharrView && dispatcharrMod
        ? dispatcharrMod.filterDispatcharrPrimaries(
            dispatcharrView,
            deferredSearch,
            groupFilter,
            statusFilter,
            duplicateIndices,
            separatePlaceholder,
            archiveProbes,
          )
        : null,
    [
      dispatcharrMod,
      dispatcharrView,
      deferredSearch,
      groupFilter,
      statusFilter,
      duplicateIndices,
      separatePlaceholder,
      archiveProbes,
    ],
  );

  const hasActiveFilter =
    deferredSearch.trim().length > 0 ||
    (groupFilter !== "" && groupFilter !== "all") ||
    (statusFilter !== "" && statusFilter !== "all");

  // Only an unloaded (or failed) engine blocks Dispatcharr-aware scopes. A
  // loaded engine returns no view for a mixed playlist; those use plain rows.
  const dispatcharrPending = hasDispatcharr && !dispatcharrMod;
  // Defer O(N) filtered/Dispatcharr row materialization until either Verify or Export
  // menu is open, so active scan flushes do zero redundant filtering in Toolbar.
  const scopeMenusOpen = verifyMenuVisible || exportMenuOpen;
  const filteredExportResults = useMemo(() => {
    if (!scopeMenusOpen) {
      return null;
    }
    if (dispatcharrPending) {
      return null;
    }
    if (!dispatcharrView && !hasActiveFilter) {
      return null;
    }
    return measureUiPerf(
      "toolbar.export-filter",
      () =>
        dispatcharrView && visibleDispatcharrPrimaries && dispatcharrMod
          ? // "Filtered" covers every stream of the visible channels.
            visibleDispatcharrPrimaries.flatMap((primary) => {
              const channel = dispatcharrView.byPrimaryIndex.get(primary.index);
              return channel ? dispatcharrMod.dispatcharrChannelRows(channel) : [];
            })
          : filterResultsShared(
              resultChunks,
              deferredSearch,
              groupFilter,
              statusFilter,
              duplicateIndices,
              separatePlaceholder,
              archiveProbes,
            ),
      {
        rows: resultCount,
        search: deferredSearch.length,
        group: groupFilter,
        status: statusFilter,
      },
    );
  }, [
    scopeMenusOpen,
    dispatcharrPending,
    resultChunks,
    resultCount,
    hasActiveFilter,
    dispatcharrMod,
    dispatcharrView,
    visibleDispatcharrPrimaries,
    deferredSearch,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
  ]);

  const statusOptionCounts = useMemo(() => {
    const counts = countStatusOptions(
      dispatcharrView?.primaries ?? resultChunks,
      deferredSearch,
      groupFilter,
      duplicateIndices,
      sharedSearchTextCache,
      separatePlaceholder,
      archiveProbes,
      !dispatcharrView ? { statusCounts, positions: resultPositions } : undefined,
    );
    if (dispatcharrView && dispatcharrMod) {
      const channels = filterResultsShared(
        dispatcharrView.primaries,
        deferredSearch,
        groupFilter,
        "all",
        duplicateIndices,
        separatePlaceholder,
        archiveProbes,
      ).flatMap((primary) => dispatcharrView.byPrimaryIndex.get(primary.index) ?? []);
      for (const filter of dispatcharrMod.DISPATCHARR_CHANNEL_FILTERS) {
        counts[filter] = channels.filter((channel) =>
          dispatcharrMod.matchesDispatcharrChannel(channel, filter, archiveProbes),
        ).length;
      }
    }
    return counts;
  }, [
    resultChunks,
    resultPositions,
    statusCounts,
    dispatcharrMod,
    dispatcharrView,
    deferredSearch,
    groupFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
  ]);
  const catchupChannelCount = statusCounts.catchup;
  const catchupVerdictsAvailable = useMemo(() => {
    const probeKeys = Object.keys(archiveProbes);
    if (probeKeys.length === 0) return false;
    const source = { resultChunks, positions: resultPositions };
    for (let i = 0; i < probeKeys.length; i += 1) {
      const idx = Number(probeKeys[i]);
      const result = resultAtIndex(source, idx);
      if (
        result &&
        hasArchive(result) &&
        archiveVerdict(result, archiveProbes[idx]) !== "advertised"
      ) {
        return true;
      }
    }
    return false;
  }, [resultChunks, resultPositions, archiveProbes]);
  const verifyScopeCounts = useMemo(() => {
    if (!verifyMenuVisible) {
      return { all: 0, filtered: 0, selected: 0 };
    }
    let selectedCatchup = 0;
    if (selectedIndices.length > 0) {
      const seen = new Set<number>();
      const source = { resultChunks, positions: resultPositions };
      for (let i = 0; i < selectedIndices.length; i += 1) {
        const idx = selectedIndices[i];
        if (seen.has(idx)) continue;
        seen.add(idx);
        const result = resultAtIndex(source, idx);
        if (result && hasArchive(result)) selectedCatchup += 1;
      }
    }
    let filteredCatchup = dispatcharrPending ? 0 : catchupChannelCount;
    if (!dispatcharrPending && filteredExportResults) {
      filteredCatchup = 0;
      for (let i = 0; i < filteredExportResults.length; i += 1) {
        if (hasArchive(filteredExportResults[i])) filteredCatchup += 1;
      }
    }
    return {
      all: catchupChannelCount,
      filtered: filteredCatchup,
      selected: selectedCatchup,
    };
  }, [
    verifyMenuVisible,
    dispatcharrPending,
    catchupChannelCount,
    filteredExportResults,
    resultChunks,
    resultPositions,
    selectedIndices,
  ]);
  const resolveVerifyTargets = (scope: ExportScope): VerifyTargets | null => {
    if (scope === "all") {
      return resultChunks;
    }
    if (scope === "filtered") {
      if (dispatcharrPending) return null;
      return filteredExportResults ?? resultChunks;
    }
    const selected = new Set(selectedIndices);
    const targets: ChannelResult[] = [];
    for (let c = 0; c < resultChunks.length; c += 1) {
      const chunk = resultChunks[c];
      for (let i = 0; i < chunk.length; i += 1) {
        const result = chunk[i];
        if (selected.has(result.index)) targets.push(result);
      }
    }
    return targets;
  };
  const launchVerification = (request: VerifyRequest, attempts = 0) => {
    if (verifyStartingRef.current) return;
    verifyStartingRef.current = true;
    setVerifyStarting(true);
    setVerifyLoadFailure(null);
    void runVerifyArchives(request).then((failure) => {
      verifyStartingRef.current = false;
      setVerifyStarting(false);
      if (!failure) return;
      const latest = useAppStore.getState();
      if (
        latest.archiveProbeGeneration !== request.expectedGeneration ||
        latest.scanRunToken !== request.expectedScanToken ||
        latest.playlistSourceGeneration !== request.expectedSourceGeneration
      ) {
        return;
      }
      if (failure.kind === "stale") {
        if (
          latest.dispatcharrOrders !== request.dispatcharrOrders ||
          latest.playlist !== request.playlist
        ) {
          setVerifyScope(request.scope);
          setVerifyScopeChanged(true);
          setVerifyMenuVisible(true);
        }
        return;
      }
      setVerifyLoadFailure({ ...failure, request, attempts });
    });
  };
  const startVerification = () => {
    if (verifyDisabledReason !== null) return;
    if (verifyScope === "filtered" && dispatcharrPending) return;
    setVerifyScopeChanged(false);
    setVerifyMenuVisible(false);
    const targets = resolveVerifyTargets(verifyScope);
    if (!targets) return;
    launchVerification({
      scope: verifyScope,
      targets,
      mode: verifyMode,
      expectedGeneration: archiveProbeGeneration,
      expectedScanToken: scanRunToken,
      expectedSourceGeneration: playlistSourceGeneration,
      dispatcharrOrders,
      playlist: useAppStore.getState().playlist,
    });
  };

  // The table already expands a selected channel to its streams (and keeps a
  // lone primary-stream selection to that stream).
  const exportSelectedIndices = selectedIndices;
  const exportContextRef = useRef({
    resultChunks,
    hasDispatcharr,
    dispatcharrMod,
    dispatcharrView,
    visibleDispatcharrPrimaries,
    filtered: filteredExportResults,
    hasActiveFilter,
    deferredSearch,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
    selectedIndices,
  });

  // A queued File export runs in the child menu’s passive effect.
  useLayoutEffect(() => {
    exportContextRef.current = {
      resultChunks,
      hasDispatcharr,
      dispatcharrMod,
      dispatcharrView,
      visibleDispatcharrPrimaries,
      filtered: filteredExportResults,
      hasActiveFilter,
      deferredSearch,
      groupFilter,
      statusFilter,
      duplicateIndices,
      separatePlaceholder,
      archiveProbes,
      selectedIndices: exportSelectedIndices,
    };
  }, [
    resultChunks,
    hasDispatcharr,
    dispatcharrMod,
    dispatcharrView,
    visibleDispatcharrPrimaries,
    filteredExportResults,
    hasActiveFilter,
    deferredSearch,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
    exportSelectedIndices,
  ]);

  useLayoutEffect(() => {
    if (!verifyMenuVisible) {
      setVerifyPosition(null);
      return;
    }
    const anchor = verifyMenuRef.current;
    const popover = verifyPopoverRef.current;
    if (!anchor || !popover) return;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      setVerifyPosition({
        top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - popover.offsetHeight - 8)),
        // Align the popover with the anchor's inline-start edge.
        left: Math.max(
          8,
          Math.min(
            localeDirection(getLocale()) === "rtl" ? rect.right - popover.offsetWidth : rect.left,
            window.innerWidth - popover.offsetWidth - 8,
          ),
        ),
      });
    };
    update();
    const focusFrame = requestAnimationFrame(() => {
      popover.querySelector<HTMLButtonElement>("button")?.focus();
    });
    const observer = new ResizeObserver(update);
    observer.observe(anchor);
    observer.observe(popover);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      cancelAnimationFrame(focusFrame);
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [verifyMenuVisible]);

  useEffect(() => {
    const handlePointerDownOutside = (event: MouseEvent) => {
      if (openMenuRef.current && !openMenuRef.current.contains(event.target as Node)) {
        setOpenMenuVisible(false);
      }
      if (scanMenuRef.current && !scanMenuRef.current.contains(event.target as Node)) {
        setScanMenuVisible(false);
      }
      if (
        verifyMenuRef.current &&
        !verifyMenuRef.current.contains(event.target as Node) &&
        !verifyPopoverRef.current?.contains(event.target as Node)
      ) {
        setVerifyMenuVisible(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (verifyPopoverRef.current) {
          verifyMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
        }
        setOpenMenuVisible(false);
        setScanMenuVisible(false);
        setVerifyMenuVisible(false);
      }
    };

    document.addEventListener("mousedown", handlePointerDownOutside);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleEscape);
    };
  }, []);

  const resolveExportScopeResults = useCallback((scope: ExportScope): ChannelResult[] => {
    const context = exportContextRef.current;
    // Never fall back to raw stream rows for a detected Dispatcharr source
    // whose engine module has not loaded (or failed to load).
    if (context.hasDispatcharr && !context.dispatcharrMod) {
      return [];
    }
    // Dispatcharr exports follow the channels' current order and leave out
    // streams unlinked this session. Materialize lazily on explicit export.
    const materializeAll = () =>
      context.dispatcharrView && context.dispatcharrMod
        ? context.dispatcharrView.channels.flatMap(context.dispatcharrMod.dispatcharrChannelRows)
        : flattenResultChunks(context.resultChunks);
    if (scope === "all") {
      return materializeAll();
    }
    if (scope === "filtered") {
      if (context.filtered) {
        return context.filtered;
      }
      if (
        context.dispatcharrView &&
        context.visibleDispatcharrPrimaries &&
        context.dispatcharrMod
      ) {
        const channelRows = context.dispatcharrMod.dispatcharrChannelRows;
        return context.visibleDispatcharrPrimaries.flatMap((primary) => {
          const channel = context.dispatcharrView?.byPrimaryIndex.get(primary.index);
          return channel ? channelRows(channel) : [];
        });
      }
      if (context.hasActiveFilter) {
        return filterResultsShared(
          context.resultChunks,
          context.deferredSearch,
          context.groupFilter,
          context.statusFilter,
          context.duplicateIndices,
          context.separatePlaceholder,
          context.archiveProbes,
        );
      }
      return materializeAll();
    }
    if (context.selectedIndices.length === 0) {
      return [];
    }
    const selectedSet = new Set(context.selectedIndices);
    if (!context.dispatcharrView) {
      const out: ChannelResult[] = [];
      for (let c = 0; c < context.resultChunks.length; c += 1) {
        const chunk = context.resultChunks[c];
        for (let i = 0; i < chunk.length; i += 1) {
          const result = chunk[i];
          if (selectedSet.has(result.index)) out.push(result);
        }
      }
      return out;
    }
    return materializeAll().filter((result) => selectedSet.has(result.index));
  }, []);

  const exportScopeCounts = useMemo(() => {
    if (!exportMenuOpen) {
      return {
        all: resultCount,
        filtered: resultCount,
        selected: exportSelectedIndices.length,
      };
    }
    // Count what "selected" exports: selected rows still in the export set.
    let allCount = resultCount;
    let selectedCount = 0;
    if (dispatcharrView) {
      allCount = 0;
      const selected = exportSelectedIndices.length > 0 ? new Set(exportSelectedIndices) : null;
      for (let i = 0; i < dispatcharrView.channels.length; i += 1) {
        const streams = dispatcharrView.channels[i].streams;
        allCount += streams.length;
        if (selected) {
          for (let j = 0; j < streams.length; j += 1) {
            if (selected.has(streams[j].result.index)) {
              selectedCount += 1;
            }
          }
        }
      }
    } else if (exportSelectedIndices.length > 0) {
      const seen = new Set<number>();
      for (let i = 0; i < exportSelectedIndices.length; i += 1) {
        const idx = exportSelectedIndices[i];
        if (!seen.has(idx) && resultPositions.has(idx)) {
          seen.add(idx);
          selectedCount += 1;
        }
      }
    }
    return {
      all: allCount,
      filtered: filteredExportResults ? filteredExportResults.length : allCount,
      selected: selectedCount,
    };
  }, [
    exportMenuOpen,
    dispatcharrView,
    resultCount,
    resultPositions,
    filteredExportResults,
    exportSelectedIndices,
  ]);

  // --- Derived values ---
  const useWindowDragRegion = platform !== "linux";
  const scanBlockedReason = useMemo(() => {
    const err = validateSourceFilterPattern(channelSearch);
    return err ? t("toolbar.scan.invalidSourceFilter", { error: err }) : null;
  }, [channelSearch]);

  const isMac = platform === "macos";
  const showButtonText = showHeaderButtonText;
  const scanning = scanState === "scanning";
  const paused = scanState === "paused";
  const cancelling = scanState === "cancelling";
  const inScanSession = scanning || paused || cancelling;
  const hasResults = dispatcharrPending
    ? false
    : dispatcharrView
      ? dispatcharrView.channels.some((channel) => channel.streams.length > 0)
      : resultCount > 0;
  const exportDisabledReason = dispatcharrPending
    ? dispatcharrError
      ? t("app.errorBoundary.title")
      : t("common.loading")
    : null;
  const scanLabel =
    savedSelectedIndices.length > 0
      ? t("toolbar.scan.scanSelected", { count: savedSelectedIndices.length })
      : t("toolbar.scan.scan");
  const scanDisabledReason = !hasPlaylist
    ? t("toolbar.scan.openPlaylistFirst")
    : archiveVerifyRun || archiveGuideTestRunning || archiveProbeRunning
      ? t("toolbar.scan.waitForVerification")
      : scanBlockedReason;
  const verifyDisabledReason =
    archiveVerifyRun || verifyStarting
      ? t("toolbar.verify.busyVerifying")
      : inScanSession
        ? t("toolbar.verify.busyScanning")
        : archiveGuideTestRunning || archiveProbeRunning
          ? t("toolbar.verify.busyOtherTest")
          : externalLaunchPendingCount > 0 && singleConnectionPlaylist
            ? t("report.catchup.stopPlaybackFirst")
            : null;
  const canSavePlaylist =
    hasPlaylist && currentSourceDescriptor !== null && currentSourceDescriptor.kind !== "stalker";
  const statusLabel = (value: string, label: string) =>
    hasPlaylist
      ? t("toolbar.statusWithCount", { label, count: statusOptionCounts[value] ?? 0 })
      : label;

  useEffect(() => {
    if (inScanSession) {
      setOpenMenuVisible(false);
    }
  }, [inScanSession]);

  useEffect(() => {
    if (inScanSession || scanDisabledReason !== null) {
      setScanMenuVisible(false);
    }
  }, [inScanSession, scanDisabledReason]);

  // Honor Cmd/Ctrl+F pressed while lazy ToolbarFull was still loading,
  // scoped strictly to the playlist generation that requested it.
  useEffect(() => {
    if (!hasPlaylist || !pendingSearchFocusRef) return;
    const requestedGen = pendingSearchFocusRef.current;
    if (requestedGen === null) return;
    pendingSearchFocusRef.current = null;
    if (requestedGen === playlistSourceGeneration && searchInputRef?.current) {
      searchInputRef.current.focus();
      searchInputRef.current.select();
    }
  }, [hasPlaylist, playlistSourceGeneration, pendingSearchFocusRef, searchInputRef]);

  // Platform-appropriate icons
  const IconOpen = isMac ? SFDocumentViewfinder : FolderOpen;
  const IconChevron = isMac ? SFChevronDown : ChevronDown;
  const IconFolder = isMac ? SFFolder : Folder;
  const IconLink = isMac ? SFLink : Link2;
  const IconSavePlaylist = BookmarkPlus;
  const IconSavedPlaylists = Library;
  const IconPlay = isMac ? SFPlayFill : Play;
  const IconScan = Radar;
  const IconVerify = History;
  const IconPause = isMac ? SFPauseFill : Pause;
  const IconStop = isMac ? SFStopFill : Square;
  const IconSettings = isMac ? SFGearshape : Settings;
  const IconHistory = isMac ? SFClockArrow : History;
  const IconReport = isMac ? BarChart3 : BarChart3;

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!useWindowDragRegion) return;
    if (event.button !== 0) return;

    const target = event.target as HTMLElement | null;
    if (target?.closest(dragIgnoreSelector)) return;

    // Keep native drag-region behavior intact for secondary windows.
    void getCurrentWindow().startDragging();
  };

  const handleSearchChange = (value: string) => {
    useAppStore.getState().setSearch(value);
  };

  const handleGroupChange = (value: string) => {
    startTransition(() => {
      useAppStore.getState().setGroupFilter(value);
    });
  };

  const handleStatusChange = (value: string) => {
    startTransition(() => {
      useAppStore.getState().setStatusFilter(value);
    });
  };

  const handleOpenHistory = () => {
    useAppStore.getState().setShowHistory(true);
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

  const dragRegionAttr = useWindowDragRegion ? true : undefined;
  const btn = showButtonText
    ? isMac
      ? toolbarBtnMacText
      : toolbarBtnText
    : isMac
      ? toolbarBtnMac
      : `${toolbarBtn} justify-center px-2.5`;
  const btnWithOptionalText = (extraClasses = "") => `${btn} ${extraClasses}`.trim();
  const toolbarPadding = hasPlaylist
    ? "pt-[var(--toolbar-pt)] pb-2"
    : isMac
      ? "pt-[var(--toolbar-pt)] pb-1"
      : "pt-[var(--toolbar-pt)] pb-1";
  const toolbarSurface = isMac ? "" : "bg-panel";
  // macOS window buttons stay top-left whatever the UI direction, so their
  // reserved space is physical.
  const toolbarHorizontalPadding = isMac
    ? "pl-[var(--toolbar-pl)] pr-[var(--toolbar-pr,0.75rem)]"
    : "ps-[var(--toolbar-pl)] pe-3";
  const inlinePlaylistNameClass = isMac
    ? "absolute top-[6px] left-1/2 max-w-[40%] -translate-x-1/2 truncate text-[13px] text-text-tertiary pointer-events-none"
    : "ms-1 max-w-64 truncate text-[13px] text-text-tertiary";
  const selectedGroupTitle = groupFilter === "all" ? t("toolbar.allGroups") : groupFilter;

  const IconExport = isMac ? SFSquareArrowUp : Download;
  const exportButtonFallback = (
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
  );

  return (
    <div
      onPointerDown={handlePointerDown}
      data-tauri-drag-region={dragRegionAttr}
      className={`relative toolbar-layout ${toolbarSurface}`}
    >
      <div
        data-tauri-drag-region={dragRegionAttr}
        className={`toolbar-actions flex flex-wrap items-center ${toolbarPadding} ${toolbarHorizontalPadding} ${isMac ? "gap-3" : "gap-1.5"}`}
      >
        {/* Scan group: Scan / Pause+Stop — under traffic lights on macOS */}
        <div
          className={
            isMac
              ? "toolbar-group toolbar-group-prominent -ml-[calc(var(--toolbar-pl)-0.75rem)] rtl:ml-0 me-2"
              : "flex items-center gap-1.5"
          }
        >
          {inScanSession ? (
            <>
              {cancelling ? (
                <button
                  disabled
                  className={btnWithOptionalText("toolbar-btn-stop")}
                  title={t("toolbar.scan.stopping")}
                  aria-label={t("toolbar.scan.stopping")}
                >
                  <Loader2 className="w-[19px] h-[19px] animate-spin" />
                  {showButtonText && t("toolbar.scan.stoppingShort")}
                </button>
              ) : scanning ? (
                <button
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
                  onClick={onResumeScan}
                  className={btnWithOptionalText("toolbar-btn-primary")}
                  title={t("toolbar.scan.resume")}
                  aria-label={t("toolbar.scan.resume")}
                >
                  <IconPlay className="w-[22px] h-[22px]" />
                  {showButtonText && t("toolbar.scan.resumeShort")}
                </button>
              )}
              {!cancelling && (
                <button
                  onClick={onStopScan}
                  className={btnWithOptionalText("toolbar-btn-stop")}
                  title={t("toolbar.scan.stop")}
                  aria-label={t("toolbar.scan.stop")}
                >
                  <IconStop className="w-[19px] h-[19px]" />
                  {showButtonText && t("toolbar.scan.stopShort")}
                </button>
              )}
            </>
          ) : (
            <div className="relative flex items-center" ref={scanMenuRef} data-no-window-drag>
              <button
                onClick={() => onStartScan(false)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (scanDisabledReason === null && catchupChannelCount > 0) {
                    setScanMenuVisible(true);
                  }
                }}
                disabled={scanDisabledReason !== null}
                title={scanDisabledReason ?? t("toolbar.scan.scan")}
                className={btnWithOptionalText("toolbar-btn-primary")}
                aria-label={scanLabel}
              >
                <IconScan className="w-[22px] h-[22px]" />
                {showButtonText ? (
                  <span className="inline-flex items-center gap-1 leading-none">
                    <span>{scanLabel}</span>
                    {catchupChannelCount > 0 && <span aria-hidden="true" className="h-3 w-3" />}
                  </span>
                ) : catchupChannelCount > 0 ? (
                  <span aria-hidden="true" className="h-3.5 w-3.5" />
                ) : null}
              </button>
              {catchupChannelCount > 0 && (
                <button
                  type="button"
                  onClick={() => setScanMenuVisible((visible) => !visible)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    if (scanDisabledReason === null) setScanMenuVisible(true);
                  }}
                  disabled={scanDisabledReason !== null}
                  className={`toolbar-scan-options absolute flex items-center justify-center rounded-sm hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none ${isMac ? "text-text-primary" : "text-white"} ${showButtonText ? "bottom-0.5 end-2 h-5 w-5" : "end-1.5 top-1/2 h-6 w-6 -translate-y-1/2"}`}
                  title={t("toolbar.scan.options")}
                  aria-label={t("toolbar.scan.options")}
                  aria-controls={scanMenuId}
                  aria-expanded={scanMenuVisible}
                >
                  <IconChevron
                    className={showButtonText ? "h-3 w-3 opacity-70" : "h-3.5 w-3.5 opacity-70"}
                  />
                </button>
              )}
              {scanMenuVisible && (
                <div
                  id={scanMenuId}
                  className="absolute start-0 top-full z-50 mt-1 w-64 rounded-lg border border-border-app bg-dropdown py-1 shadow-2xl"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setScanMenuVisible(false);
                      onStartScan(false);
                    }}
                    className="w-full px-3 py-2 text-start text-[13px] hover:bg-btn-hover"
                  >
                    {t("toolbar.scan.scan")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setScanMenuVisible(false);
                      onStartScan(true);
                    }}
                    className="w-full px-3 py-2 text-start text-[13px] hover:bg-btn-hover"
                  >
                    {t("toolbar.scan.scanAndVerify", { count: catchupChannelCount })}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Catch-up verification: real vs fake, scoped like Scan */}
        {hasPlaylist && catchupChannelCount > 0 && (
          <div className={isMac ? "toolbar-group" : "flex items-center gap-1.5"}>
            <div className="relative flex items-center" ref={verifyMenuRef} data-no-window-drag>
              <button
                type="button"
                onClick={() => setVerifyMenuVisible((visible) => !visible)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (verifyDisabledReason === null) setVerifyMenuVisible(true);
                }}
                disabled={verifyDisabledReason !== null}
                title={verifyDisabledReason ?? t("toolbar.verify.title")}
                className={btnWithOptionalText("gap-1.5")}
                aria-label={t("toolbar.verify.label")}
                aria-haspopup="dialog"
                aria-expanded={verifyMenuVisible}
              >
                <IconVerify className="w-[22px] h-[22px] rtl:-scale-x-100" />
                {showButtonText && (
                  <span className="inline-flex items-center gap-1 leading-none">
                    <span>
                      {archiveVerifyRun ? t("toolbar.verify.running") : t("toolbar.verify.button")}
                    </span>
                    {!archiveVerifyRun && <IconChevron className="h-3 w-3 opacity-70" />}
                  </span>
                )}
              </button>
              {verifyMenuVisible &&
                createPortal(
                  <div
                    ref={verifyPopoverRef}
                    data-no-window-drag
                    className="macos-popover fixed z-50 w-96 max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto rounded-lg border border-border-app bg-dropdown py-1 shadow-2xl text-[13px]"
                    style={{
                      top: verifyPosition?.top ?? 0,
                      left: verifyPosition?.left ?? 0,
                      visibility: verifyPosition ? "visible" : "hidden",
                    }}
                    role="dialog"
                    aria-label={t("toolbar.verify.label")}
                  >
                    {verifyScopeChanged && (
                      <p role="status" className="px-3 py-2 text-[12px] text-amber-400">
                        {t("toolbar.verify.scopeChanged")}
                      </p>
                    )}
                    <p className="px-3 pt-1.5 pb-1 text-[10px] uppercase tracking-[0.08em] text-text-tertiary">
                      {t("toolbar.verify.mode")}
                    </p>
                    {(
                      [
                        ["quick", "toolbar.verify.modeQuick", "toolbar.verify.modeQuickCost"],
                        ["full", "toolbar.verify.modeFull", "toolbar.verify.modeFullCost"],
                      ] as const
                    ).map(([value, label, cost]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={verifyMode === value}
                        onClick={() => {
                          setVerifyMode(value);
                          storeArchiveVerifyMode(value);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-start hover:bg-btn-hover"
                      >
                        <span
                          className={`h-3 w-3 rounded-full border ${
                            verifyMode === value
                              ? "border-violet-400 bg-violet-500 ring-2 ring-inset ring-dropdown"
                              : "border-text-tertiary"
                          }`}
                        />
                        <span className="flex-1">{t(label)}</span>
                        <span className="text-[11px] text-text-tertiary">{t(cost)}</span>
                      </button>
                    ))}
                    <p className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-[0.08em] text-text-tertiary">
                      {t("toolbar.verify.scope")}
                    </p>
                    {(
                      [
                        ["all", "toolbar.verify.scopeAll"],
                        ["filtered", "toolbar.verify.scopeFiltered"],
                        ["selected", "toolbar.verify.scopeSelected"],
                      ] as const
                    ).map(([value, label]) => {
                      const filteredUnavailable = value === "filtered" && dispatcharrPending;
                      return (
                        <div key={value} className="flex items-center">
                          <button
                            type="button"
                            aria-pressed={verifyScope === value}
                            onClick={() => setVerifyScope(value)}
                            disabled={verifyScopeCounts[value] === 0 || filteredUnavailable}
                            className="flex flex-1 items-center gap-2 px-3 py-1.5 text-start hover:bg-btn-hover disabled:opacity-40 disabled:pointer-events-none"
                          >
                            <span
                              className={`h-3 w-3 rounded-full border ${
                                verifyScope === value
                                  ? "border-violet-400 bg-violet-500 ring-2 ring-inset ring-dropdown"
                                  : "border-text-tertiary"
                              }`}
                            />
                            <span className="flex-1">{t(label)}</span>
                            <span className="text-[11px] tabular-nums text-text-tertiary">
                              {filteredUnavailable
                                ? dispatcharrError
                                  ? t("app.errorBoundary.title")
                                  : t("common.loading")
                                : value === verifyScope &&
                                    verifyMode === "quick" &&
                                    verifyScopeCounts[value] > 0
                                  ? t("toolbar.verify.countWithEstimate", {
                                      count: verifyScopeCounts[value],
                                      minutes: formatCount(
                                        Math.max(1, Math.round(verifyScopeCounts[value] / 60)),
                                      ),
                                    })
                                  : formatCount(verifyScopeCounts[value])}
                            </span>
                          </button>
                          {filteredUnavailable && dispatcharrError !== null && (
                            <button
                              type="button"
                              onClick={retryDispatcharrMod}
                              className="me-2 shrink-0 rounded bg-blue-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-blue-500 transition-colors"
                            >
                              {t("app.errorBoundary.tryAgain")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {verifyDisabledReason !== null && (
                      <p className="px-3 pt-1 text-[11px] text-amber-400">{verifyDisabledReason}</p>
                    )}
                    <div className="px-2 pt-2 pb-1">
                      <button
                        type="button"
                        onClick={startVerification}
                        disabled={
                          verifyDisabledReason !== null ||
                          verifyScopeCounts[verifyScope] === 0 ||
                          (verifyScope === "filtered" && dispatcharrPending)
                        }
                        title={verifyDisabledReason ?? undefined}
                        className="w-full rounded-md bg-violet-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-violet-500 transition-colors disabled:opacity-40 disabled:pointer-events-none"
                      >
                        {t("toolbar.verify.start", { count: verifyScopeCounts[verifyScope] })}
                      </button>
                    </div>
                  </div>,
                  document.body,
                )}
            </div>
            {verifyLoadFailure && (
              <div
                className="flex items-center gap-1.5 text-[12px] text-red-400"
                data-no-window-drag
                title={verifyLoadFailure.message}
              >
                <span>
                  {verifyLoadFailure.kind === "blocked"
                    ? verifyLoadFailure.message
                    : t("app.errorBoundary.title")}
                </span>
                <button
                  type="button"
                  disabled={verifyDisabledReason !== null}
                  onClick={() => {
                    if (verifyLoadFailure.kind === "load" && verifyLoadFailure.attempts >= 1) {
                      window.location.reload();
                      return;
                    }
                    const latest = useAppStore.getState();
                    if (
                      latest.archiveProbeGeneration !==
                        verifyLoadFailure.request.expectedGeneration ||
                      latest.scanRunToken !== verifyLoadFailure.request.expectedScanToken
                    ) {
                      setVerifyLoadFailure(null);
                      return;
                    }
                    if (latest.dispatcharrOrders !== verifyLoadFailure.request.dispatcharrOrders) {
                      // Streams were linked or unlinked since; the saved rows
                      // may be stale, so confirm the scope again.
                      setVerifyScope(verifyLoadFailure.request.scope);
                      setVerifyScopeChanged(true);
                      setVerifyLoadFailure(null);
                      setVerifyMenuVisible(true);
                      return;
                    }
                    launchVerification(
                      verifyLoadFailure.request,
                      verifyLoadFailure.kind === "load"
                        ? verifyLoadFailure.attempts + 1
                        : verifyLoadFailure.attempts,
                    );
                  }}
                  className="px-2 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors disabled:opacity-40"
                >
                  {verifyLoadFailure.kind === "load" && verifyLoadFailure.attempts >= 1
                    ? t("banners.providerDown.reload")
                    : t("app.errorBoundary.tryAgain")}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Source group: Open actions */}
        <div className={isMac ? "toolbar-group" : "flex items-center gap-1.5"}>
          <div className="relative" ref={openMenuRef} data-no-window-drag>
            <button
              type="button"
              onClick={() => setOpenMenuVisible((visible) => !visible)}
              onContextMenu={(event) => {
                event.preventDefault();
                if (!inScanSession) setOpenMenuVisible(true);
              }}
              disabled={inScanSession}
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

        {/* Source group: saved playlist actions */}
        <div className={isMac ? "toolbar-group" : "flex items-center gap-1.5"}>
          <button
            onClick={onSavePlaylist}
            disabled={!canSavePlaylist || inScanSession}
            className={btnWithOptionalText()}
            title={t("toolbar.savePlaylist")}
            aria-label={t("toolbar.savePlaylist")}
          >
            <IconSavePlaylist className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.saveShort")}
          </button>

          <button
            onClick={onManageSavedPlaylists}
            disabled={inScanSession}
            className={btnWithOptionalText()}
            title={t("toolbar.savedPlaylists")}
            aria-label={t("toolbar.savedPlaylists")}
          >
            <IconSavedPlaylists className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.savedShort")}
          </button>
        </div>

        {/* macOS: playlist name centered in title bar area */}
        {playlistName && isMac && (
          <span
            data-tauri-drag-region
            className={inlinePlaylistNameClass}
            dir="auto"
            title={playlistName}
          >
            {playlistName}
          </span>
        )}

        {/* Non-macOS: playlist name inline */}
        {playlistName && !isMac && (
          <span className={inlinePlaylistNameClass} dir="auto" title={playlistName}>
            {playlistName}
          </span>
        )}

        {/* Actions group: Export, History, Settings */}
        <div
          className={`${isMac ? "toolbar-group" : "flex items-center gap-1.5"} ms-auto shrink-0`}
        >
          {hasPlaylist ? (
            <LazyFeature
              loader={exportMenuLazy}
              featureName="ExportMenu"
              suspenseFallback={exportButtonFallback}
              errorFallback={(retry, _error, { attempt, reload }) => {
                const useReload = attempt >= 1;
                const label = useReload
                  ? t("banners.providerDown.reload")
                  : t("app.errorBoundary.tryAgain");
                return (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={useReload ? reload : retry}
                      title={label}
                      className={
                        showButtonText
                          ? isMac
                            ? "flex flex-col items-center justify-center gap-1 px-3 py-[6px] min-h-[3.05rem] text-[11px] leading-none text-center whitespace-nowrap toolbar-btn"
                            : "flex flex-col items-center justify-center gap-1 px-3 py-1.5 min-h-[3.15rem] text-[11px] leading-none text-center whitespace-nowrap rounded-md toolbar-btn"
                          : isMac
                            ? "flex items-center justify-center px-3 py-[6px] toolbar-btn"
                            : "flex items-center justify-center px-2.5 py-1.5 min-h-9 text-[14px] rounded-md toolbar-btn"
                      }
                      aria-label={label}
                    >
                      <IconExport className={isMac ? "w-[22px] h-[22px]" : "w-4 h-4"} />
                      {showButtonText && (
                        <span className="inline-flex items-center gap-1 leading-none">
                          <span>{label}</span>
                        </span>
                      )}
                    </button>
                  </div>
                );
              }}
              componentProps={{
                scopeCounts: exportScopeCounts,
                defaultScope: exportDefaultScope,
                resolveScopeResults: resolveExportScopeResults,
                playlistName,
                playlistPath,
                sourceIdentity: playlistSourceIdentity,
                disabled: !hasResults,
                disabledReason: exportDisabledReason,
                showButtonText,
                // Hold a File-menu export until the Dispatcharr engine loads;
                // a failed load still delivers it so the error is shown.
                menuRequest:
                  dispatcharrPending && dispatcharrError === null ? null : menuExportRequest,
                onConsumeMenuRequest: consumeMenuExportRequest,
                scanState,
                isMac,
                archiveProbes,
                catchupVerdictsAvailable,
                onOpenChange: setExportMenuOpen,
              }}
            />
          ) : (
            exportButtonFallback
          )}

          <button
            onClick={onToggleReport}
            disabled={!hasPlaylist}
            className={`${btnWithOptionalText()} ${showReport ? "toolbar-btn-primary" : ""}`.trim()}
            title={showReport ? t("toolbar.hideReport") : t("toolbar.showReport")}
            aria-label={showReport ? t("toolbar.hideReport") : t("toolbar.showReport")}
          >
            <IconReport className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.report")}
          </button>

          <button
            onClick={handleOpenHistory}
            disabled={!hasPlaylist}
            className={btnWithOptionalText()}
            title={t("toolbar.history")}
            aria-label={t("toolbar.history")}
          >
            <IconHistory className="w-[22px] h-[22px] rtl:-scale-x-100" />
            {showButtonText && t("toolbar.history")}
          </button>

          <button
            onClick={onOpenSettings}
            className={btnWithOptionalText("min-w-9")}
            title={t("toolbar.settings")}
            aria-label={t("toolbar.settings")}
          >
            <IconSettings className="w-[22px] h-[22px]" />
            {showButtonText && t("toolbar.settings")}
          </button>
        </div>
      </div>
      {hasPlaylist && (
        <div
          data-no-window-drag
          className={`toolbar-filters ${dispatcharrView ? "has-action" : ""}`}
        >
          {/* Table / Guide mode switch */}
          <div
            data-no-window-drag
            className="toolbar-view-switch flex shrink-0 items-center gap-0.5 rounded-lg border border-border-app bg-input p-0.5"
          >
            <button
              type="button"
              onClick={() => setViewMode("table")}
              aria-pressed={viewMode === "table"}
              className={`rounded-md px-2.5 py-1 text-[12px] transition-colors ${
                viewMode === "table"
                  ? "bg-btn text-text-primary font-medium"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              {t("toolbar.viewTable")}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("guide")}
              aria-pressed={viewMode === "guide"}
              className={`rounded-md px-2.5 py-1 text-[12px] transition-colors ${
                viewMode === "guide"
                  ? "bg-violet-600 text-white font-medium"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              {t("toolbar.viewGuide")}
            </button>
          </div>

          <select
            aria-label={t("toolbar.groupFilterLabel")}
            value={groupFilter}
            title={selectedGroupTitle}
            onChange={(e) => handleGroupChange(e.target.value)}
            className="toolbar-select native-field h-7 w-full min-w-0 ps-2.5 pe-7 bg-input border border-border-app rounded-md text-[12px] text-text-primary focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed"
          >
            <option value="all">{t("toolbar.allGroups")}</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
          <select
            aria-label={t("toolbar.statusFilterLabel")}
            value={statusFilter}
            onChange={(e) => handleStatusChange(e.target.value)}
            className="toolbar-select native-field h-7 w-full min-w-0 ps-2.5 pe-7 bg-input border border-border-app rounded-md text-[12px] text-text-primary focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed"
          >
            <option value="all">{statusLabel("all", t("toolbar.status.all"))}</option>
            <option value="alive">{statusLabel("alive", t("toolbar.status.alive"))}</option>
            <option value="drm">{statusLabel("drm", t("toolbar.status.drm"))}</option>
            <option value="dead">{statusLabel("dead", t("toolbar.status.dead"))}</option>
            <option value="geoblocked">
              {statusLabel("geoblocked", t("toolbar.status.geoblocked"))}
            </option>
            {dispatcharrView &&
              Object.entries(DISPATCHARR_STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {statusLabel(value, t(label))}
                </option>
              ))}
            {(statusOptionCounts.placeholder ?? 0) > 0 && (
              <option value="placeholder">
                {statusLabel("placeholder", t("toolbar.status.placeholder"))}
              </option>
            )}
            {((statusOptionCounts.catchup ?? 0) > 0 ||
              statusFilter === "catchup" ||
              catchupVerdictsAvailable ||
              statusFilter in CATCHUP_VERDICT_FILTERS) && (
              <option value="catchup">{statusLabel("catchup", t("toolbar.status.catchup"))}</option>
            )}
            {(catchupVerdictsAvailable || statusFilter in CATCHUP_VERDICT_FILTERS) && (
              <>
                <option value="catchup_real">
                  {statusLabel(
                    "catchup_real",
                    CATCHUP_VERDICT_INDENT + t("toolbar.status.catchupReal"),
                  )}
                </option>
                <option value="catchup_shallower">
                  {statusLabel(
                    "catchup_shallower",
                    CATCHUP_VERDICT_INDENT + t("toolbar.status.catchupShallower"),
                  )}
                </option>
                <option value="catchup_fake">
                  {statusLabel(
                    "catchup_fake",
                    CATCHUP_VERDICT_INDENT + t("toolbar.status.catchupFake"),
                  )}
                </option>
                <option value="catchup_untested">
                  {statusLabel(
                    "catchup_untested",
                    CATCHUP_VERDICT_INDENT + t("toolbar.status.catchupUntested"),
                  )}
                </option>
              </>
            )}
            <option value="mislabeled">
              {statusLabel("mislabeled", t("toolbar.status.mislabeled"))}
            </option>
            <option value="audio_only">
              {statusLabel("audio_only", t("toolbar.status.audioOnly"))}
            </option>
            {((statusOptionCounts.frozen_video ?? 0) > 0 || statusFilter === "frozen_video") && (
              <option value="frozen_video">
                {statusLabel("frozen_video", t("toolbar.status.frozenVideo"))}
              </option>
            )}
            {(statusOptionCounts.low_bitrate > 0 || statusFilter === "low_bitrate") && (
              <option value="low_bitrate">
                {statusLabel("low_bitrate", t("toolbar.status.lowBitrate"))}
              </option>
            )}
            <option value="duplicates">
              {statusLabel("duplicates", t("toolbar.status.duplicates"))}
            </option>
            <option value="pending">{statusLabel("pending", t("toolbar.status.pending"))}</option>
          </select>
          <div className="relative min-w-0">
            <Search className="search-icon absolute start-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-tertiary" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label={t("toolbar.searchLabel")}
              autoCorrect="off"
              spellCheck={false}
              placeholder={t("toolbar.searchPlaceholder")}
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="native-field h-7 w-full min-w-0 ps-7 pe-2 text-[12px] bg-input border border-border-app rounded-md text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-blue-500 focus:border-blue-500 disabled:cursor-not-allowed"
            />
          </div>
          {hasDispatcharr && dispatcharrError !== null && !dispatcharrView && (
            <div className="flex shrink-0 items-center gap-1.5 text-[12px] text-red-400">
              <span>{t("app.errorBoundary.title")}</span>
              <button
                type="button"
                onClick={retryDispatcharrMod}
                className="px-2 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
              >
                {t("app.errorBoundary.tryAgain")}
              </button>
            </div>
          )}
          {dispatcharrView && dispatcharrConnected && (
            <div className="flex shrink-0 items-center gap-2">
              <LazyFeature
                key="DispatcharrFindButton"
                loader={dispatcharrFindButtonLazy}
                featureName="DispatcharrFindButton"
                errorFallback={(retry, _err, { attempt, reload }) => {
                  const actionLabel = `${t("dispatcharr.findStreams")} — ${
                    attempt > 0 ? t("banners.providerDown.reload") : t("app.errorBoundary.tryAgain")
                  }`;
                  return (
                    <button
                      type="button"
                      onClick={attempt > 0 ? reload : retry}
                      aria-label={actionLabel}
                      title={actionLabel}
                      className="px-2 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                    >
                      {actionLabel}
                    </button>
                  );
                }}
                componentProps={{ view: dispatcharrView }}
              />
              {visibleDispatcharrPrimaries && (
                <LazyFeature
                  key="DispatcharrFixAll"
                  loader={dispatcharrFixAllLazy}
                  featureName="DispatcharrFixAll"
                  errorFallback={(retry, _err, { attempt, reload }) => {
                    const actionLabel = `${t("dispatcharr.fixAll.fixAll", {
                      count: visibleDispatcharrPrimaries.length,
                    })} — ${
                      attempt > 0
                        ? t("banners.providerDown.reload")
                        : t("app.errorBoundary.tryAgain")
                    }`;
                    return (
                      <button
                        type="button"
                        onClick={attempt > 0 ? reload : retry}
                        disabled={inScanSession}
                        aria-label={actionLabel}
                        title={actionLabel}
                        className="px-2 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors disabled:opacity-40"
                      >
                        {actionLabel}
                      </button>
                    );
                  }}
                  componentProps={{
                    view: dispatcharrView,
                    visiblePrimaries: visibleDispatcharrPrimaries,
                    filtered:
                      deferredSearch.trim() !== "" ||
                      groupFilter !== "all" ||
                      statusFilter !== "all",
                    disabled: inScanSession,
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export default ToolbarFull;
