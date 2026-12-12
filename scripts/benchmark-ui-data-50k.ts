/**
 * Unified 50k-channel frontend data pipeline benchmark (100% synthetic data).
 *
 * Covers scan result batching, filtering/sorting/status counting, duplicate
 * detection, Dispatcharr data engine (20k & 51k), playlist load & source
 * filtering, catch-up scoring, archive formatting/probes, EXTINF parsing, and
 * log buffer appends.
 *
 * Run: bun run scripts/benchmark-ui-data-50k.ts [--json]
 */
import "../tests/setup";
import { Virtualizer } from "@tanstack/react-virtual";
import { LogLevel } from "@tauri-apps/plugin-log";
import {
  applyResultUpdates,
  buildResultCollections,
  getResultChunks,
  getResultCount,
} from "../src/hooks/useScan.helpers";
import { applyXtreamArchiveUpdates, buildArchiveUrl } from "../src/lib/archive";
import type { ArchiveProbeEntry } from "../src/lib/archiveProbe";
import { computeCatchupScore } from "../src/lib/catchupScore";
import { toPendingChannelResult } from "../src/lib/channelResults";
import {
  dispatcharrServerOfProxyPlaylist,
  getDispatcharrView,
  parseDispatcharrIds,
} from "../src/lib/dispatcharr";
import { findDuplicateChannelIndices } from "../src/lib/duplicates";
import { getEpgLoadRequest } from "../src/lib/epgLoader";
import { getExtinfAttribute } from "../src/lib/extinf";
import {
  countStatusOptions,
  filterResults,
  resolveDefaultTableRows,
  sortResults,
  sortResultsWithStaticCache,
} from "../src/lib/filters";
import { appendLogHistoryEntry } from "../src/lib/logBridge";
import { type AppLogEntry, MAX_LOG_ENTRIES, mergeLogEntries } from "../src/lib/logEntries";
import {
  applyContentVisibilityToPreview,
  applySourceFilterToPreview,
  buildVisiblePlaylistPreview,
} from "../src/lib/sourceFilter";
import type {
  Channel,
  ChannelResult,
  ChannelStatus,
  PlaylistPreview,
  XtreamArchiveChannelUpdate,
} from "../src/lib/types";
import { useAppStore } from "../src/store";

interface BenchMetric {
  name: string;
  medianMs: number;
  p95Ms: number;
  samples: number;
}

const STATUSES: ChannelStatus[] = [
  "alive",
  "alive",
  "alive",
  "dead",
  "geoblocked",
  "placeholder",
  "drm",
  "pending",
];
const RESOLUTIONS = ["4K", "1080p", "720p", "SD", "Unknown", null] as const;
const CODECS = ["H264", "HEVC", "av01.0.04M.08", "MPEG2", "VP9", "Unknown", null] as const;
const HDR_FORMATS = ["HDR10", "HLG", "Dolby Vision", null, null, null] as const;
const ERRORS = ["HTTP 502", "Timeout", "Connection refused", null, null, null] as const;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)));
  return sorted[idx];
}

function measure(
  name: string,
  fn: () => void,
  options: { warmup?: number; iterations?: number } = {},
): BenchMetric {
  const warmup = options.warmup ?? 2;
  const iterations = options.iterations ?? 9;
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return {
    name,
    medianMs: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    samples: iterations,
  };
}

function buildSyntheticChannels(count: number): Channel[] {
  const channels: Channel[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const group = `Group ${i % 60}`;
    const name = i % 11 === 0 ? `Synthetic News ${i}` : `Synthetic Channel ${i}`;
    const contentType = i % 10 === 0 ? "movie" : i % 15 === 0 ? "series" : "live";
    channels[i] = {
      index: i,
      playlist: `playlist-${i % 3}.m3u8`,
      name,
      group,
      language: null,
      tvg_id: i % 2 === 0 ? `tvg-${i}` : null,
      tvg_name: null,
      tvg_logo: null,
      tvg_chno: null,
      catchup: i % 4 === 0 ? "xc" : null,
      catchup_days: i % 4 === 0 ? 7 : null,
      catchup_source: null,
      url: `http://stream.example.invalid:8080/live/user${i % 7}/pass/${i}.ts`,
      content_type: contentType,
      extinf_line: `#EXTINF:-1 tvg-id="tvg-${i}" group-title="${group}",${name}`,
      metadata_lines: [],
    };
  }
  return channels;
}

