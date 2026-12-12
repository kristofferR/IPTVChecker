import { describe, expect, test } from "bun:test";
import { toPendingChannelResult } from "../src/lib/channelResults";
import { getDispatcharrView } from "../src/lib/dispatcharr";
import {
  captureTableSelection,
  expandTableSelection,
  tableSelectionKeys,
} from "../src/lib/tableSelection";
import { useAppStore } from "../src/store";

const rows = [0, 1].map((index) =>
  toPendingChannelResult({
    index,
    playlist: "fixture.m3u",
    name: "Synthetic channel",
    group: "Test",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url: `https://example.com/${index}.ts`,
    content_type: "live",
    extinf_line: `#EXTINF:-1 x-dispatcharr-channel-id="10" x-dispatcharr-stream-id="${index + 100}" x-dispatcharr-stream-order="${index}" x-dispatcharr-stream-count="2",Synthetic channel`,
    metadata_lines: [],
  }),
);

describe("logical table selection", () => {
  test("restores a channel selection against membership changed while the table was unmounted", () => {
    const previous = useAppStore.getState();
    try {
      const original = getDispatcharrView(rows, {});
      const logical = captureTableSelection(original, [0]);
      previous.setSelectedChannelIndices(expandTableSelection(original, logical), 1, logical);
      expect(useAppStore.getState().selectedChannelIndices).toEqual([0, 1]);
      const saved = useAppStore.getState().selectedTableSelection;
      expect(saved?.sourceGeneration).toBe(previous.playlistSourceGeneration);
      const unlinked = getDispatcharrView(rows, { 10: [100] });
      expect(expandTableSelection(unlinked, saved!.rows)).toEqual([0]);
      expect(tableSelectionKeys(unlinked, saved!.rows)).toEqual([0]);
      const changedPrimary = getDispatcharrView(rows, { 10: [101] });
      expect(tableSelectionKeys(changedPrimary, saved!.rows)).toEqual([1]);
      expect(expandTableSelection(changedPrimary, saved!.rows)).toEqual([1]);
    } finally {
      useAppStore.setState(previous);
    }
  });

  test("a selected primary stream stays a single stream after order changes", () => {
    const original = getDispatcharrView(rows, {});
    const logical = captureTableSelection(original, [-1]);
    expect(expandTableSelection(original, logical)).toEqual([0]);
    const reordered = getDispatcharrView(rows, { 10: [101, 100] });
    expect(expandTableSelection(reordered, logical)).toEqual([0]);
    expect(tableSelectionKeys(reordered, logical)).toEqual([0]);
    expect(tableSelectionKeys(original, logical)).toEqual([-1]);
  });

  test("a replacement selection discards the earlier logical channel selection", () => {
    const previous = useAppStore.getState();
    try {
      const original = getDispatcharrView(rows, {});
      previous.setSelectedChannelIndices([0, 1], 1, captureTableSelection(original, [0]));
      previous.setSelectedChannelIndices([], 0);
      expect(useAppStore.getState().selectedTableSelection).toBeNull();
    } finally {
      useAppStore.setState(previous);
    }
  });
});
