import { describe, expect, it } from "bun:test";
import { runGuardedPlaylistSync } from "../src/hooks/useScan";
import {
  applyResultUpdates,
  buildResultCollections,
  collectionsFromStoreChunks,
  emptyResultCollections,
  emptyStatusCounts,
  flattenResultChunks,
  getResultChunks,
  getResultCount,
  resultAtIndex,
  type ScanResultCollections,
} from "../src/hooks/useScan.helpers";
import { computeCatchupScore } from "../src/lib/catchupScore";
import {
  countStatusOptions,
  filterResults,
  resolveDefaultTableRows,
  sortResults,
} from "../src/lib/filters";
import type { ChannelResult } from "../src/lib/types";
import { countRefusedChannels } from "../src/lib/xtreamAccount";
import { selectResultByIndex, useAppStore } from "../src/store";

function buildResult(index: number, overrides: Partial<ChannelResult> = {}): ChannelResult {
  return {
    index,
    playlist: "sample",
    name: `Channel ${index}`,
    group: "News",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `http://example.com/${index}.m3u8`,
    content_type: "live",
    status: "pending",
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
    channel_id: `channel-${index}`,
    extinf_line: `#EXTINF:-1,Channel ${index}`,
    metadata_lines: [],
    stream_url: null,
    ...overrides,
  };
}

describe("useScan sparse result collections", () => {
  it("preserves a published thumbnail on scan flush but prefers a new scan image", () => {
    const previous = buildResultCollections([buildResult(1, { screenshot_path: "playback.png" })]);
    const scanned = buildResult(1, { status: "alive", screenshot_error_reason: "No frame" });
    const retained = applyResultUpdates(previous, [scanned], true);
    expect(resultAtIndex(retained, 1)).toMatchObject({
      status: "alive",
      screenshot_path: "playback.png",
      screenshot_error_reason: null,
    });
    const fresh = { ...scanned, screenshot_path: "scan.png", screenshot_error_reason: null };
    expect(resultAtIndex(applyResultUpdates(retained, [fresh], true), 1)).toBe(fresh);
    const replacedChannel = { ...scanned, url: "https://example.com/other.ts" };
    expect(
      resultAtIndex(applyResultUpdates(previous, [replacedChannel], true), 1)?.screenshot_path,
    ).toBeNull();
    // An explicit non-scan update can still clear an image.
    expect(resultAtIndex(applyResultUpdates(previous, [scanned]), 1)?.screenshot_path).toBeNull();
  });

  it("updates sparse lookup entries without requiring dense arrays", () => {
    const initialA = buildResult(8);
    const initialB = buildResult(107, { status: "alive" });
    const previous: ScanResultCollections = {
      flatResults: [initialA, initialB],
      positions: new Map([
        [initialA.index, 0],
        [initialB.index, 1],
      ]),
      metrics: {
        presentCount: 2,
        lowFpsCount: 0,
        mislabeledCount: 0,
      },
    };

    const updatedA = buildResult(8, {
      status: "dead",
      low_framerate: true,
      label_mismatches: ["codec"],
    });
    const addedC = buildResult(3005, { status: "alive" });
    const next = applyResultUpdates(previous, [updatedA, addedC]);

    expect(resultAtIndex(next, 8)?.status).toBe("dead");
    expect(resultAtIndex(next, 3005)?.status).toBe("alive");
    expect(next.flatResults.map((result) => result.index)).toEqual([8, 107, 3005]);
    expect(next.positions.get(3005)).toBe(2);
    expect(next.metrics.presentCount).toBe(3);
    expect(next.metrics.lowFpsCount).toBe(1);
    expect(next.metrics.mislabeledCount).toBe(1);
  });

  it("keeps flatResults identity stable when a batch changes nothing", () => {
    const existing = buildResult(1, { status: "alive" });
    const previous: ScanResultCollections = {
      flatResults: [existing],
      positions: new Map([[1, 0]]),
      metrics: { presentCount: 1, lowFpsCount: 0, mislabeledCount: 0 },
    };

    // Re-applying the identical object must not force a re-render.
    const next = applyResultUpdates(previous, [existing]);
    expect(next.flatResults).toBe(previous.flatResults);
    expect(next.metrics).toBe(previous.metrics);
  });

  it("copies flatResults once per batch, not once per result", () => {
    const previous = emptyResultCollections();
    const batch = [buildResult(1), buildResult(2), buildResult(3)];

    const next = applyResultUpdates(previous, batch);

    // A fresh array so React re-renders, but the caller's is left alone.
    expect(next.flatResults).not.toBe(previous.flatResults);
    expect(previous.flatResults).toHaveLength(0);
    expect(next.flatResults.map((result) => result.index)).toEqual([1, 2, 3]);
  });

  it("reports no result for an index that has not been checked", () => {
    expect(resultAtIndex(emptyResultCollections(), 42)).toBeNull();
  });
});

