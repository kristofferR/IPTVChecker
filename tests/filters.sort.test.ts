import { describe, expect, it } from "bun:test";
import { sortResults, sortResultsWithStaticCache } from "../src/lib/filters";
import type { ChannelResult, ChannelStatus } from "../src/lib/types";

function makeResult(
  index: number,
  videoBitrate: string | null,
  audioBitrate: string | null,
): ChannelResult {
  return {
    index,
    playlist: "fixture.m3u8",
    name: `Channel ${index}`,
    group: "Group",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `https://example.com/${index}.m3u8`,
    content_type: "live",
    status: "alive",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
    hdr_format: null,
    video_bitrate: videoBitrate,
    audio_bitrate: audioBitrate,
    audio_codec: null,
    audio_channel_layout: null,
    audio_only: false,
    screenshot_path: null,
    screenshot_error_reason: null,
    label_mismatches: [],
    low_framerate: false,
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    channel_id: `id-${index}`,
    extinf_line: "#EXTINF:-1,Channel",
    metadata_lines: [],
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
  };
}

describe("sortResults bitrate/audio determinism", () => {
  it.each(["bitrate", "audio", "audio_layout"] as const)(
    "preserves equal-value ordering, nulls last, and input identity for %s",
    (field) => {
      const input = [8, 2, 5, 3].map((index) => ({
        ...makeResult(index, index === 5 ? null : "128.5 kbps", "128.5 kbps"),
        audio_bitrate: index === 5 ? null : "128.5 kbps",
        audio_channel_layout: index === 5 ? null : "stereo",
      }));
      const original = [...input];
      for (const [direction, indices] of [
        ["asc", [2, 3, 8, 5]],
        ["desc", [8, 3, 2, 5]],
      ] as const) {
        const sorted = sortResults(input, field, direction);
        expect(sorted.map((result) => result.index)).toEqual([...indices]);
        for (const result of sorted) {
          expect(result).toBe(input.find((item) => item.index === result.index)!);
        }
        expect(input).toEqual(original);
      }
    },
  );

  const sample = [
    makeResult(0, "1200", "192"),
    makeResult(1, "800 kbps", "128 kbps"),
    makeResult(2, null, null),
    makeResult(3, "N/A", "Unknown"),
    makeResult(4, "malformed", "oops"),
  ];

  it("sorts bitrate ascending with invalid/missing values last and deterministic tie-breaks", () => {
    const sorted = sortResults(sample, "bitrate", "asc");
    expect(sorted.map((result) => result.index)).toEqual([1, 0, 2, 3, 4]);
  });

  it("sorts bitrate descending with invalid/missing values last and deterministic tie-breaks", () => {
    const sorted = sortResults(sample, "bitrate", "desc");
    expect(sorted.map((result) => result.index)).toEqual([0, 1, 4, 3, 2]);
  });

  it("sorts audio deterministically for malformed and missing values", () => {
    const sorted = sortResults(sample, "audio", "asc");
    expect(sorted.map((result) => result.index)).toEqual([1, 0, 2, 3, 4]);
  });

  it("sorts audio layouts by channel count", () => {
    const withLayouts: ChannelResult[] = [
      { ...makeResult(10, null, null), audio_channel_layout: "7.1" },
      { ...makeResult(11, null, null), audio_channel_layout: "5.1" },
      { ...makeResult(12, null, null), audio_channel_layout: null },
      { ...makeResult(13, null, null), audio_channel_layout: "6 ch" },
    ];

    const sorted = sortResults(withLayouts, "audio_layout", "asc");
    expect(sorted.map((result) => result.index)).toEqual([11, 13, 10, 12]);
  });

  it("handles fractional precision fallback and non-monotonic indices for bitrate sort", () => {
    const input = [
      makeResult(10, "128.25 kbps", null),
      makeResult(2, "128.5 kbps", null),
      makeResult(7, "128.25 kbps", null),
      makeResult(1, null, null),
      makeResult(9, null, null),
    ];
    expect(sortResults(input, "bitrate", "asc").map((r) => r.index)).toEqual([7, 10, 2, 1, 9]);
    expect(sortResults(input, "bitrate", "desc").map((r) => r.index)).toEqual([2, 10, 7, 9, 1]);
  });

  it("sorts resolution, status, codec, error, and hdr deterministically in both directions", () => {
    const rows: ChannelResult[] = [
      {
        ...makeResult(0, null, null),
        status: "dead" as ChannelStatus,
        resolution: "720p",
        codec: "H264",
        error_reason: "Timeout",
        hdr_format: "HLG",
      },
      {
        ...makeResult(1, null, null),
        status: "alive" as ChannelStatus,
        resolution: "4K",
        codec: null,
        error_reason: "   ",
        hdr_format: null,
      },
      {
        ...makeResult(2, null, null),
        status: "placeholder" as ChannelStatus,
        resolution: "720p",
        codec: "AV1",
        error_reason: "HTTP 502",
        hdr_format: "HDR10",
      },
      {
        ...makeResult(3, null, null),
        status: "alive" as ChannelStatus,
        resolution: null,
        codec: "H264",
        error_reason: null,
        hdr_format: "HDR10",
      },
    ];

    expect(sortResults(rows, "resolution", "asc").map((r) => r.index)).toEqual([1, 0, 2, 3]);
    expect(sortResults(rows, "resolution", "desc").map((r) => r.index)).toEqual([3, 0, 2, 1]);

    expect(sortResults(rows, "status", "asc").map((r) => r.index)).toEqual([1, 3, 2, 0]);
    expect(sortResults(rows, "status", "desc").map((r) => r.index)).toEqual([0, 2, 1, 3]);

    expect(sortResults(rows, "codec", "asc").map((r) => r.index)).toEqual([2, 0, 3, 1]);
    expect(sortResults(rows, "codec", "desc").map((r) => r.index)).toEqual([3, 0, 2, 1]);

    expect(sortResults(rows, "error", "asc").map((r) => r.index)).toEqual([2, 0, 1, 3]);
    expect(sortResults(rows, "error", "desc").map((r) => r.index)).toEqual([0, 2, 3, 1]);

    expect(sortResults(rows, "hdr", "asc").map((r) => r.index)).toEqual([2, 3, 0, 1]);
    expect(sortResults(rows, "hdr", "desc").map((r) => r.index)).toEqual([0, 3, 2, 1]);
  });

  it("re-projects static sort permutations across scan flushes and invalidates on subset change", () => {
    const owner = {};
    const flush1: ChannelResult[] = [
      { ...makeResult(0, null, null), name: "Zulu", status: "pending" },
      { ...makeResult(1, null, null), name: "Alpha", status: "pending" },
      { ...makeResult(2, null, null), name: "Mike", status: "pending" },
    ];
    const sorted1 = sortResultsWithStaticCache(flush1, "name", "asc", owner);
    expect(sorted1.map((r) => r.name)).toEqual(["Alpha", "Mike", "Zulu"]);

    const flush2: ChannelResult[] = [
      flush1[0],
      { ...flush1[1], status: "alive", latency_ms: 95 },
      flush1[2],
    ];
    const sorted2 = sortResultsWithStaticCache(flush2, "name", "asc", owner);
    expect(sorted2.map((r) => r.name)).toEqual(["Alpha", "Mike", "Zulu"]);
    expect(sorted2[0].status).toBe("alive");
    expect(sorted2[0].latency_ms).toBe(95);

    // Filtered subset has different length/indices -> recomputes cleanly.
    const subset = [flush2[0], flush2[2]];
    expect(sortResultsWithStaticCache(subset, "name", "asc", owner).map((r) => r.name)).toEqual([
      "Mike",
      "Zulu",
    ]);

    // Same length and indices, but a row's static sort value changed (e.g. checkpoint resume) -> invalidates.
    const renamed: ChannelResult[] = [
      { ...flush1[0], name: "Alpha" },
      { ...flush1[1], name: "Zulu" },
      { ...flush1[2], name: "Charlie" },
    ];
    expect(sortResultsWithStaticCache(renamed, "name", "asc", owner).map((r) => r.name)).toEqual([
      "Alpha",
      "Charlie",
      "Zulu",
    ]);
  });

  it("places unrecognized and inherited resolution keys into the Unknown bucket", () => {
    const rows: ChannelResult[] = [
      { ...makeResult(0, null, null), resolution: "constructor" },
      { ...makeResult(1, null, null), resolution: "720p" },
      { ...makeResult(2, null, null), resolution: "1080p" },
    ];
    expect(sortResults(rows, "resolution", "asc").map((r) => r.index)).toEqual([2, 1, 0]);
  });
});
