/**
 * Frontend UI render, compiler bailout, virtualizer, report, and logo-queue benchmark (50k channels, 100% synthetic).
 *
 * Run: bun run scripts/benchmark-ui-render.ts [--json]
 */
import "../tests/setup";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "@babel/core";
import {
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from "@tanstack/virtual-core";
import {
  buildResultCollections,
  flattenResultChunks,
  getResultChunks,
} from "../src/hooks/useScan.helpers";
import { hasArchive } from "../src/lib/archive";
import { summarizeEpgCoverage } from "../src/lib/epgCoverage";
import { countStatusOptions, filterResultsShared, sharedSearchTextCache } from "../src/lib/filters";
import { summarizeLanguageDistribution } from "../src/lib/languageDistribution";
import { shouldShowLanguageDistribution } from "../src/lib/playlistReportVisibility";
import type { Channel, ChannelResult, ChannelStatus } from "../src/lib/types";

interface BailoutEntry {
  file: string;
  line: number | null;
  reason: string;
  category: string;
}

interface MetricResult {
  name: string;
  medianMs: number;
  p95Ms: number;
  extra?: Record<string, number | string>;
}

const CHANNEL_COUNT = 50_000;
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
const LANGUAGES = ["EN", "NO", "DE", "FR", "ES", "SV", null, null] as const;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)));
  return sorted[idx];
}

function measure(
  name: string,
  fn: () => void,
  options: { warmup?: number; iterations?: number; extra?: Record<string, number | string> } = {},
): MetricResult {
  const warmup = options.warmup ?? 2;
  const iterations = options.iterations ?? 7;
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
    extra: options.extra,
  };
}

function buildSyntheticData(count: number): { channels: Channel[]; results: ChannelResult[] } {
  const channels: Channel[] = new Array(count);
  const results: ChannelResult[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const status = STATUSES[i % STATUSES.length];
    const resolution = RESOLUTIONS[i % RESOLUTIONS.length];
    const width =
      resolution === "4K"
        ? 3840
        : resolution === "1080p"
          ? 1920
          : resolution === "720p"
            ? 1280
            : resolution === "SD"
              ? 720
              : null;
    const height =
      resolution === "4K"
        ? 2160
        : resolution === "1080p"
          ? 1080
          : resolution === "720p"
            ? 720
            : resolution === "SD"
              ? 576
              : null;
    const language = LANGUAGES[i % LANGUAGES.length];
    const tvg_id = i % 2 === 0 ? `tvg-${i % 4000}` : null;
    const group = `Group ${i % 60}`;
    const playlist = "single-playlist.m3u8";
    const catchup = i % 5 === 0 ? "default" : null;
    const catchup_days = i % 5 === 0 ? (i % 7) + 1 : null;
    const url =
      i % 3 === 0
        ? `https://example.invalid/live/${i}.m3u8`
        : `http://example.invalid/live/${i}.ts`;

    channels[i] = {
      index: i,
      playlist,
      name: `Synthetic Channel ${i}`,
      group,
      language,
      tvg_id,
      tvg_name: null,
      tvg_logo: `https://logos.example.invalid/${i}.png`,
      tvg_chno: null,
      url,
      content_type: "live",
      extinf_line: `#EXTINF:-1 tvg-id="${tvg_id ?? ""}" group-title="${group}",Synthetic Channel ${i}`,
      metadata_lines: [],
      catchup,
      catchup_source: null,
      catchup_days,
      stream_id: null,
    };

    results[i] = {
      ...channels[i],
      status,
      codec: CODECS[i % CODECS.length],
      resolution,
      width,
      height,
      fps: status === "alive" ? (i % 4 === 0 ? 50 : 25) : null,
      latency_ms: status === "alive" ? 80 + ((i * 37) % 1200) : null,
      hdr_format: null,
      video_bitrate: null,
      audio_bitrate: null,
      audio_codec: null,
      audio_channel_layout: null,
      audio_only: false,
      screenshot_path: null,
      screenshot_error_reason: null,
      label_mismatches: [],
      low_framerate: false,
      error_message: null,
      channel_id: `ch-${i}`,
      ext_x_program_date_time: null,
      error_reason: null,
      last_error_reason: null,
      stream_url: null,
      retry_count: null,
      frozen_video: false,
      low_bitrate: false,
      sample_clip: null,
    };
  }
  return { channels, results };
}

