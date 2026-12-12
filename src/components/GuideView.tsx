import { useVirtualizer } from "@tanstack/react-virtual";
import { CircleCheck, CircleX, Download, Play } from "lucide-react";
import {
  memo,
  type RefObject,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { resultAtIndex } from "../hooks/useScan.helpers";
import type { ArchivePlayOptions } from "../hooks/useStreamPlayer";
import { formatCount, getLocale, localeDirection, t } from "../i18n";
import { translateReason } from "../i18n/reasons";
import { archiveBadgeText, hasArchive, resolveArchivePlayback } from "../lib/archive";
import { archiveRequestIsCurrent, checkArchiveCast } from "../lib/archiveConnection";
import { isArchiveDownloadRunning, startArchiveDownload } from "../lib/archiveDownload";
import {
  type ArchiveProbeOutcome,
  probeArchivePoint,
  verifyArchivePointResponse,
} from "../lib/archiveProbe";
import {
  channelArchiveStream,
  channelPrimary,
  expandDispatcharrSelection,
  filterDispatcharrPrimaries,
  getDispatcharrView,
} from "../lib/dispatcharr";
import { fetchGuideProgrammes } from "../lib/epgLoader";
import { filterResultsShared } from "../lib/filters";
import {
  guideProgrammesInWindow,
  indexGuideProgrammes,
  inlineScrollOffset,
  programmePlaybackAvailability,
  setInlineScrollOffset,
} from "../lib/guideProgrammes";
import { isSingleConnectionPlaylist } from "../lib/playbackMeta";
import { isScanActive } from "../lib/scanState";
import { isInputLikeTarget } from "../lib/shortcuts";
import { captureTableSelection } from "../lib/tableSelection";
import { dayLabel, startOfDayEpochS, timeLabel } from "../lib/timeFormat";
import type { ChannelResult, EpgProgramme } from "../lib/types";
import { useAppStore } from "../store";
import { ChannelLogo } from "./ChannelLogo";

// The guide is one continuous canvas: trackpad scrolling moves through time
// horizontally (toward the channel column = into the past) and through channels
// vertically. The channel column and the time axis stay pinned with position:
// sticky. Horizontal offsets are inline-start relative, so Arabic and Persian
// mirror the timeline: channels on the right, time flowing leftward.
const ROW_HEIGHT_PX = 32;
const AXIS_HEIGHT_PX = 22;
const CHANNEL_COL_PX = 180;
const PX_PER_HOUR = 240;
// Dispatcharr guide downloads stop here too (`GUIDE_MAX_PREV_DAYS` in dispatcharr.rs).
const MAX_GUIDE_DEPTH_DAYS = 14;
const GUIDE_CLOCK_INTERVAL_MS = 30_000;
/** Programmes outside the viewport by more than this are not rendered. */
const RENDER_BUFFER_S = 2 * 3600;
/** Visible-range changes are quantized so scrolling does not re-render rows every frame. */
const RENDER_STEP_S = 1800;
const EMPTY_EPG_SOURCES: readonly string[] = [];

interface GuideSelection {
  result: ChannelResult;
  programme: EpgProgramme;
}

/**
 * Archive channels can replay any programme inside their depth. Channels
 * without catch-up can only play the programme airing right now, live.
 */
function isProgrammePlayable(selection: GuideSelection, nowEpochS: number): boolean {
  const available = programmePlaybackAvailability(selection.result, selection.programme, nowEpochS);
  return available.live || available.archive;
}

function programmePlayLabel(selection: GuideSelection, nowEpochS: number): string {
  const available = programmePlaybackAvailability(selection.result, selection.programme, nowEpochS);
  return available.archive
    ? available.live
      ? t("guide.playFromBeginning")
      : t("guide.play")
    : t("guide.playLive");
}

function selectionKey(selection: GuideSelection | null): string | null {
  return selection ? `${selection.result.index}:${selection.programme.start}` : null;
}

function playOptionsFor(selection: GuideSelection): ArchivePlayOptions {
  return {
    startEpochS: selection.programme.start,
    endEpochS: selection.programme.stop,
    title: selection.programme.title,
  };
}

interface GuideRowProps {
  result: ChannelResult;
  spanFrom: number;
  spanTo: number;
  renderFrom: number;
  renderTo: number;
  nowEpochS: number;
  selectedKey: string | null;
  onSelect: (selection: GuideSelection) => void;
  onActivate: (selection: GuideSelection) => void;
  onPlayLive: (result: ChannelResult) => void;
  onContextMenu: (selection: GuideSelection, x: number, y: number) => void;
}

interface GuideProgrammeProps
  extends Pick<
    GuideRowProps,
    "result" | "spanFrom" | "spanTo" | "nowEpochS" | "onSelect" | "onActivate" | "onContextMenu"
  > {
  programme: EpgProgramme;
  selected: boolean;
}

// Most programmes stay on screen when the buffered window moves. Memoizing
// each button lets those cells keep their rendered content and handlers.
const GuideProgramme = memo(function GuideProgramme({
  result,
  programme,
  spanFrom,
  spanTo,
  nowEpochS,
  selected,
  onSelect,
  onActivate,
  onContextMenu,
}: GuideProgrammeProps) {
  const offset = ((Math.max(programme.start, spanFrom) - spanFrom) / 3600) * PX_PER_HOUR;
  const width = ((Math.min(programme.stop, spanTo) - spanFrom) / 3600) * PX_PER_HOUR - offset;
  if (width < 2) return null;
  const selection: GuideSelection = { result, programme };
  const playable = isProgrammePlayable(selection, nowEpochS);
  const startLabel = timeLabel(programme.start);
  const ensureTooltip = (button: HTMLButtonElement) => {
    const tooltipParams = {
      start: startLabel,
      stop: timeLabel(programme.stop),
      title: programme.title,
    };
    const nextTitle = playable
      ? hasArchive(result)
        ? t("guide.programmeTooltip", tooltipParams)
        : t("guide.programmeTooltipLiveNow", tooltipParams)
      : t("guide.programmeTooltipUnavailable", tooltipParams);
    if (button.title !== nextTitle) {
      button.title = nextTitle;
    }
  };
  return (
    <button
      type="button"
      onClick={() => onSelect(selection)}
      onDoubleClick={() => playable && onActivate(selection)}
      onMouseEnter={(event) => ensureTooltip(event.currentTarget)}
      onFocus={(event) => ensureTooltip(event.currentTarget)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onSelect(selection);
        onContextMenu(selection, event.clientX, event.clientY);
      }}
      className={`absolute inset-y-[3px] flex items-center gap-1 overflow-hidden rounded px-1.5 text-start text-[10.5px] transition-colors ${
        selected
          ? "bg-violet-500/35 text-violet-100 ring-1 ring-violet-400/70"
          : playable
            ? "bg-violet-500/12 text-text-primary ring-1 ring-violet-500/20 hover:bg-violet-500/25"
            : "bg-panel-subtle text-text-tertiary ring-1 ring-border-subtle"
      }`}
      style={{ insetInlineStart: `${offset}px`, width: `${width - 1}px` }}
    >
      <span className="shrink-0 text-[9px] tabular-nums opacity-70">{startLabel}</span>
      <span className="truncate" dir="auto">
        {programme.title}
      </span>
    </button>
  );
});

