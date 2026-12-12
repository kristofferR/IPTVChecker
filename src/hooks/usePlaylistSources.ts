import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import { dispatcharrTableLazy } from "../components/channelTableLoader";
import { formatCount, t } from "../i18n";
import { applyXtreamArchiveUpdates, applyXtreamArchiveUpdatesToPreview } from "../lib/archive";
import { suspendArchiveProbes } from "../lib/archiveProbe";
import {
  apiKeyFingerprint,
  hasDispatcharrSource,
  loadDispatcharrModule,
  normalizeDispatcharrServer,
} from "../lib/dispatcharrMeta";
import { cancelEpgLoadsBridge as cancelEpgLoads } from "../lib/epgCancelBridge";
import { errorToString, formatPlaylistOpenError, formatSourceReloadError } from "../lib/errors";
import { logger } from "../lib/logger";
import {
  parseDispatcharrRecent,
  parseXtreamRecent,
  serializeDispatcharrRecent,
  serializeXtreamRecent,
} from "../lib/recentPlaylists";
import {
  buildSavedPlaylistDraftFromSource,
  findSavedPlaylistForCurrentSource,
  savedEntryToSourceDescriptor,
} from "../lib/savedPlaylists";
import {
  buildVisiblePlaylistPreview,
  hasDirtySourceFilter,
  normalizeSourceFilter,
  resolvePreservedGroupFilter,
  validateSourceFilterPattern,
} from "../lib/sourceFilter";
import { expandTableSelection, type TableSelectionRow } from "../lib/tableSelection";
import {
  addRecentPlaylist,
  clearRecentPlaylists,
  deleteSavedPlaylist,
  getRecentPlaylists,
  getSavedPlaylists,
  openPlaylist,
  openPlaylistDispatcharr,
  openPlaylistStalker,
  openPlaylistUrl,
  openPlaylistXtream,
  openSavedPlaylist,
  upsertSavedPlaylist,
} from "../lib/tauri";
import type {
  Channel,
  ChannelResult,
  CurrentSourceDescriptor,
  DispatcharrOpenRequest,
  PlaylistPreview,
  RecentPlaylistEntry,
  SavedPlaylistDraft,
  SavedPlaylistEntry,
  StalkerOpenRequest,
  XtreamArchiveChannelUpdate,
  XtreamArchiveEnrichment,
  XtreamOpenRequest,
} from "../lib/types";
import { selectResultByIndex, useAppStore } from "../store";
import { playlistSourcePatch } from "../store/slices/playlistSlice";
import type { SyncFromPlaylistOptions } from "./useScan";
import { getResultChunks, type ResultChunks } from "./useScan.helpers";

// Non-reactive store access for writes inside callbacks/effects.
const getStore = () => useAppStore.getState();

async function cancelRunningArchiveProbes(): Promise<void> {
  if (getStore().runningArchiveProbeCount === 0) return;
  const { cancelArchiveProbes } = await import("../lib/archiveProbe");
  await cancelArchiveProbes();
}

type SourceLoadMode = "freshOpen" | "reapplySourceFilter";

type LoadAndCommitSourceResult =
  | {
      ok: true;
      preview: PlaylistPreview;
    }
  | {
      ok: false;
      error: string;
      superseded: boolean;
    };

function applyDisplayNameToPreview(
  preview: PlaylistPreview,
  displayName: string,
  savedPlaylistId?: string | null,
): PlaylistPreview {
  let firstLabel: string | null = null;
  let shouldRewriteChannelPlaylists = true;
  for (let i = 0; i < preview.channels.length; i += 1) {
    const label = preview.channels[i].playlist.trim();
    if (label.length === 0) continue;
    if (firstLabel === null) {
      firstLabel = label;
    } else if (firstLabel !== label) {
      shouldRewriteChannelPlaylists = false;
      break;
    }
  }

  return {
    ...preview,
    file_name: displayName,
    saved_playlist_id: savedPlaylistId ?? null,
    channels: shouldRewriteChannelPlaylists
      ? preview.channels.map((channel) => ({
          ...channel,
          playlist: displayName,
        }))
      : preview.channels,
  };
}

function savedEntryToDraft(entry: SavedPlaylistEntry): SavedPlaylistDraft {
  switch (entry.kind) {
    case "file":
      return {
        id: entry.id,
        kind: "file",
        display_name: entry.display_name,
        path: entry.path,
      };
    case "url":
      return {
        id: entry.id,
        kind: "url",
        display_name: entry.display_name,
        url: entry.url,
      };
    case "xtream":
      return {
        id: entry.id,
        kind: "xtream",
        display_name: entry.display_name,
        servers: [...entry.servers],
        preferred_server: entry.preferred_server,
        username: entry.username,
        password: entry.password,
      };
    case "dispatcharr":
      return { ...entry };
  }
}

/**
 * Applies a Hide VOD toggle against the latest cached preview after cancelling
 * in-flight probes and resetting any scan. Guards against source replacement
 * via `isCurrentSourceLoad` (load generation) instead of preview object
 * identity so concurrent Xtream archive enrichment never aborts the toggle.
 */
