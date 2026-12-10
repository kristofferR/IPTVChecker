import { afterEach, describe, expect, it } from "bun:test";
import { applyXtreamArchiveUpdates } from "../src/lib/archive";
import type { ArchiveProbeEntry } from "../src/lib/archiveProbe";
import { toPendingChannelResult } from "../src/lib/channelResults";
import type { Channel } from "../src/lib/types";
import { useAppStore } from "../src/store";

function result(url: string) {
  const channel: Channel = {
    index: 7,
    playlist: "fixture.m3u8",
    name: "Channel",
    group: "Group",
    language: null,
    tvg_id: null,
    tvg_name: null,
    tvg_logo: null,
    tvg_chno: null,
    url,
    content_type: "live",
    extinf_line: "#EXTINF:-1,Channel",
    metadata_lines: [],
  };
  return toPendingChannelResult(channel);
}

const entry: ArchiveProbeEntry = {
  running: false,
  outcomes: [],
  checkedAt: 1,
};

describe("archive probe store", () => {
  afterEach(() => {
    useAppStore.setState({
      flatResults: [],
      resultPositions: new Map(),
      archiveProbes: {},
      runningArchiveProbeCount: 0,
      archiveProbeGeneration: 0,
      archiveVerifyRun: null,
    });
  });

  it("discards updates from a superseded playlist generation", () => {
    const currentResult = result("https://new.example/channel.ts");
    useAppStore.setState({
      flatResults: [currentResult],
      resultPositions: new Map([[currentResult.index, 0]]),
      archiveProbes: {},
      archiveProbeGeneration: 2,
    });

    useAppStore.getState().setArchiveProbe(2, currentResult.index, entry);
    expect(useAppStore.getState().archiveProbes).toEqual({ [currentResult.index]: entry });

    useAppStore.getState().clearArchiveProbes();
    expect(useAppStore.getState().archiveProbeGeneration).toBe(3);
    expect(useAppStore.getState().archiveProbes).toEqual({});

    useAppStore.getState().setArchiveProbe(2, currentResult.index, entry);
    expect(useAppStore.getState().archiveProbes).toEqual({});
  });

  it("tracks runningArchiveProbeCount across single and batched probe commits", () => {
    useAppStore.getState().clearArchiveProbes();
    const gen = useAppStore.getState().archiveProbeGeneration;
    const runningEntry: ArchiveProbeEntry = { running: true, outcomes: [], checkedAt: null };
    const doneEntry: ArchiveProbeEntry = { running: false, outcomes: [], checkedAt: 5 };

    useAppStore.getState().setArchiveProbe(gen, 1, runningEntry);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);
    useAppStore.getState().setArchiveProbe(gen, 1, runningEntry);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(1);

    useAppStore.getState().setArchiveProbesBatch(gen, [
      [1, doneEntry],
      [2, runningEntry],
      [3, runningEntry],
    ]);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(2);

    // Stale generation batch is ignored.
    useAppStore.getState().setArchiveProbesBatch(gen - 1, [[2, doneEntry]]);
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(2);

    useAppStore.getState().clearArchiveProbes();
    expect(useAppStore.getState().runningArchiveProbeCount).toBe(0);
  });

  it("applies Xtream archive updates in O(k) when positions map is supplied", () => {
    const items = [0, 1, 2].map((index) => ({ ...result(`https://a.example/${index}.ts`), index }));
    const positions = new Map(items.map((item, pos) => [item.index, pos]));
    const updated = applyXtreamArchiveUpdates(
      items,
      [{ index: 1, catchup: "xc", catchup_days: 7, extinf_line: '#EXTINF:-1 catchup="xc",Ch' }],
      positions,
    );
    expect(updated).not.toBe(items);
    expect(updated[0]).toBe(items[0]);
    expect(updated[1].catchup).toBe("xc");
    expect(updated[1].catchup_days).toBe(7);
    expect(updated[2]).toBe(items[2]);

    // No-op update returns the same array reference.
    expect(
      applyXtreamArchiveUpdates(
        updated,
        [{ index: 1, catchup: "xc", catchup_days: 7, extinf_line: '#EXTINF:-1 catchup="xc",Ch' }],
        positions,
      ),
    ).toBe(updated);
  });
});
