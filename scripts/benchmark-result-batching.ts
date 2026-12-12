/**
 * Measures the per-batch cost of folding incoming scan results into the store's
 * collections — the path every `scan://channel-result` batch takes, including
 * live Zustand store publication via `applyScanFlush`.
 *
 * Run: bun run perf:ui-batching
 */
import "../tests/setup";
import {
  applyResultUpdates,
  buildResultCollections,
  emptyResultCollections,
  getResultChunks,
  getResultCount,
  type ScanResultCollections,
} from "../src/hooks/useScan.helpers";
import type { ChannelResult } from "../src/lib/types";
import { useAppStore } from "../src/store";

const CHANNEL_COUNTS = [1_000, 10_000, 50_000];
const BATCH_SIZE = 16;

function makeResult(index: number): ChannelResult {
  return {
    index,
    playlist: "bench.m3u",
    name: `Channel ${index}`,
    group: `Group ${index % 40}`,
    language: null,
    tvg_id: index % 3 === 0 ? `epg-${index}` : null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `http://example.com/${index}.m3u8`,
    content_type: "live",
    status: index % 5 === 0 ? "dead" : "alive",
    codec: "h264",
    resolution: "1920x1080",
    width: 1920,
    height: 1080,
    fps: 50,
    latency_ms: 120,
    hdr_format: null,
    video_bitrate: null,
    audio_bitrate: null,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    label_mismatches: index % 11 === 0 ? ["Label mismatch"] : [],
    low_framerate: index % 7 === 0,
    error_message: null,
    channel_id: `id-${index}`,
    extinf_line: `#EXTINF:-1,Channel ${index}`,
    metadata_lines: [],
    stream_url: null,
  };
}

/** Replays a whole scan one batch at a time from empty, as append-only tests do. */
function runScan(total: number, batchSize = BATCH_SIZE): { totalMs: number; batches: number } {
  const results = Array.from({ length: total }, (_, i) => makeResult(i));
  let collections: ScanResultCollections = emptyResultCollections();
  let batches = 0;

  const started = performance.now();
  for (let offset = 0; offset < results.length; offset += batchSize) {
    collections = applyResultUpdates(collections, results.slice(offset, offset + batchSize));
    batches += 1;
  }
  const totalMs = performance.now() - started;

  if (getResultCount(collections) !== total) {
    throw new Error(`expected ${total} results, folded ${getResultCount(collections)}`);
  }
  return { totalMs, batches };
}

/** Replays updates onto a pre-populated playlist, matching real scan flushes. */
function runPrepopulatedScan(
  total: number,
  updatesCount: number,
  batchSize: number,
  publishToStore = false,
): { totalMs: number; batches: number } {
  const initial = Array.from({ length: total }, (_, i) => ({
    ...makeResult(i),
    status: "pending" as const,
    low_framerate: false,
    label_mismatches: [] as string[],
  }));
  let collections = buildResultCollections(initial);
  const updates = Array.from({ length: updatesCount }, (_, i) => makeResult(i));
  let batches = 0;

  if (publishToStore) {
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
  }

  const started = performance.now();
  for (let offset = 0; offset < updates.length; offset += batchSize) {
    collections = applyResultUpdates(collections, updates.slice(offset, offset + batchSize));
    if (publishToStore) {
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
    }
    batches += 1;
  }
  const totalMs = performance.now() - started;

  const finalCount = publishToStore
    ? useAppStore.getState().resultCount
    : getResultCount(collections);
  if (finalCount !== total) {
    throw new Error(`expected ${total} results, folded ${finalCount}`);
  }
  return { totalMs, batches };
}

function main(): void {
  console.log(`Result batching — empty-start (batch size ${BATCH_SIZE})\n`);
  for (const total of CHANNEL_COUNTS) {
    runScan(Math.min(total, 1_000)); // warm up
    const { totalMs, batches } = runScan(total);
    console.log(
      [
        `  ${String(total).padStart(6, " ")} channels`,
        `batches=${String(batches).padStart(5, " ")}`,
        `total=${totalMs.toFixed(1).padStart(8, " ")}ms`,
        `per-batch=${(totalMs / batches).toFixed(3).padStart(7, " ")}ms`,
      ].join("  "),
    );
  }

  console.log("\nResult batching — pre-populated 50,000 channels (helper only)\n");
  runPrepopulatedScan(5_000, 1_000, 16); // warm up
  const preBatch16 = runPrepopulatedScan(50_000, 50_000, 16);
  console.log(
    [
      "  50000 channels (batch=16, 50000 updates)",
      `batches=${String(preBatch16.batches).padStart(5, " ")}`,
      `total=${preBatch16.totalMs.toFixed(1).padStart(8, " ")}ms`,
      `per-batch=${(preBatch16.totalMs / preBatch16.batches).toFixed(3).padStart(7, " ")}ms`,
    ].join("  "),
  );
  const preBatch1 = runPrepopulatedScan(50_000, 2_000, 1);
  console.log(
    [
      "  50000 channels (batch= 1,  2000 updates)",
      `batches=${String(preBatch1.batches).padStart(5, " ")}`,
      `total=${preBatch1.totalMs.toFixed(1).padStart(8, " ")}ms`,
      `per-batch=${(preBatch1.totalMs / preBatch1.batches).toFixed(3).padStart(7, " ")}ms`,
      `est-50k=${((preBatch1.totalMs / 2_000) * 50_000).toFixed(1).padStart(8, " ")}ms`,
    ].join("  "),
  );

  console.log("\nResult batching — pre-populated 50,000 channels (end-to-end Zustand publish)\n");
  runPrepopulatedScan(5_000, 1_000, 16, true); // warm up
  const storeBatch16 = runPrepopulatedScan(50_000, 50_000, 16, true);
  console.log(
    [
      "  50000 channels (batch=16, 50000 updates)",
      `batches=${String(storeBatch16.batches).padStart(5, " ")}`,
      `total=${storeBatch16.totalMs.toFixed(1).padStart(8, " ")}ms`,
      `per-batch=${(storeBatch16.totalMs / storeBatch16.batches).toFixed(3).padStart(7, " ")}ms`,
    ].join("  "),
  );
  const storeBatch1 = runPrepopulatedScan(50_000, 2_000, 1, true);
  console.log(
    [
      "  50000 channels (batch= 1,  2000 updates)",
      `batches=${String(storeBatch1.batches).padStart(5, " ")}`,
      `total=${storeBatch1.totalMs.toFixed(1).padStart(8, " ")}ms`,
      `per-batch=${(storeBatch1.totalMs / storeBatch1.batches).toFixed(3).padStart(7, " ")}ms`,
      `est-50k=${((storeBatch1.totalMs / 2_000) * 50_000).toFixed(1).padStart(8, " ")}ms`,
    ].join("  "),
  );
}

main();
