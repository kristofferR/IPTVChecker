/**
 * Frontend UI render, compiler bailout, virtualizer, report, and logo-queue benchmark (50k channels, 100% synthetic).
 *
 * Executes only real production code paths (no regex-driven source simulation).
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
import { buildResultCollections, getResultChunks } from "../src/hooks/useScan.helpers";
import { summarizeEpgCoverage } from "../src/lib/epgCoverage";
import { summarizeLanguageDistribution } from "../src/lib/languageDistribution";
import {
  getLogoStatus,
  resetLogoCacheForTests,
  setLogoScrolling,
  subscribeToLogo,
} from "../src/lib/logoCache";
import { computePlaylistReportMetrics } from "../src/lib/playlistReportMetrics";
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

function measureReportAggregation(
  resultChunks: readonly (readonly ChannelResult[])[],
  channels: Channel[],
): MetricResult {
  let sink = 0;
  return measure(
    "PlaylistReportPanel 50k aggregation (live)",
    () => {
      const metrics = computePlaylistReportMetrics(resultChunks, channels.length, true);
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
    { extra: { sink: Math.round(sink) } },
  );
}

async function measureLogoCacheBurst(): Promise<{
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
    let notifications = 0;
    const start = performance.now();
    resetLogoCacheForTests();
    setLogoScrolling(true);

    // Simulate scrolling quickly past 500 channels: mount 480 and unmount them before loads finish,
    // keeping the final 20 visible in the viewport.
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < URL_COUNT; i += 1) {
      const url = urls[i];
      getLogoStatus(url);
      const unsub = subscribeToLogo(url, () => {
        notifications += 1;
      });
      unsubs.push(unsub);
      if (i >= 20) {
        unsubs[i - 20]();
      }
    }

    setLogoScrolling(false);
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
    resetLogoCacheForTests();
    return {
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

function measureVirtualizerFlushes(results: ChannelResult[]): {
  positionalKey: MetricResult;
  rebuiltKeyPerFlush: MetricResult;
} {
  const count = results.length;
  const initialRect = { width: 1200, height: 800 };
  const positionalVirtualizer = new Virtualizer({
    count,
    getScrollElement: () => null,
    estimateSize: () => 34,
    overscan: 8,
    initialRect,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
  });
  positionalVirtualizer.getVirtualItems();

  let positionalItems = 0;
  const positionalKey = measure(
    "TanStack Virtual 50 flushes (50k rows, positional key)",
    () => {
      let runItems = 0;
      for (let flush = 0; flush < 50; flush += 1) {
        positionalVirtualizer.setOptions({
          ...positionalVirtualizer.options,
          count,
        });
        runItems += positionalVirtualizer.getVirtualItems().length;
      }
      positionalItems = runItems;
    },
    { warmup: 1, iterations: 5 },
  );
  positionalKey.extra = { visibleItemsPerRun: positionalItems };

  const unstableVirtualizer = new Virtualizer({
    count,
    getScrollElement: () => null,
    getItemKey: (index) => results[index]?.index ?? index,
    estimateSize: () => 34,
    overscan: 8,
    initialRect,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
  });
  unstableVirtualizer.getVirtualItems();

  let unstableItems = 0;
  const rebuiltKeyPerFlush = measure(
    "TanStack Virtual 50 flushes (50k rows, per-flush getItemKey rebuild)",
    () => {
      let runItems = 0;
      for (let flush = 0; flush < 50; flush += 1) {
        unstableVirtualizer.setOptions({
          ...unstableVirtualizer.options,
          count,
          getItemKey: (index) => results[index]?.index ?? index,
        });
        runItems += unstableVirtualizer.getVirtualItems().length;
      }
      unstableItems = runItems;
    },
    { warmup: 1, iterations: 5 },
  );
  rebuiltKeyPerFlush.extra = { visibleItemsPerRun: unstableItems };

  if (positionalItems <= 0 || positionalItems !== unstableItems) {
    throw new Error(
      `Virtualizer benchmark visible-item mismatch: positional=${positionalItems}, rebuilt=${unstableItems}`,
    );
  }

  return { positionalKey, rebuiltKeyPerFlush };
}

async function main() {
  const jsonOutput = process.argv.includes("--json");
  const { channels, results } = buildSyntheticData(CHANNEL_COUNT);
  const collections = buildResultCollections(results);
  const resultChunks = getResultChunks(collections);

  const compilerAudit = auditReactCompilerBailouts();
  const reportMetric = measureReportAggregation(resultChunks, channels);
  const logoBurst = await measureLogoCacheBurst();
  const virtualizerMetrics = measureVirtualizerFlushes(results);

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
    virtualizerFlushes: virtualizerMetrics,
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
    `${reportMetric.name}: median=${reportMetric.medianMs.toFixed(2)}ms p95=${reportMetric.p95Ms.toFixed(2)}ms`,
  );
  console.log(
    `logoCache 500-URL rapid-scroll burst: loadsStarted=${logoBurst.loadsStarted}, maxConcurrent=${logoBurst.maxConcurrentLoads}, notifications=${logoBurst.notifications}, time=${logoBurst.medianMs.toFixed(2)}ms`,
  );
  console.log(
    `${virtualizerMetrics.positionalKey.name}: median=${virtualizerMetrics.positionalKey.medianMs.toFixed(2)}ms p95=${virtualizerMetrics.positionalKey.p95Ms.toFixed(2)}ms (visibleItemsPerRun=${virtualizerMetrics.positionalKey.extra?.visibleItemsPerRun})`,
  );
  console.log(
    `${virtualizerMetrics.rebuiltKeyPerFlush.name}: median=${virtualizerMetrics.rebuiltKeyPerFlush.medianMs.toFixed(2)}ms p95=${virtualizerMetrics.rebuiltKeyPerFlush.p95Ms.toFixed(2)}ms (visibleItemsPerRun=${virtualizerMetrics.rebuiltKeyPerFlush.extra?.visibleItemsPerRun})`,
  );
}

void main();
