import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import {
  type CSSProperties,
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
import { useFixPreferences } from "../hooks/useFixPreferences";
import { resultAtIndex } from "../hooks/useScan.helpers";
import { getLocale, localeDirection, t } from "../i18n";
import { translateReason } from "../i18n/reasons";
import { hasArchive } from "../lib/archive";
import { archiveRequestIsCurrent, checkArchiveCast } from "../lib/archiveConnection";
import { createArchiveProbeSequenceGuard, probeChannelArchive } from "../lib/archiveProbe";
import { channelRowHeightPixels } from "../lib/channelLogoSize";
import { getChannelErrorReason } from "../lib/channelResults";
import { getChannelTableLayout } from "../lib/channelTableLayout";
import type { DispatcharrChannelView, DispatcharrView } from "../lib/dispatcharr";
import { isDispatcharrPreview } from "../lib/dispatcharrMeta";
import type { ArchiveProbes, SortDirection, SortField, TableRowView } from "../lib/filters";
import {
  arrayRowView,
  CATCHUP_VERDICT_FILTERS,
  findRowIndex,
  resolveDefaultTableRows,
  sortResults,
  sortResultsWithStaticCache,
} from "../lib/filters";
import { formatVideoBitrate, statusLabel } from "../lib/format";
import { setLogoScrolling } from "../lib/logoCache";
import { measureUiPerf } from "../lib/perf";
import { isSingleConnectionPlaylist } from "../lib/playbackMeta";
import { isScanActive } from "../lib/scanState";
import {
  isInputLikeTarget,
  isPrimaryModifierPressed,
  SELECT_ALL_ROWS_EVENT,
} from "../lib/shortcuts";
import { detectChannelProtocol } from "../lib/streamProtocol";
import {
  COLUMN_DEFINITION_MAP,
  COLUMN_DEFINITIONS,
  COLUMN_ORDER_STORAGE_KEY,
  COLUMN_WIDTH_STORAGE_KEY,
  type ColumnKey,
  DEFAULT_COLUMN_ORDER,
  DEFAULT_COLUMN_WIDTHS,
  DEFAULT_VISIBLE_COLUMN_ORDER,
  parseStoredColumnOrder,
  parseStoredColumnWidths,
} from "../lib/tableColumns";
import { captureTableSelection, tableSelectionKeys } from "../lib/tableSelection";
import type { ChannelResult } from "../lib/types";
import { useAppStore } from "../store";
import { ChannelRow, type DispatcharrRowMeta, type StreamAction } from "./ChannelRow";
import type { DispatcharrTableFeatures } from "./DispatcharrTable";

export interface ChannelTableProps {
  onSelectChannel: (result: ChannelResult) => void;
  onOpenChannel?: (result: ChannelResult) => void;
  onOpenExternal?: (result: ChannelResult) => void;
  onScanSelected?: (selectedIndices: number[]) => void;
  /**
   * True when a Chromecast session is active. Enables arrow-key auto-open as
   * a "channel-surfing" redirect of the cast (debounced) even when no local
   * playback is in progress.
   */
  isCasting?: boolean;
  headerPortalRef?: RefObject<HTMLDivElement | null>;
  toolbarHeight: number;
}

/** ms to coalesce rapid arrow-key presses into one cast redirect. */
const CAST_REDIRECT_DEBOUNCE_MS = 300;
const DISPATCHARR_STATUS_WIDTH = 124;

type CopyAction = "name" | "url" | "m3u" | "metadata";

function noopRowEvent(_event: React.MouseEvent<HTMLDivElement>) {}

function buildM3uEntryText(channel: ChannelResult): string {
  return [channel.extinf_line, ...channel.metadata_lines, channel.url].join("\n");
}

const DEFAULT_VISIBLE_SINGLE_PLAYLIST_COLUMN_ORDER: ColumnKey[] =
  DEFAULT_VISIBLE_COLUMN_ORDER.filter((key) => key !== "playlist");

function buildChannelMetadataSummary(channel: ChannelResult): string {
  const unknown = t("common.unknown");
  const audioBitrate = channel.audio_bitrate
    ? t("format.kbps", { value: channel.audio_bitrate })
    : unknown;
  const resolvedStreamUrl = channel.stream_url?.trim() || null;
  const hasResolvedStreamUrl = !!resolvedStreamUrl && resolvedStreamUrl !== channel.url;
  const protocol = (detectChannelProtocol(channel) ?? unknown).toUpperCase();
  const errorReason = getChannelErrorReason(channel);

  const lines = [
    t("table.metadata.name", { value: channel.name }),
    t("table.metadata.group", { value: channel.group }),
    t("table.metadata.playlist", { value: channel.playlist }),
    t("table.metadata.status", { value: statusLabel(channel.status) }),
    t("table.metadata.protocol", { value: protocol }),
    t("table.metadata.errorReason", {
      value: errorReason ? translateReason(errorReason) : t("table.metadata.notApplicable"),
    }),
    t("table.metadata.url", { value: channel.url }),
    t("table.metadata.codec", { value: channel.codec ?? unknown }),
    t("table.metadata.hdr", { value: channel.hdr_format ?? unknown }),
    t("table.metadata.resolution", { value: channel.resolution ?? unknown }),
    t("table.metadata.videoBitrate", {
      value: channel.video_bitrate ? formatVideoBitrate(channel.video_bitrate) : unknown,
    }),
    t("table.metadata.audio", { bitrate: audioBitrate, codec: channel.audio_codec ?? unknown }),
    t("table.metadata.audioLayout", { value: channel.audio_channel_layout ?? unknown }),
  ];

  if (hasResolvedStreamUrl) {
    lines.splice(7, 0, t("table.metadata.resolvedUrl", { value: resolvedStreamUrl }));
  }

  return lines.join("\n");
}

function columnOrderMatchesDefaults(columnOrder: ColumnKey[], defaults: ColumnKey[]): boolean {
  if (columnOrder.length !== defaults.length) return false;
  return defaults.every((key, index) => columnOrder[index] === key);
}

function columnWidthsMatchDefaults(widths: Record<ColumnKey, number>): boolean {
  return DEFAULT_COLUMN_ORDER.every((key) => widths[key] === DEFAULT_COLUMN_WIDTHS[key]);
}

const isRtl = () => localeDirection(getLocale()) === "rtl";

/**
 * Menus open from the cursor toward the inline end: rightward in LTR,
 * leftward in RTL, where `x` is the menu's right edge.
 */
function menuPosition(x: number, y: number): CSSProperties {
  return isRtl()
    ? { top: `${y}px`, right: `${document.documentElement.clientWidth - x}px` }
    : { top: `${y}px`, left: `${x}px` };
}

function keepMenuInViewport(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
): { x: number; y: number } {
  const padding = 8;
  const viewportWidth = document.documentElement.clientWidth;
  const rtl = isRtl();
  // Clamp the distance from the viewport edge the menu opens away from.
  const inline = rtl ? viewportWidth - x : x;
  const maxInline = Math.max(padding, viewportWidth - menuWidth - padding);
  const clamped = Math.min(Math.max(inline, padding), maxInline);
  const maxY = Math.max(padding, window.innerHeight - menuHeight - padding);
  return {
    x: rtl ? viewportWidth - clamped : clamped,
    y: Math.min(Math.max(y, padding), maxY),
  };
}

/** Result indices a table selection stands for: a channel row stands for all
 *  of its streams; a primary stream row (negative key) for just its stream. */
function selectionIndices(
  view: DispatcharrView | null,
  keys: Iterable<number>,
  features?: DispatcharrTableFeatures,
): number[] {
  const rows: number[] = [];
  const streams: number[] = [];
  for (const key of keys) {
    if (key < 0) streams.push(-key - 1);
    else rows.push(key);
  }
  return Array.from(
    new Set([...(features?.expandDispatcharrSelection(view, rows) ?? rows), ...streams]),
  ).sort((a, b) => a - b);
}

const EMPTY_ARCHIVE_PROBES: ArchiveProbes = {};
const EMPTY_ROW_VIEW: TableRowView = arrayRowView([]);
const EMPTY_REVEAL_BAND = { start: 0, end: -1 };
const LOGO_SCROLL_IDLE_MS = 200;

function computeRevealBand(
  scrollTop: number,
  toolbarHeight: number,
  rowHeight: number,
  rowCount: number,
): { start: number; end: number } {
  if (scrollTop <= 0 || toolbarHeight <= 0 || rowHeight <= 0 || rowCount <= 0) {
    return EMPTY_REVEAL_BAND;
  }
  const start = Math.max(0, Math.floor((scrollTop - toolbarHeight) / rowHeight));
  const end = Math.min(rowCount - 1, Math.ceil(scrollTop / rowHeight) - 1);
  return end < start ? EMPTY_REVEAL_BAND : { start, end };
}

export const ChannelTable = memo(function ChannelTable({
  onSelectChannel,
  onOpenChannel,
  onOpenExternal,
  onScanSelected,
  isCasting: rawIsCasting,
  headerPortalRef,
  toolbarHeight,
  features,
}: ChannelTableProps & { features?: DispatcharrTableFeatures }) {
  const isCasting = rawIsCasting ?? false;
  const resultChunks = useAppStore((s) => s.resultChunks);
  const resultCount = useAppStore((s) => s.resultCount);
  const resultPositions = useAppStore((s) => s.resultPositions);
  const playlist = useAppStore((s) => s.playlist);
  const duplicateIndices = useAppStore((s) => s.duplicateIndices);
  const groupFilter = useAppStore((s) => s.groupFilter);
  const statusFilter = useAppStore((s) => s.statusFilter);
  const scanState = useAppStore((s) => s.scanState);
  const archiveGuideTestRunning = useAppStore((s) => s.archiveGuideTestRunning);
  const archiveProbeRunning = useAppStore((s) => s.runningArchiveProbeCount > 0);
  const archiveProbes = useAppStore((s) => s.archiveProbes);
  const isMac = useAppStore((s) => s.isMac);
  const channelLogoSize = useAppStore((s) => s.settings.channel_logo_size);
  const isPlaying = useAppStore((s) => s.playIntentActive);
  const singleConnection = useAppStore((s) => isSingleConnectionPlaylist(s.playlist));
  const externalPlaybackActive = useAppStore((s) => s.externalPlaybackActive);
  const externalLaunchPending = useAppStore((s) => s.externalLaunchPendingCount > 0);
  const sampleCaptureActive = useAppStore((s) => s.sampleCaptureActive);
  const separatePlaceholder = useAppStore((s) => s.settings.separate_placeholder_status);
  const onSelectionChange = useAppStore((s) => s.setSelectedChannelIndices);
  const savedSelection = useAppStore((s) => s.selectedTableSelection);
  const sourceGeneration = useAppStore((s) => s.playlistSourceGeneration);
  const dispatcharrOrders = useAppStore((s) => s.dispatcharrOrders);
  const dispatcharrRowStates = useAppStore((s) => s.dispatcharrRowStates);
  const dispatcharrView = useMemo(
    () => features?.getDispatcharrView(resultChunks, dispatcharrOrders) ?? null,
    [features, resultChunks, dispatcharrOrders],
  );
  const dispatcharrViewRef = useRef(dispatcharrView);
  dispatcharrViewRef.current = dispatcharrView;

  // A Dispatcharr channel row's catch-up actions go through the stream
  // Dispatcharr plays its catch-up from; play and copy keep the primary.
  const archiveTarget = useCallback(
    (key: number, result: ChannelResult): ChannelResult => {
      const channel = key >= 0 ? dispatcharrView?.byPrimaryIndex.get(key) : undefined;
      return (channel && features?.cells.channelArchiveStream(channel)) || result;
    },
    [dispatcharrView, features],
  );
  const [restoredSelection] = useState(() => {
    const state = useAppStore.getState();
    const saved = state.selectedTableSelection;
    return saved?.sourceGeneration === state.playlistSourceGeneration ? saved.rows : null;
  });
  const selectionSourceRef = useRef(sourceGeneration);
  const selectionViewRef = useRef(dispatcharrView);
  const selectionExpansionPendingRef = useRef(false);
  const [expandedChannels, setExpandedChannels] = useState<ReadonlySet<number>>(
    () =>
      new Set(
        (restoredSelection ?? []).flatMap((row) => {
          const channel =
            row.kind === "stream" ? dispatcharrView?.byStreamIndex.get(row.index) : null;
          return channel ? [channel.channelId] : [];
        }),
      ),
  );
  const rawSearch = useAppStore((s) => s.search);
  const search = useDeferredValue(rawSearch);
  const parentRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const columnMenuRef = useRef<HTMLDivElement>(null);
  const columnHeaderRefs = useRef<Partial<Record<ColumnKey, HTMLDivElement | null>>>({});
  const [sortField, setSortField] = useState<SortField>("index");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");
  const [focusedRow, setFocusedRow] = useState<number | null>(null);
  const focusedRowRef = useRef<number | null>(null);
  const updateFocusedRow = useCallback((next: number | null) => {
    focusedRowRef.current = next;
    setFocusedRow(next);
  }, []);
  const [selectionAnchor, setSelectionAnchor] = useState<number | null>(null);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(() => {
    return new Set(tableSelectionKeys(dispatcharrView, restoredSelection ?? []));
  });
  const [contextMenuState, setContextMenuState] = useState<{
    x: number;
    y: number;
    channel: ChannelResult;
    /** What catch-up actions use: a channel row's catch-up stream. */
    archive: ChannelResult;
  } | null>(null);
  const [copiedAction, setCopiedAction] = useState<CopyAction | null>(null);
  const [columnMenuState, setColumnMenuState] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [draggedColumn, setDraggedColumn] = useState<ColumnKey | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<ColumnKey | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    x: number;
    y: number;
    key: ColumnKey;
    width: number;
  } | null>(null);
  const [revealBand, setRevealBand] = useState(EMPTY_REVEAL_BAND);
  const [columnOrder, setColumnOrder] = useState<ColumnKey[]>(() =>
    parseStoredColumnOrder(
      localStorage.getItem(COLUMN_ORDER_STORAGE_KEY),
      DEFAULT_VISIBLE_SINGLE_PLAYLIST_COLUMN_ORDER,
    ),
  );
  const [columnWidths, setColumnWidths] = useState<Record<ColumnKey, number>>(() =>
    parseStoredColumnWidths(localStorage.getItem(COLUMN_WIDTH_STORAGE_KEY)),
  );
  const filteredResultsRef = useRef<TableRowView>(arrayRowView([]));
  const selectedIndicesRef = useRef(selectedIndices);
  const contextMenuOpenRef = useRef(contextMenuState !== null);
  const uniquePlaylistCount = useMemo(() => {
    const channels = playlist?.channels;
    if (!channels || channels.length === 0) return 0;
    let first: string | null = null;
    for (let i = 0; i < channels.length; i += 1) {
      const value = channels[i].playlist.trim();
      if (value.length === 0) continue;
      if (first === null) {
        first = value;
      } else if (first !== value) {
        return 2;
      }
    }
    return first === null ? 0 : 1;
  }, [playlist]);
  const defaultVisibleColumnOrder = useMemo(
    () =>
      uniquePlaylistCount > 1
        ? DEFAULT_VISIBLE_COLUMN_ORDER
        : DEFAULT_VISIBLE_SINGLE_PLAYLIST_COLUMN_ORDER,
    [uniquePlaylistCount],
  );

  useEffect(() => {
    if (columnOrderMatchesDefaults(columnOrder, defaultVisibleColumnOrder)) {
      localStorage.removeItem(COLUMN_ORDER_STORAGE_KEY);
      return;
    }
    localStorage.setItem(COLUMN_ORDER_STORAGE_KEY, JSON.stringify(columnOrder));
  }, [columnOrder, defaultVisibleColumnOrder]);

  useEffect(() => {
    if (columnOrderMatchesDefaults(columnOrder, defaultVisibleColumnOrder)) return;
    // Only skip the reset if the user has genuinely customized the column order
    // (i.e. it doesn't match either of the two known defaults).
    const stored = localStorage.getItem(COLUMN_ORDER_STORAGE_KEY);
    if (stored !== null) {
      const parsed = parseStoredColumnOrder(stored, defaultVisibleColumnOrder);
      const isOtherDefault =
        columnOrderMatchesDefaults(parsed, DEFAULT_VISIBLE_COLUMN_ORDER) ||
        columnOrderMatchesDefaults(parsed, DEFAULT_VISIBLE_SINGLE_PLAYLIST_COLUMN_ORDER);
      if (!isOtherDefault) return;
    }
    setColumnOrder([...defaultVisibleColumnOrder]);
  }, [columnOrder, defaultVisibleColumnOrder]);

  useEffect(() => {
    if (columnWidthsMatchDefaults(columnWidths)) {
      localStorage.removeItem(COLUMN_WIDTH_STORAGE_KEY);
      return;
    }
    localStorage.setItem(COLUMN_WIDTH_STORAGE_KEY, JSON.stringify(columnWidths));
  }, [columnWidths]);

  const hasColumnCustomizations = useMemo(
    () =>
      !columnOrderMatchesDefaults(columnOrder, defaultVisibleColumnOrder) ||
      !columnWidthsMatchDefaults(columnWidths),
    [columnOrder, defaultVisibleColumnOrder, columnWidths],
  );

  const columns = useMemo(
    () => columnOrder.map((key) => COLUMN_DEFINITION_MAP[key]),
    [columnOrder],
  );

  const [containerWidth, setContainerWidth] = useState(0);
  const [containerHeight, setContainerHeight] = useState(0);

  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;

    const updateContainerSize = () => {
      setContainerWidth(el.clientWidth);
      setContainerHeight(el.clientHeight);
    };

    updateContainerSize();

    const ro = new ResizeObserver(() => {
      updateContainerSize();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Dispatcharr channel rows show a per-stream health strip in the status
  // column, which needs more room than a status dot.
  const hasDispatcharrRows = dispatcharrView !== null;
  const layoutWidths = useMemo(
    () =>
      hasDispatcharrRows
        ? { ...columnWidths, status: Math.max(columnWidths.status, DISPATCHARR_STATUS_WIDTH) }
        : columnWidths,
    [columnWidths, hasDispatcharrRows],
  );

  const effectiveNameWidth = useMemo(() => {
    if (!columnOrder.includes("name") || containerWidth === 0) {
      return layoutWidths.name;
    }
    const sumOther = columns.reduce(
      (sum, col) => sum + (col.key === "name" ? 0 : layoutWidths[col.key]),
      0,
    );
    const autoWidth = containerWidth - sumOther - 32; // px-4 padding on each side
    return Math.max(layoutWidths.name, autoWidth);
  }, [columns, columnOrder, layoutWidths, containerWidth]);

  const gridTemplateColumns = useMemo(
    () =>
      columns
        .map(
          (column) => `${column.key === "name" ? effectiveNameWidth : layoutWidths[column.key]}px`,
        )
        .join(" "),
    [columns, layoutWidths, effectiveNameWidth],
  );

  const ROW_PADDING_PX = 32; // px-4 on each side
  const tableWidth = useMemo(
    () =>
      columns.reduce(
        (sum, column) =>
          sum + (column.key === "name" ? effectiveNameWidth : layoutWidths[column.key]),
        0,
      ) + ROW_PADDING_PX,
    [columns, layoutWidths, effectiveNameWidth],
  );

  // Probe updates leave ordinary filters unchanged. Keep their sorted array
  // stable too, so the virtualizer does not rebuild its measurements.
  // Dispatcharr channels sort on the catch-up their row shows: their catch-up
  // stream's, not the primary's.
  const sortDispatcharrRows = useCallback(
    (rows: ChannelResult[]) => {
      if (!features || !dispatcharrView || sortField !== "catchup") {
        return sortResultsWithStaticCache(rows, sortField, sortDir, null);
      }
      const archives = rows.map((primary) => archiveTarget(primary.index, primary));
      return sortResults(archives, sortField, sortDir).map((row) =>
        features.channelPrimary(dispatcharrView, row),
      );
    },
    [features, dispatcharrView, sortField, sortDir, archiveTarget],
  );

  // Only depend on `archiveProbes` when the active filter reads probe verdicts
  // (catch-up sort uses advertised depth, not probes); otherwise keep a stable
  // empty object so probe batches never recreate the row view.
  const relevantArchiveProbes =
    statusFilter in CATCHUP_VERDICT_FILTERS ? archiveProbes : EMPTY_ARCHIVE_PROBES;

  // Dispatcharr filtering & sorting are memoized independently of
  // `expandedChannels` so expanding/collapsing a channel never re-filters or
  // re-sorts the playlist.
  const sortedDispatcharrPrimaries = useMemo(() => {
    if (!features || !dispatcharrView) return null;
    const unsorted = measureUiPerf(
      "table.filter",
      () =>
        features.filterDispatcharrPrimaries(
          dispatcharrView,
          search,
          groupFilter,
          statusFilter,
          duplicateIndices,
          separatePlaceholder,
          relevantArchiveProbes,
        ),
      {
        rows: resultCount,
        search: search.length,
        group: groupFilter,
        status: statusFilter,
      },
    );
    return measureUiPerf("table.sort", () => sortDispatcharrRows(unsorted), {
      rows: unsorted.length,
      sort: `${sortField}:${sortDir}`,
    });
  }, [
    features,
    dispatcharrView,
    resultCount,
    search,
    groupFilter,
    statusFilter,
    duplicateIndices,
    separatePlaceholder,
    relevantArchiveProbes,
    sortField,
    sortDir,
    sortDispatcharrRows,
  ]);

  const nonDispatcharrRows = useMemo<TableRowView | null>(() => {
    if (dispatcharrView) return null;
    return measureUiPerf(
      "table.filter-sort",
      () =>
        resolveDefaultTableRows(
          resultChunks,
          resultCount,
          search,
          groupFilter,
          statusFilter,
          sortField,
          sortDir,
          duplicateIndices,
          separatePlaceholder,
          relevantArchiveProbes,
          playlist,
        ),
      {
        rows: resultCount,
        search: search.length,
        group: groupFilter,
        status: statusFilter,
        sort: `${sortField}:${sortDir}`,
      },
    );
  }, [
    dispatcharrView,
    resultChunks,
    resultCount,
    search,
    groupFilter,
    statusFilter,
    sortField,
    sortDir,
    duplicateIndices,
    separatePlaceholder,
    relevantArchiveProbes,
    playlist,
  ]);

  // Dispatcharr sources show one row per channel (its primary stream), with
  // the streams of expanded channels listed beneath in failover order.
  // Non-Dispatcharr unfiltered index-sorted views read directly from
  // `resultChunks` via `TableRowView` with zero flat-array copying per flush.
  const dispatcharrExpanded = useMemo<{
    filteredResults: TableRowView;
    rowMeta: DispatcharrRowMeta[];
  } | null>(() => {
    if (!dispatcharrView || !sortedDispatcharrPrimaries) {
      return null;
    }

    const rows: ChannelResult[] = [];
    const meta: DispatcharrRowMeta[] = [];
    for (const primary of sortedDispatcharrPrimaries) {
      const channel = dispatcharrView.byPrimaryIndex.get(primary.index);
      if (!channel) continue;
      const expanded = expandedChannels.has(channel.channelId);
      rows.push(primary);
      meta.push({ kind: "channel", channel, expanded });
      if (expanded) {
        channel.streams.forEach((entry, position) => {
          rows.push(entry.result);
          meta.push({ kind: "stream", channel, entry, position });
        });
      }
    }
    return { filteredResults: arrayRowView(rows), rowMeta: meta };
  }, [dispatcharrView, sortedDispatcharrPrimaries, expandedChannels]);

  const filteredResults =
    dispatcharrExpanded?.filteredResults ?? nonDispatcharrRows ?? EMPTY_ROW_VIEW;
  const rowMeta = dispatcharrExpanded?.rowMeta ?? null;

  filteredResultsRef.current = filteredResults;
  const rowMetaRef = useRef(rowMeta);
  rowMetaRef.current = rowMeta;
  selectedIndicesRef.current = selectedIndices;
  contextMenuOpenRef.current = contextMenuState !== null;

  const estimatedRowHeight = channelRowHeightPixels(channelLogoSize);
  // Rows share uniform fixed height per channelLogoSize, so TanStack Virtual
  // uses default positional index keys (never rebuilding its 50k measurement
  // array on scan flushes or same-count filter/sort swaps), while React DOM
  // wrappers derive stable row keys from the current row data.
  const getRowReactKey = useCallback((index: number) => {
    const meta = rowMetaRef.current?.[index];
    if (meta) {
      return meta.kind === "channel"
        ? `c${meta.channel.channelId}`
        : `s${meta.channel.channelId}:${meta.entry.ref.streamId}`;
    }
    return filteredResultsRef.current.at(index)?.index ?? index;
  }, []);

  const virtualizer = useVirtualizer({
    count: filteredResults.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => estimatedRowHeight,
    // Rows rendered beyond each viewport edge. 8 rows (~270px) easily covers
    // both fast trackpad flings and the macOS header-reveal band (~3 rows)
    // while keeping mounted DOM nodes and per-flush reconciliation lean.
    overscan: 8,
    isScrollingResetDelay: 300,
    useFlushSync: false,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [channelLogoSize, virtualizer]);

  /** Selection key of a table row: its result index, except a Dispatcharr
   *  channel's primary stream row, which shares the channel row's result and
   *  is keyed apart so selecting it picks just that stream. */
  const rowKey = useCallback((rowIndex: number, result: ChannelResult): number => {
    const meta = rowMetaRef.current?.[rowIndex];
    return meta?.kind === "stream" && meta.position === 0 ? -(result.index + 1) : result.index;
  }, []);

  const publishedSelectionRef = useRef<{ indices: number[]; keys: number[] } | null>(null);
  const emitSelection = useCallback(
    (next: Set<number>) => {
      const indices = selectionIndices(dispatcharrViewRef.current, next, features);
      const keys = Array.from(next);
      const previous = publishedSelectionRef.current;
      if (
        previous?.keys.length === keys.length &&
        previous.keys.every((key, i) => key === keys[i]) &&
        previous.indices.length === indices.length &&
        previous.indices.every((index, i) => index === indices[i])
      )
        return;
      publishedSelectionRef.current = { indices, keys };
      const logical = captureTableSelection(dispatcharrViewRef.current, next);
      onSelectionChange?.(indices, next.size, logical);
    },
    [features, onSelectionChange],
  );

  useEffect(() => {
    // Resolve saved identities before visibility checks reinterpret row keys
    // after a primary change. A stream remains a stream, even when promoted.
    const viewChanged = selectionViewRef.current !== dispatcharrView;
    selectionViewRef.current = dispatcharrView;
    if (selectionSourceRef.current !== sourceGeneration) {
      selectionSourceRef.current = sourceGeneration;
      setExpandedChannels(new Set());
      setSelectionAnchor(null);
    }
    const logical =
      savedSelection?.sourceGeneration === sourceGeneration ? savedSelection.rows : null;
    if (!logical) {
      publishedSelectionRef.current = null;
      if (selectedIndicesRef.current.size > 0) {
        selectedIndicesRef.current = new Set();
        setSelectedIndices(selectedIndicesRef.current);
      }
      return;
    }
    if (viewChanged && dispatcharrView) {
      const containingChannels = logical.flatMap((row) => {
        const channel = row.kind === "stream" ? dispatcharrView.byStreamIndex.get(row.index) : null;
        return channel && !expandedChannels.has(channel.channelId) ? [channel.channelId] : [];
      });
      if (containingChannels.length > 0) {
        setExpandedChannels((previous) => new Set([...previous, ...containingChannels]));
        selectionExpansionPendingRef.current = true;
      }
    }
    const next = new Set(tableSelectionKeys(dispatcharrView, logical));
    const previous = selectedIndicesRef.current;
    if (next.size !== previous.size || Array.from(next).some((key) => !previous.has(key))) {
      selectedIndicesRef.current = next;
      setSelectedIndices(next);
    }
    emitSelection(next);
  }, [dispatcharrView, emitSelection, savedSelection, sourceGeneration, expandedChannels]);

  const toggleChannelExpanded = useCallback((channelId: number) => {
    setExpandedChannels((previous) => {
      const next = new Set(previous);
      if (!next.delete(channelId)) next.add(channelId);
      return next;
    });
  }, []);

  const fixPreferences = useFixPreferences();
  const fixPreferencesRef = useRef(fixPreferences);
  fixPreferencesRef.current = fixPreferences;
  const handleFixChannel = useCallback(
    (channel: DispatcharrChannelView) => {
      const view = dispatcharrViewRef.current;
      if (!view || !features) return;
      void features.applyOrderChanges(
        features.planFix(view, [channel.channelId], fixPreferencesRef.current).changes,
      );
    },
    [features],
  );

  const handleFindStreams = useCallback((channel: DispatcharrChannelView) => {
    useAppStore.getState().setDispatcharrFind({ channelId: channel.channelId, queue: false });
  }, []);

  const handleUndoChannel = useCallback(
    (channel: DispatcharrChannelView) => {
      void features?.undoChannels([channel.channelId]);
    },
    [features],
  );

  const handleRetryChannel = useCallback(
    (channel: DispatcharrChannelView) => {
      const rowState = useAppStore.getState().dispatcharrRowStates[channel.channelId];
      if (rowState?.kind === "failed") {
        void features?.applyOrderChanges([{ channelId: channel.channelId, ...rowState.retry }]);
      }
    },
    [features],
  );

  const handleStreamAction = useCallback(
    (channel: DispatcharrChannelView, position: number, action: StreamAction) => {
      if (!features) return;
      const visible = channel.streams.map((entry) => entry.ref.streamId);
      const [streamId] = visible.splice(position, 1);
      if (action === "primary") visible.unshift(streamId);
      else if (action === "up") visible.splice(Math.max(0, position - 1), 0, streamId);
      else if (action === "down") visible.splice(position + 1, 0, streamId);
      // "remove" leaves it out; the backend refuses to empty a channel.
      features.reorder(channel, visible);
    },
    [features],
  );

  // Drag a stream row within its channel to reorder. Pointer events, not HTML
  // drag and drop, so it works while the window accepts file drops.
  const [streamDrag, setStreamDrag] = useState<{
    channelId: number;
    from: number;
    /** Insertion point among the channel's streams, 0..count. */
    to: number | null;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const dispatcharrActionsRef = useRef<typeof dispatcharrActions | undefined>(undefined);
  const handleStreamPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const rowElement = (event.target as HTMLElement).closest<HTMLElement>("[data-row-index]");
    const meta = rowElement ? rowMetaRef.current?.[Number(rowElement.dataset.rowIndex)] : undefined;
    const actions = dispatcharrActionsRef.current;
    if (meta?.kind !== "stream" || !actions?.canWrite || actions.disabled) return;
    const reorder = actions.reorder;
    if (!reorder) return;
    if (useAppStore.getState().dispatcharrRowStates[meta.channel.channelId]?.kind === "writing") {
      return;
    }
    const { channel, position } = meta;
    const startY = event.clientY;
    let dragging = false;
    let target: number | null = null;

    const targetAt = (clientX: number, clientY: number): number | null => {
      const element = document
        .elementFromPoint(clientX, clientY)
        ?.closest<HTMLElement>("[data-row-index]");
      const over = element ? rowMetaRef.current?.[Number(element.dataset.rowIndex)] : undefined;
      if (!element || over?.kind !== "stream" || over.channel.channelId !== channel.channelId) {
        return null;
      }
      const box = element.getBoundingClientRect();
      return over.position + (clientY > box.top + box.height / 2 ? 1 : 0);
    };
    const handleMove = (move: PointerEvent) => {
      if (!dragging && Math.abs(move.clientY - startY) < 4) return;
      dragging = true;
      // Near the table's edges, scroll to reach the rest of the channel.
      const container = parentRef.current;
      if (container) {
        const box = container.getBoundingClientRect();
        if (move.clientY < box.top + 32) container.scrollTop -= 12;
        else if (move.clientY > box.bottom - 32) container.scrollTop += 12;
      }
      target = targetAt(move.clientX, move.clientY);
      setStreamDrag({ channelId: channel.channelId, from: position, to: target });
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("keydown", handleKey);
      setStreamDrag(null);
      if (!dragging) return;
      // The click that ends a drag must not select the row under it.
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (!commit || target === null || target === position || target === position + 1) return;
      // A scan started mid-drag judges the order it snapshotted; leave it.
      if (isScanActive(useAppStore.getState().scanState)) return;
      const visible = channel.streams.map((entry) => entry.ref.streamId);
      const [streamId] = visible.splice(position, 1);
      visible.splice(target > position ? target - 1 : target, 0, streamId);
      reorder(channel, visible);
    };
    const handleUp = () => finish(true);
    const handleCancel = () => finish(false);
    const handleKey = (key: KeyboardEvent) => {
      if (key.key === "Escape") finish(false);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("keydown", handleKey);
  }, []);

  // Compute the next selection outside the setState updater: updaters must be
  // pure (StrictMode double-invokes them, which would double-emit selection).
  // selectedIndicesRef mirrors state and is updated eagerly so back-to-back
  // calls in the same frame see each other's result.
  const updateSelection = useCallback(
    (updater: (prev: Set<number>) => Set<number>) => {
      const prev = selectedIndicesRef.current;
      const next = updater(prev);
      if (next === prev) return;
      selectedIndicesRef.current = next;
      setSelectedIndices(next);
      emitSelection(next);
    },
    [emitSelection],
  );

  useEffect(() => {
    // A presentation change may just have exposed individually selected rows.
    // Wait for that expansion's rows before pruning against visibility.
    if (selectionExpansionPendingRef.current) {
      selectionExpansionPendingRef.current = false;
      return;
    }
    let visible: Set<number> | undefined;
    const isVisible = (key: number) => {
      if (filteredResults.isChunkBacked && !rowMetaRef.current) {
        return key >= 0 && resultPositions.has(key);
      }
      if (!visible) {
        visible = new Set<number>();
        for (let row = 0; row < filteredResults.length; row += 1) {
          const item = filteredResults.at(row);
          if (item) visible.add(rowKey(row, item));
        }
      }
      return visible.has(key);
    };

    // A selected Dispatcharr channel whose primary changed stays selected
    // through its current row; a selected primary stream row that moved
    // down its channel stays selected as that stream.
    const retarget = (key: number): number | null => {
      if (isVisible(key)) return key;
      if (key < 0) {
        const index = -key - 1;
        return isVisible(index) && !dispatcharrViewRef.current?.byPrimaryIndex.has(index)
          ? index
          : null;
      }
      const channel = dispatcharrViewRef.current?.byStreamIndex.get(key);
      return channel && isVisible(channel.primary.index) ? channel.primary.index : null;
    };

    updateSelection((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(Array.from(prev).flatMap((index) => retarget(index) ?? []));
      const unchanged = next.size === prev.size && Array.from(next).every((i) => prev.has(i));
      return unchanged ? prev : next;
    });

    setSelectionAnchor((prev) => (prev === null ? null : retarget(prev)));

    const previous = focusedRowRef.current;
    const next =
      filteredResults.length === 0 ? null : Math.min(previous ?? 0, filteredResults.length - 1);
    if (next !== previous) updateFocusedRow(next);
  }, [filteredResults, resultPositions, updateFocusedRow, updateSelection, rowKey]);

  useEffect(() => {
    if (!contextMenuState) {
      setCopiedAction(null);
      return;
    }

    const menu = contextMenuRef.current;
    if (menu) {
      const rect = menu.getBoundingClientRect();
      const next = keepMenuInViewport(
        contextMenuState.x,
        contextMenuState.y,
        rect.width,
        rect.height,
      );
      if (next.x !== contextMenuState.x || next.y !== contextMenuState.y) {
        setContextMenuState((prev) =>
          prev
            ? {
                ...prev,
                x: next.x,
                y: next.y,
              }
            : prev,
        );
      }
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (!contextMenuRef.current) return;
      const target = event.target as Node;
      if (!contextMenuRef.current.contains(target)) {
        setContextMenuState(null);
      }
    };

    const handleScroll = () => setContextMenuState(null);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [contextMenuState]);

  useEffect(
    () => () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    },
    [],
  );

  const markCopied = useCallback((action: CopyAction) => {
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    setCopiedAction(action);
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      setCopiedAction(null);
      copyFeedbackTimerRef.current = null;
    }, 1200);
  }, []);

  const copyText = useCallback(
    async (action: CopyAction, text: string) => {
      await navigator.clipboard.writeText(text);
      markCopied(action);
    },
    [markCopied],
  );

  useEffect(() => {
    if (!columnMenuState) return;

    const menu = columnMenuRef.current;
    if (menu) {
      const rect = menu.getBoundingClientRect();
      const next = keepMenuInViewport(
        columnMenuState.x,
        columnMenuState.y,
        rect.width,
        rect.height,
      );
      if (next.x !== columnMenuState.x || next.y !== columnMenuState.y) {
        setColumnMenuState(next);
      }
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (!columnMenuRef.current) return;
      const target = event.target as Node;
      if (!columnMenuRef.current.contains(target)) {
        setColumnMenuState(null);
      }
    };

    const handleScroll = () => setColumnMenuState(null);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [columnMenuState]);

  const selectSingle = useCallback(
    (result: ChannelResult, rowIndex: number) => {
      const key = rowKey(rowIndex, result);
      const next = new Set<number>([key]);
      setSelectedIndices(next);
      emitSelection(next);
      setSelectionAnchor(key);
      updateFocusedRow(rowIndex);
      onSelectChannel(result);
    },
    [emitSelection, onSelectChannel, updateFocusedRow, rowKey],
  );

  const selectRange = useCallback(
    (clickedResult: ChannelResult, clickedRow: number) => {
      if (selectionAnchor === null) {
        selectSingle(clickedResult, clickedRow);
        return;
      }

      const anchorRow = findRowIndex(
        filteredResults,
        (result, row) => rowKey(row, result) === selectionAnchor,
      );
      if (anchorRow < 0) {
        selectSingle(clickedResult, clickedRow);
        return;
      }

      const start = Math.min(anchorRow, clickedRow);
      const end = Math.max(anchorRow, clickedRow);
      const next = new Set<number>();
      for (let i = start; i <= end; i += 1) {
        const item = filteredResults.at(i);
        if (item) next.add(rowKey(i, item));
      }

      setSelectedIndices(next);
      emitSelection(next);
      updateFocusedRow(clickedRow);
      onSelectChannel(clickedResult);
    },
    [
      selectionAnchor,
      filteredResults,
      selectSingle,
      emitSelection,
      onSelectChannel,
      updateFocusedRow,
      rowKey,
    ],
  );

  const selectAllVisible = useCallback(() => {
    if (filteredResults.length === 0) return;
    const next = new Set<number>();
    for (let row = 0; row < filteredResults.length; row += 1) {
      const item = filteredResults.at(row);
      if (item) next.add(rowKey(row, item));
    }
    const first = filteredResults.at(0);
    setSelectedIndices(next);
    emitSelection(next);
    if (first) {
      setSelectionAnchor(rowKey(0, first));
      updateFocusedRow(0);
      onSelectChannel(first);
    }
  }, [filteredResults, emitSelection, onSelectChannel, updateFocusedRow, rowKey]);

  const clearSelection = useCallback(() => {
    const next = new Set<number>();
    setSelectedIndices(next);
    emitSelection(next);
    setSelectionAnchor(null);
    setContextMenuState(null);
  }, [emitSelection]);

  const selectAllVisibleRef = useRef(selectAllVisible);
  useEffect(() => {
    selectAllVisibleRef.current = selectAllVisible;
  }, [selectAllVisible]);

  const clearSelectionRef = useRef(clearSelection);
  useEffect(() => {
    clearSelectionRef.current = clearSelection;
  }, [clearSelection]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (isInputLikeTarget(event.target)) return;

      if (
        isPrimaryModifierPressed(event, isMac) &&
        !event.altKey &&
        event.key.toLowerCase() === "a"
      ) {
        event.preventDefault();
        selectAllVisibleRef.current();
        return;
      }

      if (event.key === "Escape") {
        if (selectedIndicesRef.current.size > 0 || contextMenuOpenRef.current) {
          event.preventDefault();
          clearSelectionRef.current();
        }
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isMac]);

  // Edit > Select All (the app's own menu item, which Cmd+A triggers on
  // macOS before keydown) selects every visible row.
  useEffect(() => {
    const handler = () => selectAllVisibleRef.current();
    window.addEventListener(SELECT_ALL_ROWS_EVENT, handler);
    return () => window.removeEventListener(SELECT_ALL_ROWS_EVENT, handler);
  }, []);

  const handleSort = useCallback(
    (field: SortField) => {
      if (sortField === field) {
        setSortDir((d) => (d === "asc" ? "desc" : "asc"));
      } else {
        setSortField(field);
        setSortDir("asc");
      }
    },
    [sortField],
  );

  const toggleColumnVisibility = useCallback((key: ColumnKey) => {
    setColumnOrder((prev) => {
      if (prev.includes(key)) {
        if (prev.length <= 1) return prev;
        return prev.filter((columnKey) => columnKey !== key);
      }

      const next = [...prev, key];
      next.sort((a, b) => DEFAULT_COLUMN_ORDER.indexOf(a) - DEFAULT_COLUMN_ORDER.indexOf(b));
      return next;
    });
  }, []);

  const resetColumnsToDefaults = useCallback(() => {
    if (hasColumnCustomizations) {
      const confirmed = window.confirm(t("table.resetColumnsConfirm"));
      if (!confirmed) return;
    }

    localStorage.removeItem(COLUMN_ORDER_STORAGE_KEY);
    localStorage.removeItem(COLUMN_WIDTH_STORAGE_KEY);
    setColumnOrder([...defaultVisibleColumnOrder]);
    setColumnWidths({ ...DEFAULT_COLUMN_WIDTHS });
    setColumnMenuState(null);
  }, [defaultVisibleColumnOrder, hasColumnCustomizations]);

  // Debounce timer for arrow-key cast redirects. Each tap clears the previous
  // timer and schedules a new one, so a key burst coalesces into a single
  // backend cast_to_device call instead of one per keystroke.
  const castRedirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isCastingRef = useRef(isCasting);
  useEffect(() => {
    isCastingRef.current = isCasting;
  }, [isCasting]);
  useEffect(() => {
    return () => {
      if (castRedirectTimerRef.current) {
        clearTimeout(castRedirectTimerRef.current);
        castRedirectTimerRef.current = null;
      }
    };
  }, []);

  const moveFocusBy = useCallback(
    (delta: number) => {
      if (filteredResults.length === 0) return;

      // All side effects (selection emit, playback/cast redirect, scroll) run
      // outside the focused-row state update — updaters must stay pure, and
      // StrictMode double-invocation here used to double-start playback.
      const selectedRow = findRowIndex(filteredResults, (result, row) =>
        selectedIndices.has(rowKey(row, result)),
      );
      const current = focusedRowRef.current ?? (selectedRow >= 0 ? selectedRow : 0);
      const next = Math.min(filteredResults.length - 1, Math.max(0, current + delta));

      const result = filteredResults.at(next);
      if (result) {
        const key = rowKey(next, result);
        const selected = new Set<number>([key]);
        selectedIndicesRef.current = selected;
        setSelectedIndices(selected);
        emitSelection(selected);
        setSelectionAnchor(key);
        onSelectChannel(result);
        if ((isPlaying || isCasting) && !isScanActive(scanState)) {
          if (isCasting) {
            // Coalesce key bursts so each press doesn't fire a full cast
            // re-handshake (~300ms backend round-trip).
            if (castRedirectTimerRef.current) {
              clearTimeout(castRedirectTimerRef.current);
            }
            castRedirectTimerRef.current = setTimeout(() => {
              castRedirectTimerRef.current = null;
              onOpenChannel?.(result);
            }, CAST_REDIRECT_DEBOUNCE_MS);
          } else {
            onOpenChannel?.(result);
          }
        }
      }

      virtualizer.scrollToIndex(next, { align: "auto" });
      updateFocusedRow(next);
    },
    [
      filteredResults,
      selectedIndices,
      emitSelection,
      onSelectChannel,
      onOpenChannel,
      isPlaying,
      isCasting,
      scanState,
      updateFocusedRow,
      virtualizer,
    ],
  );

  const moveFocusByRef = useRef(moveFocusBy);
  useEffect(() => {
    moveFocusByRef.current = moveFocusBy;
  }, [moveFocusBy]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isInputLikeTarget(event.target)) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveFocusByRef.current(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveFocusByRef.current(-1);
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        const row = focusedRowRef.current;
        const meta = row === null ? undefined : rowMetaRef.current?.[row];
        if (!meta) return;
        const expanded = meta.kind === "stream" || meta.expanded;
        // The inline-end arrow expands: ArrowRight in LTR, ArrowLeft in RTL.
        const expandKey = isRtl() ? "ArrowLeft" : "ArrowRight";
        if (expanded !== (event.key === expandKey)) {
          event.preventDefault();
          toggleChannelExpanded(meta.channel.channelId);
        }
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [toggleChannelExpanded]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (filteredResults.length === 0) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveFocusBy(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveFocusBy(-1);
      } else if (event.key === "Enter" && focusedRowRef.current !== null) {
        const result = filteredResults.at(focusedRowRef.current);
        if (result) onSelectChannel(result);
      }
    },
    [filteredResults, onSelectChannel, moveFocusBy],
  );

  const handleRowClickAt = useCallback(
    (event: React.MouseEvent<HTMLDivElement>, result: ChannelResult, rowIndex: number) => {
      setContextMenuState(null);
      setColumnMenuState(null);

      if (event.shiftKey) {
        selectRange(result, rowIndex);
        return;
      }

      const key = rowKey(rowIndex, result);
      if (isPrimaryModifierPressed(event, isMac)) {
        updateSelection((prev) => {
          const next = new Set(prev);
          if (next.has(key)) {
            next.delete(key);
          } else {
            next.add(key);
          }
          return next;
        });
        setSelectionAnchor(key);
        updateFocusedRow(rowIndex);
        onSelectChannel(result);
        return;
      }

      // Clicking the same single-selected row toggles back to no selection.
      const currentSelection = selectedIndicesRef.current;
      if (currentSelection.size === 1 && currentSelection.has(key)) {
        clearSelection();
        updateFocusedRow(rowIndex);
        return;
      }

      selectSingle(result, rowIndex);

      // Plain row click while casting → redirect the cast (same debounce as
      // arrow-key channel surfing so a click burst doesn't fan out into
      // multiple cast_to_device calls).
      if (isCasting && !isScanActive(scanState)) {
        if (castRedirectTimerRef.current) {
          clearTimeout(castRedirectTimerRef.current);
        }
        castRedirectTimerRef.current = setTimeout(() => {
          castRedirectTimerRef.current = null;
          onOpenChannel?.(result);
        }, CAST_REDIRECT_DEBOUNCE_MS);
      }
    },
    [
      isMac,
      selectRange,
      updateSelection,
      onSelectChannel,
      onOpenChannel,
      clearSelection,
      selectSingle,
      isCasting,
      scanState,
      updateFocusedRow,
    ],
  );

  const handleRowContextMenuAt = useCallback(
    (event: React.MouseEvent<HTMLDivElement>, result: ChannelResult, rowIndex: number) => {
      event.preventDefault();
      setColumnMenuState(null);

      if (!selectedIndicesRef.current.has(rowKey(rowIndex, result))) {
        selectSingle(result, rowIndex);
      }

      setCopiedAction(null);
      setContextMenuState({
        x: event.clientX,
        y: event.clientY,
        channel: result,
        archive: archiveTarget(rowKey(rowIndex, result), result),
      });
    },
    [selectSingle, archiveTarget, rowKey],
  );

  const getRowFromEvent = useCallback(
    (
      event: React.MouseEvent<HTMLDivElement>,
    ): { rowIndex: number; result: ChannelResult } | null => {
      // Inline row controls (Dispatcharr actions) handle their own clicks.
      if (event.target instanceof Element && event.target.closest("button")) {
        return null;
      }
      const rowIndexRaw = event.currentTarget.dataset.rowIndex;
      const rowIndex = rowIndexRaw ? Number.parseInt(rowIndexRaw, 10) : Number.NaN;
      if (!Number.isFinite(rowIndex)) {
        return null;
      }
      const result = filteredResultsRef.current.at(rowIndex);
      if (!result) {
        return null;
      }
      return { rowIndex, result };
    },
    [],
  );

  const handleRowClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressClickRef.current) return;
      const row = getRowFromEvent(event);
      if (!row) return;
      handleRowClickAt(event, row.result, row.rowIndex);
    },
    [getRowFromEvent, handleRowClickAt],
  );

  const handleRowContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const row = getRowFromEvent(event);
      if (!row) return;
      handleRowContextMenuAt(event, row.result, row.rowIndex);
    },
    [getRowFromEvent, handleRowContextMenuAt],
  );

  const handleRowDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const row = getRowFromEvent(event);
      if (!row) return;
      // Cancel any pending arrow-key debounce so the immediate action wins.
      if (castRedirectTimerRef.current) {
        clearTimeout(castRedirectTimerRef.current);
        castRedirectTimerRef.current = null;
      }
      onOpenChannel?.(row.result);
    },
    [getRowFromEvent, onOpenChannel],
  );

  const scanSelection = useMemo(
    () => selectionIndices(dispatcharrView, selectedIndices, features),
    [features, dispatcharrView, selectedIndices],
  );

  const handleScanSelected = useCallback(() => {
    const ordered = scanSelection;
    if (ordered.length === 0) {
      setContextMenuState(null);
      return;
    }

    onScanSelected?.(ordered);
    setContextMenuState(null);
  }, [scanSelection, onScanSelected]);

  const getSelectedChannels = useCallback((): ChannelResult[] => {
    if (selectedIndices.size <= 1 && contextMenuState) {
      return [contextMenuState.channel];
    }
    const indexSet = new Set(selectionIndices(null, selectedIndices));
    const source = { resultChunks, positions: resultPositions };
    const selected: ChannelResult[] = [];
    for (const idx of indexSet) {
      const r = resultAtIndex(source, idx);
      if (r) selected.push(r);
    }
    return selected.sort((a, b) => a.index - b.index);
  }, [selectedIndices, contextMenuState, resultChunks, resultPositions]);

  const getSelectedArchives = useCallback((): ChannelResult[] => {
    if (selectedIndices.size <= 1 && contextMenuState) {
      return [contextMenuState.archive];
    }
    const source = { resultChunks, positions: resultPositions };
    // Keyed by index: a channel and its own catch-up stream can both be selected.
    const archives = new Map<number, ChannelResult>();
    for (const key of selectedIndices) {
      const result = resultAtIndex(source, key < 0 ? -key - 1 : key);
      if (!result) continue;
      const archive = archiveTarget(key, result);
      archives.set(archive.index, archive);
    }
    return Array.from(archives.values()).sort((a, b) => a.index - b.index);
  }, [selectedIndices, contextMenuState, resultChunks, resultPositions, archiveTarget]);

  const handleBrowseCatchup = useCallback(() => {
    const channel = contextMenuState?.archive;
    setContextMenuState(null);
    if (!channel || !hasArchive(channel)) {
      return;
    }
    const store = useAppStore.getState();
    store.setGuideFocusChannelIndex(channel.index);
    store.setViewMode("guide");
  }, [contextMenuState]);

  const catchupRequestRef = useRef(0);
  useLayoutEffect(
    () => () => {
      catchupRequestRef.current += 1;
    },
    [],
  );

  const handleTestCatchup = useCallback(async () => {
    const request = ++catchupRequestRef.current;
    const isCurrent = () => request === catchupRequestRef.current;
    const beforeCheck = useAppStore.getState();
    setContextMenuState(null);
    if (isSingleConnectionPlaylist(beforeCheck.playlist)) {
      if (
        !(await checkArchiveCast(beforeCheck, isCurrent)) ||
        !isCurrent() ||
        !archiveRequestIsCurrent(beforeCheck)
      )
        return;
    }
    const initialState = useAppStore.getState();
    if (
      isScanActive(initialState.scanState) ||
      initialState.archiveVerifyRun ||
      initialState.archiveGuideTestRunning ||
      initialState.runningArchiveProbeCount > 0 ||
      (isSingleConnectionPlaylist(initialState.playlist) &&
        (initialState.castActive ||
          initialState.playIntentActive ||
          isCastingRef.current ||
          initialState.sampleCaptureActive ||
          initialState.externalLaunchPendingCount > 0))
    ) {
      initialState.setMenuInfo(t("guide.menu.providerBusy"));
      return;
    }
    if (
      initialState.externalPlaybackActive &&
      isSingleConnectionPlaylist(initialState.playlist) &&
      !window.confirm(t("table.contextMenu.testCatchupExternalPlayerConfirm"))
    ) {
      return;
    }
    initialState.setExternalPlaybackActive(false);
    const targets = getSelectedArchives().filter(hasArchive);
    const playlist = initialState.playlist;
    if (targets.length === 0) {
      return;
    }
    const sequenceIsCurrent = createArchiveProbeSequenceGuard();
    const shouldContinue = () => {
      const state = useAppStore.getState();
      return (
        sequenceIsCurrent() &&
        state.playlist === playlist &&
        !isScanActive(state.scanState) &&
        !state.archiveGuideTestRunning &&
        !(
          isSingleConnectionPlaylist(state.playlist) &&
          (state.playIntentActive ||
            state.castActive ||
            isCastingRef.current ||
            state.externalLaunchPendingCount > 0)
        ) &&
        !state.externalPlaybackActive
      );
    };
    void (async () => {
      const generation = useAppStore.getState().archiveProbeGeneration;
      // Sequential on purpose: IPTV providers commonly cap concurrent
      // connections, and each probe already opens up to two archive URLs.
      for (const target of targets) {
        if (!shouldContinue()) break;
        await probeChannelArchive(
          target,
          (entry) => {
            const state = useAppStore.getState();
            if (state.playlist === playlist) {
              state.setArchiveProbe(generation, target.index, entry);
            }
          },
          shouldContinue,
        );
      }
    })();
  }, [getSelectedArchives]);

  const handleCopyChannelName = useCallback(async () => {
    if (!contextMenuState) return;
    const channels = getSelectedChannels();
    await copyText("name", channels.map((c) => c.name).join("\n"));
  }, [contextMenuState, copyText, getSelectedChannels]);

  const handleCopyChannelUrl = useCallback(async () => {
    if (!contextMenuState) return;
    const channels = getSelectedChannels();
    await copyText("url", channels.map((c) => c.url).join("\n"));
  }, [contextMenuState, copyText, getSelectedChannels]);

  const handleCopyM3uEntry = useCallback(async () => {
    if (!contextMenuState) return;
    const channels = getSelectedChannels();
    await copyText("m3u", channels.map(buildM3uEntryText).join("\n"));
  }, [contextMenuState, copyText, getSelectedChannels]);

  const handleCopyAllMetadata = useCallback(async () => {
    if (!contextMenuState) return;
    const channels = getSelectedChannels();
    await copyText("metadata", channels.map(buildChannelMetadataSummary).join("\n\n"));
  }, [contextMenuState, copyText, getSelectedChannels]);

  const handlePreviewChannel = useCallback(() => {
    if (!contextMenuState) return;
    if (castRedirectTimerRef.current) {
      clearTimeout(castRedirectTimerRef.current);
      castRedirectTimerRef.current = null;
    }
    onOpenChannel?.(contextMenuState.channel);
    setContextMenuState(null);
  }, [contextMenuState, onOpenChannel]);

  const handleOpenInExternalPlayer = useCallback(() => {
    if (!contextMenuState) return;
    onOpenExternal?.(contextMenuState.channel);
    setContextMenuState(null);
  }, [contextMenuState, onOpenExternal]);

  const findColumnAtX = useCallback(
    (x: number): ColumnKey | null => {
      for (const column of columns) {
        const node = columnHeaderRefs.current[column.key];
        if (!node) continue;
        const rect = node.getBoundingClientRect();
        if (x >= rect.left && x <= rect.right) {
          return column.key;
        }
      }
      return null;
    },
    [columns],
  );

  const handleColumnPointerDown = useCallback(
    (key: ColumnKey, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-col-resize='true']")) return;

      const startX = event.clientX;
      let moved = false;
      let dropTarget: ColumnKey | null = null;
      const sourceNode = columnHeaderRefs.current[key];
      const sourceRect = sourceNode?.getBoundingClientRect();
      const previewWidth = Math.max(72, Math.round(sourceRect?.width ?? columnWidths[key]));

      const onMove = (moveEvent: PointerEvent) => {
        const delta = Math.abs(moveEvent.clientX - startX);
        if (!moved && delta < 4) return;

        if (!moved) {
          moved = true;
          document.body.style.cursor = "none";
          document.body.style.userSelect = "none";
          setDraggedColumn(key);
        }

        const over = findColumnAtX(moveEvent.clientX);
        dropTarget = over && over !== key ? over : null;
        setDragOverColumn(dropTarget);
        setDragPreview({
          x: moveEvent.clientX,
          y: moveEvent.clientY,
          key,
          width: previewWidth,
        });
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        setDraggedColumn(null);
        setDragOverColumn(null);
        setDragPreview(null);
      };

      const onUp = () => {
        if (moved && dropTarget) {
          setColumnOrder((prev) => {
            const fromIndex = prev.indexOf(key);
            const toIndex = prev.indexOf(dropTarget as ColumnKey);
            if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
              return prev;
            }

            const next = [...prev];
            next.splice(fromIndex, 1);
            next.splice(toIndex, 0, key);
            return next;
          });
        }
        cleanup();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [findColumnAtX, columnWidths],
  );

  const handleResizeStart = useCallback(
    (event: React.MouseEvent<HTMLDivElement>, key: ColumnKey) => {
      event.preventDefault();
      event.stopPropagation();

      const startX = event.clientX;
      const startWidth = columnWidths[key];
      const minWidth = COLUMN_DEFINITION_MAP[key].minWidth;
      // The handle sits on the column's inline end, which is its left in RTL.
      const grow = isRtl() ? -1 : 1;

      const onMouseMove = (moveEvent: MouseEvent) => {
        const deltaX = (moveEvent.clientX - startX) * grow;
        setColumnWidths((prev) => ({
          ...prev,
          [key]: Math.max(minWidth, Math.round(startWidth + deltaX)),
        }));
      };

      const onMouseUp = () => {
        document.body.style.cursor = "";
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };

      document.body.style.cursor = "col-resize";
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [columnWidths],
  );

  const headerRef = useRef<HTMLDivElement>(null);
  const mainLayerRef = useRef<HTMLDivElement>(null);
  const revealLayerRef = useRef<HTMLDivElement>(null);
  const scrollSyncRafRef = useRef<number | null>(null);
  const scrollOffsetRef = useRef({ scrollTop: 0, scrollLeft: 0 });
  const lastRevealBandRef = useRef(revealBand);
  const logoScrollDeferActiveRef = useRef(false);
  const logoScrollIdleTimerRef = useRef<number | null>(null);
  const portalTarget = headerPortalRef?.current;
  const hasMacHeaderReveal = isMac && Boolean(portalTarget) && toolbarHeight > 0;

  const releaseLogoScrollDefer = useCallback(() => {
    if (logoScrollIdleTimerRef.current !== null) {
      window.clearTimeout(logoScrollIdleTimerRef.current);
      logoScrollIdleTimerRef.current = null;
    }
    if (logoScrollDeferActiveRef.current) {
      logoScrollDeferActiveRef.current = false;
      setLogoScrolling(false);
    }
  }, []);

  const applyMacRevealTransforms = useCallback(
    (scrollTop: number, scrollLeft: number) => {
      if (mainLayerRef.current) {
        mainLayerRef.current.style.transform = `translate3d(0, ${-scrollTop}px, 0)`;
      }
      if (revealLayerRef.current) {
        // scrollLeft is negative in RTL, so negate rather than prefix "-".
        revealLayerRef.current.style.transform = `translate3d(${-scrollLeft}px, ${toolbarHeight - scrollTop}px, 0)`;
      }
    },
    [toolbarHeight],
  );

  const handleTableScroll = useCallback(() => {
    // Activate logo scroll deferral synchronously on the scroll event BEFORE
    // TanStack Virtual mounts new ChannelLogo rows, so the very first scrolling
    // commit defers fetches cleanly.
    if (!logoScrollDeferActiveRef.current) {
      logoScrollDeferActiveRef.current = true;
      setLogoScrolling(true);
    }
    if (logoScrollIdleTimerRef.current !== null) {
      window.clearTimeout(logoScrollIdleTimerRef.current);
    }
    logoScrollIdleTimerRef.current = window.setTimeout(releaseLogoScrollDefer, LOGO_SCROLL_IDLE_MS);

    if (scrollSyncRafRef.current !== null) {
      return;
    }
    scrollSyncRafRef.current = window.requestAnimationFrame(() => {
      scrollSyncRafRef.current = null;
      const scrollElement = parentRef.current;
      if (!scrollElement) {
        return;
      }

      const nextScrollTop = scrollElement.scrollTop;
      const nextScrollLeft = scrollElement.scrollLeft;

      if (headerRef.current && headerRef.current.scrollLeft !== nextScrollLeft) {
        headerRef.current.scrollLeft = nextScrollLeft;
      }

      if (!hasMacHeaderReveal) {
        return;
      }

      const previous = scrollOffsetRef.current;
      if (previous.scrollTop === nextScrollTop && previous.scrollLeft === nextScrollLeft) {
        return;
      }

      scrollOffsetRef.current = { scrollTop: nextScrollTop, scrollLeft: nextScrollLeft };
      applyMacRevealTransforms(nextScrollTop, nextScrollLeft);

      const nextBand = computeRevealBand(
        nextScrollTop,
        toolbarHeight,
        estimatedRowHeight,
        filteredResultsRef.current.length,
      );
      const prevBand = lastRevealBandRef.current;
      if (prevBand.start !== nextBand.start || prevBand.end !== nextBand.end) {
        lastRevealBandRef.current = nextBand;
        setRevealBand(nextBand);
      }
    });
  }, [
    applyMacRevealTransforms,
    estimatedRowHeight,
    hasMacHeaderReveal,
    releaseLogoScrollDefer,
    toolbarHeight,
  ]);

  useEffect(
    () => () => {
      if (scrollSyncRafRef.current !== null) {
        window.cancelAnimationFrame(scrollSyncRafRef.current);
      }
      releaseLogoScrollDefer();
    },
    [releaseLogoScrollDefer],
  );

  useLayoutEffect(() => {
    if (!hasMacHeaderReveal) {
      scrollOffsetRef.current = { scrollTop: 0, scrollLeft: 0 };
      if (
        lastRevealBandRef.current.start !== EMPTY_REVEAL_BAND.start ||
        lastRevealBandRef.current.end !== EMPTY_REVEAL_BAND.end
      ) {
        lastRevealBandRef.current = EMPTY_REVEAL_BAND;
        setRevealBand(EMPTY_REVEAL_BAND);
      }
      return;
    }

    const scrollElement = parentRef.current;
    if (!scrollElement) {
      return;
    }

    const nextScrollTop = scrollElement.scrollTop;
    const nextScrollLeft = scrollElement.scrollLeft;

    if (headerRef.current && headerRef.current.scrollLeft !== nextScrollLeft) {
      headerRef.current.scrollLeft = nextScrollLeft;
    }

    scrollOffsetRef.current = { scrollTop: nextScrollTop, scrollLeft: nextScrollLeft };
    applyMacRevealTransforms(nextScrollTop, nextScrollLeft);

    const nextBand = computeRevealBand(
      nextScrollTop,
      toolbarHeight,
      estimatedRowHeight,
      filteredResults.length,
    );
    const prevBand = lastRevealBandRef.current;
    if (prevBand.start !== nextBand.start || prevBand.end !== nextBand.end) {
      lastRevealBandRef.current = nextBand;
      setRevealBand(nextBand);
    }
  }, [
    applyMacRevealTransforms,
    estimatedRowHeight,
    filteredResults.length,
    hasMacHeaderReveal,
    revealBand,
    toolbarHeight,
  ]);

  const virtualItems = virtualizer.getVirtualItems();
  const isTableScrolling = virtualizer.isScrolling;

  const revealVirtualItems =
    hasMacHeaderReveal && revealBand.end >= revealBand.start
      ? virtualItems.filter(
          (virtualRow) =>
            virtualRow.index >= revealBand.start && virtualRow.index <= revealBand.end,
        )
      : [];
  const { scrollContainerTop } = getChannelTableLayout({
    hasPortaledHeader: Boolean(portalTarget),
  });

  const scanRunning = isScanActive(scanState);
  const connected = useAppStore((s) => isDispatcharrPreview(s.playlist));
  const playlistLoading = useAppStore((s) => s.playlistLoading);
  const dispatcharrActions = useMemo(
    () => ({
      // Orders are judged on scan results, so edits wait for the scan (and
      // for a source that is loading).
      disabled: scanRunning || playlistLoading,
      canWrite: connected,
      reorder: features?.reorder,
      onToggleExpand: toggleChannelExpanded,
      onFix: handleFixChannel,
      onUndo: handleUndoChannel,
      onRetry: handleRetryChannel,
      onStreamAction: handleStreamAction,
      onFindStreams: handleFindStreams,
    }),
    [
      scanRunning,
      playlistLoading,
      connected,
      features,
      toggleChannelExpanded,
      handleFixChannel,
      handleUndoChannel,
      handleRetryChannel,
      handleStreamAction,
      handleFindStreams,
    ],
  );
  useLayoutEffect(() => {
    dispatcharrActionsRef.current = dispatcharrActions;
  }, [dispatcharrActions]);

  const renderVirtualRows = useCallback(
    (items: typeof virtualItems, mode: "main" | "reveal") =>
      items.map((virtualRow) => {
        const result = filteredResults.at(virtualRow.index);
        if (!result) {
          return null;
        }
        const meta = rowMeta?.[virtualRow.index];
        const itemKey = getRowReactKey(virtualRow.index);

        return (
          <div
            key={mode === "main" ? itemKey : `reveal-${itemKey}`}
            style={{
              position: "absolute",
              top: 0,
              insetInlineStart: 0,
              width: `${tableWidth}px`,
              height: `${virtualRow.size}px`,
              transform: `translate3d(0, ${virtualRow.start}px, 0)`,
            }}
          >
            <ChannelRow
              rowIndex={virtualRow.index}
              result={result}
              channelLogoSize={channelLogoSize}
              onRowClick={mode === "main" ? handleRowClick : noopRowEvent}
              onRowDoubleClick={mode === "main" ? handleRowDoubleClick : noopRowEvent}
              onRowContextMenu={mode === "main" ? handleRowContextMenu : noopRowEvent}
              selected={selectedIndices.has(rowKey(virtualRow.index, result))}
              duplicate={duplicateIndices.has(result.index)}
              focused={focusedRow === virtualRow.index}
              columns={columns}
              gridTemplateColumns={gridTemplateColumns}
              tableWidth={tableWidth}
              cells={features?.cells}
              dispatcharr={meta}
              dispatcharrRowState={
                meta?.kind === "channel" ? dispatcharrRowStates[meta.channel.channelId] : undefined
              }
              dispatcharrActions={meta && mode === "main" ? dispatcharrActions : undefined}
              dragState={
                meta?.kind === "stream" && streamDrag?.channelId === meta.channel.channelId
                  ? meta.position === streamDrag.from
                    ? "dragging"
                    : streamDrag.to === meta.position
                      ? "before"
                      : streamDrag.to === meta.position + 1 &&
                          meta.position === meta.channel.streams.length - 1
                        ? "after"
                        : undefined
                  : undefined
              }
            />
          </div>
        );
      }),
    [
      channelLogoSize,
      features,
      dispatcharrActions,
      dispatcharrRowStates,
      streamDrag,
      rowMeta,
      columns,
      duplicateIndices,
      filteredResults,
      focusedRow,
      getRowReactKey,
      gridTemplateColumns,
      handleRowClick,
      handleRowContextMenu,
      handleRowDoubleClick,
      rowKey,
      selectedIndices,
      tableWidth,
    ],
  );

  const headerElement = (
    <div
      ref={headerRef}
      className={
        portalTarget
          ? "h-8 select-none overflow-hidden"
          : "absolute top-0 start-0 end-0 z-10 h-8 bg-panel select-none overflow-hidden"
      }
      style={
        portalTarget
          ? {
              maskImage:
                "linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent)",
            }
          : undefined
      }
    >
      <div
        className="grid items-center h-8 px-4 text-[11px] font-semibold text-text-secondary"
        style={{
          gridTemplateColumns,
          width: `${tableWidth}px`,
          minWidth: `${tableWidth}px`,
        }}
      >
        {columns.map((column) => {
          const label = t(column.labelKey);
          const alignClass =
            column.align === "end"
              ? "justify-end"
              : column.align === "center"
                ? "justify-center"
                : "justify-start";

          return (
            <div
              key={column.key}
              ref={(node) => {
                columnHeaderRefs.current[column.key] = node;
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setContextMenuState(null);
                setColumnMenuState({
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
              onPointerDown={(event) => handleColumnPointerDown(column.key, event)}
              className={`relative flex items-center h-full w-full ${alignClass} ${
                draggedColumn === column.key ? "opacity-45" : ""
              } ${
                dragOverColumn === column.key ? "bg-blue-500/10 rounded-sm" : ""
              } cursor-grab active:cursor-grabbing`}
              title={t("table.columnHeaderTitle", { column: label })}
            >
              <button
                className="h-full px-2 hover:text-text-primary flex items-center gap-1 cursor-pointer"
                onClick={() => handleSort(column.key)}
                type="button"
              >
                {label}
                {sortField === column.key &&
                  (sortDir === "asc" ? (
                    <ArrowUp className="w-3 h-3" />
                  ) : (
                    <ArrowDown className="w-3 h-3" />
                  ))}
              </button>
              <div
                role="separator"
                aria-label={t("table.resizeColumn", { column: label })}
                className="absolute top-0 end-0 h-full w-2 cursor-col-resize hover:bg-blue-500/20"
                onMouseDown={(event) => handleResizeStart(event, column.key)}
                onClick={(event) => event.stopPropagation()}
                draggable={false}
                data-col-resize="true"
              />
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 relative">
      {dispatcharrView && features && <features.DispatcharrToast />}
      {/* Column header — portaled into toolbar on macOS, or inline fallback */}
      {portalTarget ? createPortal(headerElement, portalTarget) : headerElement}

      {hasMacHeaderReveal && revealVirtualItems.length > 0 && (
        <div
          aria-hidden="true"
          className="channel-table-reveal absolute start-0 end-0 overflow-hidden pointer-events-none"
          style={{
            top: `${-toolbarHeight}px`,
            height: `${toolbarHeight}px`,
          }}
        >
          <div
            ref={revealLayerRef}
            style={{
              position: "relative",
              width: `${tableWidth}px`,
              minWidth: `${tableWidth}px`,
              height: "100%",
              willChange: "transform",
            }}
          >
            {renderVirtualRows(revealVirtualItems, "reveal")}
          </div>
        </div>
      )}

      {/* Scroll container — main viewport owns the native scrollbar */}
      <div
        ref={parentRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onPointerDown={handleStreamPointerDown}
        onContextMenu={(event) => event.preventDefault()}
        onScroll={handleTableScroll}
        className={`channel-table-body native-scroll absolute start-0 end-0 bottom-0 overflow-auto focus:outline-none ${
          isTableScrolling ? "is-scrolling" : ""
        }`}
        style={{ top: scrollContainerTop }}
      >
        <div
          style={{
            minWidth: `${tableWidth}px`,
            minHeight: "100%",
          }}
        >
          {filteredResults.length === 0 ? (
            <div className="flex items-center justify-center text-text-tertiary text-sm min-h-64">
              {t("table.noMatches")}
            </div>
          ) : (
            <div
              style={{
                height: `${virtualizer.getTotalSize()}px`,
                width: `${tableWidth}px`,
                position: "relative",
              }}
            >
              {hasMacHeaderReveal ? (
                <div className="sticky top-0 start-0 h-0 overflow-visible">
                  <div
                    className="channel-table-viewport"
                    style={{
                      position: "relative",
                      width: `${tableWidth}px`,
                      minWidth: `${tableWidth}px`,
                      height: `${containerHeight}px`,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      ref={mainLayerRef}
                      style={{
                        position: "relative",
                        width: "100%",
                        height: "100%",
                        willChange: "transform",
                      }}
                    >
                      {renderVirtualRows(virtualItems, "main")}
                    </div>
                  </div>
                </div>
              ) : (
                renderVirtualRows(virtualItems, "main")
              )}
            </div>
          )}
        </div>
      </div>

      {contextMenuState && (
        <div
          ref={contextMenuRef}
          data-no-window-drag
          className="fixed z-50 w-56 rounded-lg border border-border-app bg-dropdown shadow-2xl py-1"
          style={menuPosition(contextMenuState.x, contextMenuState.y)}
        >
          <button
            onClick={handleScanSelected}
            disabled={selectedIndices.size === 0 || isScanActive(scanState)}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover disabled:opacity-50 disabled:pointer-events-none"
            type="button"
          >
            {t(
              scanSelection.length > 0 &&
                scanSelection.every((idx) => {
                  const r = resultAtIndex({ resultChunks, positions: resultPositions }, idx);
                  return r != null && r.status !== "pending" && r.status !== "checking";
                })
                ? "table.contextMenu.rescanSelected"
                : "table.contextMenu.scanSelected",
              { count: scanSelection.length },
            )}
          </button>
          {(() => {
            const archiveCount = getSelectedArchives().filter(hasArchive).length;
            if (archiveCount === 0) return null;
            return (
              <>
                <button
                  onClick={handleTestCatchup}
                  disabled={
                    isScanActive(scanState) ||
                    archiveGuideTestRunning ||
                    archiveProbeRunning ||
                    (singleConnection &&
                      (isPlaying || isCasting || sampleCaptureActive || externalLaunchPending))
                  }
                  title={
                    externalLaunchPending && singleConnection
                      ? t("archive.card.stopPlaybackFirst")
                      : externalPlaybackActive && singleConnection
                        ? t("table.contextMenu.testCatchupExternalPlayerTitle")
                        : undefined
                  }
                  className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover disabled:opacity-50 disabled:pointer-events-none"
                  type="button"
                >
                  {t("table.contextMenu.testCatchup", { count: archiveCount })}
                </button>
                {externalLaunchPending && singleConnection && (
                  <p className="px-3 pb-2 text-[11px] text-text-tertiary">
                    {t("archive.card.stopPlaybackFirst")}
                  </p>
                )}
                {hasArchive(contextMenuState.archive) && (
                  <button
                    onClick={handleBrowseCatchup}
                    className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
                    type="button"
                  >
                    {t("table.contextMenu.browseCatchup")}
                  </button>
                )}
              </>
            );
          })()}
          <div className="h-px my-1 bg-border-subtle" />
          <button
            onClick={handlePreviewChannel}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {t("table.contextMenu.preview")}
          </button>
          <button
            onClick={handleOpenInExternalPlayer}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {t("table.contextMenu.openExternal")}
          </button>
          <button
            onClick={handleCopyChannelName}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {copiedAction === "name"
              ? t("table.contextMenu.copied")
              : selectedIndices.size > 1
                ? t("table.contextMenu.copyNames", { count: selectedIndices.size })
                : t("table.contextMenu.copyName")}
          </button>
          <button
            onClick={handleCopyChannelUrl}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {copiedAction === "url"
              ? t("table.contextMenu.copied")
              : selectedIndices.size > 1
                ? t("table.contextMenu.copyUrls", { count: selectedIndices.size })
                : t("table.contextMenu.copyUrl")}
          </button>
          <button
            onClick={handleCopyM3uEntry}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {copiedAction === "m3u"
              ? t("table.contextMenu.copied")
              : selectedIndices.size > 1
                ? t("table.contextMenu.copyM3uEntries", { count: selectedIndices.size })
                : t("table.contextMenu.copyM3uEntry")}
          </button>
          <button
            onClick={handleCopyAllMetadata}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover"
            type="button"
          >
            {copiedAction === "metadata"
              ? t("table.contextMenu.copied")
              : selectedIndices.size > 1
                ? t("table.contextMenu.copyMetadataMany", { count: selectedIndices.size })
                : t("table.contextMenu.copyMetadata")}
          </button>
        </div>
      )}

      {columnMenuState && (
        <div
          ref={columnMenuRef}
          data-no-window-drag
          className="fixed z-50 w-56 rounded-lg border border-border-app bg-dropdown shadow-2xl py-1"
          style={menuPosition(columnMenuState.x, columnMenuState.y)}
        >
          <p className="px-3 py-2 text-[11px] uppercase tracking-[0.06em] text-text-tertiary">
            {t("table.visibleColumns")}
          </p>
          {COLUMN_DEFINITIONS.map((column) => {
            const checked = columnOrder.includes(column.key);
            const disableHide = checked && columnOrder.length <= 1;
            return (
              <button
                key={column.key}
                onClick={() => toggleColumnVisibility(column.key)}
                disabled={disableHide}
                className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover disabled:opacity-50 disabled:pointer-events-none flex items-center justify-between"
                type="button"
              >
                <span>{t(column.labelKey)}</span>
                <span className="text-[11px] text-text-tertiary">
                  {checked ? t("common.on") : t("common.off")}
                </span>
              </button>
            );
          })}
          <div className="h-px my-1 bg-border-subtle" />
          <button
            onClick={resetColumnsToDefaults}
            disabled={!hasColumnCustomizations}
            className="w-full text-start px-3 py-2 text-[13px] hover:bg-btn-hover disabled:opacity-50 disabled:pointer-events-none"
            type="button"
          >
            {t("table.resetColumns")}
          </button>
        </div>
      )}

      {dragPreview && (
        <div
          className="fixed z-[70] pointer-events-none h-8 px-2 text-[11px] font-semibold text-text-secondary border border-border-app rounded-md bg-panel-subtle/95 backdrop-blur-md shadow-lg flex items-center justify-start select-none"
          style={{
            left: `${dragPreview.x}px`,
            top: `${dragPreview.y}px`,
            width: `${dragPreview.width}px`,
            transform: "translate(-50%, -50%)",
          }}
        >
          {t(COLUMN_DEFINITION_MAP[dragPreview.key].labelKey)}
          {sortField === dragPreview.key &&
            (sortDir === "asc" ? (
              <ArrowUp className="w-3 h-3 ms-1.5" />
            ) : (
              <ArrowDown className="w-3 h-3 ms-1.5" />
            ))}
        </div>
      )}
    </div>
  );
});