const GuideRow = memo(function GuideRow({
  result,
  spanFrom,
  spanTo,
  renderFrom,
  renderTo,
  nowEpochS,
  selectedKey,
  onSelect,
  onActivate,
  onPlayLive,
  onContextMenu,
}: GuideRowProps) {
  const [programmes, setProgrammes] = useState<EpgProgramme[] | null>(null);
  const playlist = useAppStore((state) => state.playlist);
  const epgScopeVersion = useAppStore((state) => state.epgScopeVersion);
  const epgSources = useAppStore(
    (state) =>
      state.playlist?.epg_sources_by_playlist[result.playlist] ??
      state.playlist?.epg_sources ??
      EMPTY_EPG_SOURCES,
  );
  const epgSourceKey = useMemo(() => epgSources.join("\0"), [epgSources]);

  useEffect(() => {
    let stale = false;
    setProgrammes(null);
    if (!result.tvg_id) {
      setProgrammes([]);
      return;
    }
    fetchGuideProgrammes(result, spanFrom, spanTo).then((list) => {
      if (!stale) setProgrammes(list);
    });
    return () => {
      stale = true;
    };
  }, [result.playlist, result.tvg_id, epgSourceKey, playlist, epgScopeVersion, spanFrom, spanTo]);

  const programmeIndex = useMemo(
    () => (programmes ? indexGuideProgrammes(programmes) : null),
    [programmes],
  );
  const visibleProgrammes = useMemo(
    () => (programmeIndex ? guideProgrammesInWindow(programmeIndex, renderFrom, renderTo) : []),
    [programmeIndex, renderFrom, renderTo],
  );

  return (
    <div className="channel-row guide-row flex h-full items-stretch border-b border-border-subtle hover:bg-panel-subtle">
      <div
        className="sticky start-0 z-10 shrink-0 border-e border-border-subtle"
        style={{ width: `${CHANNEL_COL_PX}px`, background: "var(--dropdown-bg)" }}
      >
        <button
          type="button"
          className="guide-channel-button flex h-full w-full items-center gap-1.5 px-2 text-start"
          onClick={() => {
            const state = useAppStore.getState();
            // A Dispatcharr channel row stands for all of its streams, and
            // selects its primary even when the row shows its catch-up stream.
            const view = getDispatcharrView(state.resultChunks, state.dispatcharrOrders);
            const primary = channelPrimary(view, result);
            state.setSelectedChannel(primary);
            state.setSelectedChannelIndices(
              expandDispatcharrSelection(view, [primary.index]),
              1,
              captureTableSelection(view, [primary.index]),
            );
          }}
          onDoubleClick={() => onPlayLive(result)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onPlayLive(result);
            }
          }}
          title={t("guide.channelTooltip", { name: result.name })}
        >
          <ChannelLogo result={result} size={20} />
          <span
            className="min-w-0 flex-1 truncate text-[11px] font-semibold"
            title={result.name}
            dir="auto"
          >
            {result.name}
          </span>
          {hasArchive(result) && (
            <span className="shrink-0 text-[9px] font-bold uppercase text-violet-400">
              {archiveBadgeText(result)}
            </span>
          )}
        </button>
      </div>
      <div className="relative min-w-0 flex-1">
        {programmes === null ? (
          <div
            className="sticky flex h-full w-max items-center px-2 text-[10px] text-text-tertiary"
            style={{ insetInlineStart: `${CHANNEL_COL_PX}px` }}
          >
            <span className="me-1.5 inline-block h-1.5 w-1.5 rounded-full bg-text-tertiary/60" />
            {t("guide.loading")}
          </div>
        ) : programmes.length === 0 ? (
          <div
            className="sticky flex h-full w-max items-center px-2 text-[10px] text-text-tertiary"
            style={{ insetInlineStart: `${CHANNEL_COL_PX}px` }}
          >
            {result.tvg_id ? t("guide.noProgrammeData") : t("guide.noEpgId")}
          </div>
        ) : (
          visibleProgrammes.map((programme) => (
            <GuideProgramme
              key={programme.start}
              result={result}
              programme={programme}
              spanFrom={spanFrom}
              spanTo={spanTo}
              nowEpochS={nowEpochS}
              selected={selectedKey === `${result.index}:${programme.start}`}
              onSelect={onSelect}
              onActivate={onActivate}
              onContextMenu={onContextMenu}
            />
          ))
        )}
      </div>
    </div>
  );
});