function auditReactCompilerBailouts(): {
  avoidable: number;
  incompatibleLibrary: number;
  filesWithAvoidableBailouts: number;
  entries: BailoutEntry[];
} {
  const files = [
    "src/App.tsx",
    ...readdirSync("src/components")
      .filter((file) => file.endsWith(".tsx"))
      .sort()
      .map((file) => join("src/components", file)),
  ];

  const entries: BailoutEntry[] = [];
  const filesSeen = new Set<string>();
  let incompatibleLibrary = 0;

  for (const file of files) {
    const code = readFileSync(file, "utf8");
    transformSync(code, {
      filename: file,
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          "babel-plugin-react-compiler",
          {
            logger: {
              logEvent(
                _filename: string,
                event: {
                  kind: string;
                  detail?: {
                    loc?: { start?: { line?: number } };
                    reason?: string;
                    category?: string;
                    options?: {
                      category?: string;
                      reason?: string;
                      details?: Array<{ loc?: { start?: { line?: number } } }>;
                    };
                  };
                  fnLoc?: { start?: { line?: number } };
                },
              ) {
                if (event.kind === "CompileError") {
                  const category =
                    event.detail?.category ?? event.detail?.options?.category ?? "unknown";
                  if (category === "IncompatibleLibrary") {
                    incompatibleLibrary += 1;
                    return;
                  }
                  filesSeen.add(file);
                  entries.push({
                    file,
                    line:
                      event.detail?.loc?.start?.line ??
                      event.detail?.options?.details?.[0]?.loc?.start?.line ??
                      event.fnLoc?.start?.line ??
                      null,
                    reason: event.detail?.reason ?? event.detail?.options?.reason ?? "unknown",
                    category,
                  });
                }
              },
            },
          },
        ],
      ],
    });
  }

  return {
    avoidable: entries.length,
    incompatibleLibrary,
    filesWithAvoidableBailouts: filesSeen.size,
    entries,
  };
}

function baselineMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function baselineReportAggregation(
  resultChunks: readonly (readonly ChannelResult[])[],
  channels: Channel[],
): number {
  // Mirrors the exact pre-optimization multi-pass PlaylistReportPanel computations.
  const results = flattenResultChunks(resultChunks);
  const aliveLatencies = results
    .filter((r) => r.status === "alive")
    .map((r) => r.latency_ms)
    .filter((v): v is number => typeof v === "number");
  const avg =
    aliveLatencies.length > 0
      ? aliveLatencies.reduce((s, v) => s + v, 0) / aliveLatencies.length
      : null;
  const p50 = baselineMedian(aliveLatencies);

  const langSummary = summarizeLanguageDistribution(
    channels.map((c) => ({ language: c.language })),
    5,
  );
  const epgSummary = summarizeEpgCoverage(channels.map((c) => ({ tvg_id: c.tvg_id })));
  const showLang = shouldShowLanguageDistribution(channels.map((c) => ({ language: c.language })));

  const alive = results.filter((r) => r.status === "alive");
  const buckets = { uhd4k: 0, hd1080: 0, hd720: 0, sd: 0 };
  const codecs = new Map<string, number>();
  for (const r of alive) {
    if (typeof r.width === "number" && typeof r.height === "number") {
      if (r.width >= 3840 || r.height >= 2160) buckets.uhd4k += 1;
      else if (r.width >= 1920 || r.height >= 1080) buckets.hd1080 += 1;
      else if (r.width >= 1280 || r.height >= 720) buckets.hd720 += 1;
      else buckets.sd += 1;
    }
    const codec = r.codec?.trim() ?? "";
    codecs.set(codec, (codecs.get(codec) ?? 0) + 1);
  }

  // computeLiveScore
  const alive2 = results.filter((r) => r.status === "alive");
  const latencies2 = alive2
    .map((r) => r.latency_ms)
    .filter((v): v is number => typeof v === "number");
  const scoreP50 = baselineMedian(latencies2);
  const uniqueGroups = new Set(results.map((r) => r.group.trim().toLowerCase()).filter(Boolean))
    .size;
  const epgCovered = results.filter((r) => (r.tvg_id ?? "").trim().length > 0).length;
  const hdCount = alive2.filter((r) => (r.width ?? 0) >= 1280 && (r.height ?? 0) >= 720).length;
  const fpsKnown = alive2.filter((r) => typeof r.fps === "number").length;
  const fpsGood = alive2.filter((r) => (r.fps ?? 0) >= 25).length;

  return (
    (avg ?? 0) +
    (p50 ?? 0) +
    (scoreP50 ?? 0) +
    langSummary.totalDetected +
    epgSummary.channelsWithEpg +
    (showLang ? 1 : 0) +
    buckets.uhd4k +
    uniqueGroups +
    epgCovered +
    hdCount +
    fpsKnown +
    fpsGood
  );
}

