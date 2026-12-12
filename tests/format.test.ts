import { describe, expect, it, spyOn } from "bun:test";
import { chunksFromFlat } from "../src/hooks/useScan.helpers";
import {
  cancelEpgLoads,
  ensureEpgLoaded,
  fetchGuideProgrammes,
  getEpgLoadRequest,
} from "../src/lib/epgLoader";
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
import * as tauri from "../src/lib/tauri";
import type { ChannelResult, EpgLoadSummary, PlaylistPreview } from "../src/lib/types";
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

  it("caches epgLoadRequest on playlist and dispatcharrAddedRows across resultChunks flushes", () => {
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
          extinf_line:
            '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="100" x-dispatcharr-stream-order="0" x-dispatcharr-stream-count="1",Channel',
          metadata_lines: [],
        },
      ],
    };

    const prev = useAppStore.getState();
    const savedStore = {
      playlist: prev.playlist,
      resultChunks: prev.resultChunks,
      resultCount: prev.resultCount,
      resultPositions: prev.resultPositions,
      epgScopeVersion: prev.epgScopeVersion,
      dispatcharrAddedRows: prev.dispatcharrAddedRows,
    };

    try {
      const row0 = makeResult({ index: 0, tvg_id: "ch-1" });
      useAppStore.setState({
        playlist: preview,
        resultChunks: chunksFromFlat([row0]),
        resultCount: 1,
        resultPositions: new Map([[0, 0]]),
        epgScopeVersion: 1,
        dispatcharrAddedRows: [],
      });
      const req1 = getEpgLoadRequest();
      expect(req1.tvgIds).toEqual(["ch-1"]);

      // Replacing resultChunks on a status-only scan flush reuses the cached request object.
      useAppStore.setState({
        resultChunks: chunksFromFlat([makeResult({ index: 0, tvg_id: "ch-1", latency_ms: 42 })]),
        resultCount: 1,
      });
      const req2 = getEpgLoadRequest();
      expect(req2).toBe(req1);

      // A reparsed scan result introducing a new tvg_id advances epgScopeVersion and invalidates the cache.
      useAppStore.setState({
        resultChunks: chunksFromFlat([makeResult({ index: 0, tvg_id: "ch-updated" })]),
        resultCount: 1,
        epgScopeVersion: 2,
      });
      const reqUpdated = getEpgLoadRequest();
      expect(reqUpdated).not.toBe(req1);
      expect(reqUpdated.tvgIds).toEqual(["ch-updated"]);

      // Linked Dispatcharr rows for visible channels are included, while hidden
      // rows filtered out by a reapplied source filter are excluded.
      const visibleAdded = makeResult({
        index: 1,
        tvg_id: "ch-visible-added",
        extinf_line:
          '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="101" x-dispatcharr-stream-order="1" x-dispatcharr-stream-count="2",Channel',
      });
      const hiddenAdded = makeResult({
        index: 2,
        tvg_id: "ch-hidden-added",
        extinf_line:
          '#EXTINF:-1 x-dispatcharr-channel-id="99" x-dispatcharr-stream-id="990" x-dispatcharr-stream-order="0" x-dispatcharr-stream-count="1",Hidden Channel',
      });
      useAppStore.setState({
        dispatcharrAddedRows: [visibleAdded, hiddenAdded],
      });
      const req3 = getEpgLoadRequest();
      expect(req3).not.toBe(reqUpdated);
      expect(req3.tvgIds).toEqual(["ch-updated", "ch-visible-added"]);
    } finally {
      useAppStore.setState(savedStore);
    }
  });
});

describe("EPG load lifetime", () => {
  const summary: EpgLoadSummary = {
    sources_requested: 1,
    sources_loaded: 1,
    failed_sources: [],
    channels_matched: 1,
    programme_count: 2,
  };

  it("keeps a same-key replacement when the cancelled load rejects late", async () => {
    const previous = useAppStore.getState().epgLoadSummary;
    const first = Promise.withResolvers<EpgLoadSummary>();
    const second = Promise.withResolvers<EpgLoadSummary>();
    const load = spyOn(tauri, "loadEpg")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    try {
      useAppStore.getState().setEpgLoadSummary(null);
      const cancelled = ensureEpgLoaded();
      await Promise.resolve();
      expect(load).toHaveBeenCalledTimes(1);
      await cancelEpgLoads();
      const replacement = ensureEpgLoaded();
      await Promise.resolve();
      expect(load).toHaveBeenCalledTimes(2);
      // Waiters on the cancelled load (such as guide rows) must not run
      // before the replacement has loaded the guide they will query.
      let cancelledSettled = false;
      void cancelled.then(() => {
        cancelledSettled = true;
      });
      first.reject(new Error("cancelled"));
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(cancelledSettled).toBe(false);
      second.resolve(summary);
      await replacement;
      await cancelled;
      expect(cancelledSettled).toBe(true);
      expect(useAppStore.getState().epgLoadSummary).toBe(summary);
      expect(ensureEpgLoaded()).toBe(replacement);
    } finally {
      await cancelEpgLoads();
      load.mockRestore();
      useAppStore.getState().setEpgLoadSummary(previous);
    }
  });

  it("retries a scope skipped before IPC when it becomes current again", async () => {
    const previous = useAppStore.getState();
    const load = spyOn(tauri, "loadEpg").mockResolvedValue(summary);
    try {
      useAppStore.setState({ playlist: null, resultChunks: [], resultCount: 0 });
      const skipped = ensureEpgLoaded();
      useAppStore.setState({
        resultChunks: chunksFromFlat([makeResult({ tvg_id: "different" })]),
        resultCount: 1,
      });
      await expect(skipped).rejects.toThrow("EPG load cancelled");
      expect(load).not.toHaveBeenCalled();
      useAppStore.setState({ resultChunks: [], resultCount: 0 });
      await ensureEpgLoaded();
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      await cancelEpgLoads();
      load.mockRestore();
      useAppStore.setState(previous);
    }
  });

  it("does not query or cache programmes when cancellation precedes replacement registration", async () => {
    const previous = useAppStore.getState();
    const first = Promise.withResolvers<EpgLoadSummary>();
    const load = spyOn(tauri, "loadEpg")
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(summary);
    const programmes = spyOn(tauri, "getEpgProgrammes").mockResolvedValue([]);
    try {
      const result = makeResult({ tvg_id: "incoming-channel" });
      const outgoing = fetchGuideProgrammes(result, 0, 3600);
      await Promise.resolve();
      await cancelEpgLoads();
      first.reject(new Error("cancelled"));
      expect(await outgoing).toEqual([]);
      expect(programmes).not.toHaveBeenCalled();
      await fetchGuideProgrammes(result, 0, 3600);
      expect(load).toHaveBeenCalledTimes(2);
      expect(programmes).toHaveBeenCalledTimes(1);
    } finally {
      await cancelEpgLoads();
      load.mockRestore();
      programmes.mockRestore();
      useAppStore.setState(previous);
    }
  });
});