interface ProgrammeMenuState {
  selection: GuideSelection;
  x: number;
  y: number;
}

export function GuideView({
  onPlayArchive,
  onPlayLive: playResultLive,
  headerPortalRef,
}: {
  onPlayArchive: (result: ChannelResult, options: ArchivePlayOptions) => void;
  /** Channels without catch-up play live when their current programme is activated. */
  onPlayLive: (result: ChannelResult) => void;
  /**
   * macOS: the toolbar slot the table's column header normally fills. The
   * control strip renders there so the glass toolbar keeps the same height in
   * both modes; WebKit's glass layer does not shrink when the toolbar does,
   * and would otherwise cover the top of the guide.
   */
  headerPortalRef?: RefObject<HTMLDivElement | null>;
}) {
  const resultChunks = useAppStore((s) => s.resultChunks);
  const resultPositions = useAppStore((s) => s.resultPositions);
  const dispatcharrOrders = useAppStore((s) => s.dispatcharrOrders);
  // A Dispatcharr channel's guide row is its catch-up stream; live plays the
  // primary, as in the table. Reading store state on click keeps onPlayLive's
  // identity constant so GuideRow/GuideProgramme memo never breaks on scan flushes.
  const onPlayLive = useCallback(
    (result: ChannelResult) => {
      const { resultChunks: latestChunks, dispatcharrOrders: latestOrders } =
        useAppStore.getState();
      playResultLive(channelPrimary(getDispatcharrView(latestChunks, latestOrders), result));
    },
    [playResultLive],
  );
  const playlist = useAppStore((s) => s.playlist);
  const search = useDeferredValue(useAppStore((s) => s.search));
  const groupFilter = useAppStore((s) => s.groupFilter);
  const statusFilter = useAppStore((s) => s.statusFilter);
  const duplicateIndices = useAppStore((s) => s.duplicateIndices);
  const separatePlaceholder = useAppStore((s) => s.settings.separate_placeholder_status);
  const archiveProbes = useAppStore((s) => s.archiveProbes);
  const setViewMode = useAppStore((s) => s.setViewMode);
  const guideFocusChannelIndex = useAppStore((s) => s.guideFocusChannelIndex);
  const setGuideFocusChannelIndex = useAppStore((s) => s.setGuideFocusChannelIndex);
  const scanState = useAppStore((s) => s.scanState);
  const archiveVerifyRun = useAppStore((s) => s.archiveVerifyRun);
  const archiveGuideTestRunning = useAppStore((s) => s.archiveGuideTestRunning);
  const archiveProbeRunning = useAppStore((s) => s.runningArchiveProbeCount > 0);
  const playIntentActive = useAppStore((s) => s.playIntentActive);
  const castActive = useAppStore((s) => s.castActive);
  const sampleCaptureActive = useAppStore((s) => s.sampleCaptureActive);

  const [nowEpochS, setNowEpochS] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const interval = window.setInterval(
      () => setNowEpochS(Math.floor(Date.now() / 1000)),
      GUIDE_CLOCK_INTERVAL_MS,
    );
    return () => window.clearInterval(interval);
  }, []);

  // Every live channel that matches the toolbar filters; catch-up is not required.
  // A Dispatcharr channel appears once, through the stream Dispatcharr plays
  // its catch-up from, else its primary.
  const channels = useMemo(() => {
    const dispatcharrView = getDispatcharrView(resultChunks, dispatcharrOrders);
    const matching = dispatcharrView
      ? filterDispatcharrPrimaries(
          dispatcharrView,
          search,
          groupFilter,
          statusFilter,
          duplicateIndices,
          separatePlaceholder,
          archiveProbes,
        )
      : filterResultsShared(
          resultChunks,
          search,
          groupFilter,
          statusFilter,
          duplicateIndices,
          separatePlaceholder,
          archiveProbes,
        );
    return matching
      .filter((result) => result.content_type === "live")
      .map((primary) => {
        const channel = dispatcharrView?.byPrimaryIndex.get(primary.index);
        return (channel && channelArchiveStream(channel)) || primary;
      });
  }, [
    dispatcharrOrders,
    resultChunks,
    search,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    archiveProbes,
  ]);

  const maxDepthDays = useMemo(() => {
    const deepest = channels.reduce(
      (max, channel) => Math.max(max, hasArchive(channel) ? (channel.catchup_days ?? 1) : 0),
      1,
    );
    return Math.min(MAX_GUIDE_DEPTH_DAYS, deepest);
  }, [channels]);

  // The canvas spans local midnight `maxDepthDays` ago through the end of today.
  const today = startOfDayEpochS(0, new Date(nowEpochS * 1000));
  const spanFrom = useMemo(
    () => startOfDayEpochS(maxDepthDays, new Date(today * 1000)),
    [maxDepthDays, today],
  );
  // End of the current day, tracked from the ticking clock so an app left
  // open past midnight keeps today's programmes and the now marker.
  const spanTo = useMemo(() => startOfDayEpochS(-1, new Date(today * 1000)), [today]);
  const totalWidthPx = CHANNEL_COL_PX + ((spanTo - spanFrom) / 3600) * PX_PER_HOUR;
  const xOf = useCallback(
    (epochS: number) => CHANNEL_COL_PX + ((epochS - spanFrom) / 3600) * PX_PER_HOUR,
    [spanFrom],
  );

  const [selectedProgramme, setSelection] = useState<GuideSelection | null>(null);
  const [openMenu, setMenu] = useState<ProgrammeMenuState | null>(null);
  // Catch-up metadata can arrive after selection, when the provider refreshes
  // the playlist. Keep the programme but use the channel's current metadata;
  // a Dispatcharr channel resolves to its current primary, which an edit can
  // change.
  const currentResult = useCallback(
    (selected: ChannelResult) => {
      const channel = getDispatcharrView(resultChunks, dispatcharrOrders)?.byStreamIndex.get(
        selected.index,
      );
      if (channel) return channelArchiveStream(channel) ?? channel.primary;
      return (
        resultAtIndex({ resultChunks, positions: resultPositions }, selected.index) ?? selected
      );
    },
    [resultChunks, resultPositions, dispatcharrOrders],
  );
  const selection = useMemo(
    () =>
      selectedProgramme && {
        ...selectedProgramme,
        result: currentResult(selectedProgramme.result),
      },
    [selectedProgramme, currentResult],
  );
  const menu = useMemo(
    () =>
      openMenu && {
        ...openMenu,
        selection: {
          ...openMenu.selection,
          result: currentResult(openMenu.selection.result),
        },
      },
    [openMenu, currentResult],
  );
  const [testOutcome, setTestOutcome] = useState<ArchiveProbeOutcome | null>(null);
  const [testing, setTesting] = useState(false);
  const testRequestRef = useRef(0);
  const downloadRequestRef = useRef(0);
  const selectionRef = useRef<GuideSelection | null>(null);

  useLayoutEffect(() => {
    selectionRef.current = null;
    setSelection(null);
    setMenu(null);
    setTestOutcome(null);
    return () => {
      testRequestRef.current += 1;
      downloadRequestRef.current += 1;
    };
  }, [playlist]);

  // Esc closes the menu, then returns to the table view.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isInputLikeTarget(event.target)) return;
      if (menu) {
        setMenu(null);
        return;
      }
      setViewMode("table");
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [setViewMode, menu]);

  // The scroller mounts only once there are channels (catch-up flags can
  // arrive after the playlist), so it is tracked as state: effects that need
  // it must re-run when it appears, not just on first render.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const parentRef = useRef<HTMLDivElement | null>(null);
  const initialScrollDone = useRef(false);
  const attachScrollEl = useCallback((el: HTMLDivElement | null) => {
    parentRef.current = el;
    // A remounted scroller (filters emptied and refilled) starts over at now.
    if (!el) initialScrollDone.current = false;
    setScrollEl(el);
  }, []);
  const virtualizer = useVirtualizer({
    count: channels.length,
    getScrollElement: () => scrollEl,
    estimateSize: () => ROW_HEIGHT_PX,
    overscan: 10,
    scrollMargin: AXIS_HEIGHT_PX,
    useFlushSync: false,
  });

  // Horizontal window actually rendered, quantized to keep row props stable.
  // Until the scroller reports its viewport, render only the hours around now;
  // the full span would put thousands of programme boxes in the DOM.
  const [renderRange, setRenderRange] = useState<{ from: number; to: number }>(() => {
    const now = Math.floor(Date.now() / 1000);
    return { from: now - 8 * 3600, to: now + 3 * 3600 };
  });
  const [activeDay, setActiveDay] = useState(() => startOfDayEpochS(0));
  const activeDayButtonRef = useRef<HTMLButtonElement | null>(null);
  // The UI language is fixed for the life of the window.
  const rtl = localeDirection(getLocale()) === "rtl";
  const lastScrollLeft = useRef<number | null>(null);
  const updateRenderRange = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    lastScrollLeft.current = el.scrollLeft;
    const scrolled = inlineScrollOffset(el, rtl);
    // The pinned channel column covers the canvas prefix. The first visible
    // programme time is therefore `scrolled` pixels beyond spanFrom.
    const firstVisibleTime = spanFrom + (scrolled / PX_PER_HOUR) * 3600;
    setActiveDay(startOfDayEpochS(0, new Date(firstVisibleTime * 1000)));
    const fromS = spanFrom + ((scrolled - CHANNEL_COL_PX) / PX_PER_HOUR) * 3600;
    const toS = spanFrom + ((scrolled + el.clientWidth - CHANNEL_COL_PX) / PX_PER_HOUR) * 3600;
    const from = Math.floor((fromS - RENDER_BUFFER_S) / RENDER_STEP_S) * RENDER_STEP_S;
    const to = Math.ceil((toS + RENDER_BUFFER_S) / RENDER_STEP_S) * RENDER_STEP_S;
    setRenderRange((prev) => (prev.from === from && prev.to === to ? prev : { from, to }));
  }, [spanFrom, rtl]);

  const scrollFrameRef = useRef<number | null>(null);
  const handleScroll = useCallback(() => {
    setMenu(null);
    // Vertical scrolling only changes the virtual rows, not the time window.
    if (parentRef.current?.scrollLeft === lastScrollLeft.current) return;
    if (scrollFrameRef.current != null) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      updateRenderRange();
    });
  }, [updateRenderRange]);
  useEffect(
    () => () => {
      if (scrollFrameRef.current != null) window.cancelAnimationFrame(scrollFrameRef.current);
    },
    [],
  );

  const scrollToTime = useCallback(
    (epochS: number, fraction = 0.7) => {
      const el = parentRef.current;
      if (!el) return;
      const viewport = Math.max(0, el.clientWidth - CHANNEL_COL_PX);
      setInlineScrollOffset(
        el,
        Math.max(0, xOf(epochS) - CHANNEL_COL_PX - viewport * fraction),
        rtl,
      );
      updateRenderRange();
    },
    [xOf, updateRenderRange, rtl],
  );

  // First paint: put "now" toward the far edge so the recent past fills the view.
  useLayoutEffect(() => {
    if (!scrollEl || initialScrollDone.current) return;
    initialScrollDone.current = true;
    scrollToTime(Math.floor(Date.now() / 1000));
  }, [scrollEl, scrollToTime]);
  const previousSpanFrom = useRef(spanFrom);
  useLayoutEffect(() => {
    const delta = previousSpanFrom.current - spanFrom;
    previousSpanFrom.current = spanFrom;
    if (delta === 0 || !scrollEl) return;
    // Keep the same wall-clock time visible when the canvas start moves.
    setInlineScrollOffset(
      scrollEl,
      inlineScrollOffset(scrollEl, rtl) + (delta / 3600) * PX_PER_HOUR,
      rtl,
    );
    updateRenderRange();
  }, [spanFrom, scrollEl, updateRenderRange, rtl]);
  useEffect(() => {
    if (!scrollEl) return;
    const observer = new ResizeObserver(updateRenderRange);
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [scrollEl, updateRenderRange]);

  // Right-click "Browse Catch-up" lands on the requested channel.
  useEffect(() => {
    if (guideFocusChannelIndex == null || !scrollEl) return;
    const rowIndex = channels.findIndex((channel) => channel.index === guideFocusChannelIndex);
    if (rowIndex >= 0) {
      virtualizer.scrollToIndex(rowIndex, { align: "center" });
    }
    setGuideFocusChannelIndex(null);
  }, [guideFocusChannelIndex, channels, virtualizer, setGuideFocusChannelIndex, scrollEl]);

  // Close the programme menu on outside clicks.
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [menu]);

  /** Single-connection providers cannot take a second stream while one is busy. */
  const providerBusy = (allowExternal = false) => {
    const state = useAppStore.getState();
    return (
      isScanActive(state.scanState) ||
      state.archiveVerifyRun != null ||
      state.archiveGuideTestRunning ||
      state.runningArchiveProbeCount > 0 ||
      (isSingleConnectionPlaylist(state.playlist) &&
        (state.playIntentActive ||
          state.castActive ||
          (!allowExternal && state.externalPlaybackActive) ||
          state.externalLaunchPendingCount > 0 ||
          state.sampleCaptureActive ||
          isArchiveDownloadRunning(state.archiveDownloads)))
    );
  };

  const activate = (target: GuideSelection) => {
    if (testing) return;
    const available = programmePlaybackAvailability(
      target.result,
      target.programme,
      Math.floor(Date.now() / 1000),
    );
    if (!available.live && !available.archive) return;
    if (!available.archive) {
      onPlayLive(target.result);
      return;
    }
    onPlayArchive(target.result, playOptionsFor(target));
  };

  const playLive = (target: GuideSelection) => {
    if (
      testing ||
      !programmePlaybackAvailability(target.result, target.programme, Math.floor(Date.now() / 1000))
        .live
    )
      return;
    onPlayLive(target.result);
  };

  const runTest = async (target: GuideSelection | null = selection) => {
    if (!target) return;
    const initial = useAppStore.getState();
    if (providerBusy(true)) {
      initial.setMenuInfo(t("guide.menu.providerBusy"));
      return;
    }
    const requestId = ++testRequestRef.current;
    if (isSingleConnectionPlaylist(initial.playlist)) {
      const ready = await checkArchiveCast(initial, () => requestId === testRequestRef.current);
      if (requestId !== testRequestRef.current || !archiveRequestIsCurrent(initial)) return;
      if (!ready) return;
      if (providerBusy(true)) {
        initial.setMenuInfo(t("guide.menu.providerBusy"));
        return;
      }
    }
    const state = useAppStore.getState();
    if (
      state.externalPlaybackActive &&
      isSingleConnectionPlaylist(state.playlist) &&
      !window.confirm(t("archive.confirmCloseExternalPlayerTest"))
    )
      return;
    const testedSelectionKey = selectionKey(target);
    const playlistAtStart = state.playlist;
    const now = Math.floor(Date.now() / 1000);
    if (target.programme.start > now) return;
    state.setExternalPlaybackActive(false);
    setTesting(true);
    setTestOutcome(null);
    state.setArchiveGuideTestRunning(true);
    const point = {
      label: timeLabel(target.programme.start),
      daysBack: Math.round((now - target.programme.start) / 86_400),
      startEpochS: target.programme.start,
    };
    let outcome: ArchiveProbeOutcome | null = null;
    try {
      const probed = await probeArchivePoint(target.result, point, now);
      outcome = probed ? verifyArchivePointResponse(probed) : null;
    } catch (error) {
      outcome = {
        label: point.label,
        daysBack: point.daysBack,
        ok: false,
        depthVerified: false,
        requestedStartEpochS: point.startEpochS,
        requestUrl: target.result.url,
        responseUrl: null,
        latencyMs: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const currentState = useAppStore.getState();
    currentState.setArchiveGuideTestRunning(false);
    if (
      currentState.playlist === playlistAtStart &&
      requestId === testRequestRef.current &&
      selectionKey(selectionRef.current) === testedSelectionKey
    ) {
      setTestOutcome(outcome);
    }
    setTesting(false);
  };

  const copyArchiveUrl = async (target: GuideSelection) => {
    const resolved = resolveArchivePlayback(target.result, {
      startEpochS: target.programme.start,
      endEpochS: target.programme.stop,
    });
    if (resolved) await navigator.clipboard.writeText(resolved.url);
  };

  const testBlocked =
    testing ||
    isScanActive(scanState) ||
    archiveVerifyRun !== null ||
    archiveGuideTestRunning ||
    archiveProbeRunning ||
    ((playIntentActive || castActive || sampleCaptureActive) &&
      isSingleConnectionPlaylist(playlist));
  const selectionAvailability =
    selection && programmePlaybackAvailability(selection.result, selection.programme, nowEpochS);
  const menuAvailability =
    menu &&
    programmePlaybackAvailability(menu.selection.result, menu.selection.programme, nowEpochS);
  const selectionPlayable = selectionAvailability?.live || selectionAvailability?.archive;
  const menuPlayable = menuAvailability?.live || menuAvailability?.archive;
  const menuArchive = menu != null && hasArchive(menu.selection.result);
  const selectionHasBothRoutes = selectionAvailability?.live && selectionAvailability.archive;
  const menuHasBothRoutes = menuAvailability?.live && menuAvailability.archive;

  const select = useCallback((next: GuideSelection) => {
    testRequestRef.current += 1;
    selectionRef.current = next;
    setSelection(next);
    setTestOutcome(null);
    setTesting(false);
  }, []);
  const openProgrammeMenu = useCallback(
    (target: GuideSelection, x: number, y: number) => setMenu({ selection: target, x, y }),
    [],
  );
  const activateRef = useRef(activate);
  activateRef.current = activate;
  const activateStable = useCallback((target: GuideSelection) => activateRef.current(target), []);

  // Hour ticks and day boundaries across the whole span.
  const axis = useMemo(() => {
    const hours: number[] = [];
    for (let t = spanFrom; t < spanTo; t += 3600) hours.push(t);
    const days: number[] = [];
    for (let offset = maxDepthDays; offset >= 0; offset -= 1) {
      days.push(startOfDayEpochS(offset, new Date(today * 1000)));
    }
    return { hours, days, dayStarts: new Set(days) };
  }, [spanFrom, spanTo, maxDepthDays, today]);

  const dayTabs = useMemo(
    () => Array.from({ length: maxDepthDays + 1 }, (_, index) => maxDepthDays - index),
    [maxDepthDays],
  );

  const portalTarget = headerPortalRef?.current ?? null;
  useEffect(() => {
    activeDayButtonRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeDay, maxDepthDays, portalTarget]);

  // Control strip: day jumps, selection actions.
  const controlStrip = (
    <div
      className={
        portalTarget
          ? "flex h-8 select-none items-center gap-2 px-3"
          : "flex shrink-0 select-none items-center gap-2 border-b border-border-subtle bg-panel-muted px-3 py-1.5"
      }
    >
      <div className="guide-day-tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {dayTabs.map((offset) => {
          const day = startOfDayEpochS(offset, new Date(nowEpochS * 1000));
          const active = day === activeDay;
          return (
            <button
              key={day}
              ref={active ? activeDayButtonRef : undefined}
              type="button"
              aria-pressed={active}
              onClick={() =>
                offset === 0 ? scrollToTime(nowEpochS) : scrollToTime(day + 6 * 3600, 0)
              }
              className={`shrink-0 rounded-md px-2.5 py-0.5 text-[11px] transition-colors ${
                active
                  ? "bg-btn text-text-primary"
                  : "text-text-secondary hover:bg-panel-subtle hover:text-text-primary"
              }`}
            >
              {dayLabel(day + 43_200, new Date(nowEpochS * 1000))}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => scrollToTime(nowEpochS)}
          className="shrink-0 rounded-md px-2.5 py-0.5 text-[11px] text-text-primary hover:bg-panel-subtle"
        >
          {t("guide.now")}
        </button>
      </div>
      <div className="ms-auto flex min-w-0 max-w-[45%] items-center gap-2">
        {testOutcome &&
          (testOutcome.ok && testOutcome.depthVerified ? (
            <span className="flex items-center gap-1 text-[11px] font-medium text-green-400">
              <CircleCheck className="h-3 w-3" />
              {testOutcome.latencyMs != null
                ? t("archive.outcome.okWithLatency", {
                    latency: formatCount(testOutcome.latencyMs),
                  })
                : t("archive.outcome.ok")}
            </span>
          ) : testOutcome.ok ? (
            <span className="flex items-center gap-1 text-[11px] font-medium text-amber-400">
              <CircleCheck className="h-3 w-3" />
              {testOutcome.latencyMs != null
                ? t("archive.outcome.unverifiedWithLatency", {
                    latency: formatCount(testOutcome.latencyMs),
                  })
                : t("archive.outcome.unverified")}
            </span>
          ) : (
            <span
              className="flex items-center gap-1 text-[11px] font-medium text-red-400"
              title={testOutcome.error != null ? translateReason(testOutcome.error) : undefined}
            >
              <CircleX className="h-3 w-3" />
              {t("archive.outcome.failed")}
            </span>
          ))}
        {selection && (
          <>
            <span className="min-w-0 truncate text-[11px] text-text-secondary">
              <bdi className="font-medium text-violet-300">{selection.programme.title}</bdi> ·{" "}
              <bdi>{selection.result.name}</bdi> · {dayLabel(selection.programme.start)}{" "}
              {timeLabel(selection.programme.start)}
            </span>
            <button
              type="button"
              disabled={!selectionPlayable || testing}
              onClick={() => activate(selection)}
              title={selectionPlayable ? undefined : t("guide.outsideCatchupRange")}
              className="flex shrink-0 items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              {programmePlayLabel(selection, nowEpochS)}
            </button>
            {selectionHasBothRoutes && (
              <button
                type="button"
                disabled={testing}
                onClick={() => playLive(selection)}
                className="flex shrink-0 items-center gap-1 rounded-md border border-border-app bg-btn px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-btn-hover transition-colors disabled:opacity-40"
              >
                <Play className="h-3 w-3" /> {t("guide.playLive")}
              </button>
            )}
            <button
              type="button"
              disabled={testBlocked}
              onClick={() => void runTest()}
              className="shrink-0 rounded-md border border-border-app bg-btn px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-btn-hover transition-colors disabled:opacity-40"
            >
              {testing ? t("guide.testing") : t("guide.test")}
            </button>
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 select-none flex-col">
      {portalTarget ? createPortal(controlStrip, portalTarget) : controlStrip}

      {channels.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
          {t("guide.noMatchingChannels")}
        </div>
      ) : (
        <div
          ref={attachScrollEl}
          onScroll={handleScroll}
          onContextMenu={(event) => event.preventDefault()}
          className="native-scroll relative min-h-0 flex-1 overflow-auto"
        >
          <div style={{ width: `${totalWidthPx}px` }}>
            {/* Time axis, pinned to the top while channels scroll */}
            <div
              className="sticky top-0 z-20 flex border-b border-border-subtle bg-panel-muted text-[9px] text-text-tertiary"
              style={{ height: `${AXIS_HEIGHT_PX}px` }}
            >
              <div
                className="sticky start-0 z-30 shrink-0 border-e border-border-subtle"
                style={{ width: `${CHANNEL_COL_PX}px`, background: "var(--dropdown-bg)" }}
              />
              <div className="relative flex-1">
                {axis.hours.map((hour) =>
                  hour < renderRange.from || hour > renderRange.to ? null : (
                    <span
                      key={hour}
                      className="absolute top-0 flex h-full items-end border-s border-border-subtle/50 px-1 pb-0.5 tabular-nums"
                      style={{ insetInlineStart: `${xOf(hour) - CHANNEL_COL_PX}px` }}
                    >
                      {axis.dayStarts.has(hour) ? "" : timeLabel(hour)}
                    </span>
                  ),
                )}
                {axis.days.map((day) => (
                  <span
                    key={day}
                    className="absolute top-0 flex h-full items-end border-s border-border-app px-1 pb-0.5 text-[9px] font-semibold text-text-secondary"
                    style={{ insetInlineStart: `${xOf(day) - CHANNEL_COL_PX}px` }}
                  >
                    {dayLabel(day + 43_200)} 00:00
                  </span>
                ))}
              </div>
            </div>

            {/* Channel rows */}
            <div className="relative" style={{ height: `${virtualizer.getTotalSize()}px` }}>
              {/* Now marker */}
              {nowEpochS >= spanFrom && nowEpochS <= spanTo && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 z-[5] w-px bg-violet-400/80"
                  style={{ insetInlineStart: `${xOf(nowEpochS)}px` }}
                />
              )}
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const channel = channels[virtualRow.index];
                return (
                  <div
                    key={channel.index}
                    className="absolute inset-x-0"
                    style={{
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
                    }}
                  >
                    <GuideRow
                      result={channel}
                      spanFrom={spanFrom}
                      spanTo={spanTo}
                      renderFrom={renderRange.from}
                      renderTo={renderRange.to}
                      nowEpochS={nowEpochS}
                      selectedKey={
                        selection?.result.index === channel.index ? selectionKey(selection) : null
                      }
                      onSelect={select}
                      onActivate={activateStable}
                      onPlayLive={onPlayLive}
                      onContextMenu={openProgrammeMenu}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {menu && (
        <div
          ref={menuRef}
          data-no-window-drag
          className="fixed z-50 w-56 rounded-lg border border-border-app bg-dropdown py-1 shadow-2xl"
          style={{
            top: `${Math.max(0, Math.min(menu.y, window.innerHeight - (menuHasBothRoutes ? 240 : 200)))}px`,
            // w-56 (224px) plus a margin; RTL opens leftward from the cursor.
            left: `${rtl ? Math.max(8, menu.x - 224) : Math.min(menu.x, window.innerWidth - 232)}px`,
          }}
        >
          <div className="truncate px-3 pb-1 pt-1.5 text-[11px] text-text-tertiary">
            <bdi>{menu.selection.programme.title}</bdi> ·{" "}
            {timeLabel(menu.selection.programme.start)}
          </div>
          <button
            type="button"
            disabled={!menuPlayable || testing}
            onClick={() => {
              const target = menu.selection;
              setMenu(null);
              activate(target);
            }}
            className="flex w-full items-center gap-2 px-3 py-2 text-start text-[13px] hover:bg-btn-hover disabled:pointer-events-none disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" /> {programmePlayLabel(menu.selection, nowEpochS)}
          </button>
          {menuHasBothRoutes && (
            <button
              type="button"
              disabled={testing}
              onClick={() => {
                const target = menu.selection;
                setMenu(null);
                playLive(target);
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-start text-[13px] hover:bg-btn-hover disabled:pointer-events-none disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" /> {t("guide.playLive")}
            </button>
          )}
          {menuArchive && (
            <button
              type="button"
              disabled={!menuAvailability?.archive}
              onClick={async () => {
                const target = menu.selection;
                setMenu(null);
                const initial = useAppStore.getState();
                const request = ++downloadRequestRef.current;
                if (isSingleConnectionPlaylist(initial.playlist)) {
                  const ready = await checkArchiveCast(
                    initial,
                    () => request === downloadRequestRef.current,
                  );
                  if (request !== downloadRequestRef.current || !archiveRequestIsCurrent(initial))
                    return;
                  if (!ready) return;
                }
                if (providerBusy()) {
                  useAppStore.getState().setMenuInfo(t("guide.menu.providerBusy"));
                  return;
                }
                void startArchiveDownload(target.result, playOptionsFor(target));
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-start text-[13px] hover:bg-btn-hover disabled:pointer-events-none disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" /> {t("guide.menu.download")}
            </button>
          )}
          <div className="my-1 h-px bg-border-subtle" />
          <button
            type="button"
            disabled={testBlocked || !menuAvailability?.archive}
            onClick={() => {
              const target = menu.selection;
              setMenu(null);
              void runTest(target);
            }}
            className="w-full px-3 py-2 text-start text-[13px] hover:bg-btn-hover disabled:pointer-events-none disabled:opacity-50"
          >
            {t("guide.menu.testCatchup")}
          </button>
          <button
            type="button"
            onClick={() => {
              const target = menu.selection;
              setMenu(null);
              if (menuArchive) {
                void copyArchiveUrl(target);
              } else {
                void navigator.clipboard.writeText(target.result.url);
              }
            }}
            className="w-full px-3 py-2 text-start text-[13px] hover:bg-btn-hover"
          >
            {menuArchive ? t("guide.menu.copyArchiveUrl") : t("guide.menu.copyUrl")}
          </button>
        </div>
      )}
    </div>
  );
}