async function measureReportAggregation(
  resultChunks: readonly (readonly ChannelResult[])[],
  channels: Channel[],
): Promise<MetricResult> {
  // Use optimized module if present, otherwise measure baseline path directly.
  let sink = 0;
  try {
    const mod = await import("../src/lib/playlistReportMetrics");
    if (typeof mod.computePlaylistReportMetrics === "function") {
      return measure(
        "PlaylistReportPanel 50k aggregation (live)",
        () => {
          const metrics = mod.computePlaylistReportMetrics(resultChunks, channels.length, true);
          const lang = summarizeLanguageDistribution(channels, 5);
          const epg = summarizeEpgCoverage(channels);
          const showLang =
            lang.totalDetected + lang.unknownCount > 0 &&
            lang.totalDetected / (lang.totalDetected + lang.unknownCount) > 0.5;
          sink +=
            (metrics.latencyStats.average ?? 0) +
            (metrics.latencyStats.p50 ?? 0) +
            (metrics.liveScore?.overall ?? 0) +
            metrics.quality.aliveCount +
            lang.totalDetected +
            epg.channelsWithEpg +
            (showLang ? 1 : 0);
        },
        { extra: { mode: "optimized", sink: Math.round(sink) } },
      );
    }
  } catch {
    // Module not created yet — baseline run.
  }

  return measure(
    "PlaylistReportPanel 50k aggregation (live)",
    () => {
      sink += baselineReportAggregation(resultChunks, channels);
    },
    { extra: { mode: "baseline", sink: Math.round(sink) } },
  );
}