function buildSyntheticResults(count: number): ChannelResult[] {
  const channels = buildSyntheticChannels(count);
  return channels.map((channel, index) => {
    const status = STATUSES[(index * 13) % STATUSES.length];
    return {
      ...toPendingChannelResult(channel),
      status,
      resolution: status === "alive" ? RESOLUTIONS[(index * 17) % RESOLUTIONS.length] : null,
      codec: status === "alive" ? CODECS[(index * 11) % CODECS.length] : null,
      hdr_format: status === "alive" ? HDR_FORMATS[(index * 7) % HDR_FORMATS.length] : null,
      video_bitrate: status === "alive" ? `${1000 + ((index * 7919) % 18_000)} kbps` : null,
      audio_bitrate: status === "alive" ? `${64 + ((index * 97) % 320)} kbps` : null,
      audio_codec: status === "alive" ? "aac" : null,
      audio_channel_layout: status === "alive" ? "stereo" : null,
      fps: status === "alive" ? 50 : null,
      latency_ms: status === "alive" ? 80 + ((index * 53) % 1500) : null,
      low_framerate: index % 23 === 0,
      frozen_video: index % 31 === 0,
      low_bitrate: index % 29 === 0,
      audio_only: index % 41 === 0,
      label_mismatches: index % 19 === 0 ? ["Expected 1080p, got 720p"] : [],
      error_reason: status === "dead" ? ERRORS[(index * 19) % ERRORS.length] : null,
    };
  });
}

function buildDispatcharrResults(streamCount: number, streamsPerChannel = 2): ChannelResult[] {
  const rows: ChannelResult[] = new Array(streamCount);
  for (let i = 0; i < streamCount; i += 1) {
    const channelId = Math.floor(i / streamsPerChannel) + 1;
    const streamOrder = i % streamsPerChannel;
    const streamId = 100_000 + i;
    const accountId = (i % 12) + 1;
    const status: ChannelStatus = i % 7 === 0 ? "dead" : "alive";
    const group = `Group ${channelId % 50}`;
    const name = `Synthetic Channel ${channelId}`;
    const extinf = `#EXTINF:-1 group-title="${group}" x-dispatcharr-channel-id="${channelId}" x-dispatcharr-stream-id="${streamId}" x-dispatcharr-stream-order="${streamOrder}" x-dispatcharr-stream-count="${streamsPerChannel}" x-dispatcharr-account="Provider ${accountId}" x-dispatcharr-account-id="${accountId}" x-dispatcharr-stream-name="Feed ${streamId}" x-dispatcharr-server="http://dvr.example.invalid:9191",${name}`;
    rows[i] = {
      ...toPendingChannelResult({
        index: i,
        playlist: "dispatcharr.m3u8",
        name,
        group,
        language: null,
        tvg_id: `tvg-${channelId}`,
        tvg_name: null,
        tvg_logo: null,
        tvg_chno: null,
        catchup: i % 5 === 0 ? "xc" : null,
        catchup_days: i % 5 === 0 ? 7 : null,
        catchup_source: null,
        url: `http://dvr.example.invalid:9191/proxy/ts/stream/${streamId}`,
        content_type: "live",
        extinf_line: extinf,
        metadata_lines: [],
      }),
      status,
      error_reason: status === "dead" ? "HTTP 502" : null,
    };
  }
  return rows;
}