export async function runHideVodUpdate({
  hideVodContent,
  isCurrentHideVod,
  isCurrentSourceLoad,
  cancelProbes,
  syncFromPlaylist,
}: {
  hideVodContent: boolean;
  isCurrentHideVod: () => boolean;
  isCurrentSourceLoad: () => boolean;
  cancelProbes: () => Promise<void>;
  syncFromPlaylist: UsePlaylistSourcesParams["syncFromPlaylist"];
}): Promise<boolean> {
  if (!getStore().cachedSourcePreview) {
    return false;
  }

  const isStillCurrent = () =>
    isCurrentHideVod() && isCurrentSourceLoad() && getStore().cachedSourcePreview != null;

  const resumeProbes = suspendArchiveProbes();
  let nextPreview: PlaylistPreview | null = null;
  let visibleIndices: Set<number> | null = null;
  let rebuiltRows: ResultChunks | null = null;
  let synced = false;
  try {
    await cancelProbes();
    if (!isStillCurrent()) {
      return false;
    }

    const cachedForRestore = getStore().cachedSourcePreview;
    const dispatcharrHelpers =
      cachedForRestore &&
      (hasDispatcharrSource(cachedForRestore) || getStore().dispatcharrAddedRows.length > 0)
        ? await Promise.all([import("../lib/dispatcharrEdits"), import("../lib/dispatcharr")])
            .then(([edits, mod]) => ({
              restoreAddedRows: edits.computeRestoredAddedRows,
              getView: mod.getDispatcharrView,
              getIds: mod.cachedDispatcharrIdsForResult,
            }))
            .catch((error) => {
              logger.warn("[Playlist] Failed to load Dispatcharr edit helper:", error);
              return null;
            })
        : null;
    if (!isStillCurrent()) {
      return false;
    }

    synced = await syncFromPlaylist([], true, isStillCurrent, {
      resolveChannels: () => {
        const latest = getStore();
        nextPreview = buildVisiblePlaylistPreview(
          latest.cachedSourcePreview!,
          latest.lastAppliedSourceFilter,
          hideVodContent,
        );
        visibleIndices = new Set(nextPreview.channels.map((channel) => channel.index));
        return nextPreview.channels;
      },
      extraRows: dispatcharrHelpers
        ? (base) => {
            const extra = dispatcharrHelpers.restoreAddedRows(
              base,
              getStore().dispatcharrAddedRows,
            );
            rebuiltRows = [...getResultChunks(base), extra];
            for (const row of extra) visibleIndices!.add(row.index);
            return extra;
          }
        : undefined,
      buildCommitPatch: (s) => {
        const preview = nextPreview!;
        const visible = visibleIndices!;
        const selection = s.selectedTableSelection;
        const view = rebuiltRows && dispatcharrHelpers?.getView(rebuiltRows, s.dispatcharrOrders);
        const previousView =
          !view && selection?.rows.some((row) => row.kind === "channel")
            ? dispatcharrHelpers?.getView(s.resultChunks, s.dispatcharrOrders)
            : null;
        // Restored Find Streams rows can receive new indices. Resolve their
        // identity before pruning, so an old index cannot select a different row.
        const refreshedResult = (result: ChannelResult | null) => {
          if (!result) return null;
          const ids = dispatcharrHelpers?.getIds(result);
          if (ids && view) {
            const channel = view.byChannelId.get(ids.channelId);
            return (
              (ids.empty
                ? channel?.primary
                : channel?.streams.find((entry) => entry.ref.streamId === ids.streamId)?.result) ??
              null
            );
          }
          return visible.has(result.index) ? result : null;
        };
        const refreshedIndex = (index: number) =>
          refreshedResult(selectResultByIndex(s, index) ?? null)?.index;
        const previousIndices =
          previousView && selection
            ? expandTableSelection(previousView, selection.rows)
            : s.selectedChannelIndices;
        const latestNextSelected = previousIndices.flatMap((index) => refreshedIndex(index) ?? []);
        const selectedTableSelection = selection
          ? {
              ...selection,
              rows: previousView
                ? latestNextSelected.map((index): TableSelectionRow => ({ kind: "stream", index }))
                : selection.rows.flatMap<TableSelectionRow>((row) => {
                    if (row.kind === "channel")
                      return view?.byChannelId.has(row.channelId) ? [row] : [];
                    const index = refreshedIndex(row.index);
                    return index === undefined ? [] : [{ ...row, index }];
                  }),
            }
          : null;
        const latestNextRowCount =
          selectedTableSelection?.rows.length ??
          (latestNextSelected.length === s.selectedChannelIndices.length
            ? s.selectedRowCount
            : Math.min(s.selectedRowCount, latestNextSelected.length));
        return {
          archiveProbes: {},
          activeArchiveProbes: {},
          runningArchiveProbeCount: 0,
          archiveProbeGeneration: s.archiveProbeGeneration + 1,
          epgLoadSummary: null,
          ...playlistSourcePatch(s, preview),
          groupFilter: resolvePreservedGroupFilter(s.groupFilter, preview.groups),
          // The table recounts its rows once some drop out; until then the count
          // only has to stay within what is left.
          selectedChannelIndices: latestNextSelected,
          selectedTableSelection,
          selectedRowCount: latestNextRowCount,
          selectedChannel: refreshedResult(s.selectedChannel),
          pendingPlaybackChannel: refreshedResult(s.pendingPlaybackChannel),
        };
      },
    });
  } finally {
    resumeProbes();
  }
  if (!synced || !isStillCurrent() || !visibleIndices) {
    return false;
  }

  const latest = getStore();
  const latestSelectedIndex = latest.selectedChannel?.index ?? null;
  if (latestSelectedIndex != null && (visibleIndices as Set<number>).has(latestSelectedIndex)) {
    const refreshed = selectResultByIndex(latest, latestSelectedIndex);
    if (refreshed) {
      latest.setSelectedChannel(refreshed);
    }
  }
  return true;
}

export interface UsePlaylistSourcesParams {
  /** From useScan: rebuilds the scan cache when a source is (re)loaded. */
  initFromPlaylist: (
    channels: Channel[],
    shouldApply?: () => boolean,
    options?: SyncFromPlaylistOptions,
  ) => Promise<boolean>;
  /** From useScan: re-syncs the scan cache, optionally preserving results. */
  syncFromPlaylist: (
    channels: Channel[],
    preserveExistingResults?: boolean,
    shouldApply?: () => boolean,
    options?: SyncFromPlaylistOptions,
  ) => Promise<boolean>;
  /** From useScan: applies delayed archive metadata without desynchronizing scan state. */
  applyArchiveUpdates: (updates: XtreamArchiveChannelUpdate[]) => void;
  invalidatePendingArchivePlayback: () => void;
}