async function measureLogoCacheBurst(): Promise<{
  mode: string;
  urlsRequested: number;
  loadsStarted: number;
  maxConcurrentLoads: number;
  notifications: number;
  medianMs: number;
}> {
  const URL_COUNT = 500;
  const urls = Array.from(
    { length: URL_COUNT },
    (_, i) => `https://logos.example.invalid/burst-${i}.png`,
  );

  let loadsStarted = 0;
  let inFlight = 0;
  let maxConcurrentLoads = 0;
  const pendingResolvers: Array<() => void> = [];

  class MockImage {
    decoding = "";
    referrerPolicy = "";
    complete = false;
    naturalWidth = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";
    set src(value: string) {
      this._src = value;
      if (!value) return;
      loadsStarted += 1;
      inFlight += 1;
      if (inFlight > maxConcurrentLoads) maxConcurrentLoads = inFlight;
      pendingResolvers.push(() => {
        this.complete = true;
        this.naturalWidth = 64;
        inFlight = Math.max(0, inFlight - 1);
        this.onload?.();
      });
    }
    get src() {
      return this._src;
    }
    decode(): Promise<void> {
      return Promise.resolve();
    }
  }

  const prevImage = globalThis.Image;
  (globalThis as unknown as { Image: typeof MockImage }).Image = MockImage;

  try {
    const logoMod = await import("../src/lib/logoCache");
    const hasOptimizedExports =
      "requestLogoLoad" in logoMod &&
      "subscribeToLogo" in logoMod &&
      "resetLogoCacheForTests" in logoMod;

    let notifications = 0;
    const start = performance.now();

    if (hasOptimizedExports) {
      const api = logoMod as unknown as {
        subscribeToLogo: (url: string, cb: () => void) => () => void;
        getLogoStatus: (url: string | null) => string;
        requestLogoLoad: (url: string) => void;
        setLogoScrolling?: (scrolling: boolean) => void;
        resetLogoCacheForTests: () => void;
      };
      api.resetLogoCacheForTests();
      api.setLogoScrolling?.(true);

      // Simulate scrolling quickly past 500 channels: mount 480 and unmount them before loads finish,
      // keeping the final 20 visible in the viewport.
      const unsubs: Array<() => void> = [];
      for (let i = 0; i < URL_COUNT; i += 1) {
        const url = urls[i];
        api.getLogoStatus(url);
        const unsub = api.subscribeToLogo(url, () => {
          notifications += 1;
        });
        api.requestLogoLoad(url);
        unsubs.push(unsub);
        if (i >= 20) {
          unsubs[i - 20]();
        }
      }

      api.setLogoScrolling?.(false);
      // Drain all queued images.
      for (let pass = 0; pass < 200; pass += 1) {
        const batch = pendingResolvers.splice(0, pendingResolvers.length);
        if (batch.length === 0) break;
        for (const resolve of batch) resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      for (let i = URL_COUNT - 20; i < URL_COUNT; i += 1) {
        unsubs[i]();
      }
      const elapsed = performance.now() - start;
      api.resetLogoCacheForTests();
      return {
        mode: "optimized",
        urlsRequested: URL_COUNT,
        loadsStarted,
        maxConcurrentLoads,
        notifications,
        medianMs: elapsed,
      };
    }

    // Baseline simulation matching exact src/lib/logoCache.ts behavior (no queue, no scroll defer,
    // synchronous notify on idle->loading, no dequeue on unmount).
    interface Entry {
      status: string;
      listeners: Set<() => void>;
      promise: Promise<void> | null;
    }
    const cache = new Map<string, Entry>();
    const notify = (e: Entry) => {
      for (const l of e.listeners) l();
    };
    const getOrCreate = (url: string) => {
      const existing = cache.get(url);
      if (existing) {
        cache.delete(url);
        cache.set(url, existing);
        return existing;
      }
      const next: Entry = { status: "idle", listeners: new Set(), promise: null };
      cache.set(url, next);
      return next;
    };
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < URL_COUNT; i += 1) {
      const url = urls[i];
      const entry = getOrCreate(url);
      const cb = () => {
        notifications += 1;
      };
      entry.listeners.add(cb);
      unsubs.push(() => entry.listeners.delete(cb));
      // loadLogo in baseline:
      entry.status = "loading";
      notify(entry);
      const img = new MockImage();
      entry.promise = new Promise<void>((resolve) => {
        img.onload = () => resolve();
        img.src = url;
      }).then(() => {
        entry.status = "ready";
        notify(entry);
        entry.promise = null;
      });
      if (i >= 20) unsubs[i - 20]();
    }
    const batch = pendingResolvers.splice(0, pendingResolvers.length);
    for (const resolve of batch) resolve();
    await Promise.resolve();
    await Promise.resolve();
    const elapsed = performance.now() - start;
    return {
      mode: "baseline",
      urlsRequested: URL_COUNT,
      loadsStarted,
      maxConcurrentLoads,
      notifications,
      medianMs: elapsed,
    };
  } finally {
    (globalThis as unknown as { Image: typeof prevImage }).Image = prevImage;
  }
}