function main(): void {
  const asJson = process.argv.includes("--json");
  const metrics: BenchMetric[] = [];

  const channels50k = buildSyntheticChannels(50_000);
  const results50k = buildSyntheticResults(50_000);
  const pending50k = channels50k.map(toPendingChannelResult);
  const preview50k: PlaylistPreview = {
    file_path: "/tmp/synthetic-50k.m3u8",
    file_name: "synthetic-50k.m3u8",
    source_identity: "path:/tmp/synthetic-50k.m3u8",
    saved_playlist_id: null,
    server_location: null,
    single_provider: true,
    xtream_max_connections: null,
    xtream_account_info: null,
    dispatcharr_connection: null,
    dispatcharr_limited_accounts: false,
    total_channels: channels50k.length,
    live_count: channels50k.filter((c) => c.content_type === "live").length,
    movie_count: channels50k.filter((c) => c.content_type === "movie").length,
    series_count: channels50k.filter((c) => c.content_type === "series").length,
    groups: Array.from(new Set(channels50k.map((c) => c.group))).sort(),
    epg_sources: [],
    epg_sources_by_playlist: {},
    channels: channels50k,
  };

  // 1. Scan result batching (pre-populated 50k: helper + real Zustand store publish)
  metrics.push(
    measure(
      "scan.batching.prepopulated50k.batch16_full",
      () => {
        let collections = buildResultCollections(pending50k);
        for (let offset = 0; offset < results50k.length; offset += 16) {
          collections = applyResultUpdates(collections, results50k.slice(offset, offset + 16));
        }
        if (getResultCount(collections) !== 50_000) throw new Error("size mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "scan.batching.prepopulated50k.batch1_2k",
      () => {
        let collections = buildResultCollections(pending50k);
        for (let i = 0; i < 2_000; i += 1) {
          collections = applyResultUpdates(collections, [results50k[i]]);
        }
        if (getResultCount(collections) !== 50_000) throw new Error("size mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "scan.storePublish.prepopulated50k.batch16",
      () => {
        let collections = buildResultCollections(pending50k);
        const flush = () => {
          useAppStore.getState().applyScanFlush(
            {
              resultChunks: getResultChunks(collections),
              resultCount: getResultCount(collections),
              resultsVersion: collections.version,
              resultPositions: collections.positions,
              uiMetrics: collections.metrics,
              statusCounts: collections.statusCounts,
            },
            null,
          );
        };
        flush();
        for (let offset = 0; offset < results50k.length; offset += 16) {
          collections = applyResultUpdates(collections, results50k.slice(offset, offset + 16));
          flush();
        }
        if (useAppStore.getState().resultCount !== 50_000) throw new Error("size mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "scan.storePublish.prepopulated50k.batch1_2k",
      () => {
        let collections = buildResultCollections(pending50k);
        const flush = () => {
          useAppStore.getState().applyScanFlush(
            {
              resultChunks: getResultChunks(collections),
              resultCount: getResultCount(collections),
              resultsVersion: collections.version,
              resultPositions: collections.positions,
              uiMetrics: collections.metrics,
              statusCounts: collections.statusCounts,
            },
            null,
          );
        };
        flush();
        for (let i = 0; i < 2_000; i += 1) {
          collections = applyResultUpdates(collections, [results50k[i]]);
          flush();
        }
        if (useAppStore.getState().resultCount !== 50_000) throw new Error("size mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "scan.defaultTable.prepopulated50k.batch1_2k",
      () => {
        let collections = buildResultCollections(pending50k);
        // ChannelTable keeps the key callback stable while chunk positions are unchanged.
        const order = collections.positions;
        const publish = () => {
          useAppStore.getState().applyScanFlush(
            {
              resultChunks: getResultChunks(collections),
              resultCount: getResultCount(collections),
              resultsVersion: collections.version,
              resultPositions: collections.positions,
              uiMetrics: collections.metrics,
              statusCounts: collections.statusCounts,
            },
            null,
          );
          const state = useAppStore.getState();
          const view = resolveDefaultTableRows(
            state.resultChunks,
            state.resultCount,
            "",
            "all",
            "all",
            "index",
            "asc",
          );
          if (state.resultPositions !== order || !view.isChunkBacked) {
            throw new Error("default table order invalidated by status update");
          }
          return view;
        };
        let view = publish();
        const virtualizer = new Virtualizer({
          count: view.length,
          getScrollElement: () => null,
          getItemKey: (index) => view.at(index)?.index ?? index,
          estimateSize: () => 34,
          initialRect: { width: 1200, height: 1020 },
          overscan: 20,
          observeElementRect: () => {},
          observeElementOffset: () => {},
          scrollToFn: () => {},
        });
        virtualizer.getVirtualItems();
        let checksum = 0;
        for (let i = 0; i < 2_000; i += 1) {
          collections = applyResultUpdates(collections, [results50k[i]]);
          view = publish();
          virtualizer.setOptions({ ...virtualizer.options, count: view.length });
          for (const row of virtualizer.getVirtualItems()) {
            checksum += view.at(row.index)?.index ?? 0;
          }
        }
        if (checksum <= 0) throw new Error("unexpected checksum");
      },
      { warmup: 1, iterations: 5 },
    ),
  );

  // 2. Filtering, Sorting & Status Counting (50k)
  metrics.push(
    measure("filter.50k.group_status_cold_search", () => {
      const out = filterResults(results50k, "news", "Group 4", "alive", undefined, new WeakMap());
      if (out.length === 0) throw new Error("unexpected empty filter");
    }),
  );
  metrics.push(
    measure("filter.50k.countStatusOptions_unfiltered", () => {
      const counts = countStatusOptions(results50k, "", "all");
      if (counts.all !== 50_000) throw new Error("unexpected count");
    }),
  );
  const builtCollections50k = buildResultCollections(results50k);
  const precomputedContext = {
    statusCounts: builtCollections50k.statusCounts!,
    positions: builtCollections50k.positions,
  };
  metrics.push(
    measure("filter.50k.countStatusOptions_incremental", () => {
      const counts = countStatusOptions(
        results50k,
        "",
        "all",
        undefined,
        undefined,
        false,
        undefined,
        precomputedContext,
      );
      if (counts.all !== 50_000) throw new Error("unexpected count");
    }),
  );
  for (const field of [
    "bitrate",
    "audio",
    "resolution",
    "codec",
    "status",
    "error",
    "hdr",
    "name",
  ] as const) {
    metrics.push(
      measure(`sort.50k.${field}`, () => {
        const sorted = sortResults(results50k, field, "asc");
        if (sorted.length !== 50_000) throw new Error("sort length mismatch");
      }),
    );
  }
  // Static sort permutation cache hit (per-flush re-projection on 50k).
  sortResultsWithStaticCache(results50k, "name", "asc", preview50k);
  const flushedResults50k = results50k.slice();
  flushedResults50k[0] = { ...flushedResults50k[0], status: "alive", latency_ms: 42 };
  metrics.push(
    measure("sort.50k.name_staticCacheHit", () => {
      const sorted = sortResultsWithStaticCache(flushedResults50k, "name", "asc", preview50k);
      if (sorted.length !== 50_000) throw new Error("sort length mismatch");
    }),
  );

  // 3. Duplicate Detection (50k)
  const cleanDupInput = Array.from({ length: 50_000 }, (_, i) => ({
    index: i,
    url: `http://stream.example.invalid:8080/live/user/pass/${i % 45_000}.ts`,
  }));
  const mixedDupInput = Array.from({ length: 50_000 }, (_, i) => ({
    index: i,
    url:
      i % 2 === 0
        ? `HTTP://Stream.Example.Invalid:80/live/path%7E${i % 45_000}/?b=2&a=1#frag`
        : `http://stream.example.invalid/live/path~${i % 45_000}?a=1&b=2`,
  }));
  metrics.push(
    measure(
      "duplicates.50k.clean",
      () => {
        const dups = findDuplicateChannelIndices(cleanDupInput);
        if (dups.size === 0) throw new Error("expected duplicates");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "duplicates.50k.mixed",
      () => {
        const dups = findDuplicateChannelIndices(mixedDupInput);
        if (dups.size === 0) throw new Error("expected duplicates");
      },
      { warmup: 1, iterations: 5 },
    ),
  );

  // 4. Dispatcharr Data Engine (20k & 51k)
  const dispatcharr20k = buildDispatcharrResults(20_000);
  const dispatcharr51k = buildDispatcharrResults(51_000);
  const extinf20k = dispatcharr20k.map((r) => r.extinf_line);
  metrics.push(
    measure(
      "dispatcharr.parseIds.20k_cold",
      () => {
        let parsed = 0;
        for (const line of extinf20k) {
          if (parseDispatcharrIds(line)) parsed += 1;
        }
        if (parsed !== 20_000) throw new Error("parse count mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "dispatcharr.getView.20k_10flushes",
      () => {
        let current = dispatcharr20k.slice();
        getDispatcharrView(current, {});
        for (let f = 0; f < 10; f += 1) {
          current = current.slice();
          for (let j = 0; j < 16; j += 1) {
            const idx = f * 16 + j;
            current[idx] = { ...current[idx], status: "alive", latency_ms: 100 + j };
          }
          const view = getDispatcharrView(current, {});
          if (view?.channels.length !== 10_000) throw new Error("view mismatch");
        }
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "dispatcharr.getView.51k_5flushes",
      () => {
        let current = dispatcharr51k.slice();
        getDispatcharrView(current, {});
        for (let f = 0; f < 5; f += 1) {
          current = current.slice();
          for (let j = 0; j < 16; j += 1) {
            const idx = f * 16 + j;
            current[idx] = { ...current[idx], status: "alive", latency_ms: 100 + j };
          }
          const view = getDispatcharrView(current, {});
          if (view?.channels.length !== 25_500) throw new Error("view mismatch");
        }
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  const dispatcharr20kCollections = buildResultCollections(dispatcharr20k);
  const dispatcharr51kCollections = buildResultCollections(dispatcharr51k);
  metrics.push(
    measure(
      "dispatcharr.getView.chunks_20k_10flushes",
      () => {
        let current = dispatcharr20kCollections;
        getDispatcharrView(getResultChunks(current), {});
        for (let f = 0; f < 10; f += 1) {
          const batch: ChannelResult[] = [];
          for (let j = 0; j < 16; j += 1) {
            const idx = f * 16 + j;
            batch.push({ ...dispatcharr20k[idx], status: "alive", latency_ms: 100 + j });
          }
          current = applyResultUpdates(current, batch);
          const view = getDispatcharrView(getResultChunks(current), {});
          if (view?.channels.length !== 10_000) throw new Error("view mismatch");
        }
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "dispatcharr.getView.chunks_51k_5flushes",
      () => {
        let current = dispatcharr51kCollections;
        getDispatcharrView(getResultChunks(current), {});
        for (let f = 0; f < 5; f += 1) {
          const batch: ChannelResult[] = [];
          for (let j = 0; j < 16; j += 1) {
            const idx = f * 16 + j;
            batch.push({ ...dispatcharr51k[idx], status: "alive", latency_ms: 100 + j });
          }
          current = applyResultUpdates(current, batch);
          const view = getDispatcharrView(getResultChunks(current), {});
          if (view?.channels.length !== 25_500) throw new Error("view mismatch");
        }
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  const proxyPreview50k: PlaylistPreview = {
    ...preview50k,
    channels: channels50k.map((c, i) => ({
      ...c,
      url: `http://dvr.example.invalid:9191/proxy/ts/stream/${i}`,
    })),
  };
  metrics.push(
    measure(
      "dispatcharr.proxyServerDetect.50k",
      () => {
        const server = dispatcharrServerOfProxyPlaylist(proxyPreview50k);
        if (server !== "http://dvr.example.invalid:9191") throw new Error("server mismatch");
      },
      { warmup: 1, iterations: 7 },
    ),
  );

  // 5. Playlist Load, Source Filter & Catchup Score (50k)
  metrics.push(
    measure(
      "load.toPendingChannelResult.50k",
      () => {
        const out = channels50k.map(toPendingChannelResult);
        if (out.length !== 50_000) throw new Error("length mismatch");
      },
      { warmup: 1, iterations: 7 },
    ),
  );
  metrics.push(
    measure(
      "load.sourceFilterAndHideVod.50k",
      () => {
        const out = applyContentVisibilityToPreview(
          applySourceFilterToPreview(preview50k, "channel"),
          true,
        );
        if (out.channels.length === 0) throw new Error("empty filtered preview");
      },
      { warmup: 1, iterations: 7 },
    ),
  );
  metrics.push(
    measure(
      "load.buildVisiblePreviewFused.50k",
      () => {
        const out = buildVisiblePlaylistPreview(preview50k, "channel", true);
        if (out.channels.length === 0) throw new Error("empty filtered preview");
      },
      { warmup: 1, iterations: 7 },
    ),
  );
  useAppStore.setState({
    playlist: preview50k,
    resultChunks: getResultChunks(builtCollections50k),
    resultCount: getResultCount(builtCollections50k),
    resultPositions: builtCollections50k.positions,
    dispatcharrAddedRows: [],
  });
  getEpgLoadRequest(); // warm initial playlist request
  metrics.push(
    measure("epg.getLoadRequest.50k_10flushes", () => {
      let current = builtCollections50k;
      for (let f = 0; f < 10; f += 1) {
        current = applyResultUpdates(current, [{ ...results50k[f], status: "alive" }]);
        useAppStore.setState({
          resultChunks: getResultChunks(current),
          resultCount: getResultCount(current),
        });
        const req = getEpgLoadRequest();
        if (req.tvgIds.length === 0) throw new Error("missing tvgIds");
      }
    }),
  );
  useAppStore.setState({
    playlist: null,
    resultChunks: [],
    resultCount: 0,
    resultPositions: new Map(),
    dispatcharrAddedRows: [],
  });
  metrics.push(
    measure("catchupScore.50k", () => {
      const score = computeCatchupScore(results50k, {});
      if (score == null) throw new Error("missing score");
    }),
  );

  // 6. Archive, EXTINF & Logs
  const xcChannel = {
    url: "http://panel.example.invalid:8080/live/user/pass/12345.ts",
    catchup: "xc",
    catchup_days: 7,
    catchup_source: null,
  };
  metrics.push(
    measure(
      "archive.buildXtreamUrl.5k_tz",
      () => {
        for (let i = 0; i < 5_000; i += 1) {
          buildArchiveUrl(xcChannel, {
            startEpochS: 1_750_000_000 + i * 60,
            durationS: 3600,
            nowEpochS: 1_750_400_000,
            timezone: "Europe/Oslo",
          });
        }
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  const archiveUpdates100: XtreamArchiveChannelUpdate[] = Array.from({ length: 100 }, (_, i) => ({
    index: i * 400,
    catchup: "xc",
    catchup_days: 14,
    extinf_line: `#EXTINF:-1 catchup="xc" catchup-days="14",Channel ${i * 400}`,
  }));
  metrics.push(
    measure("archive.applyXtreamUpdates.50k_100updates", () => {
      const out = applyXtreamArchiveUpdates(results50k, archiveUpdates100);
      if (out === results50k) throw new Error("expected update");
    }),
  );
  metrics.push(
    measure("archive.applyXtreamUpdatesWithPos.50k_100", () => {
      const out = applyXtreamArchiveUpdates(
        results50k,
        archiveUpdates100,
        builtCollections50k.positions,
      );
      if (out === results50k) throw new Error("expected update");
    }),
  );
  metrics.push(
    measure(
      "archive.storeProbes.2k_updates",
      () => {
        useAppStore.getState().clearArchiveProbes();
        const gen = useAppStore.getState().archiveProbeGeneration;
        const entry: ArchiveProbeEntry = { running: false, outcomes: [], checkedAt: 1 };
        for (let i = 0; i < 2_000; i += 1) {
          useAppStore.getState().setArchiveProbe(gen, i, entry);
        }
        useAppStore.getState().clearArchiveProbes();
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "archive.storeProbesBatch.2k_batch32",
      () => {
        useAppStore.getState().clearArchiveProbes();
        const gen = useAppStore.getState().archiveProbeGeneration;
        const entry: ArchiveProbeEntry = { running: false, outcomes: [], checkedAt: 1 };
        for (let offset = 0; offset < 2_000; offset += 32) {
          const batch: Array<readonly [number, ArchiveProbeEntry]> = [];
          for (let j = 0; j < 32 && offset + j < 2_000; j += 1) {
            batch.push([offset + j, entry]);
          }
          useAppStore.getState().setArchiveProbesBatch(gen, batch);
        }
        useAppStore.getState().clearArchiveProbes();
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "archive.storeProbesActiveAndBatch.10k",
      () => {
        useAppStore.getState().clearArchiveProbes();
        const gen = useAppStore.getState().archiveProbeGeneration;
        const runningEntry: ArchiveProbeEntry = { running: true, outcomes: [], checkedAt: null };
        const doneEntry: ArchiveProbeEntry = { running: false, outcomes: [], checkedAt: 1 };
        const batch: Array<readonly [number, ArchiveProbeEntry]> = [];
        for (let i = 0; i < 10_000; i += 1) {
          useAppStore.getState().setActiveArchiveProbe(gen, i, runningEntry);
          batch.push([i, doneEntry]);
          if (batch.length >= 32 || i === 9_999) {
            useAppStore.getState().setArchiveProbesBatch(gen, batch.splice(0, batch.length));
          } else {
            useAppStore.getState().setActiveArchiveProbe(gen, i, doneEntry);
          }
        }
        useAppStore.getState().clearArchiveProbes();
      },
      { warmup: 1, iterations: 3 },
    ),
  );
  metrics.push(
    measure(
      "extinf.getAttribute.50k",
      () => {
        let found = 0;
        for (let i = 0; i < channels50k.length; i += 1) {
          if (getExtinfAttribute(channels50k[i].extinf_line, "group-title")) found += 1;
        }
        if (found !== 50_000) throw new Error("attribute count mismatch");
      },
      { warmup: 1, iterations: 7 },
    ),
  );
  const baseLogs: AppLogEntry[] = Array.from({ length: MAX_LOG_ENTRIES }, (_, i) => ({
    id: i,
    timestampMs: 1_700_000_000_000 + i,
    level: LogLevel.Info,
    message: `Synthetic log entry ${i}`,
  }));
  metrics.push(
    measure(
      "logs.mergeLogEntries.cap10k_1k_single_appends",
      () => {
        let current = baseLogs;
        for (let i = 0; i < 1_000; i += 1) {
          current = mergeLogEntries(current, [
            {
              id: MAX_LOG_ENTRIES + i,
              timestampMs: 1_700_000_010_000 + i,
              level: LogLevel.Info,
              message: `New entry ${i}`,
            },
          ]);
        }
        if (current.length !== MAX_LOG_ENTRIES) throw new Error("log cap mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );
  metrics.push(
    measure(
      "logs.logBridgeHistory.cap10k_10k_appends",
      () => {
        let buffer = baseLogs.slice();
        for (let i = 0; i < 10_000; i += 1) {
          buffer = appendLogHistoryEntry(buffer, {
            id: MAX_LOG_ENTRIES + i,
            timestampMs: 1_700_000_010_000 + i,
            level: LogLevel.Info,
            message: `Bridge entry ${i}`,
          });
        }
        if (buffer.length < MAX_LOG_ENTRIES) throw new Error("bridge cap mismatch");
      },
      { warmup: 1, iterations: 5 },
    ),
  );

  if (asJson) {
    console.log(JSON.stringify({ metrics }, null, 2));
    return;
  }

  console.log("UI Data 50k Benchmark (100% synthetic)\n");
  for (const m of metrics) {
    console.log(
      `  ${m.name.padEnd(46, " ")} median=${m.medianMs.toFixed(2).padStart(8, " ")}ms  p95=${m.p95Ms.toFixed(2).padStart(8, " ")}ms`,
    );
  }
}

main();
