import { describe, expect, it } from "bun:test";
import { runHideVodUpdate } from "../src/hooks/usePlaylistSources";
import {
  applyResultUpdates,
  buildResultCollectionsFrom,
  getResultChunks,
  getResultCount,
} from "../src/hooks/useScan.helpers";
import { applyXtreamArchiveUpdatesToPreview } from "../src/lib/archive";
import { toPendingChannelResult } from "../src/lib/channelResults";
import { getDispatcharrView } from "../src/lib/dispatcharr";
import {
  applyContentVisibilityToPreview,
  applySourceFilterToPreview,
  buildVisiblePlaylistPreview,
  compileSourceFilterRegex,
  hasDirtySourceFilter,
  normalizeSourceFilter,
  resolvePreservedGroupFilter,
  validateSourceFilterPattern,
} from "../src/lib/sourceFilter";
import { captureTableSelection } from "../src/lib/tableSelection";
import type { CurrentSourceDescriptor, PlaylistPreview } from "../src/lib/types";
import { useAppStore } from "../src/store";

const fileSource: CurrentSourceDescriptor = {
  kind: "path",
  path: "/tmp/sample.m3u8",
};

const preview: PlaylistPreview = {
  file_path: "/tmp/sample.m3u8",
  file_name: "sample.m3u8",
  source_identity: "path:/tmp/sample.m3u8",
  saved_playlist_id: null,
  server_location: "SE",
  single_provider: true,
  xtream_max_connections: null,
  xtream_account_info: null,
  total_channels: 3,
  live_count: 2,
  movie_count: 1,
  series_count: 0,
  groups: ["Kids", "Sports", "Movies"],
  epg_sources: [],
  epg_sources_by_playlist: {},
  channels: [
    {
      index: 8,
      playlist: "sample.m3u8",
      name: "SE: Disney Junior [Multi-Audio]",
      group: "Kids",
      language: null,
      tvg_id: null,
      tvg_name: null,
      tvg_logo: null,
      tvg_chno: null,
      url: "http://example.com/disney.m3u8",
      content_type: "live",
      extinf_line: '#EXTINF:-1 group-title="Kids",SE: Disney Junior [Multi-Audio]',
      metadata_lines: [],
    },
    {
      index: 42,
      playlist: "sample.m3u8",
      name: "Friday Event",
      group: "Sports",
      language: null,
      tvg_id: null,
      tvg_name: null,
      tvg_logo: null,
      tvg_chno: null,
      url: "http://example.com/event.m3u8",
      content_type: "live",
      extinf_line: '#EXTINF:-1 group-title="Sports",Friday Event',
      metadata_lines: [],
    },
    {
      index: 107,
      playlist: "sample.m3u8",
      name: "Cinema One",
      group: "Movies",
      language: null,
      tvg_id: null,
      tvg_name: null,
      tvg_logo: null,
      tvg_chno: null,
      url: "http://example.com/movie.mp4",
      content_type: "movie",
      extinf_line: '#EXTINF:-1 group-title="Movies",Cinema One',
      metadata_lines: [],
    },
  ],
};

