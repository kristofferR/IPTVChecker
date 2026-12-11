import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  countStatusOptions,
  filterResults,
  type SortDirection,
  type SortField,
  sortResults,
} from "../src/lib/filters";
import type { ChannelResult, ChannelStatus } from "../src/lib/types";

interface PlaylistCase {
  label: string;
  path: string;
}

interface BenchmarkCase {
  label: string;
  search: string;
  groupFilter: string;
  statusFilter: string;
  sortField: SortField;
  sortDirection: SortDirection;
}

const PLAYLIST_CASES: PlaylistCase[] = [
  { label: "iptv-org-english", path: "test-playlists/iptv-org-english.m3u" },
  { label: "free-tv", path: "test-playlists/free-tv.m3u8" },
  { label: "iptv-org-usa", path: "test-playlists/iptv-org-usa.m3u" },
];

const BENCHMARK_CASES: BenchmarkCase[] = [
  {
    label: "default-filters",
    search: "",
    groupFilter: "all",
    statusFilter: "all",
    sortField: "index",
    sortDirection: "asc",
  },
  {
    label: "search-news-sort-name",
    search: "news",
    groupFilter: "all",
    statusFilter: "all",
    sortField: "name",
    sortDirection: "asc",
  },
  {
    label: "alive-only-sort-latency",
    search: "",
    groupFilter: "all",
    statusFilter: "alive",
    sortField: "latency",
    sortDirection: "asc",
  },
  {
    label: "group-status-search-cold",
    search: "news",
    groupFilter: "Group 5",
    statusFilter: "alive",
    sortField: "name",
    sortDirection: "asc",
  },
];

function generateSyntheticChannels(count: number): ChannelResult[] {
  const results: ChannelResult[] = [];
  for (let index = 0; index < count; index += 1) {
    const status = statusForIndex(index);
    const group = `Group ${index % 40}`;
    const name = index % 9 === 0 ? `Synthetic News ${index}` : `Synthetic Channel ${index}`;
    results.push({
      index,
      playlist: `playlist-${index % 3}.m3u8`,
      name,
      group,
      language: null,
      tvg_id: index % 2 === 0 ? `epg-${index}` : null,
      tvg_name: null,
      tvg_logo: null,
      tvg_chno: null,
      catchup: index % 4 === 0 ? "xc" : null,
      catchup_days: index % 4 === 0 ? 7 : null,
      catchup_source: null,
      url: `http://stream.example.invalid/live/user/pass/${index}.ts`,
      content_type: "live",
      status,
      codec: status === "alive" ? (index % 2 === 0 ? "h264" : "hevc") : null,
      resolution: status === "alive" ? (index % 3 === 0 ? "1080p" : "720p") : null,
      width: status === "alive" ? 1920 : null,
      height: status === "alive" ? 1080 : null,
      fps: status === "alive" ? 50 : null,
      latency_ms: status === "alive" ? 120 + (index % 1200) : null,
      hdr_format: null,
      video_bitrate: status === "alive" ? `${1500 + (index % 3000)} kbps` : null,
      audio_bitrate: status === "alive" ? `${96 + (index % 192)} kbps` : null,
      audio_codec: status === "alive" ? "aac" : null,
      audio_channel_layout: status === "alive" ? "stereo" : null,
      audio_only: false,
      screenshot_path: null,
      screenshot_error_reason: null,
      probe_error_reason: null,
      sample_clip_path: null,
      sample_clip_format: null,
      label_mismatches: index % 17 === 0 ? ["mismatch"] : [],
      low_framerate: index % 23 === 0,
      frozen_video: index % 31 === 0,
      low_bitrate: index % 29 === 0,
      error_message: null,
      channel_id: String(index),
      extinf_line: `#EXTINF:-1 group-title="${group}",${name}`,
      metadata_lines: [],
      stream_url: null,
      retry_count: null,
      error_reason: status === "dead" ? "HTTP 502" : null,
      drm_system: null,
    });
  }
  return results;
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const index = Math.max(0, Math.min(values.length - 1, Math.floor(values.length * q)));
  return values[index];
}

function summarize(values: number[]): { avgMs: number; p50Ms: number; p95Ms: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    avgMs: total / sorted.length,
    p50Ms: quantile(sorted, 0.5),
    p95Ms: quantile(sorted, 0.95),
  };
}

function statusForIndex(index: number): ChannelStatus {
  const mod = index % 5;
  if (mod === 0) return "alive";
  if (mod === 1) return "dead";
  if (mod === 2) return "geoblocked";
  if (mod === 3) return "checking";
  return "pending";
}