function measureVirtualizerFlushStability(results: ChannelResult[]): MetricResult {
  const channelTableSource = readFileSync("src/components/ChannelTable.tsx", "utf8");
  const usesStableKey = !/\[filteredResults,\s*rowMeta\]/.test(channelTableSource);

  const count = results.length;
  const currentResults = results;
  const stableGetItemKey = (index: number) => currentResults[index]?.index ?? index;

  const virtualizer = new Virtualizer({
    count,
    getScrollElement: () => null,
    getItemKey: usesStableKey ? stableGetItemKey : (index) => currentResults[index]?.index ?? index,
    estimateSize: () => 34,
    overscan: usesStableKey ? 8 : 20,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
  });
  virtualizer.getVirtualItems();

  let totalItems = 0;
  return measure(
    "ChannelTable virtualizer 50 scan flushes (50k rows)",
    () => {
      for (let flush = 0; flush < 50; flush += 1) {
        virtualizer.setOptions({
          ...virtualizer.options,
          count,
          getItemKey: usesStableKey
            ? stableGetItemKey
            : (index) => currentResults[index]?.index ?? index,
        });
        totalItems += virtualizer.getVirtualItems().length;
      }
    },
    {
      warmup: 1,
      iterations: 5,
      extra: { mode: usesStableKey ? "optimized" : "baseline", totalItems },
    },
  );
}