describe("sourceFilter helpers", () => {
  it("normalizes missing and padded values", () => {
    expect(normalizeSourceFilter(undefined)).toBe("");
    expect(normalizeSourceFilter(null)).toBe("");
    expect(normalizeSourceFilter("  test  ")).toBe("test");
  });

  it("only marks the filter dirty when a source is loaded", () => {
    expect(hasDirtySourceFilter("sports", "", null)).toBe(false);
    expect(hasDirtySourceFilter("sports", "", fileSource)).toBe(true);
    expect(hasDirtySourceFilter(" sports ", "sports", fileSource)).toBe(false);
  });

  it("preserves the group filter only when it still exists", () => {
    expect(resolvePreservedGroupFilter("all", ["Sports", "News"])).toBe("all");
    expect(resolvePreservedGroupFilter("sports", ["Sports", "News"])).toBe("sports");
    expect(resolvePreservedGroupFilter("Movies", ["Sports", "News"])).toBe("all");
  });

  it("validates source filters with the same case-insensitive prefix handling as apply", () => {
    expect(validateSourceFilterPattern("(?i)disney")).toBeNull();
    expect(validateSourceFilterPattern("^(?!.*(event|ppv))")).toBeNull();
  });

  it("compiles source filters as case-insensitive regexes", () => {
    const matcher = compileSourceFilterRegex("(?i)disney");
    expect(matcher?.test("SE: DISNEY JUNIOR")).toBe(true);
  });

  it("reapplies source filters to a cached preview while preserving source groups", () => {
    const filtered = applySourceFilterToPreview(preview, "^(?!.*(event|ppv)).*");

    expect(filtered.channels.map((channel) => channel.name)).toEqual([
      "SE: Disney Junior [Multi-Audio]",
      "Cinema One",
    ]);
    expect(filtered.total_channels).toBe(2);
    expect(filtered.live_count).toBe(1);
    expect(filtered.movie_count).toBe(1);
    expect(filtered.groups).toEqual(preview.groups);
    expect(filtered.channels.map((channel) => channel.index)).toEqual([8, 107]);
  });

  it("keeps only EPG sources for represented cached directory playlists", () => {
    const filtered = applySourceFilterToPreview(
      {
        ...preview,
        epg_sources: ["https://example.com/kids.xml", "https://example.com/sports.xml"],
        epg_sources_by_playlist: {
          "kids.m3u8": ["https://example.com/kids.xml"],
          "sports.m3u8": ["https://example.com/sports.xml"],
        },
        channels: [
          { ...preview.channels[0], playlist: "kids.m3u8" },
          { ...preview.channels[1], playlist: "sports.m3u8" },
        ],
      },
      "Disney",
    );

    expect(filtered.epg_sources).toEqual(["https://example.com/kids.xml"]);
    expect(filtered.epg_sources_by_playlist).toEqual({
      "kids.m3u8": ["https://example.com/kids.xml"],
    });
  });

  it("preserves EPG sources when a represented playlist has no source mapping", () => {
    const epgSources = ["https://example.com/kids.xml", "https://example.com/shared.xml"];
    const epgSourcesByPlaylist = {
      "kids.m3u8": ["https://example.com/kids.xml"],
      "removed.m3u8": ["https://example.com/shared.xml"],
    };
    const filtered = applySourceFilterToPreview(
      {
        ...preview,
        epg_sources: epgSources,
        epg_sources_by_playlist: epgSourcesByPlaylist,
        channels: [
          { ...preview.channels[0], playlist: "kids.m3u8" },
          { ...preview.channels[1], name: "Disney Sports", playlist: "unmapped.m3u8" },
        ],
      },
      "Disney",
    );

    expect(filtered.epg_sources).toEqual(epgSources);
    expect(filtered.epg_sources_by_playlist).toEqual(epgSourcesByPlaylist);
  });

  it("returns the preview unchanged when content visibility filtering is disabled", () => {
    const filtered = applyContentVisibilityToPreview(preview, false);

    expect(filtered).toBe(preview);
  });

  it("can hide VOD and series entries from the visible preview", () => {
    const filtered = applyContentVisibilityToPreview(
      {
        ...preview,
        total_channels: 4,
        series_count: 1,
        groups: ["Kids", "Sports", "Movies", "Series"],
        channels: [
          ...preview.channels,
          {
            index: 200,
            playlist: "sample.m3u8",
            name: "Series One",
            group: "Series",
            language: null,
            tvg_id: null,
            tvg_name: null,
            tvg_logo: null,
            tvg_chno: null,
            url: "http://example.com/series/one.mkv",
            content_type: "series",
            extinf_line: '#EXTINF:-1 group-title="Series",Series One',
            metadata_lines: [],
          },
        ],
      },
      true,
    );

    expect(filtered.channels.map((channel) => channel.name)).toEqual([
      "SE: Disney Junior [Multi-Audio]",
      "Friday Event",
    ]);
    expect(filtered.total_channels).toBe(2);
    expect(filtered.live_count).toBe(2);
    expect(filtered.movie_count).toBe(0);
    expect(filtered.series_count).toBe(0);
    expect(filtered.groups).toEqual(["Kids", "Sports"]);
  });

  it("prunes EPG sources for VOD-only directory children", () => {
    const filtered = applyContentVisibilityToPreview(
      {
        ...preview,
        epg_sources: ["https://example.com/live.xml", "https://example.com/vod.xml"],
        epg_sources_by_playlist: {
          "live.m3u8": ["https://example.com/live.xml"],
          "vod.m3u8": ["https://example.com/vod.xml"],
        },
        channels: [
          { ...preview.channels[0], playlist: "live.m3u8" },
          { ...preview.channels[2], playlist: "vod.m3u8" },
        ],
      },
      true,
    );

    expect(filtered.epg_sources).toEqual(["https://example.com/live.xml"]);
    expect(filtered.epg_sources_by_playlist).toEqual({
      "live.m3u8": ["https://example.com/live.xml"],
    });
  });

  it("fuses source filter and hideVodContent identically to sequential passes", () => {
    const richPreview: PlaylistPreview = {
      ...preview,
      epg_sources: ["https://example.com/a.xml", "https://example.com/b.xml"],
      epg_sources_by_playlist: {
        "a.m3u8": ["https://example.com/a.xml"],
        "b.m3u8": ["https://example.com/b.xml"],
      },
      channels: [
        { ...preview.channels[0], playlist: "a.m3u8" },
        { ...preview.channels[1], playlist: "b.m3u8" },
        { ...preview.channels[2], name: "Disney Movie", playlist: "b.m3u8" },
      ],
    };

    const sequential = applyContentVisibilityToPreview(
      applySourceFilterToPreview(richPreview, "disney"),
      true,
    );
    const fused = buildVisiblePlaylistPreview(richPreview, "disney", true);
    expect(fused).toEqual(sequential);
    expect(buildVisiblePlaylistPreview(richPreview, "", false)).toBe(richPreview);
  });

  it("keeps Hide VOD active when Xtream archive enrichment replaces previews mid-reset, and aborts on source replacement", async () => {
    const baseCollections = buildResultCollectionsFrom(preview.channels, toPendingChannelResult);
    useAppStore.setState({
      cachedSourcePreview: preview,
      playlist: preview,
      lastAppliedSourceFilter: "",
      groupFilter: "all",
      resultChunks: getResultChunks(baseCollections),
      resultCount: getResultCount(baseCollections),
      resultPositions: baseCollections.positions,
      selectedChannel: null,
      selectedChannelIndices: [8, 107],
      selectedRowCount: 2,
      selectedTableSelection: {
        sourceGeneration: useAppStore.getState().playlistSourceGeneration,
        rows: [
          { kind: "stream", index: 8 },
          { kind: "stream", index: 107 },
        ],
      },
      dispatcharrAddedRows: [],
    });

    let releaseReset!: () => void;
    const resetGate = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });

    let committedGen = 1;
    let loadAttemptGen = 1;
    const hideVodPromise = runHideVodUpdate({
      hideVodContent: true,
      isCurrentHideVod: () => true,
      isCurrentSourceLoad: () => committedGen === 1,
      cancelProbes: async () => {},
      syncFromPlaylist: async (channels, _preserve, shouldApply, options) => {
        await resetGate;
        if (shouldApply && !shouldApply()) return false;
        const effective = options?.resolveChannels ? options.resolveChannels() : channels;
        const rebuilt = buildResultCollectionsFrom(effective, toPendingChannelResult);
        useAppStore.setState((state) => ({
          resultChunks: getResultChunks(rebuilt),
          resultCount: getResultCount(rebuilt),
          resultPositions: rebuilt.positions,
          ...(options?.buildCommitPatch ? options.buildCommitPatch(state) : {}),
        }));
        return true;
      },
    });

    // Simulate BOTH a failed source-open attempt (advancing loadAttemptGen without
    // committing) AND Xtream archive enrichment replacing preview references while
    // resetScan is awaiting. Neither should abort Hide VOD.
    await new Promise((resolve) => setTimeout(resolve, 0));
    loadAttemptGen += 1;
    expect(loadAttemptGen).toBe(2);
    const enriched = applyXtreamArchiveUpdatesToPreview(preview, [
      {
        index: 8,
        catchup: "xc",
        catchup_days: 7,
        extinf_line: '#EXTINF:-1 catchup="xc" catchup-days="7",SE: Disney Junior [Multi-Audio]',
      },
    ]);
    useAppStore.setState({ cachedSourcePreview: enriched, playlist: enriched });

    releaseReset();
    expect(await hideVodPromise).toBe(true);

    // VOD channel (index 107) must be hidden AND live channel (index 8) must keep archive enrichment.
    const after = useAppStore.getState();
    expect(after.playlist?.channels.map((c) => c.index)).toEqual([8, 42]);
    expect(after.playlist?.channels[0].catchup).toBe("xc");
    expect(after.playlist?.channels[0].catchup_days).toBe(7);
    expect(after.resultCount).toBe(2);
    expect(after.selectedChannelIndices).toEqual([8]);
    expect(after.selectedTableSelection?.rows).toEqual([{ kind: "stream", index: 8 }]);

    // Now verify that a newly COMMITTED source DOES abort an in-flight Hide VOD toggle.
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const stalePromise = runHideVodUpdate({
      hideVodContent: false,
      isCurrentHideVod: () => true,
      isCurrentSourceLoad: () => committedGen === 1,
      cancelProbes: async () => {},
      syncFromPlaylist: async (_channels, _preserve, shouldApply) => {
        await secondGate;
        return shouldApply ? shouldApply() : true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    committedGen = 2; // new playlist committed
    releaseSecond();
    expect(await stalePromise).toBe(false);

    useAppStore.setState({
      cachedSourcePreview: null,
      playlist: null,
      resultChunks: [],
      resultCount: 0,
      resultPositions: new Map(),
      selectedChannelIndices: [],
      selectedRowCount: 0,
      selectedTableSelection: null,
    });
  });
});

it.each([
  [1, false],
  [11, false],
  [11, true],
] as const)(
  "preserves selection through Hide VOD rebuild (original index %i, mixed playlist %s)",
  async (originalIndex, mixed) => {
    const previous = useAppStore.getState();
    const live = {
      ...preview.channels[0],
      index: 0,
      extinf_line:
        '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="100" x-dispatcharr-stream-order="0" x-dispatcharr-stream-count="2",Synthetic live',
    };
    const movie = {
      ...preview.channels[2],
      index: 10,
      extinf_line:
        '#EXTINF:-1 x-dispatcharr-channel-id="20" x-dispatcharr-stream-id="200" x-dispatcharr-stream-order="0" x-dispatcharr-stream-count="1",Synthetic movie',
    };
    const channels = originalIndex === 1 ? [live] : [live, movie];
    if (mixed) channels.push({ ...preview.channels[1], playlist: "ordinary.m3u8" });
    const cached = { ...preview, channels };
    const added = toPendingChannelResult({
      ...live,
      index: originalIndex,
      url: "https://example.com/linked.ts",
      extinf_line:
        '#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="101" x-dispatcharr-stream-order="1" x-dispatcharr-stream-count="2",Synthetic linked',
    });
    const rows = [...channels.map(toPendingChannelResult), ...(mixed ? [] : [added])];
    const selected = mixed ? rows[0] : added;
    const initial = buildResultCollectionsFrom(rows, (row) => row);
    const orders = { 10: [100, 101], 20: [200] };
    try {
      useAppStore.setState({
        cachedSourcePreview: cached,
        playlist: cached,
        lastAppliedSourceFilter: "",
        resultChunks: getResultChunks(initial),
        resultCount: getResultCount(initial),
        resultPositions: initial.positions,
        dispatcharrAddedRows: mixed ? [] : [added],
        dispatcharrOrders: orders,
        selectedChannel: selected,
        pendingPlaybackChannel: selected,
      });
      previous.setSelectedChannelIndices(
        [selected.index],
        1,
        captureTableSelection(getDispatcharrView(rows, orders), [selected.index]),
      );
      for (const hideVodContent of [true, false]) {
        expect(
          await runHideVodUpdate({
            hideVodContent,
            isCurrentHideVod: () => true,
            isCurrentSourceLoad: () => true,
            cancelProbes: async () => {},
            syncFromPlaylist: async (input, _preserve, _shouldApply, options) => {
              const effective = options?.resolveChannels?.() ?? input;
              let rebuilt = buildResultCollectionsFrom(effective, toPendingChannelResult);
              const extra = options?.extraRows?.(rebuilt) ?? [];
              rebuilt = applyResultUpdates(rebuilt, extra);
              useAppStore.setState((state) => ({
                resultChunks: getResultChunks(rebuilt),
                resultCount: getResultCount(rebuilt),
                resultPositions: rebuilt.positions,
                ...options?.buildCommitPatch?.(state),
              }));
              return true;
            },
          }),
        ).toBe(true);
        const expectedIndex = mixed ? selected.index : hideVodContent ? 1 : originalIndex;
        const state = useAppStore.getState();
        expect(state.selectedChannelIndices).toEqual([expectedIndex]);
        expect(state.selectedTableSelection?.rows).toEqual([
          { kind: "stream", index: expectedIndex },
        ]);
        expect(state.selectedChannel?.index).toBe(expectedIndex);
        expect(state.selectedChannel?.url).toBe(selected.url);
        expect(state.pendingPlaybackChannel?.index).toBe(expectedIndex);
      }
    } finally {
      useAppStore.setState(previous);
    }
  },
);
