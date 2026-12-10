import { describe, expect, test } from "bun:test";
import { buildResultCollections, getResultChunks } from "../src/hooks/useScan.helpers";
import {
  computePlaylistReportMetrics,
  quickselectMedianInPlace,
} from "../src/lib/playlistReportMetrics";
import type { ChannelResult, ChannelStatus } from "../src/lib/types";

function referenceMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function makeResult(index: number, overrides: Partial<ChannelResult> = {}): ChannelResult {
  return {
    index,
    playlist: "synthetic.m3u8",
    name: `Channel ${index}`,
    group: `Group ${index % 25}`,
    language: "EN",
    tvg_id: index % 2 === 0 ? `epg-${index}` : null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `https://example.invalid/${index}.m3u8`,
    content_type: "live",
    extinf_line: `#EXTINF:-1,Channel ${index}`,
    metadata_lines: [],
    catchup: null,
    catchup_source: null,
    catchup_days: null,
    stream_id: null,
    status: "alive",
    codec: "H264",
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 50,
    latency_ms: 250,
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
    channel_id: `ch-${index}`,
    ext_x_program_date_time: null,
    error_reason: null,
    last_error_reason: null,
    stream_url: null,
    retry_count: null,
    frozen_video: false,
    low_bitrate: false,
    sample_clip: null,
    ...overrides,
  };
}

describe("quickselectMedianInPlace", () => {
  test("matches sorted median across edge cases and duplicate-heavy arrays", () => {
    const cases: number[][] = [
      [],
      [42],
      [10, 20],
      [30, 10, 20],
      [5, 5, 5, 5, 5],
      [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
      [100, 100, 200, 100, 300, 100, 200, 200],
      Array.from({ length: 1001 }, (_, i) => ((i * 73) % 97) * 1.5),
      Array.from({ length: 1000 }, (_, i) => ((i * 37) % 113) * 2),
    ];

    for (const input of cases) {
      const expected = referenceMedian(input);
      const actual = quickselectMedianInPlace([...input]);
      expect(actual).toBe(expected);
    }
  });

  test("stays linear and exact on adversarial rise-then-fall latency arrays", () => {
    const n = 40_000;
    const riseThenFall = new Array<number>(n);
    const half = n / 2;
    for (let i = 0; i < half; i += 1) {
      riseThenFall[i] = i;
      riseThenFall[n - 1 - i] = i;
    }

    const expected = referenceMedian(riseThenFall);
    const start = performance.now();
    const actual = quickselectMedianInPlace(riseThenFall);
    const elapsedMs = performance.now() - start;

    expect(actual).toBe(expected);
    // Introselect must stay well under quadratic runtime even on 40k rise-then-fall.
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe("computePlaylistReportMetrics", () => {
  test("computes identical latency, quality, and live score on flat and chunked results", () => {
    const statuses: ChannelStatus[] = ["alive", "alive", "dead", "geoblocked", "drm", "pending"];
    const codecs = ["HEVC", "H264", "VP9", "av1", null, "Unknown"];
    const resolutions: Array<[string | null, number | null, number | null]> = [
      ["4K", 3840, 2160],
      ["1080p", 1920, 1080],
      ["720p", 1280, 720],
      ["SD", 720, 576],
      ["1080p", null, null],
      [null, null, null],
    ];

    const flat: ChannelResult[] = Array.from({ length: 600 }, (_, i) => {
      const status = statuses[i % statuses.length];
      const [resolution, width, height] = resolutions[i % resolutions.length];
      return makeResult(i, {
        status,
        codec: codecs[i % codecs.length],
        resolution,
        width,
        height,
        fps: status === "alive" ? (i % 3 === 0 ? 50 : i % 3 === 1 ? 20 : null) : null,
        latency_ms: status === "alive" ? (i % 7 === 0 ? null : 100 + ((i * 41) % 1000)) : null,
        group: i % 19 === 0 ? "  " : `Group ${i % 15}`,
      });
    });

    const chunks = getResultChunks(buildResultCollections(flat));
    const fromFlat = computePlaylistReportMetrics(flat, flat.length, true);
    const fromChunks = computePlaylistReportMetrics(chunks, flat.length, true);

    expect(fromChunks).toEqual(fromFlat);
    expect(fromChunks.quality.aliveCount).toBe(200);
    expect(fromChunks.latencyStats.p50).toBe(
      referenceMedian(
        flat
          .filter((r) => r.status === "alive")
          .map((r) => r.latency_ms)
          .filter((v): v is number => typeof v === "number"),
      ),
    );
    expect(fromChunks.liveScore).not.toBeNull();
    expect(fromChunks.liveScore?.overall).toBeGreaterThan(0);
    expect(fromChunks.liveScore?.overall).toBeLessThanOrEqual(10);

    // Skipping liveScore returns null while keeping latency & quality intact.
    const withoutScore = computePlaylistReportMetrics(chunks, flat.length, false);
    expect(withoutScore.liveScore).toBeNull();
    expect(withoutScore.latencyStats).toEqual(fromChunks.latencyStats);
    expect(withoutScore.quality).toEqual(fromChunks.quality);
  });

  test("preserves exact JS trim() semantics for Unicode whitespace in tvg_id and codec", () => {
    const unicodeResults = [
      makeResult(0, { tvg_id: "\uFEFF", codec: "\u00A0H264\u00A0" }),
      makeResult(1, { tvg_id: "\u00A0\uFEFF", codec: "H264" }),
      makeResult(2, { tvg_id: "\uFEFFvalid-epg", codec: "\uFEFFHEVC\uFEFF" }),
    ];

    const metrics = computePlaylistReportMetrics(unicodeResults, unicodeResults.length, true);
    // "\u00A0H264\u00A0" must collapse into "H264" (count 2) and "\uFEFFHEVC\uFEFF" into "HEVC" (count 1).
    expect(metrics.quality.codecEntries).toEqual([
      ["H264", 2],
      ["HEVC", 1],
    ]);

    // BOM-only and NBSP-only tvg_id must not count toward EPG coverage (only 1 of 3 covered).
    // aliveRatio = 1 (0.6), diversity = 3/20 = 0.15 (0.03), epgCoverage = 1/3 (0.06667) -> content = 7.0
    const expectedWithoutEpgOnBom = computePlaylistReportMetrics(
      [
        makeResult(0, { tvg_id: "", codec: "H264" }),
        makeResult(1, { tvg_id: "", codec: "H264" }),
        makeResult(2, { tvg_id: "valid-epg", codec: "HEVC" }),
      ],
      3,
      true,
    );
    expect(metrics.liveScore).toEqual(expectedWithoutEpgOnBom.liveScore);
  });
});