describe("useScan repeated indices within one batch", () => {
  it("counts a channel once when the same index appears twice in a batch", () => {
    // A per-channel event and the finalized batch entry can coalesce into one
    // RAF flush, so the same index arrives twice in a single call.
    const first = buildResult(4, { status: "checking" });
    const second = buildResult(4, { status: "alive", low_framerate: true });

    const next = applyResultUpdates(emptyResultCollections(), [first, second]);

    expect(next.flatResults.map((r) => r.index)).toEqual([4]);
    expect(next.metrics.presentCount).toBe(1);
    expect(next.metrics.lowFpsCount).toBe(1);
    expect(resultAtIndex(next, 4)?.status).toBe("alive");
  });
});

describe("useScan chunked immutability and incremental statusCounts", () => {
  it("preserves immutability across multiple 256-item chunks and matches full countStatusOptions", () => {
    const initial = Array.from({ length: 600 }, (_, i) =>
      buildResult(i, {
        status: i % 3 === 0 ? "pending" : "alive",
        catchup: i % 5 === 0 ? "xc" : null,
        catchup_days: i % 5 === 0 ? 7 : null,
      }),
    );
    const base = buildResultCollections(initial);
    const snapshotBefore = base.flatResults;

    const updates: ChannelResult[] = [
      buildResult(0, { status: "dead", audio_only: true }),
      buildResult(260, {
        status: "placeholder",
        frozen_video: true,
        low_bitrate: true,
        label_mismatches: ["Expected 4K, got 1080p"],
      }),
      buildResult(515, {
        status: "geoblocked_confirmed",
        catchup: "xc",
        catchup_days: 3,
      }),
      buildResult(599, { status: "drm" }),
      // Repeated index in the same batch transitions checking -> alive.
      buildResult(300, { status: "checking" }),
      buildResult(300, { status: "alive", low_framerate: true }),
    ];

    const next = applyResultUpdates(base, updates);

    // Base collection remains untouched.
    expect(snapshotBefore[0].status).toBe("pending");
    expect(snapshotBefore[260].status).toBe("alive");
    expect(next.flatResults).not.toBe(snapshotBefore);
    expect(resultAtIndex(next, 260)?.status).toBe("placeholder");
    expect(resultAtIndex(next, 300)?.status).toBe("alive");
    expect(resultAtIndex(next, 515)?.status).toBe("geoblocked_confirmed");

    const duplicates = new Set([0, 260, 9999]);
    const probes = {
      0: {
        running: false,
        checkedAt: 100,
        outcomes: [
          {
            label: "Archive -1 h",
            daysBack: 0,
            ok: true,
            depthVerified: true,
            depthUnknown: false,
            requestedStartEpochS: 0,
            requestUrl: "http://example.invalid/a",
            responseUrl: null,
            latencyMs: 50,
            error: null,
          },
        ],
      },
    };

    for (const separatePlaceholder of [false, true]) {
      const full = countStatusOptions(
        next.flatResults,
        "",
        "all",
        duplicates,
        undefined,
        separatePlaceholder,
        probes,
      );
      const fast = countStatusOptions(
        next.flatResults,
        "",
        "all",
        duplicates,
        undefined,
        separatePlaceholder,
        probes,
        { statusCounts: next.statusCounts!, positions: next.positions },
      );
      expect(fast).toEqual(full);
    }
  });

  it("publishes chunked resultChunks to Zustand store with structural sharing and chunk-consumer parity", () => {
    const initial = Array.from({ length: 600 }, (_, i) =>
      buildResult(i, {
        group: i % 2 === 0 ? "News" : "Sports",
        status: i % 3 === 0 ? "dead" : "pending",
        error_reason: i % 3 === 0 ? "HTTP 403" : null,
        catchup: i % 5 === 0 ? "xc" : null,
        catchup_days: i % 5 === 0 ? 7 : null,
      }),
    );
    const base = buildResultCollections(initial);
    const baseChunks = getResultChunks(base);
    expect(baseChunks).toHaveLength(3); // 256 + 256 + 88

    useAppStore.getState().applyScanFlush(
      {
        resultChunks: baseChunks,
        resultCount: getResultCount(base),
        resultsVersion: base.version,
        resultPositions: base.positions,
        uiMetrics: base.metrics,
        statusCounts: base.statusCounts,
      },
      null,
    );

    // Update a single channel in chunk 1 (index 260) — chunks 0 and 2 must keep identity.
    const next = applyResultUpdates(base, [buildResult(260, { status: "alive", latency_ms: 42 })]);
    const nextChunks = getResultChunks(next);
    expect(nextChunks[0]).toBe(baseChunks[0]);
    expect(nextChunks[1]).not.toBe(baseChunks[1]);
    expect(nextChunks[2]).toBe(baseChunks[2]);

    useAppStore.getState().applyScanFlush(
      {
        resultChunks: nextChunks,
        resultCount: getResultCount(next),
        resultsVersion: next.version,
        resultPositions: next.positions,
        uiMetrics: next.metrics,
        statusCounts: next.statusCounts,
      },
      null,
    );

    const state = useAppStore.getState();
    expect(state.resultCount).toBe(600);
    expect(selectResultByIndex(state, 260)?.status).toBe("alive");
    expect(selectResultByIndex(state, 260)?.latency_ms).toBe(42);

    const flat = flattenResultChunks(state.resultChunks);
    expect(filterResults(state.resultChunks, "channel", "News", "alive")).toEqual(
      filterResults(flat, "channel", "News", "alive"),
    );
    expect(
      countStatusOptions(state.resultChunks, "", "all", undefined, undefined, false, undefined, {
        statusCounts: state.statusCounts,
        positions: state.resultPositions,
      }),
    ).toEqual(countStatusOptions(flat, "", "all"));
    expect(computeCatchupScore(state.resultChunks, {})).toEqual(computeCatchupScore(flat, {}));
    expect(countRefusedChannels(state.resultChunks)).toEqual(countRefusedChannels(flat));

    // Default unfiltered index-sorted table view is chunk-backed (zero flat-array copy).
    const ascView = resolveDefaultTableRows(
      state.resultChunks,
      state.resultCount,
      "",
      "all",
      "all",
      "index",
      "asc",
    );
    expect(ascView.isChunkBacked).toBe(true);
    expect(ascView.length).toBe(600);
    expect(ascView.at(0)?.index).toBe(0);
    expect(ascView.at(260)?.status).toBe("alive");
    expect(ascView.at(599)?.index).toBe(599);

    const descView = resolveDefaultTableRows(
      state.resultChunks,
      state.resultCount,
      "",
      "all",
      "all",
      "index",
      "desc",
    );
    expect(descView.isChunkBacked).toBe(true);
    expect(descView.at(0)?.index).toBe(599);
    expect(descView.at(599)?.index).toBe(0);

    // Filtered or non-index sorted views materialize with exact parity.
    const filteredView = resolveDefaultTableRows(
      state.resultChunks,
      state.resultCount,
      "",
      "News",
      "alive",
      "name",
      "asc",
    );
    expect(filteredView.isChunkBacked).toBe(false);
    const expectedFiltered = sortResults(filterResults(flat, "", "News", "alive"), "name", "asc");
    expect(filteredView.length).toBe(expectedFiltered.length);
    for (let i = 0; i < expectedFiltered.length; i += 1) {
      expect(filteredView.at(i)).toEqual(expectedFiltered[i]);
    }

    useAppStore.setState({
      resultChunks: [],
      resultCount: 0,
      resultPositions: new Map(),
    });
  });

  it("does not let a superseded playlist sync cancel a winning sync's duplicate scan", async () => {
    const duplicateVersionRef = { current: 0 };
    const committedDuplicates: Set<number>[] = [];

    let releaseLosingReset!: () => void;
    const losingResetGate = new Promise<void>((resolve) => {
      releaseLosingReset = resolve;
    });
    let releaseWinnerDupes!: () => void;
    const winnerDupesGate = new Promise<void>((resolve) => {
      releaseWinnerDupes = resolve;
    });

    // Start a losing sync (e.g. Hide VOD) that awaits resetScan.
    const losingSync = runGuardedPlaylistSync({
      reset: () => losingResetGate,
      shouldApply: () => false,
      duplicateVersionRef,
      onCommit: () => {
        throw new Error("losing sync must not commit");
      },
      computeDuplicates: async () => new Set([999]),
      onDuplicatesReady: (d) => committedDuplicates.push(d),
    });

    // Start a winning sync (e.g. fresh playlist open) that commits and kicks off
    // an async duplicate scan while the losing sync is still awaiting resetScan.
    const winningSync = runGuardedPlaylistSync({
      reset: async () => {},
      shouldApply: () => true,
      duplicateVersionRef,
      onCommit: () => [],
      computeDuplicates: async (_channels, shouldCancel) => {
        await winnerDupesGate;
        return shouldCancel() ? null : new Set([1, 2]);
      },
      onDuplicatesReady: (d) => committedDuplicates.push(d),
    });

    expect(await winningSync).toBe(true);
    expect(duplicateVersionRef.current).toBe(1);

    // Losing sync finishes resetScan and bails out without bumping duplicateVersionRef.
    releaseLosingReset();
    expect(await losingSync).toBe(false);
    expect(duplicateVersionRef.current).toBe(1);

    // Winning sync's duplicate scan finishes and is NOT discarded.
    releaseWinnerDupes();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(committedDuplicates).toEqual([new Set([1, 2])]);
  });

  it("keeps appended positions local to the returned collection", () => {
    const empty = emptyResultCollections();
    const first = applyResultUpdates(empty, [buildResult(7, { status: "alive" })]);
    expect(empty.positions.size).toBe(0);
    expect(first.positions.get(7)).toBe(0);

    // Re-applying index 7 against the original empty collection must succeed without throwing.
    const second = applyResultUpdates(empty, [buildResult(7, { status: "dead" })]);
    expect(second.flatResults).toHaveLength(1);
    expect(second.flatResults[0].status).toBe("dead");
    expect(first.flatResults[0].status).toBe("alive");
  });

  it("advances epgScopeVersion only when tvg_id or content_type changes, and preserves version on empty restore", () => {
    const base = buildResultCollections([
      buildResult(0, { status: "pending", tvg_id: "old-id", content_type: "live" }),
    ]);
    const statusOnly = applyResultUpdates(base, [
      buildResult(0, { status: "alive", tvg_id: "old-id", content_type: "live" }),
    ]);
    expect(statusOnly.epgScopeVersion).toBe(base.epgScopeVersion);

    const reparsed = applyResultUpdates(statusOnly, [
      buildResult(0, { status: "alive", tvg_id: "new-id", content_type: "live" }),
    ]);
    expect(reparsed.epgScopeVersion).toBe((statusOnly.epgScopeVersion ?? 0) + 1);

    const restoredEmpty = collectionsFromStoreChunks(
      [],
      emptyResultCollections().positions,
      { presentCount: 0, lowFpsCount: 0, mislabeledCount: 0 },
      emptyStatusCounts(),
      7,
      3,
    );
    expect(restoredEmpty.version).toBe(7);
    expect(restoredEmpty.epgScopeVersion).toBe(3);
  });
});