function parsePlaylist(filePath: string): ChannelResult[] {
  const content = readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);
  const results: ChannelResult[] = [];
  let extinfLine = "#EXTINF:-1,Unknown";
  let name = "Unknown";
  let group = "Ungrouped";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#EXTINF")) {
      extinfLine = trimmed;
      const nameIndex = trimmed.lastIndexOf(",");
      name = nameIndex >= 0 ? trimmed.slice(nameIndex + 1).trim() || "Unknown" : "Unknown";
      const groupMatch = trimmed.match(/group-title="([^"]+)"/i);
      group = groupMatch?.[1]?.trim() || "Ungrouped";
      continue;
    }
    if (trimmed.startsWith("#")) continue;

    const index = results.length;
    const status = statusForIndex(index);
    results.push({
      index,
      playlist: "benchmark",
      name,
      group,
      url: trimmed,
      status,
      codec: status === "alive" ? "h264" : null,
      resolution: status === "alive" ? "1080p" : null,
      width: status === "alive" ? 1920 : null,
      height: status === "alive" ? 1080 : null,
      fps: status === "alive" ? 25 : null,
      latency_ms: status === "alive" ? 120 + (index % 1200) : null,
      video_bitrate: status === "alive" ? `${1500 + (index % 3000)} kbps` : null,
      audio_bitrate: status === "alive" ? `${96 + (index % 192)} kbps` : null,
      audio_codec: status === "alive" ? "aac" : null,
      audio_only: false,
      screenshot_path: null,
      label_mismatches: index % 17 === 0 ? ["mismatch"] : [],
      low_framerate: index % 23 === 0,
      error_message: null,
      channel_id: String(index),
      extinf_line: extinfLine,
      metadata_lines: [],
      stream_url: null,
      retry_count: null,
      error_reason: status === "dead" ? "timeout" : null,
      last_error_reason: null,
    });
  }

  return results;
}

function runFilterSortBenchmark(
  input: ChannelResult[],
  benchCase: BenchmarkCase,
  iterations: number,
): { avgMs: number; p50Ms: number; p95Ms: number; outputCount: number } {
  const samples: number[] = [];
  let outputCount = 0;

  for (let i = 0; i < 3; i += 1) {
    const filtered = filterResults(
      input,
      benchCase.search,
      benchCase.groupFilter,
      benchCase.statusFilter,
    );
    sortResults(filtered, benchCase.sortField, benchCase.sortDirection);
  }

  for (let i = 0; i < iterations; i += 1) {
    const startedAt = performance.now();
    const filtered = filterResults(
      input,
      benchCase.search,
      benchCase.groupFilter,
      benchCase.statusFilter,
    );
    const sorted = sortResults(filtered, benchCase.sortField, benchCase.sortDirection);
    outputCount = sorted.length;
    samples.push(performance.now() - startedAt);
  }

  const summary = summarize(samples);
  return {
    ...summary,
    outputCount,
  };
}

function runCountStatusBenchmark(
  input: ChannelResult[],
  search: string,
  groupFilter: string,
  iterations: number,
): { avgMs: number; p50Ms: number; p95Ms: number; allCount: number } {
  const samples: number[] = [];
  let allCount = 0;
  for (let i = 0; i < 3; i += 1) {
    countStatusOptions(input, search, groupFilter);
  }
  for (let i = 0; i < iterations; i += 1) {
    const startedAt = performance.now();
    const counts = countStatusOptions(input, search, groupFilter);
    allCount = counts.all;
    samples.push(performance.now() - startedAt);
  }
  return { ...summarize(samples), allCount };
}

function main(): void {
  const existingPlaylists = PLAYLIST_CASES.filter((playlistCase) =>
    existsSync(resolve(process.cwd(), playlistCase.path)),
  );
  const datasets: Array<{ label: string; channels: ChannelResult[]; iterations: number }> =
    existingPlaylists.length > 0
      ? existingPlaylists.map((playlistCase) => ({
          label: playlistCase.label,
          channels: parsePlaylist(resolve(process.cwd(), playlistCase.path)),
          iterations: 240,
        }))
      : [
          {
            label: "synthetic-50k",
            channels: generateSyntheticChannels(50_000),
            iterations: 25,
          },
        ];

  console.log("UI filter/sort benchmark");
  console.log("");

  for (const dataset of datasets) {
    console.log(
      `Playlist: ${dataset.label} (${dataset.channels.length} channels, ${dataset.iterations} iterations)`,
    );

    for (const benchCase of BENCHMARK_CASES) {
      const result = runFilterSortBenchmark(dataset.channels, benchCase, dataset.iterations);
      console.log(
        [
          `  ${benchCase.label.padEnd(26, " ")}`,
          `count=${String(result.outputCount).padStart(5, " ")}`,
          `avg=${result.avgMs.toFixed(2).padStart(6, " ")}ms`,
          `p50=${result.p50Ms.toFixed(2).padStart(6, " ")}ms`,
          `p95=${result.p95Ms.toFixed(2).padStart(6, " ")}ms`,
        ].join("  "),
      );
    }

    const unfilteredCounts = runCountStatusBenchmark(
      dataset.channels,
      "",
      "all",
      dataset.iterations,
    );
    console.log(
      [
        `  ${"count-status-unfiltered".padEnd(26, " ")}`,
        `count=${String(unfilteredCounts.allCount).padStart(5, " ")}`,
        `avg=${unfilteredCounts.avgMs.toFixed(2).padStart(6, " ")}ms`,
        `p50=${unfilteredCounts.p50Ms.toFixed(2).padStart(6, " ")}ms`,
        `p95=${unfilteredCounts.p95Ms.toFixed(2).padStart(6, " ")}ms`,
      ].join("  "),
    );

    const filteredCounts = runCountStatusBenchmark(
      dataset.channels,
      "news",
      "Group 5",
      dataset.iterations,
    );
    console.log(
      [
        `  ${"count-status-filtered".padEnd(26, " ")}`,
        `count=${String(filteredCounts.allCount).padStart(5, " ")}`,
        `avg=${filteredCounts.avgMs.toFixed(2).padStart(6, " ")}ms`,
        `p50=${filteredCounts.p50Ms.toFixed(2).padStart(6, " ")}ms`,
        `p95=${filteredCounts.p95Ms.toFixed(2).padStart(6, " ")}ms`,
      ].join("  "),
    );
    console.log("");
  }
}

main();