/** Playlist source management: opening file/URL/Xtream/Stalker sources,
 *  recent/saved playlist refresh + CRUD, and source-filter (re)application. */
export function usePlaylistSources({
  initFromPlaylist,
  syncFromPlaylist,
  applyArchiveUpdates,
  invalidatePendingArchivePlayback,
}: UsePlaylistSourcesParams) {
  const channelSearch = useAppStore((s) => s.channelSearch);
  const settingsHydrated = useAppStore((s) => s.settingsHydrated);
  const hideVodContent = useAppStore((s) => s.settings.hide_vod_content);

  const [savedPlaylistsDialogOpen, setSavedPlaylistsDialogOpen] = useState(false);
  const [savedPlaylistEditorDraft, setSavedPlaylistEditorDraft] =
    useState<SavedPlaylistDraft | null>(null);
  const [savedXtreamTestEntry, setSavedXtreamTestEntry] = useState<SavedPlaylistEntry | null>(null);
  const sourceLoadGenerationRef = useRef(0);
  const committedSourceGenerationRef = useRef(0);
  const xtreamArchiveEnrichmentsRef = useRef(new Map<string, XtreamArchiveChannelUpdate[]>());

  useEffect(() => {
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    void Promise.all([
      listen<string>("playlist://xtream-archive-enrichment-started", (event) => {
        xtreamArchiveEnrichmentsRef.current.delete(event.payload);
      }),
      listen<XtreamArchiveEnrichment>("playlist://xtream-archive-enrichment", (event) => {
        const enrichment = event.payload;
        xtreamArchiveEnrichmentsRef.current.set(enrichment.source_identity, enrichment.channels);

        const state = getStore();
        if (state.cachedSourcePreview?.source_identity === enrichment.source_identity) {
          state.setCachedSourcePreview(
            applyXtreamArchiveUpdatesToPreview(state.cachedSourcePreview, enrichment.channels),
          );
        }
        if (state.playlist?.source_identity !== enrichment.source_identity) {
          return;
        }

        state.setPlaylist(applyXtreamArchiveUpdatesToPreview(state.playlist, enrichment.channels));
        applyArchiveUpdates(enrichment.channels);
        if (state.selectedChannel) {
          const [selectedChannel] = applyXtreamArchiveUpdates(
            [state.selectedChannel],
            enrichment.channels,
          );
          state.setSelectedChannel(selectedChannel ?? null);
        }
        if (state.pendingPlaybackChannel) {
          const [pendingPlaybackChannel] = applyXtreamArchiveUpdates(
            [state.pendingPlaybackChannel],
            enrichment.channels,
          );
          state.setPendingPlaybackChannel(pendingPlaybackChannel ?? null);
        }
      }),
    ])
      .then((registered) => {
        if (cancelled) {
          for (const off of registered) off();
        } else {
          unlisteners.push(...registered);
        }
      })
      .catch((error) => {
        logger.warn("[Playlist] Failed to register Xtream archive enrichment listener:", error);
      });

    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [applyArchiveUpdates]);

  const refreshRecentPlaylists = useCallback(async () => {
    try {
      const entries = await getRecentPlaylists();
      getStore().setRecentPlaylists(entries);
    } catch (err) {
      logger.warn("[Recent Playlists] Failed to load entries:", errorToString(err));
    }
  }, []);

  const refreshSavedPlaylists = useCallback(async (): Promise<SavedPlaylistEntry[]> => {
    try {
      const entries = await getSavedPlaylists();
      getStore().setSavedPlaylists(entries);
      return entries;
    } catch (err) {
      logger.warn("[Saved Playlists] Failed to load entries:", errorToString(err));
      return [];
    }
  }, []);

  const handleClearRecentPlaylists = useCallback(async () => {
    try {
      const entries = await clearRecentPlaylists();
      getStore().setRecentPlaylists(entries);
      logger.info("[Recent Playlists] Cleared entries");
    } catch (err) {
      logger.warn("[Recent Playlists] Failed to clear entries:", errorToString(err));
    }
  }, []);

  useEffect(() => {
    void refreshRecentPlaylists();
  }, [refreshRecentPlaylists]);

  useEffect(() => {
    void refreshSavedPlaylists();
  }, [refreshSavedPlaylists]);

  const commitLoadedPlaylist = useCallback(
    async (
      cachedPreview: PlaylistPreview,
      descriptor: CurrentSourceDescriptor,
      mode: SourceLoadMode,
      appliedSourceFilter: string,
      shouldApply: () => boolean,
    ): Promise<PlaylistPreview | null> => {
      invalidatePendingArchivePlayback();
      const resumeProbes = suspendArchiveProbes();
      let committedPreview: PlaylistPreview | null = null;
      const initStartedAt = performance.now();
      let initialized = false;
      try {
        await cancelRunningArchiveProbes();
        if (!shouldApply()) {
          return null;
        }
        await cancelEpgLoads();
        if (!shouldApply()) {
          return null;
        }

        const dispatcharr = hasDispatcharrSource(cachedPreview);
        const [restoreAddedRows] = await Promise.all([
          mode === "reapplySourceFilter" &&
          (dispatcharr || getStore().dispatcharrAddedRows.length > 0)
            ? import("../lib/dispatcharrEdits")
                .then((m) => m.computeRestoredAddedRows)
                .catch((error) => {
                  logger.warn("[Playlist] Failed to load Dispatcharr edit helper:", error);
                  return null;
                })
            : Promise.resolve(null),
          dispatcharr
            ? loadDispatcharrModule().catch((error) => {
                logger.warn("[Playlist] Failed to preload Dispatcharr module:", error);
                return null;
              })
            : Promise.resolve(null),
          dispatcharr && dispatcharrTableLazy.preload(),
        ]);
        if (!shouldApply()) {
          return null;
        }

        // Build the visible preview ONCE inside `resolveChannels` (reading the
        // latest `hide_vod_content`), restore linked Dispatcharr rows on
        // source-filter reapply, and publish everything in one atomic commit.
        initialized = await initFromPlaylist([], shouldApply, {
          resolveChannels: () => {
            committedPreview = buildVisiblePlaylistPreview(
              cachedPreview,
              appliedSourceFilter,
              getStore().settings.hide_vod_content,
            );
            logger.info(
              `[App] Preparing scan cache for ${committedPreview.channels.length} visible channels`,
            );
            return committedPreview.channels;
          },
          extraRows: restoreAddedRows
            ? (base) => restoreAddedRows(base, getStore().dispatcharrAddedRows)
            : undefined,
          buildCommitPatch: (state) => {
            const preview = committedPreview!;
            committedSourceGenerationRef.current += 1;
            // Cancel any outgoing EPG load that started while `initFromPlaylist`
            // was awaiting scan reset; incoming loads serialize behind this.
            void cancelEpgLoads();
            return {
              ...playlistSourcePatch(state, preview, mode === "freshOpen"),
              cachedSourcePreview: cachedPreview,
              currentSourceDescriptor: descriptor,
              lastAppliedSourceFilter: appliedSourceFilter,
              playlistOpenError: null,
              ...(mode === "freshOpen"
                ? {
                    search: "",
                    groupFilter: "all",
                    statusFilter: "all",
                    showHistory: false,
                    // A fresh open reflects Dispatcharr's current orders, so
                    // session edits are cleared atomically with the new rows.
                    dispatcharrOrders: {},
                    dispatcharrUndo: {},
                    dispatcharrRowStates: {},
                    dispatcharrToast: null,
                    dispatcharrFind: null,
                    dispatcharrAddedRows: [],
                    dispatcharrEditEpoch: state.dispatcharrEditEpoch + 1,
                  }
                : {
                    // Re-applying a source filter keeps session edits: its
                    // cached preview predates them.
                    groupFilter: resolvePreservedGroupFilter(state.groupFilter, preview.groups),
                  }),
              selectedChannel: null,
              selectedChannelIndices: [],
              selectedRowCount: 0,
              selectedTableSelection: null,
              archiveProbes: {},
              activeArchiveProbes: {},
              runningArchiveProbeCount: 0,
              archiveProbeGeneration: state.archiveProbeGeneration + 1,
              epgLoadSummary: null,
              pendingPlaybackChannel: null,
            };
          },
        });
      } finally {
        resumeProbes();
      }
      if (!initialized || !shouldApply() || !committedPreview) {
        return null;
      }
      logger.info(`[App] Scan cache ready in ${(performance.now() - initStartedAt).toFixed(1)}ms`);

      return committedPreview;
    },
    [initFromPlaylist, invalidatePendingArchivePlayback],
  );

  const loadFullSourcePreview = useCallback(
    async (descriptor: CurrentSourceDescriptor): Promise<PlaylistPreview> => {
      switch (descriptor.kind) {
        case "path":
          return openPlaylist(descriptor.path, undefined, undefined);
        case "url":
          return openPlaylistUrl(descriptor.url, undefined, undefined);
        case "saved":
          return openSavedPlaylist(descriptor.id, undefined, undefined);
        case "xtream":
          return openPlaylistXtream(
            {
              server: descriptor.server,
              username: descriptor.username,
              password: descriptor.password,
            },
            undefined,
            undefined,
          );
        case "stalker":
          return openPlaylistStalker(
            {
              portal: descriptor.portal,
              mac: descriptor.mac,
            },
            undefined,
            undefined,
          );
        case "dispatcharr": {
          const { kind: _kind, ...source } = descriptor;
          return openPlaylistDispatcharr(source, undefined, undefined);
        }
      }
    },
    [],
  );

  const buildVisiblePreview = useCallback(
    (preview: PlaylistPreview, sourceFilter: string) =>
      buildVisiblePlaylistPreview(preview, sourceFilter, getStore().settings.hide_vod_content),
    [],
  );

  const loadAndCommitSource = useCallback(
    async (
      descriptor: CurrentSourceDescriptor,
      mode: SourceLoadMode,
    ): Promise<LoadAndCommitSourceResult> => {
      const loadGeneration = sourceLoadGenerationRef.current + 1;
      sourceLoadGenerationRef.current = loadGeneration;
      const isCurrentLoad = () => sourceLoadGenerationRef.current === loadGeneration;

      const normalizedSourceFilter = normalizeSourceFilter(channelSearch);
      const currentSourceFilterError = validateSourceFilterPattern(normalizedSourceFilter);
      if (currentSourceFilterError) {
        const error =
          mode === "reapplySourceFilter"
            ? formatSourceReloadError(currentSourceFilterError)
            : formatPlaylistOpenError(currentSourceFilterError);
        useAppStore.setState({
          playlistOpenError: error,
          playlistLoading: false,
          playlistLoadProgress: null,
        });
        logger.warn(`[Playlist] Load rejected: ${error}`);
        return { ok: false, error, superseded: false };
      }

      const loadStartedAt = performance.now();
      const sourceLabel = (() => {
        switch (descriptor.kind) {
          case "path":
            return `path=${descriptor.path}`;
          case "url":
            return `url=${descriptor.url}`;
          case "saved":
            return `saved id=${descriptor.id}`;
          case "xtream":
            return `xtream server=${descriptor.server}, username=***`;
          case "stalker":
            return `stalker portal=${descriptor.portal}, mac=***`;
          case "dispatcharr":
            // Normalized origin only: a mistyped URL can carry credentials.
            return `dispatcharr server=${normalizeDispatcharrServer(descriptor.server) ?? "(invalid)"}`;
        }
      })();
      const loadingAction =
        mode === "reapplySourceFilter" ? "Reloading source with source filter" : "Opening source";
      const supersededResult = (): LoadAndCommitSourceResult => {
        logger.info(
          `[Playlist] ${loadingAction} superseded after ${((performance.now() - loadStartedAt) / 1000).toFixed(1)}s: ${sourceLabel}`,
        );
        return {
          ok: false,
          error: "",
          superseded: true,
        };
      };

      useAppStore.setState({
        playlistOpenError: null,
        playlistLoadProgress: null,
        playlistLoading: true,
      });
      logger.info(`[Playlist] ${loadingAction}: ${sourceLabel}`);

      try {
        const state = getStore();
        const canReuseCachedPreview =
          mode === "reapplySourceFilter" && state.cachedSourcePreview != null;

        const loadedPreview = canReuseCachedPreview
          ? state.cachedSourcePreview!
          : await loadFullSourcePreview(descriptor);
        if (!isCurrentLoad()) {
          return supersededResult();
        }
        const pendingArchiveEnrichment = loadedPreview.source_identity
          ? xtreamArchiveEnrichmentsRef.current.get(loadedPreview.source_identity)
          : undefined;
        let cachedPreview = pendingArchiveEnrichment
          ? applyXtreamArchiveUpdatesToPreview(loadedPreview, pendingArchiveEnrichment)
          : loadedPreview;

        const latestState = getStore();
        const savedEntry =
          descriptor.kind === "saved"
            ? latestState.savedPlaylists.find((entry) => entry.id === descriptor.id)
            : undefined;
        const xtreamUsername = (() => {
          if (descriptor.kind === "xtream") {
            return descriptor.username;
          }
          return savedEntry?.kind === "xtream" ? savedEntry.username : undefined;
        })();
        const safeFileName = xtreamUsername
          ? cachedPreview.file_name.replaceAll(xtreamUsername, "***")
          : descriptor.kind === "saved" && !savedEntry
            ? "Saved playlist"
            : cachedPreview.file_name;
        if (!canReuseCachedPreview) {
          logger.debug(
            `[App] ${loadingAction}: ${sourceLabel}, channelSearch="${normalizedSourceFilter}"`,
          );
          logger.debug(
            `[App] Source loaded: ${safeFileName}, channels=${cachedPreview.total_channels}, groups=${cachedPreview.groups.length}`,
            cachedPreview.groups,
          );
        } else {
          logger.debug(
            `[App] ${loadingAction} from cached preview: ${sourceLabel}, channelSearch="${normalizedSourceFilter}", cachedChannels=${cachedPreview.total_channels}`,
          );
        }

        let preview = await commitLoadedPlaylist(
          cachedPreview,
          descriptor,
          mode,
          normalizedSourceFilter,
          isCurrentLoad,
        );
        if (!preview) {
          return supersededResult();
        }
        if (loadedPreview.source_identity) {
          const latestArchiveEnrichment = xtreamArchiveEnrichmentsRef.current.get(
            loadedPreview.source_identity,
          );
          if (latestArchiveEnrichment) {
            cachedPreview = applyXtreamArchiveUpdatesToPreview(
              cachedPreview,
              latestArchiveEnrichment,
            );
            preview = buildVisiblePreview(cachedPreview, normalizedSourceFilter);
            const state = getStore();
            state.setPlaylist(preview);
            state.setCachedSourcePreview(cachedPreview);
            applyArchiveUpdates(latestArchiveEnrichment);
          }
          xtreamArchiveEnrichmentsRef.current.delete(loadedPreview.source_identity);
        }
        logger.info(
          `[Playlist] Loaded ${safeFileName}: visible=${preview.channels.length}, total=${cachedPreview.total_channels}, groups=${preview.groups.length}, preview=${canReuseCachedPreview ? "memory-cache" : "fresh"}, elapsed=${((performance.now() - loadStartedAt) / 1000).toFixed(1)}s`,
        );
        return { ok: true, preview };
      } catch (err) {
        if (!isCurrentLoad()) {
          return supersededResult();
        }

        logger.error(
          mode === "reapplySourceFilter"
            ? `[Playlist] Failed to reload source with source filter after ${((performance.now() - loadStartedAt) / 1000).toFixed(1)}s:`
            : `[Playlist] Failed to open source after ${((performance.now() - loadStartedAt) / 1000).toFixed(1)}s:`,
          err,
        );
        const message =
          mode === "reapplySourceFilter"
            ? formatSourceReloadError(err)
            : formatPlaylistOpenError(err);
        getStore().setPlaylistOpenError(message);

        if (mode === "freshOpen") {
          invalidatePendingArchivePlayback();
          await cancelRunningArchiveProbes();
          if (!isCurrentLoad()) {
            return supersededResult();
          }
          // Keep app interaction predictable after a failed fresh open attempt.
          useAppStore.setState((s) => ({
            selectedChannel: null,
            selectedChannelIndices: [],
            selectedRowCount: 0,
            selectedTableSelection: null,
            archiveProbes: {},
            activeArchiveProbes: {},
            runningArchiveProbeCount: 0,
            archiveProbeGeneration: s.archiveProbeGeneration + 1,
            epgLoadSummary: null,
            pendingPlaybackChannel: null,
            showHistory: false,
          }));
          void refreshRecentPlaylists();
        }

        return { ok: false, error: message, superseded: false };
      } finally {
        if (isCurrentLoad()) {
          useAppStore.setState({
            playlistLoading: false,
            playlistLoadProgress: null,
          });
        }
      }
    },
    [
      buildVisiblePreview,
      channelSearch,
      commitLoadedPlaylist,
      invalidatePendingArchivePlayback,
      loadFullSourcePreview,
      refreshRecentPlaylists,
    ],
  );

  const previousHideVodContentRef = useRef(hideVodContent);
  const hideVodToggleGenerationRef = useRef(0);

  useEffect(() => {
    if (!settingsHydrated) {
      previousHideVodContentRef.current = hideVodContent;
      return;
    }

    if (previousHideVodContentRef.current === hideVodContent) {
      return;
    }
    previousHideVodContentRef.current = hideVodContent;

    const committedGeneration = committedSourceGenerationRef.current;
    const toggleGeneration = ++hideVodToggleGenerationRef.current;
    invalidatePendingArchivePlayback();
    void runHideVodUpdate({
      hideVodContent,
      isCurrentHideVod: () => hideVodToggleGenerationRef.current === toggleGeneration,
      isCurrentSourceLoad: () => committedSourceGenerationRef.current === committedGeneration,
      cancelProbes: cancelRunningArchiveProbes,
      syncFromPlaylist,
    });
  }, [hideVodContent, invalidatePendingArchivePlayback, settingsHydrated, syncFromPlaylist]);

  const patchCurrentPlaylistMetadata = useCallback(
    (displayName: string, savedPlaylistId?: string | null) => {
      const state = getStore();
      if (state.playlist) {
        state.setPlaylist(applyDisplayNameToPreview(state.playlist, displayName, savedPlaylistId));
      }
      if (state.cachedSourcePreview) {
        state.setCachedSourcePreview(
          applyDisplayNameToPreview(state.cachedSourcePreview, displayName, savedPlaylistId),
        );
      }
    },
    [],
  );

  const openSavedPlaylistById = useCallback(
    async (id: string): Promise<string | true> => {
      const result = await loadAndCommitSource(
        {
          kind: "saved",
          id,
        },
        "freshOpen",
      );
      if (!result.ok) {
        return result.superseded ? true : result.error;
      }

      const nextSaved = await refreshSavedPlaylists();
      const savedEntry = nextSaved.find((entry) => entry.id === id);
      if (!savedEntry) {
        void refreshRecentPlaylists();
        return true;
      }

      try {
        const recentPayload =
          savedEntry.kind === "file"
            ? {
                kind: "file" as const,
                value: savedEntry.path,
              }
            : savedEntry.kind === "url"
              ? {
                  kind: "url" as const,
                  value: savedEntry.url,
                }
              : savedEntry.kind === "xtream"
                ? {
                    kind: "xtream" as const,
                    value: serializeXtreamRecent({
                      server: savedEntry.preferred_server ?? savedEntry.servers[0] ?? "",
                      username: savedEntry.username,
                      password: savedEntry.password ?? undefined,
                    }),
                  }
                : {
                    kind: "dispatcharr" as const,
                    value: serializeDispatcharrRecent(savedEntry),
                  };

        const entries = await addRecentPlaylist(
          recentPayload.kind,
          recentPayload.value,
          savedEntry.display_name,
          savedEntry.id,
        );
        getStore().setRecentPlaylists(entries);
      } catch (err) {
        logger.warn("[Recent Playlists] Failed to record saved playlist:", errorToString(err));
      }

      return true;
    },
    [loadAndCommitSource, refreshRecentPlaylists, refreshSavedPlaylists],
  );

  const openPlaylistPath = useCallback(
    async (selectedPath: string) => {
      const result = await loadAndCommitSource(
        {
          kind: "path",
          path: selectedPath,
        },
        "freshOpen",
      );
      if (!result.ok) {
        return;
      }

      try {
        const entries = await addRecentPlaylist("file", selectedPath, null, null);
        getStore().setRecentPlaylists(entries);
      } catch (err) {
        logger.warn("[Recent Playlists] Failed to record file playlist:", errorToString(err));
      }
    },
    [loadAndCommitSource],
  );

  const handleOpen = useCallback(async () => {
    const path = await open({
      multiple: false,
      filters: [{ name: t("app.sources.m3uFileFilter"), extensions: ["m3u", "m3u8"] }],
      directory: false,
    });
    if (!path) return;

    const selectedPath = Array.isArray(path) ? path[0] : path;
    if (!selectedPath) return;

    await openPlaylistPath(selectedPath);
  }, [openPlaylistPath]);

  const handleOpenFolder = useCallback(async () => {
    const path = await open({
      multiple: false,
      directory: true,
    });
    if (!path) return;

    const selectedPath = Array.isArray(path) ? path[0] : path;
    if (!selectedPath) return;

    await openPlaylistPath(selectedPath);
  }, [openPlaylistPath]);

  const openPlaylistUrlValue = useCallback(
    async (url: string): Promise<string | true> => {
      const result = await loadAndCommitSource(
        {
          kind: "url",
          url,
        },
        "freshOpen",
      );
      if (!result.ok) {
        return result.superseded ? true : result.error;
      }

      try {
        const entries = await addRecentPlaylist("url", url, null, null);
        getStore().setRecentPlaylists(entries);
      } catch (err) {
        logger.warn("[Recent Playlists] Failed to record URL playlist:", errorToString(err));
      }

      return true;
    },
    [loadAndCommitSource],
  );

  const openPlaylistXtreamValue = useCallback(
    async (source: XtreamOpenRequest, savePassword?: boolean): Promise<string | true> => {
      const result = await loadAndCommitSource(
        {
          kind: "xtream",
          server: source.server,
          username: source.username,
          password: source.password,
        },
        "freshOpen",
      );
      if (!result.ok) {
        return result.superseded ? true : result.error;
      }

      if (
        typeof result.preview.xtream_max_connections === "number" &&
        Number.isFinite(result.preview.xtream_max_connections) &&
        result.preview.xtream_max_connections > 0
      ) {
        const effectiveConcurrency = Math.max(
          1,
          Math.min(20, Math.round(result.preview.xtream_max_connections)),
        );
        const message = t("app.sources.xtreamMaxConnections", {
          max: formatCount(result.preview.xtream_max_connections),
          concurrency: formatCount(effectiveConcurrency),
        });
        getStore().setMenuInfo(
          message,
          "warn",
          getStore().settings.persistent_xtream_connection_notice,
        );
      }

      try {
        const entries = await addRecentPlaylist(
          "xtream",
          serializeXtreamRecent({
            server: source.server,
            username: source.username,
            password: savePassword ? source.password : undefined,
          }),
          null,
          null,
        );
        getStore().setRecentPlaylists(entries);
      } catch (err) {
        logger.warn("[Recent Playlists] Failed to record Xtream playlist:", errorToString(err));
      }

      return true;
    },
    [loadAndCommitSource],
  );

  const openPlaylistDispatcharrValue = useCallback(
    async (source: DispatcharrOpenRequest, rememberSecrets?: boolean): Promise<string | true> => {
      const result = await loadAndCommitSource({ kind: "dispatcharr", ...source }, "freshOpen");
      if (!result.ok) {
        return result.superseded ? true : result.error;
      }

      try {
        const usesApiKey = Boolean(source.api_key?.trim());
        const entries = await addRecentPlaylist(
          "dispatcharr",
          serializeDispatcharrRecent(
            {
              server: source.server,
              username: usesApiKey ? null : source.username,
              password: rememberSecrets && !usesApiKey ? source.password : null,
              api_key: rememberSecrets ? source.api_key : null,
            },
            // Keeps an unremembered key's account distinct in Recents.
            usesApiKey && !rememberSecrets && source.api_key
              ? await apiKeyFingerprint(source.api_key.trim())
              : null,
          ),
          null,
          null,
        );
        getStore().setRecentPlaylists(entries);
      } catch (err) {
        logger.warn("[Recent Playlists] Failed to record Dispatcharr source:", errorToString(err));
      }

      return true;
    },
    [loadAndCommitSource],
  );

  /** Replace a saved playlist (typically a Dispatcharr M3U export) with a
   *  native Dispatcharr source under the same id and name. The old entry is
   *  restored if the new source does not open. */
  const convertSavedPlaylistToDispatcharr = useCallback(
    async (savedId: string, source: DispatcharrOpenRequest): Promise<string | true> => {
      const previous = getStore().savedPlaylists.find((entry) => entry.id === savedId);
      if (!previous) {
        return t("app.sources.savedPlaylistMissing");
      }
      // Confirm the Dispatcharr source works before replacing anything.
      try {
        await openPlaylistDispatcharr(source);
      } catch (err) {
        return formatPlaylistOpenError(err);
      }
      try {
        const result = await upsertSavedPlaylist({
          id: previous.id,
          kind: "dispatcharr",
          display_name: previous.display_name,
          server: source.server,
          username: source.username ?? null,
          password: source.password ?? null,
          api_key: source.api_key ?? null,
        });
        getStore().setSavedPlaylists(result.entries);
      } catch (err) {
        return errorToString(err);
      }
      // The entry is verified now; only a failed (not superseded) open restores.
      const opened = await openSavedPlaylistById(savedId);
      if (opened !== true) {
        try {
          const restored = await upsertSavedPlaylist(savedEntryToDraft(previous));
          getStore().setSavedPlaylists(restored.entries);
        } catch (err) {
          logger.error("[Saved Playlists] Failed to restore after conversion:", err);
        }
      }
      return opened;
    },
    [openSavedPlaylistById],
  );

  const openPlaylistStalkerValue = useCallback(
    async (source: StalkerOpenRequest): Promise<string | true> => {
      const result = await loadAndCommitSource(
        {
          kind: "stalker",
          portal: source.portal,
          mac: source.mac,
        },
        "freshOpen",
      );
      return result.ok || result.superseded ? true : result.error;
    },
    [loadAndCommitSource],
  );

  const handleOpenSaved = useCallback(
    (id: string) => {
      void openSavedPlaylistById(id);
    },
    [openSavedPlaylistById],
  );

  const handleManageSavedPlaylists = useCallback(() => {
    setSavedPlaylistsDialogOpen(true);
  }, []);

  /** Opens the saved-playlist editor pre-filled from an existing entry. */
  const editSavedPlaylist = useCallback((entry: SavedPlaylistEntry) => {
    setSavedPlaylistEditorDraft(savedEntryToDraft(entry));
  }, []);

  const handleSaveCurrentPlaylist = useCallback(() => {
    const state = getStore();
    const currentPlaylist = state.playlist;
    const descriptor = state.currentSourceDescriptor;
    const existing = findSavedPlaylistForCurrentSource(
      state.savedPlaylists,
      descriptor,
      currentPlaylist?.saved_playlist_id,
    );

    if (existing) {
      setSavedPlaylistEditorDraft(savedEntryToDraft(existing));
      return;
    }

    const draft = buildSavedPlaylistDraftFromSource(
      descriptor,
      currentPlaylist?.file_name ?? "",
      null,
    );
    if (!draft) {
      state.setMenuInfo(t("app.sources.openSourceFirst"));
      return;
    }
    setSavedPlaylistEditorDraft(draft);
  }, []);

  const handleSavePlaylistDraft = useCallback(
    async (draft: SavedPlaylistDraft) => {
      const action = draft.id ? "Updating" : "Saving";
      logger.info(`[Saved Playlists] ${action} "${draft.display_name}"`);
      const result = await upsertSavedPlaylist(draft).catch((err: unknown) => {
        logger.error(`[Saved Playlists] Failed to save "${draft.display_name}":`, err);
        throw err;
      });

      getStore().setSavedPlaylists(result.entries);
      setSavedPlaylistEditorDraft(null);
      void refreshRecentPlaylists();
      logger.info(`[Saved Playlists] Saved "${result.entry.display_name}"`);

      const state = getStore();
      const currentPlaylist = state.playlist;
      const currentSaved = currentPlaylist?.saved_playlist_id ?? null;
      const currentMatch = findSavedPlaylistForCurrentSource(
        result.entries,
        state.currentSourceDescriptor,
        currentSaved,
      );
      if (currentMatch && currentMatch.id === result.entry.id) {
        try {
          const reloadResult = await openSavedPlaylistById(result.entry.id);
          if (reloadResult !== true) {
            logger.warn(
              `[Saved Playlists] Saved "${result.entry.display_name}", but failed to reload the current source: ${reloadResult}`,
            );
          }
        } catch (err) {
          logger.warn(
            `[Saved Playlists] Saved "${result.entry.display_name}", but failed to reload the current source:`,
            err,
          );
        }
      }
    },
    [openSavedPlaylistById, refreshRecentPlaylists],
  );

  const handleDeleteSavedPlaylistById = useCallback(
    async (id: string) => {
      const confirmed = window.confirm(t("app.sources.confirmDeleteSaved"));
      if (!confirmed) {
        return;
      }

      try {
        const currentState = getStore();
        const deletedEntry = currentState.savedPlaylists.find((entry) => entry.id === id) ?? null;
        const fallbackDescriptor = deletedEntry ? savedEntryToSourceDescriptor(deletedEntry) : null;
        const entries = await deleteSavedPlaylist(id);
        getStore().setSavedPlaylists(entries);
        void refreshRecentPlaylists();

        const state = getStore();
        if (state.playlist?.saved_playlist_id === id) {
          state.setCurrentSourceDescriptor(fallbackDescriptor);
          patchCurrentPlaylistMetadata(state.playlist.file_name, null);
        }
        logger.info(`[Saved Playlists] Deleted "${deletedEntry?.display_name ?? id}"`);
      } catch (err) {
        getStore().setMenuInfo(errorToString(err), "error");
      }
    },
    [patchCurrentPlaylistMetadata, refreshRecentPlaylists],
  );

  const handlePreferSavedXtreamServer = useCallback(
    async (entry: SavedPlaylistEntry, server: string) => {
      if (entry.kind !== "xtream") {
        return;
      }
      try {
        const result = await upsertSavedPlaylist({
          id: entry.id,
          kind: "xtream",
          display_name: entry.display_name,
          servers: [...entry.servers],
          preferred_server: server,
          username: entry.username,
          password: entry.password,
        });
        getStore().setSavedPlaylists(result.entries);
        setSavedXtreamTestEntry(null);

        const state = getStore();
        if (state.playlist?.saved_playlist_id === entry.id) {
          await openSavedPlaylistById(entry.id);
        }
        logger.info(
          `[Saved Playlists] Preferred Xtream server updated for "${entry.display_name}": ${server}`,
        );
      } catch (err) {
        getStore().setMenuInfo(errorToString(err), "error");
      }
    },
    [openSavedPlaylistById],
  );

  const ensureSourceFilterApplied = useCallback(async () => {
    const state = getStore();
    if (
      !hasDirtySourceFilter(
        state.channelSearch,
        state.lastAppliedSourceFilter,
        state.currentSourceDescriptor,
      )
    ) {
      return { ok: true, reapplied: false };
    }

    if (!state.currentSourceDescriptor) {
      return { ok: true, reapplied: false };
    }

    const result = await loadAndCommitSource(state.currentSourceDescriptor, "reapplySourceFilter");
    return { ok: result.ok, reapplied: result.ok };
  }, [loadAndCommitSource]);

  /** Load the current source again from its origin, for new stream URLs. */
  const reloadCurrentSource = useCallback(() => {
    const descriptor = getStore().currentSourceDescriptor;
    if (descriptor) void loadAndCommitSource(descriptor, "freshOpen");
  }, [loadAndCommitSource]);

  const handleApplySourceFilter = useCallback(() => {
    const state = getStore();
    if (!state.currentSourceDescriptor) {
      return;
    }
    if (
      !hasDirtySourceFilter(
        state.channelSearch,
        state.lastAppliedSourceFilter,
        state.currentSourceDescriptor,
      )
    ) {
      return;
    }
    void loadAndCommitSource(state.currentSourceDescriptor, "reapplySourceFilter");
  }, [loadAndCommitSource]);

  const handleOpenRecent = useCallback(
    (entry: RecentPlaylistEntry) => {
      if (entry.saved_playlist_id) {
        void openSavedPlaylistById(entry.saved_playlist_id);
        return;
      }
      if (entry.kind === "url") {
        void openPlaylistUrlValue(entry.value);
        return;
      }
      if (entry.kind === "xtream") {
        const source = parseXtreamRecent(entry.value);
        if (!source) {
          getStore().setMenuInfo(t("app.sources.invalidXtreamRecent"), "warn");
          void refreshRecentPlaylists();
          return;
        }
        if (source.password) {
          void openPlaylistXtreamValue(
            { server: source.server, username: source.username, password: source.password },
            true,
          );
          return;
        }
        getStore().setOpenSourceDialogState({
          mode: "xtream",
          initialUrl: "",
          initialXtream: source,
          initialStalker: null,
          initialDispatcharr: null,
        });
        return;
      }
      if (entry.kind === "dispatcharr") {
        const source = parseDispatcharrRecent(entry.value);
        if (!source) {
          getStore().setMenuInfo(t("app.sources.invalidDispatcharrRecent"), "warn");
          void refreshRecentPlaylists();
          return;
        }
        if (source.api_key || (source.username && source.password)) {
          void openPlaylistDispatcharrValue(source, true);
          return;
        }
        getStore().setOpenSourceDialogState({
          mode: "dispatcharr",
          initialUrl: "",
          initialXtream: null,
          initialStalker: null,
          initialDispatcharr: source,
        });
        return;
      }
      void openPlaylistPath(entry.value);
    },
    [
      openPlaylistDispatcharrValue,
      openPlaylistPath,
      openPlaylistUrlValue,
      openPlaylistXtreamValue,
      openSavedPlaylistById,
      refreshRecentPlaylists,
    ],
  );

  return {
    refreshRecentPlaylists,
    refreshSavedPlaylists,
    handleClearRecentPlaylists,
    handleOpen,
    handleOpenFolder,
    openPlaylistPath,
    openPlaylistUrlValue,
    openPlaylistXtreamValue,
    openPlaylistStalkerValue,
    openPlaylistDispatcharrValue,
    convertSavedPlaylistToDispatcharr,
    openSavedPlaylistById,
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
  };
}
