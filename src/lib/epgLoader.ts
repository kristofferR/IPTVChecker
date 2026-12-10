import { useAppStore } from "../store";
import { cachedDispatcharrIdsForResult } from "./dispatcharr";
import { logger } from "./logger";
import { getEpgProgrammes, loadEpg } from "./tauri";
import type { ChannelResult, EpgLoadSummary, EpgProgramme } from "./types";

// Shared by the sidebar Archive card and the Guide view so one XMLTV download
// backs both surfaces; provider guides run to hundreds of megabytes.
let epgLoad: {
  key: string;
  promise: Promise<void>;
  summary: EpgLoadSummary | null;
  loadedAt: number | null;
} | null = null;
const EPG_LOAD_TTL_MS = 6 * 60 * 60 * 1_000;

// Every guide row asks for the load key on mount; deriving it means walking
// tens of thousands of channels, so it is cached on playlist + Dispatcharr
// added rows (which own `tvg_id` and `content_type`), avoiding invalidation
// on every scan flush.
let requestCache: {
  playlist: unknown;
  addedRows: unknown;
  fallbackChunks: unknown;
  value: { key: string; sources: string[]; tvgIds: string[] };
} | null = null;

export function getEpgLoadRequest() {
  const state = useAppStore.getState();
  const fallbackChunks = state.playlist == null ? state.resultChunks : null;
  if (
    requestCache &&
    requestCache.playlist === state.playlist &&
    requestCache.addedRows === state.dispatcharrAddedRows &&
    requestCache.fallbackChunks === fallbackChunks
  ) {
    return requestCache.value;
  }

  const sources = state.playlist?.epg_sources ?? [];
  const tvgIdSet = new Set<string>();

  if (state.playlist) {
    const channels = state.playlist.channels;
    for (let i = 0; i < channels.length; i += 1) {
      const channel = channels[i];
      if (channel.content_type === "live" && channel.tvg_id) {
        tvgIdSet.add(channel.tvg_id);
      }
    }

    // Reapplying a source filter leaves hidden linked Dispatcharr rows in
    // `dispatcharrAddedRows` so clearing the filter can restore them; only
    // include rows whose channel is actually present in the visible playlist.
    const addedRows = state.dispatcharrAddedRows;
    if (addedRows.length > 0) {
      let visibleDispatcharrChannels: Set<number> | null = null;
      for (let i = 0; i < addedRows.length; i += 1) {
        const row = addedRows[i];
        if (row.content_type !== "live" || !row.tvg_id || tvgIdSet.has(row.tvg_id)) {
          continue;
        }
        const ref = cachedDispatcharrIdsForResult(row);
        if (ref) {
          if (visibleDispatcharrChannels === null) {
            visibleDispatcharrChannels = new Set<number>();
            for (let j = 0; j < channels.length; j += 1) {
              const chRef = cachedDispatcharrIdsForResult(channels[j]);
              if (chRef) visibleDispatcharrChannels.add(chRef.channelId);
            }
          }
          if (visibleDispatcharrChannels.has(ref.channelId)) {
            tvgIdSet.add(row.tvg_id);
          }
        } else if (state.resultPositions.has(row.index)) {
          tvgIdSet.add(row.tvg_id);
        }
      }
    }
  } else {
    const chunks = state.resultChunks;
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c];
      for (let i = 0; i < chunk.length; i += 1) {
        const result = chunk[i];
        if (result.content_type === "live" && result.tvg_id) {
          tvgIdSet.add(result.tvg_id);
        }
      }
    }
  }

  const tvgIds = Array.from(tvgIdSet).sort();
  const key = JSON.stringify([
    state.playlist?.source_identity ?? state.playlist?.file_path ?? "",
    sources,
    tvgIds,
  ]);
  const value = { key, sources, tvgIds };
  requestCache = {
    playlist: state.playlist,
    addedRows: state.dispatcharrAddedRows,
    fallbackChunks,
    value,
  };
  return value;
}

export function ensureEpgLoaded(): Promise<void> {
  const { key, sources, tvgIds } = getEpgLoadRequest();
  if (
    epgLoad?.key === key &&
    (epgLoad.loadedAt == null || Date.now() - epgLoad.loadedAt < EPG_LOAD_TTL_MS)
  ) {
    if (epgLoad.summary && useAppStore.getState().epgLoadSummary !== epgLoad.summary) {
      useAppStore.getState().setEpgLoadSummary(epgLoad.summary);
    }
    return epgLoad.promise;
  }
  const promise = loadEpg(sources, tvgIds).then(
    (summary) => {
      if (epgLoad?.key !== key || getEpgLoadRequest().key !== key) {
        return;
      }
      epgLoad.summary = summary;
      epgLoad.loadedAt = Date.now();
      useAppStore.getState().setEpgLoadSummary(summary);
      logger.info(
        "[EPG] Loaded",
        summary.programme_count,
        "programmes for",
        summary.channels_matched,
        "channels",
      );
      if (summary.failed_sources.length > 0) {
        logger.warn("[EPG] Some sources failed to load:", summary.failed_sources.length);
        if (summary.sources_loaded === 0 && epgLoad?.key === key) {
          epgLoad = null;
        }
      }
    },
    (error) => {
      if (epgLoad?.key !== key || getEpgLoadRequest().key !== key) {
        return;
      }
      logger.warn("[EPG] Load failed:", error);
      if (epgLoad?.key === key) {
        epgLoad = null;
      }
      throw error;
    },
  );
  epgLoad = { key, promise, summary: null, loadedAt: null };
  return promise;
}

/** EPG sources for a channel: its own playlist's, falling back to the set. */
export function epgSourcesFor(result: ChannelResult): string[] {
  const playlist = useAppStore.getState().playlist;
  return playlist?.epg_sources_by_playlist[result.playlist] ?? playlist?.epg_sources ?? [];
}

// Guide rows unmount and remount while scrolling; answering repeats from
// memory avoids an IPC round trip per row. Scoped to the current load.
const PROGRAMME_CACHE_LIMIT = 4000;
let programmeCache: { loadKey: string; entries: Map<string, EpgProgramme[]> } | null = null;

/** Programmes for one channel in a window, after the guide has loaded. */
export function fetchGuideProgrammes(
  result: ChannelResult,
  from: number,
  to: number,
): Promise<EpgProgramme[]> {
  if (!result.tvg_id) {
    return Promise.resolve([]);
  }
  const tvgId = result.tvg_id;
  return ensureEpgLoaded()
    .then(async () => {
      const loadKey = getEpgLoadRequest().key;
      if (programmeCache?.loadKey !== loadKey) {
        programmeCache = { loadKey, entries: new Map() };
      }
      const cacheKey = `${result.playlist}\u0000${tvgId}\u0000${from}\u0000${to}`;
      const cached = programmeCache.entries.get(cacheKey);
      if (cached) return cached;
      const programmes = await getEpgProgrammes(epgSourcesFor(result), tvgId, from, to);
      if (programmeCache.entries.size >= PROGRAMME_CACHE_LIMIT) {
        // FIFO eviction avoids wiping all 4,000 cached rows at once.
        const oldestKey = programmeCache.entries.keys().next().value;
        if (oldestKey !== undefined) {
          programmeCache.entries.delete(oldestKey);
        }
      }
      programmeCache.entries.set(cacheKey, programmes);
      return programmes;
    })
    .catch(() => [] as EpgProgramme[]);
}