function measurePerFlushUiWork(
  resultChunks: readonly (readonly ChannelResult[])[],
  positions: Map<number, number>,
  statusCounts: ReturnType<typeof buildResultCollections>["statusCounts"],
  channels: Channel[],
): MetricResult {
  const toolbarSrc = readFileSync("src/components/Toolbar.tsx", "utf8");
  const statsSrc = readFileSync("src/components/StatsPanel.tsx", "utf8");
  const tableSrc = readFileSync("src/components/ChannelTable.tsx", "utf8");

  const toolbarDeferred =
    /verifyMenuVisible/.test(toolbarSrc) && /if \(!verifyMenuVisible\)/.test(toolbarSrc);
  const statsSkippedWhenUnneeded =
    /statusCounts\.catchup === 0 \|\| verdictTally\.tested > 0/.test(statsSrc) ||
    (/verdictTally\.tested > 0/.test(statsSrc) && /if \(catchupCount === 0/.test(statsSrc));
  const uniquePlaylistFromPlaylist = !/for \(let c = 0; c < resultChunks\.length; c \+= 1\)/.test(
    tableSrc.slice(
      tableSrc.indexOf("uniquePlaylistCount"),
      tableSrc.indexOf("uniquePlaylistCount") + 600,
    ),
  );

  const duplicateIndices = new Set<number>();
  const archiveProbes = {};
  let sink = 0;

  // Simulate an active scan flush with an active filter (e.g., statusFilter="alive") and menus closed.
  // Each flush produces a new resultChunks array reference (as applyResultUpdates does).
  return measure(
    "Per-flush Toolbar + StatsPanel + ChannelTable meta (50k filtered, menus closed)",
    () => {
      const freshChunks = [...resultChunks];
      // 1. Toolbar statusOptionCounts (always needed for dropdown)
      const counts = countStatusOptions(
        freshChunks,
        "",
        "all",
        duplicateIndices,
        sharedSearchTextCache,
        false,
        archiveProbes,
        { statusCounts, positions },
      );
      sink += counts.all ?? 0;

      // 2. Toolbar filteredExportResults + verifyScopeCounts (when menu closed)
      if (!toolbarDeferred) {
        const filtered = filterResultsShared(
          freshChunks,
          "",
          "all",
          "alive",
          duplicateIndices,
          false,
          archiveProbes,
        );
        sink += filtered.filter(hasArchive).length;
      }

      // 3. StatsPanel visibleCatchupCount when verdictTally.tested > 0 (or catchup === 0)
      if (!statsSkippedWhenUnneeded) {
        const filtered = filterResultsShared(
          freshChunks,
          "",
          "all",
          "alive",
          duplicateIndices,
          false,
          archiveProbes,
        );
        sink += filtered.filter(hasArchive).length;
      }

      // 4. ChannelTable uniquePlaylistCount (single-playlist scans all 50k rows on every flush)
      if (!uniquePlaylistFromPlaylist) {
        let first: string | null = null;
        let uniq = 0;
        outer: for (let c = 0; c < freshChunks.length; c += 1) {
          const chunk = freshChunks[c];
          for (let i = 0; i < chunk.length; i += 1) {
            const v = chunk[i].playlist.trim();
            if (!v) continue;
            if (first === null) {
              first = v;
              uniq = 1;
            } else if (first !== v) {
              uniq = 2;
              break outer;
            }
          }
        }
        sink += uniq;
      } else {
        // Memoized on `playlist` (invariant across scan flushes) — 0 work per flush.
        sink += channels.length > 0 ? 1 : 0;
      }
    },
    {
      warmup: 2,
      iterations: 9,
      extra: {
        toolbarDeferred: String(toolbarDeferred),
        statsSkipped: String(statsSkippedWhenUnneeded),
        uniquePlaylistFromPlaylist: String(uniquePlaylistFromPlaylist),
        sink,
      },
    },
  );
}

async function main() {
  const jsonOutput = process.argv.includes("--json");
  const { channels, results } = buildSyntheticData(CHANNEL_COUNT);
  const collections = buildResultCollections(results);
  const resultChunks = getResultChunks(collections);

  const compilerAudit = auditReactCompilerBailouts();
  const reportMetric = await measureReportAggregation(resultChunks, channels);
  const logoBurst = await measureLogoCacheBurst();
  const virtualizerMetric = measureVirtualizerFlushStability(results);
  const perFlushMetric = measurePerFlushUiWork(
    resultChunks,
    collections.positions,
    collections.statusCounts,
    channels,
  );

  const summary = {
    channels: CHANNEL_COUNT,
    compilerBailouts: {
      avoidable: compilerAudit.avoidable,
      incompatibleLibrary: compilerAudit.incompatibleLibrary,
      filesWithAvoidableBailouts: compilerAudit.filesWithAvoidableBailouts,
      files: [...new Set(compilerAudit.entries.map((e) => e.file))],
    },
    reportAggregation: reportMetric,
    logoCacheBurst: logoBurst,
    virtualizerFlushes: virtualizerMetric,
    perFlushUiWork: perFlushMetric,
  };

  if (jsonOutput) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log("=== UI Render Benchmark (50k synthetic channels) ===");
  console.log(
    `React Compiler avoidable bailouts: ${compilerAudit.avoidable} across ${compilerAudit.filesWithAvoidableBailouts} files (TanStack Virtual IncompatibleLibrary skips: ${compilerAudit.incompatibleLibrary})`,
  );
  console.log(
    `${reportMetric.name}: median=${reportMetric.medianMs.toFixed(2)}ms p95=${reportMetric.p95Ms.toFixed(2)}ms (${reportMetric.extra?.mode})`,
  );
  console.log(
    `logoCache 500-URL rapid-scroll burst (${logoBurst.mode}): loadsStarted=${logoBurst.loadsStarted}, maxConcurrent=${logoBurst.maxConcurrentLoads}, notifications=${logoBurst.notifications}, time=${logoBurst.medianMs.toFixed(2)}ms`,
  );
  console.log(
    `${virtualizerMetric.name}: median=${virtualizerMetric.medianMs.toFixed(2)}ms p95=${virtualizerMetric.p95Ms.toFixed(2)}ms (${virtualizerMetric.extra?.mode})`,
  );
  console.log(
    `${perFlushMetric.name}: median=${perFlushMetric.medianMs.toFixed(2)}ms p95=${perFlushMetric.p95Ms.toFixed(2)}ms`,
  );
}

void main();
