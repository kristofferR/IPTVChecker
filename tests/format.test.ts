import { describe, expect, it } from "bun:test";
import { getEpgLoadRequest } from "../src/lib/epgLoader";
import { getExtinfAttribute } from "../src/lib/extinf";
import {
  codecRank,
  formatAudioInfo,
  formatNumber,
  formatVideoInfo,
  getCachedNumberFormat,
  statusBgColor,
  statusDotColor,
  statusIcon,
  statusLabel,
} from "../src/lib/format";
import type { ChannelResult, PlaylistPreview } from "../src/lib/types";
import { useAppStore } from "../src/store";

function makeResult(overrides: Partial<ChannelResult> = {}): ChannelResult {
  return {
    index: 0,
    playlist: "fixture.m3u8",
    name: "Channel",
    group: "Group",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: "https://example.com/live/0.m3u8",
    content_type: "live",
    status: "alive",
    codec: null,
    resolution: null,
    width: null,
    height: null,
    fps: null,
    latency_ms: null,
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
    frozen_video: false,
    low_bitrate: false,
    error_message: null,
    channel_id: "0",
    extinf_line: "#EXTINF:-1,Channel",
    metadata_lines: [],
    stream_url: null,
    retry_count: null,
    error_reason: null,
    drm_system: null,
    ...overrides,
  };
}

describe("format helpers", () => {
  it("returns consistent metadata for status helpers", () => {
    expect(statusLabel("geoblocked_confirmed")).toBe("Geoblocked (Confirmed)");
    expect(statusDotColor("drm")).toBe("bg-cyan-500");
    expect(statusBgColor("pending")).toContain("bg-zinc-500/10");
    expect(statusIcon("dead")).toBe("✕");
  });

  it("formats video info from resolution, fps, codec, HDR, and bitrate", () => {
    expect(
      formatVideoInfo(
        makeResult({
          resolution: "1080p",
          fps: 60,
          codec: "h264",
          hdr_format: "HDR10",
          video_bitrate: "5000 kbps",
        }),
      ),
    ).toBe("\u20661080p60 h264 HDR10 (5000 kbps)\u2069");
  });

  it("formats audio info from any known bitrate, codec, or layout metadata", () => {
    expect(
      formatAudioInfo(
        makeResult({
          audio_bitrate: "192",
          audio_codec: "aac",
          audio_channel_layout: "5.1",
        }),
      ),
    ).toBe("192 kbps aac 5.1");
    expect(formatAudioInfo(makeResult({ audio_bitrate: "192", audio_codec: "Unknown" }))).toBe(
      "192 kbps",
    );
    expect(formatAudioInfo(makeResult({ audio_channel_layout: "7.1" }))).toBe("7.1");
  });

  it("memoizes codecRank and shares cached Intl.NumberFormat instances", () => {
    expect(codecRank("AV1")).toBe(1);
    expect(codecRank("AV1")).toBe(1);
    expect(codecRank("Unknown")).toBeNull();
    expect(codecRank("Unknown")).toBeNull();
    expect(codecRank("hev1.1.6.L120")).toBe(3);

    const fmtA = getCachedNumberFormat({ maximumFractionDigits: 1 }, "en-US");
    const fmtB = getCachedNumberFormat({ maximumFractionDigits: 1 }, "en-US");
    expect(fmtA).toBe(fmtB);
    expect(formatNumber(1234.56, { maximumFractionDigits: 1 }, "en-US")).toBe("1,234.6");
  });

  it("parses EXTINF attributes identically across fast-path and fallback edge cases", () => {
    expect(
      getExtinfAttribute('#EXTINF:-1 tvg-id="TVG-1" group-title="Sports",Title', "group-title"),
    ).toBe("Sports");
    expect(
      getExtinfAttribute(
        '#EXTINF:-1 GROUP-TITLE="First" group-title="Second",Title',
        "group-title",
      ),
    ).toBe("First");
    expect(
      getExtinfAttribute(
        '#EXTINF:-1 group-title=Unquoted group-title="Quoted",Title',
        "group-title",
      ),
    ).toBe("Unquoted");
    expect(
      getExtinfAttribute('#EXTINF:-1 x="a\\\\" group-title="AfterSlash",Title', "group-title"),
    ).toBe("AfterSlash");
    expect(
      getExtinfAttribute('#EXTINF:-1 x="a,b" group-title="AfterComma",Title', "group-title"),
    ).toBe("AfterComma");
  });

  it("caches epgLoadRequest on playlist and dispatcharrAddedRows across flatResults flushes", () => {
    const preview: PlaylistPreview = {
      file_path: "/tmp/epg-test.m3u8",
      file_name: "epg-test.m3u8",
      source_identity: "path:/tmp/epg-test.m3u8",
      saved_playlist_id: null,
      server_location: null,
      single_provider: true,
      xtream_max_connections: null,
      xtream_account_info: null,
      total_channels: 1,
      live_count: 1,
      movie_count: 0,
      series_count: 0,
      groups: ["Group"],
      epg_sources: ["https://epg.example/guide.xml"],
      epg_sources_by_playlist: {},
      channels: [
        {
          index: 0,
          playlist: "epg-test.m3u8",
          name: "Channel",
          group: "Group",
          language: null,
          tvg_id: "ch-1",
          tvg_name: null,
          tvg_logo: null,
          tvg_chno: null,
          catchup: null,
          catchup_days: null,
          catchup_source: null,
          url: "https://example.com/0.ts",
          content_type: "live",
          extinf_line: "#EXTINF:-1,Channel",
          metadata_lines: [],
        },
      ],
    };

    useAppStore.setState({
      playlist: preview,
      flatResults: [makeResult({ tvg_id: "ch-1" })],
      dispatcharrAddedRows: [],
    });
    const req1 = getEpgLoadRequest();
    expect(req1.tvgIds).toEqual(["ch-1"]);

    // Replacing flatResults (as on every scan flush) reuses the cached request object.
    useAppStore.setState({ flatResults: [makeResult({ tvg_id: "ch-1", latency_ms: 42 })] });
    const req2 = getEpgLoadRequest();
    expect(req2).toBe(req1);

    // Adding a Dispatcharr row invalidates and includes its tvg_id.
    useAppStore.setState({
      dispatcharrAddedRows: [makeResult({ index: 1, tvg_id: "ch-2" })],
    });
    const req3 = getEpgLoadRequest();
    expect(req3).not.toBe(req1);
    expect(req3.tvgIds).toEqual(["ch-1", "ch-2"]);

    useAppStore.setState({ playlist: null, flatResults: [], dispatcharrAddedRows: [] });
  });
});
